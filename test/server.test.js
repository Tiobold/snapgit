// snapgit serve: a self-hosted settler + review page for any git remote. These tests use a plain bare repository
// as "the host" (no GitHub anywhere), the real CLI on the laptops, and real HTTP against the server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { T0, sh, git, snap, remotes, writePolicy, BIN } from './helpers.js';
import { normalizeIdent } from '../src/server.js';

const running = [];
after(() => { for (const p of running) p.kill(); });

/** Start `snapgit serve` on a free port with the clock pinned at `at` (its own loop ticks once, then sleeps for an hour). */
async function serve(bare, { at = T0, extra = [] } = {}) {
  const data = mkdtempSync(join(tmpdir(), 'snapgit-data-'));
  const users = {};
  for (const who of ['Alice <alice@example.com>', 'Bob <bob@example.com>']) {
    const r = sh(data, 'node', [BIN, 'serve', 'user', 'add', who, '-d', data]);
    assert.equal(r.status, 0, r.stderr);
    users[who.split(' ')[0].toLowerCase()] = r.stdout.trim().split('\n').pop().trim();
  }
  const child = spawn('node', [BIN, 'serve', bare, '-d', data, '--port', '0', '--every', '1h', ...extra], {
    env: { ...process.env, SNAPGIT_NOW: String(at) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.push(child);
  const url = await new Promise((ok, fail) => {
    let text = '';
    child.stdout.on('data', (d) => { text += d; const m = text.match(/on (http:\/\/[^\s]+)/); if (m) ok(m[1]); });
    child.stderr.on('data', (d) => { text += d; });
    child.on('exit', (code) => fail(new Error(`server exited ${code}: ${text}`)));
  });
  const tick = (t) => {
    const r = sh(data, 'node', [BIN, 'serve', 'tick', '-d', data, '--json'], { SNAPGIT_NOW: String(t) });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const call = async (path, { method = 'GET', token, body, headers = {} } = {}) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
  };
  return { data, url, users, tick, call, stop: () => child.kill() };
}

/** The sender already pushed feat (remotes() does). Send it as a PR to origin. */
const send = (sender, at = T0) => {
  git(sender, 'switch', '-q', 'feat');
  const r = snap(sender, ['pr', 'send', '--ttl', '1h', '-r', 'origin', '-m', 'Add a feature'], at);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  git(sender, 'switch', '-q', 'main');
  return r;
};
const originHas = (bare, file) => sh(bare, 'git', ['cat-file', '-e', `main:${file}`]).status === 0;
const originBranch = (bare, name) => git(bare, 'branch', '--list', name) !== '';

test('a server merges a PR nobody rejected, on any git remote, and nobody\'s laptop has to be awake', async () => {
  const { bare, sender } = remotes();
  const srv = await serve(bare);
  try {
    const sent = send(sender);
    const id = sent.stdout.match(/id ([0-9a-f]{8})/)[1];
    assert.match(sent.stdout, new RegExp(`Review it at ${srv.url.replace(/[.]/g, '\\.')}/\\?pr=${id}`));
    srv.tick(T0);

    const list = await srv.call('/api/prs');
    assert.equal(list.status, 200);
    assert.deepEqual(list.data.prs.map((p) => [p.id, p.head, p.openedBy]), [[id, 'feat', null]]);

    // Reading is open; acting needs an account. The changes stay hidden from everyone but the opener.
    assert.equal((await srv.call(`/api/pr/${id}`)).data.record.patch, '');
    assert.equal((await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {} })).status, 401);
    assert.equal((await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, token: 'sg_nope' })).status, 401);

    const login = await srv.call('/api/login', { method: 'POST', body: { token: srv.users.bob } });
    assert.equal(login.data.me, 'Bob <bob@example.com>');
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const opened = await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, headers: { Cookie: cookie.split(';')[0] } });
    assert.equal(opened.status, 200, JSON.stringify(opened.data));
    assert.match(opened.data.record.patch, /\+new feature/);
    assert.equal(opened.data.receipt.opener, 'Bob <bob@example.com>');
    assert.equal((await srv.call(`/api/pr/${id}`, { token: srv.users.alice })).data.record.patch, '', 'not for a second person');
    assert.equal((await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, token: srv.users.alice })).status, 409);

    assert.deepEqual(srv.tick(T0 + 30_000).events, [], 'the fuse is still burning');
    const done = srv.tick(T0 + 61_000);
    assert.equal(done.events[0].action, 'merged');
    assert.ok(originHas(bare, 'f.txt'), 'the merge is on the remote');
    assert.ok(!originBranch(bare, 'feat'), 'and the branch is gone from it');
    assert.equal(git(bare, 'for-each-ref', 'refs/snapgit/pr/'), '');
    assert.equal((await srv.call('/api/merged')).data.merged[0].id, id);

    // The sender's own sweep sees the server did it: no second merge, and the local branch goes too.
    const swept = snap(sender, ['sweep', '-r', 'origin'], T0 + 62_000);
    assert.equal(swept.status, 0, swept.stderr);
    assert.match(swept.stdout, /settled by the snapgit server/);
    assert.doesNotMatch(swept.stdout, /merged into/);
    assert.ok(!git(sender, 'branch', '--list', 'feat'));
  } finally {
    srv.stop();
  }
});

test('a rejection from the page stops the merge; laptops hold instead of racing the server', async () => {
  const { bare, sender, clone } = remotes();
  const srv = await serve(bare);
  try {
    const id = send(sender).stdout.match(/id ([0-9a-f]{8})/)[1];
    srv.tick(T0);
    assert.equal((await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, token: srv.users.bob })).status, 200);
    // Before the fuse burns out the sender's laptop leaves it alone, even with -r origin.
    const early = snap(sender, ['sweep', '-r', 'origin'], T0 + 61_000);
    assert.doesNotMatch(early.stdout, /merged/);
    const r = await srv.call(`/api/pr/${id}/reject`, { method: 'POST', body: { reason: 'not like this' }, token: srv.users.alice });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const t = srv.tick(T0 + 61_000);
    assert.equal(t.events[0].action, 'rejected');
    assert.equal(t.events[0].reason, 'not like this');
    assert.ok(!originHas(bare, 'f.txt'));

    // A CLI rejection counts the same: the server fetches it.
    const carol = clone('Carol');
    git(carol, 'fetch', '-q', 'origin', 'feat:feat');
    git(carol, 'switch', '-q', 'feat');
    const again = snap(carol, ['pr', 'send', '--ttl', '1h', '-r', 'origin', '-m', 'Try again'], T0 + 70_000);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    const id2 = again.stdout.match(/id ([0-9a-f]{8})/)[1];
    srv.tick(T0 + 70_000);
    assert.equal((await srv.call(`/api/pr/${id2}/open`, { method: 'POST', body: {}, token: srv.users.bob })).status, 200);
    const dave = clone('Dave');
    // (The server's clock is pinned at T0, so that opening lit the fuse at T0: reject inside its minute.)
    assert.equal(snap(dave, ['pr', 'reject', id2, '-r', 'origin', '-m', 'from the terminal'], T0 + 50_000).status, 0);
    assert.equal(srv.tick(T0 + 200_000).events[0].action, 'rejected');
  } finally {
    srv.stop();
  }
});

test('the server refuses cross-site and non-JSON writes, and lights no fuse on a branch it cannot merge', async () => {
  const { bare, sender } = remotes();
  const srv = await serve(bare);
  try {
    git(sender, 'switch', '-q', '-c', 'local-only');
    writeFileSync(join(sender, 'z.txt'), 'z\n');
    git(sender, 'add', '.');
    git(sender, 'commit', '-q', '-m', 'z');
    // Sent before the server existed would leave the branch behind; simulate it by deleting the pushed branch.
    const r = snap(sender, ['pr', 'send', '--ttl', '1h', '-r', 'origin'], T0);
    assert.equal(r.status, 0, r.stderr);
    const id = r.stdout.match(/id ([0-9a-f]{8})/)[1];
    git(bare, 'branch', '-D', 'local-only');
    srv.tick(T0);
    const pr = (await srv.call('/api/prs')).data.prs[0];
    assert.equal(pr.branchPushed, false);
    const open = await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, token: srv.users.bob });
    assert.equal(open.status, 409);
    assert.match(open.data.error, /git push origin local-only/);

    const form = await fetch(`${srv.url}/api/pr/${id}/reject`, { method: 'POST', headers: { Authorization: `Bearer ${srv.users.bob}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'reason=x' });
    assert.equal(form.status, 415);
    const xsite = await srv.call(`/api/pr/${id}/reject`, { method: 'POST', body: {}, token: srv.users.bob, headers: { Origin: 'https://evil.example' } });
    assert.equal(xsite.status, 403);
    assert.equal((await srv.call('/api/pr/zzzz/open', { method: 'POST', body: {}, token: srv.users.bob })).status, 400);

    // Past its deadline a PR whose branch never arrived lapses.
    const t = srv.tick(T0 + 2 * 3600_000);
    assert.ok(t.events.some((e) => e.id === id && e.action === 'expired'));
    assert.equal(git(bare, 'for-each-ref', `refs/snapgit/pr/${id}`), '');
  } finally {
    srv.stop();
  }
});

test('a merge the server cannot push is taken back and retried, so the mirror never drifts', async () => {
  const { bare, sender } = remotes();
  const srv = await serve(bare);
  try {
    const id = send(sender).stdout.match(/id ([0-9a-f]{8})/)[1];
    srv.tick(T0);
    await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, token: srv.users.bob });
    const flag = join(bare, 'refuse');
    writeFileSync(join(bare, 'hooks', 'pre-receive'), `#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] && [ -e "${flag}" ] && exit 1; done\nexit 0\n`);
    chmodSync(join(bare, 'hooks', 'pre-receive'), 0o755);
    writeFileSync(flag, '');
    const held = srv.tick(T0 + 61_000);
    assert.equal(held.events[0].action, 'hold');
    assert.match(held.events[0].reason, /could not push/);
    assert.equal(git(join(srv.data, 'repo.git'), 'rev-parse', 'main'), git(bare, 'rev-parse', 'main'), 'the local merge was taken back');
    assert.ok(git(bare, 'for-each-ref', `refs/snapgit/pr/${id}`), 'the PR is still live');
    rmSync(flag);
    assert.equal(srv.tick(T0 + 62_000).events[0].action, 'merged');
    assert.ok(originHas(bare, 'f.txt'));
  } finally {
    srv.stop();
  }
}, { skip: process.platform === 'win32' && 'uses a shell hook' });

test('protected paths need an approval from the page; undo from the page reverts on the remote', async () => {
  const { bare, sender } = remotes({ sender: undefined, setup: (s) => writePolicy(s, { protectedPaths: ['f.txt'] }) });
  const srv = await serve(bare);
  try {
    const id = send(sender).stdout.match(/id ([0-9a-f]{8})/)[1];
    srv.tick(T0);
    await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, token: srv.users.bob });
    assert.equal(srv.tick(T0 + 61_000).events[0].action, 'hold');
    const own = await srv.call(`/api/pr/${id}/approve`, { method: 'POST', body: {}, token: 'sg_not-a-real-token' });
    assert.equal(own.status, 401);
    const ok = await srv.call(`/api/pr/${id}/approve`, { method: 'POST', body: {}, token: srv.users.bob });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(srv.tick(T0 + 62_000).events[0].action, 'merged');
    assert.ok(originHas(bare, 'f.txt'));

    assert.equal((await srv.call(`/api/merged/${id}/undo`, { method: 'POST', body: {} })).status, 401);
    const undo = await srv.call(`/api/merged/${id}/undo`, { method: 'POST', body: {}, token: srv.users.alice });
    assert.equal(undo.status, 200, JSON.stringify(undo.data));
    assert.ok(!originHas(bare, 'f.txt'), 'the revert is on the remote');
    assert.ok((await srv.call('/api/merged')).data.merged[0].undoneAt);
  } finally {
    srv.stop();
  }
});

test('the server serves the review page with a strict CSP and no path tricks', async () => {
  const { bare } = remotes();
  const srv = await serve(bare);
  try {
    const page = await fetch(srv.url + '/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self';/);
    assert.match(await page.text(), /id="server"/);
    assert.equal((await fetch(srv.url + '/metrics')).status, 200);
    assert.equal((await fetch(srv.url + '/lib/backends.js')).status, 200);
    assert.equal((await fetch(srv.url + '/api/auth/login.js')).status, 404);
    assert.equal((await fetch(srv.url + '/%2e%2e/package.json')).status, 404);
    assert.equal((await fetch(srv.url + '/../src/server.js')).status, 404);
    const info = await srv.call('/api/server');
    assert.equal(info.data.server, true);
    assert.equal(info.data.me, null);
    assert.equal((await srv.call('/api/server', { token: srv.users.alice })).data.me, 'Alice <alice@example.com>');
  } finally {
    srv.stop();
  }
});

test('accounts: identities like git\'s, tokens shown once and stored hashed, removable', () => {
  const data = mkdtempSync(join(tmpdir(), 'snapgit-data-'));
  const add = sh(data, 'node', [BIN, 'serve', 'user', 'add', 'ana@example.com', '-d', data]);
  assert.equal(add.status, 0, add.stderr);
  const token = add.stdout.trim().split('\n').pop().trim();
  assert.match(token, /^sg_[\w-]{32}$/);
  assert.ok(!readFileSync(join(data, 'users.json'), 'utf8').includes(token), 'only the hash is stored');
  assert.match(sh(data, 'node', [BIN, 'serve', 'user', 'ls', '-d', data]).stdout, /ana <ana@example\.com>/);
  assert.equal(sh(data, 'node', [BIN, 'serve', 'user', 'rm', 'ana@example.com', '-d', data]).status, 0);
  assert.match(sh(data, 'node', [BIN, 'serve', 'user', 'ls', '-d', data]).stdout, /no accounts/);
  assert.notEqual(sh(data, 'node', [BIN, 'serve', 'user', 'add', 'not an identity', '-d', data]).status, 0);
  assert.equal(normalizeIdent('Bo Li <Bo@Example.com>'), 'Bo Li <bo@example.com>');
  assert.notEqual(sh(data, 'node', [BIN, 'serve', 'tick', '-d', join(data, 'nope')]).status, 0);
  assert.ok(!existsSync(join(data, 'nope', 'repo.git')));
});

test('behind an SSO proxy, --auth-header names the person', async () => {
  const { bare, sender } = remotes();
  const srv = await serve(bare, { extra: ['--auth-header', 'X-Forwarded-Email'] });
  try {
    const id = send(sender).stdout.match(/id ([0-9a-f]{8})/)[1];
    srv.tick(T0);
    const r = await srv.call(`/api/pr/${id}/open`, { method: 'POST', body: {}, headers: { 'X-Forwarded-Email': 'erin@example.com' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.receipt.opener, 'erin <erin@example.com>');
  } finally {
    srv.stop();
  }
});

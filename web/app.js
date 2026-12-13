import { fuseOf, parseRepo, isPrId, mergesAt, clock, parseDiff } from './lib/core.js';
import { initSignIn, installHint } from './lib/auth.js';
import { GitHubBackend, DemoBackend, ServerBackend, demoRecord, detectServer } from './lib/backends.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text; // never innerHTML: PR contents are untrusted
  return node;
};

const state = { backend: null, id: '', record: null, receipt: null, rejection: null, approval: null, me: null, timer: null, poll: null };

function show(id, on) { $(id).hidden = !on; }
function fail(message) { const e = $('error'); e.textContent = message; e.hidden = !message; }

async function load(backend, id) {
  fail('');
  clearInterval(state.timer);
  clearInterval(state.poll);
  Object.assign(state, { backend, id, record: null, receipt: null, rejection: null, approval: null, me: null });
  $('diff').dataset.id = '';
  try {
    state.record = await backend.getPr(id);
    if (!state.record) throw new Error(`PR ${id} is gone: it merged, was rejected, was withdrawn, or never existed.${installHint(backend.token)}`);
    if (backend.token || backend.demo || backend.server) state.me = await backend.whoami().catch(() => null);
    await refresh();
  } catch (e) {
    show('pr', false);
    return fail(e.message);
  }
  show('pr', true);
  $('pr-title').textContent = state.record.title;
  const v = state.record.validated;
  $('pr-meta').textContent = `${state.record.author} · ${state.record.head} → ${state.record.base} · ${backend.label}${v ? ` · ✅ validated before review${v.checks ? ` (${v.checks} check${v.checks > 1 ? 's' : ''})` : ''}` : ''}`;
  render();
  state.timer = setInterval(render, 250);
  state.poll = setInterval(() => refresh().then(render).catch(() => {}), 3000);
}

async function refresh() {
  const [receipt, rejection] = await Promise.all([state.backend.getReceipt(state.id), state.backend.getRejection(state.id)]);
  state.receipt = receipt;
  state.rejection = rejection;
  state.approval = state.backend.getApproval ? await state.backend.getApproval(state.id) : null;
}

const mine = () => state.receipt && state.me && state.receipt.opener === state.me;

function render() {
  const { record, receipt, rejection } = state;
  if (!record) return;
  const due = mergesAt(record, receipt);
  const left = due - Date.now();
  const rejectedInTime = rejection && rejection.rejectedAt <= due;
  const over = left <= 0;

  const fuseOn = !!receipt && !rejectedInTime;
  show('fuse', fuseOn);
  show('bar', fuseOn);
  if (fuseOn) {
    $('clock').textContent = clock(left);
    $('fuse').classList.toggle('hot', left < Math.min(15_000, fuseOf(record) / 4) && !over);
    $('bar-fill').style.width = `${Math.max(0, Math.min(100, (left / fuseOf(record)) * 100))}%`;
  }

  const canRead = mine() && !over && !rejectedInTime;
  show('locked', !receipt && !over && !rejectedInTime);
  show('diff', canRead);
  show('reject-form', !over && !rejectedInTime); // anyone can reject, even without opening it
  show('approve', !!state.backend.server && !!record.protected && !!receipt && !state.approval && !over && !rejectedInTime);
  if (canRead && !$('diff').dataset.id) paintDiff(record);

  let status;
  if (rejectedInTime) status = `🚫 Rejected by ${rejection.rejector}${rejection.reason ? `: “${rejection.reason}”` : ''}. Nothing will merge.`;
  else if (over && !receipt) status = '💨 Nobody opened it in time, so it is deleted. Nothing merges on a timer alone.';
  else if (over && state.backend.server) status = record.protected && !state.approval
    ? '✋ The fuse burned out, but this touches protected paths and nobody approved it, so it waits for an approval (or its deadline).'
    : `🔀 Nobody rejected it. The snapgit server merges ${record.head} into ${record.base} within seconds.`;
  else if (over) status = state.backend.demo
    ? `🔀 The fuse burned out and nobody rejected it. In real life the sender's snapgit merges ${record.head} into ${record.base} now. (This was the demo sandbox, nothing was merged.)`
    : `🔀 Too late. Nobody rejected it, so the sender's snapgit merges ${record.head} into ${record.base} the next time it sweeps.`;
  else if (!receipt) status = 'Unopened. Nobody has lit the fuse yet.';
  else if (mine()) status = `🔥 The fuse is lit. Reject within ${clock(left)} or ${record.head} merges into ${record.base}.${record.protected ? (state.approval ? ` Approved by ${state.approval.approver}.` : ' It touches protected paths, so it also needs an approval.') : ''}`;
  else status = `👀 ${receipt.opener} opened this and is reviewing it. It merges in ${clock(left)} unless rejected. You can still reject it.`;
  $('status').textContent = status;

  if (over || rejectedInTime) { clearInterval(state.timer); clearInterval(state.poll); show('diff', false); }
}

function paintDiff(record) {
  const box = $('diff');
  box.dataset.id = record.id;
  box.replaceChildren();
  if (record.message) box.append(el('div', 'ln meta', record.message));
  for (const f of parseDiff(record.patch)) {
    box.append(el('div', 'file', f.name));
    for (const l of f.lines) box.append(el('div', `ln ${l.kind}`, l.text));
  }
}

async function open() {
  fail('');
  try {
    const me = state.me ?? (await state.backend.whoami());
    state.me = me;
    const receipt = { id: state.id, title: state.record.title, sender: state.record.author, opener: me, openedAt: Date.now(), screenshot: false };
    if (state.backend.server) {
      // The server stamps the opening itself and only then hands over the changed code.
      await state.backend.claim(state.id, receipt);
      state.record = (await state.backend.getPr(state.id)) ?? state.record;
      $('diff').dataset.id = '';
      await refresh();
    } else if (!(await state.backend.claim(state.id, receipt))) {
      await refresh();
      if (!mine()) return render();
    } else {
      state.receipt = receipt;
    }
    render();
    if (server.backend) refreshServer().catch(() => {});
  } catch (e) {
    fail(e.message);
  }
}

async function reject(event) {
  event.preventDefault();
  fail('');
  try {
    const me = state.me ?? (await state.backend.whoami());
    state.me = me;
    const ok = await state.backend.reject(state.id, { id: state.id, rejector: me, rejectedAt: Date.now(), reason: $('reason').value.trim() });
    await refresh();
    if (!ok && !state.rejection) throw new Error('Could not record the rejection.');
    render();
    if (server.backend) refreshServer().catch(() => {});
  } catch (e) {
    fail(e.message);
  }
}

$('find').addEventListener('submit', (e) => {
  e.preventDefault();
  const repo = parseRepo($('repo').value);
  const id = $('pr-id').value.trim().toLowerCase();
  if (!repo) return fail('Enter the repository as owner/repo.');
  if (!isPrId(id)) return fail('A PR id is 8 hex characters, like 95962cb1.');
  load(new GitHubBackend({ ...repo, token: $('token').value.trim() }), id);
});
$('demo').addEventListener('click', () => {
  const record = demoRecord();
  load(new DemoBackend(record), record.id);
});
async function approve() {
  fail('');
  try {
    await state.backend.approve(state.id);
    await refresh();
    render();
    if (server.backend) refreshServer().catch(() => {});
  } catch (e) {
    fail(e.message);
  }
}

$('open').addEventListener('click', open);
$('approve').addEventListener('click', approve);
$('reject-form').addEventListener('submit', reject);

// ---- Served by `snapgit serve`: same page, but the server is the backend, with its own sign-in and a list of live PRs.

const ago = (ms) => (ms <= 0 ? 'now' : clock(ms));

function prLine(p, now) {
  const li = el('li');
  const a = el('a', '', p.title);
  a.href = `?pr=${p.id}`;
  a.addEventListener('click', (e) => { e.preventDefault(); history.replaceState(null, '', `?pr=${p.id}`); load(server.backend, p.id); $('pr').scrollIntoView({ behavior: 'smooth' }); });
  const left = el('span');
  left.append(a, el('span', 'tag', ` ${p.head} → ${p.base} · ${p.author.replace(/\s*<.*>$/, '')} · ${p.lines} line${p.lines === 1 ? '' : 's'}`));
  let tag;
  if (p.rejectedBy) tag = el('span', 'tag', `🚫 rejected by ${p.rejectedBy.replace(/\s*<.*>$/, '')}`);
  else if (!p.branchPushed) tag = el('span', 'tag', `waiting for ${p.head} to be pushed`);
  else if (p.openedBy) tag = el('span', `tag${p.mergesAt - now < 15_000 ? ' hot' : ''}`, p.mergesAt > now ? `🔥 ${p.openedBy.replace(/\s*<.*>$/, '')} is reviewing · merges in ${ago(p.mergesAt - now)}` : '🔀 merging');
  else tag = el('span', 'tag', `unopened · deleted in ${ago(p.expiresAt - now)}`);
  if (p.protected) tag.textContent += p.approvedBy ? ' · ✅ approved' : ' · 🔒 needs approval';
  li.append(left, tag);
  return li;
}

const server = { backend: null, info: null };

async function refreshServer() {
  const [prs, merged] = await Promise.all([server.backend.call('api/prs'), server.backend.call('api/merged')]);
  const list = $('pr-list');
  list.replaceChildren();
  if (!prs.ok) list.append(el('li', 'muted', prs.data.error || 'Could not load the PRs.'));
  else if (!prs.data.prs.length) list.append(el('li', 'muted', 'Nothing waiting. Send one with: snapgit pr send -r origin'));
  else for (const p of prs.data.prs) list.append(prLine(p, Date.now()));

  const items = merged.ok ? merged.data.merged : [];
  show('merged-box', items.length > 0);
  $('merged-list').replaceChildren(...items.map((m) => {
    const li = el('li');
    li.append(el('span', '', `${m.title} `), el('span', 'tag', `${m.head} → ${m.base} · ${new Date(m.mergedAt).toLocaleString()}${m.undoneAt ? ' · ↩️ undone' : ''}`));
    if (!m.undoneAt && server.backend.me) {
      const b = el('button', 'link', 'Undo');
      b.type = 'button';
      b.addEventListener('click', async () => {
        if (!confirm(`Revert "${m.title}" on ${m.base}? This pushes a revert commit.`)) return;
        const r = await server.backend.call(`api/merged/${m.id}/undo`, { method: 'POST' });
        if (!r.ok) fail(r.data.error || 'Undo failed.');
        refreshServer();
      });
      li.append(b);
    }
    return li;
  }));

  const st = await server.backend.call('api/server');
  const warn = st.data.frozen ? `🧊 Frozen (${st.data.frozen}): nothing merges or disappears until someone thaws it.` : st.data.tickError ? `The server cannot settle PRs right now: ${st.data.tickError}` : '';
  $('server-warn').textContent = warn;
  show('server-warn', !!warn);
}

function paintIdentity() {
  const me = server.backend.me;
  $('server-me').textContent = me ? `signed in as ${me}` : 'not signed in';
  show('login', !me && server.info.signIn === 'token');
  show('logout', !!me && server.info.signIn === 'token');
}

async function startServerMode(info) {
  server.info = info;
  server.backend = new ServerBackend(info);
  document.title = `snapgit · ${info.repo}`;
  $('headline').firstChild.textContent = 'Git, but disappearing';
  $('video').hidden = true; // not shipped with the server
  $('server-repo').textContent = info.repo;
  show('server', true);
  show('find', false);
  paintIdentity();
  $('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    fail('');
    const r = await server.backend.call('api/login', { method: 'POST', body: { token: $('login-token').value.trim() } });
    if (!r.ok) return fail(r.data.error || 'Sign-in failed.');
    $('login-token').value = '';
    server.backend.me = r.data.me;
    paintIdentity();
    refreshServer();
    if (state.id) load(server.backend, state.id);
  });
  $('logout').addEventListener('click', async () => {
    await server.backend.call('api/logout', { method: 'POST' });
    server.backend.me = null;
    paintIdentity();
    refreshServer();
    if (state.id) load(server.backend, state.id);
  });
  await refreshServer();
  setInterval(() => refreshServer().catch(() => {}), 4000);
  const id = params.get('pr');
  if (id && isPrId(id)) load(server.backend, id.toLowerCase());
}

const params = new URLSearchParams(location.search);
const info = params.get('demo') !== null ? null : await detectServer();
if (info) {
  startServerMode(info);
} else {
  if (params.get('repo')) $('repo').value = params.get('repo');
  if (params.get('pr')) $('pr-id').value = params.get('pr');
  if (params.get('demo') !== null) $('demo').click();
  initSignIn({ button: $('signin'), tokenInput: $('token'), onError: fail, returnPath: '/' });
}

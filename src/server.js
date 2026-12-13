// snapgit serve: a self-hosted snapgit for any git remote (GitLab, Gitea, Bitbucket, a bare repository over SSH, or
// GitHub too). One process keeps a mirror of the remote, settles PRs on time (so nobody's laptop has to stay awake),
// and serves the review page with its own sign-in. No GitHub API, no Action, no third-party host.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join, resolve, extname, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, run, branchExists } from './git.js';
import { now } from './time.js';
import { listLocalPrs, settlePrs, openPr, rejectPr, approvePr, listMerged, undoPr, fuseOf } from './pr.js';
import { sweepRemoteTimers } from './timers.js';
import { buryRemoteTip } from './graveyard.js';
import { frozenReason } from './freeze.js';
import { publishClaim, claimOf, dropClaim } from './claim.js';
import { parseIdent } from './authz.js';

const REMOTE = 'origin';
const BIN = fileURLToPath(new URL('../bin/snapgit.js', import.meta.url));
const WEB = fileURLToPath(new URL('../web/', import.meta.url));

export const defaultDataDir = () => resolve(process.env.SNAPGIT_DATA || 'snapgit-data');
const paths = (dataDir) => ({ repo: join(dataDir, 'repo.git'), config: join(dataDir, 'server.json'), users: join(dataDir, 'users.json') });

const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

export function serverConfig(dataDir) {
  return readJson(paths(dataDir).config, null);
}

/**
 * Create (or reuse) the data directory: a bare mirror of the remote plus server.json. The mirror's own branches track the
 * remote's exactly; snapgit's ledger (merged/, outcome/, graveyard/) lives only here.
 */
export function initData({ dataDir, url }) {
  const p = paths(dataDir);
  const known = serverConfig(dataDir);
  url ||= known?.url;
  if (!url) throw new Error('which repository? snapgit serve <git-url> (any URL git can push to: ssh, https, or a path)');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (!existsSync(p.repo)) {
    git(['init', '--quiet', '--bare', p.repo]);
    git(['remote', 'add', REMOTE, url], { cwd: p.repo });
  } else {
    git(['remote', 'set-url', REMOTE, url], { cwd: p.repo });
  }
  // Merge commits, reverts and timers the server writes carry this identity unless you set another in the mirror.
  if (!run(['config', 'user.email'], { cwd: p.repo }).out.trim()) {
    git(['config', 'user.name', 'snapgit server'], { cwd: p.repo });
    git(['config', 'user.email', 'snapgit@localhost'], { cwd: p.repo });
  }
  git(['config', 'gc.auto', '0'], { cwd: p.repo }); // ghosted branches stay in the graveyard, not in a gc race
  writeJson(p.config, { ...(known ?? {}), url });
  return p.repo;
}

/** Bring the mirror up to date: every branch, and every live PR. Branches and PRs gone from the remote go here too. */
export function sync(cwd) {
  const head = run(['ls-remote', '--symref', REMOTE, 'HEAD'], { cwd });
  if (!head.ok) throw new Error(`cannot reach the remote: ${head.err.split('\n')[0]}`);
  const fetched = run(['fetch', '--quiet', '--prune', REMOTE, '+refs/heads/*:refs/heads/*', '+refs/snapgit/pr/*:refs/snapgit/pr/*'], { cwd });
  if (!fetched.ok) throw new Error(`fetch failed: ${fetched.err.split('\n')[0]}`);
  syncReviews(cwd);
  const m = head.out.match(/^ref: refs\/heads\/(\S+)\tHEAD/m);
  if (m) {
    run(['symbolic-ref', 'HEAD', `refs/heads/${m[1]}`], { cwd });
    run(['symbolic-ref', `refs/remotes/${REMOTE}/HEAD`, `refs/remotes/${REMOTE}/${m[1]}`], { cwd }); // the default branch is protected
  }
}

/** Openings, rejections and approvals made anywhere (CLI, this page, another server's page). Never pruned: only additions. */
export function syncReviews(cwd) {
  return run(['fetch', '--quiet', REMOTE, '+refs/snapgit/receipt/*:refs/snapgit/receipt/*', '+refs/snapgit/reject/*:refs/snapgit/reject/*', '+refs/snapgit/approve/*:refs/snapgit/approve/*'], { cwd }).ok;
}

const readBlobRef = (ref, cwd) => {
  const r = run(['rev-parse', '--verify', '-q', ref], { cwd });
  if (!r.ok) return null;
  try { return JSON.parse(git(['cat-file', 'blob', r.out.trim()], { cwd })); } catch { return null; }
};

/**
 * One pass: sync, settle every due PR (merging and pushing), delete the branches that merged or failed CI, and delete
 * branches whose published timers ran out. Safe to run from cron; `snapgit serve` runs it every few seconds.
 */
export function tick({ dataDir, publicUrl = null }) {
  const cwd = paths(dataDir).repo;
  if (!existsSync(cwd)) throw new Error(`no server data in ${dataDir}: start it once with snapgit serve <git-url>`);
  sync(cwd);
  if (!claimOf({ cwd, remote: REMOTE })) publishClaim({ cwd, remote: REMOTE, url: publicUrl ?? serverConfig(dataDir)?.publicUrl ?? null });
  const frozen = frozenReason({ cwd, remote: REMOTE });
  const settled = settlePrs({ cwd, push: true, remote: REMOTE, server: true });
  const deleted = [];
  if (!frozen) {
    for (const head of settled.gone) {
      if (!run(['ls-remote', '--exit-code', '--heads', REMOTE, head], { cwd }).ok) continue;
      buryRemoteTip(REMOTE, head, cwd); // resurrectable here for 30 days
      if (run(['push', REMOTE, '--delete', head], { cwd }).ok) deleted.push(head);
      run(['push', REMOTE, '--delete', `refs/snapgit/timer/${head}`], { cwd });
    }
  }
  // A PR whose branch never reached the remote (or was deleted) has nothing to merge: it lapses at its deadline.
  for (const rec of listLocalPrs(cwd)) {
    if (!branchExists(rec.head, cwd) && rec.expiresAt <= now()) {
      for (const r of ['pr', 'receipt', 'reject', 'approve']) {
        run(['update-ref', '-d', `refs/snapgit/${r}/${rec.id}`], { cwd });
        run(['push', REMOTE, '--delete', `refs/snapgit/${r}/${rec.id}`], { cwd });
      }
      settled.events.push({ action: 'expired', id: rec.id, head: rec.head, reason: 'its branch never reached the remote' });
    }
  }
  const live = new Set(listLocalPrs(cwd).map((r) => r.head));
  const timers = frozen ? [] : sweepRemoteTimers({ cwd, remote: REMOTE, liveHeads: live });
  return {
    at: now(),
    frozen: frozen ?? null,
    events: settled.events.map(({ record, warnings, ...e }) => ({ ...e, ...(record ? { check: record.check, message: record.message } : {}) })),
    deleted,
    expiredBranches: timers.map((t) => t.branch),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// People. The server has its own accounts: an identity ("Name <email>", the same form git uses) and a token.
// Only a hash of the token is stored. Behind an SSO proxy, --auth-header takes the identity from a trusted header instead.

const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
const sameHash = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function normalizeIdent(text) {
  const t = String(text ?? '').trim();
  const { name, email } = parseIdent(t);
  if (/^[^\s<>@]+@[^\s<>@]+$/.test(t)) return `${t.split('@')[0]} <${t.toLowerCase()}>`;
  if (!email || !/^[^\s<>@]+@[^\s<>@]+$/.test(email) || !name) throw new Error(`"${t}" is not an identity: use "Name <email>", like git`);
  return `${name} <${email}>`;
}

export function listUsers(dataDir) {
  return readJson(paths(dataDir).users, { users: [] }).users;
}

export function addUser(dataDir, identity) {
  const ident = normalizeIdent(identity);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const users = listUsers(dataDir).filter((u) => parseIdent(u.ident).email !== parseIdent(ident).email);
  const token = `sg_${randomBytes(24).toString('base64url')}`;
  users.push({ ident, tokenHash: hashToken(token), createdAt: now() });
  writeJson(paths(dataDir).users, { users });
  return { ident, token };
}

export function removeUser(dataDir, who) {
  const email = (who.includes('<') ? parseIdent(who).email : who).trim().toLowerCase();
  const users = listUsers(dataDir);
  const kept = users.filter((u) => parseIdent(u.ident).email !== email);
  writeJson(paths(dataDir).users, { users: kept });
  return users.length - kept.length;
}

function userForToken(dataDir, token) {
  if (!token || !String(token).startsWith('sg_')) return null;
  const h = hashToken(token);
  return listUsers(dataDir).find((u) => sameHash(u.tokenHash, h))?.ident ?? null;
}

const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
};

// ---------------------------------------------------------------------------------------------------------------
// HTTP

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.json': 'application/json', '.ico': 'image/x-icon',
};
const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";
const COOKIE = 'snapgit_session';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Errors from the engine that mean "you can't do that" (409) rather than "the server broke" (500). */
const statusOf = (e) => e.status ?? (/not a reviewer|cannot review your own|only the sender|cannot approve your own/.test(e.message) ? 403
  : /is gone|not found|no merge on record/.test(e.message) ? 404
  : /already|too late|burned out|past its deadline|does not touch|life left/.test(e.message) ? 409
  : /could not reach|cannot reach/.test(e.message) ? 502 : 500);

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers,
  });
  res.end(data);
}

async function bodyOf(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, 'request too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'body must be JSON'); }
}

function serveStatic(req, res) {
  let path;
  try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(res, 400, 'bad path'); }
  if (path === '/') path = '/index.html';
  if (!extname(path)) path += '.html'; // clean URLs: /metrics, /setup
  const file = normalize(join(WEB, path));
  if (!file.startsWith(WEB) || file.includes(`${sep}api${sep}`) || !TYPES[extname(file)] || !existsSync(file) || !statSync(file).isFile()) {
    return send(res, 404, 'not found');
  }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)], 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache',
  });
  res.end(readFileSync(file));
}

/** A PR as the page sees it. The changed code goes only to whoever opened it: the server enforces what GitHub mode can only ask. */
function view(rec, me, cwd) {
  const receipt = readBlobRef(`refs/snapgit/receipt/${rec.id}`, cwd);
  const rejection = readBlobRef(`refs/snapgit/reject/${rec.id}`, cwd);
  const approval = readBlobRef(`refs/snapgit/approve/${rec.id}`, cwd);
  const canRead = !!(receipt && me && receipt.opener === me);
  const { patch, stat, ...meta } = rec;
  return {
    record: { ...meta, ...(canRead ? { patch, stat } : { patch: '', stat: '' }) },
    receipt, rejection, approval, canRead,
    branchPushed: branchExists(rec.head, cwd),
    mergesAt: Math.min(rec.expiresAt, receipt ? receipt.openedAt + fuseOf(rec) : Infinity),
  };
}

/**
 * Start the server: mirror, claim, the settle loop (in a child process, so a slow CI check never blocks the page),
 * and HTTP. Resolves to { server, url, stop }.
 */
export async function startServer({ dataDir, url, port = 8787, host = '127.0.0.1', everyMs = 5000, publicUrl = null, authHeader = null, secureCookies = false, log = () => {} }) {
  const cwd = initData({ dataDir, url });
  if (publicUrl) writeJson(paths(dataDir).config, { ...serverConfig(dataDir), publicUrl });
  sync(cwd);
  const label = serverConfig(dataDir).url.replace(/^[a-z+]+:\/\/([^@/]*@)?/i, '').replace(/\.git$/, '');
  const activity = [];
  let lastTick = null;
  let tickError = null;
  let reviewsSyncedAt = 0;
  const freshReviews = () => { if (Date.now() - reviewsSyncedAt > 2000) { reviewsSyncedAt = Date.now(); syncReviews(cwd); } };

  const who = (req) => {
    if (authHeader) {
      const v = req.headers[authHeader.toLowerCase()];
      if (v) { try { return normalizeIdent(Array.isArray(v) ? v[0] : v); } catch { return null; } }
    }
    const bearer = String(req.headers.authorization ?? '').match(/^Bearer\s+(\S+)$/i)?.[1];
    return userForToken(dataDir, bearer ?? cookieOf(req, COOKIE));
  };
  const needMe = (req) => {
    const me = who(req);
    if (!me) throw new HttpError(401, 'Sign in first: opening, rejecting and approving are done as you.');
    return me;
  };
  const prId = (id) => { if (!/^[0-9a-f]{8}$/.test(id)) throw new HttpError(400, 'a PR id is 8 hex characters'); return id; };

  async function api(req, res, path) {
    const method = req.method;
    if (method === 'POST') {
      // No cross-site writes: JSON only (a form can't send it without a preflight we never answer), and a same-origin Origin.
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'send JSON');
      const origin = req.headers.origin;
      let sameSite = !origin;
      try { sameSite ||= new URL(origin).host === req.headers.host; } catch { /* "null" and friends are not us */ }
      if (!sameSite) throw new HttpError(403, 'cross-site request refused');
    }
    let m;
    if (method === 'GET' && path === '/api/server') {
      return send(res, 200, {
        server: true, repo: label, me: who(req), signIn: authHeader ? 'proxy' : 'token',
        frozen: lastTick?.frozen ?? null, lastTickAt: lastTick?.at ?? null, tickError, everyMs,
      });
    }
    if (method === 'POST' && path === '/api/login') {
      const { token } = await bodyOf(req);
      const me = userForToken(dataDir, token);
      if (!me) throw new HttpError(401, 'That token is not known here. Ask whoever runs this server for one (snapgit serve user add).');
      const proto = secureCookies || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      return send(res, 200, { me }, { 'Set-Cookie': `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}${proto}` });
    }
    if (method === 'POST' && path === '/api/logout') {
      return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
    }
    if (method === 'GET' && path === '/api/prs') {
      freshReviews();
      const me = who(req);
      const prs = listLocalPrs(cwd).map((rec) => {
        const v = view(rec, me, cwd);
        return {
          id: rec.id, title: rec.title, author: rec.author, head: rec.head, base: rec.base, lines: rec.lines, fuseMs: fuseOf(rec),
          createdAt: rec.createdAt, expiresAt: rec.expiresAt, protected: !!rec.protected, branchPushed: v.branchPushed,
          openedBy: v.receipt?.opener ?? null, openedAt: v.receipt?.openedAt ?? null, rejectedBy: v.rejection?.rejector ?? null,
          approvedBy: v.approval?.approver ?? null, mergesAt: v.receipt ? v.mergesAt : null,
        };
      }).sort((a, b) => b.createdAt - a.createdAt);
      return send(res, 200, { prs, now: now() });
    }
    if (method === 'GET' && (m = path.match(/^\/api\/pr\/([^/]+)$/))) {
      freshReviews();
      const rec = listLocalPrs(cwd).find((r) => r.id === prId(m[1]));
      if (!rec) throw new HttpError(404, `PR ${m[1]} is gone: it merged, was rejected, was withdrawn, or never existed.`);
      return send(res, 200, view(rec, who(req), cwd));
    }
    if (method === 'POST' && (m = path.match(/^\/api\/pr\/([^/]+)\/(open|reject|approve)$/))) {
      const me = needMe(req);
      const id = prId(m[1]);
      const body = await bodyOf(req);
      if (m[2] === 'open') {
        const rec = listLocalPrs(cwd).find((r) => r.id === id);
        if (rec && !branchExists(rec.head, cwd)) throw new HttpError(409, `${rec.head} is not on the remote yet, so there is nothing this server could merge. The sender has to push it (git push origin ${rec.head}).`);
        const { record } = openPr(id, { cwd, remote: REMOTE, as: me });
        log(`🔥 ${me} opened PR ${id}`);
        return send(res, 200, view(record, me, cwd));
      }
      if (m[2] === 'reject') {
        rejectPr(id, { cwd, remote: REMOTE, as: me, reason: String(body.reason ?? '').slice(0, 500) });
        log(`🚫 ${me} rejected PR ${id}`);
      } else {
        approvePr(id, { cwd, remote: REMOTE, as: me });
        log(`✅ ${me} approved PR ${id}`);
      }
      const rec = listLocalPrs(cwd).find((r) => r.id === id);
      return send(res, 200, rec ? view(rec, me, cwd) : { ok: true });
    }
    if (method === 'GET' && path === '/api/merged') {
      return send(res, 200, { merged: listMerged(cwd).slice(0, 20).map(({ preBase, ...m }) => m) });
    }
    if (method === 'POST' && (m = path.match(/^\/api\/merged\/([^/]+)\/undo$/))) {
      const me = needMe(req);
      const r = undoPr(prId(m[1]), { cwd, remote: REMOTE, push: true, strict: true });
      log(`↩️ ${me} undid PR ${m[1]}`);
      return send(res, 200, r);
    }
    if (method === 'GET' && path === '/api/activity') {
      return send(res, 200, { activity });
    }
    throw new HttpError(404, 'no such endpoint');
  }

  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (path.startsWith('/api/')) return await api(req, res, path);
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return serveStatic(req, res);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : statusOf(e);
      if (status >= 500) log(`error: ${req.method} ${path}: ${e.message}`);
      return send(res, status, { error: e.message });
    }
  });

  // The settle loop runs `snapgit serve tick` as a child, one at a time.
  let stopped = false;
  let timer = null;
  let child = null;
  const loop = () => {
    if (stopped) return;
    const args = [BIN, 'serve', 'tick', '--data', dataDir, '--json', ...(publicUrl ? ['--public-url', publicUrl] : [])];
    child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let outText = '';
    let errText = '';
    child.stdout.on('data', (d) => { outText += d; });
    child.stderr.on('data', (d) => { errText += d; });
    child.on('close', (code) => {
      child = null;
      if (code === 0) {
        try {
          lastTick = JSON.parse(outText);
          tickError = null;
          for (const e of lastTick.events) {
            if (e.action === 'hold') continue;
            activity.unshift({ at: lastTick.at, ...e });
            log(describe(e));
          }
          for (const b of [...lastTick.deleted, ...lastTick.expiredBranches]) log(`👻 deleted ${b} on the remote`);
          activity.splice(50);
        } catch { tickError = 'unreadable tick output'; }
      } else {
        tickError = errText.trim().split('\n').pop() || `tick exited ${code}`;
        log(`tick failed: ${tickError}`);
      }
      if (!stopped) timer = setTimeout(loop, everyMs);
    });
  };

  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, ok); });
  const addr = server.address();
  const localUrl = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;
  publishClaim({ cwd, remote: REMOTE, url: publicUrl ?? localUrl });
  loop();
  return {
    server,
    url: localUrl,
    stop: () => new Promise((ok) => { stopped = true; clearTimeout(timer); child?.kill(); server.close(() => ok()); server.closeAllConnections?.(); }),
  };
}

export function describe(e) {
  switch (e.action) {
    case 'merged': return `🔀 PR ${e.id}: ${e.head} merged into ${e.base}${e.checks ? ` (${e.checks} CI check${e.checks > 1 ? 's' : ''} passed)` : ''}${e.pushed ? ', pushed' : ''}`;
    case 'rejected': return `🚫 PR ${e.id} rejected by ${e.by}${e.reason ? `: "${e.reason}"` : ''}`;
    case 'expired': return `💨 PR ${e.id} (${e.head}) expired: ${e.reason ?? 'nobody opened it'}`;
    case 'shamed': return `😬 PR ${e.id} (${e.head}) failed CI${e.check ? ` ("${e.check}")` : ''}; its branch self-destructed`;
    case 'withdrawn': return `🗑️ PR ${e.id} was withdrawn`;
    case 'reset': return `🔄 PR ${e.id}: new commits on ${e.head}, the fuse went out`;
    default: return `${e.action} ${e.id ?? ''}`.trim();
  }
}

export { dropClaim, REMOTE };

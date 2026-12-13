import { git, run } from './git.js';
import { now } from './time.js';

// A snapgit server that settles a remote's PRs says so with refs/snapgit/server on that remote, a JSON blob
// { url, since }. Laptops that see it leave those PRs to the server instead of racing it to the merge, and
// `pr send` can print the review link. No ref means the old behavior: the sender's own sweep settles.
const REF = 'refs/snapgit/server';
const SCRATCH = 'refs/snapgit-remote/server';

export function publishClaim({ cwd, remote, url }) {
  const blob = git(['hash-object', '-w', '--stdin'], { cwd, input: JSON.stringify({ url: url || null, since: now() }) });
  return run(['push', '--force', remote, `${blob}:${REF}`], { cwd }).ok;
}

export function dropClaim({ cwd, remote }) {
  return run(['push', remote, '--delete', REF], { cwd }).ok;
}

/** { url, since } when a server settles PRs on this remote; null when none does, or it can't be told. */
export function claimOf({ cwd, remote }) {
  const ls = run(['ls-remote', remote, REF], { cwd });
  if (!ls.ok || !ls.out.trim()) return null;
  if (!run(['fetch', '--quiet', remote, `+${REF}:${SCRATCH}`], { cwd }).ok) return { url: null, since: null };
  try {
    const data = JSON.parse(git(['cat-file', 'blob', SCRATCH], { cwd }));
    return { url: typeof data.url === 'string' ? data.url : null, since: data.since ?? null };
  } catch {
    return { url: null, since: null };
  } finally {
    run(['update-ref', '-d', SCRATCH], { cwd });
  }
}

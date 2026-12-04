'use strict';
const { execFile } = require('child_process');

const TICKET_RE = /^GEEK-\d{5}$/;
const MAX_COMMIT_LEN = 100;

// "GEEK-12345: Ticket summary" on one line, never over 100 characters.
// Long summaries are cut at a word boundary and end with "...".
function commitMessage(key, summary, max = MAX_COMMIT_LEN) {
  const clean = String(summary || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Implementation';
  const prefix = `${key}: `;
  const full = prefix + clean;
  if (full.length <= max) return full;
  const room = max - prefix.length - 3;
  let cut = clean.slice(0, room);
  const space = cut.lastIndexOf(' ');
  if (space > room * 0.6) cut = cut.slice(0, space);
  return prefix + cut.replace(/[\s.,;:!?-]+$/, '') + '...';
}
const SAFE_REF = /^[A-Za-z0-9._\/-]+$/;
// Never checked out for work, merged into, committed on or pushed by FANG.
const PROTECTED = /^(main|master|develop|staging|production|prod)$/i;
// A PR head branch FANG may work on: a plain branch name that isn't protected.
function workBranch(b) { return SAFE_REF.test(b) && !b.startsWith('-') && !b.includes('..') && !PROTECTED.test(b); }

// FANG's only way to run git. Only the exact commands below get through,
// whatever calls this. Agents never use it; the hook blocks them from git writes.
function assertAllowed(args) {
  const [cmd, ...rest] = args;
  const ok = (() => {
    switch (cmd) {
      case 'fetch': return rest.every((a) => ['--all', '--prune', '--quiet', 'origin'].includes(a) || SAFE_REF.test(a));
      case 'status': return rest.length === 1 && rest[0] === '--porcelain';
      case 'remote': return rest[0] === 'get-url' && rest.length === 2;
      case 'rev-parse': return rest.every((a) => a.startsWith('--') || SAFE_REF.test(a));
      case 'show-ref': return rest[0] === '--verify' && rest[1] === '--quiet' && rest.length === 3 && SAFE_REF.test(rest[2]);
      case 'branch': return rest.length === 1 && rest[0] === '--show-current';
      case 'checkout':
        // Switch to an existing work branch, or create one without tracking: a
        // ticket branch from origin/<base>, or a PR branch from its own origin copy.
        if (rest.length === 1) return workBranch(rest[0]);
        return rest.length === 4 && rest[0] === '--no-track' && rest[1] === '-b' && workBranch(rest[2]) && /^origin\/[A-Za-z0-9._\/-]+$/.test(rest[3])
          && (TICKET_RE.test(rest[2]) || rest[3] === `origin/${rest[2]}`);
      // Merging is only ever: catch up with the branch's own remote copy, or bring
      // origin/<base> in without committing so conflicts can be resolved first.
      case 'merge':
        if (rest.length === 1) return rest[0] === '--abort';
        if (rest.length === 2 && rest[0] === '--ff-only') return /^origin\/[A-Za-z0-9._\/-]+$/.test(rest[1]);
        return rest.length === 3 && rest[0] === '--no-ff' && rest[1] === '--no-commit' && /^origin\/[A-Za-z0-9._\/-]+$/.test(rest[2]);
      // Read one file at a ref, e.g. origin/GEEK-12345:src/a.js.
      case 'show': return rest.length === 1 && /^origin\/[A-Za-z0-9._\/-]+:[^\s]+$/.test(rest[0]) && !rest[0].includes('..');
      // Shipping (FANG only, never agents): stage everything, plain commit, and
      // push the ticket branch to the same-named remote branch. No force, no
      // amend, no other branch.
      case 'add': return rest.length === 1 && rest[0] === '-A';
      case 'diff': return (rest.length === 2 && rest[0] === '--cached' && rest[1] === '--name-only')
        || (rest.length === 1 && rest[0] === '--name-only')
        || (rest.length === 2 && rest[0] === '--name-only' && rest[1] === '--diff-filter=U');
      // One line, 1–100 characters, so commit-message checks in CI pass.
      case 'commit': return rest.length === 2 && rest[0] === '-m' && rest[1].trim().length > 0 && !rest[1].startsWith('-')
        && rest[1].length <= MAX_COMMIT_LEN && !/[\r\n]/.test(rest[1]);
      case 'push': {
        if (rest.length !== 2 || rest[0] !== 'origin') return false;
        const m = rest[1].match(/^([A-Za-z0-9._\/-]+):refs\/heads\/([A-Za-z0-9._\/-]+)$/);
        return Boolean(m && m[1] === m[2] && workBranch(m[1]));
      }
      default: return false;
    }
  })();
  if (!ok) throw new Error(`Blocked git command: git ${args.join(' ')}`);
}

function git(cwd, args, { timeout = 120000 } = {}) {
  assertAllowed(args);
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout; err.stderr = stderr;
        err.message = (stderr || err.message || '').trim() || `git ${args[0]} failed`;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

class DirtyTreeError extends Error {
  constructor(files) {
    super('The repository has uncommitted changes. Commit or stash them yourself, then retry.');
    this.code = 'DIRTY';
    this.files = files;
  }
}

async function dirtyFiles(repo) {
  const out = await git(repo, ['status', '--porcelain']);
  return out.split('\n').map((l) => l.trimEnd()).filter(Boolean);
}

async function createTicketBranch(repo, key, base = 'develop') {
  if (!TICKET_RE.test(key)) throw new Error(`"${key}" isn't a GEEK-##### ticket key.`);
  const dirty = await dirtyFiles(repo);
  if (dirty.length) throw new DirtyTreeError(dirty);
  await git(repo, ['fetch', 'origin', '--prune']);
  try {
    await git(repo, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${base}`]);
  } catch (_) {
    throw new Error(`origin/${base} doesn't exist in this repository.`);
  }
  let exists = true;
  try { await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${key}`]); } catch (_) { exists = false; }
  if (exists) {
    await git(repo, ['checkout', key]);
    return { branch: key, created: false };
  }
  await git(repo, ['checkout', '--no-track', '-b', key, `origin/${base}`]);
  return { branch: key, created: true };
}

async function currentBranch(repo) { return (await git(repo, ['branch', '--show-current'])).trim(); }

// Files that look like secrets never get committed by FANG.
const SECRET_FILE = /^(\.env(\..+)?|.+\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)(\..+)?|credentials(\.json)?|.*secret.*|.*\.sqlite3?|.*\.db)$/i;
const SAFE_EXAMPLE = /^\.env\.(example|sample|dist|template)$/i;

function porcelainPaths(lines) {
  return lines.map((l) => l.slice(3)).map((p) => (p.includes(' -> ') ? p.split(' -> ')[1] : p)).map((p) => p.replace(/^"|"$/g, ''));
}

class SecretFilesError extends Error {
  constructor(files) {
    super(`FANG won't commit files that look like secrets: ${files.join(', ')}. Remove them or add them to .gitignore, then retry.`);
    this.code = 'SECRETS';
    this.files = files;
  }
}

// Commit everything on the work branch and push only that branch.
async function commitAndPush(repo, key, message) {
  if (!workBranch(key)) throw new Error(`FANG never commits on or pushes "${key}".`);
  const cur = await currentBranch(repo);
  if (cur !== key) throw new Error(`The repo is on "${cur}", not ${key}. Nothing was committed or pushed.`);
  const changed = await dirtyFiles(repo);
  if (changed.length) {
    const risky = porcelainPaths(changed).filter((p) => { const b = p.split('/').pop(); return SECRET_FILE.test(b) && !SAFE_EXAMPLE.test(b); });
    if (risky.length) throw new SecretFilesError(risky);
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-m', message]);
  }
  await git(repo, ['push', 'origin', `${key}:refs/heads/${key}`]);
  const sha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  return { committed: changed.length > 0, sha, files: porcelainPaths(changed) };
}

// Check out a PR's head branch at exactly what's on GitHub. Local commits that
// aren't pushed stop it, so FANG never pushes or drops work it didn't make.
async function checkoutPRBranch(repo, branch) {
  if (!workBranch(branch)) throw new Error(`FANG doesn't work on "${branch}". It never touches develop or main.`);
  const dirty = await dirtyFiles(repo);
  if (dirty.length) throw new DirtyTreeError(dirty);
  await git(repo, ['fetch', 'origin', '--prune']);
  let exists = true;
  try { await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); } catch (_) { exists = false; }
  if (!exists) return git(repo, ['checkout', '--no-track', '-b', branch, `origin/${branch}`]);
  await git(repo, ['checkout', branch]);
  try { await git(repo, ['merge', '--ff-only', `origin/${branch}`]); } catch (_) { /* diverged, caught below */ }
  const [local, remote] = await Promise.all([git(repo, ['rev-parse', 'HEAD']), git(repo, ['rev-parse', `origin/${branch}`])]);
  if (local.trim() !== remote.trim()) throw new Error(`Your local ${branch} has commits that aren't on GitHub. Push or drop them yourself, then retry.`);
}

async function conflictedFiles(repo) {
  return (await git(repo, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);
}

// Files changed in the working tree since the merge started (or since HEAD).
async function changedFiles(repo) {
  return (await git(repo, ['diff', '--name-only'])).split('\n').filter(Boolean);
}

async function merging(repo) {
  try { await git(repo, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']); return true; } catch (_) { return false; }
}

// Bring origin/<base> into the current branch without committing.
// merging=false means it was already up to date.
async function startMerge(repo, base) {
  try { await git(repo, ['merge', '--no-ff', '--no-commit', `origin/${base}`]); } catch (e) {
    if (!(await merging(repo))) throw e;
  }
  return { merging: await merging(repo), conflicts: await conflictedFiles(repo) };
}

async function abortMerge(repo) {
  if (await merging(repo)) await git(repo, ['merge', '--abort']);
}

module.exports = { git, workBranch, PROTECTED, checkoutPRBranch, conflictedFiles, changedFiles, startMerge, abortMerge, assertAllowed, commitMessage, MAX_COMMIT_LEN, createTicketBranch, dirtyFiles, currentBranch, commitAndPush, DirtyTreeError, SecretFilesError, TICKET_RE };

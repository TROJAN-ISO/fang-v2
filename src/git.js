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
        // Switch to an existing ticket branch, or create one from origin/<base>
        // without tracking, so a later plain `git push` can never land on develop.
        if (rest.length === 1) return TICKET_RE.test(rest[0]);
        return rest.length === 4 && rest[0] === '--no-track' && rest[1] === '-b' && TICKET_RE.test(rest[2]) && /^origin\/[A-Za-z0-9._\/-]+$/.test(rest[3]);
      // Shipping (FANG only, never agents): stage everything, plain commit, and
      // push the ticket branch to the same-named remote branch. No force, no
      // amend, no other branch.
      case 'add': return rest.length === 1 && rest[0] === '-A';
      case 'diff': return rest.length === 2 && rest[0] === '--cached' && rest[1] === '--name-only';
      // One line, 1–100 characters, so commit-message checks in CI pass.
      case 'commit': return rest.length === 2 && rest[0] === '-m' && rest[1].trim().length > 0 && !rest[1].startsWith('-')
        && rest[1].length <= MAX_COMMIT_LEN && !/[\r\n]/.test(rest[1]);
      case 'push': {
        if (rest.length !== 2 || rest[0] !== 'origin') return false;
        const m = rest[1].match(/^(GEEK-\d{5}):refs\/heads\/(GEEK-\d{5})$/);
        return Boolean(m && m[1] === m[2]);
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

// Commit everything on the ticket branch and push only that branch.
async function commitAndPush(repo, key, message) {
  if (!TICKET_RE.test(key)) throw new Error(`"${key}" isn't a GEEK-##### ticket key.`);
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

module.exports = { git, assertAllowed, commitMessage, MAX_COMMIT_LEN, createTicketBranch, dirtyFiles, currentBranch, commitAndPush, DirtyTreeError, SecretFilesError, TICKET_RE };

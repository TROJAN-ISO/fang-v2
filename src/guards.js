'use strict';
const path = require('path');
const fs = require('fs');

// Read-only commands Raphael may always run.
const BASE_SAFE = [
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'pwd', 'echo', 'which', 'sort', 'uniq', 'tree', 'file', 'stat', 'du',
  'git status', 'git diff', 'git log', 'git show', 'git blame', 'git grep', 'git ls-files', 'git rev-parse', 'git branch --show-current',
  'node --version', 'node -v', 'php --version', 'php -v', 'python --version', 'python3 --version'
];

const DESTRUCTIVE = [
  [/\bgit\s+(commit|push|reset|clean|rebase|merge|pull|stash|cherry-pick|revert|tag|am|apply|rm|mv|restore|switch|checkout|worktree|filter-branch|update-ref|gc|prune)\b/i, 'git commands that change history or files are FANG-only. No commit, no push.'],
  [/\bgit\s+branch\s+(-d|-D|--delete|-m|-M|--move|-f|--force)\b/i, 'Changing branches is FANG-only.'],
  [/\b(migrate|migration|migrations)\b/i, 'Migrations are never run by an agent. Report it as BLOCKED so the developer runs it on a local DB.'],
  [/\b(db:seed|db:wipe|db:drop|db:reset|db:create|db:setup|seed|seeder|seeders|fixtures:load)\b/i, 'Seeding or resetting a database is never run by an agent.'],
  [/\bprisma\s+(db\s+push|migrate)\b/i, 'Prisma schema changes are never run by an agent.'],
  [/\b(drop\s+(table|database|schema)|truncate\s+table|truncate\b|delete\s+from|alter\s+table|update\s+\w+\s+set)\b/i, 'Data-changing SQL is never run by an agent.'],
  [/\b(mysql|psql|mongo|mongosh|redis-cli|sqlcmd|sqlite3)\b/i, 'Database clients are never run by an agent.'],
  [/\brm\s+(-[a-z]*[rf][a-z]*\s+|--recursive|--force)/i, 'Recursive or forced deletes are blocked.'],
  [/\b(npm\s+(i|install|ci|add|uninstall|update)|yarn\s+(add|install|remove|upgrade)|pnpm\s+(add|install|i|remove|update)|pip3?\s+install|composer\s+(install|require|update|remove)|bundle\s+(install|update)|go\s+get|cargo\s+add)\b/i, 'Dependency installs are blocked. Note the dependency in your result instead.'],
  [/\b(docker|docker-compose|kubectl|helm|terraform|aws|gcloud|az|heroku|vercel|netlify|firebase|ssh|scp|rsync)\b/i, 'Infrastructure and remote tools are blocked.'],
  [/\b(curl|wget|http|httpie)\b/i, 'Network requests are blocked.'],
  [/\b(sudo|chmod|chown|kill|pkill|shutdown|reboot)\b/i, 'System commands are blocked.'],
  [/\b(prod|production)\b/i, 'Anything mentioning production is blocked.']
];

const VIEWERS = [
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'pwd', 'echo', 'which', 'sort', 'uniq', 'tree', 'file', 'stat', 'du',
  'git status', 'git diff', 'git log', 'git show', 'git blame', 'git grep', 'git ls-files', 'git rev-parse', 'git branch --show-current'
];

const TEST_LIKE = /\b(test|tests|phpunit|pest|jest|vitest|mocha|ava|pytest|rspec|go\s+test|cargo\s+test|dotnet\s+test|playwright|cypress)\b/i;
const CHAINING = [/`/, /\$\(/, /;/, /&&/, /\|\|/, />/, /<\(/, /\r|\n/, /(^|[^|])&($|[^&])/];

function startsWithCmd(seg, cmd) { return seg === cmd || seg.startsWith(cmd + ' '); }

// cfg: { profile, testsEnabled, testsReason, testCommands[], safeCommands[], extraSafe[], writeRoots[] }
function checkBash(command, cfg) {
  const cmd = String(command || '').trim();
  if (!cmd) return { ok: true };
  for (const re of CHAINING) {
    if (re.test(cmd)) return { ok: false, reason: 'Run one command at a time: no ;, &&, ||, &, redirects, backticks or $( ). Use the working directory you are in.' };
  }
  const segments = cmd.split('|').map((s) => s.trim()).filter(Boolean);
  const tests = cfg.testCommands || [];
  const safe = [...BASE_SAFE, ...(cfg.safeCommands || []), ...(cfg.extraSafe || [])];
  for (const seg of segments) {
    const isAllowlistedTest = tests.some((t) => startsWithCmd(seg, t));
    // Viewers only read, so words in their arguments ("grep migration") are fine.
    if (VIEWERS.some((v) => startsWithCmd(seg, v))) {
      if (/\s(-o|--output)(=|\s|$)/.test(seg)) return { ok: false, reason: 'Writing output to files from the shell is blocked.' };
      continue;
    }
    if (startsWithCmd(seg, 'find')) {
      if (/\s-(delete|exec|execdir|ok|fprint|fls)\b/i.test(seg)) return { ok: false, reason: 'find with -delete or -exec is blocked.' };
      continue;
    }
    for (const [re, reason] of DESTRUCTIVE) {
      if (re.test(seg)) return { ok: false, reason };
    }
    if (isAllowlistedTest) {
      if (!cfg.testsEnabled) return { ok: false, reason: `Tests are off for this repo: ${cfg.testsReason || 'the database is not local'}. Skip them and say so in your result.` };
      continue;
    }
    if (TEST_LIKE.test(seg)) return { ok: false, reason: 'This test command is not on the allowlist for this repo. Skip it and list it under testsSkipped.' };
    if (!safe.some((s) => startsWithCmd(seg, s))) {
      return { ok: false, reason: `"${seg.split(' ')[0]}" is not on the allowed list. If the ticket truly needs it, finish with status "blocked" and explain what the developer should run.` };
    }
  }
  return { ok: true };
}

function isInside(file, root) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkWrite(filePath, cfg) {
  if (!filePath) return { ok: true };
  const base = path.basename(filePath);
  if (/^\.env(\..+)?$/i.test(base) && !/^\.env\.(example|sample|dist|template)$/i.test(base)) {
    return { ok: false, reason: 'Editing .env files is blocked. Describe the needed setting in your result.' };
  }
  const roots = cfg.writeRoots || [];
  if (!roots.some((r) => isInside(filePath, r))) return { ok: false, reason: `Writing outside ${roots.join(' or ') || 'the allowed folders'} is blocked.` };
  return { ok: true };
}

function decide(input, cfg) {
  const tool = input.tool_name;
  const ti = input.tool_input || {};
  if (tool === 'Bash' || tool === 'PowerShell') return checkBash(ti.command, cfg);
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) return checkWrite(ti.file_path || ti.notebook_path, cfg);
  return { ok: true };
}

// Tests only run when the repo's own .env points its database at this machine
// (or a host you listed as a test host).
function dbHostCheck(repoPath, testHosts = []) {
  const local = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', 'host.docker.internal', ...testHosts.map((h) => h.toLowerCase())]);
  const file = path.join(repoPath, '.env');
  if (!fs.existsSync(file)) return { ok: true, reason: 'no .env in repo' };
  const text = fs.readFileSync(file, 'utf8');
  const hosts = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(DB_HOST|DATABASE_HOST|MYSQL_HOST|POSTGRES_HOST|PGHOST|MONGO_HOST|REDIS_HOST)\s*=\s*["']?([^"'\s#]+)/i);
    if (m) hosts.push(m[2]);
    const u = line.match(/^\s*(DATABASE_URL|DB_URL|MONGO_URI|MONGODB_URI|REDIS_URL)\s*=\s*["']?([^"'\s#]+)/i);
    if (u) {
      try { hosts.push(new URL(u[2]).hostname); } catch (_) { hosts.push(u[2]); }
    }
  }
  const remote = hosts.filter((h) => !local.has(String(h).toLowerCase().replace(/^\[|\]$/g, '')));
  if (remote.length) return { ok: false, reason: `the repo's .env points to ${remote.join(', ')}` };
  return { ok: true, reason: hosts.length ? 'database is local' : 'no database host in .env' };
}

// Remove anything secret-looking from the environment Claude Code runs in, so
// agents can't see FANG's tokens or production credentials.
const SECRET_ENV = /(PROD|PRODUCTION|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE|CREDENTIAL|DATABASE_URL|^DB_|_DB_|AWS_|GCP_|GOOGLE_APPLICATION|AZURE_|JIRA_|GITHUB_|GH_|NPM_TOKEN|STRIPE|SENTRY_AUTH)/i;
function sanitizeEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(ANTHROPIC_|CLAUDE_)/.test(k) || !SECRET_ENV.test(k)) out[k] = v;
  }
  return out;
}

module.exports = { checkBash, checkWrite, decide, dbHostCheck, sanitizeEnv, BASE_SAFE };

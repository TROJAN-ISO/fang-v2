'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkBash, checkWrite, dbHostCheck, sanitizeEnv, decide } = require('../src/guards');

const cfg = { testsEnabled: true, testCommands: ['npm test', 'php artisan test'], safeCommands: ['npm run lint'], writeRoots: ['/repo'] };
const ok = (c, x = cfg) => assert.equal(checkBash(c, x).ok, true, `expected allowed: ${c}`);
const no = (c, x = cfg) => assert.equal(checkBash(c, x).ok, false, `expected blocked: ${c}`);

test('read-only commands pass, even with scary words in arguments', () => {
  ['ls -la', 'git status', 'git diff origin/develop', 'grep -rn migration src', 'cat README.md', 'git log --oneline -5', 'rg prod config', 'npm run lint', 'git diff | head -50'].forEach((c) => ok(c));
});
test('git writes are blocked', () => {
  ['git commit -m x', 'git push origin HEAD', 'git reset --hard', 'git checkout -- file', 'git stash', 'git branch -D x', 'git clean -fd', 'git pull'].forEach((c) => no(c));
});
test('destructive and database commands are blocked', () => {
  ['php artisan migrate', 'php artisan migrate:fresh', 'npx prisma db push', 'npm run db:seed', 'mysql -u root', 'psql', 'rm -rf src', 'find . -delete', 'npm install lodash', 'composer require x', 'curl https://x', 'docker compose down -v', 'sudo rm x', 'NODE_ENV=production node app.js'].forEach((c) => no(c));
});
test('chaining and redirects are blocked', () => {
  ['ls; rm x', 'ls && git push', 'echo $(whoami)', 'echo `id`', 'cat a > b', 'npm test &', 'git diff --output=x.patch'].forEach((c) => no(c));
});
test('tests: allowlist only, and off when DB is not local', () => {
  ok('npm test');
  ok('php artisan test --filter UserTest');
  no('npx jest');
  no('npm test', { ...cfg, testsEnabled: false });
  no('python manage.py runserver');
});
test('writes: inside repo only, never .env', () => {
  assert.equal(checkWrite('/repo/src/a.js', cfg).ok, true);
  assert.equal(checkWrite('/etc/passwd', cfg).ok, false);
  assert.equal(checkWrite('/repo/../x', cfg).ok, false);
  assert.equal(checkWrite('/repo/.env', cfg).ok, false);
  assert.equal(checkWrite('/repo/.env.production', cfg).ok, false);
  assert.equal(checkWrite('/repo/.env.example', cfg).ok, true);
  assert.equal(decide({ tool_name: 'Edit', tool_input: { file_path: '/elsewhere/a' } }, cfg).ok, false);
  assert.equal(decide({ tool_name: 'Read', tool_input: { file_path: '/elsewhere/a' } }, cfg).ok, true);
});
test('DB host check reads the repo .env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbh-'));
  assert.equal(dbHostCheck(dir).ok, true);
  fs.writeFileSync(path.join(dir, '.env'), 'DB_HOST=127.0.0.1\nREDIS_URL=redis://localhost:6379\n');
  assert.equal(dbHostCheck(dir).ok, true);
  fs.writeFileSync(path.join(dir, '.env'), 'DATABASE_URL=postgres://u:p@prod-db.internal:5432/app\n');
  const r = dbHostCheck(dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /prod-db.internal/);
  fs.writeFileSync(path.join(dir, '.env'), 'DB_HOST=mysql\n');
  assert.equal(dbHostCheck(dir).ok, false);
  assert.equal(dbHostCheck(dir, ['mysql']).ok, true);
});
test('secrets are stripped from agent environment', () => {
  const env = sanitizeEnv({ PATH: '/bin', HOME: '/h', JIRA_API_TOKEN: 'x', GITHUB_TOKEN: 'x', DB_PASSWORD: 'x', DATABASE_URL: 'x', AWS_SECRET_ACCESS_KEY: 'x', PROD_DB_HOST: 'x', ANTHROPIC_API_KEY: 'keep', CLAUDE_CODE_X: 'keep' });
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_X', 'HOME', 'PATH']);
});

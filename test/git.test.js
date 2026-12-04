'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createTicketBranch, assertAllowed, commitAndPush, commitMessage } = require('../src/git');
const { scanAndFetch, detectRepo, slugFromRemote } = require('../src/repos');
const { makeRepo, sh } = require('./helpers');

test('git wrapper refuses anything that writes history', () => {
  for (const a of [['commit', '--amend', '-m', 'x'], ['commit', '-am', 'x'], ['push'], ['push', 'origin', 'develop'], ['push', '--force', 'origin', 'GEEK-12345:refs/heads/GEEK-12345'],
    ['push', 'origin', 'GEEK-12345:refs/heads/develop'], ['push', 'origin', 'GEEK-12345:refs/heads/GEEK-99999'], ['push', 'origin', ':refs/heads/GEEK-12345'], ['add', '.'], ['reset', '--hard'], ['checkout', '-b', 'GEEK-12345', 'origin/develop'], ['checkout', 'main'], ['merge', 'x'], ['branch', '-D', 'x']]) {
    assert.throws(() => assertAllowed(a), /Blocked git command/, a.join(' '));
  }
  assertAllowed(['checkout', '--no-track', '-b', 'GEEK-12345', 'origin/develop']);
  assertAllowed(['fetch', '--all', '--prune', '--quiet']);
  assertAllowed(['push', 'origin', 'GEEK-12345:refs/heads/GEEK-12345']);
  assertAllowed(['commit', '-m', 'GEEK-12345: Add greeting']);
  assertAllowed(['add', '-A']);
});

test('branch from origin/develop without tracking, reuse if it exists, stop on dirty tree', async () => {
  const { repo, origin } = makeRepo();
  // Someone pushes to develop after the clone: the branch must include it.
  const other = path.join(path.dirname(repo), '..', 'other');
  sh(`git clone -q -b develop ${origin} ${other}`);
  fs.writeFileSync(path.join(other, 'new.txt'), 'x');
  sh('git add . && git commit -q -m newer && git push -q origin develop', other);

  const r = await createTicketBranch(repo, 'GEEK-12345');
  assert.deepEqual(r, { branch: 'GEEK-12345', created: true });
  assert.equal(sh('git branch --show-current', repo), 'GEEK-12345');
  assert.ok(fs.existsSync(path.join(repo, 'new.txt')), 'branch starts from fresh origin/develop');
  assert.throws(() => sh('git rev-parse --abbrev-ref @{u}', repo), 'no upstream, so a plain push cannot hit develop');

  const again = await createTicketBranch(repo, 'GEEK-12345');
  assert.equal(again.created, false);

  fs.writeFileSync(path.join(repo, 'wip.txt'), 'x');
  await assert.rejects(createTicketBranch(repo, 'GEEK-12346'), (e) => e.code === 'DIRTY' && e.files.some((f) => f.includes('wip.txt')));
  await assert.rejects(createTicketBranch(repo, 'feature-x'), /isn't a GEEK/);
});

test('scan finds repos and detection prefers the repo map', async () => {
  const { root } = makeRepo('wannahookup');
  fs.mkdirSync(path.join(root, 'nested', 'starvault.tech', '.git'), { recursive: true });
  const repos = await scanAndFetch(root);
  assert.deepEqual(repos.map((r) => r.name), ['starvault.tech', 'wannahookup']);
  const map = { components: { 'Hookup Web': 'wannahookup' }, labels: {} };
  assert.equal(detectRepo({ components: ['Hookup Web'], summary: 'starvault.tech thing' }, repos, map).confidence, 'high');
  assert.equal(detectRepo({ components: [], summary: 'Fix login on starvault.tech' }, repos, map).name, 'starvault.tech');
  assert.equal(detectRepo({ components: [], summary: 'wannahookup and starvault.tech' }, repos, map).confidence, 'low');
  assert.equal(detectRepo({ components: [], summary: 'nothing' }, repos, map).confidence, 'none');
  assert.equal(slugFromRemote('git@github.com:geekeeasia/wannahookup.git'), 'geekeeasia/wannahookup');
  assert.equal(slugFromRemote('https://github.com/geekeeasia/starvault.tech'), 'geekeeasia/starvault.tech');
});

test('commitAndPush commits on the ticket branch and pushes only that branch', async () => {
  const { repo, origin } = makeRepo();
  const developBefore = sh('git rev-parse refs/heads/develop', origin);
  await assert.rejects(commitAndPush(repo, 'GEEK-12345', 'x'), /not GEEK-12345/);
  await createTicketBranch(repo, 'GEEK-12345');
  fs.writeFileSync(path.join(repo, 'app.js'), 'ok\n');
  const r = await commitAndPush(repo, 'GEEK-12345', 'GEEK-12345: Add greeting');
  assert.equal(r.committed, true);
  assert.equal(sh('git rev-parse refs/heads/GEEK-12345', origin), r.sha, 'branch is on origin');
  assert.equal(sh('git rev-parse refs/heads/develop', origin), developBefore, 'develop untouched');
  assert.equal(sh('git log -1 --format=%s', repo), 'GEEK-12345: Add greeting');

  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(repo, 'b.js'), 'x');
  await assert.rejects(commitAndPush(repo, 'GEEK-12345', 'm'), (e) => e.code === 'SECRETS' && e.files.includes('.env'));
  assert.equal(sh('git rev-parse HEAD', repo), r.sha, 'nothing committed when a secret file is present');
});

test('commit messages are one line and at most 100 characters', () => {
  assert.equal(commitMessage('GEEK-12345', 'Add greeting'), 'GEEK-12345: Add greeting');
  const long = 'Add saved-search alerts to the dashboard so users get notified when new listings match their filters across all regions';
  const m = commitMessage('GEEK-12345', long);
  assert.ok(m.length <= 100, `${m.length}: ${m}`);
  assert.ok(m.startsWith('GEEK-12345: Add saved-search alerts'));
  assert.ok(m.endsWith('...'));
  assert.ok(!/ \.\.\.$/.test(m), 'cut at a word, no dangling space');
  assert.equal(commitMessage('GEEK-12345', 'Line one\nline two\ttab'), 'GEEK-12345: Line one line two tab');
  assert.equal(commitMessage('GEEK-12345', 'x'.repeat(300)).length, 100, 'no spaces still fits');
  assert.equal(commitMessage('GEEK-12345', ''), 'GEEK-12345: Implementation');
  for (let n = 0; n < 200; n += 7) assert.ok(commitMessage('GEEK-12345', 'word '.repeat(n)).length <= 100);
  assert.throws(() => assertAllowed(['commit', '-m', 'a'.repeat(101)]), /Blocked git command/);
  assert.throws(() => assertAllowed(['commit', '-m', 'GEEK-12345: a\nb']), /Blocked git command/);
});

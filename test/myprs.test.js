'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { Pipeline } = require('../src/pipeline');
const { MyPRs } = require('../src/myprs');
const { DEFAULT_SETTINGS } = require('../src/config');
const { scanAndFetch } = require('../src/repos');
const { assertAllowed } = require('../src/git');
const { makeRepo, waitFor, sh, FAKE } = require('./helpers');

const res = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });

test('git wrapper: PR branches can be pushed, develop and main never', () => {
  assertAllowed(['push', 'origin', 'feature/login:refs/heads/feature/login']);
  assertAllowed(['checkout', '--no-track', '-b', 'feature/login', 'origin/feature/login']);
  assertAllowed(['merge', '--no-ff', '--no-commit', 'origin/develop']);
  for (const a of [['push', 'origin', 'develop:refs/heads/develop'], ['push', 'origin', 'main:refs/heads/main'], ['push', 'origin', 'Master:refs/heads/Master'],
    ['checkout', 'develop'], ['checkout', '--no-track', '-b', 'feature/x', 'origin/develop'], ['merge', 'origin/develop'], ['merge', '--no-ff', 'origin/develop'],
    ['push', 'origin', 'a:refs/heads/b'], ['push', 'origin', '-f:refs/heads/-f'], ['show', 'origin/x:../../etc/passwd']]) {
    assert.throws(() => assertAllowed(a), /Blocked git command/, a.join(' '));
  }
});

// origin has develop and feature/login; both changed app.txt, so they conflict.
async function setup({ conflict = true, threads = [] } = {}) {
  const { root, repo, origin, base } = makeRepo('wannahookup');
  const other = path.join(base, 'other');
  sh(`git clone -q -b develop ${origin} ${other}`);
  fs.writeFileSync(path.join(other, 'app.txt'), 'line one\n');
  sh('git add . && git commit -q -m app && git push -q origin develop', other);
  sh('git checkout -q -b feature/login', other);
  fs.writeFileSync(path.join(other, 'app.txt'), 'line one\nbranch line\n');
  sh('git commit -q -am branch && git push -q origin feature/login', other);
  if (conflict) {
    sh('git checkout -q develop', other);
    fs.writeFileSync(path.join(other, 'app.txt'), 'line one\ndevelop line\n');
    fs.writeFileSync(path.join(other, 'dev-only.txt'), 'from develop\n');
    sh('git add . && git commit -q -m dev && git push -q origin develop', other);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fang-mine-'));
  process.env.FAKE_RECORD = path.join(dir, 'calls.jsonl');
  const store = new Store(path.join(dir, 'state.json'));
  const settings = { ...DEFAULT_SETTINGS, repoRoot: root };
  const env = { GITHUB_TOKEN: 't', GITHUB_ORG: 'geekeeasia', CLAUDE_BIN: FAKE };
  const pipeline = new Pipeline({ store, getSettings: () => settings, getEnv: () => env });
  const mine = new MyPRs({ store, getSettings: () => settings, getEnv: () => env, pipeline });
  store.state.repos = (await scanAndFetch(root)).map((r) => ({ ...r, slug: 'geekeeasia/wannahookup' }));
  global.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/user') return res({ login: 'me' });
    if (u.pathname === '/search/issues') {
      assert.match(decodeURIComponent(u.search), /author:@me org:geekeeasia/);
      return res({ items: [{ number: 9, title: 'Login', repository_url: 'https://api.github.com/repos/geekeeasia/wannahookup', html_url: 'https://github.com/geekeeasia/wannahookup/pull/9', updated_at: 'u' }] });
    }
    if (u.pathname.endsWith('/pulls/9')) return res({ head: { ref: 'feature/login', sha: 's1', repo: { full_name: 'geekeeasia/wannahookup' } }, base: { ref: 'develop' }, mergeable: !conflict, mergeable_state: conflict ? 'dirty' : 'clean' });
    if (u.pathname === '/graphql') return res({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } });
    throw new Error('unexpected ' + url);
  };
  return { store, mine, repo, origin };
}

test('conflicting PR: develop merged into the PR branch keeping both sides, pushed to that branch only', async () => {
  const { store, mine, repo, origin } = await setup();
  const devBefore = sh('git rev-parse refs/heads/develop', origin);
  await mine.sync();
  const pr = await waitFor(() => ['pushed', 'error', 'needs-you'].includes(store.state.myPRs['geekeeasia/wannahookup#9']?.status) && store.state.myPRs['geekeeasia/wannahookup#9']);
  assert.equal(pr.status, 'pushed', pr.error);
  assert.equal(sh('git rev-parse refs/heads/develop', origin), devBefore, 'develop untouched');
  assert.equal(sh('git rev-parse refs/heads/feature/login', origin), pr.pushedSha);
  const merged = sh('git show feature/login:app.txt', origin);
  assert.match(merged, /branch line/);
  assert.match(merged, /develop line/);
  assert.equal(sh('git show feature/login:dev-only.txt', origin), 'from develop', 'non-conflicting develop changes kept');
  assert.equal(sh('git log -1 --format=%s', repo), 'Merge origin/develop into feature/login');
  assert.equal(sh('git status --porcelain', repo), '');
});

test('Raphael touching files outside the conflicts: merge aborted, nothing pushed', async () => {
  process.env.FAKE_SLOPPY = '1';
  try {
    const { store, mine, repo, origin } = await setup();
    const before = sh('git rev-parse refs/heads/feature/login', origin);
    await mine.sync();
    const pr = await waitFor(() => store.state.myPRs['geekeeasia/wannahookup#9']?.status === 'needs-you' && store.state.myPRs['geekeeasia/wannahookup#9']);
    assert.match(pr.error, /outside the conflicts \(README.md\)/);
    assert.equal(sh('git rev-parse refs/heads/feature/login', origin), before, 'nothing pushed');
    assert.equal(sh('git rev-parse -q --verify MERGE_HEAD || echo none', repo), 'none', 'merge aborted');
    assert.equal(sh('git status --porcelain', repo), 'M README.md', 'the stray edit is left for you, never discarded');
    assert.match(pr.error, /left uncommitted/);
    // Same head: not retried on the next sync.
    await mine.sync();
    assert.equal(store.state.myPRs['geekeeasia/wannahookup#9'].status, 'needs-you');
  } finally { delete process.env.FAKE_SLOPPY; }
});

test('open reviewer comments get fixed and pushed once; threads where you replied last are left alone', async () => {
  const threads = [
    { id: 'T1', isResolved: false, isOutdated: false, path: 'app.txt', line: 2, comments: { nodes: [{ databaseId: 1, author: { login: 'senior' }, body: 'Rename this', createdAt: 't', url: 'u' }] } },
    { id: 'T2', isResolved: false, isOutdated: false, path: 'app.txt', line: 1, comments: { nodes: [{ databaseId: 2, author: { login: 'senior' }, body: 'Why?' }, { databaseId: 3, author: { login: 'me' }, body: 'Because' }] } },
    { id: 'T3', isResolved: true, path: 'app.txt', line: 1, comments: { nodes: [{ databaseId: 4, author: { login: 'senior' }, body: 'old' }] } }
  ];
  const { store, mine, origin } = await setup({ conflict: false, threads });
  const devBefore = sh('git rev-parse refs/heads/develop', origin);
  await mine.sync();
  const pr = await waitFor(() => store.state.myPRs['geekeeasia/wannahookup#9']?.status === 'pushed' && store.state.myPRs['geekeeasia/wannahookup#9']);
  assert.equal(pr.waitingCount, 1);
  assert.deepEqual(Object.keys(pr.handled), ['T1']);
  assert.equal(sh('git show feature/login:app.txt', origin), 'fixed per review');
  assert.equal(sh('git log -1 --format=%s feature/login', origin), 'Address review comments');
  assert.equal(sh('git rev-parse refs/heads/develop', origin), devBefore);
  const prompt = fs.readFileSync(process.env.FAKE_RECORD, 'utf8').trim().split('\n').map(JSON.parse).pop().prompt;
  assert.match(prompt, /Verify each comment/);
  await mine.sync();
  assert.equal(store.state.myPRs['geekeeasia/wannahookup#9'].todo.length, 0, 'not fixed twice');
});

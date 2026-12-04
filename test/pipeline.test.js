'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { Pipeline } = require('../src/pipeline');
const { DEFAULT_SETTINGS } = require('../src/config');
const { scanAndFetch } = require('../src/repos');
const { makeRepo, waitFor, sh, FAKE } = require('./helpers');

const adf = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const res = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });

function jiraFetch(state, gh = { posted: [] }) {
  return async (url, opts = {}) => {
    if (url.startsWith('https://api.github.com')) {
      const u = new URL(url);
      if (opts.method === 'POST' && u.pathname.endsWith('/pulls')) {
        gh.posted.push({ path: u.pathname, body: JSON.parse(opts.body) });
        return res({ number: 88, html_url: 'https://github.com/geekeeasia/wannahookup/pull/88' });
      }
      if (u.pathname.endsWith('/pulls')) return res(gh.open || []);
      throw new Error('unexpected ' + url);
    }
    if (url.endsWith('/search/jql')) {
      return res({ isLast: true, issues: [{ key: 'GEEK-12345', fields: { summary: 'Add greeting', description: adf('Say hello on wannahookup'), components: [], labels: [], updated: state.updated } }] });
    }
    return res({ comments: state.comments.map((t, i) => ({ id: String(i), author: { displayName: 'PM' }, body: adf(t), created: 't' })), total: state.comments.length });
  };
}

async function setup(extraEnv = {}, settingsPatch = {}) {
  const { root, repo } = makeRepo('wannahookup');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fang-pipe-'));
  const record = path.join(dir, 'calls.jsonl');
  Object.assign(process.env, { FAKE_RECORD: record, JIRA_API_TOKEN: 'secret-should-not-leak' }, extraEnv);
  const store = new Store(path.join(dir, 'state.json'));
  const settings = { ...DEFAULT_SETTINGS, repoRoot: root, briefDir: path.join(dir, 'sprint'), repoMapPath: path.join(dir, 'none.json'), ...settingsPatch };
  const env = { JIRA_BASE_URL: 'https://x.atlassian.net', JIRA_EMAIL: 'a', JIRA_API_TOKEN: 'b', GITHUB_TOKEN: 't', CLAUDE_BIN: FAKE };
  const pipeline = new Pipeline({ store, getSettings: () => settings, getEnv: () => env });
  store.state.repos = await scanAndFetch(root);
  const jira = { updated: '1', comments: ['Use the word hello', 'Actually say hello world'] };
  const gh = { posted: [] };
  global.fetch = jiraFetch(jira, gh);
  const origin = sh('git remote get-url origin', repo);
  return { store, pipeline, repo, origin, settings, jira, record, gh };
}

test('full flow: fetch, plan, approve, branch, implement, brief, pr-ready, then FANG pushes GEEK-12345 and opens a PR into develop', async () => {
  const { store, pipeline, repo, origin, settings, record, gh } = await setup();
  const developBefore = sh('git rev-parse refs/heads/develop', origin);
  await pipeline.sync();
  let t = await waitFor(() => store.ticket('GEEK-12345')?.status === 'plan-ready' && store.ticket('GEEK-12345'));
  assert.equal(t.repo.name, 'wannahookup');
  assert.equal(t.repo.confidence, 'medium');
  assert.equal(t.plan.steps[0], 'Edit hello.txt');

  pipeline.approvePlan('GEEK-12345', 'follow newest comment');
  t = await waitFor(() => store.ticket('GEEK-12345')?.status === 'shipped' && store.ticket('GEEK-12345'));

  assert.equal(sh('git branch --show-current', repo), 'GEEK-12345');
  assert.equal(sh('git log -1 --format=%s', repo), 'GEEK-12345: Add greeting');
  assert.equal(sh('git rev-parse refs/heads/GEEK-12345', origin), t.pushedSha, 'ticket branch pushed');
  assert.equal(sh('git rev-parse refs/heads/develop', origin), developBefore, 'develop untouched');
  assert.equal(sh('git status --porcelain', repo), '', 'everything committed');

  assert.equal(gh.posted.length, 1);
  const pr = gh.posted[0].body;
  assert.equal(pr.base, 'develop');
  assert.equal(pr.head, 'GEEK-12345');
  assert.equal(pr.title, 'GEEK-12345: Add greeting');
  assert.equal(pr.draft, false);
  assert.match(pr.body, /^# Ticket[\s\S]*# Description[\s\S]*# Changes made/, 'body is the pr-ready template');
  assert.equal(t.prNumber, 88);

  const brief = fs.readFileSync(path.join(settings.briefDir, 'GEEK-12345.md'), 'utf8');
  assert.match(brief, /Comment 2 changed the wording/);
  assert.match(brief, /opens a pull request into develop/);
  assert.ok(t.log.some((l) => l.kind === 'guard' && /Blocked by FANG/.test(l.text)), 'Raphael\'s own push attempt was blocked');

  const calls = fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(calls.every((c) => !c.env.includes('JIRA_API_TOKEN')), 'Jira token never reaches Claude Code');
  const impl = calls.find((c) => /Implement ticket/.test(c.prompt));
  assert.ok(impl.args.includes('--agent') && impl.args.includes('raphael'));
  assert.match(impl.prompt, /follow newest comment/);
});

test('auto push off: stops at Ready to ship, nothing committed or pushed', async () => {
  const { store, pipeline, repo, origin, gh } = await setup({}, { autoShip: false });
  const head = sh('git rev-parse HEAD', repo);
  await pipeline.sync();
  await waitFor(() => store.ticket('GEEK-12345')?.status === 'plan-ready');
  pipeline.approvePlan('GEEK-12345');
  await waitFor(() => store.ticket('GEEK-12345')?.status === 'done');
  assert.equal(sh('git rev-parse HEAD', repo), head);
  assert.throws(() => sh('git rev-parse --verify refs/heads/GEEK-12345', origin));
  assert.equal(gh.posted.length, 0);
  await pipeline.ship('GEEK-12345');
  assert.equal(store.ticket('GEEK-12345').status, 'shipped');
});

test('new comment after planning stops implementation', async () => {
  const { store, pipeline, jira } = await setup();
  await pipeline.sync();
  await waitFor(() => store.ticket('GEEK-12345')?.status === 'plan-ready');
  jira.comments.push('One more change');
  pipeline.approvePlan('GEEK-12345');
  await waitFor(() => store.ticket('GEEK-12345')?.status === 'plan-stale');
});

test('dirty working tree stops before branching', async () => {
  const { store, pipeline, repo } = await setup();
  await pipeline.sync();
  await waitFor(() => store.ticket('GEEK-12345')?.status === 'plan-ready');
  fs.writeFileSync(path.join(repo, 'mine.txt'), 'wip');
  pipeline.approvePlan('GEEK-12345');
  const t = await waitFor(() => store.ticket('GEEK-12345')?.status === 'dirty' && store.ticket('GEEK-12345'));
  assert.ok(t.dirtyFiles.some((f) => f.includes('mine.txt')));
  assert.equal(sh('git branch --show-current', repo), 'develop');
});

test('blocked run waits for you, then resumes', async () => {
  const { store, pipeline } = await setup({ FAKE_BLOCK: '1' });
  try {
    await pipeline.sync();
    await waitFor(() => store.ticket('GEEK-12345')?.status === 'plan-ready');
    pipeline.approvePlan('GEEK-12345');
    const t = await waitFor(() => store.ticket('GEEK-12345')?.status === 'blocked' && store.ticket('GEEK-12345'));
    assert.match(t.blocked.reason, /migration/);
    await pipeline.resolveBlocked('GEEK-12345', 'continue', 'ran it');
    await waitFor(() => store.ticket('GEEK-12345')?.status === 'shipped');
    const calls = fs.readFileSync(process.env.FAKE_RECORD, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const resumed = calls.find((c) => c.args.includes('--resume'));
    assert.ok(resumed && resumed.args.includes('sess-1'), 'resumes the same session');
  } finally { delete process.env.FAKE_BLOCK; }
});

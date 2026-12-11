'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { Veronica } = require('../src/veronica');
const { DEFAULT_SETTINGS } = require('../src/config');
const { waitFor, FAKE } = require('./helpers');

const res = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });

function ghFetch(state) {
  return async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === '/search/issues') {
      assert.match(decodeURIComponent(u.search), /review-requested:@me org:geekeeasia/);
      return res({ items: [{ number: 7, title: 'Fix login', repository_url: 'https://api.github.com/repos/geekeeasia/wannahookup', user: { login: 'dev' }, html_url: 'https://github.com/geekeeasia/wannahookup/pull/7', updated_at: 'u' }] });
    }
    if (u.pathname.endsWith('/pulls/7')) return res({ head: { sha: state.sha }, additions: 3, deletions: 1, changed_files: 1 });
    if (u.pathname.endsWith('/pulls/7/files')) return res([{ filename: 'src/a.js', status: 'modified', patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = a.x;\n end();' }]);
    if (u.pathname.endsWith('/reviews')) { state.posted.push(JSON.parse(opts.body)); return res({ id: 1 }); }
    if (u.pathname.includes('/check-runs')) return res({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
    throw new Error('unexpected ' + url);
  };
}

function setup(settingsPatch = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fang-ver-'));
  process.env.FAKE_RECORD = path.join(dir, 'calls.jsonl');
  const store = new Store(path.join(dir, 'state.json'));
  const settings = { ...DEFAULT_SETTINGS, ...settingsPatch };
  const v = new Veronica({ store, getSettings: () => settings, getEnv: () => ({ GITHUB_TOKEN: 't', GITHUB_ORG: 'geekeeasia', CLAUDE_BIN: FAKE }) });
  const state = { sha: 'abc1234', posted: [] };
  global.fetch = ghFetch(state);
  return { store, v, state };
}
const calls = () => fs.readFileSync(process.env.FAKE_RECORD, 'utf8').trim().split('\n').length;

test('findings wait for your click, post inline as COMMENT, and the same commit is not re-reviewed', async () => {
  const { store, v, state } = setup();
  await v.sync();
  const id = 'geekeeasia/wannahookup#7';
  const r = await waitFor(() => store.state.reviews[id]?.status === 'has-findings' && store.state.reviews[id]);
  assert.equal(r.inline.length, 1);
  assert.equal(r.inline[0].line, 2);
  assert.equal(r.general.length, 1, 'finding on a line outside the diff goes in the summary');
  assert.equal(state.posted.length, 0, 'nothing posted before you click');

  await v.post(id);
  assert.equal(state.posted[0].event, 'COMMENT');
  assert.equal(state.posted[0].comments.length, 1);
  assert.match(state.posted[0].body, /Not in diff/);
  assert.match(state.posted[0].body, /AI-assisted/);
  await assert.rejects(v.approve(id), /no issues/);

  const n = calls();
  await v.sync();
  await new Promise((r2) => setTimeout(r2, 300));
  assert.equal(calls(), n, 'same commit, no second review');
  state.sha = 'def5678';
  await v.sync();
  await waitFor(() => calls() === n + 1);
});

test('auto mode posts by itself; clean PR auto-approves only when gated mode is on', async () => {
  const a = setup({ veronicaPostMode: 'auto' });
  await a.v.sync();
  await waitFor(() => a.store.state.reviews['geekeeasia/wannahookup#7']?.status === 'commented');
  assert.equal(a.state.posted[0].event, 'COMMENT');

  process.env.FAKE_CLEAN = '1';
  try {
    const b = setup();
    await b.v.sync();
    await waitFor(() => b.store.state.reviews['geekeeasia/wannahookup#7']?.status === 'clean');
    assert.equal(b.state.posted.length, 0, 'click mode waits');
    await b.v.approve('geekeeasia/wannahookup#7');
    assert.equal(b.state.posted[0].event, 'APPROVE');

    const c = setup({ approveMode: 'auto' });
    await c.v.sync();
    await waitFor(() => c.store.state.reviews['geekeeasia/wannahookup#7']?.status === 'approved');
  } finally { delete process.env.FAKE_CLEAN; }
});

test('auto review off: assigned PR waits for your click, then reviews on demand', async () => {
  const { store, v } = setup({ autoReview: false });
  await v.sync();
  const id = 'geekeeasia/wannahookup#7';
  assert.equal(store.state.reviews[id].status, 'waiting');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!fs.existsSync(process.env.FAKE_RECORD), 'no Claude run while auto review is off');
  await v.review(id);
  assert.equal(store.state.reviews[id].status, 'has-findings');
});

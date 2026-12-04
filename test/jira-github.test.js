'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Jira, adfToText } = require('../src/jira');
const { GitHub, commentableLines, numberedPatch } = require('../src/github');

const adf = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const res = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

test('ADF converts to readable text', () => {
  const doc = { type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Goal' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Hi ' }, { type: 'mention', attrs: { text: '@Ana' } }] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] },
    { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'x()' }] }
  ] };
  const t = adfToText(doc);
  assert.match(t, /## Goal/);
  assert.match(t, /Hi @Ana/);
  assert.match(t, /- one/);
  assert.match(t, /```js\nx\(\)\n```/);
});

test('Jira search pages with nextPageToken and comments page fully', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.endsWith('/search/jql')) {
      const page2 = calls.filter((c) => c.url.endsWith('/search/jql')).length === 2;
      return res(page2
        ? { issues: [{ key: 'GEEK-00002', fields: { summary: 'B', description: adf('b') } }], isLast: true }
        : { issues: [{ key: 'GEEK-00001', fields: { summary: 'A', description: adf('a'), components: [{ name: 'Web' }], labels: ['x'] } }], isLast: false, nextPageToken: 'tok' });
    }
    const startAt = Number(new URL(url).searchParams.get('startAt'));
    const all = [{ id: '1', author: { displayName: 'Ana', accountType: 'atlassian' }, body: adf('first'), created: 't1' },
      { id: '2', author: { displayName: 'Automation for Jira', accountType: 'app' }, body: adf('bot'), created: 't2' }];
    return res({ comments: all.slice(startAt, startAt + 1), total: 2 });
  };
  const j = new Jira({ JIRA_BASE_URL: 'https://x.atlassian.net/', JIRA_EMAIL: 'a', JIRA_API_TOKEN: 'b', JIRA_JQL: 'project = GEEK' }, fetchImpl);
  const issues = await j.search();
  assert.deepEqual(issues.map((i) => i.key), ['GEEK-00001', 'GEEK-00002']);
  assert.equal(calls[1].body.nextPageToken, 'tok');
  assert.equal(issues[0].link, 'https://x.atlassian.net/browse/GEEK-00001');
  assert.deepEqual(issues[0].components, ['Web']);
  const comments = await j.comments('GEEK-00001');
  assert.equal(comments.length, 2);
  assert.equal(comments[0].body, 'first');
  assert.equal(comments[1].bot, true);
});

test('Jira explains a bad query', async () => {
  const j = new Jira({ JIRA_BASE_URL: 'https://x', JIRA_EMAIL: 'a', JIRA_API_TOKEN: 'b' }, async () => res({ errorMessages: ['Field Team does not exist'] }, 400));
  await assert.rejects(j.search(), /Team field/);
});

test('diff line mapping only allows lines in the diff', () => {
  const patch = '@@ -1,3 +1,4 @@\n line1\n-old\n+new\n+added\n line3';
  assert.deepEqual([...commentableLines(patch)], [1, 2, 3, 4]);
  assert.match(numberedPatch(patch), /\n {3}2 \+new/);
});

test('GitHub never sends REQUEST_CHANGES', async () => {
  const sent = [];
  const gh = new GitHub({ GITHUB_TOKEN: 't' }, async (url, opts) => { sent.push(JSON.parse(opts.body)); return res({}); });
  await assert.rejects(gh.postReview('o/r', 1, { commitId: 'a', event: 'REQUEST_CHANGES', body: 'x' }), /not allowed/);
  await gh.postReview('o/r', 1, { commitId: 'a', event: 'COMMENT', body: 'x', comments: [{ path: 'a.js', line: 2, body: 'b' }] });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, 'COMMENT');
  assert.deepEqual(sent[0].comments[0], { path: 'a.js', line: 2, side: 'RIGHT', body: 'b' });
});

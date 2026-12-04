'use strict';

const ALLOWED_EVENTS = new Set(['COMMENT', 'APPROVE']);

// Lines on the new side of a patch that GitHub accepts inline comments on.
function commentableLines(patch) {
  const lines = new Set();
  let right = 0;
  for (const l of String(patch || '').split('\n')) {
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { right = Number(h[1]); continue; }
    if (l.startsWith('-')) continue;
    if (l.startsWith('+') || l.startsWith(' ')) { lines.add(right); right++; }
  }
  return lines;
}

// The patch with new-file line numbers in front, so the reviewer can cite lines exactly.
function numberedPatch(patch) {
  const out = [];
  let right = 0;
  for (const l of String(patch || '').split('\n')) {
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { right = Number(h[1]); out.push(l); continue; }
    if (l.startsWith('-')) { out.push(`     ${l}`); continue; }
    if (l.startsWith('+') || l.startsWith(' ')) { out.push(`${String(right).padStart(4)} ${l}`); right++; continue; }
    out.push(l);
  }
  return out.join('\n');
}

class GitHub {
  constructor(env, fetchImpl) {
    if (!env.GITHUB_TOKEN) throw new Error('GitHub is not set up. Add GITHUB_TOKEN to .env.');
    this.token = env.GITHUB_TOKEN;
    this.org = env.GITHUB_ORG || 'geekeeasia';
    this.fetch = fetchImpl || fetch;
  }

  async req(path, { method = 'GET', body, accept = 'application/vnd.github+json' } = {}) {
    const res = await this.fetch('https://api.github.com' + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'FANG',
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 401) throw new Error('GitHub rejected the token (401). Check GITHUB_TOKEN.');
      if (res.status === 403 || res.status === 404) throw new Error(`GitHub refused access (${res.status}). The token may be missing a repo or permission. ${text.slice(0, 160)}`);
      throw new Error(`GitHub request failed (${res.status}). ${text.slice(0, 200)}`);
    }
    return accept.includes('json') ? res.json() : res.text();
  }

  async assignedPRs() {
    const q = encodeURIComponent(`is:open is:pr review-requested:@me org:${this.org}`);
    const r = await this.req(`/search/issues?q=${q}&per_page=50&sort=updated`);
    return (r.items || []).map((i) => {
      const repo = i.repository_url.split('/repos/')[1];
      return { id: `${repo}#${i.number}`, repo, number: i.number, title: i.title, author: i.user?.login || '', url: i.html_url, updated: i.updated_at, draft: Boolean(i.draft) };
    });
  }

  // Your own open PRs in the org.
  async myPRs() {
    const q = encodeURIComponent(`is:open is:pr author:@me org:${this.org}`);
    const r = await this.req(`/search/issues?q=${q}&per_page=50&sort=updated`);
    return (r.items || []).map((i) => {
      const repo = i.repository_url.split('/repos/')[1];
      return { id: `${repo}#${i.number}`, repo, number: i.number, title: i.title, url: i.html_url, updated: i.updated_at, draft: Boolean(i.draft) };
    });
  }

  async me() {
    if (!this.login) this.login = (await this.req('/user')).login;
    return this.login;
  }

  async graphql(query, variables) {
    const r = await this.req('/graphql', { method: 'POST', body: { query, variables } });
    if (r.errors?.length) throw new Error(`GitHub GraphQL: ${r.errors[0].message}`);
    return r.data;
  }

  // Review threads nobody has resolved yet, oldest comment first.
  async openThreads(repo, n) {
    const [owner, name] = repo.split('/');
    const d = await this.graphql(`query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{
      id isResolved isOutdated path line comments(first:30){nodes{databaseId author{login} body createdAt url}}}}}}}`, { o: owner, r: name, n });
    return (d.repository?.pullRequest?.reviewThreads?.nodes || []).filter((t) => !t.isResolved).map((t) => ({
      id: t.id, path: t.path, line: t.line, outdated: t.isOutdated,
      comments: t.comments.nodes.map((c) => ({ id: c.databaseId, author: c.author?.login || 'ghost', body: c.body, at: c.createdAt, url: c.url }))
    }));
  }

  // Inline review comments already on a PR, so a reviewer doesn't repeat them.
  async reviewComments(repo, n) { return this.req(`/repos/${repo}/pulls/${n}/comments?per_page=100`); }

  async pr(repo, n) { return this.req(`/repos/${repo}/pulls/${n}`); }

  async files(repo, n) {
    const out = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.req(`/repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  // true when every check run on the commit finished without failing.
  async checksPassing(repo, sha) {
    const r = await this.req(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
    const runs = r.check_runs || [];
    if (!runs.length) return false;
    return runs.every((c) => c.status === 'completed' && ['success', 'neutral', 'skipped'].includes(c.conclusion));
  }

  async openPRFor(repo, head) {
    const owner = repo.split('/')[0];
    const r = await this.req(`/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}`);
    return r[0] || null;
  }

  async createPR(repo, { title, head, base, body, draft }) {
    try {
      return await this.req(`/repos/${repo}/pulls`, { method: 'POST', body: { title, head, base, body, draft: Boolean(draft) } });
    } catch (e) {
      if (/422/.test(e.message) && /No commits between/i.test(e.message)) throw new Error(`GitHub says there are no commits between ${base} and ${head}.`);
      throw e;
    }
  }

    // The only way FANG submits a review. REQUEST_CHANGES can't get through here.
  async postReview(repo, n, { commitId, event, body, comments }) {
    if (!ALLOWED_EVENTS.has(event)) throw new Error(`Review event "${event}" is not allowed. FANG only comments or approves.`);
    return this.req(`/repos/${repo}/pulls/${n}/reviews`, {
      method: 'POST',
      body: { commit_id: commitId, event, body, comments: (comments || []).map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: c.body })) }
    });
  }
}

module.exports = { GitHub, commentableLines, numberedPatch, ALLOWED_EVENTS };

'use strict';

// Jira Cloud returns rich text as ADF (Atlassian Document Format). This turns it
// into readable plain text, keeping code blocks, lists and mentions.
function adfToText(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  const kids = (n) => (n.content || []).map(adfToText).join('');
  switch (node.type) {
    case 'doc': return (node.content || []).map(adfToText).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    case 'paragraph': return kids(node) + '\n';
    case 'heading': return '#'.repeat(node.attrs?.level || 1) + ' ' + kids(node) + '\n';
    case 'text': return node.text || '';
    case 'hardBreak': return '\n';
    case 'mention': return node.attrs?.text || '@user';
    case 'emoji': return node.attrs?.text || node.attrs?.shortName || '';
    case 'inlineCard': case 'blockCard': return node.attrs?.url || '';
    case 'codeBlock': return '```' + (node.attrs?.language || '') + '\n' + kids(node) + '\n```\n';
    case 'blockquote': return kids(node).split('\n').map((l) => (l ? '> ' + l : l)).join('\n');
    case 'bulletList': return (node.content || []).map((li) => '- ' + adfToText(li).trim()).join('\n') + '\n';
    case 'orderedList': return (node.content || []).map((li, i) => `${i + 1}. ` + adfToText(li).trim()).join('\n') + '\n';
    case 'listItem': return kids(node);
    case 'rule': return '---\n';
    case 'table': return (node.content || []).map(adfToText).join('\n') + '\n';
    case 'tableRow': return '| ' + (node.content || []).map((c) => adfToText(c).trim().replace(/\n/g, ' ')).join(' | ') + ' |';
    case 'tableHeader': case 'tableCell': return kids(node);
    case 'mediaSingle': case 'mediaGroup': case 'media': return '[attachment]\n';
    case 'panel': return kids(node);
    default: return kids(node);
  }
}

function isBot(author) {
  if (!author) return false;
  if (author.accountType === 'app') return true;
  return /\b(bot|automation|jira|github|bitbucket|ci)\b/i.test(author.displayName || '');
}

class Jira {
  constructor(env, fetchImpl) {
    if (!env.JIRA_BASE_URL || !env.JIRA_EMAIL || !env.JIRA_API_TOKEN) {
      throw new Error('Jira is not set up. Add JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN to .env.');
    }
    this.base = env.JIRA_BASE_URL.replace(/\/+$/, '');
    this.jql = env.JIRA_JQL || 'project = GEEK AND assignee = currentUser() AND ((sprint in openSprints() OR sprint = "Ready for Sprint - Team John") AND statusCategory != Done) ORDER BY created ASC';
    this.auth = 'Basic ' + Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64');
    this.fetch = fetchImpl || fetch;
  }

  link(key) { return `${this.base}/browse/${key}`; }

  async req(path, { method = 'GET', body } = {}) {
    const res = await this.fetch(this.base + path, {
      method,
      headers: { Authorization: this.auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 401) throw new Error('Jira rejected the credentials (401). Check JIRA_EMAIL and JIRA_API_TOKEN.');
      if (res.status === 400) throw new Error('Jira rejected the query (400). Check JIRA_JQL, especially the Team field and status names. ' + text.slice(0, 200));
      throw new Error(`Jira request failed (${res.status}). ${text.slice(0, 200)}`);
    }
    return res.json();
  }

  async search() {
    const fields = ['summary', 'description', 'labels', 'components', 'status', 'issuetype', 'priority', 'reporter', 'updated', 'comment'];
    const issues = [];
    let nextPageToken;
    do {
      const body = { jql: this.jql, fields, maxResults: 50 };
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const r = await this.req('/rest/api/3/search/jql', { method: 'POST', body });
      issues.push(...(r.issues || []));
      nextPageToken = r.isLast === false ? r.nextPageToken : null;
    } while (nextPageToken && issues.length < 500);
    return issues.map((i) => this.normalize(i));
  }

  async issue(key) {
    return this.normalize(await this.req(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,labels,components,status,issuetype,priority,reporter,updated`));
  }

  normalize(issue) {
    const f = issue.fields || {};
    return {
      key: issue.key,
      summary: f.summary || '',
      description: adfToText(f.description),
      labels: f.labels || [],
      components: (f.components || []).map((c) => c.name),
      jiraStatus: f.status?.name || '',
      type: f.issuetype?.name || '',
      priority: f.priority?.name || '',
      reporter: f.reporter?.displayName || '',
      jiraUpdated: f.updated || '',
      commentTotal: f.comment?.total ?? null,
      link: this.link(issue.key)
    };
  }

  // All comments, oldest first. The dedicated endpoint pages properly; the
  // search response can cut long threads short.
  async comments(key) {
    const out = [];
    let startAt = 0;
    for (;;) {
      const r = await this.req(`/rest/api/3/issue/${encodeURIComponent(key)}/comment?startAt=${startAt}&maxResults=100&orderBy=created`);
      for (const c of r.comments || []) {
        out.push({
          id: c.id,
          author: c.author?.displayName || 'Unknown',
          bot: isBot(c.author),
          created: c.created,
          body: adfToText(c.body)
        });
      }
      startAt += (r.comments || []).length;
      if (!r.comments?.length || startAt >= (r.total ?? 0)) break;
    }
    return out;
  }
}

module.exports = { Jira, adfToText, isBot };

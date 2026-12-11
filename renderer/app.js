'use strict';
/* global FangGlobe */
const api = window.fang;
const $view = document.getElementById('view');
let S = null;
let view = 'hub';
let selTicket = null;
let settingsDraft = null;
const globeCanvas = document.createElement('canvas');
globeCanvas.id = 'globe';
globeCanvas.setAttribute('role', 'img');
globeCanvas.setAttribute('aria-label', 'Orange wireframe globe with stations for Jira, a1my, Raphael, Brief, pr-ready, GitHub and Veronica. Stations light up and packets fly while they work.');
const globe = new FangGlobe(globeCanvas);

// ---------- helpers ----------
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') n.value = v;
    else if (k === 'checked') n.checked = Boolean(v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return n;
}
const btn = (label, onClick, cls = '', extra = {}) => el('button', { class: `btn ${cls}`, onClick, ...extra }, label);
let toastTimer;
function toast(msg, isError) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, isError ? 6000 : 2600);
}
async function act(p, okMsg) {
  const r = await p;
  if (!r.ok) { toast(r.error, true); return null; }
  if (okMsg) toast(okMsg);
  return r.data ?? true;
}
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const kfmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0));
const list = (arr) => (arr && arr.length ? el('ul', { class: 'plain' }, arr.map((x) => el('li', {}, x))) : el('p', { class: 'muted' }, 'None'));

const STATUS = {
  new: ['New', ''], 'needs-repo': ['Pick a repo', 'wait'], planning: ['Planning', 'work'], 'plan-ready': ['Plan to approve', 'wait'],
  'plan-stale': ['Plan out of date', 'wait'], queued: ['Queued', 'work'], branching: ['Creating branch', 'work'], implementing: ['Implementing', 'work'],
  blocked: ['Needs you', 'wait'], 'writing-brief': ['Writing brief', 'work'], 'pr-ready-running': ['Writing PR', 'work'], done: ['Ready to ship', 'good'],
  shipping: ['Pushing', 'work'], shipped: ['Done · PR opened', 'good'], 'ship-failed': ['Not pushed', 'bad'],
  dirty: ['Uncommitted changes', 'wait'], error: ['Error', 'bad']
};
const REVIEW_STATUS = {
  reviewing: ['Reviewing', 'work'], 'has-findings': ['Findings to post', 'wait'], clean: ['Ready to approve', 'good'],
  commented: ['Commented', ''], approved: ['Approved', 'good'], draft: ['Draft, skipped', ''], waiting: ['Auto review off', 'wait'], error: ['Error', 'bad']
};
const NEEDS_YOU_T = ['needs-repo', 'plan-ready', 'plan-stale', 'blocked', 'dirty', 'error', 'ship-failed'];
const badge = (map, status) => { const [label, cls] = map[status] || [status || 'Unknown', '']; return el('span', { class: `badge ${cls}` }, label); };

function tickets() {
  return Object.values(S.tickets).filter((t) => t.inQuery || !['done', 'shipped'].includes(t.status) || (t.doneAt && Date.now() - t.doneAt < 3 * 864e5))
    .sort((a, b) => (NEEDS_YOU_T.includes(b.status) - NEEDS_YOU_T.includes(a.status)) || a.key.localeCompare(b.key));
}
function reviews() { return Object.values(S.reviews).filter((r) => r.assigned).sort((a, b) => String(b.updated).localeCompare(String(a.updated))); }

// ---------- tabs ----------
function renderTabs() {
  const counts = { tickets: tickets().filter((t) => NEEDS_YOU_T.includes(t.status)).length };
  document.querySelectorAll('.tab').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.view === view));
    const base = { hub: 'Command Center', tickets: 'Tickets', dev: 'Development', settings: 'Settings' }[b.dataset.view];
    b.textContent = base;
    const c = counts[b.dataset.view];
    if (c) b.append(el('span', { class: 'count', 'aria-label': `${c} need you` }, c));
  });
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
function go(v, opts = {}) {
  view = v;
  if (opts.ticket) selTicket = opts.ticket;
  if (v === 'settings') settingsDraft = null;
  render();
}

// ---------- Command Center ----------
// Built once and refilled, so the globe and the usage bars keep animating
// instead of restarting on every state update.
const MYPR_STATUS = {
  open: ['Open', ''], conflict: ['Merge conflict', 'bad'], comments: ['Comments to fix', 'wait'], fixing: ['Raphael fixing', 'work'],
  pushed: ['Fix pushed', 'good'], 'needs-you': ['Needs you', 'wait'], error: ['Error', 'bad']
};
const USAGE = [['a1my', '#FFDC78'], ['Raphael', '#FF7300'], ['Veronica', '#E07A3A'], ['pr-ready', '#FFB27A']];
const usageEl = el('section', { class: 'hub-panel hub-usage', 'aria-label': 'Claude usage today' },
  el('div', { class: 'hub-panel-head' }, el('h2', {}, 'Claude usage today'), el('span', { class: 'usage-total mono' })),
  el('div', { class: 'usage-bars' }, USAGE.map(([a, c]) => el('div', { class: 'usage-row', 'data-agent': a },
    el('span', { class: 'usage-name', style: `color:${c}` }, a),
    el('span', { class: 'usage-track' }, el('span', { class: 'usage-fill', style: `--c:${c}` })),
    el('span', { class: 'usage-n mono' })))),
  el('p', { class: 'usage-ticker small muted', 'aria-live': 'polite' }));
const hubPanel = (area, title, sub) => {
  const body = el('div', { class: 'hub-scroll' });
  const extra = el('div', { class: 'actions' });
  const node = el('section', { class: `hub-panel hub-${area}`, 'aria-label': title },
    el('div', { class: 'hub-panel-head' }, el('h2', {}, title), extra), sub ? el('p', { class: 'small muted' }, sub) : null, body);
  return { node, body, extra };
};
const hub = {
  wip: hubPanel('wip', 'Work in progress', 'Your open PRs. Raphael fixes verified review comments and FANG pushes only that PR branch.'),
  review: hubPanel('review', 'Assigned to review', 'Veronica reviews, then comments or approves.'),
  tickets: hubPanel('tickets', 'Tickets to work'),
  conflicts: hubPanel('conflicts', 'Merge conflicts', 'Base merged into your branch, never the other way. develop and main are never pushed.'),
  globe: el('section', { class: 'hub-globe', 'aria-label': 'Workflow globe' }, globeCanvas)
};
const hubShell = [hub.wip.node, usageEl, hub.globe, hub.tickets.node, hub.conflicts.node, hub.review.node];

function updateUsage() {
  const by = S.tokens?.byAgent || {};
  const n = (a) => by[a]?.tokens || 0;
  const max = Math.max(1, ...USAGE.map(([a]) => n(a)));
  usageEl.querySelector('.usage-total').textContent = `${kfmt(USAGE.reduce((t, [a]) => t + n(a), 0))} tokens`;
  for (const [a] of USAGE) {
    const row = usageEl.querySelector(`[data-agent="${a}"]`);
    row.querySelector('.usage-fill').style.width = `${(n(a) / max) * 100}%`;
    row.querySelector('.usage-n').textContent = kfmt(n(a));
  }
  const last = S.activity[0];
  usageEl.querySelector('.usage-ticker').textContent = last ? `${time(last.at)} · ${last.who}: ${last.what}` : 'No activity yet.';
}

const myPRs = () => Object.values(S.myPRs || {}).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
const short = (repo, n) => `${repo.split('/')[1]} #${n}`;

function myPRItem(p, conflictView) {
  const fixing = p.status === 'fixing';
  return el('div', { class: 'hub-item' },
    el('span', { class: 'top' }, el('button', { class: 'key linkish', onClick: () => act(api.openLink(p.url)) }, short(p.repo, p.number)), badge(MYPR_STATUS, p.status)),
    el('span', { class: 'title' }, p.title),
    el('span', { class: 'small muted mono' }, `${p.branch || '?'} → ${p.base || '?'}`),
    !conflictView && p.waitingCount ? el('span', { class: 'small' }, `${p.waitingCount} open review thread${p.waitingCount > 1 ? 's' : ''}${p.todo?.length ? `, ${p.todo.length} new` : ''}`) : null,
    fixing ? el('span', { class: 'small', style: 'color:var(--orange-text)' }, `${p.task}…`) : null,
    p.error && ['needs-you', 'error'].includes(p.status) ? el('span', { class: 'small', style: 'color:var(--yellow)' }, p.error) : null,
    p.result?.summary && p.status === 'pushed' ? el('span', { class: 'small muted' }, p.result.summary) : null,
    p.result?.skipped?.length && !conflictView ? el('details', { class: 'small' }, el('summary', {}, `${p.result.skipped.length} comment(s) skipped`), list(p.result.skipped.map((x) => x.reason))) : null,
    fixing ? null : el('div', { class: 'actions' },
      conflictView || p.conflict ? btn('Fix conflicts', () => act(api.fixConflicts(p.id), 'Raphael is resolving the conflicts'), 'sm outline') : null,
      !conflictView && p.todo?.length ? btn('Fix comments', () => act(api.fixComments(p.id), 'Raphael is on the comments'), 'sm outline') : null));
}

// Review actions live here now that the PR Review tab is gone.
function reviewItem(r) {
  const findings = [...(r.inline || []), ...(r.general || [])];
  return el('div', { class: 'hub-item' },
    el('span', { class: 'top' }, el('button', { class: 'key linkish', onClick: () => act(api.openLink(r.url)) }, short(r.repo, r.number)), badge(REVIEW_STATUS, r.status)),
    el('span', { class: 'title' }, r.title), el('span', { class: 'small muted' }, r.author),
    r.error ? el('span', { class: 'small', style: 'color:var(--red)' }, r.error) : null,
    findings.length ? el('details', { class: 'small' }, el('summary', {}, `${findings.length} finding${findings.length > 1 ? 's' : ''}${r.posted ? ', posted' : ''}`),
      findings.map((f) => el('div', { class: 'finding' }, el('span', { class: 'small muted mono' }, `${f.path}${f.line ? `:${f.line}` : ''}`), el('div', { class: 'pre' }, f.body.replace(/^\*\*(Possible bug|Issue)\.\*\* /, ''))))) : null,
    r.status === 'reviewing' ? null : el('div', { class: 'actions' },
      r.status === 'has-findings' && !r.posted ? btn('Post', () => act(api.postReview(r.id), 'Comments posted'), 'sm outline') : null,
      r.status === 'clean' ? btn('Approve', () => act(api.approvePR(r.id), 'Approved'), 'sm good') : null,
      btn(r.status === 'waiting' ? 'Review' : 'Review again', () => act(api.rerunReview(r.id), 'Reviewing'), 'sm')));
}

function fillHub() {
  updateUsage();
  const lf = S.lastFetch || {};
  const mine = myPRs();
  hub.wip.extra.replaceChildren(btn('Check', () => act(api.syncMyPRs(), 'Checked'), 'sm'));
  hub.wip.body.replaceChildren(...(mine.length ? mine.map((p) => myPRItem(p, false)) : [el('p', { class: 'empty' }, 'No open PRs of yours.')]));
  const conflicts = mine.filter((p) => p.conflict || (p.status === 'fixing' && /conflict/i.test(p.task || '')));
  hub.conflicts.body.replaceChildren(...(conflicts.length ? conflicts.map((p) => myPRItem(p, true)) : [el('p', { class: 'empty' }, 'No merge conflicts.')]));
  const ts = tickets();
  hub.tickets.extra.replaceChildren(el('span', { class: 'small muted' }, lf.jira ? `checked ${time(lf.jira)}` : ''), btn('Fetch', () => act(api.fetchTickets(), 'Fetched'), 'sm'));
  hub.tickets.body.replaceChildren(...(ts.length ? ts.map((t) => el('button', { class: 'hub-item clickable', onClick: () => go(['new', 'needs-repo', 'planning', 'plan-ready', 'plan-stale'].includes(t.status) ? 'tickets' : 'dev', { ticket: t.key }) },
    el('span', { class: 'top' }, el('span', { class: 'key' }, t.key), badge(STATUS, t.status)), el('span', { class: 'title' }, t.summary)))
    : [el('p', { class: 'empty' }, 'No tickets in the query.')]));
  const rs = reviews();
  hub.review.extra.replaceChildren(btn('Check', () => act(api.syncReviews(), 'Checked'), 'sm'));
  hub.review.body.replaceChildren(...(rs.length ? rs.map(reviewItem) : [el('p', { class: 'empty' }, 'No PRs waiting on your review.')]));
}

// ---------- Tickets ----------
function repoPicker(t) {
  const sel = el('select', { 'aria-label': 'Repository' },
    el('option', { value: '' }, 'Choose a repository'),
    S.repos.map((r) => el('option', { value: r.path, selected: t.repo?.path === r.path }, r.name)));
  return el('div', { class: 'actions' }, sel, btn('Use this repo', () => sel.value && act(api.setRepo(t.key, sel.value), 'Repository set'), 'sm'));
}

function planView(t) {
  const p = t.plan;
  if (!p) return null;
  return el('section', { class: 'panel' },
    el('h2', {}, 'a1my plan'),
    p.repoLooksRight === false ? el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Repository may be wrong'), el('span', {}, p.repoNote || '')) : null,
    p.conflicts?.length ? el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Conflicts between comments and description'), list(p.conflicts)) : null,
    p.questions?.length ? el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Questions for you'), list(p.questions)) : null,
    el('p', {}, p.summary || ''),
    el('span', { class: 'label' }, 'Steps'), list(p.steps),
    el('span', { class: 'label' }, 'Files'), list((p.files || []).map((f) => el('span', { class: 'mono' }, f))),
    el('span', { class: 'label' }, 'From comments'), list(p.commentsApplied),
    p.lessons?.length ? [el('span', { class: 'label' }, 'pr-lessons'), list(p.lessons)] : null);
}

function ticketActions(t) {
  if (['new', 'needs-repo'].includes(t.status) || (t.status === 'error' && !t.approvedAt)) {
    return el('div', { class: 'actions' }, btn('Plan with a1my', () => act(api.plan(t.key), 'Planning started'), 'primary', { disabled: !t.repo?.path }));
  }
  if (t.status === 'plan-ready') {
    const note = el('textarea', { class: 'note', placeholder: 'Optional note for Raphael, for example "follow the newest comment"', 'aria-label': 'Note for Raphael' });
    return el('div', { class: 'panel', style: 'padding:0;border:0;background:none' }, note,
      el('div', { class: 'actions' }, btn('Approve plan', () => act(api.approve(t.key, note.value), 'Approved. Raphael will start.'), 'primary'), btn('Re-plan', () => act(api.plan(t.key), 'Re-planning'))));
  }
  if (t.status === 'plan-stale') return el('div', { class: 'actions' }, btn('Re-plan with new comments', () => act(api.retry(t.key), 'Re-planning'), 'primary'));
  return el('div', { class: 'actions' }, btn('Open in Development', () => go('dev', { ticket: t.key }), 'outline'));
}

function renderTickets() {
  const all = tickets();
  if (!selTicket || !S.tickets[selTicket]) selTicket = all[0]?.key || null;
  const t = selTicket ? S.tickets[selTicket] : null;
  const comments = t ? (t.comments || []).filter((c) => !c.bot).slice().reverse() : [];
  return [
    el('div', { class: 'head' },
      el('div', {}, el('h1', {}, 'Tickets'), el('p', { class: 'sub' }, S.lastFetch?.jira ? `Auto-fetched from Jira. Last fetch ${time(S.lastFetch.jira)}.` : 'Not fetched yet.')),
      el('div', { class: 'actions' }, el('span', { class: 'code' }, S.jql || 'Set JIRA_JQL in .env'), btn('Fetch now', () => act(api.fetchTickets(), 'Tickets fetched'), 'outline'))),
    el('div', { class: 'row' },
      el('section', { class: 'panel list', style: 'flex:1 1 380px', 'aria-label': 'Ticket list' },
        all.length ? all.map((x) => el('button', { class: 'list-item', 'aria-current': String(x.key === selTicket), onClick: () => { selTicket = x.key; render(); } },
          el('span', { class: 'top' }, el('span', { class: 'key' }, x.key), badge(STATUS, x.status)),
          el('span', {}, x.summary),
          el('span', { class: 'small muted' }, `${x.repo?.name || 'No repo'} · `, el('span', { class: `conf-${x.repo?.confidence || 'none'}` }, x.repo?.confidence || 'none'), ` · ${(x.comments || []).filter((c) => !c.bot).length} comments`)))
          : el('p', { class: 'empty' }, 'No tickets match the query yet. Check JIRA_JQL in .env, then fetch.')),
      t ? el('div', { class: 'side', style: 'flex:2 1 520px' },
        el('section', { class: 'panel' },
          el('div', { class: 'top', style: 'display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap' },
            el('button', { class: 'key', style: 'background:none;border:0;padding:0;cursor:pointer;text-decoration:underline', onClick: () => act(api.openLink(t.link)) }, t.key), badge(STATUS, t.status)),
          el('h2', {}, t.summary),
          t.error ? el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Error'), el('span', {}, t.error)) : null,
          el('span', { class: 'label' }, 'Repository'),
          el('span', {}, t.repo?.name || 'Not detected', ' ', el('span', { class: `conf-${t.repo?.confidence || 'none'}` }, `· ${t.repo?.confidence || 'none'}`)),
          el('span', { class: 'small muted' }, t.repo?.reason || '', t.repo?.candidates ? ` (${t.repo.candidates.join(', ')})` : ''),
          ['new', 'needs-repo', 'error', 'plan-ready', 'plan-stale'].includes(t.status) ? repoPicker(t) : null,
          ticketActions(t)),
        planView(t),
        el('section', { class: 'panel' },
          el('h2', {}, `Comments · newest first`),
          comments.length ? comments.map((c) => el('div', { class: 'comment' }, el('span', { class: 'small muted' }, `${c.author} · ${new Date(c.created).toLocaleString()}`), el('div', { class: 'body' }, c.body))) : el('p', { class: 'muted' }, 'No comments.'),
          (t.comments || []).some((c) => c.bot) ? el('span', { class: 'small muted' }, `${t.comments.filter((c) => c.bot).length} bot comment(s) hidden`) : null),
        el('section', { class: 'panel' }, el('details', {}, el('summary', {}, 'Description'), el('div', { class: 'pre', style: 'margin-top:10px' }, t.description || '(empty)'))))
        : el('section', { class: 'panel', style: 'flex:2 1 520px' }, el('p', { class: 'empty' }, 'Select a ticket.')))
  ];
}

// ---------- Development ----------
const STEPS = ['Ticket', 'Plan', 'Repository', 'Branch', 'Implement', 'Brief', 'PR description', 'Push & PR'];
function stepIndex(t) {
  const m = { new: 1, 'needs-repo': 2, planning: 1, 'plan-ready': 1, 'plan-stale': 1, queued: 3, branching: 3, dirty: 3, implementing: 4, blocked: 4, 'writing-brief': 5, 'pr-ready-running': 6, done: 7 };
  if (t.status in m) return m[t.status];
  if (['shipping', 'ship-failed'].includes(t.status)) return 7;
  if (t.status === 'shipped') return 8;
  return t.impl ? 5 : t.branch ? 4 : t.plan ? 3 : 1;
}

function devBody(t) {
  const parts = [];
  if (t.status === 'blocked') {
    const note = el('textarea', { class: 'note', placeholder: 'Optional: what you did or what Raphael should know', 'aria-label': 'Note for Raphael' });
    parts.push(el('div', { class: 'callout' },
      el('span', { class: 'title' }, `RAPHAEL BLOCKED · ${t.key}`),
      el('span', {}, t.blocked?.reason || ''),
      t.blocked?.action ? el('span', { class: 'pre' }, `What to do: ${t.blocked.action}`) : null,
      note,
      el('div', { class: 'actions' },
        btn('I handled it, continue', () => act(api.resolve(t.key, 'continue', note.value), 'Raphael is continuing'), 'primary'),
        btn('Skip it, note it in the brief', () => act(api.resolve(t.key, 'skip', note.value), 'Raphael is finishing without it')))));
  }
  if (t.status === 'dirty') {
    parts.push(el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Uncommitted changes'),
      el('span', {}, `${t.repo?.name} has changes FANG won't touch. Commit or stash them yourself, then retry.`),
      el('div', { class: 'log' }, (t.dirtyFiles || []).map((f) => el('div', {}, f))),
      el('div', { class: 'actions' }, btn('Retry', () => act(api.retry(t.key), 'Retrying'), 'primary'))));
  }
  if (t.status === 'error') {
    parts.push(el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Error'), el('span', {}, t.error || ''),
      el('div', { class: 'actions' }, btn('Retry', () => act(api.retry(t.key), 'Retrying'), 'primary'))));
  }
  if (t.status === 'ship-failed') {
    parts.push(el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Not pushed'), el('span', {}, t.shipError || ''),
      el('div', { class: 'actions' }, btn('Retry push and PR', () => act(api.ship(t.key), 'Pushing'), 'primary'))));
  }
  if (['done', 'shipped', 'shipping', 'ship-failed'].includes(t.status)) {
    const shipped = t.status === 'shipped';
    parts.push(el('section', { class: 'panel' },
      el('h2', {}, shipped ? `Done. Pull request #${t.prNumber} is open` : t.status === 'shipping' ? 'Pushing and opening the PR' : 'Implementation finished'),
      shipped ? el('div', { class: 'actions' }, btn('Open pull request', () => act(api.openLink(t.prUrl)), 'primary'),
        el('span', { class: 'small muted mono' }, `${t.key} → ${S.settings.baseBranch}${t.pushedSha ? ` · ${t.pushedSha.slice(0, 7)}` : ''}`)) : null,
      t.status === 'done' ? el('div', { class: 'actions' }, btn('Commit, push and open PR', () => act(api.ship(t.key), 'Pushing'), 'primary')) : null,
      el('p', {}, t.impl?.summary || ''),
      el('div', { class: 'actions' },
        t.briefPath ? btn('Open brief', () => act(api.openFile(t.briefPath)), 'outline') : null,
        t.prPath ? btn('Copy PR description', () => act(api.copyFile(t.prPath), 'PR description copied'), 'outline') : null,
        t.prPath ? btn('Open PR description', () => act(api.openFile(t.prPath))) : null),
      t.prError ? el('span', { class: 'small', style: 'color:var(--red)' }, `pr-ready: ${t.prError}`) : null,
      el('span', { class: 'label' }, 'Files changed'), list((t.impl?.filesChanged || []).map((f) => el('span', {}, el('span', { class: 'mono' }, f.path), `: ${f.summary}`))),
      t.impl?.manualSteps?.length ? el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Before shipping'), list(t.impl.manualSteps)) : null,
      el('p', { class: 'small muted' }, shipped ? 'Raphael never commits or pushes. FANG made one commit on this branch and pushed only this branch.' : S.settings.autoShip ? 'FANG commits, pushes this branch and opens the PR automatically.' : 'Auto push is off. Use the button when you have reviewed the diff.')));
  }
  if (['planning', 'plan-ready', 'plan-stale', 'new', 'needs-repo'].includes(t.status)) {
    parts.push(el('section', { class: 'panel' }, el('p', {}, 'This ticket is still being planned. Review and approve the plan on the Tickets screen.'),
      el('div', { class: 'actions' }, btn('Open ticket', () => go('tickets', { ticket: t.key }), 'outline'))));
  }
  const g = t.guard || {};
  parts.push(el('div', { class: 'row' },
    el('section', { class: 'panel', style: 'flex:3 1 520px', 'aria-label': 'Run log' },
      el('div', { style: 'display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap' }, el('h2', {}, 'Run log'),
        el('span', { class: 'small muted mono' }, t.branch ? `${t.branch} from origin/${S.settings.baseBranch}` : 'No branch yet')),
      el('div', { class: 'log' }, (t.log || []).length ? t.log.slice(-120).map((l) => el('div', { class: l.kind === 'guard' ? 'guard' : l.kind === 'tool-error' ? 'err' : '' }, `› ${l.who}: ${l.text}`)) : el('div', {}, 'Nothing has run yet.'))),
    el('aside', { class: 'panel', style: 'flex:1 1 300px', 'aria-label': 'Guards' },
      el('h2', {}, 'Guards'),
      [['Raphael commit / push', 'Blocked', true], ['FANG push', S.settings.autoShip ? `${t.key} only` : 'Off', true], ['Production credentials', 'Removed', true], ['Tests', g.testsEnabled ? 'Allowlist only' : 'Off', g.testsEnabled],
        ['Destructive commands', 'Blocked', true], ['.env edits', 'Blocked', true]].map(([k, v, on]) => el('div', { class: 'kv' }, el('span', {}, k), el('span', { class: `v${on ? '' : ' off'}` }, v))),
      g.testsReason ? el('span', { class: 'small muted' }, `Tests: ${g.testsReason}`) : null,
      t.guardBlocks?.length ? el('span', { class: 'small muted' }, `${t.guardBlocks.length} command(s) blocked during runs`) : null,
      t.tokens ? el('span', { class: 'small muted' }, 'Tokens on this ticket: ' + Object.entries(t.tokens).map(([a, n]) => `${a} ${kfmt(n)}`).join(', ')) : null)));
  return parts;
}

function renderDev() {
  const active = Object.values(S.tickets).filter((t) => t.approvedAt || ['queued', 'branching', 'implementing', 'blocked', 'writing-brief', 'pr-ready-running', 'done', 'dirty', 'shipping', 'shipped', 'ship-failed'].includes(t.status))
    .sort((a, b) => (b.approvedAt || 0) - (a.approvedAt || 0));
  if (!selTicket || !S.tickets[selTicket]) selTicket = active[0]?.key || null;
  const t = selTicket ? S.tickets[selTicket] : null;
  const picker = el('select', { 'aria-label': 'Ticket', onChange: (e) => { selTicket = e.target.value; render(); } },
    [...new Set([...(t ? [t] : []), ...active])].map((x) => el('option', { value: x.key, selected: x.key === selTicket }, `${x.key} · ${STATUS[x.status]?.[0] || x.status}`)));
  if (!t) return [el('div', { class: 'head' }, el('h1', {}, 'Development')), el('section', { class: 'panel' }, el('p', { class: 'empty' }, 'Approve a plan on the Tickets screen and the work shows up here.'))];
  const cur = stepIndex(t);
  return [
    el('div', { class: 'head' },
      el('div', {}, el('span', { class: 'key' }, `${t.key} · ${t.repo?.name || ''}`), el('h1', {}, t.summary)),
      el('div', { class: 'actions' }, picker, el('span', { class: 'chip' }, `Planner: ${S.settings.planner}`))),
    el('ol', { class: 'stepper', 'aria-label': 'Phases' }, STEPS.map((name, i) =>
      el('li', { class: i < cur ? 'done' : i === cur ? 'current' : '', 'aria-current': i === cur ? 'step' : null },
        el('span', { class: 'num' }, i < cur ? '✓' : String(i + 1)), el('span', { class: 'name' }, name)))),
    devBody(t)
  ];
}

// ---------- Settings ----------
function renderSettings() {
  const d = settingsDraft || (settingsDraft = JSON.parse(JSON.stringify(S.settings)));
  const bind = (key, transform = (v) => v) => (e) => { d[key] = transform(e.target.type === 'checkbox' ? e.target.checked : e.target.value); };
  const testText = Object.entries(d.testCommands || {}).flatMap(([repo, cmds]) => cmds.map((c) => `${repo}: ${c}`)).join('\n');
  const parseTests = (v) => {
    const out = {};
    for (const line of v.split('\n')) {
      const i = line.indexOf(':');
      if (i < 1) continue;
      const repo = line.slice(0, i).trim(), cmd = line.slice(i + 1).trim();
      if (repo && cmd) (out[repo] = out[repo] || []).push(cmd);
    }
    return out;
  };
  const lines = (v) => v.split('\n').map((x) => x.trim()).filter(Boolean);
  const field = (label, input) => el('label', { class: 'field' }, label, input);
  const radio = (name, value, label) => el('label', { class: 'radio' }, el('input', { type: 'radio', name, value, checked: d[name] === value, onChange: () => { d[name] = value; } }), label);
  return [
    el('div', { class: 'head' }, el('h1', {}, 'Settings'), el('div', { class: 'actions' }, btn('Save settings', async () => { const s = await act(api.saveSettings(settingsDraft), 'Settings saved'); if (s) { settingsDraft = null; } }, 'primary'))),
    el('div', { class: 'grid' },
      el('section', { class: 'panel' },
        el('h2', {}, 'Local repositories'),
        field('Repos root folder', el('div', { class: 'actions' }, el('span', { class: 'code', style: 'flex:1' }, d.repoRoot || 'Not set'),
          btn('Choose folder', async () => { const p = await act(api.pickFolder()); if (p && p !== true) { d.repoRoot = p; await act(api.saveSettings({ repoRoot: p }), 'Folder saved'); settingsDraft = null; render(); } }, 'sm'))),
        el('div', { class: 'actions' }, btn('Scan and fetch repos', () => act(api.scanRepos(), 'Repos fetched'), 'primary')),
        S.repos.length ? S.repos.map((r) => el('div', { class: 'kv' }, el('span', {}, r.name, el('br'), el('span', { class: 'small muted mono' }, r.slug || 'no origin')),
          el('span', { class: 'small', style: `color:${r.fetchError ? 'var(--red)' : 'var(--muted)'}` }, r.fetchError ? 'fetch failed' : r.fetchedAt ? `fetched ${time(r.fetchedAt)}` : ''))) : el('p', { class: 'muted' }, 'No repositories scanned yet.'),
        field('Repo map (Jira component or label → repo)', el('div', { class: 'actions' }, el('span', { class: 'code', style: 'flex:1' }, d.repoMapPath || 'repo-map.json next to FANG'),
          btn('Choose file', async () => { const p = await act(api.pickFile()); if (p && p !== true) d.repoMapPath = p; render(); }, 'sm')))),
      el('section', { class: 'panel' },
        el('h2', {}, 'Connections (.env)'),
        S.env.map((e) => el('div', { class: 'kv' }, el('span', { class: 'mono' }, e.key), el('span', { class: `v${e.set ? '' : ' off'}` }, e.set ? 'Set' : 'Missing'))),
        el('span', { class: 'small muted' }, 'Values are never shown here and never passed to Claude Code. Edit .env, then reload.'),
        el('div', { class: 'actions' }, btn('Reload .env', () => act(api.reloadEnv(), '.env reloaded'), 'sm')),
        field('Jira query (from JIRA_JQL)', el('span', { class: 'code' }, S.jql || 'Not set')),
        field('Check Jira and GitHub every', el('select', { onChange: bind('pollMinutes', Number) }, [5, 10, 15, 30].map((n) => el('option', { value: n, selected: d.pollMinutes === n }, `${n} minutes`))))),
      el('section', { class: 'panel' },
        el('h2', {}, 'Development'),
        el('label', { class: 'radio' }, el('input', { type: 'checkbox', checked: d.autoPlan, onChange: bind('autoPlan') }), 'Plan new tickets automatically (nothing touches your repos until you approve)'),
        field('Planner skill', el('input', { value: d.planner, onInput: bind('planner') })),
        field('Coding agent', el('input', { value: d.implementer, onInput: bind('implementer') })),
        field('PR description skill', el('input', { value: d.prSkill, onInput: bind('prSkill') })),
        field('Base branch', el('input', { value: d.baseBranch, onInput: bind('baseBranch') })),
        el('label', { class: 'radio' }, el('input', { type: 'checkbox', checked: d.autoShip, onChange: bind('autoShip') }), 'After implementation, commit, push the GEEK-##### branch and open a PR into the base branch'),
        el('label', { class: 'radio' }, el('input', { type: 'checkbox', checked: d.prDraft, onChange: bind('prDraft') }), 'Open the PR as a draft'),
        el('label', { class: 'radio' }, el('input', { type: 'checkbox', checked: d.autoFixConflicts, onChange: bind('autoFixConflicts') }), 'Fix merge conflicts on my PRs automatically (merge the base in, push only my PR branch)'),
        el('label', { class: 'radio' }, el('input', { type: 'checkbox', checked: d.autoFixComments, onChange: bind('autoFixComments') }), 'Fix verified review comments on my PRs automatically (push only my PR branch)'),
        field('Brief folder', el('input', { value: d.briefDir, onInput: bind('briefDir') }))),
      el('section', { class: 'panel' },
        el('h2', {}, 'Safety guards'),
        field('Allowlisted test commands, one per line as "repo: command"', el('textarea', { onInput: (e) => { d.testCommands = parseTests(e.target.value); }, placeholder: 'wannahookup: npm test' }, testText)),
        field('Extra read-only commands Raphael may run, one per line', el('textarea', { onInput: (e) => { d.safeCommands = lines(e.target.value); }, placeholder: 'npm run lint' }, (d.safeCommands || []).join('\n'))),
        field('Test database hosts besides localhost, comma separated', el('input', { value: (d.testHosts || []).join(', '), onInput: (e) => { d.testHosts = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); } })),
        el('span', { class: 'small muted' }, 'Always on: agents can\'t commit or push, FANG only pushes GEEK-##### branches, secret-looking files are never committed, production credentials removed from agents, .env edits blocked, migrations, seeders, database clients and installs blocked.')),
      el('section', { class: 'panel' },
        el('h2', {}, 'Veronica'),
        el('label', { class: 'radio' }, el('input', { type: 'checkbox', checked: d.autoReview, onChange: bind('autoReview') }), 'Review PRs assigned to me automatically (off: they wait for your Review click)'),
        field('Reviewer agent', el('input', { value: d.reviewer, onInput: bind('reviewer') })),
        el('fieldset', {}, el('legend', {}, 'Posting findings'), radio('veronicaPostMode', 'check', 'I check first, then post with one click (recommended)'), radio('veronicaPostMode', 'auto', 'Post automatically when the review finishes')),
        el('fieldset', {}, el('legend', {}, 'Approvals'), radio('approveMode', 'click', 'Wait for my click (recommended)'), radio('approveMode', 'auto', 'Auto-approve when there are no findings, the diff is small and CI passes')),
        field('Largest diff to auto-approve (lines)', el('input', { type: 'number', min: 1, value: d.autoApproveMaxLines, onInput: bind('autoApproveMaxLines', Number) })),
        field('Signature added to posted reviews (leave empty for none)', el('input', { value: d.reviewSignature, onInput: bind('reviewSignature') }))))
  ];
}

// ---------- render ----------
function render() {
  if (!S) return;
  renderTabs();
  $view.className = view === 'hub' ? 'hub' : '';
  if (view === 'hub') {
    if ($view.dataset.view !== 'hub') $view.replaceChildren(...hubShell);
    $view.dataset.view = 'hub';
    fillHub();
    return;
  }
  const views = { tickets: renderTickets, dev: renderDev, settings: renderSettings };
  const scroll = $view.dataset.view === view ? $view.scrollTop : 0;
  $view.dataset.view = view;
  $view.replaceChildren(...views[view]().flat().filter(Boolean));
  $view.scrollTop = scroll;
}

api.onState((s) => {
  S = s;
  // Don't wipe what you're typing: settings and open text boxes only redraw on demand.
  const typing = document.activeElement && ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName);
  if (view === 'settings' || typing) { renderTabs(); return; }
  render();
});
const liveTimers = {};
api.onSignal((sig) => {
  globe.signal(sig);
  const row = usageEl.querySelector(`[data-agent="${sig.agent}"]`);
  if (!row || sig.type !== 'work') return;
  row.classList.add('live');
  clearTimeout(liveTimers[sig.agent]);
  liveTimers[sig.agent] = setTimeout(() => row.classList.remove('live'), 8000);
});
api.state().then((r) => { if (r.ok) { S = r.data; render(); } });

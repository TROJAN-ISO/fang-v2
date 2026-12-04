'use strict';
/* global FangGlobe */
const api = window.fang;
const $view = document.getElementById('view');
let S = null;
let view = 'hub';
let selTicket = null;
let selReview = null;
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
  shipping: ['Pushing', 'work'], shipped: ['PR opened', 'good'], 'ship-failed': ['Not pushed', 'bad'],
  dirty: ['Uncommitted changes', 'wait'], error: ['Error', 'bad']
};
const REVIEW_STATUS = {
  reviewing: ['Reviewing', 'work'], 'has-findings': ['Findings to post', 'wait'], clean: ['Ready to approve', 'good'],
  commented: ['Commented', ''], approved: ['Approved', 'good'], draft: ['Draft, skipped', ''], error: ['Error', 'bad']
};
const NEEDS_YOU_T = ['needs-repo', 'plan-ready', 'plan-stale', 'blocked', 'dirty', 'error', 'ship-failed'];
const badge = (map, status) => { const [label, cls] = map[status] || [status || 'Unknown', '']; return el('span', { class: `badge ${cls}` }, label); };

function tickets() {
  return Object.values(S.tickets).filter((t) => t.inQuery || !['done', 'shipped'].includes(t.status) || (t.doneAt && Date.now() - t.doneAt < 3 * 864e5))
    .sort((a, b) => (NEEDS_YOU_T.includes(b.status) - NEEDS_YOU_T.includes(a.status)) || a.key.localeCompare(b.key));
}
function reviews() { return Object.values(S.reviews).filter((r) => r.assigned).sort((a, b) => String(b.updated).localeCompare(String(a.updated))); }
function reviewNeedsYou(r) { return (r.status === 'has-findings' && !r.posted) || r.status === 'clean' || r.status === 'error'; }

// ---------- tabs ----------
function renderTabs() {
  const counts = { tickets: tickets().filter((t) => NEEDS_YOU_T.includes(t.status)).length, review: reviews().filter(reviewNeedsYou).length };
  document.querySelectorAll('.tab').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.view === view));
    const base = { hub: 'Command Center', tickets: 'Tickets', dev: 'Development', review: 'PR Review', settings: 'Settings' }[b.dataset.view];
    b.textContent = base;
    const c = counts[b.dataset.view];
    if (c) b.append(el('span', { class: 'count', 'aria-label': `${c} need you` }, c));
  });
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
function go(v, opts = {}) {
  view = v;
  if (opts.ticket) selTicket = opts.ticket;
  if (opts.review) selReview = opts.review;
  if (v === 'settings') settingsDraft = null;
  render();
}

// ---------- Command Center ----------
function tokenBar() {
  const by = S.tokens?.byAgent || {};
  const order = [['a1my', '#FFDC78'], ['Raphael', '#FF7300'], ['Veronica', '#B44100'], ['pr-ready', '#FFB27A']];
  const total = order.reduce((n, [a]) => n + (by[a]?.tokens || 0), 0);
  return el('div', { class: 'token-bar', role: 'status', 'aria-label': 'Token usage today' },
    el('strong', {}, 'Tokens today'),
    el('span', { class: 'total' }, kfmt(total)),
    el('span', { class: 'split', 'aria-hidden': 'true' }, order.map(([a, c]) => el('span', { style: `width:${total ? ((by[a]?.tokens || 0) / total) * 100 : 0}%;background:${c}` }))),
    order.map(([a, c]) => el('span', {}, el('span', { style: `color:${c}` }, a), ' ', kfmt(by[a]?.tokens || 0)))
  );
}

function needsYou() {
  const items = [];
  for (const t of tickets()) {
    if (!NEEDS_YOU_T.includes(t.status)) continue;
    const msg = {
      'needs-repo': t.repo?.reason || 'Pick which repository this ticket belongs to.',
      'plan-ready': t.plan?.conflicts?.length ? 'Plan ready, with conflicts to check.' : 'Plan ready for your approval.',
      'plan-stale': 'New comments arrived after planning.',
      blocked: t.blocked?.reason || 'Raphael is waiting for you.',
      dirty: `${t.repo?.name} has uncommitted changes.`,
      error: t.error || 'Something failed.',
      'ship-failed': t.shipError || 'Push or PR failed.'
    }[t.status];
    items.push(el('div', { class: t.status === 'blocked' ? 'callout' : 'card' },
      el('span', { class: 'title small', style: 'font-weight:600;color:var(--yellow)' }, `${STATUS[t.status][0]} · ${t.key}`),
      el('span', {}, msg),
      el('div', { class: 'actions' }, btn(['blocked', 'dirty', 'ship-failed'].includes(t.status) ? 'Open in Development' : 'Open ticket', () => go(['blocked', 'dirty', 'ship-failed'].includes(t.status) ? 'dev' : 'tickets', { ticket: t.key }), 'sm outline'))));
  }
  for (const r of reviews().filter(reviewNeedsYou)) {
    items.push(el('div', { class: 'card' },
      el('span', { class: 'small', style: 'font-weight:600;color:var(--orange-text)' }, `${REVIEW_STATUS[r.status][0]} · ${r.repo} #${r.number}`),
      el('span', {}, r.title),
      el('div', { class: 'actions' }, btn('Open in PR Review', () => go('review', { review: r.id }), 'sm outline'))));
  }
  return items.length ? items : [el('p', { class: 'empty' }, 'Nothing needs you right now.')];
}

function renderHub() {
  const lf = S.lastFetch || {};
  return [
    el('div', { class: 'head' },
      el('div', {}, el('h1', {}, 'Command Center'), el('p', { class: 'sub' }, 'Both pipelines report to the globe. Packets show work moving between skills and agents.')),
      el('div', { class: 'actions' },
        el('span', { class: 'chip' }, `Jira every ${S.settings.pollMinutes} min${lf.jira ? ` · last ${time(lf.jira)}` : ''}`),
        el('span', { class: 'chip' }, `GitHub · review-requested:@me${lf.github ? ` · last ${time(lf.github)}` : ''}`),
        btn('Fetch now', async () => { await act(api.fetchTickets()); await act(api.syncReviews()); }, 'outline'))),
    el('div', { class: 'row' },
      el('section', { class: 'panel globe-panel', 'aria-label': 'Workflow globe' },
        tokenBar(), globeCanvas,
        el('div', { class: 'legend' },
          el('span', {}, el('span', { class: 'dot', style: 'background:#FF7300' }), 'Working'),
          el('span', {}, el('span', { class: 'dot', style: 'border:2px dashed #FFD27A' }), 'Blocked, needs you'),
          el('span', {}, el('span', { class: 'dot', style: 'background:#4A3D33' }), 'Idle'),
          el('span', {}, el('span', { class: 'dot', style: 'width:6px;height:6px;background:#FFDC78' }), 'Packet in flight'))),
      el('aside', { class: 'side' },
        el('section', { class: 'panel' }, el('h2', {}, 'Needs you'), needsYou()),
        el('section', { class: 'panel' }, el('h2', {}, 'Live activity'),
          S.activity.length ? S.activity.slice(0, 14).map((a) => el('div', { class: 'feed-item' }, el('time', {}, time(a.at)),
            el('div', {}, el('div', { class: 'who' }, a.who), el('div', {}, a.what)))) : el('p', { class: 'empty' }, 'No activity yet.'))))
  ];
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
      el('h2', {}, shipped ? `Pull request #${t.prNumber} is open` : t.status === 'shipping' ? 'Pushing and opening the PR' : 'Implementation finished'),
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

// ---------- PR Review ----------
function renderReview() {
  const all = reviews();
  if (!selReview || !S.reviews[selReview]) selReview = all[0]?.id || null;
  const r = selReview ? S.reviews[selReview] : null;
  const findings = r ? [...(r.inline || []), ...(r.general || [])] : [];
  return [
    el('div', { class: 'head' },
      el('div', {}, el('h1', {}, 'PR Review'), el('p', { class: 'sub' }, `Veronica reviews PRs where you're the requested reviewer. She comments or approves, never requests changes. Posting: ${S.settings.veronicaPostMode === 'auto' ? 'automatic' : 'you check first'}.`)),
      el('div', { class: 'actions' }, el('span', { class: 'code' }, `is:open is:pr review-requested:@me org:${S.org}`), btn('Check now', () => act(api.syncReviews(), 'Checked'), 'outline'))),
    el('div', { class: 'row' },
      el('section', { class: 'panel list', style: 'flex:1 1 320px', 'aria-label': 'Assigned pull requests' },
        all.length ? all.map((x) => el('button', { class: 'list-item', 'aria-current': String(x.id === selReview), onClick: () => { selReview = x.id; render(); } },
          el('span', { class: 'top' }, el('span', { class: 'key' }, `${x.repo.split('/')[1]} #${x.number}`), badge(REVIEW_STATUS, x.status)),
          el('span', {}, x.title), el('span', { class: 'small muted' }, `${x.author} · ${x.changedFiles ?? '?'} files`)))
          : el('p', { class: 'empty' }, 'No PRs are waiting on your review.')),
      r ? el('section', { class: 'panel', style: 'flex:2 1 520px', 'aria-label': 'Review detail' },
        el('div', { style: 'display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap' },
          el('button', { class: 'key', style: 'background:none;border:0;padding:0;cursor:pointer;text-decoration:underline', onClick: () => act(api.openLink(r.url)) }, `${r.repo} #${r.number}`), badge(REVIEW_STATUS, r.status)),
        el('h2', {}, r.title),
        el('span', { class: 'small muted' }, r.reviewedSha ? `Reviewed at ${r.reviewedSha.slice(0, 7)}. Re-reviews only when new commits land.` : 'Not reviewed yet.'),
        r.error ? el('div', { class: 'callout' }, el('span', { class: 'title' }, 'Error'), el('span', {}, r.error)) : null,
        r.summary ? el('p', {}, r.summary) : null,
        findings.length ? [el('span', { class: 'label' }, r.posted ? 'Findings · posted as comments' : 'Findings · will post as comments on these lines'),
          findings.map((f) => el('div', { class: 'finding' },
            el('span', {}, el('span', { class: f.severity === 'bug' ? 'sev-bug' : 'sev-issue' }, f.severity === 'bug' ? 'Possible bug' : 'Issue'), '  ', el('span', { class: 'small muted mono' }, `${f.path}${f.line ? `:${f.line}` : ''}`), (r.general || []).includes(f) ? el('span', { class: 'small muted' }, ' (in summary: line not in diff)') : null),
            el('div', { class: 'pre' }, f.body.replace(/^\*\*(Possible bug|Issue)\.\*\* /, ''))))]
          : r.status === 'clean' ? el('div', { class: 'card' }, 'No bugs or issues found against the diff or the senior lessons.') : null,
        el('div', { class: 'actions' },
          r.status === 'has-findings' && !r.posted ? btn(`Post ${findings.length} comment${findings.length > 1 ? 's' : ''}`, () => act(api.postReview(r.id), 'Comments posted'), 'primary') : null,
          btn('Approve', () => act(api.approvePR(r.id), 'Approved'), 'good', { disabled: r.status !== 'clean' }),
          btn('Review again', () => act(api.rerunReview(r.id), 'Reviewing again'), 'sm')),
        el('span', { class: 'small muted' }, r.status === 'clean' ? 'Approval goes out under your name, so it waits for this click unless gated auto-approve is on.' : 'Approve unlocks only when there are no findings.'),
        el('p', { class: 'small muted', style: 'border-top:1px solid var(--line-2);padding-top:12px' }, 'Request changes is off by design. FANG only sends COMMENT or APPROVE.'))
        : el('section', { class: 'panel', style: 'flex:2 1 520px' }, el('p', { class: 'empty' }, 'Select a pull request.')))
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
        field('Brief folder', el('input', { value: d.briefDir, onInput: bind('briefDir') }))),
      el('section', { class: 'panel' },
        el('h2', {}, 'Safety guards'),
        field('Allowlisted test commands, one per line as "repo: command"', el('textarea', { onInput: (e) => { d.testCommands = parseTests(e.target.value); }, placeholder: 'wannahookup: npm test' }, testText)),
        field('Extra read-only commands Raphael may run, one per line', el('textarea', { onInput: (e) => { d.safeCommands = lines(e.target.value); }, placeholder: 'npm run lint' }, (d.safeCommands || []).join('\n'))),
        field('Test database hosts besides localhost, comma separated', el('input', { value: (d.testHosts || []).join(', '), onInput: (e) => { d.testHosts = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); } })),
        el('span', { class: 'small muted' }, 'Always on: agents can\'t commit or push, FANG only pushes GEEK-##### branches, secret-looking files are never committed, production credentials removed from agents, .env edits blocked, migrations, seeders, database clients and installs blocked.')),
      el('section', { class: 'panel' },
        el('h2', {}, 'Veronica'),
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
  const views = { hub: renderHub, tickets: renderTickets, dev: renderDev, review: renderReview, settings: renderSettings };
  const scroll = $view.scrollTop;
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
api.onSignal((sig) => globe.signal(sig));
api.state().then((r) => { if (r.ok) { S = r.data; render(); } });

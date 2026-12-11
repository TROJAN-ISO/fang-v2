'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Jira } = require('./jira');
const { detectRepo, loadRepoMap } = require('./repos');
const { createTicketBranch, commitAndPush, commitMessage } = require('./git');
const { GitHub } = require('./github');
const { runClaude } = require('./claude');
const { dbHostCheck } = require('./guards');
const P = require('./prompts');

// Statuses a ticket moves through:
// new → needs-repo → planning → plan-ready (or plan-stale) → queued → branching →
// implementing → blocked → writing-brief → pr-ready-running → done → shipping → shipped;
// or dirty / error / ship-failed.

class Pipeline {
  constructor({ store, getSettings, getEnv }) {
    this.store = store;
    this.getSettings = getSettings;
    this.getEnv = getEnv;
    this.queue = Promise.resolve(); // one Raphael run at a time across all repos, in the repo's own checkout
    this.planning = new Set();
    this.pkgDir = path.join(os.tmpdir(), 'fang-tickets');
    fs.mkdirSync(this.pkgDir, { recursive: true });
  }

  jira() { return new Jira(this.getEnv()); }

  repoMap() {
    const s = this.getSettings();
    return loadRepoMap(s.repoMapPath || path.join(__dirname, '..', 'repo-map.json'));
  }

  async sync() {
    const jira = this.jira();
    this.store.signal('jira', 'work');
    const issues = await jira.search();
    const keys = new Set(issues.map((i) => i.key));
    let fresh = 0;
    const map = this.repoMap();
    for (const issue of issues) {
      const prev = this.store.ticket(issue.key);
      const changed = !prev || prev.jiraUpdated !== issue.jiraUpdated;
      if (!prev) fresh++;
      if (!changed) continue;
      const comments = await jira.comments(issue.key);
      const next = { ...issue, comments, commentCount: comments.length, inQuery: true };
      if (!prev) Object.assign(next, { status: 'new', createdAt: Date.now() });
      const t = this.store.updateTicket(issue.key, next);
      if (!t.repo || (!t.repo.path && t.repo.confidence !== 'manual')) {
        this.store.updateTicket(issue.key, { repo: detectRepo(t, this.store.state.repos, map) });
      }
      const cur = this.store.ticket(issue.key);
      if (cur.status === 'plan-ready' && cur.planCommentCount !== cur.commentCount) {
        this.store.updateTicket(issue.key, { status: 'plan-stale' });
        this.store.log('Jira', `${issue.key} has new comments since it was planned`, 'blocked');
      }
    }
    for (const t of Object.values(this.store.state.tickets)) {
      if (!keys.has(t.key) && t.inQuery) this.store.updateTicket(t.key, { inQuery: false });
    }
    this.store.state.lastFetch.jira = Date.now();
    this.store.log('Jira', fresh ? `${fresh} new sprint ticket${fresh > 1 ? 's' : ''}` : 'Tickets checked, nothing new', 'done');
    this.autoPlan();
  }

  autoPlan() {
    if (!this.getSettings().autoPlan) return;
    for (const t of Object.values(this.store.state.tickets)) {
      if (t.inQuery && t.status === 'new' && t.repo?.path && ['high', 'medium', 'manual'].includes(t.repo.confidence)) {
        this.plan(t.key).catch(() => { /* recorded on the ticket */ });
      }
    }
    for (const t of Object.values(this.store.state.tickets)) {
      if (t.status === 'new' && !t.repo?.path) this.store.updateTicket(t.key, { status: 'needs-repo' });
    }
  }

  setRepo(key, repoPath) {
    const r = this.store.state.repos.find((x) => x.path === repoPath);
    if (!r) throw new Error('That repository is not in the scanned list. Scan repos first.');
    const t = this.store.ticket(key);
    const status = ['new', 'needs-repo', 'error'].includes(t.status) ? 'new' : t.status;
    this.store.updateTicket(key, { repo: { path: r.path, name: r.name, confidence: 'manual', reason: 'Picked by you' }, status, plan: status === 'new' ? null : t.plan });
    this.autoPlan();
  }

  writePackage(t) {
    const file = path.join(this.pkgDir, `${t.key}.md`);
    fs.writeFileSync(file, P.ticketPackage(t));
    return file;
  }

  async plan(key) {
    if (this.planning.has(key)) return;
    const t = this.store.ticket(key);
    if (!t?.repo?.path) throw new Error('Pick a repository for this ticket first.');
    const s = this.getSettings();
    this.planning.add(key);
    this.store.updateTicket(key, { status: 'planning', error: null, log: [] });
    this.store.log('a1my', `Planning ${key}`, 'work');
    try {
      const pkg = this.writePackage(t);
      const res = await runClaude({
        bin: this.getEnv().CLAUDE_BIN, cwd: t.repo.path, model: s.model || undefined,
        prompt: P.planPrompt(t, pkg, s.planner),
        tools: 'Read,Grep,Glob,Skill',
        addDirs: [this.pkgDir],
        guard: { profile: 'plan', writeRoots: [] },
        onEvent: (e) => this.trace(key, 'a1my', e)
      });
      this.store.addTokens('a1my', res.usage, key);
      if (res.isError) throw new Error(`a1my stopped: ${String(res.text || 'Claude Code reported an error').slice(0, 300)}`);
      if (!res.json || !Array.isArray(res.json.steps)) throw new Error('a1my finished without a readable plan. Retry, or check the a1my skill output in Claude Code.');
      const latest = this.store.ticket(key);
      const stale = latest.commentCount !== t.commentCount;
      this.store.updateTicket(key, { status: stale ? 'plan-stale' : 'plan-ready', plan: res.json, planCommentCount: t.commentCount, plannedAt: Date.now() });
      this.store.log('a1my', `Plan ready for ${key}${res.json.conflicts?.length ? ', with conflicts to check' : ''}`, 'done');
    } catch (e) {
      this.store.updateTicket(key, { status: 'error', error: e.message });
      this.store.log('a1my', `Planning ${key} failed: ${e.message}`, 'error');
      throw e;
    } finally {
      this.planning.delete(key);
    }
  }

  approvePlan(key, note) {
    const t = this.store.ticket(key);
    if (!['plan-ready'].includes(t.status)) throw new Error('Only a ready, up-to-date plan can be approved.');
    this.store.updateTicket(key, { status: 'queued', planNote: note || '', approvedAt: Date.now() });
    this.store.log('Raphael', `${key} queued for implementation`, 'info');
    this.enqueue(key);
  }

  // Runs fn after everything already queued; a failure never blocks the next job.
  serial(fn) {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => {});
    return next;
  }

  enqueue(key) {
    return this.serial(() => this.implement(key)).catch(() => { /* recorded on the ticket */ });
  }

  trace(key, who, e) {
    const t = this.store.ticket(key);
    if (!t) return;
    const log = (t.log || []).slice(-300);
    if (e.kind === 'start') return;
    log.push({ at: Date.now(), who, kind: e.kind, text: e.text });
    this.store.updateTicket(key, { log });
    if (e.kind === 'tool' || e.kind === 'text') this.store.signal(who, 'work');
    if (e.kind === 'guard') this.store.signal(who, 'work');
  }

  testsInfo(t) {
    const s = this.getSettings();
    const cmds = s.testCommands[t.repo.name] || [];
    const db = dbHostCheck(t.repo.path, s.testHosts);
    if (!cmds.length) return { enabled: false, cmds, reason: 'no test commands are allowlisted for this repo', text: 'No tests are allowlisted for this repo. Do not run tests; list what should be tested under testsSkipped.' };
    if (!db.ok) return { enabled: false, cmds, reason: db.reason, text: `Tests are off because ${db.reason}. Do not run tests; list them under testsSkipped.` };
    return { enabled: true, cmds, reason: db.reason, text: `You may run only these test commands, limited to tests covering your changes: ${cmds.join(' | ')}` };
  }

  async implement(key) {
    let t = this.store.ticket(key);
    const s = this.getSettings();
    try {
      // New comments since planning? Stop and show them first.
      const comments = await this.jira().comments(key);
      if (comments.length !== t.planCommentCount) {
        this.store.updateTicket(key, { comments, commentCount: comments.length, status: 'plan-stale' });
        this.store.log('a1my', `${key} got new comments after planning. Re-plan or re-approve.`, 'blocked');
        return;
      }
      this.store.updateTicket(key, { status: 'branching', error: null });
      const br = await createTicketBranch(t.repo.path, key, s.baseBranch);
      this.store.updateTicket(key, { branch: br.branch, branchCreated: br.created });
      this.store.log('Git', `${br.created ? 'Created' : 'Switched to'} ${key} ${br.created ? `from origin/${s.baseBranch}` : '(already existed)'}`, 'done');
    } catch (e) {
      if (e.code === 'DIRTY') {
        this.store.updateTicket(key, { status: 'dirty', dirtyFiles: e.files, error: e.message });
        this.store.log('Git', `${key}: ${t.repo.name} has uncommitted changes`, 'blocked');
        return;
      }
      this.store.updateTicket(key, { status: 'error', error: e.message });
      this.store.log('Git', `${key}: ${e.message}`, 'error');
      return;
    }
    t = this.store.ticket(key);
    const pkg = this.writePackage(t);
    await this.runRaphael(key, { prompt: P.implementPrompt(t, pkg, t.plan, this.testsInfo(t).text) });
  }

  guardFor(t) {
    const s = this.getSettings();
    const tests = this.testsInfo(t);
    return {
      profile: 'implement',
      testsEnabled: tests.enabled,
      testsReason: tests.reason,
      testCommands: tests.cmds,
      safeCommands: s.safeCommands,
      writeRoots: [t.repo.path]
    };
  }

  async runRaphael(key, { prompt, resume }) {
    const t = this.store.ticket(key);
    const s = this.getSettings();
    const guard = this.guardFor(t);
    this.store.updateTicket(key, { status: 'implementing', error: null, blocked: null, guard: { testsEnabled: guard.testsEnabled, testsReason: guard.testsReason, testCommands: guard.testCommands } });
    this.store.log('Raphael', `${resume ? 'Continuing' : 'Implementing'} ${key}`, 'work');
    try {
      const res = await runClaude({
        bin: this.getEnv().CLAUDE_BIN, cwd: t.repo.path, model: s.model || undefined,
        prompt, resume, agent: s.implementer,
        permissionMode: 'acceptEdits',
        allow: ['Bash', 'Edit', 'Write', 'MultiEdit', 'Read', 'Grep', 'Glob', 'Skill'],
        disallow: ['EnterWorktree', 'ExitWorktree'], // work in the repo's checkout, never a worktree
        addDirs: [this.pkgDir],
        guard,
        onEvent: (e) => this.trace(key, 'Raphael', e)
      });
      this.store.addTokens('Raphael', res.usage, key);
      this.store.updateTicket(key, { sessionId: res.sessionId, guardBlocks: [...(t.guardBlocks || []), ...res.guardBlocks].slice(-50) });
      const out = res.json;
      if (!out || !['done', 'blocked'].includes(out.status)) {
        this.store.updateTicket(key, { status: 'blocked', blocked: { reason: 'Raphael finished without a readable result.', action: 'Open the log, then continue or skip.' } });
        this.store.log('Raphael', `${key} needs you: no readable result`, 'blocked');
        return;
      }
      if (out.status === 'blocked') {
        this.store.updateTicket(key, { status: 'blocked', impl: out, blocked: { reason: out.blockedReason || 'Blocked', action: out.developerAction || '' } });
        this.store.log('Raphael', `RAPHAEL BLOCKED on ${key}: ${out.blockedReason || ''}`, 'blocked');
        return;
      }
      this.store.updateTicket(key, { impl: out });
      this.store.log('Raphael', `Finished ${key}: ${out.filesChanged?.length || 0} files changed`, 'done');
      await this.finish(key);
    } catch (e) {
      this.store.updateTicket(key, { status: 'error', error: e.message });
      this.store.log('Raphael', `${key} failed: ${e.message}`, 'error');
    }
  }

  async resolveBlocked(key, action, note) {
    const t = this.store.ticket(key);
    if (t.status !== 'blocked' || !t.sessionId) throw new Error('This ticket is not waiting on you.');
    return this.serial(() => this.runRaphael(key, { prompt: P.resumePrompt(action, note), resume: t.sessionId }));
  }

  async finish(key) {
    const s = this.getSettings();
    let t = this.store.ticket(key);
    this.store.updateTicket(key, { status: 'writing-brief' });
    fs.mkdirSync(s.briefDir, { recursive: true });
    const briefPath = path.join(s.briefDir, `${key}.md`);
    fs.writeFileSync(briefPath, P.briefMarkdown(t, t.impl || {}, s.autoShip));
    this.store.updateTicket(key, { briefPath });
    this.store.log('Brief', `Brief saved for ${key}`, 'done');

    t = this.store.ticket(key);
    const prPath = path.join(s.briefDir, `${key}-pr.md`);
    this.store.updateTicket(key, { status: 'pr-ready-running' });
    this.store.log('pr-ready', `Writing PR description for ${key}`, 'work');
    try {
      const res = await runClaude({
        bin: this.getEnv().CLAUDE_BIN, cwd: t.repo.path, model: s.model || undefined,
        prompt: P.prReadyPrompt(t, briefPath, prPath, s.prSkill),
        permissionMode: 'acceptEdits',
        allow: ['Bash', 'Write', 'Read', 'Grep', 'Glob', 'Skill'],
        addDirs: [s.briefDir],
        guard: { profile: 'prready', testsEnabled: false, testCommands: [], safeCommands: [], extraSafe: ['git fetch origin', 'git branch --show-current'], writeRoots: [s.briefDir] },
        onEvent: (e) => this.trace(key, 'pr-ready', e)
      });
      this.store.addTokens('pr-ready', res.usage, key);
      if (!fs.existsSync(prPath)) throw new Error('pr-ready finished but the description file is missing.');
      this.store.updateTicket(key, { status: 'done', prPath, doneAt: Date.now() });
      this.store.log('pr-ready', `PR description for ${key} saved`, 'done');
    } catch (e) {
      this.store.updateTicket(key, { status: 'done', prError: e.message, doneAt: Date.now() });
      this.store.log('pr-ready', `${key}: ${e.message}`, 'error');
    }
    if (s.autoShip) await this.ship(key);
  }

  // Fallback body in the pr-ready template, if pr-ready didn't produce one.
  prBody(t) {
    if (t.prPath && fs.existsSync(t.prPath)) return fs.readFileSync(t.prPath, 'utf8');
    const files = (t.impl?.filesChanged || []).map((f) => `- \`${f.path}\` — ${f.summary}`).join('\n') || '- See the diff';
    return `# Ticket\n[${t.key}: ${t.summary}](${t.link})\n\n# Description\n${t.impl?.summary || t.plan?.summary || ''}\n\n# Changes made\n${files}\n`;
  }

  // Commit Raphael's work on GEEK-#####, push only that branch, open a PR into develop.
  async ship(key) {
    const s = this.getSettings();
    const t = this.store.ticket(key);
    const repo = this.store.state.repos.find((r) => r.path === t.repo?.path);
    this.store.updateTicket(key, { status: 'shipping', shipError: null });
    this.store.log('GitHub', `Committing and pushing ${key}`, 'work');
    try {
      if (!repo?.slug) throw new Error(`Couldn't tell which GitHub repo ${t.repo?.name || 'this'} is (no origin remote). Rescan repos.`);
      const gh = new GitHub(this.getEnv());
      const pushed = await commitAndPush(t.repo.path, key, commitMessage(key, t.summary));
      this.store.updateTicket(key, { pushedSha: pushed.sha, pushedAt: Date.now() });
      this.store.log('Git', `Pushed ${key}${pushed.committed ? ` (${pushed.files.length} file${pushed.files.length === 1 ? '' : 's'})` : ''}`, 'done');
      let pr = await gh.openPRFor(repo.slug, key);
      const reused = Boolean(pr);
      if (!pr) pr = await gh.createPR(repo.slug, { title: `${key}: ${t.summary}`, head: key, base: s.baseBranch, body: this.prBody(t), draft: s.prDraft });
      this.store.updateTicket(key, { status: 'shipped', prUrl: pr.html_url, prNumber: pr.number, shippedAt: Date.now() });
      this.store.log('GitHub', `${reused ? 'PR already open' : 'Opened PR'} #${pr.number} for ${key} into ${s.baseBranch}`, 'done');
    } catch (e) {
      this.store.updateTicket(key, { status: 'ship-failed', shipError: e.message });
      this.store.log('GitHub', `${key} not shipped: ${e.message}`, e.code === 'SECRETS' ? 'blocked' : 'error');
    }
  }

  retry(key) {
    const t = this.store.ticket(key);
    if (t.status === 'ship-failed' || t.status === 'done') return this.ship(key);
    if (t.status === 'plan-stale') return this.plan(key);
    if (t.status === 'dirty' || (t.status === 'error' && t.plan && t.approvedAt)) {
      this.store.updateTicket(key, { status: 'queued', error: null });
      return this.enqueue(key);
    }
    if (t.status === 'error' || t.status === 'new' || t.status === 'needs-repo') return this.plan(key);
    throw new Error('Nothing to retry for this ticket.');
  }
}

module.exports = { Pipeline };

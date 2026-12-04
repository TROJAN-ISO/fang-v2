'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { GitHub } = require('./github');
const { runClaude } = require('./claude');
const { checkoutPRBranch, startMerge, abortMerge, changedFiles, dirtyFiles, commitAndPush, workBranch, MAX_COMMIT_LEN } = require('./git');
const P = require('./prompts');

// Your own open PRs. Statuses: open | conflict | comments → fixing → pushed;
// needs-you (FANG stopped and nothing was pushed) | error.
// Raphael does the edits; FANG pushes only the PR's own branch, never develop or main.

const MARKER = /^(<{7}|>{7})( |$)/m;
const isBot = (login) => /\[bot\]$/.test(login);

class StopError extends Error {}

class MyPRs {
  constructor({ store, getSettings, getEnv, pipeline }) {
    this.store = store;
    this.getSettings = getSettings;
    this.getEnv = getEnv;
    this.pipeline = pipeline; // shares its per-repo lock, test rules and guard
    this.dir = path.join(os.tmpdir(), 'fang-myprs');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  gh() { return new GitHub(this.getEnv()); }

  async sync() {
    const gh = this.gh();
    const s = this.getSettings();
    this.store.signal('GitHub', 'work');
    const [me, prs] = await Promise.all([gh.me(), gh.myPRs()]);
    const open = new Set(prs.map((p) => p.id));
    for (const id of Object.keys(this.store.state.myPRs)) if (!open.has(id)) delete this.store.state.myPRs[id];
    for (const p of prs) {
      const full = await gh.pr(p.repo, p.number);
      const threads = await gh.openThreads(p.repo, p.number).catch(() => []);
      const prev = this.store.state.myPRs[p.id] || {};
      const handled = prev.handled || {};
      // Waiting on you: the last word in an unresolved thread is a reviewer's.
      const waiting = threads.filter((t) => { const last = t.comments[t.comments.length - 1]; return last && last.author !== me && !isBot(last.author); });
      const todo = waiting.filter((t) => handled[t.id] !== t.comments[t.comments.length - 1].id);
      const sha = full.head?.sha;
      const conflict = full.mergeable === false || full.mergeable_state === 'dirty';
      const next = {
        ...p, branch: full.head?.ref, base: full.base?.ref, headSha: sha,
        fork: Boolean(full.head?.repo && full.head.repo.full_name !== p.repo),
        conflict, todo, waitingCount: waiting.length
      };
      const stuck = ['needs-you', 'error'].includes(prev.status) && prev.stuckSha === sha;
      if (prev.status !== 'fixing' && !stuck) next.status = conflict ? 'conflict' : todo.length ? 'comments' : 'open';
      this.store.updateMyPR(p.id, next);
      if (prev.status === 'fixing' || stuck || p.draft) continue;
      if (conflict && s.autoFixConflicts) this.fixConflicts(p.id).catch(() => {});
      else if (todo.length && s.autoFixComments) this.fixComments(p.id).catch(() => {});
    }
    this.store.state.lastFetch.myPRs = Date.now();
    this.store.log('GitHub', `${prs.length} open PR${prs.length === 1 ? '' : 's'} of yours checked`, 'done');
  }

  // Runs fn in the PR's local repo, queued behind anything else using that repo.
  async locked(id, label, fn) {
    const pr = this.store.state.myPRs[id];
    if (!pr) throw new Error('That PR is no longer open.');
    if (pr.status === 'fixing') throw new Error('FANG is already working on this PR.');
    const repo = this.store.state.repos.find((r) => r.slug.toLowerCase() === pr.repo.toLowerCase());
    const stop = (msg) => { this.store.updateMyPR(id, { status: 'needs-you', error: msg, stuckSha: pr.headSha }); this.store.log('GitHub', `${pr.repo} #${pr.number}: ${msg}`, 'blocked'); };
    if (pr.fork) return stop('This PR comes from a fork. FANG only works on branches in the org repo.');
    if (!workBranch(pr.branch || '')) return stop(`FANG never pushes ${pr.branch}. Fix this PR by hand.`);
    if (!repo) return stop(`${pr.repo} isn't in your scanned repos. Clone it under your repos folder and scan.`);
    this.store.updateMyPR(id, { status: 'fixing', task: label, error: null, log: [] });
    this.store.log('Raphael', `${label} on ${pr.repo} #${pr.number}`, 'work');
    const locks = this.pipeline.repoLocks;
    const run = (locks.get(repo.path) || Promise.resolve()).then(async () => {
      try {
        await fn(this.store.state.myPRs[id], repo);
      } catch (e) {
        await abortMerge(repo.path).catch(() => {});
        const left = await dirtyFiles(repo.path).catch(() => []);
        if (left.length && e.code !== 'DIRTY') e.message += ` Raphael's edits are left uncommitted in ${repo.name} for you to check.`;
        const status = e instanceof StopError || e.code === 'DIRTY' ? 'needs-you' : 'error';
        this.store.updateMyPR(id, { status, error: e.message, stuckSha: pr.headSha });
        this.store.log('Raphael', `${pr.repo} #${pr.number}: ${e.message}`, status === 'needs-you' ? 'blocked' : 'error');
      }
    });
    locks.set(repo.path, run);
    return run;
  }

  async agent(id, repo, prompt) {
    const s = this.getSettings();
    const t = { repo: { name: repo.name, path: repo.path } };
    const res = await runClaude({
      bin: this.getEnv().CLAUDE_BIN, cwd: repo.path, model: s.model || undefined,
      prompt, agent: s.implementer,
      permissionMode: 'acceptEdits',
      allow: ['Bash', 'Edit', 'Write', 'MultiEdit', 'Read', 'Grep', 'Glob', 'Skill'],
      addDirs: [this.dir],
      guard: this.pipeline.guardFor(t),
      onEvent: (e) => this.trace(id, e)
    });
    this.store.addTokens('Raphael', res.usage);
    const out = res.json;
    if (!out || out.status !== 'done') throw new StopError(out?.blockedReason || 'Raphael finished without a readable result.');
    const failed = (out.testsRun || []).filter((x) => /fail/i.test(x.result || ''));
    if (failed.length) throw new StopError(`Tests failed, nothing pushed: ${failed.map((x) => x.command).join(', ')}`);
    return out;
  }

  trace(id, e) {
    if (e.kind === 'start') return;
    const pr = this.store.state.myPRs[id];
    if (!pr) return;
    this.store.updateMyPR(id, { log: [...(pr.log || []).slice(-200), { at: Date.now(), who: 'Raphael', kind: e.kind, text: e.text }] });
    if (e.kind === 'tool' || e.kind === 'text' || e.kind === 'guard') this.store.signal('Raphael', 'work');
  }

  testsText(repo) { return this.pipeline.testsInfo({ repo: { name: repo.name, path: repo.path } }).text; }

  async push(id, repo, message) {
    const pr = this.store.state.myPRs[id];
    this.store.signal('GitHub', 'work');
    const pushed = await commitAndPush(repo.path, pr.branch, message.slice(0, MAX_COMMIT_LEN));
    this.store.log('Git', `Pushed ${pr.branch} for ${pr.repo} #${pr.number}`, 'done');
    return pushed;
  }

  // Merge the PR's base into its branch. Raphael resolves the conflicted files
  // only; FANG checks no marker is left and nothing else changed, then pushes.
  fixConflicts(id) {
    return this.locked(id, 'Fixing merge conflicts', async (pr, repo) => {
      await checkoutPRBranch(repo.path, pr.branch);
      const { merging, conflicts } = await startMerge(repo.path, pr.base);
      let out = { summary: `Merged origin/${pr.base} cleanly.` };
      if (!merging) {
        this.store.updateMyPR(id, { status: 'open', conflict: false, result: { summary: `Already up to date with ${pr.base}.` } });
        return;
      }
      if (conflicts.length) {
        out = await this.agent(id, repo, P.conflictPrompt(pr, conflicts, this.testsText(repo)));
        const left = conflicts.filter((f) => { try { return MARKER.test(fs.readFileSync(path.join(repo.path, f), 'utf8')); } catch (_) { return false; } });
        if (left.length) throw new StopError(`Conflict markers are still in ${left.join(', ')}. Merge aborted, nothing pushed.`);
        const extra = (await changedFiles(repo.path)).filter((f) => !conflicts.includes(f));
        if (extra.length) throw new StopError(`Raphael changed files outside the conflicts (${extra.join(', ')}). Merge aborted, nothing pushed.`);
      }
      const pushed = await this.push(id, repo, `Merge origin/${pr.base} into ${pr.branch}`);
      this.store.updateMyPR(id, { status: 'pushed', conflict: false, pushedSha: pushed.sha, pushedAt: Date.now(), result: { summary: out.summary, files: conflicts, testsRun: out.testsRun, testsSkipped: out.testsSkipped } });
    });
  }

  // Raphael verifies each open review comment, fixes the valid ones, and says
  // why he skipped the rest. FANG pushes the fixes to the PR branch.
  fixComments(id) {
    return this.locked(id, 'Fixing review comments', async (pr, repo) => {
      const threads = pr.todo || [];
      if (!threads.length) { this.store.updateMyPR(id, { status: 'open' }); return; }
      await checkoutPRBranch(repo.path, pr.branch);
      const file = path.join(this.dir, `${pr.repo.replace('/', '_')}_${pr.number}_threads.md`);
      fs.writeFileSync(file, threads.map((t) => [
        `## Thread ${t.id}`, `File: ${t.path}${t.line ? `:${t.line}` : ''}${t.outdated ? ' (outdated: the code moved since)' : ''}`, '',
        ...t.comments.map((c) => `**${c.author}** (${c.at}):\n${c.body}\n`)
      ].join('\n')).join('\n\n'));
      const out = await this.agent(id, repo, P.commentsPrompt(pr, file, this.testsText(repo)));
      const handled = { ...(pr.handled || {}) };
      for (const t of threads) handled[t.id] = t.comments[t.comments.length - 1].id;
      const result = { summary: out.summary, addressed: out.addressed || [], skipped: out.skipped || [], testsRun: out.testsRun, testsSkipped: out.testsSkipped };
      if (!(await dirtyFiles(repo.path)).length) {
        this.store.updateMyPR(id, { status: 'open', handled, todo: [], result });
        return;
      }
      const prefix = (pr.branch.match(/GEEK-\d{5}/) || [])[0];
      const pushed = await this.push(id, repo, `${prefix ? `${prefix}: ` : ''}Address review comments`);
      this.store.updateMyPR(id, { status: 'pushed', handled, todo: [], pushedSha: pushed.sha, pushedAt: Date.now(), result });
    });
  }
}

module.exports = { MyPRs };

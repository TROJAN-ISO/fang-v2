'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { GitHub, commentableLines, numberedPatch } = require('./github');
const { runClaude } = require('./claude');
const { Jira } = require('./jira');
const { git } = require('./git');
const P = require('./prompts');

// Review statuses: reviewing → has-findings | clean → commented | approved; error.

class Veronica {
  constructor({ store, getSettings, getEnv }) {
    this.store = store;
    this.getSettings = getSettings;
    this.getEnv = getEnv;
    this.busy = new Set();
    this.dir = path.join(os.tmpdir(), 'fang-reviews');
    fs.mkdirSync(this.dir, { recursive: true });
    this.running = Promise.resolve();
  }

  gh() { return new GitHub(this.getEnv()); }

  async sync() {
    const gh = this.gh();
    this.store.signal('GitHub', 'work');
    const prs = await gh.assignedPRs();
    const open = new Set(prs.map((p) => p.id));
    for (const r of Object.values(this.store.state.reviews)) {
      if (!open.has(r.id) && r.assigned) this.store.updateReview(r.id, { assigned: false });
    }
    let queued = 0;
    for (const p of prs) {
      if (p.draft) { this.store.updateReview(p.id, { ...p, assigned: true, status: 'draft' }); continue; }
      const full = await gh.pr(p.repo, p.number);
      const prev = this.store.state.reviews[p.id];
      const sha = full.head?.sha;
      this.store.updateReview(p.id, { ...p, assigned: true, headSha: sha, headRef: full.head?.ref, baseRef: full.base?.ref, body: full.body || '', additions: full.additions, deletions: full.deletions, changedFiles: full.changed_files });
      // Re-review only when new commits land.
      if (prev && prev.reviewedSha === sha && prev.status !== 'error') continue;
      if (!this.getSettings().autoReview) { if (prev?.status !== 'reviewing') this.store.updateReview(p.id, { status: 'waiting' }); continue; }
      queued++;
      this.running = this.running.then(() => this.review(p.id)).catch(() => {});
    }
    this.store.state.lastFetch.github = Date.now();
    this.store.log('GitHub', !this.getSettings().autoReview ? 'Assigned PRs checked, auto review is off' : queued ? `${queued} PR${queued > 1 ? 's' : ''} to review` : 'Assigned PRs checked, nothing new', 'done');
  }

  findLocalRepo(slug) {
    return this.store.state.repos.find((r) => r.slug.toLowerCase() === slug.toLowerCase());
  }

  async review(id) {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    const s = this.getSettings();
    const r = this.store.state.reviews[id];
    this.store.updateReview(id, { status: 'reviewing', error: null });
    this.store.log('Veronica', `Reviewing ${r.repo} #${r.number}`, 'work');
    try {
      const gh = this.gh();
      const files = await gh.files(r.repo, r.number);
      const valid = {};
      const diff = files.map((f) => {
        valid[f.filename] = [...commentableLines(f.patch)];
        return `diff --git a/${f.filename} b/${f.filename} (${f.status})\n${f.patch ? numberedPatch(f.patch) : '(binary or too large to show)'}`;
      }).join('\n\n');
      const diffPath = path.join(this.dir, `${r.repo.replace('/', '_')}_${r.number}.diff`);
      fs.writeFileSync(diffPath, diff);
      const local = this.findLocalRepo(r.repo);
      const contextPath = await this.writeContext(r, files, local);
      const res = await runClaude({
        bin: this.getEnv().CLAUDE_BIN, cwd: local ? local.path : this.dir, model: s.model || undefined,
        prompt: P.reviewPrompt(r, diffPath, contextPath), agent: s.reviewer,
        tools: 'Read,Grep,Glob,Skill',
        addDirs: [this.dir],
        guard: { profile: 'review', writeRoots: [] },
        onEvent: (e) => { if (e.kind === 'tool' || e.kind === 'text') this.store.signal('Veronica', 'work'); }
      });
      this.store.addTokens('Veronica', res.usage);
      if (!res.json || !Array.isArray(res.json.findings)) throw new Error('Veronica finished without a readable review.');
      const inline = [];
      const general = [];
      for (const f of res.json.findings) {
        const ok = valid[f.path] && valid[f.path].includes(Number(f.line));
        const label = f.severity === 'bug' ? '**Possible bug.** ' : '**Issue.** ';
        (ok ? inline : general).push({ path: f.path, line: Number(f.line), severity: f.severity, body: label + f.body });
      }
      const status = inline.length || general.length ? 'has-findings' : 'clean';
      this.store.updateReview(id, { status, summary: res.json.summary || '', inline, general, reviewedSha: r.headSha, reviewedAt: Date.now(), posted: false });
      this.store.log('Veronica', `${r.repo} #${r.number}: ${status === 'clean' ? 'no issues found' : `${inline.length + general.length} finding(s)`}`, status === 'clean' ? 'done' : 'blocked');
      if (status === 'has-findings' && s.veronicaPostMode === 'auto') await this.post(id);
      if (status === 'clean') await this.maybeAutoApprove(id);
    } catch (e) {
      this.store.updateReview(id, { status: 'error', error: e.message });
      this.store.log('Veronica', `${r.repo} #${r.number}: ${e.message}`, 'error');
    } finally {
      this.busy.delete(id);
    }
  }

  // What a reviewer needs beyond the diff: why the PR exists (description and the
  // Jira ticket), what others already said, and the full new version of each file.
  // Every part is best effort; a missing piece never stops the review.
  async writeContext(r, files, local) {
    const base = path.join(this.dir, `${r.repo.replace('/', '_')}_${r.number}`);
    const out = [`# ${r.repo} #${r.number}: ${r.title}`, '', `Author: ${r.author} | ${r.headRef || '?'} → ${r.baseRef || '?'}`, '', '## PR description', r.body || '(empty)'];
    const key = (`${r.title} ${r.headRef || ''}`.match(/GEEK-\d+/) || [])[0];
    if (key) {
      try {
        const jira = new Jira(this.getEnv());
        const issue = await jira.issue(key);
        out.push('', '## Jira ticket', P.ticketPackage({ ...issue, comments: await jira.comments(key) }));
      } catch (_) { /* no Jira access */ }
    }
    try {
      const existing = await this.gh().reviewComments(r.repo, r.number);
      if (existing.length) out.push('', '## Comments already on the PR', ...existing.map((c) => `- ${c.user?.login} on ${c.path}:${c.line || c.original_line || '?'}: ${String(c.body).slice(0, 400)}`));
    } catch (_) { /* none */ }
    if (local && r.headRef) {
      const saved = [];
      try {
        await git(local.path, ['fetch', 'origin', r.headRef]);
        const dir = `${base}_files`;
        fs.rmSync(dir, { recursive: true, force: true });
        for (const f of files.filter((x) => x.status !== 'removed').slice(0, 40)) {
          try {
            const text = await git(local.path, ['show', `origin/${r.headRef}:${f.filename}`]);
            if (text.length > 300000) continue;
            const dest = path.join(dir, f.filename);
            if (!dest.startsWith(dir + path.sep)) continue;
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, text);
            saved.push(dest);
          } catch (_) { /* binary or missing */ }
        }
      } catch (_) { /* fetch failed */ }
      if (saved.length) out.push('', '## Full new version of each changed file', ...saved.map((x) => `- ${x}`));
    }
    const file = `${base}_context.md`;
    fs.writeFileSync(file, out.join('\n'));
    return file;
  }

  signature() {
    const sig = this.getSettings().reviewSignature;
    return sig ? `\n\n${sig}` : '';
  }

  // Head moved since the review? Then the review is out of date: re-review instead.
  async freshSha(r) {
    const full = await this.gh().pr(r.repo, r.number);
    if (full.head?.sha !== r.reviewedSha) {
      this.store.updateReview(r.id, { headSha: full.head?.sha, status: 'reviewing' });
      this.running = this.running.then(() => this.review(r.id)).catch(() => {});
      throw new Error('New commits landed since the review. Veronica is reviewing them again.');
    }
    return full.head.sha;
  }

  async post(id) {
    const r = this.store.state.reviews[id];
    if (r.status !== 'has-findings' || r.posted) throw new Error('There are no unposted findings for this PR.');
    const sha = await this.freshSha(r);
    const generalText = r.general.length ? '\n\n' + r.general.map((g) => `- \`${g.path}${g.line ? `:${g.line}` : ''}\` ${g.body}`).join('\n') : '';
    await this.gh().postReview(r.repo, r.number, { commitId: sha, event: 'COMMENT', body: (r.summary || 'Review notes.') + generalText + this.signature(), comments: r.inline });
    this.store.updateReview(id, { status: 'commented', posted: true, postedAt: Date.now() });
    this.store.log('Veronica', `Posted ${r.inline.length + r.general.length} comment(s) on ${r.repo} #${r.number}`, 'done');
  }

  async approve(id) {
    const r = this.store.state.reviews[id];
    if (r.status !== 'clean') throw new Error('Approve only unlocks when Veronica found no issues.');
    const sha = await this.freshSha(r);
    await this.gh().postReview(r.repo, r.number, { commitId: sha, event: 'APPROVE', body: (r.summary || 'Looks good.') + this.signature(), comments: [] });
    this.store.updateReview(id, { status: 'approved', approvedAt: Date.now() });
    this.store.log('Veronica', `Approved ${r.repo} #${r.number}`, 'done');
  }

  async maybeAutoApprove(id) {
    const s = this.getSettings();
    const r = this.store.state.reviews[id];
    if (s.approveMode !== 'auto') return;
    const size = (r.additions || 0) + (r.deletions || 0);
    if (size > s.autoApproveMaxLines) { this.store.log('Veronica', `${r.repo} #${r.number} is clean but too big to auto-approve (${size} lines). Waiting for your click.`, 'info'); return; }
    const passing = await this.gh().checksPassing(r.repo, r.reviewedSha).catch(() => false);
    if (!passing) { this.store.log('Veronica', `${r.repo} #${r.number} is clean but CI isn't passing yet. Waiting for your click.`, 'info'); return; }
    await this.approve(id);
  }
}

module.exports = { Veronica };

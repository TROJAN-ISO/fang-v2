'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

// .env next to the app first, then one in the user data folder (wins).
function loadEnv(appDir, userDir) {
  const env = {};
  for (const file of [path.join(appDir, '.env'), path.join(userDir, '.env')]) {
    if (fs.existsSync(file)) Object.assign(env, parseEnv(fs.readFileSync(file, 'utf8')));
  }
  return env;
}

const ENV_KEYS = ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'JIRA_JQL', 'GITHUB_TOKEN', 'GITHUB_ORG'];

function envStatus(env) {
  return ENV_KEYS.map((key) => ({ key, set: Boolean(env[key] && String(env[key]).trim()) }));
}

const DEFAULT_SETTINGS = {
  repoRoot: '',
  repoMapPath: '',
  pollMinutes: 5,
  autoPlan: true,
  planner: 'a1my',
  implementer: 'raphael',
  reviewer: 'veronica',
  autoReview: true, // Veronica reviews assigned PRs as they come in; off = wait for your click
  prSkill: 'pr-ready',
  baseBranch: 'develop',
  autoShip: true, // after implementation: commit, push the GEEK branch, open a PR into baseBranch
  prDraft: false,
  briefDir: path.join(os.homedir(), 'Downloads', 'sprint'),
  veronicaPostMode: 'check', // 'check' = you post with one click, 'auto' = posts when done
  approveMode: 'click', // 'click' or 'auto' (gated: no findings, small diff, CI passing)
  autoFixConflicts: true, // merge the PR's base into your PR branch, Raphael resolves, FANG pushes that branch only
  autoFixComments: true, // Raphael verifies and fixes open review comments on your PRs, FANG pushes that branch only
  autoApproveMaxLines: 200,
  reviewSignature: '_Reviewed with Veronica (AI-assisted)_',
  testCommands: {}, // { repoName: ["npm test", ...] }
  safeCommands: [], // extra read-only commands Raphael may run
  testHosts: [], // DB hosts besides localhost that count as safe for tests
  model: ''
};

class Settings {
  constructor(file) {
    this.file = file;
    this.data = { ...DEFAULT_SETTINGS };
    if (fs.existsSync(file)) {
      try {
        Object.assign(this.data, JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch (_) { /* keep defaults on a broken file */ }
    }
  }
  get() { return { ...this.data }; }
  save(patch) {
    const next = { ...this.data, ...patch };
    next.pollMinutes = Math.max(1, Number(next.pollMinutes) || DEFAULT_SETTINGS.pollMinutes);
    next.autoApproveMaxLines = Math.max(1, Number(next.autoApproveMaxLines) || DEFAULT_SETTINGS.autoApproveMaxLines);
    if (!['check', 'auto'].includes(next.veronicaPostMode)) next.veronicaPostMode = 'check';
    if (!['click', 'auto'].includes(next.approveMode)) next.approveMode = 'click';
    this.data = next;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(next, null, 2));
    return this.get();
  }
}

module.exports = { parseEnv, loadEnv, envStatus, Settings, DEFAULT_SETTINGS, ENV_KEYS };

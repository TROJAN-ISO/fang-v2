'use strict';
const fs = require('fs');
const path = require('path');
const { git } = require('./git');

const SKIP = new Set(['node_modules', 'vendor', 'dist', 'build', '.next', '.cache', 'tmp', '.venv', 'venv', '__pycache__']);

function findRepos(root, maxDepth = 4) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    if (entries.some((e) => e.name === '.git')) { found.push(dir); return; }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

function slugFromRemote(url) {
  const m = String(url).trim().match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : '';
}

async function describeRepo(dir) {
  let remote = '';
  try { remote = (await git(dir, ['remote', 'get-url', 'origin'])).trim(); } catch (_) { /* no origin */ }
  return { name: path.basename(dir), path: dir, remote, slug: slugFromRemote(remote), fetchedAt: null, fetchError: null };
}

// Fetch is read-only, so it's safe to run on every repo. Three at a time.
async function scanAndFetch(root, onProgress) {
  if (!root || !fs.existsSync(root)) throw new Error('Pick a repos root folder in Settings first.');
  const dirs = findRepos(root);
  const repos = await Promise.all(dirs.map(describeRepo));
  let i = 0;
  const worker = async () => {
    while (i < repos.length) {
      const r = repos[i++];
      try {
        if (r.remote) await git(r.path, ['fetch', '--all', '--prune', '--quiet']);
        r.fetchedAt = Date.now();
      } catch (e) {
        r.fetchError = e.message.split('\n')[0];
      }
      onProgress && onProgress(r);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return repos.sort((a, b) => a.name.localeCompare(b.name));
}

function loadRepoMap(file) {
  if (!file || !fs.existsSync(file)) return { components: {}, labels: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { components: raw.components || {}, labels: raw.labels || {} };
  } catch (e) {
    throw new Error(`repo-map.json couldn't be read: ${e.message}`);
  }
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Repo detection, most reliable first: repo-map (component, then label), then a
// repo name written in the ticket or its comments. Anything weaker asks you.
function detectRepo(ticket, repos, map) {
  const byName = (name) => repos.find((r) => r.name.toLowerCase() === String(name).toLowerCase() || r.slug.toLowerCase().endsWith('/' + String(name).toLowerCase()));
  for (const c of ticket.components || []) {
    const target = map.components[c];
    if (target && byName(target)) return { path: byName(target).path, name: byName(target).name, confidence: 'high', reason: `Jira component "${c}" in repo-map.json` };
  }
  for (const l of ticket.labels || []) {
    const target = map.labels[l];
    if (target && byName(target)) return { path: byName(target).path, name: byName(target).name, confidence: 'high', reason: `Jira label "${l}" in repo-map.json` };
  }
  const text = [ticket.summary, ticket.description, ...(ticket.comments || []).filter((c) => !c.bot).map((c) => c.body)].join('\n');
  const hits = repos.filter((r) => new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(r.name)}($|[^A-Za-z0-9_-])`, 'i').test(text));
  if (hits.length === 1) return { path: hits[0].path, name: hits[0].name, confidence: 'medium', reason: 'Repo name appears in the ticket' };
  if (hits.length > 1) return { path: null, name: null, confidence: 'low', reason: 'Several repos are named in the ticket', candidates: hits.map((h) => h.name) };
  return { path: null, name: null, confidence: 'none', reason: 'No component, label or repo name matched' };
}

module.exports = { findRepos, scanAndFetch, slugFromRemote, loadRepoMap, detectRepo };

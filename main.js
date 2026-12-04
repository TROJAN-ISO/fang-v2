'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const { loadEnv, envStatus, Settings } = require('./src/config');
const { Store } = require('./src/store');
const { scanAndFetch } = require('./src/repos');
const { Pipeline } = require('./src/pipeline');
const { Veronica } = require('./src/veronica');
const { MyPRs } = require('./src/myprs');

let win;
let env = {};
let settings;
let store;
let pipeline;
let veronica;
let myprs;
let timers = [];

function getEnv() { return env; }
function getSettings() { return settings.get(); }

function snapshot() {
  const s = getSettings();
  return {
    tickets: store.state.tickets,
    reviews: store.state.reviews,
    myPRs: store.state.myPRs,
    repos: store.state.repos,
    activity: store.state.activity.slice(0, 60),
    tokens: store.state.tokens,
    lastFetch: store.state.lastFetch,
    settings: s,
    env: envStatus(env),
    jql: env.JIRA_JQL || '',
    org: env.GITHUB_ORG || 'geekeeasia'
  };
}

let pushTimer = null;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.send('fang:state', snapshot()); }, 250);
}

async function safely(label, fn) {
  try { return await fn(); } catch (e) {
    store.log(label, e.message, 'error');
    return null;
  }
}

function schedule() {
  timers.forEach(clearInterval);
  timers = [];
  const ms = getSettings().pollMinutes * 60 * 1000;
  timers.push(setInterval(() => safely('Jira', () => pipeline.sync()), ms));
  timers.push(setInterval(() => safely('GitHub', () => veronica.sync()), ms));
  timers.push(setInterval(() => safely('GitHub', () => myprs.sync()), ms));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 960,
    minHeight: 640,
    fullscreen: true,
    backgroundColor: '#0E0B09',
    title: 'FANG',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: e.message }; }
  });
}

app.whenReady().then(() => {
  const userDir = app.getPath('userData');
  env = loadEnv(__dirname, userDir);
  settings = new Settings(path.join(userDir, 'settings.json'));
  store = new Store(path.join(userDir, 'state.json'));
  pipeline = new Pipeline({ store, getSettings, getEnv });
  veronica = new Veronica({ store, getSettings, getEnv });
  myprs = new MyPRs({ store, getSettings, getEnv, pipeline });

  store.on('state', pushState);
  store.on('signal', (sig) => { if (win && !win.isDestroyed()) win.webContents.send('fang:signal', sig); });

  handle('state', () => snapshot());
  handle('settings:save', (patch) => { const s = settings.save(patch); schedule(); pushState(); return s; });
  handle('settings:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('settings:pickFile', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('env:reload', () => { env = loadEnv(__dirname, userDir); pushState(); return envStatus(env); });

  handle('repos:scan', async () => {
    store.log('Repos', 'Scanning and fetching local repositories', 'work');
    const repos = await scanAndFetch(getSettings().repoRoot, (r) => store.log('Repos', r.fetchError ? `${r.name}: fetch failed (${r.fetchError})` : `Fetched ${r.name}`, r.fetchError ? 'error' : 'work'));
    store.state.repos = repos;
    store.log('Repos', `Fetched ${repos.filter((r) => !r.fetchError).length} of ${repos.length} repositories`, 'done');
    pipeline.autoPlan();
    return repos.length;
  });

  handle('tickets:fetch', () => pipeline.sync());
  handle('tickets:setRepo', (key, repoPath) => pipeline.setRepo(key, repoPath));
  handle('tickets:plan', (key) => { pipeline.plan(key).catch(() => {}); return true; });
  handle('tickets:approve', (key, note) => pipeline.approvePlan(key, note));
  handle('tickets:resolve', (key, action, note) => { pipeline.resolveBlocked(key, action, note).catch(() => {}); return true; });
  handle('tickets:ship', (key) => { pipeline.ship(key).catch(() => {}); return true; });
  handle('tickets:retry', (key) => { Promise.resolve(pipeline.retry(key)).catch(() => {}); return true; });

  handle('reviews:sync', () => veronica.sync());
  handle('reviews:rerun', (id) => { veronica.review(id).catch(() => {}); return true; });
  handle('reviews:post', (id) => veronica.post(id));
  handle('reviews:approve', (id) => veronica.approve(id));

  handle('myprs:sync', () => myprs.sync());
  handle('myprs:fixConflicts', (id) => { myprs.fixConflicts(id).catch(() => {}); return true; });
  handle('myprs:fixComments', (id) => { myprs.fixComments(id).catch(() => {}); return true; });

  // Only files FANG wrote (briefs, PR descriptions) can be opened or copied.
  const inBriefDir = (p) => {
    const rel = path.relative(path.resolve(getSettings().briefDir), path.resolve(p));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  handle('file:open', (p) => { if (!inBriefDir(p)) throw new Error('FANG only opens files it wrote.'); return shell.openPath(p); });
  handle('file:copy', (p) => {
    if (!inBriefDir(p)) throw new Error('FANG only copies files it wrote.');
    clipboard.writeText(fs.readFileSync(p, 'utf8'));
    return true;
  });
  handle('link:open', (url) => {
    const u = new URL(url);
    const jiraHost = env.JIRA_BASE_URL ? new URL(env.JIRA_BASE_URL).host : '';
    if (u.protocol !== 'https:' || ![jiraHost, 'github.com'].includes(u.host)) throw new Error('Only Jira and GitHub links open from FANG.');
    return shell.openExternal(url);
  });

  createWindow();
  schedule();
  win.webContents.once('did-finish-load', () => {
    pushState();
    safely('Jira', () => pipeline.sync());
    safely('GitHub', () => veronica.sync());
    safely('GitHub', () => myprs.sync());
  });
});

app.on('window-all-closed', () => {
  if (store) store.flush();
  app.quit();
});

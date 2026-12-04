'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('fang', {
  state: call('state'),
  saveSettings: call('settings:save'),
  pickFolder: call('settings:pickFolder'),
  pickFile: call('settings:pickFile'),
  reloadEnv: call('env:reload'),
  scanRepos: call('repos:scan'),
  fetchTickets: call('tickets:fetch'),
  setRepo: call('tickets:setRepo'),
  plan: call('tickets:plan'),
  approve: call('tickets:approve'),
  resolve: call('tickets:resolve'),
  retry: call('tickets:retry'),
  ship: call('tickets:ship'),
  syncReviews: call('reviews:sync'),
  rerunReview: call('reviews:rerun'),
  postReview: call('reviews:post'),
  approvePR: call('reviews:approve'),
  syncMyPRs: call('myprs:sync'),
  fixConflicts: call('myprs:fixConflicts'),
  fixComments: call('myprs:fixComments'),
  openFile: call('file:open'),
  copyFile: call('file:copy'),
  openLink: call('link:open'),
  onState: (fn) => ipcRenderer.on('fang:state', (_e, s) => fn(s)),
  onSignal: (fn) => ipcRenderer.on('fang:signal', (_e, s) => fn(s))
});

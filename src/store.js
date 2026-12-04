'use strict';
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Holds everything FANG knows, persists it, and tells the window when it changes.
class Store extends EventEmitter {
  constructor(file) {
    super();
    this.file = file;
    this.state = { tickets: {}, reviews: {}, myPRs: {}, repos: [], activity: [], tokens: { day: today(), byAgent: {} }, lastFetch: {} };
    if (fs.existsSync(file)) {
      try { Object.assign(this.state, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (_) { /* start fresh */ }
    }
    // Jobs that were running when FANG closed did not finish.
    for (const t of Object.values(this.state.tickets)) {
      if (['planning', 'branching', 'implementing', 'writing-brief', 'pr-ready-running', 'shipping'].includes(t.status)) {
        t.status = 'error';
        t.error = 'FANG closed while this was running. Retry it.';
      }
    }
    for (const p of Object.values(this.state.myPRs || {})) {
      if (p.status === 'fixing') Object.assign(p, { status: 'error', error: 'FANG closed while this was running. Retry it.' });
    }
    this.timer = null;
  }

  changed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 400);
    this.emit('state');
  }

  flush() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2));
  }

  ticket(key) { return this.state.tickets[key]; }

  updateTicket(key, patch) {
    const cur = this.state.tickets[key] || { key };
    this.state.tickets[key] = { ...cur, ...patch, updatedAt: Date.now() };
    this.changed();
    return this.state.tickets[key];
  }

  updateReview(id, patch) {
    const cur = this.state.reviews[id] || { id };
    this.state.reviews[id] = { ...cur, ...patch, updatedAt: Date.now() };
    this.changed();
    return this.state.reviews[id];
  }

  updateMyPR(id, patch) {
    const cur = this.state.myPRs[id] || { id };
    this.state.myPRs[id] = { ...cur, ...patch, updatedAt: Date.now() };
    this.changed();
    return this.state.myPRs[id];
  }

  // who: station name on the globe; what: one plain sentence.
  log(who, what, signal) {
    const entry = { at: Date.now(), who, what };
    this.state.activity.unshift(entry);
    this.state.activity.length = Math.min(this.state.activity.length, 200);
    this.emit('signal', { agent: who, type: signal || 'info', what });
    this.changed();
  }

  signal(agent, type) { this.emit('signal', { agent, type }); }

  addTokens(agent, usage, ticketKey) {
    if (!usage) return;
    if (this.state.tokens.day !== today()) this.state.tokens = { day: today(), byAgent: {} };
    const n = (usage.input_tokens || 0) + (usage.output_tokens || 0);
    const cached = (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    const cur = this.state.tokens.byAgent[agent] || { tokens: 0, cached: 0 };
    this.state.tokens.byAgent[agent] = { tokens: cur.tokens + n, cached: cur.cached + cached };
    if (ticketKey && this.state.tickets[ticketKey]) {
      const t = this.state.tickets[ticketKey];
      t.tokens = { ...(t.tokens || {}), [agent]: ((t.tokens || {})[agent] || 0) + n };
    }
    this.changed();
  }
}

module.exports = { Store, today };

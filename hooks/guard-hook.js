#!/usr/bin/env node
'use strict';
// Claude Code PreToolUse hook. FANG starts every agent run with this hook and a
// per-run config file. Exit code 2 blocks the tool call and shows Claude why.
const fs = require('fs');
const path = require('path');
const { decide } = require(path.join(__dirname, '..', 'src', 'guards.js'));

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(process.env.FANG_GUARD_CONFIG, 'utf8'));
  } catch (_) {
    process.stderr.write('FANG guard config missing, so every tool call is blocked.');
    process.exit(2);
  }
  let input = {};
  try { input = JSON.parse(raw || '{}'); } catch (_) {
    process.stderr.write('FANG guard could not read the tool call.');
    process.exit(2);
  }
  const verdict = decide(input, cfg);
  if (cfg.logFile) {
    try {
      fs.appendFileSync(cfg.logFile, JSON.stringify({ at: Date.now(), tool: input.tool_name, input: input.tool_input, ok: verdict.ok, reason: verdict.reason || null }) + '\n');
    } catch (_) { /* logging is best effort */ }
  }
  if (!verdict.ok) {
    process.stderr.write('Blocked by FANG: ' + verdict.reason);
    process.exit(2);
  }
  process.exit(0);
});

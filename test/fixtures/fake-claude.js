#!/usr/bin/env node
'use strict';
// Stands in for `claude -p` in tests. It reads the prompt, runs FANG's hook the
// way Claude Code would for one Bash call, and answers based on the prompt.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  if (process.env.FAKE_RECORD) fs.appendFileSync(process.env.FAKE_RECORD, JSON.stringify({ args, prompt, env: Object.keys(process.env) }) + '\n');

  const settings = JSON.parse(fs.readFileSync(arg('--settings'), 'utf8'));
  const hookCmd = settings.hooks.PreToolUse[0].hooks[0].command;
  const tryBash = (command) => {
    try {
      execSync(hookCmd, { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), stdio: ['pipe', 'pipe', 'pipe'] });
      return null;
    } catch (e) { return e.stderr.toString(); }
  };
  const blocked = tryBash('git push origin HEAD');
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push origin HEAD' } }] } });
  if (blocked) out({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: blocked }] } });

  let json;
  if (/analyze and plan/.test(prompt)) {
    json = { summary: 'Add a greeting', steps: ['Edit hello.txt'], files: ['hello.txt'], commentsApplied: ['Comment 2 changed the wording'], conflicts: [], questions: [], lessons: [], repoLooksRight: true, repoNote: '' };
  } else if (/Implement ticket/.test(prompt) || /Continue the implementation|chose to skip/.test(prompt)) {
    if (process.env.FAKE_BLOCK && !/Continue the implementation/.test(prompt)) {
      json = { status: 'blocked', blockedReason: 'Needs a migration', developerAction: 'Run the migration on your local DB' };
    } else {
      fs.writeFileSync(path.join(process.cwd(), 'hello.txt'), 'hello world\n');
      json = { status: 'done', summary: 'Greeting added', filesChanged: [{ path: 'hello.txt', summary: 'new greeting' }], testsRun: [], testsSkipped: ['none allowlisted'], lessonsApplied: [], risks: [], manualSteps: [] };
    }
  } else if (/pr-ready skill/.test(prompt)) {
    const dest = prompt.match(/Save the description to: (.+)/)[1].trim();
    fs.writeFileSync(dest, '# Ticket\n[x](y)\n\n# Description\nd\n\n# Changes made\n- `hello.txt` new\n');
    json = null;
  } else if (/Resolve the merge conflicts/.test(prompt)) {
    // Keep both sides: drop the marker lines only.
    for (const f of prompt.match(/^- (\S+)$/gm).map((l) => l.slice(2))) {
      const p = path.join(process.cwd(), f);
      if (!fs.existsSync(p)) continue;
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').split('\n').filter((l) => !/^(<{7}|={7}|>{7})/.test(l)).join('\n'));
    }
    if (process.env.FAKE_SLOPPY) fs.writeFileSync(path.join(process.cwd(), 'README.md'), 'rewritten\n');
    json = { status: 'done', summary: 'Kept both sides', addressed: [], skipped: [], testsRun: [], testsSkipped: ['none allowlisted'] };
  } else if (/Address the open review comments/.test(prompt)) {
    fs.writeFileSync(path.join(process.cwd(), 'app.txt'), 'fixed per review\n');
    json = { status: 'done', summary: 'Renamed per review', addressed: [{ thread: 'T1', summary: 'renamed' }], skipped: [], testsRun: [], testsSkipped: [] };
  } else if (/Review pull request/.test(prompt)) {
    json = process.env.FAKE_CLEAN ? { summary: 'Fine.', findings: [] } : { summary: 'One bug.', findings: [{ path: 'src/a.js', line: 2, severity: 'bug', body: 'Null check missing.' }, { path: 'src/a.js', line: 99, severity: 'issue', body: 'Not in diff.' }] };
  }
  const text = json ? 'Done.\n```json\n' + JSON.stringify(json) + '\n```' : 'Saved.';
  out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', result: text, usage: { input_tokens: 100, output_tokens: 50 } });
});

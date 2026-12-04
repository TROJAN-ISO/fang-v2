'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'hooks', 'guard-hook.js');
function run(input, cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-'));
  const file = path.join(dir, 'g.json');
  if (cfg) fs.writeFileSync(file, JSON.stringify({ ...cfg, logFile: path.join(dir, 'log.jsonl') }));
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env: { ...process.env, FANG_GUARD_CONFIG: file } });
  return { code: r.status, err: r.stderr.toString(), log: fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '' };
}
const cfg = { testsEnabled: false, testCommands: [], safeCommands: [], writeRoots: ['/repo'] };

test('hook allows safe commands with exit 0', () => {
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'git status' } }, cfg).code, 0);
});
test('hook blocks with exit 2 and a reason Claude can read', () => {
  const r = run({ tool_name: 'Bash', tool_input: { command: 'git push' } }, cfg);
  assert.equal(r.code, 2);
  assert.match(r.err, /Blocked by FANG/);
  assert.match(r.log, /"ok":false/);
});
test('hook fails closed without config', () => {
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'ls' } }, null).code, 2);
});

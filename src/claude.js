'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sanitizeEnv } = require('./guards');

const HOOK = path.join(__dirname, '..', 'hooks', 'guard-hook.js');

// On Windows, prefer claude.exe (no shell needed). An npm install only gives
// claude.cmd, which has to go through cmd.exe.
function resolveClaude(bin) {
  if (bin && bin.trim()) return { cmd: bin.trim(), shell: /\.(cmd|bat)$/i.test(bin.trim()) };
  if (process.platform !== 'win32') return { cmd: 'claude', shell: false };
  try {
    const found = execFileSync('where', ['claude'], { encoding: 'utf8' }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const exe = found.find((f) => /\.exe$/i.test(f));
    if (exe) return { cmd: exe, shell: false };
    if (found[0]) return { cmd: found[0], shell: true };
  } catch (_) { /* not on PATH */ }
  return { cmd: 'claude', shell: true };
}

function quoteForCmd(a) { return /[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a; }

// Last ```json block in the final message, or the whole message if it is JSON.
function extractJson(text) {
  const blocks = [...String(text || '').matchAll(/```json\s*([\s\S]*?)```/g)];
  const candidates = blocks.length ? [blocks[blocks.length - 1][1]] : [text];
  for (const c of candidates) {
    try { return JSON.parse(String(c).trim()); } catch (_) { /* try next */ }
  }
  const brace = String(text || '').lastIndexOf('\n{');
  if (brace >= 0) { try { return JSON.parse(text.slice(brace + 1)); } catch (_) { /* give up */ } }
  return null;
}

function summarizeTool(name, input = {}) {
  if (input.command) return `${name}: ${String(input.command).slice(0, 120)}`;
  if (input.file_path) return `${name}: ${input.file_path}`;
  if (input.pattern) return `${name}: ${input.pattern}`;
  if (input.skill || input.name) return `${name}: ${input.skill || input.name}`;
  return name;
}

/**
 * Runs `claude -p` with FANG's guard hook and returns the final result.
 * opts: { bin, cwd, prompt, agent, tools, allow, disallow, permissionMode, guard, addDirs, resume, model, onEvent, timeoutMs }
 * guard: config object written to a temp file and read by hooks/guard-hook.js
 */
function runClaude(opts) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fang-run-'));
  const guardFile = path.join(runDir, 'guard.json');
  const settingsFile = path.join(runDir, 'settings.json');
  fs.writeFileSync(guardFile, JSON.stringify({ ...opts.guard, logFile: path.join(runDir, 'guard-log.jsonl') }));

  // The hook runs with Electron's own Node, so FANG works without a separate Node install.
  const nodeCmd = `"${process.execPath}" "${HOOK}"`;
  const settings = {
    // FANG's agents bring their own workflow (a1my plans from the ticket); the
    // superpowers plugin only adds tokens and extra skill calls to every run.
    enabledPlugins: { 'superpowers@claude-plugins-official': false },
    permissions: {
      allow: opts.allow || [],
      deny: ['Bash(git commit *)', 'Bash(git push *)', 'Bash(git reset *)', 'Bash(git clean *)', 'Bash(rm -rf *)', 'WebFetch', 'WebSearch']
    },
    hooks: {
      PreToolUse: [{ matcher: 'Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: nodeCmd, timeout: 30 }] }]
    }
  };
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

  // --strict-mcp-config: no user-level MCP servers (e.g. hexstrike) in FANG runs.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--settings', settingsFile];
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  if (opts.agent) args.push('--agent', opts.agent);
  if (opts.tools) args.push('--tools', opts.tools);
  if (opts.disallow?.length) args.push('--disallowedTools', opts.disallow.join(','));
  if (opts.model) args.push('--model', opts.model);
  for (const d of opts.addDirs || []) args.push('--add-dir', d);
  if (opts.resume) args.push('--resume', opts.resume);

  const env = {
    ...sanitizeEnv(process.env),
    FANG_GUARD_CONFIG: guardFile,
    ELECTRON_RUN_AS_NODE: '1'
  };

  const { cmd, shell } = resolveClaude(opts.bin);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = shell
        ? spawn(quoteForCmd(cmd), args.map(quoteForCmd), { cwd: opts.cwd, env, shell: true, windowsHide: true })
        : spawn(cmd, args, { cwd: opts.cwd, env, windowsHide: true });
    } catch (e) {
      return reject(new Error(`Couldn't start Claude Code (${e.message}). Install it or set CLAUDE_BIN in .env.`));
    }
    let buf = '';
    let stderr = '';
    let result = null;
    let lastText = '';
    const timer = opts.timeoutMs ? setTimeout(() => { child.kill(); }, opts.timeoutMs) : null;
    const emit = (e) => { try { opts.onEvent && opts.onEvent(e); } catch (_) { /* UI errors never stop a run */ } };

    child.stdout.on('data', (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (_) { continue; }
        if (msg.type === 'system' && msg.subtype === 'init') emit({ kind: 'start', sessionId: msg.session_id });
        if (msg.type === 'assistant' && msg.message?.content) {
          for (const block of msg.message.content) {
            if (block.type === 'tool_use') emit({ kind: 'tool', text: summarizeTool(block.name, block.input) });
            if (block.type === 'text' && block.text?.trim()) { lastText = block.text; emit({ kind: 'text', text: block.text.trim().slice(0, 300) }); }
          }
        }
        if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
          for (const block of msg.message.content) {
            if (block.type === 'tool_result' && block.is_error) {
              const t = Array.isArray(block.content) ? block.content.map((c) => c.text || '').join(' ') : String(block.content || '');
              emit({ kind: /Blocked by FANG/.test(t) ? 'guard' : 'tool-error', text: t.slice(0, 300) });
            }
          }
        }
        if (msg.type === 'result') result = msg;
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? 'Claude Code was not found. Install it or set CLAUDE_BIN in .env.' : e.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let guardLog = [];
      try { guardLog = fs.readFileSync(path.join(runDir, 'guard-log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (_) { /* none */ }
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch (_) { /* temp cleanup */ }
      if (!result) {
        return reject(new Error(`Claude Code stopped without a result (exit ${code}). ${stderr.trim().slice(0, 300)}`));
      }
      const text = typeof result.result === 'string' ? result.result : lastText;
      resolve({
        sessionId: result.session_id,
        usage: result.usage || null,
        costUsd: result.total_cost_usd ?? null,
        isError: Boolean(result.is_error),
        text,
        json: extractJson(text),
        guardBlocks: guardLog.filter((g) => !g.ok)
      });
    });
    child.stdin.write(opts.prompt);
    child.stdin.end();
  });
}

module.exports = { runClaude, extractJson, resolveClaude, summarizeTool };

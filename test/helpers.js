'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const sh = (cmd, cwd) => execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

// A bare "origin" with a develop branch, cloned into <root>/<name>.
function makeRepo(name = 'wannahookup') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fang-git-'));
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const root = path.join(base, 'repos');
  fs.mkdirSync(root);
  sh(`git init -q --bare ${origin}`);
  sh(`git init -q -b develop ${seed}`);
  fs.writeFileSync(path.join(seed, 'README.md'), '# app\n');
  sh('git add . && git commit -q -m init', seed);
  sh(`git remote add origin ${origin} && git push -q origin develop`, seed);
  sh(`git clone -q -b develop ${origin} ${path.join(root, name)}`);
  return { base, origin, root, repo: path.join(root, name) };
}

async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
module.exports = { sh, makeRepo, waitFor, FAKE };

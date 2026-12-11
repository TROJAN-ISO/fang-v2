# FANG v2

Desktop app (Electron, Mac and Windows) that runs your workflow end to end:

- **Jira → code:** fetch GEEK tickets in the active sprint → read every comment → detect the repo → **a1my** plans → you approve → branch `GEEK-#####` from fresh `origin/develop` → **Raphael** implements → brief in `~/Downloads/sprint/GEEK-#####.md` → **pr-ready** writes `GEEK-#####-pr.md` → FANG commits, pushes `GEEK-#####` and opens a PR into `develop` with that description.
- **PR review:** find PRs where you're the requested reviewer → **Veronica** reviews → inline comments on exact lines → approve with your click.
- **Command Center:** your orange globe, with packets flying to whichever skill or agent is working.

Raphael and the other agents can never commit or push. FANG itself makes one commit on the ticket branch, pushes only `GEEK-#####`, and opens the PR (turn this off in Settings to ship by hand).

## Setup

1. Install [Claude Code](https://code.claude.com/docs/en/overview) and sign in (`claude auth status` should say you're logged in).
2. Make sure these exist in `~/.claude/`:
   - `agents/raphael.md` and `agents/veronica.md`
   - `skills/a1my/`, `skills/pr-ready/` (included in this bundle under `skills/`), and `skills/pr-lessons/` if you have it
3. In this folder:
   ```bash
   npm install
   cp .env.example .env        # fill in Jira and GitHub
   cp repo-map.example.json repo-map.json   # optional, but the most reliable repo detection
   npm start
   ```
4. In **Settings**: choose your repos root folder → **Scan and fetch repos**. Add allowlisted test commands per repo if you want Raphael to run tests.

### .env

| Key | What it is |
| --- | --- |
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | Jira Cloud API access |
| `JIRA_JQL` | The ticket query. Default: assigned to you, either in the active sprint and not done, or in the "Ready for Sprint - Team John" sprint. `.env.example` has alternatives (team John, whole sprint, Ready for Sprint). |
| `GITHUB_TOKEN` | Fine-grained token: geekeeasia repos only, **Pull requests** read/write (reviews and opening PRs), **Contents** read, **Checks** read. The push itself uses your normal git login. |
| `GITHUB_ORG` | `geekeeasia` |
| `CLAUDE_BIN` | Only if `claude` isn't on PATH |

These values never appear in the UI and are removed from the environment every agent runs in.

## How each step runs

All agent work goes through `claude -p` (headless Claude Code) in the repo folder.

| Step | Runs as | Can do |
| --- | --- | --- |
| Plan | `a1my` skill | Read, Grep, Glob, Skill only. Can't edit or run commands. |
| Implement | `--agent raphael`, `acceptEdits` | Edit files in the repo; shell commands go through the guard hook |
| PR description | `pr-ready` skill | Read-only git, write only to the brief folder |
| Review | `--agent veronica` | Read, Grep, Glob, Skill only |

Each agent ends with a JSON block FANG reads (plan, implementation result, review findings). FANG writes the brief itself, so its location and format are always the same.

**a1my note:** if a1my still hands off to Raphael by itself (as jira-to-code did), that's fine. The planning run has no tool to start Raphael, and the prompt tells it to stop after planning. FANG starts Raphael only after you approve.

## Guards

Layered, so one failing doesn't open anything:

1. **FANG's own git wrapper** (`src/git.js`) only allows fetch, status, show-ref, rev-parse, remote get-url, branch --show-current, switching to an existing `GEEK-#####` branch, `checkout --no-track -b GEEK-##### origin/develop`, and for shipping: `add -A`, `commit -m` (one line, max 100 characters), and `push origin GEEK-#####:refs/heads/GEEK-#####` (same name both sides, no force). It refuses to push develop or any other branch, and refuses to commit if a secret-looking file (`.env`, keys, `.db`) is in the changes. It also checks the repo is on the ticket branch first.
2. **A Claude Code PreToolUse hook** (`hooks/guard-hook.js`) on every Bash, Write and Edit call:
   - Shell: an **allowlist**. Read-only commands pass; allowlisted test commands pass only when the repo's `.env` points its database at localhost (or a test host you listed). Everything else is blocked: git writes, migrations, seeders, `db:*`, SQL, database clients, `rm -r`, installs, network, infra tools, anything mentioning prod. Chaining (`;`, `&&`, `|`-into-unknown, redirects, `$( )`) is blocked.
   - Files: writes only inside the repo (or the brief folder for pr-ready); `.env` files are never edited.
   - No config means everything is blocked (fails closed).
3. **Deny rules** passed to Claude Code for commit, push, reset, clean, `rm -rf`, web access.
4. **Environment scrubbing:** tokens, passwords, `DATABASE_URL`, cloud keys and anything named prod are removed before Claude Code starts.
5. **Veronica's poster** only accepts `COMMENT` or `APPROVE`. Request changes can't be sent.

When Raphael hits something he can't do (a migration, say), he finishes as **blocked** with what you should run. You handle it, then **continue** (same session, resumed) or **skip** (noted in the brief).

Other stops that wait for you: low-confidence repo, uncommitted changes in the repo, new Jira comments after planning, Veronica findings (unless you switch posting to automatic), and approvals (unless you turn on gated auto-approve).

## Tests

```bash
npm test
```

28 tests: the guard rules and hook, the git wrapper against real temporary repos, Jira and GitHub clients, and the full pipeline end to end with a stand-in `claude` CLI (fetch → plan → approve → branch → implement → brief → PR description → push → PR into develop, auto-push off, plus blocked/resume, dirty tree, stale comments, and Veronica's post/approve modes).

## Files

```
main.js, preload.js       Electron main process and the window bridge
src/config.js             .env and settings
src/store.js              state, activity feed, token tally
src/jira.js               Jira search, comments, ADF → text
src/repos.js              repo scan/fetch and detection
src/git.js                the only way FANG runs git
src/guards.js             guard rules (used by the hook)
src/claude.js             runs claude -p with the hook and parses the stream
src/prompts.js            prompts, ticket package and brief
src/pipeline.js           Jira → code flow
src/github.js             GitHub API, inline comment line mapping
src/veronica.js           review flow
hooks/guard-hook.js       Claude Code PreToolUse hook
renderer/                 the UI and the globe
skills/pr-ready/          the pr-ready skill
```

Settings and state live in Electron's user data folder (`settings.json`, `state.json`).
# fang-v2

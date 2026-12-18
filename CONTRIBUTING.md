# Contributing to Session Sync (`agy-multiSession`)

Thank you for contributing to **Session Sync**! This repository builds a zero-runtime-dependency Antigravity plugin for local multi-session collaboration using Node.js 24 built-in SQLite WAL, lifecycle hooks, an MCP stdio bus, and a single-file MCP App dashboard.

## Prerequisites

- **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` `DatabaseSync` and `node:test`; **zero runtime npm dependencies**).
- **npm** (used only for dev-time UI bundling via `esbuild` and `@modelcontextprotocol/ext-apps`).
- **Google Chrome or Microsoft Edge** (optional, required only to run the Headless Chrome CDP E2E test suite `test/ui-e2e.test.mjs`).

## Architecture & Repository Layout

```text
agy-multiSession/
├── plugin.json                 # Antigravity plugin manifest (version 3.1.0)
├── mcp_config.json             # MCP server declaration (10 eager sync_* tools)
├── hooks.json                  # 5 lifecycle hook matchers (Desktop + agy CLI edit tools)
├── package.json                # Dev-only build/test/install scripts (NOT shipped)
├── lib/
│   ├── store.mjs               # SQLite WAL engine, FTS5, locks, acks, tasks, playbooks, cli_jobs/events, git ctx
│   ├── cli-runner.mjs          # agy CLI detection, detached spawn/auto-wake (6-hop guard), stream-json parser
│   └── mcp-stdio.mjs           # Zero-dep JSON-RPC stdio server (NDJSON + Content-Length)
├── scripts/
│   ├── mcp-server.mjs          # 10 agent tools + sync_dashboard + 26 app_* tools (37 total)
│   ├── hook.mjs                # SessionStart / PreInvocation / PreToolUse / PostToolUse / Stop (Desktop + CLI)
│   ├── cli.mjs                 # spawn, ps, logs, stop, run, send, clear-channel, watch, status, search, locks, tasks
│   ├── build-ui.mjs            # Dev-only esbuild bundler -> dist/dashboard.html
│   └── install.mjs             # Dev-only deterministic 13-file runtime plugin installer
├── rules/AGENTS.md             # Always-on session collaboration rules
├── skills/session-sync/        # Skill documentation (SKILL.md)
├── ui/                         # Dev-only MCP App source (template.html, styles.css, app.js)
├── dist/dashboard.html         # Built single-file self-contained MCP App HTML (shipped)
├── test/                       # node:test suites (integration, protocol, headless CDP E2E)
├── docs/assets/                # Visual showcase screenshots (NOT shipped in runtime install)
└── .github/workflows/ci.yml    # Cross-platform CI + Ubuntu headless Chrome E2E
```

## Development Workflows

### Windows PowerShell 5.1

> Note: PowerShell 5.1 does not support `&&` / `||` command chaining; use `;` with `$LASTEXITCODE` checks.

```powershell
# 1. Install dev dependencies (esbuild + @modelcontextprotocol/ext-apps)
npm ci

# 2. Bundle ui/* into self-contained dist/dashboard.html (< 512 KiB)
npm run build:ui

# 3. Run unit/integration and MCP protocol tests
node --no-warnings --test test/integration.test.mjs test/ui-protocol.test.mjs

# 4. Run Headless Chrome CDP E2E tests (requires Chrome or Edge)
node --no-warnings --test test/ui-e2e.test.mjs

# 5. Run the complete test suite
npm test

# 6. Preview or install the 13 runtime files to %USERPROFILE%\.gemini\config\plugins\session-sync
npm run install:dry-run
npm run install:plugin
```

### macOS / Linux (`bash` / `zsh`)

```bash
# 1. Install dev dependencies
npm ci

# 2. Bundle ui/* into self-contained dist/dashboard.html (< 512 KiB)
npm run build:ui

# 3. Run unit/integration and MCP protocol tests
node --no-warnings --test test/integration.test.mjs test/ui-protocol.test.mjs

# 4. Run Headless Chrome CDP E2E tests (set CHROME_PATH if Chrome is non-standard)
node --no-warnings --test test/ui-e2e.test.mjs

# 5. Run the complete test suite
npm test

# 6. Preview or install the 13 runtime files to ~/.gemini/config/plugins/session-sync
npm run install:dry-run
npm run install:plugin
```

## Strict MCP Apps CSP & UI Rules

`dist/dashboard.html` runs inside a strict MCP Apps sandbox (`text/html;profile=mcp-app`):

1. **Zero external network dependencies**: `scripts/build-ui.mjs` fails the build if `dist/dashboard.html` contains `<script src=...>` or `<link rel="stylesheet" href=...>` or exceeds `512 KiB`. All CSS, JS, and `@modelcontextprotocol/ext-apps` code must be inlined.
2. **Forbidden browser APIs**: Do NOT use `localStorage`, `sessionStorage`, `IndexedDB`, `window.confirm()`, `window.prompt()`, or `alert()`. Use inline confirmations and app tools (`app_set_ui_pref`, etc.) instead.
3. **XSS-safe DOM rendering**: Never inject untrusted message, session, topic, lock, or task strings via `innerHTML` or `insertAdjacentHTML`. Build DOM nodes via `document.createElement` and `.textContent`.
4. **SDK lifecycle order**: Register all App handlers (`ontoolinput`, `ontoolresult`, `ontoolcancelled`, `onhostcontextchanged`) **before** calling `await app.connect()`, and style exclusively through MCP App host CSS variables with clean light/dark fallbacks.
5. **Polling & toast discipline**: Background polling (`2000ms` with in-flight guard) must never clobber open modals or active input fields. Keep `#toast-container` anchored inside `.timeline-panel` above `.composer`.

## Runtime Packaging & Isolation Rules

- **Exact 13-file runtime footprint**: `scripts/install.mjs` copies ONLY the `13` runtime files (`plugin.json`, `mcp_config.json`, `hooks.json`, `README.md`, `dist/dashboard.html`, `scripts/mcp-server.mjs`, `scripts/hook.mjs`, `scripts/cli.mjs`, `rules/AGENTS.md`, `skills/session-sync/SKILL.md`, `lib/cli-runner.mjs`, `lib/mcp-stdio.mjs`, `lib/store.mjs`).
- **Zero runtime `node_modules`**: `lib/` and `scripts/mcp-server.mjs` / `hook.mjs` / `cli.mjs` MUST NOT import any third-party npm packages.
- **No dev/OSS extras in installed plugin**: Dev and OSS files (`test/`, `ui/`, `node_modules/`, `package.json`, `package-lock.json`, `.gitignore`, `scripts/install.mjs`, `scripts/build-ui.mjs`, `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md`, `.github/`, `docs/`) are explicitly excluded and pruned on install.
- **Never mutate user host config or live DB in tests**: `scripts/install.mjs` never modifies `~/.gemini/config/config.json` or live `plugin_data/session-sync/sync.db` (generated `cli-safe-settings.json` also lives inside `SESSION_SYNC_DATA_DIR`, never in the plugin install folder). All automated tests MUST pass isolated temp `SESSION_SYNC_DATA_DIR`, `SESSION_SYNC_AGY_BIN`, and `SESSION_SYNC_CLI_SUMMARY_DB` overrides, clean up temporary directories, and leave zero stray Chrome or Node watch/worker processes behind.
- **No tabs in YAML**: Keep `.github/workflows/ci.yml` strictly space-indented (2 spaces).

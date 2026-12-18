# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.0] - 2026-12-18

### Added

- **Cyber-Glass Neural Mission Control UI & Particle Engine (`ui/template.html`, `ui/styles.css`, `ui/app.js`)**:
  - Added dual 60fps 2D Canvas layers (`#fx-bg-canvas` neural constellation + `#fx-burst-canvas` shockwave spark bursts) with theme-aware neon/sapphire palettes, interactive cursor tether & tangential swirl, HiDPI scaling, automatic pause when hidden/off, and Hyper-Sync edge light pulses whenever a session or CLI job is actively running.
  - Added topbar **`✨ 特效`** (`#btn-toggle-fx`) toggle persisted via `app_set_ui_pref` (`fxEnabled: true` default in `lib/store.mjs` & `scripts/mcp-server.mjs`), adding `.is-fx-off` to `#app` and zeroing GPU/RAF usage when toggled off.
  - Upgraded dark & light themes to frosted aurora glassmorphism (translucent `backdrop-filter: blur(14px)` topbar/sidebar/composer, animated holographic horizon line, diagonal-sheen gradient CTAs, running-CLI top energy beam `::before`, state halos, radar pulse live dots, staggered `.is-entering` card springs, and cyber-grid `#cli-console-log`), while keeping `dist/dashboard.html < 512 KiB` via whitespace compaction in `scripts/build-ui.mjs`.

## [3.0.0] - 2026-12-18

### Added

- **Unified Desktop + `agy` CLI Orchestration & Zero-Watch Auto-Wake (`lib/cli-runner.mjs`, `lib/store.mjs`)**:
  - Unified Desktop IDE and `agy` CLI conversations onto the single machine-wide SQLite WAL bus (`~/.gemini/antigravity/plugin_data/session-sync/sync.db`) with `cli_jobs` and `cli_events` tables, CLI session fields (`runtime`, `cli_managed`, `cli_auto_wake`, `cli_permission_mode`, `cli_model`, `cli_active_pid`, `cli_last_step`, `cli_chain_depth`, `cli_stop_requested`), and `cli_ready` (`⚡ CLI 就绪`) presence (`CLI_WORKER_LIVE_WINDOW_MS = 15s`).
  - Added `dispatchAutoWakeForMessage()` and detached `runCliWorker()` (`spawn` / `wake` modes) that automatically resume idle `cliAutoWake` sessions via `agy -r <conversationId> -p <prompt> --output-format stream-json`, drain up to 4 unread rounds, advance cursors on `init`, stream tool/response progress to `cli_events`, auto-publish final responses when `sync_publish` is omitted, and support `safe` (`--mode accept-edits --settings <dataDir>/cli-safe-settings.json`) vs `auto_all` (`--dangerously-skip-permissions --settings ...`) permission modes.
  - Added a `MAX_AUTO_WAKE_HOPS = 6` (120s window) loop guard (`recordAutoWakeHop`) throttling runaway peer ping-pong loops on hop 7 (`⏸ 自动协同已连续往返 6 轮...`) while resetting immediately on any human message.
  - Added `detectCliEnvironment()` (probing `agy models` with 10-minute cache and `SESSION_SYNC_AGY_BIN` override) and `discoverLocalCliConversations()` reading `~/.gemini/antigravity-cli/conversation_summaries.db` (overridable via `SESSION_SYNC_CLI_SUMMARY_DB`).
- **7 App-Only CLI Orchestration Tools (`scripts/mcp-server.mjs`)**:
  - Added `app_cli_environment`, `app_discover_cli_sessions`, `app_spawn_cli_worker` (1–4 worker squads), `app_import_cli_session`, `app_configure_cli_session`, `app_stop_cli_worker`, and `app_get_cli_logs`, expanding the MCP surface from `30` to **`37` total tools** (`10` eager `sync_*` + `sync_dashboard` + `26` `_meta.ui.visibility: ["app"]` tools).
  - Wired `dispatchAutoWakeForMessage()` into `sync_publish`, `app_post_message`, `app_apply_playbook`, `app_import_cli_session`, and `cli.mjs send`, and treated `cli_ready` as watchable/deliverable in `computeMessageDelivery()`.
- **CLI Management Subcommands (`scripts/cli.mjs`)**:
  - Added `spawn`, `ps`, `logs`, `stop`, and `run` (external terminal wrapper injecting `SESSION_SYNC_DATA_DIR`, `SESSION_SYNC_RUNTIME=cli`, `SESSION_SYNC_INIT_ALIAS`, and `SESSION_SYNC_INIT_CHANNEL`) alongside `send`, `watch`, `status`, `search`, `locks`, `tasks`, and `clear-channel` (**12 user-facing CLI commands**).
- **v3.0 CLI Workbench UI (`ui/template.html`, `ui/styles.css`, `ui/app.js`, `dist/dashboard.html`)**:
  - Added topbar `💻 + 新建 CLI` (`#btn-open-cli-spawn`), `📥 接管 CLI` (`#btn-open-cli-import`), session panel `+ CLI` (`#btn-panel-spawn-cli`), updated `#onboarding-card` CTAs, live `activeCliJobs` spawning rows, `💻 CLI` / `🖥 桌面` runtime pills, `⚡ CLI 就绪` / `CLI 执行中` grouping under `🟢 在线与自动响应`, `.session-cli-step` status lines, and CLI session controls (`📺 控制台`, `⏹ 停止`, `⚡ 自动唤醒`/`⚪ 未托管`).
  - Added `#cli-spawn-modal` (1-click single worker & dual-agent squad presets), `#cli-import-modal` (local CLI discovery, 1-click takeover, external terminal snippets), `#cli-console-modal` (2s live `cli_events` log viewer, permission/auto-wake switches, `agy -r <id>` copy, stop, direct `#cli-console-input`), and `cli_ready` green composer readiness hint without watch-copy noise.

### Changed

- Expanded `hooks.json` and `scripts/hook.mjs` (`PreToolUse` / `PostToolUse`) to enforce exclusive/advisory `file_locks` and file-edit tracking for `agy` CLI native edit tools (`replace_file_content`, `multi_replace_file_content`, `write_to_file`, `sed_file`, `notebook_edit`), detect `SESSION_SYNC_RUNTIME=cli` or `PLUGIN_DATA` (`antigravity-cli`), honor `SESSION_SYNC_INIT_ALIAS` / `SESSION_SYNC_INIT_CHANNEL`, and preserve explicit `cliAutoWake: false` across hook invocations.
- Updated `scripts/install.mjs` runtime packaging expectations to **`13` runtime files** (adding `lib/cli-runner.mjs`) and bumped version metadata from `2.0.0` to `3.0.0` across `plugin.json`, `package.json`, `package-lock.json`, `scripts/mcp-server.mjs`, `ui/app.js`, `CONTRIBUTING.md`, `rules/AGENTS.md`, `skills/session-sync/SKILL.md`, and `README.md`.

## [2.0.0] - 2026-12-17

### Added

- **Guided Onboarding, Live Diagnostics & Wakeup Modal (`ui/template.html`, `ui/app.js`, `lib/store.mjs`)**:
  - Added topbar `⚡ 协作剧本` (`#btn-open-playbooks`) and `🧭 怎么用` (`#btn-open-guide`) buttons plus a dismissible `#onboarding-card` with live session/group diagnostics (`#onboarding-live-diag`), 3 quick-start cards, and a collapsible 4-command copyable cheat sheet (`#btn-toggle-cheatsheet`).
  - Added CSP-safe SQLite UI preference persistence (`ui_pref:onboardingDismissed`, `ui_pref:collapseFileEdits`, `ui_pref:hideBlankIdleSessions`) via `getUiPrefs()`, `setUiPref()`, `getDashboardSnapshot().uiPrefs`, and `app_set_ui_pref`.
  - Added `#wakeup-modal` comparing `idle` vs `watching` standby, with copyable `cli.mjs watch` startup prompt and Aux Pane `app.sendMessage` buttons (`⚡ 一键发送到当前会话开启值守` and `🚀 拉起新后台协同会话` using `_meta['com.google.antigravity/message'].target = 'new'`).
- **One-Click Collaboration Playbooks (`applyPlaybook`, `app_apply_playbook`, `#playbook-modal`)**:
  - Added 4 transactional collaboration playbooks (`coder_reviewer`, `api_contract`, `bug_triage`, `safe_refactor`) that atomically create a member-scoped topic, 3 dependency-chained Kanban tasks (`t1` urgent → `t2` → `t3`), and an urgent `requireAck: true` kickoff message with zero `'human-ui'` session rows.
- **Human-Side File Protection Locks (`app_acquire_lock`, `#lock-modal`)**:
  - Enabled human operators to acquire `exclusive` or `advisory` file/glob locks (`ownerAlias: '人工保护'`, `isHumanLock: true`) directly from `#locks-view` (`🔒 + 新增人工文件保护锁`) or `.btn-lock-file` (`🔒`) without creating a fake `'human-ui'` session, inferring `workspaceKey` from `ws:*` channels and enforcing `PreToolUse` `decision: 'deny'` against AI session edits.
- **Humanized Session Cards, Role Presets, Timeline Folding & Drag-Drop Kanban**:
  - Added `extractCleanTaskSummary()` and idempotent `task_summary` migration/backfill on `sessions` (`📌` task summary on cards), stripping `/cmd ` prefixes (e.g. `/swarm ...`) and ignoring `/compact`, `/clear`, `/help`, and `/status`.
  - Added friendly channel labels (`'global'` → `🌐 全局大厅`, `'ws:...'` → `📁 <workspace>`), grouped `#sessions-list` (`🟢 在线与值守` / `⚪ 已休眠会话`), `#btn-hide-blank-idle` (`隐藏空白`), `设角色` vs `改名` with 6 one-click `.role-preset-chip` role presets, `问进度`, and `.btn-lock-file` (`🔒`).
  - Added `#btn-fold-edits` (`折叠刷屏`) collapsing 2+ consecutive `file_edit` rows into `.file-edit-fold-card`, message quick actions (`📌 转为任务`, `💬 发起话题`), HTML5 drag-and-drop Kanban columns with `▶ 开始` / `✓ 完成` & `📣 派发`, and 5 `#composer-quick-chips` presets.

### Changed

- Tightened `RUNNING_STALE_SEC` from `180` to `75` seconds and updated `scripts/hook.mjs` (`PreInvocation`) so `/compact` preserves existing `taskSummary` and keeps `'idle'` sessions `'idle'`.
- Expanded MCP tool surface from `27` to **`30` total tools** (`10` eager `sync_*` + `sync_dashboard` + `19` `_meta.ui.visibility: ["app"]` tools: adding `app_set_ui_pref`, `app_acquire_lock`, and `app_apply_playbook`).
- Bumped `plugin.json`, `package.json`, `package-lock.json`, `scripts/mcp-server.mjs`, and `ui/app.js` versions to `2.0.0`.

## [1.0.1] - 2026-12-17

### Security & Reliability

- **Cross-Workspace & Unbound-Session File Lock Enforcement (`lib/store.mjs`)**:
  - Updated `checkFileLocks()` and `acquireFileLocks()` with `resolveAbsoluteLockTarget()` and `lockRowMatchesTarget()` so edits made from unbound sessions (`workspace: ""`) or nested subdirectories using relative/absolute paths cannot bypass peer exclusive locks in a parent or sibling workspace.
  - Added regression assertions covering unbound-to-workspace, nested-subdir-to-root, and reverse lock enforcement in `test/integration.test.mjs`.

### Fixed

- **Cross-Platform CI Parity (`test/integration.test.mjs`, `.github/workflows/ci.yml`)**:
  - Guarded case-insensitive workspace equivalence checks with `process.platform === 'win32'` so case-sensitive Linux/POSIX filesystems pass accurately alongside Windows and macOS.
  - Enabled top-level workflow `concurrency` cancellation and parallelized `e2e` with the cross-platform `test` matrix.

## [1.0.0] - 2026-12-17

### Added

- **Advisory & Blocking File Locks (`file_locks`) + Hook Enforcement**:
  - Added `sync_lock` agent MCP tool (`acquire`, `release`, `list`, `check`), `app_release_lock` UI tool (`force` unlock support), and `cli.mjs locks` CLI command.
  - Supports exact paths as well as `*`, `?`, and `**` glob patterns (e.g., `src/auth/**`, `lib/*.mjs`), bidirectional pattern overlap detection, same-owner lease renewal, and automatic TTL expiration reaping (`10..86400` seconds).
  - Enforced via `PreToolUse` (`scripts/hook.mjs` + `hooks.json`) on `edit_file`, `write_file`, `apply_edits`, and `mcp_agy-fast_fast_apply_edits`: active peer `exclusive` locks return `decision: "deny"` with a throttled `kind: "conflict"` urgent alert; `advisory` locks allow with a warning; un-locked concurrent file edits trigger throttled `PostToolUse` collision alerts.
- **SQLite FTS5 Trigram Full-Text Search**:
  - Added `messages_fts` virtual table (`tokenize='trigram'`) with `AFTER INSERT`, `AFTER DELETE`, and `AFTER UPDATE` triggers and idempotent one-time backfill for pre-v1.0 databases.
  - Exposed via `sync_search`, `app_search`, `cli.mjs search`, and the dashboard search bar (`#search-input` with `250ms` debounce and `#search-result-banner`), automatically falling back to `LIKE` matching for `<3`-character queries.
- **Structured Message Acknowledgments (`Request -> Ack -> Done/Blocked`)**:
  - Added `requireAck` option to `sync_publish` and `app_post_message`, backed by `require_ack` column and `message_acks` table.
  - Added `sync_ack` and `app_ack_message` tools supporting `ack`, `done`, and `blocked` transitions with optional notes, plus `#composer-require-ack` toggle and per-message `.ack-bar` status pills & action buttons (`⏳ 待确认`, `✓ 已确认`, `✔ 已完成`, `⛔ 已阻塞`).
- **Shared Kanban Task Board & Dependencies**:
  - Added `tasks` table, `sync_task` (`create`, `list`, `claim`, `update`, `delete`), `app_create_task`, `app_update_task`, `app_delete_task`, and `cli.mjs tasks`.
  - Supports atomic `claim` race protection, `dependsOn` prerequisite resolution (`isDependencyBlocked`, `blockingTaskIds`), responsive 4-column Kanban (`待办` / `进行中` / `已阻塞` / `已完成`) on wide viewports, stacked cards on narrow viewports, and `#task-modal` creation UI.
- **Pure-Node Git Branch & Worktree Context**:
  - Added zero-subprocess `detectGitContext(dir)` (`node:fs` + `node:path`) inspecting `.git/HEAD` and `.git` worktree `gitdir:` pointers to populate `gitBranch` and `gitWorktree` (`⎇` badges) in session cards and snapshots.
- **Safe Rich Markdown & Keyboard Shortcuts**:
  - Added DOM-only `renderMessageBodyDom()` (`document.createElement` + `textContent`, zero untrusted `innerHTML`) supporting fenced code blocks with one-click copy, inline code, bold text, bullet lists, and `@alias` highlights.
  - Added `Ctrl+K` / `/` quick search focus and `Escape` modal/confirm dismissal.
- **Open-Source Packaging & CI**:
  - Added MIT `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md`, updated `.gitignore`, and added `.github/workflows/ci.yml` covering cross-platform test matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`) and `ubuntu-latest` Headless Chrome CDP E2E tests.

### Changed

- Upgraded `plugin.json`, `package.json`, and `mcp-server.mjs` server metadata to `1.0.0`.
- Expanded `mcp_config.json` eager agent tools from `6` to `10` (`sync_join`, `sync_leave`, `sync_publish`, `sync_read`, `sync_sessions`, `sync_topic`, `sync_lock`, `sync_ack`, `sync_search`, `sync_task`) and app-only UI tools from `10` to `16` (`27` total tools including `sync_dashboard`).
- Updated `scripts/install.mjs` `DEV_ONLY_PATHS` to exclude `LICENSE`, `CHANGELOG.md`, `CONTRIBUTING.md`, `.github`, and `docs` so runtime installs retain exact `12`-file parity with zero `node_modules`.

## [0.4.0] - 2026-12-17

### Added

- **Zero-Token Background Standby (`cli.mjs watch`)**:
  - Added `cli.mjs watch --session <id> [--interval-ms 1000] [--timeout-sec 0] [--only-urgent]` for 0-token standby waiting without advancing read cursors, emitting `[SessionSync Watch] WAKEUP` upon new messages, supporting newer-watcher superseding, and supporting remote cancellation via `app_stop_watch`.
- **True 3-State Presence & Message Delivery Receipts**:
  - Distinguished `running` (`执行中`), `watching` (`值守待命`), `recent`, and `idle` (`已空闲`) session states across `store.mjs` and the dashboard UI.
  - Added shared `computeMessageDelivery()` receipts (`✓ 已送达`, `部分送达 X/Y`, `投递中（值守/执行）`, `待唤醒（目标已空闲）`, `目标未入群/话题`, `暂无接收会话`) and composer readiness hints.

## [0.3.0] - 2026-12-17

### Added

- **Task Channels & Feishu-Style Member-Scoped Topics**:
  - Added custom channel creation (`+ 新建群聊`, `channels_meta`, `app_create_channel`, `app_set_channel_members`) with friendly `displayName` tabs.
  - Added `sync_topic` (`create`, `list`, `join`, `leave`, `resolve`, `reopen`, `archive`), `topics` & `topic_members` tables, dual-cursor isolation (`topic_id IS NULL` vs `topic_id = ?`), `app_create_topic`, `app_set_topic_members`, `app_update_topic`, optional resolution channel announcements, and topic Markdown export.

## [0.2.0] - 2026-12-17

### Added

- **Self-Contained Chinese MCP App Dashboard**:
  - Added `sync_dashboard` (`ui://session-sync/dashboard.html`, `text/html;profile=mcp-app`) with dual Antigravity entrypoints (`aux_pane` with `hideFloatingComposer: true` and `global`).
  - Built single-file CSP-compliant `dist/dashboard.html` from `ui/*` via `esbuild` (`scripts/build-ui.mjs`), backed by `_meta.ui.visibility: ["app"]` tools (`app_get_snapshot`, `app_post_message`, `app_rename_session`, `app_clear_channel`).

## [0.1.0] - 2026-12-17

### Added

- **MVP SQLite WAL Bus & Lifecycle Hooks**:
  - Implemented zero-dependency Node.js 24 ESM + built-in `node:sqlite` WAL store (`lib/store.mjs`) and dual-framing MCP stdio server (`lib/mcp-stdio.mjs`, `scripts/mcp-server.mjs`).
  - Implemented 5 lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`), core `sync_*` tools (`sync_join`, `sync_leave`, `sync_publish`, `sync_read`, `sync_sessions`), CLI commands (`status`, `send`, `clear-channel`), and deterministic runtime installer (`scripts/install.mjs`).

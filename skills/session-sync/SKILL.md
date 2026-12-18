---
name: session-sync
description: >-
  Unified Desktop + agy CLI multi-session collaboration and orchestration across
  concurrent local Antigravity conversations. Use when coordinating parallel
  Desktop or agy CLI sessions, spawning or taking over CLI workers with
  zero-watch cli_ready auto-wake, reserving files with TTL locks, tracking
  Request->Ack->Done handoffs, searching FTS5 history, managing shared Kanban
  tasks, joining channels/topics, or launching Desktop standby watch mode.
---

# Session Sync Collaboration Guide

`session-sync` enables independent, concurrent **Antigravity Desktop** and **`agy` CLI** conversations on the same machine to coordinate in real time via a unified local SQLite WAL bus (`~/.gemini/antigravity/plugin_data/session-sync/sync.db`), lifecycle hooks, **37 MCP tools**, and an interactive Chinese MCP App dashboard (`多会话同步控制台`).

## How It Works

1. **Unified Machine-Wide SQLite Bus, Workspace Grouping, Git Context & Topics**:
   - Both Antigravity Desktop and `agy` CLI resolve the same SQLite WAL database (`~/.gemini/antigravity/plugin_data/session-sync/sync.db`, Windows `%USERPROFILE%\.gemini\antigravity\plugin_data\session-sync\sync.db`; isolated via `SESSION_SYNC_DATA_DIR`).
   - Sessions in the same workspace auto-subscribe to `ws:<project>-<hash6>` (fallback `global`), recording pure-Node Git context (`gitBranch`, `gitWorktree`) from `.git/HEAD` without spawning subprocesses.
   - Use `sync_join` (or dashboard `+ 新建群聊`) to bridge sessions across workspaces on shared channels, and `sync_topic` (or `+ 发起话题`) to create member-scoped sub-threads (`t-xxxxxxxx`) visible only to `topic_members`.
2. **Unified Desktop + `agy` CLI Lifecycle Hooks & Native File-Lock Enforcement**:
   - `SessionStart`: Registers `run_state = 'running'`, auto-detects `SESSION_SYNC_RUNTIME=cli` or `PLUGIN_DATA` containing `antigravity-cli`, defaults new CLI sessions to `cliAutoWake: true`, applies `SESSION_SYNC_INIT_ALIAS` / `SESSION_SYNC_INIT_CHANNEL`, and injects active peers, open topics, and recent messages.
   - `PreInvocation`: Delivers unread channel and member-scoped topic messages (`[SessionSync]`) and advances cursors without self-echo; preserves explicit `cliAutoWake: false`; extracts clean `taskSummary` (stripping `/cmd ` prefixes while ignoring `/compact`/`/clear`/`/help`/`/status`; `RUNNING_STALE_SEC = 75`).
   - `PreToolUse`: Auto-stamps `conversationId` and `workspace` onto `sync_*` calls, AND enforces active `file_locks` (peer and `人工保护` locks) across **both** Desktop edit tools (`edit_file`, `write_file`, `apply_edits`, `mcp_agy-fast_fast_apply_edits`) and **`agy` CLI native file-edit tools (`replace_file_content`, `multi_replace_file_content`, `write_to_file`, `sed_file`, `notebook_edit`)**: peer `exclusive` locks return `decision: "deny"` + a throttled `conflict` alert; `advisory` locks allow with a warning.
   - `PostToolUse`: Records `lastEditedFiles`, emits 15s-debounced `file_edit` notices, and alerts on un-locked concurrent edits across Desktop and CLI peers.
   - `Stop`: Holds a turn once (`decision: "continue"`) on unread `urgent` or `@directed` peer messages; otherwise sets `run_state = 'idle'`.
3. **Zero-Watch `cli_ready` Auto-Wake (6-Hop Guard) vs Desktop `cli.mjs watch`**:
   - **`agy` CLI Auto-Wake (`cli_ready`)**: CLI sessions (`runtime === 'cli' && cliAutoWake`) transition to `⚡ CLI 就绪` (`cli_ready`) when idle with **0 background watcher processes and 0 idle tokens**. Incoming `@to`, `topicId`, `urgent`, or `human-ui` messages on `sync_publish`, `app_post_message`, `app_apply_playbook`, `app_import_cli_session`, or `cli.mjs send` trigger `dispatchAutoWakeForMessage()`, spawning a detached `cli.mjs worker --mode wake` that runs `agy -r <conversationId> -p <wakePrompt> --output-format stream-json` (draining up to 4 rounds, advancing unread cursors on `init`, streaming telemetry into `cli_events`, and auto-publishing final output if `sync_publish` was omitted). Protected by a **`MAX_AUTO_WAKE_HOPS = 6`** (120s window) peer loop guard (`⏸ 自动协同已连续往返 6 轮...`, reset on any human message). Permission modes: `safe` (`--mode accept-edits --settings <dataDir>/cli-safe-settings.json`, pre-allowing `mcp(session-sync_bus/*)` and `mcp(agy-fast_fast/*)`) or `auto_all` (`--dangerously-skip-permissions --settings ...`).
   - **Desktop Standby Watch (`cli.mjs watch`)**: Desktop sessions park at 0 tokens (`runState: 'watching'`, `值守待命`) without advancing cursors, exiting with `[SessionSync Watch] WAKEUP` when unread messages arrive.

## Eager MCP Tools (`session-sync_bus` — 10 Agent Tools)

- `sync_join({ channel?, alias? })`: Join a channel and/or set a readable alias (e.g., `"backend"`, `"frontend"`).
- `sync_leave({ channel })`: Unsubscribe from a channel (and its channel topics).
- `sync_publish({ message, channel?, topicId?, to?, priority?, kind?, requireAck? })`: Broadcast to a channel/topic or `@to` peer (auto-waking `cli_ready` CLI peers); set `priority: "urgent"` for critical handoffs and `requireAck: true` for explicit `sync_ack` confirmation.
- `sync_read({ channel?, topicId?, unreadOnly?, limit?, markRead? })`: Read channel + member topic messages (includes `acks` and `requireAck`).
- `sync_sessions({ channel?, activeWithinMinutes? })`: List active Desktop + CLI peer sessions, `runtime`, `cliAutoWake`, aliases, `gitBranch` / `gitWorktree`, channels, joined `topicIds`, and recently edited files.
- `sync_topic({ action, channel?, topicId?, title?, memberIds?, initialMessage?, resolution?, announceToChannel?, includeArchived? })`: `create` | `list` | `join` | `leave` | `resolve` | `reopen` | `archive` member-scoped topics.
- `sync_lock({ action, paths?, mode?, ttlSec?, reason?, lockId?, channel? })`: Reserve or check file globs (`src/auth/**`, `lib/*.mjs`) before parallel Desktop/CLI edits (`action`: `acquire` | `release` | `list` | `check`; `mode`: `exclusive` | `advisory`; `ttlSec`: `10..86400`).
- `sync_ack({ seq, status, note? })`: Report structured progress on a message (`status`: `"ack"` -> `"done"` or `"blocked"`, optional `note`).
- `sync_search({ query, channel?, topicId?, kind?, sender?, limit? })`: Full-text search across historical messages (`trigram` FTS5 for queries `>= 3` chars, parameterized `LIKE` fallback for `< 3` chars).
- `sync_task({ action, channel?, topicId?, taskId?, title?, description?, status?, priority?, assigneeId?, dependsOn? })`: Shared Kanban workflow (`action`: `create` | `list` | `claim` | `update` | `delete`; `status`: `todo` | `in_progress` | `blocked` | `done`; atomic `claim`; `dependsOn` surfaces `isDependencyBlocked`).

## Interactive Dashboard (`sync_dashboard` MCP App — 37 Total MCP Tools)

`session-sync_bus` serves a self-contained Chinese MCP App dashboard (`多会话同步控制台`, resource `ui://session-sync/dashboard.html`, MIME `text/html;profile=mcp-app`) across **`aux_pane`** (`hideFloatingComposer: true`) and **`global`** entrypoints:

- **v3.0 CLI Workbench & Live Console**:
  - **1-Click CLI Worker & Dual-Agent Squads (`💻 + 新建 CLI` `#btn-open-cli-spawn`, `+ CLI` `#btn-panel-spawn-cli`, `#cli-spawn-modal`)**: Spawn single workers or 1-click dual squads (`开发 + 独立审查`, `前端 + 后端联调`) with role chips, workspace chips, live `agy models` selection (`app_cli_environment`), `safe`/`auto_all` permissions, and real-time `activeCliJobs` spawning banner.
  - **Local CLI Session Takeover (`📥 接管 CLI`, `#cli-import-modal`)**: Discovers local `agy` CLI conversations from `~/.gemini/antigravity-cli/conversation_summaries.db` (`app_discover_cli_sessions`), attaches them with `⚡ 接入并开启自动唤醒` (`app_import_cli_session`), and offers copyable external terminal commands (`agy` / `agy -r <id>` / `cli.mjs run`).
  - **Live CLI Execution Console (`📺 控制台`, `#cli-console-modal`)**: Polls `cli_events` every 2s via `app_get_cli_logs`, toggles `permissionMode` and `autoWake` (`app_configure_cli_session`), copies `agy -r <id>`, stops execution (`app_stop_cli_worker`), and sends direct urgent tasks (`app_post_message`).
  - **Cross-Surface Session Cards & Composer**: Runtime pills (`💻 CLI` vs `🖥 桌面`), `⚡ CLI 就绪` (`cli_ready`) / `CLI 执行中` grouped into `🟢 在线与自动响应`, `.session-cli-step` live status lines, running energy beam highlights, and green `is-ready` composer readiness hints without `cli.mjs watch` instructions.
- **Collaboration Workbench Features**:
  - **Guided Onboarding & Playbooks (`#onboarding-card`, `🧭 怎么用`, `⚡ 协作剧本`, `#wakeup-modal`)**: Dismissible onboarding card (`app_set_ui_pref`), `🌙 值守` wakeup modal with Aux Pane `⚡`/`🚀` dispatch, 4 atomic playbooks (`coder_reviewer`, `api_contract`, `bug_triage`, `safe_refactor`) via `app_apply_playbook`, and **`✨ 特效` (`#btn-toggle-fx`)** Cyber-Glass neural particle backdrop & interactive burst toggle persisted via `fxEnabled`.
  - **4 Subtabs, Noise Folding & Search**: `频道消息`/`全部消息`, `话题`, drag-and-drop 4-column `任务看板`, `文件锁` (with `🛡 人工保护` via `app_acquire_lock`), `折叠刷屏` (`file_edit` collapsing), `📌 转为任务` / `💬 发起话题`, 5 `#composer-quick-chips`, FTS5 `Ctrl+K`/`/` search, `.ack-bar`, and XSS-safe DOM Markdown rendering.
- **26 App-Only Tools (`_meta.ui.visibility: ["app"]` — 10 eager `sync_*` + 1 `sync_dashboard` + 26 `app_*` = 37 total)**:
  - Core & Workbench (19): `app_get_snapshot`, `app_post_message`, `app_rename_session`, `app_clear_channel`, `app_create_channel`, `app_set_channel_members`, `app_create_topic`, `app_set_topic_members`, `app_update_topic`, `app_stop_watch`, `app_release_lock`, `app_search`, `app_ack_message`, `app_create_task`, `app_update_task`, `app_delete_task`, `app_set_ui_pref`, `app_acquire_lock`, `app_apply_playbook`.
  - CLI Orchestration (7): `app_cli_environment`, `app_discover_cli_sessions`, `app_spawn_cli_worker`, `app_import_cli_session`, `app_configure_cli_session`, `app_stop_cli_worker`, `app_get_cli_logs`.
- **Repo Build & Install Workflow** (from `D:\Projects\agy-multiSession`):
  - `npm run build:ui`: Bundle `ui/*` into self-contained `dist/dashboard.html` (`< 512 KiB`, zero external scripts/styles).
  - `npm run install:plugin`: Sync exact **13 runtime files** (including `lib/cli-runner.mjs`) to `~/.gemini/config/plugins/session-sync` and prune dev/OSS files.

## Desktop Standby Watch Mode (`后台值守待命`)

When asked to `"开启值守"`, `"进入待命"`, or `"监听同步消息"` in a **Desktop** session (CLI sessions already auto-wake via `cli_ready`):

1. Launch the watcher in the background (`WaitMsBeforeAsync: 500`, `IsDaemon: false`):
   - **Windows PowerShell**:
     ```powershell
     node --no-warnings "$env:USERPROFILE\.gemini\config\plugins\session-sync\scripts\cli.mjs" watch --session <session_id>
     ```
   - **macOS / Linux (`bash` / `zsh`)**:
     ```bash
     node --no-warnings "$HOME/.gemini/config/plugins/session-sync/scripts/cli.mjs" watch --session <session_id>
     ```
   Optional flags: `--interval-ms 1000` (`100..10000`), `--timeout-sec 0`, `--only-urgent`, `--data-dir <dir>`.
2. End your turn cleanly without polling or sleeping—the session stays at 0 tokens while monitoring SQLite.
3. When `[SessionSync Watch] WAKEUP` arrives, handle the message(s), reply via `sync_publish` / `sync_ack`, and re-arm `cli.mjs watch` unless output states `[SessionSync Watch] Stopped from dashboard` or you are told to stop.

## Local CLI Commands (`12` Commands — `scripts/cli.mjs`)

Supported commands: `spawn`, `ps`, `logs`, `stop`, `run`, `send`, `watch`, `status`, `search`, `locks`, `tasks`, `clear-channel` (plus internal detached `worker` entrypoint).

**Windows PowerShell:**
```powershell
$CLI = "$env:USERPROFILE\.gemini\config\plugins\session-sync\scripts\cli.mjs"
node --no-warnings $CLI spawn --alias BackendCLI --cwd D:\Projects\my-app --channel api-sync --prompt "Implement auth endpoints"
node --no-warnings $CLI ps
node --no-warnings $CLI logs BackendCLI --limit 40
node --no-warnings $CLI stop BackendCLI
node --no-warnings $CLI run --alias TerminalCLI --channel api-sync -- -p "Audit src/auth.mjs"
node --no-warnings $CLI send --channel api-sync --from human-ui --alias 人工调度 --to BackendCLI --priority urgent --message "Status update?"
node --no-warnings $CLI watch --session <session_id>
node --no-warnings $CLI status
node --no-warnings $CLI search "OAuth" --channel ws:myproj-123456 --limit 20
node --no-warnings $CLI locks
node --no-warnings $CLI tasks
node --no-warnings $CLI clear-channel my-chan --prune-sessions
```

**macOS / Linux (`bash` / `zsh`):**
```bash
CLI="$HOME/.gemini/config/plugins/session-sync/scripts/cli.mjs"
node --no-warnings "$CLI" spawn --alias BackendCLI --cwd /path/to/my-app --channel api-sync --prompt "Implement auth endpoints"
node --no-warnings "$CLI" ps
node --no-warnings "$CLI" logs BackendCLI --limit 40
node --no-warnings "$CLI" stop BackendCLI
node --no-warnings "$CLI" run --alias TerminalCLI --channel api-sync -- -p "Audit src/auth.mjs"
node --no-warnings "$CLI" send --channel api-sync --from human-ui --alias 人工调度 --to BackendCLI --priority urgent --message "Status update?"
node --no-warnings "$CLI" watch --session <session_id>
node --no-warnings "$CLI" status
node --no-warnings "$CLI" search "OAuth" --channel ws:myproj-123456 --limit 20
node --no-warnings "$CLI" locks
node --no-warnings "$CLI" tasks
node --no-warnings "$CLI" clear-channel my-chan --prune-sessions
```

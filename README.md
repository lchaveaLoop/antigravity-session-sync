# Session Sync (`agy-multiSession`)

> **Unified Desktop + `agy` CLI multi-session orchestration, zero-watch `cli_ready` auto-wake, cross-surface file-lock enforcement, FTS5 search, structured acknowledgments, and a shared Kanban board for concurrent Antigravity conversations — powered by Node.js 24 built-in `node:sqlite` WAL with zero runtime dependencies.**

[![CI](https://github.com/lchaveaLoop/antigravity-session-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/lchaveaLoop/antigravity-session-sync/actions/workflows/ci.yml)
[![Node 24 SQLite WAL](https://img.shields.io/badge/Node-%3E%3D24%20SQLite%20WAL-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-2563eb)](#architecture)
[![MCP Apps UI](https://img.shields.io/badge/MCP%20Apps-Self--Contained%20UI-7c3aed)](#visual-showcase)
[![License: MIT](https://img.shields.io/badge/License-MIT-eab308.svg)](LICENSE)

[English Guide](#english-guide) · [Visual Showcase](#visual-showcase) · [Architecture](#architecture) · [Tool & CLI Reference](#complete-reference) · [简体中文完整指南](#简体中文指南)

---

<a id="english-guide"></a>
## Overview

**Session Sync v3.1.0** unifies **Antigravity Desktop** conversations and headless/terminal **`agy` CLI** workers onto a single machine-wide SQLite WAL message bus (`~/.gemini/antigravity/plugin_data/session-sync/sync.db`), backed by 5 Antigravity lifecycle hooks, **10 eager MCP agent tools**, **`sync_dashboard`**, **26 app-only UI RPC tools** (**37 total MCP tools**), **12 CLI commands (`scripts/cli.mjs`)**, and a self-contained **Cyber-Glass Neural Particle workbench** (`dist/dashboard.html`) with live constellation FX & `✨ 特效` toggle.

Desktop sessions and `agy` CLI workers collaborate side-by-side in the same workspace channels (`ws:<project>-<hash6>`, shown as `📁 <project>`), member-scoped topics, shared Kanban boards, and TTL file locks (`PreToolUse` enforces exclusive locks across both Desktop edit tools and `agy` CLI native tools: `replace_file_content`, `multi_replace_file_content`, `write_to_file`, `sed_file`, `notebook_edit`). Managed CLI workers require **zero background watch loops**: once idle in `⚡ CLI 就绪` (`cli_ready`), incoming `@mention`, `topic`, `urgent`, or human messages wake them automatically via `agy -r <id>` at 0 idle tokens—protected by a 6-hop peer loop guard.

<a id="visual-showcase"></a>
## Visual Showcase

| Global Full-Screen Console (`1280×800`, `global` sidebar) | Side-Pane Collaboration View (`390×760`, `aux_pane`) |
| :---: | :---: |
| ![Session Sync v3.0 Global Console](docs/assets/global-v1.png) | ![Session Sync v3.0 Side Pane](docs/assets/aux-v1.png) |
| *Unified Desktop (`🖥 桌面`) + `agy` CLI (`💻 CLI`, `⚡ CLI 就绪`) workbench with topbar `💻 + 新建 CLI` & `📥 接管 CLI`, live CLI execution step summaries, `📺 控制台` entrypoint, folded `file_edit` bursts, conflict alerts, and green `is-ready` CLI composer hints.* | *Compact responsive side pane (`侧栏协同`) with `💻 CLI` / `🖥 桌面` badges, quick CLI spawn (`+ CLI`), folded timeline, quick-command chips, and toast notifications anchored above `.composer` with zero horizontal overflow.* |

---

## Why Session Sync v3.0?

| Capability | **Session Sync v3.0** | **MCP Agent Mail** | **Claude Code Agent Teams** | **Claude Squad** | **amux** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Cross-Surface Orchestration** | **Unified Desktop IDE + `agy` CLI (`cli.mjs spawn` / `run` / UI takeover) on 1 SQLite WAL bus** | Generic MCP client polling | Claude Code CLI only | Terminal `tmux` panes only | Terminal `tmux` panes only |
| **Runtime & Dependencies** | **Node.js 24 ESM + built-in `node:sqlite` WAL (0 runtime deps)** | Python / FastMCP + SQLite + Git archive | Built into Claude Code CLI runtime | Go + `tmux` + `git worktree` | Shell / `tmux` session multiplexer |
| **Auto-Wake & Idle Cost** | **Zero-watch `cli_ready` auto-wake (`agy -r`, 6-hop guard) + 0-token Desktop `cli.mjs watch`** | Tool-call inbox polling | Built-in teammate messaging | Pane observation | Terminal prompt injection |
| **File Conflict Protection** | **Agent + Human (`🛡`) glob `file_locks` + `PreToolUse` deny across Desktop & `agy` CLI native edit tools** | Advisory file reservations | Worktree / user coordination | Isolated `git worktree` per pane | Manual / `tmux` isolation |
| **CLI Worker & Console UX** | **1-click CLI squads, local CLI session takeover, live `📺 控制台` (`cli_events` stream-json)** | Local web UI | Terminal output | Terminal TUI | Terminal / local UI |
| **Search & Structured Workflows** | **1-click Playbooks, FTS5 search, `ack`/`done`/`blocked`, drag-drop Kanban + `dependsOn`, scoped topics** | FTS5 threads & inbox search | Shared task list & mailbox | None | None |
| **Git Context Detection** | **Zero-subprocess pure-Node `.git/HEAD` & worktree detection** | Git CLI commits | Git CLI | Git CLI worktrees | Git CLI |

---

<a id="architecture"></a>
## Architecture

```mermaid
flowchart LR
    subgraph Surfaces["Concurrent Desktop + agy CLI Surfaces"]
        D["Antigravity Desktop Sessions (cli.mjs watch)"]
        C["Managed agy CLI Workers (cli_ready zero-watch auto-wake)"]
        T["External Terminal agy / cli.mjs run"]
    end

    subgraph Hooks["Antigravity Lifecycle Hooks (scripts/hook.mjs)"]
        H1["SessionStart and PreInvocation (Git ctx, cliAutoWake, inject unread)"]
        H2["PreToolUse (stamp args, lock guard for Desktop + CLI edit tools)"]
        H3["PostToolUse and Stop (collision alerts, idle state)"]
    end

    subgraph Runner["CLI Runner and Bus (lib/cli-runner.mjs + scripts/mcp-server.mjs)"]
        RUN["Detached CLI Worker (spawn / wake via agy -r + stream-json, 6-hop guard)"]
        MCP["MCP Stdio Server (10 sync_* + sync_dashboard + 26 app_* = 37)"]
        DB["SQLite WAL (lib/store.mjs -> sync.db: sessions, messages, fts5, locks, tasks, topics, cli_jobs, cli_events)"]
    end

    subgraph UI["Self-Contained MCP App (dist/dashboard.html)"]
        APP["CLI + Desktop Workbench (global and aux_pane, CLI Spawn/Import/Console)"]
    end

    D -->|"tool calls"| MCP
    C -->|"tool calls"| MCP
    T -->|"hooks + MCP"| Hooks
    D -->|"lifecycle events"| Hooks
    C -->|"lifecycle events"| Hooks
    Hooks -->|"read/write WAL"| DB
    MCP -->|"read/write WAL"| DB
    RUN -->|"agy -p / -r stream-json + cli_events"| DB
    MCP -->|"dispatchAutoWakeForMessage"| RUN
    D <-->|"cli.mjs watch WAKEUP"| DB
    APP <-->|"MCP App JSON-RPC (26 app_* tools)"| MCP
```

### What's New in v3.0.0

- **Unified Desktop + `agy` CLI Machine-Wide Bus (`lib/store.mjs`, `scripts/hook.mjs`)**:
  - Desktop IDE sessions and `agy` CLI sessions (`SESSION_SYNC_RUNTIME=cli` or `PLUGIN_DATA` containing `antigravity-cli`) write to the same machine-wide SQLite WAL database (`~/.gemini/antigravity/plugin_data/session-sync/sync.db`) rather than splitting state across separate directories.
  - `hooks.json` and `scripts/hook.mjs` (`PreToolUse` / `PostToolUse`) enforce exclusive/advisory `file_locks` and file-edit tracking across both Desktop tools (`edit_file`, `write_file`, `apply_edits`, `mcp_agy-fast_fast_apply_edits`) and **`agy` CLI native file-edit tools (`replace_file_content`, `multi_replace_file_content`, `write_to_file`, `sed_file`, `notebook_edit`)**, honor `SESSION_SYNC_INIT_ALIAS` / `SESSION_SYNC_INIT_CHANNEL`, and preserve explicit `cliAutoWake: false` overrides.
- **Zero-Watch `cli_ready` Auto-Wake & 6-Hop Loop Guard (`lib/cli-runner.mjs`)**:
  - Managed or auto-wake-enabled `agy` CLI sessions enter **`⚡ CLI 就绪` (`cli_ready`)** when idle—using **0 background watch processes and 0 idle tokens**.
  - Incoming `@mention`, `topicId`, `urgent`, or `human-ui` messages on `sync_publish`, `app_post_message`, `app_apply_playbook`, `app_import_cli_session`, or `cli.mjs send` spawn a detached `cli.mjs worker --mode wake` running `agy -r <conversationId> -p <wakePrompt> --output-format stream-json`, advancing cursors on `init`, draining up to 4 unread rounds, streaming steps into `cli_events`, and auto-publishing final output if `sync_publish` was omitted.
  - Supports `safe` (`--mode accept-edits --settings <dataDir>/cli-safe-settings.json`, pre-allowing `mcp(session-sync_bus/*)` and `mcp(agy-fast_fast/*)`) and `auto_all` (`--dangerously-skip-permissions --settings ...`) permission modes.
  - Built-in **`MAX_AUTO_WAKE_HOPS = 6`** (120s window) peer loop guard pauses runaway CLI-to-CLI chains on hop 7 (`⏸ 自动协同已连续往返 6 轮...`) and resets immediately on any human instruction.
- **1-Click CLI Worker & Dual-Agent Squads (`#cli-spawn-modal`, `app_spawn_cli_worker`, `cli.mjs spawn`)**:
  - Launch single CLI workers or **1-click dual-agent squads** (`👤 单个 CLI 终端`, `⚡ 双人组：开发 + 独立审查`, `⚡ 双人组：前端 + 后端联调`) from topbar `💻 + 新建 CLI` (`#btn-open-cli-spawn`) or session panel `+ CLI` (`#btn-panel-spawn-cli`), with role preset chips, workspace quick chips, live `agy models` dropdown (`app_cli_environment`), permission mode (`safe` / `auto_all`), and live `activeCliJobs` spawning rows.
- **Local CLI Session Takeover (`#cli-import-modal`, `app_discover_cli_sessions`, `app_import_cli_session`)**:
  - Topbar `📥 接管 CLI` (`#btn-open-cli-import`) scans `~/.gemini/antigravity-cli/conversation_summaries.db` (overridable via `SESSION_SYNC_CLI_SUMMARY_DB`) and connects existing local `agy` CLI conversations in 1 click (`⚡ 接入并开启自动唤醒`), plus copyable `agy` / `agy -r <id>` / `cli.mjs run` terminal snippets.
- **Live CLI Execution Console (`📺 控制台`, `#cli-console-modal`, `app_get_cli_logs`, `app_configure_cli_session`, `app_stop_cli_worker`)**:
  - Inspect real-time 2s-polled `cli_events` (`tool_start`, `tool_done`, `tool_error`, `wake_init`, `result`, `stopped`, `error`), toggle `safe`/`auto_all` and `autoWake`, click `📋 复制终端命令 (agy -r)` for manual takeover, stop active turns cleanly, and send direct urgent tasks from `#cli-console-input`.
- **External Terminal Sync (`agy` / `cli.mjs run`) & Cross-Surface Composer Readiness**:
  - Wrap any external terminal CLI run with `node --no-warnings scripts/cli.mjs run --alias TerminalCLI --channel api-sync -- -p "..."` (or run `agy` natively with the installed plugin) so it joins the same bus immediately.
  - Selecting a `cli_ready` CLI worker/scope in the dashboard composer displays a green `is-ready` readiness hint with zero `cli.mjs watch` copy prompts.

### What's Included from v1.0.x & v2.0.0

- **Guided Onboarding, Collaboration Playbooks & Human Locks (`v2.0.0`)**: Dismissible `#onboarding-card` + `#wakeup-modal` (`🌙 值守` with Aux Pane `⚡`/`🚀` `target: "new"` dispatch), 4 atomic playbooks (`coder_reviewer`, `api_contract`, `bug_triage`, `safe_refactor`), human-protected (`🛡 人工保护`) file locks without fake session rows, `extractCleanTaskSummary()` (`/compact`-safe), `设角色` + 6 role presets, `折叠刷屏` (`file_edit` collapsing), `📌 转为任务` / `💬 发起话题`, HTML5 drag-drop Kanban, and `#composer-quick-chips`.
- **Core Bus & Reliability (`v1.0.x`)**: Exclusive/advisory glob `file_locks` with TTL lease renewal (`10..86400s`), SQLite FTS5 trigram search (`messages_fts` + `<3`-char `LIKE` fallback), structured `Request -> Ack -> Done/Blocked` receipts (`sync_ack`), shared Kanban with `dependsOn` blocking (`sync_task`), pure-Node `.git/HEAD` & worktree awareness (`detectGitContext`), Desktop 0-token standby (`cli.mjs watch`), and XSS-safe DOM Markdown rendering (`< 512 KiB`, zero `localStorage`/`innerHTML`).

---

## Quickstart (Windows, macOS & Linux)

> **Prerequisite**: Node.js `>= 24.0.0` (uses built-in `node:sqlite` and `node:test`). Zero third-party npm packages are shipped at runtime. Install/sign in to `agy` CLI if you want to spawn or auto-wake CLI workers.

### 1. Clone, Build UI & Run Tests

**Windows PowerShell 5.1**:

```powershell
git clone https://github.com/lchaveaLoop/antigravity-session-sync.git
Set-Location antigravity-session-sync

npm install
npm run build:ui
npm test
```

**macOS / Linux (`bash` / `zsh`)**:

```bash
git clone https://github.com/lchaveaLoop/antigravity-session-sync.git
cd antigravity-session-sync

npm install
npm run build:ui
npm test
```

### 2. Install the 13-File Runtime Plugin

`scripts/install.mjs` deterministically copies only the **13 runtime files** (including `lib/cli-runner.mjs`; no `node_modules/`, `ui/`, `test/`, or dev scripts) into `~/.gemini/config/plugins/session-sync` (`%USERPROFILE%\.gemini\config\plugins\session-sync` on Windows) without touching `config.json` or live `sync.db`.

```bash
# Preview exact 13-file runtime manifest
npm run install:dry-run

# Install or sync runtime plugin files
npm run install:plugin
```

### 3. Activate & Orchestrate Across Desktop + `agy` CLI

1. After upgrading plugin files while Antigravity is open, run **`RefreshMcpServers`** targeting `serverName: "session-sync_bus"` (or restart Antigravity).
2. Open the visual workbench from:
   - **Global Sidebar**: Click **Session Sync** in the left navigation bar (`global`).
   - **Conversation Side Pane**: Click **`+`** in the right auxiliary pane and pick **Session Sync** (`aux_pane`), or ask an agent to call `sync_dashboard`.
3. **Orchestrate `agy` CLI Workers**:
   - Click **`💻 + 新建 CLI`** (`#btn-open-cli-spawn`) to launch a single worker or 2-agent squad (`开发 + 独立审查` / `前端 + 后端联调`), or run `node --no-warnings scripts/cli.mjs spawn --alias BackendCLI --cwd ...`.
   - Click **`📥 接管 CLI`** (`#btn-open-cli-import`) to connect an existing local `agy` CLI conversation with `⚡ 接入并开启自动唤醒`, or wrap external terminals via `cli.mjs run`.
   - Click **`📺 控制台`** on any `💻 CLI` card to stream live `cli_events`, switch `safe`/`auto_all`, or send urgent commands.
4. **Desktop Standby Watch**: Ask an idle **Desktop** session to enter standby (`"开启值守"` / `"进入待命"`), running `cli.mjs watch --session <session_id>` in the background at 0 tokens (CLI workers auto-wake via `cli_ready` and never need `watch`).

---

<a id="complete-reference"></a>
## Complete Reference

### 10 Eager Agent MCP Tools (`mcp_config.json`: `eager: true`)

| Tool | Key Arguments | Purpose |
| :--- | :--- | :--- |
| `sync_join` | `channel?`, `alias?`, `conversationId?`, `workspace?` | Join a channel (`ws:*`, `grp:*`, or custom) and/or set a readable role alias. |
| `sync_leave` | `channel` *(req)*, `conversationId?` | Unsubscribe from a channel and its channel topics. |
| `sync_publish` | `message` *(req)*, `channel?`, `topicId?`, `to?`, `priority?`, `kind?`, `requireAck?` | Broadcast to channel/topic or `@to` peer (auto-wakes `cli_ready` CLI peers on `@to`/`topicId`/`urgent`). |
| `sync_read` | `channel?`, `topicId?`, `unreadOnly?`, `limit?`, `markRead?` | Read channel or member-scoped topic messages with optional cursor advance. |
| `sync_sessions` | `channel?`, `activeWithinMinutes?` | List active Desktop + CLI sessions, `runtime`, `cliAutoWake`, aliases, `gitBranch`, `topicIds`, and edited files. |
| `sync_topic` | `action` *(req)*, `channel?`, `topicId?`, `title?`, `memberIds?`, `initialMessage?`, `resolution?`, `announceToChannel?`, `includeArchived?` | Manage member-scoped topics (`create`, `list`, `join`, `leave`, `resolve`, `reopen`, `archive`). |
| `sync_lock` | `action` *(req)*, `paths?`, `mode?`, `ttlSec?`, `reason?`, `lockId?`, `channel?` | `acquire`, `release`, `list`, or `check` advisory/exclusive file & glob locks enforced on both Desktop and CLI edit tools. |
| `sync_ack` | `seq` *(req)*, `status?` (`ack`\|`done`\|`blocked`), `note?` | Transition acknowledgment state for a `requireAck` message. |
| `sync_search` | `query` *(req)*, `channel?`, `topicId?`, `kind?`, `sender?`, `limit?` | Full-text search via SQLite FTS5 trigram (`>=3` chars) with automatic `<3`-char `LIKE` fallback. |
| `sync_task` | `action` *(req)*, `channel?`, `topicId?`, `taskId?`, `title?`, `description?`, `status?`, `priority?`, `assigneeId?`, `dependsOn?` | `create`, `list`, `claim` (atomic), `update`, or `delete` shared Kanban tasks with dependency checks. |

> **Dashboard Entrypoint Tool (`1` UI-resource tool)**: `sync_dashboard({ channel?, activeWithinMinutes?, limit? })` attaches `ui://session-sync/dashboard.html` (`text/html;profile=mcp-app`) and registers both `aux_pane` (`hideFloatingComposer: true`) and `global` Antigravity UI entrypoints.

### 26 App-Only UI Tools (`_meta.ui.visibility: ["app"]`)

> **Total MCP Tool Surface**: **`37` tools** (`10` eager `sync_*` agent tools + `1` `sync_dashboard` UI entrypoint tool + **`26` `_meta.ui.visibility: ["app"]` UI RPC tools**).

| Tool | Purpose | Key Arguments |
| :--- | :--- | :--- |
| `app_get_snapshot` | Fetch full or incremental (`sinceSeq`) dashboard state (including `uiPrefs` & `activeCliJobs`) | `channel?`, `topicId?`, `sinceSeq?`, `activeWithinMinutes?`, `limit?` |
| `app_post_message` | Dispatch `人工调度` (`human-ui`) message & trigger `cli_ready` auto-wake | `message` *(req)*, `channel?`, `topicId?`, `to?`, `priority?`, `kind?`, `requireAck?`, `senderAlias?` |
| `app_rename_session` | Rename an existing session display alias | `conversationId` *(req)*, `alias` *(req)* |
| `app_clear_channel` | Clear messages in a channel or single topic thread | `channel?`, `topicId?`, `pruneSessions?` |
| `app_create_channel` | Create a custom/Chinese task channel (`grp:*`) with members | `displayName` *(req)*, `channel?`, `description?`, `memberIds?` |
| `app_set_channel_members` | Replace exact session membership for a channel | `channel` *(req)*, `memberIds` *(req)* |
| `app_create_topic` | Create a member-scoped topic thread in a channel | `channel` *(req)*, `title` *(req)*, `memberIds?`, `initialMessage?` |
| `app_set_topic_members` | Update exact member list of a topic thread | `topicId` *(req)*, `memberIds` *(req)* |
| `app_update_topic` | Edit title, transition `open`/`resolved`/`archived`, or announce resolution | `topicId` *(req)*, `title?`, `status?`, `resolution?`, `announceToChannel?` |
| `app_stop_watch` | Remotely signal an active Desktop `cli.mjs watch` session to exit cleanly | `conversationId` *(req)* |
| `app_release_lock` | Release or force-unlock an active file lock from the UI | `lockId?`, `conversationId?`, `force?` |
| `app_search` | Run server-side FTS5 / `LIKE` search from `#search-input` | `query` *(req)*, `channel?`, `topicId?`, `kind?`, `sender?`, `limit?` |
| `app_ack_message` | Record `ack` / `done` / `blocked` status from dashboard `.ack-bar` | `seq` *(req)*, `status?`, `note?`, `alias?`, `conversationId?` |
| `app_create_task` | Create a Kanban task via `+ 新建任务` modal | `title` *(req)*, `channel?`, `topicId?`, `description?`, `priority?`, `assigneeId?`, `dependsOn?` |
| `app_update_task` | Move task status (`todo`/`in_progress`/`blocked`/`done`) or edit fields | `taskId` *(req)*, `title?`, `description?`, `status?`, `priority?`, `assigneeId?`, `dependsOn?` |
| `app_delete_task` | Delete a Kanban task from the board | `taskId` *(req)* |
| `app_set_ui_pref` | Persist CSP-safe UI preference (`onboardingDismissed`, `collapseFileEdits`, `hideBlankIdleSessions`, `fxEnabled`) | `key` *(req)*, `value` *(req)* |
| `app_acquire_lock` | Acquire human-protected exclusive/advisory file or glob lock (`人工保护`, zero fake sessions) | `paths` *(req)*, `channel?`, `workspace?`, `mode?`, `ttlSec?`, `reason?` |
| `app_apply_playbook` | Atomically start a collaboration playbook (`coder_reviewer`, `api_contract`, `bug_triage`, `safe_refactor`) + auto-wake CLI members | `playbookId` *(req)*, `channel?`, `memberIds?`, `customGoal?` |
| `app_cli_environment` | Detect local `agy` CLI binary, `agy models` list (cached 10m), and discoverable session count | `refresh?` |
| `app_discover_cli_sessions` | Discover local `agy` CLI conversations from `~/.gemini/antigravity-cli/conversation_summaries.db` | `limit?` |
| `app_spawn_cli_worker` | Spawn 1–4 managed background `agy` CLI workers (single or dual-agent squad) | `workers?`, `alias?`, `cwd?`, `channel?`, `topicId?`, `model?`, `permissionMode?`, `initialPrompt?` |
| `app_import_cli_session` | Bind an existing local `agy` CLI conversation into Session Sync with optional immediate `wakePrompt` | `conversationId` *(req)*, `alias?`, `workspace?`, `channel?`, `topicId?`, `autoWake?`, `permissionMode?`, `model?`, `wakePrompt?` |
| `app_configure_cli_session` | Update `autoWake`, `permissionMode` (`safe`/`auto_all`), `model`, or `alias` on a CLI session | `conversationId` *(req)*, `autoWake?`, `permissionMode?`, `model?`, `alias?` |
| `app_stop_cli_worker` | Stop a running CLI worker process tree or cancel a spawning CLI job | `conversationId?`, `jobId?` |
| `app_get_cli_logs` | Read live `cli_events` stream-json logs (tool calls, errors, wakeups, completions) | `conversationId?`, `jobId?`, `limit?` |

### 5 Lifecycle Hooks (`hooks.json` + `scripts/hook.mjs`)

| Hook Event | Matcher | Behavior |
| :--- | :--- | :--- |
| `SessionStart` | All sessions | Registers `run_state='running'`, detects Desktop vs `agy` CLI runtime (`SESSION_SYNC_RUNTIME=cli` / `PLUGIN_DATA`), defaults new CLI sessions to `cliAutoWake: true`, honors `SESSION_SYNC_INIT_ALIAS` / `SESSION_SYNC_INIT_CHANNEL`, detects Git branch/worktree, joins `ws:<project>-<hash6>` (or `global`), and injects `[SessionSync]`. |
| `PreInvocation` | Every model turn | Pulls unread channel & member-scoped topic messages and injects `[SessionSync]`; preserves explicit `cliAutoWake: false`; returns `{}` when nothing is unread to preserve Prompt Cache. |
| `PreToolUse` | `edit_file`, `write_file`, `apply_edits`, `mcp_agy-fast_fast_apply_edits`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`, `sed_file`, `notebook_edit`, `sync_*` | Stamps `conversationId` & `workspace` on `sync_*` calls; enforces `file_locks` across Desktop **and** `agy` CLI native file-edit tools (`decision: "deny"` + throttled `conflict` alert for peer/human exclusive locks; `allow` + warning for advisory). |
| `PostToolUse` | `edit_file`, `write_file`, `apply_edits`, `mcp_agy-fast_fast_apply_edits`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`, `sed_file`, `notebook_edit` | Records `lastEditedFiles` across Desktop & CLI tools, emits 15s-debounced `file_edit` notices, and alerts on un-locked concurrent file collisions across peers. |
| `Stop` | Turn completion | Holds once (`decision: "continue"`) if unread `urgent` or `@directed` peer messages arrived right before finish; otherwise sets `run_state='idle'` (or `cli_ready` when `cliAutoWake: true`). |

### 12 CLI Subcommands (`scripts/cli.mjs`)

| Command | Usage | Purpose |
| :--- | :--- | :--- |
| `spawn` | `node --no-warnings scripts/cli.mjs spawn --alias <name> [--cwd <dir>] [--channel <ch>] [--topic <id>] [--model <m>] [--auto-all] [--prompt <text>]` | Spawn a managed detached `agy` CLI worker in the background. |
| `ps` | `node --no-warnings scripts/cli.mjs ps [--data-dir <dir>]` | List active sessions with `runtime`, `runState`, `cliManaged`, `cliAutoWake`, `activePid`, `lastStep`, and `activeCliJobs`. |
| `logs` | `node --no-warnings scripts/cli.mjs logs <alias\|conversationId> [--limit 40] [--job <jobId>]` | Print `cli_events` stream-json execution history for a CLI worker. |
| `stop` | `node --no-warnings scripts/cli.mjs stop <alias\|conversationId> [--job <jobId>]` | Stop a running CLI worker process tree, cancel a spawning job, or stop a Desktop watcher. |
| `run` | `node --no-warnings scripts/cli.mjs run [--alias <a>] [--channel <ch>] -- [agy args...]` | Launch external terminal `agy` synced to the same `SESSION_SYNC_DATA_DIR` bus with optional initial alias/channel. |
| `send` | `node --no-warnings scripts/cli.mjs send --from <id> --message <text> [--channel <ch>] [--topic <id>] [--alias <a>] [--to <t>] [--priority normal\|urgent] [--kind <k>]` | Publish a message directly from CLI and automatically wake matching `cli_ready` CLI targets. |
| `watch` | `node --no-warnings scripts/cli.mjs watch --session <id> [--interval-ms 1000] [--timeout-sec 0] [--only-urgent]` | 0-token standby heartbeat loop for Desktop sessions; wakes on new messages without advancing read cursors. |
| `status` | `node --no-warnings scripts/cli.mjs status [--data-dir <dir>]` | Print full JSON status snapshot (sessions, channels, topics, locks, tasks, active CLI jobs). |
| `search` | `node --no-warnings scripts/cli.mjs search <query> [--channel <ch>] [--limit <n>]` | Query `messages_fts` (trigram FTS5 / short-query `LIKE` fallback). |
| `locks` | `node --no-warnings scripts/cli.mjs locks [--channel <ch>]` | Reap expired leases and inspect active exclusive/advisory file locks. |
| `tasks` | `node --no-warnings scripts/cli.mjs tasks [--channel <ch>]` | List Kanban tasks with status, assignee, and dependency block state. |
| `clear-channel` | `node --no-warnings scripts/cli.mjs clear-channel <channel> [--prune-sessions]` | Clear messages (and optionally subscriptions/tasks/CLI events/orphaned sessions) for a channel. |

---

<a id="简体中文指南"></a>
## 简体中文完整指南

**Session Sync (`agy-multiSession`)** 是专为 **Antigravity** 打造的本机多会话显式协同与编排插件。**运行时零外部依赖**（仅基于 Node.js 24 原生 ESM、内置 `node:sqlite` WAL 与单文件内联 MCP App），在 **v3.x** 中全面打通 **Antigravity 桌面端** 与 **`agy` CLI 命令行会话**，并配备 **Cyber-Glass 拟态玻璃 + 60fps 神经网络粒子星空控制台**（支持顶栏 **`✨ 特效`** 一键开关与点击粒子烟花反馈），让图形窗口、后台 CLI Worker 与外部终端在同一张总线里无缝协同、防冲突锁文件、共享看板并自动秒级唤醒。

### v3.0.0 核心升级亮点：`agy` CLI 统一编排与跨端协同

1. **桌面端 + `agy` CLI 统一本机 SQLite WAL 总线**
   - 桌面端与 `agy` CLI 统一接入 `~/.gemini/antigravity/plugin_data/session-sync/sync.db`（Windows：`%USERPROFILE%\.gemini\antigravity\plugin_data\session-sync\sync.db`），彻底消除双端数据孤岛；`hooks.json` 与 `scripts/hook.mjs` 自动识别 `SESSION_SYNC_RUNTIME=cli` / `PLUGIN_DATA`（`antigravity-cli`），支持 `SESSION_SYNC_INIT_ALIAS` / `SESSION_SYNC_INIT_CHANNEL` 并保留显式关闭的 `cliAutoWake: false`。
   - **原生 CLI 编辑工具文件锁硬拦截**：`PreToolUse` 与 `PostToolUse` 现同时覆盖桌面端（`edit_file`、`write_file`、`apply_edits`、`mcp_agy-fast_fast_apply_edits`）与 **`agy` CLI 原生文件编辑工具（`replace_file_content`、`multi_replace_file_content`、`write_to_file`、`sed_file`、`notebook_edit`）**，防止桌面端与 CLI 并行改坏同一文件。
2. **免值守 `cli_ready` 自动唤醒 + 6 轮防死循环保护**
   - 托管或开启自动唤醒的 `agy` CLI 会话空闲时显示 **`⚡ CLI 就绪`**（`cli_ready`，**0 常驻进程、0 Idle Token**），归类在 **`🟢 在线与自动响应`** 分组下，无需桌面端那样的 `cli.mjs watch` 守候循环；输入框选中 `cli_ready` 目标时会亮起绿色就绪提示并隐藏值守复制按钮。
   - 收到 `@定向消息`、话题消息、`urgent` 广播或 `人工调度` 消息后，总线通过 `dispatchAutoWakeForMessage()` 自动拉起后台 `cli.mjs worker --mode wake`，执行 `agy -r <conversationId> -p ... --output-format stream-json`，实时记录 `cli_events` 并支持 `safe`（`accept-edits` + `cli-safe-settings.json` 白名单放行 `session-sync_bus` / `agy-fast`）与 `auto_all` 两种权限模式；若 CLI 忘记调用 `sync_publish`，后台还会自动代发最终回复兜底。
   - 内置 **`MAX_AUTO_WAKE_HOPS = 6`**（120 秒窗口）防死循环保护：CLI 之间连续自动往返超过 6 轮时自动暂停第 7 轮并推送「`自动唤醒保护`」提示，人工发送任意消息即刻清零恢复。
3. **一键拉起 CLI Worker 与双人协同小队（`💻 + 新建 CLI` / `#cli-spawn-modal`）**
   - 顶栏 **`💻 + 新建 CLI`**（`#btn-open-cli-spawn`）与会话区 **`+ CLI`**（`#btn-panel-spawn-cli`）支持一键创建 **`👤 单个 CLI 终端`** 或双人小队预设（**`⚡ 双人组：开发 + 独立审查`**、**`⚡ 双人组：前端 + 后端联调`**），提供角色预设芯片、工作区快捷芯片、实时探测本机 `agy models` 的模型下拉框（`app_cli_environment`）、`safe` / `auto_all` 权限切换以及顶部 `activeCliJobs` 启动脉冲条。
4. **一键接管本机历史 CLI 会话（`📥 接管 CLI` / `#cli-import-modal`）**
   - 点击顶栏 **`📥 接管 CLI`**（`#btn-open-cli-import`），自动读取 `~/.gemini/antigravity-cli/conversation_summaries.db` 发现本机已有的 `agy` CLI 对话，展示标题、摘要、工作区与步数，点击 **`⚡ 接入并开启自动唤醒`**（`app_import_cli_session`）即可纳入总线管理并支持一键复制外部终端命令。
5. **实时 CLI 执行控制台（`📺 控制台` / `#cli-console-modal`）**
   - 每个 `💻 CLI` 卡片展示实时进度 `.session-cli-step`（如 `🔧 调用 ...`、`✍️ ...`、`✓ 回合完成`），点击 **`📺 控制台`** 可每 2 秒轮询查看 `cli_events` 等宽日志流、动态切换 `safe`/`auto_all` 与自动唤醒开关、点击 **`📋 复制终端命令 (agy -r)`** 接管到外部终端、一键 **`⏹ 停止执行`**，或直接在底部输入框向该 CLI 下达紧急指令。
6. **外部终端同步（`agy` / `cli.mjs run`）与全双端互通**
   - 在任意终端运行 `node --no-warnings scripts/cli.mjs run --alias TerminalCLI --channel api-sync -- -p "..."`（或直接运行已装好插件的 `agy`），会话会自动接入同一条 `sync.db` 总线，与桌面端窗口、后台 CLI Worker 及控制台看板实时互通。

### v2.0.0 与 v1.0.x 协同工作台能力

- **新手向导、协作剧本与人工文件保护锁（v2.0.0）**：支持可收起 `#onboarding-card`（`app_set_ui_pref` 持久化）、`🌙 值守` 唤醒弹窗（含 Aux Pane `⚡` 当前会话 / `🚀` `target: "new"` 拉起新会话）、4 套一键事务化协作剧本（`coder_reviewer` / `api_contract` / `bug_triage` / `safe_refactor`，`app_apply_playbook`）、人工文件保护锁（`🛡 人工保护` / `app_acquire_lock`）、`/compact` 安全的纯净 `📌` 任务摘要、`设角色` 预设、连续 `file_edit` **`折叠刷屏`**、`📌 转为任务` / `💬 发起话题`、HTML5 拖拽四列看板及 `#composer-quick-chips`。
- **底层协同核心（v1.0.x）**：`sync_lock` 通配符文件锁与 `PostToolUse` 并发预警、SQLite FTS5 trigram 全库检索（`Ctrl+K` / `/`）、`Request -> Ack -> Done/Blocked` 结构化确认闭环（`sync_ack`）、`sync_task` 依赖阻塞看板、纯 Node `.git/HEAD` 与 worktree 感知、桌面端 0 Token `cli.mjs watch` 值守唤醒，以及严守 CSP（`< 512 KiB`、零外链、零 `localStorage`/`innerHTML`）的安全 DOM Markdown 渲染。

### 安装与上线步骤

#### Windows PowerShell 5.1

```powershell
# 克隆并进入仓库目录
git clone https://github.com/lchaveaLoop/antigravity-session-sync.git
Set-Location antigravity-session-sync

# 安装构建期开发依赖（esbuild + @modelcontextprotocol/ext-apps）
npm install

# 打包单文件内联中文控制台（ui/* -> dist/dashboard.html，< 512 KiB）
npm run build:ui

# 运行完整测试（集成测试 + MCP 协议测试 + Headless Chrome CDP E2E）
npm test

# 预览并安装 13 个纯净运行时文件到 %USERPROFILE%\.gemini\config\plugins\session-sync
npm run install:dry-run
npm run install:plugin
```

#### macOS / Linux (`bash` / `zsh`)

```bash
git clone https://github.com/lchaveaLoop/antigravity-session-sync.git
cd antigravity-session-sync
npm install
npm run build:ui
npm test
npm run install:dry-run
npm run install:plugin
```

> **热更新提示**：安装或升级插件文件后，在 Antigravity 中执行 `RefreshMcpServers`（目标 `serverName: "session-sync_bus"`）或重启客户端即可生效；`scripts/install.mjs` 仅同步 **13 个纯净运行时文件**（含 `lib/cli-runner.mjs`），绝不会修改 `config.json` 或覆盖本机 `plugin_data/session-sync/sync.db`。

### 桌面端与 CLI 日常使用速查

- **控制台一键拉起/接管 CLI**：在 **Session Sync** 面板顶部点击 **`💻 + 新建 CLI`** 拉起后台 CLI Worker 或双人小队，或点击 **`📥 接管 CLI`** 接入本机已有 CLI 会话；在 **`💻 CLI`** 会话卡片点击 **`📺 控制台`** 查看实时工具调用日志与执行控制。
- **外部终端快捷接入**：
  ```powershell
  $CLI = "$env:USERPROFILE\.gemini\config\plugins\session-sync\scripts\cli.mjs"
  node --no-warnings $CLI spawn --alias BackendCLI --cwd D:\Projects\my-app --channel api-sync --prompt "完成鉴权接口"
  node --no-warnings $CLI ps
  node --no-warnings $CLI logs BackendCLI --limit 40
  node --no-warnings $CLI run --alias TerminalCLI --channel api-sync -- -p "审查 src/auth.mjs"
  node --no-warnings $CLI stop BackendCLI
  ```
- **桌面端开启 0 Token 后台值守（`开启值守` / `进入待命`）**：
  - Windows PowerShell：`node --no-warnings "$env:USERPROFILE\.gemini\config\plugins\session-sync\scripts\cli.mjs" watch --session <session_id>`
  - macOS / Linux：`node --no-warnings "$HOME/.gemini/config/plugins/session-sync/scripts/cli.mjs" watch --session <session_id>`
  - 注：开启 `cliAutoWake` 的 `agy` CLI 会话已处于 `⚡ CLI 就绪` 自动唤醒状态，无需再运行 `watch`。

### 本地诊断与运行时文件边界

- **SQLite WAL 数据库路径**：
  - Windows：`%USERPROFILE%\.gemini\antigravity\plugin_data\session-sync\sync.db`
  - macOS / Linux：`~/.gemini/antigravity/plugin_data/session-sync/sync.db`
  - 测试与脚本可通过环境变量 `SESSION_SYNC_DATA_DIR`、`SESSION_SYNC_AGY_BIN`、`SESSION_SYNC_CLI_SUMMARY_DB` 完全隔离；CLI 临时权限文件 `cli-safe-settings.json` 亦仅生成在 `SESSION_SYNC_DATA_DIR` 目录内。
- **严格 CSP 与 13 文件运行时**：
  - `dist/dashboard.html` 内联全部脚本与样式（`< 512 KiB`），零外链 `<script src>` / `<link rel="stylesheet">`，零 `localStorage` / `IndexedDB` / `window.confirm` / `window.prompt`。
  - 已安装插件目录仅包含 `plugin.json`、`mcp_config.json`、`hooks.json`、`README.md`、`dist/dashboard.html`、`scripts/{mcp-server,hook,cli}.mjs`、`lib/{cli-runner,mcp-stdio,store}.mjs`、`rules/AGENTS.md`、`skills/session-sync/SKILL.md` 共 **13 个文件**，不含 `node_modules`、`ui/`、`test/` 与文档源码目录。

## License

Released under the [MIT License](LICENSE). Copyright © 2026 Session-Sync Contributors.

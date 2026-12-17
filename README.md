# Session Sync (`agy-multiSession`)

> **Local multi-session collaboration, file-lock conflict enforcement, FTS5 search, structured acknowledgments, and a shared Kanban board for concurrent Antigravity conversations — powered by Node.js 24 built-in `node:sqlite` WAL with zero runtime dependencies.**

[![CI](https://github.com/lchaveaLoop/antigravity-session-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/lchaveaLoop/antigravity-session-sync/actions/workflows/ci.yml)
[![Node 24 SQLite WAL](https://img.shields.io/badge/Node-%3E%3D24%20SQLite%20WAL-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-2563eb)](#architecture)
[![MCP Apps UI](https://img.shields.io/badge/MCP%20Apps-Self--Contained%20UI-7c3aed)](#visual-showcase)
[![License: MIT](https://img.shields.io/badge/License-MIT-eab308.svg)](LICENSE)

[English Guide](#english-guide) · [Visual Showcase](#visual-showcase) · [Architecture](#architecture) · [Tool & CLI Reference](#complete-reference) · [简体中文完整指南](#简体中文指南)

---

<a id="english-guide"></a>
## Overview

**Session Sync** connects independent, concurrently running Antigravity conversations on the same machine through a deterministic local SQLite WAL message bus (`sync.db`), 5 Antigravity lifecycle hooks, **10 eager MCP agent tools**, **16 app-only UI RPC tools**, a **0-token standby watcher (`cli.mjs watch`)**, and an embedded single-file Chinese MCP App console (`dist/dashboard.html`). Workspace sessions auto-join isolated channels (`ws:<project>-<hash6>`), enforce advisory or blocking glob file locks before edits via `PreToolUse`, search history with SQLite FTS5 trigram indexing, track `Request -> Ack -> Done/Blocked` confirmations, and coordinate shared Kanban tasks with dependency blocking.

<a id="visual-showcase"></a>
## Visual Showcase

| Global Full-Screen Console (`1280×800`, `global` sidebar) | Side-Pane Collaboration View (`390×760`, `aux_pane`) |
| :---: | :---: |
| ![Session Sync v1.0 Global Console](docs/assets/global-v1.png) | ![Session Sync v1.0 Side Pane](docs/assets/aux-v1.png) |
| *Sessions with `⎇` Git branch/worktree badges, FTS5 search, Kanban task columns, file locks, delivery receipts & safe Markdown.* | *Compact responsive layout inside the conversation right pane (`hideFloatingComposer: true`) with zero horizontal overflow.* |

---

## Why Session Sync v1.0?

| Capability | **Session Sync v1.0** | **MCP Agent Mail** | **Claude Code Agent Teams** | **Claude Squad** | **amux** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Runtime & Dependencies** | **Node.js 24 ESM + built-in `node:sqlite` WAL (0 runtime deps)** | Python / FastMCP + SQLite + Git archive | Built into Claude Code CLI runtime | Go + `tmux` + `git worktree` | Shell / `tmux` session multiplexer |
| **IDE / Host Integration** | **Native Antigravity Hooks (`SessionStart`..`Stop`) + Dual MCP App** | Generic MCP client polling | Claude Code native sub-sessions | Terminal `tmux` panes | Terminal `tmux` panes |
| **File Conflict Protection** | **Advisory & Blocking glob `file_locks` + `PreToolUse` deny + `PostToolUse` alert** | Advisory file reservations | Worktree / user coordination | Isolated `git worktree` per pane | Manual / `tmux` isolation |
| **Message Injection & Idle Cost** | **`PreInvocation` auto-inject + 0-token `cli.mjs watch` wakeup** | Tool-call inbox polling | Built-in teammate messaging | Pane observation | Terminal prompt injection |
| **Search & Structured Workflows** | **FTS5 trigram search, `ack`/`done`/`blocked`, Kanban `tasks` + `dependsOn`, member-scoped topics** | FTS5 threads & inbox search | Shared task list & mailbox | None | None |
| **Interactive Console** | **Single-file CSP-safe MCP App (`global` + `aux_pane`, <512 KiB)** | Local web UI | Terminal output | Terminal TUI | Terminal / local UI |
| **Git Context Detection** | **Zero-subprocess pure-Node `.git/HEAD` & worktree detection** | Git CLI commits | Git CLI | Git CLI worktrees | Git CLI |

---

<a id="architecture"></a>
## Architecture

```mermaid
flowchart LR
    subgraph Sessions["Concurrent Antigravity Sessions"]
        S1["Session A (backend)"]
        S2["Session B (frontend)"]
        W["Zero-Token Standby (cli.mjs watch)"]
    end

    subgraph Hooks["Antigravity Lifecycle Hooks (scripts/hook.mjs)"]
        H1["SessionStart and PreInvocation (Git ctx, inject unread)"]
        H2["PreToolUse (stamp args, enforce exclusive file_locks)"]
        H3["PostToolUse and Stop (collision alerts, idle state)"]
    end

    subgraph Bus["MCP Bus and Storage"]
        MCP["MCP Stdio Server (scripts/mcp-server.mjs)"]
        DB["SQLite WAL (lib/store.mjs -> sync.db)"]
        TABLES["Tables: sessions, messages, messages_fts, file_locks, message_acks, tasks, topics"]
    end

    subgraph UI["Self-Contained MCP App (dist/dashboard.html)"]
        APP["Session Sync Console (global and aux_pane)"]
    end

    S1 -->|"tool calls"| MCP
    S2 -->|"lifecycle events"| Hooks
    Hooks -->|"read/write WAL"| DB
    MCP -->|"10 sync_* + 16 app_* + sync_dashboard"| DB
    DB --- TABLES
    W -->|"heartbeat watching / WAKEUP exit"| DB
    W -->|"exits with WAKEUP payload"| S2
    APP <-->|"MCP App JSON-RPC (app_* tools)"| MCP
```

### What's New in v1.0.0

- **Advisory & Blocking File Locks (`sync_lock`, `PreToolUse`, `PostToolUse`)**: Reserve exact files or globs (`src/auth/**`, `lib/*.mjs`) in `exclusive` or `advisory` mode with TTL lease renewal (`10..86400s`). `PreToolUse` denies conflicting `edit_file` / `write_file` / `apply_edits` / `mcp_agy-fast_fast_apply_edits` calls by peers and emits throttled `kind: "conflict"` alerts; `PostToolUse` warns when un-locked sessions touch the same file concurrently.
- **SQLite FTS5 Trigram Search (`sync_search`, `app_search`, `cli.mjs search`)**: `messages_fts` (`tokenize='trigram'`) stays synced via SQLite triggers with idempotent backfill on pre-v1.0 databases and automatic `<3`-character `LIKE` fallback.
- **Structured Acknowledgments (`Request -> Ack -> Done/Blocked`)**: Tag messages with `requireAck: true`; peers transition receipts through `ack`, `done`, or `blocked` via `sync_ack` or dashboard `.ack-bar` buttons.
- **Shared Kanban Task Board (`sync_task`, `app_*_task`, `cli.mjs tasks`)**: Create, atomically `claim`, update, and track tasks across `todo`, `in_progress`, `blocked`, and `done` with `dependsOn` prerequisite blocking.
- **Pure-Node Git Branch & Worktree Awareness**: `detectGitContext()` reads `.git/HEAD` and worktree `gitdir:` pointers with `node:fs` only (zero spawned `git` processes) and surfaces `⎇ <branch>` badges on sessions.
- **Safe Rich Markdown & Shortcuts**: Pure-DOM `renderMessageBodyDom()` renders fenced code blocks with one-click copy, inline code, bold text, bullet lists, and `@alias` highlights without `innerHTML`, plus `Ctrl+K` / `/` search focus and `Escape` modal close.

---

## Quickstart (Windows, macOS & Linux)

> **Prerequisite**: Node.js `>= 24.0.0` (uses built-in `node:sqlite` and `node:test`). Zero third-party npm packages are shipped at runtime.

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

### 2. Install the 12-File Runtime Plugin

`scripts/install.mjs` deterministically copies only the **12 runtime files** (no `node_modules/`, `ui/`, `test/`, or dev scripts) into `~/.gemini/config/plugins/session-sync` (`%USERPROFILE%\.gemini\config\plugins\session-sync` on Windows) without touching `config.json` or live `sync.db`.

```bash
# Preview exact 12-file runtime manifest
npm run install:dry-run

# Install or sync runtime plugin files
npm run install:plugin
```

### 3. Activate in Antigravity

1. If Antigravity is already open after upgrading plugin files, run **`RefreshMcpServers`** targeting `serverName: "session-sync_bus"` (or restart Antigravity).
2. Reference **`/session-sync`** in any session (or rely on always-on `rules/AGENTS.md`) to coordinate via `sync_join`, `sync_lock`, `sync_publish`, `sync_ack`, `sync_search`, and `sync_task`.
3. Open the visual console from:
   - **Global Sidebar**: Click **Session Sync** in the left navigation bar (`global`).
   - **Conversation Side Pane**: Click **`+`** in the right auxiliary pane and pick **Session Sync** (`aux_pane`), or ask the agent to call `sync_dashboard`.
4. **Zero-Token Standby**: Ask an idle session to enter standby (`"开启值守"` / `"进入待命"`), launching `cli.mjs watch --session <session_id>` as a background task so it sleeps at 0 tokens until woken by `[SessionSync Watch] WAKEUP`.

---

<a id="complete-reference"></a>
## Complete Reference

### 10 Eager Agent MCP Tools (`mcp_config.json`: `eager: true`)

| Tool | Key Arguments | Purpose |
| :--- | :--- | :--- |
| `sync_join` | `channel?`, `alias?`, `conversationId?`, `workspace?` | Join a channel (`ws:*`, `grp:*`, or custom) and/or set a readable role alias. |
| `sync_leave` | `channel` *(req)*, `conversationId?` | Unsubscribe from a channel and its channel topics. |
| `sync_publish` | `message` *(req)*, `channel?`, `topicId?`, `to?`, `priority?`, `kind?`, `requireAck?` | Broadcast to channel, reply inside a topic thread, `@to` target a peer, or require ack (`normal`/`urgent`). |
| `sync_read` | `channel?`, `topicId?`, `unreadOnly?`, `limit?`, `markRead?` | Read channel or member-scoped topic messages with optional cursor advance. |
| `sync_sessions` | `channel?`, `activeWithinMinutes?` | List active sessions, aliases, `runState`, `gitBranch`, `gitWorktree`, `topicIds`, and edited files. |
| `sync_topic` | `action` *(req)*, `channel?`, `topicId?`, `title?`, `memberIds?`, `initialMessage?`, `resolution?`, `announceToChannel?`, `includeArchived?` | Manage Feishu-style member-scoped topics (`create`, `list`, `join`, `leave`, `resolve`, `reopen`, `archive`). |
| `sync_lock` | `action` *(req)*, `paths?`, `mode?`, `ttlSec?`, `reason?`, `lockId?`, `channel?` | `acquire`, `release`, `list`, or `check` advisory/exclusive file & glob locks (`src/**`, `lib/*.mjs`). |
| `sync_ack` | `seq` *(req)*, `status?` (`ack`\|`done`\|`blocked`), `note?` | Transition acknowledgment state for a `requireAck` message. |
| `sync_search` | `query` *(req)*, `channel?`, `topicId?`, `kind?`, `sender?`, `limit?` | Full-text search via SQLite FTS5 trigram (`>=3` chars) with automatic `<3`-char `LIKE` fallback. |
| `sync_task` | `action` *(req)*, `channel?`, `topicId?`, `taskId?`, `title?`, `description?`, `status?`, `priority?`, `assigneeId?`, `dependsOn?` | `create`, `list`, `claim` (atomic), `update`, or `delete` shared Kanban tasks with dependency checks. |

> **Dashboard Entrypoint Tool (`1` UI-resource tool)**: `sync_dashboard({ channel?, activeWithinMinutes?, limit? })` attaches `ui://session-sync/dashboard.html` (`text/html;profile=mcp-app`) and registers both `aux_pane` (`hideFloatingComposer: true`) and `global` Antigravity UI entrypoints.

### 16 App-Only UI Tools (`_meta.ui.visibility: ["app"]`)

| Tool | Purpose | Key Arguments |
| :--- | :--- | :--- |
| `app_get_snapshot` | Fetch full or incremental (`sinceSeq`) dashboard state | `channel?`, `topicId?`, `sinceSeq?`, `activeWithinMinutes?`, `limit?` |
| `app_post_message` | Dispatch `人工调度` (`human-ui`) message without creating a fake session | `message` *(req)*, `channel?`, `topicId?`, `to?`, `priority?`, `kind?`, `requireAck?`, `senderAlias?` |
| `app_rename_session` | Rename an existing session display alias | `conversationId` *(req)*, `alias` *(req)* |
| `app_clear_channel` | Clear messages in a channel or single topic thread | `channel?`, `topicId?`, `pruneSessions?` |
| `app_create_channel` | Create a custom/Chinese task channel (`grp:*`) with members | `displayName` *(req)*, `channel?`, `description?`, `memberIds?` |
| `app_set_channel_members` | Replace exact session membership for a channel | `channel` *(req)*, `memberIds` *(req)* |
| `app_create_topic` | Create a member-scoped topic thread in a channel | `channel` *(req)*, `title` *(req)*, `memberIds?`, `initialMessage?` |
| `app_set_topic_members` | Update exact member list of a topic thread | `topicId` *(req)*, `memberIds` *(req)* |
| `app_update_topic` | Edit title, transition `open`/`resolved`/`archived`, or announce resolution | `topicId` *(req)*, `title?`, `status?`, `resolution?`, `announceToChannel?` |
| `app_stop_watch` | Remotely signal an active `cli.mjs watch` session to exit cleanly | `conversationId` *(req)* |
| `app_release_lock` | Release or force-unlock an active file lock from the UI | `lockId?`, `conversationId?`, `force?` |
| `app_search` | Run server-side FTS5 / `LIKE` search from `#search-input` | `query` *(req)*, `channel?`, `topicId?`, `kind?`, `sender?`, `limit?` |
| `app_ack_message` | Record `ack` / `done` / `blocked` status from dashboard `.ack-bar` | `seq` *(req)*, `status?`, `note?`, `alias?`, `conversationId?` |
| `app_create_task` | Create a Kanban task via `+ 新建任务` modal | `title` *(req)*, `channel?`, `topicId?`, `description?`, `priority?`, `assigneeId?`, `dependsOn?` |
| `app_update_task` | Move task status (`todo`/`in_progress`/`blocked`/`done`) or edit fields | `taskId` *(req)*, `title?`, `description?`, `status?`, `priority?`, `assigneeId?`, `dependsOn?` |
| `app_delete_task` | Delete a Kanban task from the board | `taskId` *(req)* |

### 5 Lifecycle Hooks (`hooks.json` + `scripts/hook.mjs`)

| Hook Event | Matcher | Behavior |
| :--- | :--- | :--- |
| `SessionStart` | All sessions | Registers `run_state='running'`, detects Git branch/worktree, joins `ws:<project>-<hash6>` (or `global`), injects `[SessionSync]` banner, peers, open topics & recent messages. |
| `PreInvocation` | Every model turn | Pulls unread channel & member-scoped topic messages and injects `[SessionSync]`; returns `{}` when nothing is unread to preserve Prompt Cache. |
| `PreToolUse` | `edit_file`, `write_file`, `apply_edits`, `mcp_agy-fast_fast_apply_edits`, `sync_*` | Stamps `conversationId` & `workspace` on `sync_*` calls; enforces `file_locks` on file edits (`decision: "deny"` + throttled `conflict` alert for peer exclusive locks; `allow` + warning for advisory). |
| `PostToolUse` | `edit_file`, `write_file`, `apply_edits`, `mcp_agy-fast_fast_apply_edits` | Records `lastEditedFiles`, emits 15s-debounced `file_edit` notices, and alerts on un-locked concurrent file collisions across peers. |
| `Stop` | Turn completion | Holds once (`decision: "continue"`) if unread `urgent` or `@directed` peer messages arrived right before finish; otherwise sets `run_state='idle'`. |

### 7 CLI Subcommands (`scripts/cli.mjs`)

| Command | Usage | Purpose |
| :--- | :--- | :--- |
| `status` | `node --no-warnings scripts/cli.mjs status [--data-dir <dir>]` | Print full JSON status snapshot (sessions, channels, topics, locks, tasks). |
| `send` | `node --no-warnings scripts/cli.mjs send --from <id> --message <text> [--channel <ch>] [--topic <id>] [--alias <a>] [--to <t>] [--priority normal\|urgent] [--kind <k>]` | Publish a message or topic reply directly from CLI. |
| `watch` | `node --no-warnings scripts/cli.mjs watch --session <id> [--interval-ms 1000] [--timeout-sec 0] [--only-urgent]` | 0-token standby heartbeat loop; wakes on new messages without advancing read cursors. |
| `search` | `node --no-warnings scripts/cli.mjs search <query> [--channel <ch>] [--limit <n>]` | Query `messages_fts` (trigram FTS5 / short-query `LIKE` fallback). |
| `locks` | `node --no-warnings scripts/cli.mjs locks [--channel <ch>]` | Reap expired leases and inspect active exclusive/advisory file locks. |
| `tasks` | `node --no-warnings scripts/cli.mjs tasks [--channel <ch>]` | List Kanban tasks with status, assignee, and dependency block state. |
| `clear-channel` | `node --no-warnings scripts/cli.mjs clear-channel <channel> [--prune-sessions]` | Clear messages (and optionally subscriptions/tasks/orphaned sessions) for a channel. |

---

<a id="简体中文指南"></a>
## 简体中文完整指南

**Session Sync (`agy-multiSession`)** 是专为 **Antigravity** 打造的本机多会话显式协同插件。**运行时零外部依赖**（仅基于 Node.js 24 原生 ESM、内置 `node:sqlite` WAL 与单文件内联 MCP App），让同一台机器上并发运行的多个会话像一支配合默契的研发团队一样实时同步上下文、隔离话题讨论、锁定在编辑的文件、追踪消息确认闭环并协同推进任务看板。

### v1.0.0 核心特性一览

1. **文件锁防冲突保护（`sync_lock` + `PreToolUse` 硬拦截 / `PostToolUse` 冲突预警）**
   - 支持精确路径与通配符 Glob（如 `src/auth/**`、`lib/*.mjs`），区分 **`exclusive`（独占拦截）** 与 **`advisory`（建议预警）** 两种模式，支持同持有者续租与 TTL 自动过期清理。
   - 当其他会话持有某文件的独占锁时，`PreToolUse` Hook 会直接拦截 `edit_file` / `write_file` / `apply_edits` / `mcp_agy-fast_fast_apply_edits` 并返回 `decision: "deny"`，同时向总线推送带节流的 `文件冲突`（`kind: "conflict"`）紧急提示；未加锁情况下两个会话并发编辑同一文件时，`PostToolUse` 也会发出冲突警报。
   - 控制台新增 **`文件锁`** 标签页（`#tab-view-locks`），展示路径模式、模式徽章、持有者、原因及剩余 TTL，支持一键 **`强制解锁`**（`app_release_lock`）。
2. **SQLite FTS5 Trigram 全库检索（`sync_search` / `cli.mjs search` / `#search-input`）**
   - 为 `messages` 表建立 `messages_fts` 虚表（`tokenize='trigram'`）及增删改触发器，支持中英文 3 字符及以上子串毫秒级检索；旧库打开时自动幂等回填历史消息；`<3` 字符短查询自动降级为 `LIKE` 模糊查询。
   - 控制台顶栏搜索框支持 `Ctrl+K` 或 `/` 快速聚焦、`250ms` 防抖全库检索与横幅提示（`全库检索 (FTS5)：命中 N 条`），按 `Escape` 或点清除立即恢复实时时间线。
3. **结构化消息确认闭环（`Request -> Ack -> Done/Blocked`）**
   - 发送消息时勾选 **`需确认`**（`requireAck: true`）后，消息卡片底部渲染 `.ack-bar` 状态条（`⏳ 待确认` / `✓ 已确认` / `✔ 已完成` / `⛔ 已阻塞`）与快捷操作按钮，模型可通过 `sync_ack` 推进状态并附带说明。
4. **共享任务看板与依赖阻塞（`sync_task` / `任务看板`）**
   - 支持 **`待办`** / **`进行中`** / **`已阻塞`** / **`已完成`** 四列看板（宽屏四列并排，窄辅栏自动堆叠零横向溢出），支持 `+ 新建任务` 弹窗、原子化 `claim` 认领防并发抢占，以及 `dependsOn` 前置依赖自动计算（前置任务未 `done` 时自动标记 `依赖未完成`）。
5. **纯 Node Git 分支与 Worktree 感知**
   - 零子进程开销（纯 `node:fs` + `node:path` 解析 `.git/HEAD` 与 worktree `gitdir:` 指针），在会话卡片与详情中自动展示 `⎇ <branch>` 及 worktree 标识。
6. **0 Token 后台值守唤醒（`cli.mjs watch`）与真实三态状态**
   - 空闲会话可后台运行 `cli.mjs watch --session <id>` 进入 **`值守待命`**（`watching`，0 Token 消耗），持续上报心跳但不推进已读游标；一旦收到新消息立即输出 `[SessionSync Watch] WAKEUP` 唤醒会话，并支持控制台一键 **`停止值守`**（`app_stop_watch`）。
   - 每条非文件变更消息均带有实时投递回执（`✓ 已送达` / `部分送达 X/Y` / `投递中（值守/执行）` / `待唤醒（目标已空闲）` / `目标未入群/话题` / `暂无接收会话`）。
7. **任务群聊、飞书式成员隔离话题与安全富文本渲染**
   - 同工作区自动加入 `ws:<project>-<hash6>`，跨项目通过 `+ 新建群聊` 或 `sync_join` 组群；群内可通过 `话题` 标签页或 `sync_topic` 发起成员隔离的子线程，非成员不会收到该话题推送。
   - 纯 DOM 构建的安全 Markdown 渲染器（零 `innerHTML` 防 XSS），支持代码块一键复制、行内代码、加粗、列表与 `@别名` 高亮。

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

# 预览并安装 12 个纯净运行时文件到 %USERPROFILE%\.gemini\config\plugins\session-sync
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

> **热更新提示**：安装或升级插件文件后，在 Antigravity 中执行 `RefreshMcpServers`（目标 `serverName: "session-sync_bus"`）或重启客户端即可生效；`scripts/install.mjs` 仅同步 **12 个纯净运行时文件**，绝不会修改 `config.json` 或覆盖本机 `plugin_data/session-sync/sync.db`。

### Antigravity 日常使用指南

- **开启并发协同**：在同一项目下打开多个 Antigravity 会话，它们会自动加入同一个 `ws:<project>-<hash6>` 频道，并在每次思考前通过 `[SessionSync]` 自动接收同伴消息。跨项目会话只需调用 `sync_join(channel="api-sync", alias="backend")` 即可互通（也可在对话中直接引用 `/session-sync`）。
- **防止并发改坏同一文件**：在各自会话开始修改共享模块前调用 `sync_lock(action="acquire", paths=["src/auth/**"], mode="exclusive", reason="重构鉴权")`，同伴若误改匹配路径会被 `PreToolUse` 直接拦截并收到冲突提醒；任务完成后调用 `sync_lock(action="release", ...)` 释放。
- **打开可视化控制台**：
  - 点击 Antigravity **左侧全局导航栏** 的 **Session Sync** 入口进入全屏控制台（`global` 视图，支持四列任务看板、文件锁管理、多群聊与全局搜索）；
  - 或在会话**右侧辅栏点击 `+` 菜单**选择 **Session Sync**（`aux_pane` 视图，支持点击文件跳转到 `fileView`、`挂为上下文` 与 `推入当前会话`）；
  - 也可在对话中直接让模型调用 `sync_dashboard`。
- **开启 0 Token 后台值守（`开启值守` / `进入待命`）**：
  - Windows PowerShell：
    ```powershell
    node --no-warnings "$env:USERPROFILE\.gemini\config\plugins\session-sync\scripts\cli.mjs" watch --session <session_id>
    ```
  - macOS / Linux：
    ```bash
    node --no-warnings "$HOME/.gemini/config/plugins/session-sync/scripts/cli.mjs" watch --session <session_id>
    ```
  - 会话启动该后台命令并结束本轮回复后即处于 0 Token 值守状态；收到消息时自动打印 `[SessionSync Watch] WAKEUP` 唤醒处理。

### 本地诊断与运行时文件边界

- **SQLite WAL 数据库路径**：
  - Windows：`%USERPROFILE%\.gemini\antigravity\plugin_data\session-sync\sync.db`
  - macOS / Linux：`~/.gemini/antigravity/plugin_data/session-sync/sync.db`
  - 测试与脚本可通过环境变量 `SESSION_SYNC_DATA_DIR` 或 `--data-dir` 完全隔离。
- **严格 CSP 与 12 文件运行时**：
  - `dist/dashboard.html` 内联全部脚本与样式（`< 512 KiB`），零外链 `<script src>` / `<link rel="stylesheet">`，零 `localStorage` / `IndexedDB` / `window.confirm` / `window.prompt`。
  - 已安装插件目录仅包含 `plugin.json`、`mcp_config.json`、`hooks.json`、`README.md`、`dist/dashboard.html`、`scripts/{mcp-server,hook,cli}.mjs`、`lib/{store,mcp-stdio}.mjs`、`rules/AGENTS.md`、`skills/session-sync/SKILL.md` 共 **12 个文件**，不含 `node_modules`、`ui/`、`test/` 与文档源码目录。

## License

Released under the [MIT License](LICENSE). Copyright © 2026 Session-Sync Contributors.

---
name: session-sync
description: >-
  Explicit multi-session collaboration and synchronization across concurrent
  local Antigravity conversations. Use when coordinating parallel sessions,
  reserving files with TTL locks, tracking structured Request->Ack->Done
  handoffs, searching FTS5 message history, managing shared Kanban tasks,
  joining channels/topics, or launching zero-token standby watch mode.
---

# Session Sync Collaboration Guide

`session-sync` enables independent, concurrent Antigravity conversations on the same machine to coordinate in real time via a local SQLite WAL bus, lifecycle hooks, MCP tools, and an interactive Chinese MCP App dashboard (`多会话同步控制台`).

## How It Works

1. **Workspace Grouping, Git Context & Member-Scoped Topics**:
   - Sessions in the same workspace auto-subscribe to `ws:<project>-<hash6>` (fallback `global`), and automatically record pure-Node Git context (`gitBranch`, `gitWorktree`) from `.git/HEAD` without spawning subprocesses.
   - Use `sync_join` (or dashboard `+ 新建群聊`) to connect sessions across workspaces on shared channels.
   - Use `sync_topic` (or dashboard `+ 发起话题`) to create Feishu-style member-scoped sub-threads (`t-xxxxxxxx`). Only sessions in `topic_members` receive a topic's messages via `[SessionSync]` or `sync_read`.
2. **Real-Time Delivery, File Lock Enforcement & Zero-Token Standby**:
   - `SessionStart` registers the session (`run_state = 'running'`) and injects active peers, recent messages, and open topics.
   - `PreInvocation` delivers unread channel and member-scoped topic messages (`[SessionSync]`) before each model call and advances cursors without self-echo.
   - `PreToolUse` stamps `conversationId` and `workspace` onto `sync_*` calls, AND enforces active `file_locks` on `edit_file` / `write_file` / `apply_edits`: an active `exclusive` lock held by a peer returns `decision: "deny"` and publishes a throttled `kind: "conflict"` urgent alert; an `advisory` lock publishes a warning while allowing the edit.
   - `PostToolUse` emits debounced `file_edit` alerts when peers are active in the same workspace channel, plus throttled `conflict` alerts if two un-locked sessions edit the same file within 5 minutes.
   - `Stop` holds a turn once on unread `urgent` or `@directed` peer messages; otherwise sets `run_state = 'idle'`.
   - **Standby Watch (`cli.mjs watch`)**: Parks an idle session at 0 tokens (`runState: 'watching'`, `值守待命`) without advancing read cursors, and exits with `[SessionSync Watch] WAKEUP` as soon as an unread message arrives.

## Eager MCP Tools (`session-sync_bus` — 10 Agent Tools)

- `sync_join({ channel?, alias? })`: Join a channel and/or set a readable alias (e.g., `"backend"`, `"frontend"`).
- `sync_leave({ channel })`: Unsubscribe from a channel (and its channel topics).
- `sync_publish({ message, channel?, topicId?, to?, priority?, kind?, requireAck? })`: Broadcast to a channel/topic or `@to` peer; set `priority: "urgent"` for critical handoffs and `requireAck: true` when explicit `sync_ack` confirmation is expected.
- `sync_read({ channel?, topicId?, unreadOnly?, limit?, markRead? })`: Read channel + member topic messages (includes `acks` and `requireAck`).
- `sync_sessions({ channel?, activeWithinMinutes? })`: List active peer sessions, aliases, `gitBranch` / `gitWorktree`, channels, joined `topicIds`, and recently edited files.
- `sync_topic({ action, channel?, topicId?, title?, memberIds?, initialMessage?, resolution?, announceToChannel?, includeArchived? })`: `create` | `list` | `join` | `leave` | `resolve` | `reopen` | `archive` member-scoped topics.
- `sync_lock({ action, paths?, mode?, ttlSec?, reason?, lockId?, channel? })`: Reserve or check file globs (`src/auth/**`, `lib/*.mjs`) before parallel edits (`action`: `acquire` | `release` | `list` | `check`; `mode`: `exclusive` | `advisory`; `ttlSec`: `10..86400`).
- `sync_ack({ seq, status, note? })`: Report structured progress on a message (`status`: `"ack"` -> `"done"` or `"blocked"`, optional `note`).
- `sync_search({ query, channel?, topicId?, kind?, sender?, limit? })`: Full-text search across historical messages (`trigram` FTS5 for queries `>= 3` chars, parameterized `LIKE` fallback for `< 3` chars).
- `sync_task({ action, channel?, topicId?, taskId?, title?, description?, status?, priority?, assigneeId?, dependsOn? })`: Shared Kanban workflow (`action`: `create` | `list` | `claim` | `update` | `delete`; `status`: `todo` | `in_progress` | `blocked` | `done`; atomic `claim` prevents two sessions taking the same task; `dependsOn` surfaces `isDependencyBlocked`).

## Interactive Dashboard (`sync_dashboard` MCP App)

`session-sync_bus` serves a self-contained Chinese MCP App dashboard (`多会话同步控制台`, resource `ui://session-sync/dashboard.html`, MIME `text/html;profile=mcp-app`):

- **Entrypoints**:
  - **Side Pane (`aux_pane`)**: Open from the right-side pane `+` menu ("Session Sync", `hideFloatingComposer: true`) or call `sync_dashboard({})`. Supports opening edited files in `fileView`, `挂为上下文`, and `推入当前会话`.
  - **Global Sidebar (`global`)**: Open full-page from the left sidebar ("Session Sync") for cross-workspace coordination.
- **Views & Features (16 App-Only Tools)**:
  - **4 Subtabs (`#channel-context-bar`)**: Switch cleanly between `频道消息` / `全部消息`, `话题` (specific channels), **`任务看板`** (4-column Kanban `待办` / `进行中` / `已阻塞` / `已完成` on `>=900px`, stacked filter view on `<=640px`, `+ 新建任务` modal), and **`文件锁`** (active TTL locks with `独占拦截`/`建议预警` pills, remaining TTL, and `强制解锁`).
  - **FTS5 Server-Side Search (`Ctrl+K` or `/`)**: Debounced `app_search` across the SQLite FTS5 index with result banner and instant clear (`Escape` / `×`) restoring live 2s polling.
  - **Structured Ack & Conflict Alerts**: Composer `需确认` toggle (`requireAck`), message `.ack-bar` (`⏳ 待确认` / `✓ 已确认` / `✔ 已完成` / `⛔ 已阻塞` + quick `确认` / `完成` buttons), high-contrast red `文件冲突` badges, Git `⎇ <branch>` / worktree pills, and XSS-safe DOM Markdown rendering (fenced code blocks with copy button, inline code, bold, bullets, `@alias`).
  - Backed by 16 `_meta.ui.visibility: ["app"]` tools: `app_get_snapshot`, `app_post_message`, `app_rename_session`, `app_clear_channel`, `app_create_channel`, `app_set_channel_members`, `app_create_topic`, `app_set_topic_members`, `app_update_topic`, `app_stop_watch`, `app_release_lock`, `app_search`, `app_ack_message`, `app_create_task`, `app_update_task`, and `app_delete_task`.
- **Repo Build & Install Workflow** (from `D:\Projects\agy-multiSession`):
  - `npm run build:ui`: Bundle `ui/*` into self-contained `dist/dashboard.html` (`< 512 KiB`, zero external scripts/styles).
  - `npm run install:plugin`: Sync exact **12 runtime files** to `~/.gemini/config/plugins/session-sync` and prune dev/OSS files.

## Standby Watch Mode (`后台值守待命`)

When asked to `"开启值守"`, `"进入待命"`, or `"监听同步消息"`:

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

## Local CLI Diagnostics

**Windows PowerShell:**
```powershell
$CLI = "$env:USERPROFILE\.gemini\config\plugins\session-sync\scripts\cli.mjs"
node --no-warnings $CLI status
node --no-warnings $CLI search "OAuth" --channel ws:myproj-123456 --limit 20
node --no-warnings $CLI locks
node --no-warnings $CLI tasks
node --no-warnings $CLI watch --session <session_id>
node --no-warnings $CLI send --channel my-chan --from manual-cli --alias cli --message "Build passed"
node --no-warnings $CLI clear-channel my-chan --prune-sessions
```

**macOS / Linux (`bash` / `zsh`):**
```bash
CLI="$HOME/.gemini/config/plugins/session-sync/scripts/cli.mjs"
node --no-warnings "$CLI" status
node --no-warnings "$CLI" search "OAuth" --channel ws:myproj-123456 --limit 20
node --no-warnings "$CLI" locks
node --no-warnings "$CLI" tasks
node --no-warnings "$CLI" watch --session <session_id>
node --no-warnings "$CLI" send --channel my-chan --from manual-cli --alias cli --message "Build passed"
node --no-warnings "$CLI" clear-channel my-chan --prune-sessions
```

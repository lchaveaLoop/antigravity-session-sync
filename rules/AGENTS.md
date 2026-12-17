# Session Sync Rules

- Active local sessions sharing a workspace (or joined to the same channel/topic) collaborate through `session-sync_bus` MCP tools (`sync_join`, `sync_publish`, `sync_read`, `sync_sessions`, `sync_leave`, `sync_topic`, `sync_lock`, `sync_ack`, `sync_search`, `sync_task`) and automatic `[SessionSync]` injections.
- When `[SessionSync]` messages appear before a step, incorporate peer updates, API contracts, ack requests, or `conflict` warnings immediately without re-asking the user.
- **File Locks (`sync_lock`)**: Before editing shared files in parallel, reserve targets with `sync_lock({ action: "acquire", paths: ["src/foo/**"], mode: "exclusive"|"advisory", reason })`; `PreToolUse` denies edits against another session's exclusive lock. Release via `sync_lock({ action: "release", paths? })` when done.
- **Structured Ack (`sync_ack`)**: When a message includes `requireAck` or requests confirmation, call `sync_ack({ seq, status: "ack"|"done"|"blocked", note? })`. Use `requireAck: true` on `sync_publish` when you need explicit peer confirmation.
- **History Lookup (`sync_search`)**: Query FTS5 history with `sync_search({ query, channel?, topicId? })` before re-asking peers for prior decisions or contracts.
- **Shared Kanban (`sync_task`)**: Coordinate subtasks via `sync_task({ action: "create"|"list"|"claim"|"update"|"delete", ... })`; respect `dependsOn` blockers and avoid overwriting another peer's claimed task.
- **Topics (`sync_topic`)**: When `[SessionSync]` shows `话题: <title> (t-xxxx)`, pass `topicId: "t-xxxx"` to `sync_publish` to keep replies member-scoped. Use `sync_topic` to create, join, resolve, or archive sub-threads.
- Use `sync_publish` concisely for handoffs, contracts, milestones, or blockers; use `to` + `priority: "urgent"` for critical peer handoffs. Do not poll `sync_read` in loops—`PreInvocation` delivers unread messages automatically.
- Omit `conversationId` or copy `session_id` from `[SessionSync]`; `PreToolUse` auto-stamps it on `sync_*` calls.
- **Standby Watch Mode (`开启值守` / `进入待命` / `监听同步消息`)**: Launch one background command (`WaitMsBeforeAsync: 500`, `IsDaemon: false`, using `<session_id>` from `[SessionSync]` or `sync_sessions`), then end your turn cleanly with no sleep loops:
  - Windows PowerShell: `node --no-warnings "$env:USERPROFILE\.gemini\config\plugins\session-sync\scripts\cli.mjs" watch --session <session_id>`
  - macOS / Linux: `node --no-warnings "$HOME/.gemini/config/plugins/session-sync/scripts/cli.mjs" watch --session <session_id>`
- When woken by `[SessionSync Watch] WAKEUP`, process messages, reply via `sync_publish` (with `topicId` if in a topic) / `sync_ack`, and re-arm `cli.mjs watch` unless output says `[SessionSync Watch] Stopped from dashboard` or instructed to stop.

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BODY_CHARS = 4000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MESSAGES_KEEP = 2000;
const FILE_EDIT_DEBOUNCE_MS = 15 * 1000;
const ACTIVE_PEER_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_UNREAD_WINDOW_MS = 5 * 60 * 1000;
export const WATCH_LIVE_WINDOW_MS = 12 * 1000;
export const CLI_WORKER_LIVE_WINDOW_MS = 15 * 1000;
export const MAX_AUTO_WAKE_HOPS = 6;
export const RUNNING_STALE_SEC = 75;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const PLAYBOOK_CATALOG = {
  coder_reviewer: {
    title: '代码实现与独立审查',
    tasks: [
      {
        title: '锁定目标文件并完成核心实现',
        priority: 'urgent',
        description: '先用 sync_lock 锁定待改路径，再完成核心实现与自测。',
      },
      {
        title: '独立走查代码边界与安全风险',
        priority: 'normal',
        description: '由独立审查者走查实现逻辑、边界条件与潜在风险。',
        dependsOnIndex: 0,
      },
      {
        title: '闭环评审意见并补充验证',
        priority: 'normal',
        description: '修复评审发现的问题并补充测试验证闭环。',
        dependsOnIndex: 1,
      },
    ],
  },
  api_contract: {
    title: '接口契约对齐与联调',
    tasks: [
      {
        title: '对齐并确认接口字段与错误码契约',
        priority: 'urgent',
        description: '先在话题内冻结请求/响应结构、状态码与兼容边界。',
      },
      {
        title: '并行完成各自模块实现与自测',
        priority: 'normal',
        description: '按冻结契约并行推进各自模块实现与单元测试。',
        dependsOnIndex: 0,
      },
      {
        title: '端到端联调验收',
        priority: 'normal',
        description: '完成端到端联调并确认所有接口用例通过。',
        dependsOnIndex: 1,
      },
    ],
  },
  bug_triage: {
    title: '问题定界与修复会诊',
    tasks: [
      {
        title: '提取失败日志与最小复现条件',
        priority: 'urgent',
        description: '汇总错误堆栈、输入样本与稳定复现步骤。',
      },
      {
        title: '定位根因并实现最小修复补丁',
        priority: 'normal',
        description: '确认根因并落地最小改动修复补丁。',
        dependsOnIndex: 0,
      },
      {
        title: '补充回归测试防止复发',
        priority: 'normal',
        description: '编写覆盖该故障场景的回归测试并跑通验证。',
        dependsOnIndex: 1,
      },
    ],
  },
  safe_refactor: {
    title: '模块边界划分与防冲突重构',
    tasks: [
      {
        title: '认领各自模块并调用 sync_lock 锁定路径',
        priority: 'urgent',
        description: '明确各会话修改边界并申请独占文件锁避免互相覆盖。',
      },
      {
        title: '在锁定边界内独立完成重构与单测',
        priority: 'normal',
        description: '严格在锁定路径内推进重构并保证单元测试通过。',
        dependsOnIndex: 0,
      },
      {
        title: '释放文件锁并执行全量回归',
        priority: 'normal',
        description: '释放文件锁后合并检查并执行全量回归验证。',
        dependsOnIndex: 1,
      },
    ],
  },
};

export function extractCleanTaskSummary(input) {
  if (typeof input !== 'string') return '';
  let text = input.trim();
  if (!text) return '';
  if (/^\/[a-z0-9_-]*$/i.test(text)) return '';
  if (/^\/(?:compact|clear|help|status)(?:\s|$)/i.test(text)) return '';
  const cmdMatch = /^\/[a-z0-9_-]+\s+([\s\S]+)$/i.exec(text);
  if (cmdMatch) {
    text = cmdMatch[1].trim();
    if (!text || /^\/[a-z0-9_-]*$/i.test(text) || /^\/(?:compact|clear|help|status)(?:\s|$)/i.test(text)) {
      return '';
    }
  }
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.slice(0, 90);
}

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait only if Atomics.wait is disallowed
    }
  }
}

export function resolveDataDir(customDataDir) {
  const candidates = [
    customDataDir,
    process.env.SESSION_SYNC_DATA_DIR,
  ];
  let chosen = '';
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.includes('${')) continue;
    chosen = path.resolve(trimmed);
    break;
  }
  if (!chosen) {
    chosen = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'session-sync');
  }
  fs.mkdirSync(chosen, { recursive: true });
  return chosen;
}

export function normalizeWorkspacePath(inputPath) {
  if (typeof inputPath !== 'string') return '';
  let p = inputPath.trim();
  if (!p) return '';
  p = p.replace(/\\/g, '/');
  if (p.length > 1 && !/^[a-zA-Z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, '');
  }
  if (process.platform === 'win32') {
    p = p.toLowerCase();
  }
  return p;
}

export function normalizeWorkspaceKey(workspace = '', cwd = '') {
  const primary = extractPrimaryWorkspace(workspace, cwd);
  const norm = normalizeWorkspacePath(primary);
  return norm || 'global';
}

export function normalizeLockPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) {
    p = p.slice(2);
  }
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1) {
    p = p.replace(/\/+$/, '');
  }
  if (process.platform === 'win32') {
    p = p.toLowerCase();
  }
  return p;
}

function normalizeLockEntry(rawPattern, workspaceDir = '') {
  if (typeof rawPattern !== 'string') return '';
  let trimmed = rawPattern.trim();
  if (!trimmed) return '';
  if (workspaceDir && (path.isAbsolute(trimmed) || /^[a-zA-Z]:[/\\]/.test(trimmed))) {
    try {
      const resolvedBase = path.resolve(workspaceDir);
      const resolvedTarget = path.resolve(trimmed);
      const normBase = normalizeWorkspacePath(resolvedBase);
      const normTarget = normalizeWorkspacePath(resolvedTarget);
      const prefix = normBase.endsWith('/') ? normBase : `${normBase}/`;
      if (normTarget.startsWith(prefix)) {
        trimmed = path.relative(resolvedBase, resolvedTarget);
      }
    } catch {
      // Keep original pattern if path resolution fails
    }
  }
  return normalizeLockPath(trimmed);
}

function resolveAbsoluteLockTarget(rawPattern, workspaceDir = '') {
  if (typeof rawPattern !== 'string') return '';
  const trimmed = rawPattern.trim();
  if (!trimmed) return '';
  try {
    if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[/\\]/.test(trimmed)) {
      return normalizeLockPath(path.resolve(trimmed));
    }
    if (workspaceDir) {
      return normalizeLockPath(path.resolve(workspaceDir, trimmed));
    }
  } catch {
    return '';
  }
  return '';
}

function lockRowMatchesTarget(row, { workspaceKey, sameWsNorm, fullNorm }) {
  if (!row) return false;
  if (row.workspace_key === workspaceKey) {
    return Boolean(sameWsNorm && matchPathPattern(sameWsNorm, row.path_pattern));
  }
  if (row.workspace_key && row.workspace_key !== 'global' && fullNorm) {
    const prefix = row.workspace_key.endsWith('/') ? row.workspace_key : `${row.workspace_key}/`;
    if (fullNorm.startsWith(prefix)) {
      const relToLockWs = fullNorm.slice(prefix.length);
      return Boolean(relToLockWs && matchPathPattern(relToLockWs, row.path_pattern));
    }
  }
  if (row.workspace_key === 'global' && fullNorm) {
    return matchPathPattern(fullNorm, row.path_pattern);
  }
  return false;
}

function singleSegmentOverlap(segA, segB) {
  const a = segA.replace(/\*{2,}/g, '*');
  const b = segB.replace(/\*{2,}/g, '*');
  const memo = new Map();
  const solve = (i, j) => {
    if (i === a.length && j === b.length) return true;
    const key = (i << 12) | j;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i < a.length && a[i] === '*') {
      res = solve(i + 1, j) || (j < b.length && solve(i, j + 1));
    } else if (j < b.length && b[j] === '*') {
      res = solve(i, j + 1) || (i < a.length && solve(i + 1, j));
    } else if (i < a.length && j < b.length) {
      if (a[i] === '?' || b[j] === '?' || a[i] === b[j]) {
        res = solve(i + 1, j + 1);
      }
    }
    memo.set(key, res);
    return res;
  };
  return solve(0, 0);
}

export function matchPathPattern(filePath, pattern) {
  const normA = normalizeLockPath(filePath);
  const normB = normalizeLockPath(pattern);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const segsA = normA.split('/').filter((s) => s.length > 0);
  const segsB = normB.split('/').filter((s) => s.length > 0);
  const memo = new Map();

  const solve = (ia, ib) => {
    if (ia === segsA.length && ib === segsB.length) return true;
    const key = (ia << 12) | ib;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (ia < segsA.length && segsA[ia] === '**') {
      res = solve(ia + 1, ib) || (ib < segsB.length && solve(ia, ib + 1));
    } else if (ib < segsB.length && segsB[ib] === '**') {
      res = solve(ia, ib + 1) || (ia < segsA.length && solve(ia + 1, ib));
    } else if (ia < segsA.length && ib < segsB.length) {
      if (singleSegmentOverlap(segsA[ia], segsB[ib])) {
        res = solve(ia + 1, ib + 1);
      }
    }
    memo.set(key, res);
    return res;
  };

  return solve(0, 0);
}

export function detectGitContext(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim()) {
    return { gitBranch: '', gitWorktree: '' };
  }
  let cur;
  try {
    cur = path.resolve(startDir.trim());
  } catch {
    return { gitBranch: '', gitWorktree: '' };
  }
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = path.join(cur, '.git');
    try {
      const stat = fs.statSync(dotGit);
      let gitDir = '';
      let gitWorktree = '';
      if (stat.isDirectory()) {
        gitDir = dotGit;
      } else if (stat.isFile()) {
        const raw = fs.readFileSync(dotGit, 'utf8');
        const m = /^gitdir:\s*(.+)$/im.exec(raw);
        if (m && m[1]) {
          const rawTarget = m[1].trim();
          gitDir = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(cur, rawTarget);
          const wtMatch = /[/\\]worktrees[/\\]([^/\\]+)/.exec(gitDir);
          if (wtMatch && wtMatch[1]) {
            gitWorktree = wtMatch[1].trim();
          }
        }
      }
      if (gitDir) {
        const headPath = path.join(gitDir, 'HEAD');
        if (fs.existsSync(headPath)) {
          const headRaw = fs.readFileSync(headPath, 'utf8').trim();
          const refMatch = /^ref:\s*refs\/heads\/(.+)$/i.exec(headRaw);
          if (refMatch && refMatch[1]) {
            return { gitBranch: refMatch[1].trim(), gitWorktree };
          }
          const otherRef = /^ref:\s*(.+)$/i.exec(headRaw);
          if (otherRef && otherRef[1]) {
            return { gitBranch: otherRef[1].trim().replace(/^refs\//, ''), gitWorktree };
          }
          if (/^[0-9a-f]{7,40}$/i.test(headRaw)) {
            return { gitBranch: headRaw.slice(0, 8), gitWorktree };
          }
        }
        return { gitBranch: '', gitWorktree };
      }
    } catch {
      // Continue walking up toward filesystem root
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return { gitBranch: '', gitWorktree: '' };
}

export function extractPrimaryWorkspace(workspacePaths, cwd) {
  if (Array.isArray(workspacePaths)) {
    for (const item of workspacePaths) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  } else if (typeof workspacePaths === 'string' && workspacePaths.trim()) {
    return workspacePaths.trim();
  }
  if (typeof cwd === 'string' && cwd.trim()) return cwd.trim();
  return '';
}

export function deriveDefaultChannel(workspacePaths, cwd) {
  const primary = extractPrimaryWorkspace(workspacePaths, cwd);
  const norm = normalizeWorkspacePath(primary);
  const normHome = normalizeWorkspacePath(os.homedir());
  if (!norm || norm === normHome || norm === '/' || /^[a-z]:\/?$/i.test(norm)) {
    return 'global';
  }
  const rawBase = path.posix.basename(norm).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const base = (rawBase || 'ws').slice(0, 24);
  const hash6 = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 6);
  return sanitizeChannel(`ws:${base}-${hash6}`);
}

export function sanitizeChannel(channel) {
  if (typeof channel !== 'string') return 'global';
  const cleaned = channel
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'global';
}

export function deriveCustomChannelId(rawName) {
  if (typeof rawName !== 'string') {
    throw new Error('Channel name must be a non-empty string');
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new Error('Channel name must be a non-empty string');
  }
  if (/^[a-zA-Z0-9_.:-]+$/.test(trimmed)) {
    const id = sanitizeChannel(trimmed);
    if (id === 'global') {
      throw new Error('Channel name "global" is reserved');
    }
    return id;
  }
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20);
  const hash6 = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 6);
  return sanitizeChannel(ascii ? `grp:${ascii}-${hash6}` : `grp:${hash6}`);
}

export function formatMessageLine(msg) {
  const toPart = msg.toSession ? ` -> @${msg.toSession}` : '';
  const prioPart = msg.priority === 'urgent' ? ' | URGENT' : '';
  const kindPart = msg.kind && msg.kind !== 'msg' ? ` | ${msg.kind}` : '';
  const shortId = (msg.senderId || '').slice(0, 6);
  const topicPart = msg.topicId ? ` | 话题: ${msg.topicTitle || msg.topicId} (${msg.topicId})` : '';
  return `- [#${msg.channel}${topicPart} | seq=${msg.seq} | ${formatTime(msg.createdAt)} | from=${msg.senderAlias} (${shortId})${toPart}${prioPart}${kindPart}] ${msg.body}`;
}

function truncateBody(body) {
  const text = typeof body === 'string' ? body : String(body ?? '');
  if (text.length <= MAX_BODY_CHARS) return text;
  return `${text.slice(0, MAX_BODY_CHARS)}...[truncated]`;
}

function formatTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatMessagesBlock(messages, header) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const lines = messages.map(formatMessageLine);
  return header ? `${header}\n${lines.join('\n')}` : lines.join('\n');
}

function mapMessageRow(row, topicTitleMap = null) {
  const topicId = row.topic_id || null;
  const rawTitle = row.topic_title ?? (topicId && topicTitleMap ? topicTitleMap.get(topicId) : null);
  return {
    seq: Number(row.seq),
    channel: row.channel,
    topicId,
    topicTitle: rawTitle || null,
    senderId: row.sender_id,
    senderAlias: row.sender_alias,
    toSession: row.to_session || null,
    kind: row.kind || 'msg',
    priority: row.priority || 'normal',
    requireAck: Boolean(row.require_ack),
    body: row.body,
    createdAt: Number(row.created_at),
  };
}

function safeParseFiles(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function computeEffectiveSessionState(mapped, now = Date.now()) {
  const lastSeenAgoSec = Math.max(0, Math.round((now - mapped.lastSeenAt) / 1000));
  const isWatching = Boolean(
    mapped.watchToken &&
    !mapped.watchStopRequested &&
    mapped.watchHeartbeatAt > 0 &&
    (now - mapped.watchHeartbeatAt) <= WATCH_LIVE_WINDOW_MS
  );
  const isCliWorkerActive = Boolean(
    Number(mapped.cliActivePid || 0) > 0 &&
    Number(mapped.cliActiveHeartbeatAt || 0) > 0 &&
    (now - Number(mapped.cliActiveHeartbeatAt || 0)) <= CLI_WORKER_LIVE_WINDOW_MS
  );
  const isRunning = isCliWorkerActive || (mapped.dbRunState === 'running' && lastSeenAgoSec <= RUNNING_STALE_SEC);
  if (isRunning) {
    return { runState: 'running', status: 'online', isWatching, isCliReady: false };
  }
  if (isWatching) {
    return { runState: 'watching', status: 'online', isWatching: true, isCliReady: false };
  }
  if (mapped.runtime === 'cli' && mapped.cliAutoWake) {
    return { runState: 'cli_ready', status: 'online', isWatching: false, isCliReady: true };
  }
  return {
    runState: 'idle',
    status: (lastSeenAgoSec <= 900 && mapped.dbRunState !== 'idle') ? 'recent' : 'idle',
    isWatching: false,
    isCliReady: false,
  };
}

export function computeMessageDelivery(msg, { sessionById, subsByChannel, topicMembersByTopic, now = Date.now() }) {
  const scopeMap = msg.topicId
    ? topicMembersByTopic.get(msg.topicId)
    : subsByChannel.get(msg.channel);
  const rawTo = typeof (msg.toSession ?? msg.to) === 'string' ? (msg.toSession ?? msg.to).trim() : '';
  let notInScope = false;
  let targetIds = [];

  if (rawTo) {
    const toLower = rawTo.toLowerCase();
    const matchedIds = [];
    for (const [cid, sess] of sessionById.entries()) {
      if (cid === msg.senderId || cid === 'human-ui') continue;
      if (cid === rawTo || (sess.alias && sess.alias.toLowerCase() === toLower)) {
        matchedIds.push(cid);
      }
    }
    targetIds = scopeMap ? matchedIds.filter((cid) => scopeMap.has(cid)) : [];
    if (matchedIds.length > 0 && targetIds.length === 0) {
      notInScope = true;
    }
  } else if (scopeMap) {
    for (const cid of scopeMap.keys()) {
      if (cid === msg.senderId || cid === 'human-ui') continue;
      if (sessionById.has(cid)) {
        targetIds.push(cid);
      }
    }
  }

  const deliveredAliases = [];
  const pendingAliases = [];
  let pendingWatchableCount = 0;
  let pendingIdleCount = 0;

  for (const cid of targetIds) {
    const sess = sessionById.get(cid);
    if (!sess) continue;
    const cursor = Number(scopeMap.get(cid) || 0);
    const label = sess.alias || `sess-${cid.slice(0, 6)}`;
    if (cursor >= msg.seq) {
      deliveredAliases.push(label);
    } else {
      pendingAliases.push(label);
      const effective = computeEffectiveSessionState(sess, now);
      if (effective.runState === 'running' || effective.runState === 'watching' || effective.runState === 'cli_ready') {
        pendingWatchableCount += 1;
      } else {
        pendingIdleCount += 1;
      }
    }
  }

  const totalRecipients = deliveredAliases.length + pendingAliases.length;
  let state;
  if (totalRecipients === 0) {
    state = 'no_recipients';
  } else if (pendingAliases.length === 0) {
    state = 'delivered';
  } else if (deliveredAliases.length > 0) {
    state = 'partial';
  } else if (pendingWatchableCount > 0) {
    state = 'pending_wakeup';
  } else {
    state = 'queued_idle';
  }

  return {
    state,
    totalRecipients,
    deliveredCount: deliveredAliases.length,
    pendingCount: pendingAliases.length,
    pendingWatchableCount,
    pendingIdleCount,
    deliveredAliases,
    pendingAliases,
    notInScope,
  };
}

export function openStore(customDataDir) {
  const dataDir = resolveDataDir(customDataDir);
  const dbPath = path.join(dataDir, 'sync.db');
  const db = new DatabaseSync(dbPath);

  db.exec('PRAGMA busy_timeout = 5000;');

  let initErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE IF NOT EXISTS sessions (
          conversation_id TEXT PRIMARY KEY,
          alias TEXT NOT NULL,
          workspace TEXT NOT NULL DEFAULT '',
          cwd TEXT NOT NULL DEFAULT '',
          model_name TEXT NOT NULL DEFAULT '',
          default_channel TEXT NOT NULL DEFAULT 'global',
          last_user_input TEXT NOT NULL DEFAULT '',
          task_summary TEXT NOT NULL DEFAULT '',
          last_edited_files TEXT NOT NULL DEFAULT '[]',
          stop_continue_count INTEGER NOT NULL DEFAULT 0,
          run_state TEXT NOT NULL DEFAULT 'idle',
          watch_token TEXT NOT NULL DEFAULT '',
          watch_pid INTEGER NOT NULL DEFAULT 0,
          watch_heartbeat_at INTEGER NOT NULL DEFAULT 0,
          watch_stop_requested INTEGER NOT NULL DEFAULT 0,
          git_branch TEXT NOT NULL DEFAULT '',
          git_worktree TEXT NOT NULL DEFAULT '',
          runtime TEXT NOT NULL DEFAULT 'desktop',
          cli_managed INTEGER NOT NULL DEFAULT 0,
          cli_auto_wake INTEGER NOT NULL DEFAULT 0,
          cli_permission_mode TEXT NOT NULL DEFAULT 'safe',
          cli_model TEXT NOT NULL DEFAULT '',
          cli_active_pid INTEGER NOT NULL DEFAULT 0,
          cli_active_heartbeat_at INTEGER NOT NULL DEFAULT 0,
          cli_stop_requested INTEGER NOT NULL DEFAULT 0,
          cli_last_step TEXT NOT NULL DEFAULT '',
          cli_chain_depth INTEGER NOT NULL DEFAULT 0,
          cli_chain_updated_at INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS subscriptions (
          conversation_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, channel)
        );

        CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          channel TEXT NOT NULL,
          topic_id TEXT,
          sender_id TEXT NOT NULL,
          sender_alias TEXT NOT NULL,
          to_session TEXT,
          kind TEXT NOT NULL DEFAULT 'msg',
          priority TEXT NOT NULL DEFAULT 'normal',
          require_ack INTEGER NOT NULL DEFAULT 0,
          body TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS channels_meta (
          channel TEXT PRIMARY KEY,
          display_name TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0,
          created_by TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS topics (
          topic_id TEXT PRIMARY KEY,
          channel TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          created_by TEXT NOT NULL DEFAULT '',
          created_by_alias TEXT NOT NULL DEFAULT '',
          resolution TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS topic_members (
          conversation_id TEXT NOT NULL,
          topic_id TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, topic_id)
        );

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages(channel, seq);
        CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions(last_seen_at);
      `);
      const msgCols = db.prepare('PRAGMA table_info(messages)').all();
      const msgColNames = new Set(msgCols.map((c) => c.name));
      if (!msgColNames.has('topic_id')) {
        db.exec('ALTER TABLE messages ADD COLUMN topic_id TEXT');
      }
      if (!msgColNames.has('require_ack')) {
        db.exec('ALTER TABLE messages ADD COLUMN require_ack INTEGER NOT NULL DEFAULT 0');
      }
      const sessionCols = db.prepare('PRAGMA table_info(sessions)').all();
      const sessionColNames = new Set(sessionCols.map((c) => c.name));
      const sessionMigrations = [
        ['run_state', "TEXT NOT NULL DEFAULT 'idle'"],
        ['watch_token', "TEXT NOT NULL DEFAULT ''"],
        ['watch_pid', 'INTEGER NOT NULL DEFAULT 0'],
        ['watch_heartbeat_at', 'INTEGER NOT NULL DEFAULT 0'],
        ['watch_stop_requested', 'INTEGER NOT NULL DEFAULT 0'],
        ['git_branch', "TEXT NOT NULL DEFAULT ''"],
        ['git_worktree', "TEXT NOT NULL DEFAULT ''"],
        ['task_summary', "TEXT NOT NULL DEFAULT ''"],
        ['runtime', "TEXT NOT NULL DEFAULT 'desktop'"],
        ['cli_managed', 'INTEGER NOT NULL DEFAULT 0'],
        ['cli_auto_wake', 'INTEGER NOT NULL DEFAULT 0'],
        ['cli_permission_mode', "TEXT NOT NULL DEFAULT 'safe'"],
        ['cli_model', "TEXT NOT NULL DEFAULT ''"],
        ['cli_active_pid', 'INTEGER NOT NULL DEFAULT 0'],
        ['cli_active_heartbeat_at', 'INTEGER NOT NULL DEFAULT 0'],
        ['cli_stop_requested', 'INTEGER NOT NULL DEFAULT 0'],
        ['cli_last_step', "TEXT NOT NULL DEFAULT ''"],
        ['cli_chain_depth', 'INTEGER NOT NULL DEFAULT 0'],
        ['cli_chain_updated_at', 'INTEGER NOT NULL DEFAULT 0'],
      ];
      for (const [col, def] of sessionMigrations) {
        if (!sessionColNames.has(col)) {
          db.exec(`ALTER TABLE sessions ADD COLUMN ${col} ${def}`);
        }
      }
      const backfillRows = db.prepare(
        "SELECT conversation_id, last_user_input FROM sessions WHERE task_summary = '' AND last_user_input != ''"
      ).all();
      if (backfillRows.length > 0) {
        const backfillStmt = db.prepare('UPDATE sessions SET task_summary = ? WHERE conversation_id = ?');
        for (const row of backfillRows) {
          const summary = extractCleanTaskSummary(row.last_user_input);
          if (summary) {
            backfillStmt.run(summary, row.conversation_id);
          }
        }
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS file_locks (
          lock_id TEXT PRIMARY KEY,
          workspace_key TEXT NOT NULL,
          channel TEXT NOT NULL,
          path_pattern TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          owner_alias TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'exclusive',
          reason TEXT NOT NULL DEFAULT '',
          acquired_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          released_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS message_acks (
          seq INTEGER NOT NULL,
          conversation_id TEXT NOT NULL,
          alias TEXT NOT NULL,
          status TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (seq, conversation_id)
        );

        CREATE TABLE IF NOT EXISTS tasks (
          task_id TEXT PRIMARY KEY,
          channel TEXT NOT NULL,
          topic_id TEXT,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'todo',
          priority TEXT NOT NULL DEFAULT 'normal',
          assignee_id TEXT NOT NULL DEFAULT '',
          assignee_alias TEXT NOT NULL DEFAULT '',
          depends_on_json TEXT NOT NULL DEFAULT '[]',
          created_by TEXT NOT NULL,
          created_by_alias TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          seq UNINDEXED,
          channel UNINDEXED,
          topic_id UNINDEXED,
          sender_alias,
          body,
          tokenize='trigram'
        );

        CREATE TRIGGER IF NOT EXISTS trg_messages_fts_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, seq, channel, topic_id, sender_alias, body)
          VALUES (NEW.seq, NEW.seq, NEW.channel, COALESCE(NEW.topic_id, ''), NEW.sender_alias, NEW.body);
        END;

        CREATE TRIGGER IF NOT EXISTS trg_messages_fts_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts WHERE rowid = OLD.seq;
        END;

        CREATE TRIGGER IF NOT EXISTS trg_messages_fts_au AFTER UPDATE ON messages BEGIN
          DELETE FROM messages_fts WHERE rowid = OLD.seq;
          INSERT INTO messages_fts(rowid, seq, channel, topic_id, sender_alias, body)
          VALUES (NEW.seq, NEW.seq, NEW.channel, COALESCE(NEW.topic_id, ''), NEW.sender_alias, NEW.body);
        END;

        CREATE INDEX IF NOT EXISTS idx_messages_topic_seq ON messages(topic_id, seq);
        CREATE INDEX IF NOT EXISTS idx_topics_channel_updated ON topics(channel, updated_at);
        CREATE INDEX IF NOT EXISTS idx_topic_members_topic ON topic_members(topic_id);
        CREATE INDEX IF NOT EXISTS idx_file_locks_active ON file_locks(workspace_key, released_at, expires_at);
        CREATE INDEX IF NOT EXISTS idx_message_acks_seq ON message_acks(seq);
        CREATE INDEX IF NOT EXISTS idx_tasks_channel_status ON tasks(channel, status);

        CREATE TABLE IF NOT EXISTS cli_jobs (
          job_id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL DEFAULT '',
          alias TEXT NOT NULL,
          cwd TEXT NOT NULL DEFAULT '',
          channel TEXT NOT NULL DEFAULT 'global',
          topic_id TEXT,
          model TEXT NOT NULL DEFAULT '',
          permission_mode TEXT NOT NULL DEFAULT 'safe',
          initial_prompt TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'spawning',
          pid INTEGER NOT NULL DEFAULT 0,
          error_text TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS cli_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id TEXT NOT NULL,
          job_id TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_cli_events_conv ON cli_events(conversation_id, event_id);
        CREATE INDEX IF NOT EXISTS idx_cli_jobs_status_updated ON cli_jobs(status, updated_at);
      `);
      const msgCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM messages').get()?.cnt || 0);
      if (msgCount > 0) {
        const ftsCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM messages_fts').get()?.cnt || 0);
        if (ftsCount === 0) {
          db.exec(`
            INSERT INTO messages_fts(rowid, seq, channel, topic_id, sender_alias, body)
            SELECT seq, seq, channel, COALESCE(topic_id, ''), sender_alias, body FROM messages
          `);
        } else if (ftsCount < msgCount) {
          db.exec(`
            INSERT INTO messages_fts(rowid, seq, channel, topic_id, sender_alias, body)
            SELECT m.seq, m.seq, m.channel, COALESCE(m.topic_id, ''), m.sender_alias, m.body
            FROM messages m
            WHERE NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.seq)
          `);
        }
      }
      initErr = null;
      break;
    } catch (err) {
      const msg = String(err?.message || '');
      if ((msg.includes('SQLITE_BUSY') || msg.includes('database is locked')) && attempt < 3) {
        initErr = err;
        sleepSync(20 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  if (initErr) throw initErr;

  function withTx(fn) {
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        begun = true;
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        if (begun) {
          try { db.exec('ROLLBACK'); } catch {}
        }
        const msg = String(err?.message || '');
        if ((msg.includes('SQLITE_BUSY') || msg.includes('database is locked')) && attempt < 3) {
          lastErr = err;
          sleepSync(20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  function getSubscriptions(conversationId) {
    const rows = db.prepare(
      'SELECT channel, last_seen_seq, joined_at FROM subscriptions WHERE conversation_id = ? ORDER BY joined_at ASC'
    ).all(conversationId);
    return rows.map((r) => ({
      channel: r.channel,
      lastSeenSeq: Number(r.last_seen_seq),
      joinedAt: Number(r.joined_at),
    }));
  }

  function getActivePeers(channel, selfId, withinMs = 60 * 60 * 1000) {
    const cutoff = Date.now() - withinMs;
    const rows = db.prepare(`
      SELECT se.conversation_id, se.alias, se.last_seen_at
      FROM subscriptions su
      JOIN sessions se ON se.conversation_id = su.conversation_id
      WHERE su.channel = ? AND se.conversation_id != ? AND se.last_seen_at >= ?
      ORDER BY se.last_seen_at DESC
    `).all(channel, selfId, cutoff);
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      alias: r.alias,
      lastSeenAt: Number(r.last_seen_at),
    }));
  }

  function getTopicMemberIdsForSession(conversationId) {
    return db.prepare(
      'SELECT topic_id FROM topic_members WHERE conversation_id = ? ORDER BY joined_at ASC'
    ).all(conversationId).map((r) => r.topic_id);
  }

  function getActiveTopicPeers(topicId, selfId, withinMs = 60 * 60 * 1000) {
    const cutoff = Date.now() - withinMs;
    const rows = db.prepare(`
      SELECT se.conversation_id, se.alias, se.last_seen_at
      FROM topic_members tm
      JOIN sessions se ON se.conversation_id = tm.conversation_id
      WHERE tm.topic_id = ? AND se.conversation_id != ? AND se.last_seen_at >= ?
      ORDER BY se.last_seen_at DESC
    `).all(topicId, selfId, cutoff);
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      alias: r.alias,
      lastSeenAt: Number(r.last_seen_at),
    }));
  }

  function getSessionRow(conversationId) {
    return db.prepare('SELECT * FROM sessions WHERE conversation_id = ?').get(conversationId) || null;
  }

  function mapSessionBase(row) {
    if (!row) return null;
    return {
      conversationId: row.conversation_id,
      alias: row.alias,
      workspace: row.workspace,
      cwd: row.cwd,
      modelName: row.model_name,
      defaultChannel: row.default_channel,
      lastUserInput: row.last_user_input,
      taskSummary: row.task_summary || '',
      lastEditedFiles: safeParseFiles(row.last_edited_files),
      stopContinueCount: Number(row.stop_continue_count || 0),
      dbRunState: row.run_state || 'idle',
      watchToken: row.watch_token || '',
      watchPid: Number(row.watch_pid || 0),
      watchHeartbeatAt: Number(row.watch_heartbeat_at || 0),
      watchStopRequested: Boolean(row.watch_stop_requested),
      gitBranch: row.git_branch || '',
      gitWorktree: row.git_worktree || '',
      runtime: row.runtime || 'desktop',
      cliManaged: Boolean(row.cli_managed),
      cliAutoWake: Boolean(row.cli_auto_wake),
      cliPermissionMode: row.cli_permission_mode || 'safe',
      cliModel: row.cli_model || '',
      cliActivePid: Number(row.cli_active_pid || 0),
      cliActiveHeartbeatAt: Number(row.cli_active_heartbeat_at || 0),
      cliStopRequested: Boolean(row.cli_stop_requested),
      cliLastStep: row.cli_last_step || '',
      cliChainDepth: Number(row.cli_chain_depth || 0),
      cliChainUpdatedAt: Number(row.cli_chain_updated_at || 0),
      createdAt: Number(row.created_at),
      lastSeenAt: Number(row.last_seen_at),
    };
  }

  function mapSession(row) {
    if (!row) return null;
    const base = mapSessionBase(row);
    const subs = getSubscriptions(row.conversation_id);
    return {
      ...base,
      channels: subs.map((s) => s.channel),
      topicIds: getTopicMemberIdsForSession(row.conversation_id),
    };
  }

  function buildDeliveryContext(now = Date.now()) {
    const sessionById = new Map();
    for (const row of db.prepare('SELECT * FROM sessions').all()) {
      const mapped = mapSessionBase(row);
      sessionById.set(mapped.conversationId, mapped);
    }

    const subsByChannel = new Map();
    for (const row of db.prepare('SELECT conversation_id, channel, last_seen_seq FROM subscriptions').all()) {
      let chMap = subsByChannel.get(row.channel);
      if (!chMap) {
        chMap = new Map();
        subsByChannel.set(row.channel, chMap);
      }
      chMap.set(row.conversation_id, Number(row.last_seen_seq || 0));
    }

    const topicMembersByTopic = new Map();
    for (const row of db.prepare('SELECT conversation_id, topic_id, last_seen_seq FROM topic_members').all()) {
      let tMap = topicMembersByTopic.get(row.topic_id);
      if (!tMap) {
        tMap = new Map();
        topicMembersByTopic.set(row.topic_id, tMap);
      }
      tMap.set(row.conversation_id, Number(row.last_seen_seq || 0));
    }

    return { sessionById, subsByChannel, topicMembersByTopic, now };
  }

  function ensureParentChannelSubTx(conversationId, channel, { unreadWindowMs = null, now = Date.now() } = {}) {
    const existingSub = db.prepare(
      'SELECT 1 FROM subscriptions WHERE conversation_id = ? AND channel = ?'
    ).get(conversationId, channel);
    if (existingSub) return;

    let initSeq;
    if (typeof unreadWindowMs === 'number' && unreadWindowMs >= 0) {
      const cutoff = now - unreadWindowMs;
      const initSeqRow = db.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE channel = ? AND topic_id IS NULL AND created_at < ?'
      ).get(channel, cutoff);
      initSeq = Number(initSeqRow?.max_seq || 0);
    } else {
      const headRow = db.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE channel = ? AND topic_id IS NULL'
      ).get(channel);
      initSeq = Number(headRow?.max_seq || 0);
    }
    db.prepare(
      'INSERT OR IGNORE INTO subscriptions (conversation_id, channel, last_seen_seq, joined_at) VALUES (?, ?, ?, ?)'
    ).run(conversationId, channel, initSeq, now);
  }

  function filterExistingSessionIds(memberIds) {
    if (!Array.isArray(memberIds)) return [];
    const seen = new Set();
    const out = [];
    for (const rawId of memberIds) {
      if (typeof rawId !== 'string') continue;
      const cid = rawId.trim();
      if (!cid || cid === 'human-ui' || seen.has(cid)) continue;
      seen.add(cid);
      if (getSessionRow(cid)) {
        out.push(cid);
      }
    }
    return out;
  }

  function generateTopicId() {
    for (let i = 0; i < 8; i++) {
      const candidate = `t-${crypto.randomBytes(4).toString('hex')}`;
      const existing = db.prepare('SELECT 1 FROM topics WHERE topic_id = ?').get(candidate);
      if (!existing) return candidate;
    }
    return `t-${Date.now().toString(16)}`;
  }

  function buildTopicsList({ channel = null, conversationId = null, includeArchived = false } = {}) {
    const targetChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : null;
    const topicRows = targetChannel
      ? db.prepare('SELECT * FROM topics WHERE channel = ?').all(targetChannel)
      : db.prepare('SELECT * FROM topics').all();

    if (topicRows.length === 0) return [];

    const filteredRows = includeArchived
      ? topicRows
      : topicRows.filter((r) => (r.status || 'open') !== 'archived');
    if (filteredRows.length === 0) return [];

    const topicSet = new Set(filteredRows.map((r) => r.topic_id));

    const membersMap = new Map();
    const memberRows = db.prepare(
      'SELECT topic_id, conversation_id FROM topic_members ORDER BY joined_at ASC'
    ).all();
    for (const mr of memberRows) {
      if (!topicSet.has(mr.topic_id)) continue;
      let list = membersMap.get(mr.topic_id);
      if (!list) {
        list = [];
        membersMap.set(mr.topic_id, list);
      }
      list.push(mr.conversation_id);
    }

    const statsMap = new Map();
    const statRows = db.prepare(`
      SELECT topic_id, COUNT(*) AS msg_count, COALESCE(MAX(seq), 0) AS latest_seq, MAX(created_at) AS last_msg_at
      FROM messages
      WHERE topic_id IS NOT NULL
      GROUP BY topic_id
    `).all();
    for (const sr of statRows) {
      if (!topicSet.has(sr.topic_id)) continue;
      statsMap.set(sr.topic_id, sr);
    }

    const lastMsgStmt = db.prepare(
      'SELECT body, sender_alias FROM messages WHERE topic_id = ? AND seq = ?'
    );
    const statusOrder = { open: 0, resolved: 1, archived: 2 };
    const cleanConvId = typeof conversationId === 'string' ? conversationId.trim() : '';

    return filteredRows
      .map((row) => {
        const members = membersMap.get(row.topic_id) || [];
        const stat = statsMap.get(row.topic_id);
        const latestSeq = Number(stat?.latest_seq || 0);
        const lastMsg = latestSeq > 0 ? lastMsgStmt.get(row.topic_id, latestSeq) : null;
        const previewRaw = typeof lastMsg?.body === 'string' ? lastMsg.body.replace(/\s+/g, ' ').trim() : '';
        const item = {
          topicId: row.topic_id,
          channel: row.channel,
          title: row.title,
          status: row.status || 'open',
          createdBy: row.created_by || '',
          createdByAlias: row.created_by_alias || '',
          resolution: row.resolution || '',
          createdAt: Number(row.created_at),
          updatedAt: Number(row.updated_at),
          memberIds: members,
          messageCount: Number(stat?.msg_count || 0),
          latestSeq,
          lastMessageAt: stat?.last_msg_at !== null && stat?.last_msg_at !== undefined ? Number(stat.last_msg_at) : null,
          lastMessagePreview: previewRaw.length > 120 ? `${previewRaw.slice(0, 120)}…` : previewRaw,
          lastSenderAlias: lastMsg?.sender_alias || '',
        };
        if (cleanConvId) {
          item.isMember = members.includes(cleanConvId);
        }
        return item;
      })
      .sort((a, b) => {
        const sDiff = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
        if (sDiff !== 0) return sDiff;
        const tDiff = (b.updatedAt || 0) - (a.updatedAt || 0);
        if (tDiff !== 0) return tDiff;
        return a.topicId.localeCompare(b.topicId);
      });
  }

  function getTopicById(topicId, conversationId = null) {
    const cleanId = typeof topicId === 'string' ? topicId.trim() : '';
    if (!cleanId) return null;
    const row = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanId);
    if (!row) return null;
    const allForChan = buildTopicsList({ channel: row.channel, conversationId, includeArchived: true });
    return allForChan.find((t) => t.topicId === cleanId) || null;
  }

  function ensureSessionTx({
    conversationId,
    workspace = '',
    cwd = '',
    modelName = '',
    alias = '',
    lastUserInput = '',
    resetStopCount = false,
    autoSubscribeDefault = true,
    initialUnreadWindowMs = DEFAULT_UNREAD_WINDOW_MS,
    runState = null,
    runtime = undefined,
    cliManaged = undefined,
    cliAutoWake = undefined,
    cliPermissionMode = undefined,
    cliModel = undefined,
  }) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    const now = Date.now();
    const primaryWs = extractPrimaryWorkspace(workspace, '');
    const cwdStr = typeof cwd === 'string' ? cwd.trim() : '';
    const hasLocation = Boolean(primaryWs || cwdStr);
    const derivedChannel = hasLocation ? deriveDefaultChannel(primaryWs, cwdStr) : 'global';
    const existing = getSessionRow(id);
    const explicitAlias = typeof alias === 'string' ? alias.trim().slice(0, 48) : '';
    const validRunState = (runState === 'running' || runState === 'idle') ? runState : null;
    const validRuntime = (runtime === 'cli' || runtime === 'desktop') ? runtime : null;
    const validPerm = (cliPermissionMode === 'safe' || cliPermissionMode === 'auto_all') ? cliPermissionMode : null;
    const gitCtx = hasLocation
      ? detectGitContext(primaryWs || cwdStr)
      : {
          gitBranch: existing?.git_branch || '',
          gitWorktree: existing?.git_worktree || '',
        };

    if (!existing) {
      const finalAlias = explicitAlias || `sess-${id.slice(0, 6)}`;
      const insertRunState = validRunState || 'running';
      const cleanLastInput = typeof lastUserInput === 'string' ? lastUserInput.slice(0, 500) : '';
      const initialTaskSummary = extractCleanTaskSummary(lastUserInput);
      const insertRuntime = validRuntime || 'desktop';
      const insertCliManaged = cliManaged ? 1 : 0;
      const insertCliAutoWake = typeof cliAutoWake === 'boolean' ? (cliAutoWake ? 1 : 0) : 0;
      const insertCliPerm = validPerm || 'safe';
      const insertCliModel = typeof cliModel === 'string' ? cliModel.trim() : '';
      db.prepare(`
        INSERT INTO sessions (
          conversation_id, alias, workspace, cwd, model_name, default_channel,
          last_user_input, task_summary, last_edited_files, stop_continue_count, run_state,
          git_branch, git_worktree, runtime, cli_managed, cli_auto_wake, cli_permission_mode, cli_model,
          created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        finalAlias,
        primaryWs,
        cwdStr,
        typeof modelName === 'string' ? modelName.trim() : '',
        derivedChannel,
        cleanLastInput,
        initialTaskSummary,
        insertRunState,
        gitCtx.gitBranch,
        gitCtx.gitWorktree,
        insertRuntime,
        insertCliManaged,
        insertCliAutoWake,
        insertCliPerm,
        insertCliModel,
        now,
        now
      );
    } else {
      const nextAlias = explicitAlias || existing.alias;
      const nextWs = primaryWs || existing.workspace;
      const nextCwd = cwdStr || existing.cwd;
      const nextModel = (typeof modelName === 'string' && modelName.trim()) ? modelName.trim() : existing.model_name;
      const nextDefaultChannel = hasLocation
        ? (derivedChannel !== 'global' || existing.default_channel === 'global' ? derivedChannel : existing.default_channel)
        : existing.default_channel;
      const nextLastInput = (typeof lastUserInput === 'string' && lastUserInput.trim())
        ? lastUserInput.trim().slice(0, 500)
        : existing.last_user_input;
      const extractedSummary = extractCleanTaskSummary(lastUserInput);
      const nextTaskSummary = extractedSummary || (existing.task_summary || '');
      const nextStopCount = resetStopCount ? 0 : Number(existing.stop_continue_count || 0);
      const nextRunState = validRunState || existing.run_state || 'idle';
      const nextRuntime = validRuntime || existing.runtime || 'desktop';
      const nextCliManaged = typeof cliManaged === 'boolean'
        ? (cliManaged ? 1 : Number(existing.cli_managed || 0))
        : Number(existing.cli_managed || 0);
      // Preserve explicit user-toggled cli_auto_wake on existing sessions (never overwrite from hooks!)
      const nextCliAutoWake = (existing.runtime !== 'cli' && validRuntime === 'cli' && typeof cliAutoWake === 'boolean')
        ? (cliAutoWake ? 1 : 0)
        : Number(existing.cli_auto_wake || 0);
      const nextCliPerm = validPerm || existing.cli_permission_mode || 'safe';
      const nextCliModel = (typeof cliModel === 'string' && cliModel.trim())
        ? cliModel.trim()
        : (existing.cli_model || '');

      db.prepare(`
        UPDATE sessions
        SET alias = ?, workspace = ?, cwd = ?, model_name = ?, default_channel = ?,
            last_user_input = ?, task_summary = ?, stop_continue_count = ?, run_state = ?,
            git_branch = ?, git_worktree = ?,
            runtime = ?, cli_managed = ?, cli_auto_wake = ?, cli_permission_mode = ?, cli_model = ?,
            last_seen_at = ?
        WHERE conversation_id = ?
      `).run(
        nextAlias,
        nextWs,
        nextCwd,
        nextModel,
        nextDefaultChannel,
        nextLastInput,
        nextTaskSummary,
        nextStopCount,
        nextRunState,
        gitCtx.gitBranch,
        gitCtx.gitWorktree,
        nextRuntime,
        nextCliManaged,
        nextCliAutoWake,
        nextCliPerm,
        nextCliModel,
        now,
        id
      );
    }

    const row = getSessionRow(id);
    if (autoSubscribeDefault) {
      const subCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM subscriptions WHERE conversation_id = ?').get(id);
      const upgradedFromGlobal = Boolean(existing && existing.default_channel === 'global' && row.default_channel !== 'global');
      if (Number(subCountRow?.cnt || 0) === 0 || upgradedFromGlobal) {
        ensureParentChannelSubTx(id, row.default_channel, {
          unreadWindowMs: initialUnreadWindowMs,
          now,
        });
      }
    }

    return mapSession(row);
  }

  function computeSafeCursor(channel, conversationId, alias, currentSeq, maxSeq, deliveredSeqs) {
    if (maxSeq <= currentSeq) return currentSeq;
    const rows = db.prepare(`
      SELECT seq FROM messages
      WHERE channel = ? AND topic_id IS NULL AND seq > ? AND seq <= ? AND sender_id != ?
        AND (to_session IS NULL OR to_session = '' OR to_session = ? OR LOWER(to_session) = LOWER(?))
      ORDER BY seq ASC
    `).all(channel, currentSeq, maxSeq, conversationId, conversationId, alias);
    for (const row of rows) {
      const seq = Number(row.seq);
      if (!deliveredSeqs.has(seq)) {
        return Math.max(currentSeq, seq - 1);
      }
    }
    return maxSeq;
  }

  function computeSafeTopicCursor(topicId, conversationId, alias, currentSeq, maxSeq, deliveredSeqs) {
    if (maxSeq <= currentSeq) return currentSeq;
    const rows = db.prepare(`
      SELECT seq FROM messages
      WHERE topic_id = ? AND seq > ? AND seq <= ? AND sender_id != ?
        AND (to_session IS NULL OR to_session = '' OR to_session = ? OR LOWER(to_session) = LOWER(?))
      ORDER BY seq ASC
    `).all(topicId, currentSeq, maxSeq, conversationId, conversationId, alias);
    for (const row of rows) {
      const seq = Number(row.seq);
      if (!deliveredSeqs.has(seq)) {
        return Math.max(currentSeq, seq - 1);
      }
    }
    return maxSeq;
  }

  function syncChannelSubscriptionsTx(channel, memberIds, {
    removeDeselected = true,
    unreadWindowMs = DEFAULT_UNREAD_WINDOW_MS,
    now = Date.now(),
  } = {}) {
    const validIds = filterExistingSessionIds(memberIds);
    const validSet = new Set(validIds);
    if (removeDeselected) {
      const existingSubs = db.prepare(
        'SELECT conversation_id FROM subscriptions WHERE channel = ?'
      ).all(channel);
      for (const row of existingSubs) {
        if (validSet.has(row.conversation_id)) continue;
        db.prepare('DELETE FROM subscriptions WHERE conversation_id = ? AND channel = ?')
          .run(row.conversation_id, channel);
        db.prepare(
          'DELETE FROM topic_members WHERE conversation_id = ? AND topic_id IN (SELECT topic_id FROM topics WHERE channel = ?)'
        ).run(row.conversation_id, channel);
      }
    }
    for (const cid of validIds) {
      ensureParentChannelSubTx(cid, channel, { unreadWindowMs, now });
    }
    return db.prepare(
      'SELECT conversation_id FROM subscriptions WHERE channel = ? ORDER BY joined_at ASC, conversation_id ASC'
    ).all(channel).map((r) => r.conversation_id);
  }

  function advanceCursorsForMessages(conversationId, alias, messages, {
    safeChannel = true,
    safeTopic = true,
  } = {}) {
    if (!conversationId || !Array.isArray(messages) || messages.length === 0) return;
    const perChannel = new Map();
    const perTopic = new Map();

    for (const msg of messages) {
      const targetMap = msg.topicId ? perTopic : perChannel;
      const key = msg.topicId || msg.channel;
      let entry = targetMap.get(key);
      if (!entry) {
        entry = { maxSeq: 0, seqs: new Set() };
        targetMap.set(key, entry);
      }
      if (msg.seq > entry.maxSeq) entry.maxSeq = msg.seq;
      entry.seqs.add(msg.seq);
    }

    if (perChannel.size > 0) {
      const subStmt = db.prepare(
        'SELECT last_seen_seq FROM subscriptions WHERE conversation_id = ? AND channel = ?'
      );
      const updateSubStmt = db.prepare(
        'UPDATE subscriptions SET last_seen_seq = MAX(last_seen_seq, ?) WHERE conversation_id = ? AND channel = ?'
      );
      for (const [ch, entry] of perChannel.entries()) {
        const sub = subStmt.get(conversationId, ch);
        if (!sub) continue;
        const targetSeq = safeChannel
          ? computeSafeCursor(ch, conversationId, alias, Number(sub.last_seen_seq), entry.maxSeq, entry.seqs)
          : entry.maxSeq;
        updateSubStmt.run(targetSeq, conversationId, ch);
      }
    }

    if (perTopic.size > 0) {
      const tmStmt = db.prepare(
        'SELECT last_seen_seq FROM topic_members WHERE conversation_id = ? AND topic_id = ?'
      );
      const updateTmStmt = db.prepare(
        'UPDATE topic_members SET last_seen_seq = MAX(last_seen_seq, ?) WHERE conversation_id = ? AND topic_id = ?'
      );
      for (const [tid, entry] of perTopic.entries()) {
        const tm = tmStmt.get(conversationId, tid);
        if (!tm) continue;
        const targetSeq = safeTopic
          ? computeSafeTopicCursor(tid, conversationId, alias, Number(tm.last_seen_seq), entry.maxSeq, entry.seqs)
          : entry.maxSeq;
        updateTmStmt.run(targetSeq, conversationId, tid);
      }
    }
  }

  function upsertSession(params) {
    return withTx(() => ensureSessionTx(params));
  }

  function joinChannel({ conversationId, channel, alias, workspace, cwd }) {
    return withTx(() => {
      const session = ensureSessionTx({
        conversationId,
        workspace,
        cwd,
        alias,
        autoSubscribeDefault: true,
      });
      const targetChannel = (typeof channel === 'string' && channel.trim())
        ? sanitizeChannel(channel)
        : session.defaultChannel;
      const now = Date.now();
      const existingSub = db.prepare(
        'SELECT last_seen_seq FROM subscriptions WHERE conversation_id = ? AND channel = ?'
      ).get(conversationId, targetChannel);

      if (!existingSub) {
        db.prepare(
          'INSERT INTO subscriptions (conversation_id, channel, last_seen_seq, joined_at) VALUES (?, ?, 0, ?)'
        ).run(conversationId, targetChannel, now);
      }

      const recentRows = db.prepare(
        'SELECT * FROM messages WHERE channel = ? AND topic_id IS NULL ORDER BY seq DESC LIMIT 10'
      ).all(targetChannel).reverse();

      const maxSeqRow = db.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE channel = ? AND topic_id IS NULL'
      ).get(targetChannel);
      const maxSeq = Number(maxSeqRow?.max_seq || 0);
      let nextCursor = maxSeq;
      if (existingSub) {
        const currentSeq = Number(existingSub.last_seen_seq);
        const deliveredSeqs = new Set(recentRows.map((r) => Number(r.seq)));
        nextCursor = computeSafeCursor(
          targetChannel,
          conversationId,
          session.alias,
          currentSeq,
          maxSeq,
          deliveredSeqs
        );
      }
      db.prepare(
        'UPDATE subscriptions SET last_seen_seq = MAX(last_seen_seq, ?) WHERE conversation_id = ? AND channel = ?'
      ).run(nextCursor, conversationId, targetChannel);

      const updatedSession = mapSession(getSessionRow(conversationId));
      return {
        session: updatedSession,
        channel: targetChannel,
        channels: updatedSession.channels,
        activePeers: getActivePeers(targetChannel, conversationId),
        recentMessages: recentRows.map((r) => mapMessageRow(r)),
        dbPath,
      };
    });
  }

  function leaveChannel({ conversationId, channel }) {
    return withTx(() => {
      const id = typeof conversationId === 'string' ? conversationId.trim() : '';
      if (!id) throw new Error('conversationId is required');
      const targetChannel = sanitizeChannel(channel);
      db.prepare('DELETE FROM subscriptions WHERE conversation_id = ? AND channel = ?').run(id, targetChannel);
      db.prepare(
        'DELETE FROM topic_members WHERE conversation_id = ? AND topic_id IN (SELECT topic_id FROM topics WHERE channel = ?)'
      ).run(id, targetChannel);
      const remaining = getSubscriptions(id).map((s) => s.channel);
      return {
        conversationId: id,
        left: targetChannel,
        channels: remaining,
        dbPath,
      };
    });
  }

  function createChannel({
    displayName,
    channel,
    description = '',
    memberIds,
    createdBy = 'human-ui',
  } = {}) {
    const cleanDisplay = typeof displayName === 'string' ? displayName.trim().slice(0, 64) : '';
    if (!cleanDisplay) {
      throw new Error('displayName must be a non-empty string');
    }
    const targetChannel = (typeof channel === 'string' && channel.trim())
      ? sanitizeChannel(channel)
      : deriveCustomChannelId(cleanDisplay);
    if (targetChannel === 'global') {
      throw new Error('Channel name "global" is reserved');
    }
    const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 240) : '';
    const cleanCreatedBy = (typeof createdBy === 'string' && createdBy.trim()) ? createdBy.trim() : 'human-ui';

    return withTx(() => {
      const now = Date.now();
      db.prepare(`
        INSERT INTO channels_meta (channel, display_name, description, archived, created_by, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(channel) DO UPDATE SET
          display_name = excluded.display_name,
          description = excluded.description,
          archived = 0,
          updated_at = excluded.updated_at
      `).run(targetChannel, cleanDisplay, cleanDesc, cleanCreatedBy, now, now);

      const finalMembers = syncChannelSubscriptionsTx(targetChannel, memberIds ?? [], {
        removeDeselected: Array.isArray(memberIds),
        unreadWindowMs: DEFAULT_UNREAD_WINDOW_MS,
        now,
      });
      const metaRow = db.prepare('SELECT * FROM channels_meta WHERE channel = ?').get(targetChannel);
      return {
        channel: targetChannel,
        displayName: metaRow.display_name,
        description: metaRow.description,
        archived: Boolean(metaRow.archived),
        isCustom: true,
        createdBy: metaRow.created_by,
        createdAt: Number(metaRow.created_at),
        updatedAt: Number(metaRow.updated_at),
        memberIds: finalMembers,
        dbPath,
      };
    });
  }

  function updateChannelMeta({ channel, displayName, description, archived } = {}) {
    const targetChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : '';
    if (!targetChannel) {
      throw new Error('channel is required');
    }
    return withTx(() => {
      const now = Date.now();
      const existing = db.prepare('SELECT * FROM channels_meta WHERE channel = ?').get(targetChannel);
      const nextDisplayName = displayName !== undefined
        ? String(displayName ?? '').trim().slice(0, 64)
        : (existing?.display_name ?? '');
      const nextDescription = description !== undefined
        ? String(description ?? '').trim().slice(0, 240)
        : (existing?.description ?? '');
      const nextArchived = archived !== undefined ? (archived ? 1 : 0) : Number(existing?.archived || 0);

      if (!existing) {
        db.prepare(`
          INSERT INTO channels_meta (channel, display_name, description, archived, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'human-ui', ?, ?)
        `).run(targetChannel, nextDisplayName, nextDescription, nextArchived, now, now);
      } else {
        db.prepare(`
          UPDATE channels_meta
          SET display_name = ?, description = ?, archived = ?, updated_at = ?
          WHERE channel = ?
        `).run(nextDisplayName, nextDescription, nextArchived, now, targetChannel);
      }
      const row = db.prepare('SELECT * FROM channels_meta WHERE channel = ?').get(targetChannel);
      return {
        channel: targetChannel,
        displayName: row.display_name,
        description: row.description,
        archived: Boolean(row.archived),
        isCustom: targetChannel !== 'global' && !targetChannel.startsWith('ws:'),
        createdBy: row.created_by,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        dbPath,
      };
    });
  }

  function setChannelMembers({ channel, memberIds } = {}) {
    const targetChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : '';
    if (!targetChannel) {
      throw new Error('channel is required');
    }
    if (!Array.isArray(memberIds)) {
      throw new Error('memberIds must be an array');
    }
    return withTx(() => {
      const now = Date.now();
      const finalMembers = syncChannelSubscriptionsTx(targetChannel, memberIds, {
        removeDeselected: true,
        unreadWindowMs: DEFAULT_UNREAD_WINDOW_MS,
        now,
      });
      db.prepare('UPDATE channels_meta SET updated_at = ? WHERE channel = ?').run(now, targetChannel);
      return {
        channel: targetChannel,
        memberIds: finalMembers,
        dbPath,
      };
    });
  }

  function createTopic({
    channel,
    title,
    memberIds,
    initialMessage,
    createdBy = 'human-ui',
    createdByAlias,
    workspace,
    cwd,
  } = {}) {
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 80) : '';
    if (!cleanTitle) {
      throw new Error('Topic title must be a non-empty string');
    }
    const rawCreatedBy = (typeof createdBy === 'string' && createdBy.trim()) ? createdBy.trim() : 'human-ui';
    const isHuman = rawCreatedBy === 'human-ui';

    return withTx(() => {
      let creatorSession = null;
      if (!isHuman) {
        creatorSession = ensureSessionTx({
          conversationId: rawCreatedBy,
          workspace,
          cwd,
          autoSubscribeDefault: true,
        });
      }
      const explicitAlias = (typeof createdByAlias === 'string' && createdByAlias.trim())
        ? createdByAlias.trim().slice(0, 48)
        : '';
      const creatorAlias = explicitAlias || (creatorSession ? creatorSession.alias : '人工调度');

      let targetChannel;
      if (typeof channel === 'string' && channel.trim()) {
        targetChannel = sanitizeChannel(channel);
      } else if (creatorSession) {
        const nonGlobalSub = db.prepare(`
          SELECT channel FROM subscriptions
          WHERE conversation_id = ? AND channel != 'global'
          ORDER BY joined_at DESC LIMIT 1
        `).get(rawCreatedBy);
        targetChannel = nonGlobalSub ? nonGlobalSub.channel : creatorSession.defaultChannel;
      } else {
        targetChannel = 'global';
      }

      const topicId = generateTopicId();
      const now = Date.now();
      db.prepare(`
        INSERT INTO topics (topic_id, channel, title, status, created_by, created_by_alias, resolution, created_at, updated_at)
        VALUES (?, ?, ?, 'open', ?, ?, '', ?, ?)
      `).run(topicId, targetChannel, cleanTitle, rawCreatedBy, creatorAlias, now, now);

      const finalMembers = filterExistingSessionIds(memberIds || []);
      if (!isHuman && !finalMembers.includes(rawCreatedBy)) {
        finalMembers.push(rawCreatedBy);
      }

      const addMemberStmt = db.prepare(
        'INSERT OR IGNORE INTO topic_members (conversation_id, topic_id, last_seen_seq, joined_at) VALUES (?, ?, 0, ?)'
      );
      for (const cid of finalMembers) {
        ensureParentChannelSubTx(cid, targetChannel, { unreadWindowMs: null, now });
        addMemberStmt.run(cid, topicId, now);
      }

      if (typeof initialMessage === 'string' && initialMessage.trim()) {
        const cleanBody = truncateBody(initialMessage);
        const info = db.prepare(`
          INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, body, created_at)
          VALUES (?, ?, ?, ?, NULL, 'msg', 'normal', ?, ?)
        `).run(targetChannel, topicId, rawCreatedBy, creatorAlias, cleanBody, now);
        pruneMessagesIfNeeded(Number(info.lastInsertRowid), now);
      }

      const topicObj = getTopicById(topicId, isHuman ? null : rawCreatedBy);
      return {
        ...topicObj,
        dbPath,
      };
    });
  }

  function setTopicMembers({ topicId, memberIds } = {}) {
    const cleanTopicId = typeof topicId === 'string' ? topicId.trim() : '';
    if (!cleanTopicId) {
      throw new Error('topicId is required');
    }
    if (!Array.isArray(memberIds)) {
      throw new Error('memberIds must be an array');
    }
    return withTx(() => {
      const topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
      if (!topicRow) {
        throw new Error(`Topic not found: ${cleanTopicId}`);
      }
      const validIds = filterExistingSessionIds(memberIds);
      const validSet = new Set(validIds);
      const now = Date.now();

      const existingRows = db.prepare(
        'SELECT conversation_id FROM topic_members WHERE topic_id = ?'
      ).all(cleanTopicId);
      for (const row of existingRows) {
        if (!validSet.has(row.conversation_id)) {
          db.prepare('DELETE FROM topic_members WHERE conversation_id = ? AND topic_id = ?')
            .run(row.conversation_id, cleanTopicId);
        }
      }

      const insertStmt = db.prepare(
        'INSERT OR IGNORE INTO topic_members (conversation_id, topic_id, last_seen_seq, joined_at) VALUES (?, ?, 0, ?)'
      );
      for (const cid of validIds) {
        ensureParentChannelSubTx(cid, topicRow.channel, { unreadWindowMs: null, now });
        insertStmt.run(cid, cleanTopicId, now);
      }

      db.prepare('UPDATE topics SET updated_at = ? WHERE topic_id = ?').run(now, cleanTopicId);
      const topicObj = getTopicById(cleanTopicId);
      return {
        ...topicObj,
        dbPath,
      };
    });
  }

  function joinTopic({ conversationId, topicId, alias, workspace, cwd } = {}) {
    const cleanTopicId = typeof topicId === 'string' ? topicId.trim() : '';
    if (!cleanTopicId) {
      throw new Error('topicId is required');
    }
    return withTx(() => {
      const session = ensureSessionTx({
        conversationId,
        workspace,
        cwd,
        alias,
        autoSubscribeDefault: true,
      });
      const topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
      if (!topicRow) {
        throw new Error(`Topic not found: ${cleanTopicId}`);
      }
      const now = Date.now();
      ensureParentChannelSubTx(session.conversationId, topicRow.channel, { unreadWindowMs: null, now });

      const existingMember = db.prepare(
        'SELECT last_seen_seq FROM topic_members WHERE conversation_id = ? AND topic_id = ?'
      ).get(session.conversationId, cleanTopicId);

      if (!existingMember) {
        db.prepare(
          'INSERT INTO topic_members (conversation_id, topic_id, last_seen_seq, joined_at) VALUES (?, ?, 0, ?)'
        ).run(session.conversationId, cleanTopicId, now);
      }

      const recentRows = db.prepare(`
        SELECT m.*, t.title AS topic_title
        FROM messages m
        LEFT JOIN topics t ON t.topic_id = m.topic_id
        WHERE m.topic_id = ?
        ORDER BY m.seq DESC LIMIT 10
      `).all(cleanTopicId).reverse();

      const maxSeqRow = db.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE topic_id = ?'
      ).get(cleanTopicId);
      const maxSeq = Number(maxSeqRow?.max_seq || 0);
      let nextCursor = maxSeq;
      if (existingMember) {
        const currentSeq = Number(existingMember.last_seen_seq);
        const deliveredSeqs = new Set(recentRows.map((r) => Number(r.seq)));
        nextCursor = computeSafeTopicCursor(
          cleanTopicId,
          session.conversationId,
          session.alias,
          currentSeq,
          maxSeq,
          deliveredSeqs
        );
      }
      db.prepare(
        'UPDATE topic_members SET last_seen_seq = MAX(last_seen_seq, ?) WHERE conversation_id = ? AND topic_id = ?'
      ).run(nextCursor, session.conversationId, cleanTopicId);

      const updatedSession = mapSession(getSessionRow(session.conversationId));
      const topic = getTopicById(cleanTopicId, session.conversationId);
      return {
        session: updatedSession,
        topic,
        channel: topicRow.channel,
        channels: updatedSession.channels,
        topicIds: updatedSession.topicIds,
        activePeers: getActiveTopicPeers(cleanTopicId, session.conversationId),
        recentMessages: recentRows.map((r) => mapMessageRow(r)),
        dbPath,
      };
    });
  }

  function leaveTopic({ conversationId, topicId } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    const cleanTopicId = typeof topicId === 'string' ? topicId.trim() : '';
    if (!cleanTopicId) throw new Error('topicId is required');

    return withTx(() => {
      db.prepare('DELETE FROM topic_members WHERE conversation_id = ? AND topic_id = ?')
        .run(id, cleanTopicId);
      const remainingTopicIds = getTopicMemberIdsForSession(id);
      return {
        conversationId: id,
        leftTopicId: cleanTopicId,
        topicId: cleanTopicId,
        topic: getTopicById(cleanTopicId, id),
        topicIds: remainingTopicIds,
        dbPath,
      };
    });
  }

  function updateTopic({
    topicId,
    title,
    status,
    resolution,
    announceToChannel = false,
    actorId = 'human-ui',
    actorAlias,
  } = {}) {
    const cleanTopicId = typeof topicId === 'string' ? topicId.trim() : '';
    if (!cleanTopicId) {
      throw new Error('topicId is required');
    }
    let cleanStatus = null;
    if (status !== undefined) {
      cleanStatus = typeof status === 'string' ? status.trim() : '';
      if (!['open', 'resolved', 'archived'].includes(cleanStatus)) {
        throw new Error('Invalid topic status: must be open, resolved, or archived');
      }
    }

    return withTx(() => {
      const row = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
      if (!row) {
        throw new Error(`Topic not found: ${cleanTopicId}`);
      }
      let nextTitle = row.title;
      if (title !== undefined) {
        const trimmedTitle = typeof title === 'string' ? title.trim().slice(0, 80) : '';
        if (!trimmedTitle) {
          throw new Error('Topic title must be a non-empty string');
        }
        nextTitle = trimmedTitle;
      }
      const nextStatus = cleanStatus !== null ? cleanStatus : (row.status || 'open');
      const nextResolution = resolution !== undefined
        ? (typeof resolution === 'string' ? resolution.trim().slice(0, 500) : '')
        : (row.resolution || '');

      const now = Date.now();
      db.prepare(`
        UPDATE topics
        SET title = ?, status = ?, resolution = ?, updated_at = ?
        WHERE topic_id = ?
      `).run(nextTitle, nextStatus, nextResolution, now, cleanTopicId);

      const cleanActorId = (typeof actorId === 'string' && actorId.trim()) ? actorId.trim() : 'human-ui';
      let announcedSeq = null;
      if (announceToChannel && nextStatus === 'resolved') {
        let cleanActorAlias = (typeof actorAlias === 'string' && actorAlias.trim())
          ? actorAlias.trim().slice(0, 48)
          : '';
        if (!cleanActorAlias) {
          if (cleanActorId === 'human-ui') {
            cleanActorAlias = '人工调度';
          } else {
            const actorRow = getSessionRow(cleanActorId);
            cleanActorAlias = actorRow ? actorRow.alias : `sess-${cleanActorId.slice(0, 6)}`;
          }
        }
        const announceBody = `话题「${nextTitle}」已解决${nextResolution ? `：${nextResolution}` : ''}`;
        const info = db.prepare(`
          INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, body, created_at)
          VALUES (?, NULL, ?, ?, NULL, 'status', 'normal', ?, ?)
        `).run(row.channel, cleanActorId, cleanActorAlias, truncateBody(announceBody), now);
        announcedSeq = Number(info.lastInsertRowid);
        pruneMessagesIfNeeded(announcedSeq, now);
      }

      const topic = getTopicById(cleanTopicId, cleanActorId === 'human-ui' ? null : cleanActorId);
      return {
        topic,
        announcedSeq,
        dbPath,
      };
    });
  }

  function listTopics({ channel = null, conversationId = null, includeArchived = false } = {}) {
    return withTx(() => ({
      topics: buildTopicsList({
        channel,
        conversationId,
        includeArchived: Boolean(includeArchived),
      }),
      channelFilter: (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : null,
      dbPath,
    }));
  }

  function pruneMessagesIfNeeded(newSeq, now) {
    if (newSeq % 200 !== 0) return;
    const expireAt = now - RETENTION_MS;
    db.prepare('DELETE FROM messages WHERE created_at < ?').run(expireAt);
    const cutoffRow = db.prepare(
      'SELECT seq FROM messages ORDER BY seq DESC LIMIT 1 OFFSET ?'
    ).get(MAX_MESSAGES_KEEP);
    if (cutoffRow) {
      db.prepare('DELETE FROM messages WHERE seq <= ?').run(Number(cutoffRow.seq));
    }
    db.prepare('DELETE FROM message_acks WHERE seq NOT IN (SELECT seq FROM messages)').run();
  }

  function publishMessage({
    conversationId,
    channel,
    topicId = null,
    body,
    to = null,
    priority = 'normal',
    kind = 'msg',
    requireAck = false,
    workspace,
    cwd,
  }) {
    return withTx(() => {
      const session = ensureSessionTx({
        conversationId,
        workspace,
        cwd,
        autoSubscribeDefault: true,
      });

      const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
      let topicRow = null;
      let targetChannel;

      if (cleanTopicId) {
        topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
        if (!topicRow) {
          throw new Error(`Topic not found: ${cleanTopicId}`);
        }
        if (typeof channel === 'string' && channel.trim()) {
          const requestedChannel = sanitizeChannel(channel);
          if (requestedChannel !== topicRow.channel) {
            throw new Error(`Topic ${cleanTopicId} belongs to channel ${topicRow.channel}, not ${requestedChannel}`);
          }
        }
        targetChannel = topicRow.channel;
      } else if (typeof channel === 'string' && channel.trim()) {
        targetChannel = sanitizeChannel(channel);
      } else {
        const nonGlobalSub = db.prepare(`
          SELECT channel FROM subscriptions
          WHERE conversation_id = ? AND channel != 'global'
          ORDER BY joined_at DESC LIMIT 1
        `).get(conversationId);
        targetChannel = nonGlobalSub ? nonGlobalSub.channel : session.defaultChannel;
      }

      const now = Date.now();
      ensureParentChannelSubTx(conversationId, targetChannel, { unreadWindowMs: null, now });

      if (topicRow) {
        const existingTm = db.prepare(
          'SELECT last_seen_seq FROM topic_members WHERE conversation_id = ? AND topic_id = ?'
        ).get(conversationId, cleanTopicId);
        if (!existingTm) {
          const preTopicMax = db.prepare(
            'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE topic_id = ?'
          ).get(cleanTopicId);
          db.prepare(
            'INSERT OR IGNORE INTO topic_members (conversation_id, topic_id, last_seen_seq, joined_at) VALUES (?, ?, ?, ?)'
          ).run(conversationId, cleanTopicId, Number(preTopicMax?.max_seq || 0), now);
        }
      }

      const prioVal = priority === 'urgent' ? 'urgent' : 'normal';
      const kindVal = (typeof kind === 'string' && kind.trim()) ? kind.trim().slice(0, 32) : 'msg';
      const toVal = (typeof to === 'string' && to.trim()) ? to.trim().slice(0, 64) : null;
      const requireAckFlag = Boolean(requireAck);
      const cleanBody = truncateBody(body);

      const info = db.prepare(`
        INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, require_ack, body, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(targetChannel, cleanTopicId, conversationId, session.alias, toVal, kindVal, prioVal, requireAckFlag ? 1 : 0, cleanBody, now);

      const newSeq = Number(info.lastInsertRowid);
      db.prepare('UPDATE sessions SET last_seen_at = ? WHERE conversation_id = ?').run(now, conversationId);
      if (topicRow) {
        db.prepare('UPDATE topics SET updated_at = ? WHERE topic_id = ?').run(now, cleanTopicId);
      }

      pruneMessagesIfNeeded(newSeq, now);

      return {
        seq: newSeq,
        channel: targetChannel,
        topicId: cleanTopicId,
        topicTitle: topicRow ? topicRow.title : null,
        senderId: conversationId,
        senderAlias: session.alias,
        to: toVal,
        priority: prioVal,
        kind: kindVal,
        requireAck: requireAckFlag,
        acks: [],
        activePeers: topicRow
          ? getActiveTopicPeers(cleanTopicId, conversationId)
          : getActivePeers(targetChannel, conversationId),
        dbPath,
      };
    });
  }

  function publishHumanMessage({
    channel,
    topicId = null,
    body,
    to = null,
    priority = 'normal',
    kind = 'msg',
    requireAck = false,
    senderAlias = '人工调度',
  } = {}) {
    if (typeof body !== 'string' || !body.trim()) {
      throw new Error('body must be a non-empty string');
    }
    return withTx(() => {
      const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
      let topicRow = null;
      let targetChannel;

      if (cleanTopicId) {
        topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
        if (!topicRow) {
          throw new Error(`Topic not found: ${cleanTopicId}`);
        }
        if (typeof channel === 'string' && channel.trim()) {
          const requestedChannel = sanitizeChannel(channel);
          if (requestedChannel !== topicRow.channel) {
            throw new Error(`Topic ${cleanTopicId} belongs to channel ${topicRow.channel}, not ${requestedChannel}`);
          }
        }
        targetChannel = topicRow.channel;
      } else {
        targetChannel = (typeof channel === 'string' && channel.trim())
          ? sanitizeChannel(channel)
          : 'global';
      }

      const cleanAlias = (typeof senderAlias === 'string' && senderAlias.trim())
        ? senderAlias.trim().slice(0, 48)
        : '人工调度';
      const prioVal = priority === 'urgent' ? 'urgent' : 'normal';
      const kindVal = (typeof kind === 'string' && kind.trim()) ? kind.trim().slice(0, 32) : 'msg';
      const toVal = (typeof to === 'string' && to.trim()) ? to.trim().slice(0, 64) : null;
      const requireAckFlag = Boolean(requireAck);
      const cleanBody = truncateBody(body);
      const now = Date.now();

      const info = db.prepare(`
        INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, require_ack, body, created_at)
        VALUES (?, ?, 'human-ui', ?, ?, ?, ?, ?, ?, ?)
      `).run(targetChannel, cleanTopicId, cleanAlias, toVal, kindVal, prioVal, requireAckFlag ? 1 : 0, cleanBody, now);

      const newSeq = Number(info.lastInsertRowid);
      if (topicRow) {
        db.prepare('UPDATE topics SET updated_at = ? WHERE topic_id = ?').run(now, cleanTopicId);
      }
      pruneMessagesIfNeeded(newSeq, now);
      const delivery = computeMessageDelivery(
        {
          seq: newSeq,
          channel: targetChannel,
          topicId: cleanTopicId,
          senderId: 'human-ui',
          toSession: toVal,
        },
        buildDeliveryContext(now)
      );

      return {
        seq: newSeq,
        channel: targetChannel,
        topicId: cleanTopicId,
        topicTitle: topicRow ? topicRow.title : null,
        senderId: 'human-ui',
        senderAlias: cleanAlias,
        to: toVal,
        priority: prioVal,
        kind: kindVal,
        requireAck: requireAckFlag,
        acks: [],
        delivery,
        activePeers: topicRow
          ? getActiveTopicPeers(cleanTopicId, 'human-ui')
          : getActivePeers(targetChannel, 'human-ui'),
        dbPath,
      };
    });
  }

  function renameSession({ conversationId, alias } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    const nextAlias = typeof alias === 'string' ? alias.trim().slice(0, 48) : '';
    if (!nextAlias) throw new Error('alias must be a non-empty string');

    return withTx(() => {
      const existing = getSessionRow(id);
      if (!existing) {
        throw new Error(`Session not found: ${id}`);
      }
      const now = Date.now();
      db.prepare('UPDATE sessions SET alias = ?, last_seen_at = ? WHERE conversation_id = ?')
        .run(nextAlias, now, id);
      return mapSession(getSessionRow(id));
    });
  }

  function pullUnread({
    conversationId,
    limit = 12,
    maxBytes = 3500,
    advanceCursor = true,
    onlyUrgentOrDirect = false,
    maxAgeMs = null,
  }) {
    return withTx(() => {
      const session = getSessionRow(conversationId);
      if (!session) return { messages: [], remainingCount: 0 };

      const extraConditions = [];
      const extraParams = [];
      if (onlyUrgentOrDirect) {
        extraConditions.push("(m.priority = 'urgent' OR (m.to_session IS NOT NULL AND m.to_session != ''))");
      }
      if (typeof maxAgeMs === 'number' && maxAgeMs > 0) {
        extraConditions.push('m.created_at >= ?');
        extraParams.push(Date.now() - maxAgeMs);
      }
      const extraSql = extraConditions.length > 0 ? ` AND ${extraConditions.join(' AND ')}` : '';

      const params = [
        conversationId, conversationId, conversationId, session.alias, ...extraParams,
        conversationId, conversationId, conversationId, session.alias, ...extraParams,
      ];

      const rows = db.prepare(`
        SELECT * FROM (
          SELECT m.*, NULL AS topic_title
          FROM messages m
          JOIN subscriptions s ON s.channel = m.channel AND s.conversation_id = ?
          WHERE m.topic_id IS NULL
            AND m.seq > s.last_seen_seq
            AND m.sender_id != ?
            AND (m.to_session IS NULL OR m.to_session = '' OR m.to_session = ? OR LOWER(m.to_session) = LOWER(?))
            ${extraSql}
          UNION ALL
          SELECT m.*, t.title AS topic_title
          FROM messages m
          JOIN topic_members tm ON tm.topic_id = m.topic_id AND tm.conversation_id = ?
          LEFT JOIN topics t ON t.topic_id = m.topic_id
          WHERE m.topic_id IS NOT NULL
            AND m.seq > tm.last_seen_seq
            AND m.sender_id != ?
            AND (m.to_session IS NULL OR m.to_session = '' OR m.to_session = ? OR LOWER(m.to_session) = LOWER(?))
            ${extraSql}
        )
        ORDER BY seq ASC
      `).all(...params);

      const candidates = rows.map((r) => mapMessageRow(r));
      const delivered = [];
      let totalBytes = 0;

      for (const msg of candidates) {
        if (delivered.length >= limit) break;
        const lineBytes = Buffer.byteLength(formatMessageLine(msg) + '\n', 'utf8');
        if (delivered.length > 0 && totalBytes + lineBytes > maxBytes) break;
        delivered.push(msg);
        totalBytes += lineBytes;
      }

      const remainingCount = candidates.length - delivered.length;
      if (advanceCursor && delivered.length > 0) {
        const isFiltered = Boolean(onlyUrgentOrDirect || (typeof maxAgeMs === 'number' && maxAgeMs > 0));
        advanceCursorsForMessages(conversationId, session.alias, delivered, {
          safeChannel: isFiltered,
          safeTopic: isFiltered,
        });
      }

      return { messages: delivered, remainingCount };
    });
  }

  function readMessages({
    conversationId,
    channel,
    topicId = null,
    unreadOnly = false,
    limit = 20,
    markRead = true,
    workspace,
    cwd,
  }) {
    return withTx(() => {
      const clampedLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));
      const id = typeof conversationId === 'string' ? conversationId.trim() : '';
      let session = null;
      if (id) {
        session = ensureSessionTx({ conversationId: id, workspace, cwd, autoSubscribeDefault: true });
      }

      const hasExplicitChannel = typeof channel === 'string' && channel.trim().length > 0;
      const targetChannel = hasExplicitChannel ? sanitizeChannel(channel) : null;
      const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
      let topicRow = null;
      let rows;

      if (cleanTopicId) {
        topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
        if (!topicRow) {
          throw new Error(`Topic not found: ${cleanTopicId}`);
        }
        if (targetChannel && targetChannel !== topicRow.channel) {
          throw new Error(`Topic ${cleanTopicId} belongs to channel ${topicRow.channel}, not ${targetChannel}`);
        }
        if (unreadOnly && id) {
          const tm = db.prepare(
            'SELECT last_seen_seq FROM topic_members WHERE conversation_id = ? AND topic_id = ?'
          ).get(id, cleanTopicId);
          const cursor = tm ? Number(tm.last_seen_seq) : 0;
          rows = db.prepare(`
            SELECT m.*, t.title AS topic_title
            FROM messages m
            LEFT JOIN topics t ON t.topic_id = m.topic_id
            WHERE m.topic_id = ? AND m.seq > ? AND m.sender_id != ?
              AND (m.to_session IS NULL OR m.to_session = '' OR m.to_session = ? OR LOWER(m.to_session) = LOWER(?))
            ORDER BY m.seq ASC LIMIT ?
          `).all(cleanTopicId, cursor, id, id, session.alias, clampedLimit);
        } else {
          rows = db.prepare(`
            SELECT m.*, t.title AS topic_title
            FROM messages m
            LEFT JOIN topics t ON t.topic_id = m.topic_id
            WHERE m.topic_id = ?
            ORDER BY m.seq DESC LIMIT ?
          `).all(cleanTopicId, clampedLimit);
        }
      } else if (targetChannel) {
        if (id) {
          if (unreadOnly) {
            const sub = db.prepare(
              'SELECT last_seen_seq FROM subscriptions WHERE conversation_id = ? AND channel = ?'
            ).get(id, targetChannel);
            const cursor = sub ? Number(sub.last_seen_seq) : 0;
            rows = db.prepare(`
              SELECT * FROM (
                SELECT m.*, NULL AS topic_title
                FROM messages m
                WHERE m.channel = ? AND m.topic_id IS NULL AND m.seq > ? AND m.sender_id != ?
                  AND (m.to_session IS NULL OR m.to_session = '' OR m.to_session = ? OR LOWER(m.to_session) = LOWER(?))
                UNION ALL
                SELECT m.*, t.title AS topic_title
                FROM messages m
                JOIN topic_members tm ON tm.topic_id = m.topic_id AND tm.conversation_id = ?
                LEFT JOIN topics t ON t.topic_id = m.topic_id
                WHERE m.channel = ? AND m.topic_id IS NOT NULL AND m.seq > tm.last_seen_seq AND m.sender_id != ?
                  AND (m.to_session IS NULL OR m.to_session = '' OR m.to_session = ? OR LOWER(m.to_session) = LOWER(?))
              )
              ORDER BY seq ASC LIMIT ?
            `).all(
              targetChannel, cursor, id, id, session.alias,
              id, targetChannel, id, id, session.alias,
              clampedLimit
            );
          } else {
            rows = db.prepare(`
              SELECT * FROM (
                SELECT m.*, NULL AS topic_title
                FROM messages m
                WHERE m.channel = ? AND m.topic_id IS NULL
                UNION ALL
                SELECT m.*, t.title AS topic_title
                FROM messages m
                JOIN topic_members tm ON tm.topic_id = m.topic_id AND tm.conversation_id = ?
                LEFT JOIN topics t ON t.topic_id = m.topic_id
                WHERE m.channel = ? AND m.topic_id IS NOT NULL
              )
              ORDER BY seq DESC LIMIT ?
            `).all(targetChannel, id, targetChannel, clampedLimit);
          }
        } else {
          rows = db.prepare(
            'SELECT m.*, NULL AS topic_title FROM messages m WHERE m.channel = ? AND m.topic_id IS NULL ORDER BY m.seq DESC LIMIT ?'
          ).all(targetChannel, clampedLimit);
        }
      } else if (id) {
        if (unreadOnly) {
          rows = db.prepare(`
            SELECT * FROM (
              SELECT m.*, NULL AS topic_title
              FROM messages m
              JOIN subscriptions s ON s.channel = m.channel AND s.conversation_id = ?
              WHERE m.topic_id IS NULL AND m.seq > s.last_seen_seq AND m.sender_id != ?
                AND (m.to_session IS NULL OR m.to_session = '' OR m.to_session = ? OR LOWER(m.to_session) = LOWER(?))
              UNION ALL
              SELECT m.*, t.title AS topic_title
              FROM messages m
              JOIN topic_members tm ON tm.topic_id = m.topic_id AND tm.conversation_id = ?
              LEFT JOIN topics t ON t.topic_id = m.topic_id
              WHERE m.topic_id IS NOT NULL AND m.seq > tm.last_seen_seq AND m.sender_id != ?
                AND (m.to_session IS NULL OR m.to_session = '' OR m.to_session = ? OR LOWER(m.to_session) = LOWER(?))
            )
            ORDER BY seq ASC LIMIT ?
          `).all(
            id, id, id, session.alias,
            id, id, id, session.alias,
            clampedLimit
          );
        } else {
          rows = db.prepare(`
            SELECT * FROM (
              SELECT m.*, NULL AS topic_title
              FROM messages m
              JOIN subscriptions s ON s.channel = m.channel AND s.conversation_id = ?
              WHERE m.topic_id IS NULL
              UNION ALL
              SELECT m.*, t.title AS topic_title
              FROM messages m
              JOIN topic_members tm ON tm.topic_id = m.topic_id AND tm.conversation_id = ?
              LEFT JOIN topics t ON t.topic_id = m.topic_id
              WHERE m.topic_id IS NOT NULL
            )
            ORDER BY seq DESC LIMIT ?
          `).all(id, id, clampedLimit);
        }
      } else {
        rows = db.prepare(
          "SELECT m.*, NULL AS topic_title FROM messages m WHERE m.channel = 'global' AND m.topic_id IS NULL ORDER BY m.seq DESC LIMIT ?"
        ).all(clampedLimit);
      }

      const orderedRows = (unreadOnly && id) ? rows : rows.reverse();
      const baseMessages = orderedRows.map((r) => mapMessageRow(r));
      const acksMap = buildAcksMapForSeqs(baseMessages.map((m) => m.seq));
      const messages = baseMessages.map((m) => ({
        ...m,
        acks: acksMap.get(m.seq) || [],
      }));
      if (markRead && id && messages.length > 0) {
        advanceCursorsForMessages(id, session.alias, messages, {
          safeChannel: !unreadOnly,
          safeTopic: !unreadOnly,
        });
      }

      const channels = session
        ? session.channels
        : (targetChannel ? [targetChannel] : (topicRow ? [topicRow.channel] : ['global']));
      const peerChannel = targetChannel || (topicRow ? topicRow.channel : null) || (session ? session.defaultChannel : 'global');
      const activePeers = id
        ? (cleanTopicId ? getActiveTopicPeers(cleanTopicId, id) : getActivePeers(peerChannel, id))
        : [];

      return {
        session,
        channels,
        topicId: cleanTopicId,
        topic: cleanTopicId ? getTopicById(cleanTopicId, id || null) : null,
        messages,
        activePeers,
        dbPath,
      };
    });
  }

  function listSessions({ conversationId, channel, activeWithinMinutes = 60, workspace, cwd }) {
    return withTx(() => {
      const id = typeof conversationId === 'string' ? conversationId.trim() : '';
      if (id) {
        ensureSessionTx({ conversationId: id, workspace, cwd, autoSubscribeDefault: true });
      }
      const minutes = Math.max(1, Math.min(10080, Number(activeWithinMinutes) || 60));
      const now = Date.now();
      const cutoff = now - minutes * 60 * 1000;
      const targetChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : null;

      const watchCutoff = now - WATCH_LIVE_WINDOW_MS;
      const cliWorkerCutoff = now - CLI_WORKER_LIVE_WINDOW_MS;
      let rows;
      if (targetChannel) {
        rows = db.prepare(`
          SELECT se.*
          FROM sessions se
          JOIN subscriptions su ON su.conversation_id = se.conversation_id
          WHERE su.channel = ? AND (
            se.last_seen_at >= ?
            OR (se.watch_token != '' AND se.watch_stop_requested = 0 AND se.watch_heartbeat_at >= ?)
            OR (se.runtime = 'cli' AND se.cli_auto_wake = 1)
            OR (se.cli_active_pid > 0 AND se.cli_active_heartbeat_at >= ?)
          )
          ORDER BY se.last_seen_at DESC
        `).all(targetChannel, cutoff, watchCutoff, cliWorkerCutoff);
      } else {
        rows = db.prepare(`
          SELECT * FROM sessions
          WHERE last_seen_at >= ?
            OR (watch_token != '' AND watch_stop_requested = 0 AND watch_heartbeat_at >= ?)
            OR (runtime = 'cli' AND cli_auto_wake = 1)
            OR (cli_active_pid > 0 AND cli_active_heartbeat_at >= ?)
          ORDER BY last_seen_at DESC
        `).all(cutoff, watchCutoff, cliWorkerCutoff);
      }

      const sessions = rows.map((row) => {
        const mapped = mapSession(row);
        const effective = computeEffectiveSessionState(mapped, now);
        return {
          conversationId: mapped.conversationId,
          alias: mapped.alias,
          workspace: mapped.workspace,
          gitBranch: mapped.gitBranch || '',
          gitWorktree: mapped.gitWorktree || '',
          runtime: mapped.runtime,
          cliManaged: mapped.cliManaged,
          cliAutoWake: mapped.cliAutoWake,
          cliPermissionMode: mapped.cliPermissionMode,
          cliModel: mapped.cliModel,
          cliActivePid: mapped.cliActivePid,
          cliLastStep: mapped.cliLastStep,
          cliChainDepth: mapped.cliChainDepth,
          defaultChannel: mapped.defaultChannel,
          channels: mapped.channels,
          topicIds: mapped.topicIds,
          taskSummary: mapped.taskSummary || '',
          lastEditedFiles: mapped.lastEditedFiles,
          lastSeenAgoSec: Math.max(0, Math.round((now - mapped.lastSeenAt) / 1000)),
          status: effective.status,
          runState: effective.runState,
          isWatching: effective.isWatching,
          isCliReady: Boolean(effective.isCliReady),
          watchHeartbeatAt: mapped.watchHeartbeatAt,
          watchPid: mapped.watchPid,
          isSelf: Boolean(id && mapped.conversationId === id),
        };
      });

      return {
        sessions,
        channelFilter: targetChannel,
        dbPath,
      };
    });
  }

  function recordFileEdits({ conversationId, workspace, cwd, files }) {
    const cleanFiles = [];
    const seen = new Set();
    for (const f of files || []) {
      if (typeof f !== 'string') continue;
      const trimmed = f.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleanFiles.push(trimmed);
    }
    if (cleanFiles.length === 0) return { published: false, reason: 'no_files' };

    return withTx(() => {
      const session = ensureSessionTx({ conversationId, workspace, cwd, autoSubscribeDefault: true, runState: 'running' });
      const merged = [...cleanFiles];
      for (const prev of session.lastEditedFiles) {
        if (!seen.has(prev) && merged.length < 10) {
          seen.add(prev);
          merged.push(prev);
        }
      }
      db.prepare('UPDATE sessions SET last_edited_files = ?, last_seen_at = ? WHERE conversation_id = ?')
        .run(JSON.stringify(merged.slice(0, 10)), Date.now(), conversationId);

      if (session.defaultChannel === 'global') {
        return { published: false, reason: 'global_channel_muted' };
      }
      if (!session.defaultChannel || !session.defaultChannel.startsWith('ws:')) {
        return { published: false, reason: 'non_workspace_channel' };
      }

      const peers = getActivePeers(session.defaultChannel, conversationId, ACTIVE_PEER_WINDOW_MS);
      if (peers.length === 0) {
        return { published: false, reason: 'no_active_peers' };
      }

      const body = `Edited files: ${cleanFiles.join(', ')}`;
      const now = Date.now();
      const recentSame = db.prepare(`
        SELECT seq, body FROM messages
        WHERE channel = ? AND topic_id IS NULL AND sender_id = ? AND kind = 'file_edit' AND created_at >= ?
        ORDER BY seq DESC LIMIT 1
      `).get(session.defaultChannel, conversationId, now - FILE_EDIT_DEBOUNCE_MS);

      let editSeq = null;
      if (!recentSame || recentSame.body !== body) {
        const info = db.prepare(`
          INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, body, created_at)
          VALUES (?, NULL, ?, ?, NULL, 'file_edit', 'normal', ?, ?)
        `).run(session.defaultChannel, conversationId, session.alias, truncateBody(body), now);
        editSeq = Number(info.lastInsertRowid);
      }

      // Unreserved collision detection: alert if another session edited same file in last 5m without active lock
      try {
        const wsBase = extractPrimaryWorkspace(workspace || session.workspace, cwd || session.cwd);
        const wsKey = normalizeWorkspaceKey(wsBase);
        reapExpiredLocksTx(now);
        const activeLocks = db.prepare(
          'SELECT owner_id, path_pattern FROM file_locks WHERE workspace_key = ? AND released_at = 0 AND expires_at > ?'
        ).all(wsKey, now);
        const hasActiveLockFor = (ownerId, normFile) => activeLocks.some(
          (l) => l.owner_id === ownerId && matchPathPattern(normFile, l.path_pattern)
        );
        const recentPeerEdits = db.prepare(`
          SELECT sender_id, sender_alias, body
          FROM messages
          WHERE channel = ? AND topic_id IS NULL AND kind = 'file_edit' AND sender_id != ? AND created_at >= ?
          ORDER BY seq DESC LIMIT 100
        `).all(session.defaultChannel, conversationId, now - 5 * 60 * 1000);

        if (recentPeerEdits.length > 0) {
          for (const rawFile of cleanFiles) {
            const normFile = normalizeLockEntry(rawFile, wsBase);
            if (!normFile || hasActiveLockFor(conversationId, normFile)) continue;
            for (const peerEdit of recentPeerEdits) {
              if (hasActiveLockFor(peerEdit.sender_id, normFile)) continue;
              const rawList = String(peerEdit.body || '').replace(/^Edited files:\s*/i, '');
              const peerFiles = rawList
                .split(',')
                .map((s) => normalizeLockEntry(s, wsBase))
                .filter(Boolean);
              if (!peerFiles.includes(normFile)) continue;
              const pairKey = [conversationId, peerEdit.sender_id].sort().join(':');
              const throttleKey = `conflict_throttle:unreserved:${wsKey}:${normFile}:${pairKey}`;
              const lastAlertAt = Number(getMetaTx(throttleKey) || 0);
              if (now - lastAlertAt < 60 * 1000) continue;
              setMetaTx(throttleKey, String(now));
              const alertBody = `[文件冲突预警] ${session.alias} 与 ${peerEdit.sender_alias} 在 5 分钟内同时无锁编辑了 ${normFile}，建议使用 sync_lock 锁定避免覆盖。`;
              db.prepare(`
                INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, body, created_at)
                VALUES (?, NULL, ?, ?, NULL, 'conflict', 'urgent', ?, ?)
              `).run(session.defaultChannel, conversationId, session.alias, truncateBody(alertBody), now);
              break;
            }
          }
        }
      } catch {
        // Never throw from unreserved collision detection
      }

      if (editSeq === null) {
        return { published: false, reason: 'debounced' };
      }

      return { published: true, seq: editSeq, channel: session.defaultChannel, body };
    });
  }

  function getStopContinueCount(conversationId) {
    const row = db.prepare('SELECT stop_continue_count FROM sessions WHERE conversation_id = ?').get(conversationId);
    return Number(row?.stop_continue_count || 0);
  }

  function incrementStopContinueCount(conversationId) {
    return withTx(() => {
      db.prepare('UPDATE sessions SET stop_continue_count = stop_continue_count + 1 WHERE conversation_id = ?')
        .run(conversationId);
      return getStopContinueCount(conversationId);
    });
  }

  function setSessionRunState(conversationId, runState) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    if (runState !== 'running' && runState !== 'idle') {
      throw new Error("Invalid runState: must be 'running' or 'idle'");
    }
    return withTx(() => {
      const existing = getSessionRow(id);
      if (!existing) return null;
      const now = Date.now();
      if (runState === 'running') {
        db.prepare('UPDATE sessions SET run_state = ?, last_seen_at = ? WHERE conversation_id = ?')
          .run(runState, now, id);
      } else {
        db.prepare('UPDATE sessions SET run_state = ? WHERE conversation_id = ?')
          .run(runState, id);
      }
      const mapped = mapSession(getSessionRow(id));
      return {
        ...mapped,
        ...computeEffectiveSessionState(mapped, now),
      };
    });
  }

  function registerWatch({ conversationId, watchToken, pid = 0, workspace = '', cwd = '' } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    const token = typeof watchToken === 'string' ? watchToken.trim() : '';
    if (!token) throw new Error('watchToken is required');
    const cleanPid = Number.isFinite(Number(pid)) ? Math.trunc(Number(pid)) : 0;

    return withTx(() => {
      const existing = getSessionRow(id);
      ensureSessionTx({
        conversationId: id,
        workspace,
        cwd,
        autoSubscribeDefault: true,
        runState: existing ? null : 'idle',
      });
      const now = Date.now();
      db.prepare(`
        UPDATE sessions
        SET watch_token = ?, watch_pid = ?, watch_heartbeat_at = ?, watch_stop_requested = 0
        WHERE conversation_id = ?
      `).run(token, cleanPid, now, id);
      const mapped = mapSession(getSessionRow(id));
      return {
        ...mapped,
        ...computeEffectiveSessionState(mapped, now),
      };
    });
  }

  function heartbeatWatch({ conversationId, watchToken, pid = 0 } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    const token = typeof watchToken === 'string' ? watchToken.trim() : '';
    if (!id) return { status: 'missing' };
    const cleanPid = Number.isFinite(Number(pid)) ? Math.trunc(Number(pid)) : 0;

    return withTx(() => {
      const row = getSessionRow(id);
      if (!row) return { status: 'missing' };
      if ((row.watch_token || '') !== token) return { status: 'superseded' };
      if (Number(row.watch_stop_requested || 0) === 1) return { status: 'stop_requested' };
      const now = Date.now();
      db.prepare('UPDATE sessions SET watch_heartbeat_at = ?, watch_pid = ? WHERE conversation_id = ?')
        .run(now, cleanPid, id);
      return { status: 'ok', heartbeatAt: now };
    });
  }

  function requestStopWatch({ conversationId } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    return withTx(() => {
      const existing = getSessionRow(id);
      if (!existing) {
        throw new Error(`Session not found: ${id}`);
      }
      const now = Date.now();
      db.prepare('UPDATE sessions SET watch_stop_requested = 1, watch_heartbeat_at = 0 WHERE conversation_id = ?')
        .run(id);
      const mapped = mapSession(getSessionRow(id));
      return {
        ...mapped,
        ...computeEffectiveSessionState(mapped, now),
      };
    });
  }

  function clearWatch({ conversationId, watchToken = null } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) return false;
    const token = typeof watchToken === 'string' ? watchToken.trim() : '';
    return withTx(() => {
      const res = token
        ? db.prepare(`
            UPDATE sessions
            SET watch_token = '', watch_pid = 0, watch_heartbeat_at = 0, watch_stop_requested = 0
            WHERE conversation_id = ? AND watch_token = ?
          `).run(id, token)
        : db.prepare(`
            UPDATE sessions
            SET watch_token = '', watch_pid = 0, watch_heartbeat_at = 0, watch_stop_requested = 0
            WHERE conversation_id = ?
          `).run(id);
      return Number(res.changes || 0) > 0;
    });
  }

  function getMaxSeq() {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages').get();
    return Number(row?.max_seq || 0);
  }

  function getSession(conversationId) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) return null;
    const row = getSessionRow(id);
    if (!row) return null;
    const mapped = mapSession(row);
    return {
      ...mapped,
      ...computeEffectiveSessionState(mapped, Date.now()),
    };
  }

  function configureCliSession({
    conversationId,
    alias = '',
    workspace = '',
    cwd = '',
    channel = '',
    topicId = null,
    autoWake = undefined,
    permissionMode = undefined,
    model = undefined,
    cliManaged = undefined,
    lastStep = undefined,
    taskSummary = undefined,
  } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');

    return withTx(() => {
      const now = Date.now();
      const existing = getSessionRow(id);
      const effectiveCwd = (typeof cwd === 'string' && cwd.trim()) ? cwd.trim() : (typeof workspace === 'string' ? workspace.trim() : '');
      ensureSessionTx({
        conversationId: id,
        workspace: workspace || effectiveCwd,
        cwd: effectiveCwd,
        alias,
        autoSubscribeDefault: true,
        initialUnreadWindowMs: null,
        runState: existing ? null : 'idle',
        runtime: 'cli',
        cliManaged,
        cliAutoWake: typeof autoWake === 'boolean' ? autoWake : undefined,
        cliPermissionMode: permissionMode,
        cliModel: model,
      });

      const updates = ["runtime = 'cli'", 'last_seen_at = ?'];
      const params = [now];
      if (typeof autoWake === 'boolean') {
        updates.push('cli_auto_wake = ?');
        params.push(autoWake ? 1 : 0);
      }
      if (permissionMode === 'safe' || permissionMode === 'auto_all') {
        updates.push('cli_permission_mode = ?');
        params.push(permissionMode);
      }
      if (typeof model === 'string') {
        updates.push('cli_model = ?');
        params.push(model.trim());
      }
      if (typeof cliManaged === 'boolean') {
        updates.push('cli_managed = ?');
        params.push(cliManaged ? 1 : 0);
      }
      if (typeof lastStep === 'string') {
        updates.push('cli_last_step = ?');
        params.push(lastStep.trim().slice(0, 160));
      }
      if (typeof taskSummary === 'string' && taskSummary.trim()) {
        updates.push('task_summary = ?');
        params.push(taskSummary.trim().slice(0, 90));
      }
      params.push(id);
      db.prepare(`UPDATE sessions SET ${updates.join(', ')} WHERE conversation_id = ?`).run(...params);

      const cleanChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : '';
      if (cleanChannel) {
        if (cleanChannel !== 'global' && !cleanChannel.startsWith('ws:')) {
          const existingMeta = db.prepare('SELECT channel FROM channels_meta WHERE channel = ?').get(cleanChannel);
          if (!existingMeta) {
            db.prepare(`
              INSERT INTO channels_meta (channel, display_name, description, archived, created_by, created_at, updated_at)
              VALUES (?, ?, '', 0, 'human-ui', ?, ?)
            `).run(cleanChannel, cleanChannel, now, now);
          }
        }
        ensureParentChannelSubTx(id, cleanChannel, { unreadWindowMs: null, now });
      }

      const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : '';
      if (cleanTopicId) {
        const topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
        if (topicRow) {
          ensureParentChannelSubTx(id, topicRow.channel, { unreadWindowMs: null, now });
          db.prepare(
            'INSERT OR IGNORE INTO topic_members (conversation_id, topic_id, last_seen_seq, joined_at) VALUES (?, ?, 0, ?)'
          ).run(id, cleanTopicId, now);
        }
      }

      const mapped = mapSession(getSessionRow(id));
      return {
        ...mapped,
        ...computeEffectiveSessionState(mapped, now),
        dbPath,
      };
    });
  }

  function mapCliJobRow(r) {
    if (!r) return null;
    return {
      jobId: r.job_id,
      conversationId: r.conversation_id || '',
      alias: r.alias,
      cwd: r.cwd || '',
      channel: r.channel || 'global',
      topicId: r.topic_id || null,
      model: r.model || '',
      permissionMode: r.permission_mode || 'safe',
      initialPrompt: r.initial_prompt || '',
      status: r.status || 'spawning',
      pid: Number(r.pid || 0),
      errorText: r.error_text || '',
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  function createCliJob({
    alias,
    cwd = '',
    channel = 'global',
    topicId = null,
    model = '',
    permissionMode = 'safe',
    initialPrompt = '',
  } = {}) {
    const cleanAlias = (typeof alias === 'string' && alias.trim()) ? alias.trim().slice(0, 48) : 'CLI-Worker';
    const cleanCwd = typeof cwd === 'string' ? cwd.trim() : '';
    const cleanChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : 'global';
    const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
    const cleanModel = typeof model === 'string' ? model.trim() : '';
    const cleanPerm = permissionMode === 'auto_all' ? 'auto_all' : 'safe';
    const cleanPrompt = typeof initialPrompt === 'string' ? initialPrompt.trim().slice(0, 3500) : '';
    const jobId = `cli-job-${crypto.randomBytes(4).toString('hex')}`;

    return withTx(() => {
      const now = Date.now();
      db.prepare(`
        INSERT INTO cli_jobs (
          job_id, conversation_id, alias, cwd, channel, topic_id, model, permission_mode,
          initial_prompt, status, pid, error_text, created_at, updated_at
        ) VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, 'spawning', 0, '', ?, ?)
      `).run(jobId, cleanAlias, cleanCwd, cleanChannel, cleanTopicId, cleanModel, cleanPerm, cleanPrompt, now, now);
      return {
        ...mapCliJobRow(db.prepare('SELECT * FROM cli_jobs WHERE job_id = ?').get(jobId)),
        dbPath,
      };
    });
  }

  function updateCliJob(jobId, patch = {}) {
    const cleanId = typeof jobId === 'string' ? jobId.trim() : '';
    if (!cleanId) return null;
    return withTx(() => {
      const existing = db.prepare('SELECT * FROM cli_jobs WHERE job_id = ?').get(cleanId);
      if (!existing) return null;
      const now = Date.now();
      const nextConv = typeof patch.conversationId === 'string' ? patch.conversationId.trim() : existing.conversation_id;
      const nextStatus = typeof patch.status === 'string' ? patch.status.trim() : existing.status;
      const nextPid = patch.pid !== undefined ? Math.trunc(Number(patch.pid) || 0) : Number(existing.pid || 0);
      const nextError = typeof patch.errorText === 'string' ? patch.errorText.trim().slice(0, 600) : existing.error_text;
      db.prepare(`
        UPDATE cli_jobs
        SET conversation_id = ?, status = ?, pid = ?, error_text = ?, updated_at = ?
        WHERE job_id = ?
      `).run(nextConv, nextStatus, nextPid, nextError, now, cleanId);
      return mapCliJobRow(db.prepare('SELECT * FROM cli_jobs WHERE job_id = ?').get(cleanId));
    });
  }

  function getCliJob(jobId) {
    const cleanId = typeof jobId === 'string' ? jobId.trim() : '';
    if (!cleanId) return null;
    return mapCliJobRow(db.prepare('SELECT * FROM cli_jobs WHERE job_id = ?').get(cleanId));
  }

  function buildActiveCliJobsTx(now = Date.now()) {
    const activeCutoff = now - 10 * 60 * 1000;
    const errorCutoff = now - 2 * 60 * 1000;
    const rows = db.prepare(`
      SELECT * FROM cli_jobs
      WHERE (status IN ('spawning', 'running') AND updated_at >= ?)
         OR (status = 'error' AND updated_at >= ?)
      ORDER BY created_at DESC LIMIT 20
    `).all(activeCutoff, errorCutoff);
    return rows.map((r) => mapCliJobRow(r));
  }

  function listActiveCliJobs() {
    return withTx(() => buildActiveCliJobsTx(Date.now()));
  }

  function tryAcquireCliWorkerLease({
    conversationId,
    pid = process.pid,
    now = Date.now(),
    staleMs = CLI_WORKER_LIVE_WINDOW_MS,
    isPidAlive = null,
  } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    const cleanPid = Math.trunc(Number(pid) || process.pid);

    return withTx(() => {
      const existing = getSessionRow(id);
      if (!existing) {
        return { acquired: false, reason: 'missing_session' };
      }
      const holderPid = Number(existing.cli_active_pid || 0);
      const holderHb = Number(existing.cli_active_heartbeat_at || 0);
      if (holderPid > 0 && holderPid !== cleanPid) {
        const fresh = holderHb > 0 && (now - holderHb) <= staleMs;
        const alive = typeof isPidAlive === 'function' ? Boolean(isPidAlive(holderPid)) : true;
        if (fresh && alive) {
          return {
            acquired: false,
            reason: 'busy',
            holderPid,
            heartbeatAt: holderHb,
          };
        }
      }
      db.prepare(`
        UPDATE sessions
        SET runtime = 'cli',
            cli_active_pid = ?,
            cli_active_heartbeat_at = ?,
            cli_stop_requested = 0,
            run_state = 'running',
            last_seen_at = ?
        WHERE conversation_id = ?
      `).run(cleanPid, now, now, id);
      const mapped = mapSession(getSessionRow(id));
      return {
        acquired: true,
        session: {
          ...mapped,
          ...computeEffectiveSessionState(mapped, now),
        },
      };
    });
  }

  function heartbeatCliWorker({ conversationId, pid = process.pid, lastStep = undefined, now = Date.now() } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) return { ok: false, stopRequested: false };
    const cleanPid = Math.trunc(Number(pid) || process.pid);
    return withTx(() => {
      const row = getSessionRow(id);
      if (!row) return { ok: false, stopRequested: false };
      if (Number(row.cli_stop_requested || 0) === 1) {
        return { ok: false, stopRequested: true };
      }
      if (Number(row.cli_active_pid || 0) !== cleanPid) {
        return { ok: false, stopRequested: false, superseded: true };
      }
      if (typeof lastStep === 'string') {
        db.prepare(`
          UPDATE sessions
          SET cli_active_heartbeat_at = ?, last_seen_at = ?, cli_last_step = ?
          WHERE conversation_id = ?
        `).run(now, now, lastStep.trim().slice(0, 160), id);
      } else {
        db.prepare(`
          UPDATE sessions
          SET cli_active_heartbeat_at = ?, last_seen_at = ?
          WHERE conversation_id = ?
        `).run(now, now, id);
      }
      return { ok: true, stopRequested: false, heartbeatAt: now };
    });
  }

  function releaseCliWorkerLease({ conversationId, pid = null, runState = 'idle', lastStep = undefined } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) return false;
    const cleanState = runState === 'running' ? 'running' : 'idle';
    const cleanPid = pid !== null && pid !== undefined ? Math.trunc(Number(pid) || 0) : null;
    return withTx(() => {
      const updates = [
        'cli_active_pid = 0',
        'cli_active_heartbeat_at = 0',
        'cli_stop_requested = 0',
        'run_state = ?',
      ];
      const params = [cleanState];
      if (typeof lastStep === 'string') {
        updates.push('cli_last_step = ?');
        params.push(lastStep.trim().slice(0, 160));
      }
      let sql = `UPDATE sessions SET ${updates.join(', ')} WHERE conversation_id = ?`;
      params.push(id);
      if (cleanPid) {
        sql += ' AND (cli_active_pid = ? OR cli_active_pid = 0)';
        params.push(cleanPid);
      }
      const res = db.prepare(sql).run(...params);
      return Number(res.changes || 0) > 0;
    });
  }

  function requestStopCliWorker({ conversationId = null, jobId = null } = {}) {
    const cleanId = typeof conversationId === 'string' ? conversationId.trim() : '';
    const cleanJobId = typeof jobId === 'string' ? jobId.trim() : '';
    if (!cleanId && !cleanJobId) {
      throw new Error('conversationId or jobId is required');
    }
    return withTx(() => {
      const now = Date.now();
      let targetConvId = cleanId;
      let jobPid = 0;
      if (cleanJobId) {
        const job = db.prepare('SELECT * FROM cli_jobs WHERE job_id = ?').get(cleanJobId);
        if (job) {
          if (!targetConvId && job.conversation_id) targetConvId = job.conversation_id;
          jobPid = Number(job.pid || 0);
          db.prepare("UPDATE cli_jobs SET status = 'cancelled', updated_at = ? WHERE job_id = ?").run(now, cleanJobId);
        }
      }
      let sessionPid = 0;
      let mapped = null;
      if (targetConvId) {
        const row = getSessionRow(targetConvId);
        if (row) {
          sessionPid = Number(row.cli_active_pid || 0);
          if (!sessionPid) {
            const activeJobRow = db.prepare(`
              SELECT pid FROM cli_jobs
              WHERE conversation_id = ? AND status IN ('spawning', 'running') AND pid > 0
              ORDER BY updated_at DESC LIMIT 1
            `).get(targetConvId);
            if (activeJobRow) {
              sessionPid = Number(activeJobRow.pid || 0);
            }
          }
          db.prepare(`
            UPDATE sessions
            SET cli_stop_requested = 1,
                cli_active_pid = 0,
                cli_active_heartbeat_at = 0,
                run_state = 'idle',
                cli_last_step = '⏹ 已手动停止执行'
            WHERE conversation_id = ?
          `).run(targetConvId);
          db.prepare(`
            UPDATE cli_jobs
            SET status = 'cancelled', updated_at = ?
            WHERE conversation_id = ? AND status IN ('spawning', 'running')
          `).run(now, targetConvId);
          if (sessionPid > 0 || jobPid > 0) {
            db.prepare(`
              INSERT INTO cli_events (conversation_id, job_id, kind, summary, detail, created_at)
              VALUES (?, ?, 'stopped', '⏹ 已手动停止执行', '', ?)
            `).run(targetConvId, cleanJobId || '', now);
            db.prepare(`
              DELETE FROM cli_events
              WHERE conversation_id = ?
                AND event_id NOT IN (
                  SELECT event_id FROM cli_events
                  WHERE conversation_id = ?
                  ORDER BY event_id DESC LIMIT 80
                )
            `).run(targetConvId, targetConvId);
          }
          const nextRow = getSessionRow(targetConvId);
          mapped = mapSession(nextRow);
          mapped = {
            ...mapped,
            ...computeEffectiveSessionState(mapped, now),
          };
        }
      }
      return {
        conversationId: targetConvId,
        jobId: cleanJobId || null,
        pid: sessionPid || jobPid,
        session: mapped,
        dbPath,
      };
    });
  }

  function appendCliEvent({ conversationId, jobId = '', kind = 'info', summary, detail = '' } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    const cleanSummary = typeof summary === 'string' ? summary.trim().slice(0, 240) : '';
    if (!id || !cleanSummary) return null;
    const cleanJob = typeof jobId === 'string' ? jobId.trim() : '';
    const cleanKind = typeof kind === 'string' && kind.trim() ? kind.trim().slice(0, 32) : 'info';
    const cleanDetail = typeof detail === 'string' ? detail.slice(0, 4000) : '';

    return withTx(() => {
      const now = Date.now();
      const info = db.prepare(`
        INSERT INTO cli_events (conversation_id, job_id, kind, summary, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, cleanJob, cleanKind, cleanSummary, cleanDetail, now);
      db.prepare(`
        DELETE FROM cli_events
        WHERE conversation_id = ?
          AND event_id NOT IN (
            SELECT event_id FROM cli_events
            WHERE conversation_id = ?
            ORDER BY event_id DESC LIMIT 80
          )
      `).run(id, id);
      return Number(info.lastInsertRowid);
    });
  }

  function listCliEvents({ conversationId, jobId = null, limit = 80 } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    const cleanJob = typeof jobId === 'string' ? jobId.trim() : '';
    if (!id && !cleanJob) return [];
    const clamped = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 80)));
    const rows = id
      ? db.prepare('SELECT * FROM cli_events WHERE conversation_id = ? ORDER BY event_id DESC LIMIT ?').all(id, clamped).reverse()
      : db.prepare('SELECT * FROM cli_events WHERE job_id = ? ORDER BY event_id DESC LIMIT ?').all(cleanJob, clamped).reverse();
    return rows.map((r) => ({
      eventId: Number(r.event_id),
      conversationId: r.conversation_id,
      jobId: r.job_id || '',
      kind: r.kind,
      summary: r.summary,
      detail: r.detail || '',
      createdAt: Number(r.created_at),
    }));
  }

  function recordAutoWakeHop({
    targetIds = [],
    isHumanSender = false,
    maxHops = MAX_AUTO_WAKE_HOPS,
    resetWindowMs = 120 * 1000,
  } = {}) {
    const uniqueIds = Array.from(new Set(
      (Array.isArray(targetIds) ? targetIds : [])
        .map((x) => (typeof x === 'string' ? x.trim() : ''))
        .filter((x) => x && x !== 'human-ui')
    ));
    if (uniqueIds.length === 0) {
      return { allowedIds: [], throttledIds: [] };
    }

    return withTx(() => {
      const now = Date.now();
      const allowedIds = [];
      const throttledIds = [];
      const resetStmt = db.prepare(
        'UPDATE sessions SET cli_chain_depth = 0, cli_chain_updated_at = ? WHERE conversation_id = ?'
      );
      const bumpStmt = db.prepare(
        'UPDATE sessions SET cli_chain_depth = ?, cli_chain_updated_at = ? WHERE conversation_id = ?'
      );

      for (const cid of uniqueIds) {
        const row = getSessionRow(cid);
        if (!row || row.runtime !== 'cli' || !row.cli_auto_wake) continue;
        if (isHumanSender) {
          resetStmt.run(now, cid);
          allowedIds.push(cid);
          continue;
        }
        const prevDepth = Number(row.cli_chain_depth || 0);
        const lastUpdated = Number(row.cli_chain_updated_at || 0);
        const nextDepth = (now - lastUpdated > resetWindowMs) ? 1 : (prevDepth + 1);
        bumpStmt.run(nextDepth, now, cid);
        if (nextDepth > maxHops) {
          throttledIds.push(cid);
        } else {
          allowedIds.push(cid);
        }
      }

      return { allowedIds, throttledIds };
    });
  }

  function getMetaTx(key) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key));
    return row ? row.value : null;
  }

  function setMetaTx(key, value) {
    db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(String(key), String(value));
  }

  function setMeta(key, value) {
    withTx(() => {
      setMetaTx(key, value);
    });
  }

  function getMeta(key) {
    return getMetaTx(key);
  }

  const UI_PREF_DEFAULTS = {
    onboardingDismissed: false,
    collapseFileEdits: true,
    hideBlankIdleSessions: false,
    fxEnabled: true,
  };

  function parseBoolPref(raw, fallback) {
    if (raw === null || raw === undefined) return fallback;
    if (typeof raw === 'boolean') return raw;
    const s = String(raw).trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
    return fallback;
  }

  function getUiPrefsTx() {
    return {
      onboardingDismissed: parseBoolPref(getMetaTx('ui_pref:onboardingDismissed'), UI_PREF_DEFAULTS.onboardingDismissed),
      collapseFileEdits: parseBoolPref(getMetaTx('ui_pref:collapseFileEdits'), UI_PREF_DEFAULTS.collapseFileEdits),
      hideBlankIdleSessions: parseBoolPref(getMetaTx('ui_pref:hideBlankIdleSessions'), UI_PREF_DEFAULTS.hideBlankIdleSessions),
      fxEnabled: parseBoolPref(getMetaTx('ui_pref:fxEnabled'), UI_PREF_DEFAULTS.fxEnabled),
    };
  }

  function getUiPrefs() {
    return withTx(() => getUiPrefsTx());
  }

  function setUiPref({ key, value } = {}) {
    const cleanKey = typeof key === 'string' ? key.trim() : '';
    if (!Object.prototype.hasOwnProperty.call(UI_PREF_DEFAULTS, cleanKey)) {
      throw new Error(`Invalid uiPref key: ${cleanKey || '(empty)'}. Allowed keys: ${Object.keys(UI_PREF_DEFAULTS).join(', ')}`);
    }
    let coercedBool;
    if (typeof value === 'boolean') {
      coercedBool = value;
    } else if (typeof value === 'number') {
      coercedBool = value !== 0;
    } else if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'true' || lower === '1') coercedBool = true;
      else if (lower === 'false' || lower === '0' || lower === '') coercedBool = false;
      else coercedBool = Boolean(value);
    } else {
      coercedBool = Boolean(value);
    }
    return withTx(() => {
      setMetaTx(`ui_pref:${cleanKey}`, coercedBool ? 'true' : 'false');
      return getUiPrefsTx();
    });
  }

  function buildAcksMapForSeqs(seqs) {
    const map = new Map();
    if (!Array.isArray(seqs) || seqs.length === 0) return map;
    const unique = Array.from(new Set(seqs.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)));
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT seq, conversation_id, alias, status, note, updated_at
      FROM message_acks
      WHERE seq IN (${placeholders})
      ORDER BY updated_at ASC, conversation_id ASC
    `).all(...unique);
    for (const r of rows) {
      const s = Number(r.seq);
      let list = map.get(s);
      if (!list) {
        list = [];
        map.set(s, list);
      }
      list.push({
        seq: s,
        conversationId: r.conversation_id,
        alias: r.alias,
        status: r.status,
        note: r.note || '',
        updatedAt: Number(r.updated_at),
      });
    }
    return map;
  }

  function reapExpiredLocksTx(now = Date.now()) {
    db.prepare('UPDATE file_locks SET released_at = ? WHERE released_at = 0 AND expires_at <= ?').run(now, now);
  }

  function buildSessionBaseMap() {
    const map = new Map();
    for (const row of db.prepare('SELECT * FROM sessions').all()) {
      const mapped = mapSessionBase(row);
      map.set(mapped.conversationId, mapped);
    }
    return map;
  }

  function mapLockRow(row, sessionById, now = Date.now()) {
    const isHumanLock = row.owner_id === 'human-ui';
    const sess = isHumanLock ? null : sessionById.get(row.owner_id);
    const ownerRunState = isHumanLock
      ? 'running'
      : (sess ? computeEffectiveSessionState(sess, now).runState : 'idle');
    const ownerAlias = isHumanLock
      ? (row.owner_alias || '人工保护')
      : (sess?.alias || row.owner_alias);
    const releasedAt = Number(row.released_at || 0);
    const expiresAt = Number(row.expires_at);
    const remainingSec = releasedAt > 0 ? 0 : Math.max(0, Math.ceil((expiresAt - now) / 1000));
    return {
      lockId: row.lock_id,
      workspaceKey: row.workspace_key,
      channel: row.channel,
      pathPattern: row.path_pattern,
      ownerId: row.owner_id,
      ownerAlias,
      ownerRunState,
      isHumanLock,
      mode: row.mode || 'exclusive',
      reason: row.reason || '',
      acquiredAt: Number(row.acquired_at),
      expiresAt,
      releasedAt,
      remainingSec,
      expired: releasedAt === 0 && expiresAt <= now,
    };
  }

  function buildLocksList({
    workspace = null,
    cwd = null,
    channel = null,
    includeExpired = false,
    workspaceKeyFilter = null,
    now = Date.now(),
  } = {}) {
    if (!includeExpired) {
      reapExpiredLocksTx(now);
    }
    const conditions = [];
    const params = [];
    if (!includeExpired) {
      conditions.push('released_at = 0 AND expires_at > ?');
      params.push(now);
    }
    if (workspaceKeyFilter) {
      conditions.push('workspace_key = ?');
      params.push(workspaceKeyFilter);
    } else if ((typeof workspace === 'string' && workspace.trim()) || (typeof cwd === 'string' && cwd.trim())) {
      conditions.push('workspace_key = ?');
      params.push(normalizeWorkspaceKey(workspace || '', cwd || ''));
    }
    if (typeof channel === 'string' && channel.trim()) {
      conditions.push('channel = ?');
      params.push(sanitizeChannel(channel));
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM file_locks ${whereSql} ORDER BY acquired_at DESC, lock_id ASC`).all(...params);
    const sessionById = buildSessionBaseMap();
    return rows.map((row) => mapLockRow(row, sessionById, now));
  }

  function generateLockId() {
    for (let i = 0; i < 8; i++) {
      const candidate = `lck-${crypto.randomBytes(4).toString('hex')}`;
      if (!db.prepare('SELECT 1 FROM file_locks WHERE lock_id = ?').get(candidate)) return candidate;
    }
    return `lck-${Date.now().toString(16)}`;
  }

  function acquireFileLocks({
    conversationId,
    workspace = '',
    cwd = '',
    channel = null,
    paths,
    mode = 'exclusive',
    ttlSec = 1800,
    reason = '',
    ownerAlias = null,
  } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new Error('paths must be a non-empty array');
    }
    if (mode !== 'exclusive' && mode !== 'advisory') {
      throw new Error("mode must be 'exclusive' or 'advisory'");
    }
    const rawTtl = Number(ttlSec);
    const clampedTtl = Number.isFinite(rawTtl) ? Math.max(10, Math.min(86400, Math.trunc(rawTtl))) : 1800;
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 240) : '';
    const isHuman = id === 'human-ui';

    return withTx(() => {
      let effectiveAlias;
      let targetChannel;
      let baseWs;

      if (isHuman) {
        effectiveAlias = (typeof ownerAlias === 'string' && ownerAlias.trim())
          ? ownerAlias.trim().slice(0, 48)
          : '人工保护';
        targetChannel = (typeof channel === 'string' && channel.trim())
          ? sanitizeChannel(channel)
          : 'global';
        baseWs = extractPrimaryWorkspace(workspace, cwd);
        if (!baseWs && targetChannel.startsWith('ws:')) {
          let wsRow = db.prepare(`
            SELECT workspace, cwd FROM sessions
            WHERE default_channel = ? AND (workspace != '' OR cwd != '')
            ORDER BY last_seen_at DESC LIMIT 1
          `).get(targetChannel);
          if (!wsRow) {
            wsRow = db.prepare(`
              SELECT se.workspace, se.cwd
              FROM subscriptions su
              JOIN sessions se ON se.conversation_id = su.conversation_id
              WHERE su.channel = ? AND (se.workspace != '' OR se.cwd != '')
              ORDER BY se.last_seen_at DESC LIMIT 1
            `).get(targetChannel);
          }
          if (wsRow) {
            baseWs = extractPrimaryWorkspace(wsRow.workspace, wsRow.cwd);
          }
        }
      } else {
        const session = ensureSessionTx({
          conversationId: id,
          workspace,
          cwd,
          autoSubscribeDefault: true,
        });
        effectiveAlias = session.alias;
        baseWs = extractPrimaryWorkspace(workspace || session.workspace, cwd || session.cwd);
        if (typeof channel === 'string' && channel.trim()) {
          targetChannel = sanitizeChannel(channel);
        } else if (session.defaultChannel && session.defaultChannel !== 'global') {
          targetChannel = session.defaultChannel;
        } else {
          const nonGlobalSub = db.prepare(`
            SELECT channel FROM subscriptions
            WHERE conversation_id = ? AND channel != 'global'
            ORDER BY joined_at DESC LIMIT 1
          `).get(id);
          targetChannel = nonGlobalSub ? nonGlobalSub.channel : (session.defaultChannel || 'global');
        }
      }

      const workspaceKey = normalizeWorkspaceKey(baseWs);

      const rawTargets = [];
      const patterns = [];
      const seenPat = new Set();
      for (const rawP of paths) {
        const normP = normalizeLockEntry(rawP, baseWs);
        if (!normP || seenPat.has(normP)) continue;
        seenPat.add(normP);
        patterns.push(normP);
        rawTargets.push({
          sameWsNorm: normP,
          fullNorm: resolveAbsoluteLockTarget(rawP, baseWs),
        });
      }
      if (patterns.length === 0) {
        throw new Error('paths must contain at least one valid path pattern');
      }

      const now = Date.now();
      reapExpiredLocksTx(now);

      const allActive = db.prepare(
        'SELECT * FROM file_locks WHERE released_at = 0 AND expires_at > ? ORDER BY acquired_at ASC'
      ).all(now);
      const existingActive = allActive.filter((row) => row.workspace_key === workspaceKey);
      const sessionById = buildSessionBaseMap();

      const conflicts = [];
      const conflictSeen = new Set();
      for (const target of rawTargets) {
        for (const row of allActive) {
          if (row.owner_id === id) continue;
          const existingMode = row.mode || 'exclusive';
          if (existingMode !== 'exclusive' && mode !== 'exclusive') continue;
          if (!lockRowMatchesTarget(row, { workspaceKey, sameWsNorm: target.sameWsNorm, fullNorm: target.fullNorm })) continue;
          const key = `${row.lock_id}:${target.sameWsNorm}`;
          if (conflictSeen.has(key)) continue;
          conflictSeen.add(key);
          const mappedExisting = mapLockRow(row, sessionById, now);
          conflicts.push({
            ...mappedExisting,
            requestedPattern: target.sameWsNorm,
          });
        }
      }

      if (conflicts.length > 0 && mode === 'exclusive') {
        return {
          ok: false,
          acquired: [],
          conflicts,
          activeLocks: buildLocksList({ workspaceKeyFilter: workspaceKey, now }),
          dbPath,
        };
      }

      const expiresAt = now + clampedTtl * 1000;
      const acquiredIds = [];
      for (const pattern of patterns) {
        const ownExisting = existingActive.find(
          (row) => row.owner_id === id && row.path_pattern === pattern
        );
        if (ownExisting) {
          db.prepare(`
            UPDATE file_locks
            SET expires_at = ?, mode = ?, reason = ?, channel = ?, owner_alias = ?
            WHERE lock_id = ?
          `).run(expiresAt, mode, cleanReason, targetChannel, effectiveAlias, ownExisting.lock_id);
          acquiredIds.push(ownExisting.lock_id);
        } else {
          const lockId = generateLockId();
          db.prepare(`
            INSERT INTO file_locks (
              lock_id, workspace_key, channel, path_pattern, owner_id, owner_alias,
              mode, reason, acquired_at, expires_at, released_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          `).run(lockId, workspaceKey, targetChannel, pattern, id, effectiveAlias, mode, cleanReason, now, expiresAt);
          acquiredIds.push(lockId);
        }
      }

      const activeLocks = buildLocksList({ workspaceKeyFilter: workspaceKey, now });
      const acquired = activeLocks.filter((l) => acquiredIds.includes(l.lockId));

      return {
        ok: true,
        acquired,
        conflicts,
        activeLocks,
        dbPath,
      };
    });
  }

  function releaseFileLocks({ conversationId = '', paths = null, lockId = null, force = false } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    const cleanLockId = typeof lockId === 'string' ? lockId.trim() : '';
    const hasPaths = Array.isArray(paths) && paths.length > 0;
    if (!cleanLockId && !hasPaths && !id) {
      throw new Error('releaseFileLocks requires conversationId, lockId, or paths');
    }
    if (!force && !id) {
      throw new Error('conversationId is required for non-force lock release');
    }

    return withTx(() => {
      const now = Date.now();
      reapExpiredLocksTx(now);
      let releasedCount = 0;

      if (cleanLockId) {
        const res = force
          ? db.prepare('UPDATE file_locks SET released_at = ? WHERE lock_id = ? AND released_at = 0').run(now, cleanLockId)
          : db.prepare('UPDATE file_locks SET released_at = ? WHERE lock_id = ? AND owner_id = ? AND released_at = 0').run(now, cleanLockId, id);
        releasedCount += Number(res.changes || 0);
      } else if (hasPaths) {
        const sess = id ? getSessionRow(id) : null;
        const baseWs = sess ? (sess.workspace || sess.cwd) : '';
        const patterns = paths.map((p) => normalizeLockEntry(p, baseWs)).filter(Boolean);
        if (patterns.length > 0) {
          const placeholders = patterns.map(() => '?').join(', ');
          if (force) {
            const res = db.prepare(
              `UPDATE file_locks SET released_at = ? WHERE released_at = 0 AND path_pattern IN (${placeholders})`
            ).run(now, ...patterns);
            releasedCount += Number(res.changes || 0);
          } else {
            const res = db.prepare(
              `UPDATE file_locks SET released_at = ? WHERE released_at = 0 AND owner_id = ? AND path_pattern IN (${placeholders})`
            ).run(now, id, ...patterns);
            releasedCount += Number(res.changes || 0);
          }
        }
      } else if (id) {
        const res = db.prepare('UPDATE file_locks SET released_at = ? WHERE released_at = 0 AND owner_id = ?').run(now, id);
        releasedCount += Number(res.changes || 0);
      }

      return {
        releasedCount,
        activeLocks: buildLocksList({ now }),
        dbPath,
      };
    });
  }

  function listFileLocks({ workspace = null, cwd = null, channel = null, includeExpired = false } = {}) {
    return withTx(() => ({
      locks: buildLocksList({ workspace, cwd, channel, includeExpired: Boolean(includeExpired) }),
      dbPath,
    }));
  }

  function checkFileLocks({ conversationId, workspace = '', cwd = '', files } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    const rawFiles = Array.isArray(files) ? files : [];
    return withTx(() => {
      const now = Date.now();
      reapExpiredLocksTx(now);
      const sess = id ? getSessionRow(id) : null;
      const baseWs = extractPrimaryWorkspace(workspace || sess?.workspace || '', cwd || sess?.cwd || '');
      const workspaceKey = normalizeWorkspaceKey(baseWs);
      const targets = [];
      const seen = new Set();
      for (const f of rawFiles) {
        const sameWsNorm = normalizeLockEntry(f, baseWs);
        const fullNorm = resolveAbsoluteLockTarget(f, baseWs);
        const key = `${sameWsNorm}\0${fullNorm}`;
        if ((!sameWsNorm && !fullNorm) || seen.has(key)) continue;
        seen.add(key);
        targets.push({ sameWsNorm, fullNorm, label: sameWsNorm || fullNorm });
      }
      if (targets.length === 0) {
        return { blocked: [], advisory: [], workspaceKey, dbPath };
      }

      const activeRows = db.prepare(
        'SELECT * FROM file_locks WHERE released_at = 0 AND expires_at > ? AND owner_id != ? ORDER BY acquired_at ASC'
      ).all(now, id);
      const sessionById = buildSessionBaseMap();
      const blocked = [];
      const advisory = [];

      for (const target of targets) {
        for (const row of activeRows) {
          if (!lockRowMatchesTarget(row, { workspaceKey, sameWsNorm: target.sameWsNorm, fullNorm: target.fullNorm })) continue;
          const mapped = mapLockRow(row, sessionById, now);
          const item = { file: target.label, ...mapped };
          if (mapped.mode === 'exclusive') {
            blocked.push(item);
          } else {
            advisory.push(item);
          }
        }
      }

      return { blocked, advisory, workspaceKey, dbPath };
    });
  }

  function publishConflictAlert({
    conversationId,
    workspace = '',
    cwd = '',
    channel = null,
    file,
    lock,
    severity = 'blocked',
  } = {}) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id || !lock) return { published: false, reason: 'invalid_args' };
    return withTx(() => {
      const session = ensureSessionTx({
        conversationId: id,
        workspace,
        cwd,
        autoSubscribeDefault: true,
        runState: 'running',
      });
      const now = Date.now();
      const normFile = normalizeLockPath(file || lock.pathPattern || '');
      const pairKey = `${id}:${lock.ownerId || ''}`;
      const throttleKey = `conflict_throttle:lock:${severity}:${normFile}:${pairKey}`;
      const lastAlertAt = Number(getMetaTx(throttleKey) || 0);
      if (now - lastAlertAt < 60 * 1000) {
        return { published: false, throttled: true };
      }
      setMetaTx(throttleKey, String(now));

      const targetChannel = (typeof channel === 'string' && channel.trim())
        ? sanitizeChannel(channel)
        : (lock.channel || session.defaultChannel || 'global');
      ensureParentChannelSubTx(id, targetChannel, { unreadWindowMs: null, now });

      const ownerLabel = lock.ownerAlias || String(lock.ownerId || '').slice(0, 6);
      const alertBody = severity === 'blocked'
        ? `[文件锁拦截] ${session.alias} 尝试编辑 ${normFile}，已被 ${ownerLabel} 独占锁定（规则: ${lock.pathPattern}${lock.reason ? `，原因: ${lock.reason}` : ''}）。`
        : `[文件锁预警] ${session.alias} 正在编辑 ${normFile}，${ownerLabel} 持有建议锁（规则: ${lock.pathPattern}${lock.reason ? `，原因: ${lock.reason}` : ''}）。`;

      const info = db.prepare(`
        INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, body, created_at)
        VALUES (?, NULL, ?, ?, ?, 'conflict', 'urgent', ?, ?)
      `).run(targetChannel, id, session.alias, lock.ownerId || null, truncateBody(alertBody), now);
      const seq = Number(info.lastInsertRowid);
      pruneMessagesIfNeeded(seq, now);
      return { published: true, seq, channel: targetChannel, dbPath };
    });
  }

  function ackMessage({ conversationId = 'human-ui', seq, status = 'ack', note = '', alias = null } = {}) {
    const cleanSeq = Number(seq);
    if (!Number.isInteger(cleanSeq) || cleanSeq <= 0) {
      throw new Error('seq must be a positive integer');
    }
    if (!['ack', 'done', 'blocked'].includes(status)) {
      throw new Error("status must be 'ack', 'done', or 'blocked'");
    }
    const cleanConvId = (typeof conversationId === 'string' && conversationId.trim())
      ? conversationId.trim()
      : 'human-ui';
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 500) : '';

    return withTx(() => {
      const msgRow = db.prepare('SELECT seq FROM messages WHERE seq = ?').get(cleanSeq);
      if (!msgRow) {
        throw new Error(`Message not found: seq=${cleanSeq}`);
      }

      let resolvedAlias = (typeof alias === 'string' && alias.trim()) ? alias.trim().slice(0, 48) : '';
      if (!resolvedAlias) {
        if (cleanConvId === 'human-ui') {
          resolvedAlias = '人工调度';
        } else {
          const sessRow = getSessionRow(cleanConvId);
          resolvedAlias = sessRow ? sessRow.alias : `sess-${cleanConvId.slice(0, 6)}`;
        }
      }

      const now = Date.now();
      db.prepare(`
        INSERT INTO message_acks (seq, conversation_id, alias, status, note, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(seq, conversation_id) DO UPDATE SET
          alias = excluded.alias,
          status = excluded.status,
          note = excluded.note,
          updated_at = excluded.updated_at
      `).run(cleanSeq, cleanConvId, resolvedAlias, status, cleanNote, now);

      const acks = buildAcksMapForSeqs([cleanSeq]).get(cleanSeq) || [];
      return {
        seq: cleanSeq,
        acks,
        dbPath,
      };
    });
  }

  function searchMessages({ query, channel = null, topicId = null, kind = null, sender = null, limit = 50 } = {}) {
    const trimmed = typeof query === 'string' ? query.trim() : '';
    if (!trimmed) {
      throw new Error('query must be a non-empty string');
    }
    const rawLimit = (limit === undefined || limit === null || limit === '') ? 50 : Number(limit);
    const clampedLimit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 50;
    const cleanChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : null;
    const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
    const cleanKind = (typeof kind === 'string' && kind.trim()) ? kind.trim().slice(0, 32) : null;
    const cleanSender = (typeof sender === 'string' && sender.trim()) ? sender.trim() : null;

    return withTx(() => {
      const now = Date.now();
      const filterConditions = [];
      const filterParams = [];
      if (cleanChannel) {
        filterConditions.push('m.channel = ?');
        filterParams.push(cleanChannel);
      }
      if (cleanTopicId) {
        filterConditions.push('m.topic_id = ?');
        filterParams.push(cleanTopicId);
      }
      if (cleanKind) {
        filterConditions.push('m.kind = ?');
        filterParams.push(cleanKind);
      }
      if (cleanSender) {
        filterConditions.push('(m.sender_id = ? OR LOWER(m.sender_alias) = LOWER(?))');
        filterParams.push(cleanSender, cleanSender);
      }

      const runLikeQuery = () => {
        const likePat = `%${trimmed.replace(/[\\%_]/g, '\\$&')}%`;
        const conds = [
          "(m.body LIKE ? ESCAPE '\\' OR m.sender_alias LIKE ? ESCAPE '\\' OR COALESCE(t.title, '') LIKE ? ESCAPE '\\' OR COALESCE(m.to_session, '') LIKE ? ESCAPE '\\')",
          ...filterConditions,
        ];
        const params = [likePat, likePat, likePat, likePat, ...filterParams, clampedLimit];
        return db.prepare(`
          SELECT m.*, t.title AS topic_title
          FROM messages m
          LEFT JOIN topics t ON t.topic_id = m.topic_id
          WHERE ${conds.join(' AND ')}
          ORDER BY m.seq DESC LIMIT ?
        `).all(...params);
      };

      let rows;
      let mode;
      if (trimmed.length >= 3) {
        try {
          const ftsExpr = `"${trimmed.replace(/"/g, '""')}"`;
          const conds = ['messages_fts MATCH ?', ...filterConditions];
          const params = [ftsExpr, ...filterParams, clampedLimit];
          rows = db.prepare(`
            SELECT m.*, t.title AS topic_title
            FROM messages_fts
            JOIN messages m ON m.seq = messages_fts.seq
            LEFT JOIN topics t ON t.topic_id = m.topic_id
            WHERE ${conds.join(' AND ')}
            ORDER BY m.seq DESC LIMIT ?
          `).all(...params);
          mode = 'fts5';
        } catch {
          rows = runLikeQuery();
          mode = 'like';
        }
      } else {
        rows = runLikeQuery();
        mode = 'like';
      }

      const orderedRows = rows.reverse();
      const baseMessages = orderedRows.map((r) => mapMessageRow(r));
      const deliveryCtx = buildDeliveryContext(now);
      const acksMap = buildAcksMapForSeqs(baseMessages.map((m) => m.seq));
      const messages = baseMessages.map((m) => ({
        ...m,
        delivery: computeMessageDelivery(m, deliveryCtx),
        acks: acksMap.get(m.seq) || [],
      }));

      return {
        query: trimmed,
        mode,
        total: messages.length,
        messages,
        dbPath,
      };
    });
  }

  function generateTaskId() {
    for (let i = 0; i < 8; i++) {
      const candidate = `tsk-${crypto.randomBytes(4).toString('hex')}`;
      if (!db.prepare('SELECT 1 FROM tasks WHERE task_id = ?').get(candidate)) return candidate;
    }
    return `tsk-${Date.now().toString(16)}`;
  }

  function normalizeDependsOn(dependsOn, selfTaskId = null) {
    if (!Array.isArray(dependsOn)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of dependsOn) {
      if (typeof raw !== 'string') continue;
      const clean = raw.trim();
      if (!clean || clean === selfTaskId || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out;
  }

  function mapTaskRow(row, statusById) {
    const dependsOn = safeParseFiles(row.depends_on_json).filter((id) => typeof id === 'string' && id.trim());
    const blockingTaskIds = dependsOn.filter((depId) => statusById.get(depId) !== 'done');
    return {
      taskId: row.task_id,
      channel: row.channel,
      topicId: row.topic_id || null,
      title: row.title,
      description: row.description || '',
      status: row.status || 'todo',
      priority: row.priority || 'normal',
      assigneeId: row.assignee_id || '',
      assigneeAlias: row.assignee_alias || '',
      dependsOn,
      isDependencyBlocked: blockingTaskIds.length > 0,
      blockingTaskIds,
      createdBy: row.created_by,
      createdByAlias: row.created_by_alias,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  function buildTasksList({ channel = null, topicId = null, status = null, assigneeId = null } = {}) {
    const allRows = db.prepare('SELECT task_id, status FROM tasks').all();
    const statusById = new Map(allRows.map((r) => [r.task_id, r.status]));
    const conditions = [];
    const params = [];
    const cleanChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : null;
    const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
    const cleanStatus = (typeof status === 'string' && status.trim()) ? status.trim() : null;
    const cleanAssigneeId = (typeof assigneeId === 'string' && assigneeId.trim()) ? assigneeId.trim() : null;
    if (cleanChannel) {
      conditions.push('channel = ?');
      params.push(cleanChannel);
    }
    if (cleanTopicId) {
      conditions.push('topic_id = ?');
      params.push(cleanTopicId);
    }
    if (cleanStatus) {
      conditions.push('status = ?');
      params.push(cleanStatus);
    }
    if (cleanAssigneeId) {
      conditions.push('assignee_id = ?');
      params.push(cleanAssigneeId);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT * FROM tasks
      ${whereSql}
      ORDER BY CASE priority WHEN 'urgent' THEN 0 ELSE 1 END ASC, updated_at DESC, created_at DESC
    `).all(...params);
    return rows.map((row) => mapTaskRow(row, statusById));
  }

  function getTaskByIdTx(taskId) {
    const row = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    if (!row) return null;
    const allRows = db.prepare('SELECT task_id, status FROM tasks').all();
    const statusById = new Map(allRows.map((r) => [r.task_id, r.status]));
    return mapTaskRow(row, statusById);
  }

  function resolveAssigneeTx(rawAssigneeId) {
    const clean = typeof rawAssigneeId === 'string' ? rawAssigneeId.trim() : '';
    if (!clean) return { assigneeId: '', assigneeAlias: '' };
    if (clean === 'human-ui') return { assigneeId: 'human-ui', assigneeAlias: '人工调度' };
    const sess = getSessionRow(clean);
    return {
      assigneeId: clean,
      assigneeAlias: sess ? sess.alias : `sess-${clean.slice(0, 6)}`,
    };
  }

  function createTask({
    channel = null,
    topicId = null,
    title,
    description = '',
    priority = 'normal',
    status = 'todo',
    assigneeId = '',
    dependsOn = [],
    createdBy = 'human-ui',
    createdByAlias = null,
    workspace = '',
    cwd = '',
  } = {}) {
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 120) : '';
    if (!cleanTitle) {
      throw new Error('Task title must be a non-empty string');
    }
    const cleanStatus = typeof status === 'string' && status.trim() ? status.trim() : 'todo';
    if (!['todo', 'in_progress', 'blocked', 'done'].includes(cleanStatus)) {
      throw new Error("Task status must be 'todo', 'in_progress', 'blocked', or 'done'");
    }
    const cleanPriority = priority === 'urgent' ? 'urgent' : 'normal';
    const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 2000) : '';
    const rawCreatedBy = (typeof createdBy === 'string' && createdBy.trim()) ? createdBy.trim() : 'human-ui';
    const isHuman = rawCreatedBy === 'human-ui';

    return withTx(() => {
      let creatorSession = null;
      if (!isHuman) {
        creatorSession = ensureSessionTx({
          conversationId: rawCreatedBy,
          workspace,
          cwd,
          autoSubscribeDefault: true,
        });
      }
      const explicitAlias = (typeof createdByAlias === 'string' && createdByAlias.trim())
        ? createdByAlias.trim().slice(0, 48)
        : '';
      const creatorAlias = explicitAlias || (creatorSession ? creatorSession.alias : '人工调度');

      const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
      let targetChannel;
      if (cleanTopicId) {
        const topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
        if (!topicRow) {
          throw new Error(`Topic not found: ${cleanTopicId}`);
        }
        if (typeof channel === 'string' && channel.trim()) {
          const reqChannel = sanitizeChannel(channel);
          if (reqChannel !== topicRow.channel) {
            throw new Error(`Topic ${cleanTopicId} belongs to channel ${topicRow.channel}, not ${reqChannel}`);
          }
        }
        targetChannel = topicRow.channel;
      } else if (typeof channel === 'string' && channel.trim()) {
        targetChannel = sanitizeChannel(channel);
      } else if (creatorSession) {
        const nonGlobalSub = db.prepare(`
          SELECT channel FROM subscriptions
          WHERE conversation_id = ? AND channel != 'global'
          ORDER BY joined_at DESC LIMIT 1
        `).get(rawCreatedBy);
        targetChannel = nonGlobalSub ? nonGlobalSub.channel : creatorSession.defaultChannel;
      } else {
        targetChannel = 'global';
      }

      const taskId = generateTaskId();
      const cleanDeps = normalizeDependsOn(dependsOn, taskId);
      const assignee = resolveAssigneeTx(assigneeId);
      const now = Date.now();

      db.prepare(`
        INSERT INTO tasks (
          task_id, channel, topic_id, title, description, status, priority,
          assignee_id, assignee_alias, depends_on_json, created_by, created_by_alias,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        taskId,
        targetChannel,
        cleanTopicId,
        cleanTitle,
        cleanDesc,
        cleanStatus,
        cleanPriority,
        assignee.assigneeId,
        assignee.assigneeAlias,
        JSON.stringify(cleanDeps),
        rawCreatedBy,
        creatorAlias,
        now,
        now
      );

      return {
        ...getTaskByIdTx(taskId),
        dbPath,
      };
    });
  }

  function listTasks({ channel = null, topicId = null, status = null, assigneeId = null } = {}) {
    return withTx(() => ({
      tasks: buildTasksList({ channel, topicId, status, assigneeId }),
      channelFilter: (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : null,
      dbPath,
    }));
  }

  function claimTask({ taskId, conversationId, force = false, workspace = '', cwd = '' } = {}) {
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!cleanTaskId) throw new Error('taskId is required');
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) throw new Error('conversationId is required');

    return withTx(() => {
      const session = ensureSessionTx({
        conversationId: id,
        workspace,
        cwd,
        autoSubscribeDefault: true,
      });
      const existing = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(cleanTaskId);
      if (!existing) {
        throw new Error(`Task not found: ${cleanTaskId}`);
      }
      if (existing.assignee_id && existing.assignee_id !== id && !force) {
        throw new Error(`Task ${cleanTaskId} is already assigned to ${existing.assignee_alias || existing.assignee_id}`);
      }
      const nextStatus = existing.status === 'todo' ? 'in_progress' : existing.status;
      const now = Date.now();
      db.prepare(`
        UPDATE tasks
        SET assignee_id = ?, assignee_alias = ?, status = ?, updated_at = ?
        WHERE task_id = ?
      `).run(id, session.alias, nextStatus, now, cleanTaskId);

      return {
        ...getTaskByIdTx(cleanTaskId),
        dbPath,
      };
    });
  }

  function updateTask({ taskId, title, description, status, priority, assigneeId, dependsOn } = {}) {
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!cleanTaskId) throw new Error('taskId is required');

    return withTx(() => {
      const existing = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(cleanTaskId);
      if (!existing) {
        throw new Error(`Task not found: ${cleanTaskId}`);
      }
      let nextTitle = existing.title;
      if (title !== undefined) {
        const trimmed = typeof title === 'string' ? title.trim().slice(0, 120) : '';
        if (!trimmed) throw new Error('Task title must be a non-empty string');
        nextTitle = trimmed;
      }
      const nextDesc = description !== undefined
        ? (typeof description === 'string' ? description.trim().slice(0, 2000) : '')
        : existing.description;

      let nextStatus = existing.status;
      if (status !== undefined) {
        const trimmedStatus = typeof status === 'string' ? status.trim() : '';
        if (!['todo', 'in_progress', 'blocked', 'done'].includes(trimmedStatus)) {
          throw new Error("Task status must be 'todo', 'in_progress', 'blocked', or 'done'");
        }
        nextStatus = trimmedStatus;
      }

      let nextPriority = existing.priority;
      if (priority !== undefined) {
        if (priority !== 'normal' && priority !== 'urgent') {
          throw new Error("Task priority must be 'normal' or 'urgent'");
        }
        nextPriority = priority;
      }

      let nextAssigneeId = existing.assignee_id;
      let nextAssigneeAlias = existing.assignee_alias;
      if (assigneeId !== undefined) {
        const resolved = resolveAssigneeTx(assigneeId || '');
        nextAssigneeId = resolved.assigneeId;
        nextAssigneeAlias = resolved.assigneeAlias;
      }

      const nextDependsOnJson = dependsOn !== undefined
        ? JSON.stringify(normalizeDependsOn(dependsOn, cleanTaskId))
        : existing.depends_on_json;

      const now = Date.now();
      db.prepare(`
        UPDATE tasks
        SET title = ?, description = ?, status = ?, priority = ?,
            assignee_id = ?, assignee_alias = ?, depends_on_json = ?, updated_at = ?
        WHERE task_id = ?
      `).run(
        nextTitle,
        nextDesc,
        nextStatus,
        nextPriority,
        nextAssigneeId,
        nextAssigneeAlias,
        nextDependsOnJson,
        now,
        cleanTaskId
      );

      return {
        ...getTaskByIdTx(cleanTaskId),
        dbPath,
      };
    });
  }

  function deleteTask({ taskId } = {}) {
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!cleanTaskId) throw new Error('taskId is required');

    return withTx(() => {
      const info = db.prepare('DELETE FROM tasks WHERE task_id = ?').run(cleanTaskId);
      const deleted = Number(info.changes || 0) > 0;
      if (deleted) {
        const otherRows = db.prepare('SELECT task_id, depends_on_json FROM tasks').all();
        const updateStmt = db.prepare('UPDATE tasks SET depends_on_json = ? WHERE task_id = ?');
        for (const r of otherRows) {
          const deps = safeParseFiles(r.depends_on_json);
          if (deps.includes(cleanTaskId)) {
            updateStmt.run(JSON.stringify(deps.filter((d) => d !== cleanTaskId)), r.task_id);
          }
        }
      }
      return {
        taskId: cleanTaskId,
        deleted,
        dbPath,
      };
    });
  }

  function applyPlaybook({ playbookId, channel = 'global', memberIds = [], customGoal = '' } = {}) {
    const cleanPlaybookId = typeof playbookId === 'string' ? playbookId.trim() : '';
    const spec = cleanPlaybookId && Object.prototype.hasOwnProperty.call(PLAYBOOK_CATALOG, cleanPlaybookId)
      ? PLAYBOOK_CATALOG[cleanPlaybookId]
      : null;
    if (!spec) {
      throw new Error(`Unknown playbookId: ${cleanPlaybookId || '(empty)'}`);
    }
    const cleanGoal = typeof customGoal === 'string' ? customGoal.trim().slice(0, 500) : '';
    const targetChannel = sanitizeChannel(
      (typeof channel === 'string' && channel.trim()) ? channel : 'global'
    );

    return withTx(() => {
      const now = Date.now();
      if (targetChannel !== 'global' && !targetChannel.startsWith('ws:')) {
        const existingMeta = db.prepare('SELECT channel FROM channels_meta WHERE channel = ?').get(targetChannel);
        if (!existingMeta) {
          db.prepare(`
            INSERT INTO channels_meta (channel, display_name, description, archived, created_by, created_at, updated_at)
            VALUES (?, ?, '', 0, 'human-ui', ?, ?)
          `).run(targetChannel, targetChannel, now, now);
        } else {
          db.prepare('UPDATE channels_meta SET archived = 0, updated_at = ? WHERE channel = ?')
            .run(now, targetChannel);
        }
      }

      let resolvedMembers = filterExistingSessionIds(memberIds);
      if (resolvedMembers.length === 0) {
        const activeCutoff = now - 120 * 60 * 1000;
        const watchCutoff = now - WATCH_LIVE_WINDOW_MS;
        const cliWorkerCutoff = now - CLI_WORKER_LIVE_WINDOW_MS;
        const inChannelRows = db.prepare(`
          SELECT se.conversation_id
          FROM subscriptions su
          JOIN sessions se ON se.conversation_id = su.conversation_id
          WHERE su.channel = ? AND se.conversation_id != 'human-ui'
            AND (
              se.last_seen_at >= ?
              OR (se.watch_token != '' AND se.watch_stop_requested = 0 AND se.watch_heartbeat_at >= ?)
              OR (se.runtime = 'cli' AND se.cli_auto_wake = 1)
              OR (se.cli_active_pid > 0 AND se.cli_active_heartbeat_at >= ?)
            )
          ORDER BY se.last_seen_at DESC
        `).all(targetChannel, activeCutoff, watchCutoff, cliWorkerCutoff);
        resolvedMembers = inChannelRows.map((r) => r.conversation_id);
      }
      if (resolvedMembers.length === 0) {
        const allSessRows = db.prepare(
          "SELECT * FROM sessions WHERE conversation_id != 'human-ui' ORDER BY last_seen_at DESC"
        ).all();
        for (const r of allSessRows) {
          const mapped = mapSessionBase(r);
          const effective = computeEffectiveSessionState(mapped, now);
          if (effective.status === 'online') {
            resolvedMembers.push(mapped.conversationId);
          }
        }
      }

      const topicId = generateTopicId();
      const topicTitle = (cleanGoal ? `${spec.title}：${cleanGoal.slice(0, 40)}` : spec.title).slice(0, 80);
      db.prepare(`
        INSERT INTO topics (topic_id, channel, title, status, created_by, created_by_alias, resolution, created_at, updated_at)
        VALUES (?, ?, ?, 'open', 'human-ui', '人工调度', '', ?, ?)
      `).run(topicId, targetChannel, topicTitle, now, now);

      const addMemberStmt = db.prepare(
        'INSERT OR IGNORE INTO topic_members (conversation_id, topic_id, last_seen_seq, joined_at) VALUES (?, ?, 0, ?)'
      );
      for (const cid of resolvedMembers) {
        ensureParentChannelSubTx(cid, targetChannel, { unreadWindowMs: null, now });
        addMemberStmt.run(cid, topicId, now);
      }

      const createdTaskIds = [];
      const insertTaskStmt = db.prepare(`
        INSERT INTO tasks (
          task_id, channel, topic_id, title, description, status, priority,
          assignee_id, assignee_alias, depends_on_json, created_by, created_by_alias,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'todo', ?, '', '', ?, 'human-ui', '人工调度', ?, ?)
      `);
      for (let idx = 0; idx < spec.tasks.length; idx++) {
        const tpl = spec.tasks[idx];
        const taskId = generateTaskId();
        const deps = (typeof tpl.dependsOnIndex === 'number' && createdTaskIds[tpl.dependsOnIndex])
          ? [createdTaskIds[tpl.dependsOnIndex]]
          : [];
        const desc = idx === 0 && cleanGoal
          ? `目标：${cleanGoal}\n${tpl.description}`.slice(0, 2000)
          : tpl.description;
        insertTaskStmt.run(
          taskId,
          targetChannel,
          topicId,
          tpl.title,
          desc,
          tpl.priority === 'urgent' ? 'urgent' : 'normal',
          JSON.stringify(deps),
          now,
          now
        );
        createdTaskIds.push(taskId);
      }

      const tasks = createdTaskIds.map((id) => getTaskByIdTx(id));
      const goalLine = cleanGoal ? `\n目标：${cleanGoal}` : '';
      const stepLines = tasks.map((t, idx) => `${idx + 1}. [${t.taskId}] ${t.title}`);
      const kickoffBody = [
        `[协作剧本启动] ${spec.title}（话题 ${topicId}）${goalLine}`,
        '请各参与会话先调用 sync_ack 确认收到，并按以下联动步骤认领推进（sync_task）：',
        ...stepLines,
      ].join('\n');

      const msgInfo = db.prepare(`
        INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, require_ack, body, created_at)
        VALUES (?, ?, 'human-ui', '人工调度', NULL, 'msg', 'urgent', 1, ?, ?)
      `).run(targetChannel, topicId, truncateBody(kickoffBody), now);
      const kickoffSeq = Number(msgInfo.lastInsertRowid);
      pruneMessagesIfNeeded(kickoffSeq, now);

      const topic = getTopicById(topicId, null);
      return {
        playbookId: cleanPlaybookId,
        channel: targetChannel,
        topic,
        tasks,
        kickoffSeq,
        dbPath,
      };
    });
  }

  function clearChannel(channel, { pruneSessions = false, keepSubscriptions = false, topicId = null } = {}) {
    return withTx(() => {
      const cleanTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : '';
      if (cleanTopicId) {
        const topicRow = db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(cleanTopicId);
        if (!topicRow) {
          throw new Error(`Topic not found: ${cleanTopicId}`);
        }
        if (typeof channel === 'string' && channel.trim()) {
          const reqChannel = sanitizeChannel(channel);
          if (reqChannel !== topicRow.channel) {
            throw new Error(`Topic ${cleanTopicId} belongs to channel ${topicRow.channel}, not ${reqChannel}`);
          }
        }
        db.prepare('DELETE FROM message_acks WHERE seq IN (SELECT seq FROM messages WHERE topic_id = ?)').run(cleanTopicId);
        const msgDel = db.prepare('DELETE FROM messages WHERE topic_id = ?').run(cleanTopicId);
        db.prepare('UPDATE topic_members SET last_seen_seq = 0 WHERE topic_id = ?').run(cleanTopicId);
        db.prepare('UPDATE topics SET updated_at = ? WHERE topic_id = ?').run(Date.now(), cleanTopicId);
        return {
          channel: topicRow.channel,
          topicId: cleanTopicId,
          deletedMessages: Number(msgDel.changes || 0),
          deletedSubscriptions: 0,
          prunedSessions: 0,
          dbPath,
        };
      }

      const target = sanitizeChannel(channel);
      const shouldPrune = Boolean(pruneSessions);
      const preserveSubscriptions = Boolean(keepSubscriptions && !shouldPrune);
      const subSessions = shouldPrune
        ? db.prepare('SELECT DISTINCT conversation_id FROM subscriptions WHERE channel = ?').all(target).map((r) => r.conversation_id)
        : [];
      db.prepare('DELETE FROM message_acks WHERE seq IN (SELECT seq FROM messages WHERE channel = ?)').run(target);
      const msgDel = db.prepare('DELETE FROM messages WHERE channel = ?').run(target);
      let deletedSubscriptions = 0;
      if (preserveSubscriptions) {
        db.prepare('UPDATE subscriptions SET last_seen_seq = 0 WHERE channel = ?').run(target);
        db.prepare(
          'UPDATE topic_members SET last_seen_seq = 0 WHERE topic_id IN (SELECT topic_id FROM topics WHERE channel = ?)'
        ).run(target);
      } else {
        db.prepare(
          'DELETE FROM topic_members WHERE topic_id IN (SELECT topic_id FROM topics WHERE channel = ?)'
        ).run(target);
        db.prepare('DELETE FROM topics WHERE channel = ?').run(target);
        db.prepare('DELETE FROM tasks WHERE channel = ?').run(target);
        db.prepare('DELETE FROM file_locks WHERE channel = ?').run(target);
        db.prepare('DELETE FROM channels_meta WHERE channel = ?').run(target);
        const subDel = db.prepare('DELETE FROM subscriptions WHERE channel = ?').run(target);
        deletedSubscriptions = Number(subDel.changes || 0);
      }
      let prunedSessions = 0;
      if (shouldPrune) {
        for (const cid of subSessions) {
          const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM subscriptions WHERE conversation_id = ?').get(cid);
          if (Number(remaining?.cnt || 0) === 0) {
            db.prepare('DELETE FROM topic_members WHERE conversation_id = ?').run(cid);
            db.prepare('DELETE FROM cli_events WHERE conversation_id = ?').run(cid);
            db.prepare('DELETE FROM cli_jobs WHERE conversation_id = ?').run(cid);
            const sDel = db.prepare('DELETE FROM sessions WHERE conversation_id = ?').run(cid);
            prunedSessions += Number(sDel.changes || 0);
          }
        }
      }
      return {
        channel: target,
        topicId: null,
        deletedMessages: Number(msgDel.changes || 0),
        deletedSubscriptions,
        prunedSessions,
        dbPath,
      };
    });
  }

  function getDashboardSnapshot({
    channel = null,
    topicId = null,
    sinceSeq = null,
    activeWithinMinutes = 120,
    limit = 80,
  } = {}) {
    return withTx(() => {
      const now = Date.now();
      const targetChannel = (typeof channel === 'string' && channel.trim()) ? sanitizeChannel(channel) : null;
      const targetTopicId = (typeof topicId === 'string' && topicId.trim()) ? topicId.trim() : null;
      const rawMin = (activeWithinMinutes === undefined || activeWithinMinutes === null || activeWithinMinutes === '')
        ? 120
        : Number(activeWithinMinutes);
      const minutes = Number.isFinite(rawMin) ? Math.max(1, Math.min(10080, rawMin)) : 120;
      const activeCutoff = now - minutes * 60 * 1000;

      const rawLimit = (limit === undefined || limit === null || limit === '') ? 80 : Number(limit);
      const clampedLimit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(200, Math.trunc(rawLimit)))
        : 80;

      const rawSince = typeof sinceSeq === 'number'
        ? sinceSeq
        : (typeof sinceSeq === 'string' && sinceSeq.trim() !== '' ? Number(sinceSeq) : NaN);
      const incremental = Number.isInteger(rawSince) && rawSince > 0;

      const latestSeqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages').get();
      const latestSeq = Number(latestSeqRow?.max_seq || 0);

      const topics = buildTopicsList({ includeArchived: true });

      const channelMap = new Map();
      const ensureChannelEntry = (name) => {
        let entry = channelMap.get(name);
        if (!entry) {
          entry = {
            name,
            displayName: '',
            description: '',
            archived: false,
            isCustom: false,
            messageCount: 0,
            channelMessageCount: 0,
            topicCount: 0,
            openTopicCount: 0,
            activeSessionCount: 0,
            memberIds: [],
            latestSeq: 0,
            lastActivityAt: null,
          };
          channelMap.set(name, entry);
        }
        return entry;
      };

      const metaRows = db.prepare('SELECT * FROM channels_meta').all();
      for (const meta of metaRows) {
        const entry = ensureChannelEntry(meta.channel);
        entry.displayName = meta.display_name || '';
        entry.description = meta.description || '';
        entry.archived = Boolean(meta.archived);
        entry.isCustom = meta.channel !== 'global' && !meta.channel.startsWith('ws:');
        const updatedAt = meta.updated_at !== null && meta.updated_at !== undefined ? Number(meta.updated_at) : null;
        if (updatedAt !== null && (entry.lastActivityAt === null || updatedAt > entry.lastActivityAt)) {
          entry.lastActivityAt = updatedAt;
        }
      }

      const msgStatsRows = db.prepare(`
        SELECT channel,
               COUNT(*) AS message_count,
               SUM(CASE WHEN topic_id IS NULL THEN 1 ELSE 0 END) AS channel_message_count,
               COALESCE(MAX(seq), 0) AS latest_seq,
               MAX(created_at) AS last_msg_at
        FROM messages
        GROUP BY channel
      `).all();
      for (const row of msgStatsRows) {
        const entry = ensureChannelEntry(row.channel);
        entry.messageCount = Number(row.message_count || 0);
        entry.channelMessageCount = Number(row.channel_message_count || 0);
        entry.latestSeq = Number(row.latest_seq || 0);
        const lastMsgAt = row.last_msg_at !== null && row.last_msg_at !== undefined ? Number(row.last_msg_at) : null;
        if (lastMsgAt !== null && (entry.lastActivityAt === null || lastMsgAt > entry.lastActivityAt)) {
          entry.lastActivityAt = lastMsgAt;
        }
      }

      const watchCutoff = now - WATCH_LIVE_WINDOW_MS;
      const cliWorkerCutoff = now - CLI_WORKER_LIVE_WINDOW_MS;
      const subStatsRows = db.prepare(`
        SELECT su.channel,
               SUM(CASE
                 WHEN se.last_seen_at >= ?
                   OR (se.watch_token != '' AND se.watch_stop_requested = 0 AND se.watch_heartbeat_at >= ?)
                   OR (se.runtime = 'cli' AND se.cli_auto_wake = 1)
                   OR (se.cli_active_pid > 0 AND se.cli_active_heartbeat_at >= ?)
                 THEN 1 ELSE 0 END) AS active_session_count,
               MAX(COALESCE(se.last_seen_at, su.joined_at)) AS last_sub_at
        FROM subscriptions su
        LEFT JOIN sessions se ON se.conversation_id = su.conversation_id
        GROUP BY su.channel
      `).all(activeCutoff, watchCutoff, cliWorkerCutoff);
      for (const row of subStatsRows) {
        const entry = ensureChannelEntry(row.channel);
        entry.activeSessionCount = Number(row.active_session_count || 0);
        const lastSubAt = row.last_sub_at !== null && row.last_sub_at !== undefined ? Number(row.last_sub_at) : null;
        if (lastSubAt !== null && (entry.lastActivityAt === null || lastSubAt > entry.lastActivityAt)) {
          entry.lastActivityAt = lastSubAt;
        }
      }

      const subMemberRows = db.prepare(
        'SELECT channel, conversation_id FROM subscriptions ORDER BY joined_at ASC, conversation_id ASC'
      ).all();
      for (const row of subMemberRows) {
        const entry = ensureChannelEntry(row.channel);
        entry.memberIds.push(row.conversation_id);
      }

      for (const t of topics) {
        const entry = ensureChannelEntry(t.channel);
        entry.topicCount += 1;
        if (t.status === 'open') {
          entry.openTopicCount += 1;
        }
        if (t.updatedAt && (entry.lastActivityAt === null || t.updatedAt > entry.lastActivityAt)) {
          entry.lastActivityAt = t.updatedAt;
        }
      }

      if (channelMap.size === 0) {
        ensureChannelEntry('global');
      }

      const channels = Array.from(channelMap.values()).sort((a, b) => {
        const actDiff = (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
        if (actDiff !== 0) return actDiff;
        return a.name.localeCompare(b.name);
      });

      const sessionRows = db.prepare(`
        SELECT * FROM sessions
        WHERE last_seen_at >= ?
          OR (watch_token != '' AND watch_stop_requested = 0 AND watch_heartbeat_at >= ?)
          OR (runtime = 'cli' AND cli_auto_wake = 1)
          OR (cli_active_pid > 0 AND cli_active_heartbeat_at >= ?)
        ORDER BY last_seen_at DESC
      `).all(activeCutoff, watchCutoff, cliWorkerCutoff);
      const sessions = sessionRows.map((row) => {
        const mapped = mapSession(row);
        const lastSeenAgoSec = Math.max(0, Math.round((now - mapped.lastSeenAt) / 1000));
        const effective = computeEffectiveSessionState(mapped, now);
        return {
          conversationId: mapped.conversationId,
          shortId: mapped.conversationId.slice(0, 6),
          alias: mapped.alias,
          workspace: mapped.workspace,
          gitBranch: mapped.gitBranch || '',
          gitWorktree: mapped.gitWorktree || '',
          runtime: mapped.runtime,
          cliManaged: mapped.cliManaged,
          cliAutoWake: mapped.cliAutoWake,
          cliPermissionMode: mapped.cliPermissionMode,
          cliModel: mapped.cliModel,
          cliActivePid: mapped.cliActivePid,
          cliLastStep: mapped.cliLastStep,
          cliChainDepth: mapped.cliChainDepth,
          defaultChannel: mapped.defaultChannel,
          channels: mapped.channels,
          topicIds: mapped.topicIds,
          taskSummary: mapped.taskSummary || '',
          lastEditedFiles: mapped.lastEditedFiles,
          lastSeenAt: mapped.lastSeenAt,
          lastSeenAgoSec,
          status: effective.status,
          runState: effective.runState,
          isWatching: effective.isWatching,
          isCliReady: Boolean(effective.isCliReady),
          watchHeartbeatAt: mapped.watchHeartbeatAt,
          watchPid: mapped.watchPid,
        };
      });

      let messageRows;
      if (incremental) {
        if (targetTopicId) {
          messageRows = db.prepare(`
            SELECT m.*, t.title AS topic_title
            FROM messages m
            LEFT JOIN topics t ON t.topic_id = m.topic_id
            WHERE m.topic_id = ? AND m.seq > ?
            ORDER BY m.seq ASC LIMIT ?
          `).all(targetTopicId, rawSince, clampedLimit);
        } else if (targetChannel) {
          messageRows = db.prepare(`
            SELECT m.*, t.title AS topic_title
            FROM messages m
            LEFT JOIN topics t ON t.topic_id = m.topic_id
            WHERE m.channel = ? AND m.seq > ?
            ORDER BY m.seq ASC LIMIT ?
          `).all(targetChannel, rawSince, clampedLimit);
        } else {
          messageRows = db.prepare(`
            SELECT m.*, t.title AS topic_title
            FROM messages m
            LEFT JOIN topics t ON t.topic_id = m.topic_id
            WHERE m.seq > ?
            ORDER BY m.seq ASC LIMIT ?
          `).all(rawSince, clampedLimit);
        }
      } else if (targetTopicId) {
        messageRows = db.prepare(`
          SELECT m.*, t.title AS topic_title
          FROM messages m
          LEFT JOIN topics t ON t.topic_id = m.topic_id
          WHERE m.topic_id = ?
          ORDER BY m.seq DESC LIMIT ?
        `).all(targetTopicId, clampedLimit).reverse();
      } else if (targetChannel) {
        messageRows = db.prepare(`
          SELECT m.*, t.title AS topic_title
          FROM messages m
          LEFT JOIN topics t ON t.topic_id = m.topic_id
          WHERE m.channel = ?
          ORDER BY m.seq DESC LIMIT ?
        `).all(targetChannel, clampedLimit).reverse();
      } else {
        messageRows = db.prepare(`
          SELECT m.*, t.title AS topic_title
          FROM messages m
          LEFT JOIN topics t ON t.topic_id = m.topic_id
          ORDER BY m.seq DESC LIMIT ?
        `).all(clampedLimit).reverse();
      }

      const deliveryCtx = buildDeliveryContext(now);
      const baseMessages = messageRows.map((r) => mapMessageRow(r));
      const acksMap = buildAcksMapForSeqs(baseMessages.map((m) => m.seq));
      const messages = baseMessages.map((mapped) => ({
        ...mapped,
        delivery: computeMessageDelivery(mapped, deliveryCtx),
        acks: acksMap.get(mapped.seq) || [],
      }));
      const locks = buildLocksList({ channel: targetChannel, now });
      const tasks = buildTasksList({ channel: targetChannel });
      const uiPrefs = getUiPrefsTx();
      const activeCliJobs = buildActiveCliJobsTx(now);

      return {
        dbPath,
        serverTime: now,
        latestSeq,
        incremental,
        channels,
        topics,
        sessions,
        messages,
        locks,
        tasks,
        activeCliJobs,
        uiPrefs,
      };
    });
  }

  function getStatusSnapshot() {
    return withTx(() => {
      const now = Date.now();
      const sessions = db.prepare('SELECT * FROM sessions ORDER BY last_seen_at DESC').all().map((row) => {
        const mapped = mapSession(row);
        const effective = computeEffectiveSessionState(mapped, now);
        return {
          ...mapped,
          status: effective.status,
          runState: effective.runState,
          isWatching: effective.isWatching,
          isCliReady: Boolean(effective.isCliReady),
          subscriptions: getSubscriptions(row.conversation_id),
        };
      });
      const channelsMeta = db.prepare('SELECT * FROM channels_meta ORDER BY updated_at DESC, channel ASC').all().map((r) => ({
        channel: r.channel,
        displayName: r.display_name,
        description: r.description,
        archived: Boolean(r.archived),
        createdBy: r.created_by,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      }));
      const topics = buildTopicsList({ includeArchived: true });
      const baseRecent = db.prepare(`
        SELECT m.*, t.title AS topic_title
        FROM messages m
        LEFT JOIN topics t ON t.topic_id = m.topic_id
        ORDER BY m.seq DESC LIMIT 30
      `).all().reverse().map((r) => mapMessageRow(r));
      const acksMap = buildAcksMapForSeqs(baseRecent.map((m) => m.seq));
      const recentMessages = baseRecent.map((m) => ({
        ...m,
        acks: acksMap.get(m.seq) || [],
      }));
      const locks = buildLocksList({ now });
      const tasks = buildTasksList({});
      const activeCliJobs = buildActiveCliJobsTx(now);
      return {
        dbPath,
        lastHookDbPath: getMetaTx('last_hook_db_path'),
        sessionCount: sessions.length,
        sessions,
        channelsMeta,
        topics,
        recentMessages,
        locks,
        tasks,
        activeCliJobs,
      };
    });
  }

  function close() {
    db.close();
  }

  return {
    dataDir,
    dbPath,
    upsertSession,
    getSession,
    getMaxSeq,
    configureCliSession,
    createCliJob,
    updateCliJob,
    getCliJob,
    listActiveCliJobs,
    tryAcquireCliWorkerLease,
    heartbeatCliWorker,
    releaseCliWorkerLease,
    requestStopCliWorker,
    appendCliEvent,
    listCliEvents,
    recordAutoWakeHop,
    joinChannel,
    leaveChannel,
    createChannel,
    updateChannelMeta,
    setChannelMembers,
    createTopic,
    setTopicMembers,
    joinTopic,
    leaveTopic,
    updateTopic,
    listTopics,
    getTopicById,
    publishMessage,
    publishHumanMessage,
    renameSession,
    pullUnread,
    readMessages,
    listSessions,
    recordFileEdits,
    acquireFileLocks,
    releaseFileLocks,
    listFileLocks,
    checkFileLocks,
    publishConflictAlert,
    ackMessage,
    searchMessages,
    createTask,
    listTasks,
    claimTask,
    updateTask,
    deleteTask,
    applyPlaybook,
    getStopContinueCount,
    incrementStopContinueCount,
    setSessionRunState,
    registerWatch,
    heartbeatWatch,
    requestStopWatch,
    clearWatch,
    computeEffectiveSessionState,
    computeMessageDelivery,
    setMeta,
    getMeta,
    getUiPrefs,
    setUiPref,
    clearChannel,
    getDashboardSnapshot,
    getStatusSnapshot,
    close,
  };
}

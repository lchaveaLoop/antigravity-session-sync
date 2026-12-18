import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { formatMessagesBlock } from './store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_SCRIPT_PATH = path.resolve(__dirname, '..', 'scripts', 'cli.mjs');
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function killProcessTree(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (process.platform === 'win32') {
    try {
      const res = spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      return res.status === 0;
    } catch {
      return false;
    }
  }
  try {
    process.kill(n, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary() {
  const envBin = typeof process.env.SESSION_SYNC_AGY_BIN === 'string'
    ? process.env.SESSION_SYNC_AGY_BIN.trim()
    : '';
  if (envBin) {
    const resolved = path.resolve(envBin);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        return resolved;
      }
    } catch {}
  }

  const pathVar = process.env.PATH || process.env.Path || '';
  const pathDirs = pathVar.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  const candidateNames = process.platform === 'win32'
    ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy']
    : ['agy'];

  for (const dir of pathDirs) {
    for (const name of candidateNames) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const winFallback = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    try {
      if (fs.existsSync(winFallback) && fs.statSync(winFallback).isFile()) {
        return winFallback;
      }
    } catch {}
  }

  return '';
}

function buildSpawnSpec(agyBin, agyArgs) {
  const lower = String(agyBin || '').toLowerCase();
  if (lower.endsWith('.mjs') || lower.endsWith('.js')) {
    return {
      command: process.execPath,
      args: ['--no-warnings', agyBin, ...agyArgs],
    };
  }
  if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return {
      command: comspec,
      args: ['/d', '/c', agyBin, ...agyArgs],
    };
  }
  return {
    command: agyBin,
    args: agyArgs,
  };
}

export function spawnAgyChild(agyBin, agyArgs, options = {}) {
  const spec = buildSpawnSpec(agyBin, agyArgs);
  return spawn(spec.command, spec.args, {
    ...options,
    shell: false,
    windowsHide: true,
  });
}

export function spawnAgySync(agyBin, agyArgs, options = {}) {
  const spec = buildSpawnSpec(agyBin, agyArgs);
  return spawnSync(spec.command, spec.args, {
    ...options,
    shell: false,
    windowsHide: true,
  });
}

export function ensureCliSafeSettingsFile(dataDir) {
  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const target = path.join(resolvedDir, 'cli-safe-settings.json');
  const desired = `${JSON.stringify({
    permissions: {
      allow: [
        'mcp(session-sync_bus/*)',
        'mcp(agy-fast_fast/*)',
      ],
    },
  }, null, 2)}\n`;
  let existing = '';
  try {
    if (fs.existsSync(target)) {
      existing = fs.readFileSync(target, 'utf8');
    }
  } catch {}
  if (existing !== desired) {
    fs.writeFileSync(target, desired, 'utf8');
  }
  return target;
}

function fileUriToLocalPath(rawUri) {
  if (typeof rawUri !== 'string') return '';
  const trimmed = rawUri.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    const u = new URL(trimmed);
    let p = decodeURIComponent(u.pathname || '');
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(p)) {
      p = p.slice(1);
    }
    return p;
  } catch {
    return '';
  }
}

function parseWorkspaceUrisField(rawField) {
  if (typeof rawField !== 'string' || !rawField.trim()) return '';
  const trimmed = rawField.trim();
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const p = fileUriToLocalPath(String(item || ''));
          if (p) return p;
        }
      }
    } catch {}
  }
  return fileUriToLocalPath(trimmed);
}

export function discoverLocalCliConversations(store, { limit = 30 } = {}) {
  const summaryDbPath = (typeof process.env.SESSION_SYNC_CLI_SUMMARY_DB === 'string' && process.env.SESSION_SYNC_CLI_SUMMARY_DB.trim())
    ? path.resolve(process.env.SESSION_SYNC_CLI_SUMMARY_DB.trim())
    : path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');

  if (!fs.existsSync(summaryDbPath)) {
    return [];
  }

  const clamped = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 30)));
  let cliDb = null;
  try {
    cliDb = new DatabaseSync(summaryDbPath, { open: true, readOnly: true });
    const rows = cliDb.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time,
             workspace_uris, status, parent_conversation_id, killed
      FROM conversation_summaries
      WHERE app_data_dir = 'antigravity-cli'
        AND killed = 0
        AND (parent_conversation_id IS NULL OR parent_conversation_id = '')
      ORDER BY last_modified_time DESC
      LIMIT ?
    `).all(clamped);

    return rows
      .filter((r) => typeof r.conversation_id === 'string' && r.conversation_id.trim())
      .map((r) => {
        const cid = r.conversation_id.trim();
        const existing = store?.getSession ? store.getSession(cid) : null;
        const wsPath = parseWorkspaceUrisField(r.workspace_uris || '');
        const title = (typeof r.title === 'string' && r.title.trim())
          ? r.title.trim()
          : ((typeof r.preview === 'string' && r.preview.trim()) ? r.preview.trim().slice(0, 80) : `cli-${cid.slice(0, 6)}`);
        return {
          conversationId: cid,
          shortId: cid.slice(0, 6),
          title,
          preview: typeof r.preview === 'string' ? r.preview.trim().slice(0, 120) : '',
          stepCount: Number(r.step_count || 0),
          lastModifiedTime: r.last_modified_time || '',
          workspace: wsPath,
          status: r.status || '',
          alreadyImported: Boolean(existing),
          alias: existing?.alias || '',
          cliAutoWake: existing ? Boolean(existing.cliAutoWake) : false,
          runState: existing?.runState || 'idle',
          channels: existing?.channels || [],
        };
      });
  } catch {
    return [];
  } finally {
    if (cliDb) {
      try { cliDb.close(); } catch {}
    }
  }
}

function parseAgyModelsOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const models = [];
  const seen = new Set();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const id = line.slice(0, tabIdx).trim();
    const label = line.slice(tabIdx + 1).trim() || id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

export function detectCliEnvironment(store, { refresh = false } = {}) {
  const agyBin = resolveAgyBinary();
  let models = [];

  if (agyBin) {
    const now = Date.now();
    let cacheHit = false;
    if (!refresh && store?.getMeta) {
      try {
        const rawCache = store.getMeta('cli_models_cache_v1');
        if (rawCache) {
          const parsed = JSON.parse(rawCache);
          if (
            parsed &&
            parsed.agyBin === agyBin &&
            Array.isArray(parsed.models) &&
            (now - Number(parsed.fetchedAt || 0)) < MODEL_CACHE_TTL_MS
          ) {
            models = parsed.models;
            cacheHit = true;
          }
        }
      } catch {}
    }

    if (!cacheHit && process.env.SESSION_SYNC_SKIP_MODEL_PROBE !== '1') {
      try {
        const res = spawnAgySync(agyBin, ['models'], {
          timeout: 6000,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (res.status === 0 && res.stdout) {
          models = parseAgyModelsOutput(res.stdout);
          if (store?.setMeta) {
            store.setMeta('cli_models_cache_v1', JSON.stringify({
              fetchedAt: now,
              agyBin,
              models,
            }));
          }
        }
      } catch {}
    }
  }

  const discoverableCount = discoverLocalCliConversations(store, { limit: 30 }).length;
  return {
    installed: Boolean(agyBin),
    agyBin,
    models,
    discoverableCount,
    safeSettingsReady: true,
  };
}

export function launchDetachedCliWorker({
  dataDir,
  mode,
  jobId = '',
  conversationId = '',
  triggerChannel = '',
  triggerTopicId = '',
} = {}) {
  if (!dataDir || !mode) {
    return { ok: false, error: 'dataDir and mode are required' };
  }
  const args = ['--no-warnings', CLI_SCRIPT_PATH, 'worker', '--mode', mode, '--data-dir', dataDir];
  if (jobId) args.push('--job', jobId);
  if (conversationId) args.push('--session', conversationId);
  if (triggerChannel) args.push('--channel', triggerChannel);
  if (triggerTopicId) args.push('--topic', triggerTopicId);

  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        SESSION_SYNC_DATA_DIR: dataDir,
      },
    });
    child.unref();
    return { ok: true, pid: child.pid || 0 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function dispatchAutoWakeForMessage({ store, message } = {}) {
  if (!store || !message || process.env.SESSION_SYNC_DISABLE_AUTO_WAKE === '1') {
    return { wokenIds: [], throttledIds: [] };
  }
  const kind = String(message.kind || 'msg');
  if (kind === 'file_edit' || kind === 'status' || kind === 'conflict') {
    return { wokenIds: [], throttledIds: [] };
  }

  const channel = String(message.channel || '').trim();
  const topicId = message.topicId ? String(message.topicId).trim() : '';
  const senderId = String(message.senderId || '').trim();
  const toRaw = typeof message.to === 'string'
    ? message.to.trim()
    : (typeof message.toSession === 'string' ? message.toSession.trim() : '');
  const isHumanSender = senderId === 'human-ui';
  const isUrgent = message.priority === 'urgent';

  if (!toRaw && !topicId && !isHumanSender && !isUrgent) {
    return { wokenIds: [], throttledIds: [] };
  }

  let candidateSessions = [];
  try {
    const listRes = store.listSessions({
      channel: topicId ? null : (channel || null),
      activeWithinMinutes: 10080,
    });
    candidateSessions = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
  } catch {
    return { wokenIds: [], throttledIds: [] };
  }

  let topicMembers = null;
  if (topicId && typeof store.getTopicById === 'function') {
    const topic = store.getTopicById(topicId);
    if (topic && Array.isArray(topic.memberIds)) {
      topicMembers = new Set(topic.memberIds);
    }
  }

  const targetIds = [];
  const toLower = toRaw.toLowerCase();

  for (const s of candidateSessions) {
    if (!s || !s.conversationId) continue;
    if (s.conversationId === senderId || s.conversationId === 'human-ui') continue;
    if (s.runtime !== 'cli' || !s.cliAutoWake) continue;

    if (topicMembers) {
      if (!topicMembers.has(s.conversationId)) continue;
    } else if (topicId) {
      const sTopics = Array.isArray(s.topicIds) ? s.topicIds : [];
      if (!sTopics.includes(topicId)) continue;
    } else if (channel) {
      const sChannels = Array.isArray(s.channels) ? s.channels : [];
      if (!sChannels.includes(channel)) continue;
    }

    if (toRaw) {
      const matchesId = s.conversationId === toRaw;
      const matchesAlias = typeof s.alias === 'string' && s.alias.toLowerCase() === toLower;
      if (!matchesId && !matchesAlias) continue;
    }

    targetIds.push(s.conversationId);
  }

  if (targetIds.length === 0) {
    return { wokenIds: [], throttledIds: [] };
  }

  const hopRes = store.recordAutoWakeHop({
    targetIds,
    isHumanSender,
  });

  if (hopRes.throttledIds.length > 0) {
    try {
      store.publishHumanMessage({
        channel: channel || 'global',
        topicId: topicId || null,
        body: '⏸ 自动协同已连续往返 6 轮，为防止无限消耗 Token 已暂停自动唤醒；发送任意人工指令即可继续。',
        kind: 'status',
        priority: 'normal',
        senderAlias: '自动唤醒保护',
      });
    } catch {}
  }

  const wokenIds = [];
  for (const cid of hopRes.allowedIds) {
    const launched = launchDetachedCliWorker({
      dataDir: store.dataDir,
      mode: 'wake',
      conversationId: cid,
      triggerChannel: channel,
      triggerTopicId: topicId,
    });
    if (launched.ok) {
      wokenIds.push(cid);
    }
  }

  return {
    wokenIds,
    throttledIds: hopRes.throttledIds,
  };
}

function shortToolLabel(name) {
  const s = String(name || '').trim();
  if (!s) return 'tool';
  return s
    .replace(/^mcp_session-sync_bus_/, '')
    .replace(/^mcp_agy-fast_fast_/, '');
}

function extractResponsePreview(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 70 ? `${clean.slice(0, 70)}…` : clean;
}

function sessionPublishedMsgSince(store, conversationId, sinceSeq) {
  try {
    const res = store.readMessages({
      conversationId,
      limit: 15,
      markRead: false,
    });
    const msgs = Array.isArray(res?.messages) ? res.messages : [];
    return msgs.some((m) => Number(m.seq) > Number(sinceSeq) && m.senderId === conversationId && m.kind === 'msg');
  } catch {
    return false;
  }
}

function buildSpawnPrompt({ alias, channel, topicId, initialPrompt }) {
  const topicNote = topicId ? `（话题 ${topicId}）` : '';
  const task = typeof initialPrompt === 'string' ? initialPrompt.trim() : '';
  if (task) {
    return [
      `你是「${alias}」，已接入 SessionSync 频道 ${channel}${topicNote}。`,
      `任务：${task}`,
      '如要修改文件请先调用 sync_lock 检查或申请文件锁；完成后请调用 sync_publish 汇报关键结论。',
    ].join('\n');
  }
  return `你已作为「${alias}」接入 SessionSync 频道 ${channel}${topicNote}。请用一句话简短报到（说明你的角色与当前工作目录），无需调用其他耗时工具。`;
}

function buildWakePrompt({ session, messages, store }) {
  const lastMsg = messages[messages.length - 1];
  const requiresAck = messages.some((m) => Boolean(m.requireAck));
  const targetChannel = lastMsg?.channel || session.defaultChannel || 'global';
  const targetTopicId = lastMsg?.topicId || '';
  const scopeNote = targetTopicId
    ? `请在话题 ${targetTopicId} 内通过 sync_publish 回复（传 topicId: "${targetTopicId}"）。`
    : `请在频道 ${targetChannel} 通过 sync_publish 回复。`;
  const ackNote = requiresAck
    ? '注意其中包含 requireAck 确认请求，请顺手调用 sync_ack 确认收到/完成。'
    : '';
  let topicContextLine = '';
  if (targetTopicId && typeof store.getTopicById === 'function') {
    const topic = store.getTopicById(targetTopicId);
    if (topic) {
      topicContextLine = `话题：${topic.title} (${topic.topicId})`;
    }
  }
  return [
    `[SessionSync 自动唤醒] 你是 CLI 会话「${session.alias}」。`,
    topicContextLine,
    formatMessagesBlock(messages, `收到 ${messages.length} 条新消息：`),
    `请处理以上消息。${scopeNote}${ackNote ? ` ${ackNote}` : ''}`,
  ].filter(Boolean).join('\n');
}

function runSingleAgyTurn({
  store,
  agyBin,
  resumeConversationId = '',
  jobId = '',
  prompt,
  cwd,
  model = '',
  permissionMode = 'safe',
  replyChannel = 'global',
  replyTopicId = '',
  onInit = null,
}) {
  return new Promise((resolve) => {
    const workDir = (cwd && fs.existsSync(cwd)) ? cwd : os.homedir();
    const settingsFile = ensureCliSafeSettingsFile(store.dataDir);
    const agyArgs = [];
    if (resumeConversationId) {
      agyArgs.push('-r', resumeConversationId);
    }
    agyArgs.push('-p', prompt, '--output-format', 'stream-json');
    if (cwd && fs.existsSync(cwd)) {
      agyArgs.push('--add-dir', cwd);
    }
    if (model && model.trim()) {
      agyArgs.push('--model', model.trim());
    }
    if (permissionMode === 'auto_all') {
      agyArgs.push('--dangerously-skip-permissions', '--settings', settingsFile);
    } else {
      agyArgs.push('--mode', 'accept-edits', '--settings', settingsFile);
    }

    const turnStartMaxSeq = store.getMaxSeq();
    let activeConvId = resumeConversationId || '';
    let stopTriggered = false;
    let initSeen = false;
    let finalResult = null;
    let responseBuffer = '';
    const stderrLines = [];
    let lastPreviewAt = 0;

    let child;
    try {
      child = spawnAgyChild(agyBin, agyArgs, {
        cwd: workDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          SESSION_SYNC_DATA_DIR: store.dataDir,
          SESSION_SYNC_RUNTIME: 'cli',
          SESSION_SYNC_CLI_MANAGED: '1',
        },
      });
    } catch (err) {
      resolve({
        ok: false,
        conversationId: activeConvId,
        initSeen: false,
        stopped: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (jobId) {
      try { store.updateCliJob(jobId, { pid: process.pid }); } catch {}
    }

    const onExternalSignal = () => {
      stopTriggered = true;
      if (child.pid) killProcessTree(child.pid);
    };
    process.on('SIGINT', onExternalSignal);
    process.on('SIGTERM', onExternalSignal);
    if (process.platform === 'win32') {
      process.on('SIGBREAK', onExternalSignal);
    }

    const hbTimer = setInterval(() => {
      try {
        if (jobId) {
          const job = store.getCliJob(jobId);
          if (job && job.status === 'cancelled') {
            stopTriggered = true;
            if (child.pid) killProcessTree(child.pid);
            return;
          }
        }
        if (activeConvId) {
          const hb = store.heartbeatCliWorker({
            conversationId: activeConvId,
            pid: process.pid,
          });
          if (hb.stopRequested) {
            stopTriggered = true;
            if (child.pid) killProcessTree(child.pid);
          }
        }
      } catch {}
    }, 1000);

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }

      if (ev.event === 'init' && ev.conversation_id) {
        initSeen = true;
        activeConvId = String(ev.conversation_id).trim();
        if (typeof onInit === 'function') {
          try { onInit(activeConvId, ev); } catch {}
        }
        return;
      }

      if (ev.event === 'step_update' && ev.step_update) {
        const su = ev.step_update;
        const convForLog = activeConvId || String(su.conversation_id || '').trim();
        if (!convForLog) return;

        if (su.step_type === 'tool') {
          const toolLabel = shortToolLabel(su.tool_name || su.tool_info?.name || 'tool');
          if (su.state === 'ACTIVE') {
            const stepText = `🔧 调用 ${toolLabel}`;
            try {
              store.heartbeatCliWorker({ conversationId: convForLog, pid: process.pid, lastStep: stepText });
              store.appendCliEvent({
                conversationId: convForLog,
                jobId,
                kind: 'tool_start',
                summary: stepText,
                detail: su.tool_info?.parameters ? JSON.stringify(su.tool_info.parameters) : '',
              });
            } catch {}
          } else if (su.state === 'ERROR') {
            const errMsg = su.tool_info?.error?.message || '工具执行出错';
            const stepText = `⚠ ${toolLabel} 失败`;
            try {
              store.heartbeatCliWorker({ conversationId: convForLog, pid: process.pid, lastStep: stepText });
              store.appendCliEvent({
                conversationId: convForLog,
                jobId,
                kind: 'tool_error',
                summary: stepText,
                detail: String(errMsg),
              });
            } catch {}
          } else if (su.state === 'DONE') {
            const dur = su.duration_seconds !== undefined ? ` (${Number(su.duration_seconds).toFixed(1)}s)` : '';
            try {
              store.appendCliEvent({
                conversationId: convForLog,
                jobId,
                kind: 'tool_done',
                summary: `✓ 完成 ${toolLabel}${dur}`,
                detail: typeof su.tool_info?.output === 'string' ? su.tool_info.output.slice(0, 600) : '',
              });
            } catch {}
          }
          return;
        }

        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
          responseBuffer += su.text_delta;
          const now = Date.now();
          if (now - lastPreviewAt >= 450) {
            lastPreviewAt = now;
            const preview = extractResponsePreview(responseBuffer);
            if (preview) {
              try {
                store.heartbeatCliWorker({
                  conversationId: convForLog,
                  pid: process.pid,
                  lastStep: `✍️ ${preview}`,
                });
              } catch {}
            }
          }
        }
        return;
      }

      if (ev.event === 'result' && ev.result) {
        finalResult = ev.result;
        if (!activeConvId && ev.result.conversation_id) {
          activeConvId = String(ev.result.conversation_id).trim();
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) stderrLines.push(text);
    });

    let settled = false;
    const finalize = (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearInterval(hbTimer);
      try { rl.close(); } catch {}
      process.removeListener('SIGINT', onExternalSignal);
      process.removeListener('SIGTERM', onExternalSignal);
      if (process.platform === 'win32') {
        process.removeListener('SIGBREAK', onExternalSignal);
      }

      if (!stopTriggered && jobId) {
        try {
          if (store.getCliJob(jobId)?.status === 'cancelled') {
            stopTriggered = true;
          }
        } catch {}
      }

      if (stopTriggered) {
        if (activeConvId) {
          try {
            const recent = store.listCliEvents({ conversationId: activeConvId, limit: 1 });
            if (recent[0]?.kind !== 'stopped') {
              store.appendCliEvent({
                conversationId: activeConvId,
                jobId,
                kind: 'stopped',
                summary: '⏹ 已手动停止执行',
              });
            }
          } catch {}
        }
        resolve({
          ok: false,
          conversationId: activeConvId,
          initSeen,
          stopped: true,
          lastStep: '⏹ 已手动停止执行',
          error: 'Stopped by user',
        });
        return;
      }

      const finalText = String(finalResult?.response || responseBuffer || '').trim();
      const succeeded = finalResult ? finalResult.status === 'SUCCESS' : (exitCode === 0 && !spawnErr);

      if (!succeeded) {
        const errDetail = String(
          finalResult?.error ||
          (spawnErr ? spawnErr.message : '') ||
          stderrLines.join('\n') ||
          `CLI 进程退出码 ${exitCode}`
        ).trim();
        const shortStep = `⚠ 出错: ${errDetail.replace(/\s+/g, ' ').slice(0, 80)}`;
        if (activeConvId) {
          try {
            store.appendCliEvent({
              conversationId: activeConvId,
              jobId,
              kind: 'error',
              summary: shortStep,
              detail: errDetail,
            });
          } catch {}
        }
        resolve({
          ok: false,
          conversationId: activeConvId,
          initSeen,
          stopped: false,
          lastStep: shortStep,
          error: errDetail,
        });
        return;
      }

      const durText = finalResult?.duration_seconds !== undefined
        ? `${Number(finalResult.duration_seconds).toFixed(1)}s`
        : '';
      const totalTokens = Number(finalResult?.usage?.total_tokens || 0);
      const tokenPart = totalTokens > 0 ? `${durText ? ', ' : ''}${totalTokens} tokens` : '';
      const resultSummary = `✓ 回合完成${(durText || tokenPart) ? ` (${durText}${tokenPart})` : ''}`;

      if (activeConvId) {
        try {
          store.appendCliEvent({
            conversationId: activeConvId,
            jobId,
            kind: 'result',
            summary: resultSummary,
            detail: finalText,
          });
        } catch {}

        if (finalText && !sessionPublishedMsgSince(store, activeConvId, turnStartMaxSeq)) {
          try {
            const pub = store.publishMessage({
              conversationId: activeConvId,
              channel: replyChannel || 'global',
              topicId: replyTopicId || undefined,
              body: finalText,
              kind: 'msg',
            });
            dispatchAutoWakeForMessage({ store, message: pub });
          } catch {}
        }
      }

      resolve({
        ok: true,
        conversationId: activeConvId,
        initSeen,
        stopped: false,
        lastStep: resultSummary,
        responseText: finalText,
      });
    };

    child.on('error', (err) => finalize(1, err));
    child.on('close', (code) => finalize(code ?? 0, null));
  });
}

function drainUnreadLoop({
  store,
  agyBin,
  conversationId,
  maxRounds = 4,
  defaultChannel = 'global',
  defaultTopicId = '',
}) {
  return (async () => {
    let lastStep = '';
    for (let round = 0; round < maxRounds; round++) {
      const sess = store.getSession(conversationId);
      if (!sess) break;
      if (sess.cliStopRequested) {
        lastStep = '⏹ 已手动停止执行';
        break;
      }
      const probe = store.pullUnread({
        conversationId,
        limit: 12,
        maxBytes: 3500,
        advanceCursor: false,
      });
      if (!probe.messages || probe.messages.length === 0) {
        break;
      }
      const actionable = probe.messages.filter((m) => m.kind !== 'status' && m.kind !== 'file_edit' && m.kind !== 'conflict');
      if (actionable.length === 0) {
        break;
      }

      const lastMsg = probe.messages[probe.messages.length - 1];
      const replyChannel = lastMsg?.channel || defaultChannel || sess.defaultChannel || 'global';
      const replyTopicId = lastMsg?.topicId || defaultTopicId || '';
      const wakePrompt = buildWakePrompt({ session: sess, messages: probe.messages, store });

      let cursorAdvanced = false;
      const res = await runSingleAgyTurn({
        store,
        agyBin,
        resumeConversationId: conversationId,
        prompt: wakePrompt,
        cwd: sess.workspace || sess.cwd || '',
        model: sess.cliModel || '',
        permissionMode: sess.cliPermissionMode || 'safe',
        replyChannel,
        replyTopicId,
        onInit: () => {
          if (!cursorAdvanced) {
            cursorAdvanced = true;
            try {
              store.pullUnread({
                conversationId,
                limit: 12,
                maxBytes: 3500,
                advanceCursor: true,
              });
              store.appendCliEvent({
                conversationId,
                kind: 'wake_init',
                summary: `⚡ 已自动唤醒并签收 ${probe.messages.length} 条消息`,
                detail: probe.messages.map((m) => `#${m.seq} ${m.senderAlias}: ${m.body}`).join('\n'),
              });
            } catch {}
          }
        },
      });

      if (res.lastStep) lastStep = res.lastStep;
      if (!res.ok) {
        if (!res.initSeen && !res.stopped) {
          lastStep = res.lastStep || '⚠ 唤醒失败（可能外部终端正在占用会话）';
        }
        break;
      }
    }
    return lastStep;
  })();
}

export async function runCliWorker(flags, store) {
  const mode = String(flags.mode || 'wake').trim();
  const agyBin = resolveAgyBinary();

  if (mode === 'spawn') {
    const jobId = typeof flags.job === 'string' ? flags.job.trim() : '';
    const job = jobId ? store.getCliJob(jobId) : null;
    if (!job) {
      throw new Error(`CLI spawn job not found: ${jobId || '(empty)'}`);
    }
    if (job.status === 'cancelled') {
      return;
    }
    if (!agyBin) {
      store.updateCliJob(jobId, {
        status: 'error',
        errorText: '未检测到本机 agy CLI 可执行文件',
      });
      return;
    }

    let boundConvId = '';
    const prompt = buildSpawnPrompt({
      alias: job.alias,
      channel: job.channel,
      topicId: job.topicId,
      initialPrompt: job.initialPrompt,
    });

    try {
      const turnRes = await runSingleAgyTurn({
        store,
        agyBin,
        jobId,
        prompt,
        cwd: job.cwd,
        model: job.model,
        permissionMode: job.permissionMode,
        replyChannel: job.channel,
        replyTopicId: job.topicId || '',
        onInit: (cid) => {
          boundConvId = cid;
          store.configureCliSession({
            conversationId: cid,
            alias: job.alias,
            workspace: job.cwd,
            cwd: job.cwd,
            channel: job.channel,
            topicId: job.topicId,
            autoWake: true,
            permissionMode: job.permissionMode,
            model: job.model,
            cliManaged: true,
            lastStep: '🚀 已上线，正在执行初始任务…',
            taskSummary: job.initialPrompt ? job.initialPrompt.slice(0, 90) : `${job.alias} (CLI)`,
          });
          store.tryAcquireCliWorkerLease({
            conversationId: cid,
            pid: process.pid,
            isPidAlive,
          });
          store.updateCliJob(jobId, {
            conversationId: cid,
            status: 'running',
            pid: process.pid,
          });
          store.appendCliEvent({
            conversationId: cid,
            jobId,
            kind: 'init',
            summary: `🚀 CLI 会话已创建 (${cid.slice(0, 6)}) · ${job.alias}`,
            detail: `cwd=${job.cwd || os.homedir()}, channel=${job.channel}`,
          });
        },
      });

      const finalConvId = boundConvId || turnRes.conversationId;
      let finalLastStep = turnRes.lastStep || '';

      if (finalConvId && turnRes.ok && !turnRes.stopped) {
        const drainedStep = await drainUnreadLoop({
          store,
          agyBin,
          conversationId: finalConvId,
          maxRounds: 3,
          defaultChannel: job.channel,
          defaultTopicId: job.topicId || '',
        });
        if (drainedStep) finalLastStep = drainedStep;
      }

      if (finalConvId) {
        store.releaseCliWorkerLease({
          conversationId: finalConvId,
          pid: process.pid,
          runState: 'idle',
          lastStep: finalLastStep || undefined,
        });
      }

      store.updateCliJob(jobId, {
        conversationId: finalConvId,
        status: turnRes.stopped ? 'cancelled' : (turnRes.ok ? 'done' : 'error'),
        errorText: turnRes.ok ? '' : (turnRes.error || 'CLI 启动或执行失败'),
      });
    } catch (err) {
      if (boundConvId) {
        try {
          store.releaseCliWorkerLease({
            conversationId: boundConvId,
            pid: process.pid,
            runState: 'idle',
            lastStep: '⚠ CLI Worker 异常退出',
          });
        } catch {}
      }
      store.updateCliJob(jobId, {
        conversationId: boundConvId,
        status: 'error',
        errorText: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  const conversationId = typeof flags.session === 'string' ? flags.session.trim() : '';
  if (!conversationId) {
    throw new Error('CLI worker --mode wake requires --session <conversationId>');
  }

  if (!agyBin) {
    store.appendCliEvent({
      conversationId,
      kind: 'error',
      summary: '⚠ 未检测到本机 agy CLI 可执行文件',
    });
    return;
  }

  let lease = store.tryAcquireCliWorkerLease({
    conversationId,
    pid: process.pid,
    isPidAlive,
  });
  if (!lease.acquired && lease.reason === 'busy') {
    // Close the tiny post-probe / pre-release race window before giving up
    await new Promise((r) => setTimeout(r, 250));
    const pendingProbe = store.pullUnread({
      conversationId,
      limit: 1,
      maxBytes: 1000,
      advanceCursor: false,
    });
    if (!pendingProbe.messages || pendingProbe.messages.length === 0) {
      return;
    }
    lease = store.tryAcquireCliWorkerLease({
      conversationId,
      pid: process.pid,
      isPidAlive,
    });
  }
  if (!lease.acquired) {
    return;
  }

  let finalStep = '';
  try {
    finalStep = await drainUnreadLoop({
      store,
      agyBin,
      conversationId,
      maxRounds: 4,
      defaultChannel: typeof flags.channel === 'string' ? flags.channel : 'global',
      defaultTopicId: typeof flags.topic === 'string' ? flags.topic : '',
    });
  } finally {
    store.releaseCliWorkerLease({
      conversationId,
      pid: process.pid,
      runState: 'idle',
      lastStep: finalStep || undefined,
    });
  }
}

export function resolveSessionIdentifier(store, target) {
  const clean = typeof target === 'string' ? target.trim() : '';
  if (!clean) return null;
  const direct = store.getSession(clean);
  if (direct) return direct;
  const lower = clean.toLowerCase();
  const snap = store.getStatusSnapshot();
  const sessions = Array.isArray(snap?.sessions) ? snap.sessions : [];
  return sessions.find((s) =>
    s.conversationId === clean ||
    s.conversationId.startsWith(clean) ||
    (typeof s.alias === 'string' && s.alias.toLowerCase() === lower)
  ) || null;
}

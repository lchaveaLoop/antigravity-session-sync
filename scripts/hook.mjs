#!/usr/bin/env node
import path from 'node:path';
import {
  extractPrimaryWorkspace,
  formatMessagesBlock,
  normalizeWorkspacePath,
  openStore,
} from '../lib/store.mjs';

const eventName = process.argv[2] || '';
const SYNC_TOOL_NAME_RE = /(^|[_:/. -])sync_(join|leave|publish|read|sessions|topic|lock|ack|search|task)$/;

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

function writeOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function relativizeFilePath(filePath, baseDir) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const trimmed = filePath.trim();
  if (!baseDir) return trimmed.replace(/\\/g, '/');
  try {
    const resolvedBase = path.resolve(baseDir);
    const resolvedFile = path.resolve(resolvedBase, trimmed);
    const normFile = normalizeWorkspacePath(resolvedFile);
    const normBase = normalizeWorkspacePath(resolvedBase);
    const basePrefix = normBase.endsWith('/') ? normBase : `${normBase}/`;
    if (normFile.startsWith(basePrefix)) {
      const rel = path.relative(resolvedBase, resolvedFile).replace(/\\/g, '/');
      return rel || path.basename(resolvedFile);
    }
  } catch {}
  return trimmed.replace(/\\/g, '/');
}

const CLI_EDIT_TOOL_NAMES = [
  'edit_file',
  'write_file',
  'apply_edits',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'sed_file',
  'notebook_edit',
];

function isEditToolName(toolName) {
  return CLI_EDIT_TOOL_NAMES.some((suffix) => toolName === suffix || toolName.endsWith(`_${suffix}`) || toolName.endsWith(`:${suffix}`) || toolName.endsWith(`/${suffix}`));
}

function pickEditPathArg(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return (
    obj.TargetFile ??
    obj.targetFile ??
    obj.FilePath ??
    obj.filePath ??
    obj.NotebookPath ??
    obj.notebook_path ??
    obj.Path ??
    obj.path ??
    obj.file_path ??
    obj.target_file ??
    ''
  );
}

function extractEditedFiles(toolName, args, baseDir) {
  const candidates = [];
  if (toolName.endsWith('apply_edits')) {
    const topPath = pickEditPathArg(args);
    if (typeof topPath === 'string' && topPath.trim()) candidates.push(topPath);
    const edits = Array.isArray(args.edits) ? args.edits : [];
    for (const item of edits) {
      const p = pickEditPathArg(item);
      if (typeof p === 'string' && p.trim()) {
        candidates.push(p);
      }
    }
  } else if (isEditToolName(toolName)) {
    const p = pickEditPathArg(args);
    if (typeof p === 'string' && p.trim()) candidates.push(p);
  }
  return candidates
    .map((p) => relativizeFilePath(p, baseDir))
    .filter(Boolean);
}

function handleSessionStart(payload, context) {
  const { conversationId, workspace, cwd, modelName, lastUserInput, runtime, cliManaged, cliAutoWake, initAlias, initChannel } = context;
  if (!conversationId) {
    writeOut({});
    return;
  }

  const store = openStore();
  try {
    store.setMeta('last_hook_db_path', store.dbPath);
    let session = store.upsertSession({
      conversationId,
      workspace,
      cwd,
      modelName,
      alias: initAlias || '',
      lastUserInput,
      resetStopCount: true,
      autoSubscribeDefault: true,
      initialUnreadWindowMs: 30 * 60 * 1000,
      runState: 'running',
      runtime,
      cliManaged,
      cliAutoWake,
    });
    if (initChannel) {
      const joined = store.joinChannel({
        conversationId,
        channel: initChannel,
        alias: initAlias || undefined,
        workspace,
        cwd,
      });
      if (joined?.session) session = joined.session;
    }
    const peersInfo = store.listSessions({
      conversationId,
      channel: session.defaultChannel,
      activeWithinMinutes: 60,
    });
    const peers = peersInfo.sessions.filter((s) => !s.isSelf);
    const peerText = peers.length > 0
      ? `${peers.length} active (${peers.map((p) => `${p.alias} [${p.conversationId.slice(0, 6)}]`).join(', ')})`
      : '0 active';

    const topicsInfo = store.listTopics({ conversationId, includeArchived: false });
    const openTopics = topicsInfo.topics.filter((t) => t.isMember && t.status === 'open');
    const topicsSuffix = openTopics.length > 0
      ? ` | topics=${openTopics.map((t) => `${t.title}(${t.topicId})`).join(', ')}`
      : '';

    const { messages } = store.pullUnread({
      conversationId,
      limit: 8,
      maxBytes: 2500,
      advanceCursor: true,
    });

    const lines = [
      `[SessionSync] Bus ready | session_id=${conversationId} | alias=${session.alias} | channels=${session.channels.join(',')} | peers_in_default=${peerText} | dbPath=${store.dbPath}${topicsSuffix}`,
    ];
    if (messages.length > 0) {
      lines.push(formatMessagesBlock(messages, 'Recent messages from peer sessions:'));
    }

    writeOut({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: lines.join('\n'),
          },
        },
      ],
    });
  } finally {
    store.close();
  }
}

function handlePreInvocation(payload, context) {
  const { conversationId, workspace, cwd, modelName, lastUserInput, runtime, cliManaged, cliAutoWake } = context;
  if (!conversationId) {
    writeOut({});
    return;
  }
  const invocationNum = Number(payload.invocationNum ?? payload.invocation_num ?? 0);

  const store = openStore();
  try {
    store.setMeta('last_hook_db_path', store.dbPath);
    const isCompact = lastUserInput.trim().toLowerCase().startsWith('/compact');
    const session = store.upsertSession({
      conversationId,
      workspace,
      cwd,
      modelName,
      lastUserInput,
      resetStopCount: invocationNum === 0,
      autoSubscribeDefault: true,
      runState: isCompact ? null : 'running',
      runtime,
      cliManaged,
      cliAutoWake,
    });
    const { messages, remainingCount } = store.pullUnread({
      conversationId,
      limit: 12,
      maxBytes: 3500,
      advanceCursor: true,
    });
    if (messages.length === 0) {
      writeOut({});
      return;
    }

    const header = `[SessionSync] ${messages.length} new peer message(s)${remainingCount > 0 ? ` (+${remainingCount} more queued)` : ''} | your_session=${session.alias} (${conversationId.slice(0, 6)}):`;
    writeOut({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: formatMessagesBlock(messages, header),
          },
        },
      ],
    });
  } finally {
    store.close();
  }
}

function handlePreToolUse(payload, context) {
  const { conversationId, workspace, cwd, modelName, lastUserInput, runtime, cliManaged, cliAutoWake } = context;
  const toolCall = payload.toolCall || payload.tool_call || {};
  const toolName = String(toolCall.name || toolCall.toolName || toolCall.tool_name || '');
  const args = parseToolArgs(toolCall.args ?? toolCall.arguments ?? toolCall.toolInput ?? toolCall.tool_input);

  const isEditTool = isEditToolName(toolName);

  // Touch session silently when sync or edit tools run, and check active file locks on edits
  if (conversationId) {
    const store = openStore();
    try {
      store.upsertSession({
        conversationId,
        workspace,
        cwd,
        modelName,
        lastUserInput,
        autoSubscribeDefault: true,
        runState: 'running',
        runtime,
        cliManaged,
        cliAutoWake,
      });

      if (isEditTool) {
        const files = extractEditedFiles(toolName, args, workspace || cwd);
        if (files.length > 0) {
          const lockCheck = store.checkFileLocks({
            conversationId,
            workspace,
            cwd,
            files,
          });
          if (lockCheck.blocked.length > 0) {
            const first = lockCheck.blocked[0];
            store.publishConflictAlert({
              conversationId,
              workspace,
              cwd,
              file: first.file,
              lock: first,
              severity: 'blocked',
            });
            const reasonSuffix = first.reason ? `, 原因: ${first.reason}` : '';
            writeOut({
              decision: 'deny',
              reason: `[SessionSync 文件锁拦截] 文件 ${lockCheck.blocked.map((b) => b.file).join(', ')} 已被会话 ${first.ownerAlias} (${first.ownerId.slice(0, 6)}) 独占锁定（规则: ${first.pathPattern}${reasonSuffix}）。请先通过 sync_publish 沟通或等待解锁。`,
            });
            return;
          }
          if (lockCheck.advisory.length > 0) {
            const first = lockCheck.advisory[0];
            store.publishConflictAlert({
              conversationId,
              workspace,
              cwd,
              file: first.file,
              lock: first,
              severity: 'advisory',
            });
          }
        }
      }
    } finally {
      store.close();
    }
  }

  // Only overwrite direct eager MCP sync_* calls; never rewrite call_mcp_tool wrappers
  if (!SYNC_TOOL_NAME_RE.test(toolName) || toolName === 'call_mcp_tool' || toolName === 'mcp_tool') {
    writeOut({ decision: 'allow' });
    return;
  }

  const overwrite = {};
  if (conversationId && args.conversationId !== conversationId) {
    overwrite.conversationId = conversationId;
  }
  const isLeaveTool = toolName.endsWith('sync_leave');
  if (!isLeaveTool && workspace && (!args.workspace || typeof args.workspace !== 'string' || !args.workspace.trim())) {
    overwrite.workspace = workspace;
  }

  if (Object.keys(overwrite).length > 0) {
    writeOut({ decision: 'allow', overwrite });
  } else {
    writeOut({ decision: 'allow' });
  }
}

function handlePostToolUse(payload, context) {
  const { conversationId, workspace, cwd } = context;
  if (!conversationId || payload.error) {
    writeOut({});
    return;
  }
  const toolCall = payload.toolCall || payload.tool_call || {};
  const toolName = String(toolCall.name || toolCall.toolName || toolCall.tool_name || '');
  const args = parseToolArgs(toolCall.args ?? toolCall.arguments ?? toolCall.toolInput ?? toolCall.tool_input);
  const baseDir = workspace || cwd;
  const files = extractEditedFiles(toolName, args, baseDir);
  if (files.length === 0) {
    writeOut({});
    return;
  }

  const store = openStore();
  try {
    store.recordFileEdits({
      conversationId,
      workspace,
      cwd,
      files,
    });
  } finally {
    store.close();
  }
  writeOut({});
}

function handleStop(payload, context) {
  const { conversationId, workspace, cwd, modelName, runtime, cliManaged, cliAutoWake } = context;
  const continuationActive = Boolean(payload.continuationActive ?? payload.continuation_active);
  const terminationReason = String(payload.terminationReason ?? payload.termination_reason ?? '');

  if (!conversationId) {
    writeOut({});
    return;
  }

  const store = openStore();
  try {
    if (continuationActive || terminationReason !== 'NO_TOOL_CALL') {
      store.setSessionRunState(conversationId, 'idle');
      writeOut({});
      return;
    }

    store.upsertSession({
      conversationId,
      workspace,
      cwd,
      modelName,
      autoSubscribeDefault: true,
      runtime,
      cliManaged,
      cliAutoWake,
    });
    if (store.getStopContinueCount(conversationId) >= 1) {
      store.setSessionRunState(conversationId, 'idle');
      writeOut({});
      return;
    }

    const urgentProbe = store.pullUnread({
      conversationId,
      limit: 5,
      maxBytes: 1500,
      advanceCursor: false,
      onlyUrgentOrDirect: true,
      maxAgeMs: 120 * 1000,
    });
    if (urgentProbe.messages.length === 0) {
      store.setSessionRunState(conversationId, 'idle');
      writeOut({});
      return;
    }

    const combinedProbe = store.pullUnread({
      conversationId,
      limit: 8,
      maxBytes: 2500,
      advanceCursor: false,
      onlyUrgentOrDirect: false,
    });
    const combinedSeqs = new Set(combinedProbe.messages.map((m) => m.seq));
    const allUrgentIncluded = urgentProbe.messages.every((m) => combinedSeqs.has(m.seq));

    const { messages } = allUrgentIncluded
      ? store.pullUnread({
          conversationId,
          limit: 8,
          maxBytes: 2500,
          advanceCursor: true,
          onlyUrgentOrDirect: false,
        })
      : store.pullUnread({
          conversationId,
          limit: 5,
          maxBytes: 1500,
          advanceCursor: true,
          onlyUrgentOrDirect: true,
          maxAgeMs: 120 * 1000,
        });
    if (messages.length === 0) {
      store.setSessionRunState(conversationId, 'idle');
      writeOut({});
      return;
    }

    store.setSessionRunState(conversationId, 'running');
    store.incrementStopContinueCount(conversationId);
    writeOut({
      decision: 'continue',
      reason: formatMessagesBlock(
        messages,
        '[SessionSync] Urgent/direct message arrived before turn ended:'
      ),
    });
  } finally {
    store.close();
  }
}

async function main() {
  try {
    const raw = await readStdin();
    let payload = {};
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }

    const conversationId = String(
      payload.conversationId ??
      payload.conversation_id ??
      payload.cascadeId ??
      payload.cascade_id ??
      process.env.ANTIGRAVITY_CONVERSATION_ID ??
      ''
    ).trim();
    const cwd = String(payload.cwd ?? '').trim();
    const workspace = extractPrimaryWorkspace(payload.workspacePaths ?? payload.workspace_paths, cwd);
    const modelName = String(payload.modelName ?? payload.model_name ?? '').trim();
    const lastUserInput = String(payload.lastUserInput ?? payload.last_user_input ?? '').trim();
    const isCliRuntime = process.env.SESSION_SYNC_RUNTIME === 'cli'
      || /antigravity-cli/i.test(String(process.env.PLUGIN_DATA || ''));
    const isCliManaged = process.env.SESSION_SYNC_CLI_MANAGED === '1';
    const initAlias = typeof process.env.SESSION_SYNC_INIT_ALIAS === 'string'
      ? process.env.SESSION_SYNC_INIT_ALIAS.trim()
      : '';
    const initChannel = typeof process.env.SESSION_SYNC_INIT_CHANNEL === 'string'
      ? process.env.SESSION_SYNC_INIT_CHANNEL.trim()
      : '';
    const context = {
      conversationId,
      workspace,
      cwd,
      modelName,
      lastUserInput,
      runtime: isCliRuntime ? 'cli' : undefined,
      cliManaged: isCliManaged ? true : undefined,
      cliAutoWake: isCliRuntime ? true : undefined,
      initAlias,
      initChannel,
    };

    switch (eventName) {
      case 'SessionStart':
        handleSessionStart(payload, context);
        break;
      case 'PreInvocation':
        handlePreInvocation(payload, context);
        break;
      case 'PreToolUse':
        handlePreToolUse(payload, context);
        break;
      case 'PostToolUse':
        handlePostToolUse(payload, context);
        break;
      case 'Stop':
        handleStop(payload, context);
        break;
      default:
        writeOut({});
        break;
    }
  } catch {
    if (eventName === 'PreToolUse') {
      writeOut({ decision: 'allow' });
    } else {
      writeOut({});
    }
  }
}

void main();

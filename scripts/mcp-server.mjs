#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SimpleMcpServer } from '../lib/mcp-stdio.mjs';
import {
  detectCliEnvironment,
  discoverLocalCliConversations,
  dispatchAutoWakeForMessage,
  isPidAlive,
  killProcessTree,
  launchDetachedCliWorker,
} from '../lib/cli-runner.mjs';
import { deriveDefaultChannel, formatMessagesBlock, openStore } from '../lib/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DASHBOARD_URI = 'ui://session-sync/dashboard.html';
const DEFAULT_DASHBOARD_HTML = path.resolve(__dirname, '..', 'dist', 'dashboard.html');
const APP_ONLY_META = { ui: { visibility: ['app'] } };

function resolveDashboardHtmlPath() {
  const envPath = typeof process.env.SESSION_SYNC_DASHBOARD_HTML === 'string'
    ? process.env.SESSION_SYNC_DASHBOARD_HTML.trim()
    : '';
  if (envPath) {
    const resolvedEnv = path.resolve(envPath);
    if (fs.existsSync(resolvedEnv)) return resolvedEnv;
  }
  return DEFAULT_DASHBOARD_HTML;
}

function resolveConversationId(args) {
  const fromArgs = typeof args?.conversationId === 'string' ? args.conversationId.trim() : '';
  if (fromArgs) return fromArgs;
  const fromEnv = typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string'
    ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
    : '';
  return fromEnv;
}

function resolveWorkspace(args) {
  return typeof args?.workspace === 'string' ? args.workspace.trim() : '';
}

function missingConversationError(toolName) {
  return {
    isError: true,
    text: `${toolName} requires conversationId (normally injected automatically by PreToolUse hook; check your [SessionSync] startup banner for session_id and pass conversationId explicitly).`,
  };
}

function toolError(err) {
  return {
    isError: true,
    text: err instanceof Error ? err.message : String(err),
  };
}

function withStore(fn) {
  const store = openStore();
  try {
    return fn(store);
  } catch (err) {
    return toolError(err);
  } finally {
    store.close();
  }
}

function buildFullSnapshot(store) {
  return store.getDashboardSnapshot({
    channel: null,
    activeWithinMinutes: 120,
    limit: 80,
  });
}

function jsonText(obj) {
  return JSON.stringify(obj, null, 2);
}

const server = new SimpleMcpServer({
  name: 'session-sync-bus',
  version: '3.1.0',
});

server.registerTool(
  {
    name: 'sync_join',
    description: 'Join a collaboration channel and optionally set a readable alias for this session. Returns recent channel messages and active peers.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name (e.g., "api-sync" or default workspace channel).' },
        alias: { type: 'string', description: 'Short readable role/alias for this session (e.g., "backend", "ui").' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
    },
  },
  async (args) => {
    const conversationId = resolveConversationId(args);
    if (!conversationId) return missingConversationError('sync_join');

    return withStore((store) => {
      const res = store.joinChannel({
        conversationId,
        channel: args.channel,
        alias: args.alias,
        workspace: resolveWorkspace(args),
      });
      return {
        text: jsonText({
          ok: true,
          dbPath: res.dbPath,
          session: {
            conversationId: res.session.conversationId,
            alias: res.session.alias,
            defaultChannel: res.session.defaultChannel,
            channels: res.channels,
          },
          joinedChannel: res.channel,
          activePeers: res.activePeers,
          recentMessagesCount: res.recentMessages.length,
          recentMessages: res.recentMessages,
          recentMessagesFormatted: formatMessagesBlock(res.recentMessages),
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_leave',
    description: 'Unsubscribe this session from a collaboration channel.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name to leave.' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
      },
      required: ['channel'],
    },
  },
  async (args) => {
    const conversationId = resolveConversationId(args);
    if (!conversationId) return missingConversationError('sync_leave');
    if (typeof args.channel !== 'string' || !args.channel.trim()) {
      return { isError: true, text: 'sync_leave requires a non-empty channel name.' };
    }

    return withStore((store) => {
      const res = store.leaveChannel({
        conversationId,
        channel: args.channel,
      });
      return {
        text: jsonText({
          ok: true,
          ...res,
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_publish',
    description: 'Broadcast a message to a channel or topic, or send a direct @mention to a specific peer session/alias. Active peer/topic sessions receive it automatically on their next model step.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Concise message body (progress, interface contract, handoff, or question).' },
        channel: { type: 'string', description: 'Target channel. Omit to post to your active non-global channel, topic channel, or default workspace channel.' },
        topicId: { type: 'string', description: 'Optional topic ID (e.g., "t-a1b2c3d4") to reply inside a topic thread.' },
        to: { type: 'string', description: 'Optional target peer alias or conversationId for directed @mention.' },
        priority: { type: 'string', enum: ['normal', 'urgent'], description: 'Use "urgent" when the target session should inspect before ending its turn.' },
        kind: { type: 'string', enum: ['msg', 'status'], description: 'Message type ("msg" or "status").' },
        requireAck: { type: 'boolean', description: 'If true, request peer confirmation/completion via sync_ack.' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
      required: ['message'],
    },
  },
  async (args) => {
    const conversationId = resolveConversationId(args);
    if (!conversationId) return missingConversationError('sync_publish');
    if (typeof args.message !== 'string' || !args.message.trim()) {
      return { isError: true, text: 'sync_publish requires a non-empty message.' };
    }

    return withStore((store) => {
      const res = store.publishMessage({
        conversationId,
        channel: args.channel,
        topicId: args.topicId,
        body: args.message,
        to: args.to,
        priority: args.priority,
        kind: args.kind,
        requireAck: Boolean(args.requireAck),
        workspace: resolveWorkspace(args),
      });
      const autoWake = dispatchAutoWakeForMessage({ store, message: res });
      return {
        text: jsonText({
          ok: true,
          ...res,
          autoWake,
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_read',
    description: 'Read messages from a channel, a specific topic thread, or all subscribed channels and topics.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Optional channel filter.' },
        topicId: { type: 'string', description: 'Optional topic ID filter.' },
        unreadOnly: { type: 'boolean', description: 'If true, return only unread messages from peers.' },
        limit: { type: 'integer', description: 'Maximum messages to return (1-50, default 20).' },
        markRead: { type: 'boolean', description: 'Advance read cursor for returned messages (default true).' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
    },
  },
  async (args) => {
    const conversationId = resolveConversationId(args);
    return withStore((store) => {
      const res = store.readMessages({
        conversationId,
        channel: args.channel,
        topicId: args.topicId,
        unreadOnly: Boolean(args.unreadOnly),
        limit: args.limit ?? 20,
        markRead: args.markRead !== false,
        workspace: resolveWorkspace(args),
      });
      return {
        text: jsonText({
          ok: true,
          dbPath: res.dbPath,
          channels: res.channels,
          topicId: res.topicId,
          topic: res.topic,
          activePeers: res.activePeers,
          count: res.messages.length,
          messages: res.messages,
          formatted: formatMessagesBlock(res.messages),
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_topic',
    description: 'Create, list, join, leave, resolve, reopen, or archive Feishu-style focused task topics inside collaboration channels.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'list', 'join', 'leave', 'resolve', 'reopen', 'archive'],
          description: 'Topic action to perform.',
        },
        channel: { type: 'string', description: 'Channel name (used by create and list).' },
        topicId: { type: 'string', description: 'Topic ID (required for join, leave, resolve, reopen, archive).' },
        title: { type: 'string', description: 'Topic title (required for create; optional rename on resolve/reopen/archive).' },
        memberIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional peer conversationIds to include in the topic on create.',
        },
        initialMessage: { type: 'string', description: 'Optional initial brief/message posted into the topic upon creation.' },
        resolution: { type: 'string', description: 'Optional resolution note when resolving a topic.' },
        announceToChannel: { type: 'boolean', description: 'If true when resolving, post a status summary to the parent channel.' },
        includeArchived: { type: 'boolean', description: 'Include archived topics in list results (default false).' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
      required: ['action'],
    },
  },
  async (args = {}) => {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!['create', 'list', 'join', 'leave', 'resolve', 'reopen', 'archive'].includes(action)) {
      return {
        isError: true,
        text: 'sync_topic requires action in: create, list, join, leave, resolve, reopen, archive.',
      };
    }

    const conversationId = resolveConversationId(args);
    const workspace = resolveWorkspace(args);
    if (action !== 'list' && !conversationId) {
      return missingConversationError('sync_topic');
    }

    return withStore((store) => {
      if (action === 'list') {
        const res = store.listTopics({
          channel: args.channel,
          conversationId: conversationId || null,
          includeArchived: Boolean(args.includeArchived),
        });
        return {
          text: jsonText({
            ok: true,
            action: 'list',
            ...res,
          }),
        };
      }

      if (action === 'create') {
        const created = store.createTopic({
          channel: args.channel,
          title: args.title,
          memberIds: args.memberIds,
          initialMessage: args.initialMessage,
          createdBy: conversationId,
          workspace,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'create',
            topic: created,
            ...created,
          }),
        };
      }

      if (action === 'join') {
        const res = store.joinTopic({
          conversationId,
          topicId: args.topicId,
          workspace,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'join',
            dbPath: res.dbPath,
            session: res.session,
            topic: res.topic,
            topicId: res.topic.topicId,
            channel: res.channel,
            activePeers: res.activePeers,
            recentMessagesCount: res.recentMessages.length,
            recentMessages: res.recentMessages,
            recentMessagesFormatted: formatMessagesBlock(res.recentMessages),
          }),
        };
      }

      if (action === 'leave') {
        const res = store.leaveTopic({
          conversationId,
          topicId: args.topicId,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'leave',
            ...res,
          }),
        };
      }

      store.upsertSession({
        conversationId,
        workspace,
        autoSubscribeDefault: true,
      });
      const statusMap = {
        resolve: 'resolved',
        reopen: 'open',
        archive: 'archived',
      };
      const res = store.updateTopic({
        topicId: args.topicId,
        title: args.title,
        status: statusMap[action],
        resolution: args.resolution,
        announceToChannel: action === 'resolve' ? Boolean(args.announceToChannel) : false,
        actorId: conversationId,
      });
      return {
        text: jsonText({
          ok: true,
          action,
          topic: res.topic,
          topicId: res.topic.topicId,
          announcedSeq: res.announcedSeq,
          dbPath: res.dbPath,
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_sessions',
    description: 'List active local sessions registered on the message bus, their aliases, channels, and recently edited files.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Optional channel filter.' },
        activeWithinMinutes: { type: 'integer', description: 'Activity window in minutes (default 60).' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
    },
  },
  async (args) => {
    const conversationId = resolveConversationId(args);
    return withStore((store) => {
      const res = store.listSessions({
        conversationId,
        channel: args.channel,
        activeWithinMinutes: args.activeWithinMinutes ?? 60,
        workspace: resolveWorkspace(args),
      });
      return {
        text: jsonText({
          ok: true,
          ...res,
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_lock',
    description: 'Acquire, release, list, or check TTL file/glob locks to coordinate parallel edits and prevent conflicts.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['acquire', 'release', 'list', 'check'],
          description: 'Lock action to perform.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'File paths or glob patterns (e.g., "src/auth/**", "lib/*.mjs").',
        },
        mode: {
          type: 'string',
          enum: ['exclusive', 'advisory'],
          description: 'Lock mode: "exclusive" denies peer edits via PreToolUse hook; "advisory" warns only.',
        },
        ttlSec: {
          type: 'integer',
          description: 'Lease duration in seconds (10-86400, default 1800).',
        },
        reason: {
          type: 'string',
          description: 'Optional reason for holding the lock.',
        },
        lockId: {
          type: 'string',
          description: 'Specific lockId to release.',
        },
        channel: {
          type: 'string',
          description: 'Optional channel scope.',
        },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
      required: ['action'],
    },
  },
  async (args = {}) => {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!['acquire', 'release', 'list', 'check'].includes(action)) {
      return {
        isError: true,
        text: 'sync_lock requires action in: acquire, release, list, check.',
      };
    }

    const conversationId = resolveConversationId(args);
    const workspace = resolveWorkspace(args);
    if (action !== 'list' && !conversationId) {
      return missingConversationError('sync_lock');
    }

    return withStore((store) => {
      if (action === 'acquire') {
        const res = store.acquireFileLocks({
          conversationId,
          workspace,
          channel: args.channel ?? null,
          paths: args.paths,
          mode: args.mode || 'exclusive',
          ttlSec: args.ttlSec ?? 1800,
          reason: args.reason ?? '',
        });
        return {
          text: jsonText({
            action: 'acquire',
            ...res,
          }),
        };
      }

      if (action === 'release') {
        const res = store.releaseFileLocks({
          conversationId,
          paths: args.paths ?? null,
          lockId: args.lockId ?? null,
          force: false,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'release',
            ...res,
          }),
        };
      }

      if (action === 'check') {
        const files = args.paths ?? args.files;
        if (!Array.isArray(files) || files.length === 0) {
          return { isError: true, text: 'sync_lock check requires a non-empty paths array.' };
        }
        const res = store.checkFileLocks({
          conversationId,
          workspace,
          files,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'check',
            ...res,
          }),
        };
      }

      const res = store.listFileLocks({
        workspace: workspace || null,
        channel: args.channel ?? null,
      });
      return {
        text: jsonText({
          ok: true,
          action: 'list',
          ...res,
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_ack',
    description: 'Acknowledge or report completion/blocker status on a peer or human message seq.',
    inputSchema: {
      type: 'object',
      properties: {
        seq: { type: 'integer', description: 'Message sequence number to acknowledge.' },
        status: {
          type: 'string',
          enum: ['ack', 'done', 'blocked'],
          description: 'Acknowledgement state: ack, done, or blocked.',
        },
        note: { type: 'string', description: 'Optional short confirmation or blocker note.' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
      required: ['seq'],
    },
  },
  async (args = {}) => {
    const conversationId = resolveConversationId(args);
    if (!conversationId) return missingConversationError('sync_ack');
    return withStore((store) => {
      const workspace = resolveWorkspace(args);
      if (workspace) {
        store.upsertSession({ conversationId, workspace, autoSubscribeDefault: true });
      }
      const res = store.ackMessage({
        conversationId,
        seq: args.seq,
        status: args.status || 'ack',
        note: args.note ?? '',
      });
      return {
        text: jsonText({
          ok: true,
          ...res,
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_search',
    description: 'Full-text search across historical messages (SQLite FTS5 trigram for >=3 chars, LIKE fallback for 1-2 chars).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Non-empty search query (Chinese or English).' },
        channel: { type: 'string', description: 'Optional channel filter.' },
        topicId: { type: 'string', description: 'Optional topic ID filter.' },
        kind: { type: 'string', description: 'Optional kind filter (msg, status, file_edit, conflict).' },
        sender: { type: 'string', description: 'Optional sender alias or conversationId filter.' },
        limit: { type: 'integer', description: 'Maximum matches to return (1-100, default 50).' },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
      required: ['query'],
    },
  },
  async (args = {}) => {
    return withStore((store) => {
      const res = store.searchMessages({
        query: args.query,
        channel: args.channel ?? null,
        topicId: args.topicId ?? null,
        kind: args.kind ?? null,
        sender: args.sender ?? null,
        limit: args.limit ?? 50,
      });
      return {
        text: jsonText({
          ok: true,
          ...res,
          formatted: formatMessagesBlock(res.messages),
        }),
      };
    });
  }
);

server.registerTool(
  {
    name: 'sync_task',
    description: 'Create, list, claim, update, or delete shared Kanban tasks with dependency tracking.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'list', 'claim', 'update', 'delete'],
          description: 'Task action to perform.',
        },
        channel: { type: 'string', description: 'Target channel (for create and list).' },
        topicId: { type: 'string', description: 'Optional topic ID.' },
        taskId: { type: 'string', description: 'Task ID (required for claim, update, delete).' },
        title: { type: 'string', description: 'Task title (required for create).' },
        description: { type: 'string', description: 'Task description.' },
        status: {
          type: 'string',
          enum: ['todo', 'in_progress', 'blocked', 'done'],
          description: 'Task status.',
        },
        priority: {
          type: 'string',
          enum: ['normal', 'urgent'],
          description: 'Task priority.',
        },
        assigneeId: { type: 'string', description: 'Assignee conversationId.' },
        dependsOn: {
          type: 'array',
          items: { type: 'string' },
          description: 'Prerequisite taskIds that block this task until marked done.',
        },
        conversationId: { type: 'string', description: 'Current conversation ID (auto-populated by hook).' },
        workspace: { type: 'string', description: 'Workspace path (auto-populated by hook).' },
      },
      required: ['action'],
    },
  },
  async (args = {}) => {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!['create', 'list', 'claim', 'update', 'delete'].includes(action)) {
      return {
        isError: true,
        text: 'sync_task requires action in: create, list, claim, update, delete.',
      };
    }

    const conversationId = resolveConversationId(args);
    const workspace = resolveWorkspace(args);
    if ((action === 'create' || action === 'claim') && !conversationId) {
      return missingConversationError('sync_task');
    }

    return withStore((store) => {
      if (action === 'list') {
        const res = store.listTasks({
          channel: args.channel ?? null,
          topicId: args.topicId ?? null,
          status: args.status ?? null,
          assigneeId: args.assigneeId ?? null,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'list',
            ...res,
          }),
        };
      }

      if (action === 'create') {
        const task = store.createTask({
          channel: args.channel,
          topicId: args.topicId,
          title: args.title,
          description: args.description ?? '',
          priority: args.priority ?? 'normal',
          status: args.status ?? 'todo',
          assigneeId: args.assigneeId ?? '',
          dependsOn: args.dependsOn ?? [],
          createdBy: conversationId,
          workspace,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'create',
            task,
            ...task,
          }),
        };
      }

      if (action === 'claim') {
        const task = store.claimTask({
          taskId: args.taskId,
          conversationId,
          workspace,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'claim',
            task,
            ...task,
          }),
        };
      }

      if (action === 'update') {
        const task = store.updateTask({
          taskId: args.taskId,
          title: args.title,
          description: args.description,
          status: args.status,
          priority: args.priority,
          assigneeId: args.assigneeId,
          dependsOn: args.dependsOn,
        });
        return {
          text: jsonText({
            ok: true,
            action: 'update',
            task,
            ...task,
          }),
        };
      }

      const res = store.deleteTask({ taskId: args.taskId });
      return {
        text: jsonText({
          ok: true,
          action: 'delete',
          ...res,
        }),
      };
    });
  }
);

server.registerResource(
  {
    uri: DASHBOARD_URI,
    name: 'Session Sync 控制台',
    description: '多会话同步控制台 HTML 应用界面',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const htmlPath = resolveDashboardHtmlPath();
    const text = fs.readFileSync(htmlPath, 'utf8');
    return {
      uri: DASHBOARD_URI,
      mimeType: 'text/html;profile=mcp-app',
      text,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    };
  }
);

server.registerTool(
  {
    name: 'sync_dashboard',
    title: 'Session Sync',
    description: '打开多会话同步控制台，查看活跃会话、频道消息与实时调度面板。',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Optional channel filter.' },
        activeWithinMinutes: { type: 'integer', description: 'Activity window in minutes (default 120).' },
        limit: { type: 'integer', description: 'Maximum messages to include (1-200, default 80).' },
      },
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Session Sync', hideFloatingComposer: true },
          { type: 'global', title: 'Session Sync' },
        ],
      },
    },
  },
  async (args = {}) => {
    return withStore((store) => {
      const snapshot = store.getDashboardSnapshot({
        channel: args?.channel ?? null,
        activeWithinMinutes: args?.activeWithinMinutes ?? 120,
        limit: args?.limit ?? 80,
      });
      const onlineCount = snapshot.sessions.filter((s) => s.status === 'online').length;
      return {
        text: `Session Sync 控制台已就绪：共 ${snapshot.sessions.length} 个会话（在线 ${onlineCount}）、${snapshot.channels.length} 个频道、最新 seq=${snapshot.latestSeq}（本次加载 ${snapshot.messages.length} 条）。`,
        structuredContent: {
          ok: true,
          ...snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_get_snapshot',
    description: 'Fetch full or incremental dashboard snapshot for the Session Sync MCP App UI.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Optional channel filter.' },
        topicId: { type: 'string', description: 'Optional topic ID filter.' },
        sinceSeq: { type: 'integer', description: 'Optional sequence number for incremental message polling.' },
        activeWithinMinutes: { type: 'integer', description: 'Activity window in minutes (default 120).' },
        limit: { type: 'integer', description: 'Maximum messages to return (1-200, default 80).' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const snapshot = store.getDashboardSnapshot({
        channel: args?.channel ?? null,
        topicId: args?.topicId ?? null,
        sinceSeq: args?.sinceSeq ?? null,
        activeWithinMinutes: args?.activeWithinMinutes ?? 120,
        limit: args?.limit ?? 80,
      });
      return {
        text: `已加载${snapshot.incremental ? '增量' : '完整'}快照：${snapshot.messages.length} 条消息，latestSeq=${snapshot.latestSeq}。`,
        structuredContent: {
          ok: true,
          ...snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_post_message',
    description: 'Publish a human operator message onto the bus (channel or topic) without creating a fake session.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Non-empty message body.' },
        channel: { type: 'string', description: 'Target channel (defaults to global or topic channel).' },
        topicId: { type: 'string', description: 'Optional topic ID to post inside a topic thread.' },
        to: { type: 'string', description: 'Optional target peer alias or conversationId.' },
        priority: { type: 'string', enum: ['normal', 'urgent'], description: 'Message priority.' },
        kind: { type: 'string', enum: ['msg', 'status'], description: 'Message kind.' },
        requireAck: { type: 'boolean', description: 'If true, request peer confirmation/completion via sync_ack.' },
        senderAlias: { type: 'string', description: 'Display alias (defaults to 人工调度).' },
      },
      required: ['message'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    if (typeof args?.message !== 'string' || !args.message.trim()) {
      return { isError: true, text: 'app_post_message requires a non-empty message.' };
    }
    return withStore((store) => {
      const published = store.publishHumanMessage({
        channel: args.channel,
        topicId: args.topicId,
        body: args.message,
        to: args.to,
        priority: args.priority,
        kind: args.kind,
        requireAck: Boolean(args.requireAck),
        senderAlias: args.senderAlias,
      });
      const autoWake = dispatchAutoWakeForMessage({ store, message: published });
      const snapshot = buildFullSnapshot(store);
      const text = published.topicId
        ? `已以 "${published.senderAlias}" 身份向话题「${published.topicTitle || published.topicId}」发送消息 seq=${published.seq}。`
        : `已以 "${published.senderAlias}" 身份向 #${published.channel} 发送消息 seq=${published.seq}。`;
      return {
        text,
        structuredContent: {
          ok: true,
          published,
          autoWake,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_rename_session',
    description: 'Rename an existing session alias from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target session conversationId.' },
        alias: { type: 'string', description: 'New non-empty alias (trimmed to 48 chars).' },
      },
      required: ['conversationId', 'alias'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    if (typeof args?.conversationId !== 'string' || !args.conversationId.trim()) {
      return { isError: true, text: 'app_rename_session requires a non-empty conversationId.' };
    }
    if (typeof args?.alias !== 'string' || !args.alias.trim()) {
      return { isError: true, text: 'app_rename_session requires a non-empty alias.' };
    }
    return withStore((store) => {
      const session = store.renameSession({
        conversationId: args.conversationId,
        alias: args.alias,
      });
      return {
        text: `已将会话 ${session.conversationId.slice(0, 6)} 重命名为 "${session.alias}"。`,
        structuredContent: {
          ok: true,
          session,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_clear_channel',
    description: 'Clear messages from a channel or a single topic thread via the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Target channel name to clear.' },
        topicId: { type: 'string', description: 'Optional topic ID to clear only that topic thread messages.' },
        pruneSessions: { type: 'boolean', description: 'Whether to prune sessions left with 0 subscriptions.' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    const hasChannel = typeof args?.channel === 'string' && args.channel.trim().length > 0;
    const hasTopic = typeof args?.topicId === 'string' && args.topicId.trim().length > 0;
    if (!hasChannel && !hasTopic) {
      return { isError: true, text: 'app_clear_channel requires a non-empty channel or topicId.' };
    }
    return withStore((store) => {
      const pruneSessions = Boolean(args?.pruneSessions);
      const cleared = store.clearChannel(args.channel, {
        pruneSessions,
        keepSubscriptions: !pruneSessions,
        topicId: args.topicId,
      });
      let text;
      if (cleared.topicId) {
        text = `已清空话题 ${cleared.topicId}（#${cleared.channel}）的 ${cleared.deletedMessages} 条消息（保留话题成员与频道消息）。`;
      } else if (pruneSessions) {
        text = `已清空频道 #${cleared.channel}（删除 ${cleared.deletedMessages} 条消息、${cleared.deletedSubscriptions} 条订阅，清理 ${cleared.prunedSessions} 个会话）。`;
      } else {
        text = `已清空频道 #${cleared.channel} 的 ${cleared.deletedMessages} 条消息（保留活跃会话订阅）。`;
      }
      return {
        text,
        structuredContent: {
          ok: true,
          cleared,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_create_channel',
    description: 'Create a custom collaboration channel/group chat with optional initial member sessions from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        displayName: { type: 'string', description: 'Display name for the channel (e.g., "SCPI 联调群").' },
        channel: { type: 'string', description: 'Optional explicit channel ID (cannot be "global").' },
        description: { type: 'string', description: 'Optional channel description.' },
        memberIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of existing session conversationIds to subscribe.',
        },
      },
      required: ['displayName'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const createdObj = store.createChannel({
        displayName: args.displayName,
        channel: args.channel,
        description: args.description,
        memberIds: args.memberIds,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已创建群聊「${createdObj.displayName}」(#${createdObj.channel})，成员 ${createdObj.memberIds.length} 人。`,
        structuredContent: {
          ok: true,
          channel: createdObj,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_set_channel_members',
    description: 'Set exact member subscriptions for a channel from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Target channel ID.' },
        memberIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Complete list of session conversationIds subscribed to this channel.',
        },
      },
      required: ['channel', 'memberIds'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const res = store.setChannelMembers({
        channel: args.channel,
        memberIds: args.memberIds,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已更新频道 #${res.channel} 成员（${res.memberIds.length} 人）。`,
        structuredContent: {
          ok: true,
          channel: res.channel,
          memberIds: res.memberIds,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_create_topic',
    description: 'Create a Feishu-style focused topic thread inside a channel from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Parent channel ID.' },
        title: { type: 'string', description: 'Non-empty topic title (max 80 chars).' },
        memberIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Session conversationIds participating in this topic.',
        },
        initialMessage: { type: 'string', description: 'Optional initial task brief posted by human-ui.' },
      },
      required: ['channel', 'title'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const createdTopic = store.createTopic({
        channel: args.channel,
        title: args.title,
        memberIds: args.memberIds,
        initialMessage: args.initialMessage,
        createdBy: 'human-ui',
      });
      if (typeof args.initialMessage === 'string' && args.initialMessage.trim()) {
        dispatchAutoWakeForMessage({
          store,
          message: {
            channel: createdTopic.channel,
            topicId: createdTopic.topicId,
            senderId: 'human-ui',
            priority: 'urgent',
            kind: 'msg',
          },
        });
      }
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已在 #${createdTopic.channel} 创建话题「${createdTopic.title}」(${createdTopic.topicId})。`,
        structuredContent: {
          ok: true,
          topic: createdTopic,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_set_topic_members',
    description: 'Set exact member list for a topic thread from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        topicId: { type: 'string', description: 'Target topic ID.' },
        memberIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Complete list of session conversationIds participating in this topic.',
        },
      },
      required: ['topicId', 'memberIds'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const updatedTopic = store.setTopicMembers({
        topicId: args.topicId,
        memberIds: args.memberIds,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已更新话题「${updatedTopic.title}」(${updatedTopic.topicId}) 成员（${updatedTopic.memberIds.length} 人）。`,
        structuredContent: {
          ok: true,
          topic: updatedTopic,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_update_topic',
    description: 'Update topic title, status (open/resolved/archived), resolution, and optional channel announcement from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        topicId: { type: 'string', description: 'Target topic ID.' },
        title: { type: 'string', description: 'Optional updated title.' },
        status: { type: 'string', enum: ['open', 'resolved', 'archived'], description: 'Optional updated status.' },
        resolution: { type: 'string', description: 'Optional resolution note.' },
        announceToChannel: { type: 'boolean', description: 'When resolved, post a channel announcement.' },
      },
      required: ['topicId'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const updated = store.updateTopic({
        topicId: args.topicId,
        title: args.title,
        status: args.status,
        resolution: args.resolution,
        announceToChannel: Boolean(args.announceToChannel),
        actorId: 'human-ui',
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已更新话题「${updated.topic.title}」(${updated.topic.topicId}) 状态为 ${updated.topic.status}。`,
        structuredContent: {
          ok: true,
          topic: updated.topic,
          announcedSeq: updated.announcedSeq,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_stop_watch',
    description: 'Request a watching session to stop its background watch loop cleanly from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target session conversationId.' },
      },
      required: ['conversationId'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    if (typeof args?.conversationId !== 'string' || !args.conversationId.trim()) {
      return { isError: true, text: 'app_stop_watch requires a non-empty conversationId.' };
    }
    return withStore((store) => {
      const session = store.requestStopWatch({
        conversationId: args.conversationId,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已向会话 ${session.alias} 发送停止值守指令。`,
        structuredContent: {
          ok: true,
          session,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_release_lock',
    description: 'Release an active file lock from the Session Sync UI (supports force unlock by lockId).',
    inputSchema: {
      type: 'object',
      properties: {
        lockId: { type: 'string', description: 'Target lockId to release.' },
        conversationId: { type: 'string', description: 'Optional owner conversationId.' },
        force: { type: 'boolean', description: 'Force release even if caller is not the owner (default true).' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const force = args.force !== undefined ? Boolean(args.force) : true;
      const res = store.releaseFileLocks({
        lockId: args.lockId ?? null,
        conversationId: args.conversationId ?? '',
        force,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已释放 ${res.releasedCount} 个文件锁。`,
        structuredContent: {
          ok: true,
          ...res,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_search',
    description: 'Run full-text message search (FTS5 trigram + LIKE fallback) for the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Non-empty search query.' },
        channel: { type: 'string', description: 'Optional channel filter.' },
        topicId: { type: 'string', description: 'Optional topic ID filter.' },
        kind: { type: 'string', description: 'Optional message kind filter.' },
        sender: { type: 'string', description: 'Optional sender filter.' },
        limit: { type: 'integer', description: 'Maximum matches (1-100, default 50).' },
      },
      required: ['query'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    if (typeof args?.query !== 'string' || !args.query.trim()) {
      return { isError: true, text: 'app_search requires a non-empty query.' };
    }
    return withStore((store) => {
      const res = store.searchMessages({
        query: args.query,
        channel: args.channel ?? null,
        topicId: args.topicId ?? null,
        kind: args.kind ?? null,
        sender: args.sender ?? null,
        limit: args.limit ?? 50,
      });
      return {
        text: `全库检索 (${res.mode === 'fts5' ? 'FTS5' : '模糊'})：命中 ${res.total} 条消息。`,
        structuredContent: {
          ok: true,
          ...res,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_ack_message',
    description: 'Acknowledge or update completion status on a message from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        seq: { type: 'integer', description: 'Message sequence number.' },
        status: { type: 'string', enum: ['ack', 'done', 'blocked'], description: 'Ack status (default "ack").' },
        note: { type: 'string', description: 'Optional confirmation/blocker note.' },
        alias: { type: 'string', description: 'Optional display alias.' },
        conversationId: { type: 'string', description: 'Optional conversationId (defaults to "human-ui").' },
      },
      required: ['seq'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const status = args.status || 'ack';
      const res = store.ackMessage({
        conversationId: args.conversationId || 'human-ui',
        seq: args.seq,
        status,
        note: args.note ?? '',
        alias: args.alias ?? null,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已将消息 #${res.seq} 标记为 ${status}。`,
        structuredContent: {
          ok: true,
          ...res,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_create_task',
    description: 'Create a shared Kanban task from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Target channel ID.' },
        topicId: { type: 'string', description: 'Optional topic ID.' },
        title: { type: 'string', description: 'Non-empty task title.' },
        description: { type: 'string', description: 'Optional task description.' },
        priority: { type: 'string', enum: ['normal', 'urgent'], description: 'Task priority.' },
        assigneeId: { type: 'string', description: 'Optional assignee conversationId.' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Optional prerequisite taskIds.' },
      },
      required: ['title'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const task = store.createTask({
        channel: args.channel,
        topicId: args.topicId,
        title: args.title,
        description: args.description ?? '',
        priority: args.priority ?? 'normal',
        assigneeId: args.assigneeId ?? '',
        dependsOn: args.dependsOn ?? [],
        createdBy: 'human-ui',
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已创建任务「${task.title}」(${task.taskId})。`,
        structuredContent: {
          ok: true,
          task,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_update_task',
    description: 'Update a Kanban task status, title, priority, assignee, or dependencies from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Target taskId.' },
        title: { type: 'string', description: 'Optional updated title.' },
        description: { type: 'string', description: 'Optional updated description.' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'done'], description: 'Optional updated status.' },
        priority: { type: 'string', enum: ['normal', 'urgent'], description: 'Optional updated priority.' },
        assigneeId: { type: 'string', description: 'Optional assignee conversationId (empty string to unassign).' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Optional prerequisite taskIds.' },
      },
      required: ['taskId'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const task = store.updateTask({
        taskId: args.taskId,
        title: args.title,
        description: args.description,
        status: args.status,
        priority: args.priority,
        assigneeId: args.assigneeId,
        dependsOn: args.dependsOn,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已更新任务「${task.title}」(${task.taskId})。`,
        structuredContent: {
          ok: true,
          task,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_delete_task',
    description: 'Delete a Kanban task from the Session Sync UI.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Target taskId.' },
      },
      required: ['taskId'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const res = store.deleteTask({ taskId: args.taskId });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已删除任务 ${res.taskId}。`,
        structuredContent: {
          ok: true,
          ...res,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_set_ui_pref',
    description: 'Persist a CSP-safe UI preference (onboardingDismissed, collapseFileEdits, hideBlankIdleSessions, fxEnabled) into SQLite.',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          enum: ['onboardingDismissed', 'collapseFileEdits', 'hideBlankIdleSessions', 'fxEnabled'],
          description: 'Preference key.',
        },
        value: {
          type: 'boolean',
          description: 'Boolean preference value.',
        },
      },
      required: ['key', 'value'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const uiPrefs = store.setUiPref({
        key: args.key,
        value: args.value,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已保存界面偏好 ${args.key}=${uiPrefs[args.key]}。`,
        structuredContent: {
          ok: true,
          uiPrefs,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_acquire_lock',
    description: 'Acquire a human-protected file or glob lock from the Session Sync UI without creating a fake session.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'File paths or glob patterns (e.g., "src/auth/**", "lib/store.mjs").',
        },
        channel: { type: 'string', description: 'Optional channel scope (infers workspace from ws:* channel if workspace omitted).' },
        workspace: { type: 'string', description: 'Optional explicit workspace path.' },
        mode: {
          type: 'string',
          enum: ['exclusive', 'advisory'],
          description: 'Lock mode: "exclusive" blocks peer AI edits; "advisory" warns only.',
        },
        ttlSec: { type: 'integer', description: 'Lease duration in seconds (10-86400, default 1800).' },
        reason: { type: 'string', description: 'Optional reason for locking.' },
      },
      required: ['paths'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    if (!Array.isArray(args?.paths) || args.paths.length === 0) {
      return { isError: true, text: 'app_acquire_lock requires a non-empty paths array.' };
    }
    return withStore((store) => {
      const res = store.acquireFileLocks({
        conversationId: 'human-ui',
        ownerAlias: '人工保护',
        workspace: resolveWorkspace(args),
        channel: args.channel ?? null,
        paths: args.paths,
        mode: args.mode || 'exclusive',
        ttlSec: args.ttlSec ?? 1800,
        reason: args.reason ?? '',
      });
      const snapshot = buildFullSnapshot(store);
      const text = res.ok
        ? `已为人工保护锁定 ${res.acquired.length} 条路径规则（${res.acquired.map((l) => l.pathPattern).join(', ')}）。`
        : `路径锁定冲突：${res.conflicts.map((c) => `${c.requestedPattern} 已被 ${c.ownerAlias} 锁定`).join('；')}。`;
      return {
        text,
        structuredContent: {
          ok: res.ok,
          ...res,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_apply_playbook',
    description: 'Apply a 1-click collaboration playbook (creates a topic, 3 chained Kanban tasks, and an urgent kickoff message).',
    inputSchema: {
      type: 'object',
      properties: {
        playbookId: {
          type: 'string',
          enum: ['coder_reviewer', 'api_contract', 'bug_triage', 'safe_refactor'],
          description: 'Playbook catalog ID.',
        },
        channel: { type: 'string', description: 'Target channel ID (defaults to "global").' },
        memberIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of participant conversationIds.',
        },
        customGoal: { type: 'string', description: 'Optional custom goal appended to topic title and first task description.' },
      },
      required: ['playbookId'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    if (typeof args?.playbookId !== 'string' || !args.playbookId.trim()) {
      return { isError: true, text: 'app_apply_playbook requires a non-empty playbookId.' };
    }
    return withStore((store) => {
      const applied = store.applyPlaybook({
        playbookId: args.playbookId,
        channel: args.channel ?? 'global',
        memberIds: args.memberIds ?? [],
        customGoal: args.customGoal ?? '',
      });
      const autoWake = dispatchAutoWakeForMessage({
        store,
        message: {
          seq: applied.kickoffSeq,
          channel: applied.topic.channel,
          topicId: applied.topic.topicId,
          senderId: 'human-ui',
          priority: 'urgent',
          kind: 'msg',
        },
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已启动协作剧本「${applied.topic.title}」(${applied.topic.topicId})，生成 ${applied.tasks.length} 个联动任务并发送置顶指令 #${applied.kickoffSeq}。`,
        structuredContent: {
          ok: true,
          applied,
          autoWake,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_cli_environment',
    description: 'Detect local agy CLI installation, available models, and discoverable local CLI sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Bypass model cache and re-probe agy models.' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const cliEnv = detectCliEnvironment(store, { refresh: Boolean(args.refresh) });
      return {
        text: cliEnv.installed
          ? `本机 agy CLI 可用 (${cliEnv.models.length} 个模型，${cliEnv.discoverableCount} 个历史 CLI 会话)。`
          : '未检测到本机 agy CLI 可执行文件。',
        structuredContent: {
          ok: true,
          cliEnv,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_discover_cli_sessions',
    description: 'Discover existing local agy CLI conversations from ~/.gemini/antigravity-cli/conversation_summaries.db.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Maximum sessions to inspect (1-100, default 30).' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    return withStore((store) => {
      const localSessions = discoverLocalCliConversations(store, { limit: args.limit ?? 30 });
      return {
        text: `发现 ${localSessions.length} 个本机 agy CLI 历史会话。`,
        structuredContent: {
          ok: true,
          localSessions,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_spawn_cli_worker',
    description: 'Spawn 1 to 4 managed background agy CLI workers that stream telemetry and auto-wake on incoming messages.',
    inputSchema: {
      type: 'object',
      properties: {
        workers: {
          type: 'array',
          description: 'Optional squad array of worker specs (1-4 items).',
          items: {
            type: 'object',
            properties: {
              alias: { type: 'string' },
              cwd: { type: 'string' },
              channel: { type: 'string' },
              topicId: { type: 'string' },
              model: { type: 'string' },
              permissionMode: { type: 'string', enum: ['safe', 'auto_all'] },
              initialPrompt: { type: 'string' },
            },
            required: ['alias'],
          },
        },
        alias: { type: 'string', description: 'Single worker alias/role when workers array is omitted.' },
        cwd: { type: 'string', description: 'Workspace directory path for the CLI session.' },
        channel: { type: 'string', description: 'Target channel ID.' },
        topicId: { type: 'string', description: 'Optional topic ID.' },
        model: { type: 'string', description: 'Optional CLI model label or ID.' },
        permissionMode: { type: 'string', enum: ['safe', 'auto_all'], description: 'safe (MCP + file edits) or auto_all.' },
        initialPrompt: { type: 'string', description: 'Optional initial task prompt.' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    const rawSpecs = Array.isArray(args?.workers) && args.workers.length > 0
      ? args.workers.slice(0, 4)
      : [
          {
            alias: args.alias || 'CLI-Worker',
            cwd: args.cwd || '',
            channel: args.channel || '',
            topicId: args.topicId || null,
            model: args.model || '',
            permissionMode: args.permissionMode || 'safe',
            initialPrompt: args.initialPrompt || '',
          },
        ];

    return withStore((store) => {
      const jobs = [];
      let launchedCount = 0;
      for (const spec of rawSpecs) {
        const cleanCwd = typeof spec.cwd === 'string' ? spec.cwd.trim() : '';
        const targetChannel = (typeof spec.channel === 'string' && spec.channel.trim())
          ? spec.channel.trim()
          : (cleanCwd ? deriveDefaultChannel(cleanCwd, cleanCwd) : 'global');
        const created = store.createCliJob({
          alias: spec.alias || 'CLI-Worker',
          cwd: cleanCwd,
          channel: targetChannel,
          topicId: spec.topicId || null,
          model: spec.model || '',
          permissionMode: spec.permissionMode === 'auto_all' ? 'auto_all' : 'safe',
          initialPrompt: spec.initialPrompt || '',
        });
        const launched = launchDetachedCliWorker({
          dataDir: store.dataDir,
          mode: 'spawn',
          jobId: created.jobId,
        });
        if (!launched.ok) {
          const failedJob = store.updateCliJob(created.jobId, {
            status: 'error',
            errorText: launched.error || 'Worker spawn failed',
          });
          jobs.push(failedJob || created);
        } else {
          launchedCount += 1;
          jobs.push(created);
        }
      }
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已启动 ${launchedCount}/${jobs.length} 个后台 agy CLI 协同终端。`,
        structuredContent: {
          ok: launchedCount > 0,
          launchedCount,
          jobs,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_import_cli_session',
    description: 'Bind an existing local agy CLI conversation into Session Sync with auto-wake support.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target agy CLI conversation ID.' },
        alias: { type: 'string', description: 'Optional display role/alias.' },
        workspace: { type: 'string', description: 'Optional workspace path.' },
        channel: { type: 'string', description: 'Optional channel to join.' },
        topicId: { type: 'string', description: 'Optional topic ID to join.' },
        autoWake: { type: 'boolean', description: 'Enable zero-watch auto-wake (default true).' },
        permissionMode: { type: 'string', enum: ['safe', 'auto_all'], description: 'CLI permission mode.' },
        model: { type: 'string', description: 'Optional CLI model override.' },
        wakePrompt: { type: 'string', description: 'Optional immediate prompt to wake this CLI session.' },
      },
      required: ['conversationId'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    const cid = typeof args?.conversationId === 'string' ? args.conversationId.trim() : '';
    if (!cid) {
      return { isError: true, text: 'app_import_cli_session requires a non-empty conversationId.' };
    }
    return withStore((store) => {
      const session = store.configureCliSession({
        conversationId: cid,
        alias: args.alias || '',
        workspace: args.workspace || '',
        cwd: args.workspace || '',
        channel: args.channel || '',
        topicId: args.topicId || null,
        autoWake: typeof args.autoWake === 'boolean' ? args.autoWake : true,
        permissionMode: args.permissionMode,
        model: args.model,
        cliManaged: true,
        lastStep: '📥 已接入 SessionSync（待命就绪）',
      });
      store.appendCliEvent({
        conversationId: cid,
        kind: 'init',
        summary: `📥 已接管本机 agy CLI 会话「${session.alias}」`,
        detail: `workspace=${session.workspace || '(未指定)'}, autoWake=${session.cliAutoWake}`,
      });
      let autoWakeRes = null;
      if (typeof args.wakePrompt === 'string' && args.wakePrompt.trim()) {
        const wakeChannel = (typeof args.channel === 'string' && args.channel.trim())
          ? args.channel.trim()
          : (args.topicId ? undefined : (session.defaultChannel || 'global'));
        const msg = store.publishHumanMessage({
          channel: wakeChannel,
          topicId: args.topicId || null,
          body: args.wakePrompt.trim(),
          to: cid,
          priority: 'urgent',
          kind: 'msg',
        });
        autoWakeRes = dispatchAutoWakeForMessage({ store, message: msg });
      }
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已接管 CLI 会话「${session.alias}」(${cid.slice(0, 6)})。`,
        structuredContent: {
          ok: true,
          session,
          autoWake: autoWakeRes,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_configure_cli_session',
    description: 'Configure autoWake, permissionMode, model, or alias for a CLI session from the UI.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target CLI conversationId.' },
        autoWake: { type: 'boolean', description: 'Enable/disable auto-wake.' },
        permissionMode: { type: 'string', enum: ['safe', 'auto_all'], description: 'CLI permission mode.' },
        model: { type: 'string', description: 'Optional CLI model override (empty string resets to default).' },
        alias: { type: 'string', description: 'Optional alias update.' },
      },
      required: ['conversationId'],
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    const cid = typeof args?.conversationId === 'string' ? args.conversationId.trim() : '';
    if (!cid) {
      return { isError: true, text: 'app_configure_cli_session requires a non-empty conversationId.' };
    }
    return withStore((store) => {
      const existing = store.getSession(cid);
      if (!existing) {
        return { isError: true, text: `Session not found: ${cid}` };
      }
      const session = store.configureCliSession({
        conversationId: cid,
        alias: args.alias || '',
        autoWake: typeof args.autoWake === 'boolean' ? args.autoWake : undefined,
        permissionMode: args.permissionMode,
        model: args.model,
      });
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已更新 CLI 会话「${session.alias}」配置。`,
        structuredContent: {
          ok: true,
          session,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_stop_cli_worker',
    description: 'Stop a running background CLI worker or cancel a spawning CLI job.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target CLI session conversationId.' },
        jobId: { type: 'string', description: 'Optional spawning jobId to cancel.' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    const cid = typeof args?.conversationId === 'string' ? args.conversationId.trim() : '';
    const jobId = typeof args?.jobId === 'string' ? args.jobId.trim() : '';
    if (!cid && !jobId) {
      return { isError: true, text: 'app_stop_cli_worker requires conversationId or jobId.' };
    }
    return withStore((store) => {
      const res = store.requestStopCliWorker({
        conversationId: cid || null,
        jobId: jobId || null,
      });
      const killedLivePid = res.pid > 0 && isPidAlive(res.pid);
      if (killedLivePid) {
        killProcessTree(res.pid);
      }
      if (res.session && (!res.pid || !isPidAlive(res.pid))) {
        store.releaseCliWorkerLease({
          conversationId: res.session.conversationId,
          runState: 'idle',
          lastStep: '⏹ 已手动停止执行',
        });
        if (killedLivePid) {
          store.appendCliEvent({
            conversationId: res.session.conversationId,
            jobId: res.jobId || '',
            kind: 'stopped',
            summary: '⏹ 已手动停止执行',
          });
        }
        res.session = store.getSession(res.session.conversationId);
      }
      const snapshot = buildFullSnapshot(store);
      return {
        text: `已发送停止信号${cid ? ` (${cid.slice(0, 6)})` : ` (${jobId})`}。`,
        structuredContent: {
          ok: true,
          ...res,
          snapshot,
        },
      };
    });
  }
);

server.registerTool(
  {
    name: 'app_get_cli_logs',
    description: 'Read live stream-json execution events (tool calls, errors, completions) for a CLI worker.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target CLI conversationId.' },
        jobId: { type: 'string', description: 'Optional CLI jobId filter.' },
        limit: { type: 'integer', description: 'Max log events to return (1-200, default 80).' },
      },
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    const cid = typeof args?.conversationId === 'string' ? args.conversationId.trim() : '';
    const jobId = typeof args?.jobId === 'string' ? args.jobId.trim() : '';
    if (!cid && !jobId) {
      return { isError: true, text: 'app_get_cli_logs requires conversationId or jobId.' };
    }
    return withStore((store) => {
      const events = store.listCliEvents({
        conversationId: cid,
        jobId: jobId || null,
        limit: args.limit ?? 80,
      });
      const session = cid ? store.getSession(cid) : null;
      return {
        text: `已加载 ${events.length} 条 CLI 运行事件。`,
        structuredContent: {
          ok: true,
          events,
          session,
        },
      };
    });
  }
);

const exitImmediately = () => process.exit(0);
const flushAndExit = () => {
  const timer = setTimeout(exitImmediately, 150);
  timer.unref();
  try {
    process.stdout.end(exitImmediately);
  } catch {
    exitImmediately();
  }
};

process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE' || err?.code === 'EOF' || err?.code === 'ECONNRESET') {
    exitImmediately();
  }
});
process.on('SIGINT', exitImmediately);
process.on('SIGTERM', exitImmediately);
if (process.platform === 'win32') {
  process.on('SIGBREAK', exitImmediately);
}

server.listen(process.stdin, process.stdout, flushAndExit);

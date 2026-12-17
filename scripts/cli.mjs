#!/usr/bin/env node
import crypto from 'node:crypto';
import { formatMessagesBlock, openStore } from '../lib/store.mjs';

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function runWatch(flags, store) {
  const rawSession = typeof flags.session === 'string' ? flags.session.trim() : '';
  const envSession = typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string'
    ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
    : '';
  const conversationId = rawSession || envSession;
  if (!conversationId) {
    console.error('Usage: cli.mjs watch --session <conversationId> [--interval-ms 1000] [--timeout-sec 0] [--only-urgent] [--data-dir <dir>]');
    store.close();
    process.exit(1);
    return;
  }

  const rawInterval = flags['interval-ms'] !== undefined ? Number(flags['interval-ms']) : 1000;
  const intervalMs = Number.isFinite(rawInterval)
    ? Math.max(100, Math.min(10000, Math.trunc(rawInterval)))
    : 1000;
  const rawTimeout = flags['timeout-sec'] !== undefined ? Number(flags['timeout-sec']) : 0;
  const timeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 0;
  const onlyUrgent = Boolean(flags['only-urgent']);
  const watchToken = crypto.randomBytes(6).toString('hex');

  store.registerWatch({
    conversationId,
    watchToken,
    pid: process.pid,
  });

  let finished = false;
  let timer = null;
  const startedAt = Date.now();

  const onSignal = () => {
    finish(0, { clear: true, immediateExit: true });
  };

  function finish(code = 0, { clear = false, message = '', immediateExit = false } = {}) {
    if (finished) return;
    finished = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (process.platform === 'win32') {
      process.removeListener('SIGBREAK', onSignal);
    }
    try {
      if (clear) {
        store.clearWatch({ conversationId, watchToken });
      }
    } catch {}
    try {
      store.close();
    } catch {}
    if (message) {
      process.stdout.write(`${message}\n`);
    }
    process.exitCode = code;
    if (immediateExit) {
      process.exit(code);
    } else {
      const safety = setTimeout(() => process.exit(code), 100);
      safety.unref();
    }
  }

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (process.platform === 'win32') {
    process.on('SIGBREAK', onSignal);
  }

  function checkOnce() {
    if (finished) return;
    try {
      const hb = store.heartbeatWatch({
        conversationId,
        watchToken,
        pid: process.pid,
      });
      if (hb.status === 'superseded') {
        finish(0, {
          clear: false,
          message: '[SessionSync Watch] Superseded by newer watcher.',
        });
        return;
      }
      if (hb.status === 'stop_requested') {
        finish(0, {
          clear: true,
          message: '[SessionSync Watch] Stopped from dashboard. Stay idle and do not re-arm watch.',
        });
        return;
      }
      if (hb.status === 'missing') {
        finish(0, { clear: false });
        return;
      }

      const { messages } = store.pullUnread({
        conversationId,
        limit: 12,
        maxBytes: 3500,
        advanceCursor: false,
        onlyUrgentOrDirect: onlyUrgent,
      });
      if (messages.length > 0) {
        const output = [
          `[SessionSync Watch] WAKEUP: ${messages.length} unread message(s) for ${conversationId.slice(0, 6)}:`,
          formatMessagesBlock(messages),
          'Action: Process these message(s) now, reply via sync_publish (with topicId if in a topic), and re-arm cli.mjs watch as a background task if staying in standby mode.',
        ].join('\n');
        finish(0, { clear: true, message: output });
        return;
      }

      if (timeoutSec > 0 && (Date.now() - startedAt) >= timeoutSec * 1000) {
        finish(0, {
          clear: true,
          message: `[SessionSync Watch] Idle timeout reached (${timeoutSec}s).`,
        });
      }
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('SQLITE_BUSY') || msg.includes('database is locked')) {
        return;
      }
      console.error(`[SessionSync Watch] Error: ${msg}`);
      finish(1, { clear: true });
    }
  }

  checkOnce();
  if (!finished) {
    timer = setInterval(checkOnce, intervalMs);
  }
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseFlags(rest);
  const store = openStore(typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined);

  if (cmd === 'watch') {
    runWatch(flags, store);
    return;
  }

  try {
    if (cmd === 'status') {
      console.log(JSON.stringify(store.getStatusSnapshot(), null, 2));
      return;
    }

    if (cmd === 'send') {
      const from = typeof flags.from === 'string' ? flags.from : '';
      const message = typeof flags.message === 'string' ? flags.message : '';
      if (!from || !message) {
        console.error('Usage: cli.mjs send --from <id> --message <text> [--channel <ch>] [--topic <topicId>] [--alias <a>] [--to <t>] [--priority normal|urgent] [--kind <k>]');
        process.exitCode = 1;
        return;
      }
      if (typeof flags.alias === 'string' && flags.alias.trim()) {
        store.upsertSession({
          conversationId: from,
          alias: flags.alias,
          autoSubscribeDefault: true,
        });
      }
      const res = store.publishMessage({
        conversationId: from,
        channel: typeof flags.channel === 'string' ? flags.channel : undefined,
        topicId: typeof flags.topic === 'string' ? flags.topic : undefined,
        body: message,
        to: typeof flags.to === 'string' ? flags.to : undefined,
        priority: typeof flags.priority === 'string' ? flags.priority : 'normal',
        kind: typeof flags.kind === 'string' ? flags.kind : 'msg',
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'clear-channel') {
      const channel = positional[0] || (typeof flags.channel === 'string' ? flags.channel : '');
      if (!channel) {
        console.error('Usage: cli.mjs clear-channel <channel> [--prune-sessions]');
        process.exitCode = 1;
        return;
      }
      const res = store.clearChannel(channel, {
        pruneSessions: Boolean(flags['prune-sessions']),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'search') {
      const query = positional.join(' ').trim() || (typeof flags.query === 'string' ? flags.query.trim() : '');
      if (!query) {
        console.error('Usage: cli.mjs search <query> [--channel <ch>] [--limit <n>]');
        process.exitCode = 1;
        return;
      }
      const res = store.searchMessages({
        query,
        channel: typeof flags.channel === 'string' ? flags.channel : null,
        limit: flags.limit !== undefined ? Number(flags.limit) : 50,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'locks') {
      const res = store.listFileLocks({
        channel: typeof flags.channel === 'string' ? flags.channel : null,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'tasks') {
      const res = store.listTasks({
        channel: typeof flags.channel === 'string' ? flags.channel : null,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.error('Unknown command. Supported: status, send, clear-channel, watch, search, locks, tasks');
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

main();

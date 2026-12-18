#!/usr/bin/env node
import crypto from 'node:crypto';
import path from 'node:path';
import {
  dispatchAutoWakeForMessage,
  isPidAlive,
  killProcessTree,
  launchDetachedCliWorker,
  resolveAgyBinary,
  resolveSessionIdentifier,
  runCliWorker,
  spawnAgyChild,
} from '../lib/cli-runner.mjs';
import { deriveDefaultChannel, formatMessagesBlock, openStore } from '../lib/store.mjs';

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  const passthrough = [];
  let seenDashDash = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (seenDashDash) {
      passthrough.push(arg);
      continue;
    }
    if (arg === '--') {
      seenDashDash = true;
      continue;
    }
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
  return { flags, positional, passthrough };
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

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional, passthrough } = parseFlags(rest);
  const store = openStore(typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined);

  if (cmd === 'watch') {
    runWatch(flags, store);
    return;
  }

  if (cmd === 'worker') {
    try {
      await runCliWorker(flags, store);
    } catch (err) {
      console.error(`[SessionSync Worker] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    } finally {
      store.close();
    }
    return;
  }

  try {
    if (cmd === 'status') {
      console.log(JSON.stringify(store.getStatusSnapshot(), null, 2));
      return;
    }

    if (cmd === 'ps') {
      const snap = store.getStatusSnapshot();
      const rows = (snap.sessions || []).map((s) => ({
        conversationId: s.conversationId,
        shortId: s.conversationId.slice(0, 6),
        alias: s.alias,
        runtime: s.runtime || 'desktop',
        runState: s.runState,
        cliManaged: Boolean(s.cliManaged),
        cliAutoWake: Boolean(s.cliAutoWake),
        cliPermissionMode: s.cliPermissionMode || 'safe',
        activePid: s.cliActivePid || s.watchPid || 0,
        lastStep: s.cliLastStep || '',
        workspace: s.workspace,
        channels: s.channels,
      }));
      console.log(JSON.stringify({ dbPath: snap.dbPath, activeCliJobs: snap.activeCliJobs || [], sessions: rows }, null, 2));
      return;
    }

    if (cmd === 'spawn') {
      const alias = (typeof flags.alias === 'string' && flags.alias.trim())
        ? flags.alias.trim()
        : (positional[0] || '');
      if (!alias) {
        console.error('Usage: cli.mjs spawn --alias <name> [--cwd <dir>] [--channel <ch>] [--topic <topicId>] [--model <m>] [--auto-all] [--prompt <text>]');
        process.exitCode = 1;
        return;
      }
      const cwd = typeof flags.cwd === 'string' && flags.cwd.trim() ? path.resolve(flags.cwd.trim()) : process.cwd();
      const channel = (typeof flags.channel === 'string' && flags.channel.trim())
        ? flags.channel.trim()
        : deriveDefaultChannel(cwd, cwd);
      const job = store.createCliJob({
        alias,
        cwd,
        channel,
        topicId: typeof flags.topic === 'string' ? flags.topic : null,
        model: typeof flags.model === 'string' ? flags.model : '',
        permissionMode: flags['auto-all'] ? 'auto_all' : 'safe',
        initialPrompt: typeof flags.prompt === 'string' ? flags.prompt : '',
      });
      const launched = launchDetachedCliWorker({
        dataDir: store.dataDir,
        mode: 'spawn',
        jobId: job.jobId,
      });
      if (!launched.ok) {
        store.updateCliJob(job.jobId, { status: 'error', errorText: launched.error || 'Spawn failed' });
        console.error(JSON.stringify({ ok: false, error: launched.error, job }));
        process.exitCode = 1;
        return;
      }
      const updatedJob = store.updateCliJob(job.jobId, { pid: launched.pid }) || job;
      console.log(JSON.stringify({ ok: true, workerPid: launched.pid, job: updatedJob }, null, 2));
      return;
    }

    if (cmd === 'logs') {
      const target = positional[0] || (typeof flags.session === 'string' ? flags.session : '');
      const jobId = typeof flags.job === 'string' ? flags.job.trim() : '';
      let convId = '';
      if (target) {
        const resolved = resolveSessionIdentifier(store, target);
        convId = resolved ? resolved.conversationId : target;
      }
      if (!convId && !jobId) {
        console.error('Usage: cli.mjs logs <alias|conversationId> [--limit 40] [--job <jobId>]');
        process.exitCode = 1;
        return;
      }
      const limit = flags.limit !== undefined ? Number(flags.limit) : 40;
      const events = store.listCliEvents({ conversationId: convId, jobId: jobId || null, limit });
      console.log(JSON.stringify({ conversationId: convId, jobId: jobId || null, events }, null, 2));
      return;
    }

    if (cmd === 'stop') {
      const target = positional[0] || (typeof flags.session === 'string' ? flags.session : '');
      const jobId = typeof flags.job === 'string' ? flags.job.trim() : '';
      const resolved = target ? resolveSessionIdentifier(store, target) : null;
      const convId = resolved ? resolved.conversationId : target;
      if (!convId && !jobId) {
        console.error('Usage: cli.mjs stop <alias|conversationId> [--job <jobId>]');
        process.exitCode = 1;
        return;
      }
      let watchStopped = false;
      if (resolved && resolved.runState === 'watching') {
        store.requestStopWatch({ conversationId: resolved.conversationId });
        watchStopped = true;
      }
      const res = store.requestStopCliWorker({
        conversationId: convId || null,
        jobId: jobId || null,
      });
      if (res.pid > 0 && isPidAlive(res.pid)) {
        killProcessTree(res.pid);
      }
      console.log(JSON.stringify({ ok: true, watchStopped, ...res }, null, 2));
      return;
    }

    if (cmd === 'run') {
      const agyBin = resolveAgyBinary();
      if (!agyBin) {
        console.error('Error: agy binary not found on PATH.');
        process.exitCode = 1;
        return;
      }
      const initAlias = typeof flags.alias === 'string' ? flags.alias.trim() : '';
      const initChannel = typeof flags.channel === 'string' ? flags.channel.trim() : '';
      const agyArgs = [...passthrough, ...positional];
      const childEnv = {
        ...process.env,
        SESSION_SYNC_DATA_DIR: store.dataDir,
        SESSION_SYNC_RUNTIME: 'cli',
      };
      if (initAlias) childEnv.SESSION_SYNC_INIT_ALIAS = initAlias;
      if (initChannel) childEnv.SESSION_SYNC_INIT_CHANNEL = initChannel;
      store.close();
      const child = spawnAgyChild(agyBin, agyArgs, {
        cwd: process.cwd(),
        stdio: 'inherit',
        env: childEnv,
      });
      await new Promise((resolve) => {
        child.on('exit', (code) => {
          process.exitCode = code ?? 0;
          resolve();
        });
        child.on('error', (err) => {
          console.error(err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
          resolve();
        });
      });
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
      if (from.trim() === 'human-ui') {
        let targetChannel = (typeof flags.channel === 'string' && flags.channel.trim())
          ? flags.channel
          : undefined;
        const targetTopic = (typeof flags.topic === 'string' && flags.topic.trim())
          ? flags.topic
          : undefined;
        if (!targetChannel && !targetTopic && typeof flags.to === 'string' && flags.to.trim()) {
          const targetSess = resolveSessionIdentifier(store, flags.to);
          if (targetSess) {
            targetChannel = targetSess.defaultChannel
              || (Array.isArray(targetSess.channels) && targetSess.channels[0])
              || undefined;
          }
        }
        const res = store.publishHumanMessage({
          channel: targetChannel,
          topicId: targetTopic,
          body: message,
          to: typeof flags.to === 'string' ? flags.to : undefined,
          priority: typeof flags.priority === 'string' ? flags.priority : 'normal',
          kind: typeof flags.kind === 'string' ? flags.kind : 'msg',
          senderAlias: (typeof flags.alias === 'string' && flags.alias.trim()) ? flags.alias : undefined,
        });
        const wake = dispatchAutoWakeForMessage({ store, message: res });
        console.log(JSON.stringify({ ...res, autoWake: wake }, null, 2));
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
      const wake = dispatchAutoWakeForMessage({ store, message: res });
      console.log(JSON.stringify({ ...res, autoWake: wake }, null, 2));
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

    console.error('Unknown command. Supported: status, ps, spawn, logs, stop, run, send, clear-channel, watch, search, locks, tasks');
    process.exitCode = 1;
  } finally {
    try { store.close(); } catch {}
  }
}

void main();

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  RUNNING_STALE_SEC,
  deriveDefaultChannel,
  detectGitContext,
  extractCleanTaskSummary,
  matchPathPattern,
  normalizeWorkspaceKey,
  openStore,
} from '../lib/store.mjs';
import { isPidAlive, killProcessTree } from '../lib/cli-runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'hook.mjs');
const HOOKS_CONFIG = path.join(PLUGIN_ROOT, 'hooks.json');
const MCP_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
const CLI_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'cli.mjs');
const STORE_MODULE = path.join(PLUGIN_ROOT, 'lib', 'store.mjs');
const CLI_RUNNER_MODULE = path.join(PLUGIN_ROOT, 'lib', 'cli-runner.mjs');

const tempDirs = [];
const activeWatchChildren = new Set();
const activeWorkerPids = new Set();

function createTempDir(prefix = 'session-sync-int-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildIsolatedEnv(dataDir, extraEnv = {}) {
  const env = { ...process.env };
  delete env.PLUGIN_DATA;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  if (dataDir === null) {
    delete env.SESSION_SYNC_DATA_DIR;
  } else {
    env.SESSION_SYNC_DATA_DIR = dataDir;
  }
  return { ...env, ...extraEnv };
}

function runNodeScript(args, { stdinText = '', dataDir, extraEnv = {}, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', ...args], {
      cwd: PLUGIN_ROOT,
      env: buildIsolatedEnv(dataDir, extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Process timed out after ${timeoutMs}ms: ${args.join(' ')}\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });

    if (stdinText) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

async function runHook(eventName, payload, dataDir, extraEnv = {}) {
  const res = await runNodeScript([HOOK_SCRIPT, eventName], {
    stdinText: JSON.stringify(payload),
    dataDir,
    extraEnv,
  });
  assert.equal(res.code, 0, `hook ${eventName} exited with ${res.code}: stderr=${res.stderr}`);
  assert.equal(res.stderr.trim(), '', `hook ${eventName} emitted unexpected stderr: ${res.stderr}`);
  const trimmed = res.stdout.trim();
  assert.ok(trimmed.length > 0, `hook ${eventName} produced empty stdout`);
  const parsed = JSON.parse(trimmed);
  return { raw: trimmed, json: parsed };
}

async function runCli(cliArgs, dataDir, extraEnv = {}) {
  const res = await runNodeScript([CLI_SCRIPT, ...cliArgs], { dataDir, extraEnv });
  assert.equal(res.code, 0, `cli ${cliArgs.join(' ')} exited with ${res.code}: stderr=${res.stderr}`);
  assert.equal(res.stderr.trim(), '', `cli emitted unexpected stderr: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function spawnWatchProcess(cliArgs, { dataDir, extraEnv = {}, timeoutMs = 15000 } = {}) {
  const startedAt = Date.now();
  const child = spawn(process.execPath, ['--no-warnings', CLI_SCRIPT, 'watch', ...cliArgs], {
    cwd: PLUGIN_ROOT,
    env: buildIsolatedEnv(dataDir, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  activeWatchChildren.add(child);

  let stdout = '';
  let stderr = '';
  let settled = false;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        activeWatchChildren.delete(child);
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new Error(`Watch process timed out after ${timeoutMs}ms: cli.mjs watch ${cliArgs.join(' ')}\nstdout=${stdout}\nstderr=${stderr}`));
      }
    }, timeoutMs);

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        activeWatchChildren.delete(child);
        reject(err);
      }
    });

    child.on('close', (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        activeWatchChildren.delete(child);
        resolve({ code, signal, stdout, stderr, elapsedMs: Date.now() - startedAt });
      }
    });
  });

  return {
    child,
    pid: child.pid,
    exitPromise,
    isExited: () => settled,
    kill: () => {
      activeWatchChildren.delete(child);
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    },
  };
}

async function waitForCondition(predicate, { timeoutMs = 5000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await delay(intervalMs);
  }
  const suffix = lastError ? ` (lastError: ${lastError.message})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

function assertStrictInjectSteps(out, contextLabel = 'hook output') {
  assert.deepStrictEqual(Object.keys(out), ['injectSteps'], `${contextLabel}: unexpected top-level keys`);
  assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1, `${contextLabel}: injectSteps must have 1 item`);
  const step = out.injectSteps[0];
  assert.deepStrictEqual(Object.keys(step), ['systemMessage'], `${contextLabel}: unexpected step keys`);
  assert.deepStrictEqual(Object.keys(step.systemMessage), ['systemMessage'], `${contextLabel}: unexpected systemMessage keys`);
  assert.equal(typeof step.systemMessage.systemMessage, 'string', `${contextLabel}: systemMessage text must be string`);
  return step.systemMessage.systemMessage;
}

class McpStdioClient {
  constructor(dataDir, framing = 'ndjson', { includeContentType = false } = {}) {
    this.framing = framing;
    this.includeContentType = includeContentType;
    this.nextId = 1;
    this.pending = new Map();
    this.unsolicited = [];
    this.stderr = '';
    this.buffer = Buffer.alloc(0);

    this.child = spawn(process.execPath, ['--no-warnings', MCP_SCRIPT], {
      cwd: PLUGIN_ROOT,
      env: buildIsolatedEnv(dataDir),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.exitPromise = new Promise((resolve, reject) => {
      this.child.on('error', reject);
      this.child.on('close', (code, signal) => {
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`MCP server closed (code=${code}, signal=${signal}) before responding to id=${id}; stderr=${this.stderr}`));
        }
        this.pending.clear();
        resolve({ code, signal, stderr: this.stderr });
      });
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });

    this.child.stdout.on('data', (chunk) => {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      this.buffer = this.buffer.length === 0 ? bufChunk : Buffer.concat([this.buffer, bufChunk]);
      this.#drainStdout();
    });
  }

  #drainStdout() {
    if (this.framing === 'content-length') {
      while (this.buffer.length > 0) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const headerStr = this.buffer.subarray(0, headerEnd).toString('ascii');
        const match = /content-length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          throw new Error(`Invalid Content-Length header from MCP server: ${headerStr}`);
        }
        const byteLen = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + 4;
        if (this.buffer.length < bodyStart + byteLen) break;
        const jsonText = this.buffer.subarray(bodyStart, bodyStart + byteLen).toString('utf8');
        this.buffer = this.buffer.subarray(bodyStart + byteLen);
        this.#dispatchMessage(JSON.parse(jsonText));
      }
      return;
    }

    while (this.buffer.length > 0) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (line) {
        this.#dispatchMessage(JSON.parse(line));
      }
    }
  }

  #dispatchMessage(msg) {
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    } else {
      this.unsolicited.push(msg);
    }
  }

  #writeFrame(obj) {
    const serialized = JSON.stringify(obj);
    if (this.framing === 'content-length') {
      const byteLen = Buffer.byteLength(serialized, 'utf8');
      const prefix = this.includeContentType
        ? `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${byteLen}\r\n\r\n`
        : `Content-Length: ${byteLen}\r\n\r\n`;
      this.child.stdin.write(`${prefix}${serialized}`);
    } else {
      this.child.stdin.write(`${serialized}\n`);
    }
  }

  request(method, params = {}, timeoutMs = 10000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} (id=${id}, framing=${this.framing}) timed out; stderr=${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.#writeFrame({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params = {}) {
    this.#writeFrame({ jsonrpc: '2.0', method, params });
  }

  async callTool(name, args = {}) {
    const resp = await this.request('tools/call', { name, arguments: args });
    assert.equal(resp.error, undefined, `tools/call ${name} returned JSON-RPC error: ${JSON.stringify(resp.error)}`);
    assert.ok(resp.result, `tools/call ${name} missing result`);
    const text = resp.result.content?.[0]?.text ?? '';
    return {
      raw: resp,
      isError: Boolean(resp.result.isError),
      text,
      json: text ? JSON.parse(text) : null,
    };
  }

  async close() {
    this.child.stdin.end();
    const res = await this.exitPromise;
    assert.equal(res.code, 0, `MCP server exited with ${res.code}; stderr=${res.stderr}`);
    assert.equal(res.stderr.trim(), '', `MCP server emitted unexpected stderr: ${res.stderr}`);
    assert.equal(this.buffer.length, 0, `Unparsed trailing stdout bytes in ${this.framing} mode`);
    return res;
  }
}

after(() => {
  for (const child of activeWatchChildren) {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
  activeWatchChildren.clear();

  for (const pid of activeWorkerPids) {
    if (isPidAlive(pid)) {
      killProcessTree(pid);
    }
  }
  activeWorkerPids.clear();

  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle release delays during test cleanup
    }
  }
});

describe('store.mjs fallback path resolution', () => {
  it('defaults resolveDataDir() to ~/.gemini/antigravity/plugin_data/session-sync when no env override is set', async () => {
    const fakeHome = createTempDir('session-sync-home-');
    const storeUrl = new URL(`file:///${STORE_MODULE.replace(/\\/g, '/')}`).href;
    const script = `
      import { resolveDataDir } from ${JSON.stringify(storeUrl)};
      console.log(resolveDataDir());
    `;
    const res = await runNodeScript(['--input-type=module', '-e', script], {
      dataDir: null,
      extraEnv: {
        USERPROFILE: fakeHome,
        HOME: fakeHome,
      },
    });
    assert.equal(res.code, 0, `fallback test failed: ${res.stderr}`);
    const expected = path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'session-sync');
    assert.equal(res.stdout.trim(), expected);
    assert.ok(fs.existsSync(expected), 'fallback data dir should be created');
  });
});

describe('hook.mjs integration suite', () => {
  it('SessionStart groups Session A & B into same ws:... channel with strict injectSteps JSON', async () => {
    const dataDir = createTempDir();
    const wsRoot = createTempDir('ws-proj-');
    const wsA = path.join(wsRoot, 'AlphaRepo');
    const wsB = process.platform === 'win32'
      ? `${wsA.toLowerCase()}${path.sep}`
      : `${wsA}${path.sep}`;
    fs.mkdirSync(wsA, { recursive: true });

    const sessA = 'conv-alpha-111111';
    const sessB = 'conv-beta-222222';

    const startA = await runHook(
      'SessionStart',
      { conversationId: sessA, workspacePaths: [wsA], cwd: wsA, modelName: 'flash' },
      dataDir
    );
    const msgA = assertStrictInjectSteps(startA.json, 'SessionStart A');
    assert.match(msgA, /\[SessionSync\] Bus ready/);
    assert.ok(msgA.includes(`session_id=${sessA}`));
    assert.ok(msgA.includes('peers_in_default=0 active'));
    assert.ok(msgA.includes(`dbPath=${path.join(dataDir, 'sync.db')}`));
    const chanA = /channels=([^\s|]+)/.exec(msgA)?.[1];
    assert.ok(chanA && chanA.startsWith('ws:alpharepo-'), `expected ws:alpharepo-... channel, got ${chanA}`);

    const startB = await runHook(
      'SessionStart',
      { conversationId: sessB, workspacePaths: [wsB], cwd: wsB, modelName: 'flash' },
      dataDir
    );
    const msgB = assertStrictInjectSteps(startB.json, 'SessionStart B');
    assert.ok(msgB.includes(`session_id=${sessB}`));
    assert.ok(msgB.includes('peers_in_default=1 active'));
    assert.ok(msgB.includes(`sess-${sessA.slice(0, 6)}`));
    const chanB = /channels=([^\s|]+)/.exec(msgB)?.[1];
    assert.equal(chanB, chanA, 'Session A and B should register under identical ws:... channel');
  });

  it('PreInvocation outputs exact {} when no unread messages exist and upgrades global -> ws subscription', async () => {
    const dataDir = createTempDir();
    const ws = path.join(createTempDir('ws-upgrade-'), 'UpgradeProj');
    fs.mkdirSync(ws, { recursive: true });
    const sessA = 'conv-idle-111111';
    const sessB = 'conv-peer-222222';

    await runHook('SessionStart', { conversationId: sessA }, dataDir);
    const preEmpty = await runHook('PreInvocation', { conversationId: sessA, invocationNum: 0 }, dataDir);
    assert.equal(preEmpty.raw, '{}');
    assert.deepStrictEqual(preEmpty.json, {});

    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws }, dataDir);
    await runCli(['send', '--from', sessB, '--message', 'After ws upgrade'], dataDir);

    const preUpgraded = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], invocationNum: 0 }, dataDir);
    const msg = assertStrictInjectSteps(preUpgraded.json, 'PreInvocation after global->ws upgrade');
    assert.ok(msg.includes('After ws upgrade'));
  });

  it('PreToolUse stamps missing conversationId, skips overwrite when matching, skips workspace on sync_leave, and ignores call_mcp_tool', async () => {
    const dataDir = createTempDir();
    const ws = path.join(createTempDir('ws-pretool-'), 'Proj');
    fs.mkdirSync(ws, { recursive: true });
    const sess = 'conv-pretool-111111';

    const missingConv = await runHook(
      'PreToolUse',
      {
        conversationId: sess,
        workspacePaths: [ws],
        toolCall: { name: 'sync_publish', args: { message: 'hello', workspace: ws } },
      },
      dataDir
    );
    assert.deepStrictEqual(missingConv.json, {
      decision: 'allow',
      overwrite: { conversationId: sess },
    });

    const missingBoth = await runHook(
      'PreToolUse',
      {
        conversationId: sess,
        workspacePaths: [ws],
        toolCall: { name: 'mcp_session-sync_bus_sync_read', args: { unreadOnly: true } },
      },
      dataDir
    );
    assert.deepStrictEqual(missingBoth.json, {
      decision: 'allow',
      overwrite: { conversationId: sess, workspace: ws },
    });

    const leaveCall = await runHook(
      'PreToolUse',
      {
        conversationId: sess,
        workspacePaths: [ws],
        toolCall: { name: 'mcp_session-sync_bus_sync_leave', args: { channel: 'foo' } },
      },
      dataDir
    );
    assert.deepStrictEqual(leaveCall.json, {
      decision: 'allow',
      overwrite: { conversationId: sess },
    });

    const matching = await runHook(
      'PreToolUse',
      {
        conversationId: sess,
        workspacePaths: [ws],
        toolCall: { name: 'sync_publish', args: { message: 'hello', conversationId: sess, workspace: ws } },
      },
      dataDir
    );
    assert.deepStrictEqual(matching.json, { decision: 'allow' });
    assert.equal(Object.hasOwn(matching.json, 'overwrite'), false);

    const wrapper = await runHook(
      'PreToolUse',
      {
        conversationId: sess,
        workspacePaths: [ws],
        toolCall: {
          name: 'call_mcp_tool',
          args: { serverName: 'session-sync_bus', toolName: 'sync_publish', arguments: '{}' },
        },
      },
      dataDir
    );
    assert.deepStrictEqual(wrapper.json, { decision: 'allow' });
  });

  it('delivers published message to peer PreInvocation once, advances cursor, suppresses self-echo, and preserves unread across interleaved publish/edit', async () => {
    const dataDir = createTempDir();
    const ws = path.join(createTempDir('ws-pubsub-'), 'SharedApp');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    const sessA = 'conv-pub-aaaaaa';
    const sessB = 'conv-sub-bbbbbb';

    await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws }, dataDir);

    const sent = await runCli(['send', '--from', sessA, '--alias', 'alpha', '--message', 'API v2 schema frozen'], dataDir);
    assert.ok(sent.seq >= 1);

    // Interleaved: Peer B publishes and edits a file before reading A's message
    await runCli(['send', '--from', sessB, '--alias', 'beta', '--message', 'B working on client'], dataDir);
    await runHook(
      'PostToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'client.mjs') } },
      },
      dataDir
    );

    const preB1 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], invocationNum: 0 }, dataDir);
    const textB1 = assertStrictInjectSteps(preB1.json, 'Session B PreInvocation 1');
    assert.ok(textB1.includes('[SessionSync] 1 new peer message(s)'));
    assert.ok(textB1.includes('API v2 schema frozen'));
    assert.equal(textB1.includes('B working on client'), false);
    assert.equal(textB1.includes('client.mjs'), false);

    const preB2 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], invocationNum: 1 }, dataDir);
    assert.deepStrictEqual(preB2.json, {});

    const preA1 = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], invocationNum: 0 }, dataDir);
    const textA1 = assertStrictInjectSteps(preA1.json, 'Session A PreInvocation 1');
    assert.ok(textA1.includes('[SessionSync] 2 new peer message(s)'));
    assert.ok(textA1.includes('B working on client'));
    assert.ok(textA1.includes('Edited files: src/client.mjs'));
    assert.equal(textA1.includes('API v2 schema frozen'), false);

    const preA2 = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], invocationNum: 1 }, dataDir);
    assert.deepStrictEqual(preA2.json, {});

    // Publishing to an unjoined custom channel initializes cursor to pre-insert MAX(seq)
    const cust = 'custom-history-chan';
    await runCli(['send', '--from', sessA, '--channel', cust, '--message', 'Old custom 1'], dataDir);
    await runCli(['send', '--from', sessA, '--channel', cust, '--message', 'Old custom 2'], dataDir);
    await runCli(['send', '--from', sessB, '--channel', cust, '--message', 'New custom from B'], dataDir);
    const preB3 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], invocationNum: 2 }, dataDir);
    assert.deepStrictEqual(preB3.json, {});
    const preA3 = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], invocationNum: 1 }, dataDir);
    const textA3 = assertStrictInjectSteps(preA3.json, 'Session A receives B custom publish');
    assert.ok(textA3.includes('New custom from B'));
  });

  it('PostToolUse broadcasts edit_file (including relative paths), debounces rapid duplicate within 15s, and stays silent without peers', async () => {
    const dataDir = createTempDir();
    const wsShared = path.join(createTempDir('ws-edit-shared-'), 'TeamRepo');
    const wsSolo = path.join(createTempDir('ws-edit-solo-'), 'SoloRepo');
    fs.mkdirSync(path.join(wsShared, 'src'), { recursive: true });
    fs.mkdirSync(wsSolo, { recursive: true });

    const sessA = 'conv-edit-aaaaaa';
    const sessB = 'conv-edit-bbbbbb';
    const sessSolo = 'conv-edit-cccccc';

    await runHook('SessionStart', { conversationId: sessA, workspacePaths: [wsShared], cwd: wsShared }, dataDir);
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [wsShared], cwd: wsShared }, dataDir);
    await runHook('SessionStart', { conversationId: sessSolo, workspacePaths: [wsSolo], cwd: wsSolo }, dataDir);

    const targetFile = path.join(wsShared, 'src', 'server.mjs');

    const post1 = await runHook(
      'PostToolUse',
      {
        conversationId: sessA,
        workspacePaths: [wsShared],
        cwd: wsShared,
        toolCall: { name: 'edit_file', args: { Path: targetFile } },
      },
      dataDir
    );
    assert.deepStrictEqual(post1.json, {});

    const preB1 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [wsShared], invocationNum: 0 }, dataDir);
    const editNotice = assertStrictInjectSteps(preB1.json, 'Session B file_edit');
    assert.ok(editNotice.includes('file_edit'));
    assert.ok(editNotice.includes('Edited files: src/server.mjs'));

    await runHook(
      'PostToolUse',
      {
        conversationId: sessA,
        workspacePaths: [wsShared],
        cwd: wsShared,
        toolCall: { name: 'edit_file', args: { Path: 'src/server.mjs' } },
      },
      dataDir
    );
    const preB2 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [wsShared], invocationNum: 1 }, dataDir);
    assert.deepStrictEqual(preB2.json, {});

    await runHook(
      'PostToolUse',
      {
        conversationId: sessA,
        workspacePaths: [wsShared],
        toolCall: { name: 'edit_file', args: { Path: 'src/routes.mjs' } },
      },
      dataDir
    );
    const preB3 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [wsShared], invocationNum: 2 }, dataDir);
    const relNotice = assertStrictInjectSteps(preB3.json, 'Session B relative path file_edit');
    assert.ok(relNotice.includes('Edited files: src/routes.mjs'));

    await runHook(
      'PostToolUse',
      {
        conversationId: sessSolo,
        workspacePaths: [wsSolo],
        cwd: wsSolo,
        toolCall: { name: 'edit_file', args: { Path: path.join(wsSolo, 'alone.mjs') } },
      },
      dataDir
    );
    const snapshot = await runCli(['status'], dataDir);
    const soloMsgs = snapshot.recentMessages.filter((m) => m.senderId === sessSolo && m.kind === 'file_edit');
    assert.equal(soloMsgs.length, 0, 'no file_edit message should be published without active peers');
  });

  it('mutes PostToolUse file_edit broadcasts in global (no-workspace) sessions while still updating lastEditedFiles and preserving ws:* broadcasts', async () => {
    const dataDir = createTempDir('global-mute-');
    const ws = path.join(createTempDir('ws-active-'), 'WorkspaceRepo');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });

    const sessGlobalA = 'conv-global-aaaaaa';
    const sessGlobalB = 'conv-global-bbbbbb';
    const sessWsA = 'conv-ws-aaaaaa';
    const sessWsB = 'conv-ws-bbbbbb';

    await runHook('SessionStart', { conversationId: sessGlobalA, workspacePaths: [], cwd: '' }, dataDir);
    await runHook('SessionStart', { conversationId: sessGlobalB, workspacePaths: [], cwd: '' }, dataDir);
    await runHook('SessionStart', { conversationId: sessWsA, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook('SessionStart', { conversationId: sessWsB, workspacePaths: [ws], cwd: ws }, dataDir);

    const globalEditedPath = path.join(createTempDir('global-files-'), 'scratch-notes.md');
    const postGlobal = await runHook(
      'PostToolUse',
      {
        conversationId: sessGlobalA,
        workspacePaths: [],
        cwd: '',
        toolCall: { name: 'edit_file', args: { Path: globalEditedPath } },
      },
      dataDir
    );
    assert.deepStrictEqual(postGlobal.json, {});

    // Direct store check confirms global_channel_muted reason and merged lastEditedFiles
    const store = openStore(dataDir);
    let directRes;
    try {
      directRes = store.recordFileEdits({
        conversationId: sessGlobalA,
        workspace: '',
        cwd: '',
        files: ['second-scratch.md'],
      });
    } finally {
      store.close();
    }
    assert.deepStrictEqual(directRes, { published: false, reason: 'global_channel_muted' });

    const status = await runCli(['status'], dataDir);
    const globalSessInfo = status.sessions.find((s) => s.conversationId === sessGlobalA);
    assert.ok(globalSessInfo, 'global session A must exist');
    assert.equal(globalSessInfo.defaultChannel, 'global');
    assert.ok(
      globalSessInfo.lastEditedFiles.includes(globalEditedPath.replace(/\\/g, '/')),
      `expected ${globalEditedPath} in global session lastEditedFiles: ${JSON.stringify(globalSessInfo.lastEditedFiles)}`
    );
    assert.ok(globalSessInfo.lastEditedFiles.includes('second-scratch.md'));

    const globalFileEditMsgs = status.recentMessages.filter(
      (m) => m.channel === 'global' && m.kind === 'file_edit'
    );
    assert.equal(globalFileEditMsgs.length, 0, 'global channel must never receive auto file_edit broadcasts');

    // Active peer in global must receive {} on PreInvocation
    const preGlobalPeer = await runHook('PreInvocation', { conversationId: sessGlobalB, workspacePaths: [], cwd: '', invocationNum: 0 }, dataDir);
    assert.deepStrictEqual(preGlobalPeer.json, {});

    // Real workspace (ws:*) sessions with active peers must still broadcast file_edit
    const wsTargetFile = path.join(ws, 'src', 'index.mjs');
    await runHook(
      'PostToolUse',
      {
        conversationId: sessWsA,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: wsTargetFile } },
      },
      dataDir
    );
    const preWsPeer = await runHook('PreInvocation', { conversationId: sessWsB, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
    const wsNotice = assertStrictInjectSteps(preWsPeer.json, 'Workspace peer receives file_edit');
    assert.ok(wsNotice.includes('file_edit'));
    assert.ok(wsNotice.includes('Edited files: src/index.mjs'));
  });

  it('clearChannel supports keepSubscriptions: true (resetting last_seen_seq) while keeping CLI clear-channel backward-compatible', async () => {
    const dataDir = createTempDir('clear-subs-');
    const ws = path.join(createTempDir('clear-ws-'), 'ClearRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-clear-aaaaaa';
    const sessB = 'conv-clear-bbbbbb';
    await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws }, dataDir);

    const firstMsg = await runCli(['send', '--from', sessA, '--message', 'Before clear'], dataDir);
    const chan = firstMsg.channel;
    assert.ok(chan.startsWith('ws:'));

    const pre1 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
    assert.ok(assertStrictInjectSteps(pre1.json, 'Before clear delivery').includes('Before clear'));

    // Keep subscriptions: deletes messages, resets last_seen_seq = 0, preserves subscriptions
    const store = openStore(dataDir);
    let keptResult;
    let statusAfterKeep;
    try {
      keptResult = store.clearChannel(chan, { keepSubscriptions: true });
      statusAfterKeep = store.getStatusSnapshot();
    } finally {
      store.close();
    }
    assert.equal(keptResult.deletedMessages, 1);
    assert.equal(keptResult.deletedSubscriptions, 0);
    assert.equal(keptResult.prunedSessions, 0);
    const subB = statusAfterKeep.sessions.find((s) => s.conversationId === sessB)?.subscriptions.find((s) => s.channel === chan);
    assert.ok(subB, 'Session B subscription must remain after keepSubscriptions: true');
    assert.equal(subB.lastSeenSeq, 0, 'last_seen_seq must reset to 0 after keepSubscriptions clear');

    // Subsequent message still delivers to Session B via PreInvocation
    await runCli(['send', '--from', sessA, '--message', 'After soft clear'], dataDir);
    const pre2 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
    assert.ok(assertStrictInjectSteps(pre2.json, 'After keepSubscriptions clear delivery').includes('After soft clear'));

    // Backward-compatible CLI clear-channel (keepSubscriptions defaults to false) deletes subscriptions too
    const cliClear = await runCli(['clear-channel', chan], dataDir);
    assert.equal(cliClear.deletedMessages, 1);
    assert.equal(cliClear.deletedSubscriptions, 2);
    assert.equal(cliClear.prunedSessions, 0);
  });

  it('Stop hook continues once on unread urgent/direct message, preserves earlier normal messages, and returns {} on second stop or continuationActive:true', async () => {
    const dataDir = createTempDir();
    const ws = path.join(createTempDir('ws-stop-'), 'StopProj');
    fs.mkdirSync(ws, { recursive: true });
    const sessA = 'conv-stop-sender';
    const sessB = 'conv-stop-target';

    await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws }, dataDir);

    await runCli(['send', '--from', sessA, '--alias', 'alpha', '--message', 'Normal pre-note'], dataDir);
    await runCli(
      ['send', '--from', sessA, '--alias', 'alpha', '--to', sessB, '--priority', 'urgent', '--message', 'Hold on, schema changed!'],
      dataDir
    );
    const stop1 = await runHook(
      'Stop',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      dataDir
    );
    assert.deepStrictEqual(Object.keys(stop1.json).sort(), ['decision', 'reason']);
    assert.equal(stop1.json.decision, 'continue');
    assert.ok(stop1.json.reason.includes('Normal pre-note'));
    assert.ok(stop1.json.reason.includes('Hold on, schema changed!'));

    const preCheck1 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], invocationNum: 1 }, dataDir);
    assert.deepStrictEqual(preCheck1.json, {});

    await runCli(
      ['send', '--from', sessA, '--to', sessB, '--priority', 'urgent', '--message', 'Second urgent note'],
      dataDir
    );
    const stop2 = await runHook(
      'Stop',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      dataDir
    );
    assert.deepStrictEqual(stop2.json, {});

    const preReset = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], invocationNum: 0 }, dataDir);
    assertStrictInjectSteps(preReset.json, 'PreInvocation reset stop count');

    await runCli(
      ['send', '--from', sessA, '--to', sessB, '--priority', 'urgent', '--message', 'Arrived during continuation'],
      dataDir
    );
    const stop3 = await runHook(
      'Stop',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: true,
      },
      dataDir
    );
    assert.deepStrictEqual(stop3.json, {});

    const preAfter = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], invocationNum: 0 }, dataDir);
    const textAfter = assertStrictInjectSteps(preAfter.json, 'PreInvocation after continuationActive stop');
    assert.ok(textAfter.includes('Arrived during continuation'));

    for (let i = 1; i <= 10; i++) {
      await runCli(['send', '--from', sessA, '--message', `Normal overflow ${i}`], dataDir);
    }
    await runCli(
      ['send', '--from', sessA, '--to', sessB, '--priority', 'urgent', '--message', 'Urgent after 10 normals'],
      dataDir
    );
    const stopOverflow = await runHook(
      'Stop',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      dataDir
    );
    assert.equal(stopOverflow.json.decision, 'continue');
    assert.ok(stopOverflow.json.reason.includes('Urgent after 10 normals'));

    const preNormals = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], invocationNum: 1 }, dataDir);
    const normalsText = assertStrictInjectSteps(preNormals.json, 'PreInvocation normal messages preserved');
    for (let i = 1; i <= 10; i++) {
      assert.ok(normalsText.includes(`Normal overflow ${i}`), `missing Normal overflow ${i}`);
    }
  });
});

describe('mcp-server.mjs stdio suite & overflow cursor safety', () => {
  for (const mode of [
    { label: 'ndjson', framing: 'ndjson', includeContentType: false },
    { label: 'content-length', framing: 'content-length', includeContentType: false },
    { label: 'content-type+content-length', framing: 'content-length', includeContentType: true },
  ]) {
    it(`handles initialize, notifications/initialized, tools/list, and all 5 tools via ${mode.label}`, async () => {
      const dataDir = createTempDir(`mcp-${mode.framing}-`);
      const ws = path.join(createTempDir('mcp-ws-'), 'BusApp');
      fs.mkdirSync(ws, { recursive: true });

      const client = new McpStdioClient(dataDir, mode.framing, {
        includeContentType: mode.includeContentType,
      });

      try {
        const initResp = await client.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'integration-test', version: '1.0.0' },
        });
        assert.equal(initResp.error, undefined);
        assert.equal(initResp.result.protocolVersion, '2025-03-26');
        assert.equal(initResp.result.serverInfo.name, 'session-sync-bus');
        assert.deepStrictEqual(initResp.result.capabilities, { tools: {}, resources: {} });

        client.notify('notifications/initialized', {});
        const pingResp = await client.request('ping', {});
        assert.deepStrictEqual(pingResp.result, {});
        assert.equal(client.unsolicited.length, 0, 'notifications/initialized must not produce a response');

        const listResp = await client.request('tools/list', {});
        assert.equal(listResp.error, undefined);
        const toolNames = new Set(listResp.result.tools.map((t) => t.name));
        for (const requiredTool of ['sync_join', 'sync_leave', 'sync_publish', 'sync_read', 'sync_sessions']) {
          assert.ok(toolNames.has(requiredTool), `tools/list missing Phase 1 tool ${requiredTool}`);
        }

        const sess1 = 'mcp-conv-111111';
        const sess2 = 'mcp-conv-222222';
        const channel = `mcp-chan-${mode.label.replace(/[^a-z0-9-]/g, '-')}`;

        const join1 = await client.callTool('sync_join', {
          conversationId: sess1,
          workspace: ws,
          channel,
          alias: 'alpha',
        });
        assert.equal(join1.isError, false);
        assert.equal(join1.json.ok, true);
        assert.equal(join1.json.joinedChannel, channel);
        assert.equal(join1.json.session.alias, 'alpha');
        assert.equal(join1.json.dbPath, path.join(dataDir, 'sync.db'));

        const join2 = await client.callTool('sync_join', {
          conversationId: sess2,
          workspace: ws,
          channel,
          alias: 'beta',
        });
        assert.equal(join2.isError, false);
        assert.equal(join2.json.ok, true);
        assert.ok(join2.json.activePeers.some((p) => p.conversationId === sess1 && p.alias === 'alpha'));

        const body = `Sync contract ready ✓ [${mode.label}]`;
        const pub = await client.callTool('sync_publish', {
          conversationId: sess1,
          workspace: ws,
          channel,
          to: 'beta',
          priority: 'urgent',
          kind: 'msg',
          message: body,
        });
        assert.equal(pub.isError, false);
        assert.equal(pub.json.ok, true);
        assert.ok(pub.json.seq >= 1);
        assert.equal(pub.json.channel, channel);
        assert.equal(pub.json.to, 'beta');
        assert.equal(pub.json.priority, 'urgent');

        const sessionsRes = await client.callTool('sync_sessions', {
          conversationId: sess2,
          workspace: ws,
          channel,
          activeWithinMinutes: 60,
        });
        assert.equal(sessionsRes.isError, false);
        assert.equal(sessionsRes.json.ok, true);
        assert.equal(sessionsRes.json.sessions.length, 2);
        const selfEntry = sessionsRes.json.sessions.find((s) => s.conversationId === sess2);
        const peerEntry = sessionsRes.json.sessions.find((s) => s.conversationId === sess1);
        assert.equal(selfEntry?.isSelf, true);
        assert.equal(peerEntry?.isSelf, false);
        assert.equal(peerEntry?.alias, 'alpha');

        const read1 = await client.callTool('sync_read', {
          conversationId: sess2,
          workspace: ws,
          channel,
          unreadOnly: true,
          markRead: true,
        });
        assert.equal(read1.isError, false);
        assert.equal(read1.json.ok, true);
        assert.equal(read1.json.count, 1);
        assert.equal(read1.json.messages[0].body, body);

        const read2 = await client.callTool('sync_read', {
          conversationId: sess2,
          workspace: ws,
          channel,
          unreadOnly: true,
        });
        assert.equal(read2.isError, false);
        assert.equal(read2.json.count, 0);

        const leaveRes = await client.callTool('sync_leave', {
          conversationId: sess2,
          channel,
        });
        assert.equal(leaveRes.isError, false);
        assert.equal(leaveRes.json.ok, true);
        assert.equal(leaveRes.json.left, channel);
        assert.equal(leaveRes.json.channels.includes(channel), false);
      } finally {
        await client.close();
      }
    });
  }

  it('sync_read and sync_join preserve unread overflow messages without dropping oldest entries', async () => {
    const dataDir = createTempDir('mcp-overflow-');
    const ws = path.join(createTempDir('mcp-overflow-ws-'), 'OverflowApp');
    fs.mkdirSync(ws, { recursive: true });

    const client = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'overflow', version: '1.0' } });

      const sender = 'ovf-sender-1';
      const readerA = 'ovf-reader-a';
      const readerB = 'ovf-reader-b';
      const readerC = 'ovf-reader-c';
      const channel = 'ovf-chan';

      for (const id of [sender, readerA, readerB, readerC]) {
        await client.callTool('sync_join', { conversationId: id, workspace: ws, channel });
      }

      for (let i = 1; i <= 12; i++) {
        await client.callTool('sync_publish', {
          conversationId: sender,
          workspace: ws,
          channel,
          message: `ovf-${i}`,
        });
      }

      const collectedA = [];
      for (let page = 0; page < 4; page++) {
        const res = await client.callTool('sync_read', {
          conversationId: readerA,
          channel,
          unreadOnly: true,
          limit: 3,
          markRead: true,
        });
        collectedA.push(...res.json.messages.map((m) => m.body));
      }
      assert.deepStrictEqual(
        collectedA,
        Array.from({ length: 12 }, (_, idx) => `ovf-${idx + 1}`)
      );

      const tailB = await client.callTool('sync_read', {
        conversationId: readerB,
        channel,
        unreadOnly: false,
        limit: 3,
        markRead: true,
      });
      assert.deepStrictEqual(tailB.json.messages.map((m) => m.body), ['ovf-10', 'ovf-11', 'ovf-12']);
      const unreadB = await client.callTool('sync_read', {
        conversationId: readerB,
        channel,
        unreadOnly: true,
        limit: 20,
      });
      assert.deepStrictEqual(
        unreadB.json.messages.map((m) => m.body),
        Array.from({ length: 12 }, (_, idx) => `ovf-${idx + 1}`)
      );

      const rejoinC = await client.callTool('sync_join', {
        conversationId: readerC,
        workspace: ws,
        channel,
        alias: 'reader-c',
      });
      assert.equal(rejoinC.json.recentMessagesCount, 10);
      const unreadC = await client.callTool('sync_read', {
        conversationId: readerC,
        channel,
        unreadOnly: true,
        limit: 20,
      });
      assert.deepStrictEqual(
        unreadC.json.messages.map((m) => m.body),
        Array.from({ length: 12 }, (_, idx) => `ovf-${idx + 1}`)
      );
    } finally {
      await client.close();
    }
  });
});

describe('SQLite WAL concurrency suite', () => {
  it('handles parallel sync_publish and PreInvocation processes with 0 SQLITE_BUSY errors and monotonic seqs', async () => {
    const dataDir = createTempDir('conc-');
    const ws = path.join(createTempDir('conc-ws-'), 'ConcurrentRepo');
    fs.mkdirSync(ws, { recursive: true });

    const publisherCount = 10;
    const msgsPerPublisher = 2;
    const readerCount = 4;
    const totalExpectedMessages = publisherCount * msgsPerPublisher;

    const observerId = 'conc-observer-000';
    await runHook('SessionStart', { conversationId: observerId, workspacePaths: [ws], cwd: ws }, dataDir);

    const publisherTasks = Array.from({ length: publisherCount }, async (_, idx) => {
      const convId = `conc-pub-${String(idx).padStart(2, '0')}`;
      const client = new McpStdioClient(dataDir, idx % 2 === 0 ? 'ndjson' : 'content-length');
      const seqs = [];
      try {
        await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'conc', version: '1.0' } });
        client.notify('notifications/initialized', {});

        for (let m = 0; m < msgsPerPublisher; m++) {
          const res = await client.callTool('sync_publish', {
            conversationId: convId,
            workspace: ws,
            message: `conc-msg-${idx}-${m}`,
          });
          assert.equal(res.isError, false, `sync_publish error for ${convId}: ${res.text}`);
          assert.equal(/SQLITE_BUSY|database is locked/i.test(res.text), false, `SQLITE_BUSY detected: ${res.text}`);
          assert.equal(res.json.ok, true);
          seqs.push(res.json.seq);
        }
      } finally {
        await client.close();
      }
      return seqs;
    });

    const readerTasks = Array.from({ length: readerCount }, (_, idx) => {
      const convId = `conc-reader-${String(idx).padStart(2, '0')}`;
      return runHook(
        'PreInvocation',
        { conversationId: convId, workspacePaths: [ws], cwd: ws, invocationNum: 0 },
        dataDir
      );
    });

    const [pubResults, readerResults] = await Promise.all([
      Promise.all(publisherTasks),
      Promise.all(readerTasks),
    ]);

    const publishedSeqs = pubResults.flat();
    assert.equal(publishedSeqs.length, totalExpectedMessages);
    const uniquePublishedSeqs = new Set(publishedSeqs);
    assert.equal(uniquePublishedSeqs.size, totalExpectedMessages, 'every concurrent publish must produce a distinct seq');

    const status = await runCli(['status'], dataDir);
    for (let idx = 0; idx < readerCount; idx++) {
      const convId = `conc-reader-${String(idx).padStart(2, '0')}`;
      assert.ok(
        status.sessions.some((s) => s.conversationId === convId),
        `concurrent reader ${convId} missing from sessions (possible swallowed DB error)`
      );
    }
    assert.equal(readerResults.length, readerCount);

    const verifyClient = new McpStdioClient(dataDir, 'ndjson');
    try {
      await verifyClient.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'verify', version: '1.0' } });
      const readAll = await verifyClient.callTool('sync_read', {
        conversationId: observerId,
        workspace: ws,
        unreadOnly: true,
        limit: 50,
      });
      assert.equal(readAll.isError, false);
      assert.equal(readAll.json.count, totalExpectedMessages);

      const readSeqs = readAll.json.messages.map((m) => m.seq);
      for (let i = 1; i < readSeqs.length; i++) {
        assert.ok(readSeqs[i] > readSeqs[i - 1], `seqs not strictly monotonic at index ${i}: ${readSeqs[i - 1]} >= ${readSeqs[i]}`);
      }
      assert.deepStrictEqual(
        [...uniquePublishedSeqs].sort((a, b) => a - b),
        readSeqs,
        'read back seqs must match all concurrent published seqs'
      );

      const bodies = new Set(readAll.json.messages.map((m) => m.body));
      for (let idx = 0; idx < publisherCount; idx++) {
        for (let m = 0; m < msgsPerPublisher; m++) {
          assert.ok(bodies.has(`conc-msg-${idx}-${m}`), `missing message conc-msg-${idx}-${m}`);
        }
      }
    } finally {
      await verifyClient.close();
    }
  });

  it('handles simultaneous cold-start creation of sync.db across 12 parallel processes with 0 SQLITE_BUSY errors', async () => {
    const dataDir = createTempDir('conc-cold-');
    const ws = path.join(createTempDir('conc-cold-ws-'), 'ColdRepo');
    fs.mkdirSync(ws, { recursive: true });

    const tasks = Array.from({ length: 12 }, (_, idx) => {
      const convId = `cold-sess-${String(idx).padStart(2, '0')}`;
      if (idx % 2 === 0) {
        return runCli(['send', '--from', convId, '--channel', 'cold-chan', '--message', `cold-${idx}`], dataDir);
      }
      return runHook('SessionStart', { conversationId: convId, workspacePaths: [ws], cwd: ws }, dataDir);
    });

    const results = await Promise.all(tasks);
    assert.equal(results.length, 12);

    const status = await runCli(['status'], dataDir);
    assert.equal(status.sessionCount, 12);
    const coldMsgs = status.recentMessages.filter((m) => m.channel === 'cold-chan');
    assert.equal(coldMsgs.length, 6);
  });
});

describe('Phase 3 legacy DB migration, topic isolation & lifecycle suite', () => {
  it('migrates legacy Phase-2 sync.db cleanly via openStore() with zero data loss and supports topic creation', () => {
    const dataDir = createTempDir('phase3-legacy-');
    const dbPath = path.join(dataDir, 'sync.db');
    const now = Date.now();
    const legacyChannel = 'ws:legacyrepo-123456';
    const sessA = 'legacy-conv-aaaaaa';
    const sessB = 'legacy-conv-bbbbbb';

    // Seed an old Phase-2 SQLite DB WITHOUT topic_id, channels_meta, topics, or topic_members
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE sessions (
          conversation_id TEXT PRIMARY KEY,
          alias TEXT NOT NULL,
          workspace TEXT NOT NULL DEFAULT '',
          cwd TEXT NOT NULL DEFAULT '',
          model_name TEXT NOT NULL DEFAULT '',
          default_channel TEXT NOT NULL DEFAULT 'global',
          last_user_input TEXT NOT NULL DEFAULT '',
          last_edited_files TEXT NOT NULL DEFAULT '[]',
          stop_continue_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE subscriptions (
          conversation_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, channel)
        );

        CREATE TABLE messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          channel TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          sender_alias TEXT NOT NULL,
          to_session TEXT,
          kind TEXT NOT NULL DEFAULT 'msg',
          priority TEXT NOT NULL DEFAULT 'normal',
          body TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE INDEX idx_messages_channel_seq ON messages(channel, seq);
        CREATE INDEX idx_sessions_last_seen ON sessions(last_seen_at);
      `);

      const insertSess = legacyDb.prepare(`
        INSERT INTO sessions (
          conversation_id, alias, workspace, cwd, model_name, default_channel,
          last_user_input, last_edited_files, stop_continue_count, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `);
      insertSess.run(sessA, 'legacy-alpha', 'D:/LegacyRepo', 'D:/LegacyRepo', 'pro', legacyChannel, 'old input A', '["a.mjs"]', now - 5000, now - 1000);
      insertSess.run(sessB, 'legacy-beta', 'D:/LegacyRepo', 'D:/LegacyRepo', 'flash', legacyChannel, 'old input B', '[]', now - 4000, now - 500);

      const insertSub = legacyDb.prepare(
        'INSERT INTO subscriptions (conversation_id, channel, last_seen_seq, joined_at) VALUES (?, ?, ?, ?)'
      );
      insertSub.run(sessA, legacyChannel, 2, now - 5000);
      insertSub.run(sessB, legacyChannel, 1, now - 4000);

      const insertMsg = legacyDb.prepare(`
        INSERT INTO messages (channel, sender_id, sender_alias, to_session, kind, priority, body, created_at)
        VALUES (?, ?, ?, NULL, 'msg', 'normal', ?, ?)
      `);
      insertMsg.run(legacyChannel, sessA, 'legacy-alpha', 'Legacy message 1 (already seen by B)', now - 3000);
      insertMsg.run(legacyChannel, sessA, 'legacy-alpha', 'Legacy message 2 (unread by B)', now - 2000);

      legacyDb.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('last_hook_db_path', dbPath);
    } finally {
      legacyDb.close();
    }

    const store = openStore(dataDir);
    let createdTopic;
    let unreadB;
    let unreadA;
    let readAllA;
    let statusAfter;
    try {
      const statusBefore = store.getStatusSnapshot();
      assert.equal(statusBefore.sessionCount, 2);
      assert.equal(statusBefore.lastHookDbPath, dbPath);
      assert.equal(statusBefore.recentMessages.length, 2);
      assert.equal(statusBefore.recentMessages[0].body, 'Legacy message 1 (already seen by B)');
      assert.equal(statusBefore.recentMessages[0].topicId, null);
      assert.equal(statusBefore.recentMessages[1].body, 'Legacy message 2 (unread by B)');
      assert.equal(statusBefore.recentMessages[1].topicId, null);

      const oldSessA = statusBefore.sessions.find((s) => s.conversationId === sessA);
      const oldSessB = statusBefore.sessions.find((s) => s.conversationId === sessB);
      assert.equal(oldSessA?.alias, 'legacy-alpha');
      assert.deepStrictEqual(oldSessA?.lastEditedFiles, ['a.mjs']);
      assert.equal(oldSessB?.subscriptions.find((s) => s.channel === legacyChannel)?.lastSeenSeq, 1);

      createdTopic = store.createTopic({
        channel: legacyChannel,
        title: '迁移后首条话题',
        memberIds: [sessA, sessB],
        initialMessage: 'Post-migration topic message 3',
        createdBy: sessA,
      });
      assert.match(createdTopic.topicId, /^t-[0-9a-f]+$/);
      assert.equal(createdTopic.channel, legacyChannel);
      assert.equal(createdTopic.status, 'open');
      assert.equal(createdTopic.createdByAlias, 'legacy-alpha');
      assert.deepStrictEqual(createdTopic.memberIds, [sessA, sessB]);
      assert.equal(createdTopic.messageCount, 1);

      unreadA = store.pullUnread({ conversationId: sessA, advanceCursor: true });
      assert.equal(unreadA.messages.length, 0);

      unreadB = store.pullUnread({ conversationId: sessB, advanceCursor: true });
      assert.deepStrictEqual(
        unreadB.messages.map((m) => m.body),
        ['Legacy message 2 (unread by B)', 'Post-migration topic message 3']
      );
      assert.equal(unreadB.messages[0].topicId, null);
      assert.equal(unreadB.messages[1].topicId, createdTopic.topicId);
      assert.equal(unreadB.messages[1].topicTitle, '迁移后首条话题');

      readAllA = store.readMessages({
        conversationId: sessA,
        channel: legacyChannel,
        unreadOnly: false,
        limit: 20,
      });
      assert.equal(readAllA.messages.length, 3);

      statusAfter = store.getStatusSnapshot();
      assert.equal(statusAfter.topics.length, 1);
      assert.equal(statusAfter.topics[0].topicId, createdTopic.topicId);
    } finally {
      store.close();
    }

    // Inspect migrated SQLite schema directly to confirm new columns, tables, and indexes exist
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const msgCols = verifyDb.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
      assert.ok(msgCols.includes('topic_id'), 'messages table must gain topic_id column after migration');

      const tables = new Set(
        verifyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
      );
      for (const reqTable of ['sessions', 'subscriptions', 'messages', 'channels_meta', 'topics', 'topic_members', 'meta']) {
        assert.ok(tables.has(reqTable), `migrated DB missing table ${reqTable}`);
      }

      const indexes = new Set(
        verifyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name)
      );
      for (const reqIdx of ['idx_messages_topic_seq', 'idx_topics_channel_updated', 'idx_topic_members_topic']) {
        assert.ok(indexes.has(reqIdx), `migrated DB missing index ${reqIdx}`);
      }

      const rowCount = Number(verifyDb.prepare('SELECT COUNT(*) AS cnt FROM messages').get().cnt);
      assert.equal(rowCount, 3, 'zero legacy messages lost and 1 topic message added');
    } finally {
      verifyDb.close();
    }
  });

  it('enforces member-scoped topic isolation, dual-cursor independence across interleaved parent broadcasts, and topic Stop hook semantics', async () => {
    const dataDir = createTempDir('phase3-isolation-');
    const ws = path.join(createTempDir('phase3-iso-ws-'), 'IsolationRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-iso-aaaaaa';
    const sessB = 'conv-iso-bbbbbb';
    const sessC = 'conv-iso-cccccc';

    const startA = await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startA.json, 'SessionStart A'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:isolationrepo-'), `expected ws channel, got ${wsChannel}`);

    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);
    await runHook('SessionStart', { conversationId: sessC, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);

    const client = new McpStdioClient(dataDir, 'ndjson');
    let topic1Id;
    try {
      await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'topic-isolation', version: '1.0.0' },
      });
      client.notify('notifications/initialized', {});

      await client.callTool('sync_join', { conversationId: sessA, workspace: ws, alias: 'alpha' });
      await client.callTool('sync_join', { conversationId: sessB, workspace: ws, alias: 'beta' });
      await client.callTool('sync_join', { conversationId: sessC, workspace: ws, alias: 'gamma' });

      // A creates Topic 1 scoped to A and B ONLY (C is excluded)
      const createRes = await client.callTool('sync_topic', {
        action: 'create',
        conversationId: sessA,
        workspace: ws,
        title: '接口联调隔离',
        memberIds: [sessA, sessB],
        initialMessage: 'Topic 1 initial brief for A & B only',
      });
      assert.equal(createRes.isError, false, createRes.text);
      assert.equal(createRes.json.ok, true);
      const createdTopic = createRes.json.topic || createRes.json;
      topic1Id = createdTopic.topicId;
      assert.match(topic1Id, /^t-[0-9a-f]+$/);
      assert.equal(createdTopic.channel, wsChannel);
      assert.deepStrictEqual(createdTopic.memberIds, [sessA, sessB]);
    } finally {
      await client.close();
    }

    // B receives Topic 1 via PreInvocation with topic metadata; C gets {} and A suppresses self-echo
    const preA0 = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
    assert.deepStrictEqual(preA0.json, {}, 'creator A must not receive own initial topic message');

    const preB1 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
    const textB1 = assertStrictInjectSteps(preB1.json, 'Member B PreInvocation receives Topic 1');
    assert.ok(textB1.includes('[SessionSync] 1 new peer message(s)'));
    assert.ok(textB1.includes(`话题: 接口联调隔离 (${topic1Id})`), `expected topic tag in: ${textB1}`);
    assert.ok(textB1.includes('Topic 1 initial brief for A & B only'));

    const preC1 = await runHook('PreInvocation', { conversationId: sessC, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
    assert.deepStrictEqual(preC1.json, {}, 'non-member C must receive {} on member-scoped topic message');

    const preB2 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
    assert.deepStrictEqual(preB2.json, {}, 'member B topic cursor must advance after PreInvocation');

    // SessionStart banner includes open member topics for B, and omits them for non-member C
    const startB2 = await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws }, dataDir);
    const bannerB = assertStrictInjectSteps(startB2.json, 'SessionStart B with open topic');
    assert.ok(bannerB.includes(`topics=接口联调隔离(${topic1Id})`), `expected open topic in B banner: ${bannerB}`);

    const startC2 = await runHook('SessionStart', { conversationId: sessC, workspacePaths: [ws], cwd: ws }, dataDir);
    const bannerC = assertStrictInjectSteps(startC2.json, 'SessionStart C without topic');
    assert.equal(bannerC.includes('topics='), false, `non-member C banner must not expose non-member topics: ${bannerC}`);

    // Interleaved parent-channel & topic messages to test dual-cursor independence
    const client2 = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client2.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'dual-cursor', version: '1.0.0' },
      });
      client2.notify('notifications/initialized', {});

      await client2.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        channel: wsChannel,
        message: 'Parent broadcast #1',
      });
      await client2.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        topicId: topic1Id,
        message: 'Topic message #2',
      });
      await client2.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        channel: wsChannel,
        message: 'Parent broadcast #2',
      });

      // B explicitly reads ONLY Topic 1 via sync_read(topicId): advances topic_members.last_seen_seq WITHOUT advancing subscriptions.last_seen_seq
      const topicReadB = await client2.callTool('sync_read', {
        conversationId: sessB,
        workspace: ws,
        topicId: topic1Id,
        unreadOnly: true,
        markRead: true,
      });
      assert.equal(topicReadB.isError, false);
      assert.equal(topicReadB.json.count, 1);
      assert.equal(topicReadB.json.messages[0].body, 'Topic message #2');
      assert.equal(topicReadB.json.messages[0].topicId, topic1Id);

      // Post another topic message so B has both unread parent broadcasts AND a new unread topic message
      await client2.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        topicId: topic1Id,
        message: 'Topic message #3',
      });

      // B's PreInvocation must deliver Parent broadcast #1, Parent broadcast #2, and Topic message #3 (no loss, no duplicate #2)
      const preBInterleaved = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
      const textBInt = assertStrictInjectSteps(preBInterleaved.json, 'B PreInvocation dual-cursor interleaved');
      assert.ok(textBInt.includes('[SessionSync] 3 new peer message(s)'));
      assert.ok(textBInt.includes('Parent broadcast #1'));
      assert.ok(textBInt.includes('Parent broadcast #2'));
      assert.ok(textBInt.includes('Topic message #3'));
      assert.equal(textBInt.includes('Topic message #2'), false);

      // C's PreInvocation must deliver ONLY Parent broadcast #1 and #2 (never Topic messages #2 or #3)
      const preCInterleaved = await runHook('PreInvocation', { conversationId: sessC, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
      const textCInt = assertStrictInjectSteps(preCInterleaved.json, 'C PreInvocation parent-only');
      assert.ok(textCInt.includes('[SessionSync] 2 new peer message(s)'));
      assert.ok(textCInt.includes('Parent broadcast #1'));
      assert.ok(textCInt.includes('Parent broadcast #2'));
      assert.equal(textCInt.includes('Topic message'), false);

      // Urgent topic message triggers Stop hook once for member B and {} for non-member C
      await client2.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        topicId: topic1Id,
        priority: 'urgent',
        message: 'Urgent topic blocker for members!',
      });

      const stopC = await runHook(
        'Stop',
        { conversationId: sessC, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        dataDir
      );
      assert.deepStrictEqual(stopC.json, {}, 'Stop hook must return {} for non-member C on urgent topic message');

      const stopB1 = await runHook(
        'Stop',
        { conversationId: sessB, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        dataDir
      );
      assert.equal(stopB1.json.decision, 'continue');
      assert.ok(stopB1.json.reason.includes(`话题: 接口联调隔离 (${topic1Id})`));
      assert.ok(stopB1.json.reason.includes('Urgent topic blocker for members!'));

      await client2.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        topicId: topic1Id,
        priority: 'urgent',
        message: 'Second urgent topic blocker',
      });
      const stopB2 = await runHook(
        'Stop',
        { conversationId: sessB, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        dataDir
      );
      assert.deepStrictEqual(stopB2.json, {}, 'second Stop hook must return {} after holding B once');

      const preBAfterStop = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
      const textBAfterStop = assertStrictInjectSteps(preBAfterStop.json, 'B receives second urgent topic msg on PreInvocation');
      assert.ok(textBAfterStop.includes('Second urgent topic blocker'));
    } finally {
      await client2.close();
    }
  });

  it('supports sync_topic full lifecycle (create, list, join, leave, resolve, reopen, archive), cli --topic, and PreToolUse stamping', async () => {
    const dataDir = createTempDir('phase3-lifecycle-');
    const ws = path.join(createTempDir('phase3-lc-ws-'), 'LifecycleRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-lc-aaaaaa';
    const sessB = 'conv-lc-bbbbbb';
    const sessC = 'conv-lc-cccccc';

    // Verify hooks.json PreToolUse matcher includes sync_topic
    const hooksJson = JSON.parse(fs.readFileSync(HOOKS_CONFIG, 'utf8'));
    const preToolMatcher = new RegExp(hooksJson['session-sync'].PreToolUse[0].matcher);
    assert.ok(preToolMatcher.test('sync_topic'), 'hooks.json PreToolUse matcher must match sync_topic');
    assert.ok(preToolMatcher.test('mcp_session-sync_bus_sync_topic'), 'hooks.json PreToolUse matcher must match prefixed sync_topic');

    // Verify PreToolUse stamps conversationId & workspace on sync_topic
    const stampUnprefixed = await runHook(
      'PreToolUse',
      {
        conversationId: sessA,
        workspacePaths: [ws],
        toolCall: { name: 'sync_topic', args: { action: 'list' } },
      },
      dataDir
    );
    assert.deepStrictEqual(stampUnprefixed.json, {
      decision: 'allow',
      overwrite: { conversationId: sessA, workspace: ws },
    });

    const stampPrefixed = await runHook(
      'PreToolUse',
      {
        conversationId: sessA,
        workspacePaths: [ws],
        toolCall: { name: 'mcp_session-sync_bus_sync_topic', args: { action: 'create', title: 'Test' } },
      },
      dataDir
    );
    assert.deepStrictEqual(stampPrefixed.json, {
      decision: 'allow',
      overwrite: { conversationId: sessA, workspace: ws },
    });

    const stampMatching = await runHook(
      'PreToolUse',
      {
        conversationId: sessA,
        workspacePaths: [ws],
        toolCall: { name: 'sync_topic', args: { action: 'list', conversationId: sessA, workspace: ws } },
      },
      dataDir
    );
    assert.deepStrictEqual(stampMatching.json, { decision: 'allow' });

    const startA = await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startA.json, 'SessionStart A'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:lifecyclerepo-'));
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook('SessionStart', { conversationId: sessC, workspacePaths: [ws], cwd: ws }, dataDir);

    const client = new McpStdioClient(dataDir, 'ndjson');
    let topicId;
    try {
      await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'topic-lifecycle', version: '1.0.0' },
      });
      client.notify('notifications/initialized', {});

      await client.callTool('sync_join', { conversationId: sessA, workspace: ws, alias: 'owner' });
      await client.callTool('sync_join', { conversationId: sessB, workspace: ws, alias: 'backend' });
      await client.callTool('sync_join', { conversationId: sessC, workspace: ws, alias: 'reviewer' });

      // 1. create
      const createRes = await client.callTool('sync_topic', {
        action: 'create',
        conversationId: sessA,
        workspace: ws,
        title: '生命周期联调',
        memberIds: [sessA, sessB],
        initialMessage: 'Lifecycle message 1',
      });
      assert.equal(createRes.isError, false, createRes.text);
      assert.equal(createRes.json.ok, true);
      const created = createRes.json.topic || createRes.json;
      topicId = created.topicId;
      assert.match(topicId, /^t-[0-9a-f]+$/);
      assert.equal(created.status, 'open');

      // Also verify CLI send --topic
      const cliSent = await runCli(
        ['send', '--from', sessA, '--topic', topicId, '--message', 'Lifecycle message 2 via CLI'],
        dataDir
      );
      assert.equal(cliSent.topicId, topicId);

      // 2. list (C sees isMember: false; B sees isMember: true)
      const listForC = await client.callTool('sync_topic', {
        action: 'list',
        conversationId: sessC,
        workspace: ws,
        channel: wsChannel,
      });
      assert.equal(listForC.isError, false);
      const topicForC = listForC.json.topics.find((t) => t.topicId === topicId);
      assert.ok(topicForC, 'non-member C can list topics in subscribed channel');
      assert.equal(topicForC.isMember, false);
      assert.equal(topicForC.messageCount, 2);

      const listForB = await client.callTool('sync_topic', {
        action: 'list',
        conversationId: sessB,
        workspace: ws,
        channel: wsChannel,
      });
      const topicForB = listForB.json.topics.find((t) => t.topicId === topicId);
      assert.equal(topicForB?.isMember, true);

      // 3. join (C joins & reads recent messages)
      const joinC = await client.callTool('sync_topic', {
        action: 'join',
        conversationId: sessC,
        workspace: ws,
        topicId,
      });
      assert.equal(joinC.isError, false, joinC.text);
      assert.equal(joinC.json.ok, true);
      assert.deepStrictEqual(
        joinC.json.recentMessages.map((m) => m.body),
        ['Lifecycle message 1', 'Lifecycle message 2 via CLI']
      );

      // Consume B's existing unread messages before subsequent assertions
      await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);

      await client.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        topicId,
        message: 'Lifecycle message 3 after C joined',
      });
      const preCJoined = await runHook('PreInvocation', { conversationId: sessC, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
      const textCJoined = assertStrictInjectSteps(preCJoined.json, 'C receives topic message after join');
      assert.ok(textCJoined.includes('Lifecycle message 3 after C joined'));

      const preB3 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
      assert.ok(assertStrictInjectSteps(preB3.json, 'B receives message 3').includes('Lifecycle message 3 after C joined'));

      // 4. leave (C leaves and stops receiving new topic messages)
      const leaveC = await client.callTool('sync_topic', {
        action: 'leave',
        conversationId: sessC,
        workspace: ws,
        topicId,
      });
      assert.equal(leaveC.isError, false, leaveC.text);
      assert.equal(leaveC.json.ok, true);

      await client.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        topicId,
        message: 'Lifecycle message 4 after C left',
      });
      const preCLeft = await runHook('PreInvocation', { conversationId: sessC, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
      assert.deepStrictEqual(preCLeft.json, {}, 'C must not receive topic messages after sync_topic leave');

      const preB4 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 2 }, dataDir);
      assert.ok(assertStrictInjectSteps(preB4.json, 'B still receives message 4').includes('Lifecycle message 4 after C left'));

      // 5. resolve (announceToChannel: true reaches ALL channel members including C)
      const resolveRes = await client.callTool('sync_topic', {
        action: 'resolve',
        conversationId: sessA,
        workspace: ws,
        topicId,
        resolution: '契约字段已冻结',
        announceToChannel: true,
      });
      assert.equal(resolveRes.isError, false, resolveRes.text);
      assert.equal(resolveRes.json.ok, true);
      const resolvedTopic = resolveRes.json.topic || resolveRes.json;
      assert.equal(resolvedTopic.status, 'resolved');
      assert.equal(resolvedTopic.resolution, '契约字段已冻结');
      assert.ok(resolveRes.json.announcedSeq >= 1);

      const preBResolve = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 3 }, dataDir);
      const textBResolve = assertStrictInjectSteps(preBResolve.json, 'B receives resolve announcement');
      assert.ok(textBResolve.includes('话题「生命周期联调」已解决：契约字段已冻结'));

      const preCResolve = await runHook('PreInvocation', { conversationId: sessC, workspacePaths: [ws], cwd: ws, invocationNum: 2 }, dataDir);
      const textCResolve = assertStrictInjectSteps(preCResolve.json, 'C receives resolve announcement in parent channel');
      assert.ok(textCResolve.includes('话题「生命周期联调」已解决：契约字段已冻结'));

      // 6. reopen
      const reopenRes = await client.callTool('sync_topic', {
        action: 'reopen',
        conversationId: sessA,
        workspace: ws,
        topicId,
      });
      assert.equal(reopenRes.isError, false, reopenRes.text);
      assert.equal((reopenRes.json.topic || reopenRes.json).status, 'open');

      // 7. archive + includeArchived filter on list
      const archiveRes = await client.callTool('sync_topic', {
        action: 'archive',
        conversationId: sessA,
        workspace: ws,
        topicId,
      });
      assert.equal(archiveRes.isError, false, archiveRes.text);
      assert.equal((archiveRes.json.topic || archiveRes.json).status, 'archived');

      const listActiveOnly = await client.callTool('sync_topic', {
        action: 'list',
        conversationId: sessA,
        workspace: ws,
        channel: wsChannel,
      });
      assert.equal(listActiveOnly.json.topics.some((t) => t.topicId === topicId), false);

      const listWithArchived = await client.callTool('sync_topic', {
        action: 'list',
        conversationId: sessA,
        workspace: ws,
        channel: wsChannel,
        includeArchived: true,
      });
      const archivedItem = listWithArchived.json.topics.find((t) => t.topicId === topicId);
      assert.equal(archivedItem?.status, 'archived');
    } finally {
      await client.close();
    }
  });
});

describe('Phase 4 schema migration, Stop runState, and cli.mjs watch suite', () => {
  it('migrates pre-Phase-4 sessions schema via openStore() with zero data loss and default runState idle', () => {
    const dataDir = createTempDir('phase4-legacy-');
    const dbPath = path.join(dataDir, 'sync.db');
    const now = Date.now();
    const legacyChannel = 'ws:legacy4repo-abcdef';
    const sessA = 'legacy4-conv-aaaaaa';
    const sessB = 'legacy4-conv-bbbbbb';

    // Seed a pre-Phase-4 SQLite DB WITHOUT run_state / watch_* columns on sessions
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE sessions (
          conversation_id TEXT PRIMARY KEY,
          alias TEXT NOT NULL,
          workspace TEXT NOT NULL DEFAULT '',
          cwd TEXT NOT NULL DEFAULT '',
          model_name TEXT NOT NULL DEFAULT '',
          default_channel TEXT NOT NULL DEFAULT 'global',
          last_user_input TEXT NOT NULL DEFAULT '',
          last_edited_files TEXT NOT NULL DEFAULT '[]',
          stop_continue_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE subscriptions (
          conversation_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, channel)
        );

        CREATE TABLE messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          channel TEXT NOT NULL,
          topic_id TEXT,
          sender_id TEXT NOT NULL,
          sender_alias TEXT NOT NULL,
          to_session TEXT,
          kind TEXT NOT NULL DEFAULT 'msg',
          priority TEXT NOT NULL DEFAULT 'normal',
          body TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE channels_meta (
          channel TEXT PRIMARY KEY,
          display_name TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0,
          created_by TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE topics (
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

        CREATE TABLE topic_members (
          conversation_id TEXT NOT NULL,
          topic_id TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, topic_id)
        );

        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      legacyDb.prepare(`
        INSERT INTO sessions (
          conversation_id, alias, workspace, cwd, model_name, default_channel,
          last_user_input, last_edited_files, stop_continue_count, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(sessA, 'legacy4-alpha', 'D:/Legacy4Repo', 'D:/Legacy4Repo', 'pro', legacyChannel, 'old input 4A', '["x.mjs"]', now - 10000, now - 5000);

      legacyDb.prepare(`
        INSERT INTO sessions (
          conversation_id, alias, workspace, cwd, model_name, default_channel,
          last_user_input, last_edited_files, stop_continue_count, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(sessB, 'legacy4-beta', 'D:/Legacy4Repo', 'D:/Legacy4Repo', 'flash', legacyChannel, 'old input 4B', '[]', now - 9000, now - 4000);

      const insSub = legacyDb.prepare(
        'INSERT INTO subscriptions (conversation_id, channel, last_seen_seq, joined_at) VALUES (?, ?, ?, ?)'
      );
      insSub.run(sessA, legacyChannel, 1, now - 10000);
      insSub.run(sessB, legacyChannel, 0, now - 9000);

      legacyDb.prepare(`
        INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, body, created_at)
        VALUES (?, NULL, ?, ?, NULL, 'msg', 'normal', ?, ?)
      `).run(legacyChannel, sessA, 'legacy4-alpha', 'Pre-Phase-4 legacy message', now - 3000);
    } finally {
      legacyDb.close();
    }

    const store = openStore(dataDir);
    try {
      const statusSnap = store.getStatusSnapshot();
      const listSnap = store.listSessions({});
      const dashSnap = store.getDashboardSnapshot({ channel: null, activeWithinMinutes: 120, limit: 80 });

      for (const snap of [statusSnap, listSnap, dashSnap]) {
        const sA = snap.sessions.find((s) => s.conversationId === sessA);
        const sB = snap.sessions.find((s) => s.conversationId === sessB);
        assert.ok(sA && sB, 'migrated sessions must be present in snapshot');
        assert.equal(sA.alias, 'legacy4-alpha');
        assert.equal(sA.workspace, 'D:/Legacy4Repo');
        assert.deepStrictEqual(sA.lastEditedFiles, ['x.mjs']);
        assert.equal(sA.runState, 'idle');
        assert.equal(sA.status, 'idle');
        assert.equal(sA.isWatching, false);
        assert.equal(sA.watchPid, 0);
        assert.equal(sA.watchHeartbeatAt, 0);
        assert.equal(sB.runState, 'idle');
        assert.equal(sB.isWatching, false);
      }

      assert.equal(dashSnap.messages.length, 1);
      assert.equal(dashSnap.messages[0].body, 'Pre-Phase-4 legacy message');
    } finally {
      store.close();
    }

    // Re-opening must remain idempotent
    const store2 = openStore(dataDir);
    try {
      const recheck = store2.listSessions({}).sessions.find((s) => s.conversationId === sessA);
      assert.equal(recheck?.runState, 'idle');
    } finally {
      store2.close();
    }

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cols = new Set(verifyDb.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
      for (const reqCol of ['run_state', 'watch_token', 'watch_pid', 'watch_heartbeat_at', 'watch_stop_requested']) {
        assert.ok(cols.has(reqCol), `sessions table must gain ${reqCol} column after migration`);
      }
      assert.equal(Number(verifyDb.prepare('SELECT COUNT(*) AS c FROM sessions').get().c), 2);
      assert.equal(Number(verifyDb.prepare('SELECT COUNT(*) AS c FROM messages').get().c), 1);
    } finally {
      verifyDb.close();
    }
  });

  it('Stop hook transitions run_state between running and idle while preserving exact stdout contracts', async () => {
    const dataDir = createTempDir('phase4-stop-state-');
    const ws = path.join(createTempDir('phase4-stop-ws-'), 'StopStateRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-p4-stop-sender';
    const sessB = 'conv-p4-stop-target';

    await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws }, dataDir);

    let status = await runCli(['status'], dataDir);
    let targetSess = status.sessions.find((s) => s.conversationId === sessB);
    assert.equal(targetSess?.runState, 'running');
    assert.equal(targetSess?.status, 'online');
    assert.equal(targetSess?.isWatching, false);

    // Normal Stop (no urgent unread) -> stdout {} and run_state = 'idle'
    const stopIdle = await runHook(
      'Stop',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      dataDir
    );
    assert.equal(stopIdle.raw, '{}');
    assert.deepStrictEqual(stopIdle.json, {});

    status = await runCli(['status'], dataDir);
    targetSess = status.sessions.find((s) => s.conversationId === sessB);
    assert.equal(targetSess?.runState, 'idle');
    assert.equal(targetSess?.status, 'idle');

    // PreInvocation resets run_state = 'running'
    const preReset = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
    assert.deepStrictEqual(preReset.json, {});
    status = await runCli(['status'], dataDir);
    assert.equal(status.sessions.find((s) => s.conversationId === sessB)?.runState, 'running');

    // Urgent direct message -> Stop returns { decision: 'continue' } and keeps run_state = 'running'
    await runCli(
      ['send', '--from', sessA, '--to', sessB, '--priority', 'urgent', '--message', 'Urgent stop blocker'],
      dataDir
    );
    const stopContinue = await runHook(
      'Stop',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      dataDir
    );
    assert.equal(stopContinue.json.decision, 'continue');
    assert.ok(stopContinue.json.reason.includes('Urgent stop blocker'));

    status = await runCli(['status'], dataDir);
    assert.equal(status.sessions.find((s) => s.conversationId === sessB)?.runState, 'running');

    // Second Stop returns {} and transitions run_state = 'idle'
    const stopSecond = await runHook(
      'Stop',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      },
      dataDir
    );
    assert.equal(stopSecond.raw, '{}');
    assert.deepStrictEqual(stopSecond.json, {});

    status = await runCli(['status'], dataDir);
    assert.equal(status.sessions.find((s) => s.conversationId === sessB)?.runState, 'idle');

    // Verify DB column directly
    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      const row = db.prepare('SELECT run_state FROM sessions WHERE conversation_id = ?').get(sessB);
      assert.equal(row?.run_state, 'idle');
    } finally {
      db.close();
    }
  });

  it('cli.mjs watch wakes cleanly on unread message (<4s) without advancing cursor, supports supersede, requestStopWatch, and --timeout-sec', async () => {
    const dataDir = createTempDir('phase4-watch-');
    const ws = path.join(createTempDir('phase4-watch-ws-'), 'WatchRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessSender = 'conv-p4-watch-sender';
    const sessWatcher = 'conv-p4-watch-peer';

    await runHook('SessionStart', { conversationId: sessSender, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook('SessionStart', { conversationId: sessWatcher, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook(
      'Stop',
      { conversationId: sessWatcher, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      dataDir
    );

    // 0. Missing --session must exit non-zero cleanly
    const missingSessRes = await runNodeScript([CLI_SCRIPT, 'watch', '--data-dir', dataDir], { dataDir });
    assert.equal(missingSessRes.code, 1);
    assert.ok(missingSessRes.stderr.trim().length > 0);

    // 1. Spawn watcher, verify watching status, wake via cli.mjs send (<4s), and verify PreInvocation still delivers
    const watch1 = spawnWatchProcess(
      ['--session', sessWatcher, '--interval-ms', '150', '--data-dir', dataDir],
      { dataDir }
    );
    try {
      const watchingStatus = await waitForCondition(async () => {
        const st = await runCli(['status'], dataDir);
        const s = st.sessions.find((item) => item.conversationId === sessWatcher);
        return s && s.isWatching === true && s.runState === 'watching' ? s : null;
      }, { label: 'watcher #1 to enter watching state' });

      assert.equal(watchingStatus.status, 'online');
      assert.equal(watchingStatus.watchPid, watch1.pid);

      const sendStartedAt = Date.now();
      await runCli(['send', '--from', sessSender, '--to', sessWatcher, '--message', 'Wake up watch peer!'], dataDir);

      const exit1 = await watch1.exitPromise;
      const wakeupLatencyMs = Date.now() - sendStartedAt;
      assert.equal(exit1.code, 0, `watcher #1 exited ${exit1.code}: stderr=${exit1.stderr}`);
      assert.equal(exit1.stderr.trim(), '');
      assert.ok(wakeupLatencyMs < 4000, `watcher wakeup took ${wakeupLatencyMs}ms (expected <4000ms)`);
      assert.ok(exit1.stdout.includes('[SessionSync Watch] WAKEUP'), `missing WAKEUP banner: ${exit1.stdout}`);
      assert.ok(exit1.stdout.includes('Wake up watch peer!'), `missing message body: ${exit1.stdout}`);

      const afterWakeStatus = await runCli(['status'], dataDir);
      const afterSess = afterWakeStatus.sessions.find((item) => item.conversationId === sessWatcher);
      assert.equal(afterSess?.isWatching, false);
      assert.equal(afterSess?.runState, 'idle');

      // PreInvocation MUST still receive the message (proving watch used advanceCursor: false)
      const preAfterWatch = await runHook('PreInvocation', { conversationId: sessWatcher, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
      const injected = assertStrictInjectSteps(preAfterWatch.json, 'PreInvocation after watch wakeup');
      assert.ok(injected.includes('Wake up watch peer!'));
    } finally {
      watch1.kill();
    }

    // 2. Supersede test: watcher A replaced by watcher B -> A exits 0 with Superseded, B stays live
    await runHook(
      'Stop',
      { conversationId: sessWatcher, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      dataDir
    );
    const watchOld = spawnWatchProcess(
      ['--session', sessWatcher, '--interval-ms', '150', '--data-dir', dataDir],
      { dataDir }
    );
    let watchNew;
    try {
      await waitForCondition(async () => {
        const st = await runCli(['status'], dataDir);
        const s = st.sessions.find((item) => item.conversationId === sessWatcher);
        return s && s.isWatching && s.watchPid === watchOld.pid ? s : null;
      }, { label: 'old watcher to become active' });

      watchNew = spawnWatchProcess(
        ['--session', sessWatcher, '--interval-ms', '150', '--data-dir', dataDir],
        { dataDir }
      );

      const oldExit = await watchOld.exitPromise;
      assert.equal(oldExit.code, 0, `superseded watcher exited ${oldExit.code}: stderr=${oldExit.stderr}`);
      assert.equal(oldExit.stderr.trim(), '');
      assert.ok(oldExit.stdout.includes('Superseded'), `expected Superseded output, got: ${oldExit.stdout}`);

      // Wait >1 heartbeat interval of watchNew to prove watchOld did NOT clear watchNew's registration
      await delay(300);
      assert.equal(watchNew.isExited(), false, 'new watcher must remain running after old watcher exits');
      const stSuperseded = await runCli(['status'], dataDir);
      const sessNew = stSuperseded.sessions.find((item) => item.conversationId === sessWatcher);
      assert.equal(sessNew?.runState, 'watching');
      assert.equal(sessNew?.isWatching, true);
      assert.equal(sessNew?.watchPid, watchNew.pid);

      // Wake watchNew with a message and advance cursor via PreInvocation
      await runCli(['send', '--from', sessSender, '--to', sessWatcher, '--message', 'Wake new watcher after supersede'], dataDir);
      const newExit = await watchNew.exitPromise;
      assert.equal(newExit.code, 0);
      assert.ok(newExit.stdout.includes('[SessionSync Watch] WAKEUP'));
      assert.ok(newExit.stdout.includes('Wake new watcher after supersede'));

      await runHook('PreInvocation', { conversationId: sessWatcher, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
      await runHook(
        'Stop',
        { conversationId: sessWatcher, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        dataDir
      );
    } finally {
      watchOld.kill();
      watchNew?.kill();
    }

    // 3. store.requestStopWatch test -> watcher exits 0 with Stopped from dashboard and isWatching: false
    const watchStoppable = spawnWatchProcess(
      ['--session', sessWatcher, '--interval-ms', '150', '--data-dir', dataDir],
      { dataDir }
    );
    try {
      await waitForCondition(async () => {
        const st = await runCli(['status'], dataDir);
        const s = st.sessions.find((item) => item.conversationId === sessWatcher);
        return s && s.isWatching && s.watchPid === watchStoppable.pid ? s : null;
      }, { label: 'stoppable watcher to enter watching state' });

      const store = openStore(dataDir);
      try {
        store.requestStopWatch({ conversationId: sessWatcher });
      } finally {
        store.close();
      }

      const stopExit = await watchStoppable.exitPromise;
      assert.equal(stopExit.code, 0, `stopped watcher exited ${stopExit.code}: stderr=${stopExit.stderr}`);
      assert.equal(stopExit.stderr.trim(), '');
      assert.ok(stopExit.stdout.includes('Stopped from dashboard'), `expected Stopped from dashboard, got: ${stopExit.stdout}`);

      const stAfterStop = await runCli(['status'], dataDir);
      const sAfterStop = stAfterStop.sessions.find((item) => item.conversationId === sessWatcher);
      assert.equal(sAfterStop?.isWatching, false);
      assert.equal(sAfterStop?.runState, 'idle');
    } finally {
      watchStoppable.kill();
    }

    // 4. --timeout-sec 1 clean timeout exit
    const watchTimeout = spawnWatchProcess(
      ['--session', sessWatcher, '--interval-ms', '150', '--timeout-sec', '1', '--data-dir', dataDir],
      { dataDir }
    );
    try {
      const timeoutExit = await watchTimeout.exitPromise;
      assert.equal(timeoutExit.code, 0, `timeout watcher exited ${timeoutExit.code}: stderr=${timeoutExit.stderr}`);
      assert.equal(timeoutExit.stderr.trim(), '');
      assert.ok(timeoutExit.stdout.includes('Idle timeout reached (1s)'), `expected Idle timeout reached (1s), got: ${timeoutExit.stdout}`);
      assert.ok(timeoutExit.elapsedMs >= 800, `timeout exited too early (${timeoutExit.elapsedMs}ms)`);

      const stAfterTimeout = await runCli(['status'], dataDir);
      const sAfterTimeout = stAfterTimeout.sessions.find((item) => item.conversationId === sessWatcher);
      assert.equal(sAfterTimeout?.isWatching, false);
      assert.equal(sAfterTimeout?.runState, 'idle');
    } finally {
      watchTimeout.kill();
    }
  });
});

describe('v1.0.0 collaboration upgrade suite (migration, FTS5, locks, hooks, acks, tasks, git)', () => {
  it('migrates pre-v1.0 sync.db with zero data loss and backfills FTS5 trigram index for existing Chinese + English messages', () => {
    const dataDir = createTempDir('v1-legacy-');
    const dbPath = path.join(dataDir, 'sync.db');
    const now = Date.now();
    const legacyChannel = 'ws:v1legacy-123456';
    const sessA = 'v1-legacy-conv-aaa';
    const sessB = 'v1-legacy-conv-bbb';

    // Seed pre-v1.0 (Phase-4) SQLite DB lacking git_branch, git_worktree, require_ack, file_locks, message_acks, tasks, messages_fts
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE sessions (
          conversation_id TEXT PRIMARY KEY,
          alias TEXT NOT NULL,
          workspace TEXT NOT NULL DEFAULT '',
          cwd TEXT NOT NULL DEFAULT '',
          model_name TEXT NOT NULL DEFAULT '',
          default_channel TEXT NOT NULL DEFAULT 'global',
          last_user_input TEXT NOT NULL DEFAULT '',
          last_edited_files TEXT NOT NULL DEFAULT '[]',
          stop_continue_count INTEGER NOT NULL DEFAULT 0,
          run_state TEXT NOT NULL DEFAULT 'idle',
          watch_token TEXT NOT NULL DEFAULT '',
          watch_pid INTEGER NOT NULL DEFAULT 0,
          watch_heartbeat_at INTEGER NOT NULL DEFAULT 0,
          watch_stop_requested INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE subscriptions (
          conversation_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, channel)
        );

        CREATE TABLE messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          channel TEXT NOT NULL,
          topic_id TEXT,
          sender_id TEXT NOT NULL,
          sender_alias TEXT NOT NULL,
          to_session TEXT,
          kind TEXT NOT NULL DEFAULT 'msg',
          priority TEXT NOT NULL DEFAULT 'normal',
          body TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE channels_meta (
          channel TEXT PRIMARY KEY,
          display_name TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0,
          created_by TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE topics (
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

        CREATE TABLE topic_members (
          conversation_id TEXT NOT NULL,
          topic_id TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, topic_id)
        );

        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      const insertSess = legacyDb.prepare(`
        INSERT INTO sessions (
          conversation_id, alias, workspace, cwd, model_name, default_channel,
          last_user_input, last_edited_files, stop_continue_count, run_state, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'idle', ?, ?)
      `);
      insertSess.run(sessA, 'legacy-v04-a', 'D:/V1Legacy', 'D:/V1Legacy', 'pro', legacyChannel, 'old input', '["a.mjs"]', now - 8000, now - 4000);
      insertSess.run(sessB, 'legacy-v04-b', 'D:/V1Legacy', 'D:/V1Legacy', 'flash', legacyChannel, 'old input b', '[]', now - 7000, now - 3000);

      const insertSub = legacyDb.prepare('INSERT INTO subscriptions (conversation_id, channel, last_seen_seq, joined_at) VALUES (?, ?, ?, ?)');
      insertSub.run(sessA, legacyChannel, 3, now - 8000);
      insertSub.run(sessB, legacyChannel, 1, now - 7000);

      const insertMsg = legacyDb.prepare(`
        INSERT INTO messages (channel, topic_id, sender_id, sender_alias, to_session, kind, priority, body, created_at)
        VALUES (?, NULL, ?, ?, NULL, 'msg', 'normal', ?, ?)
      `);
      insertMsg.run(legacyChannel, sessA, 'legacy-v04-a', '修复错误：分层失效在 PR546 已定位', now - 5000);
      insertMsg.run(legacyChannel, sessB, 'legacy-v04-b', 'Legacy AuthTokenSync contract frozen', now - 4000);
      insertMsg.run(legacyChannel, sessA, 'legacy-v04-a', 'Normal historical status update', now - 3000);
    } finally {
      legacyDb.close();
    }

    const store = openStore(dataDir);
    try {
      const statusSnap = store.getStatusSnapshot();
      assert.equal(statusSnap.sessionCount, 2);
      assert.equal(statusSnap.recentMessages.length, 3);
      assert.deepStrictEqual(statusSnap.locks, []);
      assert.deepStrictEqual(statusSnap.tasks, []);

      const sA = statusSnap.sessions.find((s) => s.conversationId === sessA);
      assert.equal(sA?.alias, 'legacy-v04-a');
      assert.equal(sA?.gitBranch, '');
      assert.equal(sA?.gitWorktree, '');
      assert.equal(statusSnap.recentMessages[0].requireAck, false);
      assert.deepStrictEqual(statusSnap.recentMessages[0].acks, []);

      // Pre-existing Chinese + English messages must be immediately searchable via FTS5 backfill
      const ftsZh = store.searchMessages({ query: '分层失' });
      assert.equal(ftsZh.mode, 'fts5');
      assert.equal(ftsZh.total, 1);
      assert.ok(ftsZh.messages[0].body.includes('分层失效'));

      const ftsZh2 = store.searchMessages({ query: '修复错' });
      assert.equal(ftsZh2.mode, 'fts5');
      assert.equal(ftsZh2.total, 1);

      const ftsPr = store.searchMessages({ query: 'PR546' });
      assert.equal(ftsPr.mode, 'fts5');
      assert.equal(ftsPr.total, 1);

      const ftsEn = store.searchMessages({ query: 'AuthToken' });
      assert.equal(ftsEn.mode, 'fts5');
      assert.equal(ftsEn.total, 1);
      assert.ok(ftsEn.messages[0].body.includes('AuthTokenSync'));
    } finally {
      store.close();
    }

    // Re-opening must be idempotent and must not duplicate FTS5 rows
    const store2 = openStore(dataDir);
    try {
      const repeatSearch = store2.searchMessages({ query: '分层失' });
      assert.equal(repeatSearch.mode, 'fts5');
      assert.equal(repeatSearch.total, 1);
    } finally {
      store2.close();
    }

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const sessCols = new Set(verifyDb.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
      assert.ok(sessCols.has('git_branch'));
      assert.ok(sessCols.has('git_worktree'));

      const msgCols = new Set(verifyDb.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
      assert.ok(msgCols.has('require_ack'));

      const tables = new Set(verifyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
      for (const reqTable of ['file_locks', 'message_acks', 'tasks', 'messages_fts']) {
        assert.ok(tables.has(reqTable), `migrated DB missing table ${reqTable}`);
      }

      assert.equal(Number(verifyDb.prepare('SELECT COUNT(*) AS cnt FROM messages').get().cnt), 3);
      assert.equal(Number(verifyDb.prepare('SELECT COUNT(*) AS cnt FROM messages_fts').get().cnt), 3);
    } finally {
      verifyDb.close();
    }
  });

  it('supports acquireFileLocks, glob matching, exclusive conflicts, advisory mode, lease renewal, TTL auto-reap, and releaseFileLocks', () => {
    // Direct glob & bidirectional pattern overlap checks
    assert.equal(matchPathPattern('src/app.mjs', './src/app.mjs'), true);
    assert.equal(matchPathPattern('src/auth/login.mjs', 'src/auth/**'), true);
    assert.equal(matchPathPattern('src/auth/oauth/google.mjs', 'src/auth/**'), true);
    assert.equal(matchPathPattern('src/auth/oauth/**', 'src/auth/**'), true);
    assert.equal(matchPathPattern('src/other/file.mjs', 'src/auth/**'), false);
    assert.equal(matchPathPattern('lib/store.mjs', 'lib/*.mjs'), true);
    assert.equal(matchPathPattern('lib/nested/deep.mjs', 'lib/*.mjs'), false);

    const dataDir = createTempDir('v1-locks-');
    const ws = path.join(createTempDir('v1-locks-ws-'), 'LockRepo');
    fs.mkdirSync(ws, { recursive: true });
    const sessA = 'conv-lock-aaa111';
    const sessB = 'conv-lock-bbb222';

    const store = openStore(dataDir);
    let authLockId;
    let libLockId;
    let advisoryLockId;
    try {
      store.upsertSession({ conversationId: sessA, workspace: ws, cwd: ws, alias: 'lock-alpha' });
      store.upsertSession({ conversationId: sessB, workspace: ws, cwd: ws, alias: 'lock-beta' });

      // 1. Acquire exact + glob exclusive locks
      const acqA = store.acquireFileLocks({
        conversationId: sessA,
        workspace: ws,
        paths: ['src/auth/**', 'lib/*.mjs', 'src/exact.mjs'],
        mode: 'exclusive',
        ttlSec: 10,
        reason: 'auth & store refactor',
      });
      assert.equal(acqA.ok, true);
      assert.equal(acqA.conflicts.length, 0);
      assert.equal(acqA.acquired.length, 3);
      authLockId = acqA.acquired.find((l) => l.pathPattern === 'src/auth/**')?.lockId;
      libLockId = acqA.acquired.find((l) => l.pathPattern === 'lib/*.mjs')?.lockId;
      const exactLock = acqA.acquired.find((l) => l.pathPattern === 'src/exact.mjs');
      assert.ok(authLockId && libLockId && exactLock);
      assert.equal(exactLock.expiresAt - exactLock.acquiredAt, 10 * 1000);

      // 2. Exclusive conflict rejection must insert ZERO partial locks
      const conflictB = store.acquireFileLocks({
        conversationId: sessB,
        workspace: ws,
        paths: ['src/clean-file.mjs', 'src/auth/token.mjs'],
        mode: 'exclusive',
        reason: 'should fail atomically',
      });
      assert.equal(conflictB.ok, false);
      assert.equal(conflictB.acquired.length, 0);
      assert.equal(conflictB.conflicts.length, 1);
      assert.equal(conflictB.conflicts[0].lockId, authLockId);
      assert.equal(conflictB.conflicts[0].requestedPattern, 'src/auth/token.mjs');
      assert.equal(
        store.listFileLocks({ workspace: ws }).locks.some((l) => l.pathPattern === 'src/clean-file.mjs'),
        false,
        'conflicting exclusive acquire must not insert partial locks'
      );

      // Glob lib/*.mjs blocks lib/store.mjs
      const conflictLib = store.acquireFileLocks({
        conversationId: sessB,
        workspace: ws,
        paths: ['lib/store.mjs'],
        mode: 'exclusive',
      });
      assert.equal(conflictLib.ok, false);
      assert.equal(conflictLib.conflicts[0].lockId, libLockId);

      // 3. Same-owner lease renewal updates existing lockId rather than duplicating
      const renewA = store.acquireFileLocks({
        conversationId: sessA,
        workspace: ws,
        paths: ['src/auth/**'],
        mode: 'exclusive',
        ttlSec: 3600,
        reason: 'extended auth work',
      });
      assert.equal(renewA.ok, true);
      assert.equal(renewA.acquired.length, 1);
      assert.equal(renewA.acquired[0].lockId, authLockId);
      assert.equal(renewA.acquired[0].reason, 'extended auth work');
      assert.ok(renewA.acquired[0].remainingSec > 3500);
      assert.equal(
        store.listFileLocks({ workspace: ws }).locks.filter((l) => l.ownerId === sessA && l.pathPattern === 'src/auth/**').length,
        1
      );

      // 4. Advisory mode warns via conflicts[] without blocking acquisition
      const advisoryB = store.acquireFileLocks({
        conversationId: sessB,
        workspace: ws,
        paths: ['src/auth/token.mjs'],
        mode: 'advisory',
        reason: 'inspecting token module',
      });
      assert.equal(advisoryB.ok, true);
      assert.equal(advisoryB.acquired.length, 1);
      assert.equal(advisoryB.conflicts.length, 1);
      assert.equal(advisoryB.conflicts[0].lockId, authLockId);
      advisoryLockId = advisoryB.acquired[0].lockId;

      // 5. Non-owner cannot release without force: true
      const nonOwnerRel = store.releaseFileLocks({
        conversationId: sessB,
        lockId: authLockId,
        force: false,
      });
      assert.equal(nonOwnerRel.releasedCount, 0);

      // Owner releases exact lock
      const ownerRel = store.releaseFileLocks({
        conversationId: sessA,
        paths: ['src/exact.mjs'],
      });
      assert.equal(ownerRel.releasedCount, 1);

      // Force release by lockId releases peer's lock
      const forceRel = store.releaseFileLocks({
        lockId: advisoryLockId,
        force: true,
      });
      assert.equal(forceRel.releasedCount, 1);
    } finally {
      store.close();
    }

    // 6. TTL expiration auto-reap (backdate expires_at directly in SQLite)
    const db = new DatabaseSync(path.join(dataDir, 'sync.db'));
    try {
      db.prepare('UPDATE file_locks SET expires_at = ? WHERE lock_id = ?').run(Date.now() - 1000, libLockId);
    } finally {
      db.close();
    }

    const storeAfter = openStore(dataDir);
    try {
      const listed = storeAfter.listFileLocks({ workspace: ws });
      assert.equal(listed.locks.some((l) => l.lockId === libLockId), false, 'expired lock must be auto-reaped');

      const acqAfterExpiry = storeAfter.acquireFileLocks({
        conversationId: sessB,
        workspace: ws,
        paths: ['lib/store.mjs'],
        mode: 'exclusive',
      });
      assert.equal(acqAfterExpiry.ok, true, 'peer must acquire after expired lock is reaped');

      const relA = storeAfter.releaseFileLocks({ conversationId: sessA });
      assert.equal(relA.releasedCount, 1);
      const relB = storeAfter.releaseFileLocks({ conversationId: sessB });
      assert.equal(relB.releasedCount, 1);
      assert.equal(storeAfter.listFileLocks({ workspace: ws }).locks.length, 0);
    } finally {
      storeAfter.close();
    }

    const verifyDb = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      const reapedRow = verifyDb.prepare('SELECT released_at FROM file_locks WHERE lock_id = ?').get(libLockId);
      assert.ok(Number(reapedRow?.released_at || 0) > 0, 'expired lock must record released_at > 0');
    } finally {
      verifyDb.close();
    }
  });

  it('enforces locks via hook.mjs PreToolUse (deny/allow/advisory/expired) and detects unreserved collisions via PostToolUse', async () => {
    const dataDir = createTempDir('v1-hook-locks-');
    const ws = path.join(createTempDir('v1-hook-ws-'), 'HookLockRepo');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });

    const sessA = 'conv-hlock-aaaaaa';
    const sessB = 'conv-hlock-bbbbbb';

    await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);

    let appLockId;
    const store = openStore(dataDir);
    try {
      store.renameSession({ conversationId: sessA, alias: 'owner-alpha' });
      store.renameSession({ conversationId: sessB, alias: 'peer-beta' });

      const appRes = store.acquireFileLocks({
        conversationId: sessA,
        workspace: ws,
        paths: ['src/app.mjs'],
        mode: 'exclusive',
        ttlSec: 1800,
        reason: 'refactoring app entry',
      });
      assert.equal(appRes.ok, true);
      appLockId = appRes.acquired[0].lockId;

      const advRes = store.acquireFileLocks({
        conversationId: sessA,
        workspace: ws,
        paths: ['src/warn.mjs'],
        mode: 'advisory',
        ttlSec: 1800,
        reason: 'reviewing warn helpers',
      });
      assert.equal(advRes.ok, true);
    } finally {
      store.close();
    }

    // 1. Peer B edit_file on exclusively locked src/app.mjs -> deny + conflict alert
    const denyEdit = await runHook(
      'PreToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'app.mjs') } },
      },
      dataDir
    );
    assert.equal(denyEdit.json.decision, 'deny');
    assert.ok(denyEdit.json.reason.includes('[SessionSync 文件锁拦截]'));
    assert.ok(denyEdit.json.reason.includes('owner-alpha'));

    // 2. Peer B apply_edits on same file -> deny, AND conflict alert is throttled within 60s
    const denyApply = await runHook(
      'PreToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'apply_edits', args: { edits: [{ path: 'src/app.mjs' }] } },
      },
      dataDir
    );
    assert.equal(denyApply.json.decision, 'deny');
    assert.ok(denyApply.json.reason.includes('src/app.mjs'));

    let status = await runCli(['status'], dataDir);
    const appBlockAlerts = status.recentMessages.filter((m) => m.kind === 'conflict' && m.body.includes('[文件锁拦截]') && m.body.includes('src/app.mjs'));
    assert.equal(appBlockAlerts.length, 1, 'blocked conflict alert must be throttled to 1 within 60s');
    assert.equal(appBlockAlerts[0].priority, 'urgent');

    // 3. Lock owner A edit_file on src/app.mjs -> allow
    const allowOwner = await runHook(
      'PreToolUse',
      {
        conversationId: sessA,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'app.mjs') } },
      },
      dataDir
    );
    assert.deepStrictEqual(allowOwner.json, { decision: 'allow' });

    // 3b. Cross-workspace / unbound & nested-subdir PreToolUse enforcement (zero bypass)
    const unboundPeer = 'conv-hlock-unbound';
    const nestedPeer = 'conv-hlock-nested';
    const denyUnbound = await runHook(
      'PreToolUse',
      {
        conversationId: unboundPeer,
        workspacePaths: [],
        cwd: '',
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'app.mjs') } },
      },
      dataDir
    );
    assert.equal(denyUnbound.json.decision, 'deny');
    assert.ok(denyUnbound.json.reason.includes('[SessionSync 文件锁拦截]'));

    const subSrcDir = path.join(ws, 'src');
    const denyNested = await runHook(
      'PreToolUse',
      {
        conversationId: nestedPeer,
        workspacePaths: [subSrcDir],
        cwd: subSrcDir,
        toolCall: { name: 'edit_file', args: { Path: 'app.mjs' } },
      },
      dataDir
    );
    assert.equal(denyNested.json.decision, 'deny');
    assert.ok(denyNested.json.reason.includes('[SessionSync 文件锁拦截]'));

    // Reverse direction: unbound session locks absolute path, workspace peer blocked by hook + acquire
    const reverseStore = openStore(dataDir);
    try {
      const unboundAbs = path.join(ws, 'src', 'unbound-locked.mjs');
      const acqUnbound = reverseStore.acquireFileLocks({
        conversationId: unboundPeer,
        paths: [unboundAbs],
        mode: 'exclusive',
        reason: 'unbound owner lock',
      });
      assert.equal(acqUnbound.ok, true);

      const wsAcqConflict = reverseStore.acquireFileLocks({
        conversationId: sessB,
        workspace: ws,
        paths: ['src/unbound-locked.mjs'],
        mode: 'exclusive',
      });
      assert.equal(wsAcqConflict.ok, false);
      assert.equal(wsAcqConflict.conflicts.length, 1);
    } finally {
      reverseStore.close();
    }

    const denyReverse = await runHook(
      'PreToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: 'src/unbound-locked.mjs' } },
      },
      dataDir
    );
    assert.equal(denyReverse.json.decision, 'deny');
    assert.ok(denyReverse.json.reason.includes('[SessionSync 文件锁拦截]'));

    // 4. Peer B edit_file on advisory-locked src/warn.mjs -> allow + throttled advisory conflict alert
    const allowAdv1 = await runHook(
      'PreToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'warn.mjs') } },
      },
      dataDir
    );
    assert.deepStrictEqual(allowAdv1.json, { decision: 'allow' });

    const allowAdv2 = await runHook(
      'PreToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: 'src/warn.mjs' } },
      },
      dataDir
    );
    assert.deepStrictEqual(allowAdv2.json, { decision: 'allow' });

    status = await runCli(['status'], dataDir);
    const advAlerts = status.recentMessages.filter((m) => m.kind === 'conflict' && m.body.includes('[文件锁预警]') && m.body.includes('src/warn.mjs'));
    assert.equal(advAlerts.length, 1, 'advisory warning alert must be recorded once per 60s throttle window');
    assert.equal(advAlerts[0].priority, 'urgent');

    // 5. Expired exclusive lock -> PreToolUse outputs decision: 'allow'
    const db = new DatabaseSync(path.join(dataDir, 'sync.db'));
    try {
      db.prepare('UPDATE file_locks SET expires_at = ? WHERE lock_id = ?').run(Date.now() - 2000, appLockId);
    } finally {
      db.close();
    }

    const allowExpired = await runHook(
      'PreToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'app.mjs') } },
      },
      dataDir
    );
    assert.deepStrictEqual(allowExpired.json, { decision: 'allow' });

    // 6. Two un-locked sessions edit same file via PostToolUse -> emits throttled kind: 'conflict' alert
    await runHook(
      'PostToolUse',
      {
        conversationId: sessA,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'shared-unlocked.mjs') } },
      },
      dataDir
    );
    await runHook(
      'PostToolUse',
      {
        conversationId: sessB,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'shared-unlocked.mjs') } },
      },
      dataDir
    );

    status = await runCli(['status'], dataDir);
    const unreservedAlerts1 = status.recentMessages.filter(
      (m) => m.kind === 'conflict' && m.body.includes('[文件冲突预警]') && m.body.includes('src/shared-unlocked.mjs')
    );
    assert.equal(unreservedAlerts1.length, 1, 'two un-locked sessions editing same file must emit conflict alert');
    assert.equal(unreservedAlerts1[0].priority, 'urgent');

    // Second collision within 60s stays throttled
    await runHook(
      'PostToolUse',
      {
        conversationId: sessA,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'write_file', args: { Path: 'src/shared-unlocked.mjs' } },
      },
      dataDir
    );
    status = await runCli(['status'], dataDir);
    const unreservedAlerts2 = status.recentMessages.filter(
      (m) => m.kind === 'conflict' && m.body.includes('[文件冲突预警]') && m.body.includes('src/shared-unlocked.mjs')
    );
    assert.equal(unreservedAlerts2.length, 1, 'unreserved collision alert must stay throttled within 60s');
  });

  it('supports FTS5 trigram search (>=3 char CJK/English), LIKE (<3 char) fallback, filters, and cli.mjs search', async () => {
    const dataDir = createTempDir('v1-search-');
    const ws = path.join(createTempDir('v1-search-ws-'), 'SearchRepo');
    fs.mkdirSync(ws, { recursive: true });
    const sessA = 'conv-srch-aaaaaa';
    const sessB = 'conv-srch-bbbbbb';

    const store = openStore(dataDir);
    let wsChannel;
    try {
      const sA = store.upsertSession({ conversationId: sessA, workspace: ws, cwd: ws, alias: 'search-alpha' });
      store.upsertSession({ conversationId: sessB, workspace: ws, cwd: ws, alias: 'search-beta' });
      wsChannel = sA.defaultChannel;

      store.publishMessage({
        conversationId: sessA,
        workspace: ws,
        channel: wsChannel,
        body: '分层失效已定位，详见 PR546 接口说明',
      });
      store.publishMessage({
        conversationId: sessB,
        workspace: ws,
        channel: wsChannel,
        kind: 'status',
        body: '修复错误：重试退避参数已更新',
      });
      store.publishMessage({
        conversationId: sessA,
        channel: 'other-search-chan',
        body: 'Short PR note in another channel',
      });

      const zh1 = store.searchMessages({ query: '分层失' });
      assert.equal(zh1.mode, 'fts5');
      assert.equal(zh1.total, 1);
      assert.ok(zh1.messages[0].body.includes('PR546'));
      assert.ok(zh1.messages[0].delivery);
      assert.deepStrictEqual(zh1.messages[0].acks, []);

      const zh2 = store.searchMessages({ query: '修复错' });
      assert.equal(zh2.mode, 'fts5');
      assert.equal(zh2.total, 1);
      assert.equal(zh2.messages[0].kind, 'status');

      const en3 = store.searchMessages({ query: 'PR546' });
      assert.equal(en3.mode, 'fts5');
      assert.equal(en3.total, 1);

      // <3 chars falls back to LIKE
      const shortPr = store.searchMessages({ query: 'PR' });
      assert.equal(shortPr.mode, 'like');
      assert.equal(shortPr.total, 2);

      // Channel & sender & kind filters
      const filtered = store.searchMessages({
        query: 'PR',
        channel: wsChannel,
        sender: 'search-alpha',
      });
      assert.equal(filtered.mode, 'like');
      assert.equal(filtered.total, 1);
      assert.equal(filtered.messages[0].channel, wsChannel);
    } finally {
      store.close();
    }

    const cliFts = await runCli(['search', '分层失', '--channel', wsChannel], dataDir);
    assert.equal(cliFts.mode, 'fts5');
    assert.equal(cliFts.total, 1);
    assert.ok(cliFts.messages[0].body.includes('PR546'));

    const cliLike = await runCli(['search', 'PR', '--limit', '1'], dataDir);
    assert.equal(cliLike.mode, 'like');
    assert.equal(cliLike.total, 1);
  });

  it('tracks structured ack state transitions (ack -> done / blocked) across readMessages and snapshots', () => {
    const dataDir = createTempDir('v1-ack-');
    const ws = path.join(createTempDir('v1-ack-ws-'), 'AckRepo');
    fs.mkdirSync(ws, { recursive: true });
    const sessA = 'conv-ack-aaaaaa';
    const sessB = 'conv-ack-bbbbbb';
    const sessC = 'conv-ack-cccccc';

    const store = openStore(dataDir);
    try {
      const sA = store.upsertSession({ conversationId: sessA, workspace: ws, cwd: ws, alias: 'ack-lead' });
      store.upsertSession({ conversationId: sessB, workspace: ws, cwd: ws, alias: 'ack-dev' });
      store.upsertSession({ conversationId: sessC, workspace: ws, cwd: ws, alias: 'ack-qa' });

      const pub = store.publishMessage({
        conversationId: sessA,
        workspace: ws,
        body: '请确认 v1.0.0 schema 变更',
        requireAck: true,
      });
      assert.equal(pub.requireAck, true);
      assert.deepStrictEqual(pub.acks, []);

      assert.throws(() => store.ackMessage({ conversationId: sessB, seq: pub.seq, status: 'invalid' }));
      assert.throws(() => store.ackMessage({ conversationId: sessB, seq: 99999, status: 'ack' }));

      const ack1 = store.ackMessage({ conversationId: sessB, seq: pub.seq, status: 'ack', note: '已收到，开始对齐' });
      assert.equal(ack1.seq, pub.seq);
      assert.equal(ack1.acks.length, 1);
      assert.equal(ack1.acks[0].status, 'ack');
      assert.equal(ack1.acks[0].alias, 'ack-dev');

      const ack2 = store.ackMessage({ conversationId: sessB, seq: pub.seq, status: 'done', note: '已同步完毕' });
      assert.equal(ack2.acks.length, 1, 'same session ack must upsert rather than duplicate');
      assert.equal(ack2.acks[0].status, 'done');
      assert.equal(ack2.acks[0].note, '已同步完毕');

      const ack3 = store.ackMessage({ conversationId: sessC, seq: pub.seq, status: 'blocked', note: '等待数据库迁移' });
      assert.equal(ack3.acks.length, 2);
      assert.equal(ack3.acks.find((a) => a.conversationId === sessB)?.status, 'done');
      assert.equal(ack3.acks.find((a) => a.conversationId === sessC)?.status, 'blocked');

      const readRes = store.readMessages({
        conversationId: sessA,
        channel: sA.defaultChannel,
        unreadOnly: false,
      });
      const readMsg = readRes.messages.find((m) => m.seq === pub.seq);
      assert.equal(readMsg?.requireAck, true);
      assert.equal(readMsg?.acks.length, 2);

      const dashSnap = store.getDashboardSnapshot({ channel: sA.defaultChannel });
      const dashMsg = dashSnap.messages.find((m) => m.seq === pub.seq);
      assert.equal(dashMsg?.requireAck, true);
      assert.equal(dashMsg?.acks.find((a) => a.conversationId === sessB)?.status, 'done');
      assert.equal(dashMsg?.acks.find((a) => a.conversationId === sessC)?.status, 'blocked');
    } finally {
      store.close();
    }
  });

  it('supports shared Kanban tasks with dependencies, atomic claimTask race rejection, unblocking, and deleteTask', () => {
    const dataDir = createTempDir('v1-tasks-');
    const ws = path.join(createTempDir('v1-tasks-ws-'), 'TaskRepo');
    fs.mkdirSync(ws, { recursive: true });
    const sessA = 'conv-tsk-aaaaaa';
    const sessB = 'conv-tsk-bbbbbb';

    const store = openStore(dataDir);
    try {
      const sA = store.upsertSession({ conversationId: sessA, workspace: ws, cwd: ws, alias: 'task-alpha' });
      store.upsertSession({ conversationId: sessB, workspace: ws, cwd: ws, alias: 'task-beta' });
      const ch = sA.defaultChannel;

      const t1 = store.createTask({
        channel: ch,
        title: '完成 SQLite FTS5 迁移',
        priority: 'urgent',
        createdBy: sessA,
      });
      assert.match(t1.taskId, /^tsk-[0-9a-f]+$/);
      assert.equal(t1.status, 'todo');
      assert.equal(t1.isDependencyBlocked, false);

      const t2 = store.createTask({
        channel: ch,
        title: '上线全库搜索面板',
        description: '依赖后端 FTS5 接口就绪',
        dependsOn: [t1.taskId],
        createdBy: sessA,
      });
      assert.equal(t2.isDependencyBlocked, true);
      assert.deepStrictEqual(t2.blockingTaskIds, [t1.taskId]);

      // Claim moves todo -> in_progress and enforces atomic race rejection
      const claimedA = store.claimTask({ taskId: t2.taskId, conversationId: sessA });
      assert.equal(claimedA.assigneeId, sessA);
      assert.equal(claimedA.assigneeAlias, 'task-alpha');
      assert.equal(claimedA.status, 'in_progress');

      assert.throws(
        () => store.claimTask({ taskId: t2.taskId, conversationId: sessB }),
        /already assigned/i
      );

      const claimedForceB = store.claimTask({ taskId: t2.taskId, conversationId: sessB, force: true });
      assert.equal(claimedForceB.assigneeId, sessB);
      assert.equal(claimedForceB.assigneeAlias, 'task-beta');

      // Mark prerequisite done -> dependent task flips isDependencyBlocked to false
      store.updateTask({ taskId: t1.taskId, status: 'done' });
      const afterPrereq = store.listTasks({ channel: ch }).tasks.find((t) => t.taskId === t2.taskId);
      assert.equal(afterPrereq?.isDependencyBlocked, false);
      assert.deepStrictEqual(afterPrereq?.blockingTaskIds, []);

      // Deleting prerequisite removes dangling dependsOn references cleanly
      const del1 = store.deleteTask({ taskId: t1.taskId });
      assert.equal(del1.deleted, true);
      const afterDel1 = store.listTasks({ channel: ch }).tasks.find((t) => t.taskId === t2.taskId);
      assert.deepStrictEqual(afterDel1?.dependsOn, []);

      const del2 = store.deleteTask({ taskId: t2.taskId });
      assert.equal(del2.deleted, true);
      assert.equal(store.listTasks({ channel: ch }).tasks.length, 0);
    } finally {
      store.close();
    }
  });

  it('detectGitContext parses regular repos, nested subdirs, detached HEAD, and .git worktree files in pure Node', () => {
    const root = createTempDir('v1-git-');
    const dataDir = createTempDir('v1-git-data-');

    // 1. Regular repo (.git/HEAD -> ref: refs/heads/feat/v1) + nested subdir
    const regularRepo = path.join(root, 'regular-repo');
    const nestedDir = path.join(regularRepo, 'packages', 'core');
    fs.mkdirSync(path.join(regularRepo, '.git'), { recursive: true });
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(regularRepo, '.git', 'HEAD'), 'ref: refs/heads/feat/v1\n', 'utf8');

    assert.deepStrictEqual(detectGitContext(regularRepo), { gitBranch: 'feat/v1', gitWorktree: '' });
    assert.deepStrictEqual(detectGitContext(nestedDir), { gitBranch: 'feat/v1', gitWorktree: '' });

    // 2. Detached HEAD repo -> 8-char SHA
    const detachedRepo = path.join(root, 'detached-repo');
    fs.mkdirSync(path.join(detachedRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(detachedRepo, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n', 'utf8');
    assert.deepStrictEqual(detectGitContext(detachedRepo), { gitBranch: '01234567', gitWorktree: '' });

    // 3. Worktree .git file (relative gitdir: .../worktrees/wt-agent)
    const wtGitDir = path.join(regularRepo, '.git', 'worktrees', 'wt-agent');
    const worktreeRepo = path.join(root, 'wt-checkout');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(worktreeRepo, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/fix/wt-branch\n', 'utf8');
    fs.writeFileSync(path.join(worktreeRepo, '.git'), 'gitdir: ../regular-repo/.git/worktrees/wt-agent\n', 'utf8');

    assert.deepStrictEqual(detectGitContext(worktreeRepo), {
      gitBranch: 'fix/wt-branch',
      gitWorktree: 'wt-agent',
    });

    const store = openStore(dataDir);
    try {
      const sReg = store.upsertSession({
        conversationId: 'conv-git-reg',
        workspace: regularRepo,
        cwd: nestedDir,
        alias: 'git-reg',
      });
      assert.equal(sReg.gitBranch, 'feat/v1');
      assert.equal(sReg.gitWorktree, '');

      const sWt = store.upsertSession({
        conversationId: 'conv-git-wt',
        workspace: worktreeRepo,
        cwd: worktreeRepo,
        alias: 'git-wt',
      });
      assert.equal(sWt.gitBranch, 'fix/wt-branch');
      assert.equal(sWt.gitWorktree, 'wt-agent');

      const dash = store.getDashboardSnapshot({});
      const dashReg = dash.sessions.find((s) => s.conversationId === 'conv-git-reg');
      const dashWt = dash.sessions.find((s) => s.conversationId === 'conv-git-wt');
      assert.equal(dashReg?.gitBranch, 'feat/v1');
      assert.equal(dashReg?.gitWorktree, '');
      assert.equal(dashWt?.gitBranch, 'fix/wt-branch');
      assert.equal(dashWt?.gitWorktree, 'wt-agent');

      const status = store.getStatusSnapshot();
      assert.equal(status.sessions.find((s) => s.conversationId === 'conv-git-wt')?.gitWorktree, 'wt-agent');
    } finally {
      store.close();
    }
  });

  it('hooks.json PreToolUse matcher and hook.mjs PreToolUse stamp sync_lock, sync_ack, sync_search, and sync_task', async () => {
    const dataDir = createTempDir('v1-pretool-');
    const ws = path.join(createTempDir('v1-pretool-ws-'), 'PreToolV1Repo');
    fs.mkdirSync(ws, { recursive: true });
    const sess = 'conv-pretool-v1';

    const hooksJson = JSON.parse(fs.readFileSync(HOOKS_CONFIG, 'utf8'));
    const preToolMatcher = new RegExp(hooksJson['session-sync'].PreToolUse[0].matcher);
    for (const tool of ['sync_lock', 'sync_ack', 'sync_search', 'sync_task', 'edit_file', 'write_file', 'apply_edits', 'mcp_agy-fast_fast_apply_edits']) {
      assert.ok(preToolMatcher.test(tool), `hooks.json PreToolUse matcher must match ${tool}`);
      if (tool.startsWith('sync_')) {
        assert.ok(preToolMatcher.test(`mcp_session-sync_bus_${tool}`), `hooks.json PreToolUse matcher must match prefixed ${tool}`);
      }
    }

    for (const tool of ['sync_lock', 'sync_ack', 'sync_search', 'sync_task']) {
      const resUnprefixed = await runHook(
        'PreToolUse',
        { conversationId: sess, workspacePaths: [ws], toolCall: { name: tool, args: {} } },
        dataDir
      );
      assert.deepStrictEqual(resUnprefixed.json, {
        decision: 'allow',
        overwrite: { conversationId: sess, workspace: ws },
      });

      const resPrefixed = await runHook(
        'PreToolUse',
        { conversationId: sess, workspacePaths: [ws], toolCall: { name: `mcp_session-sync_bus_${tool}`, args: {} } },
        dataDir
      );
      assert.deepStrictEqual(resPrefixed.json, {
        decision: 'allow',
        overwrite: { conversationId: sess, workspace: ws },
      });

      const resMatching = await runHook(
        'PreToolUse',
        { conversationId: sess, workspacePaths: [ws], toolCall: { name: tool, args: { conversationId: sess, workspace: ws } } },
        dataDir
      );
      assert.deepStrictEqual(resMatching.json, { decision: 'allow' });
    }
  });
});

describe('v2.0.0 UX backend suite (taskSummary, /compact hook, uiPrefs, human locks, playbooks)', () => {
  it('extractCleanTaskSummary, RUNNING_STALE_SEC=75, and pre-v2.0 task_summary migration/backfill work idempotently', () => {
    assert.equal(RUNNING_STALE_SEC, 75);

    // Direct unit checks for extractCleanTaskSummary
    assert.equal(extractCleanTaskSummary(null), '');
    assert.equal(extractCleanTaskSummary(undefined), '');
    assert.equal(extractCleanTaskSummary('   \n\t  '), '');
    assert.equal(extractCleanTaskSummary('/compact'), '');
    assert.equal(extractCleanTaskSummary('  /COMPACT  '), '');
    assert.equal(extractCleanTaskSummary('/compact summarize conversation'), '');
    assert.equal(extractCleanTaskSummary('/clear'), '');
    assert.equal(extractCleanTaskSummary('/help'), '');
    assert.equal(extractCleanTaskSummary('/status'), '');
    assert.equal(extractCleanTaskSummary('/plan'), '');
    assert.equal(extractCleanTaskSummary('/swarm   赶紧摇人,\n立马排查  '), '赶紧摇人, 立马排查');
    assert.equal(extractCleanTaskSummary('/review   check   auth   token  '), 'check auth token');

    const longInput = `  ${'A'.repeat(120)}   tail  `;
    const truncated = extractCleanTaskSummary(longInput);
    assert.equal(truncated.length, 90);
    assert.equal(truncated, 'A'.repeat(90));

    // Seed pre-v2.0 (v1.0.0) SQLite DB lacking task_summary column
    const dataDir = createTempDir('v2-legacy-');
    const dbPath = path.join(dataDir, 'sync.db');
    const now = Date.now();
    const legacyChannel = 'ws:v2legacy-abcdef';
    const sessPrompt = 'v2-legacy-prompt-111';
    const sessSwarm = 'v2-legacy-swarm-222';
    const sessCompact = 'v2-legacy-compact-333';
    const sessStale = 'v2-legacy-stale-444';

    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE sessions (
          conversation_id TEXT PRIMARY KEY,
          alias TEXT NOT NULL,
          workspace TEXT NOT NULL DEFAULT '',
          cwd TEXT NOT NULL DEFAULT '',
          model_name TEXT NOT NULL DEFAULT '',
          default_channel TEXT NOT NULL DEFAULT 'global',
          last_user_input TEXT NOT NULL DEFAULT '',
          last_edited_files TEXT NOT NULL DEFAULT '[]',
          stop_continue_count INTEGER NOT NULL DEFAULT 0,
          run_state TEXT NOT NULL DEFAULT 'idle',
          watch_token TEXT NOT NULL DEFAULT '',
          watch_pid INTEGER NOT NULL DEFAULT 0,
          watch_heartbeat_at INTEGER NOT NULL DEFAULT 0,
          watch_stop_requested INTEGER NOT NULL DEFAULT 0,
          git_branch TEXT NOT NULL DEFAULT '',
          git_worktree TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE subscriptions (
          conversation_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, channel)
        );

        CREATE TABLE messages (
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

        CREATE TABLE channels_meta (
          channel TEXT PRIMARY KEY,
          display_name TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0,
          created_by TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE topics (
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

        CREATE TABLE topic_members (
          conversation_id TEXT NOT NULL,
          topic_id TEXT NOT NULL,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (conversation_id, topic_id)
        );

        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      const insSess = legacyDb.prepare(`
        INSERT INTO sessions (
          conversation_id, alias, workspace, cwd, model_name, default_channel,
          last_user_input, last_edited_files, stop_continue_count, run_state,
          git_branch, git_worktree, created_at, last_seen_at
        ) VALUES (?, ?, 'D:/V2Legacy', 'D:/V2Legacy', 'pro', ?, ?, '[]', 0, ?, 'main', '', ?, ?)
      `);
      insSess.run(sessPrompt, 'legacy-prompt', legacyChannel, '  修复登录鉴权   Token 过期问题\n并补充测试  ', 'idle', now - 10000, now - 5000);
      insSess.run(sessSwarm, 'legacy-swarm', legacyChannel, '/swarm 赶紧摇人,立马修', 'running', now - 9000, now - 2000);
      insSess.run(sessCompact, 'legacy-compact', legacyChannel, '/compact', 'idle', now - 8000, now - 4000);
      // 80s > RUNNING_STALE_SEC (75s): running DB row must compute effective runState 'idle'
      insSess.run(sessStale, 'legacy-stale', legacyChannel, '排查慢查询', 'running', now - 90000, now - 80000);
    } finally {
      legacyDb.close();
    }

    const store1 = openStore(dataDir);
    try {
      const listSnap = store1.listSessions({});
      const statusSnap = store1.getStatusSnapshot();
      const dashSnap = store1.getDashboardSnapshot({});

      for (const snap of [listSnap, statusSnap, dashSnap]) {
        assert.equal(snap.sessions.find((s) => s.conversationId === sessPrompt)?.taskSummary, '修复登录鉴权 Token 过期问题 并补充测试');
        assert.equal(snap.sessions.find((s) => s.conversationId === sessSwarm)?.taskSummary, '赶紧摇人,立马修');
        assert.equal(snap.sessions.find((s) => s.conversationId === sessCompact)?.taskSummary, '');
        const staleItem = snap.sessions.find((s) => s.conversationId === sessStale);
        assert.equal(staleItem?.taskSummary, '排查慢查询');
        assert.equal(staleItem?.runState, 'idle');
        assert.equal(staleItem?.status, 'recent');
      }
    } finally {
      store1.close();
    }

    // Re-opening must be idempotent
    const store2 = openStore(dataDir);
    try {
      assert.equal(
        store2.listSessions({}).sessions.find((s) => s.conversationId === sessPrompt)?.taskSummary,
        '修复登录鉴权 Token 过期问题 并补充测试'
      );
    } finally {
      store2.close();
    }

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cols = new Set(verifyDb.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
      assert.ok(cols.has('task_summary'), 'sessions table must include migrated task_summary column');
      assert.equal(
        verifyDb.prepare('SELECT task_summary FROM sessions WHERE conversation_id = ?').get(sessPrompt)?.task_summary,
        '修复登录鉴权 Token 过期问题 并补充测试'
      );
    } finally {
      verifyDb.close();
    }
  });

  it('real user prompt sets taskSummary and subsequent /compact via hook.mjs PreInvocation preserves taskSummary without switching idle to running', async () => {
    const dataDir = createTempDir('v2-compact-hook-');
    const ws = path.join(createTempDir('v2-compact-ws-'), 'CompactRepo');
    fs.mkdirSync(ws, { recursive: true });
    const sess = 'conv-v2-compact-111';

    await runHook('SessionStart', { conversationId: sess, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);

    // 1. Real user prompt populates taskSummary and keeps runState running
    const preReal = await runHook('PreInvocation', {
      conversationId: sess,
      workspacePaths: [ws],
      cwd: ws,
      lastUserInput: '实现 OAuth2 登录并补充单元测试',
      invocationNum: 1,
    }, dataDir);
    assert.deepStrictEqual(preReal.json, {});

    let status = await runCli(['status'], dataDir);
    let item = status.sessions.find((s) => s.conversationId === sess);
    assert.equal(item?.taskSummary, '实现 OAuth2 登录并补充单元测试');
    assert.equal(item?.runState, 'running');
    assert.equal(item?.status, 'online');

    // 2. Stop hook moves session to idle while preserving taskSummary
    const stopOut = await runHook('Stop', {
      conversationId: sess,
      workspacePaths: [ws],
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    }, dataDir);
    assert.deepStrictEqual(stopOut.json, {});

    status = await runCli(['status'], dataDir);
    item = status.sessions.find((s) => s.conversationId === sess);
    assert.equal(item?.runState, 'idle');
    assert.equal(item?.status, 'idle');
    assert.equal(item?.taskSummary, '实现 OAuth2 登录并补充单元测试');

    // 3. Subsequent /compact via PreInvocation must preserve taskSummary AND keep runState idle
    const preCompact1 = await runHook('PreInvocation', {
      conversationId: sess,
      workspacePaths: [ws],
      cwd: ws,
      lastUserInput: '/compact',
      invocationNum: 2,
    }, dataDir);
    assert.deepStrictEqual(preCompact1.json, {});

    const preCompact2 = await runHook('PreInvocation', {
      conversationId: sess,
      workspacePaths: [ws],
      cwd: ws,
      lastUserInput: '  /COMPACT keep recent context  ',
      invocationNum: 3,
    }, dataDir);
    assert.deepStrictEqual(preCompact2.json, {});

    status = await runCli(['status'], dataDir);
    item = status.sessions.find((s) => s.conversationId === sess);
    assert.equal(item?.taskSummary, '实现 OAuth2 登录并补充单元测试');
    assert.equal(item?.runState, 'idle');
    assert.equal(item?.status, 'idle');

    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      const row = db.prepare('SELECT run_state, task_summary FROM sessions WHERE conversation_id = ?').get(sess);
      assert.equal(row?.run_state, 'idle');
      assert.equal(row?.task_summary, '实现 OAuth2 登录并补充单元测试');
    } finally {
      db.close();
    }

    // 4. Subsequent real prompt updates taskSummary and transitions back to running
    await runHook('PreInvocation', {
      conversationId: sess,
      workspacePaths: [ws],
      cwd: ws,
      lastUserInput: '/swarm 修复支付回调幂等校验',
      invocationNum: 4,
    }, dataDir);

    status = await runCli(['status'], dataDir);
    item = status.sessions.find((s) => s.conversationId === sess);
    assert.equal(item?.taskSummary, '修复支付回调幂等校验');
    assert.equal(item?.runState, 'running');
  });

  it('getUiPrefs and setUiPref persist defaults and updates into getDashboardSnapshot().uiPrefs', () => {
    const dataDir = createTempDir('v2-uiprefs-');
    const store1 = openStore(dataDir);
    try {
      assert.deepStrictEqual(store1.getUiPrefs(), {
        onboardingDismissed: false,
        collapseFileEdits: true,
        hideBlankIdleSessions: false,
        fxEnabled: true,
      });
      assert.deepStrictEqual(store1.getDashboardSnapshot({}).uiPrefs, {
        onboardingDismissed: false,
        collapseFileEdits: true,
        hideBlankIdleSessions: false,
        fxEnabled: true,
      });

      assert.throws(() => store1.setUiPref({ key: 'invalidKey', value: true }), /Invalid uiPref key/);

      const after1 = store1.setUiPref({ key: 'onboardingDismissed', value: true });
      assert.equal(after1.onboardingDismissed, true);
      const after2 = store1.setUiPref({ key: 'collapseFileEdits', value: 'false' });
      assert.equal(after2.collapseFileEdits, false);
      const after3 = store1.setUiPref({ key: 'hideBlankIdleSessions', value: 1 });
      assert.equal(after3.hideBlankIdleSessions, true);
      const after4 = store1.setUiPref({ key: 'fxEnabled', value: false });
      assert.equal(after4.fxEnabled, false);

      assert.deepStrictEqual(store1.getDashboardSnapshot({}).uiPrefs, {
        onboardingDismissed: true,
        collapseFileEdits: false,
        hideBlankIdleSessions: true,
        fxEnabled: false,
      });
    } finally {
      store1.close();
    }

    // Reopen store to verify SQLite meta persistence
    const store2 = openStore(dataDir);
    try {
      assert.deepStrictEqual(store2.getUiPrefs(), {
        onboardingDismissed: true,
        collapseFileEdits: false,
        hideBlankIdleSessions: true,
        fxEnabled: false,
      });
      assert.deepStrictEqual(store2.getDashboardSnapshot({}).uiPrefs, {
        onboardingDismissed: true,
        collapseFileEdits: false,
        hideBlankIdleSessions: true,
        fxEnabled: false,
      });
    } finally {
      store2.close();
    }
  });

  it('human-ui acquireFileLocks creates zero human-ui session rows, infers workspaceKey from ws:* channel, and blocks AI PreToolUse edits', async () => {
    const dataDir = createTempDir('v2-human-lock-');
    const ws = path.join(createTempDir('v2-human-lock-ws-'), 'HumanLockIntRepo');
    fs.mkdirSync(ws, { recursive: true });
    const expectedWsKey = normalizeWorkspaceKey(ws);

    const sessA = 'conv-v2-hl-alpha';
    const startA = await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startA.json, 'SessionStart human lock'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:humanlockintrepo-'));

    let humanLockId;
    const store = openStore(dataDir);
    try {
      const acq = store.acquireFileLocks({
        conversationId: 'human-ui',
        channel: wsChannel,
        paths: ['src/critical.mjs', 'docs/**'],
        mode: 'exclusive',
        ttlSec: 1200,
        reason: '人工评审中禁止覆盖',
      });
      assert.equal(acq.ok, true);
      assert.equal(acq.acquired.length, 2);
      const primary = acq.acquired.find((l) => l.pathPattern === 'src/critical.mjs');
      assert.ok(primary);
      humanLockId = primary.lockId;
      assert.equal(primary.workspaceKey, expectedWsKey);
      assert.equal(primary.channel, wsChannel);
      assert.equal(primary.ownerId, 'human-ui');
      assert.equal(primary.ownerAlias, '人工保护');
      assert.equal(primary.ownerRunState, 'running');
      assert.equal(primary.isHumanLock, true);

      // Renewing human-ui lock succeeds idempotently without self-conflict
      const renew = store.acquireFileLocks({
        conversationId: 'human-ui',
        channel: wsChannel,
        paths: ['src/critical.mjs'],
        mode: 'exclusive',
        ttlSec: 1800,
        reason: '延长人工保护期',
      });
      assert.equal(renew.ok, true);
      assert.equal(renew.acquired[0].lockId, humanLockId);
      assert.equal(renew.acquired[0].reason, '延长人工保护期');

      // Peer AI acquireFileLocks conflicts with human-ui lock
      const aiConflict = store.acquireFileLocks({
        conversationId: sessA,
        workspace: ws,
        paths: ['src/critical.mjs'],
        mode: 'exclusive',
      });
      assert.equal(aiConflict.ok, false);
      assert.equal(aiConflict.conflicts.length, 1);
      assert.equal(aiConflict.conflicts[0].isHumanLock, true);
      assert.equal(aiConflict.conflicts[0].ownerAlias, '人工保护');

      // Zero human-ui session pollution in snapshots
      assert.equal(store.listSessions({}).sessions.some((s) => s.conversationId === 'human-ui'), false);
      assert.equal(store.getStatusSnapshot().sessions.some((s) => s.conversationId === 'human-ui'), false);
      assert.equal(store.getDashboardSnapshot({}).sessions.some((s) => s.conversationId === 'human-ui'), false);
    } finally {
      store.close();
    }

    // Hook PreToolUse denies AI edit on human-protected file and glob
    const denyDirect = await runHook('PreToolUse', {
      conversationId: sessA,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'critical.mjs') } },
    }, dataDir);
    assert.equal(denyDirect.json.decision, 'deny');
    assert.ok(denyDirect.json.reason.includes('[SessionSync 文件锁拦截]'));
    assert.ok(denyDirect.json.reason.includes('人工保护'));

    const denyGlob = await runHook('PreToolUse', {
      conversationId: sessA,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: 'write_file', args: { Path: path.join(ws, 'docs', 'design.md') } },
    }, dataDir);
    assert.equal(denyGlob.json.decision, 'deny');

    // Release locks via force -> PreToolUse allows edit again
    const storeRel = openStore(dataDir);
    try {
      const allLocks = storeRel.listFileLocks({ channel: wsChannel }).locks;
      for (const lck of allLocks) {
        assert.equal(storeRel.releaseFileLocks({ lockId: lck.lockId, force: true }).releasedCount, 1);
      }
    } finally {
      storeRel.close();
    }

    const allowAfter = await runHook('PreToolUse', {
      conversationId: sessA,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'critical.mjs') } },
    }, dataDir);
    assert.deepStrictEqual(allowAfter.json, { decision: 'allow' });

    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE conversation_id = 'human-ui'").get().c, 0);
    } finally {
      db.close();
    }
  });

  it('applyPlaybook atomically creates topic, 3 chained tasks, and urgent requireAck kickoff across all 4 playbooks with zero human-ui pollution', () => {
    const dataDir = createTempDir('v2-playbook-');
    const ws = path.join(createTempDir('v2-playbook-ws-'), 'PlaybookIntRepo');
    fs.mkdirSync(ws, { recursive: true });
    const sessA = 'conv-v2-pb-alpha';
    const sessB = 'conv-v2-pb-beta';

    const store = openStore(dataDir);
    try {
      const sA = store.upsertSession({ conversationId: sessA, workspace: ws, cwd: ws, alias: 'pb-backend' });
      store.upsertSession({ conversationId: sessB, workspace: ws, cwd: ws, alias: 'pb-reviewer' });
      const wsChannel = sA.defaultChannel;

      assert.throws(() => store.applyPlaybook({ playbookId: 'invalid_pb', channel: wsChannel }), /Unknown playbookId/);

      const expectedCatalog = [
        { id: 'coder_reviewer', title: '代码实现与独立审查', goal: '实现 OAuth2 刷新' },
        { id: 'api_contract', title: '接口契约对齐与联调', goal: '统一分页契约' },
        { id: 'bug_triage', title: '问题定界与修复会诊', goal: '定位偶发超时' },
        { id: 'safe_refactor', title: '模块边界划分与防冲突重构', goal: '' },
      ];

      for (const spec of expectedCatalog) {
        // Omit memberIds on safe_refactor to verify automatic active-channel member resolution
        const res = store.applyPlaybook({
          playbookId: spec.id,
          channel: wsChannel,
          memberIds: spec.id === 'safe_refactor' ? [] : [sessA, sessB, 'human-ui'],
          customGoal: spec.goal,
        });
        assert.equal(res.playbookId, spec.id);
        assert.equal(res.channel, wsChannel);
        assert.match(res.topic.topicId, /^t-[0-9a-f]+$/);
        assert.equal(res.topic.createdBy, 'human-ui');
        assert.equal(res.topic.createdByAlias, '人工调度');
        assert.ok(res.topic.title.includes(spec.title));
        assert.deepStrictEqual([...res.topic.memberIds].sort(), [sessA, sessB].sort());

        assert.equal(res.tasks.length, 3);
        const [t1, t2, t3] = res.tasks;
        assert.equal(t1.priority, 'urgent');
        assert.equal(t1.isDependencyBlocked, false);
        assert.deepStrictEqual(t1.dependsOn, []);
        assert.equal(t2.isDependencyBlocked, true);
        assert.deepStrictEqual(t2.dependsOn, [t1.taskId]);
        assert.deepStrictEqual(t2.blockingTaskIds, [t1.taskId]);
        assert.equal(t3.isDependencyBlocked, true);
        assert.deepStrictEqual(t3.dependsOn, [t2.taskId]);
        assert.deepStrictEqual(t3.blockingTaskIds, [t2.taskId]);

        const snap = store.getDashboardSnapshot({ topicId: res.topic.topicId });
        const kickoff = snap.messages.find((m) => m.seq === res.kickoffSeq);
        assert.ok(kickoff);
        assert.equal(kickoff.senderId, 'human-ui');
        assert.equal(kickoff.senderAlias, '人工调度');
        assert.equal(kickoff.priority, 'urgent');
        assert.equal(kickoff.requireAck, true);
        assert.equal(kickoff.topicId, res.topic.topicId);

        if (spec.id === 'coder_reviewer') {
          // Completing t1 unblocks t2 while t3 stays blocked until t2 completes
          store.updateTask({ taskId: t1.taskId, status: 'done' });
          const afterT1 = store.listTasks({ topicId: res.topic.topicId }).tasks;
          assert.equal(afterT1.find((t) => t.taskId === t2.taskId)?.isDependencyBlocked, false);
          assert.equal(afterT1.find((t) => t.taskId === t3.taskId)?.isDependencyBlocked, true);

          store.updateTask({ taskId: t2.taskId, status: 'done' });
          const afterT2 = store.listTasks({ topicId: res.topic.topicId }).tasks;
          assert.equal(afterT2.find((t) => t.taskId === t3.taskId)?.isDependencyBlocked, false);
        }
      }

      // Custom grp:* channel auto-registers channels_meta cleanly
      const customRes = store.applyPlaybook({
        playbookId: 'api_contract',
        channel: 'grp:playbook-custom',
        memberIds: [sessA],
        customGoal: '自定义群联调',
      });
      assert.equal(customRes.channel, 'grp:playbook-custom');
      const dashCustom = store.getDashboardSnapshot({});
      assert.ok(dashCustom.channels.some((c) => c.name === 'grp:playbook-custom'));
      assert.equal(dashCustom.sessions.some((s) => s.conversationId === 'human-ui'), false);
    } finally {
      store.close();
    }

    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM topic_members WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM topics').get().c, 5);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c, 15);
    } finally {
      db.close();
    }
  });
});

describe('v3.0 agy CLI Hook Suite', () => {
  it('hooks.json matchers and hook.mjs PreToolUse/PostToolUse support all 5 agy CLI edit tools with TargetFile/FilePath/NotebookPath', async () => {
    const dataDir = createTempDir('v3-cli-hooks-');
    const ws = path.join(createTempDir('v3-cli-ws-'), 'CliHookRepo');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'nb'), { recursive: true });

    const hooksCfg = JSON.parse(fs.readFileSync(HOOKS_CONFIG, 'utf8'));
    const preMatcher = new RegExp(hooksCfg['session-sync'].PreToolUse[0].matcher);
    const postMatcher = new RegExp(hooksCfg['session-sync'].PostToolUse[0].matcher);

    const cliTools = [
      { tool: 'replace_file_content', argKey: 'TargetFile', relPath: 'src/replace-target.mjs' },
      { tool: 'multi_replace_file_content', argKey: 'TargetFile', relPath: 'src/multi-target.mjs' },
      { tool: 'write_to_file', argKey: 'TargetFile', relPath: 'src/write-target.mjs' },
      { tool: 'sed_file', argKey: 'FilePath', relPath: 'src/sed-target.mjs' },
      { tool: 'notebook_edit', argKey: 'NotebookPath', relPath: 'nb/analysis.ipynb' },
    ];

    for (const spec of cliTools) {
      assert.equal(preMatcher.test(spec.tool), true, `hooks.json PreToolUse matcher should match ${spec.tool}`);
      assert.equal(postMatcher.test(spec.tool), true, `hooks.json PostToolUse matcher should match ${spec.tool}`);
    }

    const ownerId = 'conv-v3-lock-owner';
    const cliId = 'conv-v3-cli-editor';
    const cliPluginData = path.join(createTempDir('v3-fake-cli-home-'), '.gemini', 'antigravity-cli', 'plugin_data', 'session-sync');

    await runHook('SessionStart', { conversationId: ownerId, workspacePaths: [ws], cwd: ws }, dataDir);
    await runHook(
      'SessionStart',
      { conversationId: cliId, workspacePaths: [ws], cwd: ws },
      dataDir,
      { PLUGIN_DATA: cliPluginData }
    );

    const store = openStore(dataDir);
    let lockIds = [];
    try {
      const acq = store.acquireFileLocks({
        conversationId: ownerId,
        workspace: ws,
        paths: cliTools.map((t) => t.relPath),
        mode: 'exclusive',
        ttlSec: 300,
        reason: 'CLI 锁拦截测试',
      });
      assert.equal(acq.ok, true);
      assert.equal(acq.acquired.length, 5);
      lockIds = acq.acquired.map((l) => l.lockId);
    } finally {
      store.close();
    }

    // 1. PreToolUse exclusive lock blocking across all 5 CLI tools & path arg keys
    for (const spec of cliTools) {
      const absTarget = path.join(ws, spec.relPath);
      const denied = await runHook(
        'PreToolUse',
        {
          conversationId: cliId,
          workspacePaths: [ws],
          cwd: ws,
          toolCall: { name: spec.tool, args: { [spec.argKey]: absTarget } },
        },
        dataDir,
        { PLUGIN_DATA: cliPluginData }
      );
      assert.equal(denied.json.decision, 'deny', `${spec.tool} (${spec.argKey}) should be blocked by exclusive lock`);
      assert.ok(denied.json.reason.includes('[SessionSync 文件锁拦截]'));
      assert.ok(denied.json.reason.includes(spec.relPath));
    }

    // Release locks -> PreToolUse allows and PostToolUse tracks all 5 edited files
    const storeRel = openStore(dataDir);
    try {
      for (const lockId of lockIds) {
        assert.equal(storeRel.releaseFileLocks({ conversationId: ownerId, lockId }).releasedCount, 1);
      }
    } finally {
      storeRel.close();
    }

    for (const spec of cliTools) {
      const absTarget = path.join(ws, spec.relPath);
      const allowed = await runHook(
        'PreToolUse',
        {
          conversationId: cliId,
          workspacePaths: [ws],
          cwd: ws,
          toolCall: { name: spec.tool, args: { [spec.argKey]: absTarget } },
        },
        dataDir,
        { PLUGIN_DATA: cliPluginData }
      );
      assert.deepStrictEqual(allowed.json, { decision: 'allow' });

      const post = await runHook(
        'PostToolUse',
        {
          conversationId: cliId,
          workspacePaths: [ws],
          cwd: ws,
          toolCall: { name: spec.tool, args: { [spec.argKey]: absTarget } },
        },
        dataDir,
        { PLUGIN_DATA: cliPluginData }
      );
      assert.deepStrictEqual(post.json, {});
    }

    const storeCheck = openStore(dataDir);
    try {
      const cliSess = storeCheck.getSession(cliId);
      assert.ok(cliSess);
      for (const spec of cliTools) {
        assert.ok(
          cliSess.lastEditedFiles.includes(spec.relPath),
          `lastEditedFiles should track ${spec.relPath}, got ${JSON.stringify(cliSess.lastEditedFiles)}`
        );
      }
      const wsChannel = cliSess.defaultChannel;
      const peerFeed = storeCheck.readMessages({
        conversationId: ownerId,
        channel: wsChannel,
        limit: 20,
        markRead: false,
      });
      const editBodies = peerFeed.messages.filter((m) => m.kind === 'file_edit').map((m) => m.body);
      for (const spec of cliTools) {
        assert.ok(
          editBodies.some((b) => b.includes(spec.relPath)),
          `file_edit broadcast should include ${spec.relPath}`
        );
      }
    } finally {
      storeCheck.close();
    }
  });

  it('detects runtime=cli & cliAutoWake=true via PLUGIN_DATA, preserves explicit cliAutoWake=false across hooks, and honors INIT_ALIAS/INIT_CHANNEL', async () => {
    const dataDir = createTempDir('v3-cli-detect-');
    const ws = path.join(createTempDir('v3-cli-detect-ws-'), 'CliDetectRepo');
    fs.mkdirSync(ws, { recursive: true });
    const fakeHome = createTempDir('v3-cli-home-');
    const cliPluginData = path.join(fakeHome, '.gemini', 'antigravity-cli', 'plugin_data', 'session-sync');

    const sessCli = 'conv-v3-detect-cli';
    const startRes = await runHook(
      'SessionStart',
      { conversationId: sessCli, workspacePaths: [ws], cwd: ws, modelName: 'gemini-cli' },
      dataDir,
      {
        PLUGIN_DATA: cliPluginData,
        SESSION_SYNC_INIT_ALIAS: 'ExtTerminalCLI',
        SESSION_SYNC_INIT_CHANNEL: 'grp:cli-squad',
      }
    );
    const startMsg = assertStrictInjectSteps(startRes.json, 'CLI SessionStart');
    assert.ok(startMsg.includes('alias=ExtTerminalCLI'));
    assert.ok(startMsg.includes('grp:cli-squad'));

    // Stop transitions CLI session with autoWake=true to cli_ready (online)
    const stop1 = await runHook(
      'Stop',
      { conversationId: sessCli, workspacePaths: [ws], cwd: ws, terminationReason: 'NO_TOOL_CALL' },
      dataDir,
      { PLUGIN_DATA: cliPluginData }
    );
    assert.deepStrictEqual(stop1.json, {});

    const store1 = openStore(dataDir);
    try {
      const snap1 = store1.getDashboardSnapshot({});
      const found1 = snap1.sessions.find((s) => s.conversationId === sessCli);
      assert.ok(found1);
      assert.equal(found1.runtime, 'cli');
      assert.equal(found1.alias, 'ExtTerminalCLI');
      assert.ok(found1.channels.includes('grp:cli-squad'));
      assert.equal(found1.cliAutoWake, true);
      assert.equal(found1.runState, 'cli_ready');
      assert.equal(found1.status, 'online');
      assert.equal(found1.isCliReady, true);

      // User explicitly disables autoWake
      const updated = store1.configureCliSession({ conversationId: sessCli, autoWake: false });
      assert.equal(updated.cliAutoWake, false);
    } finally {
      store1.close();
    }

    // Subsequent SessionStart, PreInvocation, PreToolUse, and Stop hooks with antigravity-cli PLUGIN_DATA
    // MUST preserve explicit cliAutoWake: false and keep alias intact
    await runHook(
      'SessionStart',
      { conversationId: sessCli, workspacePaths: [ws], cwd: ws },
      dataDir,
      { PLUGIN_DATA: cliPluginData }
    );
    await runHook(
      'PreInvocation',
      { conversationId: sessCli, workspacePaths: [ws], cwd: ws, invocationNum: 1, lastUserInput: 'check' },
      dataDir,
      { PLUGIN_DATA: cliPluginData }
    );
    await runHook(
      'PreToolUse',
      {
        conversationId: sessCli,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: 'write_to_file', args: { TargetFile: path.join(ws, 'notes.md') } },
      },
      dataDir,
      { PLUGIN_DATA: cliPluginData }
    );
    await runHook(
      'Stop',
      { conversationId: sessCli, workspacePaths: [ws], cwd: ws, terminationReason: 'NO_TOOL_CALL' },
      dataDir,
      { PLUGIN_DATA: cliPluginData }
    );

    const store2 = openStore(dataDir);
    try {
      const snap2 = store2.getDashboardSnapshot({});
      const found2 = snap2.sessions.find((s) => s.conversationId === sessCli);
      assert.ok(found2);
      assert.equal(found2.runtime, 'cli');
      assert.equal(found2.alias, 'ExtTerminalCLI');
      assert.equal(found2.cliAutoWake, false, 'explicit cliAutoWake=false must never be overwritten by hooks');
      assert.equal(found2.runState, 'idle');
      assert.equal(found2.isCliReady, false);
    } finally {
      store2.close();
    }
  });
});

function createMockAgyFixture({ config }) {
  const mockDir = createTempDir('v3-mock-agy-');
  const mockScript = path.join(mockDir, 'mock-agy.mjs');
  const configPath = path.join(mockDir, 'mock-config.json');
  const logPath = path.join(mockDir, 'invocations.ndjson');
  const statePath = path.join(mockDir, 'counters.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...config, logPath, statePath }, null, 2), 'utf8');

  const storeUrl = new URL(`file:///${STORE_MODULE.replace(/\\/g, '/')}`).href;
  const cliRunnerUrl = new URL(`file:///${CLI_RUNNER_MODULE.replace(/\\/g, '/')}`).href;

  const source = `
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore } from ${JSON.stringify(storeUrl)};
import { dispatchAutoWakeForMessage } from ${JSON.stringify(cliRunnerUrl)};

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));

function parseArgs(argv) {
  let resumeId = '';
  let prompt = '';
  let model = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-r' && argv[i + 1]) { resumeId = argv[++i]; continue; }
    if (a === '-p' && argv[i + 1]) { prompt = argv[++i]; continue; }
    if (a === '--model' && argv[i + 1]) { model = argv[++i]; continue; }
  }
  return { resumeId, prompt, model };
}

function nextCounter(key) {
  let counters = {};
  try {
    if (fs.existsSync(cfg.statePath)) {
      counters = JSON.parse(fs.readFileSync(cfg.statePath, 'utf8'));
    }
  } catch {}
  const val = Number(counters[key] || 0) + 1;
  counters[key] = val;
  fs.writeFileSync(cfg.statePath, JSON.stringify(counters), 'utf8');
  return val;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'models') {
    process.stdout.write('mock-model-fast\\tMock Model Fast\\nmock-model-pro\\tMock Model Pro\\n');
    return;
  }

  const { resumeId, prompt, model } = parseArgs(args);
  fs.appendFileSync(cfg.logPath, JSON.stringify({
    pid: process.pid,
    ppid: process.ppid,
    mode: resumeId ? 'wake' : 'spawn',
    resumeId,
    prompt,
    model,
    argv: args,
    runtimeEnv: process.env.SESSION_SYNC_RUNTIME || '',
    cliManagedEnv: process.env.SESSION_SYNC_CLI_MANAGED || '',
    ts: Date.now(),
  }) + '\\n', 'utf8');

  let rule = null;
  if (resumeId && cfg.wakes && cfg.wakes[resumeId]) {
    rule = cfg.wakes[resumeId];
  } else if (!resumeId && cfg.spawns) {
    for (const [alias, spec] of Object.entries(cfg.spawns)) {
      if (prompt.includes('「' + alias + '」')) {
        rule = spec;
        break;
      }
    }
  }

  const cid = resumeId || (rule && rule.cid) || 'conv-mock-default';
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: cid }) + '\\n');
  await delay(60);

  if (rule && rule.slowMs > 0) {
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: cid,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'slow_background_op',
        tool_info: { parameters: { waitMs: rule.slowMs } },
      },
    }) + '\\n');
    if (rule.slowPidFile) {
      fs.writeFileSync(rule.slowPidFile, JSON.stringify({ mockPid: process.pid, workerPid: process.ppid }), 'utf8');
    }
    const keepAlive = setInterval(() => {}, 500);
    await delay(rule.slowMs);
    clearInterval(keepAlive);
  }

  const toolName = resumeId ? 'mcp_session-sync_bus_sync_read' : 'read_file';
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: cid,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: toolName,
      tool_info: { parameters: { mode: resumeId ? 'wake' : 'spawn' } },
    },
  }) + '\\n');
  await delay(15);
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: cid,
      step_type: 'tool',
      state: 'DONE',
      duration_seconds: 0.02,
      tool_name: toolName,
      tool_info: { output: 'ok' },
    },
  }) + '\\n');

  let finalResponse = (rule && rule.replyText) || 'MOCK_DEFAULT_REPLY';
  const isHumanRecovery = prompt.includes('HUMAN_RESUME_AFTER_GUARD');
  const shouldPing = Boolean(
    rule &&
    rule.pingTarget &&
    !isHumanRecovery &&
    (!rule.pingOn || prompt.includes(rule.pingOn) || prompt.includes('hop #'))
  );
  if (shouldPing) {
    const seqNum = nextCounter(cid);
    if (seqNum <= (rule.maxSends || 15)) {
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: cid,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_name: 'mcp_session-sync_bus_sync_publish',
          tool_info: { parameters: { to: rule.pingTarget } },
        },
      }) + '\\n');
      const store = openStore(process.env.SESSION_SYNC_DATA_DIR);
      try {
        const pub = store.publishMessage({
          conversationId: cid,
          channel: rule.channel || undefined,
          body: '@' + rule.pingTarget + ' hop #' + seqNum,
          to: rule.pingTarget,
          kind: 'msg',
        });
        dispatchAutoWakeForMessage({ store, message: pub });
      } finally {
        store.close();
      }
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: cid,
          step_type: 'tool',
          state: 'DONE',
          duration_seconds: 0.02,
          tool_name: 'mcp_session-sync_bus_sync_publish',
          tool_info: { output: 'published' },
        },
      }) + '\\n');
    }
  } else if (isHumanRecovery) {
    finalResponse = 'HUMAN_RESUME_ACK';
  }

  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: cid,
      step_type: 'agent_response',
      text_delta: finalResponse,
    },
  }) + '\\n');

  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      status: 'SUCCESS',
      conversation_id: cid,
      response: finalResponse,
      duration_seconds: 0.12,
      usage: { total_tokens: 42 },
    },
  }) + '\\n');
}

void main();
`;
  fs.writeFileSync(mockScript, source, 'utf8');
  return { mockDir, mockScript, logPath };
}

function readMockInvocations(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe('v3.0 Mock agy CLI Detached Worker & Auto-Wake Suite', () => {
  it('supports cli.mjs spawn -> NDJSON stream -> cli_ready -> cli.mjs send auto-wake (-r <id>) -> delivered cursor + cli_events + auto-reply fallback', async () => {
    const dataDir = createTempDir('v3-mock-spawn-');
    const ws = path.join(createTempDir('v3-mock-spawn-ws-'), 'SpawnWakeRepo');
    fs.mkdirSync(ws, { recursive: true });
    const wsChan = deriveDefaultChannel(ws, ws);
    const cidAlpha = 'conv-mock-alpha-1001';

    const { mockScript, logPath } = createMockAgyFixture({
      config: {
        spawns: {
          WorkerAlpha: {
            cid: cidAlpha,
            replyText: 'SPAWN_FALLBACK_DONE',
          },
        },
        wakes: {
          [cidAlpha]: {
            replyText: 'AUTO_FALLBACK_WAKE_REPLY',
          },
        },
      },
    });
    const extraEnv = { SESSION_SYNC_AGY_BIN: mockScript };

    const spawnRes = await runCli(
      [
        'spawn',
        '--alias',
        'WorkerAlpha',
        '--cwd',
        ws,
        '--channel',
        wsChan,
        '--model',
        'mock-model-fast',
        '--prompt',
        'Initial boot task',
      ],
      dataDir,
      extraEnv
    );
    assert.equal(spawnRes.ok, true);
    if (spawnRes.workerPid > 0) activeWorkerPids.add(spawnRes.workerPid);

    const readyRow = await waitForCondition(
      async () => {
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sess = ps.sessions.find((s) => s.conversationId === cidAlpha);
        if (sess && sess.runState === 'cli_ready' && sess.activePid === 0 && ps.activeCliJobs.length === 0) {
          return sess;
        }
        return null;
      },
      { timeoutMs: 8000, intervalMs: 80, label: 'WorkerAlpha spawn -> cli_ready' }
    );
    assert.equal(readyRow.alias, 'WorkerAlpha');
    assert.equal(readyRow.runtime, 'cli');
    assert.equal(readyRow.cliManaged, true);
    assert.equal(readyRow.cliAutoWake, true);

    const spawnLogs = await runCli(['logs', 'WorkerAlpha'], dataDir, extraEnv);
    const spawnKinds = spawnLogs.events.map((e) => e.kind);
    assert.ok(spawnKinds.includes('init'));
    assert.ok(spawnKinds.includes('tool_start'));
    assert.ok(spawnKinds.includes('tool_done'));
    assert.ok(spawnKinds.includes('result'));

    // Auto-reply fallback published SPAWN_FALLBACK_DONE when mock omitted sync_publish
    const storeBeforeWake = openStore(dataDir);
    try {
      const snap = storeBeforeWake.getDashboardSnapshot({ channel: wsChan });
      assert.ok(snap.messages.some((m) => m.senderId === cidAlpha && m.body === 'SPAWN_FALLBACK_DONE'));
    } finally {
      storeBeforeWake.close();
    }

    // Human send without explicit --channel routes to WorkerAlpha's channel without polluting sessions
    const sendRes = await runCli(
      [
        'send',
        '--from',
        'human-ui',
        '--alias',
        '人工调度',
        '--to',
        'WorkerAlpha',
        '--priority',
        'urgent',
        '--message',
        'WAKE_UP_ALPHA',
      ],
      dataDir,
      extraEnv
    );
    assert.equal(sendRes.senderId, 'human-ui');
    assert.equal(sendRes.channel, wsChan);
    assert.deepStrictEqual(sendRes.autoWake.wokenIds, [cidAlpha]);

    // Wait for detached wake (-r cidAlpha) to complete and return to cli_ready
    await waitForCondition(
      async () => {
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sess = ps.sessions.find((s) => s.conversationId === cidAlpha);
        const logs = await runCli(['logs', cidAlpha], dataDir, extraEnv);
        const hasWakeInit = logs.events.some((e) => e.kind === 'wake_init');
        const hasWakeReply = logs.events.some((e) => e.kind === 'result' && e.detail === 'AUTO_FALLBACK_WAKE_REPLY');
        if (sess && sess.runState === 'cli_ready' && sess.activePid === 0 && hasWakeInit && hasWakeReply) {
          return true;
        }
        return false;
      },
      { timeoutMs: 8000, intervalMs: 80, label: 'WorkerAlpha auto-wake completion' }
    );

    const invocations = readMockInvocations(logPath);
    assert.equal(invocations.length, 2);
    assert.equal(invocations[0].mode, 'spawn');
    assert.equal(invocations[0].model, 'mock-model-fast');
    assert.equal(invocations[1].mode, 'wake');
    assert.equal(invocations[1].resumeId, cidAlpha);
    assert.ok(invocations[1].prompt.includes('WAKE_UP_ALPHA'));

    const storeAfterWake = openStore(dataDir);
    try {
      const snap = storeAfterWake.getDashboardSnapshot({ channel: wsChan });
      assert.equal(snap.sessions.some((s) => s.conversationId === 'human-ui'), false, 'zero human-ui session pollution');
      const humanMsg = snap.messages.find((m) => m.seq === sendRes.seq);
      assert.ok(humanMsg);
      assert.equal(humanMsg.delivery.state, 'delivered', 'wake onInit must advance cursor to delivered');
      const fallbackReply = snap.messages.find(
        (m) => m.senderId === cidAlpha && m.body === 'AUTO_FALLBACK_WAKE_REPLY'
      );
      assert.ok(fallbackReply, 'auto-reply fallback must publish final result when mock omits sync_publish');
    } finally {
      storeAfterWake.close();
    }
  });

  it('chains peer @mention wakeups (WorkerA -> WorkerB), enforces 6-hop loop guard on hop 7, and recovers on human instruction', async () => {
    const dataDir = createTempDir('v3-mock-chain-');
    const ws = path.join(createTempDir('v3-mock-chain-ws-'), 'ChainGuardRepo');
    fs.mkdirSync(ws, { recursive: true });
    const wsChan = deriveDefaultChannel(ws, ws);
    const cidA = 'conv-mock-chain-a';
    const cidB = 'conv-mock-chain-b';

    const { mockScript, logPath } = createMockAgyFixture({
      config: {
        spawns: {
          WorkerA: { cid: cidA, replyText: 'WORKER_A_READY' },
          WorkerB: { cid: cidB, replyText: 'WORKER_B_READY' },
        },
        wakes: {
          [cidA]: { pingTarget: 'WorkerB', pingOn: 'START_PINGPONG', channel: wsChan, replyText: 'A_PING_SENT' },
          [cidB]: { pingTarget: 'WorkerA', pingOn: 'START_PINGPONG', channel: wsChan, replyText: 'B_PONG_SENT' },
        },
      },
    });
    const extraEnv = { SESSION_SYNC_AGY_BIN: mockScript };

    const spawnA = await runCli(
      ['spawn', '--alias', 'WorkerA', '--cwd', ws, '--channel', wsChan, '--prompt', 'Boot A'],
      dataDir,
      extraEnv
    );
    if (spawnA.workerPid > 0) activeWorkerPids.add(spawnA.workerPid);

    await waitForCondition(
      async () => {
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sA = ps.sessions.find((s) => s.conversationId === cidA);
        return Boolean(sA && sA.runState === 'cli_ready' && sA.activePid === 0 && ps.activeCliJobs.length === 0);
      },
      { timeoutMs: 8000, intervalMs: 80, label: 'WorkerA ready' }
    );

    const spawnB = await runCli(
      ['spawn', '--alias', 'WorkerB', '--cwd', ws, '--channel', wsChan, '--prompt', 'Boot B'],
      dataDir,
      extraEnv
    );
    if (spawnB.workerPid > 0) activeWorkerPids.add(spawnB.workerPid);

    await waitForCondition(
      async () => {
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sA = ps.sessions.find((s) => s.conversationId === cidA);
        const sB = ps.sessions.find((s) => s.conversationId === cidB);
        return Boolean(
          sA && sB &&
          sA.runState === 'cli_ready' && sA.activePid === 0 &&
          sB.runState === 'cli_ready' && sB.activePid === 0 &&
          ps.activeCliJobs.length === 0
        );
      },
      { timeoutMs: 8000, intervalMs: 80, label: 'WorkerA & WorkerB ready' }
    );

    // Kick off chained peer @mention ping-pong from human
    const kickoff = await runCli(
      [
        'send',
        '--from',
        'human-ui',
        '--alias',
        '人工调度',
        '--channel',
        wsChan,
        '--to',
        'WorkerA',
        '--priority',
        'urgent',
        '--message',
        'START_PINGPONG',
      ],
      dataDir,
      extraEnv
    );
    assert.deepStrictEqual(kickoff.autoWake.wokenIds, [cidA]);

    // Wait until loop guard trips on hop 7 and both workers settle idle (cli_ready)
    await waitForCondition(
      async () => {
        const status = await runCli(['status'], dataDir, extraEnv);
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sA = ps.sessions.find((s) => s.conversationId === cidA);
        const sB = ps.sessions.find((s) => s.conversationId === cidB);
        const guardMsg = (status.recentMessages || []).find(
          (m) => m.kind === 'status' && m.body.includes('⏸ 自动协同已连续往返 6 轮')
        );
        if (
          guardMsg &&
          sA && sA.runState === 'cli_ready' && sA.activePid === 0 &&
          sB && sB.runState === 'cli_ready' && sB.activePid === 0
        ) {
          return guardMsg;
        }
        return null;
      },
      { timeoutMs: 14000, intervalMs: 100, label: '6-hop loop guard throttling' }
    );

    const invocationsBeforeResume = readMockInvocations(logPath);
    const wakeCallsA = invocationsBeforeResume.filter((x) => x.mode === 'wake' && x.resumeId === cidA);
    const wakeCallsB = invocationsBeforeResume.filter((x) => x.mode === 'wake' && x.resumeId === cidB);
    assert.equal(
      wakeCallsA.length,
      7,
      `WorkerA wakes 1 (human) + 6 (hops from B); B wakes=${wakeCallsB.length}; A prompts=${JSON.stringify(wakeCallsA.map((w) => w.prompt))}`
    );
    assert.equal(wakeCallsB.length, 6, 'WorkerB must be throttled on hop 7 and only wake 6 times');

    const storeCheck = openStore(dataDir);
    try {
      const sB = storeCheck.getSession(cidB);
      assert.equal(sB.cliChainDepth, 7);
    } finally {
      storeCheck.close();
    }

    // Human instruction resets loop guard and resumes WorkerB cleanly
    const resumeSend = await runCli(
      [
        'send',
        '--from',
        'human-ui',
        '--alias',
        '人工调度',
        '--channel',
        wsChan,
        '--to',
        'WorkerB',
        '--priority',
        'urgent',
        '--message',
        'HUMAN_RESUME_AFTER_GUARD',
      ],
      dataDir,
      extraEnv
    );
    assert.deepStrictEqual(resumeSend.autoWake.wokenIds, [cidB]);

    await waitForCondition(
      async () => {
        const logsB = await runCli(['logs', cidB], dataDir, extraEnv);
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sB = ps.sessions.find((s) => s.conversationId === cidB);
        const hasAck = logsB.events.some((e) => e.kind === 'result' && e.detail === 'HUMAN_RESUME_ACK');
        return Boolean(hasAck && sB && sB.runState === 'cli_ready' && sB.activePid === 0);
      },
      { timeoutMs: 8000, intervalMs: 80, label: 'human resume after 6-hop guard' }
    );

    const storeRecovered = openStore(dataDir);
    try {
      const sB = storeRecovered.getSession(cidB);
      assert.equal(sB.cliChainDepth, 0, 'human message must reset cliChainDepth to 0');
    } finally {
      storeRecovered.close();
    }
  });

  it('cli.mjs stop cleanly terminates an active slow mock turn with 0 leaked worker PIDs and allows subsequent wakeup', async () => {
    const dataDir = createTempDir('v3-mock-stop-');
    const ws = path.join(createTempDir('v3-mock-stop-ws-'), 'StopSlowRepo');
    fs.mkdirSync(ws, { recursive: true });
    const wsChan = deriveDefaultChannel(ws, ws);
    const cidSlow = 'conv-mock-slow-stop';
    const slowPidFile = path.join(createTempDir('v3-mock-pid-'), 'slow-pid.json');

    const { mockScript } = createMockAgyFixture({
      config: {
        spawns: {
          SlowWorker: {
            cid: cidSlow,
            slowMs: 30000,
            slowPidFile,
            replyText: 'SHOULD_NOT_FINISH',
          },
        },
        wakes: {
          [cidSlow]: {
            replyText: 'RECOVERED_AFTER_STOP',
          },
        },
      },
    });
    const extraEnv = { SESSION_SYNC_AGY_BIN: mockScript };

    const spawnRes = await runCli(
      ['spawn', '--alias', 'SlowWorker', '--cwd', ws, '--channel', wsChan, '--prompt', '[SLOW_TURN] wait 30s'],
      dataDir,
      extraEnv
    );
    assert.equal(spawnRes.ok, true);
    if (spawnRes.workerPid > 0) activeWorkerPids.add(spawnRes.workerPid);

    const activeState = await waitForCondition(
      async () => {
        if (!fs.existsSync(slowPidFile)) return null;
        const pidInfo = JSON.parse(fs.readFileSync(slowPidFile, 'utf8'));
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sess = ps.sessions.find((s) => s.conversationId === cidSlow);
        if (sess && sess.runState === 'running' && sess.activePid > 0 && isPidAlive(pidInfo.mockPid)) {
          return { sess, pidInfo };
        }
        return null;
      },
      { timeoutMs: 8000, intervalMs: 80, label: 'SlowWorker running with live mock PID' }
    );

    const { workerPid, mockPid } = activeState.pidInfo;
    activeWorkerPids.add(workerPid);
    activeWorkerPids.add(mockPid);
    assert.equal(activeState.sess.activePid, workerPid);
    assert.equal(isPidAlive(workerPid), true);
    assert.equal(isPidAlive(mockPid), true);

    const stopRes = await runCli(['stop', 'SlowWorker'], dataDir, extraEnv);
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.pid, workerPid);

    await waitForCondition(
      async () => !isPidAlive(workerPid) && !isPidAlive(mockPid),
      { timeoutMs: 4000, intervalMs: 50, label: 'workerPid & mockPid termination' }
    );
    activeWorkerPids.delete(workerPid);
    activeWorkerPids.delete(mockPid);

    const psAfterStop = await runCli(['ps'], dataDir, extraEnv);
    const stoppedSess = psAfterStop.sessions.find((s) => s.conversationId === cidSlow);
    assert.ok(stoppedSess);
    assert.equal(stoppedSess.activePid, 0);
    assert.equal(stoppedSess.runState, 'cli_ready');
    assert.equal(stoppedSess.lastStep, '⏹ 已手动停止执行');
    assert.equal(psAfterStop.activeCliJobs.length, 0);

    const logsAfterStop = await runCli(['logs', 'SlowWorker'], dataDir, extraEnv);
    assert.ok(logsAfterStop.events.some((e) => e.kind === 'stopped' && e.summary.includes('⏹ 已手动停止执行')));

    // Confirm stopped worker remains wakeable by subsequent instructions
    const wakeAfterStop = await runCli(
      [
        'send',
        '--from',
        'human-ui',
        '--alias',
        '人工调度',
        '--to',
        'SlowWorker',
        '--priority',
        'urgent',
        '--message',
        'AFTER_STOP_WAKE',
      ],
      dataDir,
      extraEnv
    );
    assert.deepStrictEqual(wakeAfterStop.autoWake.wokenIds, [cidSlow]);

    await waitForCondition(
      async () => {
        const ps = await runCli(['ps'], dataDir, extraEnv);
        const sess = ps.sessions.find((s) => s.conversationId === cidSlow);
        const logs = await runCli(['logs', cidSlow], dataDir, extraEnv);
        const recovered = logs.events.some((e) => e.kind === 'result' && e.detail === 'RECOVERED_AFTER_STOP');
        return Boolean(recovered && sess && sess.runState === 'cli_ready' && sess.activePid === 0);
      },
      { timeoutMs: 8000, intervalMs: 80, label: 'SlowWorker recovery after stop' }
    );
  });
});


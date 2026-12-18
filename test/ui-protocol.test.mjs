import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isPidAlive, killProcessTree } from '../lib/cli-runner.mjs';
import { normalizeWorkspaceKey } from '../lib/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'hook.mjs');
const MCP_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
const CLI_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'cli.mjs');
const INSTALL_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'install.mjs');

const EXPECTED_RUNTIME_FILES = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'README.md',
  'dist/dashboard.html',
  'scripts/mcp-server.mjs',
  'scripts/hook.mjs',
  'scripts/cli.mjs',
  'rules/AGENTS.md',
  'skills/session-sync/SKILL.md',
  'lib/cli-runner.mjs',
  'lib/mcp-stdio.mjs',
  'lib/store.mjs',
];

const EXPECTED_DEV_ONLY_PATHS = [
  'test',
  'ui',
  'node_modules',
  'package.json',
  'package-lock.json',
  '.gitignore',
  'LICENSE',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  '.github',
  'docs',
  'scripts/install.mjs',
  'scripts/build-ui.mjs',
];

const tempDirs = [];
const activeWatchChildren = new Set();
const trackedCliPids = new Set();

function createTempDir(prefix = 'session-sync-ui-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildIsolatedEnv(dataDir, extraEnv = {}) {
  const env = { ...process.env };
  delete env.PLUGIN_DATA;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.SESSION_SYNC_DASHBOARD_HTML;
  delete env.SESSION_SYNC_AGY_BIN;
  delete env.SESSION_SYNC_CLI_SUMMARY_DB;
  delete env.SESSION_SYNC_SKIP_MODEL_PROBE;
  delete env.SESSION_SYNC_DISABLE_AUTO_WAKE;
  delete env.SESSION_SYNC_RUNTIME;
  delete env.SESSION_SYNC_CLI_MANAGED;
  delete env.SESSION_SYNC_INIT_ALIAS;
  delete env.SESSION_SYNC_INIT_CHANNEL;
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
  return JSON.parse(trimmed);
}

async function runCli(cliArgs, dataDir, extraEnv = {}) {
  const res = await runNodeScript([CLI_SCRIPT, ...cliArgs], { dataDir, extraEnv });
  assert.equal(res.code, 0, `cli ${cliArgs.join(' ')} exited with ${res.code}: stderr=${res.stderr}`);
  assert.equal(res.stderr.trim(), '', `cli emitted unexpected stderr: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function spawnWatchProcess(cliArgs, { dataDir, extraEnv = {}, timeoutMs = 15000 } = {}) {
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
        resolve({ code, signal, stdout, stderr });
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

function collectRelFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectRelFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, abs).replace(/\\/g, '/'));
    }
  }
  return out;
}

function createMockAgyFixture(dir) {
  const mockAgyPath = path.join(dir, 'mock-agy.mjs');
  const traceFile = path.join(dir, 'mock-agy-trace.jsonl');
  const script = `import crypto from 'node:crypto';
import fs from 'node:fs';

const args = process.argv.slice(2);
const traceFile = process.env.MOCK_AGY_TRACE_FILE || '';
const appendTrace = (entry) => {
  if (!traceFile) return;
  fs.appendFileSync(traceFile, JSON.stringify({ ...entry, pid: process.pid, ts: Date.now() }) + '\\n', 'utf8');
};

if (args[0] === 'models') {
  appendTrace({ cmd: 'models', args, cwd: process.cwd() });
  process.stdout.write([
    'Fetching models...',
    'gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)',
    'gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)',
    'claude-sonnet-4\\tClaude Sonnet 4',
    '',
  ].join('\\n'));
} else {
  let resumeId = '';
  let prompt = '';
  let model = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-r' && args[i + 1]) {
      resumeId = args[++i];
    } else if (args[i] === '-p' && args[i + 1]) {
      prompt = args[++i];
    } else if (args[i] === '--model' && args[i + 1]) {
      model = args[++i];
    }
  }
  const cid = resumeId || ('cli-mock-' + crypto.randomBytes(4).toString('hex'));
  appendTrace({
    cmd: 'turn',
    cid,
    resumeId,
    model,
    args,
    cwd: process.cwd(),
    runtime: process.env.SESSION_SYNC_RUNTIME || '',
    cliManaged: process.env.SESSION_SYNC_CLI_MANAGED || '',
    dataDir: process.env.SESSION_SYNC_DATA_DIR || '',
  });

  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: cid }) + '\\n');

  if (prompt.includes('[[SLOW_TURN]]')) {
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: cid,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'mcp_session-sync_bus_sync_read',
        tool_info: { name: 'sync_read', parameters: { unreadOnly: true } },
      },
    }) + '\\n');
    const keepAlive = setTimeout(() => {}, 25000);
    const stopNow = () => {
      clearTimeout(keepAlive);
      process.exit(0);
    };
    process.on('SIGTERM', stopNow);
    process.on('SIGINT', stopNow);
    if (process.platform === 'win32') {
      process.on('SIGBREAK', stopNow);
    }
  } else {
    const echoMatches = [...prompt.matchAll(/\\[\\[ECHO:([^\\]\\s]+)\\]\\]/g)];
    const echoTag = echoMatches.at(-1)?.[1] || '';
    const responseText = echoTag
      ? ('MOCK_REPLY:' + echoTag + ':' + cid.slice(0, 8))
      : (resumeId ? ('MOCK_WAKE_OK:' + cid.slice(0, 8)) : ('MOCK_SPAWN_OK:' + cid.slice(0, 8)));

    const lines = [
      {
        event: 'step_update',
        step_update: {
          conversation_id: cid,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_name: 'mcp_session-sync_bus_sync_read',
          tool_info: { name: 'sync_read', parameters: { unreadOnly: true } },
        },
      },
      {
        event: 'step_update',
        step_update: {
          conversation_id: cid,
          step_type: 'tool',
          state: 'DONE',
          duration_seconds: 0.12,
          tool_name: 'mcp_session-sync_bus_sync_read',
          tool_info: { name: 'sync_read', output: 'ok' },
        },
      },
      {
        event: 'step_update',
        step_update: {
          conversation_id: cid,
          step_type: 'agent_response',
          text_delta: responseText,
        },
      },
      {
        event: 'result',
        result: {
          conversation_id: cid,
          status: 'SUCCESS',
          response: responseText,
          duration_seconds: 0.15,
          usage: { total_tokens: 42 },
        },
      },
    ];
    process.stdout.write(lines.map((item) => JSON.stringify(item)).join('\\n') + '\\n');
  }
}
`;
  fs.writeFileSync(mockAgyPath, script, 'utf8');
  return { mockAgyPath, traceFile };
}

function readMockTrace(traceFile) {
  if (!traceFile || !fs.existsSync(traceFile)) return [];
  const raw = fs.readFileSync(traceFile, 'utf8');
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // ignore partial line during concurrent write
    }
  }
  return rows;
}

function createCliSummaryDbFixture(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        app_data_dir TEXT,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        parent_conversation_id TEXT,
        killed INTEGER DEFAULT 0
      );
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, app_data_dir, title, preview, step_count,
        last_modified_time, workspace_uris, status, parent_conversation_id, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      ins.run(
        r.conversation_id,
        r.app_data_dir ?? 'antigravity-cli',
        r.title ?? '',
        r.preview ?? '',
        r.step_count ?? 0,
        r.last_modified_time ?? '',
        r.workspace_uris ?? '',
        r.status ?? 'IDLE',
        r.parent_conversation_id ?? null,
        r.killed ?? 0
      );
    }
  } finally {
    db.close();
  }
}

async function trackAndVerifyNoStrayCliProcesses(dataDir, traceFile) {
  const traceRows = readMockTrace(traceFile);
  for (const row of traceRows) {
    if (Number.isInteger(row?.pid) && row.pid > 0) {
      trackedCliPids.add(row.pid);
    }
  }
  const dbPath = path.join(dataDir, 'sync.db');
  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const row of db.prepare('SELECT cli_active_pid FROM sessions WHERE cli_active_pid > 0').all()) {
        trackedCliPids.add(Number(row.cli_active_pid));
      }
      for (const row of db.prepare('SELECT pid FROM cli_jobs WHERE pid > 0').all()) {
        trackedCliPids.add(Number(row.pid));
      }
    } finally {
      db.close();
    }
  }
  await waitForCondition(() => {
    for (const pid of trackedCliPids) {
      if (isPidAlive(pid)) return false;
    }
    return true;
  }, { timeoutMs: 6000, intervalMs: 50, label: 'all CLI worker and mock-agy PIDs to exit' });
}

class McpStdioClient {
  constructor(dataDir, framing = 'ndjson', extraEnv = {}) {
    this.framing = framing;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.buffer = Buffer.alloc(0);

    this.child = spawn(process.execPath, ['--no-warnings', MCP_SCRIPT], {
      cwd: PLUGIN_ROOT,
      env: buildIsolatedEnv(dataDir, extraEnv),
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
    }
  }

  #writeFrame(obj) {
    const serialized = JSON.stringify(obj);
    if (this.framing === 'content-length') {
      const byteLen = Buffer.byteLength(serialized, 'utf8');
      this.child.stdin.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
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

  async initialize() {
    const initResp = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'ui-protocol-test', version: '1.0.0' },
    });
    assert.equal(initResp.error, undefined, `initialize returned error: ${JSON.stringify(initResp.error)}`);
    this.notify('notifications/initialized', {});
    return initResp.result;
  }

  async callTool(name, args = {}) {
    const resp = await this.request('tools/call', { name, arguments: args });
    assert.equal(resp.error, undefined, `tools/call ${name} returned JSON-RPC error: ${JSON.stringify(resp.error)}`);
    assert.ok(resp.result, `tools/call ${name} missing result`);
    const text = resp.result.content?.[0]?.text ?? '';
    return {
      raw: resp,
      result: resp.result,
      isError: Boolean(resp.result.isError),
      text,
      structuredContent: resp.result.structuredContent,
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

  for (const pid of trackedCliPids) {
    if (isPidAlive(pid)) {
      killProcessTree(pid);
    }
  }
  trackedCliPids.clear();

  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle release delays during test cleanup
    }
  }
});

describe('MCP App protocol, resources, and UI tools suite', () => {
  it('advertises resources capability, registers 10 eager agent tools + sync_dashboard + 26 app_* tools (37 total), and serves self-contained Chinese dashboard HTML', async () => {
    const dataDir = createTempDir('ui-proto-meta-');
    const client = new McpStdioClient(dataDir, 'ndjson');
    try {
      const init = await client.initialize();
      assert.equal(init.serverInfo?.version, '3.1.0');
      assert.ok(init.capabilities && typeof init.capabilities.tools === 'object', 'capabilities.tools must be advertised');
      assert.ok(init.capabilities && typeof init.capabilities.resources === 'object', 'capabilities.resources must be advertised');

      const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
      const pkgJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
      assert.equal(pluginJson.version, '3.1.0');
      assert.equal(pkgJson.version, '3.1.0');

      const mcpConfig = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
      const eagerTools = mcpConfig?.mcpServers?.bus?.tools || {};

      const listToolsResp = await client.request('tools/list', {});
      assert.equal(listToolsResp.error, undefined);
      const tools = listToolsResp.result.tools;
      const byName = new Map(tools.map((t) => [t.name, t]));

      const expectedAgentTools = [
        'sync_join',
        'sync_leave',
        'sync_publish',
        'sync_read',
        'sync_sessions',
        'sync_topic',
        'sync_lock',
        'sync_ack',
        'sync_search',
        'sync_task',
      ];
      for (const name of expectedAgentTools) {
        assert.ok(byName.has(name), `missing model-visible tool ${name}`);
        assert.equal(eagerTools[name]?.eager, true, `mcp_config.json must declare ${name} eager: true`);
        const visibility = byName.get(name)._meta?.ui?.visibility;
        if (Array.isArray(visibility)) {
          assert.ok(visibility.includes('model'), `model tool ${name} must remain visible to model`);
        }
      }
      assert.equal(Object.keys(eagerTools).length, 10, 'mcp_config.json must declare exact 10 eager sync_* tools');

      const dashboardTool = byName.get('sync_dashboard');
      assert.ok(dashboardTool, 'missing sync_dashboard tool');
      assert.equal(dashboardTool.title, 'Session Sync');
      assert.equal(dashboardTool._meta?.ui?.resourceUri, 'ui://session-sync/dashboard.html');
      assert.deepStrictEqual(dashboardTool.inputSchema?.required ?? [], [], 'sync_dashboard must accept {} with no required args');

      const entrypoints = dashboardTool._meta?.['com.google.antigravity/ui']?.entrypoints;
      assert.ok(Array.isArray(entrypoints), 'sync_dashboard must declare com.google.antigravity/ui entrypoints');
      const auxPane = entrypoints.find((e) => e.type === 'aux_pane');
      const globalEntry = entrypoints.find((e) => e.type === 'global');
      assert.ok(auxPane, 'sync_dashboard must declare aux_pane entrypoint');
      assert.equal(auxPane.hideFloatingComposer, true, 'aux_pane entrypoint must set hideFloatingComposer: true');
      assert.ok(globalEntry, 'sync_dashboard must declare global entrypoint');

      const expectedAppTools = [
        'app_get_snapshot',
        'app_post_message',
        'app_rename_session',
        'app_clear_channel',
        'app_create_channel',
        'app_set_channel_members',
        'app_create_topic',
        'app_set_topic_members',
        'app_update_topic',
        'app_stop_watch',
        'app_release_lock',
        'app_search',
        'app_ack_message',
        'app_create_task',
        'app_update_task',
        'app_delete_task',
        'app_set_ui_pref',
        'app_acquire_lock',
        'app_apply_playbook',
        'app_cli_environment',
        'app_discover_cli_sessions',
        'app_spawn_cli_worker',
        'app_import_cli_session',
        'app_configure_cli_session',
        'app_stop_cli_worker',
        'app_get_cli_logs',
      ];
      for (const appToolName of expectedAppTools) {
        const tool = byName.get(appToolName);
        assert.ok(tool, `missing app-only tool ${appToolName}`);
        assert.deepStrictEqual(tool._meta?.ui?.visibility, ['app'], `${appToolName} must set _meta.ui.visibility: ['app']`);
      }
      assert.equal(tools.filter((t) => t.name.startsWith('app_')).length, 26, 'must expose exact 26 app_* tools');
      assert.equal(tools.length, 37, 'must expose exact 37 tools total (10 agent + sync_dashboard + 26 app_*)');
      assert.deepStrictEqual(byName.get('app_stop_watch')?.inputSchema?.required, ['conversationId']);
      assert.deepStrictEqual(byName.get('app_import_cli_session')?.inputSchema?.required, ['conversationId']);
      assert.deepStrictEqual(byName.get('app_configure_cli_session')?.inputSchema?.required, ['conversationId']);

      const listResResp = await client.request('resources/list', {});
      assert.equal(listResResp.error, undefined);
      const resources = listResResp.result.resources;
      assert.ok(Array.isArray(resources));
      const dashRes = resources.find((r) => r.uri === 'ui://session-sync/dashboard.html');
      assert.ok(dashRes, 'resources/list must include ui://session-sync/dashboard.html');
      assert.equal(dashRes.mimeType, 'text/html;profile=mcp-app');

      const readResResp = await client.request('resources/read', { uri: 'ui://session-sync/dashboard.html' });
      assert.equal(readResResp.error, undefined);
      const content = readResResp.result.contents?.[0];
      assert.ok(content, 'resources/read must return contents[0]');
      assert.equal(content.uri, 'ui://session-sync/dashboard.html');
      assert.equal(content.mimeType, 'text/html;profile=mcp-app');
      assert.equal(typeof content.text, 'string');
      const htmlBytes = Buffer.byteLength(content.text, 'utf8');
      assert.ok(htmlBytes > 0 && htmlBytes < 10 * 1024 * 1024, `dashboard HTML size must be 0 < bytes < 10 MiB (got ${htmlBytes})`);
      assert.equal(/<script\b[^>]*\bsrc\s*=/i.test(content.text), false, 'dashboard HTML must have zero external <script src=...>');
      assert.equal(/<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*\bhref\s*=/i.test(content.text), false, 'dashboard HTML must have zero external stylesheet href');
      assert.equal(/<link\b[^>]*\bhref\s*=[^>]*\brel\s*=\s*["']?stylesheet/i.test(content.text), false, 'dashboard HTML must have zero external stylesheet href');
      assert.ok(content.text.includes('多会话同步控制台'), 'dashboard HTML must contain Chinese marker 多会话同步控制台');

      const missingResResp = await client.request('resources/read', { uri: 'ui://session-sync/unknown-resource.html' });
      assert.equal(missingResResp.result, undefined);
      assert.equal(missingResResp.error?.code, -32602, 'unknown resource URI must return JSON-RPC error -32602');
    } finally {
      await client.close();
    }
  });

  it('supports SESSION_SYNC_DASHBOARD_HTML dev override when set and existing', async () => {
    const dataDir = createTempDir('ui-proto-override-');
    const htmlDir = createTempDir('ui-proto-html-');
    const overridePath = path.join(htmlDir, 'override.html');
    fs.writeFileSync(overridePath, '<!doctype html><html><body><h1>多会话同步控制台-DEV</h1></body></html>', 'utf8');

    const client = new McpStdioClient(dataDir, 'ndjson', {
      SESSION_SYNC_DASHBOARD_HTML: overridePath,
    });
    try {
      await client.initialize();
      const readResp = await client.request('resources/read', { uri: 'ui://session-sync/dashboard.html' });
      assert.equal(readResp.error, undefined);
      assert.ok(readResp.result.contents?.[0]?.text.includes('多会话同步控制台-DEV'));
    } finally {
      await client.close();
    }
  });

  it('sync_dashboard({}) returns content + structuredContent (< 1 MiB) and works over Content-Length UTF-8 framing', async () => {
    const dataDir = createTempDir('ui-proto-launch-');
    const client = new McpStdioClient(dataDir, 'content-length');
    try {
      await client.initialize();

      const readRes = await client.request('resources/read', { uri: 'ui://session-sync/dashboard.html' });
      assert.equal(readRes.error, undefined);
      assert.ok(readRes.result.contents?.[0]?.text.includes('多会话同步控制台'));

      const dash = await client.callTool('sync_dashboard', {});
      assert.equal(dash.isError, false);
      assert.ok(dash.text.length > 0, 'sync_dashboard must return non-empty text content');
      assert.ok(dash.structuredContent && dash.structuredContent.ok === true, 'sync_dashboard must return structuredContent.ok === true');
      assert.equal(dash.structuredContent.incremental, false);
      assert.equal(typeof dash.structuredContent.serverTime, 'number');
      assert.equal(typeof dash.structuredContent.latestSeq, 'number');
      assert.ok(Array.isArray(dash.structuredContent.channels));
      assert.ok(dash.structuredContent.channels.some((c) => c.name === 'global'), 'empty DB snapshot must include global channel');
      assert.ok(Array.isArray(dash.structuredContent.sessions));
      assert.ok(Array.isArray(dash.structuredContent.messages));
      assert.ok(Array.isArray(dash.structuredContent.activeCliJobs));
      assert.deepStrictEqual(dash.structuredContent.uiPrefs, {
        onboardingDismissed: false,
        collapseFileEdits: true,
        hideBlankIdleSessions: false,
        fxEnabled: true,
      });

      const payloadBytes = Buffer.byteLength(JSON.stringify(dash.result), 'utf8');
      assert.ok(payloadBytes < 1024 * 1024, `sync_dashboard CallToolResult must be < 1 MiB (got ${payloadBytes})`);
    } finally {
      await client.close();
    }
  });

  it('app_post_message publishes as human-ui without polluting sessions table and delivers via peer PreInvocation hook', async () => {
    const dataDir = createTempDir('ui-proto-human-');
    const ws = path.join(createTempDir('ui-proto-ws-'), 'CollabRepo');
    fs.mkdirSync(ws, { recursive: true });
    const peerId = 'conv-peer-ui-101';

    const startOut = await runHook('SessionStart', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      modelName: 'flash',
    }, dataDir);
    const startText = assertStrictInjectSteps(startOut, 'SessionStart peer');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:collabrepo-'), `expected ws channel, got ${wsChannel}`);

    const client = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client.initialize();

      const postRes = await client.callTool('app_post_message', {
        channel: wsChannel,
        message: '请立即同步接口契约到前端',
        to: peerId,
        priority: 'urgent',
        kind: 'msg',
      });
      assert.equal(postRes.isError, false);
      const sc = postRes.structuredContent;
      assert.equal(sc?.ok, true);
      assert.equal(sc.published.senderId, 'human-ui');
      assert.equal(sc.published.senderAlias, '人工调度');
      assert.equal(sc.published.channel, wsChannel);
      assert.equal(sc.published.priority, 'urgent');
      assert.ok(sc.published.seq >= 1);
      assert.ok(sc.snapshot.messages.some((m) => m.seq === sc.published.seq && m.senderId === 'human-ui'));

      // Verify human-ui never enters sessions table via app_get_snapshot, sync_sessions, and cli.mjs status
      const snapRes = await client.callTool('app_get_snapshot', {});
      assert.equal(snapRes.structuredContent.sessions.some((s) => s.conversationId === 'human-ui'), false);
      const syncSessRes = await client.callTool('sync_sessions', { conversationId: peerId, workspace: ws });
      const syncSessJson = JSON.parse(syncSessRes.text);
      assert.equal(syncSessJson.sessions.some((s) => s.conversationId === 'human-ui'), false);
    } finally {
      await client.close();
    }

    const cliStatus = await runCli(['status'], dataDir);
    assert.equal(cliStatus.sessions.some((s) => s.conversationId === 'human-ui'), false);
    assert.equal(cliStatus.sessionCount, 1);

    // Peer session picks up human-ui message via PreInvocation hook
    const pre1 = await runHook('PreInvocation', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      invocationNum: 1,
    }, dataDir);
    const injected = assertStrictInjectSteps(pre1, 'Peer PreInvocation receives human-ui message');
    assert.ok(injected.includes(wsChannel));
    assert.ok(injected.includes('人工调度'));
    assert.ok(injected.includes('URGENT'));
    assert.ok(injected.includes('请立即同步接口契约到前端'));

    const pre2 = await runHook('PreInvocation', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      invocationNum: 2,
    }, dataDir);
    assert.deepStrictEqual(pre2, {}, 'second PreInvocation must return {} after cursor advances');
  });

  it('app_get_snapshot (full & incremental sinceSeq), app_rename_session, and app_clear_channel behave accurately', async () => {
    const dataDir = createTempDir('ui-proto-crud-');
    const ws = path.join(createTempDir('ui-proto-ws2-'), 'OpsRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-backend-aaa111';
    const sessTemp = 'conv-temp-bbb222';
    await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);
    await runHook('SessionStart', { conversationId: sessTemp, workspacePaths: [], cwd: '' }, dataDir);

    const client = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client.initialize();

      // Rename sessA (including >48 char trim check) and verify error on missing session
      const renameRes = await client.callTool('app_rename_session', {
        conversationId: sessA,
        alias: '  后端核心研发  ',
      });
      assert.equal(renameRes.isError, false);
      assert.equal(renameRes.structuredContent.ok, true);
      assert.equal(renameRes.structuredContent.session.conversationId, sessA);
      assert.equal(renameRes.structuredContent.session.alias, '后端核心研发');

      const longAlias = 'x'.repeat(60);
      const renameLongRes = await client.callTool('app_rename_session', {
        conversationId: sessA,
        alias: longAlias,
      });
      assert.equal(renameLongRes.structuredContent.session.alias.length, 48);

      const renameBackRes = await client.callTool('app_rename_session', {
        conversationId: sessA,
        alias: '后端负责人',
      });
      assert.equal(renameBackRes.structuredContent.session.alias, '后端负责人');

      const renameMissing = await client.callTool('app_rename_session', {
        conversationId: 'does-not-exist-999',
        alias: '幽灵会话',
      });
      assert.equal(renameMissing.isError, true, 'renaming nonexistent session must set isError: true');

      // Join sessTemp to a dedicated channel and leave default global so pruneSessions: true removes it cleanly
      await client.callTool('sync_join', { conversationId: sessTemp, channel: 'temp-prune-chan', alias: '临时检查' });
      await client.callTool('sync_leave', { conversationId: sessTemp, channel: 'global' });

      // Post messages across channels (including unsubscribed channel 'ops-board')
      const p1 = await client.callTool('app_post_message', { channel: 'ops-board', message: '第一条调度消息', senderAlias: '值班调度' });
      const seq1 = p1.structuredContent.published.seq;
      const p2 = await client.callTool('app_post_message', { channel: 'ops-board', message: '第二条增量消息' });
      const seq2 = p2.structuredContent.published.seq;
      const p3 = await client.callTool('app_post_message', { channel: 'temp-prune-chan', message: '临时频道测试消息' });
      const seq3 = p3.structuredContent.published.seq;
      assert.ok(seq1 < seq2 && seq2 < seq3);

      // Full snapshot
      const fullSnap = await client.callTool('app_get_snapshot', {});
      const fullSc = fullSnap.structuredContent;
      assert.equal(fullSc.ok, true);
      assert.equal(fullSc.incremental, false);
      assert.equal(fullSc.latestSeq, seq3);
      assert.ok(fullSc.channels.some((c) => c.name === 'ops-board' && c.messageCount === 2), 'channels must include unsubscribed message-only channels');
      const renamedSess = fullSc.sessions.find((s) => s.conversationId === sessA);
      assert.ok(renamedSess);
      assert.equal(renamedSess.alias, '后端负责人');
      assert.ok(['online', 'recent', 'idle'].includes(renamedSess.status));
      assert.equal(fullSc.messages.length, 3);

      // Incremental snapshot since seq1
      const incAll = await client.callTool('app_get_snapshot', { sinceSeq: seq1 });
      assert.equal(incAll.structuredContent.incremental, true);
      assert.deepStrictEqual(incAll.structuredContent.messages.map((m) => m.seq), [seq2, seq3]);

      // Incremental + channel filter
      const incOps = await client.callTool('app_get_snapshot', { channel: 'ops-board', sinceSeq: seq1 });
      assert.equal(incOps.structuredContent.incremental, true);
      assert.deepStrictEqual(incOps.structuredContent.messages.map((m) => m.body), ['第二条增量消息']);

      // Incremental at head
      const incEmpty = await client.callTool('app_get_snapshot', { sinceSeq: seq3 });
      assert.equal(incEmpty.structuredContent.incremental, true);
      assert.deepStrictEqual(incEmpty.structuredContent.messages, []);

      // Clear ops-board without pruning sessions
      const clearOps = await client.callTool('app_clear_channel', { channel: 'ops-board', pruneSessions: false });
      assert.equal(clearOps.structuredContent.ok, true);
      assert.equal(clearOps.structuredContent.cleared.channel, 'ops-board');
      assert.equal(clearOps.structuredContent.cleared.deletedMessages, 2);
      assert.equal(clearOps.structuredContent.cleared.deletedSubscriptions, 0);
      assert.equal(clearOps.structuredContent.cleared.prunedSessions, 0);
      assert.ok(clearOps.text.includes('保留活跃会话订阅'));

      // Clear temp-prune-chan WITH pruning sessions
      const clearTemp = await client.callTool('app_clear_channel', { channel: 'temp-prune-chan', pruneSessions: true });
      assert.equal(clearTemp.structuredContent.ok, true);
      assert.equal(clearTemp.structuredContent.cleared.deletedMessages, 1);
      assert.equal(clearTemp.structuredContent.cleared.deletedSubscriptions, 1);
      assert.equal(clearTemp.structuredContent.cleared.prunedSessions, 1);

      const afterClear = await client.callTool('app_get_snapshot', {});
      assert.equal(afterClear.structuredContent.messages.length, 0);
      assert.equal(afterClear.structuredContent.sessions.some((s) => s.conversationId === sessTemp), false);
      assert.equal(afterClear.structuredContent.sessions.some((s) => s.conversationId === sessA), true);
    } finally {
      await client.close();
    }
  });

  it('app_clear_channel deletes messages while preserving active session subscriptions and PreInvocation delivery', async () => {
    const dataDir = createTempDir('ui-proto-keepsub-');
    const ws = path.join(createTempDir('ui-proto-keepsub-ws-'), 'KeepSubRepo');
    fs.mkdirSync(ws, { recursive: true });
    const peerId = 'conv-peer-keepsub-202';

    const startOut = await runHook('SessionStart', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      modelName: 'flash',
    }, dataDir);
    const startText = assertStrictInjectSteps(startOut, 'SessionStart keepsub peer');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:keepsubrepo-'), `expected ws channel, got ${wsChannel}`);

    const client = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client.initialize();

      const firstMsg = await client.callTool('app_post_message', {
        channel: wsChannel,
        message: '清空前消息-1',
      });
      assert.equal(firstMsg.isError, false);

      // Consume first message via PreInvocation so last_seen_seq advances (> 0)
      const preBefore = await runHook('PreInvocation', {
        conversationId: peerId,
        workspacePaths: [ws],
        cwd: ws,
        invocationNum: 1,
      }, dataDir);
      const injectedBefore = assertStrictInjectSteps(preBefore, 'PreInvocation before clear');
      assert.ok(injectedBefore.includes('清空前消息-1'));

      const secondMsg = await client.callTool('app_post_message', {
        channel: wsChannel,
        message: '清空前消息-2',
      });
      assert.equal(secondMsg.isError, false);

      // Clear channel via UI tool (default pruneSessions=false -> keepSubscriptions=true)
      const clearRes = await client.callTool('app_clear_channel', { channel: wsChannel });
      assert.equal(clearRes.isError, false);
      assert.equal(clearRes.structuredContent.ok, true);
      assert.equal(clearRes.structuredContent.cleared.channel, wsChannel);
      assert.equal(clearRes.structuredContent.cleared.deletedMessages, 2);
      assert.equal(clearRes.structuredContent.cleared.deletedSubscriptions, 0);
      assert.equal(clearRes.structuredContent.cleared.prunedSessions, 0);
      assert.ok(clearRes.text.includes('保留活跃会话订阅'));

      // Verify snapshot shows 0 messages in wsChannel while peer subscription & channel stay active
      const snapAfter = await client.callTool('app_get_snapshot', { channel: wsChannel });
      const scAfter = snapAfter.structuredContent;
      assert.equal(scAfter.messages.length, 0);
      const chInfo = scAfter.channels.find((c) => c.name === wsChannel);
      assert.ok(chInfo, 'channel must remain listed while subscribed');
      assert.equal(chInfo.messageCount, 0);
      assert.equal(chInfo.activeSessionCount, 1);
      const peerSess = scAfter.sessions.find((s) => s.conversationId === peerId);
      assert.ok(peerSess, 'peer session must remain present');
      assert.ok(peerSess.channels.includes(wsChannel), 'peer must remain subscribed to wsChannel');

      // Publish subsequent message and confirm PreInvocation delivers it
      const postAfter = await client.callTool('app_post_message', {
        channel: wsChannel,
        message: '清空后重新送达的新消息',
        to: peerId,
        priority: 'urgent',
      });
      assert.equal(postAfter.isError, false);
    } finally {
      await client.close();
    }

    const cliStatus = await runCli(['status'], dataDir);
    const cliPeer = cliStatus.sessions.find((s) => s.conversationId === peerId);
    assert.ok(cliPeer, 'CLI status must retain peer session');
    const wsSub = cliPeer.subscriptions.find((sub) => sub.channel === wsChannel);
    assert.ok(wsSub, 'CLI status must retain wsChannel subscription');
    assert.equal(wsSub.lastSeenSeq, 0, 'subscription lastSeenSeq must reset to 0 on keepSubscriptions clear');

    const preAfter = await runHook('PreInvocation', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      invocationNum: 2,
    }, dataDir);
    const injectedAfter = assertStrictInjectSteps(preAfter, 'PreInvocation after keepSubscriptions clear');
    assert.ok(injectedAfter.includes(wsChannel));
    assert.ok(injectedAfter.includes('清空后重新送达的新消息'));

    const preSubsequent = await runHook('PreInvocation', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      invocationNum: 3,
    }, dataDir);
    assert.deepStrictEqual(preSubsequent, {}, 'cursor must advance cleanly after delivering post-clear message');
  });
});

describe('Phase 3 Form A MCP App channels & topics protocol suite', () => {
  it('app_create_channel & app_set_channel_members manage grp:* Chinese channels and clean deselected topic_members without touching human-ui', async () => {
    const dataDir = createTempDir('ui-proto-chan-');
    const ws = path.join(createTempDir('ui-proto-chan-ws-'), 'ScpiRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-ch-aaa111';
    const sessB = 'conv-ch-bbb222';
    const sessC = 'conv-ch-ccc333';
    for (const id of [sessA, sessB, sessC]) {
      await runHook('SessionStart', { conversationId: id, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);
    }

    const client = new McpStdioClient(dataDir, 'ndjson');
    let grpChannel;
    let topicInGrp;
    try {
      await client.initialize();

      // Reject empty / reserved 'global' names cleanly
      const badGlobal = await client.callTool('app_create_channel', { displayName: 'global' });
      assert.equal(badGlobal.isError, true);

      const createRes = await client.callTool('app_create_channel', {
        displayName: 'SCPI 联调群',
        description: '仪器 SCPI 指令联调与超时排查',
        memberIds: [sessA, sessB, 'human-ui', 'nonexistent-session'],
      });
      assert.equal(createRes.isError, false, createRes.text);
      const sc = createRes.structuredContent;
      assert.equal(sc.ok, true);
      grpChannel = sc.channel.channel;
      assert.match(grpChannel, /^grp:scpi-[0-9a-f]{6}$/);
      assert.equal(sc.channel.displayName, 'SCPI 联调群');
      assert.equal(sc.channel.description, '仪器 SCPI 指令联调与超时排查');
      assert.equal(sc.channel.isCustom, true);
      assert.equal(sc.channel.archived, false);
      assert.deepStrictEqual(sc.channel.memberIds, [sessA, sessB]);

      const snapChannel = sc.snapshot.channels.find((c) => c.name === grpChannel);
      assert.ok(snapChannel, 'created custom channel must appear in snapshot.channels');
      assert.equal(snapChannel.displayName, 'SCPI 联调群');
      assert.equal(snapChannel.isCustom, true);
      assert.deepStrictEqual(snapChannel.memberIds, [sessA, sessB]);
      assert.equal(sc.snapshot.sessions.some((s) => s.conversationId === 'human-ui'), false);

      // Create a topic inside grpChannel with [sessA, sessB]
      const topicRes = await client.callTool('app_create_topic', {
        channel: grpChannel,
        title: 'SCPI 超时排查',
        memberIds: [sessA, sessB],
        initialMessage: '先对齐命令超时阈值',
      });
      assert.equal(topicRes.isError, false, topicRes.text);
      topicInGrp = topicRes.structuredContent.topic.topicId;
      assert.deepStrictEqual(topicRes.structuredContent.topic.memberIds, [sessA, sessB]);

      // Remove sessB and add sessC (plus attempt to inject human-ui)
      const setMembersRes = await client.callTool('app_set_channel_members', {
        channel: grpChannel,
        memberIds: [sessA, sessC, 'human-ui'],
      });
      assert.equal(setMembersRes.isError, false, setMembersRes.text);
      assert.equal(setMembersRes.structuredContent.ok, true);
      assert.equal(setMembersRes.structuredContent.channel, grpChannel);
      assert.deepStrictEqual(setMembersRes.structuredContent.memberIds, [sessA, sessC]);

      const snapAfter = setMembersRes.structuredContent.snapshot;
      const updatedChan = snapAfter.channels.find((c) => c.name === grpChannel);
      assert.deepStrictEqual(updatedChan.memberIds, [sessA, sessC]);

      const updatedSessB = snapAfter.sessions.find((s) => s.conversationId === sessB);
      assert.equal(updatedSessB.channels.includes(grpChannel), false, 'removed member B must be unsubscribed from channel');
      assert.equal(updatedSessB.topicIds.includes(topicInGrp), false, 'removed member B must lose topic_ids in that channel');

      const updatedTopic = snapAfter.topics.find((t) => t.topicId === topicInGrp);
      assert.deepStrictEqual(updatedTopic.memberIds, [sessA], 'deselected member B must be removed from topic_members in that channel');
    } finally {
      await client.close();
    }

    // Verify directly in SQLite that human-ui never entered sessions, subscriptions, or topic_members
    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM topic_members WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS c FROM topic_members WHERE conversation_id = ? AND topic_id = ?').get(sessB, topicInGrp).c,
        0
      );
    } finally {
      db.close();
    }
  });

  it('supports full Form A topic workflow (create, member isolation, late member history, app_post_message, snapshot, update, clear topic only) without polluting human-ui', async () => {
    const dataDir = createTempDir('ui-proto-topic-');
    const ws = path.join(createTempDir('ui-proto-topic-ws-'), 'FormARepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-fa-aaa111';
    const sessB = 'conv-fa-bbb222';
    const sessC = 'conv-fa-ccc333';

    const startA = await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startA, 'SessionStart A'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:formarepo-'));
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);
    await runHook('SessionStart', { conversationId: sessC, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);

    const client = new McpStdioClient(dataDir, 'ndjson');
    let topicId;
    try {
      await client.initialize();

      // Seed a parent-channel message so we can verify topic snapshot & topic-only clear keep channel messages intact
      const chanMsg = await client.callTool('app_post_message', {
        channel: wsChannel,
        message: '频道级通知：保持原样',
      });
      assert.equal(chanMsg.isError, false);
      // Consume parent-channel message on all 3 peers
      for (const id of [sessA, sessB, sessC]) {
        const pre = await runHook('PreInvocation', { conversationId: id, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
        assert.ok(assertStrictInjectSteps(pre, `Consume channel msg ${id}`).includes('频道级通知：保持原样'));
      }

      // 1. app_create_topic scoped ONLY to sessA & sessB (NOT sessC)
      const createTopicRes = await client.callTool('app_create_topic', {
        channel: wsChannel,
        title: '私有接口字段对齐',
        memberIds: [sessA, sessB, 'human-ui'],
        initialMessage: '仅 A 和 B 可见的话题初始消息',
      });
      assert.equal(createTopicRes.isError, false, createTopicRes.text);
      const topicObj = createTopicRes.structuredContent.topic;
      topicId = topicObj.topicId;
      assert.match(topicId, /^t-[0-9a-f]+$/);
      assert.equal(topicObj.title, '私有接口字段对齐');
      assert.equal(topicObj.status, 'open');
      assert.deepStrictEqual(topicObj.memberIds, [sessA, sessB]);
      assert.equal(topicObj.messageCount, 1);

      // Verify initialMessage delivers ONLY to A & B, NOT C
      const preA1 = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
      const textA1 = assertStrictInjectSteps(preA1, 'Member A receives initial topic msg');
      assert.ok(textA1.includes(`话题: 私有接口字段对齐 (${topicId})`));
      assert.ok(textA1.includes('仅 A 和 B 可见的话题初始消息'));

      const preB1 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
      const textB1 = assertStrictInjectSteps(preB1, 'Member B receives initial topic msg');
      assert.ok(textB1.includes(`话题: 私有接口字段对齐 (${topicId})`));
      assert.ok(textB1.includes('仅 A 和 B 可见的话题初始消息'));

      const preC1 = await runHook('PreInvocation', { conversationId: sessC, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
      assert.deepStrictEqual(preC1, {}, 'non-member C must receive {} on topic initialMessage');

      // 2. app_post_message with topicId (directed urgent + broadcast)
      const postBroadcast = await client.callTool('app_post_message', {
        topicId,
        message: '话题全员确认：timeout_ms=5000',
      });
      assert.equal(postBroadcast.isError, false, postBroadcast.text);
      assert.equal(postBroadcast.structuredContent.published.senderId, 'human-ui');
      assert.equal(postBroadcast.structuredContent.published.topicId, topicId);
      assert.equal(postBroadcast.structuredContent.published.topicTitle, '私有接口字段对齐');
      assert.equal(postBroadcast.structuredContent.published.channel, wsChannel);

      const postDirectUrgent = await client.callTool('app_post_message', {
        topicId,
        message: '请 B 立即确认 timeout_ms 字段',
        to: sessB,
        priority: 'urgent',
      });
      assert.equal(postDirectUrgent.isError, false, postDirectUrgent.text);
      assert.equal(postDirectUrgent.structuredContent.published.senderId, 'human-ui');
      assert.equal(postDirectUrgent.structuredContent.published.priority, 'urgent');
      assert.equal(postDirectUrgent.structuredContent.published.to, sessB);

      // A & B consume current topic messages before adding C
      const preA2 = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], cwd: ws, invocationNum: 2 }, dataDir);
      assert.ok(assertStrictInjectSteps(preA2, 'A receives broadcast topic msg').includes('话题全员确认：timeout_ms=5000'));
      const preB2 = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 2 }, dataDir);
      const textB2 = assertStrictInjectSteps(preB2, 'B receives broadcast + directed urgent topic msg');
      assert.ok(textB2.includes('话题全员确认：timeout_ms=5000'));
      assert.ok(textB2.includes('请 B 立即确认 timeout_ms 字段'));

      // 3. app_set_topic_members adds sessC later -> last_seen_seq = 0 -> C receives prior topic history
      const addMembersRes = await client.callTool('app_set_topic_members', {
        topicId,
        memberIds: [sessA, sessB, sessC, 'human-ui'],
      });
      assert.equal(addMembersRes.isError, false, addMembersRes.text);
      assert.deepStrictEqual(addMembersRes.structuredContent.topic.memberIds, [sessA, sessB, sessC]);

      const preCAdded = await runHook('PreInvocation', { conversationId: sessC, workspacePaths: [ws], cwd: ws, invocationNum: 2 }, dataDir);
      const textCAdded = assertStrictInjectSteps(preCAdded, 'Newly added member C receives topic history');
      assert.ok(textCAdded.includes('仅 A 和 B 可见的话题初始消息'));
      assert.ok(textCAdded.includes('话题全员确认：timeout_ms=5000'));
      assert.equal(textCAdded.includes('频道级通知：保持原样'), false, 'old parent channel msg must not replay');

      // Existing members A & B must NOT re-receive old topic history
      const preA3 = await runHook('PreInvocation', { conversationId: sessA, workspacePaths: [ws], cwd: ws, invocationNum: 3 }, dataDir);
      assert.deepStrictEqual(preA3, {});

      // 4. app_get_snapshot({ topicId }) isolates messages strictly to topicId
      const topicSnap = await client.callTool('app_get_snapshot', { topicId });
      assert.equal(topicSnap.isError, false);
      assert.equal(topicSnap.structuredContent.messages.length, 3);
      assert.ok(topicSnap.structuredContent.messages.every((m) => m.topicId === topicId));
      assert.equal(topicSnap.structuredContent.messages.some((m) => m.body === '频道级通知：保持原样'), false);

      // 5. app_update_topic: resolved + announceToChannel, archived, open
      const resolveRes = await client.callTool('app_update_topic', {
        topicId,
        status: 'resolved',
        resolution: '已统一为 timeout_ms=5000',
        announceToChannel: true,
      });
      assert.equal(resolveRes.isError, false, resolveRes.text);
      assert.equal(resolveRes.structuredContent.topic.status, 'resolved');
      assert.equal(resolveRes.structuredContent.topic.resolution, '已统一为 timeout_ms=5000');
      assert.ok(resolveRes.structuredContent.announcedSeq >= 1);

      const preBAnn = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 3 }, dataDir);
      assert.ok(assertStrictInjectSteps(preBAnn, 'B receives UI resolve announcement').includes('话题「私有接口字段对齐」已解决：已统一为 timeout_ms=5000'));

      const archRes = await client.callTool('app_update_topic', { topicId, status: 'archived' });
      assert.equal(archRes.isError, false);
      assert.equal(archRes.structuredContent.topic.status, 'archived');

      const reopenRes = await client.callTool('app_update_topic', { topicId, status: 'open' });
      assert.equal(reopenRes.isError, false);
      assert.equal(reopenRes.structuredContent.topic.status, 'open');

      // 6. app_clear_channel({ channel, topicId }) clears topic messages ONLY, keeping channel messages & topic metadata intact
      const clearTopicRes = await client.callTool('app_clear_channel', {
        channel: wsChannel,
        topicId,
      });
      assert.equal(clearTopicRes.isError, false, clearTopicRes.text);
      assert.equal(clearTopicRes.structuredContent.ok, true);
      assert.equal(clearTopicRes.structuredContent.cleared.topicId, topicId);
      assert.equal(clearTopicRes.structuredContent.cleared.deletedMessages, 3);

      const snapTopicAfterClear = await client.callTool('app_get_snapshot', { topicId });
      assert.equal(snapTopicAfterClear.structuredContent.messages.length, 0);
      const retainedTopicMeta = snapTopicAfterClear.structuredContent.topics.find((t) => t.topicId === topicId);
      assert.ok(retainedTopicMeta, 'topic metadata must remain intact after clearing topic messages');
      assert.equal(retainedTopicMeta.messageCount, 0);

      const snapChannelAfterClear = await client.callTool('app_get_snapshot', { channel: wsChannel });
      const channelMessages = snapChannelAfterClear.structuredContent.messages.filter((m) => m.channel === wsChannel && !m.topicId);
      assert.ok(channelMessages.some((m) => m.body === '频道级通知：保持原样'));
      assert.ok(channelMessages.some((m) => m.body.includes('话题「私有接口字段对齐」已解决')));

      // Topic members retain subscriptions and can still receive new topic messages after clear
      await client.callTool('app_post_message', { topicId, message: '清空话题后恢复消息' });
      const preBAfterClear = await runHook('PreInvocation', { conversationId: sessB, workspacePaths: [ws], cwd: ws, invocationNum: 4 }, dataDir);
      assert.ok(assertStrictInjectSteps(preBAfterClear, 'B receives post-clear topic message').includes('清空话题后恢复消息'));
    } finally {
      await client.close();
    }

    // Verify human-ui never enters sessions, subscriptions, or topic_members
    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM topic_members WHERE conversation_id = 'human-ui'").get().c, 0);
      const cTopicSub = db.prepare('SELECT last_seen_seq FROM topic_members WHERE conversation_id = ? AND topic_id = ?').get(sessC, topicId);
      assert.ok(cTopicSub, 'C must remain in topic_members after topic clear');
      assert.equal(Number(cTopicSub.last_seen_seq), 0, 'topic clear must reset topic_members.last_seen_seq to 0');
    } finally {
      db.close();
    }
  });
});

describe('install.mjs runtime packaging suite', () => {
  it('installs exact 13 runtime files including dist/dashboard.html and lib/cli-runner.mjs and excludes/prunes all dev-only paths', async () => {
    const dryRunRes = await runNodeScript([INSTALL_SCRIPT, '--dry-run'], { dataDir: null });
    assert.equal(dryRunRes.code, 0, `install --dry-run failed: ${dryRunRes.stderr}`);
    const dryJson = JSON.parse(dryRunRes.stdout.trim());
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.copiedCount, 13);
    assert.deepStrictEqual([...dryJson.copiedFiles].sort(), [...EXPECTED_RUNTIME_FILES].sort());

    const targetDir = createTempDir('install-target-');
    // Pre-seed all dev-only files/directories + an unrelated file to verify selective pruning
    fs.mkdirSync(path.join(targetDir, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'ui', 'app.js'), '// stale', 'utf8');
    fs.mkdirSync(path.join(targetDir, 'node_modules', 'esbuild'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'node_modules', 'esbuild', 'package.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'package-lock.json'), '{}', 'utf8');
    fs.mkdirSync(path.join(targetDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'scripts', 'build-ui.mjs'), '// stale', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'scripts', 'install.mjs'), '// stale', 'utf8');
    fs.mkdirSync(path.join(targetDir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'test', 'stale.test.mjs'), '// stale', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'package.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(targetDir, '.gitignore'), 'node_modules/', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'LICENSE'), 'MIT', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'CHANGELOG.md'), '# Changelog', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'CONTRIBUTING.md'), '# Contributing', 'utf8');
    fs.mkdirSync(path.join(targetDir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, '.github', 'workflows', 'ci.yml'), 'name: ci', 'utf8');
    fs.mkdirSync(path.join(targetDir, 'docs', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'docs', 'assets', 'preview.png'), 'png', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'custom-keep.txt'), 'keep', 'utf8');

    const installRes = await runNodeScript([INSTALL_SCRIPT, '--target', targetDir], { dataDir: null });
    assert.equal(installRes.code, 0, `install --target failed: ${installRes.stderr}`);
    assert.equal(installRes.stderr.trim(), '');
    const installJson = JSON.parse(installRes.stdout.trim());
    assert.equal(installJson.ok, true);
    assert.equal(installJson.dryRun, false);
    assert.equal(installJson.copiedCount, 13);
    assert.deepStrictEqual([...installJson.copiedFiles].sort(), [...EXPECTED_RUNTIME_FILES].sort());
    assert.deepStrictEqual([...installJson.prunedPaths].sort(), [...EXPECTED_DEV_ONLY_PATHS].sort());

    for (const devPath of EXPECTED_DEV_ONLY_PATHS) {
      assert.equal(fs.existsSync(path.join(targetDir, devPath)), false, `dev-only path ${devPath} must not exist after install`);
    }
    assert.equal(fs.readFileSync(path.join(targetDir, 'custom-keep.txt'), 'utf8'), 'keep');

    const diskFiles = collectRelFiles(targetDir).filter((f) => f !== 'custom-keep.txt');
    assert.deepStrictEqual(diskFiles.sort(), [...EXPECTED_RUNTIME_FILES].sort());

    for (const rel of EXPECTED_RUNTIME_FILES) {
      const srcBuf = fs.readFileSync(path.join(PLUGIN_ROOT, rel));
      const dstBuf = fs.readFileSync(path.join(targetDir, rel));
      assert.ok(srcBuf.equals(dstBuf), `installed file ${rel} must match source byte-for-byte`);
    }
  });
});

describe('Phase 4 watch state, delivery receipts, and app_stop_watch protocol suite', () => {
  it('computes accurate delivery receipts across running/watching/idle/topic/outsider states and stops live watcher via app_stop_watch', async () => {
    const dataDir = createTempDir('ui-proto-p4-');
    const ws = path.join(createTempDir('ui-proto-p4-ws-'), 'WatchProtocolRepo');
    fs.mkdirSync(ws, { recursive: true });

    const runner = 'conv-p4-runner-111';
    const watcher = 'conv-p4-watcher-222';
    const sleeper = 'conv-p4-sleeper-333';
    const outsider = 'conv-p4-outsider-444';

    const startRunner = await runHook('SessionStart', { conversationId: runner, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startRunner, 'SessionStart runner'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:watchprotocolrepo-'));

    for (const id of [watcher, sleeper, outsider]) {
      await runHook('SessionStart', { conversationId: id, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);
    }

    const client = new McpStdioClient(dataDir, 'ndjson');
    let watch1;
    let watch2;
    try {
      await client.initialize();

      for (const [cid, alias] of [
        [runner, 'runner'],
        [watcher, 'watcher'],
        [sleeper, 'sleeper'],
        [outsider, 'outsider'],
      ]) {
        const res = await client.callTool('app_rename_session', { conversationId: cid, alias });
        assert.equal(res.isError, false, res.text);
      }

      // Transition watcher, sleeper, outsider to idle via Stop; runner remains running
      for (const id of [watcher, sleeper, outsider]) {
        const stopOut = await runHook(
          'Stop',
          { conversationId: id, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
          dataDir
        );
        assert.deepStrictEqual(stopOut, {});
      }

      // Launch real cli.mjs watch for watcher
      watch1 = spawnWatchProcess(
        ['--session', watcher, '--interval-ms', '150', '--data-dir', dataDir],
        { dataDir }
      );

      const initialSnap = await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const w = snap.structuredContent.sessions.find((s) => s.conversationId === watcher);
        return w && w.isWatching === true && w.runState === 'watching' ? snap.structuredContent : null;
      }, { label: 'watcher session to appear as watching in app_get_snapshot' });

      const sRunner = initialSnap.sessions.find((s) => s.conversationId === runner);
      const sWatcher = initialSnap.sessions.find((s) => s.conversationId === watcher);
      const sSleeper = initialSnap.sessions.find((s) => s.conversationId === sleeper);
      assert.equal(sRunner?.runState, 'running');
      assert.equal(sRunner?.status, 'online');
      assert.equal(sRunner?.isWatching, false);
      assert.equal(sWatcher?.runState, 'watching');
      assert.equal(sWatcher?.status, 'online');
      assert.equal(sWatcher?.isWatching, true);
      assert.equal(sWatcher?.watchPid, watch1.pid);
      assert.equal(sSleeper?.runState, 'idle');
      assert.equal(sSleeper?.status, 'idle');
      assert.equal(sSleeper?.isWatching, false);

      // 1. Send @sleeper -> queued_idle (and does not wake watcher)
      const postSleeper = await client.callTool('app_post_message', {
        channel: wsChannel,
        to: sleeper,
        message: 'Queued check for sleeper',
      });
      assert.equal(postSleeper.isError, false, postSleeper.text);
      const dSleeper = postSleeper.structuredContent.published.delivery;
      assert.equal(dSleeper.state, 'queued_idle');
      assert.equal(dSleeper.totalRecipients, 1);
      assert.equal(dSleeper.deliveredCount, 0);
      assert.equal(dSleeper.pendingCount, 1);
      assert.equal(dSleeper.pendingIdleCount, 1);
      assert.equal(dSleeper.pendingWatchableCount, 0);
      assert.deepStrictEqual(dSleeper.pendingAliases, ['sleeper']);
      assert.equal(dSleeper.notInScope, false);

      // 2. Send @watcher -> pending_wakeup -> real watch wakes -> PreInvocation -> delivered
      const postWatcher = await client.callTool('app_post_message', {
        channel: wsChannel,
        to: watcher,
        priority: 'urgent',
        message: 'Direct wakeup for watcher',
      });
      assert.equal(postWatcher.isError, false, postWatcher.text);
      const seqWatcher = postWatcher.structuredContent.published.seq;
      const dWatcherPending = postWatcher.structuredContent.published.delivery;
      assert.equal(dWatcherPending.state, 'pending_wakeup');
      assert.equal(dWatcherPending.totalRecipients, 1);
      assert.equal(dWatcherPending.deliveredCount, 0);
      assert.equal(dWatcherPending.pendingCount, 1);
      assert.equal(dWatcherPending.pendingWatchableCount, 1);
      assert.equal(dWatcherPending.pendingIdleCount, 0);
      assert.deepStrictEqual(dWatcherPending.pendingAliases, ['watcher']);

      const wakeExit = await watch1.exitPromise;
      assert.equal(wakeExit.code, 0, `watch1 exited ${wakeExit.code}: stderr=${wakeExit.stderr}`);
      assert.equal(wakeExit.stderr.trim(), '');
      assert.ok(wakeExit.stdout.includes('[SessionSync Watch] WAKEUP'));
      assert.ok(wakeExit.stdout.includes('Direct wakeup for watcher'));

      // Watch did not advance cursor, so snapshot still must NOT show delivered yet
      const snapBeforePre = await client.callTool('app_get_snapshot', { channel: wsChannel });
      const msgBeforePre = snapBeforePre.structuredContent.messages.find((m) => m.seq === seqWatcher);
      assert.equal(msgBeforePre?.delivery?.deliveredCount, 0);
      assert.equal(msgBeforePre?.delivery?.pendingCount, 1);

      const preWatcher1 = await runHook('PreInvocation', { conversationId: watcher, workspacePaths: [ws], cwd: ws, invocationNum: 0 }, dataDir);
      assert.ok(assertStrictInjectSteps(preWatcher1, 'Watcher PreInvocation delivers @watcher').includes('Direct wakeup for watcher'));

      const snapAfterPre = await client.callTool('app_get_snapshot', { channel: wsChannel });
      const msgAfterPre = snapAfterPre.structuredContent.messages.find((m) => m.seq === seqWatcher);
      assert.equal(msgAfterPre?.delivery?.state, 'delivered');
      assert.equal(msgAfterPre?.delivery?.totalRecipients, 1);
      assert.equal(msgAfterPre?.delivery?.deliveredCount, 1);
      assert.equal(msgAfterPre?.delivery?.pendingCount, 0);
      assert.deepStrictEqual(msgAfterPre?.delivery?.deliveredAliases, ['watcher']);

      // 3. Topic with 2 members (watcher, sleeper): watcher reads via PreInvocation, sleeper stays unread -> partial
      const topicRes = await client.callTool('app_create_topic', {
        channel: wsChannel,
        title: 'Phase4投递验证',
        memberIds: [watcher, sleeper],
      });
      assert.equal(topicRes.isError, false, topicRes.text);
      const topicId = topicRes.structuredContent.topic.topicId;

      const postTopic = await client.callTool('app_post_message', {
        topicId,
        message: 'Topic broadcast to watcher and sleeper',
      });
      assert.equal(postTopic.isError, false, postTopic.text);
      const seqTopic = postTopic.structuredContent.published.seq;
      assert.equal(postTopic.structuredContent.published.delivery.state, 'pending_wakeup');
      assert.equal(postTopic.structuredContent.published.delivery.totalRecipients, 2);
      assert.equal(postTopic.structuredContent.published.delivery.pendingWatchableCount, 1);
      assert.equal(postTopic.structuredContent.published.delivery.pendingIdleCount, 1);

      const preWatcherTopic = await runHook('PreInvocation', { conversationId: watcher, workspacePaths: [ws], cwd: ws, invocationNum: 1 }, dataDir);
      assert.ok(assertStrictInjectSteps(preWatcherTopic, 'Watcher PreInvocation delivers topic msg').includes('Topic broadcast to watcher and sleeper'));

      const topicSnap = await client.callTool('app_get_snapshot', { topicId });
      const topicMsg = topicSnap.structuredContent.messages.find((m) => m.seq === seqTopic);
      assert.equal(topicMsg?.delivery?.state, 'partial');
      assert.equal(topicMsg?.delivery?.totalRecipients, 2);
      assert.equal(topicMsg?.delivery?.deliveredCount, 1);
      assert.equal(topicMsg?.delivery?.pendingCount, 1);
      assert.deepStrictEqual(topicMsg?.delivery?.deliveredAliases, ['watcher']);
      assert.deepStrictEqual(topicMsg?.delivery?.pendingAliases, ['sleeper']);
      assert.equal(topicMsg?.delivery?.notInScope, false);

      // 4. Send @outsider in topic where outsider is NOT a topic member -> no_recipients + notInScope: true
      const postOutsider = await client.callTool('app_post_message', {
        topicId,
        to: outsider,
        message: 'Message aimed at outsider outside topic',
      });
      assert.equal(postOutsider.isError, false, postOutsider.text);
      const dOutsider = postOutsider.structuredContent.published.delivery;
      assert.equal(dOutsider.state, 'no_recipients');
      assert.equal(dOutsider.totalRecipients, 0);
      assert.equal(dOutsider.deliveredCount, 0);
      assert.equal(dOutsider.pendingCount, 0);
      assert.equal(dOutsider.notInScope, true);

      const topicSnapAfterOutsider = await client.callTool('app_get_snapshot', { topicId });
      const outsiderMsg = topicSnapAfterOutsider.structuredContent.messages.find((m) => m.seq === postOutsider.structuredContent.published.seq);
      assert.equal(outsiderMsg?.delivery?.state, 'no_recipients');
      assert.equal(outsiderMsg?.delivery?.notInScope, true);

      // 5. Re-arm real watcher, call app_stop_watch -> structuredContent.ok === true, isWatching: false, live process exits 0
      const stopWatcherForRearm = await runHook(
        'Stop',
        { conversationId: watcher, workspacePaths: [ws], terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        dataDir
      );
      assert.deepStrictEqual(stopWatcherForRearm, {});

      watch2 = spawnWatchProcess(
        ['--session', watcher, '--interval-ms', '150', '--data-dir', dataDir],
        { dataDir }
      );

      await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const w = snap.structuredContent.sessions.find((s) => s.conversationId === watcher);
        return w && w.isWatching === true && w.runState === 'watching' && w.watchPid === watch2.pid ? w : null;
      }, { label: 'watch2 to become active in snapshot' });

      const stopWatchRes = await client.callTool('app_stop_watch', { conversationId: watcher });
      assert.equal(stopWatchRes.isError, false, stopWatchRes.text);
      assert.equal(stopWatchRes.structuredContent.ok, true);
      assert.equal(stopWatchRes.structuredContent.session.conversationId, watcher);
      assert.equal(stopWatchRes.structuredContent.session.isWatching, false);
      const snapSession = stopWatchRes.structuredContent.snapshot.sessions.find((s) => s.conversationId === watcher);
      assert.equal(snapSession?.isWatching, false);

      const stopExit = await watch2.exitPromise;
      assert.equal(stopExit.code, 0, `watch2 exited ${stopExit.code}: stderr=${stopExit.stderr}`);
      assert.equal(stopExit.stderr.trim(), '');
      assert.ok(stopExit.stdout.includes('Stopped from dashboard'));

      const finalSnap = await client.callTool('app_get_snapshot', { channel: wsChannel });
      const finalWatcher = finalSnap.structuredContent.sessions.find((s) => s.conversationId === watcher);
      assert.equal(finalWatcher?.runState, 'idle');
      assert.equal(finalWatcher?.isWatching, false);

      const stopMissingRes = await client.callTool('app_stop_watch', { conversationId: 'missing-conv-999' });
      assert.equal(stopMissingRes.isError, true);
    } finally {
      watch1?.kill();
      watch2?.kill();
      await client.close();
    }
  });
});

describe('v1.0.0 MCP App locks, search, acks, tasks & CLI protocol suite', () => {
  it('round-trips sync_lock + app_release_lock, sync_search + app_search, app_post_message(requireAck) + sync_ack + app_ack_message, app_create_task + sync_task + app_update_task + app_delete_task, and CLI commands', async () => {
    const dataDir = createTempDir('ui-proto-v1-');
    const ws = path.join(createTempDir('ui-proto-v1-ws-'), 'V1ProtoRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-v1p-aaa111';
    const sessB = 'conv-v1p-bbb222';
    const startA = await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startA, 'SessionStart v1 A'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:v1protorepo-'));
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);

    const client = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client.initialize();
      await client.callTool('sync_join', { conversationId: sessA, workspace: ws, alias: 'v1-alpha' });
      await client.callTool('sync_join', { conversationId: sessB, workspace: ws, alias: 'v1-beta' });

      // 1. sync_lock + app_release_lock + CLI locks
      const lockAcqA = await client.callTool('sync_lock', {
        action: 'acquire',
        conversationId: sessA,
        workspace: ws,
        paths: ['src/auth/**', 'lib/store.mjs'],
        mode: 'exclusive',
        ttlSec: 1200,
        reason: 'v1 lock round-trip',
      });
      assert.equal(lockAcqA.isError, false, lockAcqA.text);
      const acqJson = JSON.parse(lockAcqA.text);
      assert.equal(acqJson.ok, true);
      assert.equal(acqJson.acquired.length, 2);
      const authLockId = acqJson.acquired.find((l) => l.pathPattern === 'src/auth/**')?.lockId;
      const storeLockId = acqJson.acquired.find((l) => l.pathPattern === 'lib/store.mjs')?.lockId;
      assert.ok(authLockId && storeLockId);

      // Peer B check + conflicting acquire rejected cleanly
      const checkB = await client.callTool('sync_lock', {
        action: 'check',
        conversationId: sessB,
        workspace: ws,
        paths: ['src/auth/jwt.mjs'],
      });
      assert.equal(checkB.isError, false);
      assert.equal(JSON.parse(checkB.text).blocked.length, 1);

      const lockAcqBConflict = await client.callTool('sync_lock', {
        action: 'acquire',
        conversationId: sessB,
        workspace: ws,
        paths: ['src/auth/jwt.mjs'],
        mode: 'exclusive',
      });
      assert.equal(lockAcqBConflict.isError, false);
      assert.equal(JSON.parse(lockAcqBConflict.text).ok, false);

      const lockList = await client.callTool('sync_lock', { action: 'list', workspace: ws });
      assert.equal(JSON.parse(lockList.text).locks.length, 2);

      // CLI locks command matches active locks
      const cliLocks1 = await runCli(['locks', '--channel', wsChannel], dataDir);
      assert.equal(cliLocks1.locks.length, 2);

      // UI app_release_lock force unlocks peer A's src/auth/** lock
      const forceRel = await client.callTool('app_release_lock', { lockId: authLockId, force: true });
      assert.equal(forceRel.isError, false, forceRel.text);
      assert.equal(forceRel.structuredContent.ok, true);
      assert.equal(forceRel.structuredContent.releasedCount, 1);
      assert.equal(forceRel.structuredContent.snapshot.locks.length, 1);
      assert.equal(forceRel.structuredContent.snapshot.locks[0].lockId, storeLockId);

      // Owner A releases remaining lock via sync_lock
      const relA = await client.callTool('sync_lock', {
        action: 'release',
        conversationId: sessA,
        lockId: storeLockId,
      });
      assert.equal(JSON.parse(relA.text).releasedCount, 1);

      // 2. app_post_message(requireAck: true) + sync_ack + app_ack_message
      const postAckMsg = await client.callTool('app_post_message', {
        channel: wsChannel,
        message: '请确认 PR546 分层失效修复方案',
        priority: 'urgent',
        requireAck: true,
      });
      assert.equal(postAckMsg.isError, false, postAckMsg.text);
      const ackSeq = postAckMsg.structuredContent.published.seq;
      assert.equal(postAckMsg.structuredContent.published.requireAck, true);
      assert.deepStrictEqual(postAckMsg.structuredContent.published.acks, []);

      const ackStep1 = await client.callTool('sync_ack', {
        conversationId: sessB,
        workspace: ws,
        seq: ackSeq,
        status: 'ack',
        note: '已查收方案',
      });
      assert.equal(ackStep1.isError, false, ackStep1.text);
      assert.equal(JSON.parse(ackStep1.text).acks[0].status, 'ack');

      const ackStep2 = await client.callTool('sync_ack', {
        conversationId: sessB,
        workspace: ws,
        seq: ackSeq,
        status: 'done',
        note: '已实现测试',
      });
      assert.equal(ackStep2.isError, false, ackStep2.text);
      assert.equal(JSON.parse(ackStep2.text).acks[0].status, 'done');

      const appAckRes = await client.callTool('app_ack_message', {
        seq: ackSeq,
        status: 'blocked',
        note: '人工复核阻塞项',
      });
      assert.equal(appAckRes.isError, false, appAckRes.text);
      const snapMsgAfterAck = appAckRes.structuredContent.snapshot.messages.find((m) => m.seq === ackSeq);
      assert.equal(snapMsgAfterAck?.requireAck, true);
      assert.equal(snapMsgAfterAck?.acks.length, 2);
      assert.equal(snapMsgAfterAck?.acks.find((a) => a.conversationId === sessB)?.status, 'done');
      assert.equal(snapMsgAfterAck?.acks.find((a) => a.conversationId === 'human-ui')?.status, 'blocked');

      const readWithAcks = await client.callTool('sync_read', {
        conversationId: sessA,
        channel: wsChannel,
        unreadOnly: false,
      });
      const readAckMsg = JSON.parse(readWithAcks.text).messages.find((m) => m.seq === ackSeq);
      assert.equal(readAckMsg?.requireAck, true);
      assert.equal(readAckMsg?.acks.length, 2);

      // 3. sync_search + app_search + CLI search (FTS5 trigram + LIKE fallback)
      await client.callTool('sync_publish', {
        conversationId: sessA,
        workspace: ws,
        channel: wsChannel,
        kind: 'status',
        message: 'PR 已合并，等待联调确认',
      });

      const syncSearchFts = await client.callTool('sync_search', {
        query: '分层失',
        channel: wsChannel,
      });
      assert.equal(syncSearchFts.isError, false, syncSearchFts.text);
      const syncSearchFtsJson = JSON.parse(syncSearchFts.text);
      assert.equal(syncSearchFtsJson.mode, 'fts5');
      assert.equal(syncSearchFtsJson.total, 1);
      assert.equal(syncSearchFtsJson.messages[0].seq, ackSeq);

      const appSearchFts = await client.callTool('app_search', {
        query: 'PR546',
        channel: wsChannel,
      });
      assert.equal(appSearchFts.isError, false, appSearchFts.text);
      assert.equal(appSearchFts.structuredContent.mode, 'fts5');
      assert.equal(appSearchFts.structuredContent.total, 1);

      const appSearchLike = await client.callTool('app_search', {
        query: 'PR',
        channel: wsChannel,
      });
      assert.equal(appSearchLike.isError, false, appSearchLike.text);
      assert.equal(appSearchLike.structuredContent.mode, 'like');
      assert.equal(appSearchLike.structuredContent.total, 2);

      const cliSearchRes = await runCli(['search', '分层失', '--channel', wsChannel], dataDir);
      assert.equal(cliSearchRes.mode, 'fts5');
      assert.equal(cliSearchRes.total, 1);
      assert.equal(cliSearchRes.messages[0].seq, ackSeq);

      // 4. app_create_task + sync_task + app_update_task + app_delete_task + CLI tasks
      const createPrereq = await client.callTool('app_create_task', {
        channel: wsChannel,
        title: '冻结接口协议',
        priority: 'urgent',
      });
      assert.equal(createPrereq.isError, false, createPrereq.text);
      const prereqTaskId = createPrereq.structuredContent.task.taskId;
      assert.match(prereqTaskId, /^tsk-[0-9a-f]+$/);

      const createDep = await client.callTool('sync_task', {
        action: 'create',
        conversationId: sessA,
        workspace: ws,
        channel: wsChannel,
        title: '开发联调前端',
        dependsOn: [prereqTaskId],
      });
      assert.equal(createDep.isError, false, createDep.text);
      const depTask = JSON.parse(createDep.text).task;
      assert.equal(depTask.isDependencyBlocked, true);
      assert.deepStrictEqual(depTask.blockingTaskIds, [prereqTaskId]);

      const claimA = await client.callTool('sync_task', {
        action: 'claim',
        conversationId: sessA,
        workspace: ws,
        taskId: depTask.taskId,
      });
      assert.equal(claimA.isError, false, claimA.text);
      const claimAJson = JSON.parse(claimA.text);
      assert.equal(claimAJson.task.assigneeId, sessA);
      assert.equal(claimAJson.task.status, 'in_progress');

      // Peer B atomic claim fails cleanly with isError: true
      const claimB = await client.callTool('sync_task', {
        action: 'claim',
        conversationId: sessB,
        workspace: ws,
        taskId: depTask.taskId,
      });
      assert.equal(claimB.isError, true, 'duplicate claim by another session must fail cleanly');

      // app_update_task marks prerequisite done -> dependent unblocks
      const updatePrereq = await client.callTool('app_update_task', {
        taskId: prereqTaskId,
        status: 'done',
      });
      assert.equal(updatePrereq.isError, false, updatePrereq.text);
      const unblockedDep = updatePrereq.structuredContent.snapshot.tasks.find((t) => t.taskId === depTask.taskId);
      assert.equal(unblockedDep?.isDependencyBlocked, false);
      assert.deepStrictEqual(unblockedDep?.blockingTaskIds, []);

      // CLI tasks reports both tasks
      const cliTasks = await runCli(['tasks', '--channel', wsChannel], dataDir);
      assert.equal(cliTasks.tasks.length, 2);

      // Delete tasks via app_delete_task & sync_task(delete)
      const delDep = await client.callTool('app_delete_task', { taskId: depTask.taskId });
      assert.equal(delDep.isError, false, delDep.text);
      assert.equal(delDep.structuredContent.deleted, true);
      assert.equal(delDep.structuredContent.snapshot.tasks.length, 1);

      const delPrereq = await client.callTool('sync_task', {
        action: 'delete',
        conversationId: sessA,
        taskId: prereqTaskId,
      });
      assert.equal(delPrereq.isError, false, delPrereq.text);
      assert.equal(JSON.parse(delPrereq.text).deleted, true);

      const finalTasks = await client.callTool('sync_task', { action: 'list', channel: wsChannel });
      assert.equal(JSON.parse(finalTasks.text).tasks.length, 0);
    } finally {
      await client.close();
    }

    // Ensure human-ui acks/tasks/messages never polluted sessions, subscriptions, or topic_members
    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM topic_members WHERE conversation_id = 'human-ui'").get().c, 0);
    } finally {
      db.close();
    }
  });
});

describe('v2.0.0 MCP App uiPrefs, human-ui locks, and collaboration playbooks protocol suite', () => {
  it('app_set_ui_pref persists onboardingDismissed, collapseFileEdits, hideBlankIdleSessions, and fxEnabled into getDashboardSnapshot().uiPrefs across restarts', async () => {
    const dataDir = createTempDir('ui-proto-v2-prefs-');
    const client1 = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client1.initialize();

      const initialSnap = await client1.callTool('app_get_snapshot', {});
      assert.equal(initialSnap.isError, false);
      assert.deepStrictEqual(initialSnap.structuredContent.uiPrefs, {
        onboardingDismissed: false,
        collapseFileEdits: true,
        hideBlankIdleSessions: false,
        fxEnabled: true,
      });

      const badPref = await client1.callTool('app_set_ui_pref', { key: 'unknownPref', value: true });
      assert.equal(badPref.isError, true);

      const p1 = await client1.callTool('app_set_ui_pref', { key: 'onboardingDismissed', value: true });
      assert.equal(p1.isError, false, p1.text);
      assert.equal(p1.structuredContent.ok, true);
      assert.deepStrictEqual(p1.structuredContent.uiPrefs, {
        onboardingDismissed: true,
        collapseFileEdits: true,
        hideBlankIdleSessions: false,
        fxEnabled: true,
      });
      assert.deepStrictEqual(p1.structuredContent.snapshot.uiPrefs, p1.structuredContent.uiPrefs);

      const p2 = await client1.callTool('app_set_ui_pref', { key: 'collapseFileEdits', value: false });
      assert.equal(p2.isError, false, p2.text);
      const p3 = await client1.callTool('app_set_ui_pref', { key: 'hideBlankIdleSessions', value: true });
      assert.equal(p3.isError, false, p3.text);
      const p4 = await client1.callTool('app_set_ui_pref', { key: 'fxEnabled', value: false });
      assert.equal(p4.isError, false, p4.text);
      assert.deepStrictEqual(p4.structuredContent.snapshot.uiPrefs, {
        onboardingDismissed: true,
        collapseFileEdits: false,
        hideBlankIdleSessions: true,
        fxEnabled: false,
      });
    } finally {
      await client1.close();
    }

    // Reopen fresh MCP server process and verify SQLite meta persistence
    const client2 = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client2.initialize();
      const dash = await client2.callTool('sync_dashboard', {});
      assert.equal(dash.isError, false);
      assert.deepStrictEqual(dash.structuredContent.uiPrefs, {
        onboardingDismissed: true,
        collapseFileEdits: false,
        hideBlankIdleSessions: true,
        fxEnabled: false,
      });
    } finally {
      await client2.close();
    }
  });

  it('app_acquire_lock (human-ui) infers workspaceKey from ws:* channel without polluting sessions and blocks AI PreToolUse edits', async () => {
    const dataDir = createTempDir('ui-proto-v2-hlock-');
    const ws = path.join(createTempDir('ui-proto-v2-hlock-ws-'), 'HumanLockRepo');
    fs.mkdirSync(ws, { recursive: true });
    const expectedWsKey = normalizeWorkspaceKey(ws);

    const peerId = 'conv-v2-hlock-peer';
    const startPeer = await runHook('SessionStart', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      modelName: 'pro',
    }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startPeer, 'SessionStart hlock peer'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:humanlockrepo-'));

    const client = new McpStdioClient(dataDir, 'ndjson');
    let humanLockId;
    try {
      await client.initialize();

      const emptyErr = await client.callTool('app_acquire_lock', { paths: [] });
      assert.equal(emptyErr.isError, true);

      // Omit workspace intentionally so app_acquire_lock infers workspaceKey from wsChannel
      const acqRes = await client.callTool('app_acquire_lock', {
        channel: wsChannel,
        paths: ['src/protected.mjs', 'config/*.json'],
        mode: 'exclusive',
        ttlSec: 900,
        reason: '人工核对关键配置',
      });
      assert.equal(acqRes.isError, false, acqRes.text);
      const sc = acqRes.structuredContent;
      assert.equal(sc.ok, true);
      assert.equal(sc.acquired.length, 2);

      const lockMain = sc.acquired.find((l) => l.pathPattern === 'src/protected.mjs');
      assert.ok(lockMain);
      humanLockId = lockMain.lockId;
      assert.equal(lockMain.workspaceKey, expectedWsKey);
      assert.equal(lockMain.channel, wsChannel);
      assert.equal(lockMain.ownerId, 'human-ui');
      assert.equal(lockMain.ownerAlias, '人工保护');
      assert.equal(lockMain.ownerRunState, 'running');
      assert.equal(lockMain.isHumanLock, true);
      assert.equal(lockMain.mode, 'exclusive');

      // Zero human-ui sessions across snapshot and sync_sessions
      assert.equal(sc.snapshot.sessions.some((s) => s.conversationId === 'human-ui'), false);
      const syncSessRes = await client.callTool('sync_sessions', { conversationId: peerId, workspace: ws });
      const syncSessJson = JSON.parse(syncSessRes.text);
      assert.equal(syncSessJson.sessions.some((s) => s.conversationId === 'human-ui'), false);
    } finally {
      await client.close();
    }

    // AI session edit on locked file must be denied by hook.mjs PreToolUse
    const denyOut = await runHook('PreToolUse', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'protected.mjs') } },
    }, dataDir);
    assert.equal(denyOut.decision, 'deny');
    assert.ok(denyOut.reason.includes('[SessionSync 文件锁拦截]'));
    assert.ok(denyOut.reason.includes('人工保护'));

    const denyGlobOut = await runHook('PreToolUse', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: 'write_file', args: { Path: path.join(ws, 'config', 'prod.json') } },
    }, dataDir);
    assert.equal(denyGlobOut.decision, 'deny');

    // Releasing human lock via app_release_lock unblocks PreToolUse
    const client2 = new McpStdioClient(dataDir, 'ndjson');
    try {
      await client2.initialize();
      const relRes = await client2.callTool('app_release_lock', { lockId: humanLockId, force: true });
      assert.equal(relRes.isError, false, relRes.text);
      assert.equal(relRes.structuredContent.ok, true);
      assert.equal(relRes.structuredContent.releasedCount, 1);
    } finally {
      await client2.close();
    }

    const allowAfterRelease = await runHook('PreToolUse', {
      conversationId: peerId,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: 'edit_file', args: { Path: path.join(ws, 'src', 'protected.mjs') } },
    }, dataDir);
    assert.deepStrictEqual(allowAfterRelease, { decision: 'allow' });

    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM topic_members WHERE conversation_id = 'human-ui'").get().c, 0);
    } finally {
      db.close();
    }
  });

  it('app_apply_playbook atomically creates topic, 3 dependency-chained tasks, and urgent requireAck kickoff across all 4 playbooks with zero human-ui session pollution', async () => {
    const dataDir = createTempDir('ui-proto-v2-playbook-');
    const ws = path.join(createTempDir('ui-proto-v2-playbook-ws-'), 'PlaybookRepo');
    fs.mkdirSync(ws, { recursive: true });

    const sessA = 'conv-pb-alpha-111';
    const sessB = 'conv-pb-beta-222';
    const startA = await runHook('SessionStart', { conversationId: sessA, workspacePaths: [ws], cwd: ws, modelName: 'pro' }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startA, 'SessionStart playbook A'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:playbookrepo-'));
    await runHook('SessionStart', { conversationId: sessB, workspacePaths: [ws], cwd: ws, modelName: 'flash' }, dataDir);

    const playbooks = [
      { id: 'coder_reviewer', title: '代码实现与独立审查', goal: '重构鉴权中间件' },
      { id: 'api_contract', title: '接口契约对齐与联调', goal: '对齐订单分页参数' },
      { id: 'bug_triage', title: '问题定界与修复会诊', goal: '' },
      { id: 'safe_refactor', title: '模块边界划分与防冲突重构', goal: '拆分 SQLite 存储层' },
    ];

    const client = new McpStdioClient(dataDir, 'ndjson');
    const createdTopicIds = [];
    try {
      await client.initialize();

      const missingIdRes = await client.callTool('app_apply_playbook', { playbookId: '   ' });
      assert.equal(missingIdRes.isError, true);

      const unknownRes = await client.callTool('app_apply_playbook', { playbookId: 'nonexistent_playbook' });
      assert.equal(unknownRes.isError, true);

      for (const pb of playbooks) {
        const res = await client.callTool('app_apply_playbook', {
          playbookId: pb.id,
          channel: wsChannel,
          memberIds: [sessA, sessB, 'human-ui'],
          customGoal: pb.goal,
        });
        assert.equal(res.isError, false, `${pb.id} failed: ${res.text}`);
        const sc = res.structuredContent;
        assert.equal(sc.ok, true);
        assert.equal(sc.applied.playbookId, pb.id);
        assert.equal(sc.applied.channel, wsChannel);

        const topic = sc.applied.topic;
        assert.ok(topic && /^t-[0-9a-f]+$/.test(topic.topicId));
        assert.equal(topic.channel, wsChannel);
        assert.equal(topic.status, 'open');
        assert.equal(topic.createdBy, 'human-ui');
        assert.equal(topic.createdByAlias, '人工调度');
        assert.ok(topic.title.includes(pb.title));
        if (pb.goal) {
          assert.ok(topic.title.includes(pb.goal));
        }
        assert.deepStrictEqual(topic.memberIds, [sessA, sessB]);
        createdTopicIds.push(topic.topicId);

        const tasks = sc.applied.tasks;
        assert.equal(tasks.length, 3, `${pb.id} must create exactly 3 tasks`);
        assert.equal(tasks[0].priority, 'urgent');
        assert.equal(tasks[0].status, 'todo');
        assert.deepStrictEqual(tasks[0].dependsOn, []);
        assert.equal(tasks[0].isDependencyBlocked, false);
        assert.deepStrictEqual(tasks[0].blockingTaskIds, []);
        if (pb.goal) {
          assert.ok(tasks[0].description.includes(pb.goal));
        }

        assert.equal(tasks[1].status, 'todo');
        assert.deepStrictEqual(tasks[1].dependsOn, [tasks[0].taskId]);
        assert.equal(tasks[1].isDependencyBlocked, true);
        assert.deepStrictEqual(tasks[1].blockingTaskIds, [tasks[0].taskId]);

        assert.equal(tasks[2].status, 'todo');
        assert.deepStrictEqual(tasks[2].dependsOn, [tasks[1].taskId]);
        assert.equal(tasks[2].isDependencyBlocked, true);
        assert.deepStrictEqual(tasks[2].blockingTaskIds, [tasks[1].taskId]);

        // Snapshot verification
        const snap = sc.snapshot;
        assert.equal(snap.sessions.some((s) => s.conversationId === 'human-ui'), false);
        const snapTasks = snap.tasks.filter((t) => t.topicId === topic.topicId);
        assert.equal(snapTasks.length, 3);
        assert.equal(snapTasks.find((t) => t.taskId === tasks[1].taskId)?.isDependencyBlocked, true);
        assert.equal(snapTasks.find((t) => t.taskId === tasks[2].taskId)?.isDependencyBlocked, true);

        const kickoffMsg = snap.messages.find((m) => m.seq === sc.applied.kickoffSeq);
        assert.ok(kickoffMsg, `${pb.id} kickoff message must appear in snapshot`);
        assert.equal(kickoffMsg.channel, wsChannel);
        assert.equal(kickoffMsg.topicId, topic.topicId);
        assert.equal(kickoffMsg.senderId, 'human-ui');
        assert.equal(kickoffMsg.senderAlias, '人工调度');
        assert.equal(kickoffMsg.priority, 'urgent');
        assert.equal(kickoffMsg.requireAck, true);
        for (const t of tasks) {
          assert.ok(kickoffMsg.body.includes(t.taskId), `kickoff message must list task ${t.taskId}`);
        }
      }
    } finally {
      await client.close();
    }

    // Verify PreInvocation delivers urgent playbook kickoff messages to participant sessA
    const preA = await runHook('PreInvocation', {
      conversationId: sessA,
      workspacePaths: [ws],
      cwd: ws,
      invocationNum: 1,
    }, dataDir);
    const injected = assertStrictInjectSteps(preA, 'PreInvocation receives playbook kickoff');
    assert.ok(injected.includes('[协作剧本启动]'));
    assert.ok(injected.includes(createdTopicIds[0]));

    const db = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM topic_members WHERE conversation_id = 'human-ui'").get().c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM topics').get().c, 4);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c, 12);
    } finally {
      db.close();
    }
  });
});

describe('v3.0.0 MCP App agy CLI orchestration protocol suite', () => {
  it('app_cli_environment probes/caches mock agy models and app_discover_cli_sessions filters conversation_summaries + tracks alreadyImported', async () => {
    const dataDir = createTempDir('ui-proto-v3-env-');
    const mockDir = createTempDir('ui-proto-v3-mock-');
    const ws1 = path.join(createTempDir('ui-proto-v3-ws1-'), 'CliDiscOne');
    const ws2 = path.join(createTempDir('ui-proto-v3-ws2-'), 'CliDiscTwo');
    fs.mkdirSync(ws1, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });

    const { mockAgyPath, traceFile } = createMockAgyFixture(mockDir);
    const summaryDbPath = path.join(mockDir, 'conversation_summaries.db');
    createCliSummaryDbFixture(summaryDbPath, [
      {
        conversation_id: 'cli-conv-disc-111',
        app_data_dir: 'antigravity-cli',
        title: '重构 SQLite 存储层',
        preview: '分析 WAL 与锁机制',
        step_count: 14,
        last_modified_time: '2026-12-18T09:00:00Z',
        workspace_uris: JSON.stringify([pathToFileURL(ws1).href]),
        status: 'IDLE',
        parent_conversation_id: '',
        killed: 0,
      },
      {
        conversation_id: 'cli-conv-disc-222',
        app_data_dir: 'antigravity-cli',
        title: '',
        preview: '修复 E2E 竞态超时问题',
        step_count: 7,
        last_modified_time: '2026-12-18T08:30:00Z',
        workspace_uris: pathToFileURL(ws2).href,
        status: 'DONE',
        parent_conversation_id: null,
        killed: 0,
      },
      {
        conversation_id: 'desktop-conv-ignored',
        app_data_dir: 'antigravity',
        title: 'Desktop session',
        last_modified_time: '2026-12-18T09:10:00Z',
        killed: 0,
      },
      {
        conversation_id: 'cli-conv-killed-ignored',
        app_data_dir: 'antigravity-cli',
        title: 'Killed CLI session',
        last_modified_time: '2026-12-18T09:11:00Z',
        killed: 1,
      },
      {
        conversation_id: 'cli-subagent-ignored',
        app_data_dir: 'antigravity-cli',
        title: 'Subagent CLI session',
        last_modified_time: '2026-12-18T09:12:00Z',
        parent_conversation_id: 'cli-conv-disc-111',
        killed: 0,
      },
    ]);

    const client = new McpStdioClient(dataDir, 'ndjson', {
      SESSION_SYNC_AGY_BIN: mockAgyPath,
      SESSION_SYNC_CLI_SUMMARY_DB: summaryDbPath,
      MOCK_AGY_TRACE_FILE: traceFile,
    });
    try {
      await client.initialize();

      // 1. app_cli_environment probes models + discoverableCount
      const envRes1 = await client.callTool('app_cli_environment', {});
      assert.equal(envRes1.isError, false, envRes1.text);
      const cliEnv = envRes1.structuredContent.cliEnv;
      assert.equal(envRes1.structuredContent.ok, true);
      assert.equal(cliEnv.installed, true);
      assert.equal(cliEnv.agyBin, path.resolve(mockAgyPath));
      assert.equal(cliEnv.safeSettingsReady, true);
      assert.equal(cliEnv.discoverableCount, 2);
      assert.deepStrictEqual(cliEnv.models, [
        { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
        { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
        { id: 'claude-sonnet-4', label: 'Claude Sonnet 4' },
      ]);
      assert.equal(readMockTrace(traceFile).filter((r) => r.cmd === 'models').length, 1);

      // Cached call does not re-spawn mock agy models
      const envResCached = await client.callTool('app_cli_environment', {});
      assert.equal(envResCached.isError, false);
      assert.equal(envResCached.structuredContent.cliEnv.models.length, 3);
      assert.equal(readMockTrace(traceFile).filter((r) => r.cmd === 'models').length, 1);

      // refresh: true forces re-probe
      const envResRefresh = await client.callTool('app_cli_environment', { refresh: true });
      assert.equal(envResRefresh.isError, false);
      assert.equal(readMockTrace(traceFile).filter((r) => r.cmd === 'models').length, 2);

      // 2. app_discover_cli_sessions returns sorted non-killed root antigravity-cli sessions
      const discRes = await client.callTool('app_discover_cli_sessions', { limit: 10 });
      assert.equal(discRes.isError, false, discRes.text);
      const localSessions = discRes.structuredContent.localSessions;
      assert.equal(discRes.structuredContent.ok, true);
      assert.equal(localSessions.length, 2);

      const first = localSessions[0];
      assert.equal(first.conversationId, 'cli-conv-disc-111');
      assert.equal(first.shortId, 'cli-co');
      assert.equal(first.title, '重构 SQLite 存储层');
      assert.equal(first.preview, '分析 WAL 与锁机制');
      assert.equal(first.stepCount, 14);
      assert.equal(normalizeWorkspaceKey(first.workspace), normalizeWorkspaceKey(ws1));
      assert.equal(first.alreadyImported, false);
      assert.equal(first.cliAutoWake, false);
      assert.equal(first.runState, 'idle');

      const second = localSessions[1];
      assert.equal(second.conversationId, 'cli-conv-disc-222');
      assert.equal(second.title, '修复 E2E 竞态超时问题');
      assert.equal(normalizeWorkspaceKey(second.workspace), normalizeWorkspaceKey(ws2));
      assert.equal(second.alreadyImported, false);

      // limit parameter bounds results
      const discLimited = await client.callTool('app_discover_cli_sessions', { limit: 1 });
      assert.equal(discLimited.structuredContent.localSessions.length, 1);
      assert.equal(discLimited.structuredContent.localSessions[0].conversationId, 'cli-conv-disc-111');

      // 3. Import first session (without wakePrompt) -> alreadyImported flips to true
      const importRes = await client.callTool('app_import_cli_session', {
        conversationId: 'cli-conv-disc-111',
        alias: 'SQLite-CLI',
        workspace: ws1,
        autoWake: false,
      });
      assert.equal(importRes.isError, false, importRes.text);
      assert.equal(importRes.structuredContent.session.runtime, 'cli');
      assert.equal(importRes.structuredContent.session.cliAutoWake, false);

      const discAfter = await client.callTool('app_discover_cli_sessions', { limit: 10 });
      const afterFirst = discAfter.structuredContent.localSessions.find((s) => s.conversationId === 'cli-conv-disc-111');
      const afterSecond = discAfter.structuredContent.localSessions.find((s) => s.conversationId === 'cli-conv-disc-222');
      assert.equal(afterFirst?.alreadyImported, true);
      assert.equal(afterFirst?.alias, 'SQLite-CLI');
      assert.equal(afterFirst?.cliAutoWake, false);
      assert.equal(afterFirst?.runState, 'idle');
      assert.equal(afterSecond?.alreadyImported, false);
    } finally {
      await trackAndVerifyNoStrayCliProcesses(dataDir, traceFile);
      await client.close();
    }
  });

  it('app_import_cli_session (with wakePrompt), app_configure_cli_session, and cli_ready delivery receipt transitions on app_post_message & app_apply_playbook', async () => {
    const dataDir = createTempDir('ui-proto-v3-import-');
    const mockDir = createTempDir('ui-proto-v3-import-mock-');
    const ws = path.join(createTempDir('ui-proto-v3-import-ws-'), 'ImportWakeRepo');
    fs.mkdirSync(ws, { recursive: true });
    const { mockAgyPath, traceFile } = createMockAgyFixture(mockDir);

    const desktopId = 'conv-v3-desktop-peer';
    const startDesktop = await runHook('SessionStart', {
      conversationId: desktopId,
      workspacePaths: [ws],
      cwd: ws,
      modelName: 'pro',
    }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startDesktop, 'SessionStart v3 desktop'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:importwakerepo-'));
    await runHook('Stop', {
      conversationId: desktopId,
      workspacePaths: [ws],
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    }, dataDir);

    const cliCid = 'cli-imported-wake-101';
    const cliTopicCid = 'cli-imported-topic-202';

    const client = new McpStdioClient(dataDir, 'ndjson', {
      SESSION_SYNC_AGY_BIN: mockAgyPath,
      MOCK_AGY_TRACE_FILE: traceFile,
    });
    try {
      await client.initialize();

      // Validation errors
      assert.equal((await client.callTool('app_import_cli_session', { conversationId: '   ' })).isError, true);
      assert.equal((await client.callTool('app_configure_cli_session', { conversationId: '' })).isError, true);
      assert.equal((await client.callTool('app_configure_cli_session', { conversationId: 'missing-cli-999' })).isError, true);

      // 1. app_import_cli_session with wakePrompt triggers detached wakeup
      const importRes = await client.callTool('app_import_cli_session', {
        conversationId: cliCid,
        alias: 'CLI助手',
        workspace: ws,
        channel: wsChannel,
        autoWake: true,
        permissionMode: 'safe',
        model: 'gemini-4-hydrogen-low',
        wakePrompt: '[[ECHO:IMPORT_WAKE_OK]] 请立即报到',
      });
      assert.equal(importRes.isError, false, importRes.text);
      const impSc = importRes.structuredContent;
      assert.equal(impSc.ok, true);
      assert.equal(impSc.session.conversationId, cliCid);
      assert.equal(impSc.session.runtime, 'cli');
      assert.equal(impSc.session.cliManaged, true);
      assert.equal(impSc.session.cliAutoWake, true);
      assert.equal(impSc.session.cliPermissionMode, 'safe');
      assert.equal(impSc.session.cliModel, 'gemini-4-hydrogen-low');
      assert.deepStrictEqual(impSc.autoWake?.wokenIds, [cliCid]);

      const afterImportWake = await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const sess = snap.structuredContent.sessions.find((s) => s.conversationId === cliCid);
        const reply = snap.structuredContent.messages.find(
          (m) => m.senderId === cliCid && m.body.includes('MOCK_REPLY:IMPORT_WAKE_OK:')
        );
        if (sess && sess.runState === 'cli_ready' && sess.cliActivePid === 0 && reply) {
          return { snap: snap.structuredContent, sess, reply };
        }
        return null;
      }, { timeoutMs: 10000, intervalMs: 60, label: 'import wakePrompt detached worker completion' });

      assert.equal(afterImportWake.sess.isCliReady, true);
      assert.equal(afterImportWake.sess.status, 'online');
      const wakePromptMsg = afterImportWake.snap.messages.find(
        (m) => m.senderId === 'human-ui' && m.body.includes('[[ECHO:IMPORT_WAKE_OK]]')
      );
      assert.equal(wakePromptMsg?.delivery?.state, 'delivered');
      assert.deepStrictEqual(wakePromptMsg?.delivery?.deliveredAliases, ['CLI助手']);

      // Verify CLI logs & safe settings & args passed to mock-agy
      const importLogs = await client.callTool('app_get_cli_logs', { conversationId: cliCid });
      assert.equal(importLogs.isError, false);
      const kinds = importLogs.structuredContent.events.map((e) => e.kind);
      assert.ok(kinds.includes('init'));
      assert.ok(kinds.includes('wake_init'));
      assert.ok(kinds.includes('tool_start'));
      assert.ok(kinds.includes('tool_done'));
      assert.ok(kinds.includes('result'));

      const firstTrace = readMockTrace(traceFile).find((r) => r.cmd === 'turn' && r.cid === cliCid);
      assert.ok(firstTrace);
      assert.ok(firstTrace.args.includes('-r') && firstTrace.args.includes(cliCid));
      assert.ok(firstTrace.args.includes('--model') && firstTrace.args.includes('gemini-4-hydrogen-low'));
      assert.ok(firstTrace.args.includes('--mode') && firstTrace.args.includes('accept-edits'));
      assert.equal(firstTrace.runtime, 'cli');
      assert.equal(firstTrace.cliManaged, '1');
      const safeSettings = JSON.parse(fs.readFileSync(path.join(dataDir, 'cli-safe-settings.json'), 'utf8'));
      assert.deepStrictEqual(safeSettings.permissions.allow, ['mcp(session-sync_bus/*)', 'mcp(agy-fast_fast/*)']);

      // 2. app_configure_cli_session: toggle autoWake=false, switch permissionMode=auto_all, reset model=''
      const cfgOff = await client.callTool('app_configure_cli_session', {
        conversationId: cliCid,
        autoWake: false,
        permissionMode: 'auto_all',
        model: '',
        alias: 'CLI助手-静默',
      });
      assert.equal(cfgOff.isError, false, cfgOff.text);
      assert.equal(cfgOff.structuredContent.session.cliAutoWake, false);
      assert.equal(cfgOff.structuredContent.session.cliPermissionMode, 'auto_all');
      assert.equal(cfgOff.structuredContent.session.cliModel, '');
      assert.equal(cfgOff.structuredContent.session.alias, 'CLI助手-静默');
      assert.equal(cfgOff.structuredContent.session.runState, 'idle');
      assert.equal(cfgOff.structuredContent.session.isCliReady, false);

      // Sending while autoWake=false must stay queued_idle with 0 wakeups
      const traceCountBeforeOff = readMockTrace(traceFile).length;
      const postWhileOff = await client.callTool('app_post_message', {
        channel: wsChannel,
        to: cliCid,
        priority: 'urgent',
        message: '静默配置不应唤醒',
      });
      assert.equal(postWhileOff.isError, false);
      assert.deepStrictEqual(postWhileOff.structuredContent.autoWake.wokenIds, []);
      assert.equal(postWhileOff.structuredContent.published.delivery.state, 'queued_idle');
      assert.equal(postWhileOff.structuredContent.published.delivery.pendingIdleCount, 1);
      await delay(200);
      assert.equal(readMockTrace(traceFile).length, traceCountBeforeOff);

      // Re-enable autoWake=true -> returns to cli_ready
      const cfgOn = await client.callTool('app_configure_cli_session', {
        conversationId: cliCid,
        autoWake: true,
        alias: 'CLI助手',
      });
      assert.equal(cfgOn.isError, false);
      assert.equal(cfgOn.structuredContent.session.cliAutoWake, true);
      assert.equal(cfgOn.structuredContent.session.runState, 'cli_ready');
      assert.equal(cfgOn.structuredContent.session.isCliReady, true);

      // 3. cli_ready delivery receipt transition on app_post_message (pending_wakeup -> delivered)
      const postWake = await client.callTool('app_post_message', {
        channel: wsChannel,
        to: cliCid,
        priority: 'urgent',
        message: '[[ECHO:POST_WAKE_OK]] 确认接口参数',
      });
      assert.equal(postWake.isError, false, postWake.text);
      const postSeq = postWake.structuredContent.published.seq;
      assert.equal(postWake.structuredContent.published.delivery.state, 'pending_wakeup');
      assert.equal(postWake.structuredContent.published.delivery.pendingWatchableCount, 1);
      assert.equal(postWake.structuredContent.published.delivery.pendingIdleCount, 0);
      assert.deepStrictEqual(postWake.structuredContent.published.delivery.pendingAliases, ['CLI助手']);
      assert.deepStrictEqual(postWake.structuredContent.autoWake.wokenIds, [cliCid]);

      const afterPostWake = await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const sess = snap.structuredContent.sessions.find((s) => s.conversationId === cliCid);
        const targetMsg = snap.structuredContent.messages.find((m) => m.seq === postSeq);
        const reply = snap.structuredContent.messages.find(
          (m) => m.senderId === cliCid && m.body.includes('MOCK_REPLY:POST_WAKE_OK:')
        );
        if (sess && sess.runState === 'cli_ready' && sess.cliActivePid === 0 && targetMsg?.delivery?.state === 'delivered' && reply) {
          return { snap: snap.structuredContent, targetMsg, reply };
        }
        return null;
      }, { timeoutMs: 10000, intervalMs: 60, label: 'app_post_message cli_ready delivery transition' });

      assert.equal(afterPostWake.targetMsg.delivery.deliveredCount, 1);
      assert.equal(afterPostWake.targetMsg.delivery.pendingCount, 0);
      assert.deepStrictEqual(afterPostWake.targetMsg.delivery.deliveredAliases, ['CLI助手']);

      // Latest mock turn used --dangerously-skip-permissions and omitted --model after config reset
      const latestTurnTrace = readMockTrace(traceFile).filter((r) => r.cmd === 'turn' && r.cid === cliCid).at(-1);
      assert.ok(latestTurnTrace.args.includes('--dangerously-skip-permissions'));
      assert.equal(latestTurnTrace.args.includes('--model'), false);

      // 4. cli_ready delivery receipt transition on app_apply_playbook
      const pbRes = await client.callTool('app_apply_playbook', {
        playbookId: 'coder_reviewer',
        channel: wsChannel,
        memberIds: [cliCid],
        customGoal: '[[ECHO:PB_WAKE_OK]] 审查认证链路',
      });
      assert.equal(pbRes.isError, false, pbRes.text);
      const pbSc = pbRes.structuredContent;
      assert.equal(pbSc.ok, true);
      assert.deepStrictEqual(pbSc.autoWake?.wokenIds, [cliCid]);
      const pbTopicId = pbSc.applied.topic.topicId;
      const pbKickoffSeq = pbSc.applied.kickoffSeq;

      const afterPbWake = await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { topicId: pbTopicId });
        const sess = snap.structuredContent.sessions.find((s) => s.conversationId === cliCid);
        const kickoffMsg = snap.structuredContent.messages.find((m) => m.seq === pbKickoffSeq);
        const reply = snap.structuredContent.messages.find(
          (m) => m.senderId === cliCid && m.topicId === pbTopicId && m.body.includes('MOCK_REPLY:PB_WAKE_OK:')
        );
        if (sess && sess.runState === 'cli_ready' && sess.cliActivePid === 0 && kickoffMsg?.delivery?.state === 'delivered' && reply) {
          return { kickoffMsg, reply };
        }
        return null;
      }, { timeoutMs: 10000, intervalMs: 60, label: 'app_apply_playbook cli_ready delivery transition' });

      assert.equal(afterPbWake.kickoffMsg.delivery.deliveredCount, 1);
      assert.equal(afterPbWake.kickoffMsg.delivery.pendingCount, 0);
      assert.deepStrictEqual(afterPbWake.kickoffMsg.delivery.deliveredAliases, ['CLI助手']);

      // 5. Importing another CLI session directly into a topic without passing channel resolves topic channel cleanly
      const topicImportRes = await client.callTool('app_import_cli_session', {
        conversationId: cliTopicCid,
        alias: '话题接管CLI',
        topicId: pbTopicId,
        wakePrompt: '[[ECHO:TOPIC_IMPORT_OK]] 接管话题复核',
      });
      assert.equal(topicImportRes.isError, false, topicImportRes.text);
      assert.deepStrictEqual(topicImportRes.structuredContent.autoWake?.wokenIds, [cliTopicCid]);

      const topicImportAfter = await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { topicId: pbTopicId });
        const sess = snap.structuredContent.sessions.find((s) => s.conversationId === cliTopicCid);
        const topicMeta = snap.structuredContent.topics.find((t) => t.topicId === pbTopicId);
        const reply = snap.structuredContent.messages.find(
          (m) => m.senderId === cliTopicCid && m.topicId === pbTopicId && m.body.includes('MOCK_REPLY:TOPIC_IMPORT_OK:')
        );
        return sess && sess.runState === 'cli_ready' && sess.cliActivePid === 0 && reply
          ? { topicMeta, reply }
          : null;
      }, { timeoutMs: 10000, intervalMs: 60, label: 'topic import wakePrompt completion' });
      assert.ok(topicImportAfter.topicMeta?.memberIds.includes(cliTopicCid));
      const topicImportLogs = await client.callTool('app_get_cli_logs', { conversationId: cliTopicCid });
      assert.ok(topicImportLogs.structuredContent.events.some((e) => e.kind === 'wake_init' && e.detail.includes('TOPIC_IMPORT_OK')));
    } finally {
      await trackAndVerifyNoStrayCliProcesses(dataDir, traceFile);
      await client.close();
    }
  });

  it('app_spawn_cli_worker (single + workers squad), cli_jobs lifecycle, app_get_cli_logs, and app_stop_cli_worker leave 0 stray processes', async () => {
    const dataDir = createTempDir('ui-proto-v3-spawn-');
    const mockDir = createTempDir('ui-proto-v3-spawn-mock-');
    const ws = path.join(createTempDir('ui-proto-v3-spawn-ws-'), 'SpawnWorkerRepo');
    fs.mkdirSync(ws, { recursive: true });
    const { mockAgyPath, traceFile } = createMockAgyFixture(mockDir);

    const anchorId = 'conv-v3-spawn-anchor';
    const startAnchor = await runHook('SessionStart', {
      conversationId: anchorId,
      workspacePaths: [ws],
      cwd: ws,
      modelName: 'pro',
    }, dataDir);
    const wsChannel = /channels=([^\s|]+)/.exec(assertStrictInjectSteps(startAnchor, 'SessionStart v3 spawn anchor'))?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:spawnworkerrepo-'));

    const client = new McpStdioClient(dataDir, 'ndjson', {
      SESSION_SYNC_AGY_BIN: mockAgyPath,
      MOCK_AGY_TRACE_FILE: traceFile,
    });
    try {
      await client.initialize();

      // Validation errors on app_get_cli_logs and app_stop_cli_worker
      assert.equal((await client.callTool('app_get_cli_logs', {})).isError, true);
      assert.equal((await client.callTool('app_stop_cli_worker', {})).isError, true);

      // 1. Single worker via app_spawn_cli_worker
      const singleSpawn = await client.callTool('app_spawn_cli_worker', {
        alias: '单兵后端',
        cwd: ws,
        channel: wsChannel,
        model: 'gemini-4-hydrogen-xhigh',
        permissionMode: 'safe',
        initialPrompt: '[[ECHO:SINGLE_SPAWN_OK]] 初始化接口服务',
      });
      assert.equal(singleSpawn.isError, false, singleSpawn.text);
      const sSc = singleSpawn.structuredContent;
      assert.equal(sSc.ok, true);
      assert.equal(sSc.launchedCount, 1);
      assert.equal(sSc.jobs.length, 1);
      const singleJobId = sSc.jobs[0].jobId;
      assert.match(singleJobId, /^cli-job-[0-9a-f]+$/);
      assert.equal(sSc.jobs[0].alias, '单兵后端');
      assert.equal(sSc.jobs[0].channel, wsChannel);
      assert.ok(sSc.snapshot.activeCliJobs.some((j) => j.jobId === singleJobId));

      const singleDone = await waitForCondition(async () => {
        const logsByJob = await client.callTool('app_get_cli_logs', { jobId: singleJobId });
        const events = logsByJob.structuredContent.events;
        const resultEv = events.find((e) => e.kind === 'result');
        if (!resultEv) return null;
        const cid = resultEv.conversationId;
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const sess = snap.structuredContent.sessions.find((s) => s.conversationId === cid);
        const reply = snap.structuredContent.messages.find(
          (m) => m.senderId === cid && m.body.includes('MOCK_REPLY:SINGLE_SPAWN_OK:')
        );
        if (sess && sess.runState === 'cli_ready' && sess.cliActivePid === 0 && reply) {
          return { cid, events, sess, reply, snap: snap.structuredContent };
        }
        return null;
      }, { timeoutMs: 10000, intervalMs: 60, label: 'single app_spawn_cli_worker completion' });

      assert.equal(singleDone.sess.alias, '单兵后端');
      assert.equal(singleDone.sess.runtime, 'cli');
      assert.equal(singleDone.sess.cliManaged, true);
      assert.equal(singleDone.sess.cliAutoWake, true);
      assert.equal(singleDone.sess.isCliReady, true);
      assert.equal(singleDone.snap.activeCliJobs.some((j) => j.jobId === singleJobId), false, 'completed job must leave activeCliJobs');
      assert.ok(singleDone.events.some((e) => e.kind === 'init'));
      assert.ok(singleDone.events.some((e) => e.kind === 'tool_start'));
      assert.ok(singleDone.events.some((e) => e.kind === 'tool_done'));
      assert.ok(singleDone.events.some((e) => e.kind === 'result'));

      const logsByConv = await client.callTool('app_get_cli_logs', { conversationId: singleDone.cid, limit: 20 });
      assert.equal(logsByConv.isError, false);
      assert.equal(logsByConv.structuredContent.session?.conversationId, singleDone.cid);
      assert.ok(logsByConv.structuredContent.events.length >= 4);

      // Verify cli_jobs table persisted status='done' and conversation_id
      const dbCheck1 = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
      try {
        const jobRow = dbCheck1.prepare('SELECT * FROM cli_jobs WHERE job_id = ?').get(singleJobId);
        assert.equal(jobRow?.status, 'done');
        assert.equal(jobRow?.conversation_id, singleDone.cid);
        if (jobRow?.pid > 0) trackedCliPids.add(Number(jobRow.pid));
      } finally {
        dbCheck1.close();
      }

      // 2. Squad array via app_spawn_cli_worker
      const squadSpawn = await client.callTool('app_spawn_cli_worker', {
        workers: [
          {
            alias: 'Squad-Dev',
            cwd: ws,
            channel: wsChannel,
            permissionMode: 'safe',
            initialPrompt: '[[ECHO:SQUAD_DEV_OK]] 实现模块',
          },
          {
            alias: 'Squad-Rev',
            cwd: ws,
            channel: wsChannel,
            permissionMode: 'auto_all',
            initialPrompt: '[[ECHO:SQUAD_REV_OK]] 独立审查',
          },
        ],
      });
      assert.equal(squadSpawn.isError, false, squadSpawn.text);
      const qSc = squadSpawn.structuredContent;
      assert.equal(qSc.ok, true);
      assert.equal(qSc.launchedCount, 2);
      assert.equal(qSc.jobs.length, 2);
      const devJobId = qSc.jobs[0].jobId;
      const revJobId = qSc.jobs[1].jobId;

      const squadDone = await waitForCondition(async () => {
        const devLogs = await client.callTool('app_get_cli_logs', { jobId: devJobId });
        const revLogs = await client.callTool('app_get_cli_logs', { jobId: revJobId });
        const devRes = devLogs.structuredContent.events.find((e) => e.kind === 'result');
        const revRes = revLogs.structuredContent.events.find((e) => e.kind === 'result');
        if (!devRes || !revRes) return null;
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const devSess = snap.structuredContent.sessions.find((s) => s.conversationId === devRes.conversationId);
        const revSess = snap.structuredContent.sessions.find((s) => s.conversationId === revRes.conversationId);
        const devMsg = snap.structuredContent.messages.find(
          (m) => m.senderId === devRes.conversationId && m.body.includes('MOCK_REPLY:SQUAD_DEV_OK:')
        );
        const revMsg = snap.structuredContent.messages.find(
          (m) => m.senderId === revRes.conversationId && m.body.includes('MOCK_REPLY:SQUAD_REV_OK:')
        );
        if (
          devSess?.runState === 'cli_ready' && devSess.cliActivePid === 0 &&
          revSess?.runState === 'cli_ready' && revSess.cliActivePid === 0 &&
          devMsg && revMsg
        ) {
          return { devSess, revSess };
        }
        return null;
      }, { timeoutMs: 12000, intervalMs: 60, label: 'squad app_spawn_cli_worker completion' });

      assert.equal(squadDone.devSess.alias, 'Squad-Dev');
      assert.equal(squadDone.revSess.alias, 'Squad-Rev');

      // 3. app_stop_cli_worker stops active slow worker by conversationId AND a second slow worker by jobId
      const slowSpawn1 = await client.callTool('app_spawn_cli_worker', {
        alias: '慢速停止-ByConv',
        cwd: ws,
        channel: wsChannel,
        initialPrompt: '[[SLOW_TURN]] 阻塞任务1',
      });
      assert.equal(slowSpawn1.isError, false, slowSpawn1.text);
      const slowJob1Id = slowSpawn1.structuredContent.jobs[0].jobId;

      const running1 = await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const sess = snap.structuredContent.sessions.find((s) => s.alias === '慢速停止-ByConv');
        const job = snap.structuredContent.activeCliJobs.find((j) => j.jobId === slowJob1Id);
        if (sess && sess.runState === 'running' && sess.cliActivePid > 0 && job && job.status === 'running') {
          return { sess, job };
        }
        return null;
      }, { timeoutMs: 10000, intervalMs: 50, label: 'slowSpawn1 to enter running state' });

      const workerPid1 = running1.sess.cliActivePid;
      const slowCid1 = running1.sess.conversationId;
      trackedCliPids.add(workerPid1);
      const mockSlow1 = readMockTrace(traceFile).find((r) => r.cmd === 'turn' && r.cid === slowCid1);
      assert.ok(mockSlow1?.pid > 0);
      trackedCliPids.add(mockSlow1.pid);
      assert.equal(isPidAlive(workerPid1), true);
      assert.equal(isPidAlive(mockSlow1.pid), true);

      const stopRes1 = await client.callTool('app_stop_cli_worker', { conversationId: slowCid1 });
      assert.equal(stopRes1.isError, false, stopRes1.text);
      assert.equal(stopRes1.structuredContent.ok, true);
      assert.equal(stopRes1.structuredContent.conversationId, slowCid1);
      assert.equal(stopRes1.structuredContent.session?.cliActivePid, 0);
      assert.equal(stopRes1.structuredContent.session?.runState, 'cli_ready');
      assert.equal(stopRes1.structuredContent.session?.cliLastStep, '⏹ 已手动停止执行');

      await waitForCondition(
        () => !isPidAlive(workerPid1) && !isPidAlive(mockSlow1.pid),
        { timeoutMs: 6000, intervalMs: 50, label: 'slowSpawn1 worker & mock-agy exit' }
      );

      const stopLogs1 = await client.callTool('app_get_cli_logs', { conversationId: slowCid1 });
      assert.ok(stopLogs1.structuredContent.events.some((e) => e.kind === 'stopped' && e.summary === '⏹ 已手动停止执行'));

      // Second slow worker stopped by jobId
      const slowSpawn2 = await client.callTool('app_spawn_cli_worker', {
        alias: '慢速停止-ByJob',
        cwd: ws,
        channel: wsChannel,
        initialPrompt: '[[SLOW_TURN]] 阻塞任务2',
      });
      assert.equal(slowSpawn2.isError, false, slowSpawn2.text);
      const slowJob2Id = slowSpawn2.structuredContent.jobs[0].jobId;

      const running2 = await waitForCondition(async () => {
        const snap = await client.callTool('app_get_snapshot', { channel: wsChannel });
        const sess = snap.structuredContent.sessions.find((s) => s.alias === '慢速停止-ByJob');
        const job = snap.structuredContent.activeCliJobs.find((j) => j.jobId === slowJob2Id);
        if (sess && sess.runState === 'running' && sess.cliActivePid > 0 && job && job.status === 'running') {
          return { sess, job };
        }
        return null;
      }, { timeoutMs: 10000, intervalMs: 50, label: 'slowSpawn2 to enter running state' });

      const workerPid2 = running2.sess.cliActivePid;
      const slowCid2 = running2.sess.conversationId;
      trackedCliPids.add(workerPid2);
      const mockSlow2 = readMockTrace(traceFile).find((r) => r.cmd === 'turn' && r.cid === slowCid2);
      assert.ok(mockSlow2?.pid > 0);
      trackedCliPids.add(mockSlow2.pid);

      const stopRes2 = await client.callTool('app_stop_cli_worker', { jobId: slowJob2Id });
      assert.equal(stopRes2.isError, false, stopRes2.text);
      assert.equal(stopRes2.structuredContent.ok, true);
      assert.equal(stopRes2.structuredContent.jobId, slowJob2Id);
      assert.equal(stopRes2.structuredContent.session?.cliActivePid, 0);
      assert.equal(stopRes2.structuredContent.session?.runState, 'cli_ready');

      await waitForCondition(
        () => !isPidAlive(workerPid2) && !isPidAlive(mockSlow2.pid),
        { timeoutMs: 6000, intervalMs: 50, label: 'slowSpawn2 worker & mock-agy exit' }
      );

      const dbCheckStop = new DatabaseSync(path.join(dataDir, 'sync.db'), { readOnly: true });
      try {
        assert.equal(dbCheckStop.prepare('SELECT status FROM cli_jobs WHERE job_id = ?').get(slowJob1Id)?.status, 'cancelled');
        assert.equal(dbCheckStop.prepare('SELECT status FROM cli_jobs WHERE job_id = ?').get(slowJob2Id)?.status, 'cancelled');
      } finally {
        dbCheckStop.close();
      }
    } finally {
      await trackAndVerifyNoStrayCliProcesses(dataDir, traceFile);
      await client.close();
    }
  });
});

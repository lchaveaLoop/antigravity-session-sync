import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'hook.mjs');
const MCP_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
const CLI_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'cli.mjs');
const DASHBOARD_URI = 'ui://session-sync/dashboard.html';
const DEFAULT_ARTIFACT_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'brain',
  'ace13ad3-ec7d-404d-8707-990a29ee6ab2'
);
const P4_ARTIFACT_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'brain',
  'd6e2096f-bf71-4c96-a375-e21bc2b7890b'
);
const V1_ARTIFACT_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'brain',
  '8cd20bdc-c0ae-42f6-acce-4c5015cb5f40'
);
const V2_ARTIFACT_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'brain',
  'b1355473-f0cd-4fa8-a906-2170b5e510ce'
);
const V3_ARTIFACT_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'brain',
  'ef0bfe8c-9dca-49e9-b2f7-a81bfe252c3c'
);

function syncScreenshotCopyToBrain(srcPath, filename, brainDir = V1_ARTIFACT_DIR) {
  const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainRoot)) return null;
  const destPath = path.join(brainDir, filename);
  if (path.resolve(srcPath) !== path.resolve(destPath)) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
  }
  return destPath;
}

function getArtifactScreenshotPath(filename, defaultDir = DEFAULT_ARTIFACT_DIR) {
  if (process.env.SESSION_SYNC_E2E_SCREENSHOT_DIR) {
    return path.join(process.env.SESSION_SYNC_E2E_SCREENSHOT_DIR, filename);
  }
  const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (fs.existsSync(brainRoot)) {
    return path.join(defaultDir, filename);
  }
  return path.join(createTempDir('session-sync-e2e-shots-'), filename);
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function findStrayBrowserPidsForProfiles(profileDirs) {
  if (process.platform !== 'win32' || !Array.isArray(profileDirs) || profileDirs.length === 0) {
    return [];
  }
  const normalizedProfiles = profileDirs
    .map((d) => String(d || '').trim().toLowerCase())
    .filter(Boolean);
  if (normalizedProfiles.length === 0) return [];
  const psCmd = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine } | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
  ].join('; ');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows
      .filter((r) => {
        const cmd = String(r?.CommandLine || '').toLowerCase();
        return normalizedProfiles.some((dir) => cmd.includes(dir));
      })
      .map((r) => Number(r.ProcessId))
      .filter((pid) => Number.isFinite(pid) && pid > 0 && isPidAlive(pid));
  } catch {
    return [];
  }
}

async function assertNoStrayBrowserProcesses(mainPid, userDataDir) {
  const deadline = Date.now() + 8000;
  let strayPids = [];
  let mainAlive = true;
  while (Date.now() < deadline) {
    mainAlive = isPidAlive(mainPid);
    strayPids = findStrayBrowserPidsForProfiles([userDataDir]);
    if (!mainAlive && strayPids.length === 0) {
      return;
    }
    await sleep(150);
  }
  assert.equal(mainAlive, false, `Launched browser main PID ${mainPid} must exit after close()`);
  assert.deepStrictEqual(
    strayPids,
    [],
    `Expected 0 stray chrome.exe/msedge.exe processes for profile ${userDataDir}, found: ${strayPids.join(', ')}`
  );
}

const tempDirs = [];
const activeCleanups = new Set();
const activeWatchCleanups = new Set();

function findStrayWatchPids(dataDir) {
  if (process.platform !== 'win32' || !dataDir) return [];
  const normDir = String(dataDir).trim().toLowerCase();
  if (!normDir) return [];
  const psCmd = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine } | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
  ].join('; ');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows
      .filter((r) => {
        const cmd = String(r?.CommandLine || '').toLowerCase();
        return cmd.includes('cli.mjs') && cmd.includes('watch') && cmd.includes(normDir);
      })
      .map((r) => Number(r.ProcessId))
      .filter((pid) => Number.isFinite(pid) && pid > 0 && isPidAlive(pid));
  } catch {
    return [];
  }
}

async function assertNoStrayWatchProcesses(dataDir, trackedPids = []) {
  const deadline = Date.now() + 3000;
  let alivePids = [];
  let strayPids = [];
  while (Date.now() < deadline) {
    alivePids = trackedPids.filter((pid) => isPidAlive(pid));
    strayPids = findStrayWatchPids(dataDir);
    if (alivePids.length === 0 && strayPids.length === 0) {
      return;
    }
    await sleep(150);
  }
  assert.deepStrictEqual(alivePids, [], `Expected tracked watch PIDs to exit cleanly, still alive: ${alivePids.join(', ')}`);
  assert.deepStrictEqual(
    strayPids,
    [],
    `Expected 0 stray cli.mjs watch processes for ${dataDir}, found: ${strayPids.join(', ')}`
  );
}

function findStrayCliWorkerPids(dataDir, mockAgyPath = '') {
  const normDir = String(dataDir || '').trim().toLowerCase();
  const normMock = String(mockAgyPath || '').trim().toLowerCase();
  if (!normDir && !normMock) return [];
  if (process.platform === 'win32') {
    const psCmd = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine } | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
    ].join('; ');
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
      }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows
        .filter((r) => {
          const cmd = String(r?.CommandLine || '').toLowerCase();
          const isWorker = normDir && cmd.includes('cli.mjs') && cmd.includes('worker') && cmd.includes(normDir);
          const isMock = normMock && cmd.includes(normMock);
          return isWorker || isMock;
        })
        .map((r) => Number(r.ProcessId))
        .filter((pid) => Number.isFinite(pid) && pid > 0 && isPidAlive(pid));
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 5000 });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = /^(\d+)\s+([\s\S]+)$/.exec(line);
        return m ? { pid: Number(m[1]), cmd: m[2].toLowerCase() } : null;
      })
      .filter((item) => {
        if (!item || !Number.isFinite(item.pid) || item.pid <= 0 || item.pid === process.pid) return false;
        const isWorker = normDir && item.cmd.includes('cli.mjs') && item.cmd.includes('worker') && item.cmd.includes(normDir);
        const isMock = normMock && item.cmd.includes(normMock);
        return (isWorker || isMock) && isPidAlive(item.pid);
      })
      .map((item) => item.pid);
  } catch {
    return [];
  }
}

async function assertNoStrayCliWorkerProcesses(dataDir, mockAgyPath = '', timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let strayPids = [];
  while (Date.now() < deadline) {
    strayPids = findStrayCliWorkerPids(dataDir, mockAgyPath);
    if (strayPids.length === 0) return;
    await sleep(150);
  }
  assert.deepStrictEqual(
    strayPids,
    [],
    `Expected 0 stray cli.mjs worker or mock-agy processes for ${dataDir}, found: ${strayPids.join(', ')}`
  );
}

function createMockAgyScript(dir) {
  const scriptPath = path.join(dir, 'mock-agy.mjs');
  const script = `import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
if (args[0] === 'models') {
  process.stdout.write([
    'fetching models...',
    'MODEL_PLACEHOLDER_M37\\tGemini 4 Hydrogen (Low)',
    'MODEL_PLACEHOLDER_M35\\tClaude Sonnet 4.6 (Thinking)',
  ].join('\\n') + '\\n');
  process.exit(0);
}

let resumeId = '';
let prompt = '';
let model = '';
let mode = 'safe';
let autoAll = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-r' && args[i + 1]) {
    resumeId = args[++i];
  } else if (a === '-p' && args[i + 1]) {
    prompt = args[++i];
  } else if (a === '--model' && args[i + 1]) {
    model = args[++i];
  } else if (a === '--mode' && args[i + 1]) {
    mode = args[++i];
  } else if (a === '--dangerously-skip-permissions') {
    autoAll = true;
  }
}

const cid = resumeId || ('conv-cli-' + crypto.randomBytes(4).toString('hex'));
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

await delay(30);
emit({ event: 'init', conversation_id: cid });

await delay(30);
emit({
  event: 'step_update',
  step_update: {
    conversation_id: cid,
    step_type: 'tool',
    tool_name: 'mcp_session-sync_bus_sync_join',
    state: 'ACTIVE',
    tool_info: { name: 'sync_join', parameters: { conversationId: cid } },
  },
});

await delay(25);
emit({
  event: 'step_update',
  step_update: {
    conversation_id: cid,
    step_type: 'tool',
    tool_name: 'mcp_session-sync_bus_sync_join',
    state: 'DONE',
    duration_seconds: 0.1,
    tool_info: { output: 'ok' },
  },
});

await delay(25);
emit({
  event: 'step_update',
  step_update: {
    conversation_id: cid,
    step_type: 'tool',
    tool_name: 'mcp_session-sync_bus_sync_publish',
    state: 'ACTIVE',
    tool_info: {
      name: 'sync_publish',
      parameters: { model: model || 'default', permission: autoAll ? 'auto_all' : mode },
    },
  },
});

await delay(25);
emit({
  event: 'step_update',
  step_update: {
    conversation_id: cid,
    step_type: 'tool',
    tool_name: 'mcp_session-sync_bus_sync_publish',
    state: 'DONE',
    duration_seconds: 0.2,
    tool_info: { output: 'published' },
  },
});

let responseText = '';
if (prompt.includes('[SessionSync 自动唤醒]')) {
  if (prompt.includes('控制台指令')) {
    responseText = '已响应控制台紧急指令：完成权限校验与并发边界自检（0 异常）。';
  } else {
    responseText = '已通过零值守自动唤醒接收调度指令，认证文件锁与测试覆盖率核查通过（✓ 就绪）。';
  }
} else {
  const m = /「([^」]+)」/.exec(prompt);
  const alias = m ? m[1] : 'CLI-Worker';
  responseText = prompt.includes('任务：')
    ? \`[\${alias}] CLI 终端已初始化并完成首轮任务检查，进入 0-Token 待命。\`
    : \`[\${alias}] CLI 协同终端已报到上线，待命等待协同指令。\`;
}

emit({
  event: 'step_update',
  step_update: {
    conversation_id: cid,
    step_type: 'agent_response',
    text_delta: responseText,
  },
});

await delay(20);
emit({
  event: 'result',
  result: {
    conversation_id: cid,
    status: 'SUCCESS',
    duration_seconds: 0.3,
    usage: { total_tokens: 360 },
    response: responseText,
  },
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

function createMockCliSummaryDb(dbFilePath, rows = []) {
  fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
  const db = new DatabaseSync(dbFilePath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        app_data_dir TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        killed INTEGER NOT NULL DEFAULT 0
      );
    `);
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO conversation_summaries (
        conversation_id, app_data_dir, title, preview, step_count,
        last_modified_time, workspace_uris, status, parent_conversation_id, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      stmt.run(
        r.conversation_id,
        r.app_data_dir || 'antigravity-cli',
        r.title || '',
        r.preview || '',
        Number(r.step_count || 0),
        r.last_modified_time || '',
        r.workspace_uris || '[]',
        r.status || 'IDLE',
        r.parent_conversation_id || '',
        Number(r.killed || 0)
      );
    }
  } finally {
    db.close();
  }
  return dbFilePath;
}

function spawnWatchProcess({ conversationId, dataDir, intervalMs = 150, extraArgs = [] }) {
  const child = spawn(
    process.execPath,
    [
      '--no-warnings',
      CLI_SCRIPT,
      'watch',
      '--session',
      conversationId,
      '--interval-ms',
      String(intervalMs),
      '--data-dir',
      dataDir,
      ...extraArgs,
    ],
    {
      cwd: PLUGIN_ROOT,
      env: buildIsolatedEnv(dataDir),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }
  );

  let stdout = '';
  let stderr = '';
  let exited = false;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const handle = {
    child,
    pid: child.pid,
    isExited: () => exited,
    kill() {
      if (!exited && child.pid) {
        forceKillProcessTree(child.pid);
      }
      activeWatchCleanups.delete(handle);
    },
    waitExit(timeoutMs = 6000) {
      if (exited) return exitPromise;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`cli.mjs watch (pid=${child.pid}) timed out after ${timeoutMs}ms\nstdout=${stdout}\nstderr=${stderr}`));
        }, timeoutMs);
        exitPromise.then(
          (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
      });
    },
  };

  const exitPromise = new Promise((resolve, reject) => {
    child.on('error', (err) => {
      exited = true;
      activeWatchCleanups.delete(handle);
      reject(err);
    });
    child.on('close', (code, signal) => {
      exited = true;
      activeWatchCleanups.delete(handle);
      resolve({ code, signal, stdout, stderr });
    });
  });

  activeWatchCleanups.add(handle);
  return handle;
}

async function waitForStatusRunState({ conversationId, dataDir, expectedRunState, timeoutMs = 6000 }) {
  const deadline = Date.now() + timeoutMs;
  let lastSnapshot = null;
  while (Date.now() < deadline) {
    const res = await runNodeScript([CLI_SCRIPT, 'status', '--data-dir', dataDir], { dataDir });
    assert.equal(res.code, 0, `cli.mjs status exited with ${res.code}: stderr=${res.stderr}`);
    assert.equal(res.stderr.trim(), '', `cli.mjs status stderr: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim() || '{}');
    lastSnapshot = parsed;
    const sess = Array.isArray(parsed.sessions)
      ? parsed.sessions.find((s) => s.conversationId === conversationId)
      : null;
    if (sess && sess.runState === expectedRunState) {
      return sess;
    }
    await sleep(80);
  }
  throw new Error(
    `Timed out waiting for ${conversationId} runState=${expectedRunState}; last=${JSON.stringify(lastSnapshot?.sessions || [])}`
  );
}

function createTempDir(prefix = 'session-sync-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function findBrowserExecutable() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.CHROME_PATH || '',
    process.env.CHROME_BIN || '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`No Chrome/Edge executable found in expected paths: ${candidates.join(', ')}`);
}

function buildIsolatedEnv(dataDir, extraEnv = {}) {
  const env = { ...process.env };
  delete env.PLUGIN_DATA;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.SESSION_SYNC_DASHBOARD_HTML;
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

async function runHook(eventName, payload, dataDir) {
  const res = await runNodeScript([HOOK_SCRIPT, eventName], {
    stdinText: JSON.stringify(payload),
    dataDir,
  });
  assert.equal(res.code, 0, `hook ${eventName} exited with ${res.code}: stderr=${res.stderr}`);
  assert.equal(res.stderr.trim(), '', `hook ${eventName} stderr: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || '{}');
}

function assertStrictInjectSteps(out, label = 'hook output') {
  assert.deepStrictEqual(Object.keys(out), ['injectSteps'], `${label}: unexpected keys`);
  assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
  const text = out.injectSteps[0]?.systemMessage?.systemMessage;
  assert.equal(typeof text, 'string');
  return text;
}

class McpStdioClient {
  constructor(dataDir, extraEnv = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.buffer = Buffer.alloc(0);
    this.closed = false;

    this.child = spawn(process.execPath, ['--no-warnings', MCP_SCRIPT], {
      cwd: PLUGIN_ROOT,
      env: buildIsolatedEnv(dataDir, extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.exitPromise = new Promise((resolve, reject) => {
      this.child.on('error', reject);
      this.child.on('close', (code, signal) => {
        this.closed = true;
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`MCP closed (code=${code}, signal=${signal}) before id=${id}; stderr=${this.stderr}`));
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
      while (this.buffer.length > 0) {
        const nl = this.buffer.indexOf('\n');
        if (nl === -1) break;
        const line = this.buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
        this.buffer = this.buffer.subarray(nl + 1);
        if (line) {
          const msg = JSON.parse(line);
          if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        }
      }
    });
  }

  request(method, params = {}, timeoutMs = 10000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} (id=${id}) timed out; stderr=${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async initialize() {
    const resp = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mock-antigravity-host', version: '1.0.0' },
    });
    assert.equal(resp.error, undefined, `initialize failed: ${JSON.stringify(resp.error)}`);
    this.notify('notifications/initialized', {});
    return resp.result;
  }

  async callTool(name, args = {}) {
    const resp = await this.request('tools/call', { name, arguments: args });
    assert.equal(resp.error, undefined, `tools/call ${name} error: ${JSON.stringify(resp.error)}`);
    return resp.result;
  }

  async close() {
    if (this.closed) return { code: 0, signal: null, stderr: this.stderr };
    try {
      this.child.stdin.end();
    } catch {
      // Ignore already-closed stdin
    }
    const timer = setTimeout(() => {
      if (!this.closed) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // Ignore kill errors
        }
      }
    }, 2000);
    try {
      const res = await this.exitPromise;
      assert.equal(res.code, 0, `MCP exited with ${res.code}; stderr=${res.stderr}`);
      assert.equal(res.stderr.trim(), '', `MCP emitted stderr: ${res.stderr}`);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }
}

function buildMockHostHtml({ mode, hostCapabilities, hostContext }) {
  const configJson = JSON.stringify({ mode, hostCapabilities, hostContext }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>Mock Antigravity Host (${mode})</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
    #app-frame { display: block; width: 100vw; height: 100vh; border: 0; }
  </style>
</head>
<body>
  <iframe id="app-frame" sandbox="allow-scripts" src="/dashboard.html"></iframe>
  <script>
    const CONFIG = ${configJson};
    const frame = document.getElementById('app-frame');
    window.__hostLog = {
      mode: CONFIG.mode,
      initializeReq: null,
      initializedNotif: false,
      toolCalls: [],
      updateModelContextCalls: [],
      messageCalls: [],
      toggleAuxPaneCalls: [],
      otherMessages: [],
      initialToolDelivered: false,
    };

    function postToApp(message) {
      if (frame.contentWindow) {
        frame.contentWindow.postMessage(message, '*');
      }
    }

    window.__sendHostContextChanged = function (patch) {
      postToApp({
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: patch,
      });
    };

    async function proxyMcpRpc(method, params) {
      const resp = await fetch('/api/mcp-rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params }),
      });
      return resp.json();
    }

    window.addEventListener('message', async (event) => {
      if (event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

      if (msg.method === 'ui/initialize' && msg.id !== undefined) {
        window.__hostLog.initializeReq = msg.params || {};
        postToApp({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || '2026-01-26',
            hostInfo: { name: 'mock-antigravity-host', version: '1.0.0' },
            hostCapabilities: CONFIG.hostCapabilities,
            hostContext: CONFIG.hostContext,
          },
        });
        return;
      }

      if (msg.method === 'ui/notifications/initialized') {
        window.__hostLog.initializedNotif = true;
        try {
          const rpcRes = await proxyMcpRpc('tools/call', {
            name: 'sync_dashboard',
            arguments: {},
          });
          postToApp({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-input',
            params: { arguments: {} },
          });
          if (rpcRes.result) {
            postToApp({
              jsonrpc: '2.0',
              method: 'ui/notifications/tool-result',
              params: rpcRes.result,
            });
            window.__hostLog.initialToolDelivered = true;
          }
        } catch (err) {
          window.__hostLog.otherMessages.push({ type: 'init-tool-error', error: String(err) });
        }
        return;
      }

      if (msg.method === 'tools/call' && msg.id !== undefined) {
        window.__hostLog.toolCalls.push({
          name: msg.params?.name,
          arguments: msg.params?.arguments || {},
        });
        try {
          const rpcRes = await proxyMcpRpc('tools/call', msg.params || {});
          if (rpcRes.error) {
            postToApp({ jsonrpc: '2.0', id: msg.id, error: rpcRes.error });
          } else {
            postToApp({ jsonrpc: '2.0', id: msg.id, result: rpcRes.result });
          }
        } catch (err) {
          postToApp({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: String(err) },
          });
        }
        return;
      }

      if (msg.method === 'ui/update-model-context' && msg.id !== undefined) {
        window.__hostLog.updateModelContextCalls.push(msg.params || {});
        postToApp({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }

      if (msg.method === 'ui/message' && msg.id !== undefined) {
        window.__hostLog.messageCalls.push(msg.params || {});
        postToApp({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }

      if (msg.method === 'com.google.antigravity/toggle-aux-pane' && msg.id !== undefined) {
        window.__hostLog.toggleAuxPaneCalls.push(msg.params || {});
        const result = CONFIG.mode === 'aux' ? { ok: true } : { isError: true };
        postToApp({ jsonrpc: '2.0', id: msg.id, result });
        return;
      }

      if (msg.method === 'ui/notifications/size-changed') {
        return;
      }

      window.__hostLog.otherMessages.push(msg);
      if (msg.id !== undefined) {
        postToApp({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found: ' + msg.method },
        });
      }
    });
  </script>
</body>
</html>`;
}

async function startMockHostServer(mcpClient) {
  const dashboardRead = await mcpClient.request('resources/read', { uri: DASHBOARD_URI });
  assert.equal(dashboardRead.error, undefined);
  const dashboardHtml = dashboardRead.result?.contents?.[0]?.text;
  assert.ok(typeof dashboardHtml === 'string' && dashboardHtml.includes('多会话同步控制台'));

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/dashboard.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:;",
      });
      res.end(dashboardHtml);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/host') {
      const mode = reqUrl.searchParams.get('mode') === 'aux' ? 'aux' : 'global';
      const hostCapabilities = mode === 'aux'
        ? {
            serverTools: {},
            message: { text: {} },
            updateModelContext: { text: {} },
          }
        : {
            serverTools: {},
          };
      const hostContext = {
        theme: 'light',
        platform: 'web',
        displayMode: 'inline',
        styles: {
          variables: {
            '--color-background-primary': '#ffffff',
            '--color-text-primary': '#1a1f29',
          },
        },
      };
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildMockHostHtml({ mode, hostCapabilities, hostContext }));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/mcp-rpc') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const rpcResp = await mcpClient.request(parsed.method, parsed.params || {});
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(rpcResp));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: -32603, message: String(err) } }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function forceKillProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // Process may already have exited
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore already exited
    }
  }
}

class CdpBrowser {
  constructor(chromeProc, wsUrl, userDataDir) {
    this.chromeProc = chromeProc;
    this.wsUrl = wsUrl;
    this.userDataDir = userDataDir;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.ws = null;
    this.closed = false;
  }

  static async launch() {
    const exe = findBrowserExecutable();
    const userDataDir = createTempDir('cdp-profile-');
    const launchArgs = [
      '--headless=new',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
    ];
    if (process.platform === 'linux') {
      launchArgs.push('--no-sandbox', '--disable-dev-shm-usage');
    }
    launchArgs.push('about:blank');

    const chromeProc = spawn(exe, launchArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderr = '';
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Chrome DevTools WS URL. stderr=${stderr}`));
      }, 15000);

      chromeProc.stderr.setEncoding('utf8');
      chromeProc.stderr.on('data', (chunk) => {
        stderr += chunk;
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });

      chromeProc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      chromeProc.on('close', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely with code ${code}. stderr=${stderr}`));
      });
    });

    const parsedWs = new URL(wsUrl);
    const versionRes = await fetch(`http://127.0.0.1:${parsedWs.port}/json/version`);
    assert.equal(versionRes.ok, true, 'CDP /json/version fetch must succeed');
    const versionInfo = await versionRes.json();
    assert.ok(versionInfo.webSocketDebuggerUrl, 'CDP /json/version must expose webSocketDebuggerUrl');

    const browser = new CdpBrowser(chromeProc, wsUrl, userDataDir);
    await browser.connect();
    activeCleanups.add(browser);
    return browser;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket connect timeout')), 10000);
      this.ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      this.ws.addEventListener(
        'error',
        (ev) => {
          clearTimeout(timer);
          reject(new Error(`WebSocket error: ${ev?.message || 'unknown'}`));
        },
        { once: true }
      );
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed: ${JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result);
        }
      } else {
        for (const listener of this.eventListeners) {
          listener(msg);
        }
      }
    });
  }

  call(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  async openHostSurface({ url, width, height }) {
    const { targetId } = await this.call('Target.createTarget', { url: 'about:blank' });
    const { sessionId: pageSid } = await this.call('Target.attachToTarget', {
      targetId,
      flatten: true,
    });

    const consoleErrors = [];
    const pageErrors = [];
    let iframeSid = null;
    const attachedIframes = [];

    const unsub = this.onEvent((msg) => {
      if (msg.method === 'Target.attachedToTarget' && msg.sessionId === pageSid) {
        const info = msg.params?.targetInfo;
        if (info?.type === 'iframe') {
          attachedIframes.push({
            sessionId: msg.params.sessionId,
            targetId: info.targetId,
            url: info.url || '',
          });
        }
      }
      if (msg.sessionId === pageSid || (iframeSid && msg.sessionId === iframeSid)) {
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
          consoleErrors.push(text);
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const details = msg.params?.exceptionDetails;
          pageErrors.push(details?.exception?.description || details?.text || 'Uncaught exception');
        }
      }
    });

    await this.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSid);
    await this.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, pageSid);
    await this.call('Page.enable', {}, pageSid);
    await this.call('Runtime.enable', {}, pageSid);
    await this.call('Page.navigate', { url }, pageSid);

    // Wait for sandboxed iframe OOPIF target to attach and initialize
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (!iframeSid) {
        const candidate = attachedIframes.at(-1);
        if (candidate) {
          iframeSid = candidate.sessionId;
          await this.call('Runtime.enable', {}, iframeSid);
        } else {
          const targetsRes = await this.call('Target.getTargets');
          const iframeInfo = targetsRes.targetInfos.find(
            (t) => t.type === 'iframe' && t.parentId === targetId
          );
          if (iframeInfo) {
            const attached = await this.call('Target.attachToTarget', {
              targetId: iframeInfo.targetId,
              flatten: true,
            });
            iframeSid = attached.sessionId;
            await this.call('Runtime.enable', {}, iframeSid);
          }
        }
      }
      if (iframeSid) {
        try {
          const ready = await this.evalParent(
            pageSid,
            'Boolean(window.__hostLog && window.__hostLog.initializedNotif && window.__hostLog.initialToolDelivered)'
          );
          const appReady = await this.evalApp(
            iframeSid,
            'Boolean(document.getElementById("surface-mode-badge") && document.getElementById("summary-badge")?.textContent?.includes("seq="))'
          );
          if (ready && appReady) break;
        } catch {
          // Iframe may still be navigating
        }
      }
      await sleep(80);
    }
    assert.ok(iframeSid, 'Sandboxed dashboard iframe target must attach');

    return new HostSurface(this, {
      targetId,
      pageSid,
      iframeSid,
      consoleErrors,
      pageErrors,
      disposeListener: unsub,
    });
  }

  async evalParent(pageSid, expression) {
    const res = await this.call(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      pageSid
    );
    if (res.exceptionDetails) {
      throw new Error(`Parent eval threw: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async evalApp(iframeSid, expression) {
    const res = await this.call(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      iframeSid
    );
    if (res.exceptionDetails) {
      throw new Error(`App eval threw: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    activeCleanups.delete(this);

    let closeRequested = false;
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        closeRequested = true;
        await Promise.race([this.call('Browser.close').catch(() => {}), sleep(2000)]);
      }
    } catch {
      // Ignore close errors
    }
    try {
      this.ws?.close();
    } catch {
      // Ignore ws close errors
    }

    let exited = this.chromeProc.exitCode !== null;
    if (!exited && closeRequested) {
      exited = await new Promise((resolve) => {
        if (this.chromeProc.exitCode !== null) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => resolve(false), 3500);
        this.chromeProc.once('close', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    }

    if (!exited) {
      forceKillProcessTree(this.chromeProc.pid);
      await sleep(300);
    }

    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(200);
      }
    }
  }
}

class HostSurface {
  constructor(browser, opts) {
    this.browser = browser;
    this.targetId = opts.targetId;
    this.pageSid = opts.pageSid;
    this.iframeSid = opts.iframeSid;
    this.consoleErrors = opts.consoleErrors;
    this.pageErrors = opts.pageErrors;
    this.disposeListener = opts.disposeListener;
  }

  evalApp(expression) {
    return this.browser.evalApp(this.iframeSid, expression);
  }

  evalParent(expression) {
    return this.browser.evalParent(this.pageSid, expression);
  }

  async getHostLog() {
    return this.evalParent('JSON.parse(JSON.stringify(window.__hostLog))');
  }

  async sendHostContextChanged(patch) {
    await this.evalParent(`window.__sendHostContextChanged(${JSON.stringify(patch)})`);
  }

  async waitFor(fnExpr, { timeoutMs = 8000, intervalMs = 60, message = 'Condition timed out' } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastErr;
    while (Date.now() < deadline) {
      try {
        const val = await this.evalApp(fnExpr);
        if (val) return val;
      } catch (err) {
        lastErr = err;
      }
      await sleep(intervalMs);
    }
    throw new Error(`${message}${lastErr ? ` (${lastErr.message})` : ''}`);
  }

  async clickElement(findExpr, label = findExpr) {
    const rect = await this.evalApp(`(async () => {
      for (let attempt = 0; attempt < 6; attempt++) {
        const el = (${findExpr});
        if (!el) {
          if (attempt < 5) {
            await new Promise((r) => setTimeout(r, 60));
            continue;
          }
          return { error: 'Element not found' };
        }
        el.scrollIntoView({ block: 'center', inline: 'center' });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const fresh = (${findExpr});
        if (!fresh || !fresh.isConnected) {
          await new Promise((r) => setTimeout(r, 60));
          continue;
        }
        const r = fresh.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      return { error: 'Element has zero bounding box' };
    })()`);
    assert.equal(rect.error, undefined, `clickElement(${label}) failed: ${rect.error}`);

    const frameOffset = await this.evalParent(`(() => {
      const f = document.getElementById('app-frame').getBoundingClientRect();
      return { left: f.left, top: f.top };
    })()`);
    const x = frameOffset.left + rect.x;
    const y = frameOffset.top + rect.y;

    await this.browser.call(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, button: 'none' },
      this.pageSid
    );
    await this.browser.call(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
      this.pageSid
    );
    await this.browser.call(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
      this.pageSid
    );
    await sleep(40);
  }

  async clickSelector(selector) {
    return this.clickElement(`document.querySelector(${JSON.stringify(selector)})`, selector);
  }

  async clearAndType(selector, text) {
    await this.clickSelector(selector);
    await this.evalApp(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Missing input ' + ${JSON.stringify(selector)});
      el.focus();
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    if (text) {
      await this.browser.call('Input.insertText', { text }, this.pageSid);
      await sleep(40);
    }
  }

  async pressCtrlEnter() {
    await this.browser.call(
      'Input.dispatchKeyEvent',
      { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 },
      this.pageSid
    );
    await this.browser.call(
      'Input.dispatchKeyEvent',
      {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 2,
      },
      this.pageSid
    );
    await this.browser.call(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 2,
      },
      this.pageSid
    );
    await this.browser.call(
      'Input.dispatchKeyEvent',
      { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 0 },
      this.pageSid
    );
    await sleep(40);
  }

  async selectValue(selector, value) {
    const ok = await this.evalApp(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.value = ${JSON.stringify(value)};
      if (el.value !== ${JSON.stringify(value)}) return false;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.equal(ok, true, `Failed to select value ${value} in ${selector}`);
    await sleep(30);
  }

  async setMemberCheckboxes(containerSelector, targetMemberIds) {
    const expected = new Set(targetMemberIds);
    const querySelector = `${containerSelector} input[type="checkbox"][data-member-id]`;
    const entries = await this.evalApp(`Array.from(
      document.querySelectorAll(${JSON.stringify(querySelector)})
    ).map((cb) => ({ id: cb.dataset.memberId, checked: Boolean(cb.checked) }))`);
    assert.ok(entries.length > 0, `Expected member checkboxes inside ${containerSelector}`);

    for (const entry of entries) {
      const wantChecked = expected.has(entry.id);
      if (entry.checked !== wantChecked) {
        const cbSelector = `${containerSelector} input[type="checkbox"][data-member-id=${JSON.stringify(entry.id)}]`;
        await this.clickSelector(cbSelector);
      }
    }

    const finalEntries = await this.evalApp(`Array.from(
      document.querySelectorAll(${JSON.stringify(querySelector)})
    ).map((cb) => ({ id: cb.dataset.memberId, checked: Boolean(cb.checked) }))`);
    for (const entry of finalEntries) {
      assert.equal(
        entry.checked,
        expected.has(entry.id),
        `Member checkbox ${entry.id} in ${containerSelector} should be checked=${expected.has(entry.id)}`
      );
    }
  }

  async captureScreenshot(outputPath) {
    await this.evalApp('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const res = await this.browser.call('Page.captureScreenshot', { format: 'png' }, this.pageSid);
    assert.ok(res?.data, 'Page.captureScreenshot must return base64 PNG data');
    const buf = Buffer.from(res.data, 'base64');
    assert.ok(buf.length > 1000, `Screenshot PNG too small (${buf.length} bytes)`);
    assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', 'Screenshot must start with PNG magic header');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, buf);
    return outputPath;
  }

  async assertToastsAboveComposer(label) {
    const layout = await this.evalApp(`(() => {
      const toastContainer = document.getElementById('toast-container');
      const composer = document.querySelector('.composer');
      if (!toastContainer || !composer) return null;
      const toasts = Array.from(toastContainer.querySelectorAll('.toast'));
      if (toasts.length === 0) return { empty: true };
      const tRect = toastContainer.getBoundingClientRect();
      const cRect = composer.getBoundingClientRect();
      return { empty: false, toastBottom: tRect.bottom, composerTop: cRect.top };
    })()`);
    assert.ok(layout && !layout.empty, `${label}: expected active toast in #toast-container`);
    assert.ok(
      layout.toastBottom <= layout.composerTop + 1,
      `${label}: #toast-container (bottom=${layout.toastBottom}) must stay above .composer (top=${layout.composerTop})`
    );
  }

  assertZeroErrors(label = 'surface') {
    assert.deepStrictEqual(this.consoleErrors, [], `${label}: unexpected console.error: ${this.consoleErrors.join('; ')}`);
    assert.deepStrictEqual(this.pageErrors, [], `${label}: unexpected pageerror: ${this.pageErrors.join('; ')}`);
  }

  async close() {
    this.disposeListener();
    try {
      await this.browser.call('Target.closeTarget', { targetId: this.targetId });
    } catch {
      // Target may already be closed
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

after(async () => {
  for (const watchHandle of [...activeWatchCleanups]) {
    watchHandle.kill();
  }
  for (const browser of [...activeCleanups]) {
    await browser.close();
  }
  for (const dir of tempDirs) {
    for (let i = 0; i < 4; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(150);
      }
    }
  }
});

describe('Headless Chrome CDP E2E suite (Global View + Aux Pane)', () => {
  it('verifies every interactive feature across Global View (1280x800) and Aux Pane (390x760) against real MCP server & SQLite DB', async () => {
    const dataDir = createTempDir('e2e-db-');
    const wsParent = createTempDir('e2e-ws-');
    const wsDir = path.join(wsParent, 'E2EWorkspace');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

    const sessBackend = 'conv-e2e-backend-111111';
    const sessFrontend = 'conv-e2e-frontend-222222';
    const sessRecent = 'conv-e2e-recent-333333';

    // Seed real sessions via hook.mjs
    const startBackend = await runHook(
      'SessionStart',
      { conversationId: sessBackend, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );
    const startText = assertStrictInjectSteps(startBackend, 'SessionStart backend');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:e2eworkspace-'), `expected ws channel, got ${wsChannel}`);

    await runHook(
      'SessionStart',
      { conversationId: sessFrontend, workspacePaths: [wsDir], cwd: wsDir, modelName: 'flash' },
      dataDir
    );
    await runHook(
      'SessionStart',
      { conversationId: sessRecent, workspacePaths: [], cwd: '' },
      dataDir
    );

    const mcpClient = new McpStdioClient(dataDir);
    let hostServer = null;
    let browser = null;

    try {
      await mcpClient.initialize();

      // Give readable aliases and seed collaboration messages via real MCP tools
      await mcpClient.callTool('sync_join', {
        conversationId: sessBackend,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'backend',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessFrontend,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'frontend',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessRecent,
        channel: 'global',
        alias: 'ops-recent',
      });

      await mcpClient.callTool('sync_publish', {
        conversationId: sessBackend,
        workspace: wsDir,
        channel: wsChannel,
        message: '后端接口 v1 契约就绪',
        kind: 'msg',
        priority: 'normal',
      });
      await mcpClient.callTool('sync_publish', {
        conversationId: sessFrontend,
        workspace: wsDir,
        channel: wsChannel,
        to: 'backend',
        message: '紧急核对响应字段 schema',
        kind: 'msg',
        priority: 'urgent',
      });
      await mcpClient.callTool('sync_publish', {
        conversationId: sessRecent,
        channel: 'global',
        message: '全局公告：今晚 18:00 窗口发布',
        kind: 'msg',
        priority: 'normal',
      });

      // Record real file edit via PostToolUse hook on edit_file
      await runHook(
        'PostToolUse',
        {
          conversationId: sessBackend,
          workspacePaths: [wsDir],
          cwd: wsDir,
          toolCall: {
            name: 'edit_file',
            args: { Path: path.join(wsDir, 'src', 'api.ts') },
          },
        },
        dataDir
      );

      // Make sessRecent status = 'recent' (5 min ago) so #btn-online-only hides it while keeping it in 120m window
      const dbPath = path.join(dataDir, 'sync.db');
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare('UPDATE sessions SET last_seen_at = ? WHERE conversation_id = ?').run(
          Date.now() - 5 * 60 * 1000,
          sessRecent
        );
      } finally {
        db.close();
      }

      hostServer = await startMockHostServer(mcpClient);
      browser = await CdpBrowser.launch();

      // =========================================================================
      // PART 1: Global View (1280x800, hostCapabilities: { serverTools: {} })
      // =========================================================================
      const globalSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=global`,
        width: 1280,
        height: 800,
      });

      try {
        globalSurface.assertZeroErrors('global initial load');

        // Verify surface badge, session counts, and message counts
        const initState = await globalSurface.evalApp(`({
          surfaceBadge: document.getElementById('surface-mode-badge')?.textContent?.trim(),
          summaryBadge: document.getElementById('summary-badge')?.textContent?.trim(),
          sessionCards: document.querySelectorAll('#sessions-list .session-card').length,
          msgCards: document.querySelectorAll('#timeline-list .msg-card').length,
          hasCtxBtn: Array.from(document.querySelectorAll('.msg-actions button')).some((b) => b.textContent.includes('挂为上下文')),
          hasPushBtn: Array.from(document.querySelectorAll('.msg-actions button')).some((b) => b.textContent.includes('推入当前会话')),
        })`);
        assert.equal(initState.surfaceBadge, '全局总览');
        assert.match(initState.summaryBadge, /^在线 2\/3 · seq=\d+/);
        assert.equal(initState.sessionCards, 3);
        assert.equal(initState.msgCards, 4);
        assert.equal(initState.hasCtxBtn, false, 'Global View must hide 挂为上下文');
        assert.equal(initState.hasPushBtn, false, 'Global View must hide 推入当前会话');

        // Global View clicking .file-pill shows toast without throwing and does not call toggle-aux-pane
        await globalSurface.clickElement(
          `document.querySelector('[data-session-id="${sessBackend}"] .file-pill')`,
          'backend file-pill'
        );
        const fileToast = await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#toast-container .toast')).map((t) => t.textContent).find((t) => t.includes('全局总览模式'))`,
          { message: 'Expected global view toast when clicking file-pill' }
        );
        assert.ok(fileToast.includes('api.ts'), `file-pill toast should include path/filename, got: ${fileToast}`);
        assert.equal((await globalSurface.getHostLog()).toggleAuxPaneCalls.length, 0);

        // Click Active Session card -> select & filter timeline + chip + composer sync
        await globalSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessBackend}"] .session-alias')`,
          'select backend card'
        );
        const afterSelectBackend = await globalSurface.evalApp(`({
          isSelected: document.querySelector('#sessions-list [data-session-id="${sessBackend}"]')?.classList.contains('is-selected'),
          chipVisible: !document.getElementById('session-filter-chip')?.hidden,
          chipText: document.getElementById('session-filter-text')?.textContent?.trim(),
          msgTexts: Array.from(document.querySelectorAll('#timeline-list .msg-body')).map((e) => e.textContent),
          composerChannel: document.getElementById('composer-channel')?.value,
          composerTarget: document.getElementById('composer-target')?.value,
        })`);
        assert.equal(afterSelectBackend.isSelected, true);
        assert.equal(afterSelectBackend.chipVisible, true);
        assert.ok(afterSelectBackend.chipText.includes('已筛选会话：backend'));
        assert.equal(afterSelectBackend.msgTexts.length, 3, 'Should include backend sent + @backend + backend file_edit');
        assert.equal(afterSelectBackend.msgTexts.some((t) => t.includes('全局公告')), false);
        assert.equal(afterSelectBackend.composerChannel, wsChannel);
        assert.equal(afterSelectBackend.composerTarget, 'backend');

        // Click same session card again -> deselect
        await globalSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessBackend}"] .session-alias')`,
          'deselect backend card'
        );
        const afterDeselect = await globalSurface.evalApp(`({
          isSelected: document.querySelector('#sessions-list [data-session-id="${sessBackend}"]')?.classList.contains('is-selected'),
          chipHidden: document.getElementById('session-filter-chip')?.hidden,
          msgCount: document.querySelectorAll('#timeline-list .msg-card').length,
          composerTarget: document.getElementById('composer-target')?.value,
        })`);
        assert.equal(afterDeselect.isSelected, false);
        assert.equal(afterDeselect.chipHidden, true);
        assert.equal(afterDeselect.msgCount, 4);
        assert.equal(afterDeselect.composerTarget, '');

        // Select frontend card, then clear via #btn-clear-session-filter ("显示全部 ×")
        await globalSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessFrontend}"] .session-alias')`,
          'select frontend card'
        );
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 1);
        await globalSurface.clickSelector('#btn-clear-session-filter');
        assert.equal(await globalSurface.evalApp('document.getElementById("session-filter-chip").hidden'), true);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 4);

        // Click .msg-sender-alias on ops-recent message -> selects ops-recent; click again -> clears
        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#timeline-list .msg-sender-alias.is-clickable')).find((el) => el.textContent === 'ops-recent')`,
          'click .msg-sender-alias ops-recent'
        );
        assert.equal(
          await globalSurface.evalApp(`document.querySelector('#sessions-list [data-session-id="${sessRecent}"]')?.classList.contains('is-selected')`),
          true
        );
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 1);
        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#timeline-list .msg-sender-alias.is-clickable')).find((el) => el.textContent === 'ops-recent')`,
          'unclick .msg-sender-alias ops-recent'
        );
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 4);

        // Click .badge-channel on global message -> switches channel tab to global; then switch back to __all__
        await globalSurface.clickElement(
          `document.querySelector('#timeline-list .badge-channel[data-channel="global"]')`,
          'click .badge-channel global'
        );
        assert.equal(
          await globalSurface.evalApp('document.querySelector(".channel-tab.is-active")?.dataset?.channel'),
          'global'
        );
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 1);
        await globalSurface.clickSelector('.channel-tab[data-channel="__all__"]');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 4);

        // Online-only toggle (#btn-online-only)
        await globalSurface.clickSelector('#btn-online-only');
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-online-only").getAttribute("aria-pressed")'), 'true');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#sessions-list .session-card").length'), 2);
        assert.equal(
          await globalSurface.evalApp(`Boolean(document.querySelector('#sessions-list [data-session-id="${sessRecent}"]'))`),
          false
        );
        await globalSurface.clickSelector('#btn-online-only');
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-online-only").getAttribute("aria-pressed")'), 'false');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#sessions-list .session-card").length'), 3);

        // Message-kind filter pills ([data-kind-filter])
        await globalSurface.clickSelector('[data-kind-filter="collab"]');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 3);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card.is-file-edit").length'), 0);

        await globalSurface.clickSelector('[data-kind-filter="file_edit"]');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 1);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card.is-file-edit").length'), 1);

        await globalSurface.clickSelector('[data-kind-filter="urgent"]');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 1);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card.is-urgent").length'), 1);

        await globalSurface.clickSelector('[data-kind-filter="all"]');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 4);

        // Channel tabs + search + clear search
        await globalSurface.clickSelector(`.channel-tab[data-channel="${wsChannel}"]`);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 3);
        await globalSurface.clickSelector('.channel-tab[data-channel="global"]');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 1);
        await globalSurface.clickSelector('.channel-tab[data-channel="__all__"]');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 4);

        await globalSurface.clearAndType('#search-input', '紧急核对');
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-clear-search").hidden'), false);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 1);
        await globalSurface.clickSelector('#btn-clear-search');
        assert.equal(await globalSurface.evalApp('document.getElementById("search-input").value'), '');
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-clear-search").hidden'), true);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), 4);

        // Inline rename: test Cancel then Save -> verify UI & SQLite DB
        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessFrontend}"] button')).find((b) => b.textContent.trim() === '改名')`,
          'open rename frontend'
        );
        await globalSurface.clearAndType(`[data-rename-input="${sessFrontend}"]`, '临时取消别名');
        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessFrontend}"] .rename-form button')).find((b) => b.textContent.trim() === '取消')`,
          'cancel rename'
        );
        assert.equal(
          await globalSurface.evalApp(`document.querySelector('#sessions-list [data-session-id="${sessFrontend}"] .session-alias')?.textContent`),
          'frontend'
        );

        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessFrontend}"] button')).find((b) => b.textContent.trim() === '改名')`,
          'reopen rename frontend'
        );
        await globalSurface.clearAndType(`[data-rename-input="${sessFrontend}"]`, '前端主程');
        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessFrontend}"] .rename-form button')).find((b) => b.textContent.trim() === '保存')`,
          'save rename'
        );
        await globalSurface.waitFor(
          `document.querySelector('#sessions-list [data-session-id="${sessFrontend}"] .session-alias')?.textContent === '前端主程'`,
          { message: 'Renamed alias 前端主程 did not render' }
        );
        const dbCheckRename = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const row = dbCheckRename.prepare('SELECT alias FROM sessions WHERE conversation_id = ?').get(sessFrontend);
          assert.equal(row?.alias, '前端主程');
        } finally {
          dbCheckRename.close();
        }

        // @TA & @回复 focus + composer sync
        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessBackend}"] button')).find((b) => b.textContent.trim() === '@TA')`,
          '@TA backend'
        );
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-target").value'), 'backend');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-channel").value'), wsChannel);
        assert.equal(await globalSurface.evalApp('document.activeElement?.id'), 'composer-input');

        await globalSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('全局公告'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '@回复')`,
          '@回复 ops-recent'
        );
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-target").value'), 'ops-recent');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-channel").value'), 'global');
        assert.equal(await globalSurface.evalApp('document.activeElement?.id'), 'composer-input');

        // Human message send: button ("发送", normal) & Ctrl+Enter ("紧急"), verify DB + UI + PreInvocation
        await globalSurface.selectValue('#composer-channel', wsChannel);
        await globalSurface.selectValue('#composer-target', 'backend');
        await globalSurface.clearAndType('#composer-input', '人工普通调度-BTN');
        await globalSurface.clickSelector('#composer-send');
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-card.is-human')).some((c) => c.textContent.includes('人工普通调度-BTN'))`,
          { message: 'Sent normal human message did not appear in timeline' }
        );

        await globalSurface.clickSelector('#composer-priority');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-priority").textContent.trim()'), '紧急');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-priority").getAttribute("aria-pressed")'), 'true');
        await globalSurface.selectValue('#composer-target', 'backend');
        await globalSurface.clearAndType('#composer-input', '人工紧急调度-CTRLENTER');
        await globalSurface.pressCtrlEnter();
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-card.is-human.is-urgent')).some((c) => c.textContent.includes('人工紧急调度-CTRLENTER'))`,
          { message: 'Sent urgent Ctrl+Enter human message did not appear in timeline' }
        );
        // Reset priority back to normal
        await globalSurface.clickSelector('#composer-priority');

        const dbCheckHuman = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const fakeSession = dbCheckHuman.prepare("SELECT * FROM sessions WHERE conversation_id = 'human-ui'").get();
          assert.equal(fakeSession, undefined, 'human-ui must never create a fake session row');
          const humanMsgs = dbCheckHuman
            .prepare("SELECT body, priority, sender_alias FROM messages WHERE sender_id = 'human-ui' ORDER BY seq ASC")
            .all();
          assert.equal(humanMsgs.length, 2);
          assert.equal(humanMsgs[0].body, '人工普通调度-BTN');
          assert.equal(humanMsgs[0].priority, 'normal');
          assert.equal(humanMsgs[1].body, '人工紧急调度-CTRLENTER');
          assert.equal(humanMsgs[1].priority, 'urgent');
        } finally {
          dbCheckHuman.close();
        }

        // Verify real PreInvocation hook delivers human-ui messages to peer session
        const prePeer = await runHook(
          'PreInvocation',
          { conversationId: sessBackend, workspacePaths: [wsDir], cwd: wsDir, invocationNum: 1 },
          dataDir
        );
        const injectedPeer = assertStrictInjectSteps(prePeer, 'PreInvocation delivers human-ui messages');
        assert.ok(injectedPeer.includes('人工普通调度-BTN'));
        assert.ok(injectedPeer.includes('人工紧急调度-CTRLENTER'));
        assert.ok(injectedPeer.includes('人工调度'));

        // Auto-refresh pause/resume, manual refresh, and 2s background polling + unread badge
        await globalSurface.clickSelector(`.channel-tab[data-channel="${wsChannel}"]`);
        await globalSurface.clickSelector('#btn-auto-refresh');
        assert.equal(await globalSurface.evalApp('document.getElementById("live-pill-text").textContent.trim()'), '已暂停');
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-auto-refresh").getAttribute("aria-pressed")'), 'false');
        await sleep(150);

        await mcpClient.callTool('sync_publish', {
          conversationId: sessRecent,
          channel: 'global',
          message: '暂停期间外部消息-1',
        });
        await sleep(2300);
        const unreadWhilePaused = await globalSurface.evalApp(
          `document.querySelector('.channel-tab[data-channel="global"] .unread-badge')?.textContent || ''`
        );
        assert.equal(unreadWhilePaused, '', 'Paused auto-refresh must not poll automatically');

        // Manual refresh pulls it and updates non-selected channel unread badge
        await globalSurface.clickSelector('#btn-refresh');
        const unreadAfterManual = await globalSurface.waitFor(
          `document.querySelector('.channel-tab[data-channel="global"] .unread-badge')?.textContent`,
          { message: 'Manual refresh should increment unread badge for non-selected channel #global' }
        );
        assert.equal(unreadAfterManual, '1');

        // Resume auto-refresh and publish a second message into non-selected #global; wait for 2s poll
        await globalSurface.clickSelector('#btn-auto-refresh');
        assert.equal(await globalSurface.evalApp('document.getElementById("live-pill-text").textContent.trim()'), '实时 · 2秒');
        await mcpClient.callTool('sync_publish', {
          conversationId: sessRecent,
          channel: 'global',
          message: '自动轮询新消息-2',
        });
        const unreadAfterPoll = await globalSurface.waitFor(
          `(() => {
            const t = document.querySelector('.channel-tab[data-channel="global"] .unread-badge')?.textContent;
            return t === '2' ? t : '';
          })()`,
          { timeoutMs: 6000, message: '2s background poll must deliver new message and increment unread badge to 2' }
        );
        assert.equal(unreadAfterPoll, '2');

        // Switch to #global and verify both messages render and unread badge clears
        await globalSurface.clickSelector('.channel-tab[data-channel="global"]');
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-body')).some((e) => e.textContent.includes('自动轮询新消息-2'))`,
          { message: 'Polled message must render when switching to #global' }
        );

        // 复制 Markdown (#composer-copy) -> verify modal (or clipboard toast) matches filtered #global messages
        await globalSurface.clickSelector('#composer-copy');
        const exportOutcome = await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('markdown-modal');
            if (modal && !modal.hidden) {
              return { kind: 'modal', text: document.getElementById('markdown-modal-text').value };
            }
            const toast = Array.from(document.querySelectorAll('#toast-container .toast'))
              .map((t) => t.textContent)
              .find((t) => t.includes('已复制 Markdown'));
            if (toast) return { kind: 'clipboard', text: toast };
            return null;
          })()`,
          { message: 'Expected Markdown export modal or clipboard confirmation' }
        );
        if (exportOutcome.kind === 'modal') {
          assert.ok(exportOutcome.text.includes('# 多会话同步记录（#global）'));
          assert.ok(exportOutcome.text.includes('自动轮询新消息-2'));
          assert.equal(exportOutcome.text.includes('人工普通调度-BTN'), false, 'Export must reflect active #global filter only');
          await globalSurface.clickSelector('#btn-close-modal');
          assert.equal(await globalSurface.evalApp('document.getElementById("markdown-modal").hidden'), true);
        }

        // 清空频道 (#composer-clear) on wsChannel: test 取消 then 确认清空 -> subscriptions preserved!
        await globalSurface.clickSelector(`.channel-tab[data-channel="${wsChannel}"]`);
        const beforeClearCount = await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length');
        assert.ok(beforeClearCount >= 5);

        await globalSurface.clickSelector('#composer-clear');
        assert.equal(await globalSurface.evalApp('document.getElementById("clear-confirm-box").hidden'), false);
        assert.ok(
          (await globalSurface.evalApp('document.getElementById("clear-confirm-label").textContent')).includes('保留会话订阅')
        );
        await globalSurface.clickSelector('#btn-cancel-clear');
        assert.equal(await globalSurface.evalApp('document.getElementById("clear-confirm-box").hidden'), true);
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#timeline-list .msg-card").length'), beforeClearCount);

        await globalSurface.clickSelector('#composer-clear');
        await globalSurface.clickSelector('#btn-confirm-clear');
        await globalSurface.waitFor(
          `document.querySelectorAll('#timeline-list .msg-card').length === 0`,
          { message: 'Timeline should clear messages after 确认清空' }
        );
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#sessions-list .session-card").length'), 2);

        const dbCheckSub = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const subs = dbCheckSub
            .prepare('SELECT conversation_id, last_seen_seq FROM subscriptions WHERE channel = ? ORDER BY conversation_id')
            .all(wsChannel);
          assert.equal(subs.length, 2, 'Active session subscriptions must be preserved after UI clear');
          assert.ok(subs.every((s) => s.last_seen_seq === 0));
        } finally {
          dbCheckSub.close();
        }

        // Publish a fresh message after clear and verify UI + PreInvocation work seamlessly
        await mcpClient.callTool('sync_publish', {
          conversationId: sessFrontend,
          workspace: wsDir,
          channel: wsChannel,
          to: 'backend',
          priority: 'urgent',
          message: '清空频道后后续协同消息',
        });
        const postClearPre = await runHook(
          'PreInvocation',
          { conversationId: sessBackend, workspacePaths: [wsDir], cwd: wsDir, invocationNum: 2 },
          dataDir
        );
        const postClearInjected = assertStrictInjectSteps(postClearPre, 'PreInvocation after UI clear');
        assert.ok(postClearInjected.includes('清空频道后后续协同消息'));

        globalSurface.assertZeroErrors('global end');
      } finally {
        await globalSurface.close();
      }

      // =========================================================================
      // PART 2: Aux Pane (390x760, message + updateModelContext capabilities)
      // =========================================================================
      const auxSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=aux`,
        width: 390,
        height: 760,
      });

      try {
        auxSurface.assertZeroErrors('aux initial load');

        // Surface mode badge + compact chip layout
        const auxInit = await auxSurface.evalApp(`({
          surfaceBadge: document.getElementById('surface-mode-badge')?.textContent?.trim(),
          drawerHidden: document.getElementById('session-detail-drawer')?.hidden,
          chipHasBody: Boolean(document.querySelector('#sessions-list .session-card .session-card-body')),
          hasCtxBtn: Array.from(document.querySelectorAll('.msg-actions button')).some((b) => b.textContent.trim() === '挂为上下文'),
          hasPushBtn: Array.from(document.querySelectorAll('.msg-actions button')).some((b) => b.textContent.trim() === '推入当前会话'),
        })`);
        assert.equal(auxInit.surfaceBadge, '侧栏协同');
        assert.equal(auxInit.drawerHidden, true);
        assert.equal(auxInit.chipHasBody, false, 'Compact mode (<640px) must render horizontal chips without inline body');
        assert.equal(auxInit.hasCtxBtn, true, 'Aux Pane must render 挂为上下文');
        assert.equal(auxInit.hasPushBtn, true, 'Aux Pane must render 推入当前会话');

        // Click compact chip -> opens #session-detail-drawer + filters timeline
        await auxSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessBackend}"]')`,
          'click compact chip backend'
        );
        const afterChip = await auxSurface.evalApp(`({
          isSelected: document.querySelector('#sessions-list [data-session-id="${sessBackend}"]')?.classList.contains('is-selected'),
          drawerHidden: document.getElementById('session-detail-drawer')?.hidden,
          drawerHasFilePill: Boolean(document.querySelector('#session-detail-drawer .file-pill')),
          chipVisible: !document.getElementById('session-filter-chip')?.hidden,
        })`);
        assert.equal(afterChip.isSelected, true);
        assert.equal(afterChip.drawerHidden, false);
        assert.equal(afterChip.drawerHasFilePill, true);
        assert.equal(afterChip.chipVisible, true);

        // Toggle 展开详情 / 收起详情
        await auxSurface.clickSelector('#btn-toggle-sessions');
        assert.equal(await auxSurface.evalApp('document.getElementById("btn-toggle-sessions").textContent.trim()'), '收起详情');
        assert.equal(await auxSurface.evalApp('document.getElementById("session-detail-drawer").hidden'), true);
        assert.equal(
          await auxSurface.evalApp('Boolean(document.querySelector("#sessions-list .session-card .session-card-body"))'),
          true
        );

        await auxSurface.clickSelector('#btn-toggle-sessions');
        assert.equal(await auxSurface.evalApp('document.getElementById("btn-toggle-sessions").textContent.trim()'), '展开详情');
        assert.equal(await auxSurface.evalApp('document.getElementById("session-detail-drawer").hidden'), false);

        // Click .file-pill in Aux Pane -> sends real com.google.antigravity/toggle-aux-pane
        await auxSurface.clickSelector('#session-detail-drawer .file-pill');
        await sleep(80);
        const afterFileLog = await auxSurface.getHostLog();
        assert.equal(afterFileLog.toggleAuxPaneCalls.length, 1);
        assert.equal(afterFileLog.toggleAuxPaneCalls[0].tabType, 'fileView');
        assert.ok(afterFileLog.toggleAuxPaneCalls[0].uri.startsWith('file:///'));
        assert.ok(afterFileLog.toggleAuxPaneCalls[0].uri.endsWith('/src/api.ts'));

        // Clear session filter chip before testing message actions
        await auxSurface.clickSelector('#btn-clear-session-filter');
        assert.equal(await auxSurface.evalApp('document.getElementById("session-detail-drawer").hidden'), true);

        // Click 挂为上下文 on target message -> sends real ui/update-model-context JSON-RPC
        await auxSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('清空频道后后续协同消息'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '挂为上下文')`,
          'click 挂为上下文'
        );
        await sleep(80);
        const afterCtxLog = await auxSurface.getHostLog();
        assert.equal(afterCtxLog.updateModelContextCalls.length, 1);
        const ctxBlock = afterCtxLog.updateModelContextCalls[0]?.content?.[0];
        assert.equal(ctxBlock?.type, 'text');
        assert.ok(ctxBlock.text.includes('清空频道后后续协同消息'));
        assert.match(ctxBlock?._meta?.['com.google.antigravity/ui']?.label || '', /^同步消息 #\d+$/);

        // Click 推入当前会话 -> sends real ui/message JSON-RPC (role: "user")
        await auxSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('清空频道后后续协同消息'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '推入当前会话')`,
          'click 推入当前会话'
        );
        await sleep(80);
        const afterPushLog = await auxSurface.getHostLog();
        assert.equal(afterPushLog.messageCalls.length, 1);
        assert.equal(afterPushLog.messageCalls[0].role, 'user');
        assert.equal(afterPushLog.messageCalls[0].content?.[0]?.type, 'text');
        assert.ok(afterPushLog.messageCalls[0].content[0].text.includes('清空频道后后续协同消息'));

        // Theme change notification light <-> dark
        assert.equal(await auxSurface.evalApp('document.documentElement.getAttribute("data-theme")'), 'light');
        await auxSurface.sendHostContextChanged({ theme: 'dark' });
        await auxSurface.waitFor(
          `document.documentElement.getAttribute('data-theme') === 'dark'`,
          { message: 'Expected data-theme=dark after host-context-changed' }
        );
        await auxSurface.sendHostContextChanged({ theme: 'light' });
        await auxSurface.waitFor(
          `document.documentElement.getAttribute('data-theme') === 'light'`,
          { message: 'Expected data-theme=light after host-context-changed' }
        );

        auxSurface.assertZeroErrors('aux end');
      } finally {
        await auxSurface.close();
      }
    } finally {
      if (browser) await browser.close();
      if (hostServer) await hostServer.close();
      await mcpClient.close();
    }
  });

  it('verifies Form A custom task channels, member-scoped topics, thread lifecycle, and Aux Pane topic transfer against real MCP server & SQLite DB', async () => {
    const dataDir = createTempDir('e2e-forma-db-');
    const wsParent = createTempDir('e2e-forma-ws-');
    const wsDir = path.join(wsParent, 'FormAWorkspace');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

    const sessBackend = 'conv-forma-backend-111111';
    const sessFrontend = 'conv-forma-frontend-222222';
    const sessReviewer = 'conv-forma-reviewer-333333';

    const startBackend = await runHook(
      'SessionStart',
      { conversationId: sessBackend, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );
    const startText = assertStrictInjectSteps(startBackend, 'FormA SessionStart backend');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:formaworkspace-'), `expected ws channel, got ${wsChannel}`);

    await runHook(
      'SessionStart',
      { conversationId: sessFrontend, workspacePaths: [wsDir], cwd: wsDir, modelName: 'flash' },
      dataDir
    );
    await runHook(
      'SessionStart',
      { conversationId: sessReviewer, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );

    const mcpClient = new McpStdioClient(dataDir);
    let hostServer = null;
    let browser = null;
    let browserPid = null;
    let browserUserDataDir = '';

    const globalScreenshotPath = getArtifactScreenshotPath('global-form-a.png');
    const auxScreenshotPath = getArtifactScreenshotPath('aux-form-a.png');
    const dbPath = path.join(dataDir, 'sync.db');

    try {
      await mcpClient.initialize();

      await mcpClient.callTool('sync_join', {
        conversationId: sessBackend,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'backend',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessFrontend,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'frontend',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessReviewer,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'reviewer',
      });

      hostServer = await startMockHostServer(mcpClient);
      browser = await CdpBrowser.launch();
      browserPid = browser.chromeProc.pid;
      browserUserDataDir = browser.userDataDir;

      // =========================================================================
      // PART 1: Global View (1280x800) - Form A Custom Channel + Topic Lifecycle
      // =========================================================================
      const globalSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=global`,
        width: 1280,
        height: 800,
      });

      let customChannelId = '';
      let topicId = '';

      try {
        globalSurface.assertZeroErrors('form-a global initial load');

        // Verify 3 seeded sessions appear
        await globalSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 3`,
          { message: 'Expected 3 seeded sessions (backend, frontend, reviewer)' }
        );

        // 1. Create custom Chinese channel via #btn-new-channel
        await globalSurface.clickSelector('#btn-new-channel');
        await globalSurface.waitFor(
          `document.getElementById('channel-modal')?.hidden === false`,
          { message: 'Channel creation modal must open' }
        );
        await globalSurface.clearAndType('#input-channel-name', 'SCPI 联调群');
        await globalSurface.clearAndType('#input-channel-desc', 'SCPI 私有接口与超时字段联调');
        await globalSurface.setMemberCheckboxes('#channel-modal-members', [sessBackend, sessFrontend]);
        await globalSurface.clickSelector('#btn-submit-channel');

        await globalSurface.waitFor(
          `document.getElementById('channel-modal')?.hidden === true && document.querySelector('.channel-tab.is-active')?.textContent?.includes('SCPI 联调群')`,
          { message: 'Custom channel SCPI 联调群 tab must appear and become active' }
        );

        customChannelId = await globalSurface.evalApp(
          `document.querySelector('.channel-tab.is-active')?.dataset?.channel || ''`
        );
        assert.ok(
          customChannelId.startsWith('grp:'),
          `Expected derived grp: channel id for Chinese name, got: ${customChannelId}`
        );

        const afterCreateChannel = await globalSurface.evalApp(`({
          contextVisible: document.getElementById('channel-context-bar')?.hidden === false,
          descText: document.getElementById('channel-desc-text')?.textContent?.trim(),
          membersBtnText: document.getElementById('btn-manage-channel-members')?.textContent?.trim(),
          messagesTabActive: document.getElementById('tab-view-messages')?.classList.contains('is-active'),
        })`);
        assert.equal(afterCreateChannel.contextVisible, true);
        assert.ok(afterCreateChannel.descText.includes('SCPI 私有接口与超时字段联调'));
        assert.ok(afterCreateChannel.membersBtnText.includes('成员 (2)'));
        assert.equal(afterCreateChannel.messagesTabActive, true);

        const dbCheckChannel = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const metaRow = dbCheckChannel
            .prepare('SELECT channel, display_name, description, archived FROM channels_meta WHERE channel = ?')
            .get(customChannelId);
          assert.equal(metaRow?.display_name, 'SCPI 联调群');
          assert.equal(metaRow?.description, 'SCPI 私有接口与超时字段联调');
          assert.equal(metaRow?.archived, 0);

          const subRows = dbCheckChannel
            .prepare('SELECT conversation_id FROM subscriptions WHERE channel = ? ORDER BY conversation_id')
            .all(customChannelId)
            .map((r) => r.conversation_id);
          assert.deepStrictEqual(subRows, [sessBackend, sessFrontend].sort());
          assert.equal(
            dbCheckChannel.prepare("SELECT * FROM sessions WHERE conversation_id = 'human-ui'").get(),
            undefined,
            'human-ui must never be inserted into sessions'
          );
        } finally {
          dbCheckChannel.close();
        }

        // 2. Manage channel members: toggle reviewer ON -> 成员 (3)
        await globalSurface.clickSelector('#btn-manage-channel-members');
        await globalSurface.waitFor(
          `document.getElementById('members-modal')?.hidden === false`,
          { message: 'Channel members modal must open' }
        );
        await globalSurface.setMemberCheckboxes('#members-modal-list', [sessBackend, sessFrontend, sessReviewer]);
        await globalSurface.clickSelector('#btn-submit-members');
        await globalSurface.waitFor(
          `document.getElementById('members-modal')?.hidden === true && document.getElementById('btn-manage-channel-members')?.textContent?.includes('成员 (3)')`,
          { message: 'Channel member count button must update to 成员 (3)' }
        );

        const dbCheckMembers = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const subRows = dbCheckMembers
            .prepare('SELECT conversation_id FROM subscriptions WHERE channel = ? ORDER BY conversation_id')
            .all(customChannelId)
            .map((r) => r.conversation_id);
          assert.deepStrictEqual(subRows, [sessBackend, sessFrontend, sessReviewer].sort());
        } finally {
          dbCheckMembers.close();
        }

        // 3. Switch to 话题 sub-tab & create topic with ONLY backend + frontend (NOT reviewer)
        await globalSurface.clickSelector('#tab-view-topics');
        await globalSurface.waitFor(
          `document.getElementById('topics-view')?.hidden === false && document.getElementById('timeline-scroll')?.hidden === true`,
          { message: 'Topics sub-view must display #topics-view and hide #timeline-scroll' }
        );

        await globalSurface.clickSelector('#btn-new-topic');
        await globalSurface.waitFor(
          `document.getElementById('topic-modal')?.hidden === false`,
          { message: 'Topic creation modal must open' }
        );
        assert.equal(
          await globalSurface.evalApp(`document.getElementById('select-topic-channel')?.value`),
          customChannelId,
          'Topic modal should default to currently selected channel'
        );
        await globalSurface.clearAndType('#input-topic-title', '私有接口字段对齐');
        await globalSurface.clearAndType('#input-topic-initial', '请先确认 SCPI 超时字段');
        await globalSurface.setMemberCheckboxes('#topic-modal-members', [sessBackend, sessFrontend]);
        await globalSurface.clickSelector('#btn-submit-topic');

        await globalSurface.waitFor(
          `document.getElementById('topic-modal')?.hidden === true && document.getElementById('topic-thread-header')?.hidden === false`,
          { message: 'Submitting topic must close modal and enter Topic Thread View' }
        );

        const threadInit = await globalSurface.evalApp(`({
          title: document.getElementById('topic-thread-title')?.textContent?.trim(),
          status: document.getElementById('topic-thread-status')?.textContent?.trim(),
          membersBtn: document.getElementById('btn-manage-topic-members')?.textContent?.trim(),
          timelineVisible: document.getElementById('timeline-scroll')?.hidden === false,
          msgBodies: Array.from(document.querySelectorAll('#timeline-list .msg-body')).map((el) => el.textContent),
        })`);
        assert.ok(threadInit.title.includes('私有接口字段对齐'));
        assert.ok(threadInit.status.includes('进行中'));
        assert.ok(threadInit.membersBtn.includes('成员 (2)'));
        assert.equal(threadInit.timelineVisible, true);
        assert.equal(threadInit.msgBodies.length, 1);
        assert.ok(threadInit.msgBodies[0].includes('请先确认 SCPI 超时字段'));

        const dbCheckTopic = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const topicRow = dbCheckTopic
            .prepare('SELECT topic_id, channel, title, status FROM topics WHERE channel = ?')
            .get(customChannelId);
          assert.ok(topicRow?.topic_id, 'Topic row must exist in DB');
          assert.equal(topicRow.title, '私有接口字段对齐');
          assert.equal(topicRow.status, 'open');
          topicId = topicRow.topic_id;

          const tmRows = dbCheckTopic
            .prepare('SELECT conversation_id FROM topic_members WHERE topic_id = ? ORDER BY conversation_id')
            .all(topicId)
            .map((r) => r.conversation_id);
          assert.deepStrictEqual(tmRows, [sessBackend, sessFrontend].sort());
        } finally {
          dbCheckTopic.close();
        }

        // Verify PreInvocation delivers topic brief to backend & frontend, and returns {} for reviewer
        const preBackendBrief = await runHook(
          'PreInvocation',
          { conversationId: sessBackend, workspacePaths: [wsDir], cwd: wsDir, invocationNum: 1 },
          dataDir
        );
        const backendBriefText = assertStrictInjectSteps(preBackendBrief, 'PreInvocation backend topic brief');
        assert.ok(backendBriefText.includes(`话题: 私有接口字段对齐 (${topicId})`));
        assert.ok(backendBriefText.includes('请先确认 SCPI 超时字段'));

        const preFrontendBrief = await runHook(
          'PreInvocation',
          { conversationId: sessFrontend, workspacePaths: [wsDir], cwd: wsDir, invocationNum: 1 },
          dataDir
        );
        const frontendBriefText = assertStrictInjectSteps(preFrontendBrief, 'PreInvocation frontend topic brief');
        assert.ok(frontendBriefText.includes(`话题: 私有接口字段对齐 (${topicId})`));
        assert.ok(frontendBriefText.includes('请先确认 SCPI 超时字段'));

        const preReviewerExcluded = await runHook(
          'PreInvocation',
          { conversationId: sessReviewer, workspacePaths: [wsDir], cwd: wsDir, invocationNum: 1 },
          dataDir
        );
        assert.deepStrictEqual(
          preReviewerExcluded,
          {},
          'Non-member reviewer must receive {} when excluded from topic'
        );

        // 4. Send reply inside topic via #composer-input + #composer-send -> stays isolated from 频道消息
        const composerTopicBarVisible = await globalSurface.evalApp(
          `document.getElementById('composer-topic-bar')?.hidden === false && document.getElementById('composer-topic-label')?.textContent?.includes('私有接口字段对齐')`
        );
        assert.equal(composerTopicBarVisible, true, 'Composer topic indicator bar must be visible inside topic');

        await globalSurface.clearAndType('#composer-input', '请双方今天下午前对齐超时单位');
        await globalSurface.clickSelector('#composer-send');
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-card.is-human')).some((c) => c.textContent.includes('请双方今天下午前对齐超时单位'))`,
          { message: 'Human reply inside topic must render in Topic Thread timeline' }
        );

        // 5. Back to topics -> verify Topic Card preview, member pills, message count; switch 频道消息 & 话题
        await globalSurface.clickSelector('#btn-back-to-topics');
        await globalSurface.waitFor(
          `document.getElementById('topics-view')?.hidden === false && document.getElementById('topic-thread-header')?.hidden === true`,
          { message: 'Back button must return to #topics-view' }
        );

        const cardInfo = await globalSurface.evalApp(`(() => {
          const card = document.querySelector('#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]');
          if (!card) return null;
          return {
            title: card.querySelector('.topic-card-title')?.textContent?.trim(),
            status: card.querySelector('.topic-status-badge')?.textContent?.trim(),
            preview: card.querySelector('.topic-preview')?.textContent?.trim(),
            pills: Array.from(card.querySelectorAll('.topic-member-pill')).map((p) => p.textContent.trim()),
            fullText: card.textContent,
          };
        })()`);
        assert.ok(cardInfo, 'Topic card must render in #topics-list');
        assert.ok(cardInfo.title.includes('私有接口字段对齐'));
        assert.ok(cardInfo.status.includes('进行中'));
        assert.ok(cardInfo.preview.includes('请双方今天下午前对齐超时单位'));
        assert.equal(cardInfo.pills.length, 2);
        assert.ok(cardInfo.pills.some((p) => p.includes('backend')));
        assert.ok(cardInfo.pills.some((p) => p.includes('frontend')));
        assert.equal(cardInfo.pills.some((p) => p.includes('reviewer')), false);
        assert.match(cardInfo.fullText, /2\s*条消息|消息\s*2/);

        // Switch to 频道消息 and confirm topic messages did NOT leak
        await globalSurface.clickSelector('#tab-view-messages');
        await globalSurface.waitFor(
          `document.getElementById('timeline-scroll')?.hidden === false && document.getElementById('topics-view')?.hidden === true`,
          { message: 'Switching to 频道消息 must show #timeline-scroll' }
        );
        const channelLeakCheck = await globalSurface.evalApp(
          `Array.from(document.querySelectorAll('#timeline-list .msg-body')).map((el) => el.textContent)`
        );
        assert.equal(channelLeakCheck.length, 0, 'Topic messages must never leak into 频道消息');

        await globalSurface.clickSelector('#tab-view-topics');
        await globalSurface.waitFor(
          `document.getElementById('topics-view')?.hidden === false`,
          { message: 'Switching back to 话题 must show #topics-view' }
        );

        // 6. Have frontend post a topic message while UI is on #topics-view -> wait for 2s poll .topic-unread-badge
        await mcpClient.callTool('sync_publish', {
          conversationId: sessFrontend,
          workspace: wsDir,
          channel: customChannelId,
          topicId,
          message: 'frontend 确认 timeoutMs 统一用毫秒',
        });

        const topicUnread = await globalSurface.waitFor(
          `(() => {
            const badge = document.querySelector('#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}] .topic-unread-badge');
            if (!badge || badge.hidden) return '';
            const txt = badge.textContent.trim();
            return txt && txt !== '0' ? txt : '';
          })()`,
          { timeoutMs: 7000, message: '2s poll must render .topic-unread-badge on #topics-view' }
        );
        assert.equal(topicUnread, '1');

        // Click Topic Card -> enters thread, clears badge, renders new message
        await globalSurface.clickSelector(`#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]`);
        await globalSurface.waitFor(
          `document.getElementById('topic-thread-header')?.hidden === false && Array.from(document.querySelectorAll('#timeline-list .msg-body')).some((e) => e.textContent.includes('frontend 确认 timeoutMs 统一用毫秒'))`,
          { message: 'Clicking Topic Card must open thread and render polled message' }
        );

        // 7. Inside Topic Thread View, click #btn-manage-topic-members -> add reviewer -> verify PreInvocation delivers history!
        await globalSurface.clickSelector('#btn-manage-topic-members');
        await globalSurface.waitFor(
          `document.getElementById('members-modal')?.hidden === false`,
          { message: 'Topic members modal must open' }
        );
        await globalSurface.setMemberCheckboxes('#members-modal-list', [sessBackend, sessFrontend, sessReviewer]);
        await globalSurface.clickSelector('#btn-submit-members');
        await globalSurface.waitFor(
          `document.getElementById('members-modal')?.hidden === true && document.getElementById('btn-manage-topic-members')?.textContent?.includes('成员 (3)')`,
          { message: 'Topic members button must update to 成员 (3)' }
        );

        const preReviewerAfterAdd = await runHook(
          'PreInvocation',
          { conversationId: sessReviewer, workspacePaths: [wsDir], cwd: wsDir, invocationNum: 2 },
          dataDir
        );
        const reviewerHistory = assertStrictInjectSteps(
          preReviewerAfterAdd,
          'PreInvocation delivers topic history to newly added reviewer'
        );
        assert.ok(reviewerHistory.includes('请先确认 SCPI 超时字段'));
        assert.ok(reviewerHistory.includes('请双方今天下午前对齐超时单位'));
        assert.ok(reviewerHistory.includes('frontend 确认 timeoutMs 统一用毫秒'));

        // 8. Resolve topic with #chk-announce-channel checked -> verify 已解决 + banner + channel announcement
        await globalSurface.clickSelector('#btn-resolve-topic');
        await globalSurface.waitFor(
          `document.getElementById('topic-resolve-bar')?.hidden === false`,
          { message: 'Inline resolve bar must appear' }
        );
        assert.equal(
          await globalSurface.evalApp(`Boolean(document.getElementById('chk-announce-channel')?.checked)`),
          true,
          '#chk-announce-channel should be checked by default'
        );
        await globalSurface.clearAndType('#input-topic-resolution', '已统一采用 timeoutMs: number');
        await globalSurface.clickSelector('#btn-confirm-resolve');

        await globalSurface.waitFor(
          `document.getElementById('topic-thread-status')?.textContent?.includes('已解决') && document.getElementById('topic-resolution-banner')?.hidden === false`,
          { message: 'Topic must transition to 已解决 with visible resolution banner' }
        );
        const resBannerText = await globalSurface.evalApp(
          `document.getElementById('topic-resolution-banner')?.textContent?.trim()`
        );
        assert.ok(resBannerText.includes('已统一采用 timeoutMs: number'));

        // Return to topics -> verify unread badge is cleared -> verify announcement in 频道消息
        await globalSurface.clickSelector('#btn-back-to-topics');
        await globalSurface.waitFor(
          `document.getElementById('topics-view')?.hidden === false`,
          { message: 'Must return to #topics-view after resolve' }
        );
        await globalSurface.clickSelector('#tab-view-messages');
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-body')).some((e) => e.textContent.includes('话题「私有接口字段对齐」已解决：已统一采用 timeoutMs: number'))`,
          { message: 'Channel announcement must appear in 频道消息' }
        );

        // 9. Archive & Reopen topic
        await globalSurface.clickSelector('#tab-view-topics');
        await globalSurface.clickSelector('#topic-status-filter-group [data-topic-status-filter="resolved"]');
        await globalSurface.waitFor(
          `Boolean(document.querySelector('#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]'))`,
          { message: 'Resolved topic card must appear under 已解决 filter' }
        );
        const badgeAfterOpen = await globalSurface.evalApp(
          `document.querySelector('#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}] .topic-unread-badge')?.textContent?.trim() || ''`
        );
        assert.equal(badgeAfterOpen, '', 'Topic unread badge must clear after opening the topic');

        await globalSurface.clickSelector(`#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]`);
        await globalSurface.waitFor(
          `document.getElementById('topic-thread-header')?.hidden === false`,
          { message: 'Must enter resolved topic thread' }
        );

        await globalSurface.clickSelector('#btn-archive-topic');
        await globalSurface.waitFor(
          `document.getElementById('topic-thread-status')?.textContent?.includes('已归档') || document.getElementById('topics-view')?.hidden === false`,
          { message: 'Topic must archive' }
        );
        if (await globalSurface.evalApp(`document.getElementById('topics-view')?.hidden !== false`)) {
          await globalSurface.clickSelector('#btn-back-to-topics');
          await globalSurface.waitFor(
            `document.getElementById('topics-view')?.hidden === false`,
            { message: 'Must return to #topics-view to check archived filter' }
          );
        }

        await globalSurface.clickSelector('#topic-status-filter-group [data-topic-status-filter="archived"]');
        await globalSurface.waitFor(
          `Boolean(document.querySelector('#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]'))`,
          { message: 'Archived topic card must appear under 已归档 filter' }
        );

        await globalSurface.clickSelector(`#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]`);
        await globalSurface.waitFor(
          `document.getElementById('topic-thread-header')?.hidden === false`,
          { message: 'Must enter archived topic thread' }
        );
        await globalSurface.clickSelector('#btn-reopen-topic');
        await globalSurface.waitFor(
          `document.getElementById('topic-thread-status')?.textContent?.includes('进行中')`,
          { message: 'Reopening topic must return status to 进行中' }
        );

        // Verify active toast stays anchored above .composer / #composer-topic-bar, then capture Screenshot #1
        await globalSurface.assertToastsAboveComposer('form-a global reopen toast');
        await globalSurface.captureScreenshot(globalScreenshotPath);

        // 10. Copy Markdown inside topic + clear topic messages (channel messages stay intact)
        await globalSurface.clickSelector('#composer-copy');
        const topicExport = await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('markdown-modal');
            if (modal && !modal.hidden) {
              return { kind: 'modal', text: document.getElementById('markdown-modal-text').value };
            }
            const toast = Array.from(document.querySelectorAll('#toast-container .toast'))
              .map((t) => t.textContent)
              .find((t) => t.includes('已复制 Markdown'));
            if (toast) return { kind: 'clipboard', text: toast };
            return null;
          })()`,
          { message: 'Expected Markdown export inside topic' }
        );
        if (topicExport.kind === 'modal') {
          assert.ok(topicExport.text.includes('私有接口字段对齐'));
          assert.ok(topicExport.text.includes('frontend 确认 timeoutMs 统一用毫秒'));
          assert.equal(topicExport.text.includes('话题「私有接口字段对齐」已解决'), false);
          await globalSurface.clickSelector('#btn-close-modal');
          assert.equal(await globalSurface.evalApp(`document.getElementById('markdown-modal')?.hidden`), true);
        }

        await globalSurface.clickSelector('#composer-clear');
        assert.equal(await globalSurface.evalApp(`document.getElementById('clear-confirm-box')?.hidden`), false);
        assert.ok(
          (await globalSurface.evalApp(`document.getElementById('clear-confirm-label')?.textContent || ''`)).includes('话题')
        );
        await globalSurface.clickSelector('#btn-confirm-clear');
        await globalSurface.waitFor(
          `document.querySelectorAll('#timeline-list .msg-card').length === 0`,
          { message: 'Clearing current topic must remove topic messages only' }
        );

        // Confirm channel-level announcement stays intact
        await globalSurface.clickSelector('#btn-back-to-topics');
        await globalSurface.clickSelector('#tab-view-messages');
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-body')).some((e) => e.textContent.includes('话题「私有接口字段对齐」已解决'))`,
          { message: 'Channel-level messages must remain intact after clearing topic messages' }
        );

        // Seed fresh topic message for Aux Pane verification
        await mcpClient.callTool('sync_publish', {
          conversationId: sessBackend,
          workspace: wsDir,
          channel: customChannelId,
          topicId,
          message: 'backend 已按 timeoutMs 完成对齐并更新接口文档',
        });

        globalSurface.assertZeroErrors('form-a global end');
      } finally {
        await globalSurface.close();
      }

      // =========================================================================
      // PART 2: Aux Pane (390x760) - Topic View, Overflow, Transfer & Screenshot
      // =========================================================================
      const auxSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=aux`,
        width: 390,
        height: 760,
      });

      try {
        auxSurface.assertZeroErrors('form-a aux initial load');

        await auxSurface.clickSelector(`.channel-tab[data-channel=${JSON.stringify(customChannelId)}]`);
        await auxSurface.clickSelector('#tab-view-topics');
        await auxSurface.waitFor(
          `Boolean(document.querySelector('#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]'))`,
          { message: 'Aux Pane must display topic card under 话题' }
        );

        const topicsOverflow = await auxSurface.evalApp(
          `document.documentElement.scrollWidth <= window.innerWidth + 2`
        );
        assert.equal(topicsOverflow, true, 'Aux Pane topics list must have zero horizontal overflow at 390x760');

        await auxSurface.clickSelector(`#topics-list .topic-card[data-topic-id=${JSON.stringify(topicId)}]`);
        await auxSurface.waitFor(
          `document.getElementById('topic-thread-header')?.hidden === false && Array.from(document.querySelectorAll('#timeline-list .msg-body')).some((e) => e.textContent.includes('backend 已按 timeoutMs 完成对齐并更新接口文档'))`,
          { message: 'Aux Pane must open Topic Thread View and render topic message' }
        );

        const threadOverflow = await auxSurface.evalApp(
          `document.documentElement.scrollWidth <= window.innerWidth + 2`
        );
        assert.equal(threadOverflow, true, 'Aux Pane topic thread view must have zero horizontal overflow at 390x760');

        // Capture Screenshot #2 of Aux Pane topic workflow
        await auxSurface.captureScreenshot(auxScreenshotPath);

        // Click 挂为上下文 on topic message -> verify real host RPC includes 话题: 私有接口字段对齐
        await auxSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('backend 已按 timeoutMs 完成对齐并更新接口文档'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '挂为上下文')`,
          'aux topic 挂为上下文'
        );
        await sleep(80);
        const afterCtxLog = await auxSurface.getHostLog();
        assert.equal(afterCtxLog.updateModelContextCalls.length, 1);
        const ctxText = afterCtxLog.updateModelContextCalls[0]?.content?.[0]?.text || '';
        assert.ok(ctxText.includes('话题: 私有接口字段对齐'), `Expected 话题: 私有接口字段对齐 in context RPC, got: ${ctxText}`);
        assert.ok(ctxText.includes('backend 已按 timeoutMs 完成对齐并更新接口文档'));
        await auxSurface.assertToastsAboveComposer('form-a aux context toast');

        // Click 推入当前会话 on topic message -> verify real host RPC includes 话题: 私有接口字段对齐
        await auxSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('backend 已按 timeoutMs 完成对齐并更新接口文档'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '推入当前会话')`,
          'aux topic 推入当前会话'
        );
        await sleep(80);
        const afterPushLog = await auxSurface.getHostLog();
        assert.equal(afterPushLog.messageCalls.length, 1);
        assert.equal(afterPushLog.messageCalls[0].role, 'user');
        const pushText = afterPushLog.messageCalls[0]?.content?.[0]?.text || '';
        assert.ok(pushText.includes('话题: 私有接口字段对齐'), `Expected 话题: 私有接口字段对齐 in message RPC, got: ${pushText}`);
        assert.ok(pushText.includes('backend 已按 timeoutMs 完成对齐并更新接口文档'));

        auxSurface.assertZeroErrors('form-a aux end');
      } finally {
        await auxSurface.close();
      }
    } finally {
      if (browser) {
        await browser.close();
        browser = null;
      }
      if (hostServer) await hostServer.close();
      await mcpClient.close();
      if (browserUserDataDir) {
        await assertNoStrayBrowserProcesses(browserPid, browserUserDataDir);
      }
    }
  });

  it('verifies Phase 4 3-state watch mode, delivery receipts, dashboard stop-watch, and Aux Pane at 1280x800 & 390x760 against real CLI watch & SQLite DB', async () => {
    const dataDir = createTempDir('e2e-p4-db-');
    const wsParent = createTempDir('e2e-p4-ws-');
    const wsDir = path.join(wsParent, 'P4WatchWorkspace');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

    const sessRunner = 'conv-p4-runner-111111';
    const sessWatcher = 'conv-p4-watcher-222222';
    const sessSleeper = 'conv-p4-sleeper-333333';

    const startRunner = await runHook(
      'SessionStart',
      { conversationId: sessRunner, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );
    const startText = assertStrictInjectSteps(startRunner, 'P4 SessionStart runner');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:p4watchworkspace-'), `expected ws channel, got ${wsChannel}`);

    await runHook(
      'SessionStart',
      { conversationId: sessWatcher, workspacePaths: [wsDir], cwd: wsDir, modelName: 'flash' },
      dataDir
    );
    await runHook(
      'SessionStart',
      { conversationId: sessSleeper, workspacePaths: [wsDir], cwd: wsDir, modelName: 'flash' },
      dataDir
    );

    const mcpClient = new McpStdioClient(dataDir);
    let hostServer = null;
    let browser = null;
    let browserPid = null;
    let browserUserDataDir = '';
    const watchHandles = [];
    const trackedWatchPids = [];

    const globalScreenshotPath = getArtifactScreenshotPath('global-p4-watch.png', P4_ARTIFACT_DIR);
    const auxScreenshotPath = getArtifactScreenshotPath('aux-p4-watch.png', P4_ARTIFACT_DIR);

    const trackWatch = (handle) => {
      watchHandles.push(handle);
      if (handle.pid) trackedWatchPids.push(handle.pid);
      return handle;
    };

    try {
      await mcpClient.initialize();

      await mcpClient.callTool('sync_join', {
        conversationId: sessRunner,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'runner',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessWatcher,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'watcher',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessSleeper,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'sleeper',
      });

      // Transition watcher and sleeper to idle via Stop hook
      const stopWatcherInit = await runHook(
        'Stop',
        { conversationId: sessWatcher, workspacePaths: [wsDir], cwd: wsDir, terminationReason: 'NO_TOOL_CALL' },
        dataDir
      );
      assert.deepStrictEqual(stopWatcherInit, {}, 'Watcher initial Stop hook must return {}');

      const stopSleeperInit = await runHook(
        'Stop',
        { conversationId: sessSleeper, workspacePaths: [wsDir], cwd: wsDir, terminationReason: 'NO_TOOL_CALL' },
        dataDir
      );
      assert.deepStrictEqual(stopSleeperInit, {}, 'Sleeper initial Stop hook must return {}');

      // Start real cli.mjs watch child process for watcher and confirm status shows watching
      const watchProc1 = trackWatch(spawnWatchProcess({ conversationId: sessWatcher, dataDir, intervalMs: 150 }));
      const watchingSess = await waitForStatusRunState({
        conversationId: sessWatcher,
        dataDir,
        expectedRunState: 'watching',
      });
      assert.equal(watchingSess.isWatching, true);
      await waitForStatusRunState({ conversationId: sessRunner, dataDir, expectedRunState: 'running' });
      await waitForStatusRunState({ conversationId: sessSleeper, dataDir, expectedRunState: 'idle' });

      hostServer = await startMockHostServer(mcpClient);
      browser = await CdpBrowser.launch();
      browserPid = browser.chromeProc.pid;
      browserUserDataDir = browser.userDataDir;

      // =========================================================================
      // PART 1: Global View (1280x800) - 3-State Watch, Delivery Receipts & Stop
      // =========================================================================
      const globalSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=global`,
        width: 1280,
        height: 800,
      });

      try {
        globalSurface.assertZeroErrors('p4 global initial load');

        await globalSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 3`,
          { message: 'Expected 3 seeded sessions (runner, watcher, sleeper)' }
        );

        // 1. Verify 3 distinct session badges, #summary-badge, and #btn-online-only
        const initState = await globalSurface.evalApp(`({
          summaryBadge: document.getElementById('summary-badge')?.textContent?.trim(),
          runnerBadge: document.querySelector('#sessions-list [data-session-id="${sessRunner}"] .status-badge')?.textContent?.trim(),
          watcherBadge: document.querySelector('#sessions-list [data-session-id="${sessWatcher}"] .status-badge')?.textContent?.trim(),
          sleeperBadge: document.querySelector('#sessions-list [data-session-id="${sessSleeper}"] .status-badge')?.textContent?.trim(),
          stopBtnText: document.querySelector('#sessions-list .btn-stop-watch[data-stop-watch="${sessWatcher}"]')?.textContent?.trim(),
        })`);
        assert.match(initState.summaryBadge, /^在线 2\/3 · 值守 1 · seq=\d+$/);
        assert.equal(initState.runnerBadge, '执行中');
        assert.equal(initState.watcherBadge, '值守待命');
        assert.equal(initState.sleeperBadge, '已空闲');
        assert.equal(initState.stopBtnText, '停止值守');

        await globalSurface.clickSelector('#btn-online-only');
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-online-only").getAttribute("aria-pressed")'), 'true');
        const onlineOnlyCheck = await globalSurface.evalApp(`({
          count: document.querySelectorAll('#sessions-list .session-card').length,
          hasRunner: Boolean(document.querySelector('#sessions-list [data-session-id="${sessRunner}"]')),
          hasWatcher: Boolean(document.querySelector('#sessions-list [data-session-id="${sessWatcher}"]')),
          hasSleeper: Boolean(document.querySelector('#sessions-list [data-session-id="${sessSleeper}"]')),
        })`);
        assert.equal(onlineOnlyCheck.count, 2);
        assert.equal(onlineOnlyCheck.hasRunner, true);
        assert.equal(onlineOnlyCheck.hasWatcher, true);
        assert.equal(onlineOnlyCheck.hasSleeper, false);

        await globalSurface.clickSelector('#btn-online-only');
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-online-only").getAttribute("aria-pressed")'), 'false');
        assert.equal(await globalSurface.evalApp('document.querySelectorAll("#sessions-list .session-card").length'), 3);

        // 2. Select sleeper -> verify warn hint + copy button -> send urgent message -> warning toast + queued_idle receipt
        await globalSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessSleeper}"] .session-alias')`,
          'select sleeper card'
        );
        const sleeperHintState = await globalSurface.evalApp(`({
          target: document.getElementById('composer-target')?.value,
          hintHidden: document.getElementById('composer-delivery-hint')?.hidden,
          hintText: document.getElementById('composer-delivery-hint-text')?.textContent?.trim(),
          copyBtnHidden: document.getElementById('btn-copy-watch-cmd')?.hidden,
        })`);
        assert.equal(sleeperHintState.target, 'sleeper');
        assert.equal(sleeperHintState.hintHidden, false);
        assert.ok(sleeperHintState.hintText.includes('已空闲'), `Expected 已空闲 warning hint, got: ${sleeperHintState.hintText}`);
        assert.equal(sleeperHintState.copyBtnHidden, false);

        await globalSurface.clickSelector('#composer-priority');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-priority").getAttribute("aria-pressed")'), 'true');
        await globalSurface.clearAndType('#composer-input', '请 sleeper 尽快上线处理历史任务');
        await globalSurface.clickSelector('#composer-send');

        const idleToast = await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#toast-container .toast'))
            .find((t) => t.textContent.includes('已空闲') && t.textContent.includes('入队'))
            ?.outerHTML || ''`,
          { message: 'Expected warning toast mentioning 已空闲 and 入队 when sending to idle session' }
        );
        assert.ok(idleToast.includes('toast-warning'), `Expected warning toast class, got: ${idleToast}`);

        const sleeperReceipt = await globalSurface.waitFor(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('请 sleeper 尽快上线处理历史任务'));
            return card?.querySelector('.badge-delivery')?.textContent?.trim() || '';
          })()`,
          { message: 'Expected timeline card with queued_idle delivery receipt for sleeper' }
        );
        assert.equal(sleeperReceipt, '待唤醒（目标已空闲）');

        // Reset priority back to normal
        await globalSurface.clickSelector('#composer-priority');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-priority").getAttribute("aria-pressed")'), 'false');

        // 3. Select watcher -> verify watching hint & hidden copy button -> send message -> real watch wakeup + PreInvocation -> ✓ 已送达
        await globalSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessWatcher}"] .session-alias')`,
          'select watcher card'
        );
        const watcherHintState = await globalSurface.evalApp(`({
          target: document.getElementById('composer-target')?.value,
          hintHidden: document.getElementById('composer-delivery-hint')?.hidden,
          hintText: document.getElementById('composer-delivery-hint-text')?.textContent?.trim(),
          copyBtnHidden: document.getElementById('btn-copy-watch-cmd')?.hidden,
        })`);
        assert.equal(watcherHintState.target, 'watcher');
        assert.equal(watcherHintState.hintHidden, false);
        assert.ok(watcherHintState.hintText.includes('值守待命'), `Expected 值守待命 hint, got: ${watcherHintState.hintText}`);
        assert.equal(watcherHintState.copyBtnHidden, true);

        await globalSurface.clearAndType('#composer-input', '请 watcher 立即核对鉴权字段');
        await globalSurface.clickSelector('#composer-send');

        const watchExit1 = await watchProc1.waitExit(6000);
        assert.equal(watchExit1.code, 0, `watchProc1 exited with ${watchExit1.code}; stderr=${watchExit1.stderr}`);
        assert.equal(watchExit1.stderr.trim(), '');
        assert.ok(
          watchExit1.stdout.includes('[SessionSync Watch] WAKEUP'),
          `Expected [SessionSync Watch] WAKEUP in stdout, got: ${watchExit1.stdout}`
        );
        assert.ok(
          watchExit1.stdout.includes('请 watcher 立即核对鉴权字段'),
          `Expected message body in watch wakeup stdout, got: ${watchExit1.stdout}`
        );

        const preWatcher = await runHook(
          'PreInvocation',
          { conversationId: sessWatcher, workspacePaths: [wsDir], cwd: wsDir, invocationNum: 1 },
          dataDir
        );
        const watcherInjected = assertStrictInjectSteps(preWatcher, 'PreInvocation delivers message to woken watcher');
        assert.ok(watcherInjected.includes('请 watcher 立即核对鉴权字段'));

        const deliveredReceipt = await globalSurface.waitFor(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('请 watcher 立即核对鉴权字段'));
            const receipt = card?.querySelector('.badge-delivery')?.textContent?.trim() || '';
            const badge = document.querySelector('#sessions-list [data-session-id="${sessWatcher}"] .status-badge')?.textContent?.trim() || '';
            return receipt === '✓ 已送达' && badge === '执行中' ? receipt : '';
          })()`,
          { timeoutMs: 7000, message: '2s poll must update delivery receipt to ✓ 已送达 and watcher badge to 执行中' }
        );
        assert.equal(deliveredReceipt, '✓ 已送达');

        // 4. Stop watcher -> spawn fresh watchProc2 -> wait for UI .btn-stop-watch -> click 停止值守 -> flips to 已空闲 & clean exit
        const stopWatcherMid = await runHook(
          'Stop',
          { conversationId: sessWatcher, workspacePaths: [wsDir], cwd: wsDir, terminationReason: 'NO_TOOL_CALL' },
          dataDir
        );
        assert.deepStrictEqual(stopWatcherMid, {});

        const watchProc2 = trackWatch(spawnWatchProcess({ conversationId: sessWatcher, dataDir, intervalMs: 150 }));
        await globalSurface.waitFor(
          `Boolean(document.querySelector('#sessions-list .btn-stop-watch[data-stop-watch="${sessWatcher}"]')) &&
            document.querySelector('#sessions-list [data-session-id="${sessWatcher}"] .status-badge')?.textContent?.trim() === '值守待命'`,
          { timeoutMs: 7000, message: '2s poll must show 值守待命 and 停止值守 button for watchProc2' }
        );

        await globalSurface.clickSelector(`#sessions-list .btn-stop-watch[data-stop-watch="${sessWatcher}"]`);

        await globalSurface.waitFor(
          `document.querySelector('#sessions-list [data-session-id="${sessWatcher}"] .status-badge')?.textContent?.trim() === '已空闲' &&
            !document.querySelector('#sessions-list .btn-stop-watch[data-stop-watch="${sessWatcher}"]')`,
          { timeoutMs: 6000, message: 'Clicking 停止值守 must flip watcher badge to 已空闲 and hide stop button' }
        );

        const watchExit2 = await watchProc2.waitExit(6000);
        assert.equal(watchExit2.code, 0, `watchProc2 exited with ${watchExit2.code}; stderr=${watchExit2.stderr}`);
        assert.equal(watchExit2.stderr.trim(), '');
        assert.ok(
          watchExit2.stdout.includes('Stopped from dashboard'),
          `Expected Stopped from dashboard in watchProc2 stdout, got: ${watchExit2.stdout}`
        );

        // 5. Test #btn-copy-watch-cmd when sleeper selected -> clipboard toast or #markdown-modal with cli.mjs watch
        await globalSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessSleeper}"] .session-alias')`,
          'select sleeper for copy watch cmd'
        );
        assert.equal(await globalSurface.evalApp('document.getElementById("btn-copy-watch-cmd")?.hidden'), false);
        await globalSurface.clickSelector('#btn-copy-watch-cmd');

        const copyOutcome = await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('markdown-modal');
            if (modal && !modal.hidden) {
              return { kind: 'modal', text: document.getElementById('markdown-modal-text').value };
            }
            const toast = Array.from(document.querySelectorAll('#toast-container .toast'))
              .map((t) => t.textContent)
              .find((t) => t.includes('已复制') || t.includes('值守口令'));
            if (toast) return { kind: 'clipboard', text: toast };
            return null;
          })()`,
          { message: 'Expected clipboard toast or #markdown-modal containing standby command' }
        );
        if (copyOutcome.kind === 'modal') {
          assert.ok(
            copyOutcome.text.includes('cli.mjs watch'),
            `Standby modal must contain cli.mjs watch, got: ${copyOutcome.text}`
          );
          await globalSurface.clickSelector('#btn-close-modal');
          assert.equal(await globalSurface.evalApp('document.getElementById("markdown-modal").hidden'), true);
        }

        // 6. Re-arm watcher cleanly so all 3 states & both delivery receipts show for Global screenshot + Aux Pane
        trackWatch(spawnWatchProcess({ conversationId: sessWatcher, dataDir, intervalMs: 150 }));
        await waitForStatusRunState({ conversationId: sessWatcher, dataDir, expectedRunState: 'watching' });
        await globalSurface.clickSelector('#btn-clear-session-filter');
        await globalSurface.waitFor(
          `document.querySelector('#sessions-list [data-session-id="${sessWatcher}"] .status-badge')?.textContent?.trim() === '值守待命' &&
            /^在线 2\\/3 · 值守 1 · seq=\\d+$/.test(document.getElementById('summary-badge')?.textContent?.trim() || '') &&
            document.querySelectorAll('#timeline-list .msg-card').length >= 2`,
          { timeoutMs: 7000, message: '2s poll must restore 3-state badges and full timeline before screenshot' }
        );
        await globalSurface.selectValue('#composer-target', 'sleeper');
        assert.equal(
          await globalSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'Global View must have zero horizontal overflow at 1280x800'
        );

        globalSurface.assertZeroErrors('p4 global before screenshot');
        await globalSurface.captureScreenshot(globalScreenshotPath);
      } finally {
        await globalSurface.close();
      }

      const watchProc3 = watchHandles.at(-1);

      // =========================================================================
      // PART 2: Aux Pane (390x760) - 3-State Watch, Receipts, Overflow & Toast
      // =========================================================================
      const auxSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=aux`,
        width: 390,
        height: 760,
      });

      try {
        auxSurface.assertZeroErrors('p4 aux initial load');

        await auxSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 3`,
          { message: 'Aux Pane must display all 3 session cards' }
        );

        const auxInit = await auxSurface.evalApp(`({
          surfaceBadge: document.getElementById('surface-mode-badge')?.textContent?.trim(),
          summaryBadge: document.getElementById('summary-badge')?.textContent?.trim(),
          runnerBadge: document.querySelector('#sessions-list [data-session-id="${sessRunner}"] .status-badge')?.textContent?.trim(),
          watcherBadge: document.querySelector('#sessions-list [data-session-id="${sessWatcher}"] .status-badge')?.textContent?.trim(),
          sleeperBadge: document.querySelector('#sessions-list [data-session-id="${sessSleeper}"] .status-badge')?.textContent?.trim(),
          receipts: Array.from(document.querySelectorAll('#timeline-list .badge-delivery')).map((e) => e.textContent.trim()),
          hintHidden: document.getElementById('composer-delivery-hint')?.hidden,
          hintText: document.getElementById('composer-delivery-hint-text')?.textContent?.trim(),
          overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
        })`);
        assert.equal(auxInit.surfaceBadge, '侧栏协同');
        assert.match(auxInit.summaryBadge, /^在线 2\/3 · 值守 1 · seq=\d+$/);
        assert.equal(auxInit.runnerBadge, '执行中');
        assert.equal(auxInit.watcherBadge, '值守待命');
        assert.equal(auxInit.sleeperBadge, '已空闲');
        assert.ok(auxInit.receipts.includes('待唤醒（目标已空闲）'), `Missing queued_idle receipt in Aux Pane: ${auxInit.receipts}`);
        assert.ok(auxInit.receipts.includes('✓ 已送达'), `Missing delivered receipt in Aux Pane: ${auxInit.receipts}`);
        assert.equal(auxInit.hintHidden, false);
        assert.ok(auxInit.hintText.includes('值守') || auxInit.hintText.includes('执行中'));
        assert.equal(auxInit.overflowOk, true, 'Aux Pane initial load must have zero horizontal overflow at 390x760');

        // Click watcher compact chip -> opens #session-detail-drawer with 停止值守, then clear filter
        await auxSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessWatcher}"]')`,
          'aux click watcher compact chip'
        );
        assert.equal(
          await auxSurface.evalApp(`Boolean(document.querySelector('#session-detail-drawer .btn-stop-watch[data-stop-watch="${sessWatcher}"]'))`),
          true,
          'Aux Pane detail drawer must render 停止值守 button for watching session'
        );
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'Aux Pane detail drawer must have zero horizontal overflow at 390x760'
        );
        await auxSurface.clickSelector('#btn-clear-session-filter');

        // Select sleeper in composer target -> check delivery hint + copy button, trigger toast & verify above .composer
        await auxSurface.selectValue('#composer-target', 'sleeper');
        assert.ok(
          (await auxSurface.evalApp('document.getElementById("composer-delivery-hint-text")?.textContent || ""')).includes('已空闲')
        );
        assert.equal(await auxSurface.evalApp('document.getElementById("btn-copy-watch-cmd")?.hidden'), false);

        await auxSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('请 watcher 立即核对鉴权字段'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '挂为上下文')`,
          'aux click 挂为上下文 for toast'
        );
        await auxSurface.waitFor(
          `document.querySelectorAll('#toast-container .toast').length > 0`,
          { message: 'Expected active toast in Aux Pane' }
        );
        await auxSurface.assertToastsAboveComposer('p4 aux context toast');
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'Aux Pane with toast & delivery hint must have zero horizontal overflow at 390x760'
        );

        await auxSurface.captureScreenshot(auxScreenshotPath);
        auxSurface.assertZeroErrors('p4 aux end');
      } finally {
        await auxSurface.close();
      }

      // Stop watchProc3 cleanly via app_stop_watch and assert clean exit code 0
      const stopRes3 = await mcpClient.callTool('app_stop_watch', { conversationId: sessWatcher });
      assert.equal(stopRes3?.structuredContent?.ok, true);
      const watchExit3 = await watchProc3.waitExit(6000);
      assert.equal(watchExit3.code, 0, `watchProc3 exited with ${watchExit3.code}; stderr=${watchExit3.stderr}`);
      assert.equal(watchExit3.stderr.trim(), '');
    } finally {
      for (const watchHandle of watchHandles) {
        watchHandle.kill();
      }
      if (browser) {
        await browser.close();
        browser = null;
      }
      if (hostServer) await hostServer.close();
      await mcpClient.close();
      if (browserUserDataDir) {
        await assertNoStrayBrowserProcesses(browserPid, browserUserDataDir);
      }
      await assertNoStrayWatchProcesses(dataDir, trackedWatchPids);
    }
  });

  it('verifies v1.0.0 full feature E2E (Git context, safe Markdown + XSS, Ack flow, FTS5 search, File Locks, Kanban) across Global View (1280x800) & Aux Pane (390x760)', async () => {
    const dataDir = createTempDir('e2e-v1-db-');
    const wsParent = createTempDir('e2e-v1-ws-');
    const wsDir = path.join(wsParent, 'V1ReleaseApp');
    const wsWorktree = path.join(wsParent, 'V1ReleaseApp-wt-lock');

    fs.mkdirSync(path.join(wsDir, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, '.git', 'worktrees', 'wt-lock-engine'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/feat/v1-release\n', 'utf8');
    fs.writeFileSync(
      path.join(wsDir, '.git', 'worktrees', 'wt-lock-engine', 'HEAD'),
      'ref: refs/heads/feat/lock-engine\n',
      'utf8'
    );

    fs.mkdirSync(path.join(wsWorktree, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(
      path.join(wsWorktree, '.git'),
      `gitdir: ${path.join(wsDir, '.git', 'worktrees', 'wt-lock-engine')}\n`,
      'utf8'
    );

    const sessArchitect = 'conv-v1-arch-111111';
    const sessBackend = 'conv-v1-back-222222';
    const sessFrontend = 'conv-v1-front-333333';

    const startBackend = await runHook(
      'SessionStart',
      { conversationId: sessBackend, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );
    const startText = assertStrictInjectSteps(startBackend, 'v1 SessionStart backend');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:v1releaseapp-'), `expected ws channel, got ${wsChannel}`);

    await runHook(
      'SessionStart',
      { conversationId: sessFrontend, workspacePaths: [wsDir], cwd: wsDir, modelName: 'flash' },
      dataDir
    );
    const startArch = await runHook(
      'SessionStart',
      { conversationId: sessArchitect, workspacePaths: [wsWorktree], cwd: wsWorktree, modelName: 'pro' },
      dataDir
    );
    const archStartText = assertStrictInjectSteps(startArch, 'v1 SessionStart architect');
    const archAutoWsChannel = /channels=([^\s|]+)/.exec(archStartText)?.[1];

    const mcpClient = new McpStdioClient(dataDir);
    let hostServer = null;
    let browser = null;
    let browserPid = null;
    let browserUserDataDir = '';

    const docsAssetsDir = path.join(PLUGIN_ROOT, 'docs', 'assets');
    const globalScreenshotPath = getArtifactScreenshotPath('global-v1.png', V1_ARTIFACT_DIR);
    const auxScreenshotPath = getArtifactScreenshotPath('aux-v1.png', V1_ARTIFACT_DIR);

    try {
      await mcpClient.initialize();

      await mcpClient.callTool('sync_join', {
        conversationId: sessBackend,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'backend',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessFrontend,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'frontend',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessArchitect,
        workspace: wsWorktree,
        channel: wsChannel,
        alias: 'architect',
      });
      if (archAutoWsChannel && archAutoWsChannel !== wsChannel) {
        await mcpClient.callTool('sync_leave', {
          conversationId: sessArchitect,
          channel: archAutoWsChannel,
        });
      }

      // Seed historical message beyond the default 80-message snapshot limit for server-side FTS5 search
      await mcpClient.callTool('sync_publish', {
        conversationId: sessArchitect,
        workspace: wsWorktree,
        channel: wsChannel,
        message: '历史归档契约：PR546_LEGACY_AUDIT 兼容旧版网关签名校验链路',
        kind: 'msg',
        priority: 'normal',
      });
      for (let i = 1; i <= 82; i += 1) {
        await mcpClient.callTool('sync_publish', {
          conversationId: i % 2 === 0 ? sessBackend : sessFrontend,
          workspace: wsDir,
          channel: wsChannel,
          message: `常规迭代心跳 #${String(i).padStart(2, '0')}：模块单元测试同步`,
          kind: 'status',
          priority: 'normal',
        });
      }

      // Seed 2 real file locks (exclusive + advisory) & trigger real PreToolUse denial + conflict alert
      const authLockRes = await mcpClient.callTool('sync_lock', {
        action: 'acquire',
        conversationId: sessBackend,
        workspace: wsDir,
        channel: wsChannel,
        paths: ['src/auth/**'],
        mode: 'exclusive',
        ttlSec: 1800,
        reason: '重构 OAuth2 令牌轮换逻辑',
      });
      const authLockJson = JSON.parse(authLockRes?.content?.[0]?.text || '{}');
      assert.equal(authLockJson.ok, true);
      const authLockId = authLockJson.acquired?.[0]?.lockId;
      assert.ok(authLockId, 'Expected acquired exclusive lockId for src/auth/**');

      const cssLockRes = await mcpClient.callTool('sync_lock', {
        action: 'acquire',
        conversationId: sessFrontend,
        workspace: wsDir,
        channel: wsChannel,
        paths: ['ui/kanban.css'],
        mode: 'advisory',
        ttlSec: 1800,
        reason: '调整看板响应式布局',
      });
      const cssLockJson = JSON.parse(cssLockRes?.content?.[0]?.text || '{}');
      assert.equal(cssLockJson.ok, true);

      const deniedEdit = await runHook(
        'PreToolUse',
        {
          conversationId: sessFrontend,
          workspacePaths: [wsDir],
          cwd: wsDir,
          toolCall: {
            name: 'edit_file',
            args: { Path: path.join(wsDir, 'src', 'auth', 'token.ts') },
          },
        },
        dataDir
      );
      assert.equal(deniedEdit.decision, 'deny', `Expected PreToolUse deny on locked src/auth/token.ts, got: ${JSON.stringify(deniedEdit)}`);
      assert.ok(
        String(deniedEdit.reason || '').includes('src/auth/**'),
        `Deny reason should cite src/auth/**, got: ${deniedEdit.reason}`
      );

      // Record real PostToolUse file edit by lock owner backend
      await runHook(
        'PostToolUse',
        {
          conversationId: sessBackend,
          workspacePaths: [wsDir],
          cwd: wsDir,
          toolCall: {
            name: 'edit_file',
            args: { Path: path.join(wsDir, 'src', 'auth', 'token.ts') },
          },
        },
        dataDir
      );

      // Seed Kanban tasks across done / todo / blocked (with dependency)
      const doneTaskRes = await mcpClient.callTool('sync_task', {
        action: 'create',
        conversationId: sessBackend,
        workspace: wsDir,
        channel: wsChannel,
        title: '完成 SQLite FTS5 Trigram 索引迁移',
        description: '支持中英文 >=3 字符全文检索与存量回填',
        priority: 'normal',
        assigneeId: sessBackend,
      });
      const doneTaskId = JSON.parse(doneTaskRes?.content?.[0]?.text || '{}')?.task?.taskId;
      assert.ok(doneTaskId);
      await mcpClient.callTool('sync_task', {
        action: 'update',
        conversationId: sessBackend,
        taskId: doneTaskId,
        status: 'done',
      });

      const todoTaskRes = await mcpClient.callTool('sync_task', {
        action: 'create',
        conversationId: sessFrontend,
        workspace: wsDir,
        channel: wsChannel,
        title: '补全 Aux Pane 窄屏文件锁校验',
        description: '验证 390px 宽度下无横向滚动溢出',
        priority: 'normal',
        assigneeId: sessFrontend,
      });
      const todoTaskId = JSON.parse(todoTaskRes?.content?.[0]?.text || '{}')?.task?.taskId;
      assert.ok(todoTaskId);

      await mcpClient.callTool('sync_task', {
        action: 'create',
        conversationId: sessArchitect,
        workspace: wsWorktree,
        channel: wsChannel,
        title: '合并 v1.0.0 发布分支并打 Tag',
        description: '等待前置文件锁与窄屏验收完成',
        priority: 'urgent',
        status: 'blocked',
        assigneeId: sessArchitect,
        dependsOn: [todoTaskId],
      });

      hostServer = await startMockHostServer(mcpClient);
      browser = await CdpBrowser.launch();
      browserPid = browser.chromeProc.pid;
      browserUserDataDir = browser.userDataDir;

      // =========================================================================
      // PART 1: Global View (1280x800) - Git, Safe Markdown + Ack, FTS5, Locks, Kanban
      // =========================================================================
      const globalSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=global`,
        width: 1280,
        height: 800,
      });

      try {
        globalSurface.assertZeroErrors('v1 global initial load');

        await globalSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 3`,
          { message: 'Expected 3 seeded sessions in Global View' }
        );

        // 1. Verify Git branch & worktree badges + conflict alert card + zero overflow
        const initState = await globalSurface.evalApp(`({
          surfaceBadge: document.getElementById('surface-mode-badge')?.textContent?.trim(),
          backendBranch: document.querySelector('#sessions-list [data-session-id="${sessBackend}"] .git-branch-pill')?.textContent?.trim(),
          archBranch: document.querySelector('#sessions-list [data-session-id="${sessArchitect}"] .git-branch-pill')?.textContent?.trim(),
          archWorktree: document.querySelector('#sessions-list [data-session-id="${sessArchitect}"] .git-worktree-pill')?.textContent?.trim(),
          hasConflictBadge: Array.from(document.querySelectorAll('#timeline-list .badge-conflict')).some((el) => el.textContent.trim() === '文件冲突'),
          overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
        })`);
        assert.equal(initState.surfaceBadge, '全局总览');
        assert.equal(initState.backendBranch, '⎇ feat/v1-release');
        assert.equal(initState.archBranch, '⎇ feat/lock-engine');
        assert.equal(initState.archWorktree, 'wt:wt-lock-engine');
        assert.equal(initState.hasConflictBadge, true, 'Expected 文件冲突 badge from PreToolUse lock denial');
        assert.equal(initState.overflowOk, true, 'Global View initial load must have zero horizontal overflow');

        // 2. Publish message with fenced code block + raw <script>alert(1)</script> + requireAck: true
        await globalSurface.selectValue('#composer-channel', wsChannel);
        await globalSurface.clickSelector('#composer-require-ack');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-require-ack").getAttribute("aria-pressed")'), 'true');

        const codeMsg = [
          '请 @backend 复核以下校验脚本与转义测试 <script>alert(1)</script>：',
          '```js',
          "console.log('ok')",
          '```',
        ].join('\n');
        await globalSurface.clearAndType('#composer-input', codeMsg);
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-input").value'), codeMsg);
        await globalSurface.clickSelector('#composer-send');

        const codeCardCheck = await globalSurface.waitFor(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes("console.log('ok')"));
            if (!card) return null;
            const seqMatch = /#(\\d+)/.exec(card.querySelector('.msg-time')?.textContent || '');
            return {
              seq: seqMatch ? Number(seqMatch[1]) : 0,
              codeText: card.querySelector('.msg-body pre code')?.textContent || '',
              hasCopyBtn: Boolean(card.querySelector('.msg-body .md-code-copy')),
              copyBtnText: card.querySelector('.msg-body .md-code-copy')?.textContent?.trim() || '',
              bodyText: card.querySelector('.msg-body')?.textContent || '',
              scriptCount: document.querySelectorAll('#timeline-list script').length,
              ackPill: card.querySelector('.ack-bar .ack-status-pill')?.textContent?.trim() || '',
            };
          })()`,
          { message: 'Expected fenced code block message with safe XSS text escape and ⏳ 待确认 pill' }
        );
        assert.ok(codeCardCheck.seq > 0, 'Expected numeric seq on published code message');
        assert.equal(codeCardCheck.codeText, "console.log('ok')");
        assert.equal(codeCardCheck.hasCopyBtn, true);
        assert.equal(codeCardCheck.copyBtnText, '复制');
        assert.equal(codeCardCheck.scriptCount, 0, 'Raw <script> tag must NEVER be injected into DOM');
        assert.ok(
          codeCardCheck.bodyText.includes('<script>alert(1)</script>'),
          `Expected escaped <script>alert(1)</script> literal text, got: ${codeCardCheck.bodyText}`
        );
        assert.equal(codeCardCheck.ackPill, '⏳ 待确认');

        // Toggle #composer-require-ack back off for clean state
        await globalSurface.clickSelector('#composer-require-ack');
        assert.equal(await globalSurface.evalApp('document.getElementById("composer-require-ack").getAttribute("aria-pressed")'), 'false');

        // Trigger sync_ack ('ack' then 'done') from backend peer and verify live UI transitions
        await mcpClient.callTool('sync_ack', {
          conversationId: sessBackend,
          seq: codeCardCheck.seq,
          status: 'ack',
          note: '已开始复核',
        });
        const ackedText = await globalSurface.waitFor(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes("console.log('ok')"));
            const pill = card?.querySelector('.ack-bar .ack-status-pill')?.textContent?.trim() || '';
            return pill === '✓ 已确认' ? pill : '';
          })()`,
          { timeoutMs: 7000, message: '2s poll must update ack pill to ✓ 已确认' }
        );
        assert.equal(ackedText, '✓ 已确认');

        await mcpClient.callTool('sync_ack', {
          conversationId: sessBackend,
          seq: codeCardCheck.seq,
          status: 'done',
          note: '复核通过',
        });
        const doneAckText = await globalSurface.waitFor(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes("console.log('ok')"));
            const pill = card?.querySelector('.ack-bar .ack-status-pill')?.textContent?.trim() || '';
            return pill === '✔ 已完成' ? pill : '';
          })()`,
          { timeoutMs: 7000, message: '2s poll must update ack pill to ✔ 已完成' }
        );
        assert.equal(doneAckText, '✔ 已完成');

        // 3. Server-side FTS5 search (>=3 char query matching older message beyond 80-message snapshot)
        assert.equal(
          await globalSurface.evalApp(`document.body.textContent.includes('PR546_LEGACY_AUDIT')`),
          false,
          'Precondition: historical message #1 must be outside the initial 80-message snapshot window'
        );

        await globalSurface.clearAndType('#search-input', '历史归档契约');
        const ftsState = await globalSurface.waitFor(
          `(() => {
            const banner = document.getElementById('search-result-banner');
            const bannerText = document.getElementById('search-result-text')?.textContent?.trim() || '';
            const hasLegacyMsg = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .some((c) => c.textContent.includes('PR546_LEGACY_AUDIT'));
            if (!banner || banner.hidden || !hasLegacyMsg) return null;
            return { bannerText, count: document.querySelectorAll('#timeline-list .msg-card').length };
          })()`,
          { timeoutMs: 6000, message: 'Expected 全库检索 (FTS5) banner and older archive message render' }
        );
        assert.ok(ftsState.bannerText.includes('全库检索'), `Expected 全库检索 banner, got: ${ftsState.bannerText}`);
        assert.ok(ftsState.bannerText.includes('FTS5'), `Expected FTS5 mode label in banner, got: ${ftsState.bannerText}`);
        assert.equal(ftsState.count, 1);

        await globalSurface.clickSelector('#btn-clear-search');
        await globalSurface.waitFor(
          `document.getElementById('search-result-banner')?.hidden === true &&
            document.getElementById('search-input')?.value === '' &&
            document.querySelectorAll('#timeline-list .msg-card').length >= 70 &&
            !Array.from(document.querySelectorAll('#timeline-list .msg-card')).some((c) => c.textContent.includes('PR546_LEGACY_AUDIT'))`,
          { message: 'Clearing search must hide banner and restore live 80-message timeline' }
        );

        // 4. File Locks tab (#tab-view-locks): verify 独占拦截 & TTL -> click 强制解锁 -> lock disappears & toast above .composer
        await globalSurface.clickSelector('#tab-view-locks');
        const lockCardState = await globalSurface.waitFor(
          `(() => {
            const view = document.getElementById('locks-view');
            const card = document.querySelector('#locks-list .lock-card[data-lock-id="${authLockId}"]');
            if (!view || view.hidden || !card) return null;
            return {
              pattern: card.querySelector('.lock-pattern')?.textContent?.trim(),
              mode: card.querySelector('.lock-mode-pill')?.textContent?.trim(),
              ttl: card.querySelector('.lock-ttl')?.textContent?.trim(),
              totalCards: document.querySelectorAll('#locks-list .lock-card').length,
            };
          })()`,
          { message: 'Expected exclusive lock card with 独占拦截 & TTL in #locks-view' }
        );
        assert.equal(lockCardState.pattern, 'src/auth/**');
        assert.equal(lockCardState.mode, '独占拦截');
        assert.match(lockCardState.ttl, /^剩余 \d+(分|秒)$/);
        assert.equal(lockCardState.totalCards, 2);

        await globalSurface.clickSelector(`#locks-list .btn-release-lock[data-lock-id="${authLockId}"]`);
        await globalSurface.waitFor(
          `!document.querySelector('#locks-list .lock-card[data-lock-id="${authLockId}"]') &&
            document.getElementById('locks-tab-count')?.textContent?.trim() === '1'`,
          { message: 'Clicking 强制解锁 must remove exclusive lock card and decrement #locks-tab-count' }
        );
        await globalSurface.assertToastsAboveComposer('v1 global release lock toast');

        // 5. Tasks Kanban tab (#tab-view-tasks): create task via + 新建任务 modal, move 待办 -> 进行中, capture global-v1.png
        await globalSurface.clickSelector('#tab-view-tasks');
        await globalSurface.waitFor(
          `!document.getElementById('tasks-view')?.hidden &&
            document.querySelectorAll('#tasks-list .kanban-column').length === 4`,
          { message: 'Expected 4-column Kanban in Global #tasks-view' }
        );

        await globalSurface.clickSelector('#btn-new-task');
        await globalSurface.waitFor(
          `document.getElementById('task-modal')?.hidden === false`,
          { message: 'Expected #task-modal to open' }
        );
        await globalSurface.clearAndType('#input-task-title', '联调 OAuth2 刷新与强制解锁流程');
        await globalSurface.clearAndType('#input-task-desc', '验证独占拦截、结构化 ack 回执与看板列流转');
        await globalSurface.selectValue('#select-task-channel', wsChannel);
        await globalSurface.selectValue('#select-task-priority', 'urgent');
        await globalSurface.selectValue('#select-task-assignee', sessBackend);
        await globalSurface.clickSelector('#btn-submit-task');

        const createdTaskId = await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('task-modal');
            if (!modal || !modal.hidden) return '';
            const card = Array.from(document.querySelectorAll('#tasks-list .kanban-column[data-task-status="todo"] .task-card'))
              .find((c) => c.textContent.includes('联调 OAuth2 刷新与强制解锁流程'));
            return card?.dataset?.taskId || '';
          })()`,
          { message: 'Expected newly created task in 待办 (todo) column' }
        );
        assert.ok(createdTaskId, 'Created task card must expose data-task-id');

        await globalSurface.selectValue(
          `#tasks-list .task-card[data-task-id="${createdTaskId}"] .task-status-select`,
          'in_progress'
        );

        const movedKanban = await globalSurface.waitFor(
          `(() => {
            const inProgCol = document.querySelector('#tasks-list .kanban-column[data-task-status="in_progress"]');
            const todoCol = document.querySelector('#tasks-list .kanban-column[data-task-status="todo"]');
            const blockedCol = document.querySelector('#tasks-list .kanban-column[data-task-status="blocked"]');
            const doneCol = document.querySelector('#tasks-list .kanban-column[data-task-status="done"]');
            const movedCard = inProgCol?.querySelector('.task-card[data-task-id="${createdTaskId}"]');
            if (!movedCard) return null;
            return {
              todoCount: todoCol?.querySelector('.kanban-col-header .count-pill')?.textContent?.trim(),
              inProgCount: inProgCol?.querySelector('.kanban-col-header .count-pill')?.textContent?.trim(),
              blockedCount: blockedCol?.querySelector('.kanban-col-header .count-pill')?.textContent?.trim(),
              doneCount: doneCol?.querySelector('.kanban-col-header .count-pill')?.textContent?.trim(),
              hasDepBlockedBadge: Boolean(blockedCol?.querySelector('.badge-dep-blocked')),
              overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
            };
          })()`,
          { message: 'Expected moved task card in 进行中 (in_progress) column' }
        );
        assert.equal(movedKanban.todoCount, '1');
        assert.equal(movedKanban.inProgCount, '1');
        assert.equal(movedKanban.blockedCount, '1');
        assert.equal(movedKanban.doneCount, '1');
        assert.equal(movedKanban.hasDepBlockedBadge, true, 'Expected 依赖未完成 badge on blocked dependent task');
        assert.equal(movedKanban.overflowOk, true, 'Global Kanban view must have zero horizontal overflow');

        globalSurface.assertZeroErrors('v1 global before screenshot');
        await globalSurface.captureScreenshot(globalScreenshotPath);
        syncScreenshotCopyToBrain(globalScreenshotPath, 'global-v1.png');
      } finally {
        await globalSurface.close();
      }

      // Seed a fresh pending ack message and re-acquire exclusive lock so Aux Pane showcases active lock + interactive ack
      await mcpClient.callTool('sync_lock', {
        action: 'acquire',
        conversationId: sessBackend,
        workspace: wsDir,
        channel: wsChannel,
        paths: ['src/auth/**'],
        mode: 'exclusive',
        ttlSec: 1800,
        reason: '保护 OAuth2 发布分支鉴权文件',
      });
      await mcpClient.callTool('sync_publish', {
        conversationId: sessArchitect,
        workspace: wsWorktree,
        channel: wsChannel,
        to: 'frontend',
        message: '请确认侧栏协同布局与 `app_ack_message` 回执按钮验收结果',
        kind: 'msg',
        priority: 'urgent',
        requireAck: true,
      });

      // =========================================================================
      // PART 2: Aux Pane (390x760) - 侧栏协同, ⎇ Git, Stacked Kanban, Locks, Ack, Toast
      // =========================================================================
      const auxSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=aux`,
        width: 390,
        height: 760,
      });

      try {
        auxSurface.assertZeroErrors('v1 aux initial load');

        await auxSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 3`,
          { message: 'Aux Pane must display all 3 session chips' }
        );

        const auxInit = await auxSurface.evalApp(`({
          surfaceBadge: document.getElementById('surface-mode-badge')?.textContent?.trim(),
          gitBadges: Array.from(document.querySelectorAll('#sessions-list .git-branch-pill')).map((e) => e.textContent.trim()),
          ackBars: document.querySelectorAll('#timeline-list .ack-bar').length,
          overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
        })`);
        assert.equal(auxInit.surfaceBadge, '侧栏协同');
        assert.ok(auxInit.gitBadges.includes('⎇ feat/v1-release'), `Missing ⎇ feat/v1-release in Aux Pane: ${auxInit.gitBadges}`);
        assert.ok(auxInit.gitBadges.includes('⎇ feat/lock-engine'), `Missing ⎇ feat/lock-engine in Aux Pane: ${auxInit.gitBadges}`);
        assert.ok(auxInit.ackBars >= 2, `Expected >=2 .ack-bar elements in Aux Pane timeline, got ${auxInit.ackBars}`);
        assert.equal(auxInit.overflowOk, true, 'Aux Pane initial load must have zero horizontal overflow at 390x760');

        // Verify stacked Kanban tasks view on narrow 390x760 viewport
        await auxSurface.clickSelector('#tab-view-tasks');
        const auxTasksLayout = await auxSurface.waitFor(
          `(() => {
            const view = document.getElementById('tasks-view');
            const cols = Array.from(document.querySelectorAll('#tasks-list .kanban-column'));
            if (!view || view.hidden || cols.length < 3) return null;
            const rects = cols.map((c) => c.getBoundingClientRect());
            const stackedVertically = rects.every((r, idx) => idx === 0 || r.top >= rects[idx - 1].bottom - 2);
            return {
              colCount: cols.length,
              stackedVertically,
              overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
            };
          })()`,
          { message: 'Aux Pane Kanban view must render stacked columns cleanly' }
        );
        assert.equal(auxTasksLayout.stackedVertically, true, 'Aux Pane Kanban columns must stack vertically at 390px');
        assert.equal(auxTasksLayout.overflowOk, true, 'Aux Pane Kanban view must have zero horizontal overflow at 390x760');

        // Verify #locks-view on narrow 390x760 viewport
        await auxSurface.clickSelector('#tab-view-locks');
        const auxLocksLayout = await auxSurface.waitFor(
          `(() => {
            const view = document.getElementById('locks-view');
            const cards = Array.from(document.querySelectorAll('#locks-list .lock-card'));
            if (!view || view.hidden || cards.length < 2) return null;
            return {
              cardCount: cards.length,
              hasExclusive: cards.some((c) => c.textContent.includes('独占拦截')),
              overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
            };
          })()`,
          { message: 'Aux Pane #locks-view must render active locks cleanly' }
        );
        assert.equal(auxLocksLayout.hasExclusive, true);
        assert.equal(auxLocksLayout.overflowOk, true, 'Aux Pane #locks-view must have zero horizontal overflow at 390x760');

        // Return to Messages view, verify .ack-bar button + active toast above .composer, capture aux-v1.png
        await auxSurface.clickSelector('#tab-view-messages');
        await auxSurface.waitFor(
          `!document.getElementById('timeline-scroll')?.hidden &&
            document.querySelectorAll('#timeline-list .ack-bar .btn-msg-ack').length > 0`,
          { message: 'Aux Pane timeline must restore with .ack-bar action buttons' }
        );

        await auxSurface.clickElement(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('请确认侧栏协同布局与'));
            return card?.querySelector('.ack-bar .btn-msg-ack[data-ack-status="ack"]');
          })()`,
          'aux click 确认 ack button'
        );

        await auxSurface.waitFor(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('请确认侧栏协同布局与'));
            const pill = card?.querySelector('.ack-bar .ack-status-pill')?.textContent?.trim() || '';
            const hasToast = document.querySelectorAll('#toast-container .toast').length > 0;
            return pill === '✓ 已确认' && hasToast;
          })()`,
          { message: 'Clicking 确认 in Aux Pane must transition .ack-bar to ✓ 已确认 and display toast' }
        );

        await auxSurface.assertToastsAboveComposer('v1 aux ack toast');
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'Aux Pane with .ack-bar & toast must have zero horizontal overflow at 390x760'
        );

        await auxSurface.captureScreenshot(auxScreenshotPath);
        syncScreenshotCopyToBrain(auxScreenshotPath, 'aux-v1.png');
        auxSurface.assertZeroErrors('v1 aux end');
      } finally {
        await auxSurface.close();
      }
    } finally {
      if (browser) {
        await browser.close();
        browser = null;
      }
      if (hostServer) await hostServer.close();
      await mcpClient.close();
      if (browserUserDataDir) {
        await assertNoStrayBrowserProcesses(browserPid, browserUserDataDir);
      }
    }

    assert.equal(fs.existsSync(path.join(docsAssetsDir, 'global-v1.png')), true, 'docs/assets/global-v1.png must exist');
    assert.equal(fs.existsSync(path.join(docsAssetsDir, 'aux-v1.png')), true, 'docs/assets/aux-v1.png must exist');
  });

  it('verifies v2.0.0 Human-First UX E2E (onboarding, role presets, folding, playbooks, drag-drop Kanban, human locks, wakeup modal) across Global (1280x800) & Aux (390x760)', async () => {
    const dataDir = createTempDir('e2e-v2-db-');
    const wsParent = createTempDir('e2e-v2-ws-');
    const wsDir = path.join(wsParent, 'V2WorkbenchApp');
    fs.mkdirSync(path.join(wsDir, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'src', 'api'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/feat/v2-workbench\n', 'utf8');

    const sessUnnamed = 'conv-v2-unnamed-111111';
    const sessIdle = 'conv-v2-idle-222222';
    const sessReviewer = 'conv-v2-review-333333';

    const startUnnamed = await runHook(
      'SessionStart',
      { conversationId: sessUnnamed, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );
    const startText = assertStrictInjectSteps(startUnnamed, 'v2 SessionStart unnamed');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:v2workbenchapp-'), `expected ws channel, got ${wsChannel}`);

    await runHook(
      'SessionStart',
      { conversationId: sessIdle, workspacePaths: [wsDir], cwd: wsDir, modelName: 'flash' },
      dataDir
    );
    await runHook(
      'SessionStart',
      { conversationId: sessReviewer, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );

    const mcpClient = new McpStdioClient(dataDir);
    let hostServer = null;
    let browser = null;
    let browserPid = null;
    let browserUserDataDir = '';

    const docsAssetsDir = path.join(PLUGIN_ROOT, 'docs', 'assets');
    const onboardingScreenshotPath = getArtifactScreenshotPath('v2-onboarding.png', V2_ARTIFACT_DIR);
    const playbookScreenshotPath = getArtifactScreenshotPath('v2-playbook-modal.png', V2_ARTIFACT_DIR);
    const globalScreenshotPath = getArtifactScreenshotPath('global-v1.png', V2_ARTIFACT_DIR);
    const auxScreenshotPath = getArtifactScreenshotPath('aux-v1.png', V2_ARTIFACT_DIR);
    const dbPath = path.join(dataDir, 'sync.db');

    try {
      await mcpClient.initialize();

      // Keep sessUnnamed as sess-* initially; set readable aliases on idle & reviewer peers
      await mcpClient.callTool('sync_join', {
        conversationId: sessIdle,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'frontend',
      });
      await mcpClient.callTool('sync_join', {
        conversationId: sessReviewer,
        workspace: wsDir,
        channel: wsChannel,
        alias: 'reviewer',
      });

      // Set taskSummary via real PreInvocation hooks (including /swarm stripping & /compact preservation)
      await runHook(
        'PreInvocation',
        {
          conversationId: sessUnnamed,
          workspacePaths: [wsDir],
          cwd: wsDir,
          invocationNum: 1,
          lastUserInput: '/swarm 修复 OAuth2 令牌轮换与接口契约校验',
        },
        dataDir
      );
      await runHook(
        'PreInvocation',
        {
          conversationId: sessReviewer,
          workspacePaths: [wsDir],
          cwd: wsDir,
          invocationNum: 1,
          lastUserInput: '独立走查并发文件锁与边界异常处理',
        },
        dataDir
      );
      await runHook(
        'PreInvocation',
        {
          conversationId: sessIdle,
          workspacePaths: [wsDir],
          cwd: wsDir,
          invocationNum: 1,
          lastUserInput: '构建多会话协同任务看板与快捷指令栏',
        },
        dataDir
      );

      // Transition sessIdle to idle via Stop, then run /compact and assert taskSummary & idle state remain preserved
      const stopIdleOut = await runHook(
        'Stop',
        { conversationId: sessIdle, workspacePaths: [wsDir], cwd: wsDir, terminationReason: 'NO_TOOL_CALL' },
        dataDir
      );
      assert.deepStrictEqual(stopIdleOut, {}, 'Idle Stop hook must return {}');

      const compactPreOut = await runHook(
        'PreInvocation',
        {
          conversationId: sessIdle,
          workspacePaths: [wsDir],
          cwd: wsDir,
          invocationNum: 2,
          lastUserInput: '/compact',
        },
        dataDir
      );
      assert.deepStrictEqual(compactPreOut, {}, '/compact with no unread messages must return {}');

      const statusRes = await runNodeScript([CLI_SCRIPT, 'status', '--data-dir', dataDir], { dataDir });
      assert.equal(statusRes.code, 0);
      const statusSnap = JSON.parse(statusRes.stdout.trim() || '{}');
      const idleStatusEntry = statusSnap.sessions?.find((s) => s.conversationId === sessIdle);
      assert.equal(idleStatusEntry?.runState, 'idle', '/compact must keep idle session in idle state');
      assert.equal(
        idleStatusEntry?.taskSummary,
        '构建多会话协同任务看板与快捷指令栏',
        '/compact must preserve prior taskSummary'
      );

      // Seed 1 collab message + 4 consecutive file_edit rows in wsChannel + 1 global message
      await mcpClient.callTool('sync_publish', {
        conversationId: sessReviewer,
        workspace: wsDir,
        channel: wsChannel,
        message: '接口规范与锁边界已明确，可开始实现核心模块',
        kind: 'msg',
        priority: 'normal',
      });

      for (const relFile of ['src/auth/token.ts', 'src/api/routes.ts', 'src/api/validator.ts', 'src/config.json']) {
        await runHook(
          'PostToolUse',
          {
            conversationId: sessUnnamed,
            workspacePaths: [wsDir],
            cwd: wsDir,
            toolCall: {
              name: 'edit_file',
              args: { Path: path.join(wsDir, ...relFile.split('/')) },
            },
          },
          dataDir
        );
      }

      await mcpClient.callTool('sync_publish', {
        conversationId: sessReviewer,
        workspace: wsDir,
        channel: 'global',
        message: '全局公告：发布前请确认关键目录已上人工保护锁',
        kind: 'msg',
        priority: 'normal',
      });

      hostServer = await startMockHostServer(mcpClient);
      browser = await CdpBrowser.launch();
      browserPid = browser.chromeProc.pid;
      browserUserDataDir = browser.userDataDir;

      // =========================================================================
      // PART 1: Global View (1280x800) - Onboarding, Presets, Fold, Playbook, Drag-Drop, Human Lock
      // =========================================================================
      const globalSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=global`,
        width: 1280,
        height: 800,
      });

      try {
        globalSurface.assertZeroErrors('v2 global initial load');

        await globalSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 3`,
          { message: 'Expected 3 seeded sessions in v2 Global View' }
        );

        // 1. Onboarding Card visible with live diagnostic & copyable cheat sheet
        const onboardingInit = await globalSurface.evalApp(`({
          hidden: document.getElementById('onboarding-card')?.hidden,
          diag: document.getElementById('onboarding-live-diag')?.textContent?.trim() || '',
          cheatHidden: document.getElementById('onboarding-cheatsheet-body')?.hidden,
          cheatCount: document.querySelectorAll('#onboarding-cheatsheet-body .cheat-cmd-btn').length,
          overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
        })`);
        assert.equal(onboardingInit.hidden, false, '#onboarding-card must be visible on first load');
        assert.ok(onboardingInit.diag.includes('共 3 个会话'), `Expected live count in diag, got: ${onboardingInit.diag}`);
        assert.ok(onboardingInit.diag.includes('待设角色 1'), `Expected unnamed count in diag, got: ${onboardingInit.diag}`);
        assert.equal(onboardingInit.cheatHidden, true);
        assert.equal(onboardingInit.cheatCount, 4);
        assert.equal(onboardingInit.overflowOk, true);

        await globalSurface.clickSelector('#btn-toggle-cheatsheet');
        await globalSurface.waitFor(
          `document.getElementById('onboarding-cheatsheet-body')?.hidden === false`,
          { message: 'Cheat sheet must expand when clicked' }
        );
        await globalSurface.captureScreenshot(onboardingScreenshotPath);

        // Click first cheat sheet command -> clipboard toast or #markdown-modal fallback
        await globalSurface.clickSelector('#onboarding-cheatsheet-body .cheat-cmd-btn');
        const cheatOutcome = await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('markdown-modal');
            if (modal && !modal.hidden) {
              return { kind: 'modal', text: document.getElementById('markdown-modal-text').value };
            }
            const toast = Array.from(document.querySelectorAll('#toast-container .toast'))
              .map((t) => t.textContent)
              .find((t) => t.includes('已复制'));
            if (toast) return { kind: 'clipboard', text: toast };
            return null;
          })()`,
          { message: 'Clicking cheat command must copy or open fallback modal' }
        );
        if (cheatOutcome.kind === 'modal') {
          assert.ok(cheatOutcome.text.includes('开启值守模式'));
          await globalSurface.clickSelector('#btn-close-modal');
          assert.equal(await globalSurface.evalApp('document.getElementById("markdown-modal").hidden'), true);
        }

        // Dismiss onboarding via 收起向导 (app_set_ui_pref), verify hidden + DB persistence, reopen via 🧭 怎么用
        await globalSurface.clickSelector('#btn-dismiss-onboarding');
        await globalSurface.waitFor(
          `document.getElementById('onboarding-card')?.hidden === true`,
          { message: 'Clicking 收起向导 must hide #onboarding-card' }
        );

        const afterDismissLog = await globalSurface.getHostLog();
        const prefCall = afterDismissLog.toolCalls.find((c) => c.name === 'app_set_ui_pref');
        assert.deepStrictEqual(prefCall?.arguments, { key: 'onboardingDismissed', value: true });

        const dbPrefCheck = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const row = dbPrefCheck.prepare("SELECT value FROM meta WHERE key = 'ui_pref:onboardingDismissed'").get();
          assert.equal(row?.value, 'true', 'onboardingDismissed preference must persist in SQLite meta');
        } finally {
          dbPrefCheck.close();
        }

        await globalSurface.clickSelector('#btn-open-guide');
        await globalSurface.waitFor(
          `document.getElementById('onboarding-card')?.hidden === false`,
          { message: 'Clicking 🧭 怎么用 must reopen #onboarding-card' }
        );
        await globalSurface.clickSelector('#btn-open-guide');
        await globalSurface.waitFor(
          `document.getElementById('onboarding-card')?.hidden === true`,
          { message: 'Clicking 🧭 怎么用 again must collapse #onboarding-card cleanly' }
        );

        // 2. Friendly workspace tab label, 📌 task summary, 设角色 -> 1-click Role Preset chip (后端开发)
        const labelsAndSummaries = await globalSurface.evalApp(`({
          globalTabLabel: document.querySelector('.channel-tab[data-channel="global"] .tab-name')?.textContent?.trim(),
          wsTabLabel: document.querySelector('.channel-tab[data-channel=${JSON.stringify(wsChannel)}] .tab-name')?.textContent?.trim(),
          unnamedSummary: document.querySelector('#sessions-list [data-session-id="${sessUnnamed}"] .session-task-summary')?.textContent?.trim(),
          idleSummary: document.querySelector('#sessions-list [data-session-id="${sessIdle}"] .session-task-summary')?.textContent?.trim(),
          idleBadge: document.querySelector('#sessions-list [data-session-id="${sessIdle}"] .status-badge')?.textContent?.trim(),
          unnamedRenameBtn: Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessUnnamed}"] button'))
            .find((b) => b.textContent.trim() === '设角色' || b.textContent.trim() === '改名')?.textContent?.trim(),
          groupHeaders: Array.from(document.querySelectorAll('#sessions-list .sessions-group-header')).map((e) => e.textContent.trim()),
        })`);
        assert.equal(labelsAndSummaries.globalTabLabel, '🌐 全局大厅');
        assert.equal(labelsAndSummaries.wsTabLabel, '📁 V2WorkbenchApp');
        assert.equal(labelsAndSummaries.wsTabLabel.includes('#ws:'), false, 'Tab label must not expose raw cryptic hash');
        assert.ok(labelsAndSummaries.unnamedSummary.includes('📌 修复 OAuth2 令牌轮换与接口契约校验'));
        assert.ok(labelsAndSummaries.idleSummary.includes('📌 构建多会话协同任务看板与快捷指令栏'));
        assert.equal(labelsAndSummaries.idleBadge, '已空闲');
        assert.equal(labelsAndSummaries.unnamedRenameBtn, '设角色');
        assert.ok(labelsAndSummaries.groupHeaders.some((h) => h.includes('在线与自动响应')));
        assert.ok(labelsAndSummaries.groupHeaders.some((h) => h.includes('已休眠会话')));

        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessUnnamed}"] button')).find((b) => b.textContent.trim() === '设角色')`,
          'click 设角色'
        );
        await globalSurface.waitFor(
          `document.querySelectorAll('#sessions-list [data-session-id="${sessUnnamed}"] .role-preset-chip').length === 6`,
          { message: 'Role preset chips must appear inside rename form' }
        );
        await globalSurface.clickElement(
          `Array.from(document.querySelectorAll('#sessions-list [data-session-id="${sessUnnamed}"] .role-preset-chip')).find((b) => b.textContent.trim() === '后端开发')`,
          'click 后端开发 preset chip'
        );
        await globalSurface.waitFor(
          `document.querySelector('#sessions-list [data-session-id="${sessUnnamed}"] .session-alias')?.textContent === '后端开发'`,
          { message: 'Clicking 后端开发 preset chip must rename session immediately' }
        );

        // 3. Switch to workspace channel -> 4 consecutive file_edit entries fold into 1 .file-edit-fold-card -> expand & verify
        await globalSurface.clickSelector(`.channel-tab[data-channel=${JSON.stringify(wsChannel)}]`);
        const foldSummary = await globalSurface.waitFor(
          `(() => {
            const folds = document.querySelectorAll('#timeline-list .file-edit-fold-card');
            if (folds.length !== 1) return null;
            return {
              foldCount: folds.length,
              text: folds[0].textContent || '',
              unfoldedFileMsgs: document.querySelectorAll('#timeline-list > .msg-card.is-file-edit').length,
              btnText: folds[0].querySelector('.btn-toggle-fold')?.textContent?.trim() || '',
            };
          })()`,
          { message: 'Expected 4 consecutive file_edit entries folded into 1 .file-edit-fold-card' }
        );
        assert.equal(foldSummary.foldCount, 1);
        assert.ok(foldSummary.text.includes('连续 4 次文件编辑记录'), `Unexpected fold card text: ${foldSummary.text}`);
        assert.equal(foldSummary.unfoldedFileMsgs, 0);
        assert.equal(foldSummary.btnText, '[展开明细]');

        await globalSurface.clickSelector('#timeline-list .file-edit-fold-card .btn-toggle-fold');
        const expandedFold = await globalSurface.waitFor(
          `(() => {
            const card = document.querySelector('#timeline-list .file-edit-fold-card.is-expanded');
            if (!card) return null;
            return {
              itemCount: card.querySelectorAll('.file-edit-fold-items .msg-card.is-file-edit').length,
              btnText: card.querySelector('.btn-toggle-fold')?.textContent?.trim() || '',
            };
          })()`,
          { message: 'Expanding fold card must render 4 individual file_edit cards' }
        );
        assert.equal(expandedFold.itemCount, 4);
        assert.equal(expandedFold.btnText, '[收起]');

        await globalSurface.clickSelector('#timeline-list .file-edit-fold-card .btn-toggle-fold');
        await globalSurface.waitFor(
          `!document.querySelector('#timeline-list .file-edit-fold-card.is-expanded')`,
          { message: 'Collapsing fold card must hide nested file_edit cards' }
        );

        // 4. Playbook Modal (#btn-open-playbooks) -> screenshot -> coder_reviewer + customGoal -> app_apply_playbook
        await globalSurface.clickSelector('#btn-open-playbooks');
        await globalSurface.waitFor(
          `document.getElementById('playbook-modal')?.hidden === false`,
          { message: 'Playbook modal must open' }
        );
        await globalSurface.clickSelector('#playbook-scenarios .playbook-card[data-playbook-id="coder_reviewer"]');
        await globalSurface.selectValue('#select-playbook-channel', wsChannel);
        await globalSurface.clearAndType('#input-playbook-goal', 'OAuth2 鉴权与契约联调');
        await globalSurface.captureScreenshot(playbookScreenshotPath);

        await globalSurface.clickSelector('#btn-submit-playbook');
        await globalSurface.waitFor(
          `document.getElementById('playbook-modal')?.hidden === true && document.getElementById('topic-thread-header')?.hidden === false`,
          { message: 'Submitting playbook must close modal and open created topic thread' }
        );
        const playbookTopicTitle = await globalSurface.evalApp(
          `document.getElementById('topic-thread-title')?.textContent?.trim() || ''`
        );
        assert.ok(playbookTopicTitle.includes('代码实现与独立审查'), `Unexpected playbook topic title: ${playbookTopicTitle}`);
        assert.ok(playbookTopicTitle.includes('OAuth2 鉴权与契约联调'));

        const dbCheckPlaybook = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const tasksCount = dbCheckPlaybook.prepare('SELECT COUNT(*) AS cnt FROM tasks WHERE channel = ?').get(wsChannel)?.cnt;
          const topicsCount = dbCheckPlaybook.prepare('SELECT COUNT(*) AS cnt FROM topics WHERE channel = ?').get(wsChannel)?.cnt;
          const humanSess = dbCheckPlaybook.prepare("SELECT * FROM sessions WHERE conversation_id = 'human-ui'").get();
          assert.equal(tasksCount, 3, 'Playbook must atomically create 3 Kanban tasks');
          assert.equal(topicsCount, 1, 'Playbook must atomically create 1 topic');
          assert.equal(humanSess, undefined, 'Playbook must never insert human-ui into sessions');
        } finally {
          dbCheckPlaybook.close();
        }

        // Exit topic thread back to channel messages view
        await globalSurface.clickSelector('#btn-exit-topic-composer');
        await globalSurface.waitFor(
          `document.getElementById('topic-thread-header')?.hidden === true && !document.getElementById('timeline-scroll')?.hidden`,
          { message: 'Exiting topic composer must return to channel timeline' }
        );

        // 5. 📌 转为任务 on message card -> creates 4th task
        await globalSurface.clickElement(
          `(() => {
            const card = Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('接口规范与锁边界已明确'));
            return card?.querySelector('.btn-msg-to-task');
          })()`,
          'click 📌 转为任务'
        );
        await globalSurface.waitFor(
          `document.getElementById('task-modal')?.hidden === false`,
          { message: 'Clicking 📌 转为任务 must open #task-modal' }
        );
        assert.ok(
          (await globalSurface.evalApp(`document.getElementById('input-task-title')?.value || ''`)).includes('接口规范与锁边界已明确')
        );
        await globalSurface.clickSelector('#btn-submit-task');

        const convertedTaskId = await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('task-modal');
            const view = document.getElementById('tasks-view');
            if (!modal || !modal.hidden || !view || view.hidden) return '';
            const card = Array.from(document.querySelectorAll('#tasks-list .kanban-column[data-task-status="todo"] .task-card'))
              .find((c) => c.textContent.includes('接口规范与锁边界已明确'));
            return card?.dataset?.taskId || '';
          })()`,
          { message: 'Converted task must appear in 待办 column of #tasks-view' }
        );
        assert.ok(convertedTaskId, 'Converted task card must expose data-task-id');
        assert.equal(await globalSurface.evalApp(`document.querySelectorAll('#tasks-list .task-card').length`), 4);

        // 6. Kanban ▶ 开始 quick-advance + simulated HTML5 drag/drop into 已完成
        await globalSurface.clickSelector(`#tasks-list .task-card[data-task-id="${convertedTaskId}"] .btn-advance-task`);
        await globalSurface.waitFor(
          `Boolean(document.querySelector('#tasks-list .kanban-column[data-task-status="in_progress"] .task-card[data-task-id="${convertedTaskId}"]'))`,
          { message: 'Clicking ▶ 开始 must move task into 进行中 column' }
        );

        const dndTriggered = await globalSurface.evalApp(`(() => {
          const card = document.querySelector('#tasks-list .task-card[data-task-id="${convertedTaskId}"]');
          const doneCol = document.querySelector('#tasks-list .kanban-column[data-task-status="done"]');
          if (!card || !doneCol) return false;
          const dt = new DataTransfer();
          card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
          doneCol.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          doneCol.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          card.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
          return true;
        })()`);
        assert.equal(dndTriggered, true);

        await globalSurface.waitFor(
          `Boolean(document.querySelector('#tasks-list .kanban-column[data-task-status="done"] .task-card[data-task-id="${convertedTaskId}"]'))`,
          { message: 'Simulated HTML5 drag/drop must move task into 已完成 column' }
        );

        // 7. Human File Protection Lock (#lock-modal -> app_acquire_lock) + real hook.mjs PreToolUse deny
        await globalSurface.clickSelector('#tab-view-locks');
        await globalSurface.waitFor(
          `document.getElementById('locks-view')?.hidden === false`,
          { message: '#locks-view must open' }
        );
        await globalSurface.clickSelector('#btn-new-lock');
        await globalSurface.waitFor(
          `document.getElementById('lock-modal')?.hidden === false`,
          { message: '#lock-modal must open' }
        );
        assert.ok(
          (await globalSurface.evalApp(`document.querySelectorAll('#lock-quick-files .mini-pill').length`)) >= 4,
          'Expected quick-pick recent file pills inside #lock-modal'
        );
        await globalSurface.clearAndType('#input-lock-paths', 'src/auth/**');
        await globalSurface.selectValue('#select-lock-mode', 'exclusive');
        await globalSurface.selectValue('#select-lock-channel', wsChannel);
        await globalSurface.clearAndType('#input-lock-reason', '人工冻结核心鉴权文件');
        await globalSurface.clickSelector('#btn-submit-lock');

        await globalSurface.waitFor(
          `document.getElementById('lock-modal')?.hidden === true && Boolean(document.querySelector('#locks-list .lock-card.is-human-lock'))`,
          { message: 'Submitting human file lock must render .lock-card.is-human-lock in #locks-list' }
        );
        const lockCardText = await globalSurface.evalApp(`document.querySelector('#locks-list .lock-card.is-human-lock')?.textContent || ''`);
        assert.ok(lockCardText.includes('🛡 人工保护'));
        assert.ok(lockCardText.includes('src/auth/**'));
        assert.ok(lockCardText.includes('独占拦截'));

        const dbCheckHumanLock = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          assert.equal(
            dbCheckHumanLock.prepare("SELECT * FROM sessions WHERE conversation_id = 'human-ui'").get(),
            undefined,
            'app_acquire_lock must never insert human-ui into sessions'
          );
        } finally {
          dbCheckHumanLock.close();
        }

        const deniedAiEdit = await runHook(
          'PreToolUse',
          {
            conversationId: sessUnnamed,
            workspacePaths: [wsDir],
            cwd: wsDir,
            toolCall: {
              name: 'edit_file',
              args: { Path: path.join(wsDir, 'src', 'auth', 'token.ts') },
            },
          },
          dataDir
        );
        assert.equal(
          deniedAiEdit.decision,
          'deny',
          `Real PreToolUse hook must deny AI edit on human-protected file, got: ${JSON.stringify(deniedAiEdit)}`
        );
        assert.ok(String(deniedAiEdit.reason || '').includes('人工保护'));
        assert.ok(String(deniedAiEdit.reason || '').includes('src/auth/**'));

        // 8. Composer Quick Chips (🔍 请求交叉审查) + Global Showcase Screenshot (docs/assets/global-v1.png)
        await globalSurface.clickSelector('#tab-view-messages');
        await globalSurface.waitFor(
          `!document.getElementById('timeline-scroll')?.hidden && Boolean(document.querySelector('#timeline-list .file-edit-fold-card'))`,
          { message: 'Messages view must show folded file_edit card' }
        );
        // Let earlier stacked toasts expire naturally so showcase screenshot stays crisp
        await globalSurface.waitFor(
          `document.querySelectorAll('#toast-container .toast').length === 0`,
          { timeoutMs: 5000, message: 'Previous toasts should expire before showcase action' }
        );
        await globalSurface.selectValue('#composer-target', 'reviewer');
        await globalSurface.clickSelector('#composer-quick-chips .quick-chip-btn[data-quick-chip="review"]');
        const chipPrefill = await globalSurface.evalApp(`({
          val: document.getElementById('composer-input')?.value || '',
          requireAck: document.getElementById('composer-require-ack')?.getAttribute('aria-pressed'),
        })`);
        assert.ok(chipPrefill.val.includes('独立交叉审查'));
        assert.equal(chipPrefill.requireAck, 'true');

        await globalSurface.clickSelector('#composer-send');
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-card')).some((c) => c.textContent.includes('独立交叉审查') && c.textContent.includes('待确认')) &&
            Array.from(document.querySelectorAll('#timeline-list .badge-conflict')).some((b) => b.textContent.trim() === '文件冲突')`,
          { timeoutMs: 7000, message: 'Sent review chip message and PreToolUse conflict alert must render in timeline' }
        );
        // Reset requireAck toggle cleanly and scroll session list to top for showcase screenshot
        await globalSurface.clickSelector('#composer-require-ack');
        await globalSurface.evalApp(`(() => {
          const sl = document.getElementById('sessions-list');
          if (sl) sl.scrollTop = 0;
        })()`);
        await globalSurface.assertToastsAboveComposer('v2 global quick chip toast');
        assert.equal(
          await globalSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v2 Global View must have zero horizontal overflow at 1280x800'
        );

        globalSurface.assertZeroErrors('v2 global before screenshot');
        await globalSurface.captureScreenshot(globalScreenshotPath);
        syncScreenshotCopyToBrain(globalScreenshotPath, 'global-v1.png', V2_ARTIFACT_DIR);
      } finally {
        await globalSurface.close();
      }

      // =========================================================================
      // PART 2: Aux Pane (390x760) - 侧栏协同, 🌙 值守 -> #wakeup-modal, ⚡/🚀, Kanban, Locks, Quick Chips
      // =========================================================================
      const auxSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=aux`,
        width: 390,
        height: 760,
      });

      try {
        auxSurface.assertZeroErrors('v2 aux initial load');

        await auxSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 3`,
          { message: 'Aux Pane must display all 3 session chips' }
        );

        const auxInit = await auxSurface.evalApp(`({
          surfaceBadge: document.getElementById('surface-mode-badge')?.textContent?.trim(),
          globalTabLabel: document.querySelector('.channel-tab[data-channel="global"] .tab-name')?.textContent?.trim(),
          wsTabLabel: document.querySelector('.channel-tab[data-channel=${JSON.stringify(wsChannel)}] .tab-name')?.textContent?.trim(),
          overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
        })`);
        assert.equal(auxInit.surfaceBadge, '侧栏协同');
        assert.equal(auxInit.globalTabLabel, '🌐 全局大厅');
        assert.equal(auxInit.wsTabLabel, '📁 V2WorkbenchApp');
        assert.equal(auxInit.overflowOk, true, 'v2 Aux Pane initial load must have zero horizontal overflow at 390x760');

        // Click idle session chip -> opens #session-detail-drawer with 🌙 值守 -> opens #wakeup-modal
        await auxSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${sessIdle}"]')`,
          'aux click idle chip'
        );
        await auxSurface.waitFor(
          `document.getElementById('session-detail-drawer')?.hidden === false && Boolean(document.querySelector('#session-detail-drawer .btn-wakeup-session'))`,
          { message: 'Aux detail drawer must show 🌙 值守 on idle session' }
        );
        await auxSurface.clickSelector('#session-detail-drawer .btn-wakeup-session');
        await auxSurface.waitFor(
          `document.getElementById('wakeup-modal')?.hidden === false && document.getElementById('wakeup-aux-actions')?.hidden === false`,
          { message: '#wakeup-modal must open with Aux Pane send/spawn buttons' }
        );

        // Test Aux ⚡ 一键发送 & 🚀 拉起新后台协同会话 (target: 'new')
        await auxSurface.clickSelector('#btn-wakeup-send-current');
        await auxSurface.clickSelector('#btn-wakeup-spawn-new');
        await sleep(80);
        const wakeupLog = await auxSurface.getHostLog();
        assert.equal(wakeupLog.messageCalls.length, 2, 'Expected 2 ui/message calls from #wakeup-modal Aux actions');
        assert.equal(wakeupLog.messageCalls[0].role, 'user');
        assert.ok(wakeupLog.messageCalls[0].content?.[0]?.text?.includes('cli.mjs watch'));
        assert.equal(wakeupLog.messageCalls[1].role, 'user');
        assert.equal(wakeupLog.messageCalls[1]._meta?.['com.google.antigravity/message']?.target, 'new');

        await auxSurface.clickSelector('#btn-done-wakeup-modal');
        assert.equal(await auxSurface.evalApp('document.getElementById("wakeup-modal").hidden'), true);
        await auxSurface.clickSelector('#btn-clear-session-filter');

        // Switch to wsChannel -> check Kanban & Locks at 390x760 -> zero horizontal overflow
        await auxSurface.clickSelector(`.channel-tab[data-channel=${JSON.stringify(wsChannel)}]`);
        await auxSurface.clickSelector('#tab-view-tasks');
        await auxSurface.waitFor(
          `!document.getElementById('tasks-view')?.hidden && document.querySelectorAll('#tasks-list .task-card').length === 4`,
          { message: 'Aux Pane #tasks-view must display 4 tasks' }
        );
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v2 Aux Pane Kanban must have zero horizontal overflow at 390x760'
        );

        await auxSurface.clickSelector('#tab-view-locks');
        await auxSurface.waitFor(
          `!document.getElementById('locks-view')?.hidden && Boolean(document.querySelector('#locks-list .lock-card.is-human-lock'))`,
          { message: 'Aux Pane #locks-view must display human protection lock' }
        );
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v2 Aux Pane Locks view must have zero horizontal overflow at 390x760'
        );

        // Return to Messages view -> check folded timeline + quick chips + toast above .composer + capture aux-v1.png
        await auxSurface.clickSelector('#tab-view-messages');
        await auxSurface.waitFor(
          `!document.getElementById('timeline-scroll')?.hidden && Boolean(document.querySelector('#timeline-list .file-edit-fold-card'))`,
          { message: 'Aux Pane timeline must show folded file_edit card' }
        );

        await auxSurface.clickSelector('#composer-quick-chips .quick-chip-btn[data-quick-chip="verify"]');
        assert.ok((await auxSurface.evalApp('document.getElementById("composer-input")?.value || ""')).includes('测试验收'));
        assert.equal(await auxSurface.evalApp('document.getElementById("composer-require-ack")?.getAttribute("aria-pressed")'), 'true');
        await auxSurface.clickSelector('#composer-require-ack');

        // Let earlier wakeup toasts expire naturally so Aux screenshot shows timeline + 1 crisp toast
        await auxSurface.waitFor(
          `document.querySelectorAll('#toast-container .toast').length === 0`,
          { timeoutMs: 5000, message: 'Previous wakeup toasts should expire before Aux showcase toast' }
        );
        await auxSurface.evalApp(`(() => {
          const sl = document.getElementById('sessions-list');
          if (sl) sl.scrollLeft = 0;
          const ct = document.getElementById('channel-tabs');
          if (ct) ct.scrollLeft = 0;
          const qc = document.getElementById('composer-quick-chips');
          if (qc) qc.scrollLeft = 0;
          const ts = document.getElementById('timeline-scroll');
          if (ts) ts.scrollTop = ts.scrollHeight;
        })()`);

        await auxSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('独立交叉审查'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '挂为上下文')`,
          'aux click 挂为上下文 for toast'
        );
        await auxSurface.waitFor(
          `document.querySelectorAll('#toast-container .toast').length > 0`,
          { message: 'Expected active toast in v2 Aux Pane' }
        );
        await auxSurface.assertToastsAboveComposer('v2 aux context toast');
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v2 Aux Pane final layout must have zero horizontal overflow at 390x760'
        );

        await auxSurface.captureScreenshot(auxScreenshotPath);
        syncScreenshotCopyToBrain(auxScreenshotPath, 'aux-v1.png', V2_ARTIFACT_DIR);
        auxSurface.assertZeroErrors('v2 aux end');
      } finally {
        await auxSurface.close();
      }
    } finally {
      if (browser) {
        await browser.close();
        browser = null;
      }
      if (hostServer) await hostServer.close();
      await mcpClient.close();
      if (browserUserDataDir) {
        await assertNoStrayBrowserProcesses(browserPid, browserUserDataDir);
      }
    }

    assert.equal(fs.existsSync(path.join(docsAssetsDir, 'global-v1.png')), true, 'docs/assets/global-v1.png must exist');
    assert.equal(fs.existsSync(path.join(docsAssetsDir, 'aux-v1.png')), true, 'docs/assets/aux-v1.png must exist');
    assert.equal(fs.existsSync(onboardingScreenshotPath), true, 'v2-onboarding.png must exist');
    assert.equal(fs.existsSync(playbookScreenshotPath), true, 'v2-playbook-modal.png must exist');
  });

  it('verifies v3.0.0 CLI Workbench E2E (spawn single & dual squad, local CLI takeover, cli_ready zero-watch auto-wake, live CLI console) across Global (1280x800) & Aux (390x760)', async () => {
    const dataDir = createTempDir('e2e-v3-db-');
    const wsParent = createTempDir('e2e-v3-ws-');
    const wsDir = path.join(wsParent, 'V3WorkbenchApp');
    fs.mkdirSync(path.join(wsDir, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/feat/v3-cli-workbench\n', 'utf8');

    const mockAgyDir = createTempDir('e2e-v3-mock-agy-');
    const mockAgyPath = createMockAgyScript(mockAgyDir);
    const summaryDbDir = createTempDir('e2e-v3-summary-');
    const localCliAuditId = 'conv-local-cli-audit-aaaa1111';
    const localCliPerfId = 'conv-local-cli-perf-bbbb2222';
    const summaryDbPath = createMockCliSummaryDb(path.join(summaryDbDir, 'conversation_summaries.db'), [
      {
        conversation_id: localCliAuditId,
        app_data_dir: 'antigravity-cli',
        title: '终端架构走查与并发压测',
        preview: '已完成 SQLite WAL 并发基准校验并输出瓶颈报告',
        step_count: 14,
        last_modified_time: '2026-12-18 09:20:00',
        workspace_uris: JSON.stringify([pathToFileURL(wsDir).href]),
        status: 'COMPLETED',
        killed: 0,
      },
      {
        conversation_id: localCliPerfId,
        app_data_dir: 'antigravity-cli',
        title: '热点查询索引调优',
        preview: '正在对比 messages_fts 与复合索引查询延迟',
        step_count: 8,
        last_modified_time: '2026-12-18 09:10:00',
        workspace_uris: JSON.stringify([pathToFileURL(wsDir).href]),
        status: 'IDLE',
        killed: 0,
      },
      {
        conversation_id: 'conv-local-cli-killed-cccc3333',
        app_data_dir: 'antigravity-cli',
        title: '已清理历史会话',
        preview: '不应出现在发现列表中',
        step_count: 2,
        last_modified_time: '2026-12-18 08:00:00',
        workspace_uris: '[]',
        status: 'IDLE',
        killed: 1,
      },
    ]);

    const sessDesktop = 'conv-v3-desktop-111111';
    const startDesktop = await runHook(
      'SessionStart',
      { conversationId: sessDesktop, workspacePaths: [wsDir], cwd: wsDir, modelName: 'pro' },
      dataDir
    );
    const startText = assertStrictInjectSteps(startDesktop, 'v3 SessionStart desktop');
    const wsChannel = /channels=([^\s|]+)/.exec(startText)?.[1];
    assert.ok(wsChannel && wsChannel.startsWith('ws:v3workbenchapp-'), `expected ws channel, got ${wsChannel}`);

    const mcpClient = new McpStdioClient(dataDir, {
      SESSION_SYNC_AGY_BIN: mockAgyPath,
      SESSION_SYNC_CLI_SUMMARY_DB: summaryDbPath,
      SESSION_SYNC_SKIP_MODEL_PROBE: '0',
    });

    let hostServer = null;
    let browser = null;
    let browserPid = null;
    let browserUserDataDir = '';

    const docsAssetsDir = path.join(PLUGIN_ROOT, 'docs', 'assets');
    const spawnScreenshotPath = getArtifactScreenshotPath('v3-cli-spawn.png', V3_ARTIFACT_DIR);
    const consoleScreenshotPath = getArtifactScreenshotPath('v3-cli-console.png', V3_ARTIFACT_DIR);
    const globalScreenshotPath = process.env.CI
      ? getArtifactScreenshotPath('global-v1.png', V3_ARTIFACT_DIR)
      : path.join(docsAssetsDir, 'global-v1.png');
    const auxScreenshotPath = process.env.CI
      ? getArtifactScreenshotPath('aux-v1.png', V3_ARTIFACT_DIR)
      : path.join(docsAssetsDir, 'aux-v1.png');
    const dbPath = path.join(dataDir, 'sync.db');

    try {
      await mcpClient.initialize();

      await mcpClient.callTool('sync_join', {
        conversationId: sessDesktop,
        workspace: wsDir,
        channel: wsChannel,
        alias: '主控桌面',
      });
      await runHook(
        'PreInvocation',
        {
          conversationId: sessDesktop,
          workspacePaths: [wsDir],
          cwd: wsDir,
          invocationNum: 1,
          lastUserInput: '统筹桌面与 CLI 协同编排并核验发布状态',
        },
        dataDir
      );
      await runHook(
        'PostToolUse',
        {
          conversationId: sessDesktop,
          workspacePaths: [wsDir],
          cwd: wsDir,
          toolCall: {
            name: 'edit_file',
            args: { Path: path.join(wsDir, 'src', 'auth', 'orchestrator.ts') },
          },
        },
        dataDir
      );
      await mcpClient.callTool('sync_publish', {
        conversationId: sessDesktop,
        workspace: wsDir,
        channel: wsChannel,
        message: '桌面端架构契约与锁边界已就绪，准备协同拉起 agy CLI 终端联调。',
        kind: 'msg',
        priority: 'normal',
      });

      hostServer = await startMockHostServer(mcpClient);
      browser = await CdpBrowser.launch();
      browserPid = browser.chromeProc.pid;
      browserUserDataDir = browser.userDataDir;

      let testVerifyCid = '';

      // =========================================================================
      // PART 1: Global View (1280x800) - Spawn CLI, Dual Squad, Import, Auto-Wake, Live Console
      // =========================================================================
      const globalSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=global`,
        width: 1280,
        height: 800,
      });

      try {
        globalSurface.assertZeroErrors('v3 global initial load');

        await globalSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 1 &&
           Boolean(document.querySelector('#sessions-list [data-session-id="${sessDesktop}"] .runtime-pill.is-desktop'))`,
          { message: 'Expected seeded Desktop session card with .runtime-pill.is-desktop' }
        );

        // Verify v3 onboarding action #1 points to CLI spawn, then dismiss onboarding cleanly
        const onboardingBtnText = await globalSurface.evalApp(
          `document.getElementById('btn-onboarding-spawn-cli')?.textContent?.trim() || ''`
        );
        assert.ok(onboardingBtnText.includes('一键拉起后台 agy CLI 协同终端'));
        await globalSurface.clickSelector('#btn-dismiss-onboarding');
        await globalSurface.waitFor(
          `document.getElementById('onboarding-card')?.hidden === true`,
          { message: 'Onboarding card must dismiss cleanly' }
        );

        // Switch to workspace channel tab
        await globalSurface.clickSelector(`.channel-tab[data-channel=${JSON.stringify(wsChannel)}]`);

        // 1. Click 💻 + 新建 CLI (#btn-open-cli-spawn) -> verify mock-agy env & models -> capture v3-cli-spawn.png -> spawn single worker
        await globalSurface.clickSelector('#btn-open-cli-spawn');
        await globalSurface.waitFor(
          `document.getElementById('cli-spawn-modal')?.hidden === false &&
           document.getElementById('cli-spawn-env-status')?.classList.contains('is-ok') &&
           document.querySelectorAll('#cli-spawn-model option').length === 3`,
          { timeoutMs: 10000, message: '#cli-spawn-modal must detect mock agy CLI and populate 2 mock models' }
        );
        const envText = await globalSurface.evalApp(
          `document.getElementById('cli-spawn-env-status')?.textContent?.trim() || ''`
        );
        assert.ok(envText.includes('2 个可用模型'), `Expected 2 models in env status, got: ${envText}`);
        assert.ok(envText.includes('2 个历史 CLI 会话'), `Expected 2 discoverable sessions in env status, got: ${envText}`);

        await globalSurface.clickSelector('#cli-spawn-role-chips .role-preset-chip[data-cli-role="测试验证"]');
        assert.equal(await globalSurface.evalApp(`document.getElementById('cli-spawn-alias')?.value`), '测试验证');
        await globalSurface.selectValue('#cli-spawn-channel', wsChannel);
        await globalSurface.selectValue('#cli-spawn-model', 'MODEL_PLACEHOLDER_M37');
        await globalSurface.clearAndType('#cli-spawn-prompt', '核查认证模块文件锁与测试覆盖率');
        assert.equal(
          await globalSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v3 Global spawn modal must have zero horizontal overflow'
        );
        await globalSurface.captureScreenshot(spawnScreenshotPath);

        await globalSurface.clickSelector('#btn-submit-cli-spawn');
        testVerifyCid = await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('cli-spawn-modal');
            if (!modal || !modal.hidden) return '';
            const card = Array.from(document.querySelectorAll('#sessions-list .session-card')).find(
              (c) => c.querySelector('.session-alias')?.textContent?.trim() === '测试验证'
            );
            if (!card) return '';
            const isCli = Boolean(card.querySelector('.runtime-pill.is-cli'));
            const badge = card.querySelector('.status-badge.status-cli-ready')?.textContent?.trim() || '';
            const step = card.querySelector('.session-cli-step')?.textContent?.trim() || '';
            return isCli && badge === '⚡ CLI 就绪' && step ? (card.dataset.sessionId || '') : '';
          })()`,
          { timeoutMs: 12000, message: 'Spawned CLI worker 测试验证 must render 💻 CLI, ⚡ CLI 就绪, and .session-cli-step' }
        );
        assert.ok(testVerifyCid, 'Spawned CLI worker must resolve conversationId');

        const groupAndSummaryAfterSingle = await globalSurface.evalApp(`({
          headers: Array.from(document.querySelectorAll('#sessions-list .sessions-group-header')).map((e) => e.textContent.trim()),
          summary: document.getElementById('summary-badge')?.textContent?.trim() || '',
        })`);
        assert.ok(
          groupAndSummaryAfterSingle.headers.some((h) => h.includes('🟢 在线与自动响应')),
          `Expected 🟢 在线与自动响应 header, got: ${groupAndSummaryAfterSingle.headers.join(', ')}`
        );
        assert.ok(
          groupAndSummaryAfterSingle.summary.includes('CLI 1'),
          `Expected CLI 1 in summary badge, got: ${groupAndSummaryAfterSingle.summary}`
        );

        // 2. Test dual-squad preset (dev_review: 后端开发 + 代码审查) via #btn-panel-spawn-cli
        await globalSurface.clickSelector('#btn-panel-spawn-cli');
        await globalSurface.waitFor(
          `document.getElementById('cli-spawn-modal')?.hidden === false`,
          { message: '#btn-panel-spawn-cli must open #cli-spawn-modal' }
        );
        await globalSurface.clickSelector('#cli-spawn-presets .cli-preset-btn[data-cli-preset="dev_review"]');
        const squadModalState = await globalSurface.evalApp(`({
          hintHidden: document.getElementById('cli-spawn-squad-hint')?.hidden,
          hintText: document.getElementById('cli-spawn-squad-hint')?.textContent?.trim() || '',
          aliasDisabled: document.getElementById('cli-spawn-alias')?.disabled,
        })`);
        assert.equal(squadModalState.hintHidden, false);
        assert.ok(squadModalState.hintText.includes('后端开发') && squadModalState.hintText.includes('代码审查'));
        assert.equal(squadModalState.aliasDisabled, true);

        await globalSurface.selectValue('#cli-spawn-channel', wsChannel);
        await globalSurface.clickSelector('#btn-submit-cli-spawn');

        await globalSurface.waitFor(
          `(() => {
            const modal = document.getElementById('cli-spawn-modal');
            if (!modal || !modal.hidden) return false;
            if (document.querySelectorAll('#sessions-list .cli-job-card').length !== 0) return false;
            const cards = Array.from(document.querySelectorAll('#sessions-list .session-card'));
            const readyAliases = cards
              .filter((c) => c.querySelector('.runtime-pill.is-cli') &&
                c.querySelector('.status-badge.status-cli-ready')?.textContent?.trim() === '⚡ CLI 就绪' &&
                c.querySelector('.session-cli-step')?.textContent?.trim())
              .map((c) => c.querySelector('.session-alias')?.textContent?.trim());
            return readyAliases.includes('后端开发') && readyAliases.includes('代码审查');
          })()`,
          { timeoutMs: 12000, message: 'Dual-squad CLI workers (后端开发 + 代码审查) must finish spawning and reach ⚡ CLI 就绪' }
        );

        // 3. Click 📥 接管 CLI (#btn-open-cli-import) -> verify 2 mock local sessions load -> take over localCliAuditId
        await globalSurface.clickSelector('#btn-open-cli-import');
        await globalSurface.waitFor(
          `document.getElementById('cli-import-modal')?.hidden === false &&
           document.querySelectorAll('#cli-import-list .cli-import-item').length === 2`,
          { timeoutMs: 8000, message: '#cli-import-modal must display 2 non-killed local CLI sessions from mock SUMMARY DB' }
        );
        const importListText = await globalSurface.evalApp(
          `document.getElementById('cli-import-list')?.textContent || ''`
        );
        assert.ok(importListText.includes('终端架构走查与并发压测'));
        assert.ok(importListText.includes('热点查询索引调优'));
        assert.equal(importListText.includes('已清理历史会话'), false);

        await globalSurface.selectValue('#cli-import-channel', wsChannel);
        await globalSurface.clearAndType(
          `#cli-import-list .cli-import-item[data-conversation-id="${localCliAuditId}"] .cli-import-alias-input`,
          '架构走查CLI'
        );
        await globalSurface.clickSelector(
          `#cli-import-list .cli-import-item[data-conversation-id="${localCliAuditId}"] .btn-import-cli-session`
        );
        await globalSurface.waitFor(
          `document.querySelector('#cli-import-list .cli-import-item[data-conversation-id="${localCliAuditId}"] .status-badge.status-cli-ready')?.textContent?.trim() === '⚡ 已托管'`,
          { timeoutMs: 8000, message: 'Taken-over local CLI session must show ⚡ 已托管 badge' }
        );
        await globalSurface.clickSelector('#btn-done-cli-import');
        await globalSurface.waitFor(
          `document.getElementById('cli-import-modal')?.hidden === true &&
           Boolean(document.querySelector('#sessions-list [data-session-id="${localCliAuditId}"] .status-badge.status-cli-ready'))`,
          { message: 'Imported local CLI session must appear in #sessions-list as ⚡ CLI 就绪' }
        );
        const importedCardCheck = await globalSurface.evalApp(`({
          alias: document.querySelector('#sessions-list [data-session-id="${localCliAuditId}"] .session-alias')?.textContent?.trim(),
          pill: document.querySelector('#sessions-list [data-session-id="${localCliAuditId}"] .runtime-pill.is-cli')?.textContent?.trim(),
          step: document.querySelector('#sessions-list [data-session-id="${localCliAuditId}"] .session-cli-step')?.textContent?.trim(),
          totalSessions: document.querySelectorAll('#sessions-list .session-card').length,
        })`);
        assert.equal(importedCardCheck.alias, '架构走查CLI');
        assert.equal(importedCardCheck.pill, '💻 CLI');
        assert.ok(importedCardCheck.step.includes('已接入 SessionSync'));
        assert.equal(importedCardCheck.totalSessions, 5);

        // 4. Select cli_ready CLI worker (测试验证) as composer target -> verify green is-ready hint -> send -> auto-wake -> ✓ 已送达 -> CLI reply
        await globalSurface.selectValue('#composer-target', '测试验证');
        const cliHintState = await globalSurface.evalApp(`({
          hidden: document.getElementById('composer-delivery-hint')?.hidden,
          isReady: document.getElementById('composer-delivery-hint')?.classList.contains('is-ready'),
          isWarn: document.getElementById('composer-delivery-hint')?.classList.contains('is-warn'),
          text: document.getElementById('composer-delivery-hint-text')?.textContent?.trim() || '',
          copyBtnHidden: document.getElementById('btn-copy-watch-cmd')?.hidden,
        })`);
        assert.equal(cliHintState.hidden, false);
        assert.equal(cliHintState.isReady, true, 'cli_ready target must render green .is-ready composer hint');
        assert.equal(cliHintState.isWarn, false);
        assert.ok(cliHintState.text.includes('测试验证') && cliHintState.text.includes('自动拉起执行'));
        assert.equal(cliHintState.copyBtnHidden, true, '#btn-copy-watch-cmd must stay hidden for cli_ready target');

        await globalSurface.clearAndType('#composer-input', '请立即核查认证模块文件锁与测试覆盖率');
        await globalSurface.clickSelector('#composer-send');

        await globalSurface.waitFor(
          `(() => {
            const cards = Array.from(document.querySelectorAll('#timeline-list .msg-card'));
            const humanMsg = cards.find((c) => c.classList.contains('is-human') && c.textContent.includes('请立即核查认证模块文件锁与测试覆盖率'));
            const delivered = humanMsg?.querySelector('.badge-delivery.delivery-delivered')?.textContent?.trim() === '✓ 已送达';
            const cliReply = cards.some((c) => !c.classList.contains('is-human') && c.textContent.includes('测试验证') && c.textContent.includes('已通过零值守自动唤醒接收调度指令'));
            const readyAgain = document.querySelector('#sessions-list [data-session-id="${testVerifyCid}"] .status-badge.status-cli-ready')?.textContent?.trim() === '⚡ CLI 就绪';
            return Boolean(delivered && cliReply && readyAgain);
          })()`,
          { timeoutMs: 12000, message: 'Message to cli_ready worker must auto-wake, transition to ✓ 已送达, and render CLI response in timeline' }
        );

        // 5. Open #cli-console-modal (📺 控制台) -> verify cli_events log -> toggle perm/autoWake -> send instruction -> capture v3-cli-console.png
        await globalSurface.clickSelector(`#sessions-list [data-session-id="${testVerifyCid}"] .btn-cli-console`);
        await globalSurface.waitFor(
          `document.getElementById('cli-console-modal')?.hidden === false &&
           Array.from(document.querySelectorAll('#cli-console-log .cli-log-entry')).some((e) => e.textContent.includes('wake_init')) &&
           Array.from(document.querySelectorAll('#cli-console-log .cli-log-entry')).some((e) => e.textContent.includes('tool_done')) &&
           Array.from(document.querySelectorAll('#cli-console-log .cli-log-entry')).some((e) => e.textContent.includes('result'))`,
          { timeoutMs: 8000, message: '#cli-console-modal must render wake_init, tool_done, and result cli_events' }
        );

        // Toggle permissionMode to auto_all and verify SQLite
        await globalSurface.selectValue('#cli-console-perm', 'auto_all');
        await globalSurface.waitFor(
          `document.getElementById('cli-console-perm')?.value === 'auto_all' &&
           Array.from(document.querySelectorAll('#toast-container .toast')).some((t) => t.textContent.includes('已更新 CLI 控制台配置'))`,
          { message: 'Changing #cli-console-perm must update CLI permission mode' }
        );
        const dbPermCheck = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        try {
          const row = dbPermCheck.prepare('SELECT cli_permission_mode FROM sessions WHERE conversation_id = ?').get(testVerifyCid);
          assert.equal(row?.cli_permission_mode, 'auto_all');
        } finally {
          dbPermCheck.close();
        }

        // Toggle autoWake OFF then back ON
        await globalSurface.clickSelector('#btn-cli-console-autowake');
        await globalSurface.waitFor(
          `document.getElementById('btn-cli-console-autowake')?.textContent?.trim() === '⚪ 自动唤醒：关' &&
           document.getElementById('cli-console-status')?.textContent?.trim() === '已空闲'`,
          { message: 'Toggling autoWake OFF must show ⚪ 自动唤醒：关 and 已空闲' }
        );
        await globalSurface.clickSelector('#btn-cli-console-autowake');
        await globalSurface.waitFor(
          `document.getElementById('btn-cli-console-autowake')?.textContent?.trim() === '⚡ 自动唤醒：开' &&
           document.getElementById('cli-console-status')?.textContent?.trim() === '⚡ CLI 就绪'`,
          { message: 'Toggling autoWake ON must restore ⚡ 自动唤醒：开 and ⚡ CLI 就绪' }
        );

        // Send instruction from #cli-console-input -> verify auto-wake execution + log rendering -> capture v3-cli-console.png
        await globalSurface.clearAndType('#cli-console-input', '控制台指令：请补充一条并发边界自检结论');
        await globalSurface.clickSelector('#btn-cli-console-send');
        await globalSurface.waitFor(
          `(() => {
            const logText = document.getElementById('cli-console-log')?.textContent || '';
            const status = document.getElementById('cli-console-status')?.textContent?.trim() || '';
            return logText.includes('控制台指令：请补充一条并发边界自检结论') &&
              logText.includes('已响应控制台紧急指令') &&
              status === '⚡ CLI 就绪';
          })()`,
          { timeoutMs: 12000, message: 'Sending instruction from #cli-console-input must wake CLI, stream logs, and return to ⚡ CLI 就绪' }
        );
        await globalSurface.evalApp(`(() => {
          const logEl = document.getElementById('cli-console-log');
          if (logEl) logEl.scrollTop = logEl.scrollHeight;
        })()`);
        await globalSurface.captureScreenshot(consoleScreenshotPath);

        await globalSurface.clickSelector('#btn-close-cli-console-modal');
        await globalSurface.waitFor(
          `document.getElementById('cli-console-modal')?.hidden === true`,
          { message: 'Closing #cli-console-modal must hide modal cleanly' }
        );

        // Wait for console reply in main timeline, let 主控桌面 sync & publish summary so both 🖥 桌面 and 💻 CLI appear prominently, then capture docs/assets/global-v1.png
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-card')).some((c) => c.textContent.includes('已响应控制台紧急指令'))`,
          { timeoutMs: 8000, message: 'CLI response to console instruction must render in main timeline' }
        );
        await mcpClient.callTool('sync_read', {
          conversationId: sessDesktop,
          channel: wsChannel,
          limit: 20,
        });
        await mcpClient.callTool('sync_publish', {
          conversationId: sessDesktop,
          workspace: wsDir,
          channel: wsChannel,
          message: '主控桌面已汇总 CLI 核查与控制台自检结论，全链路协同就绪。',
          kind: 'msg',
          priority: 'normal',
        });
        await globalSurface.clickSelector('#btn-refresh');
        await globalSurface.waitFor(
          `Array.from(document.querySelectorAll('#timeline-list .msg-card')).some((c) => c.textContent.includes('主控桌面已汇总 CLI 核查'))`,
          { timeoutMs: 6000, message: 'Desktop summary message must render in main timeline' }
        );
        await globalSurface.selectValue('#composer-target', '测试验证');

        // Verify v3.1 Cyber-Glass Particle FX canvases + ✨ 特效 toggle & persistence
        const fxInit = await globalSurface.evalApp(`(() => {
          const app = document.getElementById('app');
          const bg = document.getElementById('fx-bg-canvas');
          const burst = document.getElementById('fx-burst-canvas');
          const btn = document.getElementById('btn-toggle-fx');
          return {
            hasBg: Boolean(bg) && bg.width > 0 && bg.height > 0,
            hasBurst: Boolean(burst) && burst.width > 0 && burst.height > 0,
            fxOn: Boolean(app) && !app.classList.contains('is-fx-off'),
            btnPressed: btn?.getAttribute('aria-pressed'),
          };
        })()`);
        assert.equal(fxInit.hasBg, true, 'fx-bg-canvas must be mounted and sized > 0');
        assert.equal(fxInit.hasBurst, true, 'fx-burst-canvas must be mounted and sized > 0');
        assert.equal(fxInit.fxOn, true, '#app must not have .is-fx-off initially');
        assert.equal(fxInit.btnPressed, 'true');

        await globalSurface.clickSelector('#btn-toggle-fx');
        await globalSurface.waitFor(
          `document.getElementById('app')?.classList.contains('is-fx-off') === true &&
           document.getElementById('btn-toggle-fx')?.getAttribute('aria-pressed') === 'false'`,
          { message: 'Clicking #btn-toggle-fx must add .is-fx-off and update aria-pressed' }
        );
        const fxOffSnap = await mcpClient.callTool('app_get_snapshot', {});
        assert.equal(fxOffSnap.structuredContent.uiPrefs?.fxEnabled, false, 'fxEnabled=false must persist via app_set_ui_pref');

        await globalSurface.clickSelector('#btn-toggle-fx');
        await globalSurface.waitFor(
          `document.getElementById('app')?.classList.contains('is-fx-off') === false &&
           document.getElementById('btn-toggle-fx')?.getAttribute('aria-pressed') === 'true' &&
           (document.getElementById('fx-bg-canvas')?.width || 0) > 0`,
          { message: 'Clicking #btn-toggle-fx again must re-enable particle canvases cleanly' }
        );

        await globalSurface.waitFor(
          `document.querySelectorAll('#toast-container .toast').length === 0`,
          { timeoutMs: 6000, message: 'Previous toasts should expire before v3 global showcase screenshot' }
        );
        await new Promise((r) => setTimeout(r, 360));
        await globalSurface.evalApp(`(() => {
          const sl = document.getElementById('sessions-list');
          if (sl) sl.scrollTop = 0;
          const ts = document.getElementById('timeline-scroll');
          if (ts) ts.scrollTop = ts.scrollHeight;
        })()`);
        assert.equal(
          await globalSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v3 Global View must have zero horizontal overflow at 1280x800'
        );
        globalSurface.assertZeroErrors('v3 global before screenshot');
        await globalSurface.captureScreenshot(globalScreenshotPath);
        syncScreenshotCopyToBrain(globalScreenshotPath, 'global-v1.png', V3_ARTIFACT_DIR);
      } finally {
        await globalSurface.close();
      }

      // =========================================================================
      // PART 2: Aux Pane (390x760) - Compact CLI+Desktop Chips, Detail Drawer, Hint, 0 Overflow -> aux-v1.png
      // =========================================================================
      const auxSurface = await browser.openHostSurface({
        url: `${hostServer.baseUrl}/host?mode=aux`,
        width: 390,
        height: 760,
      });

      try {
        auxSurface.assertZeroErrors('v3 aux initial load');

        await auxSurface.waitFor(
          `document.querySelectorAll('#sessions-list .session-card').length === 5`,
          { message: 'v3 Aux Pane must display all 5 CLI+Desktop session chips' }
        );
        await auxSurface.clickSelector(`.channel-tab[data-channel=${JSON.stringify(wsChannel)}]`);

        const auxInit = await auxSurface.evalApp(`({
          surfaceBadge: document.getElementById('surface-mode-badge')?.textContent?.trim(),
          cliChipCount: document.querySelectorAll('#sessions-list .session-card .runtime-pill.is-cli').length,
          desktopChipCount: document.querySelectorAll('#sessions-list .session-card .runtime-pill.is-desktop').length,
          overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 2,
        })`);
        assert.equal(auxInit.surfaceBadge, '侧栏协同');
        assert.equal(auxInit.cliChipCount, 4);
        assert.equal(auxInit.desktopChipCount, 1);
        assert.equal(auxInit.overflowOk, true, 'v3 Aux Pane initial load must have zero horizontal overflow at 390x760');

        // Click compact CLI chip -> inspect detail drawer -> clear filter
        await auxSurface.clickElement(
          `document.querySelector('#sessions-list [data-session-id="${testVerifyCid}"]')`,
          'v3 aux click CLI chip'
        );
        await auxSurface.waitFor(
          `document.getElementById('session-detail-drawer')?.hidden === false &&
           Boolean(document.querySelector('#session-detail-drawer .runtime-pill.is-cli')) &&
           Boolean(document.querySelector('#session-detail-drawer .btn-cli-console'))`,
          { message: 'Aux detail drawer must render CLI badges and 📺 控制台 button' }
        );
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v3 Aux detail drawer must have zero horizontal overflow at 390x760'
        );
        await auxSurface.clickSelector('#btn-clear-session-filter');

        await auxSurface.selectValue('#composer-target', '测试验证');
        assert.equal(
          await auxSurface.evalApp(`document.getElementById('composer-delivery-hint')?.classList.contains('is-ready')`),
          true
        );
        assert.equal(
          await auxSurface.evalApp(`document.getElementById('btn-copy-watch-cmd')?.hidden`),
          true
        );

        await auxSurface.evalApp(`(() => {
          const sl = document.getElementById('sessions-list');
          if (sl) sl.scrollLeft = 0;
          const ct = document.getElementById('channel-tabs');
          if (ct) ct.scrollLeft = 0;
          const qc = document.getElementById('composer-quick-chips');
          if (qc) qc.scrollLeft = 0;
          const ts = document.getElementById('timeline-scroll');
          if (ts) ts.scrollTop = ts.scrollHeight;
        })()`);

        await auxSurface.clickElement(
          `Array.from(
            Array.from(document.querySelectorAll('#timeline-list .msg-card'))
              .find((c) => c.textContent.includes('主控桌面已汇总 CLI 核查'))
              ?.querySelectorAll('.msg-actions button') || []
          ).find((b) => b.textContent.trim() === '挂为上下文')`,
          'v3 aux click 挂为上下文 for toast'
        );
        await auxSurface.waitFor(
          `document.querySelectorAll('#toast-container .toast').length > 0`,
          { message: 'Expected active toast in v3 Aux Pane' }
        );
        await new Promise((r) => setTimeout(r, 350));
        await auxSurface.assertToastsAboveComposer('v3 aux context toast');
        assert.equal(
          await auxSurface.evalApp('document.documentElement.scrollWidth <= window.innerWidth + 2'),
          true,
          'v3 Aux Pane final layout must have zero horizontal overflow at 390x760'
        );

        await auxSurface.captureScreenshot(auxScreenshotPath);
        syncScreenshotCopyToBrain(auxScreenshotPath, 'aux-v1.png', V3_ARTIFACT_DIR);
        auxSurface.assertZeroErrors('v3 aux end');
      } finally {
        await auxSurface.close();
      }
    } finally {
      if (browser) {
        await browser.close();
        browser = null;
      }
      if (hostServer) await hostServer.close();
      await mcpClient.close();
      if (browserUserDataDir) {
        await assertNoStrayBrowserProcesses(browserPid, browserUserDataDir);
      }
      await assertNoStrayCliWorkerProcesses(dataDir, mockAgyPath);
    }

    assert.equal(fs.existsSync(path.join(docsAssetsDir, 'global-v1.png')), true, 'docs/assets/global-v1.png must exist');
    assert.equal(fs.existsSync(path.join(docsAssetsDir, 'aux-v1.png')), true, 'docs/assets/aux-v1.png must exist');
    assert.equal(fs.existsSync(spawnScreenshotPath), true, 'v3-cli-spawn.png must exist');
    assert.equal(fs.existsSync(consoleScreenshotPath), true, 'v3-cli-console.png must exist');
  });
});


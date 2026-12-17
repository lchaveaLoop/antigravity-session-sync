#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const RUNTIME_FILES = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'README.md',
  'dist/dashboard.html',
  'scripts/mcp-server.mjs',
  'scripts/hook.mjs',
  'scripts/cli.mjs',
];

const RUNTIME_DIRS = [
  'rules',
  'skills',
  'lib',
];

const DEV_ONLY_PATHS = [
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

function parseArgs(argv) {
  let target = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'session-sync');
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--target' && argv[i + 1]) {
      target = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--target=')) {
      target = path.resolve(arg.slice('--target='.length));
    }
  }
  return { target, dryRun };
}

function collectDirFiles(relDir, out) {
  const absDir = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(absDir)) return;
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const relPath = path.posix.join(relDir.replace(/\\/g, '/'), entry.name);
    if (entry.isDirectory()) {
      collectDirFiles(relPath, out);
    } else if (entry.isFile()) {
      out.push(relPath);
    }
  }
}

function buildFileList() {
  const files = [];
  for (const rel of RUNTIME_FILES) {
    const abs = path.join(REPO_ROOT, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      files.push(rel);
    }
  }
  for (const dir of RUNTIME_DIRS) {
    collectDirFiles(dir, files);
  }
  return files;
}

function main() {
  const { target, dryRun } = parseArgs(process.argv.slice(2));
  const sameAsRepo = process.platform === 'win32'
    ? path.resolve(target).toLowerCase() === path.resolve(REPO_ROOT).toLowerCase()
    : path.resolve(target) === path.resolve(REPO_ROOT);
  if (sameAsRepo) {
    throw new Error(`Refusing to install over source repository: ${target}`);
  }
  const files = buildFileList();
  const prunedPaths = [];

  if (!dryRun) {
    fs.mkdirSync(target, { recursive: true });
    for (const rel of files) {
      const src = path.join(REPO_ROOT, rel);
      const dst = path.join(target, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    for (const devRel of DEV_ONLY_PATHS) {
      const devTarget = path.join(target, devRel);
      if (fs.existsSync(devTarget)) {
        fs.rmSync(devTarget, { recursive: true, force: true });
        prunedPaths.push(devRel);
      }
    }
  }

  console.log(JSON.stringify({
    ok: true,
    source: REPO_ROOT,
    target,
    dryRun,
    copiedCount: files.length,
    copiedFiles: files,
    prunedPaths,
    note: 'Never edits config.json or plugin_data/sync.db. Run RefreshMcpServers (serverName: session-sync_bus) if MCP server/lib files changed.',
  }, null, 2));
}

main();

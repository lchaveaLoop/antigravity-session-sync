#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const TEMPLATE_PATH = path.join(REPO_ROOT, 'ui', 'template.html');
const STYLES_PATH = path.join(REPO_ROOT, 'ui', 'styles.css');
const ENTRY_JS_PATH = path.join(REPO_ROOT, 'ui', 'app.js');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const OUT_HTML_PATH = path.join(DIST_DIR, 'dashboard.html');
const MAX_BUNDLE_BYTES = 512 * 1024;

async function main() {
  const templateHtml = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const rawCss = fs.readFileSync(STYLES_PATH, 'utf8');

  const cssResult = await transform(rawCss, {
    loader: 'css',
    minify: true,
  });

  const jsResult = await build({
    entryPoints: [ENTRY_JS_PATH],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    legalComments: 'none',
    write: false,
  });

  if (!jsResult.outputFiles || jsResult.outputFiles.length === 0) {
    throw new Error('esbuild produced no JavaScript output');
  }

  const inlineCss = cssResult.code.trim().replace(/<\/style/gi, '\\3c/style');
  const inlineJs = jsResult.outputFiles[0].text.trim().replace(/<\/script/gi, '<\\/script');

  if (!templateHtml.includes('<!-- __INLINE_STYLES__ -->')) {
    throw new Error('ui/template.html missing <!-- __INLINE_STYLES__ --> marker');
  }
  if (!templateHtml.includes('<!-- __INLINE_SCRIPT__ -->')) {
    throw new Error('ui/template.html missing <!-- __INLINE_SCRIPT__ --> marker');
  }

  const compactTemplate = templateHtml
    .replace(/^[ \t]+/gm, '')
    .replace(/\r?\n+/g, '\n')
    .trim();

  const finalHtml = compactTemplate
    .replace('<!-- __INLINE_STYLES__ -->', () => `<style>${inlineCss}</style>`)
    .replace('<!-- __INLINE_SCRIPT__ -->', () => `<script>${inlineJs}</script>`);

  if (/<script\b[^>]*\bsrc\s*=/i.test(finalHtml)) {
    throw new Error('Built HTML contains forbidden external <script src=...>');
  }
  if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*\bhref\s*=/i.test(finalHtml)) {
    throw new Error('Built HTML contains forbidden external <link rel="stylesheet" href=...>');
  }
  if (!finalHtml.includes('多会话同步控制台')) {
    throw new Error('Built HTML missing required Chinese title marker 多会话同步控制台');
  }

  const byteSize = Buffer.byteLength(finalHtml, 'utf8');
  if (byteSize >= MAX_BUNDLE_BYTES) {
    throw new Error(`Built HTML exceeds 512 KiB limit: ${byteSize} bytes`);
  }

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.writeFileSync(OUT_HTML_PATH, finalHtml, 'utf8');

  console.log(JSON.stringify({
    ok: true,
    output: OUT_HTML_PATH,
    bytes: byteSize,
    kib: Number((byteSize / 1024).toFixed(2)),
    jsBytes: Buffer.byteLength(inlineJs, 'utf8'),
    cssBytes: Buffer.byteLength(inlineCss, 'utf8'),
  }, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});


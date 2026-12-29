#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_DIR = path.join(REPO_ROOT, 'apps', 'console');
// The previous static graph weighed 427 KiB. Count each fetched asset once,
// including imports of modulepreloads, and keep Markdown off the empty path.
export const MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES = 352 * 1024;
const FIRST_SCREEN_ROOT_PREFIXES = ['ChatPane-', 'TopBar-', 'ref-resolvers-'];
const IS_WIN = process.platform === 'win32';
const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm';
function runNpm(args, cwd = REPO_ROOT) {
  const res = spawnSync(NPM_BIN, args, {
    cwd,
    env: process.env,
    stdio: 'inherit',
    shell: IS_WIN,
  });
  if (res.error) {
    throw res.error;
  }
  return res.status ?? 1;
}

function extractStaticImports(file, jsSource) {
  const { statements } = ts.createSourceFile(file, jsSource, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const deps = [];
  for (const node of statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const spec = node.moduleSpecifier?.text;
    if (!spec) continue;
    if (spec.startsWith('.')) deps.push(path.posix.join(path.posix.dirname(file), spec));
    else if (spec.startsWith('/assets/')) deps.push(spec.slice('/assets/'.length));
  }
  return deps;
}

export function verifyConsoleFirstScreenBuild(consoleDir = CONSOLE_DIR) {
  const distDir = path.join(consoleDir, 'dist');
  const indexHtmlPath = path.join(distDir, 'index.html');
  const assetsDir = path.join(distDir, 'assets');
  if (!fs.existsSync(indexHtmlPath) || !fs.existsSync(assetsDir)) {
    throw new Error(`build:console: expected built output at ${indexHtmlPath}`);
  }

  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const htmlPreloadedJs = new Set();
  const initialAssets = new Set();
  let entryFile;
  for (const match of indexHtml.matchAll(/<(script|link)\b[^>]*>/g)) {
    const tag = match[0];
    const assetMatch = /\b(?:src|href)=["'](?:\.?\/)?assets\/([^"']+\.(?:js|css))["']/.exec(tag);
    if (!assetMatch) continue;
    const asset = assetMatch[1];
    const isModulePreload = match[1] === 'link' && /\brel=["']modulepreload["']/.test(tag);
    const isStylesheet = match[1] === 'link' && /\brel=["']stylesheet["']/.test(tag);
    const isModuleScript = match[1] === 'script' && /\btype=["']module["']/.test(tag);
    if (!isModulePreload && !isStylesheet && !isModuleScript) continue;
    initialAssets.add(asset);
    if (isModuleScript && /^index-[^/]+\.js$/.test(asset)) entryFile = asset;
    if (isModulePreload && asset.endsWith('.js')) htmlPreloadedJs.add(asset);
  }

  if (!entryFile) throw new Error('build:console: missing index-*.js module script in dist/index.html');

  let initialPreloadBrotliBytes = 0, entryRawBytes = 0, entryBrotliBytes = 0;
  // Set iteration visits newly added imports and terminates even on cycles.
  for (const asset of initialAssets) {
    const assetPath = path.join(assetsDir, asset);
    if (!fs.existsSync(assetPath)) throw new Error(`build:console: initial asset is missing from dist/assets: ${asset}`);
    const source = fs.readFileSync(assetPath);
    const bytes = zlib.brotliCompressSync(source, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
    }).byteLength;
    initialPreloadBrotliBytes += bytes;
    if (asset === entryFile) {
      entryRawBytes = source.byteLength;
      entryBrotliBytes = bytes;
    }
    if (!asset.endsWith('.js')) continue;
    for (const dep of extractStaticImports(asset, source.toString('utf8'))) {
      if (asset === entryFile && /^(ChatPane|TopBar|markdown-vendor)-/.test(dep)) {
        throw new Error(`build:console: entry ${entryFile} must not statically import ${dep}`);
      }
      initialAssets.add(dep);
    }
  }
  if (initialPreloadBrotliBytes > MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES) {
    throw new Error(
      `build:console: recursive JS/CSS payload Brotli(q=4) ${initialPreloadBrotliBytes} B exceeds ${MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES} B budget`,
    );
  }

  const missingRoots = FIRST_SCREEN_ROOT_PREFIXES.filter(
    (prefix) => ![...htmlPreloadedJs].some((file) => file.startsWith(prefix)),
  );
  if (missingRoots.length > 0) {
    throw new Error(
      `build:console: dist/index.html is missing modulepreload for first-screen roots: ${missingRoots.join(', ')}`,
    );
  }

  const unexpectedPreloads = [...htmlPreloadedJs].filter(
    (file) => !FIRST_SCREEN_ROOT_PREFIXES.some((prefix) => file.startsWith(prefix)),
  );
  if (unexpectedPreloads.length > 0) {
    throw new Error(
      `build:console: dist/index.html must not modulepreload non-first-screen chunks: ${unexpectedPreloads.join(', ')}`,
    );
  }

  return {
    entryFile,
    entryRawBytes,
    entryBrotliBytes,
    initialPreloadBrotliBytes,
    initialPreloadAssets: [...initialAssets],
    preloadedJs: [...htmlPreloadedJs],
    firstScreenClosureJs: [...initialAssets].filter(file => file.endsWith('.js')),
  };
}

function isMainEntry(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return fileURLToPath(metaUrl) === path.resolve(process.argv[1]);
  }
}

if (isMainEntry(import.meta.url)) {
  const buildCode = runNpm(['run', 'build', '--workspace', '@leaf/console'], REPO_ROOT);
  if (buildCode !== 0) {
    process.exit(buildCode);
  }
  const summary = verifyConsoleFirstScreenBuild(CONSOLE_DIR);
  console.error(
    `build:console: verified ${summary.entryFile} (${summary.entryBrotliBytes} B br4), recursive JS/CSS payload (${summary.initialPreloadAssets.length} files) ${summary.initialPreloadBrotliBytes} B br4 <= ${MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES}, ${summary.preloadedJs.length} preloaded JS roots`,
  );
  process.exit(0);
}

#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import ts from 'typescript';
import { paneSources } from '../apps/console/scripts/first-screen.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_DIR = path.join(REPO_ROOT, 'apps', 'console');
// Same JS/CSS closure for local decode/parse volume and remote transfer at
// the gateway's default quality. Leave room for normal changes to the shell.
// The Vite graph guard separately rejects deferred subsystems at any size.
export const MAX_CONSOLE_INITIAL_LOAD_RAW_BYTES = 1024 * 1024;
export const MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES = 336 * 1024;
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
  const panes = new Map();
  const initialAssets = new Set();
  let entryFile;
  for (const match of indexHtml.matchAll(/<(script|link)\b[^>]*>/g)) {
    const tag = match[0];
    const asset = /\b(?:src|href)=["'](?:\.?\/)?assets\/([^"']+\.(?:js|css))["']/.exec(tag)?.[1];
    if (!asset) continue;
    if (match[1] === 'link' && /\brel=["']modulepreload["']/.test(tag)) {
      if (htmlPreloadedJs.has(asset)) throw new Error(`build:console: duplicate modulepreload for ${asset}`);
      htmlPreloadedJs.add(asset);
      const role = /\bdata-leaf-pane=["']([^"']+)["']/.exec(tag)?.[1];
      if (!role) continue;
      if (!Object.hasOwn(paneSources, role) || panes.has(role)) {
        throw new Error(`build:console: unexpected or duplicate pane ${role}`);
      }
      panes.set(role, asset);
    } else if (match[1] === 'script' && /\btype=["']module["']/.test(tag)) {
      if (entryFile) throw new Error('build:console: unexpected additional module entry');
      entryFile = asset;
      initialAssets.add(asset);
    } else if (match[1] === 'link' && /\brel=["']stylesheet["']/.test(tag)) {
      initialAssets.add(asset);
    }
  }
  if (!entryFile) throw new Error('build:console: missing module script in dist/index.html');
  for (const role of Object.keys(paneSources)) {
    if (!panes.has(role)) throw new Error(`build:console: missing modulepreload for ${role}`);
  }

  // Derive the closure independently from emitted imports, not preload tags.
  // Visit the entry first so even indirect static edges to a route fail.
  const dependencies = new Map();
  const sizes = [];
  const visit = (root) => {
    const queue = new Set([root]);
    for (const file of queue) {
      initialAssets.add(file);
      if (dependencies.has(file)) continue;
      const assetPath = path.join(assetsDir, file);
      if (!fs.existsSync(assetPath)) throw new Error(`build:console: missing initial asset ${file}`);
      const source = fs.readFileSync(assetPath);
      const brotli = zlib.brotliCompressSync(source, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
      }).byteLength;
      sizes.push({ file, raw: source.byteLength, brotli });
      const deps = file.endsWith('.js') ? extractStaticImports(file, source.toString('utf8')) : [];
      dependencies.set(file, deps);
      for (const dep of deps) queue.add(dep);
    }
  };
  for (const file of initialAssets) visit(file);
  for (const file of panes.values()) {
    if (initialAssets.has(file)) throw new Error(`build:console: entry must not statically import ${file}`);
  }
  for (const file of panes.values()) visit(file);

  const firstScreenClosureJs = [...initialAssets].filter(file => file.endsWith('.js'));
  for (const file of firstScreenClosureJs) {
    if (file !== entryFile && !htmlPreloadedJs.has(file)) throw new Error(`build:console: missing modulepreload for ${file}`);
  }
  for (const file of htmlPreloadedJs) {
    if (file === entryFile || !initialAssets.has(file)) throw new Error(`build:console: unexpected modulepreload for ${file}`);
  }
  const initialPreloadRawBytes = sizes.reduce((sum, asset) => sum + asset.raw, 0);
  const initialPreloadBrotliBytes = sizes.reduce((sum, asset) => sum + asset.brotli, 0);
  if (initialPreloadRawBytes > MAX_CONSOLE_INITIAL_LOAD_RAW_BYTES ||
      initialPreloadBrotliBytes > MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES) {
    const largest = sizes.sort((a, b) => b.brotli - a.brotli).slice(0, 8).map(a => `${a.file} ${a.raw}/${a.brotli} B`);
    throw new Error(
      `build:console: recursive JS/CSS payload exceeds budget. Raw ${initialPreloadRawBytes}/${MAX_CONSOLE_INITIAL_LOAD_RAW_BYTES} B, ` +
      `Brotli(q=4) ${initialPreloadBrotliBytes}/${MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES} B. Largest raw/br4: ${largest.join(', ')}`,
    );
  }
  const { raw: entryRawBytes, brotli: entryBrotliBytes } = sizes.find(asset => asset.file === entryFile);
  return {
    entryFile,
    entryRawBytes,
    entryBrotliBytes,
    initialPreloadRawBytes,
    initialPreloadBrotliBytes,
    initialPreloadAssets: [...initialAssets],
    preloadedJs: [...htmlPreloadedJs],
    firstScreenClosureJs,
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
    `build:console: verified ${summary.entryFile} (${summary.entryBrotliBytes} B br4), recursive JS/CSS payload (${summary.initialPreloadAssets.length} files) ${summary.initialPreloadRawBytes}/${MAX_CONSOLE_INITIAL_LOAD_RAW_BYTES} B raw, ${summary.initialPreloadBrotliBytes}/${MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES} B br4, ${summary.preloadedJs.length} JS preloads`,
  );
  process.exit(0);
}

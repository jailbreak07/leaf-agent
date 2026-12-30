#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { enableCliCompileCache, isDistTreeFresh, reexecWithSourceConditionIfNeeded, runCtx } from './cli-runtime.mjs';

const MIN_NODE_MAJOR = 24;
const MIN_NODE_MINOR = 15;
const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;
const rawArgs = process.argv.slice(2);

function fatal(message) {
  if (rawArgs.includes('--json')) {
    process.stderr.write(`${JSON.stringify({ event: 'cli.fatal', ts: Date.now(), error: message })}\n`);
  } else {
    process.stderr.write(`leaf: ${message}\n`);
  }
  process.exit(1);
}

const [majorRaw, minorRaw] = process.versions.node.split('.');
const major = Number.parseInt(majorRaw ?? '0', 10);
const minor = Number.parseInt(minorRaw ?? '0', 10);
if (
  !Number.isFinite(major) ||
  !Number.isFinite(minor) ||
  major < MIN_NODE_MAJOR ||
  (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)
) {
  fatal(
    `Node.js >= ${MIN_NODE_VERSION} is required (current: v${process.versions.node}).\n` +
      `Install Node.js >= ${MIN_NODE_VERSION} from https://nodejs.org/ or via nvm/fnm/volta.`,
  );
}

enableCliCompileCache();
const pkgRoot = path.resolve(import.meta.dirname, import.meta.dirname.endsWith(path.join('packages', 'cli', 'bin')) ? '../../..' : '..');
const insideNodeModules = pkgRoot.split(path.sep).includes('node_modules');
const distEntry = path.join(pkgRoot, 'packages', 'cli', 'dist', 'leaf.js');
const srcEntry = path.join(pkgRoot, 'packages', 'cli', 'src', 'leaf.ts');
const hasDistEntry = fs.existsSync(distEntry);
const forceSrc = ['1', 'true'].includes(process.env.LEAF_CTX_USE_SRC) && fs.existsSync(srcEntry);
const useDistEntry = !forceSrc && hasDistEntry &&
  (!fs.existsSync(srcEntry) || insideNodeModules || isDistTreeFresh(pkgRoot));
const entry = useDistEntry ? distEntry : srcEntry;

// `npx leaf-agent` accepts startup flags without spelling out `up`.
const invokedName = path
  .basename(process.argv[1] ?? '', path.extname(process.argv[1] ?? ''))
  .toLowerCase();
if (!process.env.LEAF_RUNTIME_ROOT?.trim()) {
  process.env.LEAF_RUNTIME_ROOT = pkgRoot;
}
try {
  if (rawArgs[0] === 'ctx' || (rawArgs[0] === '--json' && rawArgs[1] === 'ctx')) {
    const args = rawArgs.slice(rawArgs[0] === 'ctx' ? 1 : 2);
    if (rawArgs[0] === '--json') {
      const end = args.indexOf('--');
      args.splice(end < 0 ? args.length : end, 0, '--json');
    }
    process.exit(await runCtx(pkgRoot, args, { applyFetchProxy: true }));
  }
  if (!fs.existsSync(entry)) fatal(`entrypoint not found at ${entry}`);
  const reexecCode = await reexecWithSourceConditionIfNeeded(entry);
  if (reexecCode !== null) process.exit(reexecCode);
  const { runCli, shouldDefaultToUp } = await import(pathToFileURL(entry).href);
  const implicitUp = invokedName === 'leaf-agent' && shouldDefaultToUp(rawArgs);
  const code = await runCli(implicitUp ? ['up', ...rawArgs] : rawArgs);
  process.exit(code);
} catch (err) {
  fatal(err instanceof Error ? err.message : String(err));
}

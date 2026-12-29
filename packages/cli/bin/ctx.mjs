#!/usr/bin/env node
import path from 'node:path';

import { enableCliCompileCache, runCtx } from './cli-runtime.mjs';

const MIN_NODE_MAJOR = 24;
const MIN_NODE_MINOR = 15;
const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;
const [majorRaw, minorRaw] = process.versions.node.split('.');
const major = Number.parseInt(majorRaw ?? '0', 10);
const minor = Number.parseInt(minorRaw ?? '0', 10);
if (
  !Number.isFinite(major) ||
  !Number.isFinite(minor) ||
  major < MIN_NODE_MAJOR ||
  (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)
) {
  process.stderr.write(
    `ctx: Node.js >= ${MIN_NODE_VERSION} is required (current: v${process.versions.node}).\n` +
      `Install Node.js >= ${MIN_NODE_VERSION} from https://nodejs.org/ or via nvm/fnm/volta.\n`,
  );
  process.exit(1);
}

enableCliCompileCache();
const root = path.resolve(import.meta.dirname, import.meta.dirname.endsWith(path.join('packages', 'cli', 'bin')) ? '../../..' : '..');
process.exitCode = await runCtx(root, process.argv.slice(2));

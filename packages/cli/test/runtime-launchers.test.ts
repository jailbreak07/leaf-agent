import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';

const execFile = promisify(execFileCallback);
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

describe('packaged CLI runtime launchers', () => {
  it('uses runtime/node/bin/node before PATH for POSIX leaf and ctx launchers', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-runtime-launcher-'));
    try {
      const runtimeBin = path.join(root, 'runtime', 'bin');
      const bundledNode = path.join(root, 'runtime', 'node', 'bin', 'node');
      await fsp.mkdir(path.dirname(bundledNode), { recursive: true });
      await fsp.mkdir(runtimeBin, { recursive: true });
      await fsp.mkdir(path.join(root, 'runtime', 'packages', 'cli', 'dist', 'ctx-bundle'), { recursive: true });
      await fsp.copyFile(path.join(REPO_ROOT, 'packages/cli/bin/leaf'), path.join(runtimeBin, 'leaf'));
      await fsp.copyFile(path.join(REPO_ROOT, 'packages/cli/bin/ctx'), path.join(runtimeBin, 'ctx'));
      await fsp.writeFile(path.join(runtimeBin, 'leaf.mjs'), 'export {};\n');
      await fsp.writeFile(path.join(runtimeBin, 'ctx.mjs'), 'export {};\n');
      await fsp.writeFile(path.join(root, 'runtime', 'packages', 'cli', 'dist', 'ctx-bundle', 'index.js'), 'export {};\n');
      await fsp.writeFile(
        bundledNode,
        '#!/bin/sh\nprintf "bundled-node=%s\\n" "$1"\n',
        { mode: 0o755 },
      );
      await fsp.chmod(path.join(runtimeBin, 'leaf'), 0o755);
      await fsp.chmod(path.join(runtimeBin, 'ctx'), 0o755);

      for (const launcher of ['leaf', 'ctx']) {
        const { stdout } = await execFile(path.join(runtimeBin, launcher), ['--version'], {
          env: { HOME: root, PATH: '/usr/bin:/bin' },
        });
        assert.match(stdout, /bundled-node=.*\.(?:mjs|js)/);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

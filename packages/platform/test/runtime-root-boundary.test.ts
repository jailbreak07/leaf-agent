import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveDesktopRuntimeRoot, resolveLeafRuntimeRoot } from '../src/index.ts';
import { isRuntimeRootWalkBoundary } from '../src/paths.ts';
import { useTempDirs } from './helpers/tmp.ts';

function seedStrayRuntimeFiles(dir: string): void {
  fs.mkdirSync(path.join(dir, 'packages', 'stray'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'skills', 'issue'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"stray-tmp-pkg"}\n');
  fs.writeFileSync(path.join(dir, 'skills', 'issue', 'SKILL.md'), '# stray\n');
}

function withProcessTmpEnv<T>(tmpRoot: string, fn: () => T): T {
  const keys = ['TMPDIR', 'TMP', 'TEMP'] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    process.env[key] = tmpRoot;
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

describe('resolveLeafRuntimeRoot upward-walk temporary & filesystem root boundaries', () => {
  const { makeTempDir } = useTempDirs('leaf-rtroot-bound-');

  it('refuses poisoned os.tmpdir() containing stray package.json, skills/, and packages/, while preserving sub-tempdir runtimes and explicit LEAF_RUNTIME_ROOT', () => {
    const outer = makeTempDir();
    const fakeSysTmp = path.join(outer, 'fakeSysTmp');
    seedStrayRuntimeFiles(fakeSysTmp);

    // 1. Isolated sub-tempdir synthetic module falls back cleanly to fallbackRelativeUp
    const isolatedModule = path.join(fakeSysTmp, 'leaf-sub-work', 'isolated', 'a', 'b', 'c.js');
    const isolatedUrl = pathToFileURL(isolatedModule).href;
    const expectedIsolatedFallback = path.join(fakeSysTmp, 'leaf-sub-work', 'isolated');

    // 2. Incomplete desktop sidecar bundle under sub-tempdir falls back to Contents instead of fakeSysTmp
    const contents = path.join(fakeSysTmp, 'leaf-sub-app', 'Leaf Agent.app', 'Contents');
    const resources = path.join(contents, 'Resources', 'resources');
    const runtime = path.join(resources, 'runtime');
    const sidecarChunk = path.join(resources, 'sidecar', 'chunk-runner.mjs');
    const sidecarUrl = pathToFileURL(sidecarChunk).href;
    fs.mkdirSync(path.join(runtime, 'packages', 'runner', 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(runtime, 'skills', 'issue'), { recursive: true });

    // 3. Valid staged runtime inside a sub-tempdir still matches before reaching fakeSysTmp
    const stagedRt = path.join(fakeSysTmp, 'leaf-sub-staged', 'rt');
    const stagedChunk = path.join(stagedRt, 'packages', 'cli', 'dist', '_chunks', 'chunk.js');
    fs.mkdirSync(path.dirname(stagedChunk), { recursive: true });
    fs.writeFileSync(path.join(stagedRt, 'package.json'), '{"name":"leaf-staged"}\n');
    fs.writeFileSync(stagedChunk, 'export {};\n');
    const stagedUrl = pathToFileURL(stagedChunk).href;

    // 4. Stray sidecar/ + runtime/ directly inside fakeSysTmp is not hijacked as a desktop bundle
    const strayDirectSidecar = path.join(fakeSysTmp, 'sidecar', 'entry.mjs');
    seedStrayRuntimeFiles(path.join(fakeSysTmp, 'runtime'));
    const strayDirectSidecarUrl = pathToFileURL(strayDirectSidecar).href;

    withProcessTmpEnv(fakeSysTmp, () => {
      assert.equal(os.tmpdir(), fakeSysTmp);
      assert.equal(resolveLeafRuntimeRoot(isolatedUrl, '../..', {}), expectedIsolatedFallback);
      assert.equal(resolveLeafRuntimeRoot(sidecarUrl, '../../..', {}), contents);
      assert.equal(resolveLeafRuntimeRoot(stagedUrl, '../../..', {}), stagedRt);
      assert.equal(
        resolveLeafRuntimeRoot(strayDirectSidecarUrl, './fallback', {}),
        path.join(fakeSysTmp, 'sidecar', 'fallback'),
      );

      // Once sibling runtime inside the sub-tempdir .app has package.json, sidecar resolves to it
      fs.writeFileSync(
        path.join(runtime, 'package.json'),
        '{"name":"leaf-agent-desktop-runtime"}\n',
      );
      assert.equal(resolveLeafRuntimeRoot(sidecarUrl, '../../..', {}), runtime);

      // Explicit LEAF_RUNTIME_ROOT pointing to fakeSysTmp is honored unconditionally
      assert.equal(
        resolveLeafRuntimeRoot(isolatedUrl, '../..', { LEAF_RUNTIME_ROOT: fakeSysTmp }),
        path.resolve(fakeSysTmp),
      );
    });

    // Passing TMPDIR via custom env object (even without process.env mutation) also enforces the boundary
    assert.equal(
      resolveLeafRuntimeRoot(isolatedUrl, '../..', { TMPDIR: fakeSysTmp }),
      expectedIsolatedFallback,
    );
  });

  it('stops at both symlinked os.tmpdir() and its realpath target (macOS /tmp -> /private/tmp parity)', (t) => {
    const outer = makeTempDir();
    const realSysTmp = path.join(outer, 'private-tmp');
    const linkSysTmp = path.join(outer, 'tmp-symlink');
    seedStrayRuntimeFiles(realSysTmp);

    try {
      fs.symlinkSync(
        realSysTmp,
        linkSysTmp,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        t.skip('Symlink creation not permitted in this Windows environment');
        return;
      }
      throw err;
    }

    const viaSymlinkFile = path.join(linkSysTmp, 'sub', 'a', 'b', 'c.js');
    const viaRealpathFile = path.join(realSysTmp, 'sub', 'a', 'b', 'c.js');

    withProcessTmpEnv(linkSysTmp, () => {
      assert.equal(
        resolveLeafRuntimeRoot(pathToFileURL(viaSymlinkFile).href, '../..', {}),
        path.join(linkSysTmp, 'sub'),
      );
      assert.equal(
        resolveLeafRuntimeRoot(pathToFileURL(viaRealpathFile).href, '../..', {}),
        path.join(realSysTmp, 'sub'),
      );
    });

    withProcessTmpEnv(realSysTmp, () => {
      assert.equal(
        resolveLeafRuntimeRoot(pathToFileURL(viaSymlinkFile).href, '../..', {}),
        path.join(linkSysTmp, 'sub'),
      );
    });
  });

  it('enforces boundary in a fresh child Node process started with TMPDIR pointing to poisoned fakeSysTmp', () => {
    const outer = makeTempDir();
    const fakeSysTmp = path.join(outer, 'childSysTmp');
    const isoLeafDir = path.join(outer, 'leaf-iso');
    fs.mkdirSync(isoLeafDir, { recursive: true });
    seedStrayRuntimeFiles(fakeSysTmp);

    const platformIndexUrl = pathToFileURL(
      path.resolve(import.meta.dirname, '../src/index.ts'),
    ).href;
    const childModuleFile = path.join(fakeSysTmp, 'work', 'nested', 'x', 'y', 'z.js');
    const childModuleUrl = pathToFileURL(childModuleFile).href;
    const expectedFallback = path.join(fakeSysTmp, 'work', 'nested');

    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: isoLeafDir,
      USERPROFILE: isoLeafDir,
      TMPDIR: fakeSysTmp,
      TMP: fakeSysTmp,
      TEMP: fakeSysTmp,
      LEAF_STATE_DB: path.join(isoLeafDir, 'state.db'),
      LEAF_DATA_DIR: path.join(isoLeafDir, 'data'),
      LEAF_TRACES_DIR: path.join(isoLeafDir, 'traces'),
      LEAF_KERNEL_SOCK: path.join(isoLeafDir, 'k.sock'),
      LEAF_KERNEL_SOCKET: path.join(isoLeafDir, 'k.sock'),
    };
    if (process.env.SystemRoot) childEnv.SystemRoot = process.env.SystemRoot;

    const script = `
      import os from 'node:os';
      import { resolveLeafRuntimeRoot } from ${JSON.stringify(platformIndexUrl)};
      const walked = resolveLeafRuntimeRoot(${JSON.stringify(childModuleUrl)}, '../..', {});
      const explicit = resolveLeafRuntimeRoot(${JSON.stringify(childModuleUrl)}, '../..', {
        LEAF_RUNTIME_ROOT: ${JSON.stringify(fakeSysTmp)},
      });
      console.log(JSON.stringify({ tmpdir: os.tmpdir(), walked, explicit }));
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: childEnv,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim()) as {
      tmpdir: string;
      walked: string;
      explicit: string;
    };
    assert.equal(path.resolve(parsed.tmpdir), path.resolve(fakeSysTmp));
    assert.equal(parsed.walked, expectedFallback);
    assert.equal(parsed.explicit, path.resolve(fakeSysTmp));
  });

  it('recognizes fixed POSIX temp roots, cross-platform filesystem roots, and ignores relative TMPDIR', () => {
    for (const rootCandidate of [
      '/',
      '/tmp',
      '/tmp/',
      '/private/tmp',
      '/var/tmp',
      '/private/var/tmp',
      'C:\\',
      'c:/',
      '\\\\?\\C:\\',
      '\\\\.\\D:\\',
      '//?/E:/',
      '\\\\server\\share\\',
      os.tmpdir(),
    ]) {
      assert.equal(
        isRuntimeRootWalkBoundary(rootCandidate, {}),
        true,
        `expected boundary=true for ${rootCandidate}`,
      );
    }

    for (const nonBoundary of [
      path.join(os.tmpdir(), 'leaf-sub-123'),
      '/tmp/leaf-sub-123',
      '/var/tmp/leaf-sub-123',
      'C:\\Users\\dev\\leaf-agent',
    ]) {
      assert.equal(
        isRuntimeRootWalkBoundary(nonBoundary, {}),
        false,
        `expected boundary=false for ${nonBoundary}`,
      );
    }

    // A bogus relative TMPDIR="." must not turn process.cwd() into a walk boundary
    assert.equal(isRuntimeRootWalkBoundary(process.cwd(), { TMPDIR: '.' }), false);
  });

  it('resolveDesktopRuntimeRoot returns null when package.json is hidden or non-desktop and returns root for desktop bundles', () => {
    const outer = makeTempDir();
    const bwrapBundleChunk = path.join(outer, 'packages', 'cli', 'dist', 'ctx-bundle', 'chunks', 'chunk.js');
    fs.mkdirSync(path.dirname(bwrapBundleChunk), { recursive: true });
    fs.writeFileSync(bwrapBundleChunk, 'export {};\n');
    // Strict bwrap mounts only bin/ and dist/ctx-bundle/ without package.json: must return null instead of throwing ENOENT.
    assert.equal(resolveDesktopRuntimeRoot(pathToFileURL(bwrapBundleChunk).href), null);

    fs.writeFileSync(path.join(outer, 'package.json'), '{"name":"leaf-agent"}\n');
    assert.equal(resolveDesktopRuntimeRoot(pathToFileURL(bwrapBundleChunk).href), null);

    fs.writeFileSync(path.join(outer, 'package.json'), '{"name":"leaf-agent-desktop-runtime"}\n');
    assert.equal(resolveDesktopRuntimeRoot(pathToFileURL(bwrapBundleChunk).href), outer);
  });
});

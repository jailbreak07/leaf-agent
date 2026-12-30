import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { stageRuntimeNodeModules } from '../../../apps/desktop/scripts/stage-local-runtime.mjs';
import {
  buildCtxBundle,
  computeCtxBundleSourceFingerprint,
  ensureGroupWritableSubdirs,
} from '../../../scripts/build-dist.mjs';
import { startGateway } from '../../gateway/src/index.ts';
import { startKernel } from '../../kernel/src/index.ts';
import { hashCtxInputs, isDistTreeFresh } from '../bin/cli-runtime.mjs';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_CTX = path.join(REPO_ROOT, 'packages/cli/bin', 'ctx');
const BIN_CTX_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'ctx.mjs');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const CLI_RUNTIME_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'cli-runtime.mjs');

// Build from this checkout's sources without reading or replacing a shared, possibly stale dist.
function buildIsolatedDist(root: string): void {
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts/build-dist.mjs'), path.join(root, 'scripts/build-dist.mjs'));
  for (const dir of ['bin', 'node_modules', 'apps/console/node_modules']) {
    const source = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(source)) continue;
    const dest = path.join(root, dir);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(source, dest, 'dir');
  }
  for (const pkg of fs.readdirSync(path.join(REPO_ROOT, 'packages'))) {
    const source = path.join(REPO_ROOT, 'packages', pkg);
    if (!fs.existsSync(path.join(source, 'src'))) continue;
    const dest = path.join(root, 'packages', pkg);
    fs.mkdirSync(dest, { recursive: true });
    fs.symlinkSync(path.join(source, 'src'), path.join(dest, 'src'), 'dir');
    if (fs.existsSync(path.join(source, 'bin'))) {
      fs.symlinkSync(path.join(source, 'bin'), path.join(dest, 'bin'), 'dir');
    }
    fs.copyFileSync(path.join(source, 'package.json'), path.join(dest, 'package.json'));
  }
  const res = spawnSync(process.execPath, ['scripts/build-dist.mjs'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(res.status, 0, res.error?.message ?? res.stderr);
}

function collectSubdirs(rootDir: string): string[] {
  const dirs: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    dirs.push(cur);
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        stack.push(path.join(cur, entry.name));
      }
    }
  }
  return dirs;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function createFakeWorktreeRepo(tmpRoot: string): {
  worktreeRoot: string;
  bundleDir: string;
  bundleIndex: string;
  srcIndex: string;
  srcHelper: string;
  ctxInputs: string[];
  ctxInputsSha256: string;
} {
  const worktreeRoot = path.join(tmpRoot, 'wt');
  const gitCommonDir = path.join(tmpRoot, 'common-git');
  const gitWorktreeDir = path.join(gitCommonDir, 'worktrees', 'wt');
  const binDir = path.join(worktreeRoot, 'packages/cli/bin');
  const srcCtxDir = path.join(worktreeRoot, 'packages', 'cli', 'src', 'ctx');
  const bundleDir = path.join(worktreeRoot, 'packages', 'cli', 'dist', 'ctx-bundle');

  fs.mkdirSync(gitWorktreeDir, { recursive: true });
  fs.mkdirSync(path.join(gitCommonDir, 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(srcCtxDir, { recursive: true });
  fs.mkdirSync(bundleDir, { recursive: true });

  // Linked git worktree uses a `.git` file pointing to worktree gitdir.
  fs.writeFileSync(path.join(worktreeRoot, '.git'), `gitdir: ${gitWorktreeDir}\n`, 'utf8');
  fs.writeFileSync(path.join(gitWorktreeDir, 'HEAD'), 'ref: refs/heads/worktree-branch\n', 'utf8');
  fs.writeFileSync(path.join(gitWorktreeDir, 'commondir'), '../..\n', 'utf8');
  fs.writeFileSync(
    path.join(gitCommonDir, 'refs', 'heads', 'worktree-branch'),
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',
    'utf8',
  );

  const cliPkgJson = path.join(worktreeRoot, 'packages', 'cli', 'package.json');
  fs.writeFileSync(cliPkgJson, JSON.stringify({ type: 'module' }), 'utf8');

  fs.copyFileSync(BIN_CTX, path.join(binDir, 'ctx'));
  fs.chmodSync(path.join(binDir, 'ctx'), 0o755);
  for (const file of ['ctx.mjs', 'leaf.mjs', 'cli-runtime.mjs']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'packages/cli/bin', file), path.join(binDir, file));
  }

  const srcIndex = path.join(srcCtxDir, 'index.ts');
  const srcHelper = path.join(srcCtxDir, 'helper.ts');
  const bundleIndex = path.join(bundleDir, 'index.js');

  fs.writeFileSync(
    srcIndex,
    `export async function runCtxCli() {
  process.stdout.write('SOURCE_TS_FALLBACK\\n');
  return 0;
}
`,
    'utf8',
  );
  fs.writeFileSync(srcHelper, 'export const version = 1;\n', 'utf8');
  fs.writeFileSync(
    bundleIndex,
    `export async function runCtxCli() {
  process.stdout.write('PREBUILT_BUNDLE_HIT\\n');
  return 0;
}
`,
    'utf8',
  );

  const ctxInputs = [
    'packages/cli/package.json',
    'packages/cli/src/ctx/helper.ts',
    'packages/cli/src/ctx/index.ts',
  ];
  const fp = computeCtxBundleSourceFingerprint(worktreeRoot);
  const ctxInputsSha256 = hashCtxInputs(worktreeRoot, ctxInputs);

  // Write `.meta.json` with a deliberately mismatched `ctxStatsSha256` (simulating a linked
  // git worktree whose checkout timestamps differ from the main checkout where dist was built),
  // while `ctxInputsSha256` matches the file contents.
  fs.writeFileSync(
    path.join(bundleDir, '.meta.json'),
    `${JSON.stringify({
      ...fp,
      ctxInputs,
      ctxStatsSha256: '0'.repeat(64),
      ctxInputsSha256,
      bundleMtimeMs: Date.now() - 10_000,
    })}\n`,
    'utf8',
  );

  return {
    worktreeRoot,
    bundleDir,
    bundleIndex,
    srcIndex,
    srcHelper,
    ctxInputs,
    ctxInputsSha256,
  };
}

describe('CLI host compat, dist ACL mask, and entry import hygiene contracts', () => {
  const tmp = createTempDirTracker('leaf-cli-host-compat-');
  afterEach(() => tmp.cleanup());

  // ── Gateway auto-discovery for legacy LEAF_FEISHU_* env vars ──

  it('discovers Feishu from the supplied env by default and respects explicit autoDiscoverPlugins', async () => {
    const dir = tmp.makeDir('leaf-gw-autodiscover-');
    const kernelEnv = cleanCtxTestEnv({ LEAF_DATA_DIR: dir });
    const kernel = await startKernel(
      {
        stateDbPath: path.join(dir, 'state.db'),
        tracesDir: path.join(dir, 'traces'),
        socketPath: path.join(dir, 'kernel.sock'),
        groupCommitMs: 2,
        idleSweepIntervalMs: 0,
      },
      kernelEnv,
    );

    try {
      const uploadsDir = path.join(dir, 'uploads');
      const workRoot = path.join(dir, 'work-root');
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.mkdirSync(workRoot, { recursive: true });

      const legacyEnv: NodeJS.ProcessEnv = cleanCtxTestEnv({
        NODE_TEST_CONTEXT: 'child-v8',
        LEAF_DATA_DIR: dir,
        LEAF_FEISHU_APP_ID: 'cli_host01_prod',
        LEAF_FEISHU_APP_SECRET: 'sec_host01_prod',
        LEAF_FEISHU_VERIFICATION_TOKEN: 'tok_host01_verify',
        LEAF_FEISHU_INBOUND_MODE: 'webhook',
        LEAF_CONSOLE_URL: 'https://console.host01.example',
      });
      delete legacyEnv.LEAF_PLUGINS_CONFIG;
      delete legacyEnv.LEAF_FEISHU_UPLOAD_ROOTS;

      const options = {
        host: '127.0.0.1',
        port: 0,
        stateDbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        uploadsDir,
        workFileRoots: [workRoot],
        requireAuth: false,
        env: legacyEnv,
        outbound: { pollMs: 60_000 },
      };
      const disabled = await startGateway({ ...options, autoDiscoverPlugins: false });
      try {
        assert.equal(disabled.adapters.get('feishu'), undefined);
      } finally {
        await disabled.close();
      }

      const byDefault = await startGateway(options);
      try {
        assert.ok(byDefault.adapters.get('feishu'), 'NODE_TEST_CONTEXT must not suppress plugin discovery');
      } finally {
        await byDefault.close();
      }

      const gw = await startGateway({ ...options, autoDiscoverPlugins: true });
      try {
        const baseUrl = gw.address().url;
        const feishuAdapter = gw.adapters.get('feishu') as unknown as {
          config: { uploadRoots: string[]; consoleBaseUrl: string | null };
        };
        assert.ok(feishuAdapter, 'Feishu adapter must be auto-discovered by GatewayServer');
        assert.ok(
          feishuAdapter.config.uploadRoots.includes(path.resolve(uploadsDir)),
          'Auto-discovered Feishu adapter must preserve uploadsDir in uploadRoots',
        );
        assert.ok(
          feishuAdapter.config.uploadRoots.includes(path.resolve(workRoot)),
          'Auto-discovered Feishu adapter must preserve workFileRoots in uploadRoots',
        );
        assert.equal(feishuAdapter.config.consoleBaseUrl, 'https://console.host01.example');

        const health = (await (await fetch(`${baseUrl}/healthz`)).json()) as {
          channels: Record<string, { status: string }>;
        };
        assert.equal(health.channels.feishu?.status, 'ready');

        const webhookRes = await fetch(`${baseUrl}/api/webhooks/feishu`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'url_verification', token: 'tok_host01_verify', challenge: 'host01-ok' }),
        });
        assert.equal(webhookRes.status, 200);
        assert.deepEqual(await webhookRes.json(), { challenge: 'host01-ok' });
      } finally {
        await gw.close();
      }
    } finally {
      await kernel.stop();
    }
  });

  it('defers to declarative LEAF_PLUGINS_CONFIG or leaf.plugins.json over auto-discovery', async () => {
    const dir = tmp.makeDir('leaf-gw-autodiscover-decl-');
    const kernelEnv = cleanCtxTestEnv({ LEAF_DATA_DIR: dir });
    const kernel = await startKernel(
      {
        stateDbPath: path.join(dir, 'state.db'),
        tracesDir: path.join(dir, 'traces'),
        socketPath: path.join(dir, 'kernel.sock'),
        groupCommitMs: 2,
        idleSweepIntervalMs: 0,
      },
      kernelEnv,
    );

    try {
      const baseEnv: NodeJS.ProcessEnv = cleanCtxTestEnv({
        LEAF_DATA_DIR: dir,
        LEAF_FEISHU_APP_ID: 'cli_host01',
        LEAF_FEISHU_APP_SECRET: 'sec_host01',
        LEAF_FEISHU_INBOUND_MODE: 'webhook',
      });

      const gwByEnv = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        requireAuth: false,
        autoDiscoverPlugins: true,
        env: { ...baseEnv, LEAF_PLUGINS_CONFIG: '{"entries":{}}' },
        outbound: { pollMs: 60_000 },
      });
      try {
        assert.equal(gwByEnv.adapters.get('feishu'), undefined, 'LEAF_PLUGINS_CONFIG must override auto-discovery');
      } finally {
        await gwByEnv.close();
      }

      fs.writeFileSync(path.join(dir, 'leaf.plugins.json'), '{"entries":{}}');
      const envWithoutInline = { ...baseEnv };
      delete envWithoutInline.LEAF_PLUGINS_CONFIG;
      const gwByFile = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        requireAuth: false,
        autoDiscoverPlugins: true,
        env: envWithoutInline,
        outbound: { pollMs: 60_000 },
      });
      try {
        assert.equal(gwByFile.adapters.get('feishu'), undefined, 'leaf.plugins.json must override auto-discovery');
      } finally {
        await gwByFile.close();
      }
    } finally {
      await kernel.stop();
    }
  });

  // ── build-dist ctx-bundle POSIX group-write / ACL mask ──

  it('ensureGroupWritableSubdirs restores 0o020 on 0o755 subdirs inside a 0o775 parent without touching files or symlinks', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX mode bits not applicable on Windows');
      return;
    }

    const tmpRoot = tmp.makeDir('leaf-dist-acl-helper-');
    const parentDist = path.join(tmpRoot, 'dist');
    const outdir = path.join(parentDist, 'ctx-bundle');
    const chunksDir = path.join(outdir, 'chunks');
    const nestedDir = path.join(chunksDir, 'nested');
    const externalTarget = path.join(tmpRoot, 'external-0755');
    const sampleFile = path.join(chunksDir, 'chunk.js');

    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(externalTarget, { recursive: true });
    fs.writeFileSync(sampleFile, 'export const ok = 1;\n', 'utf8');
    fs.symlinkSync(externalTarget, path.join(outdir, 'ext-link'));

    fs.chmodSync(parentDist, 0o775);
    fs.chmodSync(outdir, 0o755);
    fs.chmodSync(chunksDir, 0o755);
    fs.chmodSync(nestedDir, 0o755);
    fs.chmodSync(externalTarget, 0o755);
    fs.chmodSync(sampleFile, 0o644);

    ensureGroupWritableSubdirs(outdir, parentDist);

    assert.equal(fs.statSync(outdir).mode & 0o777, 0o775, 'outdir should gain group-write');
    assert.equal(fs.statSync(chunksDir).mode & 0o777, 0o775, 'chunks dir should gain group-write');
    assert.equal(fs.statSync(nestedDir).mode & 0o777, 0o775, 'nested subdir should gain group-write');
    assert.equal(
      fs.statSync(sampleFile).mode & 0o777,
      0o644,
      'regular files must not be chmodded by ensureGroupWritableSubdirs',
    );
    assert.equal(
      fs.statSync(externalTarget).mode & 0o777,
      0o755,
      'symlink targets must not be followed or chmodded',
    );
  });

  it('ensureGroupWritableSubdirs is a no-op when parent is not group-writable or paths are missing', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX mode bits not applicable on Windows');
      return;
    }

    const tmpRoot = tmp.makeDir('leaf-dist-acl-noop-');
    const parentDist = path.join(tmpRoot, 'dist');
    const outdir = path.join(parentDist, 'ctx-bundle');
    const chunksDir = path.join(outdir, 'chunks');
    fs.mkdirSync(chunksDir, { recursive: true });

    fs.chmodSync(parentDist, 0o755);
    fs.chmodSync(outdir, 0o755);
    fs.chmodSync(chunksDir, 0o755);

    ensureGroupWritableSubdirs(outdir, parentDist);

    assert.equal(
      fs.statSync(outdir).mode & 0o020,
      0,
      'must not add group-write when parent dist dir is 0o755',
    );
    assert.equal(
      fs.statSync(chunksDir).mode & 0o020,
      0,
      'must not add group-write to chunks when parent dist dir is 0o755',
    );

    assert.doesNotThrow(() =>
      ensureGroupWritableSubdirs(path.join(tmpRoot, 'missing-out'), parentDist),
    );
    assert.doesNotThrow(() =>
      ensureGroupWritableSubdirs(outdir, path.join(tmpRoot, 'missing-parent')),
    );
  });

  it('real build:dist and buildCtxBundle preserve group-write on ctx-bundle and ctx-bundle/chunks', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX mode bits not applicable on Windows');
      return;
    }
    const tmpRoot = tmp.makeDir('leaf-dist-acl-bundle-');
    buildIsolatedDist(tmpRoot);
    const cliDistDir = path.join(tmpRoot, 'packages/cli/dist');
    const bundleDir = path.join(cliDistDir, 'ctx-bundle');
    if (!fs.existsSync(path.join(bundleDir, 'index.js'))) {
      t.skip('[CAPABILITY_SKIP] esbuild not available to build ctx-bundle');
      return;
    }

    const chunksDir = path.join(bundleDir, 'chunks');
    assert.ok(fs.existsSync(bundleDir), 'packages/cli/dist/ctx-bundle must exist');
    assert.ok(fs.existsSync(chunksDir), 'packages/cli/dist/ctx-bundle/chunks must exist');

    const parentGroupWritable = (fs.statSync(cliDistDir).mode & 0o020) !== 0;
    for (const dir of collectSubdirs(bundleDir)) {
      const dirGroupWritable = (fs.statSync(dir).mode & 0o020) !== 0;
      assert.equal(
        dirGroupWritable,
        parentGroupWritable,
        `Directory ${path.relative(tmpRoot, dir)} group-write (${dirGroupWritable}) must match packages/cli/dist (${parentGroupWritable})`,
      );
    }

    const tmpParentDist = path.join(tmpRoot, 'dist');
    const tmpOutdir = path.join(tmpParentDist, 'ctx-bundle');
    fs.mkdirSync(tmpParentDist, { recursive: true });
    fs.chmodSync(tmpParentDist, 0o775);

    const options = {
      entryPoint: path.join(cliDistDir, 'ctx/index.js'),
      repoRoot: tmpRoot,
      outdir: tmpOutdir,
      parentDistDir: tmpParentDist,
    };
    await buildCtxBundle(options);

    const tmpChunksDir = path.join(tmpOutdir, 'chunks');
    assert.ok(fs.existsSync(path.join(tmpOutdir, 'index.js')), 'bundled index.js must exist');
    const meta = JSON.parse(fs.readFileSync(path.join(tmpOutdir, '.meta.json'), 'utf8'));
    assert.match(meta.ctxStatsSha256, /^[0-9a-f]{64}$/);
    assert.match(meta.ctxInputsSha256, /^[0-9a-f]{64}$/);
    for (const input of ['cli/src/ctx/index.ts', 'cli/src/ctx/commands/context.ts', 'kernel/src/index.ts', 'cli/package.json']) {
      assert.ok(meta.ctxInputs.includes('packages/' + input), input);
    }
    assert.ok(!meta.ctxInputs.includes('packages/cli/src/local-inline.ts'));
    assert.ok(fs.existsSync(tmpChunksDir), 'bundled chunks dir must exist');
    assert.ok(
      fs.readdirSync(tmpChunksDir).some((f) => f.endsWith('.js')),
      'bundled chunks dir must contain chunk JS files',
    );

    for (const dir of collectSubdirs(tmpOutdir)) {
      assert.notEqual(
        fs.statSync(dir).mode & 0o020,
        0,
        `Isolated buildCtxBundle dir ${path.relative(tmpRoot, dir)} must retain group-write`,
      );
    }
  });

  // ── CLI entry import hygiene ──

  it('keeps command implementations off the CLI entry path and runner off the inline import path', async () => {
    const dataDir = tmp.makeDir('leaf-imports-');
    await promisify(execFile)(process.execPath, [path.join(import.meta.dirname, 'helpers/check-leaf-imports.ts'), dataDir]);
  });
});

describe('XDG_CACHE_HOME auto-creation (0700) & worktree ctxStatsSha256 freshness cache', () => {
  it('auto-creates missing absolute XDG_CACHE_HOME (0700) and exports NODE_COMPILE_CACHE in bin/ctx, ctx.mjs, and leaf.mjs while rejecting relative or symlinked XDG_CACHE_HOME', () => {
    const tmpRoot = makeTempDir('leaf-coldstart-xdg-');
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const tmpDir = path.join(tmpRoot, 'tmp');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(tmpDir, { recursive: true });

      const probeNode = path.join(tmpRoot, 'probe-node');
      fs.writeFileSync(
        probeNode,
        '#!/bin/sh\nprintf "CACHE=%s\\n" "${NODE_COMPILE_CACHE:-<unset>}"\n',
        { mode: 0o755 },
      );

      // 1. bin/ctx with uncreated nested absolute XDG_CACHE_HOME creates 0700 dirs and exports NODE_COMPILE_CACHE
      const missingXdgSh = path.join(tmpRoot, 'missing-xdg-sh', 'nested');
      const baseEnv = cleanCtxTestEnv({
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: homeDir,
        TMPDIR: tmpDir,
      });
      delete baseEnv.NODE_COMPILE_CACHE;
      delete baseEnv.NODE_DISABLE_COMPILE_CACHE;
      delete baseEnv.XDG_RUNTIME_DIR;

      const shProbe = execFileSync('/bin/sh', [BIN_CTX, '--help'], {
        cwd: REPO_ROOT,
        env: { ...baseEnv, XDG_CACHE_HOME: missingXdgSh, LEAF_NODE_BIN: probeNode },
        encoding: 'utf8',
      });
      const expectedShCache = path.join(missingXdgSh, 'leaf-v8-cache');
      assert.equal(shProbe.trim(), `CACHE=${expectedShCache}`);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(missingXdgSh).mode & 0o777, 0o700);
        assert.equal(fs.lstatSync(expectedShCache).mode & 0o777, 0o700);
      }

      // 2. Direct Node launchers (bin/ctx.mjs & bin/leaf.mjs) with uncreated XDG_CACHE_HOME
      for (const [label, bin, args] of [
        ['ctx.mjs', BIN_CTX_MJS, ['--help']] as const,
        ['leaf.mjs', BIN_LEAF_MJS, ['ctx', '--help']] as const,
      ]) {
        const missingXdgNode = path.join(tmpRoot, `missing-xdg-${label}`, 'sub');
        const res = spawnSync(process.execPath, [bin, ...args], {
          cwd: REPO_ROOT,
          env: { ...baseEnv, XDG_CACHE_HOME: missingXdgNode },
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, `${label} failed: ${res.stderr}`);
        const cacheDir = path.join(missingXdgNode, 'leaf-v8-cache');
        assert.equal(fs.existsSync(cacheDir), true, `${label} must create ${cacheDir}`);
        assert.ok(
          fs.readdirSync(cacheDir, { recursive: true }).length > 0,
          `${label} must populate V8 compile cache in ${cacheDir}`,
        );
        if (process.platform !== 'win32') {
          assert.equal(fs.lstatSync(missingXdgNode).mode & 0o777, 0o700);
          assert.equal(fs.lstatSync(cacheDir).mode & 0o777, 0o700);
        }
      }

      // 3. Relative XDG_CACHE_HOME and dangling/existing symlink XDG_CACHE_HOME must be rejected
      //    without falling back to HOME/.cache or creating relative directories.
      const relProbe = execFileSync('/bin/sh', [BIN_CTX, '--help'], {
        cwd: tmpDir,
        env: { ...baseEnv, XDG_CACHE_HOME: 'relative-xdg-dir', LEAF_NODE_BIN: probeNode },
        encoding: 'utf8',
      });
      assert.equal(relProbe.trim(), 'CACHE=<unset>');
      assert.equal(fs.existsSync(path.join(tmpDir, 'relative-xdg-dir')), false);
      assert.equal(fs.existsSync(path.join(homeDir, '.cache')), false);

      if (process.platform !== 'win32') {
        const danglingLink = path.join(tmpRoot, 'dangling-xdg-link');
        const danglingTarget = path.join(tmpRoot, 'dangling-target-must-not-exist');
        fs.symlinkSync(danglingTarget, danglingLink);

        const danglingProbe = execFileSync('/bin/sh', [BIN_CTX, '--help'], {
          cwd: REPO_ROOT,
          env: { ...baseEnv, XDG_CACHE_HOME: danglingLink, LEAF_NODE_BIN: probeNode },
          encoding: 'utf8',
        });
        assert.equal(danglingProbe.trim(), 'CACHE=<unset>');
        assert.equal(fs.existsSync(danglingTarget), false);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('caches verified worktree ctxStatsSha256 mapping so repeat invocations read 0 .ts files while still invalidating immediately on content edits', () => {
    const tmpRoot = makeTempDir('leaf-coldstart-wt-fresh-');
    try {
      const fx = createFakeWorktreeRepo(tmpRoot);
      const xdgDir = path.join(tmpRoot, 'uncreated-xdg');
      const env = cleanCtxTestEnv({
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: path.join(tmpRoot, 'home'),
        TMPDIR: path.join(tmpRoot, 'tmp'),
        XDG_CACHE_HOME: xdgDir,
      });
      fs.mkdirSync(env.HOME!, { recursive: true });
      fs.mkdirSync(env.TMPDIR!, { recursive: true });
      delete env.NODE_COMPILE_CACHE;
      delete env.NODE_DISABLE_COMPILE_CACHE;

      const probeScript = `
        import fs from 'node:fs';
        const { enableCliCompileCache, runCtx } = await import(${JSON.stringify(pathToFileURL(CLI_RUNTIME_MJS).href)});
        enableCliCompileCache();
        let tsReads = 0;
        const origReadFileSync = fs.readFileSync.bind(fs);
        fs.readFileSync = function patchedReadFileSync(p, ...rest) {
          if (typeof p === 'string' && p.endsWith('.ts')) tsReads += 1;
          return origReadFileSync(p, ...rest);
        };
        let out = '';
        const origWrite = process.stdout.write.bind(process.stdout);
        process.stdout.write = (chunk) => { out += String(chunk); return true; };
        const code = await runCtx(${JSON.stringify(fx.worktreeRoot)}, ['--help']);
        origWrite(JSON.stringify({ code, out: out.trim(), tsReads, cacheDir: process.env.NODE_COMPILE_CACHE ?? null }) + '\\n');
      `;

      const runProbe = (extraEnv: NodeJS.ProcessEnv = {}) => {
        const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
          cwd: fx.worktreeRoot,
          env: { ...env, ...extraEnv },
          encoding: 'utf8',
        });
        return JSON.parse(raw.trim()) as {
          code: number;
          out: string;
          tsReads: number;
          cacheDir: string | null;
        };
      };

      // 1st run in worktree: statsOnly mismatches `.meta.json`, so content hash reads the 2 `.ts` files once,
      // writes private `ctx-fresh-<hash>.json` (0600), and executes prebuilt bundle.
      const first = runProbe();
      assert.equal(first.code, 0);
      assert.equal(first.out, 'PREBUILT_BUNDLE_HIT');
      assert.equal(first.tsReads, 2);
      const expectedCacheDir = path.join(xdgDir, 'leaf-v8-cache');
      assert.equal(first.cacheDir, expectedCacheDir);

      const freshFiles = fs
        .readdirSync(expectedCacheDir)
        .filter((f) => f.startsWith('ctx-fresh-') && f.endsWith('.json'));
      assert.equal(freshFiles.length, 1, 'must persist one ctx-fresh-*.json mapping file');
      const freshPath = path.join(expectedCacheDir, freshFiles[0]!);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(freshPath).mode & 0o777, 0o600);
      }

      // 2nd run in worktree: hits cached ctxStatsSha256 mapping with ZERO `.ts` readFileSync calls!
      const second = runProbe();
      assert.equal(second.code, 0);
      assert.equal(second.out, 'PREBUILT_BUNDLE_HIT');
      assert.equal(second.tsReads, 0, 'cached worktree stats mapping must skip all .ts readFileSync calls');

      // Real `/bin/sh bin/ctx` in the worktree also hits the bundle directly.
      const shOut = execFileSync('/bin/sh', [path.join(fx.worktreeRoot, 'packages/cli/bin', 'ctx'), '--help'], {
        cwd: fx.worktreeRoot,
        env,
        encoding: 'utf8',
      });
      assert.equal(shOut.trim(), 'PREBUILT_BUNDLE_HIT');

      // Touching a `.ts` file without changing content re-verifies once and re-caches the new stats digest.
      const bumpedTime = new Date(Date.now() + 5_000);
      fs.utimesSync(fx.srcHelper, bumpedTime, bumpedTime);
      const afterTouch1 = runProbe();
      assert.equal(afterTouch1.out, 'PREBUILT_BUNDLE_HIT');
      assert.equal(afterTouch1.tsReads, 2);
      const afterTouch2 = runProbe();
      assert.equal(afterTouch2.out, 'PREBUILT_BUNDLE_HIT');
      assert.equal(afterTouch2.tsReads, 0);

      // Editing a `.ts` file (even with identical byte size and older mtime) invalidates immediately -> SOURCE_TS_FALLBACK.
      const olderTime = new Date(Date.now() - 60_000);
      fs.writeFileSync(fx.srcHelper, 'export const version = 2;\n', 'utf8');
      fs.utimesSync(fx.srcHelper, olderTime, olderTime);
      const afterEdit1 = runProbe();
      assert.equal(afterEdit1.code, 0);
      assert.equal(afterEdit1.out, 'SOURCE_TS_FALLBACK');
      assert.equal(afterEdit1.tsReads, 2);

      // Repeat invocation while stale hits negative cache -> ZERO `.ts` readFileSync calls (no full-source rehash).
      const afterEdit2 = runProbe();
      assert.equal(afterEdit2.code, 0);
      assert.equal(afterEdit2.out, 'SOURCE_TS_FALLBACK');
      assert.equal(afterEdit2.tsReads, 0, 'negative freshness cache must skip repeat .ts re-hashing while unchanged');

      // Reverting the file back to original content changes stats, re-verifies once, and returns to PREBUILT_BUNDLE_HIT.
      fs.writeFileSync(fx.srcHelper, 'export const version = 1;\n', 'utf8');
      const afterRevert1 = runProbe();
      assert.equal(afterRevert1.code, 0);
      assert.equal(afterRevert1.out, 'PREBUILT_BUNDLE_HIT');
      assert.equal(afterRevert1.tsReads, 2);
      const afterRevert2 = runProbe();
      assert.equal(afterRevert2.code, 0);
      assert.equal(afterRevert2.out, 'PREBUILT_BUNDLE_HIT');
      assert.equal(afterRevert2.tsReads, 0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('runtime staging cache and dist freshness contracts', () => {
  it('invalidates a damaged node_modules template cache by measured file count and bytes', () => {
    const tmp = makeTempDir('leaf-stage-cache-');
    try {
      const repo = path.join(tmp, 'repo');
      const cache = path.join(tmp, 'cache');
      writeFile(
        path.join(repo, 'package.json'),
        JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { alpha: '1.0.0' } }),
      );
      writeFile(
        path.join(repo, 'node_modules', 'alpha', 'package.json'),
        JSON.stringify({ name: 'alpha', version: '1.0.0', main: 'index.js' }),
      );
      writeFile(path.join(repo, 'node_modules', 'alpha', 'index.js'), 'export default 1;\n');

      const coldDir = path.join(tmp, 'cold');
      const cold = stageRuntimeNodeModules(coldDir, {
        repoRoot: repo,
        requiredDeps: ['alpha'],
        cacheDir: cache,
        useCache: true,
      });
      assert.equal(cold.source, 'local-node-modules');
      const cachedFile = path.join(
        cache,
        'node-modules',
        fs.readdirSync(path.join(cache, 'node-modules'))[0],
        'node_modules',
        'alpha',
        'index.js',
      );
      fs.truncateSync(cachedFile, 0);

      const warmDir = path.join(tmp, 'warm');
      const warm = stageRuntimeNodeModules(warmDir, {
        repoRoot: repo,
        requiredDeps: ['alpha'],
        cacheDir: cache,
        useCache: true,
      });
      assert.equal(warm.source, 'local-node-modules');
      assert.ok(fs.statSync(path.join(warmDir, 'node_modules', 'alpha', 'index.js')).size > 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects symlink sources, equal-clock writes, deleted sources, and orphan dist files', () => {
    const tmp = makeTempDir('leaf-dist-freshness-');
    try {
      const srcDir = path.join(tmp, 'packages', 'demo', 'src');
      const distDir = path.join(tmp, 'packages', 'demo', 'dist');
      writeFile(path.join(srcDir, 'main.ts'), 'export const main = 1;\n');
      writeFile(path.join(distDir, 'main.js'), 'export const main = 1;\n');
      fs.utimesSync(path.join(srcDir, 'main.ts'), 1, 1);
      fs.utimesSync(path.join(distDir, 'main.js'), 2, 2);
      assert.equal(isDistTreeFresh(tmp), true);

      writeFile(path.join(srcDir, 'runtime.mjs'), 'export const runtime = 1;\n');
      writeFile(path.join(distDir, 'runtime.mjs'), 'export const runtime = 1;\n');
      writeFile(path.join(srcDir, 'runtime.json'), '{"runtime":1}\n');
      writeFile(path.join(distDir, 'runtime.json'), '{"runtime":1}\n');
      fs.utimesSync(path.join(srcDir, 'runtime.mjs'), 1, 1);
      fs.utimesSync(path.join(distDir, 'runtime.mjs'), 2, 2);
      fs.utimesSync(path.join(srcDir, 'runtime.json'), 1, 1);
      fs.utimesSync(path.join(distDir, 'runtime.json'), 2, 2);
      assert.equal(isDistTreeFresh(tmp), true);
      fs.utimesSync(path.join(srcDir, 'runtime.mjs'), 3, 3);
      assert.equal(isDistTreeFresh(tmp), false);

      fs.utimesSync(path.join(srcDir, 'main.ts'), 3, 3);
      fs.utimesSync(path.join(distDir, 'main.js'), 3, 3);
      assert.equal(isDistTreeFresh(tmp), false);

      fs.utimesSync(path.join(srcDir, 'main.ts'), 1, 1);
      fs.utimesSync(path.join(distDir, 'main.js'), 2, 2);
      writeFile(path.join(distDir, 'orphan.js'), 'orphan();\n');
      assert.equal(isDistTreeFresh(tmp), false);
      fs.unlinkSync(path.join(distDir, 'orphan.js'));

      fs.unlinkSync(path.join(srcDir, 'main.ts'));
      assert.equal(isDistTreeFresh(tmp), false);

      writeFile(path.join(srcDir, 'linked.ts'), 'export const linked = 1;\n');
      fs.symlinkSync(path.join(srcDir, 'linked.ts'), path.join(srcDir, 'alias.ts'));
      assert.equal(isDistTreeFresh(tmp), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ignores packages/cli/dist/ctx-bundle and build metadata files in isDistTreeFresh while catching real cli orphans', () => {
    const tmp = makeTempDir('leaf-dist-freshness-cli-bundle-');
    try {
      const cliSrc = path.join(tmp, 'packages', 'cli', 'src');
      const cliDist = path.join(tmp, 'packages', 'cli', 'dist');
      writeFile(path.join(cliSrc, 'leaf.ts'), 'export const run = 1;\n');
      writeFile(path.join(cliDist, 'leaf.js'), 'export const run = 1;\n');
      fs.utimesSync(path.join(cliSrc, 'leaf.ts'), 1, 1);
      fs.utimesSync(path.join(cliDist, 'leaf.js'), 2, 2);

      // Bundled ctx-bundle files and build metadata files emitted by build-dist must not invalidate dist freshness.
      writeFile(path.join(cliDist, 'ctx-bundle', 'index.js'), 'export function runCtxCli() {}\n');
      writeFile(path.join(cliDist, 'ctx-bundle', 'chunks', 'chunk-ABC.js'), 'export const x = 1;\n');
      writeFile(path.join(cliDist, 'ctx-bundle', '.meta.json'), '{"version":1}\n');
      writeFile(path.join(cliDist, '.meta.json'), '{"version":1}\n');
      assert.equal(isDistTreeFresh(tmp), true);

      // Real orphan files outside ctx-bundle must still invalidate dist freshness.
      writeFile(path.join(cliDist, 'orphan.js'), 'export const orphan = 1;\n');
      assert.equal(isDistTreeFresh(tmp), false);
      fs.unlinkSync(path.join(cliDist, 'orphan.js'));
      assert.equal(isDistTreeFresh(tmp), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

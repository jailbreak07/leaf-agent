import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_MAC_DENY_READ_PATHS,
  SeatbeltProfileError,
  buildMacosReadDenySubpathExemptions,
  collectDenyEntryFilters,
  collectLeafAppRuntimeReadSubpaths,
  collectMacosHomeRuntimeReadSubpaths,
  collectMacosTargetBinReadOnlyPaths,
  extractOarTempFilePaths,
  formatDenyFilterLines,
  injectReadOnlyPathsIntoSeatbeltProfile,
  injectRoPathsIntoExistingSeatbelt,
  lookPath,
  resolveCanonicalBinPath,
  withCliRuntimeOnPath,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('macOS Seatbelt, runtime PATH pairing, and OAR contracts (@leaf/platform)', () => {
  const { makeTempDir } = useTempDirs('leaf-macos-sb-');

  it('preserves symlink bin dir when sibling node exists and keeps multi-call shims (including corepack)', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink test requires POSIX');
      return;
    }
    const tmp = makeTempDir('leaf-nvm-');
    const nvmBin = path.join(tmp, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
    const pkgBin = path.join(tmp, '.nvm', 'versions', 'node', 'v22.14.0', 'lib', 'node_modules', '@openai', 'codex', 'bin');
    const bundledNodeBin = path.join(tmp, 'Leaf Agent.app', 'Contents', 'Resources', 'resources', 'runtime', 'node', 'bin');
    for (const dir of [nvmBin, pkgBin, bundledNodeBin]) fs.mkdirSync(dir, { recursive: true });

    const siblingNode = path.join(nvmBin, 'node');
    const realEntry = path.join(pkgBin, 'codex.js');
    const symlinkCodex = path.join(nvmBin, 'codex');
    fs.writeFileSync(siblingNode, '#!/bin/sh\necho v22\n', { mode: 0o755 });
    fs.writeFileSync(realEntry, '#!/usr/bin/env node\nconsole.log("ok");\n', { mode: 0o755 });
    fs.symlinkSync(path.relative(nvmBin, realEntry), symlinkCodex);

    const realNvmBin = fs.realpathSync(nvmBin);
    assert.equal(resolveCanonicalBinPath(symlinkCodex), path.join(realNvmBin, 'codex'));

    const env: NodeJS.ProcessEnv = { PATH: `${bundledNodeBin}:${nvmBin}:/usr/bin:/bin` };
    const lookedUp = lookPath('codex', { env });
    assert.equal(lookedUp, path.join(realNvmBin, 'codex'));

    const segments = (withCliRuntimeOnPath(lookedUp!, env).PATH ?? '').split(':');
    assert.equal(segments[0], realNvmBin);
    assert.equal(segments[1], bundledNodeBin);

    const shimDir = path.join(tmp, 'shims');
    fs.mkdirSync(shimDir, { recursive: true });
    const realCorepack = path.join(shimDir, 'corepack');
    const linkPnpm = path.join(shimDir, 'pnpm');
    fs.writeFileSync(realCorepack, '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync(realCorepack, linkPnpm);
    assert.equal(path.basename(resolveCanonicalBinPath(linkPnpm)), 'pnpm');

    const nativeTarget = path.join(pkgBin, 'native-cli');
    const nativeLink = path.join(nvmBin, 'native-cli');
    fs.writeFileSync(nativeTarget, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), { mode: 0o755 });
    fs.symlinkSync(nativeTarget, nativeLink);
    assert.equal(withCliRuntimeOnPath(resolveCanonicalBinPath(nativeLink), env), env);
  });

  it('does not promote an old sibling Node over a modern PATH runtime', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX runtime pairing test requires POSIX');
      return;
    }
    const tmp = makeTempDir('leaf-node-order-');
    const modernDir = path.join(tmp, 'nvm', 'v24.1.0', 'bin');
    const globalDir = path.join(tmp, 'usr', 'local', 'bin');
    fs.mkdirSync(modernDir, { recursive: true });
    fs.mkdirSync(globalDir, { recursive: true });
    fs.writeFileSync(path.join(modernDir, 'node'), '#!/bin/sh\necho v24.1.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(globalDir, 'node'), '#!/bin/sh\necho v16.20.0\n', { mode: 0o755 });
    const script = path.join(tmp, 'claude.js');
    fs.writeFileSync(script, '#!/usr/bin/env node\n', { mode: 0o755 });
    const cli = path.join(globalDir, 'claude');
    fs.symlinkSync(path.relative(globalDir, script), cli);
    const env: NodeJS.ProcessEnv = { PATH: `${modernDir}:${globalDir}:/usr/bin:/bin` };
    const lookedUp = lookPath('claude', { env });
    assert.equal(lookedUp, path.join(fs.realpathSync.native(globalDir), 'claude'));
    assert.equal(withCliRuntimeOnPath(lookedUp!, env), env);
  });

  it('prevents rc=127 under minimal GUI PATH for script CLIs without sibling node or with older sibling node', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX shebang execution test requires POSIX');
      return;
    }
    const tmp = makeTempDir('leaf-gui-minpath-');
    const npmGlobalBin = path.join(tmp, 'npm-global', 'bin');
    const nvm20Bin = path.join(tmp, 'nvm-v20', 'bin');
    const fakeHostNodeDir = path.join(tmp, 'host-node-v24', 'bin');
    const emptySysDir = path.join(tmp, 'sys-bin');
    for (const dir of [npmGlobalBin, nvm20Bin, fakeHostNodeDir, emptySysDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const codexScript = path.join(npmGlobalBin, 'codex');
    fs.writeFileSync(codexScript, '#!/usr/bin/env node\nconsole.log("codex-ran-ok");\n', { mode: 0o755 });

    // Create a minimal PATH containing `env` (if present in /usr/bin) and zero `node` binaries.
    const minimalPath = emptySysDir;
    const guiEnv: NodeJS.ProcessEnv = { PATH: minimalPath };

    // 1. Script CLI in `~/.npm-global/bin/codex` (no sibling node) under minimal GUI PATH gets hostNodeDir appended.
    const pairedGlobal = withCliRuntimeOnPath(codexScript, guiEnv);
    const hostNodeDir = path.dirname(process.execPath);
    assert.ok(
      (pairedGlobal.PATH ?? '').split(':').includes(hostNodeDir),
      `expected host node dir ${hostNodeDir} on paired PATH, got ${pairedGlobal.PATH}`,
    );

    // Real end-to-end execution check via `/usr/bin/env node` under minimal PATH (no `node` in emptySysDir).
    const execEnv: NodeJS.ProcessEnv = { PATH: `${emptySysDir}:/bin` };
    const runnableEnv = withCliRuntimeOnPath(codexScript, execEnv);
    const runRes = spawnSync(codexScript, [], { env: runnableEnv, encoding: 'utf8' });
    assert.equal(runRes.status, 0, `expected exit 0, got status=${runRes.status} stderr=${runRes.stderr}`);
    assert.equal(runRes.stdout.trim(), 'codex-ran-ok');

    // 2. Script CLI with older sibling Node (< v22) under minimal GUI PATH falls back to host node + sibling dir.
    fs.writeFileSync(path.join(nvm20Bin, 'node'), '#!/bin/sh\necho v20.18.0\n', { mode: 0o755 });
    const nvm20Codex = path.join(nvm20Bin, 'codex');
    fs.writeFileSync(nvm20Codex, '#!/usr/bin/env node\nconsole.log("nvm20-ok");\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fakeHostNodeDir, 'node'), '#!/bin/sh\necho v24.0.0\n', { mode: 0o755 });

    const pairedOlderSibling = withCliRuntimeOnPath(nvm20Codex, guiEnv, {
      platform: 'darwin',
      hostNodeDir: fakeHostNodeDir,
    });
    assert.deepEqual(
      (pairedOlderSibling.PATH ?? '').split(':'),
      [emptySysDir, fakeHostNodeDir, nvm20Bin],
    );

    // 3. Without a hostNodeDir, an older sibling node is still appended rather than leaving zero `node` on PATH.
    const pairedSiblingOnly = withCliRuntimeOnPath(nvm20Codex, guiEnv, {
      platform: 'darwin',
      hostNodeDir: null,
    });
    assert.deepEqual((pairedSiblingOnly.PATH ?? '').split(':'), [emptySysDir, nvm20Bin]);

    // 4. Slow sibling node (~450ms, exceeding old 300ms timeout) is still recognized as compatible on first call.
    const slowHomebrewBin = path.join(tmp, 'homebrew', 'bin');
    fs.mkdirSync(slowHomebrewBin, { recursive: true });
    fs.writeFileSync(
      path.join(slowHomebrewBin, 'node'),
      '#!/bin/sh\nsleep 0.45\necho v22.14.0\n',
      { mode: 0o755 },
    );
    const slowCodex = path.join(slowHomebrewBin, 'codex');
    fs.writeFileSync(slowCodex, '#!/usr/bin/env node\n', { mode: 0o755 });
    const pairedSlow = withCliRuntimeOnPath(slowCodex, guiEnv, {
      platform: 'darwin',
      hostNodeDir: null,
    });
    assert.equal((pairedSlow.PATH ?? '').split(':')[0], slowHomebrewBin);
  });

  it('discovers Leaf Agent.app (including AppTranslocation) and home runtime read-only subpaths with carveout exemptions', () => {
    const appTranslocationNode =
      '/private/var/folders/ab/cdef0123456789/T/AppTranslocation/11112222-3333-4444-5555-666677778888/d/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node';
    const appResources = collectLeafAppRuntimeReadSubpaths({
      env: {
        LEAF_NODE_BIN: appTranslocationNode,
        PATH: '/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin:/usr/bin',
      },
      execPath: appTranslocationNode,
      argv1: '/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/packages/cli/dist/ctx-bundle/index.js',
      homeDir: '/Users/alice',
    });
    assert.ok(
      appResources.includes('/private/var/folders/ab/cdef0123456789/T/AppTranslocation/11112222-3333-4444-5555-666677778888/d/Leaf Agent.app/Contents/Resources'),
    );
    assert.ok(appResources.includes('/Applications/Leaf Agent.app/Contents/Resources'));

    const homeRuntimes = collectMacosHomeRuntimeReadSubpaths('/Users/alice');
    for (const expected of [
      '/Users/alice/.nvm', '/Users/alice/.fnm', '/Users/alice/.volta',
      '/Users/alice/.local/share/mise', '/Users/alice/.local/bin',
      '/Users/alice/.local/share/devin/cli', '/Users/alice/.gemini/bin',
      '/Users/alice/.gemini/antigravity-cli/bin',
      '/Users/alice/.kimi-code/bin', '/Users/alice/.pi/agent/install',
    ]) {
      assert.ok(homeRuntimes.includes(expected), `missing home runtime ${expected}`);
    }
    assert.equal(
      homeRuntimes.includes('/Users/alice/.kimi-code'),
      false,
      'must not grant blanket read access to ~/.kimi-code (contains config.toml, oauth/, sessions/)',
    );

    const exemptions = buildMacosReadDenySubpathExemptions('/Users/alice');
    const denyFilters = collectDenyEntryFilters('/Users/alice', ['~/.local', '~/.gemini', '~/.pi', '~/.kimi-code', '~/.ssh']);
    const lines = formatDenyFilterLines(denyFilters, { subpathExemptions: exemptions });
    assert.ok(lines.some((l) => l.includes('(require-all (subpath "/Users/alice/.local")')));
    assert.ok(lines.some((l) => l.includes('(require-not (subpath "/Users/alice/.local/share/devin/cli"))')));
    assert.ok(lines.some((l) => l.includes('(require-all (subpath "/Users/alice/.gemini")')));
    assert.ok(lines.some((l) => l.includes('(require-not (subpath "/Users/alice/.gemini/antigravity-cli/bin"))')));
    assert.ok(lines.some((l) => l.includes('(require-all (subpath "/Users/alice/.pi") (require-not (subpath "/Users/alice/.pi/agent/install")))')));
    assert.ok(lines.some((l) => l.includes('(require-all (subpath "/Users/alice/.kimi-code") (require-not (subpath "/Users/alice/.kimi-code/bin")))')));
    assert.ok(lines.some((l) => l.trim() === '(subpath "/Users/alice/.ssh")'));

    const defaultMacFilters = collectDenyEntryFilters('/Users/alice', DEFAULT_MAC_DENY_READ_PATHS);
    const defaultMacLines = formatDenyFilterLines(defaultMacFilters, { subpathExemptions: exemptions });
    assert.ok(
      defaultMacLines.some((l) => l.includes('(require-all (subpath "/Users/alice/.kimi-code") (require-not (subpath "/Users/alice/.kimi-code/bin")))')),
      'DEFAULT_MAC_DENY_READ_PATHS must deny ~/.kimi-code while carving out ~/.kimi-code/bin',
    );
    assert.ok(defaultMacFilters.subpaths.includes('/Users/alice/.kimi-code/oauth'));
    assert.ok(defaultMacFilters.subpaths.includes('/Users/alice/.kimi-code/sessions'));
    assert.ok(defaultMacFilters.subpaths.includes('/Users/alice/.kimi-code/config.toml'));
    const defaultRegexes = defaultMacFilters.regexes.map((r) => new RegExp(r));
    assert.equal(defaultRegexes.some((re) => re.test('/Users/alice/.kimi-code/config.toml')), true);
    assert.equal(defaultRegexes.some((re) => re.test('/Users/alice/.kimi-code/CONFIG.TOML.BAK')), true);
    assert.equal(defaultRegexes.some((re) => re.test('/Users/alice/.kimi-code/bin/kimi')), false);

    const restricted = buildMacosReadDenySubpathExemptions('/Users/alice', {
      isExplicitlyDeniedRead: (p) => p === '/Users/alice/.local/bin' || p === '/Users/alice/.kimi-code/bin',
    });
    assert.deepEqual(restricted.get('/Users/alice/.local'), ['/Users/alice/.local/share/devin/cli', '/Users/alice/.local/share/mise']);
    assert.equal(restricted.has('/Users/alice/.kimi-code'), false);
  });

  it('collects symlink dir, sibling interpreter dir, package root, and node_modules for targetBin without promoting homeDir', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink test requires POSIX');
      return;
    }
    const tmp = makeTempDir('leaf-targetbin-');
    const fakeHome = path.join(tmp, 'Users', 'alice');
    const binDir = path.join(fakeHome, 'custom-prefix', 'bin');
    const cellarNodeBin = path.join(fakeHome, 'cellar', 'node-22', 'bin');
    const nodeModulesDir = path.join(fakeHome, 'custom-prefix', 'lib', 'node_modules');
    const pkgRoot = path.join(nodeModulesDir, '@openai', 'codex');
    const pkgBin = path.join(pkgRoot, 'bin');
    for (const dir of [binDir, cellarNodeBin, pkgBin]) fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(path.join(cellarNodeBin, 'node'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync(path.join(cellarNodeBin, 'node'), path.join(binDir, 'node'));
    fs.writeFileSync(path.join(pkgRoot, 'package.json'), '{"name":"@openai/codex"}');
    const entry = path.join(pkgBin, 'codex.js');
    fs.writeFileSync(entry, '#!/usr/bin/env node\n', { mode: 0o755 });
    const targetBin = path.join(binDir, 'codex');
    fs.symlinkSync(entry, targetBin);

    const collected = collectMacosTargetBinReadOnlyPaths(targetBin, { homeDir: fakeHome });
    const norm = (p: string) => fs.realpathSync(p).replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1');
    for (const dir of [binDir, cellarNodeBin, pkgRoot, nodeModulesDir]) {
      assert.ok(collected.subpaths.includes(norm(dir)), `missing ${dir}`);
    }
    assert.equal(collected.subpaths.includes(norm(fakeHome)), false, 'must never promote homeDir');

    const directInHome = path.join(fakeHome, 'standalone-cli');
    fs.writeFileSync(directInHome, '#!/bin/sh\n', { mode: 0o755 });
    const homeFileRes = collectMacosTargetBinReadOnlyPaths(directInHome, { homeDir: fakeHome });
    assert.equal(homeFileRes.subpaths.includes(norm(fakeHome)), false);
    assert.ok(homeFileRes.literals.some((l) => l.endsWith('/standalone-cli')));
  });

  it('extractOarTempFilePaths restricts strictly to existing regular files under <tmpRoot>/oar-* and rejects escapes', async () => {
    const tmpRoot = makeTempDir('leaf-oar-tmp-');
    const oarMcpDir = path.join(tmpRoot, 'oar-mcp-abc');
    const oarPromptDir = path.join(tmpRoot, 'oar-prompt-def');
    const oarOpencodeDir = path.join(tmpRoot, 'oar-opencode-ghi');
    const outsideDir = path.join(tmpRoot, 'regular-dir');
    await Promise.all([oarMcpDir, oarPromptDir, oarOpencodeDir, outsideDir].map((d) => fsp.mkdir(d, { recursive: true })));

    const mcpFile = path.join(oarMcpDir, 'mcp.json');
    const sysPrompt = path.join(oarPromptDir, 'sys.txt');
    const appendPrompt = path.join(oarPromptDir, 'append.txt');
    const opencodeInst = path.join(oarOpencodeDir, 'inst.md');
    const outsideFile = path.join(outsideDir, 'secret.json');
    const escapedSymlink = path.join(oarMcpDir, 'escape-link.json');
    await Promise.all([
      fsp.writeFile(mcpFile, '{}'),
      fsp.writeFile(sysPrompt, 'system'),
      fsp.writeFile(appendPrompt, 'append'),
      fsp.writeFile(opencodeInst, 'instructions'),
      fsp.writeFile(outsideFile, 'secret'),
    ]);
    await fsp.symlink(outsideFile, escapedSymlink);

    const extracted = extractOarTempFilePaths(
      [
        '--mcp-config', mcpFile,
        `--system-prompt-file=${sysPrompt}`,
        '--append-system-prompt-file', appendPrompt,
        '--mcp-config', outsideFile,
        '--mcp-config', escapedSymlink,
        '--mcp-config', oarMcpDir,
      ],
      { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: [opencodeInst, outsideFile, escapedSymlink] }) },
      tmpRoot,
      false,
    );

    const real = (p: string) => fs.realpathSync(p);
    assert.deepEqual([...extracted].sort(), [real(mcpFile), real(sysPrompt), real(appendPrompt), real(opencodeInst)].sort());
  });

  it('injectReadOnlyPathsIntoSeatbeltProfile inserts read literals before hard denies, appends write denies, and rejects scheme injection/symlinks', async () => {
    const baseProfile = [
      '(version 1)',
      '(deny default)',
      '(allow file-read*',
      '  (subpath "/usr/bin")',
      ')',
      '(deny file-write* (subpath "/"))',
      '(allow file-write*',
      '  (literal "/dev/null")',
      ')',
      '',
      ';; Hard-deny protected macOS user data',
      '(deny file-read*',
      '  (subpath "/Users/alice/.ssh")',
      ')',
      '(deny file-write*',
      '  (subpath "/Users/alice/.ssh")',
      ')',
      '',
    ].join('\n');

    const updated = injectReadOnlyPathsIntoSeatbeltProfile(
      baseProfile,
      ['/tmp/oar-mcp-123/mcp.json', '/Users/alice/.ssh/id_rsa', '/private/tmp/leaf-sb-profile-501-abc/profile.sb'],
      { homeDir: '/Users/alice' },
    );

    const injectedAllowIdx = updated.indexOf('(literal "/private/tmp/oar-mcp-123/mcp.json")');
    const hardDenyReadIdx = updated.lastIndexOf('\n(deny file-read*');
    const lastDenyWriteIdx = updated.lastIndexOf('(deny file-write*');
    assert.ok(injectedAllowIdx > 0 && injectedAllowIdx < hardDenyReadIdx);
    assert.ok(updated.includes('(literal "/tmp/oar-mcp-123/mcp.json")'));
    assert.ok(updated.slice(lastDenyWriteIdx).includes('(literal "/private/tmp/oar-mcp-123/mcp.json")'));
    assert.equal(updated.includes('id_rsa'), false);
    assert.equal(updated.includes('leaf-sb-profile-501-abc'), false);

    assert.throws(
      () => injectReadOnlyPathsIntoSeatbeltProfile(baseProfile, ['/tmp/oar-1/a") (allow default)']),
      (err: unknown) => err instanceof SeatbeltProfileError && err.code === 'SCHEME_INJECTION',
    );

    const tmpDir = makeTempDir('leaf-sb-inj-');
    const basePath = path.join(tmpDir, 'profile.sb');
    await fsp.writeFile(basePath, baseProfile, { mode: 0o600 });
    const nextArgs = injectRoPathsIntoExistingSeatbelt(
      '/usr/bin/sandbox-exec',
      ['-f', basePath, '--', '/usr/bin/env', 'echo', 'ok'],
      ['/tmp/oar-mcp-123/mcp.json'],
      { homeDir: '/Users/alice' },
    );
    assert.equal(nextArgs[0], '-f');
    assert.notEqual(nextArgs[1], basePath);
    assert.equal(path.dirname(nextArgs[1]!), tmpDir);
    assert.equal(fs.statSync(nextArgs[1]!).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(nextArgs[1]!, 'utf8').includes('(literal "/private/tmp/oar-mcp-123/mcp.json")'));

    const symlinkProfile = path.join(tmpDir, 'symlink-profile.sb');
    await fsp.symlink(basePath, symlinkProfile);
    assert.throws(
      () => injectRoPathsIntoExistingSeatbelt('/usr/bin/sandbox-exec', ['-f', symlinkProfile, '--', '/usr/bin/env'], ['/tmp/oar-mcp-123/mcp.json'], { homeDir: '/Users/alice' }),
      (err: unknown) => err instanceof SeatbeltProfileError && err.code === 'INVALID_PATH',
    );
  });

  it('resolveCanonicalBinPath and lookPath use fs.realpathSync.native to preserve APFS on-disk casing', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX APFS casing test requires POSIX');
      return;
    }
    const tmp = makeTempDir('leaf-apfs-casing-');
    const binDir = path.join(tmp, 'BinDir');
    fs.mkdirSync(binDir, { recursive: true });
    const mixedBin = path.join(binDir, 'CoDeX');
    fs.writeFileSync(mixedBin, '#!/bin/sh\necho codex\n', { mode: 0o755 });

    const lowerQuery = path.join(binDir, 'codex');
    if (fs.existsSync(lowerQuery)) {
      // Real case-insensitive filesystem (e.g. macOS APFS)
      assert.equal(path.basename(resolveCanonicalBinPath(lowerQuery)), 'CoDeX');
      const looked = lookPath('codex', { env: { PATH: binDir }, platform: 'darwin' });
      assert.ok(looked);
      assert.equal(path.basename(looked), 'CoDeX');
      return;
    }

    // Case-sensitive host (e.g. Linux ext4): simulate APFS realpathSync.native returning exact on-disk casing
    fs.writeFileSync(lowerQuery, '#!/bin/sh\necho codex\n', { mode: 0o755 });
    const origNative = fs.realpathSync.native;
    const expected = path.join(fs.realpathSync(binDir), 'CoDeX');
    (fs.realpathSync as typeof fs.realpathSync & { native: typeof fs.realpathSync.native }).native = ((
      p: fs.PathLike,
      opts?: fs.BufferEncodingOption | fs.EncodingOption,
    ) => {
      const out = origNative(p, opts as never);
      if (typeof out === 'string' && path.basename(out) === 'codex') {
        return expected;
      }
      return out;
    }) as typeof fs.realpathSync.native;
    try {
      assert.equal(resolveCanonicalBinPath(lowerQuery), expected);
      assert.equal(lookPath('codex', { env: { PATH: binDir }, platform: 'darwin' }), expected);
    } finally {
      (fs.realpathSync as typeof fs.realpathSync & { native: typeof fs.realpathSync.native }).native = origNative;
    }
  });

  it('OAR only forwards an explicitly requested Pi RPC pipe, never an incidental open fd 3', () => {
    const url = new URL('../src/sandbox-seatbelt-rules.ts', import.meta.url);
    const code = `import { hasOarRpcPipe } from '${url.href}';
      console.log(hasOarRpcPipe({}), hasOarRpcPipe({ OAR_PI_RPC_DIRECTORY: '/tmp/pi' }));`;
    const modes = process.platform === 'win32'
      ? (['pipe', 'overlapped', 'ignore'] as const)
      : (['pipe', 'ignore'] as const);
    for (const mode of modes) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        stdio: ['ignore', 'pipe', 'pipe', mode],
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), mode === 'ignore' ? 'false false' : 'false true');
    }

    const regularFile = path.join(makeTempDir('leaf-oar-fd3-'), 'regular-file');
    fs.writeFileSync(regularFile, 'fd 3 is not an RPC pipe');
    const regularFd = fs.openSync(regularFile, 'r');
    try {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        stdio: ['ignore', 'pipe', 'pipe', regularFd],
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'false false');
    } finally {
      fs.closeSync(regularFd);
    }
  });
});

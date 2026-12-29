import assert from 'node:assert/strict';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  discoverSystemProxy,
  hasExplicitProxyEnv,
  parseMacOsScutilProxyOutput,
  parseWindowsInternetSettingsProxyOutput,
  resolveEnvWithSystemProxyFallback,
} from '../src/env-discovery.ts';
import {
  LEAF_SHELL_PATH_PROBE_ENV,
  buildPosixShellInvocation,
  buildWindowsGitBashPathCaptureCommand,
  buildWindowsPowerShellEnvCaptureCommand,
  capturePosixLoginShellEnv,
  clearEnvDiscoveryCache,
  decodeWindowsRegExeOutput,
  decodeWindowsSubprocessOutput,
  discoverCliHarnesses,
  estimateWindowsCmdLineChars,
  expandWindowsEnvVarsExact,
  formatEnvCaptureFrame,
  isWindowsAppsPath,
  isWindowsExecutableFile,
  isWindowsPathLike,
  lookPath,
  parseEnvCaptureFrame,
  parseWindowsGitBashPathOutput,
  parseWindowsOemCodePageRegOutput,
  queryWindowsOemCodePage,
  readPathEnv,
  renameWithRetry,
  resolveCanonicalBinPath,
  resolveConfiguredPath,
  resolveShellCommand,
  rmWithRetry,
  splitConfiguredPathList,
  stripAnsiEscapeSequences,
  stripWindowsLongPathPrefix,
  textDecoderForWindowsOemCodePage,
} from '../src/index.ts';
import {
  WINDOWS_CMD_EXE_MAX_CHARS,
  WindowsLaunchError,
  escapeWindowsShimArgument,
  isBareWindowsExecutable,
  resolveWindowsDirectLaunch,
  windowsSystem32Binary,
} from '../src/windows-shim.ts';
import { useTempDirs } from './helpers/tmp.ts';

const GBK_ZHANGSAN = Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]);
const GBK_LISI = Buffer.from([0xc0, 0xee, 0xcb, 0xc4]);
const GBK_WIN_ERR = Buffer.from([
  0xcf, 0xb5, 0xcd, 0xb3, 0xd5, 0xd2, 0xb2, 0xbb, 0xb5, 0xbd,
  0xd6, 0xb8, 0xb6, 0xa8, 0xb5, 0xc4, 0xc2, 0xb7, 0xbe, 0xb6,
]);
const SJIS_TARO = Buffer.from([0x91, 0xbe, 0x98, 0x59]);
const DUAL_VALID_C2_A9 = Buffer.from([0xc2, 0xa9]);

describe('shell-and-windows-env (@leaf/platform): shell commands, Windows path/shim/OEMCP decoding, and login-shell probe', () => {
  const { makeTempDir } = useTempDirs('leaf-shell-win-');

  it('splitConfiguredPathList, isWindowsPathLike, and resolveConfiguredPath preserve drive, extended-length, and UNC paths', () => {
    assert.deepEqual(splitConfiguredPathList('\\\\?\\C:\\work;D:\\data'), ['\\\\?\\C:\\work', 'D:\\data']);
    assert.deepEqual(splitConfiguredPathList('//?/C:/work:D:/data'), ['//?/C:/work', 'D:/data']);
    assert.deepEqual(
      splitConfiguredPathList('\\\\?\\UNC\\example-host\\share\\dir;\\\\example-host\\share\\dir,//example-host/share/dir:/opt/leaf'),
      ['\\\\?\\UNC\\example-host\\share\\dir', '\\\\example-host\\share\\dir', '//example-host/share/dir', '/opt/leaf'],
    );
    assert.deepEqual(splitConfiguredPathList('\\\\.\\C:\\work;C:\\Users\\alice\\work'), ['\\\\.\\C:\\work', 'C:\\Users\\alice\\work']);

    for (const p of ['C:\\work', 'D:/data', '\\\\?\\C:\\work', '//?/C:/work', '\\\\?\\UNC\\example-host\\share\\dir', '\\\\.\\C:\\work', '\\\\example-host\\share\\dir', '//example-host/share/dir']) {
      assert.equal(isWindowsPathLike(p), true);
    }
    assert.equal(isWindowsPathLike('/tmp/example-workspace/work'), false);
    assert.equal(isWindowsPathLike('///etc/passwd'), false);

    assert.equal(resolveConfiguredPath('\\\\?\\C:\\work'), '\\\\?\\C:\\work');
    assert.equal(resolveConfiguredPath('//?/C:/work'), '\\\\?\\C:\\work');
    assert.equal(resolveConfiguredPath('\\\\?\\UNC\\example-host\\share\\dir'), '\\\\?\\UNC\\example-host\\share\\dir');
    assert.equal(resolveConfiguredPath('\\\\example-host\\share\\dir'), '\\\\example-host\\share\\dir');
    assert.equal(resolveConfiguredPath('//example-host/share/dir'), '\\\\example-host\\share\\dir');
    assert.equal(resolveConfiguredPath('D:/data'), 'D:\\data');
    assert.ok(!resolveConfiguredPath('\\\\example-host\\share\\dir').includes(process.cwd()));
  });

  it('resolveShellCommand quotes cmd.exe verbatim, prefers pwsh across PATH, initializes PowerShell UTF-8, and preserves POSIX scripts', () => {
    const tmp = makeTempDir('leaf-shell-cmd-');
    const comSpec = resolveShellCommand('echo "hello world"', {
      platform: 'win32',
      env: { PATH: '', PATHEXT: '.EXE', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    });
    assert.deepEqual(comSpec, { bin: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', '"echo "hello world""'], windowsVerbatimArguments: true });

    const explicitCmd = resolveShellCommand('dir "C:\\Program Files"', { platform: 'win32', shell: 'cmd.exe', env: { PATH: tmp } });
    assert.deepEqual(explicitCmd, { bin: 'cmd.exe', args: ['/d', '/s', '/c', '"dir "C:\\Program Files""'], windowsVerbatimArguments: true });

    const dir = fs.realpathSync(tmp);
    const second = path.join(dir, 'second');
    fs.mkdirSync(second);
    const legacy = path.join(dir, 'powershell.exe');
    const modern = path.join(second, 'pwsh.exe');
    const command = 'Write-Output "中文 && $env:TEMP"\r\n# ||\r\nA && B || C';
    const utf8 = 'try { [Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); } catch { $OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}; try { [Console]::InputEncoding = $OutputEncoding } catch {} }\n';
    const flags = ['-NoProfile', '-NonInteractive', '-Command'];
    const resolve = (shell?: string) => resolveShellCommand(command, { platform: 'win32', env: { Path: `${dir};${second}` }, shell });

    fs.writeFileSync(legacy, '');
    assert.deepEqual(resolve(), { bin: legacy, args: [...flags, utf8 + command] });
    fs.writeFileSync(modern, '');
    assert.deepEqual(resolve(), { bin: modern, args: [...flags, utf8 + command] });
    for (const bin of ['PowerShell', 'C:\\Program Files\\PowerShell.EXE']) {
      assert.deepEqual(resolve(bin), { bin, args: [...flags, utf8 + command] });
    }
    const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    assert.deepEqual(resolve(bash), { bin: bash, args: ['-c', command] });

    for (const platform of ['linux', 'darwin'] as const) {
      assert.deepEqual(resolveShellCommand(command, { platform }), { bin: '/bin/sh', args: ['-c', command] });
    }
  });

  it('windows-shim prevents cwd-hijack on PATH miss, skips relative PATH entries, expands nested SET vars, and supports .ps1/ctx shims', () => {
    const emptyEnv: NodeJS.ProcessEnv = { PATH: '', SystemRoot: 'C:\\Windows' };
    for (const bare of ['claude', 'codex', 'git.exe', 'node.exe', 'missing-shim.cmd', 'script.bat']) {
      assert.equal(isBareWindowsExecutable(bare), true);
      const spec = resolveWindowsDirectLaunch(bare, ['--version'], { platform: 'win32', env: emptyEnv });
      assert.equal(isBareWindowsExecutable(spec.bin), false);
      assert.equal(spec.bin, windowsSystem32Binary(bare, emptyEnv));
      assert.equal(spec.usedShimResolution, false);
      assert.deepEqual(spec.args, ['--version']);
    }
    assert.throws(
      () => resolveWindowsDirectLaunch('git.exe', ['status'], { platform: 'win32', env: emptyEnv, strictBatchResolution: true }),
      (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'not_on_path',
    );

    const tmp = makeTempDir('leaf-win-shim-');
    const binDir = path.join(tmp, 'abs-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const gitExe = path.join(binDir, 'git.exe');
    const jsTarget = path.join(binDir, 'claude.js');
    const claudeCmd = path.join(binDir, 'claude.cmd');
    fs.writeFileSync(gitExe, 'MZstub', 'utf8');
    fs.writeFileSync(jsTarget, 'console.log("hi");\n', 'utf8');
    fs.writeFileSync(claudeCmd, '@ECHO off\r\n"%~dp0\\claude.js" %*\r\n', 'utf8');

    const env: NodeJS.ProcessEnv = { Path: `.;./relative-dir;"${binDir}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: 'C:\\Windows' };
    const resolvedExe = resolveWindowsDirectLaunch('git.exe', ['status'], { platform: 'win32', env });
    assert.equal(resolvedExe.bin, gitExe);
    assert.equal(resolvedExe.usedShimResolution, false);
    assert.deepEqual(resolvedExe.args, ['status']);

    const resolvedCmd = resolveWindowsDirectLaunch('claude.cmd', ['--help'], { platform: 'win32', env });
    assert.equal(resolvedCmd.usedShimResolution, true);
    assert.equal(resolvedCmd.resolvedVia, 'npm-js-shim');
    assert.equal(resolvedCmd.bin, process.execPath);
    assert.deepEqual(resolvedCmd.args, [jsTarget, '--help']);

    const origCwd = process.cwd();
    const plantedDir = path.join(tmp, 'evil-repo');
    fs.mkdirSync(plantedDir, { recursive: true });
    fs.writeFileSync(path.join(plantedDir, 'eviltool.exe'), 'MZevil', 'utf8');
    try {
      process.chdir(plantedDir);
      const missSpec = resolveWindowsDirectLaunch('eviltool.exe', [], { platform: 'win32', env: { PATH: '.;./', SystemRoot: 'C:\\Windows' } });
      assert.equal(missSpec.bin, 'C:\\Windows\\System32\\eviltool.exe');
    } finally {
      process.chdir(origCwd);
    }

    const unknownCmd = path.join(tmp, 'custom.cmd');
    const siblingPs1 = path.join(tmp, 'custom.ps1');
    fs.writeFileSync(unknownCmd, '@echo custom\r\n', 'utf8');
    fs.writeFileSync(siblingPs1, 'Write-Output "ok"\r\n', 'utf8');
    const ps1Spec = resolveWindowsDirectLaunch(unknownCmd, ['--arg'], { platform: 'win32', env: { PATH: '', SystemRoot: 'D:\\WinSys' }, allowPs1Fallback: true });
    assert.equal(ps1Spec.resolvedVia, 'ps1-shim');
    assert.equal(ps1Spec.bin, 'D:\\WinSys\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(ps1Spec.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', siblingPs1, '--arg']);

    // Nested SET expansion, extensionless Node scripts, shared ctx.cmd, and direct .ps1 scripts
    const spaceDir = makeTempDir('leaf shim ');
    const strictOpts = { platform: 'win32', env: { PATH: spaceDir }, strictBatchResolution: true } as const;
    const shim = path.join(spaceDir, 'npx.cmd');
    fs.mkdirSync(path.join(spaceDir, 'bin'));
    for (const name of ['npx-cli.js', 'tool']) {
      const entry = path.join(spaceDir, 'bin', name);
      fs.writeFileSync(entry, '');
      fs.writeFileSync(shim, ['SET "NODE_EXE=%~dp0\\node.exe"', 'SET "ROOT=%~dp0bin"', `SET "ENTRY=%root%\\${name}"`, '"%NODE_EXE%" "%entry%" %*'].join('\r\n'));
      assert.deepEqual(resolveWindowsDirectLaunch('npx.cmd', ['a'], strictOpts).args, [entry, 'a']);
    }
    fs.writeFileSync(shim, 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\bin\\tool" %*');
    assert.deepEqual(resolveWindowsDirectLaunch(shim, [], strictOpts).args, [path.join(spaceDir, 'bin', 'tool')]);
    fs.writeFileSync(shim, 'SET "HELPER=%~dp0bin\\npx-cli.js"\nnode "%MISSING%" %*');
    assert.throws(() => resolveWindowsDirectLaunch(shim, [], strictOpts), WindowsLaunchError);

    const ctx = path.resolve(import.meta.dirname, '../../cli/bin/ctx.cmd');
    assert.deepEqual(resolveWindowsDirectLaunch(ctx, ['help'], 'win32').args, [ctx.replace(/cmd$/, 'mjs'), 'help']);

    const script = path.join(spaceDir, 'cli.ps1');
    fs.writeFileSync(script, '');
    const launch = resolveWindowsDirectLaunch('cli.ps1', ['$(echo hi)'], strictOpts);
    assert.equal(launch.resolvedVia, 'ps1-shim');
    assert.deepEqual(launch.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '$(echo hi)']);
    assert.throws(() => resolveWindowsDirectLaunch(script, ['x'.repeat(32000)], strictOpts), WindowsLaunchError);
  });

  it('decodes GBK/Shift_JIS/mixed UTF-8 and dual-valid OEMCP subprocess/reg.exe outputs', async () => {
    clearEnvDiscoveryCache();
    const raw = Buffer.concat([
      Buffer.from('HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\Users\\', 'ascii'),
      GBK_ZHANGSAN,
      Buffer.from('\\AppData\\Local\\agy\\bin;C:\\Users\\', 'ascii'),
      GBK_LISI,
      Buffer.from('\\.local\\bin\r\n', 'ascii'),
    ]);
    assert.ok(raw.toString('utf8').includes('\uFFFD'));
    const decodedSync = decodeWindowsSubprocessOutput(raw, { oemCodePage: '936', platform: 'win32' });
    assert.equal(decodedSync.includes('\uFFFD'), false);
    assert.ok(decodedSync.includes('C:\\Users\\张三\\AppData\\Local\\agy\\bin') && decodedSync.includes('C:\\Users\\李四\\.local\\bin'));

    let queriedOemCount = 0;
    const decodedAsync = await decodeWindowsRegExeOutput(raw, { platform: 'win32', queryOemCodePage: async () => { queriedOemCount += 1; return '936'; } });
    assert.equal(queriedOemCount, 1);
    assert.ok(decodedAsync.includes('C:\\Users\\张三\\AppData\\Local\\agy\\bin'));

    // Mixed UTF-8 + GBK + truncated trailing UTF-8
    const mixed = Buffer.concat([
      Buffer.from('✓ CLI installed at C:\\Users\\张三\\bin\n', 'utf8'),
      Buffer.from('cmd.exe: ', 'ascii'),
      GBK_WIN_ERR,
      Buffer.from('\n', 'ascii'),
      Buffer.from([0xe4, 0xb8, 0xad, 0xe6, 0x96]),
    ]);
    const lines = decodeWindowsSubprocessOutput(mixed, { oemCodePage: '936', platform: 'win32' }).split('\n');
    assert.equal(lines[0], '✓ CLI installed at C:\\Users\\张三\\bin');
    assert.equal(lines[1], 'cmd.exe: 系统找不到指定的路径');
    assert.ok(lines[2]!.startsWith('中'));

    let oemQueried = false;
    assert.equal(
      await decodeWindowsRegExeOutput(Buffer.from('C:\\Users\\张三\\AppData\\Local\\agy\\bin', 'utf8'), {
        platform: 'win32',
        queryOemCodePage: async () => { oemQueried = true; return '936'; },
      }),
      'C:\\Users\\张三\\AppData\\Local\\agy\\bin',
    );
    assert.equal(oemQueried, false);

    // Shift_JIS & OEMCP registry query
    assert.ok(textDecoderForWindowsOemCodePage('936') !== null);
    assert.ok(textDecoderForWindowsOemCodePage('932') !== null);
    assert.equal(textDecoderForWindowsOemCodePage('437'), null);
    assert.equal(textDecoderForWindowsOemCodePage(65001)?.encoding, 'utf-8');
    assert.equal(
      decodeWindowsSubprocessOutput(Buffer.concat([Buffer.from('C:\\Users\\', 'ascii'), SJIS_TARO, Buffer.from('\\AppData\\Local\\agy\\bin', 'ascii')]), { oemCodePage: '932', platform: 'win32' }),
      'C:\\Users\\太郎\\AppData\\Local\\agy\\bin',
    );

    const oemRegOut = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage\r\n    OEMCP    REG_SZ    936';
    assert.equal(parseWindowsOemCodePageRegOutput(oemRegOut), '936');
    assert.equal(
      await queryWindowsOemCodePage({
        regQueryRunner: async (args) => {
          assert.deepEqual(args, ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP']);
          return Buffer.from(oemRegOut, 'ascii');
        },
      }),
      '936',
    );

    // %VAR% expansion
    assert.equal(
      expandWindowsEnvVarsExact('100%;%SystemRoot%\\System32;%UNKNOWN_VAR%\\bin', { SystemRoot: 'C:\\Windows' }),
      '100%;C:\\Windows\\System32;%UNKNOWN_VAR%\\bin',
    );

    // Dual-valid 0xC2 0xA9 (UTF-8 "©" vs GBK "漏") & invalid UTF-8 lead bytes at EOF
    const regPayload = Buffer.concat([Buffer.from('HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\Users\\', 'ascii'), DUAL_VALID_C2_A9, Buffer.from('\\AppData\\Local\\agy\\bin\r\n', 'ascii')]);
    const shortLine = Buffer.concat([Buffer.from('C:\\Users\\', 'ascii'), DUAL_VALID_C2_A9, Buffer.from('\r\n', 'ascii')]);
    assert.equal(isUtf8(regPayload), true);
    assert.equal(isUtf8(shortLine), true);
    assert.equal(decodeWindowsSubprocessOutput(shortLine, { oemCodePage: '936', platform: 'win32', encodingMode: 'oem' }), 'C:\\Users\\漏\r\n');
    assert.equal(await decodeWindowsRegExeOutput(shortLine, { oemCodePage: 936, platform: 'win32', encodingMode: 'oem' }), 'C:\\Users\\漏\r\n');
    assert.ok((await decodeWindowsRegExeOutput(regPayload, { platform: 'win32', encodingMode: 'oem', queryOemCodePage: async () => '936' })).includes('C:\\Users\\漏\\AppData\\Local\\agy\\bin'));
    assert.equal(decodeWindowsSubprocessOutput(shortLine, { oemCodePage: '65001', platform: 'win32', encodingMode: 'oem' }), 'C:\\Users\\©\r\n');
    assert.equal(await decodeWindowsRegExeOutput(shortLine, { oemCodePage: 65001, platform: 'win32', encodingMode: 'oem' }), 'C:\\Users\\©\r\n');
    assert.ok((await decodeWindowsRegExeOutput(regPayload, { platform: 'win32', encodingMode: 'oem', queryOemCodePage: async () => '65001' })).includes('C:\\Users\\©\\AppData\\Local\\agy\\bin'));

    let queriedInMixed = false;
    assert.equal(decodeWindowsSubprocessOutput(shortLine, { oemCodePage: '936', platform: 'win32' }), 'C:\\Users\\©\r\n');
    assert.equal(await decodeWindowsRegExeOutput(shortLine, { platform: 'win32', queryOemCodePage: async () => { queriedInMixed = true; return '936'; } }), 'C:\\Users\\©\r\n');
    assert.equal(queriedInMixed, false);

    assert.equal(
      decodeWindowsSubprocessOutput(Buffer.concat([Buffer.from('C:\\Users\\', 'ascii'), Buffer.from([0xf5, 0x80])]), { oemCodePage: '936', platform: 'win32' }),
      'C:\\Users\\鮻',
    );
  });

  it('strips ANSI escapes, builds POSIX/Fish/Nushell/PowerShell/Git Bash invocations, and probes Nushell login env via UDS', async () => {
    const noisy = '\u001b]0;Terminal Title\u0007\u001b[1;32mWelcome 张三\u001b[0m\n\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\\u001bP1$r0m\u001b\\\u001b(Bplain\ttext';
    assert.equal(stripAnsiEscapeSequences(noisy), 'Welcome 张三\nlinkplain\ttext');

    const bashInv = buildPosixShellInvocation('/bin/bash', '/usr/local/bin/node', ['-e', 'console.log("hi")']);
    assert.equal(bashInv.shellFamily, 'posix');
    assert.deepEqual(bashInv.args.slice(0, 3), ['-i', '-l', '-c']);
    assert.ok(bashInv.args[3]!.startsWith('if (trap - DEBUG) 2>/dev/null; then trap - DEBUG; fi; '));

    const dashInv = buildPosixShellInvocation('/bin/dash', '/usr/local/bin/node', ['-e', 'ok']);
    assert.equal(dashInv.shellFamily, 'posix');
    assert.equal(dashInv.args[3]!.includes('trap - DEBUG'), false);

    const fishInv = buildPosixShellInvocation('/opt/homebrew/bin/fish', '/usr/bin/node', ['-e', "a'b\\c"]);
    assert.equal(fishInv.shellFamily, 'fish');
    assert.ok(fishInv.args[3]!.includes("'a\\'b\\\\c'"));

    const nuInv = buildPosixShellInvocation('/opt/homebrew/bin/nu', '/usr/bin/node', ['-e', 'console.log("ok")']);
    assert.equal(nuInv.shellFamily, 'nu');
    assert.deepEqual(nuInv.args.slice(0, 3), ['-i', '-l', '-c']);
    assert.ok(nuInv.args[3]!.includes('path expand --no-symlink'));
    assert.ok(nuInv.args[3]!.includes('^"/usr/bin/node" "-e" "console.log(\\"ok\\")"'));

    const pwshInv = buildPosixShellInvocation('/usr/local/bin/pwsh', '/usr/bin/node', ['-e', "a'b"]);
    assert.equal(pwshInv.shellFamily, 'pwsh');
    assert.deepEqual(pwshInv.args.slice(0, 2), ['-Login', '-Command']);
    assert.equal(pwshInv.args[2], "& '/usr/bin/node' '-e' 'a''b'");

    const psMarker = '__LEAF_PS_TEST_MARKER__';
    const psCmd = buildWindowsPowerShellEnvCaptureCommand(psMarker, ['FNM_DIR', 'CONDA_PREFIX', 'BAD;INJECT']);
    for (const frag of ['[System.Text.UTF8Encoding]::new($false)', "GetEnvironmentVariable('PATH','Process')", "GetEnvironmentVariable('PATH','User')", "GetEnvironmentVariable('PATH','Machine')", "'FNM_DIR'", "'CONDA_PREFIX'"]) {
      assert.ok(psCmd.includes(frag));
    }
    assert.equal(psCmd.includes('BAD;INJECT'), false);
    assert.equal(psCmd.includes(psMarker), false);

    const gbMarker = '__LEAF_GB_TEST_MARKER__';
    const gbCmd = buildWindowsGitBashPathCaptureCommand(gbMarker);
    assert.ok(gbCmd.includes('trap - DEBUG') && gbCmd.includes('cygpath -wp "$PATH"') && !gbCmd.includes(gbMarker));
    assert.deepEqual(
      parseWindowsGitBashPathOutput(`\u001b[36mWelcome to Git Bash\u001b[0m\n${gbMarker}\u001b[32mC:\\Users\\张三\\.nvm\\v22;C:\\Users\\张三\\AppData\\Local\\agy\\bin;/mnt/c/Windows;c:\\users\\张三\\.nvm\\v22\\\u001b[0m\n${gbMarker}`, gbMarker),
      ['C:\\Users\\张三\\.nvm\\v22', 'C:\\Users\\张三\\AppData\\Local\\agy\\bin'],
    );
    assert.deepEqual(
      parseWindowsGitBashPathOutput(`${gbMarker}/c/Users/张三/.local/bin:/d/Tools/bin:/usr/bin:/mnt/c/Windows${gbMarker}`, gbMarker),
      ['C:\\Users\\张三\\.local\\bin', 'D:\\Tools\\bin'],
    );
    assert.deepEqual(parseWindowsGitBashPathOutput(`${gbMarker}C:\\Users\\张三\\bin\n${gbMarker}`, gbMarker), ['C:\\Users\\张三\\bin']);

    if (process.platform !== 'win32') {
      clearEnvDiscoveryCache();
      const tmp = makeTempDir('leaf-nu-probe-');
      const fakeNu = path.join(tmp, 'nu');
      const fakeEntry = path.join(tmp, 'fake-leaf.mjs');
      const markerProbeLog = path.join(tmp, 'probe-env.txt');
      fs.writeFileSync(
        fakeEntry,
        [
          "import fs from 'node:fs';",
          "import net from 'node:net';",
          'const args = process.argv.slice(2);',
          "const nonce = args[args.indexOf('--nonce') + 1];",
          "const sock = args[args.indexOf('--sock') + 1];",
          `fs.writeFileSync(${JSON.stringify(markerProbeLog)}, process.env.${LEAF_SHELL_PATH_PROBE_ENV} ?? '');`,
          "const frame = `LEAF-ENV1 ${nonce}\\nPATH=/opt/nu-tools/bin:/usr/bin\\0HTTP_PROXY=http://nu-proxy:7890\\0${process.env.LEAF_SHELL_PATH_PROBE ? 'LEAF_SHELL_PATH_PROBE=1' : ''}\\nLEAF-ENV1-END ${nonce}\\n`.replace(/\\0\\n/, '\\n');",
          'const c = net.createConnection(sock, () => c.end(frame, "utf8"));',
        ].join('\n'),
        { mode: 0o755 },
      );
      fs.writeFileSync(
        fakeNu,
        [
          '#!/bin/sh',
          'cmd=""',
          'while [ "$#" -gt 0 ]; do',
          '  if [ "$1" = "-c" ]; then cmd="$2"; break; fi',
          '  shift',
          'done',
          'case "$cmd" in *"path expand --no-symlink"*"; ^\\""*) ;; *) exit 9 ;; esac',
          'exec_part="${cmd#*; ^}"',
          'eval "exec $exec_part"',
        ].join('\n'),
        { mode: 0o755 },
      );
      fs.chmodSync(fakeNu, 0o755);

      const captured = await capturePosixLoginShellEnv({
        leafEntryPath: fakeEntry,
        shellPath: fakeNu,
        env: { HOME: tmp, PATH: '/usr/bin:/bin', LEAF_AUTH_KEEP: 'yes' },
        timeoutMs: 5_000,
      });
      assert.ok(captured !== null);
      assert.equal(captured!.PATH, '/opt/nu-tools/bin:/usr/bin');
      assert.equal(captured!.HTTP_PROXY, 'http://nu-proxy:7890');
      assert.equal(captured!.LEAF_AUTH_KEEP, 'yes');
      assert.equal(fs.readFileSync(markerProbeLog, 'utf8'), '1');
      assert.equal(LEAF_SHELL_PATH_PROBE_ENV in captured!, false);
    }
  });

  it('resolveWindowsDirectLaunch preserves $&, $$, and $\' replacement-pattern characters in batch directory paths', () => {
    const dir = makeTempDir('leaf-winshim-dollar-');
    const trickyDir = path.join(dir, "tools-$&-$$-$'-bin");
    fs.mkdirSync(trickyDir, { recursive: true });
    const targetJs = path.join(trickyDir, 'cli.js');
    fs.writeFileSync(targetJs, 'console.log("ok");\n', 'utf8');
    const shimDp0 = path.join(trickyDir, 'demo-dp0.cmd');
    fs.writeFileSync(shimDp0, `@ECHO off\r\n"%dp0%\\cli.js" %*\r\n`, 'utf8');
    const shimTilde = path.join(trickyDir, 'demo-tilde.cmd');
    fs.writeFileSync(shimTilde, `@ECHO off\r\n"%~dp0\\cli.js" %*\r\n`, 'utf8');

    for (const shimCmd of [shimDp0, shimTilde]) {
      const resolved = resolveWindowsDirectLaunch(shimCmd, ['--version'], {
        platform: 'win32',
        env: {},
        strictBatchResolution: true,
      });
      assert.equal(resolved.resolvedVia, 'npm-js-shim');
      assert.equal(resolved.usedShimResolution, true);
      assert.equal(resolved.args[0], targetJs);
      assert.equal(resolved.args[1], '--version');
    }
  });

  it('Win P0-2: isWindowsExecutableFile and lookPath support WindowsApps reparse aliases and automatic .ps1 PATHEXT fallback', () => {
    assert.equal(isWindowsAppsPath('C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe'), true);
    assert.equal(isWindowsAppsPath('/tmp/Microsoft/WindowsApps/codex.exe'), true);
    assert.equal(isWindowsAppsPath('C:\\Program Files\\nodejs\\node.exe'), false);

    // Simulated WindowsApps reparse-point errors (ENOENT/EACCES/EINVAL/EPERM) fall back to lstatSync
    for (const code of ['ENOENT', 'EACCES', 'EINVAL', 'EPERM']) {
      let lstatCalled = false;
      const err = Object.assign(new Error(code), { code });
      const ok = isWindowsExecutableFile('C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe', {
        statSync: () => { throw err; },
        lstatSync: () => {
          lstatCalled = true;
          return { isDirectory: () => false };
        },
      });
      assert.equal(ok, true, `expected WindowsApps ${code} to fall back to lstatSync`);
      assert.equal(lstatCalled, true);
    }

    // Outside WindowsApps, ENOENT/ENOTDIR must NOT fall back to lstatSync
    for (const code of ['ENOENT', 'ENOTDIR']) {
      let lstatCalled = false;
      const err = Object.assign(new Error(code), { code });
      const ok = isWindowsExecutableFile('C:\\tools\\missing.exe', {
        statSync: () => { throw err; },
        lstatSync: () => {
          lstatCalled = true;
          return { isDirectory: () => false };
        },
      });
      assert.equal(ok, false);
      assert.equal(lstatCalled, false);
    }

    // Directory under WindowsApps is never treated as executable
    assert.equal(
      isWindowsExecutableFile('C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\subdir', {
        statSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
        lstatSync: () => ({ isDirectory: () => true }),
      }),
      false,
    );

    const tmp = fs.realpathSync(makeTempDir('leaf-win-p02-'));
    const winAppsDir = path.join(tmp, 'Microsoft', 'WindowsApps');
    const toolsDir = path.join(tmp, 'tools');
    fs.mkdirSync(winAppsDir, { recursive: true });
    fs.mkdirSync(toolsDir, { recursive: true });

    // Real Windows 11 PATHEXT omits .PS1; lookPath must still find .ps1 fallback while preferring .cmd/.exe
    const onlyPs1 = path.join(toolsDir, 'onlyps.ps1');
    fs.writeFileSync(onlyPs1, 'Write-Output "ok"\r\n', 'utf8');
    const bothCmd = path.join(toolsDir, 'both.cmd');
    const bothPs1 = path.join(toolsDir, 'both.ps1');
    fs.writeFileSync(bothCmd, '@echo off\r\n', 'utf8');
    fs.writeFileSync(bothPs1, 'Write-Output "ps1"\r\n', 'utf8');

    const win11Env: NodeJS.ProcessEnv = { PATH: `${winAppsDir};${toolsDir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    assert.equal(lookPath('onlyps', { platform: 'win32', env: win11Env }), onlyPs1);
    assert.equal(lookPath('both', { platform: 'win32', env: win11Env }), bothCmd);

    if (process.platform !== 'win32') {
      // Dangling symlink under WindowsApps reproduces statSync ENOENT + lstatSync non-directory
      const aliasExe = path.join(winAppsDir, 'codex.exe');
      const brokenOutside = path.join(toolsDir, 'broken.exe');
      fs.symlinkSync(path.join(tmp, 'nonexistent-msix-target.exe'), aliasExe);
      fs.symlinkSync(path.join(tmp, 'nonexistent-regular-target.exe'), brokenOutside);
      assert.equal(lookPath('codex', { platform: 'win32', env: win11Env }), aliasExe);
      assert.equal(lookPath('broken', { platform: 'win32', env: win11Env }), null);
    }
  });

  it('Win P0-3 & P1-4: defaults allowPs1Fallback=true, parses call/unquoted SET/static --flags, and prefers PATH node.exe over process.execPath', () => {
    const tmp = fs.realpathSync(makeTempDir('leaf-win-p03-'));
    const shimDir = path.join(tmp, 'npm-bin');
    const userNodeDir = path.join(tmp, 'user-node22');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.mkdirSync(userNodeDir, { recursive: true });

    const userNodeExe = path.join(userNodeDir, 'node.exe');
    fs.writeFileSync(userNodeExe, 'MZnode22', 'utf8');
    const cliJs = path.join(shimDir, 'cli.js');
    fs.writeFileSync(cliJs, 'console.log("ok");\n', 'utf8');
    const toolExe = path.join(shimDir, 'tool.exe');
    fs.writeFileSync(toolExe, 'MZtool', 'utf8');

    // 1. allowPs1Fallback defaults to true (and can be explicitly disabled with allowPs1Fallback: false)
    const fallbackCmd = path.join(shimDir, 'unparsed.cmd');
    const fallbackPs1 = path.join(shimDir, 'unparsed.ps1');
    fs.writeFileSync(fallbackCmd, '@echo unparsed\r\n', 'utf8');
    fs.writeFileSync(fallbackPs1, 'Write-Output "ok"\r\n', 'utf8');
    const defaultPs1 = resolveWindowsDirectLaunch(fallbackCmd, ['--v'], {
      platform: 'win32',
      env: { PATH: '', SystemRoot: 'C:\\Windows' },
    });
    assert.equal(defaultPs1.resolvedVia, 'ps1-shim');
    assert.equal(defaultPs1.args.at(-2), fallbackPs1);
    assert.equal(defaultPs1.args.at(-1), '--v');

    assert.throws(
      () =>
        resolveWindowsDirectLaunch(fallbackCmd, ['--v'], {
          platform: 'win32',
          env: { PATH: '', SystemRoot: 'C:\\Windows' },
          allowPs1Fallback: false,
          strictBatchResolution: true,
        }),
      (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'batch_target_unresolved',
    );

    // 2. Unquoted SET + call + static --flags before and after JS target + PATH node.exe priority (P1-4)
    const npmFlagsCmd = path.join(shimDir, 'codex.cmd');
    fs.writeFileSync(
      npmFlagsCmd,
      [
        '@ECHO off',
        'SET dp0=%~dp0',
        'SET _prog=node',
        'SET ENTRY=%dp0%\\cli.js',
        '@call "%_prog%" --no-warnings --max-old-space-size=4096 "%ENTRY%" --stdio %*',
      ].join('\r\n'),
      'utf8',
    );
    const withUserNode = resolveWindowsDirectLaunch(npmFlagsCmd, ['exec', 'hi'], {
      platform: 'win32',
      env: { PATH: userNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      strictBatchResolution: true,
    });
    assert.equal(withUserNode.resolvedVia, 'npm-js-shim');
    assert.equal(withUserNode.bin, userNodeExe);
    assert.deepEqual(withUserNode.args, ['--no-warnings', '--max-old-space-size=4096', cliJs, '--stdio', 'exec', 'hi']);

    // Without user node.exe on PATH, falls back to process.execPath
    const withoutUserNode = resolveWindowsDirectLaunch(npmFlagsCmd, ['exec'], {
      platform: 'win32',
      env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      strictBatchResolution: true,
    });
    assert.equal(withoutUserNode.bin, process.execPath);
    assert.deepEqual(withoutUserNode.args, ['--no-warnings', '--max-old-space-size=4096', cliJs, '--stdio', 'exec']);

    // Sibling node.exe still beats PATH node.exe
    const siblingNodeDir = path.join(tmp, 'sibling-bin');
    fs.mkdirSync(siblingNodeDir, { recursive: true });
    const siblingNodeExe = path.join(siblingNodeDir, 'node.exe');
    const siblingCliJs = path.join(siblingNodeDir, 'cli.js');
    const siblingCmd = path.join(siblingNodeDir, 'tool.cmd');
    fs.writeFileSync(siblingNodeExe, 'MZsibling', 'utf8');
    fs.writeFileSync(siblingCliJs, 'console.log(1);\n', 'utf8');
    fs.writeFileSync(siblingCmd, '@"%~dp0\\cli.js" %*\r\n', 'utf8');
    const withSiblingNode = resolveWindowsDirectLaunch(siblingCmd, ['--ok'], {
      platform: 'win32',
      env: { PATH: userNodeDir },
    });
    assert.equal(withSiblingNode.bin, siblingNodeExe);

    // Packaged desktop runtime/bin launchers prefer ../node/node.exe over a
    // stale host Node installation on PATH.
    const bundledRuntimeDir = path.join(tmp, 'runtime');
    const bundledBinDir = path.join(bundledRuntimeDir, 'bin');
    const bundledNodeDir = path.join(bundledRuntimeDir, 'node');
    fs.mkdirSync(bundledBinDir, { recursive: true });
    fs.mkdirSync(bundledNodeDir, { recursive: true });
    const bundledNodeExe = path.join(bundledNodeDir, 'node.exe');
    const bundledCliJs = path.join(bundledBinDir, 'leaf.mjs');
    const bundledCmd = path.join(bundledBinDir, 'leaf.cmd');
    fs.writeFileSync(bundledNodeExe, 'MZbundled', 'utf8');
    fs.writeFileSync(bundledCliJs, 'console.log(1);\n', 'utf8');
    fs.writeFileSync(bundledCmd, '@"%LEAF_NODE_BIN%" "%~dp0leaf.mjs" %*\r\n', 'utf8');
    const bundledLaunch = resolveWindowsDirectLaunch(bundledCmd, ['--version'], {
      platform: 'win32',
      env: { PATH: userNodeDir },
      strictBatchResolution: true,
    });
    assert.equal(bundledLaunch.bin, bundledNodeExe);

    // 3. Multi-hop call .cmd -> .exe with static trailing --flag preservation
    const innerCmd = path.join(shimDir, 'inner.cmd');
    const outerCmd = path.join(shimDir, 'outer.cmd');
    fs.writeFileSync(innerCmd, '@"%~dp0\\tool.exe" --inner-flag=1 %*\r\n', 'utf8');
    fs.writeFileSync(outerCmd, '@echo off\r\ncall "%~dp0\\inner.cmd" --outer-flag %*\r\n', 'utf8');
    const chained = resolveWindowsDirectLaunch(outerCmd, ['run'], {
      platform: 'win32',
      env: { PATH: shimDir },
      strictBatchResolution: true,
    });
    assert.equal(chained.resolvedVia, 'exe-shim');
    assert.equal(chained.bin, toolExe);
    assert.deepEqual(chained.args, ['--inner-flag=1', '--outer-flag', 'run']);

    // 4. Rejects unsafe metacharacters in flags (must not silently strip or inject)
    const unsafeFlagCmd = path.join(shimDir, 'unsafe.cmd');
    fs.writeFileSync(unsafeFlagCmd, 'node --bad=1&whoami "%~dp0\\cli.js" %*\r\n', 'utf8');
    assert.throws(
      () =>
        resolveWindowsDirectLaunch(unsafeFlagCmd, [], {
          platform: 'win32',
          env: { PATH: '' },
          allowPs1Fallback: false,
          strictBatchResolution: true,
        }),
      (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'batch_target_unresolved',
    );

    // 5. Bare command lookup resolves .ps1-only shims even under default Win11 PATHEXT
    const barePs1 = path.join(shimDir, 'bareps.ps1');
    fs.writeFileSync(barePs1, 'Write-Output "bare"\r\n', 'utf8');
    const barePs1Spec = resolveWindowsDirectLaunch('bareps', ['hello'], {
      platform: 'win32',
      env: { PATH: shimDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: 'C:\\Windows' },
    });
    assert.equal(barePs1Spec.resolvedVia, 'ps1-shim');
    assert.equal(barePs1Spec.args.at(-2), barePs1);
    assert.equal(barePs1Spec.args.at(-1), 'hello');
  });

  it('resolves npm .cmd shims on win32 and passes through untouched on POSIX', () => {
    const tmpDir = makeTempDir('leaf-plat-shim-');
    const jsTarget = path.join(tmpDir, 'cli.js');
    const cmdShim = path.join(tmpDir, 'tool.cmd');
    fs.writeFileSync(jsTarget, '// stub', 'utf8');
    fs.writeFileSync(cmdShim, '@echo off\r\n"%dp0%\\cli.js" %*\r\n', 'utf8');

    const posixRes = resolveWindowsDirectLaunch(cmdShim, ['--version'], 'linux');
    assert.equal(posixRes.usedShimResolution, false);
    assert.equal(posixRes.bin, cmdShim);

    const winRes = resolveWindowsDirectLaunch(cmdShim, ['--version'], 'win32');
    assert.equal(winRes.usedShimResolution, true);
    assert.equal(winRes.bin, process.execPath);
    assert.deepEqual(winRes.args, [jsTarget, '--version']);
  });

  it('strips Windows \\\\?\\ long-path prefix using UTF-16 code-unit length (CJK-safe)', () => {
    assert.equal(stripWindowsLongPathPrefix('\\\\?\\C:\\Users\\张三\\AppData\\Local\\leaf'), 'C:\\Users\\张三\\AppData\\Local\\leaf');
    assert.equal(stripWindowsLongPathPrefix('\\\\?\\UNC\\server\\share\\file.txt'), '\\\\server\\share\\file.txt');
    const veryLong = `\\\\?\\C:\\${'a'.repeat(265)}`;
    assert.equal(stripWindowsLongPathPrefix(veryLong), veryLong);
  });

  it('preserves argv[0] basename when resolving multi-call shim symlinks (volta-shim / mise)', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink multi-call shim resolution test requires POSIX');
      return;
    }
    const tmp = makeTempDir('leaf-shim-canon-');
    const realShim = path.join(tmp, 'mise');
    const linkCodex = path.join(tmp, 'codex');
    fs.writeFileSync(realShim, '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync(realShim, linkCodex);
    const resolved = resolveCanonicalBinPath(linkCodex);
    assert.equal(path.basename(resolved), 'codex');
  });

  it('resolves Windows .cmd JS shims, multi-hop .cmd chains, .exe shims, .ps1 fallback, and guards 32KB argv limit', () => {
    const tmp = stripWindowsLongPathPrefix(fs.realpathSync(makeTempDir('leaf-win-shim-')));
    const jsTarget = path.join(tmp, 'cli.mjs');
    fs.writeFileSync(jsTarget, 'console.log("ok");\n');

    const npmCmd = path.join(tmp, 'tool.cmd');
    fs.writeFileSync(npmCmd, `@ECHO off\r\n"%dp0%\\cli.mjs" %*\r\n`);
    const npmResolved = resolveWindowsDirectLaunch(npmCmd, ['--flag'], { platform: 'win32' });
    assert.equal(npmResolved.usedShimResolution, true);
    assert.equal(npmResolved.resolvedVia, 'npm-js-shim');
    assert.equal(npmResolved.bin, process.execPath);
    assert.deepEqual(npmResolved.args, [jsTarget, '--flag']);

    // Bare command name (e.g., "tool" -> PATH lookup -> tool.cmd -> node.exe cli.mjs)
    const bareResolved = resolveWindowsDirectLaunch('tool', ['--bare'], {
      platform: 'win32',
      env: { PATH: tmp, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    });
    assert.equal(bareResolved.usedShimResolution, true);
    assert.equal(bareResolved.resolvedVia, 'npm-js-shim');
    assert.equal(bareResolved.bin, process.execPath);
    assert.deepEqual(bareResolved.args, [jsTarget, '--bare']);

    // 2-hop Yarn forwarding shim
    const hopCmd = path.join(tmp, 'hop.cmd');
    fs.writeFileSync(hopCmd, `@"%~dp0\\tool.cmd" %*\r\n`);
    const hopResolved = resolveWindowsDirectLaunch(hopCmd, ['arg1'], { platform: 'win32' });
    assert.equal(hopResolved.resolvedVia, 'npm-js-shim');
    assert.deepEqual(hopResolved.args, [jsTarget, 'arg1']);

    // Unresolved .cmd in strict mode must fail-closed
    const unknownCmd = path.join(tmp, 'unknown.cmd');
    fs.writeFileSync(unknownCmd, '@echo hello\r\n');
    assert.throws(
      () => resolveWindowsDirectLaunch(unknownCmd, [], { platform: 'win32', strictBatchResolution: true }),
      (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'batch_target_unresolved',
    );

    // Controlled .ps1 fallback when sibling exists and allowPs1Fallback=true (uses -File, never -Command)
    const ps1File = path.join(tmp, 'unknown.ps1');
    fs.writeFileSync(ps1File, 'Write-Output "hi"\r\n');
    const ps1Resolved = resolveWindowsDirectLaunch(unknownCmd, ['x', '$(whoami);'], {
      platform: 'win32',
      allowPs1Fallback: true,
    });
    assert.equal(ps1Resolved.resolvedVia, 'ps1-shim');
    assert.ok(!ps1Resolved.args.includes('-Command'));
    assert.deepEqual(ps1Resolved.args, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      ps1File,
      'x',
      '$(whoami);',
    ]);

    // 32KB argv guard
    const hugeArg = 'x'.repeat(33_000);
    assert.ok(estimateWindowsCmdLineChars('node.exe', [hugeArg]) > 32_000);
    assert.throws(
      () => resolveWindowsDirectLaunch('node.exe', [hugeArg], { platform: 'win32' }),
      (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'argv_limit_exceeded',
    );
  });

  it('validates env capture frame roundtrip, duplicate-key rejection, and harness discovery', async () => {
    const nonce = 'test-nonce-123';
    const frame = formatEnvCaptureFrame(nonce, { PATH: '/usr/bin', FOO: 'bar=baz' });
    assert.deepEqual(parseEnvCaptureFrame(frame, nonce), { PATH: '/usr/bin', FOO: 'bar=baz' });
    assert.equal(parseEnvCaptureFrame(frame, 'wrong-nonce'), null);
    assert.equal(parseEnvCaptureFrame(`LEAF-ENV1 ${nonce}\nA=1\0A=2\nLEAF-ENV1-END ${nonce}\n`, nonce), null);

    // lookPath + discoverCliHarnesses find node or a fixture binary
    const tmp = makeTempDir('leaf-lookpath-');
    const dummy = path.join(tmp, 'fake-cli');
    fs.writeFileSync(dummy, '#!/bin/sh\n', { mode: 0o755 });
    if (process.platform !== 'win32') {
      assert.ok(lookPath('fake-cli', { env: { PATH: tmp } })?.endsWith('fake-cli'));
      const discovered = discoverCliHarnesses({ env: { PATH: tmp }, names: ['fake-cli', 'definitely-not-installed-xyz'] });
      assert.equal(discovered[0]?.found, true);
      assert.equal(discovered[1]?.found, false);
    }

    // Async fs-retry helpers
    const src = path.join(tmp, 'a.txt');
    const dst = path.join(tmp, 'b.txt');
    fs.writeFileSync(src, 'hello');
    await renameWithRetry(src, dst);
    assert.equal(fs.readFileSync(dst, 'utf8'), 'hello');
    await rmWithRetry(dst);
    assert.equal(fs.existsSync(dst), false);
  });

  it('readPathEnv and resolveShellCommand preserve Windows system dirs under mixed Path/PATH inputs without affecting POSIX', () => {
    // Mixed Path + PATH on win32 merges all case variants with case-insensitive deduplication
    assert.equal(
      readPathEnv(
        {
          Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\',
          PATH: 'C:\\Users\\leaf\\bin;c:\\windows\\system32\\',
        },
        'win32',
      ),
      'C:\\Users\\leaf\\bin;c:\\windows\\system32\\;C:\\WINDOWS;C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\',
    );
    // Empty PATH must not shadow populated Path on win32
    assert.equal(
      readPathEnv({ PATH: '', Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS' }, 'win32'),
      'C:\\WINDOWS\\system32;C:\\WINDOWS',
    );
    // POSIX stays strictly case-sensitive on exact PATH
    assert.equal(readPathEnv({ Path: '/should/not/be/read', PATH: '/usr/bin:/bin' }, 'linux'), '/usr/bin:/bin');
    assert.equal(readPathEnv({ Path: '/should/not/be/read' }, 'linux'), '');

    // resolveShellCommand finds powershell.exe even when PATH is empty or split across Path/PATH
    const tmp = makeTempDir('leaf-win-path-shell-');
    const dir = fs.realpathSync(tmp);
    const customDir = path.join(dir, 'custom');
    const psDir = path.join(dir, 'ps');
    fs.mkdirSync(customDir);
    fs.mkdirSync(psDir);
    const psExe = path.join(psDir, 'powershell.exe');
    fs.writeFileSync(psExe, '');

    const fromEmptyUpper = resolveShellCommand('where powershell', {
      platform: 'win32',
      env: { PATH: '', Path: psDir },
    });
    assert.equal(fromEmptyUpper.bin, psExe);

    const fromMixed = resolveShellCommand('where powershell', {
      platform: 'win32',
      env: { PATH: customDir, Path: psDir },
    });
    assert.equal(fromMixed.bin, psExe);

    // Lowercase comspec fallback still works when neither pwsh nor powershell is on Path
    const lowerComspec = resolveShellCommand('echo hi', {
      platform: 'win32',
      env: { PATH: customDir, comspec: 'C:\\WINDOWS\\system32\\cmd.exe' },
    });
    assert.equal(lowerComspec.bin, 'C:\\WINDOWS\\system32\\cmd.exe');
  });

  it('discovers macOS scutil --proxy and Windows Internet Settings system proxy fallbacks without clobbering explicit proxy vars', async () => {
    clearEnvDiscoveryCache();

    // 1. macOS scutil --proxy parser ignores __SCOPED__ inactive interface overrides and parses HTTP/HTTPS/SOCKS + ExceptionsList
    const scutilClashOutput = [
      '<dictionary> {',
      '  ExceptionsList : <array> {',
      '    0 : *.local',
      '    1 : 169.254/16',
      '  }',
      '  FTPPassive : 1',
      '  HTTPEnable : 1',
      '  HTTPPort : 7890',
      '  HTTPProxy : 127.0.0.1',
      '  HTTPSEnable : 1',
      '  HTTPSPort : 7890',
      '  HTTPSProxy : 127.0.0.1',
      '  SOCKSEnable : 1',
      '  SOCKSPort : 7891',
      '  SOCKSProxy : 127.0.0.1',
      '  __SCOPED__ : <dictionary> {',
      '    en0 : <dictionary> {',
      '      HTTPEnable : 0',
      '      HTTPSEnable : 0',
      '      SOCKSEnable : 0',
      '    }',
      '  }',
      '}',
    ].join('\n');
    const macParsed = parseMacOsScutilProxyOutput(scutilClashOutput, 'corp.internal');
    assert.equal(macParsed.hasProxy, true);
    assert.equal(macParsed.source, 'macos_scutil');
    assert.equal(macParsed.httpProxy, 'http://127.0.0.1:7890');
    assert.equal(macParsed.httpsProxy, 'http://127.0.0.1:7890');
    assert.equal(macParsed.allProxy, 'socks5://127.0.0.1:7891');
    assert.equal(macParsed.noProxy, 'corp.internal,*.local,169.254/16,127.0.0.1,localhost,::1');

    // SOCKS-only macOS system proxy (with IPv6 host ::1) falls back HTTP/HTTPS to socks5://[::1]:1080
    const scutilSocksOnly = [
      '<dictionary> {',
      '  HTTPEnable : 0',
      '  HTTPSEnable : 0',
      '  SOCKSEnable : 1',
      '  SOCKSPort : 1080',
      '  SOCKSProxy : ::1',
      '}',
    ].join('\n');
    const macSocks = parseMacOsScutilProxyOutput(scutilSocksOnly);
    assert.equal(macSocks.hasProxy, true);
    assert.equal(macSocks.httpProxy, 'socks5://[::1]:1080');
    assert.equal(macSocks.httpsProxy, 'socks5://[::1]:1080');
    assert.equal(macSocks.allProxy, 'socks5://[::1]:1080');

    // Disabled scutil --proxy yields hasProxy=false
    const macDisabled = parseMacOsScutilProxyOutput('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n}\n');
    assert.equal(macDisabled.hasProxy, false);
    assert.equal(macDisabled.source, 'none');

    // 2. Windows Registry Internet Settings: single host:port, per-protocol scheme=host:port, and ProxyEnable=0x0 guard
    const winSingleReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    MigrateProxy    REG_DWORD    0x1',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    localhost;192.168.*;*.corp.local;<local>',
    ].join('\r\n');
    const winSingle = parseWindowsInternetSettingsProxyOutput(winSingleReg);
    assert.equal(winSingle.hasProxy, true);
    assert.equal(winSingle.source, 'windows_registry');
    assert.equal(winSingle.httpProxy, 'http://127.0.0.1:7890');
    assert.equal(winSingle.httpsProxy, 'http://127.0.0.1:7890');
    assert.equal(winSingle.allProxy, undefined);
    assert.equal(winSingle.noProxy, 'localhost,192.168.*,*.corp.local,127.0.0.1,::1');

    const winMultiReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892',
    ].join('\r\n');
    const winMulti = parseWindowsInternetSettingsProxyOutput(winMultiReg);
    assert.equal(winMulti.hasProxy, true);
    assert.equal(winMulti.httpProxy, 'http://127.0.0.1:7890');
    assert.equal(winMulti.httpsProxy, 'http://127.0.0.1:7891');
    assert.equal(winMulti.allProxy, 'socks5://127.0.0.1:7892');

    const winDisabledReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x0',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
    ].join('\r\n');
    assert.equal(parseWindowsInternetSettingsProxyOutput(winDisabledReg).hasProxy, false);

    // 3. Zero impact & zero subprocess probes when explicit proxy variables already exist
    assert.equal(hasExplicitProxyEnv({ NO_PROXY: '127.0.0.1,localhost' }, 'darwin'), false);
    assert.equal(hasExplicitProxyEnv({ HTTPS_PROXY: 'http://explicit:8888' }, 'darwin'), true);
    assert.equal(hasExplicitProxyEnv({ http_proxy: 'http://explicit:8888' }, 'darwin'), true);
    assert.equal(hasExplicitProxyEnv({ Https_Proxy: 'http://explicit-win:8888' }, 'win32'), true);

    let probeCount = 0;
    const explicitBase: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HTTPS_PROXY: 'http://explicit-user-proxy:9090',
    };
    const untouched = await resolveEnvWithSystemProxyFallback(explicitBase, {
      platform: 'darwin',
      scutilRunner: async () => {
        probeCount += 1;
        return scutilClashOutput;
      },
    });
    assert.equal(untouched, explicitBase, 'must return baseEnv untouched when explicit proxy exists');
    assert.equal(probeCount, 0, 'must not spawn scutil when explicit proxy exists');

    // 4. Hydrates darwin and win32 environments when no explicit proxy env is set
    const macHydrated = await resolveEnvWithSystemProxyFallback(
      { PATH: '/usr/bin:/bin', NO_PROXY: 'intranet.example' },
      {
        platform: 'darwin',
        scutilRunner: async () => scutilClashOutput,
      },
    );
    assert.equal(macHydrated.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(macHydrated.http_proxy, 'http://127.0.0.1:7890');
    assert.equal(macHydrated.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(macHydrated.https_proxy, 'http://127.0.0.1:7890');
    assert.equal(macHydrated.ALL_PROXY, 'socks5://127.0.0.1:7891');
    assert.equal(macHydrated.all_proxy, 'socks5://127.0.0.1:7891');
    assert.ok(macHydrated.NO_PROXY?.includes('intranet.example'));
    assert.ok(macHydrated.NO_PROXY?.includes('127.0.0.1'));

    const winHydrated = await resolveEnvWithSystemProxyFallback(
      { Path: 'C:\\Windows\\System32', no_proxy: 'dev.internal' },
      {
        platform: 'win32',
        oemCodePage: '936',
        regQueryRunner: async (key) => {
          assert.equal(key, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings');
          return Buffer.from(winSingleReg, 'ascii');
        },
      },
    );
    assert.equal(winHydrated.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(winHydrated.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(winHydrated.no_proxy, undefined, 'win32 normalizes alternate-case no_proxy into NO_PROXY');
    assert.ok(winHydrated.NO_PROXY?.includes('dev.internal'));
    assert.ok(winHydrated.NO_PROXY?.includes('192.168.*'));

    // Linux / unsupported platform degrades safely with hasProxy=false
    const linuxDiscovered = await discoverSystemProxy({ PATH: '/usr/bin' }, { platform: 'linux' });
    assert.equal(linuxDiscovered.hasProxy, false);
    assert.equal(linuxDiscovered.source, 'none');

    // PowerShell env capture command includes Internet Settings fallback when proxy keys are requested
    const psProxyCmd = buildWindowsPowerShellEnvCaptureCommand('__LEAF_PS_PROXY__', ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']);
    assert.ok(psProxyCmd.includes('Internet Settings'));
    assert.ok(psProxyCmd.includes('ProxyEnable'));
    assert.ok(psProxyCmd.includes('ProxyServer'));

    if (process.platform !== 'win32') {
      const tmp = makeTempDir('leaf-scutil-shell-');
      const fakeSh = path.join(tmp, 'sh');
      const fakeEntry = path.join(tmp, 'fake-leaf.mjs');
      fs.writeFileSync(
        fakeEntry,
        [
          "import net from 'node:net';",
          'const args = process.argv.slice(2);',
          "const nonce = args[args.indexOf('--nonce') + 1];",
          "const sock = args[args.indexOf('--sock') + 1];",
          "const frame = `LEAF-ENV1 ${nonce}\\nPATH=/opt/homebrew/bin:/usr/bin\\nLEAF-ENV1-END ${nonce}\\n`;",
          'const c = net.createConnection(sock, () => c.end(frame, "utf8"));',
        ].join('\n'),
        { mode: 0o755 },
      );
      fs.writeFileSync(
        fakeSh,
        ['#!/bin/sh', 'while [ "$#" -gt 0 ]; do if [ "$1" = "-c" ]; then eval "$2"; exit $?; fi; shift; done'].join('\n'),
        { mode: 0o755 },
      );
      fs.chmodSync(fakeSh, 0o755);

      const captured = await capturePosixLoginShellEnv({
        leafEntryPath: fakeEntry,
        shellPath: fakeSh,
        env: { HOME: tmp, PATH: '/usr/bin:/bin' },
        platform: 'darwin',
        scutilRunner: async () => scutilClashOutput,
        timeoutMs: 5_000,
      });
      assert.ok(captured !== null);
      assert.equal(captured!.HTTP_PROXY, 'http://127.0.0.1:7890');
      assert.equal(captured!.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(captured!.ALL_PROXY, 'socks5://127.0.0.1:7891');
      assert.ok(captured!.NO_PROXY?.includes('127.0.0.1'));
    }
  });

  it('preserves non-Node .exe interpreters (Bun/Electron), wraps unresolved .cmd shims via verbatim cmd.exe, and guards CR/LF/8191 limits', async () => {
    const { isPrewrappedWindowsCmdShim } = await import('../src/process-envelope.ts');
    const tmp = makeTempDir('leaf-win-cmd-shim-');
    try {
      // 1. Bun-installed .cmd shim without unconsumed SET vars resolves directly to bun.exe (NEVER swapped to node.exe)
      const bunExe = path.join(tmp, 'bun.exe');
      const bunCliJs = path.join(tmp, 'cli.js');
      const bunShim = path.join(tmp, 'opencode.cmd');
      fs.writeFileSync(bunExe, 'MZ', { mode: 0o755 });
      fs.writeFileSync(bunCliJs, '// cli\n', 'utf8');
      fs.writeFileSync(bunShim, '@echo off\r\n"%~dp0\\bun.exe" "%~dp0\\cli.js" %*\r\n', 'utf8');
      const bunLaunch = resolveWindowsDirectLaunch(bunShim, ['run', '--format', 'json'], {
        platform: 'win32',
        env: { PATH: tmp, SystemRoot: 'C:\\Windows' },
      });
      assert.equal(bunLaunch.resolvedVia, 'exe-shim');
      assert.equal(bunLaunch.bin, bunExe);
      assert.deepEqual(bunLaunch.args, [bunCliJs, 'run', '--format', 'json']);

      // 2. Electron IDE .cmd shim with `set ELECTRON_RUN_AS_NODE=1` falls back to verbatim cmd-shim
      //    so neither `Antigravity.exe` is swapped to `node.exe` nor `ELECTRON_RUN_AS_NODE=1` is lost.
      const ideRoot = path.join(tmp, 'ide');
      const ideBinDir = path.join(ideRoot, 'bin');
      const ideScriptDir = path.join(ideRoot, 'resources', 'app', 'out');
      fs.mkdirSync(ideBinDir, { recursive: true });
      fs.mkdirSync(ideScriptDir, { recursive: true });
      const electronExe = path.join(ideRoot, 'Antigravity.exe');
      const ideCliJs = path.join(ideScriptDir, 'cli.js');
      const agyCmd = path.join(ideBinDir, 'agy.cmd');
      fs.writeFileSync(electronExe, 'MZ', { mode: 0o755 });
      fs.writeFileSync(ideCliJs, '// agy cli\n', 'utf8');
      fs.writeFileSync(
        agyCmd,
        '@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\Antigravity.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\r\n',
        'utf8',
      );
      const electronLaunch = resolveWindowsDirectLaunch(agyCmd, ['--input-format', 'stream-json'], {
        platform: 'win32',
        env: { PATH: ideBinDir, SystemRoot: 'C:\\Windows' },
      });
      assert.equal(electronLaunch.resolvedVia, 'cmd-shim');
      assert.equal(electronLaunch.bin, 'C:\\Windows\\System32\\cmd.exe');
      assert.equal(electronLaunch.windowsVerbatimArguments, true);
      assert.equal(isPrewrappedWindowsCmdShim(electronLaunch.bin, electronLaunch.args), true);
      assert.throws(
        () =>
          resolveWindowsDirectLaunch(agyCmd, [], {
            platform: 'win32',
            env: { PATH: ideBinDir, SystemRoot: 'C:\\Windows' },
            strictBatchResolution: true,
          }),
        (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'batch_target_unresolved',
      );

      // 3. Volta / custom .cmd wrapper without sibling .ps1 wraps via cmd.exe /d /s /c with double-pass `^` escaping
      const voltaShim = path.join(tmp, 'codex.cmd');
      fs.writeFileSync(voltaShim, '@echo off\r\n"%VOLTA_HOME%\\volta-shim.exe" %*\r\n', 'utf8');
      const dangerousArg = 'a&b|c<d>e%PATH%!BANG!"quote"';
      const voltaLaunch = resolveWindowsDirectLaunch(voltaShim, [dangerousArg], {
        platform: 'win32',
        env: { PATH: tmp, COMSPEC: 'D:\\WinSys\\System32\\cmd.exe' },
      });
      assert.equal(voltaLaunch.resolvedVia, 'cmd-shim');
      assert.equal(voltaLaunch.bin, 'D:\\WinSys\\System32\\cmd.exe');
      assert.equal(voltaLaunch.windowsVerbatimArguments, true);
      assert.deepEqual(voltaLaunch.args.slice(0, 3), ['/d', '/s', '/c']);
      const escapedArg = escapeWindowsShimArgument(dangerousArg);
      assert.ok(voltaLaunch.args[3]!.includes(escapedArg));
      // Every cmd.exe metacharacter in the argument must be double-escaped (`^^^`) for two cmd passes
      for (const meta of ['&', '|', '<', '>', '%', '!']) {
        assert.ok(escapedArg.includes(`^^^${meta}`), `expected double-pass ^ escape for ${meta} in ${escapedArg}`);
      }

      // 4. Rejects CR / LF / NUL injection and > 8191-char cmd.exe command lines fail-closed
      for (const badArg of ['line1\nline2', 'line1\rline2', 'nul\0byte']) {
        assert.throws(
          () => resolveWindowsDirectLaunch(voltaShim, [badArg], { platform: 'win32', env: { PATH: tmp } }),
          (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'batch_unsafe_arguments',
        );
      }
      assert.throws(
        () =>
          resolveWindowsDirectLaunch(voltaShim, ['x'.repeat(WINDOWS_CMD_EXE_MAX_CHARS)], {
            platform: 'win32',
            env: { PATH: tmp },
          }),
        (err: unknown) => err instanceof WindowsLaunchError && err.reason === 'argv_limit_exceeded',
      );

      // 5. prepareWindowsOarProbe never drops unsigned node.exe into %TEMP%,
      // preserves @botiverse/oar parseWindowsShim direct spawn, and buildWindowsPowerShellEnvCaptureCommand
      // pre-syncs Machine/User vars before expanding REG_EXPAND_SZ %VAR% segments.
      const { prepareWindowsOarProbe } = await import('../src/windows-shim.ts');
      const ps1Cli = path.join(tmp, 'claude.ps1');
      fs.writeFileSync(ps1Cli, 'Write-Output "ok"\r\n', 'utf8');
      const probe = await prepareWindowsOarProbe(
        'claude',
        { PATH: 'C:\\Tools\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' },
        { platform: 'win32', candidate: ps1Cli },
      );
      assert.ok(probe, 'expected prepareWindowsOarProbe handle for .ps1 candidate');
      try {
        const probeDir = path.dirname(probe.command);
        assert.equal(
          fs.existsSync(path.join(probeDir, 'node.exe')),
          false,
          'F-04: prepareWindowsOarProbe must never link or copy node.exe into %TEMP%',
        );
        assert.equal(probe.installEnv.LEAF_OAR_PROBE_NODE, process.execPath);
        assert.equal(probe.installEnv.LEAF_OAR_PROBE_SCRIPT, path.join(probeDir, 'probe.cjs'));
        assert.ok(
          (probe.installEnv.PATH ?? '').includes(path.dirname(process.execPath)),
          'installEnv.PATH must include current Node directory fallback',
        );
        const cmdText = fs.readFileSync(probe.command, 'utf8');
        assert.equal(cmdText.includes('node.exe'), false, '.cmd shim must not invoke %~dp0node.exe');
        assert.ok(cmdText.includes('"%LEAF_OAR_PROBE_NODE%" "%LEAF_OAR_PROBE_SCRIPT%"'));
        assert.ok(cmdText.includes('(node "%~dp0probe.cjs" %*)'));

        const { pathToFileURL } = await import('node:url');
        const oarShimModuleUrl = pathToFileURL(
          path.resolve(
            import.meta.dirname,
            '../../../node_modules/@botiverse/oar/dist/shared/executable/windows-shim.js',
          ),
        ).href;
        const { parseWindowsShim } = await import(oarShimModuleUrl);
        const cjkShimPath = 'C:\\Users\\张三\\AppData\\Local\\Temp\\leaf-cli-probe-cjk\\claude.cmd';
        const parsedOar = parseWindowsShim(cjkShimPath, cmdText, () => false);
        assert.deepEqual(parsedOar, {
          command: 'node',
          prefixArgs: ['C:\\Users\\张三\\AppData\\Local\\Temp\\leaf-cli-probe-cjk\\probe.cjs'],
        });
      } finally {
        await probe[Symbol.asyncDispose]();
      }

      const f08Cmd = buildWindowsPowerShellEnvCaptureCommand('__LEAF_F08__', ['VOLTA_HOME', 'SCOOP']);
      assert.ok(f08Cmd.includes('GetEnvironmentVariables($__scope)'));
      assert.ok(f08Cmd.includes('DoNotExpandEnvironmentNames'));
      assert.ok(f08Cmd.includes('[Environment]::ExpandEnvironmentVariables'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

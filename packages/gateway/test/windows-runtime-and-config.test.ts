import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadGatewayConfig, parseWorkFileRoots, resolveDbDir, splitWorkFileRoots } from '../src/config.ts';
import {
  DEFAULT_LOCAL_DELIVERABLE_HOST,
  canonicalizeDeliverablePath,
  extractFileLinksFromText,
  extractFilesFromNoteMeta,
  isWithinRoot,
  resolveSafeWorkFilePath,
} from '../src/deliverables.ts';
import {
  resolveCliOnboardingActionSpec,
  sanitizeOnboardingActionEnv,
} from '../src/routes/onboarding-cli-actions.ts';
import { resolveEnvHomeDir } from '../src/routes/onboarding.ts';
import { resolveStateDbFilePath, runGit, type ExecProbeFn } from '../src/routes/resources.ts';
import { resolveHomeDirFromEnv } from '../src/routes/settings.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe('Windows drive-letter colon & cross-platform LEAF_WORK_FILE_ROOTS parsing', () => {
  it('preserves single Windows drive path without splitting on C:', () => {
    assert.deepEqual(splitWorkFileRoots('C:\\Users\\alice\\work'), ['C:\\Users\\alice\\work']);
    assert.deepEqual(splitWorkFileRoots('D:/projects/leaf'), ['D:/projects/leaf']);
  });

  it('splits POSIX colon/comma/semicolon path lists cleanly', () => {
    assert.deepEqual(splitWorkFileRoots('/a:/b,/c;/d'), ['/a', '/b', '/c', '/d']);
    assert.deepEqual(splitWorkFileRoots('a:b,c'), ['a', 'b', 'c']);
  });

  it('splits Windows semicolon, comma, and colon-separated drive paths without corrupting drive prefixes', () => {
    assert.deepEqual(splitWorkFileRoots('C:\\a;D:\\b,E:/c'), ['C:\\a', 'D:\\b', 'E:/c']);
    assert.deepEqual(splitWorkFileRoots('C:\\Users\\alice\\work:D:\\repos\\leaf'), [
      'C:\\Users\\alice\\work',
      'D:\\repos\\leaf',
    ]);
  });

  it('supports mixed POSIX, Windows drive, long-path prefix, and UNC roots', () => {
    assert.deepEqual(
      splitWorkFileRoots('/tmp/example-workspace/work:C:\\Users\\alice\\work;\\\\?\\D:\\data,\\\\fileserver\\share\\leaf:/opt/deliver'),
      [
        '/tmp/example-workspace/work',
        'C:\\Users\\alice\\work',
        '\\\\?\\D:\\data',
        '\\\\fileserver\\share\\leaf',
        '/opt/deliver',
      ],
    );
  });

  it('parseWorkFileRoots normalizes Windows roots without producing bogus single-letter C root', () => {
    const roots = parseWorkFileRoots({
      LEAF_WORK_FILE_ROOTS: 'C:\\Users\\alice\\work;D:\\repos,E:/deliver',
    });
    assert.ok(roots.includes('C:\\Users\\alice\\work'), `expected C:\\Users\\alice\\work in ${JSON.stringify(roots)}`);
    assert.ok(roots.includes('D:\\repos'), `expected D:\\repos in ${JSON.stringify(roots)}`);
    assert.ok(roots.includes('E:\\deliver'), `expected E:\\deliver in ${JSON.stringify(roots)}`);
    assert.ok(!roots.includes(path.resolve('C')), `must never split C:\\... into bare "C": ${JSON.stringify(roots)}`);
  });

  it('preserves extended-length drive paths, extended-length UNC paths, and standard UNC shares without prepending cwd', () => {
    assert.deepEqual(splitWorkFileRoots('\\\\?\\C:\\work;D:\\data'), ['\\\\?\\C:\\work', 'D:\\data']);
    assert.deepEqual(
      splitWorkFileRoots('\\\\?\\UNC\\example-host\\share\\dir;\\\\example-host\\share\\dir,//example-host/share/dir'),
      ['\\\\?\\UNC\\example-host\\share\\dir', '\\\\example-host\\share\\dir', '//example-host/share/dir'],
    );

    const roots = parseWorkFileRoots({
      LEAF_WORK_FILE_ROOTS: '\\\\?\\C:\\work;D:\\data;\\\\?\\UNC\\example-host\\share\\dir;\\\\example-host\\share\\dir',
    });
    assert.ok(roots.includes('\\\\?\\C:\\work'), `expected \\\\?\\C:\\work in ${JSON.stringify(roots)}`);
    assert.ok(roots.includes('D:\\data'), `expected D:\\data in ${JSON.stringify(roots)}`);
    assert.ok(roots.includes('\\\\?\\UNC\\example-host\\share\\dir'), `expected \\\\?\\UNC\\example-host\\share\\dir in ${JSON.stringify(roots)}`);
    assert.ok(roots.includes('\\\\example-host\\share\\dir'), `expected \\\\example-host\\share\\dir in ${JSON.stringify(roots)}`);
    assert.ok(
      !roots.some((r) => r.includes(process.cwd()) && (r.includes('srv') || r.includes('C:'))),
      `must never prepend process.cwd() to Windows/UNC roots: ${JSON.stringify(roots)}`,
    );
  });

  it('loadGatewayConfig preserves SQLite file: URI verbatim and ignores legacy LEAF_GATEWAY_WORKERS', () => {
    const uri = 'file:/tmp/test.db?immutable=1';
    const cfg = loadGatewayConfig({}, { LEAF_STATE_DB: uri });
    assert.equal(cfg.stateDbPath, uri);
    assert.equal(cfg.tracesDir, path.join('/tmp', 'traces'));
    assert.equal(cfg.settingsPath, path.join('/tmp', 'settings.json'));

    const cfgWithLegacy = loadGatewayConfig({}, { LEAF_STATE_DB: uri, LEAF_GATEWAY_WORKERS: '4' });
    assert.equal(cfgWithLegacy.stateDbPath, uri);
    assert.equal('gatewayWorkers' in cfgWithLegacy, false);
  });
});

describe('Windows paths, URI resolution, runGit windowsHide, USERPROFILE precedence, and one-click install', () => {
  it('extractFileLinksFromText & canonicalizeDeliverablePath support C:\\, C:/, D:\\, ~\\, case-insensitive drives, and non-mac default host', () => {
    assert.equal(DEFAULT_LOCAL_DELIVERABLE_HOST, 'local');

    assert.equal(canonicalizeDeliverablePath('D:\\Projects\\demo\\report.html'), 'D:/Projects/demo/report.html');
    assert.equal(canonicalizeDeliverablePath('d:/Projects/demo/report.html'), 'D:/Projects/demo/report.html');
    assert.equal(canonicalizeDeliverablePath('c:\\Users\\张三\\work\\notes.md'), 'C:/Users/张三/work/notes.md');

    assert.equal(canonicalizeDeliverablePath('C:\\Users\\Alice\\LeafAgent\\deliver\\report.html'), 'local:~/LeafAgent/deliver/report.html');
    assert.equal(canonicalizeDeliverablePath('c:/Users/Alice/LeafAgent/deliver/report.html'), 'local:~/LeafAgent/deliver/report.html');
    assert.equal(canonicalizeDeliverablePath('~\\LeafAgent\\deliver\\report.html'), 'local:~/LeafAgent/deliver/report.html');
    assert.equal(canonicalizeDeliverablePath('mac:~/LeafAgent/deliver/report.html'), 'local:~/LeafAgent/deliver/report.html');
    assert.equal(canonicalizeDeliverablePath('prod-box:~/LeafAgent/deliver/report.html'), 'prod-box:~/LeafAgent/deliver/report.html');

    const text = [
      '![[C:\\Users\\张三\\LeafAgent\\deliver\\report.html]]',
      '[[c:/Users/张三/LeafAgent/deliver/report.html]]',
      '![[D:\\Projects\\demo\\summary.md]]',
      '[[d:/Projects/demo/summary.md]]',
      '![[~\\LeafAgent\\projects\\Master\\chart.png]]',
      '[[mac:~/LeafAgent/deliver/legacy.md]]',
      '[[C:\\Users\\alice.smith\\README]]',
      '[[C:\\Users\\Alice\\.ssh\\id_rsa]]',
      '[[D:\\Projects\\..\\secret.md]]',
    ].join('\n');

    const files = extractFileLinksFromText(text, {});
    assert.deepEqual(
      files.map((f) => ({ name: f.name, format: f.format, canonical: f.deliverable?.path })),
      [
        { name: 'report.html', format: 'html', canonical: 'local:~/LeafAgent/deliver/report.html' },
        { name: 'summary.md', format: 'md', canonical: 'D:/Projects/demo/summary.md' },
        { name: 'chart.png', format: 'image', canonical: 'local:~/LeafAgent/projects/Master/chart.png' },
        { name: 'legacy.md', format: 'md', canonical: 'local:~/LeafAgent/deliver/legacy.md' },
        { name: 'README', format: 'other', canonical: 'C:/Users/alice.smith/README' },
      ],
    );
  });

  it('isWithinRoot performs case-insensitive comparison on Windows drive paths and blocks sibling/cross-drive escapes', () => {
    assert.equal(isWithinRoot('c:\\Users\\Alice\\LeafAgent\\report.html', 'C:\\Users\\Alice\\LeafAgent'), true);
    assert.equal(isWithinRoot('C:/Users/Alice/LeafAgent/sub/a.md', 'c:\\users\\alice\\leafagent'), true);
    assert.equal(isWithinRoot('D:\\Projects\\demo\\a.md', 'D:\\'), true);
    assert.equal(isWithinRoot('d:\\projects\\demo\\a.md', 'D:/Projects'), true);
    assert.equal(isWithinRoot('D:\\Work-other\\a.md', 'D:\\Work'), false);
    assert.equal(isWithinRoot('C:\\Work\\a.md', 'D:\\Work'), false);
    assert.equal(isWithinRoot('D:\\Work\\..\\Secret\\a.md', 'D:\\Work'), false);
    assert.equal(isWithinRoot('/tmp/example-workspace/work/a.md', '/tmp/example-workspace/work'), true);
    assert.equal(isWithinRoot('/tmp/example-workspace/work/sub/../a.md', '/tmp/example-workspace/work'), true);
    assert.equal(isWithinRoot('/tmp/example-workspace/work/../secret/a.md', '/tmp/example-workspace/work'), false);
    assert.equal(isWithinRoot('/tmp/example-workspace/work-other/a.md', '/tmp/example-workspace/work'), false);
  });

  it('resolveSafeWorkFilePath keeps legacy mac:/ and mac:~/ links working alongside local:~/ and deliverables\\...', (t) => {
    const tmp = makeTmpDir('leaf-win-deliv-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const workRoot = path.join(tmp, 'LeafAgent', 'deliver');
    const relDir = path.join(workRoot, 'deliverables', 'I3727');
    fs.mkdirSync(relDir, { recursive: true });
    fs.writeFileSync(path.join(relDir, 'report.html'), '<h1>ok</h1>', 'utf8');

    for (const candidate of [
      'mac:~/LeafAgent/deliver/deliverables/I3727/report.html',
      'local:~/LeafAgent/deliver/deliverables/I3727/report.html',
      'deliverables\\I3727\\report.html',
    ]) {
      const res = resolveSafeWorkFilePath(candidate, { roots: [workRoot], home: tmp });
      assert.equal(res.ok, true, `expected ${candidate} to resolve`);
    }
  });

  it('resolveDbDir and resolveStateDbFilePath decode Windows & POSIX file:/// URIs via fileURLToPath without leading slash bug', () => {
    assert.equal(resolveDbDir('file:///C:/Users/Alice/AppData/Local/leaf/state.db?mode=ro', '/fallback', 'win32'), 'C:\\Users\\Alice\\AppData\\Local\\leaf');
    assert.equal(resolveDbDir('file:///D:/My%20Data/leaf/state.db', '/fallback'), 'D:\\My Data\\leaf');
    assert.equal(resolveDbDir('file:///var/lib/leaf/state.db?cache=shared', '/fallback', 'linux'), '/var/lib/leaf');
    assert.equal(resolveDbDir('file:/tmp/test.db?immutable=1', '/fallback', 'linux'), '/tmp');
    assert.equal(resolveDbDir('file:/C:/Users/Alice/leaf/state.db?immutable=1', '/fallback', 'win32'), 'C:\\Users\\Alice\\leaf');
    assert.equal(resolveDbDir('file:memdb?mode=memory', '/fallback'), '/fallback');
    assert.equal(resolveDbDir('file://evil.host/var/lib/leaf/state.db', '/fallback', 'linux'), '/fallback');
    assert.equal(resolveDbDir('file://evil.host/var/lib/leaf/state.db', '/fallback', 'darwin'), '/fallback');
    assert.equal(resolveDbDir('file://evil.host/C:/Users/Alice/state.db', '/fallback', 'linux'), '/fallback');
    assert.equal(resolveDbDir('file://evil.host/C:/Users/Alice/state.db', '/fallback', 'darwin'), '/fallback');
    assert.equal(resolveDbDir('file://evil.host/C:/Users/Alice/state.db', '/fallback', 'win32'), '\\\\evil.host\\C:\\Users\\Alice');
    assert.equal(resolveDbDir('file://localhost/C:/Users/Alice/state.db', '/fallback', 'linux'), 'C:\\Users\\Alice');
    assert.equal(resolveDbDir('file://server/share/leaf/state.db', '/fallback', 'win32'), '\\\\server\\share\\leaf');
    assert.equal(resolveDbDir(':memory:', '/fallback'), '/fallback');

    assert.equal(resolveStateDbFilePath('file:///C:/Users/Alice/leaf/state.db?mode=ro', 'win32'), 'C:\\Users\\Alice\\leaf\\state.db');
    assert.equal(resolveStateDbFilePath('file:///D:/My%20Work/state.db'), 'D:\\My Work\\state.db');
    assert.equal(resolveStateDbFilePath('file:///tmp/leaf/state.db?cache=shared', 'linux'), '/tmp/leaf/state.db');
    assert.equal(resolveStateDbFilePath('file://evil.host/var/lib/leaf/state.db', 'linux'), null);
    assert.equal(resolveStateDbFilePath('file://evil.host/var/lib/leaf/state.db', 'darwin'), null);
    assert.equal(resolveStateDbFilePath('file://evil.host/C:/Users/Alice/state.db', 'linux'), null);
    assert.equal(resolveStateDbFilePath('file://evil.host/C:/Users/Alice/state.db', 'darwin'), null);
    assert.equal(resolveStateDbFilePath('file://evil.host/C:/Users/Alice/state.db', 'win32'), '\\\\evil.host\\C:\\Users\\Alice\\state.db');
    assert.equal(resolveStateDbFilePath('file://localhost/C:/Users/Alice/state.db', 'linux'), 'C:\\Users\\Alice\\state.db');
    assert.equal(resolveStateDbFilePath('file://server/share/leaf/state.db', 'win32'), '\\\\server\\share\\leaf\\state.db');
    assert.equal(resolveStateDbFilePath(':memory:'), null);
    assert.equal(resolveStateDbFilePath('file:memdb?mode=memory'), null);

    const cfg = loadGatewayConfig({}, {});
    assert.equal(cfg.canonicalDeliverableHost, 'local');
  });

  it('runGit passes windowsHide: true to prevent Windows console flash', async () => {
    let seenOpts: { windowsHide?: boolean; cwd?: string } | undefined;
    const fakeExec: ExecProbeFn = async (_cmd, _args, opts) => {
      seenOpts = opts;
      return { stdout: 'abc1234\n' };
    };
    const out = await runGit('/repo', ['rev-parse', '--short', 'HEAD'], fakeExec);
    assert.equal(out, 'abc1234');
    assert.equal(seenOpts?.windowsHide, true);
    assert.equal(seenOpts?.cwd, '/repo');
  });

  it('onboarding & settings home resolution prefers USERPROFILE over MSYS2/Git Bash HOME on win32', () => {
    const msysEnv: NodeJS.ProcessEnv = { HOME: '/c/Users/Alice', USERPROFILE: 'C:\\Users\\Alice' };
    assert.equal(resolveHomeDirFromEnv(msysEnv, 'win32'), 'C:\\Users\\Alice');
    assert.equal(resolveEnvHomeDir(msysEnv, 'win32'), 'C:\\Users\\Alice');
    assert.equal(resolveHomeDirFromEnv({ HOME: '/c/Users/Alice', UserProfile: 'C:\\Users\\Alice' }, 'win32'), 'C:\\Users\\Alice');
    assert.equal(resolveHomeDirFromEnv({ HOME: 'C:\\Users\\Fallback' }, 'win32'), 'C:\\Users\\Fallback');

    const posixEnv: NodeJS.ProcessEnv = { HOME: '/home/alice', USERPROFILE: 'C:\\Users\\Alice' };
    assert.equal(resolveHomeDirFromEnv(posixEnv, 'linux'), '/home/alice');
    assert.equal(resolveEnvHomeDir(posixEnv, 'darwin'), '/home/alice');
  });

  it('extractFilesFromNoteMeta supports Windows drive/backslash/~\\ paths, derives cross-platform basenames, and blocks trailing \\, .., single-char hosts, and secrets', () => {
    const files = extractFilesFromNoteMeta(
      {
        files: [
          'C:\\Users\\Alice\\LeafAgent\\deliver\\report.html',
          { path: 'D:\\Projects\\demo\\summary.md', kind: 'embed', role: 'result' },
          '~\\LeafAgent\\projects\\Master\\chart.png',
          'deliverables\\I3727\\spec.md',
          'mac:~/LeafAgent/deliver/legacy.md',
          'prod-box:~/LeafAgent/deliver/remote.md',
          'D:\\Projects\\',
          'C:\\',
          '/tmp/example-workspace/work/',
          'D:\\Projects\\..\\secret.md',
          '/tmp/example-workspace/work/../secret.md',
          'deliverables\\..\\secret.md',
          'x:~/LeafAgent/deliver/single-char-host.md',
          'https://example.com/report.html',
          'file:///C:/Users/Alice/report.html',
          'C:\\Users\\Alice\\.ssh\\id_rsa',
          '~\\.ssh\\id_rsa',
        ],
      },
      {},
    );

    assert.deepEqual(
      files.map((f) => ({ name: f.name, format: f.format, canonical: f.deliverable?.path })),
      [
        { name: 'report.html', format: 'html', canonical: 'local:~/LeafAgent/deliver/report.html' },
        { name: 'summary.md', format: 'md', canonical: 'D:/Projects/demo/summary.md' },
        { name: 'chart.png', format: 'image', canonical: 'local:~/LeafAgent/projects/Master/chart.png' },
        { name: 'spec.md', format: 'md', canonical: 'deliverables/I3727/spec.md' },
        { name: 'legacy.md', format: 'md', canonical: 'local:~/LeafAgent/deliver/legacy.md' },
        { name: 'remote.md', format: 'md', canonical: 'prod-box:~/LeafAgent/deliver/remote.md' },
      ],
    );

    const stateFiles = extractFilesFromNoteMeta(
      { state: { files: [{ path: 'd:\\Work\\sub\\brief.pdf' }, 'D:\\Work\\..\\escape.pdf'] } },
      {},
    );
    assert.deepEqual(
      stateFiles.map((f) => ({ name: f.name, format: f.format, canonical: f.deliverable?.path })),
      [{ name: 'brief.pdf', format: 'pdf', canonical: 'D:/Work/sub/brief.pdf' }],
    );
  });

  it('Windows one-click install runs npm-cli, never npm-prefix or the batch file', (t) => {
    const dir = makeTmpDir('leaf npm ');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, 'node_modules', 'npm', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const file of ['npm-cli.js', 'npm-prefix.js']) fs.writeFileSync(path.join(bin, file), '');
    fs.writeFileSync(path.join(dir, 'node.exe'), '');
    fs.writeFileSync(path.join(dir, 'npm.cmd'), String.raw`
SET "NODE_EXE=%~dp0\node.exe"
SET "NPM_PREFIX_JS=%~dp0\node_modules\npm\bin\npm-prefix.js"
SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_NPM_CLI_JS=%%F\node_modules\npm\bin\npm-cli.js"
)
IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (
  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"
)
"%NODE_EXE%" "%NPM_CLI_JS%" %*
`);
    const resolve = (PATHEXT: string) => {
      const result = resolveCliOnboardingActionSpec('cli-codex', 'install', {
        platform: 'win32',
        includeSystemDirs: false,
        env: { PATH: dir, PATHEXT },
      });
      assert.ok(result.ok);
      return result.spec;
    };
    const install = ['install', '-g', '@openai/codex'];
    const cmd = resolve('.CMD');
    assert.equal(cmd.command, path.join(dir, 'node.exe'));
    assert.deepEqual(cmd.args, [path.join(bin, 'npm-cli.js'), ...install]);

    fs.writeFileSync(path.join(dir, 'npm.ps1'), '');
    fs.writeFileSync(path.join(dir, 'pwsh.exe'), '');
    const ps = resolve('.PS1;.CMD');
    assert.equal(ps.command, path.join(dir, 'pwsh.exe'));
    assert.deepEqual(ps.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'npm.ps1'), ...install]);
  });

  it('Win P0-3 & Mac P1-2: falls back to sibling.ps1 for unparseable.cmd shims in install/login and preserves AGY_HOME/GEMINI_HOME/version-manager env vars', () => {
    const dir = makeTmpDir('leaf-win-ps1-fallback-');
    // Write a .cmd wrapper that parseBatchShimHop cannot unwrap directly, plus a sibling .ps1 and pwsh.exe
    fs.writeFileSync(path.join(dir, 'codex.cmd'), '@echo off\r\ncall "%~dp0\\custom-wrapper.cmd" %*\r\n');
    fs.writeFileSync(path.join(dir, 'codex.ps1'), '# codex ps1 shim\n');
    fs.writeFileSync(path.join(dir, 'npm.cmd'), '@echo off\r\ncall "%~dp0\\custom-npm.cmd" %*\r\n');
    fs.writeFileSync(path.join(dir, 'npm.ps1'), '# npm ps1 shim\n');
    fs.writeFileSync(path.join(dir, 'pwsh.exe'), '');

    const installRes = resolveCliOnboardingActionSpec('cli-codex', 'install', {
      platform: 'win32',
      includeSystemDirs: false,
      env: { PATH: dir, PATHEXT: '.CMD' },
    });
    assert.equal(installRes.ok, true);
    if (installRes.ok) {
      assert.equal(installRes.spec.command, path.join(dir, 'pwsh.exe'));
      assert.deepEqual(installRes.spec.args, [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(dir, 'npm.ps1'),
        'install',
        '-g',
        '@openai/codex',
      ]);
    }

    const loginRes = resolveCliOnboardingActionSpec('cli-codex', 'login', {
      platform: 'win32',
      includeSystemDirs: false,
      env: { PATH: dir, PATHEXT: '.CMD' },
    });
    assert.equal(loginRes.ok, true);
    if (loginRes.ok) {
      assert.equal(loginRes.spec.command, path.join(dir, 'pwsh.exe'));
      assert.deepEqual(loginRes.spec.args, [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(dir, 'codex.ps1'),
        'login',
      ]);
    }

    // Env allowlist preserves AGY_HOME/GEMINI_HOME on login and version-manager dirs on install/login
    const rawEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      AGY_HOME: '/Users/ada/.agy-custom',
      GEMINI_HOME: '/Users/ada/.gemini-custom',
      MISE_DATA_DIR: '/opt/mise',
      ASDF_DIR: '/opt/asdf',
      ASDF_DATA_DIR: '/opt/asdf-data',
      BUN_INSTALL: '/Users/ada/.bun',
      HOMEBREW_PREFIX: '/opt/homebrew',
      FNM_MULTISHELL_PATH: '/tmp/fnm-123',
      LEAF_AUTH_PASSPHRASE: 'secret-must-strip',
    };
    const installEnv = sanitizeOnboardingActionEnv(rawEnv, { action: 'install' });
    assert.equal(installEnv.MISE_DATA_DIR, '/opt/mise');
    assert.equal(installEnv.ASDF_DIR, '/opt/asdf');
    assert.equal(installEnv.ASDF_DATA_DIR, '/opt/asdf-data');
    assert.equal(installEnv.BUN_INSTALL, '/Users/ada/.bun');
    assert.equal(installEnv.HOMEBREW_PREFIX, '/opt/homebrew');
    assert.equal(installEnv.FNM_MULTISHELL_PATH, '/tmp/fnm-123');
    assert.equal(installEnv.AGY_HOME, undefined, 'AGY_HOME is login-only');
    assert.equal(installEnv.LEAF_AUTH_PASSPHRASE, undefined);

    const loginEnv = sanitizeOnboardingActionEnv(rawEnv, { action: 'login' });
    assert.equal(loginEnv.AGY_HOME, '/Users/ada/.agy-custom');
    assert.equal(loginEnv.GEMINI_HOME, '/Users/ada/.gemini-custom');
    assert.equal(loginEnv.MISE_DATA_DIR, '/opt/mise');
    assert.equal(loginEnv.HOMEBREW_PREFIX, '/opt/homebrew');
    assert.equal(loginEnv.LEAF_AUTH_PASSPHRASE, undefined);
  });
});

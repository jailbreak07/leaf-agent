import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_LOCAL_GATEWAY_URL,
  PrivateFileError,
  SeatbeltProfileError,
  UploadSecurityError,
  buildDiagnosticsBundle,
  ensureStrictHmacSecretFileSync,
  findSecretViolation,
  isForbiddenUploadRootPath,
  isPosixSubpath,
  isSecretKeyName,
  isSensitiveFilePath,
  provisionInstanceHmacSecrets,
  readFileSafelyForUpload,
  readInstanceRootTokenSecret,
  readLocalRuntimeGatewayUrl,
  redactDiagnosticsText,
  redactSecrets,
  redactSecretValue,
  resolveDiagGatewayUrl,
  resolveInstanceRootTokenSecretPath,
  resolveSeatbeltOutboundTcpTargets,
  timingSafeEqualStr,
  validateSafeUploadPath,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('security-primitives (@leaf/platform): secret-guard, sensitive paths, subpath/TCP parsers, and strict HMAC secret loading', () => {
  const { makeTempDir } = useTempDirs('leaf-sec-prim-');

  it('secret-guard recognizes ••• placeholders, redacts CLI flags/URL fragments/JWTs/JWEs/numeric secrets, and allows benign metrics', () => {
    for (const placeholder of [
      'MY_SECRET=•••',
      'npx mcp-server --port 3000 MY_SECRET=•••',
      'OPENAI_API_KEY="•••" OTHER_FLAG=1',
      "GITHUB_TOKEN='•••'",
      '[REDACTED:•••]',
    ]) {
      assert.equal(findSecretViolation(placeholder), null);
    }
    assert.equal(findSecretViolation({ password: '•••', apiKey: '•••', cmd: 'npx mcp-server --port 3000 MY_SECRET=•••' }), null);
    assert.equal(redactSecrets('npx mcp-server --port 3000 MY_SECRET=•••'), 'npx mcp-server --port 3000 MY_SECRET=•••');
    assert.match(findSecretViolation('npx mcp-server --port 3000 MY_SECRET=hunter2') ?? '', /secret_env_assignment/);
    assert.match(findSecretViolation({ password: 'hunter2' }) ?? '', /Secret key "password"/);

    for (const sample of [
      '--api-key=sk_live_' + 'abc123', 'api-key=val_abc123', 'private-key=priv_abc123', 'access-key=acc_abc123',
      'secret-key=sec_abc123', 'signing-key=sig_abc123', 'client-secret=cs_abc123', 'auth-token=at_abc123',
      'refresh-token=rt_abc123', 'session-key=sk_abc123', '--api-key cli_space_val_1', '--refresh-token cli_space_val_2',
      '--client-secret "quoted secret val"', 'api-key: colon_val_1', 'session-key: colon_val_2',
    ]) {
      const redacted = redactSecrets(`cmd ${sample} --port 8080`);
      assert.ok(redacted.includes('[REDACTED]') && redacted.includes('--port 8080'), `unexpected redaction: ${redacted}`);
      assert.equal(findSecretViolation(redacted), null);
    }

    assert.equal(
      redactSecrets('https://example.com/cb?api-key=secret_tok_999#section-2'),
      'https://example.com/cb?api-key=[REDACTED]#section-2',
    );

    for (const tok of [
      'eyJ' + 'hbGciOiJIUzI1NiJ9.eyJpZCI6MX0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'eyJ' + 'hbGciOiJIUzI1NiJ9.dGVzdHBheWxvYWQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'eyJ' + 'hbGciOiJBMjU2S1ciLCJlbmMiOiJBMjU2R0NNIn0.6KB707dM9YTIgHtLvtgWQ8mklboJW3o_.AxY8DCtDaGlsbGljb3RoZQ.KDlTtXchhZTGufMYmOYGS4HffxPSUrfmqCHXaI9wOGY.U0m_YmjN04DJvceFICbcvQ',
      'eyJ' + 'hbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..AxY8DCtDaGlsbGljb3RoZQ.KDlTtXchhZTGufMYmOYGS4HffxPSUrfmqCHXaI9wOGY.U0m_YmjN04DJvceFICbcvQ',
    ]) {
      assert.ok(findSecretViolation(tok));
      assert.equal(redactSecrets(`auth=${tok} ok`), 'auth=[REDACTED] ok');
    }

    for (const numSecret of ['password=1234567', 'passwd=000000', 'pin=123456', 'secret=999999', 'passphrase=424242']) {
      assert.ok(findSecretViolation(numSecret));
      assert.ok(redactSecrets(numSecret).endsWith('=[REDACTED]'));
    }
    for (const benign of [
      'max_tokens=4096', 'max_token: 128000', 'prompt_token: 4200', 'input_tokens=500', 'output_tokens=200', 'cached_input_tokens=100',
      'total_tokens=700', 'token_budget=1000', 'port=8080', 'AUTH_TOKEN=0', 'TOKEN=4096',
      'token: 128k', 'Token: 500.', '(token: 128k)', 'token: 12000/200000', 'let cur=0,pin=-1; pin===i?-1:i',
    ]) {
      assert.equal(findSecretViolation(benign), null);
      assert.equal(redactSecrets(benign), benign);
    }
    assert.equal(
      redactSecrets('|Model|api_key=secret_val_123|Cost: $0.50|'),
      '|Model|api_key=[REDACTED]|Cost: $0.50|',
    );
    for (const secretKey of ['mySessionKey', 'userRefreshKey', 'cacheToken', 'session_key', 'refresh_key']) {
      assert.equal(isSecretKeyName(secretKey), true);
      assert.ok(findSecretViolation({ [secretKey]: 'secret-value-123' }));
    }
    for (const safeKey of ['session_id', 'sessionId', 'session_timeout_ms', 'session_ttl_ms', 'refresh_interval_ms', 'refresh_ms']) {
      assert.equal(isSecretKeyName(safeKey), false);
      assert.equal(findSecretViolation({ [safeKey]: '30000' }), null);
    }
  });

  it('isSensitiveFilePath blocks ..-prefixed hidden directories under $HOME and workFileRoots while allowing benign controls', () => {
    const tmpDir = makeTempDir('leaf-sens-');
    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const fakeHome = '/home/alice';

    const blocked = [
      `${fakeHome}/..hidden/file.txt`, `${fakeHome}/..hidden/nested/report.html`, `${fakeHome}/.../file.txt`,
      `${fakeHome}/..worktrees/feat/report.html`, `${fakeHome}/..github/workflows/ci.yml`,
      `${fakeHome}/..hidden/.worktrees/feat/report.html`, `${fakeHome}/sub/../..hidden/file.txt`,
      `${fakeHome}/..hidden`, '~/..hidden/file.txt', '~/.../file.txt',
      `${workDir}/..hidden/file.txt`, `${workDir}/..hidden/nested/report.html`, `${workDir}/.../file.txt`,
      `${workDir}/..worktrees/feat/report.html`, `${workDir}/..github/workflows/ci.yml`,
      `${workDir}/sub/../..hidden/file.txt`, `${workDir}/..hidden`,
      '..hidden/file.txt', '.../file.txt', '../..hidden/file.txt',
      ...(process.platform !== 'win32' ? [`${fakeHome}/..\\hidden/file.txt`, `${workDir}/..\\hidden/file.txt`] : []),
    ];
    for (const candidate of blocked) {
      const res = isSensitiveFilePath(candidate, { homeDir: fakeHome, workFileRoots: [workDir] });
      assert.equal(res.blocked, true, `expected blocked: ${candidate}`);
      assert.ok(res.reason && res.reason.length > 0);
    }

    for (const candidate of [
      `${fakeHome}/project/report.html`, `${fakeHome}/repo/.github/workflows/ci.yml`, `${fakeHome}2/report.html`,
      '/home/..hidden-sibling/report.html', `${workDir}/deliver/report.html`, `${workDir}/.worktrees/feat-1/report.html`,
      `${workDir}/.github/workflows/ci.yml`, `${workDir}2/report.html`, 'deliver/report.html',
    ]) {
      assert.equal(isSensitiveFilePath(candidate, { homeDir: fakeHome, workFileRoots: [workDir] }).blocked, false, `expected allowed: ${candidate}`);
    }

    const hiddenDirFile = path.join(workDir, '..hidden', 'report.html');
    fs.mkdirSync(path.dirname(hiddenDirFile), { recursive: true });
    fs.writeFileSync(hiddenDirFile, '<h1>secret-ish</h1>\n', 'utf8');
    assert.throws(() => validateSafeUploadPath(hiddenDirFile, { allowRoots: [workDir], homeDir: fakeHome }), (e: unknown) => e instanceof UploadSecurityError && e.code === 'PATH_DENIED');
    assert.throws(() => readFileSafelyForUpload(hiddenDirFile, { maxBytes: 1024, allowRoots: [workDir], homeDir: fakeHome }), (e: unknown) => e instanceof UploadSecurityError && e.code === 'PATH_DENIED');

    const okFile = path.join(workDir, 'deliver', 'ok.txt');
    fs.mkdirSync(path.dirname(okFile), { recursive: true });
    fs.writeFileSync(okFile, 'ok\n', 'utf8');
    assert.equal(readFileSafelyForUpload(okFile, { maxBytes: 1024, allowRoots: [workDir], homeDir: fakeHome }).buffer.toString('utf8'), 'ok\n');

    // Cross-platform Darwin policy: POSIX literal backslash dot-segments (`..\hidden`) AND
    // case-insensitive prefix containment must hold simultaneously (never rewrite `\` -> `/` on darwin).
    const darwinHome = '/Users/Alice';
    const darwinWork = '/Users/Alice/Work';
    const darwinOpts = {
      homeDir: darwinHome,
      workFileRoots: [darwinWork, '/private/tmp/WorkRoot', `${darwinHome}/.leaf/attachments`],
      resolveSymlinks: false,
      platform: 'darwin' as const,
    };
    for (const candidate of [
      `${darwinHome}/..\\hidden/file.txt`,
      '/users/alice/..\\hidden/file.txt',
      '/USERS/ALICE/..\\hidden/file.txt',
      '/users/alice/.hidden-dir/file.txt',
      `${darwinWork}/..\\hidden/file.txt`,
      '/users/alice/work/..\\hidden/file.txt',
      '/tmp/workroot/..\\hidden/file.txt',
      '~/..\\hidden/file.txt',
      '..\\hidden/file.txt',
      'sub/..\\hidden/file.txt',
    ]) {
      const res = isSensitiveFilePath(candidate, darwinOpts);
      assert.equal(res.blocked, true, `expected darwin blocked: ${candidate}`);
    }
    for (const candidate of [
      '/users/alice/work/deliver/report.html',
      '/USERS/ALICE/WORK/.github/workflows/ci.yml',
      '/tmp/workroot/deliver/report.html',
      '/users/alice/.leaf/attachments/chart.png',
      '/users/alice2/report.html',
    ]) {
      const res = isSensitiveFilePath(candidate, darwinOpts);
      assert.equal(res.blocked, false, `expected darwin allowed: ${candidate} (got: ${res.reason})`);
    }
    assert.equal(
      isSensitiveFilePath('/users/alice/.config/tool/out.txt', {
        homeDir: darwinHome,
        workFileRoots: ['/USERS/ALICE/.CONFIG/TOOL'],
        resolveSymlinks: false,
        platform: 'darwin',
      }).blocked,
      true,
    );
    assert.equal(isForbiddenUploadRootPath('/var/lib/leaf/workspaces/project/..\\hidden', 'darwin'), true);

    // Windows path semantics keep `\` as a path separator alongside case-insensitive prefix checks.
    const winOpts = {
      homeDir: 'C:\\Users\\Alice',
      workFileRoots: ['C:\\Users\\Alice\\Work'],
      resolveSymlinks: false,
      platform: 'win32' as const,
    };
    assert.equal(isSensitiveFilePath('c:\\users\\alice\\.hidden\\file.txt', winOpts).blocked, true);
    assert.equal(isSensitiveFilePath('c:\\users\\alice\\work\\deliver\\report.html', winOpts).blocked, false);
    assert.equal(isSensitiveFilePath('C:\\Users\\Alice\\..\\hidden\\file.txt', winOpts).blocked, false);
  });

  it('isPosixSubpath agrees across fast and slow paths for trailing slashes, ..-prefixed names, dot segments, and siblings', () => {
    for (const [parentDir, childPath] of [
      ['/tmp/work', '/tmp/work/..hidden'], ['/tmp/work/', '/tmp/work/..hidden'], ['/tmp/work', '/tmp/work/..hidden/'],
      ['/tmp/work/', '/tmp/work/..hidden/'], ['/tmp/work', '/tmp/work/..hidden/file.txt'], ['/tmp/work/', '/tmp/work/..hidden/file.txt'],
      ['/tmp/work///', '/tmp/work//..hidden/./file.txt/'], ['/tmp/work', '/tmp/work/...'], ['/tmp/work/', '/tmp/work/...'],
      ['/tmp/work', '/tmp/work/.../nested'], ['/tmp/work/', '/tmp/work/.../nested/'], ['/', '/..hidden'], ['/', '/..hidden/'],
      ['///', '/..hidden/file.txt'], ['/tmp/work', '/tmp/work/sub/../..hidden/file.txt'], ['/tmp/work/', '/tmp/work/sub/../..hidden/file.txt/'],
      ['/tmp/work', '/tmp/work'], ['/tmp/work/', '/tmp/work'], ['/tmp/work', '/tmp/work/'], ['/tmp/work/', '/tmp/work/'],
      ['/tmp/work/.', '/tmp/work'], ['/', '/'], ['//', '/'], ['/tmp/work', '/tmp/work/sub/file.txt'],
      ['/tmp/work/', '/tmp/work/sub/file.txt'], ['/tmp/work', '/tmp/work/sub/file.txt/'],
    ] as const) {
      assert.equal(isPosixSubpath(parentDir, childPath), true, `expected true: ${parentDir} -> ${childPath}`);
    }
    if (process.platform !== 'win32') {
      assert.equal(isPosixSubpath('/tmp/work', '/tmp/work/..\\hidden'), true);
      assert.equal(isPosixSubpath('/tmp/work/', '/tmp/work/..\\hidden'), true);
    }
    for (const [parentDir, childPath] of [
      ['/tmp/work', '/tmp'], ['/tmp/work/', '/tmp'], ['/tmp/work/', '/tmp/'], ['/tmp/work', '/tmp/work/..'],
      ['/tmp/work/', '/tmp/work/..'], ['/tmp/work', '/tmp/work/../other'], ['/tmp/work/', '/tmp/work/../other/'],
      ['/tmp/work', '/tmp/work2'], ['/tmp/work/', '/tmp/work2'], ['/tmp/work', '/tmp/work2/file.txt'],
      ['/tmp/work/', '/tmp/work2/file.txt'], ['/tmp/work', '/tmp/..hidden'], ['/tmp/work/', '/tmp/..hidden'],
      ['/tmp/work', '/tmp/..hidden/file.txt'], ['/tmp/work/', '/tmp/..hidden/file.txt'], ['/tmp/work', '/'], ['/tmp/work/', '/'],
    ] as const) {
      assert.equal(isPosixSubpath(parentDir, childPath), false, `expected false: ${parentDir} -> ${childPath}`);
    }
  });

  it('resolveSeatbeltOutboundTcpTargets fails closed on malformed loopback/port entries and validates proxy ports', () => {
    for (const badHost of [
      '[::1]evil.com', '[::1]evil.com:443', '[::1].evil.com', '[::1]/path', '[::1]]:8080', '[::1] :8080', '[::1', '[[::1]]:8080',
      '[::1]:', 'localhost:', '127.0.0.1:', '[::1]:0', 'localhost:0', '127.0.0.1:65536', 'localhost:99999', 'localhost:-1',
      'localhost:080', 'localhost:abc', '[::1]:8080evil', 'localhost:80:90', '[::1]:80:90', 'localhost:*', '[::1]:*', '127.0.0.1:*',
      'localhost:8080") (allow default) ("', '[::1]:443") (allow file-read*) ("', 'localhost\n', '[::1]\r\n', 'localhost\0', '', '   ',
      'api.example.com', 'api.example.com:443', '::1',
    ]) {
      assert.deepEqual(resolveSeatbeltOutboundTcpTargets([badHost]), { allowed: false, targets: [] });
      assert.deepEqual(resolveSeatbeltOutboundTcpTargets(['localhost:3000', badHost]), { allowed: false, targets: [] });
      assert.deepEqual(resolveSeatbeltOutboundTcpTargets([badHost], 18080), { allowed: true, targets: ['localhost:18080'] });
    }

    assert.deepEqual(resolveSeatbeltOutboundTcpTargets(['localhost']), { allowed: true, targets: ['localhost:*'] });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets(['127.0.0.1']), { allowed: true, targets: ['localhost:*'] });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets(['[::1]']), { allowed: true, targets: ['localhost:*'] });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets([' LOCALHOST ', ' 127.0.0.1 ', ' [::1] ']), { allowed: true, targets: ['localhost:*'] });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets(['localhost:3000', '127.0.0.1:4000', '[::1]:5000']), {
      allowed: true,
      targets: ['localhost:3000', 'localhost:4000', 'localhost:5000'],
    });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets(['LOCALHOST:1', '[::1]:65535']), { allowed: true, targets: ['localhost:1', 'localhost:65535'] });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets(['localhost:3000'], 18080), { allowed: true, targets: ['localhost:18080', 'localhost:3000'] });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets([]), { allowed: false, targets: [] });
    assert.deepEqual(resolveSeatbeltOutboundTcpTargets([], 18080), { allowed: true, targets: ['localhost:18080'] });

    for (const badPort of [0, -1, 65536, 1.5, Number.NaN]) {
      assert.throws(() => resolveSeatbeltOutboundTcpTargets(['localhost:3000'], badPort), (e: unknown) => e instanceof SeatbeltProfileError && e.code === 'INVALID_POLICY');
    }
  });

  it('secret-guard detects and redacts JSON-quoted secret keys and backslash-escaped quoted secret values without breaking valid JSON', () => {
    const jsonPayloads = [
      '{"api_key":"my_secret_val_123","other":"safe_value"}',
      '{"client_secret":"cs_live_999888","region":"us-east"}',
      '{"password":"super_secret_pw","user":"alice"}',
      '{"access_token":"tok_abc_123456","scope":"read"}',
      '{"password":123456,"retries":3}',
      '{"credentials":{"api_key":"nested_secret_42","note":"benign"}}',
    ];

    for (const raw of jsonPayloads) {
      assert.ok(findSecretViolation(raw), `Expected findSecretViolation to catch JSON secret: ${raw}`);
      const redacted = redactSecrets(raw);
      assert.equal(findSecretViolation(redacted), null, `Redacted JSON must pass findSecretViolation: ${redacted}`);
      const parsed = JSON.parse(redacted) as Record<string, unknown>;
      assert.equal(typeof parsed, 'object');
      for (const secret of ['my_secret_val_123', 'cs_live_999888', 'super_secret_pw', 'tok_abc_123456', '123456', 'nested_secret_42']) {
        assert.ok(!redacted.includes(secret));
      }
    }

    assert.deepEqual(JSON.parse(redactSecrets('{"api_key":"my_secret_val_123","other":"safe_value"}')), {
      api_key: '[REDACTED]',
      other: 'safe_value',
    });
    assert.deepEqual(JSON.parse(redactSecrets('{"credentials":{"api_key":"nested_secret_42","note":"benign"}}')), {
      credentials: { api_key: '[REDACTED]', note: 'benign' },
    });

    const singleQuoted = "{'api_key':'single_secret_123','safe':'ok'}";
    assert.ok(findSecretViolation(singleQuoted));
    const singleRedacted = redactSecrets(singleQuoted);
    assert.equal(singleRedacted, "{'api_key':'[REDACTED]','safe':'ok'}");
    assert.equal(findSecretViolation(singleRedacted), null);

    const benignJson =
      '{"max_tokens":4096,"session_id":"sess-1","token_count":500,"api_key":null,"password":"","access_token":"[REDACTED]"}';
    assert.equal(findSecretViolation(benignJson), null);
    assert.equal(redactSecrets(benignJson), benignJson);

    const escapedDouble = 'password="foo\\"leaked_tail" safe=1';
    assert.ok(findSecretViolation(escapedDouble));
    const escapedDoubleRedacted = redactSecrets(escapedDouble);
    assert.equal(escapedDoubleRedacted, 'password=[REDACTED] safe=1');
    assert.ok(!escapedDoubleRedacted.includes('leaked_tail'));
    assert.equal(findSecretViolation(escapedDoubleRedacted), null);

    const escapedSingle = "password='foo\\'leaked_tail' safe=1";
    assert.ok(findSecretViolation(escapedSingle));
    const escapedSingleRedacted = redactSecrets(escapedSingle);
    assert.equal(escapedSingleRedacted, 'password=[REDACTED] safe=1');
    assert.ok(!escapedSingleRedacted.includes('leaked_tail'));

    assert.equal(redactSecrets('password="foo\\\\" safe_after=1'), 'password=[REDACTED] safe_after=1');

    const escapedTripleRedacted = redactSecrets('password="foo\\\\\\"leaked_tail" safe_after=1');
    assert.equal(escapedTripleRedacted, 'password=[REDACTED] safe_after=1');
    assert.ok(!escapedTripleRedacted.includes('leaked_tail'));

    const escapedInJson = '{"api_key":"foo\\"leaked_tail\\\\","safe":"kept"}';
    assert.ok(findSecretViolation(escapedInJson));
    const escapedInJsonRedacted = redactSecrets(escapedInJson);
    assert.deepEqual(JSON.parse(escapedInJsonRedacted), { api_key: '[REDACTED]', safe: 'kept' });
    assert.ok(!escapedInJsonRedacted.includes('leaked_tail'));
  });

  it('timingSafeEqualStr handles equal strings, empty strings, length mismatches, and multi-byte UTF-8 without throwing', () => {
    assert.equal(timingSafeEqualStr('', ''), true);
    assert.equal(timingSafeEqualStr('secret-token-123', 'secret-token-123'), true);
    assert.equal(timingSafeEqualStr('同意 apr_1234 🚀', '同意 apr_1234 🚀'), true);

    assert.equal(timingSafeEqualStr('secret-token-123', 'secret-token-124'), false);
    assert.equal(timingSafeEqualStr('short', 'much-longer-secret-token-value'), false);
    assert.equal(timingSafeEqualStr('', 'non-empty'), false);
    // Same UTF-16 code-unit length (1) vs different UTF-8 byte lengths (1 vs 3)
    assert.equal(timingSafeEqualStr('a', '中'), false);
    // Same UTF-8 byte length (3 bytes) vs different UTF-16 code-unit lengths (3 vs 1)
    assert.equal(timingSafeEqualStr('abc', '中'), false);
  });

  it('provisionInstanceHmacSecrets auto-creates 0600 persistent root secret, reuses on restart, fails closed on unsafe files, and strictly honors external env', () => {
    const dataDir = makeTempDir('leaf-sec-prim-hmac-');
    const first = provisionInstanceHmacSecrets(dataDir, {});
    assert.ok(first.LEAF_ROOT_TOKEN_SECRET && /^[0-9a-f]{64}$/.test(first.LEAF_ROOT_TOKEN_SECRET));

    const rootSecretPath = resolveInstanceRootTokenSecretPath(dataDir);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'run')), ['root-token.secret']);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(rootSecretPath).mode & 0o777, 0o600);
    }
    assert.equal(readInstanceRootTokenSecret(dataDir), first.LEAF_ROOT_TOKEN_SECRET);

    // Restart reuses exact same persisted secret
    const second = provisionInstanceHmacSecrets(dataDir, {});
    assert.equal(second.LEAF_ROOT_TOKEN_SECRET, first.LEAF_ROOT_TOKEN_SECRET);

    // Explicit external env strictly takes precedence and creates no auto file
    const extDir = makeTempDir('leaf-sec-prim-ext-');
    const extProvisioned = provisionInstanceHmacSecrets(extDir, {
      LEAF_ROOT_TOKEN_SECRET: 'external-root-secret',
    });
    assert.deepEqual(extProvisioned, {});
    assert.equal(fs.existsSync(resolveInstanceRootTokenSecretPath(extDir)), false);

    // Fail-closed on symlink or insecure permissions
    const badDir = makeTempDir('leaf-sec-prim-bad-');
    const badRunDir = path.join(badDir, 'run');
    fs.mkdirSync(badRunDir, { recursive: true, mode: 0o700 });
    const targetFile = path.join(badDir, 'other.secret');
    fs.writeFileSync(targetFile, 'target-secret', { mode: 0o600 });
    const symSecret = resolveInstanceRootTokenSecretPath(badDir);
    fs.symlinkSync(targetFile, symSecret);
    assert.throws(
      () => ensureStrictHmacSecretFileSync(symSecret),
      (err: unknown) => err instanceof PrivateFileError && err.code === 'SYMLINK',
    );
    assert.equal(readInstanceRootTokenSecret(badDir), null);
    fs.unlinkSync(symSecret);
    if (process.platform !== 'win32') {
      fs.writeFileSync(symSecret, 'weak-mode-secret', { mode: 0o644 });
      fs.chmodSync(symSecret, 0o644);
      assert.throws(
        () => ensureStrictHmacSecretFileSync(symSecret),
        (err: unknown) => err instanceof PrivateFileError && err.code === 'INSECURE_MODE',
      );
      assert.equal(readInstanceRootTokenSecret(badDir), null);
    }
  });

  it('resolveDiagGatewayUrl and readLocalRuntimeGatewayUrl follow env > local-inline.json > default 3140 and block SSRF/stale files', () => {
    assert.equal(DEFAULT_LOCAL_GATEWAY_URL, 'http://127.0.0.1:3140');
    assert.equal(resolveDiagGatewayUrl({}), 'http://127.0.0.1:3140');

    const dataDir = makeTempDir('leaf-sec-prim-diag-url-');
    const runDir = path.join(dataDir, 'run');
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const statePath = path.join(runDir, 'local-inline.json');

    // Live local-inline.json with wildcard 0.0.0.0 normalizes to 127.0.0.1:<port>
    fs.writeFileSync(statePath, JSON.stringify({
      pid: process.pid,
      gatewayUrl: 'http://0.0.0.0:17825',
      host: '0.0.0.0',
      port: 17825,
    }));
    assert.equal(readLocalRuntimeGatewayUrl(dataDir), 'http://127.0.0.1:17825');
    assert.equal(resolveDiagGatewayUrl({ dataDir }), 'http://127.0.0.1:17825');
    // Port 0 in LEAF_GATEWAY_PORT (ephemeral server/local startup) skips 0 and reads local-inline.json
    assert.equal(resolveDiagGatewayUrl({ env: { LEAF_GATEWAY_PORT: '0' }, dataDir }), 'http://127.0.0.1:17825');
    // Explicit env/flag still takes strict precedence over local-inline.json
    assert.equal(resolveDiagGatewayUrl({ env: { LEAF_GATEWAY_PORT: '4100' }, dataDir }), 'http://127.0.0.1:4100');
    assert.equal(resolveDiagGatewayUrl({ env: { LEAF_GATEWAY_URL: 'http://127.0.0.1:4200' }, dataDir }), 'http://127.0.0.1:4200');
    assert.equal(
      resolveDiagGatewayUrl({ explicitGatewayUrl: 'http://127.0.0.1:4300', env: { LEAF_GATEWAY_URL: 'http://127.0.0.1:4200' }, dataDir }),
      'http://127.0.0.1:4300',
    );

    // Non-loopback SSRF target in local-inline.json is rejected -> falls back to 3140
    fs.writeFileSync(statePath, JSON.stringify({
      pid: process.pid,
      gatewayUrl: 'http://169.254.169.254:80',
      host: '169.254.169.254',
      port: 80,
    }));
    assert.equal(readLocalRuntimeGatewayUrl(dataDir), null);
    assert.equal(resolveDiagGatewayUrl({ dataDir }), 'http://127.0.0.1:3140');

    // Port 0 placeholder in local-inline.json is ignored -> falls back to 3140
    fs.writeFileSync(statePath, JSON.stringify({
      pid: process.pid,
      gatewayUrl: 'http://127.0.0.1:0',
      host: '127.0.0.1',
      port: 0,
    }));
    assert.equal(readLocalRuntimeGatewayUrl(dataDir), null);

    // Dead PID in local-inline.json is ignored -> falls back to 3140
    fs.writeFileSync(statePath, JSON.stringify({
      pid: 2_000_000_000,
      gatewayUrl: 'http://127.0.0.1:17825',
      host: '127.0.0.1',
      port: 17825,
    }));
    assert.equal(readLocalRuntimeGatewayUrl(dataDir), null);
    assert.equal(resolveDiagGatewayUrl({ dataDir }), 'http://127.0.0.1:3140');
  });

  it('redacts double/triple-escaped JSON secrets, vendor key prefixes, single-token URLs, ?key=, Authorization Basic/ApiKey, and Feishu/Slack/Discord webhooks', () => {
    // 1. Double- and triple-serialized JSON strings preserve valid outer + inner JSON
    const innerObj = {
      apiKey: 'my-custom-gateway-secret-123456',
      passphrase: 'lan-secret-passphrase-999',
      webhookSecret: 'hook-sec-value-888',
      pin: 842913,
      model: 'gpt-4o',
      max_tokens: 4096,
    };
    const doubleSerialized = JSON.stringify({
      event: 'rpc.request',
      body: JSON.stringify(innerObj),
      safe: 'keep-me',
    });
    assert.ok(findSecretViolation(doubleSerialized), 'must detect secret inside double-serialized JSON');
    const redactedDouble = redactSecrets(doubleSerialized);
    assert.equal(findSecretViolation(redactedDouble), null, `double-serialized redacted text still flagged: ${redactedDouble}`);
    for (const leaked of ['my-custom-gateway-secret-123456', 'lan-secret-passphrase-999', 'hook-sec-value-888', '842913']) {
      assert.equal(redactedDouble.includes(leaked), false, `leaked ${leaked} in ${redactedDouble}`);
    }
    const parsedOuter = JSON.parse(redactedDouble) as { event: string; body: string; safe: string };
    assert.equal(parsedOuter.safe, 'keep-me');
    const parsedInner = JSON.parse(parsedOuter.body) as Record<string, unknown>;
    assert.deepEqual(parsedInner, {
      apiKey: '[REDACTED]',
      passphrase: '[REDACTED]',
      webhookSecret: '[REDACTED]',
      pin: '[REDACTED]',
      model: 'gpt-4o',
      max_tokens: 4096,
    });

    const tripleSerialized = JSON.stringify({ trace: doubleSerialized });
    assert.ok(findSecretViolation(tripleSerialized));
    const redactedTriple = redactSecrets(tripleSerialized);
    assert.equal(findSecretViolation(redactedTriple), null);
    const parsedTripleOuter = JSON.parse(redactedTriple) as { trace: string };
    const parsedTripleMid = JSON.parse(parsedTripleOuter.trace) as { body: string };
    const parsedTripleInner = JSON.parse(parsedTripleMid.body) as Record<string, unknown>;
    assert.equal(parsedTripleInner.apiKey, '[REDACTED]');
    assert.equal(parsedTripleInner.passphrase, '[REDACTED]');

    // Escaped quoted shell/CLI assignments inside JSON logs stay valid JSON and redact full quoted value
    const jsonWithQuotedCmd = JSON.stringify({
      cmd: 'curl --client-secret "my multi word secret" --port 8080',
      envLine: 'CUSTOM_API_KEY="escaped secret value" SAFE_VAR=1',
      nestedUrl: JSON.stringify({ url: 'https://api.example.com/v1?api_key=custom_url_secret_123' }),
    });
    assert.ok(findSecretViolation(jsonWithQuotedCmd));
    const redactedCmdJson = redactSecrets(jsonWithQuotedCmd);
    assert.equal(findSecretViolation(redactedCmdJson), null);
    const parsedCmdJson = JSON.parse(redactedCmdJson) as { cmd: string; envLine: string; nestedUrl: string };
    assert.equal(parsedCmdJson.cmd, 'curl --client-secret [REDACTED] --port 8080');
    assert.equal(parsedCmdJson.envLine, 'CUSTOM_API_KEY=[REDACTED] SAFE_VAR=1');
    assert.deepEqual(JSON.parse(parsedCmdJson.nestedUrl), {
      url: 'https://api.example.com/v1?api_key=[REDACTED]',
    });

    // 2. Mainstream vendor secret prefixes
    const vendorTokens: ReadonlyArray<readonly [string, string]> = [
      ['openai_or_sk_api_key', 'sk-or-v1-' + '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'],
      ['openai_or_sk_api_key', 'sk-kimi-' + 'abcdefghijklmnopqrstuvwxyz012345'],
      ['stripe_secret_key', 'sk_live_' + '51NabcDEF0123456789xyzABC'],
      ['stripe_secret_key', 'rk_live_' + '51NabcDEF0123456789xyzABC'],
      ['stripe_secret_key', 'whsec_' + '0123456789abcdefABCDEF012345'],
      ['groq_api_key', 'gsk_' + '0123456789abcdefghijklmnopqrstuvwxyz'],
      ['xai_api_key', 'xai-' + '0123456789abcdefghijklmnopqrstuvwxyz'],
      ['perplexity_api_key', 'pplx-' + '0123456789abcdefghijklmnopqrstuvwxyz'],
      ['huggingface_token', 'hf_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef'],
      ['gitlab_token', 'glpat-' + '0123456789abcdefghij'],
      ['tavily_api_key', 'tvly-' + '0123456789abcdefghij'],
      ['google_oauth_refresh_token', '1//' + '0gABCDEF0123456789_-abcdefghij'],
    ];
    for (const [expectedRule, tok] of vendorTokens) {
      assert.match(findSecretViolation(`token is ${tok}`) ?? '', new RegExp(expectedRule), `expected ${expectedRule} for ${tok}`);
      assert.equal(redactSecrets(`prefix ${tok} suffix`), 'prefix [REDACTED] suffix');
    }

    // 3. Single-credential URL & URL query ?key=
    const singleCredGitUrl = 'https://oauth_pat_token_1234567890@github.com/org/repo.git';
    assert.match(findSecretViolation(singleCredGitUrl) ?? '', /credentialed_url/);
    assert.equal(redactSecrets(`git clone ${singleCredGitUrl}`), 'git clone https://[REDACTED]@github.com/org/repo.git');

    const geminiQueryUrl = 'https://generativelanguage.googleapis.com/v1beta/models?key=custom_gemini_proxy_key_987654&alt=sse';
    assert.match(findSecretViolation(geminiQueryUrl) ?? '', /url_query_key/);
    assert.equal(
      redactSecrets(geminiQueryUrl),
      'https://generativelanguage.googleapis.com/v1beta/models?key=[REDACTED]&alt=sse',
    );
    // Benign prose & short non-secret query params are untouched
    assert.equal(findSecretViolation('Note: key: value in prose and ?key=123'), null);
    assert.equal(redactSecrets('Note: key: value in prose and ?key=123'), 'Note: key: value in prose and ?key=123');

    // 4. Authorization: Basic / ApiKey / Api-Key headers
    for (const hdr of [
      'Authorization: Basic dXNlcjpzZWNyZXRfcGFzc3dvcmQ=',
      'Proxy-Authorization: Basic dXNlcjpwcm94eV9wYXNzd29yZA==',
      'Authorization: ApiKey my_custom_service_apikey_1234',
      'Authorization: Api-Key my_custom_service_apikey_5678',
    ]) {
      assert.match(findSecretViolation(hdr) ?? '', /authorization_header/);
      const redactedHdr = redactSecrets(hdr);
      assert.ok(redactedHdr.endsWith(' [REDACTED]'), `expected redacted header, got: ${redactedHdr}`);
      assert.equal(findSecretViolation(redactedHdr), null);
    }

    // 5. Path-embedded Webhook URLs (Feishu/Lark, Slack, Discord)
    const webhooks: ReadonlyArray<readonly [string, string, string]> = [
      [
        'feishu_webhook_url',
        'https://open.feishu.cn/' + 'open-apis/bot/v2/hook/a1b2c3d4-e5f6-7890-abcd-ef1234567890',
        'https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED]',
      ],
      [
        'feishu_webhook_url',
        'https://open.larksuite.com/' + 'open-apis/bot/v2/hook/99887766-5544-3322-1100-aabbccddeeff',
        'https://open.larksuite.com/open-apis/bot/v2/hook/[REDACTED]',
      ],
      [
        'slack_webhook_url',
        'https://hooks.slack.com/' + 'services/T01234567/B89ABCDEF/0123456789abcdefghijklmn',
        'https://hooks.slack.com/services/T01234567/B89ABCDEF/[REDACTED]',
      ],
      [
        'discord_webhook_url',
        'https://discord.com/api/' + 'webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz0123456789_-ABCDEF',
        'https://discord.com/api/webhooks/123456789012345678/[REDACTED]',
      ],
    ];
    for (const [ruleName, rawUrl, expected] of webhooks) {
      assert.match(findSecretViolation(rawUrl) ?? '', new RegExp(ruleName));
      assert.equal(redactSecrets(`Alert target: ${rawUrl}!`), `Alert target: ${expected}!`);
      assert.equal(findSecretViolation(expected), null);
    }
  });

  it('detects and redacts leaf_session HMAC tokens, Cookie/Set-Cookie headers, Authorization: Token, and structured objects with zero benign false positives', () => {
    const ownerSession = `owner.1766638579000.0123456789abcdef.${'a1b2c3d4'.repeat(8)}`;
    const editorSession = `editor.1766638579001.fedcba9876543210.${'1234abcd'.repeat(8)}`;
    const legacySession = `owner.1766638579002.${'deadbeef'.repeat(8)}`;
    const authTokenVal = 'tok_live_0123456789abcdef0123456789';

    // 1. Leaf 30-day HMAC session tokens (standalone, assignment, Cookie, Set-Cookie)
    for (const tok of [ownerSession, editorSession, legacySession]) {
      assert.match(findSecretViolation(tok) ?? '', /leaf_session_token/);
      assert.equal(redactSecrets(`session=${tok} ok`), 'session=[REDACTED] ok');
      assert.equal(findSecretViolation(redactSecrets(`session=${tok} ok`)), null);
    }
    const cookieLeaf = `Cookie: leaf_session=${ownerSession}`;
    assert.ok(findSecretViolation(cookieLeaf));
    assert.equal(redactSecrets(cookieLeaf), 'Cookie: leaf_session=[REDACTED]');
    assert.equal(findSecretViolation(redactSecrets(cookieLeaf)), null);

    const setCookieLeaf = `Set-Cookie: leaf_session=${editorSession}; Path=/; HttpOnly; SameSite=Lax`;
    assert.ok(findSecretViolation(setCookieLeaf));
    assert.equal(
      redactSecrets(setCookieLeaf),
      'Set-Cookie: leaf_session=[REDACTED]; Path=/; HttpOnly; SameSite=Lax',
    );
    assert.equal(findSecretViolation(redactSecrets(setCookieLeaf)), null);

    // Non-standard value under leaf_session= still caught by isSecretKeyName
    assert.equal(isSecretKeyName('leaf_session'), true);
    assert.equal(isSecretKeyName('leafSession'), true);
    assert.equal(isSecretKeyName('cookie'), true);
    assert.equal(isSecretKeyName('Set-Cookie'), true);
    assert.equal(isSecretKeyName('auth_cookie'), true);
    assert.equal(isSecretKeyName('session_cookie'), true);
    for (const benignKey of [
      'cookie_name', 'cookie_domain', 'cookie_path', 'cookie_samesite', 'cookie_max_age',
      'cookie_secure', 'cookie_httponly', 'use_cookies', 'session_cookie_name', 'leaf_session_ttl_ms',
    ]) {
      assert.equal(isSecretKeyName(benignKey), false, `expected benign key: ${benignKey}`);
    }
    assert.ok(findSecretViolation('leaf_session=opaque_custom_session_val_123'));
    assert.equal(redactSecrets('leaf_session=opaque_custom_session_val_123'), 'leaf_session=[REDACTED]');

    // 2. General HTTP Cookie / Set-Cookie headers (multi-cookie, attributes, Expires, JSON, double-escaped JSON)
    const multiCookie = 'Cookie: session=abc123def456; csrf=xyz789 | Status: 200';
    assert.match(findSecretViolation(multiCookie) ?? '', /cookie_header/);
    assert.equal(redactSecrets(multiCookie), 'Cookie: session=[REDACTED]; csrf=[REDACTED] | Status: 200');
    assert.equal(findSecretViolation(redactSecrets(multiCookie)), null);

    const setCookieWithExpires =
      'Set-Cookie: __Host-sid=secret999==; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; Secure; HttpOnly; SameSite=Lax';
    assert.match(findSecretViolation(setCookieWithExpires) ?? '', /cookie_header/);
    assert.equal(
      redactSecrets(setCookieWithExpires),
      'Set-Cookie: __Host-sid=[REDACTED]; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; Secure; HttpOnly; SameSite=Lax',
    );
    assert.equal(findSecretViolation(redactSecrets(setCookieWithExpires)), null);

    const cookieJson = JSON.stringify({
      Cookie: `leaf_session=${ownerSession}; sid=secret999`,
      'Set-Cookie': 'csrf=xyz789; Path=/; HttpOnly',
      ok: true,
    });
    assert.ok(findSecretViolation(cookieJson));
    const cookieJsonRedacted = redactSecrets(cookieJson);
    assert.equal(findSecretViolation(cookieJsonRedacted), null);
    assert.deepEqual(JSON.parse(cookieJsonRedacted), {
      Cookie: 'leaf_session=[REDACTED]; sid=[REDACTED]',
      'Set-Cookie': 'csrf=[REDACTED]; Path=/; HttpOnly',
      ok: true,
    });

    const doubleEscapedCookieJson = JSON.stringify({
      nested: JSON.stringify({ Cookie: 'sid=secret999; csrf=abc123', raw: `Cookie: leaf_session=${ownerSession}` }),
    });
    assert.ok(findSecretViolation(doubleEscapedCookieJson));
    const doubleEscapedRedacted = redactSecrets(doubleEscapedCookieJson);
    assert.equal(findSecretViolation(doubleEscapedRedacted), null);
    const parsedDoubleCookie = JSON.parse(
      (JSON.parse(doubleEscapedRedacted) as { nested: string }).nested,
    ) as Record<string, string>;
    assert.deepEqual(parsedDoubleCookie, {
      Cookie: 'sid=[REDACTED]; csrf=[REDACTED]',
      raw: 'Cookie: leaf_session=[REDACTED]',
    });

    // 3. Authorization: Token <credential> (plain, Proxy-Authorization, JSON, double-escaped JSON)
    for (const hdr of [
      `Authorization: Token ${authTokenVal}`,
      `Proxy-Authorization: Token ${authTokenVal}`,
      `authorization: token ${authTokenVal}`,
    ]) {
      assert.match(findSecretViolation(hdr) ?? '', /authorization_header/);
      const redacted = redactSecrets(hdr);
      assert.ok(redacted.endsWith(' [REDACTED]'), `unexpected Authorization redaction: ${redacted}`);
      assert.equal(redacted.includes(authTokenVal), false);
      assert.equal(findSecretViolation(redacted), null);
    }

    const authJson = JSON.stringify({
      headers: { Authorization: `Token ${authTokenVal}` },
      nested: JSON.stringify({ Authorization: `Token ${authTokenVal}` }),
    });
    assert.ok(findSecretViolation(authJson));
    const authJsonRedacted = redactSecrets(authJson);
    assert.equal(findSecretViolation(authJsonRedacted), null);
    const parsedAuthOuter = JSON.parse(authJsonRedacted) as { headers: { Authorization: string }; nested: string };
    assert.equal(parsedAuthOuter.headers.Authorization, 'Token [REDACTED]');
    assert.deepEqual(JSON.parse(parsedAuthOuter.nested), { Authorization: 'Token [REDACTED]' });

    // 4. Structured object inspection & redactSecretValue symmetry
    const rawReqObj = {
      headers: {
        Cookie: `leaf_session=${ownerSession}; sid=secret999`,
        'Set-Cookie': [`leaf_session=${editorSession}; Path=/; HttpOnly`, 'csrf=xyz789; SameSite=Lax'],
        Authorization: `Token ${authTokenVal}`,
      },
      leaf_session: 'custom_val_999',
      usage: { inputTokens: 1200, outputTokens: 300 },
    };
    assert.ok(findSecretViolation(rawReqObj));
    const redactedObj = redactSecretValue(rawReqObj);
    assert.deepEqual(redactedObj, {
      headers: {
        Cookie: 'leaf_session=[REDACTED]; sid=[REDACTED]',
        'Set-Cookie': ['leaf_session=[REDACTED]; Path=/; HttpOnly', 'csrf=[REDACTED]; SameSite=Lax'],
        Authorization: 'Token [REDACTED]',
      },
      leaf_session: '[REDACTED]',
      usage: { inputTokens: 1200, outputTokens: 300 },
    });
    assert.equal(findSecretViolation(redactedObj), null);

    // 5. Benign non-credential text must have ZERO false positives
    for (const benign of [
      'Auth design note: cookie: SameSite=Lax; HttpOnly prevents CSRF.',
      'Set cookie: HttpOnly; Secure; SameSite=Strict; Path=/',
      'Set-Cookie: Path=/; HttpOnly; SameSite=Lax',
      'Set-Cookie: leaf_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
      'Cookie: leaf_session=[REDACTED]; HttpOnly',
      'cookie: see RFC 6265',
      'Set-Cookie: header missing',
      'cookie_name=leaf_session cookie_domain=example.com cookie_path=/ cookie_samesite=Lax',
      'leaf_session_ttl_ms=2592000000 session_id=abc123456789',
      'curl --cookie /tmp/cookies.txt https://example.com',
      'Authorization: Token required',
      'Authorization: Token missing',
      'Authorization: Token <your-token>',
      'Authorization: Token [REDACTED]',
      'owner.123.config editor.v2.summary',
    ]) {
      assert.equal(findSecretViolation(benign), null, `false positive on benign text: ${benign}`);
      assert.equal(redactSecrets(benign), benign, `mutated benign text: ${benign}`);
    }
    assert.equal(
      findSecretViolation({
        Cookie: 'SameSite=Lax; HttpOnly',
        'Set-Cookie': ['leaf_session=; Max-Age=0; Path=/; HttpOnly'],
        Authorization: 'Token required',
      }),
      null,
    );
  });

  it('masks short (>=8 char) and special-character Bearer tokens alongside X-Leaf-Token/X-Leaf-Root-Token and preserves shared DAG references', () => {
    const shortBearer = 'pass12345678';
    const specialBearer = 's3cr3t!@#$%^&*+=~';
    const shortSpecialBearer = 'p@ss!#12';
    const leafToken = 'leafTok!@#$%^&*+=~';
    const leafRootToken = 'rootTok!@#$%^&*+=~';
    const sessionKey = 'sessKey!@#$%^&*+=~';

    const secretInputs: ReadonlyArray<readonly [string, string, string]> = [
      [`Authorization: Bearer ${shortBearer}`, shortBearer, 'Authorization: Bearer [REDACTED]'],
      [`Authorization: Bearer ${specialBearer}`, specialBearer, 'Authorization: Bearer [REDACTED]'],
      [`Authorization: Bearer ${shortSpecialBearer}`, shortSpecialBearer, 'Authorization: Bearer [REDACTED]'],
      [`Proxy-Authorization: Bearer ${specialBearer}`, specialBearer, 'Proxy-Authorization: Bearer [REDACTED]'],
      [`curl -H "Authorization: Bearer ${specialBearer}" https://api.example.com`, specialBearer, 'curl -H "Authorization: Bearer [REDACTED]" https://api.example.com'],
      [`Bearer ${shortBearer}, retry=1`, shortBearer, 'Bearer [REDACTED], retry=1'],
      [`Bearer ${specialBearer}; next`, specialBearer, 'Bearer [REDACTED]; next'],
      [`X-Leaf-Token: ${leafToken}`, leafToken, 'X-Leaf-Token: [REDACTED]'],
      [`X-Leaf-Root-Token: ${leafRootToken}`, leafRootToken, 'X-Leaf-Root-Token: [REDACTED]'],
      [`X-Session-Key: ${sessionKey}`, sessionKey, 'X-Session-Key: [REDACTED]'],
      [`curl -H "X-Leaf-Token: ${leafToken}" https://api.example.com`, leafToken, 'curl -H "X-Leaf-Token: [REDACTED]" https://api.example.com'],
    ];

    for (const [raw, secret, expected] of secretInputs) {
      assert.ok(findSecretViolation(raw), `expected violation for: ${raw}`);
      const redacted = redactSecrets(raw);
      assert.equal(redacted, expected, `unexpected redaction for: ${raw}`);
      assert.equal(redacted.includes(secret), false, `raw secret leaked in: ${redacted}`);
      assert.equal(findSecretViolation(redacted), null, `redacted output must be clean: ${redacted}`);
    }

    // JSON and double-escaped JSON preserve valid structure while stopping before quotes/backslashes
    const jsonAuth = JSON.stringify({
      headers: {
        Authorization: `Bearer ${specialBearer}`,
        'X-Leaf-Token': leafToken,
        'X-Leaf-Root-Token': leafRootToken,
      },
      nested: JSON.stringify({ Authorization: `Bearer ${shortSpecialBearer}` }),
    });
    assert.ok(findSecretViolation(jsonAuth));
    const jsonAuthRedacted = redactSecrets(jsonAuth);
    assert.equal(findSecretViolation(jsonAuthRedacted), null);
    const parsedOuter = JSON.parse(jsonAuthRedacted) as {
      headers: Record<string, string>;
      nested: string;
    };
    assert.deepEqual(parsedOuter.headers, {
      Authorization: 'Bearer [REDACTED]',
      'X-Leaf-Token': '[REDACTED]',
      'X-Leaf-Root-Token': '[REDACTED]',
    });
    assert.deepEqual(JSON.parse(parsedOuter.nested), {
      Authorization: 'Bearer [REDACTED]',
    });

    // Structured object redaction + shared DAG preservation + circular cycle protection
    const sharedLinks = [{ id: 'worker-1', name: `Worker Authorization: Bearer ${shortBearer}` }];
    const structured = {
      headers: {
        Authorization: `Bearer ${specialBearer}`,
        'Proxy-Authorization': `Bearer ${shortSpecialBearer}`,
        'X-Leaf-Token': leafToken,
        'X-Leaf-Root-Token': leafRootToken,
      },
      turnA: { delegatedActors: sharedLinks },
      turnB: { delegatedActors: sharedLinks },
    };
    assert.ok(findSecretViolation(structured));
    const redactedStruct = redactSecretValue(structured, 0, new WeakSet(), new Map());
    assert.deepEqual(redactedStruct, {
      headers: {
        Authorization: 'Bearer [REDACTED]',
        'Proxy-Authorization': 'Bearer [REDACTED]',
        'X-Leaf-Token': '[REDACTED]',
        'X-Leaf-Root-Token': '[REDACTED]',
      },
      turnA: { delegatedActors: [{ id: 'worker-1', name: 'Worker Authorization: Bearer [REDACTED]' }] },
      turnB: { delegatedActors: [{ id: 'worker-1', name: 'Worker Authorization: Bearer [REDACTED]' }] },
    });
    assert.equal(findSecretViolation(redactedStruct), null);

    const cyclic: Record<string, unknown> = { label: 'root' };
    cyclic.self = cyclic;
    const redactedCyclic = redactSecretValue(cyclic);
    assert.equal(redactedCyclic.label, 'root');
    assert.equal(redactedCyclic.self, '[REDACTED_CIRCULAR]');

    // Benign prose & placeholders must never false-positive
    for (const benign of [
      'Valid LeafSig or node Bearer authentication required',
      'Bearer session/editor token (or LEAF_SESSION_TOKEN)',
      'Authorization: Bearer required',
      'Authorization: Bearer missing',
      'Authorization: Bearer placeholder',
      'Authorization: Bearer [REDACTED]',
      'Authorization: Bearer <your-token>',
      'Authorization: Bearer ${API_TOKEN}',
      'Authorization: Bearer $API_TOKEN',
      'Authorization: Bearer ********',
      'Authorization: Bearer ••••••••',
      'X-Leaf-Token: [REDACTED]',
      'X-Leaf-Root-Token: <token>',
    ]) {
      assert.equal(findSecretViolation(benign), null, `false positive on benign: ${benign}`);
      assert.equal(redactSecrets(benign), benign, `mutated benign text: ${benign}`);
    }
  });

  it('redactDiagnosticsText and buildDiagnosticsBundle mask all 10 credential classes without corrupting benign config lines', async () => {
    const githubPat = ['ghp', '0123456789abcdefABCDEF0123'].join('_');
    const githubFinePat = ['github', 'pat', '11ABCDEF0123456789_xyz9876543210'].join('_');
    const stripeKey = ['sk', 'live', '0123456789abcdefABCDEF0123'].join('_');
    const gitlabPat = ['glpat', '0123456789abcdef0123'].join('_');
    const awsKeyId = ['AK', 'IA', '0123456789ABCDEF'].join('');
    const aliyunKeyId = ['LT', 'AI', '5tAbCdEfGhIjKlMn'].join('');
    const leafPairCode = ['lp', 'AbCdEfGhIjKlMnOpQrStUvWx01234567'].join('_');
    const leafSessionTok = `owner.1766638579000.0123456789abcdef.${'a1b2c3d4'.repeat(8)}`;
    const pemBlock = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC',
      '-----END ' + 'PRIVATE KEY-----',
    ].join('\n');
    const basicCred = 'dXNlcjpzZWNyZXRfcGFzcw==';
    const tokenAuthVal = 'tok_header_secret_12345';
    const bearerSpecial = 'b3ar3r!@#123';
    const xSessionVal = 'sess_hdr_secret_98765';
    const openaiEnvVal = 'env_openai_secret_111';
    const leafAuthEnvVal = 'env_leaf_auth_secret_222';
    const feishuEnvVal = 'env_feishu_secret_333';
    const dbPassEnvVal = 'env_db_pass_secret_444';
    const cookieLeafVal = 'cookie_leaf_session_secret_555';
    const urlPass = 'url_embedded_pass_666';
    const queryKeyVal = 'query_key_secret_777888';
    const queryTokVal = 'query_tok_secret_888999';

    const benignLines = [
      'rootRuntime=api rootModel=gpt-4o workerModel=claude/sonnet',
      'provider=openai baseUrl=https://[redacted] keyConfigured=false',
      'max_tokens=4096 token_count=500 session_id=sess-123 cookie_name=leaf_session leaf_session_ttl_ms=2592000000',
      'Valid LeafSig or node Bearer authentication required',
      'configRejectionCode=client_400_non_retryable',
    ];

    const sampleInput = [
      `OPENAI_API_KEY=${openaiEnvVal}`,
      `LEAF_AUTH_TOKEN=${leafAuthEnvVal}`,
      `FEISHU_APP_SECRET=${feishuEnvVal}`,
      `DB_PASSWORD=${dbPassEnvVal}`,
      `X-Session-Key: ${xSessionVal}`,
      `Authorization: Basic ${basicCred}`,
      `Authorization: Token ${tokenAuthVal}`,
      `Authorization: Bearer ${bearerSpecial}`,
      `Cookie: theme=dark; leaf_session=${cookieLeafVal}; locale=en`,
      `Cookie: a=1; leaf_session=${leafSessionTok}`,
      `tokens: ${githubPat} ${githubFinePat} ${stripeKey} ${gitlabPat}`,
      `cloud: ${awsKeyId} ${aliyunKeyId}`,
      pemBlock,
      `leaf: ${leafPairCode} ${leafSessionTok}`,
      `proxy: https://svcuser:${urlPass}@proxy.example.invalid:8443/v1`,
      `endpoint: https://api.example.invalid/v1/models?key=${queryKeyVal}&token=${queryTokVal}&alt=sse`,
      ...benignLines,
    ].join('\n');

    const redacted = redactDiagnosticsText(sampleInput);
    const leakedValues = [
      openaiEnvVal, leafAuthEnvVal, feishuEnvVal, dbPassEnvVal,
      xSessionVal, basicCred, tokenAuthVal, bearerSpecial,
      cookieLeafVal, leafSessionTok, githubPat, githubFinePat,
      stripeKey, gitlabPat, awsKeyId, aliyunKeyId,
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC',
      leafPairCode, urlPass, queryKeyVal, queryTokVal,
    ];
    for (const secret of leakedValues) {
      assert.equal(redacted.includes(secret), false, `redactDiagnosticsText leaked: ${secret}`);
    }
    assert.equal(findSecretViolation(redacted), null, `redacted diagnostics still flagged: ${redacted}`);
    assert.ok(redacted.includes('OPENAI_API_KEY=[REDACTED]'));
    assert.ok(redacted.includes('LEAF_AUTH_TOKEN=[REDACTED]'));
    assert.ok(redacted.includes('FEISHU_APP_SECRET=[REDACTED]'));
    assert.ok(redacted.includes('DB_PASSWORD=[REDACTED]'));
    assert.ok(redacted.includes('X-Session-Key: [REDACTED]'));
    assert.ok(redacted.includes('Authorization: Basic [REDACTED]'));
    assert.ok(redacted.includes('Authorization: Token [REDACTED]'));
    assert.ok(redacted.includes('Authorization: Bearer [REDACTED]'));
    assert.ok(redacted.includes('Cookie: theme=[REDACTED]; leaf_session=[REDACTED]; locale=[REDACTED]'));
    assert.ok(redacted.includes('[REDACTED_PRIVATE_KEY]'));
    assert.ok(redacted.includes('https://[REDACTED]@proxy.example.invalid:8443/v1'));
    assert.ok(redacted.includes('?key=[REDACTED]&token=[REDACTED]&alt=sse'));
    for (const line of benignLines) {
      assert.ok(redacted.includes(line), `benign diagnostics line mutated: ${line}`);
    }

    // Verify buildDiagnosticsBundle applies the same redaction to tailed log files
    const diagDir = makeTempDir('leaf-diag-bundle-');
    const logsDir = path.join(diagDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'gateway.log'),
      [
        `OPENAI_API_KEY=${openaiEnvVal}`,
        `Cookie: a=1; leaf_session=${cookieLeafVal}`,
        `Authorization: Basic ${basicCred}`,
        `cloud=${awsKeyId} pair=${leafPairCode}`,
      ].join('\n'),
      'utf8',
    );
    const bundle = await buildDiagnosticsBundle({
      dataDir: diagDir,
      logNames: ['gateway.log'],
      sections: { env: `X-Session-Key: ${xSessionVal}` },
    });
    for (const secret of [openaiEnvVal, cookieLeafVal, basicCred, awsKeyId, leafPairCode, xSessionVal]) {
      assert.equal(bundle.includes(secret), false, `buildDiagnosticsBundle leaked: ${secret}`);
    }
    assert.equal(findSecretViolation(bundle), null);
  });
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  AMBIENT_PROVIDER_API_KEYS,
  DEFAULT_SENSITIVE_READ_PATTERNS,
  DEFAULT_SENSITIVE_WRITE_PATTERNS,
  UploadSecurityError,
  createExplicitDenyReadMatcher,
  findSecretViolation,
  globPatternToRegex,
  isForbiddenUploadRootPath,
  isSanitizedDeliverableTarget,
  isSensitiveFilePath,
  isSensitiveLocalCommandEnvKey,
  isValidDeliverableGraphPath,
  readFileSafelyForUpload,
  redactSecrets,
  sanitizeLocalCommandEnv,
  stripAmbientProviderApiKeys,
  validateSafeUploadPath,
} from '../src/index.ts';

it('strips ambient provider keys case-insensitively for CLI children without changing the HTTP environment', () => {
  const env = Object.freeze({ OPENAI_API_KEY: 'host', Codex_Api_Key: 'host', ANTHROPIC_AUTH_TOKEN: 'host', HOME: '/home/test' });
  assert.deepEqual(stripAmbientProviderApiKeys(env), { HOME: env.HOME });
  assert.equal(env.OPENAI_API_KEY, 'host');
});

describe('platform/security-policy (unified sensitive-path & upload hardening)', () => {
  let tmpDir: string;
  let workDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sec-policy-'));
    workDir = path.join(tmpDir, 'work');
    outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks all sensitive credential, key, env, handover, keychain, and hidden home paths consistently', () => {
    const fakeHome = '/Users/devuser';
    const blockedPaths = [
      // Private keys & certs
      'server.pem',
      'certs/ca.pem',
      'certs/CA.PEM',
      'tls.key',
      'certs/server.key',
      'certs/SERVER.KEY',
      'bundle.p12',
      'certs/identity.pfx',
      'vault/passwords.kdbx',
      // Secrets & credentials
      'secrets/foo.txt',
      'nested/secrets/api.txt',
      'nested/secret/data.json',
      'my-credentials.json',
      'sub/foo_credentials.json',
      'sub/client_secret.json',
      'auth.json',
      'sub/auth.json',
      // Handover & browser-runs
      'handover-jd.json',
      'ops/HANDOVER-2026.JSON',
      'browser-runs/run-1/handover-jd.json',
      'browser-runs/profile/cookies.sqlite',
      // Env files (root & nested, including *.env.*)
      '.env',
      'sub/.env',
      '.env.production',
      'sub/.env.local',
      'prod.env',
      'foo.env.local',
      'nested/app.env.production',
      // Relative .. traversal bypass attempt
      'server.key/x/..',
      'nested/foo.env.local/sub/..',
      // Other-user tilde paths
      '~root/.ssh/id_rsa',
      '~otheruser/notes.txt',
      // Keychains & Library/Cookies
      'login.keychain-db',
      `${fakeHome}/Library/Keychains/login.keychain-db`,
      `${fakeHome}/Library/Cookies/Cookies.binarycookies`,
      'backup/System.KEYCHAIN',
      // Sensitive dot-dirs & home credential dirs
      '~/.ssh/id_rsa',
      `${fakeHome}/.ssh/id_ed25519`,
      `${fakeHome}/.gnupg/secring.gpg`,
      `${fakeHome}/.aws/credentials`,
      `${fakeHome}/.kube/config`,
      `${fakeHome}/.docker/config.json`,
      `${fakeHome}/.config/tool/session.json`,
      `${fakeHome}/.netrc`,
      `${fakeHome}/.npmrc`,
      `${fakeHome}/.pypirc`,
      `${fakeHome}/.git-credentials`,
      `${fakeHome}/.hidden-cli/state.json`,
      `${workDir}/.hidden-token`,
      `${workDir}/sub/.hidden-dir/file.txt`,
      `${workDir}/.git/config`,
      `${workDir}/.claude/settings.json`,
      `${workDir}/.vscode/settings.json`,
      `${workDir}/.idea/workspace.xml`,
      // Internal state DBs
      `${workDir}/state.db`,
      `${workDir}/state.db-wal`,
      `${workDir}/im-state.db`,
      `${workDir}/im-state.db-shm`,
      // Virtual / system credential paths (including uppercase case-sensitivity bypasses)
      '/proc/self/environ',
      '/PROC/self/environ',
      '/sys/kernel/notes',
      '/etc/shadow',
      '/ETC/SHADOW',
      '/etc/master.passwd',
      '/private/etc/sudoers',
      '/Private/Etc/Master.Passwd',
    ];

    for (const candidate of blockedPaths) {
      const res = isSensitiveFilePath(candidate, {
        homeDir: fakeHome,
        workFileRoots: [workDir],
      });
      assert.equal(
        res.blocked,
        true,
        `Expected isSensitiveFilePath(${JSON.stringify(candidate)}) to be blocked`,
      );
      assert.ok(res.reason && res.reason.length > 0, `Expected non-empty reason for ${candidate}`);
    }

    // Even when matchingRoot === homeDir, Library/Cookies and Library/Keychains must NOT be skipped
    for (const libPath of [
      `${fakeHome}/Library/Cookies/Cookies.binarycookies`,
      `${fakeHome}/Library/Keychains/login.keychain-db`,
    ]) {
      const res = isSensitiveFilePath(libPath, { homeDir: fakeHome, workFileRoots: [fakeHome] });
      assert.equal(res.blocked, true, `Expected ${libPath} blocked even when workFileRoots=[homeDir]`);
    }
  });

  it('allows normal deliverables, source files, docs, operational dot-dirs, and code/doc files containing secret/credential/token in names', () => {
    const fakeHome = '/Users/devuser';
    const allowedPaths = [
      'deliver/report.html',
      'deliver/chart.png',
      '/deliver/report.html',
      '/deliver/chart.png',
      'src/index.ts',
      'docs/README.md',
      'docs/guide.md',
      'apps/console/src/App.tsx',
      'docs/handover-summary.md',
      'data/report-handover.json',
      'notes/key-findings.md',
      'schema/primary-keys.json',
      'notes/p12-overview.md',
      // Code/doc/media files with secret/credential/token/keychain in name (NO false positives!)
      'packages/runner/src/credential-lock.ts',
      'packages/platform/src/secret-guard.ts',
      'packages/gateway/src/auth-token.ts',
      'docs/secret-audit.md',
      'deliver/secret-report.html',
      'deliver/credentials-chart.png',
      'deliver/token-summary.pdf',
      'deliver/secret-metrics.csv',
      'src/keychain-helper.ts',
      // Ancestor directory containing secret/credential (not explicit `secrets/` or `secret/`)
      'secret-worktree/deliver/report.html',
      'credential-audit-repo/src/index.ts',
      // Explicit operational dot-dirs (.worktrees, .github) as intermediate dirs
      '.worktrees/feat-1/deliver/report.html',
      '.github/workflows/ci.yml',
      `${workDir}/.worktrees/feat-1/deliver/report.html`,
      `${workDir}/.github/workflows/ci.yml`,
      `${workDir}/deliver/report.html`,
      `${workDir}/deliver/chart.png`,
      `${workDir}/src/index.ts`,
      `${workDir}/docs/README.md`,
      `${fakeHome}/LeafAgent/projects/deliver/report.html`,
      `${fakeHome}/.leaf/attachments/chart.png`,
    ];

    for (const candidate of allowedPaths) {
      const res = isSensitiveFilePath(candidate, {
        homeDir: fakeHome,
        workFileRoots: [workDir, `${fakeHome}/.leaf/attachments`],
      });
      assert.equal(
        res.blocked,
        false,
        `Expected isSensitiveFilePath(${JSON.stringify(candidate)}) to be allowed, got: ${res.reason}`,
      );
    }
  });

  it('readFileSafelyForUpload rejects hardlinks (nlink > 1), symlinks (O_NOFOLLOW), sensitive files, and oversized files while reading normal deliverables', () => {
    // Normal deliverable succeeds
    const reportPath = path.join(workDir, 'deliver', 'report.html');
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, '<h1>Quarterly Report</h1>\n', 'utf8');

    const ok = readFileSafelyForUpload(reportPath, {
      maxBytes: 1024 * 1024,
      allowRoots: [workDir],
    });
    assert.equal(ok.buffer.toString('utf8'), '<h1>Quarterly Report</h1>\n');
    assert.equal(ok.sizeBytes, Buffer.byteLength('<h1>Quarterly Report</h1>\n'));
    assert.equal(ok.realPath, fs.realpathSync(reportPath));

    // Hardlink (nlink === 2) is rejected fail-closed with HARDLINK_BLOCKED
    const hardlinkTarget = path.join(workDir, 'hardlink-source.txt');
    const hardlinkAlias = path.join(workDir, 'hardlink-alias.txt');
    fs.writeFileSync(hardlinkTarget, 'sensitive-or-shared-inode\n', 'utf8');
    fs.linkSync(hardlinkTarget, hardlinkAlias);
    assert.equal(fs.statSync(hardlinkAlias).nlink, 2);

    assert.throws(
      () => readFileSafelyForUpload(hardlinkAlias, { maxBytes: 1024, allowRoots: [workDir] }),
      (err: unknown) =>
        err instanceof UploadSecurityError &&
        err.code === 'HARDLINK_BLOCKED' &&
        /HARDLINK_BLOCKED/.test(err.message),
    );
    assert.throws(
      () => validateSafeUploadPath(hardlinkAlias, { allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'HARDLINK_BLOCKED',
    );

    // Symlink (even to an allowed file inside allowRoots!) is rejected by O_NOFOLLOW
    const symlinkInside = path.join(workDir, 'link-to-report.html');
    fs.symlinkSync(reportPath, symlinkInside);
    assert.throws(
      () => readFileSafelyForUpload(symlinkInside, { maxBytes: 1024, allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'SYMLINK_BLOCKED',
    );

    // Symlink escaping outside allowRoots is rejected
    const outsideFile = path.join(outsideDir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside-data\n', 'utf8');
    const symlinkEscape = path.join(workDir, 'escape.txt');
    fs.symlinkSync(outsideFile, symlinkEscape);
    assert.throws(
      () => readFileSafelyForUpload(symlinkEscape, { maxBytes: 1024, allowRoots: [workDir] }),
      (err: unknown) =>
        err instanceof UploadSecurityError &&
        (err.code === 'PATH_DENIED' || err.code === 'SYMLINK_BLOCKED'),
    );

    // Sensitive files inside allowRoots are all rejected
    const sensitiveRelPaths = [
      'server.pem',
      'certs/api.key',
      'bundle.p12',
      'secrets/foo.txt',
      'my-credentials.json',
      'handover-jd.json',
      'sub/.env',
      '.env.production',
      'login.keychain-db',
      '.hidden-cred',
    ];
    for (const rel of sensitiveRelPaths) {
      const full = path.join(workDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'SECRET_DATA\n', 'utf8');
      assert.throws(
        () => readFileSafelyForUpload(full, { maxBytes: 1024, allowRoots: [workDir] }),
        (err: unknown) => err instanceof UploadSecurityError && err.code === 'PATH_DENIED',
        `Expected readFileSafelyForUpload to block ${rel}`,
      );
    }

    // Oversized file is rejected
    const bigFile = path.join(workDir, 'big.bin');
    fs.writeFileSync(bigFile, Buffer.alloc(2048, 0x41));
    assert.throws(
      () => readFileSafelyForUpload(bigFile, { maxBytes: 1024, allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE',
    );

    // Directory is rejected as NOT_REGULAR_FILE
    const subDir = path.join(workDir, 'subdir');
    fs.mkdirSync(subDir, { recursive: true });
    assert.throws(
      () => readFileSafelyForUpload(subDir, { maxBytes: 1024, allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'NOT_REGULAR_FILE',
    );

    // Intermediate-directory symlink inside allowRoots is rejected with SYMLINK_BLOCKED
    const realSub = path.join(workDir, 'real-sub');
    fs.mkdirSync(realSub, { recursive: true });
    const innerFile = path.join(realSub, 'doc.txt');
    fs.writeFileSync(innerFile, 'inner-ok\n', 'utf8');
    const linkSub = path.join(workDir, 'link-sub');
    fs.symlinkSync(realSub, linkSub);
    assert.throws(
      () => readFileSafelyForUpload(path.join(linkSub, 'doc.txt'), { maxBytes: 1024, allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'SYMLINK_BLOCKED',
    );
    assert.throws(
      () => validateSafeUploadPath(path.join(linkSub, 'doc.txt'), { allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'SYMLINK_BLOCKED',
    );

    // Invalid maxBytes is rejected up front
    assert.throws(
      () => readFileSafelyForUpload(reportPath, { maxBytes: -1, allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'PATH_DENIED',
    );
    assert.throws(
      () => readFileSafelyForUpload(reportPath, { maxBytes: Number.NaN, allowRoots: [workDir] }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'PATH_DENIED',
    );

    // FIFO (named pipe) is rejected immediately without blocking the event loop (O_NONBLOCK)
    if (process.platform !== 'win32') {
      const fifoPath = path.join(workDir, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);
      const started = Date.now();
      assert.throws(
        () => readFileSafelyForUpload(fifoPath, { maxBytes: 1024, allowRoots: [workDir] }),
        (err: unknown) => err instanceof UploadSecurityError && err.code === 'NOT_REGULAR_FILE',
      );
      assert.ok(Date.now() - started < 2000, 'FIFO rejection must not block the event loop');
    }
  });

  it('globPatternToRegex supports ** globstar and matches DEFAULT_SENSITIVE_READ_PATTERNS accurately', () => {
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('~/.ssh'));
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('.env'));
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('**/.env'));
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('**/*.pem'));
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('**/secrets/**'));
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('**/vault/**'));
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('**/provider-keys.json'));
    assert.ok(DEFAULT_SENSITIVE_READ_PATTERNS.includes('**/leaf.db*'));
    assert.ok(DEFAULT_SENSITIVE_WRITE_PATTERNS.includes('**/vault/**'));
    assert.ok(DEFAULT_SENSITIVE_WRITE_PATTERNS.includes('**/provider-keys.json'));
    assert.ok(DEFAULT_SENSITIVE_WRITE_PATTERNS.includes('**/leaf.db*'));
    assert.equal(isSensitiveFilePath('vault/user1/openai_api_key.secret.json').blocked, true);
    assert.equal(isSensitiveFilePath('/var/lib/leaf/vault/user1/token.secret.json').blocked, true);

    const envRe = globPatternToRegex('**/.env', { caseInsensitive: true });
    assert.equal(envRe.test('.env'), true);
    assert.equal(envRe.test('sub/.env'), true);
    assert.equal(envRe.test('a/b/c/.env'), true);
    assert.equal(envRe.test('docs/README.md'), false);

    const secretsRe = globPatternToRegex('**/secrets/**', { caseInsensitive: true });
    assert.equal(secretsRe.test('secrets/foo.txt'), true);
    assert.equal(secretsRe.test('a/b/secrets/api.txt'), true);
    assert.equal(secretsRe.test('deliver/report.html'), false);

    const handoverRe = globPatternToRegex('**/handover-*.json', { caseInsensitive: true });
    assert.equal(handoverRe.test('handover-jd.json'), true);
    assert.equal(handoverRe.test('browser-runs/r1/HANDOVER-1.JSON'), true);
    assert.equal(handoverRe.test('docs/handover-summary.md'), false);
  });

  it('allows dedicated /var/lib/leaf* upload/workspace subdirs while blocking bare roots, internal state dirs/files, and symlink escapes', () => {
    // 1. Bare /var/lib/leaf & /var/lib/leaf-dev roots, versioned state roots, traversals, and internal state subpaths remain forbidden
    const forbiddenRoots = [
      '/var/lib/leaf',
      '/var/lib/leaf/',
      '/VAR/LIB/LEAF',
      '/var/lib/leaf-dev',
      '/var/lib/leaf-dev/',
      '/private/var/lib/leaf',
      '/private/var/lib/leaf-dev',
      '/var/lib/leaf/uploads/..',
      '/var/lib/leaf/uploads/../',
      '/var/lib/leaf/uploads/../.config',
      '/var/lib/leaf/uploads/../leaf.db',
      '/var/lib/leaf/uploads/../settings.json',
      '/var/lib/leaf/v4',
      '/var/lib/leaf/v4/uploads/..',
      '/var/lib/leaf/cutover',
      '/var/lib/leaf/cutover/current',
      '/var/lib/leaf/cutover/current/uploads/..',
      '/var/lib/leaf/data',
      '/var/lib/leaf-dev/state',
      '/var/lib/leaf/.config',
      '/var/lib/leaf/.config/app',
      '/var/lib/leaf/secrets',
      '/var/lib/leaf/vault',
      '/var/lib/leaf/db',
      '/var/lib/leaf/auth',
      '/var/lib/leaf/traces',
      '/var/lib/leaf/backups',
      '/var/lib/leaf/agy-homes',
      '/var/lib/leaf/delegate-homes/a1',
      '/var/lib/leaf/leaf.db',
      '/var/lib/leaf/state.db',
      '/var/lib/leaf/provider-keys.json',
      '/var/lib/leaf/settings.json',
      '/var/lib/leaf/policy.json',
      '/var/lib/leaf/uploads/.config',
      '/var/lib/leaf/uploads/secrets',
      '/var/lib/leaf/workspaces/project/.ssh',
      '/var/lib/leaf/workspaces/project/..hidden',
    ];
    for (const root of forbiddenRoots) {
      assert.equal(
        isForbiddenUploadRootPath(root),
        true,
        `Expected isForbiddenUploadRootPath(${JSON.stringify(root)}) === true`,
      );
    }

    // 2. Legitimate dedicated subdirectories under /var/lib/leaf* (Docker/systemd defaults) are allowed as upload roots
    const allowedRoots = [
      '/var/lib/leaf/uploads',
      '/var/lib/leaf/uploads/2026',
      '/var/lib/leaf/attachments',
      '/var/lib/leaf/attachments/feishu',
      '/var/lib/leaf/workspaces',
      '/var/lib/leaf/workspaces/project',
      '/var/lib/leaf/workspace',
      '/var/lib/leaf/work',
      '/var/lib/leaf/deliver',
      '/var/lib/leaf/deliverables',
      '/var/lib/leaf/worktrees',
      '/var/lib/leaf/worktrees/feat-1',
      '/var/lib/leaf/v4/uploads',
      '/var/lib/leaf/v4/attachments',
      '/var/lib/leaf/cutover/current/uploads',
      '/var/lib/leaf/cutover/current/attachments',
      '/var/lib/leaf-dev/uploads',
      '/var/lib/leaf-dev/attachments',
      '/var/lib/leaf-dev/workspaces/project',
      '/var/lib/leaf-dev/work',
      '/var/lib/leaf-dev/deliver',
    ];
    for (const root of allowedRoots) {
      assert.equal(
        isForbiddenUploadRootPath(root),
        false,
        `Expected isForbiddenUploadRootPath(${JSON.stringify(root)}) === false`,
      );
    }

    // 3. Sensitive internal files/dirs under /var/lib/leaf*, custom data dirs, and inside upload roots are blocked by isSensitiveFilePath
    const blockedSensitivePaths = [
      '/var/lib/leaf',
      '/var/lib/leaf-dev',
      '/var/lib/leaf/leaf.db',
      '/var/lib/leaf/leaf.db-wal',
      '/var/lib/leaf/leaf.db-shm',
      '/var/lib/leaf/state.db',
      '/var/lib/leaf/custom.db',
      '/var/lib/leaf/custom.sqlite',
      '/var/lib/leaf/.config',
      '/var/lib/leaf/.config/tool/session.json',
      '/var/lib/leaf/provider-keys.json',
      '/var/lib/leaf/settings.json',
      '/var/lib/leaf/policy.json',
      '/var/lib/leaf/secrets/api.txt',
      '/var/lib/leaf/db/custom.db',
      '/var/lib/leaf/auth/session.json',
      '/var/lib/leaf/v4/settings.json',
      '/var/lib/leaf/v4/state.db',
      '/var/lib/leaf/cutover/current/settings.json',
      '/var/lib/leaf-dev/leaf.db',
      '/var/lib/leaf-dev/provider-keys.json',
      '/var/lib/leaf-dev/settings.json',
      '/VAR/LIB/LEAF/SETTINGS.JSON',
      '/var/lib/leaf/uploads/../leaf.db',
      '/var/lib/leaf/uploads/../settings.json',
      '/var/lib/leaf/uploads/leaf.db',
      '/var/lib/leaf/uploads/provider-keys.json',
      '/var/lib/leaf/uploads/.config/app.json',
      '/var/lib/leaf/uploads/secrets/key.txt',
      `${workDir}/leaf.db`,
      `${workDir}/leaf.db-wal`,
      `${workDir}/provider-keys.json`,
      '/tmp/example-workspace/custom-leaf-data/.config/oauth.json',
    ];
    for (const candidate of blockedSensitivePaths) {
      const res = isSensitiveFilePath(candidate, {
        homeDir: '/var/lib/leaf',
        workFileRoots: allowedRoots,
      });
      assert.equal(
        res.blocked,
        true,
        `Expected isSensitiveFilePath(${JSON.stringify(candidate)}) to be blocked`,
      );
    }

    // 4. Normal deliverables and workspace source files under allowed /var/lib/leaf subdirs remain allowed (even with homeDir=/var/lib/leaf)
    const allowedLeafFiles = [
      '/var/lib/leaf/uploads/chart.png',
      '/var/lib/leaf/attachments/invoice.pdf',
      '/var/lib/leaf/workspaces/project/README.md',
      '/var/lib/leaf/workspaces/project/src/db/schema.ts',
      '/var/lib/leaf/workspaces/project/src/auth/login.ts',
      '/var/lib/leaf/workspaces/project/config/settings.json',
      '/var/lib/leaf/workspaces/project/.worktrees/feat-1/deliver/report.html',
      '/var/lib/leaf/work/summary.md',
      '/var/lib/leaf/deliver/report.html',
      '/var/lib/leaf/v4/uploads/screenshot.png',
      '/var/lib/leaf/v4/attachments/doc.pdf',
      '/var/lib/leaf-dev/uploads/demo.png',
    ];
    for (const candidate of allowedLeafFiles) {
      const res = isSensitiveFilePath(candidate, {
        homeDir: '/var/lib/leaf',
        workFileRoots: allowedRoots,
      });
      assert.equal(
        res.blocked,
        false,
        `Expected isSensitiveFilePath(${JSON.stringify(candidate)}) to be allowed, got: ${res.reason}`,
      );
    }

    // 5. Bare /var/lib/leaf and /var/lib/leaf-dev fail closed as allowRoots in validateSafeUploadPath / readFileSafelyForUpload
    for (const bareRoot of ['/var/lib/leaf', '/var/lib/leaf-dev']) {
      assert.throws(
        () => validateSafeUploadPath(path.join(bareRoot, 'uploads', 'report.txt'), { allowRoots: [bareRoot] }),
        (err: unknown) => err instanceof UploadSecurityError && err.code === 'PATH_DENIED',
        `Bare ${bareRoot} must be rejected as an upload root`,
      );
    }

    // 6. Real-disk symlink escapes back to /var/lib/leaf/leaf.db and sibling Leaf state files are blocked
    const simLeafData = path.join(tmpDir, 'sim-leaf-data');
    const simUploads = path.join(simLeafData, 'uploads');
    fs.mkdirSync(simUploads, { recursive: true });
    fs.mkdirSync(path.join(simLeafData, '.config'), { recursive: true });
    const simLeafDb = path.join(simLeafData, 'leaf.db');
    const simProviderKeys = path.join(simLeafData, 'provider-keys.json');
    const simSettings = path.join(simLeafData, 'settings.json');
    const simConfigFile = path.join(simLeafData, '.config', 'app.json');
    const simDeliverable = path.join(simUploads, 'chart.png');
    fs.writeFileSync(simLeafDb, 'SQLite format 3\0', 'utf8');
    fs.writeFileSync(simProviderKeys, '{"openai":"sk-test"}\n', 'utf8');
    fs.writeFileSync(simSettings, '{"workspaceDir":"/tmp/ws"}\n', 'utf8');
    fs.writeFileSync(simConfigFile, '{"session":"secret"}\n', 'utf8');
    fs.writeFileSync(simDeliverable, 'PNGDATA', 'utf8');

    // Control: legitimate file inside uploads subdir succeeds
    const okRead = readFileSafelyForUpload(simDeliverable, {
      maxBytes: 1024,
      allowRoots: [simUploads],
      homeDir: simLeafData,
    });
    assert.equal(okRead.buffer.toString('utf8'), 'PNGDATA');

    // Direct sensitive files inside uploads/ are rejected
    const innerLeafDb = path.join(simUploads, 'leaf.db');
    const innerProviderKeys = path.join(simUploads, 'provider-keys.json');
    const innerConfig = path.join(simUploads, '.config', 'app.json');
    fs.mkdirSync(path.dirname(innerConfig), { recursive: true });
    fs.writeFileSync(innerLeafDb, 'db', 'utf8');
    fs.writeFileSync(innerProviderKeys, '{}', 'utf8');
    fs.writeFileSync(innerConfig, '{}', 'utf8');
    for (const sensitiveTarget of [innerLeafDb, innerProviderKeys, innerConfig, simLeafDb, simProviderKeys, simSettings, simConfigFile]) {
      assert.throws(
        () => readFileSafelyForUpload(sensitiveTarget, { maxBytes: 1024, allowRoots: [simUploads], homeDir: simLeafData }),
        (err: unknown) => err instanceof UploadSecurityError && err.code === 'PATH_DENIED',
        `Expected PATH_DENIED for ${sensitiveTarget}`,
      );
    }

    // Symlink escape directly pointing to /var/lib/leaf/leaf.db (even if dangling) is rejected
    const symlinkToProdLeafDb = path.join(simUploads, 'escape-prod-db.png');
    fs.symlinkSync('/var/lib/leaf/leaf.db', symlinkToProdLeafDb);
    assert.throws(
      () => validateSafeUploadPath(symlinkToProdLeafDb, { allowRoots: [simUploads], homeDir: simLeafData }),
      (err: unknown) => err instanceof UploadSecurityError && (err.code === 'SYMLINK_BLOCKED' || err.code === 'PATH_DENIED'),
    );
    assert.throws(
      () => readFileSafelyForUpload(symlinkToProdLeafDb, { maxBytes: 1024, allowRoots: [simUploads], homeDir: simLeafData }),
      (err: unknown) => err instanceof UploadSecurityError && (err.code === 'SYMLINK_BLOCKED' || err.code === 'PATH_DENIED'),
    );

    // Symlink escape pointing to sibling <dataDir>/leaf.db & settings.json are rejected
    const symlinkToSiblingDb = path.join(simUploads, 'escape-sibling-db.png');
    fs.symlinkSync(simLeafDb, symlinkToSiblingDb);
    assert.throws(
      () => readFileSafelyForUpload(symlinkToSiblingDb, { maxBytes: 1024, allowRoots: [simUploads], homeDir: simLeafData }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'SYMLINK_BLOCKED',
    );

    // Intermediate directory symlink escaping back to simLeafData root is rejected for both leaf.db and settings.json
    const symlinkDirEscape = path.join(simUploads, 'parent-link');
    fs.symlinkSync(simLeafData, symlinkDirEscape);
    assert.throws(
      () => readFileSafelyForUpload(path.join(symlinkDirEscape, 'leaf.db'), { maxBytes: 1024, allowRoots: [simUploads], homeDir: simLeafData }),
      (err: unknown) => err instanceof UploadSecurityError && (err.code === 'PATH_DENIED' || err.code === 'SYMLINK_BLOCKED'),
    );
    assert.throws(
      () => readFileSafelyForUpload(path.join(symlinkDirEscape, 'settings.json'), { maxBytes: 1024, allowRoots: [simUploads], homeDir: simLeafData }),
      (err: unknown) => err instanceof UploadSecurityError && (err.code === 'PATH_DENIED' || err.code === 'SYMLINK_BLOCKED'),
    );
  });

  it('redactSecrets preserves English prose after CLI flags while strictly redacting real secrets', () => {
    const proseMessages = [
      'leaf setup: API credentials required for --runtime api (openai): pass --api-key-stdin or --api-key-env <ENV_VAR>',
      'leaf setup: --api-key is forbidden on command line (leaks into shell history/ps). Use --api-key-stdin or --api-key-env <ENV_VAR>.',
      'Pass --api-key-env OPENAI_API_KEY or --api-key-stdin to configure credentials',
      'Pass --api-key-file /tmp/keys.json and --token-file /tmp/tok.txt',
      'Use --api-key or --token only via stdin',
    ];
    for (const msg of proseMessages) {
      assert.equal(redactSecrets(msg), msg, `Expected prose message untouched: ${msg}`);
      assert.equal(findSecretViolation(msg), null, `Expected prose message clean: ${msg}`);
    }

    assert.equal(
      redactSecrets('leaf --api-key real_secret_value_123 --port 3140'),
      'leaf --api-key [REDACTED] --port 3140',
    );
    assert.equal(
      redactSecrets('leaf --api-key="quoted secret" --port 3140'),
      'leaf --api-key=[REDACTED] --port 3140',
    );
    assert.equal(
      redactSecrets('leaf --api-key "or" --port 3140'),
      'leaf --api-key [REDACTED] --port 3140',
    );
    assert.equal(
      redactSecrets('OPENAI_API_KEY=sk-proj-' + '1234567890abcdefghijklmnop'),
      'OPENAI_API_KEY=[REDACTED]',
    );
    assert.equal(
      redactSecrets('--api-key-stdin sk-ant-' + 'api03-1234567890abcdef'),
      '--api-key-stdin [REDACTED]',
    );
    assert.equal(redactSecrets('password=or ok'), 'password=[REDACTED] ok');
    assert.ok(findSecretViolation('leaf --api-key real_secret_value_123'));
    assert.ok(findSecretViolation('--api-key-stdin sk-ant-' + 'api03-1234567890abcdef'));
  });

  it('distinguishes JavaScript token reads from literal assignments', () => {
    for (const source of [
      'const token=location.hash.slice(1);', 'let token = window.location.search.substring(1),x=1;',
      '<script>let token; token=location.hash.slice(1);</script>', 'const token = parts.shift();',
      'const secret = computeHash(a, b);', 'const token = tokens[i];', 'let token = el.dataset.id;',
      'const item = { token: word, count: 3 };', 'const item = {token: word};', 'const apiKey = cfg.provider;',
      'const api_key = user_config_key;', 'const cfg = { api_key: user_config_key, ok: true };',
      'const token = secretValue;', 'const token = abc.def.ghi;',
      'const token="location.hash.slice(1)";', 'const token="readValue()";', 'const token = `example-value`;',
      'token=location.hash.slice(1)', 'if (token=location.hash.slice(1)) {}',
      'const token=location.hash.slice(1).suffix;', '<script>let token; token = tokens[i];</script>',
      '<script>let token; token = cfg?.token;</script>',
      'const token=example-value;', 'token=readValue()', 'const token="readValue()";',
      '--token=location.hash.slice(1);',
    ]) {
      assert.equal(redactSecrets(source), source);
      assert.equal(findSecretViolation(source), null);
    }
    const underscoreTestKey = ['sk', 'test', 'codex_apikey_1122334455'].join('_');
    for (const [raw, expected] of [
      [`Auth rejected (api_key=${underscoreTestKey})`, 'Auth rejected (api_key=[REDACTED])'],
      ['Gateway rejected request (token=tok_codex_opaque_secret_776655)', 'Gateway rejected request (token=[REDACTED])'],
      [`[api_key=${underscoreTestKey}]`, '[api_key=[REDACTED]]'],
      [`{OPENCODE_API_KEY: '${underscoreTestKey}'}`, '{OPENCODE_API_KEY: [REDACTED]}'],
      [`Error: upstream failed, api_key: ${underscoreTestKey} (retry=1)`, 'Error: upstream failed, api_key: [REDACTED] (retry=1)'],
      ['api_key=v1.dotted_secret_12345', 'api_key=[REDACTED]'],
      ['OPENAI_API_KEY=/tmp/secrets/key.txt', 'OPENAI_API_KEY=[REDACTED]'],
      ['password=abc)def', 'password=[REDACTED]'],
      ['password=p@ss(123)', 'password=[REDACTED]'],
    ] as const) {
      assert.ok(findSecretViolation(raw), `expected violation for: ${raw}`);
      const redactedVal = redactSecrets(raw);
      assert.equal(redactedVal, expected, `unexpected redaction for: ${raw}`);
      assert.equal(findSecretViolation(redactedVal), null, `redacted output must be clean: ${redactedVal}`);
    }
    for (const source of ['const token = "sk' + '_live_' + 'a'.repeat(24) + '";']) {
      assert.match(redactSecrets(source), /\[REDACTED\]/);
      assert.ok(findSecretViolation(source));
    }
    const quotedSecret = `const apiKey = "${['sk', '-ant-', 'abcdefghijklmnop'].join('')}";`;
    const redacted = redactSecrets(quotedSecret);
    assert.equal(redacted, 'const apiKey = "[REDACTED]";');
    assert.doesNotThrow(() => new vm.Script(redacted));
  });

  it('redacts numeric PIN credentials without corrupting inline HTML scripts', () => {
    const html = [
      '<script>const a={pin:{x:.22,y:.28}};</script>',
      '<script>const b={pin:{x:r.width?Math.min(1,.5):.5,y:Math.max(0,.2)}};</script>',
      '<script>const c=`pin=${Math.round((n.pin?.x||.5)*100)}%`;</script>',
    ].join('');
    assert.equal(redactSecrets(html), html);

    for (const input of [
      'pin=1234',
      'pin=123456789012',
      'PIN: \'049281\'',
      'pin="049281"',
      '{"pin":839201}',
      '{"pin":"839201"}',
      '?pin=123456&mode=compact',
      'X-Pin: 123456',
    ]) {
      const redacted = redactSecrets(input);
      assert.equal(redacted.includes('[REDACTED]'), true, `PIN must redact: ${input}`);
      assert.equal(findSecretViolation(redacted), null);
    }
    for (const source of ['pin=.22', 'pin=-1', 'pin===value', 'pin=[1,2,3]', 'pin=(x + y)', 'pin=123', 'pin=1234567890123']) {
      assert.equal(redactSecrets(source), source, `inline source must remain intact: ${source}`);
    }
  });

  it('createExplicitDenyReadMatcher matches exact paths, parent prefixes, ancestor/worktree globs, and symlink targets', () => {
    const wt = path.join(tmpDir, 'wt');
    const home = path.join(tmpDir, 'home');
    const deniedParent = path.join(tmpDir, 'run-leaf');
    const globParent = path.join(tmpDir, 'priv-zone-42');
    const nestedSecret = path.join(tmpDir, 'a', 'secret-socks');
    const wtPrivate = path.join(wt, 'private');
    const realSockTarget = path.join(tmpDir, 'target-real.sock');
    const aliasLink = path.join(tmpDir, 'benign-alias');
    const allowedFile = path.join(tmpDir, 'allowed', 'normal.txt');

    for (const dir of [wtPrivate, home, deniedParent, globParent, nestedSecret, path.dirname(allowedFile)]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(realSockTarget, '');
    fs.writeFileSync(allowedFile, 'ok');
    if (process.platform !== 'win32') {
      fs.symlinkSync(realSockTarget, aliasLink);
    }

    const matcher = createExplicitDenyReadMatcher(
      [deniedParent, '*.sock', path.join(tmpDir, 'priv-zone-*'), '**/secret-socks', 'private/*.ipc'],
      wt,
      home,
    );

    assert.equal(matcher.isExplicitlyDeniedRead(path.join(deniedParent, 'ctx.sock')), true, 'parent directory prefix must match');
    assert.equal(matcher.isExplicitlyDeniedRead(path.join(deniedParent, 'sub', 'ctx.sock')), true, 'nested child under parent prefix must match');
    assert.equal(matcher.isExplicitlyDeniedRead(path.join(tmpDir, 'any', 'bg.sock')), true, 'basename glob *.sock must match');
    if (process.platform !== 'win32') {
      assert.equal(matcher.isExplicitlyDeniedRead(aliasLink), true, 'symlink with benign name targeting *.sock must match via realpath basename');
    }
    assert.equal(matcher.isExplicitlyDeniedRead(path.join(globParent, 'ctx.ipc')), true, 'ancestor directory glob must match child paths');
    assert.equal(matcher.isExplicitlyDeniedRead(path.join(nestedSecret, 'deep', 'proxy')), true, 'globstar ancestor directory must match descendant paths');
    assert.equal(matcher.isExplicitlyDeniedRead(path.join(wtPrivate, 'worker.ipc')), true, 'worktree-relative glob must match inside worktree');
    assert.equal(matcher.isExplicitlyDeniedRead(allowedFile), false, 'unrelated allowed file must not match');
  });

  it('stripAmbientProviderApiKeys and sanitizeLocalCommandEnv strip 30+ provider keys, custom *_LLM_API_KEY, cloud/DB/VCS creds, and Feishu webhook URLs', () => {
    const providerKeys = [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      'DASHSCOPE_API_KEY',
      'ZHIPU_API_KEY',
      'SILICONFLOW_API_KEY',
      'GROQ_API_KEY',
      'XAI_API_KEY',
      'MISTRAL_API_KEY',
      'TOGETHER_API_KEY',
      'FIREWORKS_API_KEY',
      'PERPLEXITY_API_KEY',
      'ARK_API_KEY',
      'VOLCENGINE_API_KEY',
      'MOONSHOT_API_KEY',
      'MINIMAX_API_KEY',
      'COHERE_API_KEY',
      'HUGGINGFACE_API_KEY',
      'HF_TOKEN',
      'OPENROUTER_API_KEY',
      'DEEPSEEK_API_KEY',
    ];
    for (const k of providerKeys) {
      assert.equal(AMBIENT_PROVIDER_API_KEYS.has(k), true, `expected ${k} in AMBIENT_PROVIDER_API_KEYS`);
    }

    const hostEnv: NodeJS.ProcessEnv = {
      HOME: '/home/dev',
      PATH: '/usr/local/bin:/usr/bin',
      LANG: 'en_US.UTF-8',
      DASHSCOPE_API_KEY: 'sk-dash',
      GROQ_API_KEY: 'gsk_host',
      HF_TOKEN: 'hf_host',
      ACME_LLM_API_KEY: 'custom-llm',
      CORP_PROVIDER_API_KEY: 'custom-prov',
    };
    assert.deepEqual(stripAmbientProviderApiKeys(hostEnv), {
      HOME: '/home/dev',
      PATH: '/usr/local/bin:/usr/bin',
      LANG: 'en_US.UTF-8',
    });

    const sensitiveHostKeys = [
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'AZURE_CLIENT_SECRET',
      'CLOUDFLARE_API_TOKEN',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'GITLAB_TOKEN',
      'NPM_TOKEN',
      'DATABASE_URL',
      'REDIS_URL',
      'POSTGRES_URL',
      'MYSQL_URL',
      'MONGODB_URI',
      'LEAF_FEISHU_ALERT_WEBHOOK_URL',
      'FEISHU_APP_SECRET',
      'SLACK_INCOMING_WEBHOOK_URL',
      'SERVICE_SIGNING_PRIVATE_KEY',
    ];
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      NODE_ENV: 'test',
    };
    for (const k of sensitiveHostKeys) {
      assert.equal(isSensitiveLocalCommandEnvKey(k), true, `expected ${k} to be flagged sensitive`);
      dirtyEnv[k] = `secret-for-${k}`;
    }
    const sanitized = sanitizeLocalCommandEnv(dirtyEnv);
    assert.deepEqual(sanitized, {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      NODE_ENV: 'test',
    });
  });

  it('accepts symlinked root aliases (like macOS /tmp -> /private/tmp) when allowRoots lists canonical root first while still blocking internal or outside symlinks', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink alias test requires POSIX');
      return;
    }
    const realRoot = fs.realpathSync(workDir);
    const aliasParent = path.join(tmpDir, 'alias-tmp');
    fs.symlinkSync(realRoot, aliasParent);
    const subDir = path.join(realRoot, 'docs');
    fs.mkdirSync(subDir, { recursive: true });
    const realFile = path.join(subDir, 'report.md');
    fs.writeFileSync(realFile, 'hello-macos-alias\n');

    // Canonical root listed BEFORE symlink alias root (matches Gateway buildEffectiveAllowRoots order).
    const allowRoots = [realRoot, aliasParent];
    const aliasedFile = path.join(aliasParent, 'docs', 'report.md');
    assert.equal(validateSafeUploadPath(aliasedFile, { allowRoots }), realFile);
    const uploaded = readFileSafelyForUpload(aliasedFile, { allowRoots, maxBytes: 1024 });
    assert.equal(uploaded.buffer.toString('utf8'), 'hello-macos-alias\n');

    // An intermediate symlink INSIDE the aliased root MUST still be blocked.
    const internalLink = path.join(realRoot, 'internal-link');
    fs.symlinkSync(subDir, internalLink);
    assert.throws(
      () => validateSafeUploadPath(path.join(aliasParent, 'internal-link', 'report.md'), { allowRoots }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'SYMLINK_BLOCKED',
    );

    // An unlisted outside symlink pointing to realRoot MUST still be blocked.
    const unlistedAlias = path.join(tmpDir, 'unlisted-alias');
    fs.symlinkSync(realRoot, unlistedAlias);
    assert.throws(
      () => validateSafeUploadPath(path.join(unlistedAlias, 'docs', 'report.md'), { allowRoots }),
      (err: unknown) => err instanceof UploadSecurityError && err.code === 'SYMLINK_BLOCKED',
    );

    // isSensitiveFilePath matches workFileRoots consistently across canonical and symlink-aliased spellings.
    const ghWorkflow = path.join(realRoot, '.github', 'workflows', 'ci.yml');
    fs.mkdirSync(path.dirname(ghWorkflow), { recursive: true });
    fs.writeFileSync(ghWorkflow, 'name: ci\n');
    const hiddenInside = path.join(realRoot, '.hidden', 'notes.txt');
    fs.mkdirSync(path.dirname(hiddenInside), { recursive: true });
    fs.writeFileSync(hiddenInside, 'secret\n');

    assert.equal(isSensitiveFilePath(ghWorkflow, { workFileRoots: [aliasParent] }).blocked, false);
    assert.equal(isSensitiveFilePath(path.join(aliasParent, '.github', 'workflows', 'ci.yml'), { workFileRoots: [realRoot] }).blocked, false);
    assert.equal(isSensitiveFilePath(hiddenInside, { workFileRoots: [aliasParent] }).blocked, true);
    assert.equal(isSensitiveFilePath(path.join(aliasParent, '.hidden', 'notes.txt'), { workFileRoots: [realRoot] }).blocked, true);
  });

  it('performs zero synchronous filesystem I/O under resolveSymlinks: false and in lexical deliverable/graph sanitizers', () => {
    const reportPath = path.join(workDir, 'deliverable-report.html');
    fs.writeFileSync(reportPath, '<html><body>ok</body></html>', 'utf8');

    const origRealpath = fs.realpathSync;
    const origLstat = fs.lstatSync;
    const origStat = fs.statSync;
    const fsCalls: string[] = [];

    fs.realpathSync = Object.assign(
      ((p: fs.PathLike, ...rest: unknown[]) => {
        fsCalls.push(`realpathSync(${String(p)})`);
        return (origRealpath as (...a: unknown[]) => string)(p, ...rest);
      }) as typeof fs.realpathSync,
      { native: origRealpath.native },
    );
    fs.lstatSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      fsCalls.push(`lstatSync(${String(p)})`);
      return (origLstat as (...a: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.lstatSync;
    fs.statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      fsCalls.push(`statSync(${String(p)})`);
      return (origStat as (...a: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync;

    try {
      const testHome = path.join(tmpDir, 'test-home');
      assert.equal(isSensitiveFilePath(reportPath, { resolveSymlinks: false }).blocked, false);
      assert.equal(isSensitiveFilePath(path.join(tmpDir, '.ssh', 'id_rsa'), { resolveSymlinks: false }).blocked, true);
      assert.equal(isSensitiveFilePath(path.join(tmpDir, 'vault', 'channels.json'), { resolveSymlinks: false }).blocked, true);
      assert.equal(isSensitiveFilePath(path.join(testHome, '.hidden', 'secret.md'), { homeDir: testHome, resolveSymlinks: false }).blocked, true);
      assert.equal(isSanitizedDeliverableTarget(reportPath), true);
      assert.equal(isValidDeliverableGraphPath(reportPath), true);
      assert.equal(isValidDeliverableGraphPath(path.join(tmpDir, '.env')), false);
      assert.deepEqual(fsCalls, [], 'lexical-only sensitive-path and graph sanitizers must perform ZERO sync fs I/O');
    } finally {
      fs.realpathSync = origRealpath;
      fs.lstatSync = origLstat;
      fs.statSync = origStat;
    }
  });
});

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_SENSITIVE_WRITE_PATTERNS,
  PolicyError,
  PolicyStore,
  applyPolicyPatch,
  buildPolicyPatchFromPath,
  findSecretViolation,
  isForbiddenUploadRootPath,
  parsePolicyDotPath,
  redactSecrets,
  resolveModelFromPolicyAndEnv,
  resolvePolicyFilePath,
  resolvePolicyValue,
  resolveRoleModelPolicy,
  validatePolicyDocument,
  withFileLockSync,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

const { makeTempDir: mkTempDir } = useTempDirs('leaf-policy-test-');

describe('secret-guard', () => {
  const secretSamples: Array<[string, string]> = [
    ['openai sk-', 'sk-proj-' + 'abc1234567890xyz'],
    ['anthropic sk-ant-', 'sk-ant-' + 'api03-abcdef1234567890'],
    ['google AIza', 'AI' + 'zaSyA1234567890abcdef'],
    ['google oauth ya29.', 'ya29.' + 'a0AfH6SMBx99999999'],
    ['github ghp_', 'ghp_' + '1234567890abcdef123456'],
    ['github gho_', 'gho_' + '1234567890abcdef123456'],
    ['github ghu_', 'ghu_' + '1234567890abcdef123456'],
    ['github ghs_', 'ghs_' + '1234567890abcdef123456'],
    ['github ghr_', 'ghr_' + '1234567890abcdef123456'],
    ['slack xoxb-', 'xoxb-' + '1234567890-abcdef'],
    ['slack xoxp-', 'xoxp-' + '1234567890-abcdef'],
    ['slack xoxa-', 'xoxa-' + '1234567890-abcdef'],
    ['slack xoxs-', 'xoxs-' + '1234567890-abcdef'],
    ['PEM private key', '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'],
    ['credentialed socks5 proxy', 'socks5://alice:superpass@proxy.example.com:1080'],
    ['credentialed https URL', 'https://user:p4ssw0rd@registry.example.org/v1'],
    ['*_SECRET= assignment', 'LEAF_ROOT_TOKEN_SECRET=supersecretvalue'],
    ['*_TOKEN= assignment', 'GITHUB_TOKEN=abcdef123456'],
    ['*_API_KEY= assignment', 'OPENAI_API_KEY=some-raw-key-value'],
  ];

  it('detects all required secret patterns recursively across strings, objects, arrays, and keys', () => {
    for (const [label, sample] of secretSamples) {
      const direct = findSecretViolation(sample);
      assert.ok(direct, `Expected findSecretViolation to catch ${label}`);
      assert.ok(!direct.includes(sample), `Violation message for ${label} must not echo the secret`);

      const nested = findSecretViolation({ runtimePolicy: { nested: [123, { val: sample }] } });
      assert.ok(nested, `Expected nested detection for ${label}`);
      assert.match(nested, /runtimePolicy\.nested\[1\]\.val/);

      const inKey = findSecretViolation({ [sample]: 'benign' });
      assert.ok(inKey, `Expected object-key detection for ${label}`);
    }
  });

  it('allows benign non-secret policy payloads and redacts secrets in text', () => {
    assert.equal(
      findSecretViolation({
        schemaVersion: 1,
        defaultModel: 'google/gemini-2.5-pro',
        modelMap: { 'task-fast': 'openai/gpt-4o-mini', 'disk-v1': 'anthropic/claude-sonnet' },
        workFileRoots: ['/tmp/example-workspace/projects', '/tmp/deliver'],
        runtimePolicy: { selector: 'sticky-hrw', nodeDispatch: { mode: 'shadow' } },
      }),
      null,
    );

    const rawLog =
      'err key=sk-ant-' + 'api03-1234567890 proxy=socks5://bob:hunter2@host:1080 env MY_API_KEY=topsecret tok=ghp_' + 'abcdefghijkl1234';
    const redacted = redactSecrets(rawLog);
    assert.ok(!redacted.includes('sk-ant-' + 'api03-1234567890'));
    assert.ok(!redacted.includes('bob:hunter2'));
    assert.ok(!redacted.includes('topsecret'));
    assert.ok(!redacted.includes('ghp_' + 'abcdefghijkl1234'));
    assert.ok(redacted.includes('socks5://[REDACTED]@host:1080'));
    assert.ok(redacted.includes('MY_API_KEY=[REDACTED]'));
  });
});

describe('PolicyStore closed schema, hot-reload, LKG, CAS, and atomic writes', () => {
  it('enforces closed schemaVersion: 1, additionalProperties: false, ranges, and autoApply: false invariant', () => {
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 2 }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, unknownTopLevel: true }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, runtimePolicy: { extraKey: 1 } }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () =>
        validatePolicyDocument({
          schemaVersion: 1,
          runtimePolicy: { nodeDispatch: { mode: 'shadow', extra: 1 } },
        }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );

    // Range checks
    assert.throws(() => validatePolicyDocument({ schemaVersion: 1, compactAtTokens: 3_999 }));
    assert.throws(() => validatePolicyDocument({ schemaVersion: 1, compactAtTokens: 400_001 }));
    assert.throws(() => validatePolicyDocument({ schemaVersion: 1, runnerMaxConcurrency: 0 }));
    assert.throws(() => validatePolicyDocument({ schemaVersion: 1, runnerMaxConcurrency: 65 }));
    assert.throws(() => validatePolicyDocument({ schemaVersion: 1, runtimePolicy: { maxAccountsPerProxy: 0 } }));
    assert.throws(() => validatePolicyDocument({ schemaVersion: 1, runtimePolicy: { maxAccountsPerProxy: 65 } }));
    assert.throws(() => validatePolicyDocument({ schemaVersion: 1, runtimePolicy: { maxAccountsPerProxy: 1.5 } }));

    const valid = validatePolicyDocument({
      schemaVersion: 1,
      defaultModel: 'google/gemini-2.5-pro',
      modelMap: { 'legacy/*': 'google/gemini-2.5-pro' },
      compactAtTokens: 180_000,
      runnerMaxConcurrency: 12,
      workFileRoots: ['/tmp/work'],
      workPathAliases: { work: '/tmp/work' },
      runtimePolicy: {
        selector: 'schedule-window',
        scheduleConfigPath: '/tmp/shifts.json',
        emergencyStandbyCap: 3,
        emergencyStandbyTtlMs: 600_000,
        idleCacheTtlMs: { coordinator: 1800000, persistent_worker: 900000 },
        nodeDispatch: { mode: 'canary' },
        maxAccountsPerProxy: 2,
      },
      psiThresholds: { cpuSomeAvg10: 70, memorySomeAvg10: 50, memoryFullAvg10: 20 },
    });
    assert.equal(valid.compactAtTokens, 180_000);
    assert.equal(valid.runtimePolicy?.maxAccountsPerProxy, 2);
  });

  it('handles ENOENT fallback, atomic 0o644 writes, CAS expectedRevision, diff(), and secret rejection', () => {
    const dir = mkTempDir();
    let clock = 1_000;
    const warnings: string[] = [];
    const store = new PolicyStore({
      dataDir: dir,
      now: () => clock,
      warnStream: { write: (chunk) => warnings.push(chunk) },
    });

    const initial = store.getSnapshot();
    assert.equal(initial.exists, false);
    assert.equal(initial.revision, 0);
    assert.deepEqual(initial.policy, { schemaVersion: 1 });

    // Diff preview before first write
    const d1 = store.diff({ compactAtTokens: 200_000, runnerMaxConcurrency: 16 });
    assert.equal(d1.revision, 0);
    assert.deepEqual(d1.changes, [
      { path: 'compactAtTokens', before: undefined, after: 200_000 },
      { path: 'runnerMaxConcurrency', before: undefined, after: 16 },
    ]);

    // CAS mismatch fails cleanly
    assert.throws(
      () => store.update({ compactAtTokens: 200_000 }, { expectedRevision: 1, actorId: 'root' }),
      (err: unknown) => err instanceof PolicyError && err.code === 'REVISION_CONFLICT',
    );
    assert.equal(fs.existsSync(store.policyPath), false);

    // Secret-tainted update rejected fail-closed before disk write
    assert.throws(
      () =>
        store.update(
          { modelMap: { a: 'sk-ant-' + 'api03-1234567890abcdef' } },
          { expectedRevision: 0, actorId: 'root' },
        ),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SECRET_REJECTED',
    );
    assert.equal(fs.existsSync(store.policyPath), false);

    // Valid atomic update bumps revision, updatedAtMs, updatedBy and writes 0o644
    clock = 5_000;
    const s1 = store.update(
      { compactAtTokens: 200_000, runnerMaxConcurrency: 16 },
      { expectedRevision: 0, actorId: 'root' },
    );
    assert.equal(s1.exists, true);
    assert.equal(s1.revision, 1);
    assert.equal(s1.updatedAtMs, 5_000);
    assert.equal(s1.updatedBy, 'root');
    assert.equal(s1.policy.compactAtTokens, 200_000);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(store.policyPath).mode & 0o777;
      assert.equal(mode, 0o640);
    }
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp'));
    assert.deepEqual(leftovers, []);

    // Dot-path patch + unset
    clock = 6_000;
    const s2 = store.update(buildPolicyPatchFromPath('runtimePolicy.nodeDispatch.mode', 'shadow'), {
      expectedRevision: 1,
      actorId: 'root',
    });
    assert.equal(s2.revision, 2);
    assert.equal(s2.policy.runtimePolicy?.nodeDispatch?.mode, 'shadow');

    const dUnset = store.diff({}, { unsetPaths: ['runtimePolicy.nodeDispatch.mode'] });
    assert.deepEqual(dUnset.changes, [
      { path: 'runtimePolicy.nodeDispatch.mode', before: 'shadow', after: undefined },
    ]);
    assert.equal(warnings.length, 0);
  });

  it('drops retired scheduler and role settings on read without discarding live policy', () => {
    const store = new PolicyStore({ dataDir: mkTempDir() });
    const tool = { model: 'example/fast' };
    fs.writeFileSync(store.policyPath, JSON.stringify({
      schemaVersion: 1,
      revision: 6,
      dreamEveryCompacts: 4,
      roleModels: { tool, dream: { model: 'legacy' }, project: { model: 'legacy-proj' } },
      runtimePolicy: { nodeDispatch: { mode: 'canary', canaryActorKinds: ['project', 'worker'] } },
    }));
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.stale, false);
    assert.deepEqual(snapshot.policy, {
      schemaVersion: 1,
      revision: 6,
      roleModels: { tool },
      runtimePolicy: { nodeDispatch: { mode: 'canary', canaryActorKinds: ['worker'] } },
    });
    assert.throws(() => store.update({ roleModels: { dream: tool } as never }, { actorId: 'root' }), /roleModels/);
    assert.throws(() => store.update({ roleModels: { project: tool } as never }, { actorId: 'root' }), /roleModels/);
    store.update({ compactAtTokens: 150_000 }, { actorId: 'root', expectedRevision: 6 });
    const persisted = fs.readFileSync(store.policyPath, 'utf8');
    assert.doesNotMatch(persisted, /dream/i);
    assert.doesNotMatch(persisted, /"project"/i);
  });

  it('stat-caches reads for 250ms and retains LKG cached policy on corrupt JSON without crashing', () => {
    const dir = mkTempDir();
    let clock = 10_000;
    const warnings: string[] = [];
    const writer = new PolicyStore({ dataDir: dir, now: () => clock });
    const reader = new PolicyStore({
      dataDir: dir,
      statCacheTtlMs: 250,
      now: () => clock,
      warnStream: { write: (chunk) => warnings.push(chunk) },
    });

    writer.update({ compactAtTokens: 150_000 }, { actorId: 'root' });
    const snap1 = reader.getSnapshot();
    assert.equal(snap1.revision, 1);
    assert.equal(snap1.policy.compactAtTokens, 150_000);

    // Writer updates atomically (new inode + mtime), but within 250ms reader stays stat-cached
    clock += 100;
    writer.update({ compactAtTokens: 250_000 }, { expectedRevision: 1, actorId: 'root' });
    const cachedSnap = reader.getSnapshot();
    assert.equal(cachedSnap.revision, 1);
    assert.equal(cachedSnap.policy.compactAtTokens, 150_000);

    // Advance past 250ms -> reader hot-reloads rev 2
    clock += 200;
    const reloadedSnap = reader.getSnapshot();
    assert.equal(reloadedSnap.revision, 2);
    assert.equal(reloadedSnap.policy.compactAtTokens, 250_000);
    assert.equal(reloadedSnap.stale, false);

    // Corrupt policy.json on disk -> after 250ms reader MUST NOT crash, retains LKG rev 2 + emits warning
    clock += 300;
    fs.writeFileSync(reader.policyPath, '{ corrupt json sk-ant-' + 'secret1234567890 !!!', 'utf8');
    const lkgSnap = reader.getSnapshot();
    assert.equal(lkgSnap.revision, 2);
    assert.equal(lkgSnap.policy.compactAtTokens, 250_000);
    assert.equal(lkgSnap.stale, true);
    assert.ok(lkgSnap.lastError);
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0]!.includes('sk-ant-' + 'secret1234567890'));

    // Also retains LKG on schema violation (out-of-range compactAtTokens)
    clock += 300;
    fs.writeFileSync(
      reader.policyPath,
      JSON.stringify({ schemaVersion: 1, compactAtTokens: 100 }),
      'utf8',
    );
    const lkgSnap2 = reader.getSnapshot();
    assert.equal(lkgSnap2.revision, 2);
    assert.equal(lkgSnap2.policy.compactAtTokens, 250_000);
    assert.equal(lkgSnap2.stale, true);
    assert.equal(warnings.length, 2);
  });

  it('resolves policy file path canonically and precedence order (CLI > policy > settings > env > default)', () => {
    const p0 = resolvePolicyFilePath({
      policyFilePath: '/tmp/explicit-policy.json',
      dataDir: '/tmp/opt-data',
      dbPath: '/tmp/opt-db/state.db',
      env: { LEAF_POLICY_FILE: '/tmp/env-policy.json', LEAF_DATA_DIR: '/tmp/env-data', LEAF_STATE_DB: '/tmp/env-db/state.db' },
    });
    assert.equal(p0, path.resolve('/tmp/explicit-policy.json'));

    const p1 = resolvePolicyFilePath({
      dataDir: '/tmp/opt-data',
      dbPath: '/tmp/opt-db/state.db',
      env: { LEAF_POLICY_FILE: '/tmp/custom-policy.json', LEAF_DATA_DIR: '/tmp/data' },
    });
    assert.equal(p1, path.resolve('/tmp/custom-policy.json'));

    const p2 = resolvePolicyFilePath({
      dataDir: '/tmp/opt-data',
      dbPath: '/tmp/opt-db/state.db',
      env: { LEAF_DATA_DIR: '/tmp/env-data', LEAF_STATE_DB: '/tmp/env-db/state.db' },
    });
    assert.equal(p2, path.join(path.resolve('/tmp/opt-data'), 'policy.json'));

    const p3 = resolvePolicyFilePath({
      dbPath: '/tmp/opt-db/state.db',
      env: { LEAF_DATA_DIR: '/tmp/data', LEAF_STATE_DB: '/tmp/env-db/state.db' },
    });
    assert.equal(p3, path.join(path.resolve('/tmp/data'), 'policy.json'));

    const p4 = resolvePolicyFilePath({
      dbPath: '/tmp/opt-db/state.db',
      env: { LEAF_STATE_DB: '/tmp/env-db/state.db' },
    });
    assert.equal(p4, path.join(path.resolve('/tmp/opt-db'), 'policy.json'));

    const p5 = resolvePolicyFilePath({
      env: { LEAF_STATE_DB: '/tmp/env-db/state.db' },
    });
    assert.equal(p5, path.join(path.resolve('/tmp/env-db'), 'policy.json'));

    if (process.platform !== 'win32') {
      const p6 = resolvePolicyFilePath({ env: { HOME: '/tmp/fake-leaf-home' } });
      assert.equal(p6, path.posix.join('/tmp/fake-leaf-home', '.leaf', 'policy.json'));
    }

    assert.deepEqual(
      resolvePolicyValue({ cliFlag: 10, policy: 20, settings: 30, env: 40, defaultValue: 50 }),
      { value: 10, source: 'cli' },
    );
    assert.deepEqual(
      resolvePolicyValue({ policy: 20, settings: 30, env: 40, defaultValue: 50 }),
      { value: 20, source: 'policy' },
    );
    assert.deepEqual(
      resolvePolicyValue({ settings: 30, env: 40, defaultValue: 50 }),
      { value: 30, source: 'settings' },
    );
    assert.deepEqual(
      resolvePolicyValue({ env: 40, defaultValue: 50 }),
      { value: 40, source: 'env' },
    );
    assert.deepEqual(
      resolvePolicyValue({ defaultValue: 50 }),
      { value: 50, source: 'default' },
    );
  });

  it('rejects forbidden/sensitive roots in workFileRoots, workPathAliases, and scheduleConfigPath and closes map schemas', () => {
    assert.ok(DEFAULT_SENSITIVE_WRITE_PATTERNS.includes('**/policy.json'));
    const forbiddenRoots = [
      '/', '/etc', '/etc/leaf', '/private/etc', '/private/etc/ssh',
      '/var/lib/leaf', '/var/lib/leaf/cutover', '/var/lib/leaf-dev', '/var/lib/leaf-dev/state',
      '/proc', '/proc/self', '/sys', '/sys/fs', '/dev', '/dev/null', '/root', '/root/.ssh', '/run', '/run/leaf', '/var/run', '/var/run/docker.sock',
    ];
    for (const root of forbiddenRoots) {
      assert.equal(isForbiddenUploadRootPath(root), true, `Expected forbidden root: ${root}`);
      assert.throws(
        () => validatePolicyDocument({ schemaVersion: 1, workFileRoots: [root] }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
      );
      assert.throws(
        () => validatePolicyDocument({ schemaVersion: 1, runtimePolicy: { scheduleConfigPath: root } }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
      );
    }

    // Reject relative paths, tilde in workFileRoots/scheduleConfigPath, NUL bytes, traversal to /etc, and sensitive paths
    for (const bad of ['relative/dir', '~/work', '/tmp/foo\0bar', '/tmp/example-workspace/work/../../../etc', '/tmp/secrets/shifts.json']) {
      assert.throws(
        () => validatePolicyDocument({ schemaVersion: 1, historicalWorkFileRoots: [bad] }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
      );
      assert.throws(
        () => validatePolicyDocument({ schemaVersion: 1, workFileRoots: [bad] }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
      );
      assert.throws(
        () => validatePolicyDocument({ schemaVersion: 1, runtimePolicy: { scheduleConfigPath: bad } }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
      );
    }

    // workPathAliases allows ~/ expansion for non-sensitive targets, rejects sensitive ~/.ssh and forbidden roots
    const prevHome = process.env.HOME;
    process.env.HOME = '/tmp/leaf-test-home';
    try {
      const aliasValid = validatePolicyDocument({
        schemaVersion: 1,
        workPathAliases: { '~/legacy': '~/LeafAgent/team.docs' },
      });
      assert.equal(aliasValid.workPathAliases?.['~/legacy'], '/tmp/leaf-test-home/LeafAgent/team.docs');
      assert.throws(
        () => validatePolicyDocument({ schemaVersion: 1, workPathAliases: { bad: '~/.ssh' } }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
      );
      assert.throws(
        () => validatePolicyDocument({ schemaVersion: 1, workPathAliases: { bad: '/var/lib/leaf/data' } }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
      );
      const leafSubdirsValid = validatePolicyDocument({
        schemaVersion: 1,
        workFileRoots: [
          '/var/lib/leaf/uploads',
          '/var/lib/leaf/attachments',
          '/var/lib/leaf/workspaces/project',
          '/var/lib/leaf/work',
          '/var/lib/leaf/deliver',
        ],
      });
      assert.deepEqual(leafSubdirsValid.workFileRoots, [
        '/var/lib/leaf/uploads',
        '/var/lib/leaf/attachments',
        '/var/lib/leaf/workspaces/project',
        '/var/lib/leaf/work',
        '/var/lib/leaf/deliver',
      ]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }

    // Closed keys on psiThresholds and idleCacheTtlMs
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, psiThresholds: { bogusMetric: 50 } }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, runtimePolicy: { idleCacheTtlMs: { bogusRole: 1000 } } }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );

    // Dotted map keys in parsePolicyDotPath, non-object --unset error, and empty parent pruning on null deletion
    assert.deepEqual(parsePolicyDotPath('modelMap.claude-3.5-sonnet'), ['modelMap', 'claude-3.5-sonnet']);
    assert.deepEqual(parsePolicyDotPath('workPathAliases.~/LeafAgent/team.docs'), ['workPathAliases', '~/LeafAgent/team.docs']);
    assert.throws(() => parsePolicyDotPath('modelMap.__proto__'), (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR');

    const withNested = validatePolicyDocument({
      schemaVersion: 1,
      defaultModel: 'openai/gpt-5',
      runtimePolicy: { nodeDispatch: { mode: 'shadow' } },
    });
    assert.throws(
      () => applyPolicyPatch(withNested, {}, { unsetPaths: ['defaultModel.nested'] }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    const pruned = applyPolicyPatch(withNested, { runtimePolicy: { nodeDispatch: { mode: null as unknown as undefined } } });
    assert.equal(pruned.runtimePolicy, undefined);
  });

  it('guards secret-guard against ReDoS (<50ms on 30KB adversarial input) and handles underscore, quoted, infix, PEM, and path non-false-positive cases', () => {
    const adversarialInputs = [
      'a'.repeat(30_000),
      `http://${'a'.repeat(30_000)}`,
      `http://${'a:'.repeat(15_000)}`,
      `${'A'.repeat(15_000)}TOKEN${'A'.repeat(15_000)}`,
      `Bearer ${'x'.repeat(30_000)}`,
      `${'a='.repeat(15_000)}1`,
      `${'abcdef='.repeat(4_285)}key`,
    ];
    for (const input of adversarialInputs) {
      const t0 = performance.now();
      findSecretViolation(input);
      redactSecrets(input);
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 50, `Expected <50ms on 30KB adversarial input, took ${elapsed.toFixed(1)}ms`);
    }

    // Repeated non-secret `a=` chain and secret value containing `=` / trailing empty assignment
    assert.equal(findSecretViolation(`${'a='.repeat(15_000)}1`), null);
    assert.equal(redactSecrets(`${'a='.repeat(15_000)}1`), `${'a='.repeat(15_000)}1`);
    assert.ok(findSecretViolation('API_KEY=foo=bar'));
    assert.equal(redactSecrets('API_KEY=foo=bar ok'), 'API_KEY=[REDACTED] ok');
    assert.equal(findSecretViolation('API_KEY= '), null);
    assert.equal(redactSecrets('API_KEY= '), 'API_KEY= ');

    // Underscore-prefixed tokens, trailing '=' Bearer token, quoted values with spaces, infix secret env vars, case-insensitive PEM
    assert.ok(findSecretViolation('_sk-1234567890abcdef'));
    assert.ok(findSecretViolation('_AI' + 'zaSy1234567890abcd'));
    assert.ok(findSecretViolation('Bearer abcdef0123456789=='));
    assert.equal(redactSecrets('Bearer abcdef0123456789=='), 'Bearer [REDACTED]');
    assert.ok(findSecretViolation('AUTH_TOKEN_V2="secret with spaces"'));
    assert.equal(redactSecrets('AUTH_TOKEN_V2="secret with spaces" ok'), 'AUTH_TOKEN_V2=[REDACTED] ok');
    assert.equal(redactSecrets("MY_PASSPHRASE='two words' ok"), 'MY_PASSPHRASE=[REDACTED] ok');
    assert.ok(findSecretViolation('LEAF_OPENAI_KEYS=key1,key2'));
    assert.ok(findSecretViolation('SESSION_SIGNING_KEY_V1=abcd1234'));
    assert.ok(findSecretViolation('-----begin pgp private key block-----\nbody\n-----end pgp private key block-----'));

    // Non-false-positive on path containing sk-analytics-service
    assert.equal(findSecretViolation('/tmp/example-workspace/work/sk-analytics-service'), null);

    // P1-2: LLM token-metric assignments and small numeric values must NOT false-positive
    const benignTokenMetrics = [
      'max_tokens=4096',
      'prompt_tokens=500',
      'completion_tokens=200',
      'total_tokens=4796',
      'input_tokens=300',
      'output_tokens=150',
      'cached_tokens=64',
      'token_count=0',
      'tokens=128',
      'maxTokens=8192',
      'tokenCount=0',
      'AUTH_TOKEN=0',
      'TOKEN=4096',
      'OPENAI_API_KEY=[REDACTED]',
    ];
    for (const metric of benignTokenMetrics) {
      assert.equal(findSecretViolation(metric), null, `Expected benign token metric to pass: ${metric}`);
      assert.equal(redactSecrets(metric), metric, `Expected redactSecrets not to mangle: ${metric}`);
    }
    // Redacted output must always be clean under findSecretViolation
    assert.equal(findSecretViolation(redactSecrets('OPENAI_API_KEY=sk-ant-' + 'api03-1234567890abcdef')), null);
    assert.equal(findSecretViolation(redactSecrets('url=https://example.com?access_token=my_secret_tok_999')), null);
    assert.ok(findSecretViolation('url=https://example.com?access_token=my_secret_tok_999'));

    // P1-4: Raw JWTs and structured secret-named object keys caught; benign descriptors allowed
    const sampleJwt =
      'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const jwtHit = findSecretViolation({ capabilityManifest: { auth: sampleJwt } });
    assert.ok(jwtHit && !jwtHit.includes(sampleJwt), 'Expected raw JWT to be caught without echoing');
    assert.equal(redactSecrets(`jwt=${sampleJwt}`), 'jwt=[REDACTED]');

    const structuredSecrets = [
      { env: { LINEAR_API_KEY: 'lin_api_' + '9876543210abcdef' } },
      { env: { MY_SECRET: 'super-secret-value' } },
      { env: { AWS_ACCESS_KEY_ID: 'my-access-key-value' } },
      { env: { SIGNING_PRIVATE_KEY: 'raw-key-material-123' } },
      { env: { CUSTOM_TOKEN: 'custom_tok_abcdef12' } },
      { auth: { PASSWORD: 'hunter2password' } },
      { auth: { PASSWD: 'my-passwd-val' } },
    ];
    for (const payload of structuredSecrets) {
      assert.ok(findSecretViolation(payload), `Expected structured secret key violation for ${JSON.stringify(Object.keys(payload))}`);
    }
    // Benign string-array descriptors and placeholders pass cleanly
    assert.equal(
      findSecretViolation({
        envKeys: ['LINEAR_API_KEY', 'GITHUB_TOKEN'],
        env: { LINEAR_API_KEY: '', GITHUB_TOKEN: '[REDACTED]', API_KEY: '${API_KEY}' },
        metrics: { max_tokens: '4096', prompt_tokens: '500', token_count: '0' },
      }),
      null,
    );
  });

  it('hardens PolicyStore against symlinks, FIFOs, corrupt overwrites, and repeated EACCES warning spam', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink, FIFO, and EACCES PolicyStore hardening test requires POSIX');
      return;
    }
    const dir = mkTempDir();
    let clock = 1_000;
    const warnings: string[] = [];
    const realFile = path.join(dir, 'target.json');
    fs.writeFileSync(realFile, JSON.stringify({ schemaVersion: 1, runnerMaxConcurrency: 4 }), 'utf8');

    // Symlink rejected on both getSnapshot() and update()
    const symPolicy = path.join(dir, 'sym-policy.json');
    fs.symlinkSync(realFile, symPolicy);
    const symStore = new PolicyStore({
      policyFilePath: symPolicy,
      statCacheTtlMs: 0,
      now: () => clock,
      warnStream: { write: (c) => warnings.push(c) },
    });
    const symSnap = symStore.getSnapshot();
    assert.equal(symSnap.stale, true);
    assert.equal(symSnap.exists, false);
    assert.throws(
      () => symStore.update({ runnerMaxConcurrency: 8 }, { actorId: 'root', mode: 'replace' }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_UNSAFE_PATH',
    );

    // FIFO rejected without blocking on both getSnapshot() and update()
    const fifoPolicy = path.join(dir, 'fifo-policy.json');
    execFileSync('mkfifo', [fifoPolicy]);
    const fifoStore = new PolicyStore({
      policyFilePath: fifoPolicy,
      statCacheTtlMs: 0,
      now: () => clock,
      warnStream: { write: () => {} },
    });
    const fifoSnap = fifoStore.getSnapshot();
    assert.equal(fifoSnap.stale, true);
    assert.equal(fifoSnap.exists, false);
    assert.throws(
      () => fifoStore.update({ runnerMaxConcurrency: 8 }, { actorId: 'root', mode: 'replace' }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_UNSAFE_PATH',
    );

    // Corrupt-on-disk blocks merge update, allows explicit replace
    const corruptPath = path.join(dir, 'corrupt-policy.json');
    fs.writeFileSync(corruptPath, '{ broken json', 'utf8');
    const corruptStore = new PolicyStore({
      policyFilePath: corruptPath,
      statCacheTtlMs: 0,
      now: () => clock,
      warnStream: { write: () => {} },
    });
    assert.throws(
      () => corruptStore.update({ runnerMaxConcurrency: 8 }, { actorId: 'root' }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_CORRUPT_ON_DISK',
    );
    const replaced = corruptStore.update({ runnerMaxConcurrency: 8 }, { actorId: 'root', mode: 'replace' });
    assert.equal(replaced.policy.runnerMaxConcurrency, 8);
    assert.equal(fs.statSync(corruptPath).mode & 0o777, 0o640);

    // Dedup identical stat errors (symlink repeated calls emit only 1 warning)
    const beforeCount = warnings.length;
    clock += 500;
    symStore.getSnapshot();
    clock += 500;
    symStore.getSnapshot();
    assert.equal(warnings.length, beforeCount);
  });

  it('supersedes LEAF_MODEL_MAP_JSON when policy.modelMap is defined and checks policy.defaultModel before env wildcard', () => {
    const env: NodeJS.ProcessEnv = {
      LEAF_MODEL_MAP_JSON: JSON.stringify({ '*': 'env/wildcard', 'legacy-a': 'env/mapped' }),
      LEAF_DEFAULT_MODEL: 'env/default',
    };

    // policy.modelMap present -> LEAF_MODEL_MAP_JSON is NOT consulted
    assert.equal(
      resolveModelFromPolicyAndEnv('legacy-a', { schemaVersion: 1, modelMap: { other: 'policy/other' } }, env),
      'legacy-a',
    );
    assert.equal(
      resolveModelFromPolicyAndEnv('legacy-a', { schemaVersion: 1, modelMap: {} }, env),
      'legacy-a',
    );

    // policy.defaultModel beats env wildcard when rawModel is empty
    assert.equal(
      resolveModelFromPolicyAndEnv('', { schemaVersion: 1, defaultModel: 'policy/default' }, env),
      'policy/default',
    );

    // hasOwnProperty safety against Object.prototype keys
    assert.equal(
      resolveModelFromPolicyAndEnv('toString', { schemaVersion: 1, modelMap: { a: 'b' } }, {}),
      'toString',
    );
  });

  it('validates closed-schema roleModels (model/effort/sandboxMode), supports dot-path patches, and preserves backward compatibility', () => {
    // Existing policy.json without roleModels remains 100% valid
    const legacy = validatePolicyDocument({ schemaVersion: 1, defaultModel: 'agy/gemini-4-neon' });
    assert.equal(legacy.roleModels, undefined);
    assert.equal(resolveRoleModelPolicy(legacy, 'coder'), undefined);

    // Valid roleModels across all 5 roles
    const validated = validatePolicyDocument({
      schemaVersion: 1,
      roleModels: {
        coordinator: { model: 'claude/claude-opus-4-6', effort: 'high' },
        coder: { model: 'codex/gpt-6.3-astra', effort: 'xhigh', sandboxMode: 'workspace_write' },
        reviewer: { model: 'codex/gpt-6.3-astra', effort: 'high', sandboxMode: 'read_only' },
        ui: { model: 'agy/gemini-4-neon', effort: 'medium' },
        tool: { model: 'agy/gemini-4-neon', effort: 'low', sandboxMode: 'read_only' },
      },
    });
    assert.deepEqual(resolveRoleModelPolicy(validated, 'coder'), {
      model: 'codex/gpt-6.3-astra',
      effort: 'xhigh',
      sandboxMode: 'workspace_write',
    });
    assert.equal(resolveRoleModelPolicy(validated, 'reviewer')?.sandboxMode, 'read_only');

    // Dot-path patch updates a single role field cleanly
    const patch = buildPolicyPatchFromPath('roleModels.coder.effort', 'max');
    const updated = applyPolicyPatch(validated, patch);
    assert.equal(updated.roleModels?.coder?.effort, 'max');
    assert.equal(updated.roleModels?.coder?.model, 'codex/gpt-6.3-astra');

    // Full unified effort enum (none|minimal|low|medium|high|xhigh|max|persistent)
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'] as const) {
      const doc = validatePolicyDocument({ schemaVersion: 1, roleModels: { coder: { effort } } });
      assert.equal(doc.roleModels?.coder?.effort, effort);
      const effortPatch = buildPolicyPatchFromPath('roleModels.ui.effort', effort);
      const patched = applyPolicyPatch(doc, effortPatch);
      assert.equal(patched.roleModels?.ui?.effort, effort);
    }

    // Closed-schema rejections
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, roleModels: { hacker: { model: 'codex/gpt-6.3-astra' } } }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, roleModels: { coder: { model: 'codex/gpt-6.3-astra', extra: true } } }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, roleModels: { coder: { effort: 'ultra' } } }),
      (err: unknown) =>
        err instanceof PolicyError &&
        err.code === 'POLICY_SCHEMA_ERROR' &&
        /none, minimal, low, medium, high, xhigh, max, persistent/.test(err.message),
    );
    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, roleModels: { reviewer: { sandboxMode: 'yolo' } } }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
  });

  it('PolicyStore.getSnapshot recovers from chmod repair and symlink restore instead of wedging stale: true', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX chmod/symlink PolicyStore recovery test requires POSIX');
      return;
    }
    const dir = mkTempDir('leaf-policy-recover-');
    try {
      let clock = 10_000;
      const warnings: string[] = [];
      const store = new PolicyStore({
        dataDir: dir,
        statCacheTtlMs: 250,
        now: () => clock,
        warnStream: { write: (c) => warnings.push(c) },
      });

      store.update({ compactAtTokens: 120_000, runnerMaxConcurrency: 6 }, { actorId: 'root' });
      const initial = store.getSnapshot({ force: true });
      assert.equal(initial.stale, false);
      assert.equal(initial.revision, 1);

      const backupPath = path.join(dir, 'policy.json.orig');
      fs.renameSync(store.policyPath, backupPath);
      fs.symlinkSync(backupPath, store.policyPath);

      clock += 500;
      const symSnap = store.getSnapshot();
      assert.equal(symSnap.stale, true);
      assert.equal(symSnap.revision, 1);

      fs.unlinkSync(store.policyPath);
      fs.renameSync(backupPath, store.policyPath);

      clock += 500;
      const restoredSnap = store.getSnapshot();
      assert.equal(restoredSnap.stale, false, 'getSnapshot must recover from stale after symlink restore');
      assert.equal(restoredSnap.lastError, null);
      assert.equal(restoredSnap.revision, 1);

      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
      if (!isRoot) {
        fs.chmodSync(store.policyPath, 0o000);
        clock += 500;
        const eaccesSnap = store.getSnapshot();
        assert.equal(eaccesSnap.stale, true);
        assert.equal(eaccesSnap.revision, 1);

        const warnCountAfterFirstEacces = warnings.length;
        clock += 500;
        assert.equal(store.getSnapshot().stale, true);
        assert.equal(warnings.length, warnCountAfterFirstEacces);

        fs.chmodSync(store.policyPath, 0o640);
        clock += 500;
        const repairedSnap = store.getSnapshot();
        assert.equal(repairedSnap.stale, false, 'getSnapshot must recover after chmod repair');
        assert.equal(repairedSnap.lastError, null);
        assert.equal(repairedSnap.revision, 1);
      }

      fs.writeFileSync(store.policyPath, '{ broken_json', 'utf8');
      clock += 500;
      const warnBeforeCorrupt = warnings.length;
      assert.equal(store.getSnapshot().stale, true);
      assert.equal(warnings.length, warnBeforeCorrupt + 1);
      clock += 500;
      assert.equal(store.getSnapshot().stale, true);
      assert.equal(warnings.length, warnBeforeCorrupt + 1);
    } finally {
      try {
        fs.chmodSync(path.join(dir, 'policy.json'), 0o640);
      } catch {
        // ignore
      }
    }
  });

  it('PolicyStore write lock uses race-free .reclaim.lock, verifies (dev,ino)+token in finally, and serializes concurrent writers', async () => {
    const dir = mkTempDir('leaf-policy-lock-');
    const store = new PolicyStore({ dataDir: dir });
    const lockPath = path.join(dir, '.policy.json.lock');
    const reclaimLockPath = `${lockPath}.reclaim.lock`;

    fs.writeFileSync(lockPath, '99999991:1000\n', 'utf8');
    fs.writeFileSync(reclaimLockPath, JSON.stringify({ pid: 99999992, token: 'abandoned', acquiredAt: Date.now() - 10_000 }), 'utf8');
    const r1 = store.update({ runnerMaxConcurrency: 5 }, { actorId: 'root' });
    assert.equal(r1.revision, 1);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(reclaimLockPath), false);

    const foreignLockPath = path.join(dir, 'owned.lock');
    const replacementMeta = JSON.stringify({ pid: process.pid, token: 'new-owner-token', acquiredAt: Date.now() });
    withFileLockSync(foreignLockPath, () => {
      fs.unlinkSync(foreignLockPath);
      fs.writeFileSync(foreignLockPath, replacementMeta, 'utf8');
    });
    assert.equal(fs.existsSync(foreignLockPath), true);
    assert.equal(fs.readFileSync(foreignLockPath, 'utf8'), replacementMeta);
    fs.unlinkSync(foreignLockPath);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-owner', acquiredAt: Date.now() - 60_000 }), 'utf8');
    assert.throws(
      () => store.update({ runnerMaxConcurrency: 7 }, { actorId: 'root' }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_LOCK_TIMEOUT',
    );
    assert.equal(fs.existsSync(lockPath), true);
    fs.unlinkSync(lockPath);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999993, token: 'dead-seed', acquiredAt: Date.now() - 10_000 }), 'utf8');
    const goFile = path.join(dir, 'go.flag');
    const moduleUrl = new URL('../src/index.ts', import.meta.url).href;
    const workerScript = path.join(dir, 'policy-worker.mjs');
    await fsp.writeFile(
      workerScript,
      `import fs from 'node:fs';
import path from 'node:path';
const { PolicyStore } = await import(${JSON.stringify(moduleUrl)});
const [workerId, dataDir, goFile] = process.argv.slice(2);
fs.writeFileSync(path.join(dataDir, \`ready-\${workerId}\`), '1');
while (!fs.existsSync(goFile)) {
  await new Promise((r) => setTimeout(r, 2));
}
const store = new PolicyStore({ dataDir, statCacheTtlMs: 0 });
store.update({ runnerMaxConcurrency: 2 + Number(workerId) }, { actorId: \`worker-\${workerId}\` });
`,
      'utf8',
    );

    const workerCount = 6;
    const children = Array.from({ length: workerCount }, (_, idx) =>
      spawn(process.execPath, [workerScript, String(idx), dir, goFile], { stdio: ['ignore', 'pipe', 'pipe'] }),
    );
    const exits = children.map(
      (child, idx) =>
        new Promise<{ idx: number; code: number | null; stderr: string }>((resolve) => {
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => {
            stderr += d.toString('utf8');
          });
          child.once('exit', (code) => resolve({ idx, code, stderr }));
        }),
    );

    const readyDeadline = Date.now() + 8_000;
    while (Date.now() < readyDeadline) {
      if (fs.readdirSync(dir).filter((f) => f.startsWith('ready-')).length === workerCount) break;
      await delay(10);
    }
    await fsp.writeFile(goFile, 'go');
    const results = await Promise.all(exits);
    for (const r of results) {
      assert.equal(r.code, 0, `Policy worker ${r.idx} failed (code=${r.code}): ${r.stderr}`);
    }
    const finalSnap = store.getSnapshot({ force: true });
    assert.equal(finalSnap.revision, 1 + workerCount);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(reclaimLockPath), false);
  });
});

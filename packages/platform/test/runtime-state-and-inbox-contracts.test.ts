import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_DISCOVERABLE_HARNESSES,
  NON_OWNER_SYNTHETIC_INBOX_KINDS,
  evaluateActorRuntimePoolCooldown,
  getEarliestRuntimePoolRetryAt,
  getRuntimeStateFileSignature,
  isOwnerInboxMessage,
  isSyntheticInboxKind,
  ownerInboxSqlPredicate,
  readRuntimeStateSnapshot,
  readRuntimeStateSnapshotSync,
  resolveActorRuntimeTarget,
} from '../src/index.ts';
import {
  DEFAULT_RUNTIME_STATE_SIG_TTL_MS,
  invalidateRuntimeStateFileSignatureCache,
} from '../src/runtime-state.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('runtime-state-and-inbox-contracts (@leaf/platform): runtime-state.json SSOT, discoverable harnesses, and synthetic inbox predicates', () => {
  const { makeTempDir } = useTempDirs('leaf-runtime-state-');

  it('explicit pools strictly filter retired/disabled legacy runtimes and 403 sentinels, including explicit empty pools:{}', async () => {
    const tmpDir = makeTempDir('leaf-rt-pools-');
    const now = 1_760_000_000_000;
    const claudeUntil2 = now + 50_000;
    const claudeUntil3 = now + 90_000;

    fs.writeFileSync(
      path.join(tmpDir, 'runtime-state.json'),
      JSON.stringify({
        version: 1,
        stateRevision: 7,
        updatedAt: now,
        pools: { agy: ['agy-02', 'agy-03'] },
        runtimes: {
          'agy-01': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 5_000, last429At: null },
          'acct-retired': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 5_000, last429At: null },
          'agy-02': {
            cooldownUntil: null,
            consecutive429s: 0,
            lastUsedAt: now - 1_000,
            last429At: null,
            cooldownByFamily: { claude: { cooldownUntil: claudeUntil2, consecutive429s: 1, last429AtMs: now - 500 } },
          },
          'agy-03': {
            cooldownUntil: null,
            consecutive429s: 0,
            lastUsedAt: now - 1_000,
            last429At: null,
            cooldownByFamily: { claude: { cooldownUntil: claudeUntil3, consecutive429s: 1, last429AtMs: now - 400 } },
          },
        },
      }),
    );
    fs.mkdirSync(path.join(tmpDir, 'locks'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'locks', 'runtime-halted-agy-old-banned.json'),
      JSON.stringify({ runtimeId: 'agy-old-banned', agentType: 'agy', haltedAt: now - 9_000, reason: 'old 403', errorCode: 'ACCOUNT_FATAL_403' }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'locks', 'runtime-halted-acct-retired.json'),
      JSON.stringify({ runtimeId: 'acct-retired', agentType: 'agy', haltedAt: now - 9_000, reason: 'old 403', errorCode: 'ACCOUNT_FATAL_403' }),
    );

    const snap = readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: now });
    const asyncSnap = await readRuntimeStateSnapshot({ dataDir: tmpDir, nowMs: now });
    assert.deepEqual(asyncSnap, snap, 'async readRuntimeStateSnapshot must match sync snapshot');
    assert.equal(snap.present, true);
    assert.equal(snap.hasExplicitPools, true);
    assert.deepEqual([...snap.pools.keys()], ['agy'], 'no phantom default pool from retired non-prefixed accounts');
    assert.deepEqual(
      snap.pools.get('agy')?.map((s) => s.id),
      ['agy-02', 'agy-03'],
      'only enabled accounts listed in pools.agy must be included',
    );

    const claudeProj = evaluateActorRuntimePoolCooldown(snap, 'delegate:agy/claude-opus-5-5-high', now);
    assert.equal(claudeProj?.retryAt, claudeUntil2);
    assert.equal(claudeProj?.reason, 'all_cooldown:claude');
    assert.equal(getEarliestRuntimePoolRetryAt(snap, now), claudeUntil2);
    assert.equal(evaluateActorRuntimePoolCooldown(snap, 'delegate:agy/gemini-4-neon', now), null);

    fs.writeFileSync(
      path.join(tmpDir, 'runtime-state.json'),
      JSON.stringify({
        version: 1,
        stateRevision: 8,
        updatedAt: now,
        pools: {},
        runtimes: {
          'agy-02': {
            cooldownUntil: claudeUntil2,
            consecutive429s: 2,
            lastUsedAt: now - 1_000,
            last429At: now - 500,
          },
        },
      }),
    );
    const emptySnap = readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: now });
    const asyncEmptySnap = await readRuntimeStateSnapshot({ dataDir: tmpDir, nowMs: now });
    assert.deepEqual(asyncEmptySnap, emptySnap, 'async readRuntimeStateSnapshot must match sync empty pools snapshot');
    assert.equal(emptySnap.present, true);
    assert.equal(emptySnap.hasExplicitPools, true, 'explicit empty pools:{} must set hasExplicitPools=true');
    assert.equal(emptySnap.pools.size, 0, 'explicit empty pools:{} must not resurrect retired runtimes or 403 sentinels');
    assert.equal(evaluateActorRuntimePoolCooldown(emptySnap, 'delegate:agy/claude-opus-5-5-high', now), null);
    assert.equal(getEarliestRuntimePoolRetryAt(emptySnap, now), null);
  });

  it('getRuntimeStateFileSignature ignores ephemeral lockfile churn in locks/ and tracks only runtime-state.json + runtime-halted-*.json', () => {
    const tmpDir = makeTempDir('leaf-rt-sig-');
    const locksDir = path.join(tmpDir, 'locks');
    fs.mkdirSync(locksDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'runtime-state.json'),
      JSON.stringify({ version: 1, stateRevision: 1, updatedAt: 1_760_000_000_000, runtimes: {} }),
    );

    const sigBase = getRuntimeStateFileSignature({ dataDir: tmpDir, ttlMs: 0 });
    assert.notEqual(sigBase, 'none');

    const lockFile1 = path.join(locksDir, 'runtime-state.lock');
    const lockFile2 = path.join(locksDir, 'slot-cred-agy-01.lock');
    fs.writeFileSync(lockFile1, 'pid=1234\n');
    fs.writeFileSync(lockFile2, 'pid=5678\n');
    assert.equal(
      getRuntimeStateFileSignature({ dataDir: tmpDir, ttlMs: 0 }),
      sigBase,
      'ephemeral lockfile creation must not churn runtime-state signature',
    );
    fs.unlinkSync(lockFile1);
    fs.unlinkSync(lockFile2);
    assert.equal(
      getRuntimeStateFileSignature({ dataDir: tmpDir, ttlMs: 0 }),
      sigBase,
      'ephemeral lockfile removal must not churn runtime-state signature',
    );

    const sentinelPath = path.join(locksDir, 'runtime-halted-agy-01.json');
    fs.writeFileSync(
      sentinelPath,
      JSON.stringify({ runtimeId: 'agy-01', agentType: 'agy', haltedAt: 1_760_000_000_000, reason: '403', errorCode: 'ACCOUNT_FATAL_403' }),
    );
    assert.notEqual(getRuntimeStateFileSignature({ dataDir: tmpDir, ttlMs: 0 }), sigBase, '403 halt sentinel creation must update signature');

    fs.unlinkSync(sentinelPath);
    assert.equal(getRuntimeStateFileSignature({ dataDir: tmpDir, ttlMs: 0 }), sigBase);
  });

  it('getRuntimeStateFileSignature caches within short TTL with zero disk syscalls and actively invalidates on runtime-state writes', (t) => {
    const tmpDir = makeTempDir('leaf-rt-sig-ttl-');
    const locksDir = path.join(tmpDir, 'locks');
    const statePath = path.join(tmpDir, 'runtime-state.json');
    fs.mkdirSync(locksDir, { recursive: true });
    fs.writeFileSync(
      statePath,
      JSON.stringify({ version: 1, stateRevision: 1, updatedAt: 1_760_000_000_000, runtimes: {} }),
    );
    invalidateRuntimeStateFileSignatureCache({ dataDir: tmpDir });

    assert.ok(
      DEFAULT_RUNTIME_STATE_SIG_TTL_MS >= 250 && DEFAULT_RUNTIME_STATE_SIG_TTL_MS <= 500,
      `expected short TTL in [250, 500]ms, got ${DEFAULT_RUNTIME_STATE_SIG_TTL_MS}`,
    );

    const t0 = 1_760_000_000_000;
    const sig1 = getRuntimeStateFileSignature({ dataDir: tmpDir, nowMs: t0 });
    assert.notEqual(sig1, 'none');

    const statSpy = t.mock.method(fs, 'statSync');
    const readdirSpy = t.mock.method(fs, 'readdirSync');

    // Warm hits within TTL perform zero statSync / readdirSync syscalls
    assert.equal(getRuntimeStateFileSignature({ dataDir: tmpDir, nowMs: t0 + 50 }), sig1);
    assert.equal(getRuntimeStateFileSignature({ dataDir: tmpDir, nowMs: t0 + DEFAULT_RUNTIME_STATE_SIG_TTL_MS - 1 }), sig1);
    assert.equal(statSpy.mock.callCount(), 0, 'warm TTL hit must issue zero fs.statSync calls');
    assert.equal(readdirSpy.mock.callCount(), 0, 'warm TTL hit must issue zero fs.readdirSync calls');

    t.mock.restoreAll();

    // Active invalidation after runtime-state write surfaces new signature immediately even within TTL (< 300ms)
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        stateRevision: 2,
        updatedAt: t0 + 10,
        pools: { agy: ['agy-01'] },
        runtimes: { 'agy-01': { cooldownUntil: t0 + 60_000, consecutive429s: 1, lastUsedAt: t0, last429At: t0 } },
      }),
    );
    // In-process runtime-state writer reconciliation via readRuntimeStateSnapshotSync actively invalidates stale signature
    readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: t0 + 10 });
    const sig2 = getRuntimeStateFileSignature({ dataDir: tmpDir, nowMs: t0 + 15 });
    assert.notEqual(sig2, sig1, 'in-process runtime-state write + snapshot reconciliation must actively invalidate TTL cache');

    // Explicit invalidate option / helper also invalidates immediately within TTL
    const sentinelPath = path.join(locksDir, 'runtime-halted-agy-02.json');
    fs.writeFileSync(
      sentinelPath,
      JSON.stringify({ runtimeId: 'agy-02', agentType: 'agy', haltedAt: t0 + 20, reason: '403', errorCode: 'ACCOUNT_FATAL_403' }),
    );
    assert.equal(
      getRuntimeStateFileSignature({ dataDir: tmpDir, nowMs: t0 + 25 }),
      sig2,
      'external sentinel stays cached before TTL expiry unless invalidated',
    );
    invalidateRuntimeStateFileSignatureCache({ dataDir: tmpDir });
    const sig3 = getRuntimeStateFileSignature({ dataDir: tmpDir, nowMs: t0 + 25 });
    assert.notEqual(sig3, sig2, 'invalidateRuntimeStateFileSignatureCache must immediately expire cached signature');

    // Natural TTL expiry (>= DEFAULT_RUNTIME_STATE_SIG_TTL_MS) refreshes automatically
    fs.unlinkSync(sentinelPath);
    assert.equal(getRuntimeStateFileSignature({ dataDir: tmpDir, nowMs: t0 + 30 }), sig3);
    const sig4 = getRuntimeStateFileSignature({
      dataDir: tmpDir,
      nowMs: t0 + 25 + DEFAULT_RUNTIME_STATE_SIG_TTL_MS,
    });
    assert.equal(sig4, sig2, 'TTL expiry must re-stat disk and observe removed sentinel');
  });

  it('api:* direct HTTP API models and mock/* models are strictly exempt from CLI runtime pool cooldowns', () => {
    const tmpDir = makeTempDir('leaf-rt-exempt-');
    const now = 1_760_000_000_000;
    const until = now + 60_000;
    fs.writeFileSync(
      path.join(tmpDir, 'runtime-state.json'),
      JSON.stringify({
        version: 1,
        stateRevision: 3,
        updatedAt: now,
        pools: { agy: ['agy-01'], codex: ['codex-01'], claude: ['claude-01'] },
        runtimes: {
          'agy-01': { cooldownUntil: until, consecutive429s: 2, lastUsedAt: now - 500, last429At: now - 500 },
          'codex-01': { cooldownUntil: until, consecutive429s: 2, lastUsedAt: now - 500, last429At: now - 500 },
          'claude-01': { cooldownUntil: until, consecutive429s: 2, lastUsedAt: now - 500, last429At: now - 500 },
        },
      }),
    );

    const snap = readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: now });
    const exemptModels = [
      'api',
      'api:anthropic/claude-opus-4-6',
      'api:openai/gpt-5.4',
      'api:google/gemini-2.5-pro',
      'API:Anthropic/claude-sonnet-4-6',
      'mock',
      'mock/leaf-agent',
      'mock/claude-fake',
      'delegate:mock',
      'delegate:mock/claude-opus-5-5-high',
    ];
    for (const m of exemptModels) {
      assert.equal(resolveActorRuntimeTarget(m).exempt, true, `expected ${m} to be marked exempt`);
      assert.equal(evaluateActorRuntimePoolCooldown(snap, m, now), null, `exempt model ${m} must never inherit CLI pool cooldown`);
    }

    assert.equal(evaluateActorRuntimePoolCooldown(snap, 'delegate:agy/claude-opus-5-5-high', now)?.retryAt, until);
    assert.equal(evaluateActorRuntimePoolCooldown(snap, 'delegate:codex/gpt-5.4', now)?.retryAt, until);
    assert.equal(evaluateActorRuntimePoolCooldown(snap, 'claude-cli/claude-sonnet-4-6', now)?.retryAt, until);
  });

  it('treats issue.closed and delivery_hint as non-Owner synthetic inbox kinds in JS and SQL predicates', () => {
    assert.ok(
      (NON_OWNER_SYNTHETIC_INBOX_KINDS as readonly string[]).includes('issue.closed'),
      'NON_OWNER_SYNTHETIC_INBOX_KINDS must include issue.closed',
    );
    assert.equal(isSyntheticInboxKind('issue.closed'), true);
    assert.equal(isSyntheticInboxKind('ISSUE.CLOSED'), true);
    assert.equal(isOwnerInboxMessage({ senderId: 'user', kind: 'issue.closed' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: 'owner', kind: 'issue.closed' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: 'im:feishu:ou_1', kind: 'issue.closed' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: 'user', kind: 'issue_say' }), true);
    assert.match(ownerInboxSqlPredicate(), /'issue\.closed'/);

    assert.equal(isSyntheticInboxKind('delivery_hint'), true);
    assert.equal(isSyntheticInboxKind('DELIVERY_HINT'), true);
    assert.equal(isOwnerInboxMessage({ senderId: 'system', kind: 'delivery_hint' }), false);
    assert.equal(isOwnerInboxMessage({ senderId: 'user', kind: 'delivery_hint' }), false);
  });

  it('excludes retired gemini CLI from DEFAULT_DISCOVERABLE_HARNESSES (7-CLI closure)', () => {
    assert.deepEqual([...DEFAULT_DISCOVERABLE_HARNESSES], [
      'claude',
      'codex',
      'agy',
      'opencode',
      'devin',
      'kimi',
      'pi',
    ]);
    assert.equal((DEFAULT_DISCOVERABLE_HARNESSES as readonly string[]).includes('gemini'), false);
  });
});

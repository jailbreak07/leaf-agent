import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { syncSlotCredentialsToActorHome } from '../src/credential-lock.ts';
import { buildDelegateRuntimeEnv, resolveDelegateWorktreePaths } from '../src/harness-child-env.ts';
import { buildToolRuntimeEnv } from '../src/host-turn-runtime-env.ts';
import { discoveryProjectRoots } from '../src/discovery.ts';
import { createActorToolExecutor } from '../src/host-turn-env.ts';
import { formatInboxBody } from '../src/inbox-attachments.ts';
import {
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  profilesFromParsedLocalRuntimes,
  quarantineCollidingRuntimes,
  resolveMaxAccountsPerProxy,
  RuntimeRegistry,
  validateRuntimeIsolation,
  type ParsedLocalRuntime,
} from '../src/index.ts';
import { createToolBatch } from '../src/pi-core/calls.ts';
import { readLocalImageSafely, relativeInsideDir } from '../src/pi-core/local-image-reader.ts';
import { probeSeedCredentialObservation, type RuntimeProfile } from '../src/runtime-registry.ts';
import { makeActor, makeInbox } from './helpers/records.ts';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { prepareStrictSandboxLaunch, type ExecdClient } from '../../execd/src/index.ts';
import { HarnessDriverRegistry, type HarnessDriver, type HarnessOpenOptions, type HarnessSessionSpi } from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { prepareAgyChildEnv } from '../src/harness-child-env.ts';
import { executeDelegateMode } from '../src/harness-delegate-executor.ts';
import { runDirectHarnessDelegateAttempt } from '../src/harness-turn-executors.ts';
import {
  createTurnStepCollector,
  type DelegateExecutionResult,
  type DelegateExecutor,
  type DelegateExecutionRequest,
} from '../src/harness-turn-helpers.ts';
import type { DelegateTurnParams } from '../src/harness-turn-runner.ts';
import { resolveActorReadOnlyRoots } from '../src/host-turn-env.ts';
import { runTurnLoop } from '../src/index.ts';
import { createActiveToolKeyTracker, createStepBoundaryInterruptController, type TurnWatchdogHandle } from '../src/turn-watchdog.ts';
import { makeTmpDir, withTmpDirSync } from './helpers/tmp.ts';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeRuntime(seedHomeDir: string, id: string, upstreamProxyUrl?: string): ParsedLocalRuntime {
  fs.mkdirSync(seedHomeDir, { recursive: true });
  return { id, agentType: 'agy', enabled: true, seedHomeDir, ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}) };
}

describe('Runtime isolation: maxAccountsPerProxy sharing & nested seedHomeDir containment', () => {
  it('resolves maxAccountsPerProxy precedence (explicit > policy > env > default=2) and clamps to [1, 64]', () => {
    assert.equal(DEFAULT_MAX_ACCOUNTS_PER_PROXY, 2);
    assert.equal(resolveMaxAccountsPerProxy({ env: {} }), 2);
    assert.equal(resolveMaxAccountsPerProxy({ env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '3' } }), 3);
    assert.equal(resolveMaxAccountsPerProxy({ env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '0' } }), 1);
    assert.equal(resolveMaxAccountsPerProxy({ env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '-4' } }), 1);
    assert.equal(resolveMaxAccountsPerProxy({ env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: 'not-a-num' } }), 2);
    assert.equal(resolveMaxAccountsPerProxy({ policyMaxAccountsPerProxy: 4, env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '1' } }), 4);
    assert.equal(resolveMaxAccountsPerProxy({ maxAccountsPerProxy: 0, policyMaxAccountsPerProxy: 4, env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '3' } }), 1);
    assert.equal(resolveMaxAccountsPerProxy({ maxAccountsPerProxy: 2.9, env: {} }), 2);
    assert.equal(resolveMaxAccountsPerProxy({ maxAccountsPerProxy: 100, env: {} }), 64);
    assert.equal(resolveMaxAccountsPerProxy({ env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '999' } }), 64);
    assert.equal(resolveMaxAccountsPerProxy({ env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: 'NaN' }, defaultValue: 1 }), 1);
  });

  it('keeps 2 accounts on 1 shared proxy active with redacted warning, quarantines 3rd+, and preserves strict 1:1 & seedHomeDir rejection', () => {
    withTmpDirSync('leaf-proxy-iso-', (dir) => {
      const fourRuntimes = [
        makeRuntime(path.join(dir, 'seed-acct-1'), 'acct-1', 'http://user:TOP_SECRET_1@127.0.0.1:18901'),
        makeRuntime(path.join(dir, 'seed-acct-shared'), 'acct-shared', 'http://user:TOP_SECRET_1@localhost:18901/'),
        makeRuntime(path.join(dir, 'seed-acct-2'), 'acct-2', 'http://user:TOP_SECRET_2@127.0.0.1:18902'),
        makeRuntime(path.join(dir, 'seed-acct-3'), 'acct-3', 'http://user:TOP_SECRET_3@127.0.0.1:18903'),
      ];
      const res = quarantineCollidingRuntimes('agy', fourRuntimes, { env: {} });
      assert.equal(res.maxAccountsPerProxy, 2);
      assert.deepEqual(res.accepted.map((r) => r.id), ['acct-1', 'acct-shared', 'acct-2', 'acct-3']);
      assert.deepEqual(res.quarantined, []);
      assert.equal(res.warnings.length, 1);
      assert.equal(res.warnings[0]?.code, 'egress_proxy_shared');
      assert.deepEqual(res.warnings[0]?.runtimeIds, ['acct-1', 'acct-shared']);
      assert.equal(res.warnings[0]?.count, 2);
      assert.equal(res.warnings[0]?.maxAccountsPerProxy, 2);
      assert.doesNotMatch(JSON.stringify(res.warnings), /TOP_SECRET|18901|127\.0\.0\.1|localhost/);
      assert.equal(new RuntimeRegistry({ profiles: profilesFromParsedLocalRuntimes(res.accepted), maxAccountsPerProxy: res.maxAccountsPerProxy }).listProfiles('agy').length, 4);

      const excessRuntimes = [
        makeRuntime(path.join(dir, 'ex-1'), 'acct-1', 'socks5h://u:SEC@127.0.0.1:19001'),
        makeRuntime(path.join(dir, 'ex-2'), 'acct-shared', 'socks5://u:SEC@localhost:19001'),
        makeRuntime(path.join(dir, 'ex-3'), 'acct-excess-3', 'socks5://u:SEC@[::1]:19001'),
        makeRuntime(path.join(dir, 'ex-4'), 'acct-excess-4', 'socks5://u:SEC@127.0.0.1:19001'),
      ];
      const exRes = quarantineCollidingRuntimes('agy', excessRuntimes, { env: {} });
      assert.deepEqual(exRes.accepted.map((r) => r.id), ['acct-1', 'acct-shared']);
      assert.deepEqual(exRes.quarantined.map((q) => q.runtimeId), ['acct-excess-3', 'acct-excess-4']);
      assert.match(exRes.quarantined[0]!.reason, /maxAccountsPerProxy=2/);
      assert.doesNotMatch(JSON.stringify(exRes.quarantined), /SEC|19001|127\.0\.0\.1|localhost/);
      assert.doesNotThrow(() => validateRuntimeIsolation('agy', excessRuntimes.slice(0, 2), { maxAccountsPerProxy: 2 }));
      assert.throws(() => validateRuntimeIsolation('agy', excessRuntimes.slice(0, 3), { maxAccountsPerProxy: 2 }), /share the same normalized upstreamProxyUrl.*maxAccountsPerProxy=2/);

      const pair = [
        makeRuntime(path.join(dir, 's-1'), 'acct-1', 'http://127.0.0.1:18101'),
        makeRuntime(path.join(dir, 's-2'), 'acct-shared', 'http://127.0.0.1:18101'),
      ];
      for (const r of [
        quarantineCollidingRuntimes('agy', pair, 1),
        quarantineCollidingRuntimes('agy', pair, { maxAccountsPerProxy: 1 }),
        quarantineCollidingRuntimes('agy', pair, { env: { LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY: '1' } }),
        quarantineCollidingRuntimes('agy', pair, { policyMaxAccountsPerProxy: 1, env: {} }),
      ]) {
        assert.equal(r.maxAccountsPerProxy, 1);
        assert.deepEqual(r.accepted.map((x) => x.id), ['acct-1']);
        assert.deepEqual(r.quarantined.map((q) => q.runtimeId), ['acct-shared']);
        assert.deepEqual(r.warnings, []);
      }

      const sameSeed = [
        makeRuntime(path.join(dir, 'dup-1'), 's1', 'http://127.0.0.1:19201'),
        { ...makeRuntime(path.join(dir, 'dup-2'), 's2', 'http://127.0.0.1:19202'), seedHomeDir: path.join(dir, 'dup-1') },
      ];
      const seedRes = quarantineCollidingRuntimes('agy', sameSeed, { maxAccountsPerProxy: 2, env: {} });
      assert.deepEqual(seedRes.accepted.map((r) => r.id), ['s1']);
      assert.deepEqual(seedRes.quarantined.map((q) => q.runtimeId), ['s2']);
      assert.match(seedRes.quarantined[0]!.reason, /seedHomeDir/);
    });
  });

  it('detects nested "..seed" seedHomeDir in both orders while allowing non-nested ".." sibling directories', () => {
    withTmpDirSync('leaf-nested-seed-', (base) => {
      const parentSeed = path.join(base, 'seeds');
      const dotdotChild = path.join(parentSeed, '..seed');
      const dotdotDeep = path.join(parentSeed, '..seed', 'nested');
      fs.mkdirSync(dotdotDeep, { recursive: true });

      const parent = makeRuntime(parentSeed, 'rt-parent', 'http://127.0.0.1:18401');
      const child = makeRuntime(dotdotChild, 'rt-child', 'http://127.0.0.1:18402');
      const deep = makeRuntime(dotdotDeep, 'rt-deep', 'http://127.0.0.1:18403');

      for (const pair of [[parent, child], [child, parent], [parent, deep]]) {
        assert.throws(() => validateRuntimeIsolation('agy', pair), /nested normalized seedHomeDir/);
      }
      const qRes = quarantineCollidingRuntimes('agy', [parent, child], { env: {} });
      assert.deepEqual(qRes.accepted.map((r) => r.id), ['rt-parent']);
      assert.equal(qRes.quarantined[0]?.runtimeId, 'rt-child');
      assert.match(qRes.quarantined[0]!.reason, /nested seedHomeDir overlaps/);

      const siblings = [
        makeRuntime(path.join(base, 'alpha'), 'rt-alpha', 'http://127.0.0.1:18411'),
        makeRuntime(path.join(base, '..seed-a'), 'rt-dd-a', 'http://127.0.0.1:18412'),
        makeRuntime(path.join(base, '..seed-b'), 'rt-dd-b', 'http://127.0.0.1:18413'),
      ];
      assert.doesNotThrow(() => validateRuntimeIsolation('agy', siblings));
      const sibRes = quarantineCollidingRuntimes('agy', siblings, { env: {} });
      assert.deepEqual(sibRes.accepted.map((r) => r.id), ['rt-alpha', 'rt-dd-a', 'rt-dd-b']);
      assert.deepEqual(sibRes.quarantined, []);
    });
  });
});

describe('Exact path containment across credential-lock, harness-child-env, local-image-reader & runtime-registry', () => {
  it('credential-lock & runtime-registry: allow ..foo/..hidden and internal symlinks, reject .. / ../ and escaping symlinks', () => {
    withTmpDirSync('leaf-path-cred-', (base) => {
      const seedDir = path.join(base, 'seed');
      const actorDir = path.join(base, 'actor');
      const outsideDir = path.join(base, 'outside');
      fs.mkdirSync(path.join(seedDir, '..creds'), { recursive: true });
      fs.mkdirSync(actorDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      fs.writeFileSync(path.join(seedDir, '..hidden'), '{"h":1}');
      fs.writeFileSync(path.join(seedDir, '..creds', 'token.json'), '{"tok":"ok"}');
      fs.symlinkSync(path.join(seedDir, '..creds', 'token.json'), path.join(seedDir, 'internal-link.json'));
      fs.writeFileSync(path.join(outsideDir, 'secret.json'), '{"secret":"no"}');

      const synced = syncSlotCredentialsToActorHome(seedDir, actorDir, {
        credentialSyncPaths: ['..hidden', '..creds/token.json', 'internal-link.json'],
      });
      assert.deepEqual(synced.updatedFiles, ['..hidden', path.join('..creds', 'token.json'), 'internal-link.json']);
      assert.ok(synced.combinedHash);
      assert.equal(fs.readFileSync(path.join(actorDir, '..hidden'), 'utf8'), '{"h":1}');
      assert.equal(fs.readFileSync(path.join(actorDir, '..creds', 'token.json'), 'utf8'), '{"tok":"ok"}');
      assert.equal(fs.readFileSync(path.join(actorDir, 'internal-link.json'), 'utf8'), '{"tok":"ok"}');

      for (const badPath of ['..', '../outside/secret.json']) {
        assert.throws(() => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: [badPath] }), /parent directory traversal/i);
      }

      fs.symlinkSync(base, path.join(seedDir, '..escape-parent'));
      fs.symlinkSync(path.join(outsideDir, 'secret.json'), path.join(seedDir, '..creds', 'escape.json'));
      for (const escPath of ['..escape-parent', '..creds/escape.json']) {
        assert.throws(() => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: [escPath] }), /symlink escapes seedHomeDir/i);
      }

      fs.symlinkSync(outsideDir, path.join(actorDir, '..escape-dir'));
      fs.mkdirSync(path.join(seedDir, '..escape-dir'), { recursive: true });
      fs.writeFileSync(path.join(seedDir, '..escape-dir', 'pwn.json'), '{"pwn":1}');
      assert.throws(() => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: ['..escape-dir/pwn.json'] }), /symlink escapes actorHomeDir/i);

      const makeProfile = (credentialSyncPaths: readonly string[]): RuntimeProfile => ({
        id: 'rt-path', agentType: 'agy', enabled: true, seedHomeDir: seedDir, credentialSyncPaths, maxConcurrency: 1, weight: 1,
      });
      const present = probeSeedCredentialObservation(makeProfile(['..hidden', '..creds/token.json', 'internal-link.json']), {});
      assert.equal(present.kind, 'present');
      assert.equal(present.configuredCount, 3);
      assert.equal(Object.keys(present.fileMtimesMs).length, 3);
      assert.deepEqual(probeSeedCredentialObservation(makeProfile(['..', '../outside/secret.json']), {}), { kind: 'unconfigured' });
      assert.deepEqual(probeSeedCredentialObservation(makeProfile(['..escape-parent', '..creds/escape.json']), {}), { kind: 'unconfigured' });
    });
  });

  it('harness-child-env: preserves delegateCwd for ..foo/..hidden subdirs and clamps true .. / ../ and sibling-prefix escapes', () => {
    withTmpDirSync('leaf-path-cwd-', (base) => {
      const worktreeRoot = path.join(base, 'wt');
      const dotdotChild = path.join(worktreeRoot, '..foo');
      const dotdotNested = path.join(worktreeRoot, '..hidden', 'nested');
      const siblingPrefix = path.join(base, 'wt-sibling');
      fs.mkdirSync(dotdotChild, { recursive: true });
      fs.mkdirSync(dotdotNested, { recursive: true });
      fs.mkdirSync(siblingPrefix, { recursive: true });
      fs.mkdirSync(path.join(base, 'outside'), { recursive: true });

      const actor = makeActor({ id: 'del-sim-path', kind: 'worker', parentId: 'agent1', model: 'delegate:agy', workDir: worktreeRoot, budgetCents: 1000 });
      const resolveCwd = (workDir: string) =>
        resolveDelegateWorktreePaths(actor, [makeInbox({ seq: 1, targetActorId: actor.id, senderId: 'agent1', kind: 'delegate', payload: { worktreePath: worktreeRoot, workDir } })], null);

      assert.equal(resolveCwd(dotdotChild).delegateCwd, path.resolve(dotdotChild));
      assert.equal(resolveCwd(dotdotNested).delegateCwd, path.resolve(dotdotNested));
      assert.equal(resolveCwd(worktreeRoot).delegateCwd, path.resolve(worktreeRoot));
      for (const escaped of [path.join(worktreeRoot, '..'), path.join(worktreeRoot, '..', 'outside'), siblingPrefix]) {
        assert.equal(resolveCwd(escaped).delegateCwd, path.resolve(worktreeRoot));
      }
    });
  });

  it('local-image-reader: relativeInsideDir & readLocalImageSafely accept ..foo/..hidden subpaths and block escapes/symlinks', () => {
    withTmpDirSync('leaf-path-img-', (base) => {
      const allowedRoot = path.join(base, 'attachments');
      const siblingRoot = path.join(base, 'attachments-sibling');
      const hiddenDir = path.join(allowedRoot, '..hidden');
      const normalDir = path.join(allowedRoot, 'sub');
      fs.mkdirSync(hiddenDir, { recursive: true });
      fs.mkdirSync(normalDir, { recursive: true });
      fs.mkdirSync(siblingRoot, { recursive: true });

      const dotdotFile = path.join(allowedRoot, '..avatar.png');
      const dotdotNestedFile = path.join(hiddenDir, 'pic.png');
      const normalFile = path.join(normalDir, 'ok.png');
      const outsideFile = path.join(base, 'outside.png');
      const siblingFile = path.join(siblingRoot, 'pic.png');
      const symlinkEscape = path.join(normalDir, 'link.png');
      for (const f of [dotdotFile, dotdotNestedFile, normalFile, outsideFile, siblingFile]) fs.writeFileSync(f, SAMPLE_PNG);
      fs.symlinkSync(outsideFile, symlinkEscape);

      assert.equal(relativeInsideDir(allowedRoot, dotdotFile), '..avatar.png');
      assert.equal(relativeInsideDir(allowedRoot, dotdotNestedFile), '..hidden/pic.png');
      assert.equal(relativeInsideDir(allowedRoot, normalFile), 'sub/ok.png');
      for (const bad of [allowedRoot, path.join(allowedRoot, '..'), path.join(allowedRoot, '..', 'outside.png'), outsideFile, siblingFile]) {
        assert.equal(relativeInsideDir(allowedRoot, bad), null);
        assert.equal(readLocalImageSafely(bad, { allowedRoots: [allowedRoot] }), null);
      }
      assert.equal(readLocalImageSafely(symlinkEscape, { allowedRoots: [allowedRoot] }), null);

      const resNormal = readLocalImageSafely(normalFile, { allowedRoots: [allowedRoot] });
      assert.ok(resNormal);
      assert.equal(resNormal.mimeType, 'image/png');
      assert.equal(resNormal.base64, SAMPLE_PNG.toString('base64'));
      assert.equal(resNormal.realPath, fs.realpathSync(normalFile));
    });
  });
});

describe('API tool executor read-root and visible skill boundaries', () => {
  for (const sandboxMode of ['workspace_write', 'read_only'] as const) {
    it(`respects upload and visible skill boundaries in ${sandboxMode}`, async (t) => {
      const tmp = fs.realpathSync(makeTmpDir('leaf-read-'));
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
      const put = (rel: string, text = 'sample') => {
        const file = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        return file;
      };
      const dbPath = put('data/state.db');
      const attachment = put('data/attachments/om_1_需求文档.md');
      const file = put('data/uploads/files/id.ts');
      put('data/uploads/files/id.meta.json', JSON.stringify({ name: 'sales.ts', ext: '.ts' }));
      const skill = put('skills/issue/SKILL.md', '---\nname: issue\ndescription: example\n---\nsample');
      const hidden = put('skills/other/SKILL.md', '---\nname: other\ndescription: hidden\n---');
      const link = path.join(tmp, 'data/uploads/files/link');
      fs.symlinkSync(dbPath, link);
      const image = put('data/uploads/images/example.png');
      const actorWorkDir = path.join(tmp, 'wt');
      fs.mkdirSync(actorWorkDir);
      const localSkill = put('wt/skills/compact/SKILL.md', '---\nname: compact\ndescription: local\n---\nsample');
      const current = path.join(tmp, 'current');
      fs.symlinkSync(tmp, current);
      const executor = createActorToolExecutor({
        dbPath, tracesDir: path.join(tmp, 'traces'), socketPath: path.join(tmp, 'kernel.sock'),
        actorId: 'worker', actorKind: 'worker', parentId: 'agent1', actorWorkDir, sandboxMode,
        mode: 'local', env: { LEAF_SKILLS_DIR: path.join(current, 'skills') },
      });
      t.after(async () => { await executor.close?.(); });
      const batch = createToolBatch('assistant');
      let id = 0;
      const call = async (tool: string, args: Record<string, unknown>) =>
        (await executor.executeCall(batch, { callId: String(++id), tool, args })).record;
      for (const target of [attachment, file, image, skill.replace(tmp, current), localSkill]) {
        const content = fs.readFileSync(target, 'utf8');
        const read = await call('read', { path: target });
        assert.equal(read.isError, false, read.text);
        assert.equal(read.text, content);
        assert.equal((await call('write', { path: target, content: 'changed' })).isError, true);
        assert.equal((await call('edit', { path: target, oldText: 'sample', newText: 'changed' })).isError, true);
        assert.equal(fs.readFileSync(target, 'utf8'), content);
      }
      for (const target of [dbPath, hidden, link, put('data/private.txt'), put('skills/issue/provider-keys.json'), put('skills/issue/.config/private'), put('data/uploads/files/.env')]) {
        assert.equal((await call('read', { path: target })).isError, true, target);
      }
      fs.renameSync(path.dirname(image), path.join(tmp, 'old-images'));
      fs.symlinkSync(path.dirname(dbPath), path.dirname(image));
      assert.equal((await call('read', { path: path.join(path.dirname(image), 'private.txt') })).isError, true);
      fs.renameSync(path.dirname(skill), path.join(tmp, 'retired'));
      fs.symlinkSync(path.dirname(dbPath), path.dirname(skill));
      assert.equal((await call('read', { path: path.join(path.dirname(skill), 'private.txt') })).isError, true);
      assert.ok(formatInboxBody({}, '/api/files/id', { dbPath }).includes(`[file: sales.ts] (${file})`));
    });
  }

  it('keeps attachment roots under a data alias read-only even when created after startup', async (t) => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-data-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const real = path.join(tmp, 'real-data');
    const alias = path.join(tmp, 'link-data');
    const actorWorkDir = path.join(tmp, 'wt');
    fs.mkdirSync(actorWorkDir);
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, 'dir');
    const dbPath = path.join(alias, 'state.sqlite');
    fs.writeFileSync(dbPath, 'private');
    const executor = createActorToolExecutor({
      dbPath, tracesDir: path.join(tmp, 'traces'), socketPath: path.join(tmp, 'kernel.sock'),
      actorId: 'worker', actorKind: 'worker', parentId: 'agent1', actorWorkDir,
      sandboxMode: 'workspace_write', mode: 'local', env: {},
    });
    t.after(async () => { await executor.close?.(); });
    const batch = createToolBatch('assistant');
    let id = 0;
    const call = async (tool: string, args: Record<string, unknown>) =>
      (await executor.executeCall(batch, { callId: String(++id), tool, args })).record;
    for (const rel of ['uploads/files/u1.txt', 'attachments/om_1_需求文档.md']) {
      const file = path.join(real, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'sample');
      fs.symlinkSync(dbPath, file + '.link');
      for (const base of [alias, real]) {
        const target = path.join(base, rel);
        const read = await call('read', { path: target });
        assert.equal(read.isError, false, read.text);
        assert.equal(read.text, 'sample');
        assert.equal((await call('read', { path: target + '.link' })).isError, true);
        assert.equal((await call('write', { path: target, content: 'changed' })).isError, true);
        assert.equal((await call('edit', { path: target, oldText: 'sample', newText: 'changed' })).isError, true);
        assert.equal(fs.readFileSync(target, 'utf8'), 'sample');
      }
    }
  });
});

function makeRealTmpDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeFile(filePath: string, content = 'sample'): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function normDarwin(p: string): string {
  return p.startsWith('/tmp/') || p.startsWith('/var/') ? `/private${p}` : p;
}

const NOOP_WATCHDOG: TurnWatchdogHandle = {
  onActivity() {},
  onToolStart() {},
  onToolEnd() {},
  resetSetup() {},
  stop() {},
  getTimedOutReason: () => null,
};

function makeMinimalDelegateParams(opts: {
  tmp: string;
  dbPath: string;
  worktreeRoot: string;
  actorKind: 'root' | 'worker';
  skillsDirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}): DelegateTurnParams {
  return {
    actor: {
      id: opts.actorKind === 'root' ? 'agent1' : 'w1',
      name: opts.actorKind === 'root' ? 'Master' : 'Worker',
      kind: opts.actorKind,
      parentId: opts.actorKind === 'root' ? null : 'agent1',
      projectId: null,
      model: 'delegate:claude',
      workDir: opts.worktreeRoot,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as DelegateTurnParams['actor'],
    peekedInbox: [],
    store: {
      dbPath: opts.dbPath,
      actors: { get: () => undefined },
      inbox: { sentSince: () => [] },
    } as unknown as DelegateTurnParams['store'],
    client: { socketPath: '' } as unknown as DelegateTurnParams['client'],
    tracesDir: path.join(opts.tmp, 'traces'),
    sessionId: 'sess-1',
    turnId: 'turn-1',
    reserveCents: 0,
    committedSeq: 0,
    sealedCalls: 0,
    readTraceBodies: {},
    turnAbort: new AbortController(),
    getInterrupted: () => ({ interrupted: false }),
    live: { emit() {} } as unknown as DelegateTurnParams['live'],
    dbPath: opts.dbPath,
    ...(opts.skillsDirs ? { skillsDirs: opts.skillsDirs } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  };
}

function discoveryItem(project: string) {
  return makeInbox({ seq: 1, targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: {
    discovery: { id: 'a'.repeat(36), started: Date.now(), results: [{ dir: path.dirname(project), kind: 'repo' }],
      takeover: { projects: [{ path: project, sources: ['root'] }] } },
  } });
}

describe('Cold-start project read grants', () => {
  it('limits grants to live owner requests and canonical selected projects, including intermediate link checks', t => {
    const tmp = makeRealTmpDir('leaf-disc-grant-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const project = path.join(tmp, 'code', 'app');
    const outside = path.join(tmp, 'code-old', 'other');
    const child = path.join(outside, 'nested');
    const file = writeFile(path.join(project, 'main.ts'));
    fs.mkdirSync(child, { recursive: true });
    const link = path.join(tmp, 'code', 'link');
    fs.symlinkSync(outside, link, 'junction');
    const params = makeMinimalDelegateParams({ tmp, dbPath: path.join(tmp, 'state.db'), worktreeRoot: tmp, actorKind: 'root' });
    const item = discoveryItem(project);
    const data = item.payload.discovery as { id: string; started: number; takeover: { projects: { path: string; sources: string[] }[] } };
    data.takeover.projects.push(...[project, outside, link, path.join(link, 'nested'), file, '/', 'app',
      project + path.sep + '..', project + ' ', project + '\0', path.join(project, 'missing')].map(path => ({ path, sources: ['root'] })));
    data.takeover.projects.push({ path: path.dirname(project), sources: ['codex'] });
    params.peekedInbox = [item];
    assert.deepEqual(discoveryProjectRoots(params), [project]);
    assert.deepEqual(discoveryProjectRoots(params, data.started - 1), []);
    assert.deepEqual(discoveryProjectRoots(params, data.started + 300000), []);
    assert.deepEqual(discoveryProjectRoots({ ...params, peekedInbox: [{ ...item, senderId: 'other' }] }), []);
    assert.deepEqual(discoveryProjectRoots({ ...params, actor: { ...params.actor, kind: 'worker' } }), []);
    assert.deepEqual(discoveryProjectRoots({ ...params, peekedInbox: [] }), []);
    params.store.inbox.sentSince = () => [{ ...item, payload: { stopDiscoveryId: data.id } }];
    assert.deepEqual(discoveryProjectRoots(params), []);

    const kdb = openKernelDb(path.join(tmp, 'round.db'));
    t.after(() => kdb.close());
    kdb.raw.prepare('INSERT INTO kernel_meta(key, val, updated_at) VALUES (?, ?, 1), (?, ?, 1)').run(
      'discoveryProjects', JSON.stringify({ actorId: params.actor.id, workspace: params.actor.workDir, id: data.id, seq: 1, roots: [project] }),
      'autopilotOnce', JSON.stringify([10, 11, 12]),
    );
    const roundStore = { ...params.store, db: kdb.raw };
    assert.deepEqual(discoveryProjectRoots({
      ...params, store: roundStore, peekedInbox: [makeInbox({ seq: 10, targetActorId: params.actor.id, senderId: 'harness', kind: 'autopilot_once', payload: {} })],
    }), [project]);
    assert.deepEqual(discoveryProjectRoots({
      ...params, store: roundStore, peekedInbox: [makeInbox({ seq: 12, targetActorId: params.actor.id, senderId: 'del-disc-1', kind: 'message', payload: {} })],
    }), [project]);
    assert.deepEqual(discoveryProjectRoots({
      ...params, store: roundStore, peekedInbox: [makeInbox({ seq: 13, targetActorId: params.actor.id, senderId: 'user', kind: 'user_message', payload: {} })],
    }), []);
    const sweep = { ...params, store: roundStore, peekedInbox: [
      makeInbox({ seq: 14, targetActorId: params.actor.id, senderId: 'harness', kind: 'idle_sweep', payload: {} }),
    ] };
    kdb.raw.exec("INSERT INTO kernel_meta(key, val, updated_at) VALUES ('autopilotUntil', '5000', 1)");
    assert.deepEqual(discoveryProjectRoots(sweep, 1000), []);
    kdb.raw.exec("INSERT INTO kernel_meta(key, val, updated_at) VALUES ('autopilotDiscovery', '1', 1)");
    assert.deepEqual(discoveryProjectRoots(sweep, 1000), [project]);
    assert.deepEqual(discoveryProjectRoots(sweep, 5000), []);
  });
});

describe('macOS Seatbelt roBinds for uploadsDir / attachmentsDir / visible skills', () => {
  it('createActorToolExecutor passes minimal roBinds (uploads/attachments/visible skills) to execd bash & Seatbelt profile without relaxing writes', async (t) => {
    const tmp = makeRealTmpDir('leaf-r52-host-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const dbPath = writeFile(path.join(tmp, 'data', 'state.db'), '');
    const customSkillDir = path.join(tmp, 'skills', 'my-custom');
    const workerSkillDir = path.join(tmp, 'skills', 'issue');
    writeFile(path.join(customSkillDir, 'SKILL.md'), '---\nname: my-custom\ndescription: custom\n---\n');
    writeFile(path.join(workerSkillDir, 'SKILL.md'), '---\nname: issue\ndescription: issue\n---\n');
    const worktreeRoot = path.join(tmp, 'wt');
    fs.mkdirSync(worktreeRoot, { recursive: true });
    // Note: uploads/files, uploads/images, attachments intentionally do NOT exist yet.
    const uploadsFiles = path.join(tmp, 'data', 'uploads', 'files');
    const uploadsImages = path.join(tmp, 'data', 'uploads', 'images');
    const attachmentsDir = path.join(tmp, 'data', 'attachments');
    const env: NodeJS.ProcessEnv = {
      LEAF_EXECD_SOCK: path.join(tmp, 'execd.sock'),
      LEAF_SKILLS_DIR: path.join(tmp, 'skills'),
    };

    const callRoots: unknown[] = [];
    const capturedPolicies: Array<{ roBinds?: readonly string[]; rwBinds?: readonly string[]; fileReadRoots?: readonly string[] }> = [];
    const fakeExecdClient = {
      async execute(
        _spec: { callId: string; tool: string; args: Record<string, unknown> },
        ctx: { sandboxPolicy?: { roBinds?: readonly string[]; rwBinds?: readonly string[]; fileReadRoots?: readonly string[] } },
      ) {
        const request = ctx as { worktreeRoot: string; workDir: string; runtimeEnv: Record<string, string> };
        callRoots.push([request.worktreeRoot, request.workDir, request.runtimeEnv.LEAF_WORKTREE_ROOT]);
        capturedPolicies.push(ctx.sandboxPolicy ?? {});
        return { text: 'ok', exitCode: 0, durationMs: 1, truncated: false, isError: false };
      },
      async close() {},
    } as unknown as ExecdClient;

    // 1. Root actor: sees custom skill + issue skill + uploads/files + uploads/images + attachments
    const rootExec = createActorToolExecutor({
      dbPath,
      tracesDir: path.join(tmp, 'traces'),
      socketPath: '',
      actorId: 'agent1',
      actorKind: 'root',
      actorWorkDir: worktreeRoot,
      sandboxMode: 'workspace_write',
      execdClient: fakeExecdClient,
      env,
    });
    t.after(async () => { await rootExec.close?.(); });
    const project = path.join(tmp, 'code', 'app');
    fs.mkdirSync(project, { recursive: true });
    rootExec.setExecutionLease!({ turnId: 'discovery' }, [project]);
    await rootExec.executeCall(createToolBatch('assistant'), { callId: '1', tool: 'bash', args: { command: 'echo ok' } });
    const rootPolicy = capturedPolicies.at(-1)!;
    assert.ok(rootPolicy.fileReadRoots?.includes(project));
    assert.ok(rootPolicy.roBinds?.includes(project));
    assert.ok(!rootPolicy.roBinds?.includes(path.dirname(project)));
    assert.ok(rootPolicy.roBinds?.includes(uploadsFiles), 'root roBinds must include uploads/files');
    assert.ok(rootPolicy.roBinds?.includes(uploadsImages), 'root roBinds must include uploads/images');
    assert.ok(rootPolicy.roBinds?.includes(attachmentsDir), 'root roBinds must include attachments');
    assert.ok(rootPolicy.roBinds?.includes(customSkillDir), 'root roBinds must include custom skill dir');
    assert.ok(rootPolicy.roBinds?.includes(workerSkillDir), 'root roBinds must include issue skill dir');
    assert.ok(!rootPolicy.roBinds?.includes(path.join(tmp, 'data')), 'must NOT expose parent data dir');
    assert.equal(rootPolicy.rwBinds, undefined, 'must NOT add uploads/skills to rwBinds');

    // Verify generated macOS Seatbelt profile allows read-only and hard-denies write
    const sbLaunch = prepareStrictSandboxLaunch({
      command: '/bin/echo',
      args: ['ok'],
      cwd: worktreeRoot,
      policy: {
        worktreeRoot,
        writeScope: ['.'],
        roBinds: rootPolicy.roBinds,
        readOnlyProjects: [project],
      },
      env: {},
      hostEnv: {},
      platform: 'darwin',
      seatbeltBin: process.execPath,
    });
    t.after(() => sbLaunch.cleanup?.());
    assert.equal(sbLaunch.backend, 'seatbelt');
    const profileIdx = sbLaunch.args.indexOf('-f');
    assert.ok(profileIdx >= 0);
    const profileText = fs.readFileSync(sbLaunch.args[profileIdx + 1]!, 'utf8');
    const allowRead = profileText.slice(profileText.indexOf('(allow file-read*'), profileText.indexOf('(deny file-write*'));
    const allowWrite = profileText.slice(profileText.indexOf('(allow file-write*'), profileText.indexOf('(deny network*)'));
    const denyWrite = profileText.slice(profileText.lastIndexOf('(deny file-write*'));

    for (const p of [uploadsFiles, uploadsImages, attachmentsDir, customSkillDir, workerSkillDir, project]) {
      const np = normDarwin(p);
      assert.ok(allowRead.includes(`(subpath "${np}")`), `Seatbelt allow file-read* must include ${np}`);
      assert.ok(!allowWrite.includes(np), `Seatbelt allow file-write* must NOT include ${np}`);
      assert.ok(denyWrite.includes(`(subpath "${np}")`), `Seatbelt deny file-write* must include ${np}`);
    }

    rootExec.setExecutionLease!(null);
    await rootExec.executeCall(createToolBatch('assistant'), { callId: '2', tool: 'read', args: { path: project } });
    assert.ok(!capturedPolicies.at(-1)?.fileReadRoots?.includes(project));
    assert.ok(!capturedPolicies.at(-1)?.roBinds?.includes(project));

    rootExec.setExecutionLease!({ turnId: 'selection' }, [], project);
    await rootExec.executeCall(createToolBatch('assistant'), { callId: '3', tool: 'read', args: { path: 'file' } });
    assert.deepEqual(capturedPolicies.at(-1)?.rwBinds, [path.join(worktreeRoot, 'deliverables')]);
    rootExec.setExecutionLease!(null);
    await rootExec.executeCall(createToolBatch('assistant'), { callId: '4', tool: 'read', args: { path: 'file' } });
    assert.ok(!capturedPolicies.at(-1)?.rwBinds?.length);
    assert.deepEqual(callRoots.slice(-2), [[project, project, project], [worktreeRoot, worktreeRoot, worktreeRoot]]);

    // 2. Worker actor: excludes hidden custom skill, keeps uploads/attachments/issue
    const workerRoots = resolveActorReadOnlyRoots({
      dbPath,
      actorKind: 'worker',
      actorWorkDir: worktreeRoot,
      env,
    });
    assert.ok(workerRoots.includes(uploadsFiles));
    assert.ok(workerRoots.includes(uploadsImages));
    assert.ok(workerRoots.includes(attachmentsDir));
    assert.ok(workerRoots.includes(workerSkillDir));
    assert.ok(!workerRoots.includes(customSkillDir), 'worker roBinds must NOT include non-worker custom skill');
  });

  it('executeDelegateMode forwards minimal roBinds to delegateExec.runDelegate in both workspace_write and read_only modes', async (t) => {
    const tmp = makeRealTmpDir('leaf-r52-delegate-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const dbPath = writeFile(path.join(tmp, 'data', 'state.db'), '');
    const customSkillDir = path.join(tmp, 'skills', 'my-custom');
    const issueSkillDir = path.join(tmp, 'skills', 'issue');
    writeFile(path.join(customSkillDir, 'SKILL.md'), '---\nname: my-custom\ndescription: custom\n---\n');
    writeFile(path.join(issueSkillDir, 'SKILL.md'), '---\nname: issue\ndescription: issue\n---\n');
    const worktreeRoot = path.join(tmp, 'wt');
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const env: NodeJS.ProcessEnv = { LEAF_SKILLS_DIR: path.join(tmp, 'skills') };

    const project = path.join(tmp, 'code', 'app');
    fs.mkdirSync(project, { recursive: true });
    const capturedReqs: DelegateExecutionRequest[] = [];
    const delegateExec: DelegateExecutor = {
      async runDelegate(req): Promise<DelegateExecutionResult> {
        capturedReqs.push(req);
        return { exitCode: 0, text: 'done', stderr: '', events: [], durationMs: 1 };
      },
    };

    for (const [actorKind, writeScope] of [
      ['root', ['.']],
      ['worker', []],
    ] as const) {
      const params = makeMinimalDelegateParams({ tmp, dbPath, worktreeRoot, actorKind, env });
      const request = discoveryItem(project);
      request.payload.images = [{ url: '/api/images/' + 'b'.repeat(64), localPath: '/ignored' }];
      params.peekedInbox = actorKind === 'root' ? [request] : [makeInbox({
        seq: 2, senderId: 'agent1', targetActorId: 'w1', kind: 'delegate',
        payload: { goal: 'inspect ![shot](/api/images/' + 'c'.repeat(64) + ')' },
      })];
      await executeDelegateMode({
        params,
        rawCli: 'claude',
        engine: 'claude',
        sandboxMode: writeScope.length === 0 ? 'read_only' : 'workspace_write',
        wtInfo: { worktreeRoot, delegateCwd: worktreeRoot, writeScope: [...writeScope] },
        env,
        localRuntime: null,
        delegateExec,
        prompt: 'hello',
        timeoutMs: 5_000,
        watchdog: NOOP_WATCHDOG,
        stepInterrupt: createStepBoundaryInterruptController({ onInterrupt() {} }),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
      });
    }

    assert.equal(capturedReqs.length, 2);
    const [rootReq, workerRoReq] = capturedReqs;
    assert.deepEqual(rootReq.imageUrls, ['/api/images/' + 'b'.repeat(64)]);
    assert.deepEqual(workerRoReq.imageUrls, ['/api/images/' + 'c'.repeat(64)]);
    assert.equal(workerRoReq.runtimeEnv?.LEAF_UPLOADS_DIR, path.join(tmp, 'data', 'uploads'));

    assert.ok(rootReq.sandboxPolicy?.roBinds?.includes(project));
    assert.ok(!workerRoReq.sandboxPolicy?.roBinds?.includes(project));
    assert.ok(rootReq.sandboxPolicy?.roBinds?.includes(path.join(tmp, 'data', 'uploads', 'files')));
    assert.ok(rootReq.sandboxPolicy?.roBinds?.includes(path.join(tmp, 'data', 'uploads', 'images')));
    assert.ok(rootReq.sandboxPolicy?.roBinds?.includes(path.join(tmp, 'data', 'attachments')));
    assert.ok(rootReq.sandboxPolicy?.roBinds?.includes(customSkillDir));
    assert.ok(rootReq.sandboxPolicy?.roBinds?.includes(issueSkillDir));
    assert.deepEqual(rootReq.sandboxPolicy?.rwBinds, [path.join(worktreeRoot, 'deliverables')]);
    assert.equal(rootReq.runtimeEnv?.LEAF_DELIVERABLES_DIR, path.join(worktreeRoot, 'deliverables'));

    assert.equal(workerRoReq.sandboxMode, 'read_only');
    assert.equal(workerRoReq.sandboxPolicy?.rwBinds, undefined, 'read_only delegate must NEVER set rwBinds');
    assert.ok(workerRoReq.sandboxPolicy?.roBinds?.includes(path.join(tmp, 'data', 'uploads', 'files')));
    assert.ok(workerRoReq.sandboxPolicy?.roBinds?.includes(path.join(tmp, 'data', 'uploads', 'images')));
    assert.ok(workerRoReq.sandboxPolicy?.roBinds?.includes(path.join(tmp, 'data', 'attachments')));
    assert.ok(workerRoReq.sandboxPolicy?.roBinds?.includes(issueSkillDir));
    assert.ok(!workerRoReq.sandboxPolicy?.roBinds?.includes(customSkillDir), 'worker delegate must NOT include hidden custom skill');
  });

  it('runDirectHarnessDelegateAttempt forwards minimal additionalReadOnlyDirs to driver.open without additionalWritableDirs', async (t) => {
    const tmp = makeRealTmpDir('leaf-r52-direct-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const dbPath = writeFile(path.join(tmp, 'data', 'state.db'), '');
    const customSkillDir = path.join(tmp, 'skills', 'my-custom');
    writeFile(path.join(customSkillDir, 'SKILL.md'), '---\nname: my-custom\ndescription: custom\n---\n');
    const worktreeRoot = path.join(tmp, 'wt');
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const env: NodeJS.ProcessEnv = { LEAF_SKILLS_DIR: path.join(tmp, 'skills') };

    const receivedImages: string[] = [];
    const capturedOpenOpts: HarnessOpenOptions[] = [];
    const fakeDriver: HarnessDriver = {
      id: 'oar-claude',
      transport: 'stdio',
      continuationKey: 'claude',
      probe: async () => ({ driverId: 'oar-claude', transport: 'stdio', available: true, bin: 'claude' }),
      capabilities: () => ({
        transport: 'stdio',
        supportsResume: false,
        supportsFork: false,
        supportsSteer: 'none',
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        supportsLiveModelSwitch: false,
        supportsLiveEffortSwitch: false,
        supportsLivePermissionSwitch: false,
        supportsNativeSandbox: true,
        supportsPersistentSession: false,
        supportsPostEndEarlyCutoff: false,
        attribution: 'attributed',
        queue: { durable: false },
        refusedOptions: {},
        resumeSemantics: { systemPrompt: 'immediate', model: 'immediate', cwdEnforced: true },
      }),
      async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
        capturedOpenOpts.push(openOpts);
        const observers = new Set<(rec: unknown) => void>();
        return {
          driverId: 'oar-claude',
          rootSessionId: 's1',
          externalSessionId: null,
          capabilities: fakeDriver.capabilities(await fakeDriver.probe()),
          setInteractionHandler() {},
          records: () => [],
          subscribeRaw(obs) {
            observers.add(obs as (rec: unknown) => void);
            return () => observers.delete(obs as (rec: unknown) => void);
          },
          async prompt(input) {
            for (const artifact of input.artifacts ?? []) if (artifact.path) receivedImages.push(artifact.path);
            for (const obs of observers) {
              obs({
                seq: 1,
                sessionId: 's1',
                agentPath: [],
                receivedAt: Date.now(),
                kind: 'frame',
                frameType: 'result',
                native: {},
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'ok' }],
              });
            }
            return { ok: true, requestId: input.inputId };
          },
          async queue(q) { return { ok: false, code: 'unsupported', message: 'no', requestId: q.inputId }; },
          async abort() { return { ok: true, requestId: 'a1' }; },
          async dispose() {},
        };
      },
    };
    const registry = new HarnessDriverRegistry(fakeDriver.id);
    registry.register(fakeDriver, { aliases: ['claude'] });

    const params = makeMinimalDelegateParams({ tmp, dbPath, worktreeRoot, actorKind: 'root', env });
    const project = path.join(tmp, 'code', 'app');
    fs.mkdirSync(project, { recursive: true });
    const request = discoveryItem(project);
    const hash = 'c'.repeat(64);
    request.payload.images = ['/api/images/' + hash];
    params.peekedInbox = [request];
    const file = path.join(tmp, 'data', 'uploads', 'images', hash + '.png');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, SAMPLE_PNG);
    await runDirectHarnessDelegateAttempt({
      params,
      rawCli: 'claude',
      effectiveSandboxMode: 'read_only',
      wtInfo: { worktreeRoot, delegateCwd: worktreeRoot, writeScope: [] },
      env,
      runtimeEnv: buildDelegateRuntimeEnv(params, worktreeRoot, env),
      localRuntime: null,
      hasRootToken: false,
      rootTokenExpiresAtMs: null,
      resumeSid: null,
      attemptPrompt: 'hello',
      attemptStartedAt: Date.now(),
      watchdog: NOOP_WATCHDOG,
      stepInterrupt: createStepBoundaryInterruptController({ onInterrupt() {} }),
      watchdogTimedOutReason: () => null,
      registry,
      resolveSecurity: () => ({ sandboxMode: 'read_only', permissionMode: 'auto' }),
      onDelegateEvent() {},
    });

    assert.deepEqual(receivedImages, [file]);
    assert.equal(capturedOpenOpts.length, 1);
    const openOpts = capturedOpenOpts[0]!;
    assert.ok(openOpts.additionalReadOnlyDirs?.includes(path.join(tmp, 'data', 'uploads', 'files')));
    assert.ok(openOpts.additionalReadOnlyDirs?.includes(path.join(tmp, 'data', 'uploads', 'images')));
    assert.ok(openOpts.additionalReadOnlyDirs?.includes(path.join(tmp, 'data', 'attachments')));
    assert.ok(openOpts.additionalReadOnlyDirs?.includes(customSkillDir));
    assert.ok(openOpts.additionalReadOnlyDirs?.includes(project));
    assert.equal(openOpts.additionalWritableDirs, undefined);
  });
});

describe('Runner direct isolation strips host KIMI/PI/OPENCODE home vars and injects isolated paths', () => {
  it('1. Runner isolates other provider config dirs for both single-user and seeded agy', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-r56-runner-home-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const worktree = path.join(tmp, 'wt');
    const homesRoot = path.join(tmp, 'delegate-homes');
    const seedHome = path.join(tmp, 'seed-home');
    const mockAgy = path.join(tmp, 'mock-agy-r56.mjs');
    const callLog = path.join(tmp, 'calls.jsonl');

    await fsp.mkdir(worktree, { recursive: true });
    await fsp.mkdir(path.join(seedHome, '.kimi-code'), { recursive: true });
    await fsp.mkdir(path.join(seedHome, '.pi', 'agent'), { recursive: true });
    await fsp.mkdir(path.join(seedHome, '.config', 'opencode'), { recursive: true });

    await fsp.writeFile(
      mockAgy,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
if (!process.stdin.isTTY) {
  const rl = readline.createInterface({ input: process.stdin });
  for await (const _line of rl) { rl.close(); break; }
}
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({
  home: process.env.HOME,
  profile: process.env.GEMINI_HOME,
  kimiCodeHome: process.env.KIMI_CODE_HOME,
  piCodingAgentDir: process.env.PI_CODING_AGENT_DIR,
  oarPiAgentDir: process.env.OAR_PI_AGENT_DIR,
  opencodeConfigDir: process.env.OPENCODE_CONFIG_DIR,
}) + "\\n");
console.log(JSON.stringify({ event: "init", conversation_id: "sid-r56-runner" }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-r56-runner", status: "SUCCESS", response: "ok" } }));
`,
      { mode: 0o755 },
    );

    const prevKeys = [
      'LEAF_DELEGATE_AGY_BIN',
      'LEAF_AGY_BIN',
      'LEAF_HARNESS_DRIVER',
      'LEAF_DELEGATE_HOMES_DIR',
      'LEAF_DELEGATE_AGY_SEED_HOME',
      'LEAF_DELEGATE_EPHEMERAL_HOME',
      'LEAF_DELEGATE_AGY_ACCOUNTS_JSON',
      'KIMI_CODE_HOME',
      'PI_CODING_AGENT_DIR',
      'OAR_PI_AGENT_DIR',
      'OPENCODE_CONFIG_DIR',
    ] as const;
    const saved = Object.fromEntries(prevKeys.map((k) => [k, process.env[k]]));

    process.env.LEAF_DELEGATE_AGY_BIN = mockAgy;
    process.env.LEAF_AGY_BIN = mockAgy;
    process.env.LEAF_HARNESS_DRIVER = 'agy-stream-json';
    process.env.LEAF_DELEGATE_HOMES_DIR = homesRoot;
    delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    delete process.env.LEAF_DELEGATE_EPHEMERAL_HOME;
    delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    process.env.KIMI_CODE_HOME = '/host/leaked-kimi';
    process.env.PI_CODING_AGENT_DIR = '/host/leaked-pi';
    process.env.OAR_PI_AGENT_DIR = '/host/leaked-oar-pi';
    process.env.OPENCODE_CONFIG_DIR = '/host/leaked-opencode';

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
    await kernel.start();
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
      });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I4349', num: 4349, title: 'R56 runner home env isolation', status: 'doing', assigneeId: 'root' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-r56-a',
          kind: 'worker',
          name: 'del-r56-a',
          parentId: 'root',
          issueId: 'I4349',
          model: 'delegate:agy',
          workDir: worktree,
          status: 'idle',
        },
      });

      // Turn 1: unseeded (single-user desktop mode) uses local agy home
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-r56-a', senderId: 'root', kind: 'delegate', refId: 'I4349', payload: { goal: 't1-unseeded' } },
      });
      const t1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-r56-a',
        sessionId: 'sess-r56-1',
        requireSandboxedDelegate: false,
      });
      assert.equal(t1.status, 'completed', t1.reason);

      // Turn 2: seeded (isolated mode) strips host vars and rewrites under isolated HOME
      process.env.LEAF_DELEGATE_AGY_SEED_HOME = seedHome;
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-r56-a', senderId: 'root', kind: 'delegate', refId: 'I4349', payload: { goal: 't2-seeded' } },
      });
      const t2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-r56-a',
        sessionId: 'sess-r56-2',
        requireSandboxedDelegate: false,
      });
      assert.equal(t2.status, 'completed', t2.reason);

      const calls = (await fsp.readFile(callLog, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, string | undefined>);
      assert.equal(calls.length, 2);

      assert.equal(calls[0]!.home, process.env.HOME);
      const localHome = path.dirname(calls[0]!.profile!);
      assert.ok(localHome.startsWith(path.join(fs.realpathSync(tmp), 'agy-homes') + path.sep));
      assert.equal(calls[0]!.kimiCodeHome, '/host/leaked-kimi');
      assert.equal(calls[0]!.piCodingAgentDir, '/host/leaked-pi');
      assert.equal(calls[0]!.oarPiAgentDir, '/host/leaked-oar-pi');
      assert.equal(calls[0]!.opencodeConfigDir, '/host/leaked-opencode');

      // Seeded turn isolates all provider-specific home dirs and strips OAR_PI_AGENT_DIR
      const isoHome = calls[1]!.home!;
      const realHomesRoot = fs.realpathSync(homesRoot);
      assert.ok(isoHome.startsWith(realHomesRoot), `expected isolated home under ${realHomesRoot}, got ${isoHome}`);
      assert.equal(calls[1]!.kimiCodeHome, path.join(isoHome, '.kimi-code'));
      assert.equal(calls[1]!.piCodingAgentDir, path.join(isoHome, '.pi', 'agent'));
      assert.equal(calls[1]!.oarPiAgentDir, undefined, 'host OAR_PI_AGENT_DIR must be stripped under homeIsolation');
      assert.equal(calls[1]!.opencodeConfigDir, path.join(isoHome, '.config', 'opencode'));
    } finally {
      for (const k of prevKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      await kc.close();
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('2. prepareAgyChildEnv rewrites KIMI_CODE_HOME, PI_CODING_AGENT_DIR, OPENCODE_CONFIG_DIR and strips OAR_PI_AGENT_DIR when seedHomeDir is configured', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-r56-child-env-'));
    try {
      const seedHome = path.join(tmp, 'seed-home');
      const dbPath = path.join(tmp, 'state.db');
      await fsp.mkdir(seedHome, { recursive: true });

      const prepared = await prepareAgyChildEnv({
        actor: {
          id: 'worker-r56-native',
          kind: 'worker',
          name: 'worker-r56-native',
          parentId: 'root',
          model: 'kimi/k2',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        client: { socketPath: path.join(tmp, 'kernel.sock') } as never,
        store: { dbPath } as never,
        cwd: tmp,
        turnId: 'turn-r56',
        engine: 'kimi',
        baseEnv: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: '/host/home',
          KIMI_CODE_HOME: '/host/kimi',
          PI_CODING_AGENT_DIR: '/host/pi',
          OAR_PI_AGENT_DIR: '/host/oar-pi',
          OPENCODE_CONFIG_DIR: '/host/opencode',
        },
        runtime: {
          id: 'kimi-slot-1',
          seedHomeDir: seedHome,
        },
      });
      try {
        assert.ok(prepared.homeDir, 'expected isolated homeDir');
        assert.equal(prepared.env.HOME, prepared.homeDir);
        assert.equal(prepared.env.KIMI_CODE_HOME, path.join(prepared.homeDir, '.kimi-code'));
        assert.equal(prepared.env.PI_CODING_AGENT_DIR, path.join(prepared.homeDir, '.pi', 'agent'));
        assert.equal(prepared.env.OAR_PI_AGENT_DIR, undefined);
        assert.equal(prepared.env.OPENCODE_CONFIG_DIR, path.join(prepared.homeDir, '.config', 'opencode'));
      } finally {
        await prepared.cleanup();
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('pins tool and delegate uploads env to the exact sandbox mounts even without DB access', () => {
    const tmp = makeTmpDir('leaf-upload-env-');
    try {
      const dbPath = path.join(tmp, 'state.db');
      const env = { LEAF_UPLOADS_DIR: path.join(tmp, 'custom uploads') };
      const actor = makeActor({ id: 'worker', kind: 'worker' });
      const socketPath = path.join(tmp, 'kernel.sock');
      const tracesDir = path.join(tmp, 'traces');
      const tool = buildToolRuntimeEnv({ dbPath, tracesDir, socketPath, actorId: actor.id, worktreeRoot: tmp, env });
      const delegate = buildDelegateRuntimeEnv({
        actor, client: { socketPath } as never, store: { dbPath } as never, turnId: 'upload-turn', tracesDir,
      }, tmp, env);
      const roots = resolveActorReadOnlyRoots({ dbPath, actorKind: 'worker', actorWorkDir: tmp, env });
      for (const child of [tool, delegate]) {
        assert.equal(child.LEAF_UPLOADS_DIR, path.join(fs.realpathSync(tmp), 'custom uploads'));
        assert.ok(roots.includes(child.LEAF_ATTACHMENTS_DIR!));
        for (const sub of ['images', 'files']) assert.ok(roots.includes(path.join(child.LEAF_UPLOADS_DIR!, sub)));
        assert.ok(!roots.includes(child.LEAF_UPLOADS_DIR!));
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('buildToolRuntimeEnv and buildDelegateRuntimeEnv preserve Windows Path and mixed Path/PATH without breaking POSIX', () => {
    const tmp = makeTmpDir('leaf-i4640-runner-');
    try {
      const winPath = 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\';
      const toolFromPathOnly = buildToolRuntimeEnv({
        dbPath: path.join(tmp, 'state.db'),
        tracesDir: path.join(tmp, 'traces'),
        socketPath: '\\\\.\\pipe\\leaf-kernel-test',
        actorId: 'root',
        worktreeRoot: tmp,
        env: { Path: winPath, USERPROFILE: 'C:\\Users\\leaf' },
        platform: 'win32',
      });
      assert.equal(toolFromPathOnly.PATH, winPath);
      assert.equal('Path' in toolFromPathOnly, false);

      const toolFromMixed = buildToolRuntimeEnv({
        dbPath: path.join(tmp, 'state.db'),
        tracesDir: path.join(tmp, 'traces'),
        socketPath: '\\\\.\\pipe\\leaf-kernel-test',
        actorId: 'root',
        worktreeRoot: tmp,
        env: { PATH: 'C:\\Users\\leaf\\bin', Path: winPath },
        platform: 'win32',
      });
      assert.deepEqual(
        toolFromMixed.PATH?.split(';'),
        ['C:\\Users\\leaf\\bin', 'C:\\WINDOWS\\system32', 'C:\\WINDOWS', 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\'],
      );

      // POSIX ignores `Path`
      const toolPosix = buildToolRuntimeEnv({
        dbPath: path.join(tmp, 'state.db'),
        tracesDir: path.join(tmp, 'traces'),
        socketPath: path.join(tmp, 'kernel.sock'),
        actorId: 'root',
        worktreeRoot: tmp,
        env: { Path: '/ignored-on-posix', PATH: '/usr/bin:/bin' },
        platform: 'linux',
      });
      assert.equal(toolPosix.PATH, '/usr/bin:/bin');

      // buildDelegateRuntimeEnv preserves Windows Path and normalizes runtimeEnv Path twins
      const delegateEnv = buildDelegateRuntimeEnv(
        {
          actor: makeActor({ id: 'worker-win', kind: 'worker' }),
          client: { socketPath: '\\\\.\\pipe\\leaf-kernel-test' } as never,
          store: { dbPath: path.join(tmp, 'state.db') } as never,
          tracesDir: path.join(tmp, 'traces'),
          turnId: 'turn-win-1',
          runtimeEnv: { Path: `C:\\Tools;${winPath}` },
        },
        tmp,
        { Path: winPath },
        'win32',
      );
      assert.equal('Path' in delegateEnv, false);
      assert.equal(delegateEnv.PATH, `C:\\Tools;${winPath}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  BlobIntegrityError,
  CasHttpBlobSyncAdapter,
  ControlPlaneWssServer,
  DesktopBuildGuardrailError,
  LeafNodeClient,
  LocalCasBlobStore,
  RuntimeDriverRegistry,
  assertSafeTarArchiveSync,
  classifyWorkspaceSymlink,
  computeSha256,
  createDefaultRuntimeDriverRegistry,
  hydrateGitSyncWorkspace,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  validateFrame,
  type NodeCapabilitiesConfig,
  type RegisteredNodeState,
  type RemoteBlobSyncAdapter,
  type RuntimeCommandProbe,
  type RuntimeDriver,
  type TurnAssignFrame,
  type WorkspaceSymlinkInfo,
  type WorkspaceTruncation,
} from '../../node/src/index.ts';
import { GatewayNodeTurnDispatcher } from '../../node/src/index.ts';
import { openKernelDb } from '../../kernel/src/index.ts';
import { startNodeDaemon } from '../src/node-daemon.ts';
import { createDynamicRuntimesTracker, initNodeTransportAdapter } from '../src/node-daemon-runtime.ts';
import { RemoteCasTurnTransportAdapter } from '../src/node-transport-adapters.ts';
import {
  DEFAULT_REMOTE_TURN_TIMEOUT_MS,
  MAX_DELTA_BUFFER_BYTES,
  MAX_REMOTE_TURN_TIMEOUT_MS,
  createDefaultRemoteCasTurnExecutor,
} from '../src/remote-cas-turn-executor.ts';
import {
  REMOTE_TURN_OWNER_FILENAME,
  RemoteCasWorkspaceManager,
  computeRemoteWorkspaceKey,
} from '../src/remote-cas-workspace-manager.ts';
import { createDeferred, waitForCondition } from './helpers/async.ts';
import { makeFakeDriver } from './helpers/stubs.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

function makeDiscoveryDriver(
  id: string,
  installed: boolean,
  sandboxModes = ['read_only', 'workspace_write', 'full_access'] as const,
): RuntimeDriver {
  return {
    id,
    label: id,
    kind: 'cli',
    sandboxModes: [...sandboxModes],
    discover: async () => (installed ? [{ runtimeId: id, label: id, kind: 'cli' }] : []),
    inspect: async () => ({
      runtimeId: id,
      label: id,
      kind: 'cli',
      state: installed ? 'verified' : 'not_found',
      checkedAt: Date.now(),
      inference: installed ? 'succeeded' : 'untested',
    }),
    execute: async function* () {
      yield { type: 'completed', text: 'ok', runtimeId: id, latencyMs: 1, timestamp: Date.now() };
    },
  };
}

function makeMinimalCapabilitiesConfig(overrides: Partial<NodeCapabilitiesConfig> = {}): NodeCapabilitiesConfig {
  return {
    schemaVersion: 1,
    manifestRev: 1,
    updatedAt: Date.now(),
    tiers: {
      tier1Safe: true,
      tier2LocalCredentials: false,
      tier3PrimaryBrowser: false,
      tier4DesktopControl: false,
    },
    enabledCapabilities: ['gpu-metal'],
    maxConcurrency: 1,
    summary: {
      codingClis: [], localModels: [], desktopCapabilities: [],
    },
    ...overrides,
  };
}

function makeTurn(overrides: Partial<TurnAssignFrame> = {}): TurnAssignFrame {
  return {
    type: 'turn.assign',
    turnId: 'turn-sec-1',
    leaseEpoch: 1,
    agentType: 'codex',
    actionScope: 'actor_turn: kind=worker actor=w1',
    ts: Date.now(),
    ...overrides,
  };
}

function buildSyntheticTarEntry(entryName: string, content: Buffer, opts: { mode?: number; typeflag?: string; linkname?: string } = {}): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(entryName, 0, Math.min(100, Buffer.byteLength(entryName)), 'utf8');
  header.write((opts.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(content.byteLength.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = (opts.typeflag ?? '0').charCodeAt(0);
  if (opts.linkname) {
    header.write(opts.linkname, 157, Math.min(100, Buffer.byteLength(opts.linkname)), 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += header[i]!;
  header.write(chksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

  const padLen = content.byteLength % 512 === 0 ? 0 : 512 - (content.byteLength % 512);
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0)]);
}

function finalizeTar(chunks: Buffer[]): Buffer {
  return Buffer.concat([...chunks, Buffer.alloc(1024, 0)]);
}

describe('Remote CAS artifacts, truncation, runtimes tracker, blob GC, completion recovery, and security contracts', () => {
  const tmp = createTempDirTracker('leaf-remote-cas-sec-');
  afterEach(() => tmp.cleanup());

  // ── Non-Git/subdir workspace truncation & symlink classification ──

  it('distinguishes safe in-workspace relative symlinks from dangerous escaping/absolute/looping symlinks', () => {
    const dir = tmp.makeDir('leaf-r54-sym-');
    const root = path.join(dir, 'workspace');
    const outside = path.join(dir, 'outside.txt');
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'cli.js'), 'console.log("ok");\n');
    fs.writeFileSync(outside, 'secret');
    const canonicalRoot = fs.realpathSync(root);

    const safeNested = path.join(root, 'bin', 'cli');
    fs.symlinkSync('../dist/cli.js', safeNested);
    const safeDangling = path.join(root, 'pending-link');
    fs.symlinkSync('./dist/future.js', safeDangling);

    const nestedInfo = classifyWorkspaceSymlink(safeNested, 'bin/cli', canonicalRoot);
    assert.equal(nestedInfo.safe, true);
    assert.equal(nestedInfo.kind, 'in_workspace_relative');
    assert.equal(nestedInfo.target, '../dist/cli.js');

    const danglingInfo = classifyWorkspaceSymlink(safeDangling, 'pending-link', canonicalRoot);
    assert.equal(danglingInfo.safe, true);
    assert.equal(danglingInfo.kind, 'in_workspace_relative');

    const escaping = path.join(root, 'escape-link');
    fs.symlinkSync('../outside.txt', escaping);
    const escapingInfo = classifyWorkspaceSymlink(escaping, 'escape-link', canonicalRoot);
    assert.equal(escapingInfo.safe, false);
    assert.equal(escapingInfo.kind, 'unsafe_escaping');

    const absLink = path.join(root, 'abs-link');
    fs.symlinkSync(outside, absLink);
    const absInfo = classifyWorkspaceSymlink(absLink, 'abs-link', canonicalRoot);
    assert.equal(absInfo.safe, false);
    assert.equal(absInfo.kind, 'unsafe_absolute');

    const backslashLink = path.join(root, 'bs-link');
    fs.symlinkSync('..\\outside.txt', backslashLink);
    const bsInfo = classifyWorkspaceSymlink(backslashLink, 'bs-link', canonicalRoot);
    assert.equal(bsInfo.safe, false);
    assert.equal(bsInfo.kind, 'unsafe_backslash');

    const loopA = path.join(root, 'loop-a');
    const loopB = path.join(root, 'loop-b');
    fs.symlinkSync('loop-b', loopA);
    fs.symlinkSync('loop-a', loopB);
    const loopInfo = classifyWorkspaceSymlink(loopA, 'loop-a', canonicalRoot);
    assert.equal(loopInfo.safe, false);
    assert.equal(loopInfo.kind, 'unsafe_loop');
  });

  it('snapshotWorkspace & uploadWorkspaceChanges allow safe relative symlinks, classify unsafe ones, and give clear recoverable errors', async (t) => {
    const dir = tmp.makeDir('leaf-r54-art-');
    const root = path.join(dir, 'workspace');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'cli.js'), 'v1');
    const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });

    const before = snapshotWorkspace(root);

    fs.symlinkSync('../src/cli.js', path.join(root, 'bin', 'cli'));
    fs.writeFileSync(path.join(root, 'src', 'cli.js'), 'v2');

    const seen: WorkspaceSymlinkInfo[] = [];
    const artifacts = await uploadWorkspaceChanges(root, before, store, t.signal, true, {
      rejectUnsafeSymlinks: true,
      onSymlink: (info) => seen.push(info),
    });
    assert.deepEqual(artifacts.map((a) => [a.path, a.action]), [['src/cli.js', 'modified']]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.path, 'bin/cli');
    assert.equal(seen[0]!.safe, true);
    assert.equal(seen[0]!.kind, 'in_workspace_relative');

    fs.symlinkSync('../../etc/passwd', path.join(root, 'evil'));
    await assert.rejects(
      uploadWorkspaceChanges(root, before, store, t.signal, true, { rejectUnsafeSymlinks: true }),
      /remote_cas_unsafe_artifact:evil:unsafe_escaping/,
    );
    fs.unlinkSync(path.join(root, 'evil'));

    const outside = path.join(dir, 'outside-hardlink');
    fs.writeFileSync(outside, 'linked');
    fs.linkSync(outside, path.join(root, 'dup.txt'));
    await assert.rejects(
      uploadWorkspaceChanges(root, before, store, t.signal, true),
      /remote_cas_unsafe_artifact:dup\.txt:hardlink/,
    );
  });

  it('injects explicit <workspace-truncation> warning to model and persists workspaceTruncation in outputDoc', async (t) => {
    const dir = tmp.makeDir('leaf-r54-exec-trunc-');
    const dataDir = path.join(dir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    const seenPrompts: string[] = [];
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        seenPrompts.push(req.prompt);
        yield { type: 'completed', text: 'done', runtimeId: 'codex', latencyMs: 5, timestamp: Date.now() };
      }),
    ]);

    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'mac-r54-1',
      dataDir,
      runtimeDrivers: registry,
      capabilitiesConfigPath: false,
      env: {},
    });

    const truncation: WorkspaceTruncation = {
      truncated: true,
      omittedFiles: 45,
      reason: 'file_limit',
      includedFiles: 256,
      includedBytes: 12345,
    };

    const manifestA = blobStore.putSync(Buffer.from(JSON.stringify({
      prompt: 'Inspect subdir project',
      systemPrompt: 'System instructions',
      files: [{ path: 'README.md', content: 'hello' }],
      workspaceTruncation: truncation,
    }), 'utf8')).sha256;

    const resA = await executor(
      makeTurn({
        turnId: 'turn-trunc-a',
        actorId: 'w-trunc-a',
        sandboxMode: 'workspace_write',
        blobRefs: [manifestA],
        inputManifestSha256: manifestA,
        actionScope: 'test',
      }),
      { actorId: 'w-trunc-a', hydratedBlobPaths: new Map([[manifestA, blobStore.getLocalPath(manifestA)!]]) },
      t.signal,
      blobStore,
      { deferUpload: true },
    );
    assert.equal(resA.outcome, 'ok');
    assert.match(seenPrompts[0]!, /<workspace-truncation>/);
    assert.match(seenPrompts[0]!, /includedFiles=256/);
    assert.match(seenPrompts[0]!, /omittedFiles=45/);
    assert.match(seenPrompts[0]!, /reason=file_limit/);
    assert.ok(seenPrompts[0]!.endsWith('Inspect subdir project'));
    const outA = JSON.parse(blobStore.getSync(resA.outputSha256!)!.data.toString('utf8'));
    assert.deepEqual(outA.workspaceTruncation, truncation);

    const manifestB = blobStore.putSync(Buffer.from(JSON.stringify({
      prompt: 'Inspect via frame fallback',
      files: [{ path: 'README.md', content: 'hello' }],
    }), 'utf8')).sha256;

    const resB = await executor(
      makeTurn({
        turnId: 'turn-trunc-b',
        actorId: 'w-trunc-b',
        sandboxMode: 'workspace_write',
        blobRefs: [manifestB],
        inputManifestSha256: manifestB,
        workspaceTruncation: truncation,
        actionScope: 'test',
      }),
      { actorId: 'w-trunc-b', hydratedBlobPaths: new Map([[manifestB, blobStore.getLocalPath(manifestB)!]]) },
      t.signal,
      blobStore,
      { deferUpload: true },
    );
    assert.equal(resB.outcome, 'ok');
    assert.match(seenPrompts[1]!, /<workspace-truncation>[\s\S]*omittedFiles=45[\s\S]*<\/workspace-truncation>/);
    const outB = JSON.parse(blobStore.getSync(resB.outputSha256!)!.data.toString('utf8'));
    assert.deepEqual(outB.workspaceTruncation, truncation);

    const manifestC = blobStore.putSync(Buffer.from(JSON.stringify({
      prompt: 'Normal full workspace',
      files: [{ path: 'README.md', content: 'hello' }],
      workspaceTruncation: { truncated: false, omittedFiles: 0, includedFiles: 1, includedBytes: 5 },
    }), 'utf8')).sha256;

    const resC = await executor(
      makeTurn({
        turnId: 'turn-trunc-c',
        actorId: 'w-trunc-c',
        sandboxMode: 'workspace_write',
        blobRefs: [manifestC],
        inputManifestSha256: manifestC,
        actionScope: 'test',
      }),
      { actorId: 'w-trunc-c', hydratedBlobPaths: new Map([[manifestC, blobStore.getLocalPath(manifestC)!]]) },
      t.signal,
      blobStore,
      { deferUpload: true },
    );
    assert.equal(resC.outcome, 'ok');
    assert.doesNotMatch(seenPrompts[2]!, /<workspace-truncation>/);
    const outC = JSON.parse(blobStore.getSync(resC.outputSha256!)!.data.toString('utf8'));
    assert.equal(outC.workspaceTruncation, undefined);
  });

  it('prunes unrecorded files only for a complete snapshot and leaves caches and links alone', async t => {
    const dataDir = tmp.makeDir('leaf-retry-baseline-');
    const cas = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const workspaceManager = new RemoteCasWorkspaceManager(dataDir);
    const actorId = 'retry-worker';
    const workspace = workspaceManager.acquireWorkspace(actorId, undefined, Date.now());
    const root = workspace.workspaceDir;
    const stale = path.join(root, 'src', 'stale');
    const cache = path.join(root, 'build', 'cache');
    const outside = path.join(dataDir, 'outside');
    for (const file of [stale, cache, path.join(outside, 'keep')]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'keep');
    }
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    workspace.release();
    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'peer', dataDir, workspaceManager, capabilitiesConfigPath: false, env: {},
      runtimeDrivers: new RuntimeDriverRegistry([makeDiscoveryDriver('codex', true)]),
    });
    const dispatch = async (turnId: string, fields: object) => {
      const inputManifestSha256 = cas.putSync(Buffer.from(JSON.stringify({ prompt: 'inspect', ...fields }))).sha256;
      return execute(makeTurn({ actorId, turnId, inputManifestSha256 }),
        { actorId, sessionId: 'node:retry' }, t.signal, cas, { deferUpload: true });
    };
    assert.match((await dispatch('invalid', { files: [{}] })).error!, /invalid_manifest/);
    assert.match((await dispatch('bad-archive', { files: [], workspaceArchiveSha256: 'bad' })).error!, /invalid_manifest/);
    assert.match((await dispatch('bad-truncation', { files: [], workspaceTruncation: {} })).error!, /invalid_manifest/);
    assert.equal((await dispatch('absent', {})).outcome, 'ok');
    assert.equal((await dispatch('partial', { files: [], workspaceTruncation: { truncated: true } })).outcome, 'ok');
    assert.equal(fs.existsSync(stale), true);
    assert.equal((await dispatch('complete', { files: [] })).outcome, 'ok');
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.readFileSync(cache, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(root, 'link', 'keep'), 'utf8'), 'keep');
  });

  for (const sizes of [[33], [17, 17]]) {
    it(`${sizes.join('+')} MiB overflow only queues the independent report for upload`, async t => {
      const dataDir = tmp.makeDir('leaf-i4729-');
      const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
      const manifest = store.putSync(Buffer.from(JSON.stringify({
        prompt: 'Build', files: [], deliverables: { issueId: 'I4729' },
      }))).sha256;
      const usage = { inputTokens: 12000, outputTokens: 500, costUsd: 0.125 };
      const execute = createDefaultRemoteCasTurnExecutor({
        nodeId: 'peer', dataDir, capabilitiesConfigPath: false, env: {},
        runtimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
          for (const [i, size] of sizes.entries()) {
            const file = path.join(req.cwd!, `part-${i}`);
            fs.writeFileSync(file, '');
            fs.truncateSync(file, size * 1024 * 1024);
          }
          fs.writeFileSync(path.join(req.deliverablesDir!, 'report.txt'), 'passed ok');
          yield { type: 'completed', runtimeId: 'codex', text: 'done', usage, latencyMs: 17, timestamp: Date.now() };
        })]),
      });
      const result = await execute(
        makeTurn({ issueId: 'I4729', inputManifestSha256: manifest, blobRefs: [manifest] }),
        { actorId: 'w1' }, t.signal, store, { deferUpload: true },
      );
      assert.equal(result.outcome, 'error');
      assert.equal(result.telemetry?.exitAttribution, 'remote_cas_snapshot_too_large');
      assert.deepEqual(result.telemetry?.usage, usage);
      assert.ok(result.error?.includes(sizes.length === 1 ? '34603008 > 33554432' : '35651584 > 33554432'));
      const output = JSON.parse(store.getSync(result.outputSha256!)!.data.toString());
      assert.deepEqual(output.artifacts, []);
      assert.deepEqual(output.usage, usage);
      assert.equal(output.text, 'done');
      const sha256 = computeSha256(Buffer.from('passed ok'));
      assert.deepEqual(result.artifactDigests, [sha256]);
      assert.deepEqual(output.deliverables, [{ path: 'report.txt', sizeBytes: 9, sha256 }]);
      assert.equal(store.getSync(sha256)!.data.toString(), 'passed ok');
      assert.deepEqual(fs.readdirSync(path.join(dataDir, 'remote-turns')), []);
    });
  }

  it('deliverable overflow (>256 MiB) preserves valid code edits and queues fitting reports with omitted warning', async t => {
    const dataDir = tmp.makeDir('leaf-i4773-');
    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const manifest = store.putSync(Buffer.from(JSON.stringify({
      prompt: 'Verify', files: [], deliverables: { issueId: 'I4773' },
    }))).sha256;
    const usage = { inputTokens: 120000, outputTokens: 4000 };
    const oversizedBytes = 257 * 1024 * 1024;
    const chunkedBytes = 36 * 1024 * 1024 + 64;
    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'peer', dataDir, capabilitiesConfigPath: false, env: {},
      runtimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
        fs.writeFileSync(path.join(req.cwd!, 'fix.ts'), 'export const fixed = true;\n');
        const dir = req.deliverablesDir!;
        fs.writeFileSync(path.join(dir, 'release.dmg'), '');
        fs.truncateSync(path.join(dir, 'release.dmg'), chunkedBytes);
        fs.writeFileSync(path.join(dir, 'too-huge.iso'), '');
        fs.truncateSync(path.join(dir, 'too-huge.iso'), oversizedBytes);
        fs.mkdirSync(path.join(dir, 'reports'));
        fs.writeFileSync(path.join(dir, 'reports/verification.json'), '{}');
        yield { type: 'completed', runtimeId: 'codex', text: 'verified', usage, latencyMs: 17, timestamp: Date.now() };
      })]),
    });
    const result = await execute(
      makeTurn({ issueId: 'I4773', inputManifestSha256: manifest, blobRefs: [manifest] }),
      { actorId: 'w1' }, t.signal, store, { deferUpload: true },
    );
    assert.equal(result.outcome, 'ok', result.error);
    assert.equal(result.telemetry?.exitAttribution, 'completed');
    assert.deepEqual(result.telemetry?.usage, usage);
    const output = JSON.parse(store.getSync(result.outputSha256!)!.data.toString());
    assert.equal(output.text, 'verified');
    assert.deepEqual(output.usage, usage);
    // Normal code edits must NOT be wiped when an oversized deliverable is omitted.
    const fixSha = computeSha256(Buffer.from('export const fixed = true;\n'));
    assert.deepEqual(output.artifacts, [
      { path: 'fix.ts', action: 'added', sha256: fixSha, sizeBytes: 27, ...(process.platform !== 'win32' ? { executable: false } : {}) },
    ]);
    assert.deepEqual(output.omittedDeliverables, [{ path: 'too-huge.iso', sizeBytes: oversizedBytes }]);
    assert.match(String(output.deliverablesWarning), /too-huge\.iso.*269484032/);
    const reportSha = computeSha256(Buffer.from('{}'));
    const dmgEntry = output.deliverables.find((d: { path: string }) => d.path === 'release.dmg');
    assert.ok(dmgEntry);
    assert.equal(dmgEntry.sizeBytes, chunkedBytes);
    assert.equal(dmgEntry.chunks.length, 5);
    assert.ok(output.deliverables.some((d: { path: string; sha256: string }) => d.path === 'reports/verification.json' && d.sha256 === reportSha));
    // Deferred upload digests must include chunk SHAs (never the non-existent full-file blob SHA).
    assert.ok(result.artifactDigests?.includes(fixSha));
    assert.ok(result.artifactDigests?.includes(reportSha));
    for (const chunkSha of dmgEntry.chunks) {
      assert.ok(result.artifactDigests?.includes(chunkSha), `missing chunk digest ${chunkSha}`);
    }
    assert.equal(result.artifactDigests?.includes(dmgEntry.sha256), false);
    assert.equal(store.getSync(reportSha)!.data.toString(), '{}');
  });

  it('non-Git persistent workspace over 32 MiB after Turn 1 continues cleanly on Turn 2+ while preserving 64 MiB scan bound', async (t) => {
    const dir = tmp.makeDir('leaf-i4622-persist-');
    const dataDir = path.join(dir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    const tenMiB = 10 * 1024 * 1024;
    const twentyFiveMiB = 25 * 1024 * 1024;
    const inputSha = blobStore.putSync(Buffer.alloc(tenMiB, 0x41)).sha256;

    let driverCalls = 0;
    let lastCwd = '';
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        driverCalls += 1;
        lastCwd = req.cwd!;
        if (driverCalls === 1) {
          const outPath = path.join(req.cwd!, 'big-output.bin');
          fs.writeFileSync(outPath, '');
          fs.truncateSync(outPath, twentyFiveMiB);
        }
        yield {
          type: 'completed',
          text: `turn-${driverCalls}-ok`,
          runtimeId: 'codex',
          latencyMs: 5,
          timestamp: Date.now(),
        };
      }),
    ]);

    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'mac-i4622-1',
      dataDir,
      runtimeDrivers: registry,
      capabilitiesConfigPath: false,
      env: {},
    });

    // Turn 1: 10 MiB input + 25 MiB output = 35 MiB (> 32 MiB, <= 64 MiB).
    const manifest1 = blobStore.putSync(Buffer.from(JSON.stringify({
      prompt: 'Generate big-output.bin',
      files: [{ path: 'input.bin', sha256: inputSha }],
    }), 'utf8')).sha256;
    const res1 = await executor(
      makeTurn({
        turnId: 'turn-i4622-1',
        actorId: 'a1',
        issueId: 'I4622',
        sandboxMode: 'workspace_write',
        blobRefs: [manifest1, inputSha],
        inputManifestSha256: manifest1,
        actionScope: 'test',
      }),
      {
        actorId: 'a1',
        hydratedBlobPaths: new Map([
          [manifest1, blobStore.getLocalPath(manifest1)!],
          [inputSha, blobStore.getLocalPath(inputSha)!],
        ]),
      },
      t.signal,
      blobStore,
      { deferUpload: true },
    );
    assert.equal(res1.outcome, 'ok');
    assert.equal(driverCalls, 1);
    const out1 = JSON.parse(blobStore.getSync(res1.outputSha256!)!.data.toString('utf8'));
    assert.deepEqual(out1.artifacts.map((a: { path: string; action: string }) => [a.path, a.action]), [
      ['big-output.bin', 'added'],
    ]);

    // Turn 2: host workspace is now 35 MiB (> 24 MiB MAX_INPUT), so host sends truncated manifest.
    // Persistent workspace still holds 35 MiB; Turn 2 must NOT deadlock with remote_cas_snapshot_too_large.
    const manifest2 = blobStore.putSync(Buffer.from(JSON.stringify({
      prompt: 'Follow-up question only',
      files: [{ path: 'input.bin', sha256: inputSha }],
      workspaceTruncation: {
        truncated: true,
        omittedFiles: 1,
        reason: 'byte_limit',
        includedFiles: 1,
        includedBytes: tenMiB,
      },
    }), 'utf8')).sha256;
    const res2 = await executor(
      makeTurn({
        turnId: 'turn-i4622-2',
        actorId: 'a1',
        issueId: 'I4622',
        sandboxMode: 'workspace_write',
        blobRefs: [manifest2, inputSha],
        inputManifestSha256: manifest2,
        actionScope: 'test',
      }),
      {
        actorId: 'a1',
        hydratedBlobPaths: new Map([
          [manifest2, blobStore.getLocalPath(manifest2)!],
          [inputSha, blobStore.getLocalPath(inputSha)!],
        ]),
      },
      t.signal,
      blobStore,
      { deferUpload: true },
    );
    assert.equal(res2.outcome, 'ok');
    assert.equal(driverCalls, 2);
    assert.equal(fs.existsSync(path.join(lastCwd, 'big-output.bin')), true);
    const out2 = JSON.parse(blobStore.getSync(res2.outputSha256!)!.data.toString('utf8'));
    assert.deepEqual(out2.artifacts, []);

    // Turn 3: once host removes big-output.bin and sends a complete non-truncated manifest,
    // big-output.bin is cleaned up from the persistent workspace.
    const manifest3 = blobStore.putSync(Buffer.from(JSON.stringify({
      prompt: 'Verify cleanup after host deletion',
      files: [{ path: 'input.bin', sha256: inputSha }],
      workspaceTruncation: {
        truncated: false,
        omittedFiles: 0,
        includedFiles: 1,
        includedBytes: tenMiB,
      },
    }), 'utf8')).sha256;
    const res3 = await executor(
      makeTurn({
        turnId: 'turn-i4622-3',
        actorId: 'a1',
        issueId: 'I4622',
        sandboxMode: 'workspace_write',
        blobRefs: [manifest3, inputSha],
        inputManifestSha256: manifest3,
        actionScope: 'test',
      }),
      {
        actorId: 'a1',
        hydratedBlobPaths: new Map([
          [manifest3, blobStore.getLocalPath(manifest3)!],
          [inputSha, blobStore.getLocalPath(inputSha)!],
        ]),
      },
      t.signal,
      blobStore,
      { deferUpload: true },
    );
    assert.equal(res3.outcome, 'ok');
    assert.equal(driverCalls, 3);
    assert.equal(fs.existsSync(path.join(lastCwd, 'big-output.bin')), false);

    // Bounded safety: pre-turn snapshotWorkspace still rejects workspaces over 64 MiB total
    // and single files over 32 MiB.
    const overTotalDir = path.join(dir, 'over-64m');
    fs.mkdirSync(overTotalDir);
    for (const name of ['a.bin', 'b.bin', 'c.bin']) {
      const p = path.join(overTotalDir, name);
      fs.writeFileSync(p, '');
      fs.truncateSync(p, 22 * 1024 * 1024);
    }
    assert.throws(() => snapshotWorkspace(overTotalDir), /remote_cas_snapshot_too_large/);

    const overSingleDir = path.join(dir, 'over-32m-single');
    fs.mkdirSync(overSingleDir);
    const singlePath = path.join(overSingleDir, 'huge.bin');
    fs.writeFileSync(singlePath, '');
    fs.truncateSync(singlePath, 32 * 1024 * 1024 + 1);
    assert.throws(() => snapshotWorkspace(overSingleDir), /remote_cas_snapshot_too_large/);
  });

  it('succeeds when remote worker creates a safe relative symlink and reports classified skippedSymlinks in outputDoc', async (t) => {
    const dir = tmp.makeDir('leaf-r54-exec-sym-');
    const dataDir = path.join(dir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        fs.mkdirSync(path.join(req.cwd!, 'src'), { recursive: true });
        fs.mkdirSync(path.join(req.cwd!, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(req.cwd!, 'src', 'app.js'), 'export const ok = true;\n');
        fs.symlinkSync('../src/app.js', path.join(req.cwd!, 'bin', 'app'));
        fs.symlinkSync('../../outside-secret', path.join(req.cwd!, 'escape'));
        yield {
          type: 'completed',
          text: 'built app and created symlink',
          runtimeId: 'codex',
          latencyMs: 5,
          timestamp: Date.now(),
        };
      }),
    ]);

    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'mac-r54-2',
      dataDir,
      runtimeDrivers: registry,
      capabilitiesConfigPath: false,
      env: {},
    });

    const manifestSha = blobStore.putSync(Buffer.from(JSON.stringify({
      prompt: 'Build and link app',
      files: [{ path: 'package.json', content: '{}' }],
    }), 'utf8')).sha256;

    const res = await executor(
      makeTurn({
        turnId: 'turn-sym-1',
        actorId: 'w-sym-1',
        sandboxMode: 'workspace_write',
        blobRefs: [manifestSha],
        inputManifestSha256: manifestSha,
        actionScope: 'test',
      }),
      { actorId: 'w-sym-1', hydratedBlobPaths: new Map([[manifestSha, blobStore.getLocalPath(manifestSha)!]]) },
      t.signal,
      blobStore,
      { deferUpload: true },
    );

    assert.equal(res.outcome, 'ok');
    const outDoc = JSON.parse(blobStore.getSync(res.outputSha256!)!.data.toString('utf8'));
    assert.deepEqual(outDoc.artifacts.map((a: { path: string; action: string }) => [a.path, a.action]), [
      ['src/app.js', 'added'],
    ]);
    const byPath = new Map<string, WorkspaceSymlinkInfo>(
      (outDoc.skippedSymlinks as WorkspaceSymlinkInfo[]).map((s) => [s.path, s]),
    );
    assert.equal(byPath.get('bin/app')?.safe, true);
    assert.equal(byPath.get('bin/app')?.kind, 'in_workspace_relative');
    assert.equal(byPath.get('escape')?.safe, false);
    assert.equal(byPath.get('escape')?.kind, 'unsafe_escaping');
  });

  // ── Remote-cas discovered runtimesTracker injection ──

  it('createDynamicRuntimesTracker uses discoveredRuntimes (including empty) unless explicitAgents is true', () => {
    const populated = createDynamicRuntimesTracker({
      runtimeRegistry: undefined,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: false,
      discoveredRuntimes: [
        { agentType: 'claude', sandboxModes: ['read_only', 'full_access'], maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'codex', sandboxModes: ['workspace_write'], maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
      ],
    });
    assert.deepEqual(populated.compute(), [
      { agentType: 'claude', sandboxModes: ['read_only', 'full_access'], maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
      { agentType: 'codex', sandboxModes: ['workspace_write'], maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
    ]);
    populated.claimTurnSlot('claude');
    assert.equal(populated.compute().find((r) => r.agentType === 'claude')?.availableConcurrency, 1);
    populated.releaseTurnSlot('claude');
    assert.equal(populated.compute().find((r) => r.agentType === 'claude')?.availableConcurrency, 2);

    const empty = createDynamicRuntimesTracker({
      runtimeRegistry: undefined,
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: false,
      discoveredRuntimes: [],
    });
    assert.deepEqual(empty.compute(), []);

    const explicit = createDynamicRuntimesTracker({
      runtimeRegistry: undefined,
      runtimes: [{ agentType: 'custom', maxConcurrency: 3, availableConcurrency: 3, health: 'healthy' }],
      explicitAgents: true,
      discoveredRuntimes: [
        { agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
      ],
    });
    assert.deepEqual(explicit.compute().map((r) => r.agentType), ['custom']);
  });

  it('startNodeDaemon in remote-cas mode advertises discovered CLI drivers instead of default slot', async (t) => {
    const tmpDir = tmp.makeDir('leaf-r57-runtimes-');
    const server = new ControlPlaneWssServer({
      nodeTokens: {
        'r57-discovered': 'tok-r57-1',
        'r57-empty': 'tok-r57-2',
        'r57-explicit': 'tok-r57-3',
      },
    });
    const { url } = await server.listen();
    t.after(() => server.close());

    const d1 = await startNodeDaemon({
      nodeId: 'r57-discovered',
      url,
      token: 'tok-r57-1',
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: path.join(tmpDir, 'd1'),
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: false,
      remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
        makeDiscoveryDriver('claude', true, ['read_only', 'full_access']),
        makeDiscoveryDriver('codex', true, ['read_only', 'workspace_write', 'full_access']),
        makeDiscoveryDriver('gemini', false),
      ]),
      emitLogs: false,
      env: { HOME: tmpDir },
    });
    try {
      const node = server.getNode('r57-discovered');
      assert.ok(node);
      assert.deepEqual(node.runtimes.map((r) => r.agentType), ['claude', 'codex']);
      assert.ok(!node.runtimes.some((r) => r.agentType === 'default'));
      assert.deepEqual(node.runtimes[0]!.sandboxModes, ['read_only', 'full_access']);
      assert.equal(node.runtimes[0]!.maxConcurrency, 2);
    } finally {
      await d1.stop('test_done');
    }

    const d2 = await startNodeDaemon({
      nodeId: 'r57-empty',
      url,
      token: 'tok-r57-2',
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: path.join(tmpDir, 'd2'),
      explicitAgents: false,
      remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
        makeDiscoveryDriver('claude', false),
        makeDiscoveryDriver('codex', false),
      ]),
      emitLogs: false,
      env: { HOME: tmpDir },
    });
    try {
      const node = server.getNode('r57-empty');
      assert.ok(node);
      assert.deepEqual(node.runtimes, []);
    } finally {
      await d2.stop('test_done');
    }

    const d3 = await startNodeDaemon({
      nodeId: 'r57-explicit',
      url,
      token: 'tok-r57-3',
      mode: 'remote-cas',
      placement: 'desktop',
      dataDir: path.join(tmpDir, 'd3'),
      runtimes: [{ agentType: 'codex', maxConcurrency: 3, availableConcurrency: 3, health: 'healthy' }],
      explicitAgents: true,
      remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
        makeDiscoveryDriver('claude', true),
      ]),
      emitLogs: false,
      env: { HOME: tmpDir },
    });
    try {
      const node = server.getNode('r57-explicit');
      assert.ok(node);
      assert.deepEqual(node.runtimes.map((r) => r.agentType), ['codex']);
      assert.equal(node.runtimes[0]!.maxConcurrency, 3);
    } finally {
      await d3.stop('test_done');
    }
  });

  // ── Remote-cas daemon CAS blob GC wiring & prepareTurn touch() ──

  it('initNodeTransportAdapter sweeps expired cas-blobs on startup in remote-cas mode', async () => {
    const dataDir = tmp.makeDir('leaf-i3519-daemon-cas-gc-');
    const casDir = path.join(dataDir, 'cas-blobs');
    const store = new LocalCasBlobStore({ rootDir: casDir });
    const oldBlob = store.putSync('expired-remote-node-blob', { codec: 'raw' });
    const freshBlob = store.putSync('fresh-remote-node-blob', { codec: 'raw' });
    const oldMs = Date.now() - 3 * 24 * 60 * 60_000;
    fs.utimesSync(oldBlob.localPath, oldMs / 1000, oldMs / 1000);

    const initialized = await initNodeTransportAdapter({
      opts: {
        dataDir,
        remoteCasBlobTtlMs: 24 * 60 * 60_000,
      },
      env: {},
      mode: 'remote-cas',
      nodeId: 'test-remote-node',
      url: 'ws://127.0.0.1:19999/ws/node',
      privateKeyPem: undefined,
      shouldAutoBootstrap: false,
      emit: () => {},
      onRuntimeStateChange: () => {},
    });

    assert.ok(initialized.remoteCasBlobStore, 'should expose remoteCasBlobStore for periodic GC');
    assert.equal(fs.existsSync(oldBlob.localPath), false, 'startup GC must sweep expired cas-blob');
    assert.equal(fs.existsSync(freshBlob.localPath), true, 'startup GC must preserve fresh cas-blob');
    await initialized.transportAdapter.close();
  });

  it('periodic daemon GC protects active inputs and manifest-only bundle chunks until release', async (t) => {
    const dataDir = tmp.makeDir('leaf-i4894-cas-');
    const nodeId = 'gc-node';
    const server = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: 'gc-token' } });
    const { url } = await server.listen();
    t.after(() => server.close());
    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs'), defaultCodec: 'raw' });
    const direct = store.putSync('direct input');
    const chunk = store.putSync('git bundle chunk');
    const manifest = store.putSync(JSON.stringify({ gitSync: { mode: 'bundle', bundleChunks: [chunk.sha256] } }));
    const release = createDeferred();
    let executing = false;
    const daemon = await startNodeDaemon({
      nodeId, url, token: 'gc-token', mode: 'remote-cas', dataDir, env: { HOME: dataDir },
      emitLogs: false, remoteCasBlobGcIntervalMs: 40, remoteCasBlobMaxBytes: 1,
      executeRemoteTurn: async () => {
        executing = true;
        await release.promise;
        return { outcome: 'ok' };
      },
    });
    try {
      assert.ok(server.dispatchTurn({
        nodeId, turnId: 'gc-turn', agentType: 'default', actionScope: 'hold inputs during GC',
        inputManifestSha256: manifest.sha256, blobRefs: [direct.sha256],
      }).ok);
      await waitForCondition(() => executing);

      // All files exceed minAge. Exercise TTL for the manifest and capacity eviction for the rest.
      const unrelated = store.putSync('unrelated blob');
      for (const blob of [manifest, direct, chunk, unrelated]) {
        const mtime = new Date(Date.now() - (blob === manifest ? 25 : 1) * 60 * 60_000);
        fs.utimesSync(blob.localPath, mtime, mtime);
      }
      await waitForCondition(() => !fs.existsSync(unrelated.localPath));
      const inputs = [manifest, direct, chunk];
      for (const blob of inputs) assert.ok(fs.existsSync(blob.localPath), blob.localPath);
      release.resolve();
      await waitForCondition(() => inputs.every(blob => !fs.existsSync(blob.localPath)));
    } finally {
      release.resolve();
      await daemon.stop('test_done');
    }
  });

  it('RemoteCasTurnTransportAdapter.prepareTurn refreshes cached blob mtime via touch()', async () => {
    const casDir = tmp.makeDir('leaf-i3519-touch-');
    const store = new LocalCasBlobStore({ rootDir: casDir });
    const cached = store.putSync('cached-input-blob', { codec: 'raw' });
    const oldMs = Date.now() - 4 * 60 * 60_000;
    fs.utimesSync(cached.localPath, oldMs / 1000, oldMs / 1000);
    const beforeMtime = fs.statSync(cached.localPath).mtimeMs;

    const adapter = new RemoteCasTurnTransportAdapter({
      blobStore: store,
      nodeId: 'test-remote-node',
    });
    const ac = new AbortController();
    const prepared = await adapter.prepareTurn(
      {
        type: 'turn.assign',
        turnId: 't-touch-1',
        leaseEpoch: 1,
        agentType: 'codex',
        blobRefs: [cached.sha256],
      },
      ac.signal,
    );

    assert.equal(prepared.hydratedBlobPaths?.get(cached.sha256), cached.localPath);
    const afterMtime = fs.statSync(cached.localPath).mtimeMs;
    assert.ok(afterMtime > beforeMtime + 60_000, 'prepareTurn must refresh cached blob mtime');
  });

  // ── Win32 remote CAS completion recovery across lifecycle boundaries ──

  for (const boundary of ['sleep', 'upload', 'unacked', 'expired', 'retry', 'gateway-restart']) {
    it('win32 remote CAS recovers across ' + boundary, { timeout: 15000 }, async () => {
      const rootDir = tmp.makeDir('leaf node 测试 ');
      const nodeId = 'win-worker';
      const turnId = 'job-' + boundary;
      let runs = 0, deliveries = 0, connections = 0, now = Date.now();
      let server = new ControlPlaneWssServer({
        heartbeatIntervalMs: 200,
        onTurnComplete() {
          deliveries++;
          if (boundary === 'unacked') server.disconnectNodeConn(nodeId, server.getActiveOwnerConnId(nodeId)!, 'lost_ack');
        },
      });
      const { url } = await server.listen();
      const gate = Promise.withResolvers<void>();
      const pushes: string[] = [];
      const remoteSync = {
        async pull() { return null; },
        async push(sha: string) {
          pushes.push(sha);
          if (pushes.length === 1 && boundary === 'retry') throw new Error('ECONNRESET');
          if (boundary === 'upload' || boundary === 'expired' || boundary === 'gateway-restart') await gate.promise;
        },
      };
      const store = new LocalCasBlobStore({ rootDir, remoteSync });
      const file = store.putSync(Buffer.from([0, 255])).sha256;
      const output = store.putSync('result').sha256;
      function create() {
        const adapter = new RemoteCasTurnTransportAdapter({
          nodeId, remoteSync, blobStore: new LocalCasBlobStore({ rootDir, remoteSync }),
        });
        const client = new LeafNodeClient({
          nodeId, url, os: 'win32', arch: 'x64', now: () => now, watchdogIntervalMs: 25,
          reconnectBaseMs: boundary === 'sleep' ? 15 : 10000,
          onConnected() { connections++; },
          runtimes: [{ agentType: 'default', availableConcurrency: 1, maxConcurrency: 1, health: 'healthy' }],
          async onTurn(turn) {
            runs++;
            if (boundary === 'sleep') await gate.promise;
            return adapter.finalizeTurn(turn, { outcome: 'ok', artifactDigests: [file], outputSha256: output });
          },
        });
        adapter.attachClient(client);
        return client;
      }
      let client = create();
      try {
        await client.connect();
        const dispatch = () => server.dispatchTurn({
          nodeId, turnId, agentType: 'default',
          actionScope: 'env: win32/x64\nws: cwd=C:/Work branch=main base=head\nwrite: src/**\ngoal: test recovery',
        });
        assert.equal(dispatch().ok, true);
        await waitForCondition(() => runs === 1, 5000, 10);
        if (boundary === 'sleep') {
          now += 6000;
          await waitForCondition(() => connections === 2, 5000, 10);
          gate.resolve();
        } else if (boundary !== 'retry') {
          await waitForCondition(
            () => (boundary === 'unacked' ? deliveries === 1 && !client.isConnected() : pushes.length === 1),
            5000,
            10,
          );
          await client.close();
          await waitForCondition(() => !server.getActiveOwnerConnId(nodeId), 5000, 10);
          if (boundary === 'expired') server.cancelTurn(turnId, 'lease_expired');
          if (boundary === 'gateway-restart') {
            await server.close();
            server = new ControlPlaneWssServer({
              port: Number(new URL(url).port),
              async onBeforeHelloAck(_node, hello) {
                assert.deepEqual(hello.activeLeases, [{ turnId, leaseEpoch: 1, state: 'completing' }]);
                return [{ turnId, leaseEpoch: 1, action: 'continue' }];
              },
              onTurnComplete() { deliveries++; },
            });
            await server.listen();
          }
          client = create();
          assert.equal(client.getPendingCompletionCount(), 1);
          gate.resolve();
          await client.connect();
          if (boundary === 'expired') {
            assert.equal(client.getPendingCompletionCount(), 0);
            assert.equal(deliveries, 0);
            assert.equal(pushes.length, 1);
            assert.equal(dispatch().ok, true);
          }
        }
        await waitForCondition(() => deliveries === 1 && client.getPendingCompletionCount() === 0, 5000, 10);
        assert.equal(server.getTurnLease(turnId)?.outputSha256, output);
        assert.equal(dispatch().ok, false);
        assert.equal(runs, boundary === 'expired' ? 2 : 1);
        assert.deepEqual(pushes.slice(-2), [file, output]);
        if (boundary === 'unacked') assert.equal(pushes.length, 2);
        await client.close();
        client = create();
        assert.equal(client.getPendingCompletionCount(), 0);
      } finally {
        gate.resolve();
        await client.close();
        await server.close();
      }
    });
  }

  // ── Remote-CAS security regressions: capability fail-closed, tar budget/perms, manifest & runtime guards ──

  it('fails closed on missing/symlink/corrupt node-capabilities.json and enforces computeTurnCapabilityMount', async () => {
    const dir = tmp.makeDir('leaf-i3710-cap-fc-');
    const dataDir = path.join(dir, 'node-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    let driverCalls = 0;
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* () {
        driverCalls += 1;
        yield { type: 'completed', text: 'ok', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
      }),
    ]);

    const missingPath = path.join(dir, 'does-not-exist-capabilities.json');
    const execMissing = createDefaultRemoteCasTurnExecutor({
      nodeId: 'n-cap',
      dataDir,
      capabilitiesConfigPath: missingPath,
      runtimeDrivers: registry,
      env: {},
    });
    const resMissing = await execMissing(
      makeTurn({ requiredCapabilities: ['desktop:control'] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(resMissing.outcome, 'error');
    assert.ok(resMissing.error?.includes('remote_cas_capability_config_missing'));
    assert.equal(driverCalls, 0, 'Driver must never run when capability config is missing for requiredCapabilities');

    const realCfgPath = path.join(dir, 'real-caps.json');
    fs.writeFileSync(realCfgPath, JSON.stringify(makeMinimalCapabilitiesConfig()), 'utf8');
    const symlinkPath = path.join(dataDir, 'node-capabilities.json');
    fs.symlinkSync(realCfgPath, symlinkPath);
    const execSymlink = createDefaultRemoteCasTurnExecutor({
      nodeId: 'n-cap',
      dataDir,
      runtimeDrivers: registry,
      env: {},
    });
    const resSymlink = await execSymlink(
      makeTurn({ requiredCapabilities: [] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(resSymlink.outcome, 'error');
    assert.ok(resSymlink.error?.includes('remote_cas_capability_config_invalid'));
    assert.equal(driverCalls, 0);
    fs.unlinkSync(symlinkPath);

    fs.writeFileSync(symlinkPath, '{not valid json', 'utf8');
    const resCorrupt = await execSymlink(
      makeTurn({ requiredCapabilities: ['gpu-metal'] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(resCorrupt.outcome, 'error');
    assert.ok(resCorrupt.error?.includes('remote_cas_capability_config_invalid'));
    assert.equal(driverCalls, 0);

    fs.writeFileSync(symlinkPath, JSON.stringify(makeMinimalCapabilitiesConfig()), 'utf8');
    const resDenied = await execSymlink(
      makeTurn({ requiredCapabilities: ['desktop:control'] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(resDenied.outcome, 'error');
    assert.ok(resDenied.error?.includes('remote_cas_capability_denied'));
    assert.equal(driverCalls, 0);

    const noPrompt = await execSymlink(
      makeTurn({ requiredCapabilities: ['gpu-metal'] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(noPrompt.outcome, 'error');
    assert.equal(noPrompt.error, 'remote_cas_missing_prompt');
    assert.equal(driverCalls, 0);

    const resAllowed = await execSymlink(
      makeTurn({ requiredCapabilities: ['gpu-metal'], blobRefs: [blobStore.putSync(Buffer.from('Run job')).sha256] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(resAllowed.outcome, 'ok');
    assert.equal(driverCalls, 1);
  });

  it('validates uncompressed .tar, rejects >32 MiB gzip bomb before extract, and cleans up 0444/0555 tar directories without leak', async () => {
    const dir = tmp.makeDir('leaf-i3710-tar-sec-');
    const dataDir = path.join(dir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    const safeRawTar = finalizeTar([buildSyntheticTarEntry('hello.txt', Buffer.from('plain tar ok\n', 'utf8'))]);
    const safeTarPath = path.join(dir, 'safe.tar');
    fs.writeFileSync(safeTarPath, safeRawTar);
    const info = assertSafeTarArchiveSync(safeTarPath, path.join(dir, 'stage-1'), { maxUncompressedBytes: 64 * 1024 });
    assert.equal(info.isGzip, false);
    assert.equal(info.uncompressedBytes, safeRawTar.byteLength);

    const evilRawTar = finalizeTar([buildSyntheticTarEntry('../escape.txt', Buffer.from('evil', 'utf8'))]);
    const evilTarPath = path.join(dir, 'evil.tar');
    fs.writeFileSync(evilTarPath, evilRawTar);
    assert.throws(
      () => assertSafeTarArchiveSync(evilTarPath, path.join(dir, 'stage-2')),
      (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
    );

    const srcDir = path.join(dir, 'ro-src');
    const lockedDir = path.join(srcDir, 'locked');
    fs.mkdirSync(lockedDir, { recursive: true });
    fs.writeFileSync(path.join(lockedDir, 'data.txt'), 'from uncompressed tar', 'utf8');
    fs.chmodSync(path.join(lockedDir, 'data.txt'), 0o444);
    fs.chmodSync(lockedDir, 0o555);
    const rawTarOut = path.join(dir, 'workspace-ro.tar');
    const tarCreate = spawnSync('tar', ['-cf', rawTarOut, '-C', srcDir, '.'], { encoding: 'utf8' });
    fs.chmodSync(lockedDir, 0o700);
    fs.chmodSync(path.join(lockedDir, 'data.txt'), 0o600);
    assert.equal(tarCreate.status, 0, `tar -cf failed: ${tarCreate.stderr}`);

    const rawTarSha = blobStore.putSync(fs.readFileSync(rawTarOut)).sha256;
    const manifestRawSha = blobStore.putSync(
      Buffer.from(JSON.stringify({ prompt: 'read locked/data.txt', workspaceArchiveSha256: rawTarSha }), 'utf8'),
    ).sha256;

    let observedText = '';
    let observedCwd = '';
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        observedCwd = req.cwd ?? '';
        observedText = fs.readFileSync(path.join(observedCwd, 'locked/data.txt'), 'utf8');
        yield { type: 'completed', text: 'done', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
      }),
    ]);
    const workspaceManager = new RemoteCasWorkspaceManager(dataDir);
    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'n-tar',
      dataDir,
      workspaceManager,
      capabilitiesConfigPath: false,
      runtimeDrivers: registry,
      env: {},
    });

    const tarRes = await executor(
      makeTurn({ turnId: 'turn-raw-tar', blobRefs: [manifestRawSha], inputManifestSha256: manifestRawSha }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(tarRes.outcome, 'ok', `Expected ok for uncompressed tar, got: ${tarRes.error}`);
    assert.equal(observedText, 'from uncompressed tar');
    assert.equal(fs.readdirSync(path.join(dataDir, 'remote-turns')).length, 0);
    assert.equal(workspaceManager.cleanupWorkspace({ actorId: 'w1' }), 1);
    assert.equal(fs.existsSync(observedCwd), false, 'workspace with read-only tar entries must be completely removed on cleanup');

    const bombUncompressed = Buffer.alloc(33 * 1024 * 1024, 0);
    const bombGzip = zlib.gzipSync(bombUncompressed, { level: 1 });
    assert.ok(bombGzip.byteLength < 256 * 1024, 'Sanity check: bomb compresses tiny');
    const bombSha = blobStore.putSync(bombGzip).sha256;
    const bombManifestSha = blobStore.putSync(
      Buffer.from(JSON.stringify({ prompt: 'extract bomb', workspaceArchiveSha256: bombSha }), 'utf8'),
    ).sha256;

    const bombRes = await executor(
      makeTurn({ turnId: 'turn-bomb', blobRefs: [bombManifestSha], inputManifestSha256: bombManifestSha }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(bombRes.outcome, 'error');
    assert.ok(
      bombRes.error?.includes('limit') || bombRes.error?.includes('UNSAFE_WORKSPACE_ARCHIVE') || bombRes.error?.includes('input_too_large'),
      `Expected budget rejection error, got: ${bombRes.error}`,
    );
    assert.equal(fs.readdirSync(path.join(dataDir, 'remote-turns')).length, 0);
  });

  it('rejects malformed deliverable chunks and a mismatched whole-file digest before execution', async t => {
    const dataDir = tmp.makeDir('leaf-i4959-');
    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const executor = createDefaultRemoteCasTurnExecutor({ nodeId: 'peer', dataDir, capabilitiesConfigPath: false, env: {} });
    const sha256 = store.putSync('whole').sha256;
    const chunk = store.putSync('part').sha256;
    for (const [i, chunks] of [[], ['invalid'], Array(65).fill(chunk), [chunk]].entries()) {
      const inputManifestSha256 = store.putSync(JSON.stringify({
        prompt: 'test', deliverables: { issueId: 'I4959', files: [{ path: 'report', sha256, chunks }] },
      })).sha256;
      const result = await executor(makeTurn({ turnId: 'turn-invalid-' + i, inputManifestSha256 }),
        { actorId: 'w1', sessionId: 's1' }, t.signal, store);
      assert.equal(result.outcome, 'error');
      assert.match(result.error ?? '', i === 3 ? /hash_mismatch/ : /remote_cas_invalid_manifest/);
    }
  });

  it('never mistakes ordinary JSON blobRef for manifest, clamps manifest.timeoutMs to operator ceiling, bounds deltaBuffer, and honors hooks.isConnected', async () => {
    const dir = tmp.makeDir('leaf-i3710-p1-1-');
    const dataDir = path.join(dir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    const dataBlobSha = blobStore.putSync(
      Buffer.from(
        JSON.stringify({
          name: 'demo-pkg',
          message: 'ordinary json log',
          timeoutMs: 3_600_000,
          model: 'claude/opus',
          files: [{ path: 'pwned.txt', content: 'should-not-write' }],
        }),
        'utf8',
      ),
    ).sha256;

    let observedPwnedExists = true;
    let observedTimeoutMs = 0;
    let observedModel: string | undefined;
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        observedPwnedExists = fs.existsSync(path.join(req.cwd!, 'pwned.txt'));
        observedTimeoutMs = req.timeoutMs ?? 0;
        observedModel = req.model;
        yield { type: 'completed', text: 'checked', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
      }),
    ]);

    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'n-p1',
      dataDir,
      timeoutMs: 250,
      capabilitiesConfigPath: false,
      runtimeDrivers: registry,
      env: {},
    });

    const plainBlobRes = await executor(
      makeTurn({ turnId: 'turn-plain-json', model: 'codex/gpt-5', blobRefs: [dataBlobSha] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(plainBlobRes.outcome, 'ok');
    assert.equal(observedPwnedExists, false, 'Plain JSON blobRef must never materialize manifest files');
    assert.equal(observedTimeoutMs, 250, 'Plain JSON blobRef must not override timeoutMs');
    assert.equal(observedModel, 'gpt-5', 'Plain JSON blobRef must not override model');

    const badManifestSha = blobStore.putSync(Buffer.from('{}', 'utf8')).sha256;
    const badManifestRes = await executor(
      makeTurn({ turnId: 'turn-bad-manifest', blobRefs: [badManifestSha], inputManifestSha256: badManifestSha }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(badManifestRes.outcome, 'error');
    assert.ok(badManifestRes.error?.includes('remote_cas_invalid_manifest'));

    const highTimeoutManifestSha = blobStore.putSync(
      Buffer.from(JSON.stringify({ prompt: 'long op', timeoutMs: 3_600_000 }), 'utf8'),
    ).sha256;
    const highToRes = await executor(
      makeTurn({ turnId: 'turn-clamp-to', blobRefs: [highTimeoutManifestSha], inputManifestSha256: highTimeoutManifestSha }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(highToRes.outcome, 'ok');
    assert.equal(observedTimeoutMs, 250, 'manifest.timeoutMs must never exceed operator timeoutMs ceiling');

    const narrowTimeoutManifestSha = blobStore.putSync(
      Buffer.from(JSON.stringify({ prompt: 'short op', timeoutMs: 120 }), 'utf8'),
    ).sha256;
    const narrowToRes = await executor(
      makeTurn({ turnId: 'turn-narrow-to', blobRefs: [narrowTimeoutManifestSha], inputManifestSha256: narrowTimeoutManifestSha }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(narrowToRes.outcome, 'ok');
    assert.equal(observedTimeoutMs, 120);

    let nowMs = 1_000;
    let connected = false;
    const progressEvents: Array<{ status: string; summary?: string }> = [];
    const bigChunk = 'x'.repeat(1024 * 1024);
    const streamRegistry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* () {
        for (let i = 0; i < 9; i += 1) {
          nowMs += 600;
          if (i === 5) connected = true;
          yield { type: 'delta', text: i === 5 ? `reconnected-${bigChunk.slice(12)}` : bigChunk, timestamp: nowMs };
        }
      }),
    ]);
    const streamExecutor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'n-stream',
      dataDir,
      capabilitiesConfigPath: false,
      runtimeDrivers: streamRegistry,
      now: () => nowMs,
      env: {},
    });
    const streamRes = await streamExecutor(
      makeTurn({ turnId: 'turn-stream-cap', blobRefs: [blobStore.putSync(Buffer.from('Stream job')).sha256] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      blobStore,
      {
        isConnected: () => connected,
        onProgress: (status, summary) => {
          progressEvents.push({ status, summary });
        },
      },
    );
    assert.equal(streamRes.outcome, 'ok');
    assert.ok(streamRes.outputSha256);
    const outDoc = JSON.parse(blobStore.getSync(streamRes.outputSha256!)!.data.toString('utf8')) as { text: string };
    assert.ok(outDoc.text.includes('[remote-cas output truncated]'), 'Oversized deltaBuffer must include truncation marker');
    assert.ok(
      Buffer.byteLength(outDoc.text, 'utf8') <= MAX_DELTA_BUFFER_BYTES + 128,
      `Output must be bounded by MAX_DELTA_BUFFER_BYTES, got ${Buffer.byteLength(outDoc.text, 'utf8')}`,
    );
    assert.equal(progressEvents.some((e) => e.status === 'running'), false, 'running progress must be suppressed while disconnected');
    assert.equal(progressEvents.length, 4, `Expected 4 streaming progress events after reconnect, got ${progressEvents.length}`);
    assert.ok(progressEvents[0]?.summary?.startsWith('reconnected-'));
  });

  it('checks host facts and grants before launching Codex with an explicit sandbox', async () => {
    const dataDir = tmp.makeDir('leaf-i3519-sandbox-');
    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const blobRefs = [store.putSync(Buffer.from('inspect project')).sha256];
    fs.writeFileSync(path.join(dataDir, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const calls: string[][] = [];
    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'mac', dataDir, platform: 'darwin', arch: 'arm64', env: { PATH: dataDir, HOME: dataDir },
      capabilitiesConfigPath: false,
      runCommand: async (_binary, args) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    const run = (opts: Partial<TurnAssignFrame>, actorId = 'w1') => execute(
      makeTurn({ blobRefs, ...opts }),
      { actorId, sessionId: 's1' },
      new AbortController().signal,
      store,
    );
    for (const [sandboxMode, flag] of [
      ['read_only', 'read-only'], ['workspace_write', 'workspace-write'], ['full_access', 'danger-full-access'],
    ] as const) {
      const result = await run({ requiredCapabilities: ['macos-arm64', 'darwin-arm64'], sandboxMode }, `w-${sandboxMode}`);
      assert.equal(result.outcome, 'ok', result.error);
      assert.deepEqual(calls.at(-1), ['exec', '--json', '-c', 'approval_policy="never"', '--sandbox', flag, '--skip-git-repo-check', '--', 'inspect project']);
    }
    assert.match((await run({ requiredCapabilities: ['win32-x64'] })).error!, /platform_mismatch/);
    for (const cap of ['desktop.build', 'tauri-dmg-build', 'desktop:control', 'linux-x64-extra']) {
      assert.match((await run({ requiredCapabilities: ['darwin-arm64', cap] })).error!, /capability_config_missing/);
    }
    assert.match((await run({ agentType: 'claude', sandboxMode: 'read_only' })).error!, /unsupported_sandbox.*claude.*read_only/);
    const toolTurn = createDefaultRemoteCasTurnExecutor({
      nodeId: 'mac', dataDir, capabilitiesConfig: makeMinimalCapabilitiesConfig(),
      runCommand: async () => { throw new Error('must not spawn'); },
    });
    const denied = await toolTurn(
      makeTurn({ blobRefs, requiredCapabilities: ['gpu-metal'] }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      store,
    );
    assert.match(denied.error!, /unsupported_mount/);
    assert.equal(calls.length, 3);
  });

  it('never substitutes Codex for an explicit remote runtime', async () => {
    const dataDir = tmp.makeDir('leaf-i4414-');
    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const calls: (string | undefined)[] = [];
    const codex = makeFakeDriver('codex', async function* (req) {
      calls.push(req.model);
      yield { type: 'completed', text: 'ok', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
    });
    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'mac', dataDir, env: {}, capabilitiesConfigPath: false,
      runtimeDrivers: new RuntimeDriverRegistry([
        codex,
        { ...codex, id: 'gemini', discover: async () => [] },
      ]),
    });
    const run = (model?: string, agentType = 'default', manifest = {}) => execute(
      makeTurn({
        agentType, model, inputManifestSha256: store.putSync(Buffer.from(JSON.stringify({ prompt: 'work', ...manifest }))).sha256,
      }),
      { actorId: 'w1', sessionId: 's1' },
      new AbortController().signal,
      store,
    );
    for (const id of ['opencode', 'devin', 'missing.driver', 'claude', 'constructor', 'gemini']) {
      const result = await run(`delegate:${id}`);
      assert.equal(result.outcome, 'error');
      assert.equal(result.error, `unsupported_remote_runtime:${id}`);
    }
    assert.equal((await run('delegate:devin', 'codex', { model: 'gpt-5', runtimeId: 'codex' })).outcome, 'error');
    assert.equal((await run(undefined, 'default', { runtimeId: 'opencode' })).outcome, 'error');
    assert.equal((await run('api:openai/gpt-5')).outcome, 'error');
    assert.equal((await run('anthropic/opus')).outcome, 'error');
    assert.deepEqual(calls, []);
    for (const model of [undefined, 'delegate:codex', 'delegate:codex-cli/gpt-5']) {
      const result = await run(model);
      assert.equal(result.outcome, 'ok', result.error);
    }
    assert.deepEqual(calls, [undefined, undefined, 'gpt-5']);
  });
});

function extractAttachmentPath(prompt: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = prompt.match(new RegExp(`\\[(?:image|file): "${escaped}"\\] \\(([^)]+)\\)`));
  assert.ok(match?.[1], `Expected attachment path for ${name} in prompt:\n${prompt}`);
  return match[1];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(filePath, 'utf8').trim();
      if (text) return text;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitUntilPidDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

function captureDeadPid(): number {
  const res = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  assert.ok(typeof res.pid === 'number' && res.pid > 0, 'spawnSync must report exited child pid');
  return res.pid;
}

describe('remote-cas persistent attachments, sandbox errors, timeout ceilings & orphan GC', () => {
  it('persists attachments in actor/session workspace scope across resumed turns and cleans them up with workspace TTL', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r54-attach-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    let clock = 1_700_000_000_000;
    const ttlMs = 120_000;
    const workspaceManager = new RemoteCasWorkspaceManager(dataDir, { ttlMs });

    const seenPrompts: string[] = [];
    const seenResumes: Array<string | undefined> = [];
    let turn1AttachmentPath = '';

    const registry = new RuntimeDriverRegistry();
    registry.register(makeFakeDriver('codex', async function* (req) {
      seenPrompts.push(req.prompt);
      seenResumes.push(req.resumeSessionId);
      if (seenPrompts.length === 2) {
        assert.equal(fs.existsSync(turn1AttachmentPath), true, 'Turn 1 attachment must persist for resumed turn');
        assert.equal(fs.readFileSync(turn1AttachmentPath, 'utf8'), 'png-bytes-turn-1');
      }
      yield { type: 'started', sessionId: 'sess-r54-1', timestamp: clock };
      yield { type: 'completed', text: `reply-${seenPrompts.length}`, sessionId: 'sess-r54-1', latencyMs: 5, timestamp: clock };
    }));

    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'peer-r54',
      dataDir,
      workspaceManager,
      runtimeDrivers: registry,
      capabilitiesConfigPath: false,
      now: () => clock,
    });

    const att1Blob = store.putSync(Buffer.from('png-bytes-turn-1', 'utf8'));
    const manifest1Blob = store.putSync(Buffer.from(JSON.stringify({
      prompt: '请看这张截图',
      attachments: [{ kind: 'image', name: 'screenshot.png', sha256: att1Blob.sha256 }],
    }), 'utf8'));

    const res1 = await execute(
      makeTurn({
        turnId: 'turn-r54-1',
        actorId: 'worker-a',
        issueId: 'I3519',
        inputManifestSha256: manifest1Blob.sha256,
        blobRefs: [manifest1Blob.sha256, att1Blob.sha256],
      }),
      { actorId: 'worker-a', sessionId: 'node:synthetic-1' },
      new AbortController().signal,
      store,
    );
    assert.equal(res1.outcome, 'ok', res1.error);
    assert.equal(fs.readdirSync(path.join(dataDir, 'remote-turns')).length, 0, 'Ephemeral turnDir must still be cleaned up');

    turn1AttachmentPath = extractAttachmentPath(seenPrompts[0]!, 'screenshot.png');
    const expectedKey = computeRemoteWorkspaceKey('worker-a', 'I3519');
    const expectedAttachmentsDir = path.join(dataDir, 'remote-workspaces', expectedKey, 'attachments');
    const expectedWorkspaceDir = path.join(dataDir, 'remote-workspaces', expectedKey, 'workspace');
    assert.ok(
      turn1AttachmentPath.startsWith(`${expectedAttachmentsDir}${path.sep}`),
      `Attachment must live under persistent workspace attachments dir, got: ${turn1AttachmentPath}`,
    );
    assert.equal(
      turn1AttachmentPath.startsWith(`${expectedWorkspaceDir}${path.sep}`),
      false,
      'Attachment must stay outside workspaceDir so artifact scan never uploads it',
    );
    assert.equal(fs.readFileSync(turn1AttachmentPath, 'utf8'), 'png-bytes-turn-1');

    const out1 = JSON.parse(store.getSync(res1.outputSha256!)!.data.toString('utf8')) as { artifacts: unknown[] };
    assert.deepEqual(out1.artifacts, []);

    clock += 10_000;
    const att2Blob = store.putSync(Buffer.from('png-bytes-turn-2', 'utf8'));
    const manifest2Blob = store.putSync(Buffer.from(JSON.stringify({
      prompt: '对比第一轮和第二轮截图',
      sessionId: 'sess-r54-1',
      attachments: [
        { kind: 'image', name: 'screenshot.png', sha256: att2Blob.sha256 },
        { kind: 'image', name: 'screenshot.png', sha256: att1Blob.sha256 },
      ],
    }), 'utf8'));

    const res2 = await execute(
      makeTurn({
        turnId: 'turn-r54-2',
        actorId: 'worker-a',
        issueId: 'I3519',
        sessionId: 'sess-r54-1',
        inputManifestSha256: manifest2Blob.sha256,
        blobRefs: [manifest2Blob.sha256, att2Blob.sha256, att1Blob.sha256],
      }),
      { actorId: 'worker-a', sessionId: 'sess-r54-1' },
      new AbortController().signal,
      store,
    );
    assert.equal(res2.outcome, 'ok', res2.error);
    assert.equal(seenResumes[1], 'sess-r54-1');

    const turn2AttachmentPath = extractAttachmentPath(seenPrompts[1]!, 'screenshot.png');
    assert.notEqual(turn2AttachmentPath, turn1AttachmentPath, 'Different content with same filename must not collide');
    assert.equal(fs.readFileSync(turn1AttachmentPath, 'utf8'), 'png-bytes-turn-1');
    assert.equal(fs.readFileSync(turn2AttachmentPath, 'utf8'), 'png-bytes-turn-2');

    assert.equal(workspaceManager.sweepExpired(clock + ttlMs - 1), 0);
    assert.equal(fs.existsSync(turn1AttachmentPath), true);
    assert.equal(fs.existsSync(turn2AttachmentPath), true);

    assert.equal(workspaceManager.sweepExpired(clock + ttlMs + 1), 1);
    assert.equal(fs.existsSync(expectedAttachmentsDir), false);
    assert.equal(fs.existsSync(turn1AttachmentPath), false);
    assert.equal(fs.existsSync(turn2AttachmentPath), false);
  });

  it('sanitizes traversal/dot attachment names and rejects symlink attachment targets fail-closed', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r54-attach-sec-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const workspaceManager = new RemoteCasWorkspaceManager(dataDir);
    const seenPrompts: string[] = [];

    const registry = new RuntimeDriverRegistry();
    registry.register(makeFakeDriver('codex', async function* (req) {
      seenPrompts.push(req.prompt);
      yield { type: 'completed', text: 'ok', latencyMs: 1, timestamp: Date.now() };
    }));

    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'peer-r54',
      dataDir,
      workspaceManager,
      runtimeDrivers: registry,
      capabilitiesConfigPath: false,
    });

    const blob = store.putSync(Buffer.from('safe-body', 'utf8'));
    const manifestBlob = store.putSync(Buffer.from(JSON.stringify({
      prompt: 'check names',
      attachments: [
        { kind: 'file', name: '../../etc/passwd', sha256: blob.sha256 },
        { kind: 'file', name: '..', sha256: blob.sha256 },
      ],
    }), 'utf8'));

    const res = await execute(
      makeTurn({
        turnId: 'turn-r54-sec-1',
        actorId: 'worker-sec',
        inputManifestSha256: manifestBlob.sha256,
        blobRefs: [manifestBlob.sha256, blob.sha256],
      }),
      { actorId: 'worker-sec', sessionId: 's1' },
      new AbortController().signal,
      store,
    );
    assert.equal(res.outcome, 'ok', res.error);
    const key = computeRemoteWorkspaceKey('worker-sec', undefined);
    const attachmentsDir = path.join(dataDir, 'remote-workspaces', key, 'attachments');
    const p1 = extractAttachmentPath(seenPrompts[0]!, '../../etc/passwd');
    const p2 = extractAttachmentPath(seenPrompts[0]!, '..');
    assert.ok(p1.startsWith(`${attachmentsDir}${path.sep}`));
    assert.ok(p2.startsWith(`${attachmentsDir}${path.sep}`));
    assert.equal(path.basename(p1), `${blob.sha256.slice(0, 16)}-passwd`);
    assert.equal(path.basename(p2), `${blob.sha256.slice(0, 16)}-attachment`);

    if (process.platform !== 'win32') {
      const outside = path.join(dataDir, 'outside.txt');
      fs.writeFileSync(outside, 'secret', 'utf8');
      const evilBlob = store.putSync(Buffer.from('evil-body', 'utf8'));
      const evilTarget = path.join(attachmentsDir, `${evilBlob.sha256.slice(0, 16)}-note.txt`);
      fs.symlinkSync(outside, evilTarget);
      const evilManifest = store.putSync(Buffer.from(JSON.stringify({
        prompt: 'try overwrite symlink',
        attachments: [{ kind: 'file', name: 'note.txt', sha256: evilBlob.sha256 }],
      }), 'utf8'));
      const evilRes = await execute(
        makeTurn({
          turnId: 'turn-r54-sec-2',
          actorId: 'worker-sec',
          inputManifestSha256: evilManifest.sha256,
          blobRefs: [evilManifest.sha256, evilBlob.sha256],
        }),
        { actorId: 'worker-sec', sessionId: 's1' },
        new AbortController().signal,
        store,
      );
      assert.equal(evilRes.outcome, 'error');
      assert.match(evilRes.error!, /remote_cas_symlink_denied/);
      assert.equal(fs.readFileSync(outside, 'utf8'), 'secret');
    }

    assert.equal(workspaceManager.cleanupWorkspace({ actorId: 'worker-sec' }), 1);
    assert.equal(fs.existsSync(attachmentsDir), false);
  });

  it('returns clear Chinese explanation when remote CLI cannot enforce non-full_access sandbox', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r54-sandbox-msg-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const store = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const blobRefs = [store.putSync(Buffer.from('read only review')).sha256];
    for (const bin of ['claude', 'gemini', 'agy']) {
      fs.writeFileSync(path.join(dataDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }

    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'peer-r54',
      dataDir,
      platform: 'linux',
      arch: 'x64',
      env: { PATH: dataDir, HOME: dataDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
      capabilitiesConfigPath: false,
      runCommand: async () => {
        throw new Error('must not spawn when sandbox is unsupported');
      },
    });

    for (const agentType of ['claude', 'gemini', 'agy'] as const) {
      for (const [sandboxMode, zhLabel] of [
        ['read_only', '只读沙箱（read_only）'],
        ['workspace_write', '受限工作区写沙箱（workspace_write）'],
      ] as const) {
        const res = await execute(
          makeTurn({ turnId: `t-${agentType}-${sandboxMode}`, agentType, sandboxMode, blobRefs }),
          { actorId: `w-${agentType}-${sandboxMode}`, sessionId: 's1' },
          new AbortController().signal,
          store,
        );
        assert.equal(res.outcome, 'error');
        assert.equal(res.telemetry?.exitAttribution, 'unsupported_sandbox');
        assert.ok(res.error!.startsWith('remote_cas_unsupported_sandbox: '), res.error);
        assert.ok(res.error!.includes(agentType), res.error);
        assert.ok(res.error!.includes(zhLabel), res.error);
        assert.ok(res.error!.includes('仅支持 full_access'), res.error);
        assert.ok(res.error!.includes('codex'), res.error);
        assert.ok(res.error!.includes('本地执行'), res.error);
      }
    }

    const fallbackRes = await execute(
      makeTurn({ turnId: 't-default-ro', agentType: 'default', sandboxMode: 'read_only', blobRefs }),
      { actorId: 'w-default-ro', sessionId: 's1' },
      new AbortController().signal,
      store,
    );
    assert.equal(fallbackRes.outcome, 'error');
    assert.ok(fallbackRes.error!.startsWith('remote_cas_unsupported_sandbox: '), fallbackRes.error);
    assert.ok(fallbackRes.error!.includes('只读沙箱（read_only）'), fallbackRes.error);
    assert.ok(fallbackRes.error!.includes('仅支持 full_access'), fallbackRes.error);
  });

  it('honors caller turn/manifest timeoutMs above 5m up to MAX_REMOTE_TURN_TIMEOUT_MS while respecting maxTimeoutMs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r54-timeout-'));
    const dataDir = path.join(dir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    try {
      let observedTimeoutMs = 0;
      const registry = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* (req) {
          observedTimeoutMs = req.timeoutMs ?? 0;
          yield { type: 'completed', text: 'ok', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
        }),
      ]);

      const defaultExec = createDefaultRemoteCasTurnExecutor({
        nodeId: 'r54-node',
        dataDir,
        capabilitiesConfigPath: false,
        runtimeDrivers: registry,
        env: {},
      });

      const promptSha = blobStore.putSync(Buffer.from('plain task', 'utf8')).sha256;

      const r0 = await defaultExec(
        makeTurn({ turnId: 't-default', blobRefs: [promptSha] }),
        { actorId: 'w1', sessionId: 's1' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(r0.outcome, 'ok');
      assert.equal(observedTimeoutMs, DEFAULT_REMOTE_TURN_TIMEOUT_MS);

      const r1 = await defaultExec(
        makeTurn({ turnId: 't-15m', blobRefs: [promptSha], timeoutMs: 900_000 }),
        { actorId: 'w1', sessionId: 's1' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(r1.outcome, 'ok');
      assert.equal(observedTimeoutMs, 900_000);

      const m30Sha = blobStore.putSync(
        Buffer.from(JSON.stringify({ prompt: '30m task', timeoutMs: 1_800_000 }), 'utf8'),
      ).sha256;
      const r2 = await defaultExec(
        makeTurn({ turnId: 't-30m', blobRefs: [m30Sha], inputManifestSha256: m30Sha }),
        { actorId: 'w1', sessionId: 's1' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(r2.outcome, 'ok');
      assert.equal(observedTimeoutMs, 1_800_000);

      const m10hSha = blobStore.putSync(
        Buffer.from(JSON.stringify({ prompt: '10h task', timeoutMs: 36_000_000 }), 'utf8'),
      ).sha256;
      const r3 = await defaultExec(
        makeTurn({ turnId: 't-10h', blobRefs: [m10hSha], inputManifestSha256: m10hSha }),
        { actorId: 'w1', sessionId: 's1' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(r3.outcome, 'ok');
      assert.equal(observedTimeoutMs, MAX_REMOTE_TURN_TIMEOUT_MS);

      const cappedExec = createDefaultRemoteCasTurnExecutor({
        nodeId: 'r54-node-capped',
        dataDir,
        maxTimeoutMs: 600_000,
        capabilitiesConfigPath: false,
        runtimeDrivers: registry,
        env: {},
      });
      const r4 = await cappedExec(
        makeTurn({ turnId: 't-capped', blobRefs: [m30Sha], inputManifestSha256: m30Sha }),
        { actorId: 'w1', sessionId: 's1' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(r4.outcome, 'ok');
      assert.equal(observedTimeoutMs, 600_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes remote-cas turn end-to-end with >128 KiB prompt, >1.5 MiB CLI stdout, and reaps grandchildren on cancel', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r54-e2e-'));
    const dataDir = path.join(dir, 'node-data');
    const binDir = path.join(dir, 'bin');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    try {
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"module"}\n', 'utf8');
      const grandPidFile = path.join(dir, 'grandchild.pid');
      const fakeCodexPath = path.join(binDir, 'codex');
      fs.writeFileSync(
        fakeCodexPath,
        `#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const stdin = process.argv.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : (process.argv.at(-1) ?? '');
if (stdin.includes('HANG_WITH_GRANDCHILD')) {
  const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid), 'utf8');
  setInterval(() => {}, 1000);
} else {
  const big = 'Z'.repeat(1600 * 1024);
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'r54-sess-1' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'len=' + Buffer.byteLength(stdin, 'utf8') + ':' + big } }) + '\\n');
}
`,
        { mode: 0o755 },
      );
      fs.chmodSync(fakeCodexPath, 0o755);

      const executor = createDefaultRemoteCasTurnExecutor({
        nodeId: 'r54-e2e-node',
        dataDir,
        capabilitiesConfigPath: false,
        runtimeDrivers: createDefaultRuntimeDriverRegistry(),
        env: { HOME: dir, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      });

      const longPrompt = `E2E_LONG_${'Q'.repeat(180 * 1024)}`;
      const manifestSha = blobStore.putSync(
        Buffer.from(JSON.stringify({ prompt: longPrompt, timeoutMs: 15_000 }), 'utf8'),
      ).sha256;
      const okRes = await executor(
        makeTurn({ turnId: 'r54-e2e-big', blobRefs: [manifestSha], inputManifestSha256: manifestSha }),
        { actorId: 'w-big', sessionId: 's-big' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(okRes.outcome, 'ok', `expected ok, got ${JSON.stringify(okRes)}`);
      assert.ok(okRes.outputSha256);
      const outputDoc = JSON.parse(blobStore.getSync(okRes.outputSha256)!.data.toString('utf8')) as { text: string };
      assert.ok(outputDoc.text.startsWith(`len=${Buffer.byteLength(longPrompt, 'utf8')}:`));
      assert.ok(outputDoc.text.length > 1_600_000);

      const hangSha = blobStore.putSync(Buffer.from('HANG_WITH_GRANDCHILD', 'utf8')).sha256;
      const ac = new AbortController();
      const cancelPromise = executor(
        makeTurn({ turnId: 'r54-e2e-cancel', blobRefs: [hangSha], timeoutMs: 30_000 }),
        { actorId: 'w-cancel', sessionId: 's-cancel' },
        ac.signal,
        blobStore,
      );
      const grandPid = Number.parseInt(await waitForFileContent(grandPidFile), 10);
      assert.ok(Number.isInteger(grandPid) && grandPid > 0);
      assert.equal(isPidAlive(grandPid), true);

      ac.abort('owner_cancelled');
      const cancelRes = await cancelPromise;
      assert.equal(cancelRes.outcome, 'cancelled');
      assert.equal(
        await waitUntilPidDead(grandPid),
        true,
        `grandchild pid ${grandPid} must be reaped when remote-cas turn is cancelled`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans dead-PID and stale legacy remote-turns dirs while protecting active turns and symlinks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r62-remote-turns-gc-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const externalTarget = path.join(tmp, 'external-keep');
      fs.mkdirSync(externalTarget, { recursive: true });
      fs.writeFileSync(path.join(externalTarget, 'sentinel.txt'), 'keep', 'utf8');

      const now = 1_800_000_000_000;
      const maxAgeMs = 60_000;
      const mgr = new RemoteCasWorkspaceManager(dataDir, { turnOrphanMaxAgeMs: maxAgeMs });

      const active = mgr.acquireTurnStagingDir('turn-active', now);
      assert.ok(fs.existsSync(path.join(active.turnDir, REMOTE_TURN_OWNER_FILENAME)));

      const deadPid = captureDeadPid();
      const deadDir = path.join(mgr.turnsRoot, 'turn-crashed-deadpid');
      const roSubdir = path.join(deadDir, 'inputs', 'ro-sub');
      fs.mkdirSync(roSubdir, { recursive: true });
      fs.writeFileSync(path.join(roSubdir, 'blob.bin'), 'stale', 'utf8');
      fs.writeFileSync(
        path.join(deadDir, REMOTE_TURN_OWNER_FILENAME),
        JSON.stringify({ schemaVersion: 1, pid: deadPid, turnId: 'turn-crashed', createdAt: now }),
        'utf8',
      );
      if (process.platform !== 'win32') {
        fs.chmodSync(roSubdir, 0o555);
      }

      const staleLegacyDir = path.join(mgr.turnsRoot, 'turn-legacy-stale');
      fs.mkdirSync(path.join(staleLegacyDir, 'inputs'), { recursive: true });
      const oldSec = Math.floor((now - maxAgeMs - 5_000) / 1000);
      fs.utimesSync(staleLegacyDir, oldSec, oldSec);

      const freshLegacyDir = path.join(mgr.turnsRoot, 'turn-legacy-fresh');
      fs.mkdirSync(path.join(freshLegacyDir, 'inputs'), { recursive: true });
      const freshSec = Math.floor(now / 1000);
      fs.utimesSync(freshLegacyDir, freshSec, freshSec);

      const linkPath = path.join(mgr.turnsRoot, 'turn-symlink');
      fs.symlinkSync(externalTarget, linkPath, 'dir');

      const removedFirst = mgr.sweepOrphanTurnDirs(now);
      assert.equal(removedFirst, 2, 'must remove dead-PID dir and stale legacy dir');
      assert.equal(fs.existsSync(deadDir), false, 'dead-PID dir must be removed immediately');
      assert.equal(fs.existsSync(staleLegacyDir), false, 'stale legacy dir must be removed');
      assert.equal(fs.existsSync(active.turnDir), true, 'active turn dir must be protected');
      assert.equal(fs.existsSync(freshLegacyDir), true, 'fresh legacy dir must be kept before maxAgeMs');
      assert.equal(fs.existsSync(path.join(externalTarget, 'sentinel.txt')), true, 'symlink target must never be touched');

      const removedSecond = mgr.sweepOrphanTurnDirs(now + maxAgeMs + 10_000);
      assert.equal(removedSecond, 1, 'expired legacy dir must be removed on periodic sweep');
      assert.equal(fs.existsSync(freshLegacyDir), false);
      assert.equal(fs.existsSync(active.turnDir), true, 'active turn dir must stay protected even past maxAgeMs');

      active.release();
      assert.equal(fs.existsSync(active.turnDir), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('automatically sweeps crashed remote-turns leftovers when createDefaultRemoteCasTurnExecutor initializes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r62-exec-startup-gc-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const turnsRoot = path.join(dataDir, 'remote-turns');
      const crashedDir = path.join(turnsRoot, 'turn-sigkill-orphan');
      fs.mkdirSync(path.join(crashedDir, 'inputs'), { recursive: true });
      fs.writeFileSync(path.join(crashedDir, 'inputs', 'blob'), 'payload', 'utf8');
      fs.writeFileSync(
        path.join(crashedDir, REMOTE_TURN_OWNER_FILENAME),
        JSON.stringify({ schemaVersion: 1, pid: captureDeadPid(), turnId: 'turn-sigkill', createdAt: Date.now() }),
        'utf8',
      );

      createDefaultRemoteCasTurnExecutor({
        nodeId: 'node-r62-test',
        dataDir,
      });

      assert.equal(fs.existsSync(crashedDir), false, 'startup GC must clean dead-PID leftover staging dir');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function makeTrackedRemoteAdapter(
  blobs: Map<string, Buffer>,
  opts: {
    delayMs?: number;
    corruptShas?: ReadonlySet<string>;
    onPullStart?: (sha: string, signal?: AbortSignal) => void;
  } = {},
) {
  let inFlight = 0;
  let maxInFlight = 0;
  let totalPulls = 0;
  const pulledShas: string[] = [];
  const abortedShas: string[] = [];
  const delayMs = opts.delayMs ?? 25;

  const adapter: RemoteBlobSyncAdapter = {
    async push() {},
    async pull(sha256, pullOpts) {
      totalPulls++;
      pulledShas.push(sha256);
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      opts.onPullStart?.(sha256, pullOpts?.signal);
      try {
        await new Promise<void>((resolve, reject) => {
          const sig = pullOpts?.signal;
          if (sig?.aborted) {
            abortedShas.push(sha256);
            reject(sig.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
            return;
          }
          const timer = setTimeout(() => {
            sig?.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          const onAbort = () => {
            clearTimeout(timer);
            abortedShas.push(sha256);
            reject(sig?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
          };
          sig?.addEventListener('abort', onAbort, { once: true });
        });
        if (opts.corruptShas?.has(sha256)) {
          return { data: Buffer.from(`corrupted-payload-for-${sha256}`, 'utf8'), codec: 'raw' };
        }
        const data = blobs.get(sha256);
        return data ? { data, codec: 'raw' } : null;
      } finally {
        inFlight--;
      }
    },
  };

  return {
    adapter,
    stats: () => ({ maxInFlight, totalPulls, pulledShas: [...pulledShas], abortedShas: [...abortedShas] }),
  };
}

function makePayloads(prefix: string, count: number): { blobs: Map<string, Buffer>; shas: string[] } {
  const blobs = new Map<string, Buffer>();
  const shas: string[] = [];
  for (let i = 0; i < count; i++) {
    const buf = Buffer.from(`${prefix}-payload-${i}`, 'utf8');
    const sha = computeSha256(buf);
    blobs.set(sha, buf);
    shas.push(sha);
  }
  return { blobs, shas };
}

function initGitRepoSimple(dir: string): string {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init'], { cwd: dir, env, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env, encoding: 'utf8' }).trim();
}

describe('CLI CAS getMany wiring (node-transport-adapters, remote-cas-git-sync, remote-cas-turn-executor)', () => {
  describe('RemoteCasTurnTransportAdapter.prepareTurn', () => {
    it('hydrates remote blobRefs concurrently with bounded concurrency <= 6 while preserving local-hit fast path and order', async (t) => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r67-prepare-'));
      t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

      const { blobs, shas } = makePayloads('prepare', 10);
      const manifestBuf = Buffer.from(JSON.stringify({ prompt: 'hello' }), 'utf8');
      const manifestSha = computeSha256(manifestBuf);
      blobs.set(manifestSha, manifestBuf);

      const tracked = makeTrackedRemoteAdapter(blobs, { delayMs: 30 });
      const blobStore = new LocalCasBlobStore({ rootDir, remoteSync: tracked.adapter });
      blobStore.putSync(blobs.get(shas[0]!)!);
      blobStore.putSync(blobs.get(shas[5]!)!);

      const adapter = new RemoteCasTurnTransportAdapter({
        blobStore,
        remoteSync: tracked.adapter,
        nodeId: 'node-r67',
      });

      const prepared = await adapter.prepareTurn(
        makeTurn({
          inputManifestSha256: manifestSha,
          blobRefs: [...shas, shas[0]!],
        }),
        new AbortController().signal,
      );

      const stats = tracked.stats();
      assert.ok(stats.maxInFlight > 1, `expected concurrent pulls, got maxInFlight=${stats.maxInFlight}`);
      assert.ok(stats.maxInFlight <= 6, `expected bounded concurrency <= 6, got maxInFlight=${stats.maxInFlight}`);
      assert.equal(stats.totalPulls, 9, 'expected 1 manifest + 8 uncached blobRefs pulled remotely');
      assert.ok(!stats.pulledShas.includes(shas[0]!), 'cached sha[0] must not be pulled remotely');
      assert.ok(!stats.pulledShas.includes(shas[5]!), 'cached sha[5] must not be pulled remotely');
      assert.deepEqual([...prepared.hydratedBlobPaths!.keys()], [manifestSha, ...shas]);
    });

    it('reports first missing blob deterministically in manifest/blobRefs order and propagates integrity error', async (t) => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r67-prepare-err-'));
      t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

      const { blobs, shas } = makePayloads('prepare-err', 4);
      const missingA = computeSha256(Buffer.from('missing-a', 'utf8'));
      const missingB = computeSha256(Buffer.from('missing-b', 'utf8'));
      const tracked = makeTrackedRemoteAdapter(blobs, { delayMs: 10 });
      const blobStore = new LocalCasBlobStore({ rootDir, remoteSync: tracked.adapter });
      const adapter = new RemoteCasTurnTransportAdapter({
        blobStore,
        remoteSync: tracked.adapter,
        nodeId: 'node-r67',
      });

      await assert.rejects(
        () =>
          adapter.prepareTurn(
            makeTurn({ blobRefs: [shas[0]!, missingA, shas[1]!, missingB] }),
            new AbortController().signal,
          ),
        new RegExp(`remote_cas_blob_missing:${missingA}`),
      );

      const corruptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r67-prepare-corrupt-'));
      t.after(() => fs.rmSync(corruptRoot, { recursive: true, force: true }));
      const corruptTracked = makeTrackedRemoteAdapter(blobs, {
        delayMs: 10,
        corruptShas: new Set([shas[2]!]),
      });
      const corruptStore = new LocalCasBlobStore({ rootDir: corruptRoot, remoteSync: corruptTracked.adapter });
      const corruptAdapter = new RemoteCasTurnTransportAdapter({
        blobStore: corruptStore,
        remoteSync: corruptTracked.adapter,
        nodeId: 'node-r67',
      });

      await assert.rejects(
        () => corruptAdapter.prepareTurn(makeTurn({ blobRefs: shas }), new AbortController().signal),
        (err) => err instanceof BlobIntegrityError && err.expectedSha256 === shas[2],
      );
    });

    it('honors AbortSignal before and during concurrent blob hydration', async (t) => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r67-prepare-abort-'));
      t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

      const { blobs, shas } = makePayloads('prepare-abort', 8);
      const controller = new AbortController();
      let started = 0;
      const tracked = makeTrackedRemoteAdapter(blobs, {
        delayMs: 200,
        onPullStart: () => {
          started++;
          if (started === 2 && !controller.signal.aborted) {
            controller.abort('user_cancel');
          }
        },
      });
      const blobStore = new LocalCasBlobStore({ rootDir, remoteSync: tracked.adapter });
      const adapter = new RemoteCasTurnTransportAdapter({
        blobStore,
        remoteSync: tracked.adapter,
        nodeId: 'node-r67',
      });

      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        () => adapter.prepareTurn(makeTurn({ blobRefs: shas }), preAborted.signal),
        /turn_cancelled_before_prepare/,
      );

      await assert.rejects(
        () => adapter.prepareTurn(makeTurn({ blobRefs: shas }), controller.signal),
        /turn_cancelled_during_blob_hydrate/,
      );
      assert.ok(tracked.stats().abortedShas.length > 0, 'in-flight remote pulls must observe abort signal');
    });
  });

  describe('hydrateGitSyncWorkspace', () => {
    it('fetches untrackedFiles concurrently via getMany while preserving missing-blob, integrity, and abort semantics', async (t) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r67-gitsync-'));
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

      const workspaceDir = path.join(tmp, 'ws');
      const turnDir = path.join(tmp, 'turn');
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(turnDir, { recursive: true });
      const baseCommit = initGitRepoSimple(workspaceDir);

      const { blobs, shas } = makePayloads('untracked', 10);
      const tracked = makeTrackedRemoteAdapter(blobs, { delayMs: 30 });
      const blobStore = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas'), remoteSync: tracked.adapter });

      const blobBuffers = new Map<string, Buffer>([[shas[0]!, blobs.get(shas[0]!)!]]);
      const untrackedFiles = shas.map((sha, i) => ({
        path: `dir/file-${i}.txt`,
        sha256: sha,
        sizeBytes: blobs.get(sha)!.byteLength,
      }));

      await hydrateGitSyncWorkspace({
        workspaceDir,
        turnDir,
        gitSync: {
          version: 1,
          baseCommit,
          incremental: true,
          untrackedFiles,
        },
        blobBuffers,
        blobStore,
        signal: new AbortController().signal,
      });

      const stats = tracked.stats();
      assert.ok(stats.maxInFlight > 1, `expected concurrent untracked pulls, got maxInFlight=${stats.maxInFlight}`);
      assert.ok(stats.maxInFlight <= 6, `expected bounded concurrency <= 6, got maxInFlight=${stats.maxInFlight}`);
      assert.equal(stats.totalPulls, 9, 'cached blobBuffers entry must not be re-fetched');
      for (let i = 0; i < shas.length; i++) {
        assert.equal(
          fs.readFileSync(path.join(workspaceDir, `dir/file-${i}.txt`), 'utf8'),
          `untracked-payload-${i}`,
        );
      }

      const missingSha = computeSha256(Buffer.from('missing-untracked', 'utf8'));
      const missingStore = new LocalCasBlobStore({
        rootDir: path.join(tmp, 'cas-missing'),
        remoteSync: makeTrackedRemoteAdapter(blobs, { delayMs: 5 }).adapter,
      });
      await assert.rejects(
        () =>
          hydrateGitSyncWorkspace({
            workspaceDir,
            turnDir,
            gitSync: {
              version: 1,
              baseCommit,
              incremental: true,
              untrackedFiles: [
                { path: 'ok.txt', sha256: shas[0]!, sizeBytes: blobs.get(shas[0]!)!.byteLength },
                { path: 'missing.txt', sha256: missingSha, sizeBytes: 17 },
              ],
            },
            blobBuffers: new Map(),
            blobStore: missingStore,
            signal: new AbortController().signal,
          }),
        new RegExp(`remote_cas_blob_missing:${missingSha}`),
      );

      const corruptStore = new LocalCasBlobStore({
        rootDir: path.join(tmp, 'cas-corrupt'),
        remoteSync: makeTrackedRemoteAdapter(blobs, { delayMs: 5, corruptShas: new Set([shas[3]!]) }).adapter,
      });
      await assert.rejects(
        () =>
          hydrateGitSyncWorkspace({
            workspaceDir,
            turnDir,
            gitSync: {
              version: 1,
              baseCommit,
              incremental: true,
              untrackedFiles: untrackedFiles.slice(0, 5),
            },
            blobBuffers: new Map(),
            blobStore: corruptStore,
            signal: new AbortController().signal,
          }),
        (err) => err instanceof BlobIntegrityError && err.expectedSha256 === shas[3],
      );

      const abortController = new AbortController();
      let started = 0;
      const abortTracked = makeTrackedRemoteAdapter(blobs, {
        delayMs: 200,
        onPullStart: () => {
          started++;
          if (started === 2 && !abortController.signal.aborted) {
            abortController.abort(new Error('gitsync_aborted'));
          }
        },
      });
      const abortStore = new LocalCasBlobStore({
        rootDir: path.join(tmp, 'cas-abort'),
        remoteSync: abortTracked.adapter,
      });
      await assert.rejects(
        () =>
          hydrateGitSyncWorkspace({
            workspaceDir,
            turnDir,
            gitSync: {
              version: 1,
              baseCommit,
              incremental: true,
              untrackedFiles,
            },
            blobBuffers: new Map(),
            blobStore: abortStore,
            signal: abortController.signal,
          }),
        /gitsync_aborted/,
      );
      assert.ok(abortTracked.stats().abortedShas.length > 0);
    });
  });

  describe('createDefaultRemoteCasTurnExecutor', () => {
    it('fetches orderedShas, manifest.files, and manifest.attachments concurrently via getMany', async (t) => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r67-exec-'));
      t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

      const inputRefData = makePayloads('ref', 6);
      const manifestFileData = makePayloads('mfile', 8);
      const attachData = makePayloads('att', 8);

      const allBlobs = new Map<string, Buffer>([
        ...inputRefData.blobs,
        ...manifestFileData.blobs,
        ...attachData.blobs,
      ]);

      const manifestBuf = Buffer.from(
        JSON.stringify({
          prompt: 'run concurrent cas check',
          files: manifestFileData.shas.map((sha, i) => ({ path: `src/f-${i}.txt`, sha256: sha })),
          attachments: attachData.shas.map((sha, i) => ({ kind: 'file', name: `att-${i}.txt`, sha256: sha })),
        }),
        'utf8',
      );
      const manifestSha = computeSha256(manifestBuf);
      allBlobs.set(manifestSha, manifestBuf);

      const tracked = makeTrackedRemoteAdapter(allBlobs, { delayMs: 25 });
      const blobStore = new LocalCasBlobStore({
        rootDir: path.join(dataDir, 'cas'),
        remoteSync: tracked.adapter,
      });

      let observedPrompt = '';
      let observedCwd = '';
      const registry = new RuntimeDriverRegistry();
      registry.register(
        makeFakeDriver('codex', async function* (req) {
          observedPrompt = req.prompt;
          observedCwd = req.cwd;
          for (let i = 0; i < manifestFileData.shas.length; i++) {
            assert.equal(
              fs.readFileSync(path.join(req.cwd, `src/f-${i}.txt`), 'utf8'),
              `mfile-payload-${i}`,
            );
          }
          yield { type: 'started', sessionId: 'sess-r67', timestamp: Date.now() };
          yield { type: 'completed', text: 'ok-r67', sessionId: 'sess-r67', latencyMs: 1, timestamp: Date.now() };
        }),
      );

      const execute = createDefaultRemoteCasTurnExecutor({
        nodeId: 'node-r67',
        dataDir,
        runtimeDrivers: registry,
        capabilitiesConfigPath: false,
      });

      const res = await execute(
        makeTurn({
          turnId: 'turn-r67-concurrent',
          actorId: 'worker-r67',
          issueId: 'I3519',
          inputManifestSha256: manifestSha,
          blobRefs: inputRefData.shas,
        }),
        { actorId: 'worker-r67', sessionId: 'node:r67:1' },
        new AbortController().signal,
        blobStore,
      );

      assert.equal(res.outcome, 'ok', res.error);
      assert.ok(observedCwd.length > 0);
      for (let i = 0; i < attachData.shas.length; i++) {
        assert.ok(observedPrompt.includes(`att-${i}.txt`), `prompt must include attachment att-${i}.txt`);
      }
      const stats = tracked.stats();
      assert.ok(stats.maxInFlight > 1, `expected concurrent pulls, got maxInFlight=${stats.maxInFlight}`);
      assert.ok(stats.maxInFlight <= 6, `expected bounded concurrency <= 6, got maxInFlight=${stats.maxInFlight}`);
      assert.equal(
        stats.totalPulls,
        1 + inputRefData.shas.length + manifestFileData.shas.length + attachData.shas.length,
      );
    });

    it('preserves missing-blob errors for orderedShas, manifest.files, attachments and cancellation during getMany', async (t) => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r67-exec-err-'));
      t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

      let driverRan = false;
      const registry = new RuntimeDriverRegistry();
      registry.register(
        makeFakeDriver('codex', async function* () {
          driverRan = true;
          yield { type: 'completed', text: 'unexpected', latencyMs: 1, timestamp: Date.now() };
        }),
      );

      const execute = createDefaultRemoteCasTurnExecutor({
        nodeId: 'node-r67',
        dataDir,
        runtimeDrivers: registry,
        capabilitiesConfigPath: false,
      });

      const missingRef = computeSha256(Buffer.from('missing-ref', 'utf8'));
      const store1 = new LocalCasBlobStore({
        rootDir: path.join(dataDir, 'cas-1'),
        remoteSync: makeTrackedRemoteAdapter(new Map(), { delayMs: 5 }).adapter,
      });
      const res1 = await execute(
        makeTurn({ turnId: 'turn-r67-missing-ref', actorId: 'w-err', blobRefs: [missingRef] }),
        { actorId: 'w-err', sessionId: 'node:r67:err1' },
        new AbortController().signal,
        store1,
      );
      assert.equal(res1.outcome, 'error');
      assert.equal(res1.error, `remote_cas_blob_missing:${missingRef}`);
      assert.equal(res1.telemetry?.exitAttribution, 'blob_missing');

      const missingFileSha = computeSha256(Buffer.from('missing-manifest-file', 'utf8'));
      const manifestMissingFile = Buffer.from(
        JSON.stringify({ prompt: 'hi', files: [{ path: 'a.txt', sha256: missingFileSha }] }),
        'utf8',
      );
      const manifestMissingFileSha = computeSha256(manifestMissingFile);
      const store2 = new LocalCasBlobStore({
        rootDir: path.join(dataDir, 'cas-2'),
        remoteSync: makeTrackedRemoteAdapter(new Map([[manifestMissingFileSha, manifestMissingFile]]), { delayMs: 5 })
          .adapter,
      });
      const res2 = await execute(
        makeTurn({
          turnId: 'turn-r67-missing-file',
          actorId: 'w-err',
          inputManifestSha256: manifestMissingFileSha,
        }),
        { actorId: 'w-err', sessionId: 'node:r67:err2' },
        new AbortController().signal,
        store2,
      );
      assert.equal(res2.outcome, 'error');
      assert.equal(res2.error, `remote_cas_blob_missing:${missingFileSha}`);
      assert.equal(res2.telemetry?.exitAttribution, 'manifest_file_blob_missing');

      const missingAttSha = computeSha256(Buffer.from('missing-att', 'utf8'));
      const manifestMissingAtt = Buffer.from(
        JSON.stringify({ prompt: 'hi', attachments: [{ kind: 'file', name: 'x.bin', sha256: missingAttSha }] }),
        'utf8',
      );
      const manifestMissingAttSha = computeSha256(manifestMissingAtt);
      const store3 = new LocalCasBlobStore({
        rootDir: path.join(dataDir, 'cas-3'),
        remoteSync: makeTrackedRemoteAdapter(new Map([[manifestMissingAttSha, manifestMissingAtt]]), { delayMs: 5 })
          .adapter,
      });
      const res3 = await execute(
        makeTurn({
          turnId: 'turn-r67-missing-att',
          actorId: 'w-err',
          inputManifestSha256: manifestMissingAttSha,
        }),
        { actorId: 'w-err', sessionId: 'node:r67:err3' },
        new AbortController().signal,
        store3,
      );
      assert.equal(res3.outcome, 'error');
      assert.equal(res3.error, 'remote_cas_attachment_missing');

      const { blobs: slowBlobs, shas: slowShas } = makePayloads('slow', 8);
      const cancelController = new AbortController();
      let started = 0;
      const slowTracked = makeTrackedRemoteAdapter(slowBlobs, {
        delayMs: 200,
        onPullStart: () => {
          started++;
          if (started === 2 && !cancelController.signal.aborted) {
            cancelController.abort('cancelled_mid_materialize');
          }
        },
      });
      const store4 = new LocalCasBlobStore({
        rootDir: path.join(dataDir, 'cas-4'),
        remoteSync: slowTracked.adapter,
      });
      const res4 = await execute(
        makeTurn({
          turnId: 'turn-r67-cancel',
          actorId: 'w-err',
          blobRefs: slowShas,
        }),
        { actorId: 'w-err', sessionId: 'node:r67:cancel' },
        cancelController.signal,
        store4,
      );
      assert.equal(res4.outcome, 'cancelled');
      assert.equal(res4.error, 'cancelled_mid_materialize');
      assert.equal(driverRan, false);
    });
  });

  describe('RemoteCasTurnTransportAdapter.prepareTurn streaming hydration', () => {
    it('hydrates missing blobs directly to disk via pullToFile without invoking pull/pullMany or retaining payload Buffers', async (t) => {
      const casDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4867-prepare-turn-stream-'));
      t.after(() => fs.rmSync(casDir, { recursive: true, force: true }));
      const items = Array.from({ length: 10 }, (_, i) => {
        const data = Buffer.alloc(512 * 1024, (i + 7) & 0xff);
        data.writeUInt32BE(i, 0);
        return { sha: computeSha256(data), data };
      });
      const bySha = new Map(items.map((x) => [x.sha, x.data]));

      const httpAdapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid',
        pullConcurrency: 4,
        maxRetries: 0,
        fetchImpl: async (url) => {
          const sha = String(url).split('/').pop()!;
          const data = bySha.get(sha);
          if (!data) return new Response('not found', { status: 404 });
          let offset = 0;
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset >= data.byteLength) {
                controller.close();
                return;
              }
              const end = Math.min(offset + 64 * 1024, data.byteLength);
              controller.enqueue(Uint8Array.from(data.subarray(offset, end)));
              offset = end;
            },
          }), { status: 200, headers: { 'content-length': String(data.byteLength) } });
        },
      });

      let pullCalls = 0;
      let pullManyCalls = 0;
      let pullToFileCalls = 0;
      const origPull = httpAdapter.pull.bind(httpAdapter);
      const origPullMany = httpAdapter.pullMany.bind(httpAdapter);
      const origPullToFile = httpAdapter.pullToFile.bind(httpAdapter);
      httpAdapter.pull = async (...args) => {
        pullCalls += 1;
        return origPull(...args);
      };
      httpAdapter.pullMany = async (...args) => {
        pullManyCalls += 1;
        return origPullMany(...args);
      };
      httpAdapter.pullToFile = async (...args) => {
        pullToFileCalls += 1;
        return origPullToFile(...args);
      };

      const store = new LocalCasBlobStore({ rootDir: casDir, remoteSync: httpAdapter, pullConcurrency: 4 });
      const localCached = store.putSync(Buffer.from('already-cached-before-prepare-turn'));

      const transport = new RemoteCasTurnTransportAdapter({
        blobStore: store,
        remoteSync: httpAdapter,
        nodeId: 'node-i4867-stream',
      });

      const prepared = await transport.prepareTurn(
        {
          type: 'turn.assign',
          turnId: 'turn-i4867-hydrate',
          leaseEpoch: 1,
          agentType: 'codex',
          blobRefs: [localCached.sha256, ...items.map((x) => x.sha)],
        },
        new AbortController().signal,
      );

      assert.equal(pullCalls, 0, 'prepareTurn must not call buffered pull() when pullToFile() is available');
      assert.equal(pullManyCalls, 0, 'prepareTurn must not call buffered pullMany()');
      assert.equal(pullToFileCalls, items.length, 'prepareTurn must stream only missing blobs directly to disk');
      assert.equal(prepared.hydratedBlobPaths?.size, items.length + 1);
      assert.equal(prepared.hydratedBlobPaths?.get(localCached.sha256), localCached.localPath);
      for (const item of items) {
        const localPath = prepared.hydratedBlobPaths?.get(item.sha);
        assert.ok(localPath && fs.existsSync(localPath), `expected hydrated file on disk for ${item.sha}`);
        assert.deepEqual(store.getSync(item.sha)?.data, item.data);
      }
    });
  });

  describe('Remote delegation effort, goals, and subagents end-to-end parity', () => {
    it('GatewayNodeTurnDispatcher -> validateFrame -> createDefaultRemoteCasTurnExecutor -> built-in codex driver preserves low/high/xhigh/persistent/goals/subagents and Turn-2 inheritance', async (t) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-effort-e2e-'));
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

      const dbPath = path.join(tmp, 'state.db');
      const workDir = path.join(tmp, 'work');
      const casDir = path.join(tmp, 'cas');
      const nodeDataDir = path.join(tmp, 'node-data');
      const binDir = path.join(tmp, 'bin');
      fs.mkdirSync(workDir, { recursive: true });
      fs.mkdirSync(casDir, { recursive: true });
      fs.mkdirSync(nodeDataDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(workDir, 'README.md'), 'hello\n');
      const codexBin = path.join(binDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
      fs.writeFileSync(codexBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });

      const kdb = openKernelDb(dbPath);
      t.after(() => kdb.close());
      const cas = new LocalCasBlobStore({ rootDir: casDir });
      const nowMs = 2_000_000;

      kdb.inTransaction(() => {
        const insActor = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, workspace_json, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, 0, NULL, ?)`,
        );
        insActor.run('agent1', 'root', 'Master', 'agy/gemini-4-neon', workDir, nowMs);
        for (const id of ['w-low', 'w-high', 'w-xhigh', 'w-persistent', 'w-goals-sub', 'w-turn2', 'w-settings-default']) {
          insActor.run(id, 'worker', id, 'delegate:codex/gpt-5.4', workDir, nowMs);
        }
        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, 'now', ?, ?, ?)`,
        );
        const common = { cli: 'codex', goal: 'audit parity', preferredNodeId: 'node-remote-1', timeoutMs: 900_000, sandboxMode: 'full_access' };
        insInbox.run('w-low', 'agent1', 'delegate', JSON.stringify({ ...common, effort: 'low' }), nowMs - 70, null, nowMs - 70);
        insInbox.run('w-high', 'agent1', 'delegate', JSON.stringify({ ...common, effort: 'high' }), nowMs - 60, null, nowMs - 60);
        insInbox.run('w-xhigh', 'agent1', 'delegate', JSON.stringify({ ...common, effort: 'xhigh' }), nowMs - 50, null, nowMs - 50);
        insInbox.run('w-persistent', 'agent1', 'delegate', JSON.stringify({ cli: 'codex', goal: 'audit parity', preferredNodeId: 'node-remote-1', effort: 'persistent', sandboxMode: 'full_access' }), nowMs - 40, null, nowMs - 40);
        insInbox.run('w-goals-sub', 'agent1', 'delegate', JSON.stringify({ ...common, effort: 'high', goals: true, subagents: false }), nowMs - 30, null, nowMs - 30);
        // Turn 2 follow-up inheriting Turn 1 effort + goals
        insInbox.run('w-turn2', 'agent1', 'delegate', JSON.stringify({ ...common, effort: 'xhigh', goals: true }), nowMs - 500, nowMs - 400, nowMs - 500);
        insInbox.run('w-turn2', 'agent1', 'message', JSON.stringify({ body: 'follow up turn 2' }), nowMs - 20, null, nowMs - 20);
        // Worker without explicit effort falls back to workspace settings.reasoningEffort
        insInbox.run('w-settings-default', 'agent1', 'delegate', JSON.stringify(common), nowMs - 10, null, nowMs - 10);
      });

      const remoteNode: RegisteredNodeState = {
        nodeId: 'node-remote-1',
        os: process.platform,
        arch: process.arch,
        transportMode: 'remote-cas',
        placement: 'desktop',
        status: 'online',
        connected: true,
        sessionId: 'sess-1',
        connectedAt: nowMs - 1_000,
        lastSeenAt: nowMs,
        features: ['remote-turn-policy', 'sandbox:codex:read_only', 'sandbox:codex:workspace_write', 'sandbox:codex:full_access'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 16, availableConcurrency: 16, health: 'healthy', sandboxModes: ['read_only', 'workspace_write', 'full_access'] }],
      };
      const dispatchedFrames: TurnAssignFrame[] = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: {
          connectedNodeIds: () => ['node-remote-1'],
          listNodes: () => [remoteNode],
          getNode: (id) => (id === 'node-remote-1' ? remoteNode : null),
          getTurnLease: () => null,
          dispatchTurn: (_nodeId, input) => {
            const wire = validateFrame({
              type: 'turn.assign',
              leaseEpoch: 1,
              ts: nowMs,
              ...input,
            }) as TurnAssignFrame;
            dispatchedFrames.push(wire);
            return {
              ok: true,
              lease: {
                turnId: wire.turnId,
                nodeId: 'node-remote-1',
                leaseEpoch: 1,
                state: 'assigned',
                assignedAt: nowMs,
              },
            };
          },
        },
        store: {
          db: kdb.raw,
          getSettings: () => ({ reasoningEffort: 'medium' }),
        },
        workspaceStore: { cas, excluded: [] },
        putInputManifest: async (bytes) => cas.putSync(bytes).sha256,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'turn.acquire') {
            return { ok: true, leaseEpoch: 1, claimedInboxSeqs: req.inboxSeqs } as T;
          }
          return { ok: true } as T;
        },
        now: () => nowMs,
        env: {},
      });

      const count = await dispatcher.tickOnce();
      assert.equal(count, 7);
      await dispatcher.stop();

      const frameByActor = new Map(dispatchedFrames.map((f) => [f.actorId!, f]));
      assert.equal(frameByActor.get('w-low')!.effort, 'low');
      assert.equal(frameByActor.get('w-high')!.effort, 'high');
      assert.equal(frameByActor.get('w-xhigh')!.effort, 'xhigh');
      assert.equal(frameByActor.get('w-persistent')!.effort, 'persistent');
      assert.equal(frameByActor.get('w-persistent')!.goals, undefined);
      assert.equal(frameByActor.get('w-persistent')!.timeoutMs, 3_600_000);
      assert.equal(frameByActor.get('w-goals-sub')!.effort, 'high');
      assert.equal(frameByActor.get('w-goals-sub')!.goals, true);
      assert.equal(frameByActor.get('w-goals-sub')!.subagents, false);
      assert.equal(frameByActor.get('w-turn2')!.effort, 'xhigh');
      assert.equal(frameByActor.get('w-turn2')!.goals, true);
      assert.equal(frameByActor.get('w-settings-default')!.effort, 'medium');

      // Manifests for low, high, xhigh carry distinct effort fields and digests.
      const manifestOf = (actorId: string) =>
        JSON.parse(cas.getSync(frameByActor.get(actorId)!.inputManifestSha256!)!.data.toString('utf8')) as Record<string, unknown>;
      assert.equal(manifestOf('w-low').effort, 'low');
      assert.equal(manifestOf('w-high').effort, 'high');
      assert.equal(manifestOf('w-xhigh').effort, 'xhigh');
      assert.notEqual(frameByActor.get('w-low')!.inputManifestSha256, frameByActor.get('w-high')!.inputManifestSha256);
      assert.notEqual(frameByActor.get('w-high')!.inputManifestSha256, frameByActor.get('w-xhigh')!.inputManifestSha256);

      // Execute each dispatched frame through the real remote-cas turn executor + built-in codex driver.
      const capturedByActor = new Map<string, { args: readonly string[]; timeoutMs: number }>();
      let currentActor = '';
      const probe: RuntimeCommandProbe = async (_bin, args, opts) => {
        capturedByActor.set(currentActor, { args: [...args], timeoutMs: opts.timeoutMs });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `done:${currentActor}` } }),
          stderr: '',
        };
      };
      const executor = createDefaultRemoteCasTurnExecutor({
        nodeId: 'node-remote-1',
        dataDir: nodeDataDir,
        env: { PATH: binDir, HOME: tmp, ...(process.platform === 'win32' ? { PATHEXT: '.EXE' } : {}) },
        capabilitiesConfigPath: false,
        runCommand: probe,
      });

      for (const actorId of ['w-low', 'w-high', 'w-xhigh', 'w-persistent', 'w-goals-sub', 'w-turn2', 'w-settings-default']) {
        currentActor = actorId;
        const frame = frameByActor.get(actorId)!;
        const outcome = await executor(frame, { workDir: nodeDataDir }, new AbortController().signal, cas);
        assert.equal(outcome.outcome, 'ok', `${actorId} failed: ${outcome.error ?? ''}`);
      }

      const lowCall = capturedByActor.get('w-low')!;
      const highCall = capturedByActor.get('w-high')!;
      const xhighCall = capturedByActor.get('w-xhigh')!;
      const persistentCall = capturedByActor.get('w-persistent')!;
      const goalsSubCall = capturedByActor.get('w-goals-sub')!;
      const turn2Call = capturedByActor.get('w-turn2')!;
      const settingsCall = capturedByActor.get('w-settings-default')!;

      assert.ok(lowCall.args.includes('model_reasoning_effort="low"'));
      assert.ok(highCall.args.includes('model_reasoning_effort="high"'));
      assert.ok(xhighCall.args.includes('model_reasoning_effort="xhigh"'));
      assert.equal(lowCall.timeoutMs, 900_000);
      assert.equal(highCall.timeoutMs, 900_000);
      assert.equal(xhighCall.timeoutMs, 900_000);
      assert.ok(lowCall.args.includes('--model') && lowCall.args[lowCall.args.indexOf('--model') + 1] === 'gpt-5.4');
      assert.notDeepEqual(lowCall.args, highCall.args);
      assert.notDeepEqual(highCall.args, xhighCall.args);

      assert.ok(persistentCall.args.includes('model_reasoning_effort="persistent"'));
      assert.equal(persistentCall.args.includes('features.goals=true'), false);
      assert.equal(persistentCall.timeoutMs, 3_600_000);

      assert.ok(goalsSubCall.args.includes('model_reasoning_effort="high"'));
      assert.ok(goalsSubCall.args.includes('features.goals=true'));
      assert.ok(goalsSubCall.args.includes('--no-subagents'));

      assert.ok(turn2Call.args.includes('model_reasoning_effort="xhigh"'));
      assert.ok(turn2Call.args.includes('features.goals=true'));

      assert.ok(settingsCall.args.includes('model_reasoning_effort="medium"'));
    });
  });
});

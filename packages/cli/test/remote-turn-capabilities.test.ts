import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { NodeRegistry, openKernelDb } from '../../kernel/src/index.ts';
import {
  ControlPlaneWssServer,
  DOCTOR_EXIT_CODES,
  createDefaultRuntimeDriverRegistry,
  runNodeDoctor,
  type RuntimeCommandProbe,
} from '../../node/src/index.ts';
import { startNodeDaemon } from '../src/node-daemon.ts';
import {
  discoverRemoteTurnCapabilities,
  isRemoteDriverEvidenceReady,
} from '../src/remote-turn-capabilities.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

function makeAuthProbe(auth: { codex: boolean; agy: boolean }): RuntimeCommandProbe {
  return async (bin, args) => {
    const name = path.basename(bin).toLowerCase();
    if (args[0] === '--version') {
      if (name.startsWith('codex')) return { exitCode: 0, stdout: 'codex-cli 0.179.0\n', stderr: '' };
      if (name.startsWith('agy')) return { exitCode: 0, stdout: 'agy 1.5.25\n', stderr: '' };
    }
    if (name.startsWith('codex') && args[0] === 'login' && args[1] === 'status') {
      return auth.codex
        ? { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }
        : { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
    }
    if (name.startsWith('agy') && args[0] === 'models') {
      return auth.agy
        ? { exitCode: 0, stdout: 'gemini-2.5-pro\tavailable\n', stderr: '' }
        : { exitCode: 1, stdout: '', stderr: 'Not logged in. Please sign in.\n' };
    }
    return { exitCode: 1, stdout: '', stderr: `unexpected probe: ${name} ${args.join(' ')}` };
  };
}

describe('discoverRemoteTurnCapabilities and remote-cas auth readiness', () => {
  const tmp = createTempDirTracker();
  afterEach(() => tmp.cleanup());

  it('filters unauthenticated CLIs while preserving authenticated ones and keeping leaf node doctor accurate', async () => {
    const homeDir = tmp.makeDir('leaf-cap-auth-');
    fs.writeFileSync(path.join(homeDir, 'codex.cmd'), '@exit /b 0');
    fs.writeFileSync(path.join(homeDir, 'agy.cmd'), '@exit /b 0');

    const registry = createDefaultRuntimeDriverRegistry();
    const env = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      PATH: homeDir,
      OLLAMA_HOST: 'http://127.0.0.1:1',
      LMSTUDIO_HOST: 'http://127.0.0.1:1',
    };

    // 1. Both codex and agy unauthenticated -> neither is dispatch-ready.
    const bothUnauthed = await discoverRemoteTurnCapabilities(registry, {
      env,
      homeDir,
      platform: 'win32',
      runCommand: makeAuthProbe({ codex: false, agy: false }),
    });
    assert.deepEqual(bothUnauthed.drivers.map((d) => d.id), []);
    assert.ok(!bothUnauthed.features.some((f) => f.startsWith('sandbox:codex:') || f.startsWith('sandbox:agy:')));
    assert.deepEqual(
      bothUnauthed.unavailableDrivers.map((u) => ({
        id: u.driver.id,
        state: u.evidence?.state,
        reasonCode: u.evidence?.reasonCode,
      })),
      [
        { id: 'codex', state: 'needs_sign_in', reasonCode: 'AUTH_REQUIRED' },
        { id: 'agy', state: 'needs_sign_in', reasonCode: 'AUTH_REQUIRED' },
      ],
    );

    // `runNodeDoctor` still reports both unauthenticated CLIs accurately with exit code 12.
    const doctorReport = await runNodeDoctor({
      drivers: registry,
      dataDir: path.join(homeDir, '.leaf'),
      homeDir,
      env,
      platform: 'win32',
      localNodeState: 'running',
      runCommand: makeAuthProbe({ codex: false, agy: false }),
    });
    assert.equal(doctorReport.exitCode, DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED);
    assert.deepEqual(
      doctorReport.candidates.map((c) => ({ id: c.runtimeId, state: c.state, reasonCode: c.reasonCode })),
      [
        { id: 'codex', state: 'needs_sign_in', reasonCode: 'AUTH_REQUIRED' },
        { id: 'agy', state: 'needs_sign_in', reasonCode: 'AUTH_REQUIRED' },
      ],
    );

    // 2. Authenticated codex + unauthenticated agy -> only codex is dispatch-ready.
    const codexOnly = await discoverRemoteTurnCapabilities(registry, {
      env,
      homeDir,
      platform: 'win32',
      runCommand: makeAuthProbe({ codex: true, agy: false }),
    });
    assert.deepEqual(codexOnly.drivers.map((d) => d.id), ['codex']);
    assert.ok(codexOnly.features.includes('sandbox:codex:workspace_write'));
    assert.ok(!codexOnly.features.some((f) => f.startsWith('sandbox:agy:')));
    assert.deepEqual(codexOnly.unavailableDrivers.map((u) => u.driver.id), ['agy']);

    // 3. Unauthenticated codex + authenticated agy -> only agy is dispatch-ready.
    const agyOnly = await discoverRemoteTurnCapabilities(registry, {
      env,
      homeDir,
      platform: 'win32',
      runCommand: makeAuthProbe({ codex: false, agy: true }),
    });
    assert.deepEqual(agyOnly.drivers.map((d) => d.id), ['agy']);
    assert.ok(agyOnly.features.some((f) => f.startsWith('sandbox:agy:')));
    assert.ok(!agyOnly.features.some((f) => f.startsWith('sandbox:codex:')));
    assert.deepEqual(agyOnly.unavailableDrivers.map((u) => u.driver.id), ['codex']);
  });

  it('isRemoteDriverEvidenceReady rejects needs_sign_in, unavailable, needs_selection, and AUTH_REQUIRED', () => {
    const base = { runtimeId: 'codex', checkedAt: Date.now(), inference: 'untested' as const };
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'verified' }), true);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'unverified', authenticated: true }), true);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'unverified' }), true);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'unverified', authenticated: false }), false);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'unverified', reasonCode: 'AUTH_REQUIRED' }), false);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'needs_sign_in', reasonCode: 'AUTH_REQUIRED' }), false);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'unavailable' }), false);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'needs_selection' }), false);
    assert.equal(isRemoteDriverEvidenceReady({ ...base, state: 'not_found' }), false);
    assert.equal(isRemoteDriverEvidenceReady(undefined), false);
  });

  it('startNodeDaemon does not advertise unauthenticated CLIs as healthy and NodeRegistry.selectNode skips them', async (t) => {
    const tmpDir = tmp.makeDir('leaf-daemon-unauthed-');
    fs.writeFileSync(path.join(tmpDir, 'codex.cmd'), '@exit /b 0');
    fs.writeFileSync(path.join(tmpDir, 'agy.cmd'), '@exit /b 0');

    const server = new ControlPlaneWssServer({
      nodeTokens: {
        'node-unauthed': 'tok-unauthed',
        'node-codex-authed': 'tok-authed',
      },
    });
    const { url } = await server.listen();
    t.after(() => server.close());

    const db = openKernelDb(path.join(tmpDir, 'kernel.sqlite'));
    t.after(() => db.close());
    const registry = new NodeRegistry(db);

    const env = {
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      PATH: tmpDir,
      OLLAMA_HOST: 'http://127.0.0.1:1',
      LMSTUDIO_HOST: 'http://127.0.0.1:1',
    };

    const skippedEvents: Array<Record<string, unknown>> = [];
    const dUnauthed = await startNodeDaemon({
      nodeId: 'node-unauthed',
      url,
      token: 'tok-unauthed',
      mode: 'remote-cas',
      placement: 'desktop',
      platform: 'win32',
      dataDir: path.join(tmpDir, 'd-unauthed'),
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: false,
      remoteTurnRuntimeDrivers: createDefaultRuntimeDriverRegistry(),
      remoteTurnCommandProbe: makeAuthProbe({ codex: false, agy: false }),
      emitLogs: false,
      onEvent: (ev) => {
        if (ev.event === 'node.runtimes_skipped') skippedEvents.push(ev);
      },
      env,
    });
    try {
      const node = server.getNode('node-unauthed');
      assert.ok(node);
      assert.deepEqual(node.runtimes, []);
      assert.ok(!node.features?.some((f) => f.startsWith('sandbox:codex:') || f.startsWith('sandbox:agy:')));
      assert.equal(skippedEvents.length, 1);

      registry.registerNode({
        nodeId: node.nodeId,
        os: node.os,
        arch: node.arch,
        placement: node.placement,
        runtimes: node.runtimes,
      });
      const selectOnlineNode = (agentType: string) => {
        const match = registry
          .listNodes({ status: 'online' })
          .nodes.find((n) =>
            n.runtimes.some(
              (rt) => rt.agentType === agentType && rt.health === 'healthy' && rt.availableConcurrency > 0,
            ),
          );
        return match
          ? ({ ok: true as const, node: match })
          : ({ ok: false as const, reason: 'no_eligible_node' as const });
      };
      assert.deepEqual(
        selectOnlineNode('codex'),
        { ok: false, reason: 'no_eligible_node' },
      );
      assert.deepEqual(
        selectOnlineNode('agy'),
        { ok: false, reason: 'no_eligible_node' },
      );
    } finally {
      await dUnauthed.stop('test_done');
    }

    const dAuthed = await startNodeDaemon({
      nodeId: 'node-codex-authed',
      url,
      token: 'tok-authed',
      mode: 'remote-cas',
      placement: 'desktop',
      platform: 'win32',
      dataDir: path.join(tmpDir, 'd-authed'),
      runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: false,
      remoteTurnRuntimeDrivers: createDefaultRuntimeDriverRegistry(),
      remoteTurnCommandProbe: makeAuthProbe({ codex: true, agy: false }),
      emitLogs: false,
      env,
    });
    try {
      const node = server.getNode('node-codex-authed');
      assert.ok(node);
      assert.deepEqual(node.runtimes.map((rt) => ({ agentType: rt.agentType, health: rt.health, avail: rt.availableConcurrency })), [
        { agentType: 'codex', health: 'healthy', avail: 2 },
      ]);

      registry.registerNode({
        nodeId: node.nodeId,
        os: node.os,
        arch: node.arch,
        placement: node.placement,
        runtimes: node.runtimes,
      });
      const selectOnlineNode = (agentType: string) => {
        const match = registry
          .listNodes({ status: 'online' })
          .nodes.find((n) =>
            n.runtimes.some(
              (rt) => rt.agentType === agentType && rt.health === 'healthy' && rt.availableConcurrency > 0,
            ),
          );
        return match
          ? ({ ok: true as const, node: match })
          : ({ ok: false as const, reason: 'no_eligible_node' as const });
      };
      const codexSel = selectOnlineNode('codex');
      assert.equal(codexSel.ok, true);
      if (codexSel.ok) assert.equal(codexSel.node.nodeId, 'node-codex-authed');
      assert.deepEqual(
        selectOnlineNode('agy'),
        { ok: false, reason: 'no_eligible_node' },
      );
    } finally {
      await dAuthed.stop('test_done');
    }
  });
});

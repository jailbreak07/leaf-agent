import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startGateway } from '../../../../packages/gateway/src/index.ts';
import { KernelServer, openKernelDb } from '../../../../packages/kernel/src/index.ts';
import { saveNodeCapabilitiesConfig, type NodeCapabilitiesConfig } from '../../../../packages/node/src/index.ts';
import { resolveDesktopIpcEndpoint } from '../../src/index.ts';
import { makeTempDirSync } from './tmp.ts';

export async function startRealControlPlane(opts?: {
  prefix?: string;
  passphrase?: string;
  defaultDeviceLabel?: string;
}) {
  const prefix = opts?.prefix ?? 'leaf-desktop-cp-';
  const passphrase = opts?.passphrase ?? 'desktop-test-passphrase';
  const defaultDeviceLabel = opts?.defaultDeviceLabel ?? 'Desktop-Sidecar';
  // Keep setup failures (including login) from leaking a listening control plane.
  await using setup = new AsyncDisposableStack();
  const dir = makeTempDirSync(prefix);
  setup.defer(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const v4Dir = path.join(dir, 'v4');
  const dbPath = path.join(v4Dir, 'state.db');
  const tracesDir = path.join(v4Dir, 'traces');
  const socketPath = resolveDesktopIpcEndpoint({
    explicit: path.join(dir, 'kernel.sock'),
    role: 'sidecar',
  }).address;
  fs.mkdirSync(tracesDir, { recursive: true });

  const db = openKernelDb(dbPath);
  setup.defer(() => db.close());
  const kernel = new KernelServer(db, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
  });
  setup.defer(() => kernel.close());
  await kernel.start();

  const gateway = await startGateway({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    socketPath,
    tracesDir,
    settingsPath: path.join(v4Dir, 'settings.json'),
    consoleDistDir: null,
    authPassphrase: passphrase,
    requireAuth: true,
    autoDiscoverPlugins: false,
    env: {},
  });

  setup.defer(() => gateway.close());
  const addr = gateway.address();
  const loginRes = await fetch(`${addr.url}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase }),
  });
  assert.equal(loginRes.status, 200);
  const { token: sessionToken } = (await loginRes.json()) as { token: string };

  const mintPairingCode = async (deviceLabel = defaultDeviceLabel): Promise<string> => {
    const res = await fetch(`${addr.url}/api/nodes/pair/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify({ deviceLabel, ttlMs: 120_000 }),
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { code: string }).code;
  };

  const cleanup = setup.move();
  return {
    dir,
    db,
    kernel,
    gateway,
    baseUrl: addr.url,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
    mintPairingCode,
    close: () => cleanup.disposeAsync(),
  };
}

export function seedPersistedCodexCapabilities(
  configPath: string,
  manifestRev = 3,
): NodeCapabilitiesConfig {
  const cfg: NodeCapabilitiesConfig = {
    schemaVersion: 1,
    updatedAt: 1_766_600_000_000,
    manifestRev,
    maxConcurrency: 2,
    tiers: {
      tier1Safe: true,
      tier2LocalCredentials: true,
      tier3PrimaryBrowser: false,
      tier4DesktopControl: false,
    },
    enabledCapabilities: ['cli:codex', `platform:${process.platform}`],
    summary: {
      codingClis: [
        {
          id: 'codex',
          found: true,
          hasCredentialFile: true,
          authStatus: 'authenticated',
        },
      ],
      localModels: [],
      desktopCapabilities: [],
    },
  };
  saveNodeCapabilitiesConfig(cfg, { configPath });
  return cfg;
}

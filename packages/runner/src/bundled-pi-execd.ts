import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { isContainerIsolatedBoundary, isExplicitStrictSandboxRequested, resolveIpcEndpoint } from '../../platform/src/index.ts';
import { parseHostSandboxMode } from './host-turn-bootstrap.ts';
import { createExecdClient, createExecdDaemon } from '../../execd/src/index.ts';

// Inline and bare-host CLI installations have no external execd. Keep one
// authenticated private endpoint per runner, only for controlled Pi turns.
// The host owns GC. A second daemon must never sweep another runner's state.
export async function startBundledPiExecd(host: {
  dataDir: string;
  socketPath: string;
  dbPath: string;
  env: NodeJS.ProcessEnv;
}) {
  const dir = await mkdtemp(path.join(host.dataDir, 'pi-execd-'));
  const authToken = randomBytes(32).toString('hex');
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\leaf-pi-' + randomBytes(16).toString('hex')
    : resolveIpcEndpoint({
      explicit: path.join(dir, 'execd.sock'),
      dataDir: host.dataDir,
      role: 'execd',
      tmpDir: host.env.TMPDIR,
    }).address;
  const env: NodeJS.ProcessEnv = {
    ...host.env,
    LEAF_DATA_DIR: host.dataDir, LEAF_STATE_DB: host.dbPath,
    LEAF_KERNEL_SOCK: host.socketPath, LEAF_KERNEL_SOCKET: host.socketPath,
  };
  try {
    const daemon = createExecdDaemon({
      socketPath, authToken, socketMode: 0o600, env,
      sandboxMode: isExplicitStrictSandboxRequested(env) ? 'strict'
        : parseHostSandboxMode(env.LEAF_SANDBOX_MODE,
            isContainerIsolatedBoundary(env) || env.LEAF_MODE === 'server' ? 'lightweight' : 'local'),
      worktreeGc: false, delegateHomeGcIntervalMs: 0,
      admissionOptions: { stateFilePath: path.join(dir, 'admission.json') },
      backgroundTaskOptions: { stateFilePath: path.join(dir, 'tasks.json') },
      log: () => {},
    });
    try {
      await daemon.start();
      const client = createExecdClient({ socketPath: daemon.socketPath, authToken, env });
      return {
        client,
        async close(deadline?: number) {
          await client.close().catch(() => {});
          await daemon.close('shutdown', deadline);
          await rm(dir, { recursive: true, force: true });
        },
      };
    } catch (err) {
      await daemon.close().catch(() => {});
      throw err;
    }
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

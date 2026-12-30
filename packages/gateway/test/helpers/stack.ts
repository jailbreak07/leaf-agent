import fs from 'node:fs';
import path from 'node:path';
import { KernelServer, openKernelDb, type KernelDb, type KernelServerOptions } from '../../../kernel/src/index.ts';
import { resolveIpcEndpoint, scrubLiveLeafEnv } from '../../../platform/src/index.ts';
import { GatewayServer, type GatewayServerOptions } from '../../src/index.ts';
import { makeTmpDir } from './tmp.ts';

export interface GatewayStackPaths {
  dir: string;
  tmpDir: string;
  dbPath: string;
  tracesDir: string;
  uploadsDir: string;
  settingsPath: string;
  workDir: string;
  socketPath: string;
}

export interface StartGatewayStackOptions {
  prefix?: string;
  dir?: string;
  dbName?: string;
  tracesName?: string;
  settingsName?: string;
  socketName?: string;
  createWorkDir?: boolean;
  seed?: (db: KernelDb, paths: GatewayStackPaths) => void;
  kernelOptions?: Omit<KernelServerOptions, 'socketPath'> & { socketPath?: string };
  gatewayOptions?:
    | Partial<GatewayServerOptions>
    | ((paths: GatewayStackPaths) => Partial<GatewayServerOptions>);
}

export interface GatewayStackHandle extends GatewayStackPaths {
  db: KernelDb;
  kernel: KernelServer;
  gateway: GatewayServer;
  baseUrl: string;
  wsUrl: string;
  port: number;
  cleanup: () => Promise<void>;
}

export async function startGatewayStack(
  opts: StartGatewayStackOptions = {},
): Promise<GatewayStackHandle> {
  const dir = opts.dir ?? makeTmpDir(opts.prefix ?? 'leaf-gw-test-');
  const dbPath = path.join(dir, opts.dbName ?? 'state.db');
  const tracesDir = path.join(dir, opts.tracesName ?? 'traces');
  const uploadsDir = path.join(dir, 'uploads');
  const settingsPath = path.join(dir, opts.settingsName ?? 'settings.json');
  const workDir = path.join(dir, 'work');
  const socketPath = resolveIpcEndpoint({
    explicit: opts.kernelOptions?.socketPath ?? path.join(dir, opts.socketName ?? 'kernel.sock'),
    dataDir: dir, role: 'kernel',
  }).address;

  fs.mkdirSync(tracesDir, { recursive: true });
  if (opts.createWorkDir) {
    fs.mkdirSync(workDir, { recursive: true });
  }

  const paths: GatewayStackPaths = {
    dir,
    tmpDir: dir,
    dbPath,
    tracesDir,
    uploadsDir,
    settingsPath,
    workDir,
    socketPath,
  };

  const db = openKernelDb(dbPath, { env: opts.kernelOptions?.env });
  if (opts.seed) {
    opts.seed(db, paths);
  }

  const baseEnv: NodeJS.ProcessEnv = {
    ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']),
    LEAF_DATA_DIR: dir,
  };

  const kernel = new KernelServer(db, {
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env: baseEnv,
    ...opts.kernelOptions,
    socketPath,
  });
  await kernel.start();

  const gatewayOptions =
    typeof opts.gatewayOptions === 'function' ? opts.gatewayOptions(paths) : (opts.gatewayOptions ?? {});

  const gateway = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    uploadsDir,
    settingsPath,
    socketPath,
    ...(opts.createWorkDir ? { workFileRoots: [workDir] } : {}),
    consoleDistDir: null,
    autoDiscoverPlugins: false,
    env: baseEnv,
    ...gatewayOptions,
  });
  const addr = await gateway.start();

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await gateway.close().catch(() => {});
    await kernel.close().catch(() => {});
    try {
      db.close();
    } catch {
      // ignore double-close
    }
    if (!opts.dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  return {
    ...paths,
    db,
    kernel,
    gateway,
    baseUrl: addr.url,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
    port: addr.port,
    cleanup,
  };
}

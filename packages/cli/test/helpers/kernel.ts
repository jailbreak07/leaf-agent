import fs from 'node:fs';
import path from 'node:path';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
  type KernelServerOptions,
} from '../../../kernel/src/index.ts';
import { cleanCtxTestEnv } from './clean-ctx-env.ts';
import { makeTmpDir } from './tmp.ts';

export interface StartCtxKernelOptions {
  dir?: string;
  prefix?: string;
  serverOptions?: Partial<Omit<KernelServerOptions, 'socketPath' | 'tracesDir'>>;
  actors?: Array<Record<string, unknown>>;
}

export interface CtxKernelHarness {
  dir: string;
  dbPath: string;
  tracesDir: string;
  sockPath: string;
  socketPath: string;
  kdb: KernelDb;
  db: KernelDb;
  server: KernelServer;
  client: KernelClient;
  envFor: (actorId?: string, extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  close: () => Promise<void>;
}

export async function startCtxKernel(
  opts: StartCtxKernelOptions = {},
): Promise<CtxKernelHarness> {
  const dir = opts.dir ?? makeTmpDir(opts.prefix ?? 'leaf-cli-kernel-');
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const sockPath = path.join(dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });

  const kdb = openKernelDb(dbPath);
  const defaultServerEnv = opts.serverOptions?.env ?? cleanCtxTestEnv();
  const defaultAuthToken =
    opts.serverOptions?.authToken !== undefined
      ? opts.serverOptions.authToken
      : opts.serverOptions?.env !== undefined
        ? undefined
        : null;
  const server = new KernelServer(kdb, {
    socketPath: sockPath,
    tracesDir,
    env: defaultServerEnv,
    ...(defaultAuthToken !== undefined ? { authToken: defaultAuthToken } : {}),
    ...opts.serverOptions,
  });
  await server.start();
  const client = new KernelClient(sockPath, {
    env: defaultServerEnv,
    ...(defaultAuthToken !== undefined ? { authToken: defaultAuthToken } : {}),
  });
  await client.connect();

  if (opts.actors) {
    for (const actor of opts.actors) {
      await client.request({ op: 'actor.upsert', actor } as Parameters<KernelClient['request']>[0]);
    }
  }

  const envFor = (actorId = 'root', extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
    cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_ACTOR_ID: actorId,
      ...extra,
    });

  return {
    dir,
    dbPath,
    tracesDir,
    sockPath,
    socketPath: sockPath,
    kdb,
    db: kdb,
    server,
    client,
    envFor,
    close: async () => {
      await client.close();
      await server.close();
      kdb.close();
    },
  };
}

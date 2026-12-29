import fs from 'node:fs';
import path from 'node:path';
import { KernelClient, KernelServer, openKernelDb, type KernelServerOptions } from '../../../kernel/src/index.ts';
import { ReadOnlyLocalStore } from '../../../store/src/index.ts';
import { BoundaryClient } from '../../src/index.ts';
import { makeTmpDir } from './tmp.ts';

export function createTestStore(prefix = 'leaf-runner-store-') {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const db = openKernelDb(dbPath);
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  return {
    dir,
    dbPath,
    tracesDir,
    db,
    store,
    cleanup: () => {
      store.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function createKernelWithClient(
  prefix: string,
  serverOpts: Partial<KernelServerOptions> = {},
) {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const sockPath = path.join(dir, 'kernel.sock');
  const tracesDir = path.join(dir, 'traces');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, {
    socketPath: sockPath,
    tracesDir,
    groupCommitMs: 2,
    ...serverOpts,
  });
  await server.start();
  const kClient = new KernelClient(sockPath);
  await kClient.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  return {
    dir,
    workDir,
    dbPath,
    sockPath,
    tracesDir,
    db,
    server,
    kClient,
    store,
    cleanup: async () => {
      store.close();
      await kClient.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function createTestKernel(
  prefix: string,
  serverOpts: Partial<KernelServerOptions> = {},
) {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const sockPath = path.join(dir, 'kernel.sock');
  const tracesDir = path.join(dir, 'traces');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, {
    socketPath: sockPath,
    tracesDir,
    groupCommitMs: 2,
    ...serverOpts,
  });
  await server.start();
  const client = new BoundaryClient(sockPath);
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  return {
    dir,
    workDir,
    dbPath,
    sockPath,
    tracesDir,
    db,
    server,
    client,
    store,
    cleanup: async () => {
      store.close();
      await client.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

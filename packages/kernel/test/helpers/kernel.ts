import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
  type KernelServerOptions,
} from '../../src/index.ts';
import type { KernelHandlerContext } from '../../src/protocol/handlers/handler-context.ts';
import { prepareKernelStatements } from '../../src/protocol/statements.ts';
import { createTempEnv, makeTmpDir } from './tmp.ts';

export interface TempKernelDbHandle {
  dir: string;
  dbPath: string;
  db: KernelDb;
  cleanup: () => void;
}

export function openTempKernelDb(prefix = 'leaf-kernel-db-'): TempKernelDbHandle {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const db = openKernelDb(dbPath);
  let cleaned = false;
  return {
    dir,
    dbPath,
    db,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        db.close();
      } catch {
        // ignore double-close
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface StartTestKernelOptions {
  dir?: string;
  prefix?: string;
  connectClient?: boolean;
  seed?: (db: KernelDb, env: { dir: string; dbPath: string; tracesDir: string; sockPath: string }) => void;
  serverOptions?: Omit<KernelServerOptions, 'socketPath'> & { socketPath?: string };
}

export interface TestKernelHandle {
  dir: string;
  dbPath: string;
  tracesDir: string;
  sockPath: string;
  db: KernelDb;
  server: KernelServer;
  client: KernelClient;
  connectClient: () => Promise<KernelClient>;
  cleanup: () => Promise<void>;
}

export async function startTestKernel(opts: StartTestKernelOptions = {}): Promise<TestKernelHandle> {
  const env = opts.dir
    ? (() => {
        const dir = opts.dir;
        const dbPath = path.join(dir, 'state.db');
        const tracesDir = path.join(dir, 'traces');
        const sockPath = path.join(dir, 'kernel.sock');
        fs.mkdirSync(tracesDir, { recursive: true });
        return { dir, dbPath, tracesDir, sockPath };
      })()
    : createTempEnv(opts.prefix ?? 'leaf-kernel-test-');

  const db = openKernelDb(env.dbPath);
  if (opts.seed) {
    opts.seed(db, env);
  }

  const defaultAuthToken =
    opts.serverOptions?.authToken !== undefined
      ? opts.serverOptions.authToken
      : opts.serverOptions?.env !== undefined
        ? undefined
        : null;
  const server = new KernelServer(db, {
    tracesDir: env.tracesDir,
    groupCommitMs: 2,
    idleSweepIntervalMs: 0,
    walCheckpointIntervalMs: 0,
    casGcIntervalMs: 0,
    ...(defaultAuthToken !== undefined ? { authToken: defaultAuthToken } : {}),
    ...opts.serverOptions,
    socketPath: opts.serverOptions?.socketPath ?? env.sockPath,
  });
  await server.start();

  const clients: KernelClient[] = [];
  const connectClient = async (): Promise<KernelClient> => {
    const c = new KernelClient(opts.serverOptions?.socketPath ?? env.sockPath, {
      ...(opts.serverOptions?.env !== undefined ? { env: opts.serverOptions.env } : {}),
      ...(defaultAuthToken !== undefined ? { authToken: defaultAuthToken } : {}),
    });
    await c.connect();
    clients.push(c);
    return c;
  };

  const client = opts.connectClient === false ? (undefined as unknown as KernelClient) : await connectClient();

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    for (const c of clients.splice(0).reverse()) {
      await c.close().catch(() => {});
    }
    await server.close().catch(() => {});
    try {
      db.close();
    } catch {
      // ignore double-close
    }
    if (!opts.dir) {
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  };

  return {
    ...env,
    db,
    server,
    client,
    connectClient,
    cleanup,
  };
}

export function seedRootActor(
  db: KernelDb,
  actorId = 'agent1',
  workDirOrOpts?: string | { name?: string; budgetCents?: number; status?: string; workDir?: string | null },
): void {
  const opts = typeof workDirOrOpts === 'string' ? { workDir: workDirOrOpts } : (workDirOrOpts ?? {});
  db.raw
    .prepare(
      `INSERT INTO actors (id, kind, name, status, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, 'root', ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      actorId,
      opts.name ?? 'Master',
      opts.status ?? 'idle',
      opts.workDir ?? null,
      opts.budgetCents ?? 10000,
      Date.now(),
    );
}

export function extractHandlerCtx(server: KernelServer): KernelHandlerContext {
  return (server as unknown as { ctx: KernelHandlerContext }).ctx;
}

export function makeDiagCtx(
  db: KernelDb,
  opts: { tracesDir?: string | null; runtimeEnv?: NodeJS.ProcessEnv; fullStatements?: boolean } = {},
): KernelHandlerContext {
  return {
    db,
    tracesDir: opts.tracesDir ?? null,
    runtimeEnv: opts.runtimeEnv ?? { NODE_TEST_CONTEXT: '1' },
    stmts: opts.fullStatements
      ? prepareKernelStatements(db)
      : {
          stmtSelectActorById: db.raw.prepare(`SELECT id, kind, project_id FROM actors WHERE id = ?`),
        },
  } as unknown as KernelHandlerContext;
}

export function sendRawRpc(
  socketPath: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    sock.setEncoding('utf8');
    let buf = '';
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        sock.destroy();
        try {
          resolve(JSON.parse(line) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      }
    });
  });
}

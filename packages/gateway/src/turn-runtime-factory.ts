import fs from 'node:fs';
import path from 'node:path';
import {
  GatewayNodeTurnDispatcher,
  LocalCasBlobStore,
  NodeTurnResultStoreDb,
  type GatewayNodeTurnDispatcherOptions,
} from '../../node/src/index.ts';
import { isTerminalActorInDb } from '../../store/src/index.ts';
import type { ChannelVaultStore } from './channel-vault-store.ts';
import type { GatewayConfig } from './config.ts';
import { createGatewayTurnRuntime } from './turn-runtime.ts';

interface GatewayTurnRuntimeOptions {
  config: Pick<GatewayConfig, 'stateDbPath' | 'tracesDir' | 'policyFilePath' | 'settingsPath' |
    'providerKeysPath' | 'attachmentsDir' | 'uploadsDir'>;
  resultDbPath: string;
  imStateDbPath: string;
  channelVault: Pick<ChannelVaultStore, 'vaultDir' | 'filePath'>;
  env: NodeJS.ProcessEnv;
  /** Legacy database-backed callbacks used only to classify terminal actors. */
  resultStoreStore?: GatewayNodeTurnDispatcherOptions['store'];
  dispatcher: GatewayNodeTurnDispatcherOptions;
}

function openResultStore(dbPath: string, store: GatewayNodeTurnDispatcherOptions['store']) {
  const db = (store as { db?: Parameters<typeof isTerminalActorInDb>[0] } | undefined)?.db;
  const isTerminalActor = (actorId: string) =>
    Boolean(db && typeof db.prepare === 'function' && isTerminalActorInDb(db, actorId));
  try {
    return new NodeTurnResultStoreDb(dbPath, { isTerminalActor, lazy: true });
  } catch (err) {
    process.stderr.write(`${JSON.stringify({
      event: 'gateway.node_turn_result_store_fallback', dbPath, error: err instanceof Error ? err.message : String(err),
    })}\n`);
    return new NodeTurnResultStoreDb(':memory:', { isTerminalActor });
  }
}

/**
 * The bridge needs synchronous lease ownership during reconnect, and inline
 * mutates env up to the last dispatch check. Keep that owner and its receipt
 * writer together. Only CAS preparation crosses the worker boundary.
 */
export function openGatewayTurnRuntime(opts: GatewayTurnRuntimeOptions) {
  const { config, imStateDbPath, channelVault, env } = opts;
  const injected = opts.dispatcher.turnResultStore;
  const resultStoreStore = opts.resultStoreStore ?? opts.dispatcher.store;
  // Keep GatewayServer's concrete DB handle for existing callers. A custom
  // store owns persistence, so never open a second writer on its DB path.
  const resultStore = injected instanceof NodeTurnResultStoreDb
    ? injected
    : openResultStore(injected ? ':memory:' : opts.resultDbPath, resultStoreStore);
  // A caller-provided concrete store still owns its own database. Keep that
  // path out of workspace snapshots even though the Gateway keeps a small
  // private adapter store for its legacy public property.
  const snapshotStore = injected instanceof NodeTurnResultStoreDb ? injected : resultStore;
  const closeStorage = () => {
    if (resultStore !== injected) resultStore.close();
  };
  try {
    const cas = new LocalCasBlobStore({ rootDir: config.tracesDir });
    const excluded = [
      config.stateDbPath,
      imStateDbPath !== ':memory:' ? imStateDbPath : null,
      snapshotStore.dbPath !== ':memory:' ? snapshotStore.dbPath : null,
      snapshotStore.undoBlobDir,
      config.tracesDir,
      config.policyFilePath,
      config.settingsPath,
      config.providerKeysPath,
      channelVault.vaultDir,
      channelVault.filePath,
      config.attachmentsDir,
      config.uploadsDir,
    ].filter((p): p is string => !!p).map(p => fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));
    const dispatcher = new GatewayNodeTurnDispatcher({
      workspaceStore: { cas, uploadsDir: config.uploadsDir, attachmentsDir: config.attachmentsDir, excluded },
      putInputManifest: async data => (await cas.put(data)).sha256,
      ...opts.dispatcher,
      env,
      turnResultStore: injected ?? resultStore,
    });
    const runtime = createGatewayTurnRuntime(dispatcher, injected ?? resultStore);
    // Stop drains writes first. HTTP readers keep their store until the server drains.
    return { runtime, dispatcher, resultStore, closeStorage };
  } catch (err) {
    closeStorage();
    throw err;
  }
}

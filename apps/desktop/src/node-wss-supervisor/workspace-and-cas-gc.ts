/**
 * Remote CAS workspace manager lifecycle, workspace/staging TTL garbage collection,
 * local CAS blob GC with active-turn blob pinning, and workspace cleanup handling.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { RemoteCasWorkspaceManager } from '../../../../packages/cli/src/index.ts';
import {
  ActiveTurnBlobPins,
  LocalCasBlobStore,
  type LeafNodeClient,
  type LeafNodeClientOptions,
  type LocalCasGcOptions,
  type TurnAssignFrame,
} from '../../../../packages/node/src/index.ts';
import { loadDesktopCliRemoteModule } from '../node-wss-identity.ts';
import type { DesktopCli } from './types.ts';

export interface WorkspaceAndCasGcOptions {
  readonly casDataDir: string;
  readonly remoteWorkspaceTtlMs: number | undefined;
  readonly remoteWorkspaceRootDir: string;
  readonly workspaceManager?: RemoteCasWorkspaceManager;
  readonly remoteWorkspaceGcIntervalMs: number;
  readonly casBlobsRootDir: string;
  readonly remoteCasBlobGcOpts: Pick<LocalCasGcOptions, 'ttlMs' | 'maxTotalBytes'>;
  readonly remoteCasBlobGcIntervalMs: number;
}

export class WorkspaceAndCasGcManager {
  readonly #casDataDir: string;
  readonly #remoteWorkspaceTtlMs: number | undefined;
  readonly #remoteWorkspaceRootDir: string;
  readonly #remoteWorkspaceGcIntervalMs: number;
  readonly #casBlobsRootDir: string;
  readonly #remoteCasBlobGcOpts: Pick<LocalCasGcOptions, 'ttlMs' | 'maxTotalBytes'>;
  readonly #remoteCasBlobGcIntervalMs: number;

  #workspaceManager: RemoteCasWorkspaceManager | null;
  #workspaceManagerPromise: Promise<RemoteCasWorkspaceManager> | null = null;
  #workspaceGcTimer: ReturnType<typeof setInterval> | null = null;
  #casBlobGcTimer: ReturnType<typeof setInterval> | null = null;
  readonly #clientBlobStores = new WeakMap<LeafNodeClient, LocalCasBlobStore>();
  #fallbackCasBlobStore: LocalCasBlobStore | null = null;
  readonly #activeTurnBlobs = new ActiveTurnBlobPins();

  constructor(opts: WorkspaceAndCasGcOptions) {
    this.#casDataDir = opts.casDataDir;
    this.#remoteWorkspaceTtlMs = opts.remoteWorkspaceTtlMs;
    this.#remoteWorkspaceRootDir = opts.remoteWorkspaceRootDir;
    this.#workspaceManager = opts.workspaceManager ?? null;
    this.#remoteWorkspaceGcIntervalMs = opts.remoteWorkspaceGcIntervalMs;
    this.#casBlobsRootDir = opts.casBlobsRootDir;
    this.#remoteCasBlobGcOpts = opts.remoteCasBlobGcOpts;
    this.#remoteCasBlobGcIntervalMs = opts.remoteCasBlobGcIntervalMs;
  }

  get workspaceManager(): RemoteCasWorkspaceManager | null {
    return this.#workspaceManager;
  }

  async ensureWorkspaceManager(cliModule?: DesktopCli): Promise<RemoteCasWorkspaceManager> {
    if (this.#workspaceManager) return this.#workspaceManager;
    if (!this.#workspaceManagerPromise) {
      this.#workspaceManagerPromise = (async () => {
        const cli = cliModule ?? (await loadDesktopCliRemoteModule());
        const mgr = new cli.RemoteCasWorkspaceManager(
          this.#casDataDir,
          this.#remoteWorkspaceTtlMs !== undefined
            ? { ttlMs: this.#remoteWorkspaceTtlMs }
            : undefined,
        );
        this.#workspaceManager = mgr;
        return mgr;
      })().catch((err) => {
        this.#workspaceManagerPromise = null;
        throw err;
      });
    }
    return this.#workspaceManagerPromise;
  }

  startTimers(canSweep: () => boolean, getClient: () => LeafNodeClient | null): void {
    this.sweepExpiredWorkspaces(canSweep);
    if (this.#remoteWorkspaceGcIntervalMs > 0 && this.#workspaceGcTimer === null) {
      this.#workspaceGcTimer = setInterval(() => {
        this.sweepExpiredWorkspaces(canSweep);
      }, this.#remoteWorkspaceGcIntervalMs);
      this.#workspaceGcTimer.unref?.();
    }
    this.sweepExpiredCasBlobs(canSweep, getClient());
    if (this.#remoteCasBlobGcIntervalMs > 0 && this.#casBlobGcTimer === null) {
      this.#casBlobGcTimer = setInterval(() => {
        this.sweepExpiredCasBlobs(canSweep, getClient());
      }, this.#remoteCasBlobGcIntervalMs);
      this.#casBlobGcTimer.unref?.();
    }
  }

  stopTimers(): void {
    if (this.#workspaceGcTimer !== null) {
      clearInterval(this.#workspaceGcTimer);
      this.#workspaceGcTimer = null;
    }
    if (this.#casBlobGcTimer !== null) {
      clearInterval(this.#casBlobGcTimer);
      this.#casBlobGcTimer = null;
    }
  }

  sweepExpiredWorkspaces(canSweep: () => boolean): void {
    if (!canSweep()) return;
    const sweep = (manager: RemoteCasWorkspaceManager): void => {
      if (!canSweep()) return;
      const now = Date.now();
      try {
        manager.sweepExpired(now);
      } catch {
        /* best-effort workspace GC */
      }
      try {
        manager.sweepOrphanTurnDirs(now);
      } catch {
        /* best-effort staging GC */
      }
    };
    if (this.#workspaceManager) return sweep(this.#workspaceManager);
    if (
      !fs.existsSync(this.#remoteWorkspaceRootDir) &&
      !fs.existsSync(path.join(this.#casDataDir, 'remote-turns'))
    ) {
      return;
    }
    void this.ensureWorkspaceManager()
      .then(sweep)
      .catch(() => {
        /* best-effort TTL GC */
      });
  }

  sweepExpiredCasBlobs(canSweep: () => boolean, activeClient: LeafNodeClient | null): void {
    if (!canSweep()) return;
    const store =
      (activeClient ? this.#clientBlobStores.get(activeClient) : undefined) ??
      (fs.existsSync(this.#casBlobsRootDir)
        ? (this.#fallbackCasBlobStore ??= new LocalCasBlobStore({ rootDir: this.#casBlobsRootDir }))
        : null);
    if (!store) return;
    const protectedSha256 = this.#activeTurnBlobs.collectProtectedSha256(store);
    try {
      store.sweepGc({
        now: Date.now(),
        ...this.#remoteCasBlobGcOpts,
        ...(protectedSha256.size > 0 ? { protectedSha256 } : {}),
      });
    } catch {
      /* best-effort CAS blob GC */
    }
  }

  registerClientBlobStore(client: LeafNodeClient, blobStore: LocalCasBlobStore): void {
    this.#clientBlobStores.set(client, blobStore);
  }

  pinTurnBlobs(turn: TurnAssignFrame): () => void {
    return this.#activeTurnBlobs.pin(turn);
  }

  handleWorkspaceCleanup(
    frame: Parameters<NonNullable<LeafNodeClientOptions['onWorkspaceCleanup']>>[0],
    onError?: (err: unknown) => void,
    userCallback?: LeafNodeClientOptions['onWorkspaceCleanup'],
  ): void {
    const cleanupArgs = {
      actorId: frame.actorId,
      ...(frame.issueId ? { issueId: frame.issueId } : {}),
    };
    if (this.#workspaceManager) {
      try {
        this.#workspaceManager.cleanupWorkspace(cleanupArgs);
      } catch (err) {
        onError?.(err);
      }
      userCallback?.(frame);
      return;
    }
    if (!fs.existsSync(this.#remoteWorkspaceRootDir)) {
      userCallback?.(frame);
      return;
    }
    void this.ensureWorkspaceManager()
      .then((mgr) => {
        try {
          mgr.cleanupWorkspace(cleanupArgs);
        } catch (err) {
          onError?.(err);
        }
        userCallback?.(frame);
      })
      .catch((err) => {
        onError?.(err);
        userCallback?.(frame);
      });
  }
}

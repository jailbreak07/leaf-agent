// Zero-hop in-process KernelWriteBridge for `--mode local` single-process inline mode.
// Routes Gateway writes directly to the co-located KernelServer and subscribes to live & sync_actions events in-process.

import fs from 'node:fs';
import path from 'node:path';
import { KernelRpcBridge, type KernelRpcPayload } from '../../gateway/src/kernel-bridge.ts';
import type { KernelServer, KernelSyncActionEvent, LiveEvent } from '../../kernel/src/index.ts';
import { resolveLeafRuntimeRoot } from '../../platform/src/index.ts';

export const FALLBACK_CLI_PACKAGE_VERSION = '0.1.0';
const DEFAULT_CLI_PACKAGE_JSON_PATH = path.join(
  resolveLeafRuntimeRoot(import.meta.url, '../../..'),
  'packages',
  'cli',
  'package.json',
);

export function readCliPackageVersion(packageJsonPath = DEFAULT_CLI_PACKAGE_JSON_PATH): string {
  try {
    const raw = fs.readFileSync(packageJsonPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back to default package version if package.json cannot be read
  }
  return FALLBACK_CLI_PACKAGE_VERSION;
}

export const CLI_PACKAGE_VERSION = readCliPackageVersion();

export interface InProcessKernelBridgeOptions {
  version?: string;
  packageJsonPath?: string;
  onSyncActions?: (actions: readonly KernelSyncActionEvent[]) => void;
}

export class InProcessKernelBridge extends KernelRpcBridge {
  readonly version: string;
  private readonly server: KernelServer;
  private readonly connId: string;
  private readonly unsubs = new Set<() => void>();
  private closed = false;

  constructor(
    server: KernelServer,
    connId = 'inproc:gateway',
    env: NodeJS.ProcessEnv = process.env,
    options?: InProcessKernelBridgeOptions,
  ) {
    super(env);
    this.server = server;
    this.connId = connId;
    this.version =
      options?.version?.trim() ||
      (options?.packageJsonPath ? readCliPackageVersion(options.packageJsonPath) : CLI_PACKAGE_VERSION);
    if (options?.onSyncActions) {
      this.subscribeSyncActions(options.onSyncActions);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getVersion(): string {
    return this.version;
  }

  private trackUnsubscribe(rawUnsub: (() => void) | undefined): () => void {
    if (typeof rawUnsub !== 'function') return () => {};
    let disposed = false;
    const onceUnsub = () => {
      if (disposed) return;
      disposed = true;
      this.unsubs.delete(onceUnsub);
      rawUnsub();
    };
    this.unsubs.add(onceUnsub);
    return onceUnsub;
  }

  protected send<T>(payload: KernelRpcPayload): Promise<T> {
    return this.server.handleRequest({ ...payload, id: 'inproc' }, this.connId) as Promise<T>;
  }

  override async ping(): Promise<{ pong: boolean; ts: number; version: string }> {
    const { pong, ts } = await super.ping();
    return { pong, ts, version: this.version };
  }

  subscribeLive(onEvent: (event: LiveEvent) => void): () => void {
    if (this.closed) return () => {};
    return this.trackUnsubscribe(this.server.onLocalLive(onEvent));
  }

  subscribeSyncActions(onActions: (actions: readonly KernelSyncActionEvent[]) => void): () => void {
    if (this.closed || typeof this.server.onSyncActions !== 'function') return () => {};
    return this.trackUnsubscribe(this.server.onSyncActions(onActions));
  }

  onSyncActions(onActions: (actions: readonly KernelSyncActionEvent[]) => void): () => void {
    return this.subscribeSyncActions(onActions);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = [...this.unsubs];
    this.unsubs.clear();
    for (const unsub of pending) {
      unsub();
    }
  }
}

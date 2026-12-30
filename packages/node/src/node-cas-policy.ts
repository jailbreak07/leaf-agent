import fs from 'node:fs';
import type { GatewayNodeWssBridge } from './kernel-bridge.ts';
import { casBlobExistsOnDisk } from './node-cas-policy/ledger-fs.ts';
import { readManifestRefs } from './node-cas-policy/manifest-refs.ts';
import { NodeUploadLedger } from './node-cas-policy/upload-ledger.ts';

export { readManifestRefs };

const NODE_OBJECT_LIMIT = 65536;
const TOTAL_OBJECT_LIMIT = 262144;
const RECONCILE_COOLDOWN_MIN_OBJECTS = 256;
const DEFAULT_RECONCILE_COOLDOWN_MS = 5_000;
const DEFAULT_FSYNC_DEBOUNCE_MS = 50;
const DEFAULT_FSYNC_MAX_DELAY_MS = 250;

function limit(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env['LEAF_NODE_CAS_' + name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeLimit(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env['LEAF_NODE_CAS_' + name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export class NodeCasPolicy {
  private readonly requests = new Map<string, number[]>();
  private readonly manifests = new WeakMap<object, Promise<Set<string>>>();
  private readonly uploads = new Map<string, { digests: Map<string, number>; bytes: number }>();
  private readonly pendingCommit = new Set<string>();
  private readonly ledgerStore: NodeUploadLedger;
  private usedBytes = 0;
  private objects = 0;
  private lastNoopReconcileAt = 0;
  private readonly root: string;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly nodeBytes: number;
  private readonly totalBytes: number;
  private readonly freeReserve: number;
  private readonly reconcileCooldownMs: number;
  private staged = 0;

  constructor(root: string, env: NodeJS.ProcessEnv) {
    this.root = root;
    this.windowMs = limit(env, 'RATE_WINDOW_MS', 60_000);
    this.maxRequests = limit(env, 'RATE_MAX', 600);
    this.nodeBytes = limit(env, 'NODE_QUOTA_BYTES', 1024 ** 3);
    this.totalBytes = limit(env, 'TOTAL_QUOTA_BYTES', 4 * 1024 ** 3);
    this.freeReserve = limit(env, 'MIN_FREE_BYTES', 256 * 1024 ** 2);
    this.reconcileCooldownMs = limit(env, 'RECONCILE_COOLDOWN_MS', DEFAULT_RECONCILE_COOLDOWN_MS);
    const fsyncDebounceMs = nonNegativeLimit(env, 'FSYNC_DEBOUNCE_MS', DEFAULT_FSYNC_DEBOUNCE_MS);
    const fsyncMaxDelayMs = Math.max(
      fsyncDebounceMs,
      nonNegativeLimit(env, 'FSYNC_MAX_DELAY_MS', DEFAULT_FSYNC_MAX_DELAY_MS),
    );
    this.ledgerStore = new NodeUploadLedger({
      root,
      fsyncDebounceMs,
      fsyncMaxDelayMs,
      onRotated: () => {
        this.lastNoopReconcileAt = 0;
      },
      onReset: () => {
        this.uploads.clear();
        this.pendingCommit.clear();
        this.usedBytes = this.objects = 0;
        this.lastNoopReconcileAt = 0;
      },
    });
  }

  /** Wait for all currently charged records to be written asynchronously to `.node-uploads.jsonl`. */
  flushWrites(): Promise<void> {
    return this.ledgerStore.flushWrites();
  }

  /** Wait for all charged records to be written and durably synced (`fdatasync`) asynchronously. */
  flush(): Promise<void> {
    return this.ledgerStore.flush();
  }

  close(): void {
    this.ledgerStore.close();
  }

  retryAfter(node: string, now = Date.now()): number {
    if (!this.requests.has(node)) {
      for (const [key, bucket] of this.requests) {
        if (bucket[bucket.length - 1]! <= now - this.windowMs) this.requests.delete(key);
      }
    }
    const times = (this.requests.get(node) ?? []).filter((t) => t > now - this.windowMs);
    if (times.length >= this.maxRequests) return Math.ceil((times[0]! + this.windowMs - now) / 1000);
    times.push(now);
    this.requests.set(node, times);
    return 0;
  }

  private record(node: string, sha: string, bytes: number): boolean {
    let own = this.uploads.get(node);
    if (!own) {
      own = { digests: new Map(), bytes: 0 };
      this.uploads.set(node, own);
    }
    if (own.digests.has(sha)) return false;
    own.digests.set(sha, bytes);
    own.bytes += bytes;
    this.usedBytes += bytes;
    this.objects++;
    return true;
  }

  private serializeUploadLines(): string[] {
    const lines: string[] = [];
    for (const [node, own] of this.uploads) {
      for (const [sha, bytes] of own.digests) {
        lines.push(JSON.stringify([node, sha, bytes]));
      }
    }
    return lines;
  }

  private ensureLedgerLoaded(): void {
    this.ledgerStore.ensureLoaded(
      () => {
        const shardCache = new Map<string, boolean>();
        const blobCache = new Map<string, boolean>();
        return (node, sha, bytes) => {
          if (!casBlobExistsOnDisk(this.root, sha, shardCache, blobCache, this.pendingCommit, this.staged, false)) {
            return false;
          }
          return this.record(node, sha, bytes);
        };
      },
      () => this.serializeUploadLines(),
    );
  }

  // Reconcile in-memory and persisted upload records against live CAS blobs on disk,
  // pruning entries whose blobs were deleted (e.g. by CAS GC) and compacting the ledger.
  reconcile(): number {
    this.ledgerStore.ensureCurrent();
    this.ensureLedgerLoaded();
    if (this.objects === 0) return 0;
    const shardCache = new Map<string, boolean>();
    const blobCache = new Map<string, boolean>();
    let pruned = 0;
    for (const [node, own] of this.uploads) {
      for (const [sha, bytes] of own.digests) {
        if (!casBlobExistsOnDisk(this.root, sha, shardCache, blobCache, this.pendingCommit, this.staged, true)) {
          own.digests.delete(sha);
          own.bytes -= bytes;
          this.usedBytes -= bytes;
          this.objects--;
          pruned++;
        }
      }
      if (own.digests.size === 0) this.uploads.delete(node);
    }
    if (pruned > 0) {
      this.lastNoopReconcileAt = 0;
      this.ledgerStore.compact(this.serializeUploadLines());
    } else {
      this.lastNoopReconcileAt = Date.now();
    }
    return pruned;
  }

  private maybeReconcile(): void {
    if (this.objects === 0) return;
    if (
      this.objects >= RECONCILE_COOLDOWN_MIN_OBJECTS &&
      this.lastNoopReconcileAt > 0 &&
      Date.now() - this.lastNoopReconcileAt < this.reconcileCooldownMs
    ) {
      return;
    }
    this.reconcile();
  }

  private owns(node: string, sha: string): boolean {
    this.ensureLedgerLoaded();
    return this.uploads.get(node)?.digests.has(sha) ?? false;
  }

  private rawRemaining(node: string, sha: string): number {
    if (this.owns(node, sha)) return Number.MAX_SAFE_INTEGER;
    const own = this.uploads.get(node);
    if ((own?.digests.size ?? 0) >= NODE_OBJECT_LIMIT || this.objects >= TOTAL_OBJECT_LIMIT) return 0;
    return Math.min(this.nodeBytes - (own?.bytes ?? 0), this.totalBytes - this.usedBytes);
  }

  private describeQuotaRejection(node: string, sha: string, requestedBytes: number): string {
    const reqDesc = Number.isFinite(requestedBytes) ? String(requestedBytes) : 'chunked';
    if (this.owns(node, sha)) return `quota_unavailable: requested=${reqDesc}`;
    const own = this.uploads.get(node);
    const ownObjects = own?.digests.size ?? 0;
    if (ownObjects >= NODE_OBJECT_LIMIT) {
      return `node_object_limit: objects=${ownObjects}/${NODE_OBJECT_LIMIT}`;
    }
    if (this.objects >= TOTAL_OBJECT_LIMIT) {
      return `total_object_limit: objects=${this.objects}/${TOTAL_OBJECT_LIMIT}`;
    }
    const ownBytes = own?.bytes ?? 0;
    const nodeAvail = this.nodeBytes - ownBytes;
    const totalAvail = this.totalBytes - this.usedBytes;
    if (nodeAvail <= totalAvail) {
      return `node_quota_bytes: used=${ownBytes}/${this.nodeBytes}, requested=${reqDesc}`;
    }
    return `total_quota_bytes: used=${this.usedBytes}/${this.totalBytes}, requested=${reqDesc}`;
  }

  /** Clear in-flight staging marker once `prepared.commit()` succeeds or cleans up. */
  finishCommit(sha: string): void {
    this.pendingCommit.delete(sha);
  }

  async canRead(bridge: GatewayNodeWssBridge, node: string, sha: string): Promise<boolean> {
    if (this.owns(node, sha)) return true;
    const leases = bridge.listActiveTurnLeases(node);
    for (const { inputs } of leases) {
      if (inputs?.blobRefs?.includes(sha) || inputs?.inputManifestSha256 === sha) return true;
    }
    for (const lease of leases) {
      const inputs = lease.inputs;
      // Only expand an explicit dispatched manifest, never JSON from an upload
      // or ordinary blobRef. Lease copies share this immutable inputs object.
      if (!inputs?.inputManifestSha256) continue;
      let refs = this.manifests.get(inputs);
      if (!refs) {
        refs = readManifestRefs(this.root, inputs.inputManifestSha256);
        this.manifests.set(inputs, refs);
      }
      if ((await refs).has(sha) && bridge.getTurnLease(lease.turnId)?.inputs === inputs) return true;
    }
    return false;
  }

  remaining(node: string, sha: string): number {
    let avail = this.rawRemaining(node, sha);
    if (avail <= 0 && this.objects > 0) {
      this.maybeReconcile();
      avail = this.rawRemaining(node, sha);
    }
    return avail;
  }

  // Leave headroom for state.db even on volumes smaller than the configured
  // budgets. Include temporary files for concurrent and deduplicated uploads.
  async reserveDetailed(
    node: string,
    sha: string,
    maxBytes: number,
    length: number,
  ): Promise<{ ok: true; limit: number; release: () => void } | { ok: false; reason: string }> {
    if (Number.isFinite(length) && length < 0) {
      return { ok: false, reason: `invalid_content_length: requested=${length}` };
    }
    let available = Math.min(maxBytes, this.rawRemaining(node, sha));
    if (
      (available <= 0 || length > available || (!Number.isFinite(length) && available < maxBytes)) &&
      this.objects > 0
    ) {
      this.maybeReconcile();
      available = Math.min(maxBytes, this.rawRemaining(node, sha));
    }
    if (available <= 0 || length > available) {
      return { ok: false, reason: this.describeQuotaRejection(node, sha, length) };
    }
    const stat = await fs.promises.statfs(this.root);
    const diskAvail = stat.bavail * stat.bsize;
    const limit = Math.min(available, diskAvail - this.freeReserve - this.staged);
    if (limit <= 0 || length > limit) {
      const reqDesc = Number.isFinite(length) ? String(length) : 'chunked';
      return {
        ok: false,
        reason: `disk_free_reserve: avail=${diskAvail}, reserve=${this.freeReserve}, staged=${this.staged}, requested=${reqDesc}`,
      };
    }
    const reserved = Number.isFinite(length) ? length : limit;
    this.staged += reserved;
    let released = false;
    return {
      ok: true,
      limit,
      release: () => {
        if (released) return;
        released = true;
        this.staged = Math.max(0, this.staged - reserved);
      },
    };
  }

  async reserve(node: string, sha: string, maxBytes: number, length: number) {
    const res = await this.reserveDetailed(node, sha, maxBytes, length);
    return res.ok ? { limit: res.limit, release: res.release } : null;
  }

  // Recheck atomically after streaming. Record in memory immediately and persist
  // asynchronously with coalesced writes + debounced fdatasync (zero event-loop fsyncSync stall).
  // Callers that require the append to reach the OS ledger before publishing should await `flushWrites()`.
  chargeDetailed(node: string, sha: string, bytes: number): { ok: true } | { ok: false; reason: string } {
    this.ledgerStore.ensureCurrent();
    const needed = Math.max(1, bytes);
    if (this.rawRemaining(node, sha) < needed && this.objects > 0) {
      this.maybeReconcile();
    }
    if (this.rawRemaining(node, sha) < needed) {
      return { ok: false, reason: this.describeQuotaRejection(node, sha, bytes) };
    }
    if (this.owns(node, sha)) return { ok: true };
    this.ensureLedgerLoaded();
    this.record(node, sha, bytes);
    this.pendingCommit.add(sha);
    this.ledgerStore.appendLine(JSON.stringify([node, sha, bytes]) + '\n');
    return { ok: true };
  }

  charge(node: string, sha: string, bytes: number): boolean {
    return this.chargeDetailed(node, sha, bytes).ok;
  }
}

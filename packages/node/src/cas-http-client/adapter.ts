// HTTP RemoteBlobSyncAdapter for Gateway `/api/node/cas/:sha256` authenticated via LeafSig (or Bearer token).

import type {
  BlobMetadata,
  RemoteBlobSyncAdapter,
  RemotePullManyOptions,
  RemotePullOptions,
  RemotePullResult,
  RemotePullToFileOptions,
  RemotePullToFileResult,
  RemotePushOptions,
} from '../blob-store.ts';
import { pullBlobToFileWithRetry, pullBlobWithRetry, pullManyBlobs } from './pull-stream.ts';
import {
  headRemoteBlob,
  probeMissingBlobs,
  pushBlobBuffer,
  pushBlobFromFile,
  type ProbeState,
} from './push-and-probe.ts';
import {
  CasHttpTransport,
  registerCasAdapterForTransport,
  type CasHttpClientOptions,
} from './transport.ts';

export class CasHttpBlobSyncAdapter implements RemoteBlobSyncAdapter {
  readonly handlesPullRetry = true;
  private readonly transport: CasHttpTransport;
  private readonly probeState: ProbeState = { batchProbeUnsupported: false };

  constructor(opts: CasHttpClientOptions) {
    this.transport = new CasHttpTransport(opts);
    registerCasAdapterForTransport(this, this.transport.baseUrl, this.transport.nodeId);
  }

  get baseUrl(): string {
    return this.transport.baseUrl;
  }

  /** Monotonic generation incremented each time the control-plane transport reconnects. */
  getTransportGeneration(): number {
    return this.transport.getTransportGeneration();
  }

  /**
   * Aborts all pre-reconnect in-flight CAS HTTP requests (and wakes backed-off pull retries)
   * so stalled sockets fail fast and retry immediately on a fresh TCP connection.
   */
  notifyTransportReconnected(reason = 'ws_transport_reconnected'): number {
    return this.transport.notifyTransportReconnected(reason);
  }

  async head(sha256: string, opts?: RemotePullOptions): Promise<boolean> {
    return headRemoteBlob(this.transport, sha256, opts);
  }

  /**
   * Probe which digests are missing on the Gateway so uploads skip already-present blobs.
   * Uses batch `POST /api/node/cas/missing` (1 RTT, 1 LeafSig nonce per 1,024 digests) when supported,
   * automatically falling back to bounded concurrent `HEAD /api/node/cas/:sha256` on older Gateways.
   */
  async probeMissing(sha256s: readonly string[], opts?: RemotePullManyOptions): Promise<string[]> {
    return probeMissingBlobs(
      this.transport,
      this.probeState,
      (sha, itemOpts) => this.head(sha, itemOpts),
      sha256s,
      opts,
    );
  }

  async push(sha256: string, data: Buffer, meta?: BlobMetadata, opts?: RemotePushOptions): Promise<void> {
    return pushBlobBuffer(this.transport, sha256, data, meta, opts);
  }

  /**
   * Reads a local raw or `.zst` CAS file under the adapter's bounded in-flight upload memory
   * budget (`maxPushInflightBytes`), verifies its SHA-256 and `maxBlobBytes` cap, and uploads it.
   */
  async pushFromFile(
    sha256: string,
    filePath: string,
    opts?: RemotePushOptions & { codec?: 'raw' | 'zstd' },
  ): Promise<void> {
    return pushBlobFromFile(this.transport, sha256, filePath, opts);
  }

  async pull(sha256: string, opts?: RemotePullOptions): Promise<RemotePullResult | null> {
    return pullBlobWithRetry(this.transport, sha256, opts);
  }

  /**
   * Stream a remote CAS blob directly to `destPath` while verifying SHA-256 and size bounds,
   * avoiding full-payload Buffer allocation in the V8 heap.
   */
  async pullToFile(
    sha256: string,
    destPath: string,
    opts?: RemotePullToFileOptions,
  ): Promise<RemotePullToFileResult | null> {
    return pullBlobToFileWithRetry(this.transport, sha256, destPath, opts);
  }

  async pullMany(
    sha256s: Iterable<string>,
    opts?: RemotePullManyOptions,
  ): Promise<Map<string, RemotePullResult | null>> {
    return pullManyBlobs(this.transport, (sha, itemOpts) => this.pull(sha, itemOpts), sha256s, opts);
  }
}

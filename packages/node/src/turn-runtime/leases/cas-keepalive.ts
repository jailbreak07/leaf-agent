import { extractInputManifestBlobRefs, extractOutputBlobRefs, touchCasBlob } from '../../remote-cas-workspace.ts';
import {
  isValidSha256Hex,
  type DispatchedActorRecord,
  type NodeTurnResultRecord,
} from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import { setBoundedLru } from '../bounded.ts';

const MAX_CAS_REF_CACHE_ENTRIES = 512;

export function createCasKeepalive(runtime: TurnRuntime) {
  function touchInputManifestBlobs(
    manifestSha: string | undefined,
    nowMs: number,
    seen: Set<string>,
  ): number {
    const cas = runtime.workspaceStore?.cas;
    if (!cas || !isValidSha256Hex(manifestSha)) return 0;
    let touched = 0;
    if (!seen.has(manifestSha)) {
      seen.add(manifestSha);
      if (touchCasBlob(cas, manifestSha, nowMs)) touched += 1;
    }
    let refs = runtime.casManifestRefsCache.get(manifestSha);
    if (!refs) {
      refs = extractInputManifestBlobRefs(cas, manifestSha);
      setBoundedLru(runtime.casManifestRefsCache, manifestSha, refs, MAX_CAS_REF_CACHE_ENTRIES);
    }
    for (const refSha of refs) {
      if (seen.has(refSha)) continue;
      seen.add(refSha);
      if (touchCasBlob(cas, refSha, nowMs)) touched += 1;
    }
    return touched;
  }

  function touchTurnCasBlobs(
    rec: Pick<DispatchedActorRecord, 'inputManifestSha256' | 'blobRefs' | 'workspaceBinding' | 'deliverablesBinding'>,
    nowMs: number,
    seen = new Set<string>(),
  ): number {
    const cas = runtime.workspaceStore?.cas;
    if (!cas) return 0;
    const manifests = new Set<string>();
    if (isValidSha256Hex(rec.inputManifestSha256)) manifests.add(rec.inputManifestSha256);
    if (isValidSha256Hex(rec.workspaceBinding?.manifest)) manifests.add(rec.workspaceBinding.manifest);
    if (isValidSha256Hex(rec.deliverablesBinding?.manifest)) manifests.add(rec.deliverablesBinding.manifest);
    let touched = 0;
    for (const manifestSha of manifests) {
      touched += touchInputManifestBlobs(manifestSha, nowMs, seen);
    }
    for (const sha of rec.blobRefs ?? []) {
      if (!isValidSha256Hex(sha) || seen.has(sha)) continue;
      seen.add(sha);
      if (touchCasBlob(cas, sha, nowMs)) touched += 1;
    }
    return touched;
  }

  function touchOutputReceiptBlobs(
    receipt: Pick<NodeTurnResultRecord, 'workspaceBinding' | 'deliverablesBinding' | 'outputSha256'>,
    nowMs: number,
    seen?: Set<string>,
  ): number {
    const cas = runtime.workspaceStore?.cas;
    if (!cas) return 0;
    let touched = 0;
    for (const manifestSha of [receipt.workspaceBinding?.manifest, receipt.deliverablesBinding?.manifest]) {
      if (!isValidSha256Hex(manifestSha) || seen?.has(manifestSha)) continue;
      seen?.add(manifestSha);
      if (touchCasBlob(cas, manifestSha, nowMs)) touched += 1;
    }
    const outputSha = receipt.outputSha256;
    if (isValidSha256Hex(outputSha)) {
      if (!seen || !seen.has(outputSha)) {
        seen?.add(outputSha);
        if (touchCasBlob(cas, outputSha, nowMs)) touched += 1;
      }
      let outRefs = runtime.casOutputRefsCache.get(outputSha);
      if (!outRefs) {
        outRefs = extractOutputBlobRefs(cas, outputSha);
        setBoundedLru(runtime.casOutputRefsCache, outputSha, outRefs, MAX_CAS_REF_CACHE_ENTRIES);
      }
      for (const refSha of outRefs) {
        if (seen?.has(refSha)) continue;
        seen?.add(refSha);
        if (touchCasBlob(cas, refSha, nowMs)) touched += 1;
      }
    }
    return touched;
  }

  /**
   * Refreshes `mtime` on all CAS blobs pinned by currently active Remote-CAS turns
   * and pending-drain receipts so Kernel's 30m unreferenced-blob GC never reclaims them.
   */
  function touchActiveRemoteCasBlobs(nowMs = runtime.now()): number {
    if (!runtime.workspaceStore?.cas) return 0;
    const seen = new Set<string>();
    let touched = 0;
    for (const rec of runtime.dispatchedByActor.values()) {
      touched += touchTurnCasBlobs(rec, nowMs, seen);
    }
    for (const receipt of runtime.pendingDrains.values()) {
      touched += touchOutputReceiptBlobs(receipt, nowMs, seen);
    }
    runtime.lastCasKeepaliveAt = nowMs;
    return touched;
  }

  function maybeRefreshActiveRemoteCasBlobs(nowMs: number): void {
    if (!runtime.workspaceStore?.cas) return;
    if (runtime.dispatchedByActor.size === 0 && runtime.pendingDrains.size === 0) return;
    if (nowMs - runtime.lastCasKeepaliveAt < runtime.casKeepaliveMs) return;
    touchActiveRemoteCasBlobs(nowMs);
  }

  return {
    touchTurnCasBlobs,
    touchOutputReceiptBlobs,
    touchActiveRemoteCasBlobs,
    maybeRefreshActiveRemoteCasBlobs,
  };
}

export type CasKeepalive = ReturnType<typeof createCasKeepalive>;

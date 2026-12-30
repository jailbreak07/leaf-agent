// Periodic safe reclamation of abandoned temporary staging files and unreferenced expired attachments.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { isSafeLegacyAttachmentName } from '../../../../platform/src/index.ts';
import { parseNonNegativeIntEnv, parsePositiveIntEnv } from '../../auth.ts';
import { DEFAULT_ACTIVE_GRACE_MS } from '../upload-quota.ts';

export const DEFAULT_ATTACHMENT_TTL_MS = 30 * 86_400_000; // 30 days for unreferenced orphan attachments
export const DEFAULT_ATTACHMENT_GC_INTERVAL_MS = 30 * 60_000; // 30 minutes periodic sweep throttle
const DEFAULT_ATTACHMENT_GC_MAX_ORPHAN_CHECKS = 64;
const MAX_ATTACHMENT_GC_TRACKED_DIRS = 64;
const lastAttachmentsGcAtByDir = new Map<string, number>();
const inFlightAttachmentsGcDirs = new Set<string>();

export interface ReclaimAttachmentsOptions {
  /**
   * Optional fail-closed reference verifier for non-temporary regular attachment files past `ttlMs`.
   * Return `true` if the file is still referenced by any issue, inbox row, message, or deliverable.
   * When omitted (or if the verifier throws), regular attachment files are strictly preserved and
   * only abandoned temporary staging files (`*.tmp`, `.tmp-*`, `*.part`) past `activeGraceMs` are reclaimed.
   */
  readonly isReferenced?: (fileName: string) => boolean | Promise<boolean>;
  readonly nowMs?: number;
  readonly activeGraceMs?: number;
  readonly ttlMs?: number;
  readonly maxOrphanChecks?: number;
}

export interface ReclaimAttachmentsResult {
  readonly scanned: number;
  readonly removedTempCount: number;
  readonly removedOrphanCount: number;
  readonly freedBytes: number;
  readonly skippedReferencedCount: number;
  readonly skippedWithoutVerifier: boolean;
}

function isAttachmentTempStagingName(base: string): boolean {
  return base.endsWith('.tmp') || base.endsWith('.part') || /^\.tmp[-._]/i.test(base);
}

/**
 * Safe periodic cleanup for `attachments/`:
 * 1. Reclaims abandoned temporary staging files (`*.tmp`, `.tmp-*`, `*.part`) past `activeGraceMs` (default 10m).
 * 2. Reclaims expired regular attachment files past `ttlMs` (default 30d) ONLY when an authoritative
 *    `isReferenced` verifier confirms zero references (fail-closed when omitted or throwing; never
 *    follows symlinks or deletes hard-linked `nlink > 1` files).
 */
export async function reclaimAttachmentsDir(
  attachmentsDir: string,
  opts: ReclaimAttachmentsOptions = {},
): Promise<ReclaimAttachmentsResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const activeGraceMs = Math.max(0, opts.activeGraceMs ?? DEFAULT_ACTIVE_GRACE_MS);
  const ttlMs = Math.max(activeGraceMs, opts.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS);
  const maxOrphanChecks = Math.max(1, Math.trunc(opts.maxOrphanChecks ?? DEFAULT_ATTACHMENT_GC_MAX_ORPHAN_CHECKS));
  const activeCutoff = nowMs - activeGraceMs;
  const ttlCutoff = nowMs - ttlMs;
  let verifierUnavailable = typeof opts.isReferenced !== 'function';

  let entries: import('node:fs').Dirent[];
  try {
    const dirStat = await fsp.lstat(attachmentsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return {
        scanned: 0,
        removedTempCount: 0,
        removedOrphanCount: 0,
        freedBytes: 0,
        skippedReferencedCount: 0,
        skippedWithoutVerifier: verifierUnavailable,
      };
    }
    entries = await fsp.readdir(attachmentsDir, { withFileTypes: true });
  } catch {
    return {
      scanned: 0,
      removedTempCount: 0,
      removedOrphanCount: 0,
      freedBytes: 0,
      skippedReferencedCount: 0,
      skippedWithoutVerifier: verifierUnavailable,
    };
  }

  let scanned = 0;
  let removedTempCount = 0;
  let removedOrphanCount = 0;
  let freedBytes = 0;
  let skippedReferencedCount = 0;
  let orphanChecks = 0;

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    scanned += 1;
    const base = entry.name;
    const isTemp = isAttachmentTempStagingName(base);
    if (!isTemp && !isSafeLegacyAttachmentName(base)) continue;

    const fullPath = path.join(attachmentsDir, base);
    let stat: import('node:fs').Stats;
    try {
      stat = await fsp.lstat(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;

    const lastActivityMs = Math.max(stat.mtimeMs, stat.atimeMs);
    if (isTemp) {
      if (activeGraceMs > 0 && lastActivityMs >= activeCutoff) continue;
      try {
        const fresh = await fsp.lstat(fullPath);
        if (
          !fresh.isFile() ||
          fresh.isSymbolicLink() ||
          fresh.nlink !== 1 ||
          fresh.dev !== stat.dev ||
          fresh.ino !== stat.ino ||
          fresh.ctimeMs !== stat.ctimeMs ||
          (activeGraceMs > 0 && Math.max(fresh.mtimeMs, fresh.atimeMs) >= activeCutoff)
        ) {
          continue;
        }
        await fsp.unlink(fullPath);
        removedTempCount += 1;
        freedBytes += stat.size;
      } catch {
        // ignore concurrent unlink or modification
      }
      continue;
    }

    if (lastActivityMs >= ttlCutoff) continue;
    if (verifierUnavailable || !opts.isReferenced) continue;
    if (orphanChecks >= maxOrphanChecks) continue;
    orphanChecks += 1;

    await setImmediate();
    let referenced = true;
    try {
      referenced = Boolean(await opts.isReferenced(base));
    } catch {
      // Fail closed on any verifier error: never delete active attachments.
      verifierUnavailable = true;
      continue;
    }
    if (referenced) {
      skippedReferencedCount += 1;
      continue;
    }

    try {
      const fresh = await fsp.lstat(fullPath);
      if (
        !fresh.isFile() ||
        fresh.isSymbolicLink() ||
        fresh.nlink !== 1 ||
        fresh.dev !== stat.dev ||
        fresh.ino !== stat.ino ||
        fresh.ctimeMs !== stat.ctimeMs ||
        Math.max(fresh.mtimeMs, fresh.atimeMs) >= ttlCutoff
      ) {
        continue;
      }
      await fsp.unlink(fullPath);
      removedOrphanCount += 1;
      freedBytes += stat.size;
    } catch {
      // ignore concurrent unlink or modification
    }
  }

  return {
    scanned,
    removedTempCount,
    removedOrphanCount,
    freedBytes,
    skippedReferencedCount,
    skippedWithoutVerifier: verifierUnavailable,
  };
}

export function scheduleAttachmentsCleanupIfDue(
  attachmentsDir: string | undefined,
  env?: NodeJS.ProcessEnv,
  nowMs = Date.now(),
  opts?: Pick<ReclaimAttachmentsOptions, 'isReferenced'>,
): boolean {
  if (!attachmentsDir) return false;
  const resolved = path.resolve(attachmentsDir);
  if (inFlightAttachmentsGcDirs.has(resolved)) return false;
  const intervalMs = parsePositiveIntEnv(env, 'LEAF_ATTACHMENT_GC_INTERVAL_MS', DEFAULT_ATTACHMENT_GC_INTERVAL_MS);
  const lastAt = lastAttachmentsGcAtByDir.get(resolved) ?? 0;
  if (lastAt > 0 && nowMs - lastAt < intervalMs) return false;

  if (lastAttachmentsGcAtByDir.size >= MAX_ATTACHMENT_GC_TRACKED_DIRS && !lastAttachmentsGcAtByDir.has(resolved)) {
    const oldest = lastAttachmentsGcAtByDir.keys().next().value;
    if (oldest !== undefined) lastAttachmentsGcAtByDir.delete(oldest);
  }
  lastAttachmentsGcAtByDir.set(resolved, nowMs);
  inFlightAttachmentsGcDirs.add(resolved);

  const ttlMs = parsePositiveIntEnv(env, 'LEAF_ATTACHMENT_TTL_MS', DEFAULT_ATTACHMENT_TTL_MS);
  const activeGraceMs = parseNonNegativeIntEnv(env, 'LEAF_UPLOAD_ACTIVE_GRACE_MS', DEFAULT_ACTIVE_GRACE_MS);
  void reclaimAttachmentsDir(resolved, {
    isReferenced: opts?.isReferenced,
    nowMs,
    ttlMs,
    activeGraceMs,
  })
    .catch(() => {})
    .finally(() => {
      inFlightAttachmentsGcDirs.delete(resolved);
    });
  return true;
}

export function resetAttachmentsCleanupCooldownForTests(): void {
  lastAttachmentsGcAtByDir.clear();
  inFlightAttachmentsGcDirs.clear();
}

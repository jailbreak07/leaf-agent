import path from 'node:path';
import { isPathWithinOrEqual } from '../paths.ts';
import {
  extractToolEventFilePath,
  isDeliverablesDirOrDescendant,
  isDeliverablesWithinRoot,
  isPotentiallyWritingTool,
  nonEmptyString,
  type DeliverablesToolEndEvent,
  type DeliverablesToolStartEvent,
  type DeliverablesToolUpdateEvent,
  type DeliverablesTurnTracker,
  type DeliverablesTurnTrackerOptions,
} from './core.ts';
import { normalizeDeliverablesFilePath, normalizeOwnedDeliverablesTree } from './normalize.ts';

export function createDeliverablesTurnTracker(
  opts: DeliverablesTurnTrackerOptions,
): DeliverablesTurnTracker {
  const readOnly = opts.readOnly === true;
  const cwd = path.resolve(opts.cwd);
  const allowedRoot = path.resolve(opts.allowedRoot);
  const extraAllowedRoots = (opts.extraAllowedRoots ?? [])
    .map((r) => path.resolve(r))
    .filter((r) => r !== allowedRoot);
  const allAllowedRoots = [allowedRoot, ...extraAllowedRoots];
  const writableRoots = readOnly ? [] : [...opts.writableDeliverablesRoots];
  const isPathAllowed = opts.isPathAllowed;
  const pathByCallId = new Map<string, string>();
  const treeTriggerCallIds = new Set<string>();
  const pendingWork = new Set<Promise<void>>();
  let anyToolSeen = false;
  let writingToolSeen = false;
  let treePassInFlight = false;
  let treePassQueued = false;

  const track = (work: Promise<unknown>): void => {
    const wrapped = work.then(() => undefined, () => undefined);
    pendingWork.add(wrapped);
    void wrapped.finally(() => {
      pendingWork.delete(wrapped);
    });
  };

  const resolveMatchingAllowedRoot = (resolvedPath: string): string | null => {
    for (const root of allAllowedRoots) {
      if (isPathWithinOrEqual(resolvedPath, root)) {
        if (isDeliverablesWithinRoot(path.dirname(resolvedPath), root)) return root;
        // Also support issue-scoped rwBinds whose root itself is `<base>/deliverables/<Ixxxx>`
        if (root !== allowedRoot && isDeliverablesDirOrDescendant(root)) {
          return path.dirname(root);
        }
      }
    }
    return null;
  };

  const canNormalizeTarget = (resolvedPath: string): boolean => {
    const matchedRoot = resolveMatchingAllowedRoot(resolvedPath);
    if (!matchedRoot) return false;
    return !isPathAllowed || isPathAllowed(resolvedPath);
  };

  const scheduleFileNormalization = (resolvedPath: string): void => {
    if (readOnly) return;
    const matchedRoot = resolveMatchingAllowedRoot(resolvedPath);
    if (!matchedRoot) return;
    if (isPathAllowed && !isPathAllowed(resolvedPath)) return;
    track(
      normalizeDeliverablesFilePath(resolvedPath, matchedRoot, {
        ...(isPathAllowed ? { isPathAllowed } : {}),
        ...(opts.ownerUid !== undefined ? { ownerUid: opts.ownerUid } : {}),
      }),
    );
  };

  const runTreePass = async (): Promise<void> => {
    for (const root of writableRoots) {
      const treeAllowedRoot =
        allAllowedRoots.find((candidate) => isPathWithinOrEqual(root, candidate)) ?? allowedRoot;
      await normalizeOwnedDeliverablesTree(root, {
        allowedRoot: treeAllowedRoot,
        ...(opts.ownerUid !== undefined ? { ownerUid: opts.ownerUid } : {}),
      }).catch(() => {});
    }
  };

  const scheduleCoalescedTreePass = (): void => {
    if (readOnly || writableRoots.length === 0) return;
    if (treePassInFlight) {
      treePassQueued = true;
      return;
    }
    treePassInFlight = true;
    track(
      (async () => {
        try {
          do {
            treePassQueued = false;
            await runTreePass();
          } while (treePassQueued);
        } finally {
          treePassInFlight = false;
        }
      })(),
    );
  };

  return {
    onToolStarted(ev: DeliverablesToolStartEvent): void {
      anyToolSeen = true;
      if (readOnly) return;
      if (!isPotentiallyWritingTool(ev.toolName, ev.writing)) return;
      writingToolSeen = true;
      const callId = ev.callId?.trim();
      const rawFilePath = extractToolEventFilePath(ev.input);
      if (rawFilePath) {
        const resolved = path.resolve(cwd, rawFilePath);
        if (callId && canNormalizeTarget(resolved)) {
          pathByCallId.set(callId, resolved);
        }
      } else if (callId) {
        treeTriggerCallIds.add(callId);
      }
    },

    onToolUpdated(ev: DeliverablesToolUpdateEvent): void {
      if (readOnly) return;
      const callId = ev.callId?.trim();
      if (!callId || !treeTriggerCallIds.has(callId)) return;
      const rawFilePath = extractToolEventFilePath(ev.input);
      if (!rawFilePath) return;
      treeTriggerCallIds.delete(callId);
      const resolved = path.resolve(cwd, rawFilePath);
      if (canNormalizeTarget(resolved)) {
        pathByCallId.set(callId, resolved);
      }
    },

    onToolEnded(ev: DeliverablesToolEndEvent): void {
      if (readOnly) return;
      const callId = ev.callId?.trim();
      let normalizedFromArtifacts = false;
      const artifacts = ev.output?.artifacts;
      if (Array.isArray(artifacts)) {
        for (const art of artifacts) {
          const p = nonEmptyString(art?.path);
          if (!p) continue;
          const resolved = path.resolve(cwd, p);
          if (canNormalizeTarget(resolved)) {
            scheduleFileNormalization(resolved);
            normalizedFromArtifacts = true;
            writingToolSeen = true;
          }
        }
      }
      if (!callId) return;
      const recordedPath = pathByCallId.get(callId);
      if (recordedPath) {
        pathByCallId.delete(callId);
        treeTriggerCallIds.delete(callId);
        scheduleFileNormalization(recordedPath);
      } else if (treeTriggerCallIds.delete(callId) && !normalizedFromArtifacts) {
        scheduleCoalescedTreePass();
      }
    },

    sawAnyTool(): boolean {
      return anyToolSeen;
    },

    sawWritingTool(): boolean {
      return writingToolSeen;
    },

    async flush(flushOpts?: { forceTreePass?: boolean }): Promise<void> {
      if (readOnly) return;
      for (const leftover of pathByCallId.values()) {
        scheduleFileNormalization(leftover);
      }
      pathByCallId.clear();
      treeTriggerCallIds.clear();
      if (pendingWork.size > 0) {
        await Promise.allSettled([...pendingWork]);
      }
      if (writableRoots.length > 0 && (writingToolSeen || flushOpts?.forceTreePass === true)) {
        await runTreePass();
      }
    },
  };
}

// Step-boundary user-input interrupt controller and deterministic active tool key tracker.
// Waits for any active tool step to finish (up to a short grace window, default 12s)
// before cleanly aborting the turn.

import { parsePosInt } from '../runner-primitives.ts';

export const DEFAULT_USER_INTERRUPT_STEP_GRACE_MS = 12_000;

export function resolveUserInterruptStepGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  return parsePosInt(env.LEAF_USER_INTERRUPT_STEP_GRACE_MS, DEFAULT_USER_INTERRUPT_STEP_GRACE_MS);
}

export interface StepBoundaryInterruptController {
  requestInterrupt(reason: string): void;
  onToolStart(key: string): void;
  onToolEnd(key: string): void;
  isPending(): boolean;
  wasTriggered(): boolean;
  getReason(): string | undefined;
  dispose(): void;
}

/**
 * Interrupt immediately when idle, otherwise wait for active tools to finish
 * or the configured grace period to expire.
 */
export function createStepBoundaryInterruptController(
  graceMs: number,
  onAbort: (reason: string) => void,
  opts: { disableGraceTimer?: boolean } = {},
): StepBoundaryInterruptController {
  const activeTools = new Set<string>();
  let pendingReason: string | undefined;
  let triggered = false;
  let disposed = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  const startGraceTimer = (reason: string): void => {
    if (opts.disableGraceTimer || graceTimer || triggered || disposed) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      fire(pendingReason ?? reason);
    }, Math.max(50, graceMs));
    graceTimer.unref();
  };

  const fire = (reason: string): void => {
    if (triggered || disposed) return;
    triggered = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    onAbort(reason);
  };

  return {
    requestInterrupt(reason: string): void {
      if (triggered || disposed) return;
      if (!pendingReason) pendingReason = reason;
      if (activeTools.size === 0) {
        fire(pendingReason);
        return;
      }
      startGraceTimer(pendingReason);
    },
    onToolStart(key: string): void {
      if (triggered || disposed) return;
      activeTools.add(key);
      if (pendingReason) {
        startGraceTimer(pendingReason);
      }
    },
    onToolEnd(key: string): void {
      activeTools.delete(key);
      if (triggered || disposed) return;
      if (pendingReason && activeTools.size === 0) {
        fire(pendingReason);
      }
    },
    isPending(): boolean {
      return Boolean(pendingReason) && !triggered && !disposed;
    },
    wasTriggered(): boolean {
      return triggered;
    },
    getReason(): string | undefined {
      return pendingReason;
    },
    dispose(): void {
      disposed = true;
      if (!triggered) pendingReason = undefined;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    },
  };
}

export interface ActiveToolKeyTracker {
  start(toolName?: string, callId?: string): string;
  end(toolName?: string, callId?: string): string | null;
  drainActive(): string[];
}

/**
 * Deterministic key matcher for tool_start / tool_end pairs even when upstream events omit `callId`
 * or omit `toolName` on `tool_result`. Uses explicit `callId` when present, otherwise a per-toolName
 * FIFO queue + ordered fallback queue so `activeTools.delete()` ALWAYS matches `activeTools.add()`.
 */
export function createActiveToolKeyTracker(): ActiveToolKeyTracker {
  let seq = 0;
  const activeExplicit = new Set<string>();
  const explicitOrder: string[] = [];
  const unnamedOrder: string[] = [];
  const byToolName = new Map<string, string[]>();

  const removeFromArray = (arr: string[], key: string): void => {
    const idx = arr.indexOf(key);
    if (idx !== -1) arr.splice(idx, 1);
  };

  return {
    start(toolName?: string, callId?: string): string {
      const explicit = callId?.trim();
      if (explicit) {
        if (!activeExplicit.has(explicit)) {
          activeExplicit.add(explicit);
          explicitOrder.push(explicit);
        }
        return explicit;
      }
      const normName = toolName?.trim() || 'tool';
      const synthetic = `syn:${normName}:${++seq}`;
      let q = byToolName.get(normName);
      if (!q) {
        q = [];
        byToolName.set(normName, q);
      }
      q.push(synthetic);
      unnamedOrder.push(synthetic);
      return synthetic;
    },
    end(toolName?: string, callId?: string): string | null {
      const explicit = callId?.trim();
      if (explicit && activeExplicit.has(explicit)) {
        activeExplicit.delete(explicit);
        removeFromArray(explicitOrder, explicit);
        return explicit;
      }
      const normName = toolName?.trim();
      if (normName && normName !== 'tool') {
        const q = byToolName.get(normName);
        if (q && q.length > 0) {
          const key = q.shift()!;
          if (q.length === 0) byToolName.delete(normName);
          removeFromArray(unnamedOrder, key);
          return key;
        }
      }
      const fallbackKey = unnamedOrder.shift() ?? null;
      if (fallbackKey) {
        for (const [name, q] of byToolName.entries()) {
          const idx = q.indexOf(fallbackKey);
          if (idx !== -1) {
            q.splice(idx, 1);
            if (q.length === 0) byToolName.delete(name);
            break;
          }
        }
        return fallbackKey;
      }
      // A late result after DONE must not close a different concurrent explicit call.
      if (explicit) return null;
      // Symmetric fallback: if tool_start had explicit callId but tool_end omitted it, pop oldest active explicit key.
      const expFallback = explicitOrder.shift() ?? null;
      if (expFallback) activeExplicit.delete(expFallback);
      return expFallback;
    },
    drainActive(): string[] {
      const drained = [...explicitOrder, ...unnamedOrder];
      activeExplicit.clear();
      explicitOrder.length = 0;
      unnamedOrder.length = 0;
      byToolName.clear();
      return drained;
    },
  };
}

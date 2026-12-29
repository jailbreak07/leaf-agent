// Context pressure is advisory for external CLIs. Only an actual compact.commit
// or ctx post --end may cut off the running worker here.
import {
  clearEmittedCompactHints,
  sendLiveCompactHint,
  resetNativeCompactHints,
  observeCliOccupancy,
  evaluateContextPressure,
  hasEmittedCompactHint,
  resolveCompactThresholds,
  type CompactThresholds,
} from './pi-core/compact.ts';
import { parsePosInt } from './runner-primitives.ts';
import {
  createStepBoundaryInterruptController,
  type StepBoundaryInterruptController,
} from './turn-watchdog.ts';
export const DEFAULT_COMPACT_HARD_INTERRUPT_STEP_GRACE_MS = 5_000;
export const WORKER_COMPACT_SESSION_ROTATE_REASON = 'worker_compact_session_rotate';
export const CTX_POST_END_CUTOFF_REASON = 'ctx_post_end_cutoff';

export type CompactHintSteerer = (input: { inputId: string; text: string }) => Promise<{ ok: boolean }>;

export interface HarnessAttemptContextGuard {
  onToolStart(key: string): void;
  onToolEnd(key: string): void;
  onSessionId(sessionId: string | null | undefined): void;
  getLiveSessionId(): string | null;
  onStepContextTokens(tokens: number, messageId?: string, reportedContextWindow?: number, steer?: CompactHintSteerer): void;
  resetHintCycle(): void;
  wasContextInterrupted(): boolean;
  wasCompactCutoffTriggered(): boolean;
  wasPostEndCutoffTriggered(): boolean;
  reapAfterPostEnd(): void;
  /** Wait briefly for context-hint steer RPCs before tearing down the attempt. */
  drainSteers(): Promise<void>;
  dispose(): void;
}

export interface HarnessContextGuard {
  readonly thresholds: CompactThresholds;
  beginAttempt(opts: {
    attemptAbort: AbortController;
    initialResumeSessionId?: string | null;
  }): HarnessAttemptContextGuard;
}

export function resolveCompactHardInterruptStepGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  return parsePosInt(
    env.LEAF_COMPACT_HARD_INTERRUPT_STEP_GRACE_MS,
    DEFAULT_COMPACT_HARD_INTERRUPT_STEP_GRACE_MS,
  );
}

function posInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

export function createCompositeStepInterruptController(
  external: StepBoundaryInterruptController,
  contextAttempt: HarnessAttemptContextGuard,
): StepBoundaryInterruptController {
  return {
    requestInterrupt(reason: string): void {
      external.requestInterrupt(reason);
    },
    onToolStart(key: string): void {
      external.onToolStart(key);
      contextAttempt.onToolStart(key);
    },
    onToolEnd(key: string): void {
      external.onToolEnd(key);
      contextAttempt.onToolEnd(key);
    },
    isPending(): boolean {
      return external.isPending();
    },
    wasTriggered(): boolean {
      return external.wasTriggered();
    },
    getReason(): string | undefined {
      return external.getReason();
    },
    dispose(): void {
      external.dispose();
    },
  };
}

export function createHarnessContextGuard(opts: {
  scopeKey: string;
  compactBoundary: string;
  compactAtTokens: number;
  contextWindowTokens?: number;
  thresholds?: CompactThresholds;
  priorContextTokens?: number;
  isCompactedInTurn: () => boolean;
  isEndedByCtxPost?: () => boolean;
  cutoffOnCompact?: boolean;
  cutoffOnCtxPostEnd?: boolean;
  hardGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): HarnessContextGuard {
  let activeContextWindowTokens: number | undefined = posInt(opts.contextWindowTokens) || undefined;
  let activeThresholds: CompactThresholds =
    opts.thresholds ??
    resolveCompactThresholds({
      contextWindowTokens: activeContextWindowTokens,
      compactAtTokens: opts.compactAtTokens,
    });
  const updateContextWindow = (rawWindow: number | undefined): void => {
    const nextWin = posInt(rawWindow);
    if (nextWin <= 0 || nextWin === activeContextWindowTokens) return;
    activeContextWindowTokens = nextWin;
    activeThresholds = resolveCompactThresholds({
      contextWindowTokens: activeContextWindowTokens,
      compactAtTokens: opts.compactAtTokens,
    });
  };
  const hardGraceMs = opts.hardGraceMs ?? resolveCompactHardInterruptStepGraceMs(opts.env);
  const now = opts.now ?? (() => Date.now());

  return {
    get thresholds(): CompactThresholds {
      return activeThresholds;
    },
    beginAttempt({ attemptAbort, initialResumeSessionId }): HarnessAttemptContextGuard {
      let contextInterrupted = false;
      let compactCutoffTriggered = false;
      let postEndCutoffTriggered = false;
      let disposed = false;
      const inFlightSteers = new Set<Promise<boolean>>();
      let liveResumeSessionId = initialResumeSessionId?.trim() || null;
      const { scopeKey, compactBoundary } = opts;
      let crossed = Boolean(liveResumeSessionId && (hasEmittedCompactHint(scopeKey, compactBoundary, 'hint_65') ||
        posInt(opts.priorContextTokens) >= activeThresholds.warn65Tokens));
      let lastMessageId: string | undefined;

      const resetHintCycle = () => {
        if (disposed) return;
        crossed = false;
        lastMessageId = undefined;
        resetNativeCompactHints(scopeKey, compactBoundary);
      };

      const fireAbort = (reason: string): void => {
        if (contextInterrupted) return;
        contextInterrupted = true;
        compactCutoffCtrl.dispose();
        postEndCutoffCtrl.dispose();
        if (!attemptAbort.signal.aborted) {
          attemptAbort.abort(reason);
        }
      };

      const compactCutoffCtrl = createStepBoundaryInterruptController(hardGraceMs, (reason) => {
        compactCutoffTriggered = true;
        fireAbort(reason);
      });
      // Latency optimization ONLY (not an overflow fuse): never force-kill while any sibling tool is still active.
      const postEndCutoffCtrl = createStepBoundaryInterruptController(
        0,
        (reason) => {
          postEndCutoffTriggered = true;
          fireAbort(reason);
        },
        { disableGraceTimer: true },
      );

      const maybeTriggerPostEndCutoff = (): boolean => {
        if (!opts.cutoffOnCtxPostEnd || contextInterrupted) return false;
        if (!opts.isEndedByCtxPost?.()) return false;
        compactCutoffCtrl.dispose();
        postEndCutoffCtrl.requestInterrupt(CTX_POST_END_CUTOFF_REASON);
        return true;
      };

      const maybeTriggerCompactCutoff = (): boolean => {
        if (!opts.cutoffOnCompact || contextInterrupted) return false;
        if (!opts.isCompactedInTurn()) return false;
        if (opts.isEndedByCtxPost?.()) return false;
        compactCutoffCtrl.requestInterrupt(WORKER_COMPACT_SESSION_ROTATE_REASON);
        return true;
      };

      return {
        onToolStart(key: string): void {
          maybeTriggerPostEndCutoff();
          if (contextInterrupted) return;
          maybeTriggerCompactCutoff();
          if (contextInterrupted) return;
          compactCutoffCtrl.onToolStart(key);
          postEndCutoffCtrl.onToolStart(key);
        },
        onToolEnd(key: string): void {
          postEndCutoffCtrl.onToolEnd(key);
          if (maybeTriggerPostEndCutoff() && contextInterrupted) return;
          compactCutoffCtrl.onToolEnd(key);
          if (contextInterrupted) return;
          maybeTriggerCompactCutoff();
        },
        onSessionId(sessionId: string | null | undefined): void {
          if (sessionId === undefined) return;
          const next = sessionId?.trim() || null;
          if (next === liveResumeSessionId) return;
          if (liveResumeSessionId || sessionId === null) {
            crossed = false;
            lastMessageId = undefined;
            clearEmittedCompactHints(scopeKey);
          }
          liveResumeSessionId = next;
        },
        getLiveSessionId(): string | null {
          return liveResumeSessionId;
        },
        onStepContextTokens(rawTokens, messageId, reportedContextWindow, steer): void {
          if (disposed || contextInterrupted || attemptAbort.signal.aborted) return;
          if (maybeTriggerPostEndCutoff() || maybeTriggerCompactCutoff()) return;
          const tokens = posInt(rawTokens);
          if (!tokens || opts.isCompactedInTurn() || opts.isEndedByCtxPost?.()) return;
          updateContextWindow(reportedContextWindow);
          const { warn65Tokens, auto100Tokens } = activeThresholds;
          if (warn65Tokens <= 0 || auto100Tokens <= 0) return;
          // Same-message streaming corrections and small dips are not a new cycle.
          if (crossed && liveResumeSessionId && tokens <= 0.75 * warn65Tokens &&
              (!messageId || messageId !== lastMessageId)) resetHintCycle();
          lastMessageId = messageId;
          observeCliOccupancy(scopeKey, compactBoundary);
          if (tokens < warn65Tokens) return;
          crossed = Boolean(liveResumeSessionId);
          const { level, hintText } = evaluateContextPressure(tokens, activeThresholds.policyWindow, activeThresholds,
            { externalCli: true, tsMs: now() });
          if (!hintText || level === 'none' || level === 'auto_100') return;
          const pending = sendLiveCompactHint(scopeKey, compactBoundary,
            { level, usedTokens: tokens, capTokens: auto100Tokens },
            steer && (inputId => steer({ inputId, text: hintText })));
          if (!pending) return;
          inFlightSteers.add(pending);
          void pending.then(() => inFlightSteers.delete(pending));
        },
        wasContextInterrupted(): boolean {
          return contextInterrupted;
        },
        resetHintCycle,
        wasCompactCutoffTriggered(): boolean {
          return compactCutoffTriggered;
        },
        reapAfterPostEnd(): void {
          if (attemptAbort.signal.aborted || contextInterrupted) return;
          postEndCutoffTriggered = true;
          fireAbort(CTX_POST_END_CUTOFF_REASON);
        },
        wasPostEndCutoffTriggered(): boolean {
          return postEndCutoffTriggered;
        },
        async drainSteers(): Promise<void> {
          if (!inFlightSteers.size) return;
          // Give ordinary replies a chance to land in the turn commit. A slow
          // control socket must not hold up settlement or cancel a later ACK.
          let timer: NodeJS.Timeout | undefined;
          const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 500); });
          try {
            while (inFlightSteers.size) {
              if (!await Promise.race([Promise.allSettled(inFlightSteers), deadline])) break;
            }
          } finally {
            clearTimeout(timer);
          }
        },
        dispose(): void {
          disposed = true;
          compactCutoffCtrl.dispose();
          postEndCutoffCtrl.dispose();
        },
      };
    },
  };
}

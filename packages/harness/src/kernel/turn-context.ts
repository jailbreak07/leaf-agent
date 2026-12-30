import type { FrameRecord, RuntimeEventBody } from '../contracts/records.ts';

export type TurnContextTracker = ((rec: FrameRecord, ev: RuntimeEventBody) => {
  stale: boolean;
  mismatched: boolean;
  active: boolean;
  messageId?: string;
  nativeTurnId?: string;
}) & {
  /** Mark the prompt-dispatched turn active for protocols without turn_started. */
  activate(): void;
};

/**
 * Returns true for OAR ACP drivers whose wire protocol emits no separate `turn_started`
 * frame, so live context usage must be armed at prompt dispatch (after any pre-prompt replay).
 */
export function activatesTurnContextOnPrompt(driverId: string | null | undefined): boolean {
  if (typeof driverId !== 'string') return false;
  const normalized = driverId.trim().toLowerCase();
  return (
    normalized === 'oar-agy' ||
    normalized === 'oar-opencode' ||
    normalized === 'oar-kimi' ||
    normalized === 'oar-devin' ||
    normalized.endsWith('-acp')
  );
}

// Cold resumes may replay the previous window before the provider starts the
// new turn. A zero billing delta alone cannot distinguish that from ACP usage.
export function createTurnContextTracker(inputId: string, opts: { allowImplicitClaudeTurn?: boolean } = {}): TurnContextTracker {
  let active = false;
  let ended = false;
  let nativeTurnId: string | undefined;
  const track = ((rec: FrameRecord, ev: RuntimeEventBody) => {
    const native = rec.native as {
      turn?: { id?: string }; turnId?: string; message?: { id?: string };
      tokenUsage?: { last?: { totalTokens?: unknown } };
    } | null;
    const turnId = native?.turnId ?? native?.turn?.id;
    if (ev.type === 'turn_started') {
      active = !ev.inputId || ev.inputId === inputId;
      if (active) {
        nativeTurnId = turnId;
        ended = false;
      }
    }
    // Claude's OAR stream does not emit a correlated turn_started frame on a
    // cold prompt. Once the first root Claude frame arrives, treat that frame
    // as the active turn. Codex and other OAR providers retain the strict
    // turn_started gate so replayed frames cannot update the live watermark.
    const implicitRootFrame = rec.frameType === 'oar/frame' || rec.frameType.endsWith('/assistant');
    if (!active && !ended && rec.frameType.startsWith('oar/') &&
        (implicitRootFrame || (opts.allowImplicitClaudeTurn &&
          (rec.frameType.endsWith('/result') || rec.frameType.endsWith('/stream_event') ||
           rec.frameType.endsWith('/system') || rec.frameType.startsWith('oar/system/'))))) {
      active = true;
    }
    const mismatched = Boolean(turnId && nativeTurnId && turnId !== nativeTurnId);
    // Older Codex servers can substitute cumulative input for missing last usage.
    const cumulativeOnly = rec.frameType === 'oar/thread/tokenUsage/updated' &&
      native?.tokenUsage?.last?.totalTokens == null;
    const stale = ended || mismatched || cumulativeOnly || (rec.frameType.startsWith('oar/') && !active);
    const messageId = typeof native?.message?.id === 'string' ? native.message.id.trim() : undefined;
    // The terminal event itself belongs to the active turn. Mark it ended only
    // after calculating its status so a mismatched old completion cannot poison
    // the next turn's tracker state.
    if (ev.type === 'turn_ended' && !mismatched) ended = true;
    return { stale, mismatched, active, messageId, nativeTurnId: turnId ?? nativeTurnId };
  }) as TurnContextTracker;
  track.activate = () => {
    active = true;
    ended = false;
  };
  return track;
}

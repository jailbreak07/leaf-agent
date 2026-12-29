import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTurnContextTracker, type FrameRecord, type RuntimeEventBody } from '../src/index.ts';

function frame(frameType: string, native: unknown, events: readonly RuntimeEventBody[]): FrameRecord {
  return {
    seq: 1,
    sessionId: 'root',
    agentPath: [],
    receivedAt: 1,
    kind: 'frame',
    frameType,
    native,
    events,
  };
}

describe('turn context lifecycle tracking', () => {
  it('activates ACP usage tracking at prompt dispatch while keeping pre-dispatch replay stale', () => {
    const tracker = createTurnContextTracker('input-1');
    const usage: RuntimeEventBody = {
      type: 'usage_updated',
      usage: { inputTokens: 10, outputTokens: 1 },
      contextTokens: 11,
    };
    const replay = tracker(frame('oar/thread/tokenUsage/updated', { turnId: 'old', tokenUsage: { last: { totalTokens: 11 } } }, [usage]), usage);
    assert.equal(replay.stale, true);

    tracker.activate();
    const live = tracker(frame('oar/thread/tokenUsage/updated', { turnId: 'current', tokenUsage: { last: { totalTokens: 11 } } }, [usage]), usage);
    assert.equal(live.stale, false);
  });

  it('rejects a stale native completion before ending the active turn', () => {
    const tracker = createTurnContextTracker('input-1');
    const started: RuntimeEventBody = { type: 'turn_started', inputId: 'input-1' };
    tracker(frame('oar/turn_started', { turnId: 'current' }, [started]), started);

    const staleEnded: RuntimeEventBody = { type: 'turn_ended', outcome: 'completed' };
    const stale = tracker(frame('oar/turn.completed', { turnId: 'old' }, [staleEnded]), staleEnded);
    assert.equal(stale.mismatched, true);
    assert.equal(stale.stale, true);

    const current = tracker(frame('oar/turn.completed', { turnId: 'current' }, [staleEnded]), staleEnded);
    assert.equal(current.stale, false);
    const duplicate = tracker(frame('oar/turn.completed', { turnId: 'current' }, [staleEnded]), staleEnded);
    assert.equal(duplicate.stale, true);
  });
});

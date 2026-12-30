import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activatesTurnContextOnPrompt, createTurnContextTracker, type FrameRecord, type RuntimeEventBody } from '../src/index.ts';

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

  it('activates context tracking at prompt dispatch for Kimi and other ACP drivers without turn_started', () => {
    for (const acpDriver of ['oar-kimi', 'oar-devin', 'oar-agy', 'oar-opencode', 'custom-acp']) {
      assert.equal(activatesTurnContextOnPrompt(acpDriver), true, `${acpDriver} should activate on prompt`);
    }
    for (const nonAcpDriver of ['oar-codex', 'oar-claude', 'oar-pi', 'mock', undefined]) {
      assert.equal(activatesTurnContextOnPrompt(nonAcpDriver), false, `${String(nonAcpDriver)} must keep strict turn_started gating`);
    }

    // Two consecutive Kimi ACP turns reporting 70k -> 125k context_update without turn_started
    for (const used of [70_000, 125_000]) {
      const tracker = createTurnContextTracker(`kimi-turn-${used}`);
      const usage: RuntimeEventBody = {
        type: 'usage_updated',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: used, usageKind: 'turn_total' },
        usageKind: 'turn_total',
        contextTokens: used,
        contextWindow: 200_000,
      };
      // Pre-dispatch replay stays stale
      const preDispatch = tracker(frame('oar/session/update', { sessionUpdate: 'usage_update', used: 50_000, size: 200_000 }, [usage]), usage);
      assert.equal(preDispatch.stale, true);

      // Prompt dispatch activates the turn for ACP drivers; post-prompt usage_update before turn_ended is fresh
      tracker.activate();
      const postPrompt = tracker(frame('oar/session/update', { sessionUpdate: 'usage_update', used, size: 200_000 }, [usage]), usage);
      assert.equal(postPrompt.stale, false);
      assert.equal(postPrompt.active, true);

      const ended: RuntimeEventBody = { type: 'turn_ended', outcome: 'completed' };
      assert.equal(tracker(frame('oar/session/prompt', {}, [ended]), ended).stale, false);
      const afterEnd = tracker(frame('oar/session/update', { sessionUpdate: 'usage_update', used, size: 200_000 }, [usage]), usage);
      assert.equal(afterEnd.stale, true);
    }
  });
});

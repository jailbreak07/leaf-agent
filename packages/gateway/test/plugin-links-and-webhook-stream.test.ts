import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';
import { linkifyOutboundIssueRefs } from '../src/index.ts';
import { readRawBuffer } from '../src/routes/context.ts';

function createFakeIncomingMessage(headers: Record<string, string> = {}): IncomingMessage & {
  complete: boolean;
  paused: boolean;
  pause: () => IncomingMessage;
} {
  const emitter = new EventEmitter() as IncomingMessage & {
    complete: boolean;
    paused: boolean;
    pause: () => IncomingMessage;
  };
  emitter.headers = headers;
  emitter.complete = false;
  emitter.paused = false;
  emitter.pause = () => {
    emitter.paused = true;
    return emitter;
  };
  return emitter;
}

describe('Gateway plugin linkifier and readRawBuffer stream guards', () => {
  it('E2E-05: linkifyOutboundIssueRefs converts deliverable wiki-links and /api/deliverables relative links while respecting feishu local preservation and code fences', () => {
    const base = 'https://console.leaf.test/';
    const input = [
      '请查看 [[I42]] 的 ![[deliverables/I42/view.html|交互看板]]、[[deliverables/I42/report.md]]、[[deliverables/notes/guide.markdown]]、[[deliverables/I42/bundle.zip]] 与 [在线接口](/api/deliverables/deliverables%2FI42%2Fview.html/1/page)。',
      '```md',
      '![[deliverables/I42/view.html|代码块内不改]]',
      '```',
    ].join('\n');

    const genericOut = linkifyOutboundIssueRefs(input, base);
    assert.match(genericOut, /\[I42\]\(https:\/\/console\.leaf\.test\/issue\/I42\)/);
    assert.match(
      genericOut,
      /\[交互看板\]\(https:\/\/console\.leaf\.test\/api\/deliverables\/deliverables%2FI42%2Fview\.html\/1\/page\?standalone=1&issueId=I42\)/,
    );
    assert.match(
      genericOut,
      /\[report\.md\]\(https:\/\/console\.leaf\.test\/artifacts\?path=deliverables%2FI42%2Freport\.md&issue=I42\)/,
    );
    assert.match(
      genericOut,
      /\[guide\.markdown\]\(https:\/\/console\.leaf\.test\/artifacts\?path=deliverables%2Fnotes%2Fguide\.markdown&ref=deliverables%2Fnotes%2Fguide\.markdown\)/,
    );
    assert.match(
      genericOut,
      /\[bundle\.zip\]\(https:\/\/console\.leaf\.test\/api\/deliverables\/deliverables%2FI42%2Fbundle\.zip\/1\/raw\)/,
    );
    assert.match(
      genericOut,
      /\[在线接口\]\(https:\/\/console\.leaf\.test\/api\/deliverables\/deliverables%2FI42%2Fview\.html\/1\/page\)/,
    );
    assert.match(genericOut, /!\[\[deliverables\/I42\/view\.html\|代码块内不改\]\]/);

    // For feishu channel transform, local deliverable wiki-links stay preserved for adapter file extraction while /api/deliverables/... is linkified
    const feishuOut = linkifyOutboundIssueRefs(input, base, {
      preserveLocalDeliverablesForAdapter: true,
    });
    assert.match(feishuOut, /!\[\[deliverables\/I42\/view\.html\|交互看板\]\]/);
    assert.match(
      feishuOut,
      /\[在线接口\]\(https:\/\/console\.leaf\.test\/api\/deliverables\/deliverables%2FI42%2Fview\.html\/1\/page\)/,
    );
  });

  it('E2E-08: readRawBuffer cleans up timers/listeners and rejects promptly on idle timeout (408) or premature client abort/close (400)', async () => {
    // 1. Premature close mid-stream before 'end'
    const abortedReq = createFakeIncomingMessage();
    const pAbort = readRawBuffer(abortedReq, 64 * 1024, { idleTimeoutMs: 5_000 });
    abortedReq.emit('data', Buffer.from('{"partial":', 'utf8'));
    abortedReq.emit('close');
    await assert.rejects(pAbort, (err: unknown) => {
      const e = err as { status?: number; code?: string };
      return e.status === 400 && e.code === 'CLIENT_ABORTED';
    });
    assert.equal(abortedReq.listenerCount('data'), 0);
    assert.equal(abortedReq.listenerCount('end'), 0);
    assert.equal(abortedReq.listenerCount('close'), 0);
    assert.equal(abortedReq.listenerCount('aborted'), 0);

    // 2. Half-open stalled stream exceeding idleTimeoutMs
    const stalledReq = createFakeIncomingMessage();
    const pTimeout = readRawBuffer(stalledReq, 64 * 1024, { idleTimeoutMs: 40 });
    stalledReq.emit('data', Buffer.from('{"slow":', 'utf8'));
    await assert.rejects(pTimeout, (err: unknown) => {
      const e = err as { status?: number; code?: string };
      return e.status === 408 && e.code === 'REQUEST_TIMEOUT';
    });
    assert.equal(stalledReq.paused, true);
    assert.equal(stalledReq.listenerCount('data'), 0);
  });
});

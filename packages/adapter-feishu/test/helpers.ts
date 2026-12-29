import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImAdapterContext, WireIssue } from '../../gateway/src/index.ts';

export const testAdapterContext: ImAdapterContext = {
  resolveRoute: async () => {
    throw new Error('Unexpected route resolution');
  },
  onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
};

export const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export function createTmpTracker() {
  const dirs: string[] = [];
  return {
    mkTmp(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      while (dirs.length > 0) {
        fs.rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    },
  };
}

export function jsonRes(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function makeWebhookEvent(opts: {
  token?: string;
  eventId: string;
  messageId: string;
  chatId: string;
  chatType?: 'p2p' | 'group' | 'topic_group';
  senderType?: string;
  senderOpenId?: string;
  senderIdObj?: Record<string, string>;
  messageType?: string;
  content?: Record<string, unknown>;
  mentions?: Array<Record<string, unknown>>;
  createTime?: string | null;
  headerCreateTime?: string | null;
  parentId?: string;
  upperMessageId?: string;
  rootId?: string;
}): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      event_id: opts.eventId,
      event_type: 'im.message.receive_v1',
      token: opts.token ?? 'vtok_test',
      ...(opts.headerCreateTime !== undefined
        ? (opts.headerCreateTime === null ? {} : { create_time: opts.headerCreateTime })
        : { create_time: opts.createTime ?? String(Date.now()) }),
    },
    event: {
      sender: {
        sender_type: opts.senderType ?? 'user',
        sender_id: opts.senderIdObj ?? { open_id: opts.senderOpenId ?? 'ou_owner_1' },
      },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId,
        chat_type: opts.chatType ?? 'p2p',
        message_type: opts.messageType ?? 'text',
        ...(opts.createTime !== null ? { create_time: opts.createTime ?? String(Date.now()) } : {}),
        ...(opts.parentId ? { parent_id: opts.parentId } : {}),
        ...(opts.upperMessageId ? { upper_message_id: opts.upperMessageId } : {}),
        ...(opts.rootId ? { root_id: opts.rootId } : {}),
        ...(opts.mentions !== undefined ? { mentions: opts.mentions } : {}),
        content: JSON.stringify(opts.content ?? { text: 'hello' }),
      },
    },
  });
}

export function makeWireIssue(overrides: Partial<WireIssue> = {}): WireIssue {
  const now = 1_700_000_000_000;
  return {
    id: 'I1000',
    title: 'Test issue',
    body: 'Body',
    status: 'todo',
    priority: 1,
    assignee_id: 'agent1',
    created_at: now,
    updated_at: now,
    ...overrides,
  } as WireIssue;
}

export function makeSignalAwareHang(
  signal: AbortSignal | null | undefined,
  onAborted?: () => void,
): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const abortNow = () => {
      onAborted?.();
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal?.aborted) {
      abortNow();
      return;
    }
    signal?.addEventListener('abort', abortNow, { once: true });
  });
}

export function makeHangingJsonBodyResponse(
  onCancelled?: () => void,
  status = 200,
): Response {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start() {
      // Never enqueue or close — simulates a stalled HTTP response body after headers.
    },
    cancel() {
      cancelled = true;
      onCancelled?.();
    },
  });
  const res = new Response(stream, {
    status,
    headers: { 'content-type': 'application/json' },
  });
  const origJson = res.json.bind(res);
  res.json = () =>
    new Promise((resolve, reject) => {
      void origJson().then(resolve, reject);
      if (cancelled) reject(new Error('Body cancelled'));
    });
  return res;
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
  pollMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export function getPostMarkdown(msg: { msg_type: string; content: string }): string {
  assertPostType(msg);
  const parsed = JSON.parse(msg.content) as {
    zh_cn?: { content?: Array<Array<{ tag?: string; text?: string }>> };
  };
  return parsed.zh_cn?.content?.[0]?.[0]?.text ?? '';
}

function assertPostType(msg: { msg_type: string }): void {
  if (msg.msg_type !== 'post') {
    throw new Error(`Expected post message, got ${msg.msg_type}`);
  }
}

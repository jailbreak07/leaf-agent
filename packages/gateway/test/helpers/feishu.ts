import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface CapturedFeishuSend {
  url: string;
  body: {
    receive_id?: string;
    msg_type?: string;
    content?: string;
    uuid?: string;
    [k: string]: unknown;
  };
}

export async function startMockFeishu(opts: {
  token?: string;
  messageIdPrefix?: string;
} = {}) {
  const sent: CapturedFeishuSend[] = [];
  const sentTexts: string[] = [];
  let seq = 0;
  const token = opts.token ?? 't-mock-feishu-token';
  const idPrefix = opts.messageIdPrefix ?? 'om_mock_';

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url ?? '/';

      if (req.method === 'POST' && url.includes('/auth/v3/tenant_access_token/internal')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 }));
        return;
      }

      if (
        req.method === 'POST' &&
        (url.startsWith('/im/v1/messages?') || /^\/im\/v1\/messages\/[^/]+\/reply$/.test(url) || url.includes('/im/v1/messages'))
      ) {
        seq += 1;
        sent.push({ url, body: body as CapturedFeishuSend['body'] });
        try {
          const contentObj = JSON.parse(String(body.content ?? '{}')) as Record<string, unknown>;
          const zh = contentObj?.zh_cn as { content?: Array<Array<{ text?: string }>> } | undefined;
          const text = zh?.content?.[0]?.[0]?.text ?? (contentObj?.text as string | undefined) ?? String(body.content ?? '');
          sentTexts.push(text);
        } catch {
          sentTexts.push(String(body.content ?? ''));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'success', data: { message_id: `${idPrefix}${seq}` } }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: `Not found: ${url}` }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: baseUrl,
    baseUrl,
    sent,
    sentTexts,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

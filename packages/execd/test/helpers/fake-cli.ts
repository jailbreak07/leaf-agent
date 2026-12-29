import fs from "node:fs";
import path from "node:path";

export function writeExecutable(filePath: string, content: string): string {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, { mode: 0o755 });
	fs.chmodSync(filePath, 0o755);
	return filePath;
}

export interface FakePersistentCodexOptions {
	emitTokenUsage?: boolean;
	includeProxyInDelta?: boolean;
	failOnPrompt?: string;
	failMessage?: string;
	slowPrefix?: string;
	slowDelayMs?: number;
	delayMs?: number;
}

export function writeFakePersistentCodex(
	dir: string,
	name: string,
	opts: FakePersistentCodexOptions = {},
): string {
	const delayMs = opts.delayMs ?? 5;
	const slowDelayMs = opts.slowDelayMs ?? 120;
	const failOnPrompt = opts.failOnPrompt ?? "";
	const failMessage = opts.failMessage ?? "upstream 502 poisoned";
	const slowPrefix = opts.slowPrefix ?? "";
	const emitTokenUsage = opts.emitTokenUsage ?? false;
	const includeProxyInDelta = opts.includeProxyInDelta ?? false;

	const script = `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let turnCount = 0;
const turnUsages = [
  { total: { inputTokens: 700, outputTokens: 300 }, last: { totalTokens: 700 }, modelContextWindow: 200000, cost_usd: 0.10 },
  { total: { inputTokens: 1500, outputTokens: 700 }, last: { totalTokens: 1500 }, modelContextWindow: 200000, cost_usd: 0.22 },
  { total: { inputTokens: 2000, outputTokens: 1000 }, last: { totalTokens: 2000 }, modelContextWindow: 200000, cost_usd: 0.30 },
];
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') { send({ id: msg.id, result: { userAgent: 'codex/0.172.0' } }); return; }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    const tid = msg.params?.threadId ?? ('thr-' + process.pid);
    send({ id: msg.id, result: { thread: { id: tid }, model: 'gpt-5' } });
    return;
  }
  if (msg.method === 'turn/start') {
    const idx = turnCount++;
    const promptText = msg.params?.input?.[0]?.text ?? '';
    const tid = 'turn-' + process.pid + '-' + idx;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: tid } } });
    if (${JSON.stringify(failOnPrompt)} && promptText.includes(${JSON.stringify(failOnPrompt)})) {
      setTimeout(() => {
        send({
          method: 'turn/completed',
          params: { threadId: msg.params.threadId, turn: { id: tid, status: 'failed', error: { message: ${JSON.stringify(failMessage)} } } },
        });
      }, ${delayMs});
      return;
    }
    const waitMs = ${JSON.stringify(slowPrefix)} && promptText.startsWith(${JSON.stringify(slowPrefix)}) ? ${slowDelayMs} : ${delayMs};
    setTimeout(() => {
      if (${JSON.stringify(emitTokenUsage)}) {
        const u = turnUsages[Math.min(idx, turnUsages.length - 1)];
        send({ method: 'thread/tokenUsage/updated', params: { threadId: msg.params.threadId, turnId: tid, tokenUsage: u } });
      }
      const delta = ${includeProxyInDelta}
        ? ('pid=' + process.pid + ':turn=' + idx + ':proxy=' + (process.env.LEAF_CTX_PROXY_SOCK || process.env.LEAF_BG_PROXY_SOCK || 'none'))
        : ('pid=' + process.pid + ':turn=' + idx);
      send({ method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, turnId: tid, delta } });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: tid, status: 'completed' } } });
    }, waitMs);
  }
});
`;
	return writeExecutable(path.join(dir, name), script);
}

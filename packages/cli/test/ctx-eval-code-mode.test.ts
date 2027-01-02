import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { runCtxMain } from '../src/ctx/index.ts';

describe('ctx eval Code Mode', () => {
	it('keeps complex data byte-exact and reuses one capability-proxy connection', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-eval-'));
		const socketPath = path.join(dir, 'proxy.sock');
		const stateDbPath = path.join(dir, 'state.db');
		fs.writeFileSync(stateDbPath, '');
		let connections = 0;
		const server = net.createServer((socket) => {
			connections += 1;
			let buf = '';
			socket.setEncoding('utf8');
			socket.on('data', (chunk) => {
				buf += chunk;
				for (;;) {
					const idx = buf.indexOf('\n');
					if (idx < 0) break;
					const request = JSON.parse(buf.slice(0, idx)) as { id: string; op: string; callerActorId?: string };
					buf = buf.slice(idx + 1);
					socket.write(`${JSON.stringify({ id: request.id, ok: true, data: { op: request.op, callerActorId: request.callerActorId } })}\n`);
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		try {
			const values = [
				'```ts\nconst x = `${expr}`\nC:\\path', 'single ` tick', '${expr}', 'C:\\path\\file', 'ends with \\', "triple ''' quote", 'triple """ quote', 'CRLF\r\nline',
			];
			const result = await runCtxMain(['eval', '--file', '-', '--data', JSON.stringify({ values })], {
				cwd: dir,
				env: cleanCtxTestEnv({ LEAF_CTX_PROXY_SOCK: socketPath, LEAF_STATE_DB: stateDbPath, LEAF_ACTOR_ID: 'worker-eval' }),
				stdin: 'console.log(JSON.stringify(data.values));\nconsole.log(JSON.stringify(await ctx.request({ op: "eval.test" })));\n',
			});
			assert.equal(result.exitCode, 0, result.stderr);
			assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]!), values);
			assert.match(result.stdout, /"callerActorId":"worker-eval"/);
			assert.equal(connections, 1);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

import fs from 'node:fs/promises';
import { KernelClient, type KernelRequest } from './kernel-client.ts';
import { resolveKernelClientAuthToken } from './env/db-and-client.ts';
import type { CtxEnv } from './env.ts';

export interface CtxSdkOptions {
	readonly timeoutMs?: number;
}

export interface CtxSdk {
	readonly data: unknown;
	readonly bodyText: string | undefined;
	readonly env: Readonly<Record<string, string | undefined>>;
	request<T = unknown>(payload: Record<string, unknown> & { op: KernelRequest['op'] }): Promise<T>;
	readText(filePath: string): Promise<string>;
	close(): Promise<void>;
}

/**
 * A single capability-proxy connection for a Code Mode turn.
 * The actor id is attached to every request, matching the CLI's proxy guard.
 */
export async function createCtxSdk(
	ctxEnv: CtxEnv,
	options: CtxSdkOptions & { data?: unknown; bodyText?: string } = {},
): Promise<CtxSdk> {
	const timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) >= 1
		? Math.floor(options.timeoutMs!) : 30_000;
	const client = new KernelClient(ctxEnv.socketPath, {
		timeoutMs,
		authToken: resolveKernelClientAuthToken(ctxEnv),
	});
	await client.connect();
	const rawRequest = client.request.bind(client) as <T = unknown>(payload: Record<string, unknown> & { op: KernelRequest['op'] }) => Promise<T>;
	const actorId = ctxEnv.actorId.trim();
	return {
		data: options.data,
		bodyText: options.bodyText,
		env: Object.freeze({ ...ctxEnv.rawEnv }),
		request<T = unknown>(payload: Record<string, unknown> & { op: KernelRequest['op'] }): Promise<T> {
			return rawRequest<T>(actorId && payload.callerActorId === undefined ? { ...payload, callerActorId: actorId } : payload);
		},
		readText(filePath: string): Promise<string> {
			if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('ctx.readText(path) requires a non-empty path');
			return fs.readFile(filePath, 'utf8');
		},
		close: () => client.close(),
	};
}

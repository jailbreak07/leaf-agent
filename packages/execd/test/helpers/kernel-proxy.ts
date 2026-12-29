import fs from "node:fs";
import path from "node:path";
import {
	KernelClient,
	KernelServer,
	openKernelDb,
	type KernelServerOptions,
} from "../../../kernel/src/index.ts";
import {
	createWorkerCapabilityProxy,
	type WorkerCapabilityProxy,
	type WorkerCapabilityProxyOptions,
	type WorkerProxyAuditEvent,
} from "../../src/capability/ctx-proxy.ts";
import { makeTempDir, rmTempDir } from "./tmp.ts";

export interface ProxyEndpoint {
	readonly proxy: WorkerCapabilityProxy;
	readonly client: KernelClient;
	readonly socketPath: string;
	readonly audits: WorkerProxyAuditEvent[];
}

export interface KernelProxyHarness {
	readonly tmp: string;
	readonly dbPath: string;
	readonly kernelSock: string;
	readonly db: ReturnType<typeof openKernelDb>;
	readonly kernel: KernelServer;
	readonly admin: KernelClient;
	addProxy: (
		name: string,
		opts: Omit<WorkerCapabilityProxyOptions, "upstreamSocketPath" | "socketPath" | "onAudit"> & {
			onAudit?: (ev: WorkerProxyAuditEvent) => void;
		},
	) => Promise<ProxyEndpoint>;
	close: () => Promise<void>;
}

export interface StartKernelProxyHarnessOptions {
	prefix?: string;
	tracesDir?: boolean;
	kernelOptions?: Partial<Omit<KernelServerOptions, "socketPath">>;
}

export async function startKernelProxyHarness(
	opts: StartKernelProxyHarnessOptions = {},
): Promise<KernelProxyHarness> {
	const tmp = makeTempDir(opts.prefix ?? "leaf-execd-proxy-");
	const dbPath = path.join(tmp, "state.db");
	const kernelSock = path.join(tmp, "kernel.sock");
	const tracesDir = opts.tracesDir ? path.join(tmp, "traces") : undefined;
	if (tracesDir) fs.mkdirSync(tracesDir, { recursive: true });

	const db = openKernelDb(dbPath);
	const kernel = new KernelServer(db, {
		socketPath: kernelSock,
		groupCommitMs: 1,
		...(tracesDir ? { tracesDir } : {}),
		...opts.kernelOptions,
	});
	await kernel.start();

	const admin = new KernelClient(kernelSock);
	await admin.connect();

	const endpoints: ProxyEndpoint[] = [];

	const addProxy: KernelProxyHarness["addProxy"] = async (name, proxyOpts) => {
		const socketPath = path.join(tmp, `${name}.sock`);
		const audits: WorkerProxyAuditEvent[] = [];
		const proxy = createWorkerCapabilityProxy({
			...proxyOpts,
			upstreamSocketPath: kernelSock,
			socketPath,
			onAudit: (ev) => {
				audits.push(ev);
				proxyOpts.onAudit?.(ev);
			},
		});
		await proxy.start();
		const client = new KernelClient(socketPath);
		await client.connect();
		const ep: ProxyEndpoint = { proxy, client, socketPath, audits };
		endpoints.push(ep);
		return ep;
	};

	const close = async (): Promise<void> => {
		for (let i = endpoints.length - 1; i >= 0; i -= 1) {
			await endpoints[i]!.client.close().catch(() => {});
		}
		await admin.close().catch(() => {});
		for (let i = endpoints.length - 1; i >= 0; i -= 1) {
			await endpoints[i]!.proxy.close().catch(() => {});
		}
		await kernel.close().catch(() => {});
		try {
			db.close();
		} catch {
			// ignore
		}
		rmTempDir(tmp);
	};

	return { tmp, dbPath, kernelSock, db, kernel, admin, addProxy, close };
}

export async function withKernelProxyHarness<T>(
	optsOrFn: StartKernelProxyHarnessOptions | ((h: KernelProxyHarness) => Promise<T>),
	maybeFn?: (h: KernelProxyHarness) => Promise<T>,
): Promise<T> {
	const opts = typeof optsOrFn === "function" ? {} : optsOrFn;
	const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn!;
	const harness = await startKernelProxyHarness(opts);
	try {
		return await fn(harness);
	} finally {
		await harness.close();
	}
}

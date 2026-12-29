import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import type { EventSourceLike } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";

const DEFAULT_TEST_NOW = 1_700_000_000_000;

export function makeIssue(overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	const id = overrides.id ?? "I1";
	const state = (overrides.state ?? overrides.status ?? "todo") as WireIssueSummary["state"];
	return {
		id,
		title: `Issue ${id}`,
		state,
		status: overrides.status ?? state,
		priority: 2,
		updatedAt: DEFAULT_TEST_NOW,
		hasArtifacts: false,
		artifactCount: 0,
		sources: [],
		...overrides,
	};
}

export function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	const now = overrides.serverTime ?? DEFAULT_TEST_NOW;
	return {
		epoch: "ep-test",
		minSeq: 1,
		seq: 10,
		serverTime: now,
		build: "test",
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
		openIssues: [],
		issueDeps: [],
		recentMessages: [],
		...overrides,
	};
}

export function makeStore(overrides: Partial<BootstrapResponse> = {}): SyncStore {
	const store = new SyncStore();
	store.hydrate(makeBootstrap(overrides));
	return store;
}

export function jsonRes(body: unknown, statusOrInit: number | ResponseInit = 200): Response {
	if (typeof statusOrInit === "number") {
		return new Response(JSON.stringify(body), {
			status: statusOrInit,
			headers: { "content-type": "application/json" },
		});
	}
	const headers = new Headers(statusOrInit.headers);
	if (!headers.has("content-type")) headers.set("content-type", "application/json");
	return new Response(JSON.stringify(body), { ...statusOrInit, status: statusOrInit.status ?? 200, headers });
}

export class FakeEventSource implements EventSourceLike {
	readonly url: string;
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	closed = false;
	private readonly listeners = new Map<string, Array<(ev: { data?: string }) => void>>();

	constructor(url: string) {
		this.url = url;
	}

	addEventListener(type: string, listener: (ev: { data?: string }) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}

	emit(type: string, data?: string): void {
		for (const fn of this.listeners.get(type) ?? []) fn({ data });
	}

	open(): void {
		this.onopen?.();
	}

	close(): void {
		this.closed = true;
	}
}

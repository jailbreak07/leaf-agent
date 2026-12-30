// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { type ProviderCredentialSummary, ProviderKeysSection } from "@/features/settings/ProviderKeysSection.tsx";
import { TopBar } from "@/features/workbench/TopBar.tsx";
import { OfflineBanner } from "@/features/workbench/WorkbenchChrome.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { FakeEventSource, jsonRes, makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";
import { flush, flushUntil } from "../helpers/dom.ts";

class FakeBroadcastBus {
	private readonly peers = new Set<{ closed: boolean; deliver: (data: unknown) => void }>();

	createChannel = () => {
		const listeners = new Set<(ev: { data: unknown }) => void>();
		const peer = {
			closed: false,
			deliver: (data: unknown) => {
				if (peer.closed) return;
				for (const fn of listeners) fn({ data });
			},
		};
		this.peers.add(peer);
		return {
			postMessage: (msg: unknown) => {
				const cloned = structuredClone(msg);
				for (const p of [...this.peers]) {
					if (p !== peer) p.deliver(cloned);
				}
			},
			addEventListener: (_type: "message", fn: (ev: { data: unknown }) => void) => { listeners.add(fn); },
			removeEventListener: (_type: "message", fn: (ev: { data: unknown }) => void) => { listeners.delete(fn); },
			close: () => { peer.closed = true; listeners.clear(); this.peers.delete(peer); },
		};
	};
}

function makeBootstrap(seq = 10): BootstrapResponse {
	const now = Date.UTC(2026, 11, 19, 13, 0, 0);
	return makeBootstrapBase({
		epoch: "e-4211",
		seq,
		serverTime: now,
		actors: [
			{ id: "agent1", name: "Master", kind: "project", status: "running", updatedAt: now },
		],
	});
}

function setControlValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
	const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	setter?.call(el, value);
	el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

describe("console frontend fixes", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		window.localStorage.clear();
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		vi.restoreAllMocks();
	});

	it("keeps the mobile dot and banner in sync even when the local stream stays open", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		store.setConnectionStatus("open");
		act(() => root.render(<><TopBar store={store} theme="light" /><OfflineBanner store={store} /></>));
		const dot = () => container.querySelector<HTMLElement>("[data-connection-dot]")?.dataset.connectionDot;
		const banner = () => container.querySelector<HTMLElement>("[data-offline-banner]")?.dataset.connectionStatus;
		expect(dot()).toBe("open");
		act(() => { window.dispatchEvent(new Event("offline")); });
		expect(store.getConnectionStatus()).toBe("open");
		expect(dot()).toBe("offline");
		expect(banner()).toBe("offline");
		act(() => { window.dispatchEvent(new Event("online")); });
		expect(dot()).toBe("open");
		expect(banner()).toBeUndefined();
		act(() => store.setConnectionStatus("reconnecting"));
		expect(dot()).toBe("open");
		expect(banner()).toBeUndefined();
		act(() => store.setConnectionStatus("open"));
	});

	it("keeps both warnings silent across short SSE drops and clears a sustained one on open", async () => {
		vi.useFakeTimers();
		const store = new SyncStore(), sources: FakeEventSource[] = [];
		const engine = new SyncEngine({
			store, live: new LiveLaneStore(), cache: new ColdCache(), createChannel: () => null,
			createEventSource: url => { const source = new FakeEventSource(url); sources.push(source); return source; },
			fetchJson: async <T,>(path: string) => (path === "/api/bootstrap" ? makeBootstrap() :
				{ epoch: "e-4211", seq: 10, actions: [], hasMore: false }) as T,
		});
		const warnings = () => container.querySelectorAll("[data-offline-banner], [data-chat-offline-banner]");
		const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
		try {
			engine.start();
			await advance(0);
			sources[0]!.open();
			act(() => root.render(<><OfflineBanner store={store} /><ChatPane store={store} inlineOffline messages={[]} /></>));
			act(() => sources[0]!.onerror!());
			expect(store.getConnectionStatus()).toBe("reconnecting");
			expect(warnings()).toHaveLength(0);
			await advance(4999);
			expect(warnings()).toHaveLength(0);
			act(() => sources[1]!.open());
			await advance(100);
			expect(warnings()).toHaveLength(0);
			act(() => sources[1]!.onerror!());
			await advance(1000);
			act(() => sources[2]!.onerror!());
			await advance(43_999);
			expect(warnings()).toHaveLength(0);
			await advance(1);
			expect(warnings()).toHaveLength(2);
			expect(warnings()[0]?.textContent).toContain("连接暂时中断，正在后台重连…");
			expect(warnings()[1]?.textContent).toContain("正在后台重连…");
			act(() => sources.at(-1)!.open());
			expect(warnings()).toHaveLength(0);
			for (const state of ["auth_required", "offline"] as const) {
				act(() => { store.setConnectionStatus("open"); store.setConnectionStatus("reconnecting"); store.setConnectionStatus(state); });
				expect(warnings()).toHaveLength(2);
				expect(warnings()[0]?.getAttribute("data-connection-status")).toBe(state);
			}
		} finally {
			act(() => engine.stop());
			vi.useRealTimers();
		}
	});

	it("keeps heartbeat reconnects quiet for 45s and recovers live text on reconnect", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const live = new LiveLaneStore();
		const sources: FakeEventSource[] = [];
		const engine = new SyncEngine({
			store,
			live,
			cache: new ColdCache(),
			createChannel: () => null,
			createEventSource: (url) => {
				const source = new FakeEventSource(url);
				sources.push(source);
				return source;
			},
			fetchJson: async <T,>(path: string) =>
				(path === "/api/bootstrap" ? makeBootstrap() : { epoch: "e-4211", seq: 10, actions: [], hasMore: false }) as T,
		});
		const warnings = () => container.querySelectorAll("[data-offline-banner], [data-chat-offline-banner]");
		const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

		try {
			engine.start();
			await advance(0);
			sources[0]!.open();
			act(() => root.render(<><OfflineBanner store={store} /><ChatPane store={store} inlineOffline messages={[]} /></>));
			expect(warnings()).toHaveLength(0);

			// Half-open silence past the 35s heartbeat tolerance starts a silent background reconnect.
			await advance(34_999);
			expect(store.getConnectionStatus()).toBe("open");
			expect(sources).toHaveLength(1);
			await advance(1_001);
			expect(store.getConnectionStatus()).toBe("reconnecting");
			expect(warnings()).toHaveLength(0);

			// A full 45s of recovery failure is the threshold for showing the warning.
			await advance(44_999);
			expect(warnings()).toHaveLength(0);
			await advance(1);
			expect(sources.length).toBeGreaterThanOrEqual(2);
			expect(warnings()).toHaveLength(2);
			expect(warnings()[0]?.textContent).toContain("连接暂时中断，正在后台重连…");

			// Reconnect opens a fresh SSE stream and replays active-turn live frames
			const reconnected = sources.at(-1)!;
			act(() => {
				reconnected.open();
				reconnected.emit("live", JSON.stringify({
					actorId: "agent1",
					turnId: "turn-rec-1",
					liveSeq: 1,
					kind: "token",
					text: "recovered streaming output",
					ts: Date.now(),
				}));
				live.flushNow();
			});
			expect(warnings()).toHaveLength(0);
			expect(live.getActorEvents("agent1").some((e) => e.kind === "token" && e.text === "recovered streaming output")).toBe(true);
		} finally {
			act(() => engine.stop());
			vi.useRealTimers();
		}
	});

	describe("multi-tab logout broadcasts across tabs and disconnects Leader SSE", () => {
		it(
			"Follower logout broadcasts logout over BroadcastChannel, disconnects Leader SSE, clears " +
				"Leader store, and signs out Leader",
			async () => {
			const bus = new FakeBroadcastBus();
			const sources: FakeEventSource[] = [];
			const makeEs = (url: string) => { const es = new FakeEventSource(url); sources.push(es); return es; };
			const makeFetch = () => async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap(10) as unknown as T;
				return { epoch: "e-4211", seq: 10, actions: [], hasMore: false } as unknown as T;
			};

			const leaderStore = new SyncStore();
			const followerStore = new SyncStore();
			const leader = new SyncEngine({
				store: leaderStore, live: new LiveLaneStore(), cache: new ColdCache(),
				fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
				channelName: "test-i4213-follower", leaderHeartbeatMs: 5000, leaderTimeoutMs: 15000,
			});
			const follower = new SyncEngine({
				store: followerStore, live: new LiveLaneStore(), cache: new ColdCache(),
				fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
				channelName: "test-i4213-follower", leaderHeartbeatMs: 5000, leaderTimeoutMs: 15000,
			});

			try {
				leader.start();
				await flush(10);
				expect(sources).toHaveLength(1);
				sources[0]!.open();
				expect(leaderStore.getConnectionStatus()).toBe("open");
				expect(leaderStore.getAuthState().authenticated).toBe(true);

				follower.start();
				await flush(10);
				expect(sources).toHaveLength(1); // Follower reuses Leader SSE
				expect(followerStore.getConnectionStatus()).toBe("open");
				expect(followerStore.getAuthState().authenticated).toBe(true);

				// Follower signs out -> Leader MUST immediately disconnect SSE & sign out without failover
				follower.onAuthChange(false, "已退出登录，请重新输入口令");
				await flush(6);

				expect(sources).toHaveLength(1);
				expect(sources[0]!.closed).toBe(true);
				expect(leaderStore.getAuthState()).toEqual({
					authenticated: false,
					checked: true,
					reason: "已退出登录，请重新输入口令",
				});
				expect(leaderStore.getConnectionStatus()).toBe("auth_required");
				expect(leaderStore.epoch).toBe("");
				expect(leaderStore.actors.size).toBe(0);
				expect(followerStore.getAuthState()).toEqual({
					authenticated: false,
					checked: true,
					reason: "已退出登录，请重新输入口令",
				});
				expect(followerStore.getConnectionStatus()).toBe("auth_required");
			} finally {
				leader.stop();
				follower.stop();
			}
		});

		it(
			"Leader logout signs out Follower without triggering Follower leader promotion, and storage " +
				"event fallback signs out standalone tabs",
			async () => {
			const bus = new FakeBroadcastBus();
			const sources: FakeEventSource[] = [];
			const makeEs = (url: string) => { const es = new FakeEventSource(url); sources.push(es); return es; };
			const makeFetch = () => async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap(10) as unknown as T;
				return { epoch: "e-4211", seq: 10, actions: [], hasMore: false } as unknown as T;
			};

			const leaderStore = new SyncStore();
			const followerStore = new SyncStore();
			const leader = new SyncEngine({
				store: leaderStore, live: new LiveLaneStore(), cache: new ColdCache(),
				fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
				channelName: "test-i4213-leader", leaderHeartbeatMs: 5000, leaderTimeoutMs: 15000,
			});
			const follower = new SyncEngine({
				store: followerStore, live: new LiveLaneStore(), cache: new ColdCache(),
				fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
				channelName: "test-i4213-leader", leaderHeartbeatMs: 5000, leaderTimeoutMs: 15000,
			});

			const standaloneSources: FakeEventSource[] = [];
			const standaloneStore = new SyncStore();
			const standalone = new SyncEngine({
				store: standaloneStore, live: new LiveLaneStore(), cache: new ColdCache(),
				fetchJson: makeFetch(),
				createEventSource: (url) => { const es = new FakeEventSource(url); standaloneSources.push(es); return es; },
				createChannel: () => null,
				channelName: "test-i4213-storage",
			});

			try {
				leader.start();
				await flush(10);
				sources[0]!.open();
				follower.start();
				await flush(10);
				expect(sources).toHaveLength(1);

				leader.onAuthChange(false, "已退出登录，请重新输入口令");
				await flush(6);
				expect(sources).toHaveLength(1); // Follower did NOT promote to leader / open new SSE
				expect(sources[0]!.closed).toBe(true);
				expect(followerStore.getAuthState().authenticated).toBe(false);
				expect(followerStore.getConnectionStatus()).toBe("auth_required");

				// Storage fallback when BroadcastChannel is unavailable
				standalone.start();
				await flush(10);
				expect(standaloneSources).toHaveLength(1);
				standaloneSources[0]!.open();
				expect(standaloneStore.getAuthState().authenticated).toBe(true);

				window.dispatchEvent(new StorageEvent("storage", {
					key: "test-i4213-storage:logout",
					newValue: JSON.stringify({ from: "other-tab", reason: "已退出登录，请重新输入口令", ts: Date.now() }),
				}));
				await flush(4);
				expect(standaloneSources[0]!.closed).toBe(true);
				expect(standaloneStore.getAuthState()).toEqual({
					authenticated: false,
					checked: true,
					reason: "已退出登录，请重新输入口令",
				});
				expect(standaloneStore.getConnectionStatus()).toBe("auth_required");
			} finally {
				leader.stop();
				follower.stop();
				standalone.stop();
			}
		});
	});

	describe("remote paired node stop and WorkbenchShell stop feedback", () => {
		it("interruptActorTurn treats nodeCancelled: true as success, settles liveLane, and avoids red error", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const liveLane = new LiveLaneStore();
			liveLane.push({ actorId: "agent1", kind: "thinking", text: "远程节点思考中…", ts: Date.now(), turnId: "t-node-1" });
			liveLane.flushNow();
			expect(liveLane.getLiveActors()).toContain("agent1");

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).includes("/api/agents/agent1/interrupt")) {
					return jsonRes({
						ok: true,
						data: { interrupted: false, reason: "no_active_turn" },
						nodeCancelled: true,
						nodeTurnId: "nt-1",
						nodeId: "node-remote-1",
					});
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			act(() => {
				root.render(
					<>
						<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl} />
						<ToastHost />
					</>,
				);
			});

			const stopBtn = container.querySelector<HTMLButtonElement>("[data-chat-stop]");
			expect(stopBtn).not.toBeNull();
			await act(async () => { stopBtn!.click(); });
			await flushUntil(() => !liveLane.getLiveActors().includes("agent1"));

			expect(liveLane.getLiveActors()).not.toContain("agent1");
			expect(liveLane.getActorEvents("agent1").some((e) => e.kind === "status" && e.text === "interrupted")).toBe(true);
			expect(container.textContent).not.toContain("当前没有可中断的活跃回复");
			expect(container.querySelector('[role="alert"]')).toBeNull();
			expect(container.textContent).toContain("已停止当前回复");
		});

		it(
			"WorkbenchShell handleStopActor surfaces failure when interrupted: false without faking " +
				"stopped, and succeeds when nodeCancelled: true",
			async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			let interruptResponse: Record<string, unknown> = { ok: true, data: { interrupted: false, reason: "socket_closed" } };

			vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/agents/agent1/interrupt")) return jsonRes(interruptResponse);
				return jsonRes({ ok: true });
			});

			act(() => {
				root.render(
					<>
						<WorkbenchShell
							store={store}
							viewportWidth={1440}
							standaloneMainChatPanel={(ctx) => <div>{ctx.collaborationTrigger}</div>}
						/>
						<ToastHost />
					</>,
				);
			});

			// Open CollaborationDrawer
			const trigger = container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]");
			expect(trigger).not.toBeNull();
			act(() => { trigger!.click(); });
			await flushUntil(() => container.querySelector("[data-collaboration-drawer]") !== null);

			// 1. Failure response: interrupted: false, reason: socket_closed -> surface failure & keep row running
			const stopBtn = container.querySelector<HTMLButtonElement>('[data-stop-actor="agent1"]');
			expect(stopBtn).not.toBeNull();
			await act(async () => { stopBtn!.click(); });
			await flushUntil(() => container.textContent?.includes("连接已断开") === true);

			expect(container.textContent).toContain("连接已断开");
			expect(container.textContent).not.toContain("已停止 Leaf Agent");
			expect(container.querySelector('[data-stop-actor="agent1"]')).not.toBeNull();

			// 2. Remote paired node response: nodeCancelled: true -> treated as success & row marked stopped
			interruptResponse = { ok: true, data: { interrupted: false, reason: "no_active_turn" },
				nodeCancelled: true, nodeTurnId: "nt-2", nodeId: "node-2" };
			await act(async () => { container.querySelector<HTMLButtonElement>('[data-stop-actor="agent1"]')!.click(); });
			await flushUntil(() => container.textContent?.includes("已停止 Leaf Agent") === true);

			expect(container.textContent).toContain("已停止 Leaf Agent");
			expect(container.querySelector('[data-stop-actor="agent1"]')).toBeNull();
		});
	});

	it("warns on replacing the current relay and lets the user save directly with setAsRuntime: true", async () => {
		const original = "http://127.0.0.1:9201/v1", replacement = "http://127.0.0.1:9202/v1";
		const writes: Record<string, unknown>[] = [];
		const fetchImpl: typeof fetch = async (_, init) => {
			if (init?.body) writes.push(JSON.parse(String(init.body)));
			return jsonRes({ ok: true, providers: [{
				provider: "custom", configured: true, source: "provider-keys.json", baseUrl: writes.length ? replacement : original,
			}] });
		};
		act(() => { root.render(<ProviderKeysSection fetchImpl={fetchImpl} cardCls="" activeProviderKind="custom" />); });
		await flushUntil(() => container.querySelector('[data-provider-key-edit="custom"]') !== null);
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-edit="custom"]')!.click());
		const url = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
		const key = container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!;
		const save = container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!;
		act(() => {
			setControlValue(key, "test-replacement-key");
			setControlValue(url, original + "/");
		});
		expect(save.disabled).toBe(false);
		expect(container.querySelector('[role="alert"]')).toBeNull();
		for (const value of ["", original + "/tenant-b", replacement]) {
			act(() => setControlValue(url, value));
			expect(save.disabled).toBe(false);
			expect(save.textContent).toBe("保存并切换地址");
			expect(container.querySelector('[role="alert"]')?.textContent).toContain("历史对话和图片");
			expect(container.querySelector('[data-provider-key-input="setAsRuntime"]')).toBeNull();
		}
		act(() => save.click());
		await flushUntil(() => container.querySelector("[data-provider-key-saved]") !== null);
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({ baseUrl: replacement, apiKey: "test-replacement-key", setAsRuntime: true });
		expect(container.textContent).toContain("已切换");
		expect(container.textContent).not.toContain("历史对话和图片");
	});

	describe("ProviderKeysSection apiMode reset and safe setAsRuntime default", () => {
		it("keeps the saved OpenAI protocol on key-only updates, including after edit cancellation", async () => {
			const providers = [{ provider: "openai", configured: true, source: "provider-keys.json", apiMode: "responses" }];
			const writes: unknown[] = [];
			const fetchImpl: typeof fetch = async (_, init) => {
				if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)));
				return jsonRes({ ok: true, providers });
			};
			await act(async () => root.render(<ProviderKeysSection fetchImpl={fetchImpl} cardCls="" />));
			const mode = container.querySelector<HTMLSelectElement>('[data-provider-key-input="apiMode"]')!;
			for (const key of ["first", "second"]) {
				expect(mode.value).toBe("responses");
				act(() => setControlValue(container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!, key));
				await act(async () => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
				expect(writes.at(-1)).toEqual({ provider: "openai", setAsRuntime: false, apiKey: key });
				act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-edit]")!.click());
				act(() => setControlValue(mode, ""));
				act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-cancel]")!.click());
			}
			expect(writes).toHaveLength(2);
		});

		it(
			"defaults setAsRuntime to true only for first provider key, false when editing/rotating " +
				"existing saved key, and sends explicit apiMode: '' + clearApiMode when switching back to auto",
			async () => {
			const requests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
			let savedProviders: ProviderCredentialSummary[] = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = (init?.method ?? "GET").toUpperCase();
				const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
				requests.push({ method, url, body });

				if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
					return jsonRes({ ok: true, providers: [...savedProviders] });
				}
				if (url.endsWith("/api/settings/provider-keys") && (method === "POST" || method === "PUT")) {
					const provider = body?.provider as ProviderCredentialSummary["provider"];
					const rawMode = body?.apiMode;
					const clearMode = body?.clearApiMode === true || rawMode === "" || rawMode === null;
					const next: ProviderCredentialSummary = {
						provider,
						configured: true,
						source: "provider-keys.json",
						keyFingerprint: "sk-t...1234",
						...(typeof body?.baseUrl === "string" && body.baseUrl ? { baseUrl: body.baseUrl } : {}),
						...(!clearMode && typeof rawMode === "string" && rawMode ? {
							apiMode: rawMode as ProviderCredentialSummary["apiMode"] } : {}),
						slotCount: 1,
					};
					savedProviders = [...savedProviders.filter((p) => p.provider !== provider), next];
					return jsonRes({ ok: true, credential: next, providers: [...savedProviders] });
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<ProviderKeysSection fetchImpl={fetchImpl} cardCls="" defaultExpanded />);
			});
			await flushUntil(() => container.querySelector("[data-provider-keys-empty]") !== null &&
				!container.textContent?.includes("正在读取"));

			const keyInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!;
			const urlInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
			const modeSel = container.querySelector<HTMLSelectElement>('[data-provider-key-input="apiMode"]')!;
			const runtimeCb = container.querySelector<HTMLInputElement>('[data-provider-key-input="setAsRuntime"]')!;
			const saveBtn = container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!;

			// 1. First provider key when none is configured -> setAsRuntime defaults to true
			expect(runtimeCb.checked).toBe(true);
			act(() => {
				setControlValue(keyInput, "sk-first-key-000011112222");
				setControlValue(urlInput, "https://relay.example.com/v1");
				setControlValue(modeSel, "responses");
			});
			act(() => { saveBtn.click(); });
			await flushUntil(() => container.querySelector('[data-provider-key-row="openai"]') !== null);

			const firstPost = requests.find((r) => r.method === "POST");
			expect(firstPost?.body).toMatchObject({
				provider: "openai",
				apiMode: "responses",
				setAsRuntime: true,
			});

			// 2. Editing/rotating existing saved key -> setAsRuntime defaults to false, and selecting "自动识别协议" sends
			// apiMode: "" + clearApiMode: true
			act(() => { container.querySelector<HTMLButtonElement>('[data-provider-key-edit="openai"]')!.click(); });
			expect(runtimeCb.checked).toBe(false);
			expect(modeSel.value).toBe("responses");

			act(() => {
				setControlValue(keyInput, "sk-rotated-key-333344445555");
				setControlValue(modeSel, "");
			});
			act(() => { saveBtn.click(); });
			await flushUntil(() => requests.some((r) => r.method === "PUT"));

			const editPut = requests.find((r) => r.method === "PUT");
			expect(editPut?.body).toMatchObject({
				provider: "openai",
				apiKey: "sk-rotated-key-333344445555",
				apiMode: "",
				clearApiMode: true,
				setAsRuntime: false,
			});
			expect(Object.prototype.hasOwnProperty.call(editPut?.body ?? {}, "apiMode")).toBe(true);
			expect(editPut?.body).not.toHaveProperty("model");

			// only submit the model for the selected runtime.
			const provider = container.querySelector<HTMLSelectElement>('[data-provider-key-input="provider"]')!;
			const modelInput = () => container.querySelector<HTMLInputElement>('[data-provider-key-input="model"]');
			expect(modelInput()).toBeNull();
			act(() => setControlValue(provider, "custom"));
			act(() => runtimeCb.click());
			act(() => setControlValue(modelInput()!, "stale"));
			act(() => setControlValue(provider, "gemini"));
			act(() => setControlValue(provider, "custom"));
			act(() => runtimeCb.click());
			expect(modelInput()?.value).toBe("");
			act(() => {
				setControlValue(keyInput, "sk-custom-key-333344445555");
				setControlValue(urlInput, "https://relay.example.com/v1");
				setControlValue(modelInput()!, "  relay-model  ");
			});
			act(() => { saveBtn.click(); });
			await flushUntil(() => requests.some((r) => r.body?.provider === "custom"));
			expect(requests.find((r) => r.body?.provider === "custom")?.body).toMatchObject({
				model: "relay-model", setAsRuntime: true,
			});
		});
	});
});

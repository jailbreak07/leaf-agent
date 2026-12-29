// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	publishActiveRuntimeConfig,
	refreshActiveRuntimeConfig,
	resetActiveRuntimeCacheForTest,
} from "@/data/active-runtime.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { AutopilotControl, AutopilotProvider } from "@/features/workbench/AutopilotControl.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { flushMicrotasks } from "../helpers/dom.ts";
import { FakeEventSource, jsonRes, makeBootstrap } from "../helpers/fixtures.ts";

describe("settings and autopilot SSE + multi-tab live sync", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		resetActiveRuntimeCacheForTest();
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		resetActiveRuntimeCacheForTest();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("prefers live SQLite-synced root actorModel over stale initial settings snapshot in ChatPane badge", async () => {
		publishActiveRuntimeConfig({
			settings: { rootRuntime: "agy-cli", "model.root": "gemini-4-neon" },
		});
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", model: "agy-cli/gemini-4-neon",
					updatedAt: 1 }],
			}),
		);

		act(() => {
			root.render(<ChatPane store={store} messages={[]} onOpenSettings={() => {}} />);
		});
		const readBadge = () => container.querySelector<HTMLElement>("[data-active-runtime-badge]");
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("agy-cli");
		expect(readBadge()?.textContent).toContain("Antigravity CLI · gemini-4-neon");

		// Simulate real-time SQLite actor update from `leaf settings set rootRuntime=codex-cli model.root=gpt-5.4`
		// BEFORE /api/settings refreshes.
		act(() => {
			store.applyAction({
				seq: 11,
				entityType: "actor",
				entityId: "agent1",
				op: "upsert",
				payload: { id: "agent1", name: "Master", kind: "root", status: "idle", model: "codex-cli/gpt-5.4", updatedAt: 2 },
			});
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("codex-cli");
		expect(readBadge()?.textContent).toContain("Codex CLI · gpt-5.4");

		// Explicit CLI default binding (`codex-cli/default`) must also override stale snap.rootModel.
		act(() => {
			store.applyAction({
				seq: 12,
				entityType: "actor",
				entityId: "agent1",
				op: "upsert",
				payload: { id: "agent1", name: "Master", kind: "root", status: "idle", model: "codex-cli/default", updatedAt: 3 },
			});
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("codex-cli");
		expect(readBadge()?.textContent).toContain("Codex CLI · 默认模型");
	});

	it(
		"refreshes active-runtime snapshot, relays to peer tabs, and updates open SettingsPage form on SSE settings_updated",
		async () => {
		const store = new SyncStore();
		const source = new FakeEventSource("/api/sync/stream");
		const postMessage = vi.fn();
		let receive!: (ev: { data: unknown }) => void;

		let settingsState = {
			rootRuntime: "agy-cli",
			projectRuntime: "agy-cli",
			"model.root": "gemini-4-neon",
			reasoningEffort: "medium",
		};
		let dailyLimitCents: number | null = 1000;

		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/settings")) {
				return jsonRes({ ok: true, models: ["gemini-4-neon", "gpt-5.4"], settings: { ...settingsState } });
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({
					window: "24h",
					totalUsd: 0,
					pools: [],
					breakdown: [],
					destinations: [],
					budget: {
						daily: { spentCents: 0, limitCents: dailyLimitCents, percent: 0, warning: false, exceeded: false },
						monthly: { spentCents: 0, limitCents: null, percent: null, warning: false, exceeded: false },
					},
				});
			}
			return jsonRes({ ok: true, codingClis: [] });
		}) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchMock);

		const engine = new SyncEngine({
			store,
			createChannel: () => ({ postMessage, addEventListener: (_, fn) => { receive = fn; }, close() {} }),
			createEventSource: () => source,
			fetchJson: async <T,>(path: string) => (path === "/api/bootstrap"
				? makeBootstrap({ epoch: "ep-settings" })
				: { epoch: "ep-settings", minSeq: 1, seq: 10, actions: [], hasMore: false }) as T,
		});

		try {
			engine.start();
			await vi.waitFor(() => expect(source.onopen).toBeTruthy());
			source.open();

			act(() => {
				root.render(<SettingsPage fetchImpl={fetchMock} spendCache={new ColdCache()} />);
			});
			await flushMicrotasks();
			expect(container.querySelector('[data-runtime-option="rootRuntime:agy-cli"]')?.getAttribute(
				"aria-pressed")).toBe("true");
			expect(container.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("10.00");

			// Simulate `leaf settings set rootRuntime=codex-cli model.root=gpt-5.4 reasoningEffort=high dailyBudgetCents=2500`
			settingsState = {
				rootRuntime: "codex-cli",
				projectRuntime: "agy-cli",
				"model.root": "gpt-5.4",
				reasoningEffort: "high",
			};
			dailyLimitCents = 2500;

			await act(async () => {
				source.emit("settings_updated", JSON.stringify({ updatedAt: Date.now(), keys: ["rootRuntime",
					"model.root", "reasoningEffort", "dailyBudgetCents"] }));
				await flushMicrotasks();
			});

			await vi.waitFor(() => {
				expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.getAttribute(
					"aria-pressed")).toBe("true");
			});
			expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value).toBe("gpt-5.4");
			expect(container.querySelector('[data-thinking-option="high"]')?.getAttribute("aria-pressed")).toBe("true");
			await vi.waitFor(() => {
				expect(container.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("25.00");
			});
			expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "settings_updated",
				epoch: "ep-settings" }));

			// Follower bus message from same epoch refreshes again; foreign epoch is ignored.
			settingsState = { ...settingsState, reasoningEffort: "low" };
			await act(async () => {
				receive({ data: { type: "settings_updated", from: "other-tab", epoch: "foreign-epoch" } });
				await flushMicrotasks();
			});
			expect(container.querySelector('[data-thinking-option="high"]')?.getAttribute("aria-pressed")).toBe("true");

			await act(async () => {
				receive({ data: { type: "settings_updated", from: "other-tab", epoch: "ep-settings" } });
				await flushMicrotasks();
			});
			await vi.waitFor(() => {
				expect(container.querySelector('[data-thinking-option="low"]')?.getAttribute("aria-pressed")).toBe("true");
			});
		} finally {
			engine.stop();
		}
	});

	it("queues a follow-up refresh when settings_updated arrives while an older /api/settings fetch is in flight",
		async () => {
		let resolveFirst!: (res: Response) => void;
		let call = 0;
		vi.stubGlobal("fetch", vi.fn(() => {
			call += 1;
			if (call === 1) return new Promise<Response>(r => { resolveFirst = r; });
			return Promise.resolve(jsonRes({ ok: true, settings: { rootRuntime: "codex-cli", "model.root": "gpt-5.4" } }));
		}));

		const store = new SyncStore();
		act(() => root.render(<ChatPane store={store} messages={[]} />));

		const first = refreshActiveRuntimeConfig();
		// A newer settings_updated arrives before the first fetch finishes
		void refreshActiveRuntimeConfig(true);
		await act(async () => {
			resolveFirst(jsonRes({ ok: true, settings: { rootRuntime: "agy-cli", "model.root": "gemini-4-neon" } }));
			await first;
			await flushMicrotasks();
		});
		await vi.waitFor(() => {
			expect(container.querySelector("[data-active-runtime-badge]")?.textContent).toContain("Codex CLI · gpt-5.4");
		});
	});

	it("syncs AutopilotControl pill and countdown live on SSE autopilot_updated and relays across tabs", async () => {
		vi.useFakeTimers();
		const daily = { ok: true as const, mode: "daily" as const, remainingMs: null, autopilotUntil: null };
		const fetchMock = vi.fn(async () => jsonRes(daily));
		vi.stubGlobal("fetch", fetchMock);

		const store = new SyncStore();
		const source = new FakeEventSource("/api/sync/stream");
		const postMessage = vi.fn();
		let receive!: (ev: { data: unknown }) => void;

		const engine = new SyncEngine({
			store,
			createChannel: () => ({ postMessage, addEventListener: (_, fn) => { receive = fn; }, close() {} }),
			createEventSource: () => source,
			fetchJson: async <T,>(path: string) => (path === "/api/bootstrap"
				? makeBootstrap({ epoch: "ep-ap" })
				: { epoch: "ep-ap", minSeq: 1, seq: 10, actions: [], hasMore: false }) as T,
		});

		const readMode = () => container.querySelector<HTMLElement>("[data-autopilot]")?.dataset.autopilot;
		const readTrigger = () => container.querySelector<HTMLButtonElement>("[data-autopilot-trigger]")?.textContent ?? "";

		try {
			engine.start();
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			source.open();

			await act(async () => {
				root.render(<AutopilotProvider store={store}><AutopilotControl /><ToastHost /></AutopilotProvider>);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(readMode()).toBe("daily");

			// 1. CLI runs `leaf settings autopilot 2h` -> Gateway pushes SSE `autopilot_updated`
			const timedPayload = { ok: true as const, mode: "timed" as const, remainingMs: 7200_000,
				autopilotUntil: Date.now() + 7200_000 };
			act(() => {
				source.emit("autopilot_updated", JSON.stringify(timedPayload));
			});
			expect(readMode()).toBe("timed");
			expect(readTrigger()).toContain("02:00:00");
			expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
				type: "autopilot_updated",
				epoch: "ep-ap",
				status: timedPayload,
			}));

			act(() => vi.advanceTimersByTime(1000));
			expect(readTrigger()).toContain("01:59:59");

			// 2. CLI runs `leaf settings autopilot continuous`
			const contPayload = { ok: true as const, mode: "continuous" as const, remainingMs: null,
				autopilotUntil: Number.MAX_SAFE_INTEGER, hasReadyTodo: false, allowDiscovery: false };
			act(() => {
				source.emit("autopilot_updated", JSON.stringify(contPayload));
			});
			expect(readMode()).toBe("continuous");
			expect(readTrigger()).toBe("一直推进 · 待命中");
			for (const status of ["running", "idle"]) {
				const seq = store.appliedSeq + 1;
				act(() => source.emit("sync", JSON.stringify({ seq, entityType: "actor", entityId: "root", op: "upsert",
					payload: { id: "root", name: "Root", kind: "root", status, updatedAt: seq } })));
				expect(readTrigger()).toBe(status === "running" ? "一直推进" : "一直推进 · 待命中");
			}

			// 3. CLI runs `leaf settings autopilot stop`
			act(() => {
				source.emit("autopilot_updated", JSON.stringify(daily));
			});
			expect(readMode()).toBe("daily");

			// 4. Multi-tab follower receives bus relay from leader (foreign epoch ignored, same epoch applied)
			act(() => {
				receive({ data: { type: "autopilot_updated", from: "peer-tab", epoch: "foreign-epoch", status: contPayload } });
			});
			expect(readMode()).toBe("daily");

			const peerTimed = { ok: true as const, mode: "timed" as const, remainingMs: 5000,
				autopilotUntil: Date.now() + 5000 };
			act(() => {
				receive({ data: { type: "autopilot_updated", from: "peer-tab", epoch: "ep-ap", status: peerTimed } });
			});
			expect(readMode()).toBe("timed");
			expect(readTrigger()).toContain("00:00:05");
		} finally {
			act(() => engine.stop());
		}
	});

	it("C3: refreshes open SettingsPage form and relays to peer tabs when settings change during an SSE disconnect window",
		async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		const postMessage = vi.fn();

		let settingsState = {
			rootRuntime: "api",
			projectRuntime: "api",
			"model.root": "gpt-5.2",
			reasoningEffort: "low",
			compactAtTokens: 200_000,
		};
		let dailyLimitCents: number | null = 1000;
		let syncSeq = 10;
		let pendingSyncActions: Array<Record<string, unknown>> = [];

		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/settings")) {
				return jsonRes({ ok: true, models: ["gpt-5.2", "gpt-5.3"], settings: { ...settingsState } });
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({
					window: "24h",
					totalUsd: 0,
					pools: [],
					breakdown: [],
					destinations: [],
					budget: {
						daily: { spentCents: 0, limitCents: dailyLimitCents, percent: 0, warning: false, exceeded: false },
						monthly: { spentCents: 0, limitCents: null, percent: null, warning: false, exceeded: false },
					},
				});
			}
			return jsonRes({ ok: true, codingClis: [] });
		}) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchMock);

		const engine = new SyncEngine({
			store,
			baseBackoffMs: 5,
			maxBackoffMs: 10,
			createChannel: () => ({ postMessage, addEventListener: () => {}, close() {} }),
			createEventSource: (url) => {
				const src = new FakeEventSource(url);
				sources.push(src);
				return src;
			},
			fetchJson: async <T,>(path: string) => {
				if (path === "/api/bootstrap") {
					return makeBootstrap({
						epoch: "ep-r161",
						seq: 10,
						actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", model: "gpt-5.2", updatedAt: 1 }],
					}) as T;
				}
				const actions = pendingSyncActions;
				pendingSyncActions = [];
				return { epoch: "ep-r161", minSeq: 1, seq: syncSeq, actions, hasMore: false } as T;
			},
		});

		try {
			engine.start();
			await vi.waitFor(() => expect(sources.length).toBe(1));
			sources[0]!.open();

			act(() => {
				root.render(<SettingsPage fetchImpl={fetchMock} spendCache={new ColdCache()} />);
			});
			await flushMicrotasks();
			await vi.waitFor(() => {
				expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value).toBe("gpt-5.2");
			});
			expect(container.querySelector('[data-default-model-hint="root"]')?.textContent).toContain("gpt-5.2");
			expect(container.querySelector('[data-thinking-option="low"]')?.getAttribute("aria-pressed")).toBe("true");
			expect(container.querySelector('[data-settings-dirty]')?.getAttribute("data-settings-dirty")).toBe("false");
			expect(container.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("10.00");
			postMessage.mockClear();

			// 1. SSE drops; another client updates model.root + reasoningEffort + budget during the disconnect window.
			act(() => {
				sources[0]!.onerror?.();
			});
			expect(store.getConnectionStatus()).toBe("reconnecting");

			settingsState = {
				rootRuntime: "api",
				projectRuntime: "api",
				"model.root": "gpt-5.3",
				reasoningEffort: "high",
				compactAtTokens: 200_000,
			};
			dailyLimitCents = 2500;
			syncSeq = 11;
			pendingSyncActions = [{
				seq: 11,
				entityType: "actor",
				entityId: "root",
				op: "upsert",
				payload: { id: "root", name: "Leaf Agent", kind: "root", status: "idle", model: "gpt-5.3", updatedAt: 2 },
			}];

			// Wait for reconnect backoff + catchUpDelta + second EventSource open (no live settings_updated frame emitted).
			await vi.waitFor(() => expect(sources.length).toBe(2));
			await act(async () => {
				sources[1]!.open();
				await flushMicrotasks();
			});

			expect(store.getConnectionStatus()).toBe("open");
			expect(store.actors.get("root")?.model).toBe("gpt-5.3");
			await vi.waitFor(() => {
				expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value).toBe("gpt-5.3");
				expect(container.querySelector('[data-thinking-option="high"]')?.getAttribute("aria-pressed")).toBe("true");
				expect(container.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe("25.00");
			});
			expect(container.querySelector('[data-default-model-hint="root"]')?.textContent).toContain("gpt-5.3");
			expect(container.querySelector('[data-settings-dirty]')?.getAttribute("data-settings-dirty")).toBe("false");
			expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "settings_updated", epoch: "ep-r161" }));
		} finally {
			engine.stop();
		}
	});
});

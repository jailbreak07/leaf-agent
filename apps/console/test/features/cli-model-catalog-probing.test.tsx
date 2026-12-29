// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import { ApiError, type BootstrapResponse } from "@/core/protocol/types.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { syncEngine, SyncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil, setInputValue } from "../helpers/dom.ts";

function setSelectValue(select: HTMLSelectElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
	select.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeBootstrap(): BootstrapResponse {
	const now = Date.UTC(2026, 11, 19, 10, 0, 0);
	return {
		epoch: "e-4092", minSeq: 1, seq: 10, serverTime: now, build: "test",
		actors: [{ id: "agent1", name: "主线", kind: "root", status: "idle", updatedAt: now }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		onboardingDone: true,
	};
}

describe("console regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		localStorage.clear();
		coldCache.clear();
		syncStore.reset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		vi.restoreAllMocks();
	});

	it("dynamically probes & isolates CLI model catalogs despite stale configured models and updates on runtime switch",
		async () => {
		const probedCliIds: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, models: ["gemini-2.5-pro", "gemini-2.5-flash"], settings: {
					rootRuntime: "claude-cli", projectRuntime: "codex-cli" }, fields: [] });
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({ ok: true, workspaceDir: "/Users/example-user/LeafAgent" });
			}
			if (url.endsWith("/api/onboarding/cli-models") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { cliId?: string };
				probedCliIds.push(body.cliId ?? "");
				if (body.cliId === "cli-claude-code") {
					return jsonRes({ ok: true, cliId: "cli-claude-code", source: "live", authState: "authenticated",
						defaultModel: "claude-sonnet-4-6", models: [{ id: "claude-sonnet-4-6", source: "live" },
							{ id: "claude-opus-4-6", source: "live" }], cached: false, latencyMs: 12 });
				}
				if (body.cliId === "cli-codex") {
					return jsonRes({ ok: true, cliId: "cli-codex", source: "live", authState: "authenticated",
						defaultModel: "gpt-5.4-codex", models: [{ id: "gpt-5.4-codex", source: "live" }, { id: "o3",
							source: "live" }], cached: false, latencyMs: 12 });
				}
				if (body.cliId === "cli-antigravity") {
					return jsonRes({ ok: true, cliId: "cli-antigravity", source: "live", authState: "authenticated",
						defaultModel: "gemini-3-pro", models: [{ id: "gemini-3-pro", source: "live" }, {
							id: "gemini-3-flash", source: "live" }], cached: false, latencyMs: 12 });
				}
			}
			return jsonRes({ window: "24h", totalUsd: 0, updatedAt: Date.now(), pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => { root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
		await flushUntil(() => {
			const sel = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]');
			return Boolean(sel && [...sel.options].some((o) => o.value === "claude-sonnet-4-6"));
		});

		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
		const workerSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;

		const rootOpts = [...rootSelect.options].map((o) => o.value);
		const workerOpts = [...workerSelect.options].map((o) => o.value);

		expect(rootOpts).toEqual(["", "claude-sonnet-4-6", "claude-opus-4-6", "__leaf_custom_model__"]);
		expect(rootOpts).toContain("claude-opus-4-6");
		expect(rootOpts).not.toContain("gpt-5.4-codex");

		expect(workerOpts).toContain("gpt-5.4-codex");
		expect(workerOpts).not.toContain("claude-sonnet-4-6");
		expect(container.querySelector('[data-default-model-hint="root"]')?.textContent).toContain("claude-sonnet-4-6");

		// Switch rootRuntime to agy-cli -> probes cli-antigravity & isolates options without touching projectRuntime
		act(() => { container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:agy-cli"]')?.click(); });
		await flushUntil(() => [...rootSelect.options].some((o) => o.value === "gemini-3-pro"));

		const nextRootOpts = [...rootSelect.options].map((o) => o.value);
		expect(nextRootOpts).toEqual(["", "gemini-3-pro", "gemini-3-flash", "__leaf_custom_model__"]);
		expect(nextRootOpts).toContain("gemini-3-flash");
		expect(nextRootOpts).not.toContain("claude-sonnet-4-6");
		expect(nextRootOpts).not.toContain("gpt-5.4-codex");
		expect([...workerSelect.options].map((o) => o.value)).toContain("gpt-5.4-codex");
		expect(probedCliIds).toEqual(["cli-claude-code", "cli-codex", "cli-antigravity"]);
	});

	it("keeps custom model input without presets when both API and CLI probes fail", async () => {
		const savedPatches: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, models: [], settings: { rootRuntime: "api", projectRuntime: "claude-cli",
					providerKind: "openai" }, fields: [] });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const patch = (JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> }).settings ?? {};
				savedPatches.push(patch);
				return jsonRes({ ok: true, models: [], settings: patch, fields: [] });
			}
			if (url.endsWith("/api/onboarding/cli-models") || url.endsWith("/api/settings/provider-models")) {
				return jsonRes({ ok: false, error: "probe unavailable" }, 500);
			}
			return jsonRes({ window: "24h", totalUsd: 0, updatedAt: Date.now(), pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => { root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
		await flushUntil(() => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')
			?.disabled === false);

		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		const workerSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;

		for (const select of [rootSelect, workerSelect]) {
			expect([...select.options].map(o => o.value)).toEqual(["", "__leaf_custom_model__"]);
		}

		// Choose custom model option -> type custom model -> save sends trimmed custom model
		act(() => { setSelectValue(rootSelect, "__leaf_custom_model__"); });
		const customInput = container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]');
		expect(customInput).not.toBeNull();
		act(() => { setInputValue(customInput!, "  my-provider/custom-v2  "); });
		act(() => { container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click(); });
		await flushUntil(() => container.querySelector("[data-settings-saved]") !== null);
		expect(savedPatches).toHaveLength(1);
		expect(savedPatches[0]).toMatchObject({ "model.root": "my-provider/custom-v2" });

		// Reset custom model back to default
		act(() => { container.querySelector<HTMLButtonElement>('[data-setting-custom-reset="model.root"]')?.click(); });
		expect(container.querySelector('[data-setting-custom-model="model.root"]')).toBeNull();
		expect(rootSelect.value).toBe("");
	});

	it("previews all tools, revalidates the active tool, then probes a newly selected tool once", async () => {
		const pending = new Map<string, (response: Response) => void>();
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({ settings: { rootRuntime: "agy-cli",
				projectRuntime: "codex-cli" } });
			if (url.endsWith("/api/onboarding/cli-models")) {
				const { cliId, catalogMode } = JSON.parse(String(init?.body));
				if (catalogMode === "revalidate") return new Promise(resolve => pending.set(cliId, resolve));
				return jsonRes({ ok: true, cliId, source: "local_config", preview: true, authState: "unknown", models: [
					{ id: cliId + "-preview", source: "local_config" }, { id: "preset", source: "curated" },
					{ id: "blocked", source: "live", disabledReason: "upgrade" },
				] });
			}
			return jsonRes({ ok: true });
		};
		await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		const values = (key: string) => [...container.querySelector<HTMLSelectElement>(
			`[data-setting-select="${key}"]`)!.options].map(o => o.value);
		expect(values("model.root")).toEqual(["", "cli-antigravity-preview", "__leaf_custom_model__"]);
		expect(values("worker")).toContain("cli-codex-preview");
		expect([...pending.keys()]).toEqual(["cli-antigravity"]);
		expect(container.querySelector('[data-setting-models-loading="model.root"]')).not.toBeNull();
		await act(async () => {
			pending.get("cli-antigravity")!(jsonRes({ ok: true, cliId: "cli-antigravity", authState: "authenticated",
				source: "live", models: [{ id: "new", source: "live" }] }));
		});
		expect(values("model.root")).toEqual(["", "new", "__leaf_custom_model__"]);
		expect(container.querySelector('[data-settings-dirty="false"]')).not.toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')!.click());
		expect(pending.size).toBe(2);
		await act(async () => {
			pending.get("cli-codex")!(jsonRes({ ok: true, cliId: "cli-codex", authState: "unauthenticated",
				source: "live", models: [{ id: "private", source: "live" }] }));
		});
		expect(values("worker")).toEqual(["", "__leaf_custom_model__"]);
		expect(container.querySelector('[data-setting-models-loading]')).toBeNull();
	});

	it("switching engines keeps the background request and a failed refresh preserves the preview", async () => {
		let finish!: (response: Response) => void;
		const calls: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({ settings: { rootRuntime: "agy-cli", projectRuntime: "api" } });
			if (url.endsWith("/api/onboarding/cli-models")) {
				const { cliId, catalogMode } = JSON.parse(String(init?.body));
				if (cliId !== "cli-antigravity") return jsonRes({ ok: true, cliId, authState: "authenticated",
					source: "live", models: [{ id: "other" }] });
				calls.push(catalogMode);
				if (catalogMode === "preview") return jsonRes({ ok: true, cliId, source: "live", preview: true,
					authState: "unknown", models: [{ id: "previous", source: "live" }] });
				return new Promise(resolve => { finish = resolve; });
			}
			return jsonRes({ ok: true });
		};
		await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		const switchTo = (id: string) => act(async () => container.querySelector<HTMLButtonElement>(
			`[data-runtime-option="rootRuntime:${id}"]`)!.click());
		await switchTo("codex-cli");
		expect([...rootSelect.options].map(o => o.value)).toEqual(["", "other", "__leaf_custom_model__"]);
		await switchTo("agy-cli");
		expect(calls).toEqual(["preview", "revalidate"]);
		await act(async () => finish(jsonRes({ ok: true, cliId: "cli-antigravity", authState: "unknown",
			source: "local_config", models: [
			{ id: "fallback", source: "local_config" }, { id: "preset", source: "curated" },
		] })));
		expect([...rootSelect.options].map(o => o.value)).toEqual(["", "previous", "__leaf_custom_model__"]);
		expect(container.textContent).toContain("更新失败");
	});

	it("ignores old Gateway presets, refreshes both catalogs, and retains the current value", async () => {
		const requests: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({
				settings: { rootRuntime: "agy-cli", projectRuntime: "api", providerKind: "gemini", "model.root": "my-saved-model" },
				models: ["gemini-2.5-pro", "gemini-2.5-flash"],
			});
			if (url.endsWith("-models")) {
				const { refresh, cliId } = JSON.parse(String(init?.body));
				requests.push((cliId ?? "api") + (refresh ? "-refresh" : ""));
				if (!cliId) return jsonRes({ ok: true, models: [refresh ? "api-next" : "api-original"] });
				return jsonRes({ ok: true, cliId, source: refresh ? "live" : "curated", authState: "authenticated", models: [
					{ id: "gemini-2.5-pro", source: "curated" }, { id: "disabled", source: "live", disabledReason: "upgrade" },
					{ id: "gemini-next", source: "live" },
				] });
			}
			return jsonRes({ ok: true });
		};
		await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		const values = (key: string) => [...container.querySelector<HTMLSelectElement>(
			`[data-setting-select="${key}"]`)!.options].map(o => o.value);
		expect(values("model.root")).toEqual(["", "my-saved-model", "__leaf_custom_model__"]);
		expect(values("worker")).toEqual(["", "api-original", "__leaf_custom_model__"]);
		await act(async () => container.querySelector<HTMLButtonElement>("[data-refresh-models]")!.click());
		expect(requests.sort()).toEqual(["api", "api-refresh", "cli-antigravity", "cli-antigravity-refresh"]);
		expect(values("model.root")).toEqual(["", "gemini-next", "my-saved-model", "__leaf_custom_model__"]);
		expect(values("worker")).toEqual(["", "api-next", "__leaf_custom_model__"]);
		expect(container.querySelector('[data-settings-dirty="false"]')).not.toBeNull();
	});

	it(
		"keeps MarkdownRenderContext stable and preserves FrozenBlockView memoization across streaming " +
			"tokens while updating ordinals on non-append edits",
		() => {
		const resolveIssueTitle = vi.fn((id: string) => (id === "I3501" ? "流式记忆化测试" : undefined));
		const frozenPrefix = "前置已冻结段落，包含工单 [[I3501]]、链接 [Leaf](https://example.com) 与脚注 [[note101]]。\n\n";

		act(() => {
			root.render(<MarkdownView source={`${frozenPrefix}正在流式输出`} streaming resolveIssueTitle={resolveIssueTitle} />);
		});
		expect(resolveIssueTitle).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[data-ref="note101"]')?.getAttribute("data-ref-footnote")).toBe("1");

		// Append 25 incremental streaming chunks including a new footnote in the tail and a second frozen block
		let doc = `${frozenPrefix}正在流式输出`;
		for (let i = 0; i < 25; i++) {
			doc += i === 10 ? " 追加引用 [[message202]]。\n\n第三段" : ` token-${i}`;
			act(() => {
				root.render(<MarkdownView source={doc} streaming resolveIssueTitle={resolveIssueTitle} />);
			});
		}

		// Frozen block 0 MUST NOT re-render across any of the 25 streaming updates!
		expect(resolveIssueTitle).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[data-ref="note101"]')?.getAttribute("data-ref-footnote")).toBe("1");
		expect(container.querySelector('[data-ref="message202"]')?.getAttribute("data-ref-footnote")).toBe("2");

		// Non-append edit inserting a new footnote BEFORE note101 shifts ordinals accurately
		act(() => {
			root.render(<MarkdownView source={"新增前置 [[note000]]。\n\n" + frozenPrefix} streaming={false}
				resolveIssueTitle={resolveIssueTitle} />);
		});
		expect(container.querySelector('[data-ref="note000"]')?.getAttribute("data-ref-footnote")).toBe("1");
		expect(container.querySelector('[data-ref="note101"]')?.getAttribute("data-ref-footnote")).toBe("2");
	});

	it(
		"gates workbench & background fetches before auth check finishes, preserves 401 expiry reason, " +
			"and supports sign-out in auth mode",
		async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		const onAuthChangeSpy = vi.spyOn(syncEngine, "onAuthChange").mockImplementation((authed, reason) => {
			if (!authed) {
				const prev = syncStore.getAuthState();
				const nextReason = reason !== undefined ? reason : !prev.authenticated ? prev.reason : undefined;
				syncStore.setAuthState({ checked: true, authenticated: false, ...(nextReason ? { reason: nextReason } : {}) });
				syncStore.setConnectionStatus("auth_required");
			} else {
				syncStore.setAuthState({ checked: true, authenticated: true });
			}
		});
		const fetched: Array<{ url: string; method: string; click?: string | null }> = [];
		let sessionMode = "owner";
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			fetched.push({ url, method, click: headers.get("x-leaf-click") });
			if (url.endsWith("/api/session") && method === "GET") {
				return jsonRes({ signedIn: true, needSignIn: false, mode: sessionMode, role: sessionMode });
			}
			if (url.endsWith("/api/session") && method === "DELETE") {
				return jsonRes({ ok: true });
			}
			if (url.endsWith("/api/settings")) {
				return jsonRes({ ok: true, models: [], settings: {}, fields: [] });
			}
			return jsonRes({ ok: true, pools: [], breakdown: [], destinations: [] });
		});

		// 1. Before auth check completes: render auth-checking gate ONLY, zero workbench mount or child fetches
		syncStore.setAuthState({ checked: false, authenticated: false });
		act(() => { root.render(<App />); });
		expect(container.querySelector("[data-auth-checking]")).not.toBeNull();
		expect(container.querySelector("[data-workbench-shell]")).toBeNull();
		expect(container.querySelector("[data-chat-pane]")).toBeNull();
		expect(container.querySelector("[data-quick-dispatch]")).toBeNull();
		expect(fetched.filter((r) => r.url !== "/api/session")).toHaveLength(0);

		// Cmd+K must not open CommandPalette before authenticated
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); });
		expect(document.body.querySelector("[data-command-palette]")).toBeNull();

		// Non-401 reconnect failure keeps auth gate up with retry button
		act(() => { syncStore.setConnectionStatus("reconnecting"); });
		expect(container.querySelector("[data-auth-retry]")).not.toBeNull();
		expect(container.querySelector("[data-workbench-shell]")).toBeNull();

		// 2. 401 expiry reason is visibly shown on LoginGate (never swallowed)
		act(() => { syncStore.setAuthState({ checked: true, authenticated: false, reason: "会话已过期，请重新登录" }); });
		expect(container.querySelector("[data-auth-reason]")?.textContent).toContain("会话已过期，请重新登录");
		expect(container.querySelector("[data-workbench-shell]")).toBeNull();

		// 3. Authenticated under LEAF_REQUIRE_AUTH=1 (mode: owner) exposes sign-out and executes DELETE /api/session
		act(() => {
			syncStore.hydrate(makeBootstrap());
			syncStore.setAuthState({ checked: true, authenticated: true });
		});
		await flushUntil(() => container.querySelector("[data-rail-settings]") !== null);
		expect(container.querySelector("[data-workbench-shell]")).not.toBeNull();

		expect(container.querySelector('[data-rail-sign-out], [data-sign-out], [aria-label="退出登录"]')).toBeNull();
		act(() => { container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click(); });
		await flushUntil(() => container.querySelector("[data-settings-page] footer [data-sign-out]") !== null);
		act(() => { Object.defineProperty(window, "innerWidth", { value: 390 }); window.dispatchEvent(
			new Event("resize")); });
		await flushUntil(() => container.querySelector("[data-topbar]") !== null);
		expect(container.querySelector('[data-topbar] :is([data-sign-out], [aria-label="退出登录"])')).toBeNull();
		expect(container.querySelectorAll("[data-sign-out]")).toHaveLength(1);
		act(() => { container.querySelector<HTMLButtonElement>("[data-sign-out]")!.click(); });
		await flushUntil(() => container.querySelector("[data-auth-reason]")?.textContent?.includes("已退出登录") === true);

		expect(fetched.some((r) => r.url.endsWith("/api/session") && r.method === "DELETE" && r.click ===
			"signout")).toBe(true);
		expect(onAuthChangeSpy).toHaveBeenCalledWith(false, "已退出登录，请重新输入口令");
		expect(container.querySelector("[data-workbench-shell]")).toBeNull();

		// 4. Open local mode (mode: local) does not show sign-out button
		sessionMode = "local";
		act(() => {
			syncStore.hydrate(makeBootstrap());
			syncStore.setAuthState({ checked: true, authenticated: true });
		});
		await flushUntil(() => container.querySelector("[data-workbench-shell]") !== null);
		await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
		expect(container.querySelector("[data-settings-page]")).not.toBeNull();
		expect(container.querySelector("[data-sign-out]")).toBeNull();
	});

	it(
		"real SyncEngine maps mid-session 401 'Sign in required' to clear expiry reason and " +
			"SettingsPage renders sign-out action when provided",
		async () => {
		const store = new SyncStore();
		const engine = new SyncEngine({
			store,
			cache: new ColdCache(),
			fetchJson: async () => { throw new ApiError("Sign in required", { status: 401, code: "signin" }); },
			createChannel: () => null,
			createEventSource: () => ({ addEventListener() {}, onopen: null, onerror: null, close() {} }),
		});
		store.setAuthState({ checked: true, authenticated: true });
		engine.onAuthChange(false, "Sign in required");
		expect(store.getAuthState()).toEqual({ checked: true, authenticated: false, reason: "会话已失效，请重新登录" });

		const onSignOut = vi.fn();
		const fetchImpl = vi.fn(async () => jsonRes({ ok: true, models: [], settings: {}, pools: [],
			breakdown: [], destinations: [] })) as unknown as typeof fetch;
		act(() => { root.render(<SettingsPage onSignOut={onSignOut} fetchImpl={fetchImpl}
			spendCache={new ColdCache()} />); });
		const signOutBtn = container.querySelector<HTMLButtonElement>("[data-sign-out]");
		expect(signOutBtn?.textContent).toContain("退出登录");
		await act(async () => { signOutBtn!.click(); await Promise.resolve(); await Promise.resolve(); });
		expect(onSignOut).toHaveBeenCalledTimes(1);
	});
});

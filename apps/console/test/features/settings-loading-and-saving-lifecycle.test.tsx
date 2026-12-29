// @vitest-environment jsdom
import { ColdCache } from "@/data/cold-cache.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil } from "../helpers/dom.ts";

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function setInput(el: HTMLInputElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flush(rounds = 4): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
	}
}

describe("SettingsPage separates loading/saving lifecycles from background sync & queues follow-up sync", () => {
	let container: HTMLDivElement;
	let root: Root;
	let originalEventSource: typeof EventSource | undefined;

	beforeEach(() => {
		delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
		delete (window as unknown as { __LEAF_DESKTOP_HOST__?: unknown }).__LEAF_DESKTOP_HOST__;
		originalEventSource = globalThis.EventSource;
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		if (originalEventSource === undefined) delete (globalThis as { EventSource?: typeof EventSource }).EventSource;
		else globalThis.EventSource = originalEventSource;
		vi.restoreAllMocks();
	});

	async function saveProviderKeyInForm() {
		const keyInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!;
		expect(keyInput).not.toBeNull();
		act(() => setInput(keyInput, "sk-test-i4199-123456"));
		const form = container.querySelector<HTMLFormElement>("[data-provider-key-form]")!;
		await act(async () => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
	}

	it("clears loadingModelConfig and unlocks form when background sync races with initial load (sync succeeds or fails)",
		async () => {
		const settingsGets: Deferred<Response>[] = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				const d = deferred<Response>();
				settingsGets.push(d);
				return d.promise;
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
				return Promise.resolve(jsonRes({ ok: true, providers: [] }));
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				return Promise.resolve(jsonRes({ ok: true, providers: [{ provider: "openai", configured: true,
					source: "provider-keys.json" }] }));
			}
			if (url.endsWith("/api/onboarding/status")) return Promise.resolve(jsonRes({}));
			if (url.includes("/api/monitor/spend")) return Promise.resolve(jsonRes({ window: "24h",
				totalUsd: 0, pools: [], breakdown: [], destinations: [] }));
			if (url.includes("/api/nodes")) return Promise.resolve(jsonRes({ ok: true, nodes: [] }));
			return Promise.resolve(jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => settingsGets.length === 1);
		expect(container.textContent).toContain("正在读取配置…");

		// Trigger background sync while initial load GET #0 is still in flight.
		await saveProviderKeyInForm();
		await flushUntil(() => settingsGets.length === 2);

		// Background sync GET #1 fails; initial load GET #0 still resolves and must hydrate & unlock form.
		await act(async () => {
			settingsGets[1]!.reject(new Error("transient network error"));
			await Promise.resolve();
		});
		await act(async () => {
			settingsGets[0]!.resolve(jsonRes({ ok: true, settings: { rootRuntime: "api", "model.root": "gpt-4.1",
				reasoningEffort: "medium" }, models: ["gpt-4.1"] }));
			await Promise.resolve();
		});
		await flushUntil(() => !container.textContent?.includes("正在读取配置…"));
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		expect(rootSelect.disabled).toBe(false);
		expect(rootSelect.value).toBe("gpt-4.1");
	});

	it("keeps newer sync payload and clears loadingModelConfig when background sync resolves before stale initial load",
		async () => {
		const settingsGets: Deferred<Response>[] = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				const d = deferred<Response>();
				settingsGets.push(d);
				return d.promise;
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "GET") return Promise.resolve(
				jsonRes({ ok: true, providers: [] }));
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				return Promise.resolve(jsonRes({ ok: true, providers: [{ provider: "openai", configured: true,
					source: "provider-keys.json" }] }));
			}
			if (url.endsWith("/api/onboarding/status")) return Promise.resolve(jsonRes({}));
			if (url.includes("/api/monitor/spend")) return Promise.resolve(jsonRes({ window: "24h",
				totalUsd: 0, pools: [], breakdown: [], destinations: [] }));
			if (url.includes("/api/nodes")) return Promise.resolve(jsonRes({ ok: true, nodes: [] }));
			return Promise.resolve(jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => settingsGets.length === 1);

		await saveProviderKeyInForm();
		await flushUntil(() => settingsGets.length === 2);

		// Newer sync GET #1 succeeds first with gpt-4o.
		await act(async () => {
			settingsGets[1]!.resolve(jsonRes({ ok: true, settings: { rootRuntime: "api", "model.root": "gpt-4o" },
				models: ["gpt-4o", "gpt-4.1"] }));
			await Promise.resolve();
		});
		await flushUntil(() => !container.textContent?.includes("正在读取配置…"));
		expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value).toBe("gpt-4o");

		// Stale initial load GET #0 resolves later with older gpt-4.1 -> MUST NOT overwrite gpt-4o.
		await act(async () => {
			settingsGets[0]!.resolve(jsonRes({ ok: true, settings: { rootRuntime: "api", "model.root": "gpt-4.1" },
				models: ["gpt-4.1"] }));
			await Promise.resolve();
		});
		await flush(2);
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		expect(rootSelect.disabled).toBe(false);
		expect(rootSelect.value).toBe("gpt-4o");
	});

	it("clears savingModelConfig when background sync completes while PUT /api/settings is in flight", async () => {
		const saveDeferred = deferred<Response>();
		let getCount = 0;
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				getCount += 1;
				return Promise.resolve(jsonRes({
					ok: true,
					settings: { rootRuntime: "api", projectRuntime: "api", "model.root": "gpt-5.4",
						reasoningEffort: getCount === 1 ? "medium" : "high" },
					models: ["gpt-5.4", "gpt-4o"],
				}));
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				return saveDeferred.promise;
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "GET") return Promise.resolve(
				jsonRes({ ok: true, providers: [] }));
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				return Promise.resolve(jsonRes({ ok: true, providers: [{ provider: "openai", configured: true,
					source: "provider-keys.json" }] }));
			}
			if (url.endsWith("/api/onboarding/status")) return Promise.resolve(jsonRes({}));
			if (url.includes("/api/monitor/spend")) return Promise.resolve(jsonRes({ window: "24h",
				totalUsd: 0, pools: [], breakdown: [], destinations: [] }));
			if (url.includes("/api/nodes")) return Promise.resolve(jsonRes({ ok: true, nodes: [] }));
			return Promise.resolve(jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')
			?.disabled === false);

		// Edit thinking level so form becomes dirty, then submit save.
		const highBtn = container.querySelector<HTMLButtonElement>('[data-thinking-option="high"]')!;
		act(() => highBtn.click());
		const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
		expect(saveBtn.disabled).toBe(false);
		act(() => saveBtn.click());
		await flushUntil(() => saveBtn.textContent === "保存中…");

		// Trigger background sync while PUT is still pending.
		await saveProviderKeyInForm();
		await flushUntil(() => getCount === 2);
		expect(saveBtn.textContent).toBe("保存中…");

		// Resolve PUT -> savingModelConfig MUST reset to false (never stuck in "保存中…").
		await act(async () => {
			saveDeferred.resolve(jsonRes({
				ok: true,
				settings: { rootRuntime: "api", projectRuntime: "api", "model.root": "gpt-5.4", reasoningEffort: "high" },
				models: ["gpt-5.4", "gpt-4o"],
			}));
			await Promise.resolve();
		});
		await flushUntil(() => saveBtn.textContent === "保存更改");
		expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.disabled).toBe(false);
	});

	it("queues a follow-up forceRuntime fetch instead of dropping or applying stale pre-save GET with forceRuntime=true",
		async () => {
		const bgGets: Deferred<Response>[] = [];
		let deferBgGets = false;
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				if (deferBgGets) {
					const d = deferred<Response>();
					bgGets.push(d);
					return d.promise;
				}
				return Promise.resolve(jsonRes({
					ok: true,
					settings: { rootRuntime: "claude-cli", projectRuntime: "claude-cli", "model.root": "" },
					models: [],
				}));
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				return Promise.resolve(jsonRes({
					ok: true,
					settings: { rootRuntime: "api", projectRuntime: "api" },
					models: [],
				}));
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "GET") return Promise.resolve(
				jsonRes({ ok: true, providers: [] }));
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				return Promise.resolve(jsonRes({ ok: true, providers: [{ provider: "openai", configured: true,
					source: "provider-keys.json" }] }));
			}
			if (url.endsWith("/api/nodes")) return Promise.resolve(jsonRes({ ok: true, nodes: [] }));
			if (url.endsWith("/api/onboarding/status")) return Promise.resolve(jsonRes({}));
			if (url.includes("/api/monitor/spend")) return Promise.resolve(jsonRes({ window: "24h",
				totalUsd: 0, pools: [], breakdown: [], destinations: [] }));
			if (url.includes("/api/nodes")) return Promise.resolve(jsonRes({ ok: true, nodes: [] }));
			return Promise.resolve(jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage showDesktopCapabilities={true} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')
			?.disabled === false);

		act(() => container.querySelector<HTMLButtonElement>("[data-provider-keys-toggle]")!.click());
		await flushUntil(() => container.querySelector('[data-provider-key-input="apiKey"]') !== null);

		// User dirties rootRuntime to codex-cli (saved is claude-cli).
		act(() => container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')!.click());
		expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.getAttribute(
			"aria-pressed")).toBe("true");

		// 1) Saving without switching starts a non-forcing background GET.
		deferBgGets = true;
		const setAsRuntime = container.querySelector<HTMLInputElement>('[data-provider-key-input="setAsRuntime"]')!;
		expect(setAsRuntime.checked).toBe(true);
		act(() => setAsRuntime.click());
		await saveProviderKeyInForm();
		await flushUntil(() => bgGets.length === 1);

		// 2) Activating that provider while the GET is in flight forces a follow-up sync.
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-activate="openai"]')!.click());
		await flush(2);
		// Must NOT fire overlapping concurrent GET while #0 is in flight.
		expect(bgGets.length).toBe(1);

		// 3) Stale pre-save GET #0 resolves with old claude-cli -> MUST NOT overwrite dirty codex-cli with forceRuntime=true,
		//    and MUST schedule follow-up GET #1!
		await act(async () => {
			bgGets[0]!.resolve(jsonRes({
				ok: true,
				settings: { rootRuntime: "claude-cli", projectRuntime: "claude-cli", "model.root": "" },
				models: [],
			}));
			await Promise.resolve();
		});
		await flushUntil(() => bgGets.length === 2);
		expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.getAttribute(
			"aria-pressed")).toBe("true");

		// 4) Follow-up post-save GET #1 resolves with api -> applies with forceRuntime=true!
		await act(async () => {
			bgGets[1]!.resolve(jsonRes({
				ok: true,
				settings: { rootRuntime: "api", projectRuntime: "api", "model.root": "gpt-4.1" },
				models: ["gpt-4.1"],
			}));
			await Promise.resolve();
		});
		await flushUntil(() => container.querySelector('[data-runtime-option="rootRuntime:api"]')
			?.getAttribute("aria-pressed") === "true");
	});

	it("renders lightweight tool model selector with verbatim copy and saves/resets model.tool cleanly", async () => {
		const savedPatches: Record<string, unknown>[] = [];
		let currentTool = "";
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				return Promise.resolve(jsonRes({
					ok: true,
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: "openai",
						"model.root": "gpt-4.1",
						...(currentTool ? { "model.tool": currentTool } : {}),
					},
					models: ["gpt-4.1", "gpt-4o-mini"],
					credentials: [{ provider: "openai", configured: true, source: "provider-keys.json" }],
				}));
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				const patch = parsed.settings ?? {};
				savedPatches.push(patch);
				if (Object.hasOwn(patch, "model.tool")) {
					currentTool = typeof patch["model.tool"] === "string" ? patch["model.tool"].trim() : "";
				}
				return Promise.resolve(jsonRes({
					ok: true,
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: "openai",
						"model.root": "gpt-4.1",
						...(currentTool ? { "model.tool": currentTool } : {}),
					},
					models: ["gpt-4.1", "gpt-4o-mini"],
				}));
			}
			if (url.endsWith("/api/settings/provider-models")) {
				return Promise.resolve(jsonRes({ models: ["gpt-4.1", "gpt-4o-mini"] }));
			}
			if (url.endsWith("/api/settings/provider-keys")) {
				return Promise.resolve(jsonRes({ ok: true, providers: [{ provider: "openai", configured: true, source: "provider-keys.json" }] }));
			}
			if (url.endsWith("/api/onboarding/status")) return Promise.resolve(jsonRes({}));
			if (url.includes("/api/monitor/spend")) return Promise.resolve(jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] }));
			if (url.includes("/api/nodes")) return Promise.resolve(jsonRes({ ok: true, nodes: [] }));
			return Promise.resolve(jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => container.querySelector<HTMLSelectElement>('[data-setting-select="model.tool"]')?.disabled === false);

		expect(container.textContent).toContain("轻量工具模型");
		expect(container.textContent).toContain("用于后台记忆整理、上下文压缩与高频轻量辅助，默认优先选用低成本快模型以节省主力额度。");

		const toolSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.tool"]')!;
		expect(toolSelect).not.toBeNull();
		expect(toolSelect.options[0]?.textContent).toBe("自动匹配低成本快模型（推荐）");
		expect(toolSelect.value).toBe("");

		await flushUntil(() => [...toolSelect.options].some((o) => o.value === "gpt-4o-mini"));
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(toolSelect, "gpt-4o-mini");
			toolSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});

		const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
		expect(saveBtn.disabled).toBe(false);
		await act(async () => {
			saveBtn.click();
			await Promise.resolve();
		});
		await flushUntil(() => savedPatches.length === 1);
		expect(savedPatches[0]).toEqual({ "model.tool": "gpt-4o-mini" });

		// Reset back to auto
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(toolSelect, "");
			toolSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => {
			saveBtn.click();
			await Promise.resolve();
		});
		await flushUntil(() => savedPatches.length === 2);
		expect(savedPatches[1]).toEqual({ "model.tool": "" });
	});
});

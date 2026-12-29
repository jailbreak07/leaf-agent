// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flush, flushUntil } from "../helpers/dom.ts";

function setInput(el: HTMLInputElement | HTMLSelectElement, value: string): void {
	const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

function maskKey(key: string): string {
	return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function makeBootstrap(): BootstrapResponse {
	const now = Date.UTC(2026, 11, 19, 12, 0, 0);
	return {
		epoch: "e-i4091", minSeq: 1, seq: 3, serverTime: now, build: "test",
		actors: [{ id: "agent1", name: "主对话", kind: "root", status: "idle", updatedAt: now }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
	};
}

describe("Remote browser mode hides desktop capabilities and manages provider API keys / Base URL", () => {
	let container: HTMLDivElement;
	let root: Root;
	const originalLocation = window.location;

	function mockLocation(urlStr: string): void {
		const u = new URL(urlStr);
		Object.defineProperty(window, "location", {
			configurable: true,
			value: {
				href: u.href, origin: u.origin, protocol: u.protocol, host: u.host, hostname: u.hostname,
				port: u.port, pathname: u.pathname, search: u.search, hash: u.hash,
				assign: vi.fn(), replace: vi.fn(), reload: vi.fn(), toString: () => u.href,
			},
		});
	}

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		delete (window as unknown as Record<string, unknown>).__TAURI__;
		delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
		delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		delete (window as unknown as Record<string, unknown>).__TAURI__;
		delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
		vi.restoreAllMocks();
	});

	it(
		"hides desktop capabilities panel in remote browser mode (App + standalone SettingsPage) while " +
			"keeping local loopback & native desktop behavior unchanged",
		async () => {
		mockLocation("https://leaf.example.com/settings");
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.reset();
		syncStore.hydrate(makeBootstrap());
		syncStore.setAuthState({ checked: true, authenticated: true });

		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api",
				projectRuntime: "api" }, models: [] });
			if (url.includes("/api/session")) return jsonRes({ signedIn: true, needSignIn: false,
				mode: "passphrase", role: "owner" });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			return jsonRes({ ok: true });
		});

		act(() => { root.render(<App />); });
		await flushUntil(() => container.querySelector("[data-settings-page]") !== null);

		// Remote browser via App (authenticated owner): hides desktop capabilities, keeps setup re-entry & provider keys
		expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
		expect(container.querySelector("[data-open-onboarding]")).not.toBeNull();
		expect(container.querySelector("[data-settings-provider-keys]")).not.toBeNull();

		// Standalone SettingsPage on remote hostname also hides desktop capabilities
		act(() => { root.render(<SettingsPage fetchImpl={fetchMock as unknown as typeof fetch}
			spendCache={new ColdCache()} />); });
		await flush();
		expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
		expect(container.querySelector("[data-settings-provider-keys]")).not.toBeNull();

		// Native desktop bridge on any host keeps desktop capabilities visible
		(window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {};
		act(() => {
			root.unmount();
			root = createRoot(container);
			root.render(<SettingsPage fetchImpl={fetchMock as unknown as typeof fetch} spendCache={new ColdCache()} />);
		});
		await flush();
		expect(container.querySelector("[data-settings-desktop-capabilities]")).not.toBeNull();

		// Loopback browser (127.0.0.1) without native bridge keeps desktop capabilities visible and expands provider
		// keys on demand
		delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		mockLocation("http://127.0.0.1:4173/settings");
		act(() => {
			root.unmount();
			root = createRoot(container);
			root.render(<SettingsPage fetchImpl={fetchMock as unknown as typeof fetch} spendCache={new ColdCache()} />);
		});
		await flush();
		expect(container.querySelector("[data-settings-desktop-capabilities]")).not.toBeNull();
		expect(container.querySelector("[data-provider-key-form]")).toBeNull();
		act(() => { container.querySelector<HTMLButtonElement>("[data-provider-keys-toggle]")!.click(); });
		await flushUntil(() => container.querySelector("[data-provider-key-form]") !== null);
		expect(container.querySelector("[data-provider-key-form]")).not.toBeNull();
	});

	it("supports GET/POST/PUT/DELETE /api/settings/provider-keys in remote browser mode without echoing plaintext keys",
		async () => {
		mockLocation("https://selfhosted.acme.dev/settings");
		const requests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
		let settingsGetCount = 0;

		type Entry = {
			provider: "openai" | "anthropic" | "gemini" | "custom";
			configured: boolean; source: "provider-keys.json" | "env";
			keyFingerprint?: string; apiKeyEnv?: string; baseUrl?: string; apiMode?: "chat" | "responses" |
				 "anthropic"; slotCount: number;
		};
		const state: Entry[] = [
			{ provider: "gemini", configured: true, source: "env", keyFingerprint: "AI" + "za...9x12",
				apiKeyEnv: "GEMINI_API_KEY", slotCount: 1 },
		];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
			requests.push({ method, url, body });

			if (url.endsWith("/api/settings") && method === "GET") {
				settingsGetCount += 1;
				return jsonRes({ ok: true, settings: { rootRuntime: "api", projectRuntime: "api" }, models: ["gpt-4.1"] });
			}
			if (url.endsWith("/api/onboarding/status")) return jsonRes({ ok: true, workspaceDir: "/tmp/example-workspace/leaf" });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
				return jsonRes({ ok: true, providers: [...state] });
			}
			if (url.endsWith("/api/settings/provider-keys") && (method === "POST" || method === "PUT")) {
				const provider = String(body?.provider) as Entry["provider"];
				const prevIdx = state.findIndex((p) => p.provider === provider);
				const prev = prevIdx >= 0 ? state[prevIdx] : undefined;
				const rawKey = typeof body?.apiKey === "string" ? body.apiKey : "";
				const rawUrl = body?.baseUrl;
				const nextBaseUrl = rawUrl === "" || rawUrl === null ? undefined : typeof rawUrl === "string"
					? rawUrl : prev?.baseUrl;
				const nextEntry: Entry = {
					provider, configured: true, source: "provider-keys.json",
					keyFingerprint: rawKey ? maskKey(rawKey) : prev?.keyFingerprint ?? "sk-x...0000",
					...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
					...(typeof body?.apiMode === "string" && body.apiMode ? { apiMode: body.apiMode as Entry["apiMode"] } : {}),
					slotCount: 1,
				};
				if (prevIdx >= 0) state[prevIdx] = nextEntry; else state.push(nextEntry);
				return jsonRes({ ok: true, credential: nextEntry, providers: [...state] });
			}
			const del = /\/api\/settings\/provider-keys\/([^/]+)$/.exec(url);
			if (del && method === "DELETE") {
				const target = decodeURIComponent(del[1]!);
				const idx = state.findIndex((p) => p.provider === target && p.source === "provider-keys.json");
				const removed = idx >= 0;
				if (removed) state.splice(idx, 1);
				return jsonRes({ ok: true, provider: target, removed, providers: [...state] });
			}
			return jsonRes({ error: "not found" }, 404);
		}) as unknown as typeof fetch;

		act(() => { root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
		await flushUntil(() => container.querySelector('[data-provider-key-row="gemini"]') !== null);

		expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
		expect(container.querySelector('[data-provider-key-fingerprint="gemini"]')?.textContent).toContain("AI" + "za...9x12");
		expect(container.querySelector('[data-provider-key-delete="gemini"]')).toBeNull();

		const providerSel = container.querySelector<HTMLSelectElement>('[data-provider-key-input="provider"]')!;
		const keyInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!;
		const urlInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
		const modeSel = container.querySelector<HTMLSelectElement>('[data-provider-key-input="apiMode"]')!;
		const saveBtn = container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!;

		// 1. POST new OpenAI provider with custom Base URL & apiMode
		const secretKey1 = "sk-live-secret-1234567890abcdef";
		act(() => {
			setInput(providerSel, "openai");
			setInput(keyInput, secretKey1);
			setInput(urlInput, "https://relay.acme.dev/v1");
			setInput(modeSel, "responses");
		});
		act(() => { saveBtn.click(); });
		await flushUntil(() => container.querySelector('[data-provider-key-row="openai"]') !== null);

		const postCall = requests.find((r) => r.url.endsWith("/api/settings/provider-keys") && r.method === "POST");
		expect(postCall?.body).toEqual({
			provider: "openai",
			apiKey: secretKey1,
			baseUrl: "https://relay.acme.dev/v1",
			apiMode: "responses",
			setAsRuntime: false,
		});
		// Plaintext key is cleared from input and never echoed anywhere in DOM
		expect(keyInput.value).toBe("");
		expect(container.innerHTML).not.toContain(secretKey1);
		expect(container.querySelector('[data-provider-key-fingerprint="openai"]')?.textContent).toBe("sk-l...cdef");
		expect(container.querySelector('[data-provider-key-baseurl="openai"]')?.textContent).toBe(
			"https://relay.acme.dev/v1");
		expect(settingsGetCount).toBeGreaterThanOrEqual(2);

		// 2. PUT update existing OpenAI provider (rotate key + clear Base URL back to official default)
		act(() => { container.querySelector<HTMLButtonElement>('[data-provider-key-edit="openai"]')!.click(); });
		expect(urlInput.value).toBe("https://relay.acme.dev/v1");
		expect(keyInput.value).toBe("");
		const secretKey2 = "sk-live-rotated-9999888877776666";
		act(() => {
			setInput(keyInput, secretKey2);
			setInput(urlInput, "");
		});
		act(() => { saveBtn.click(); });
		await flushUntil(() => container.querySelector('[data-provider-key-fingerprint="openai"]')
			?.textContent === "sk-l...6666");

		const putCall = requests.find((r) => r.url.endsWith("/api/settings/provider-keys") && r.method === "PUT");
		expect(putCall?.body).toMatchObject({ provider: "openai", apiKey: secretKey2, baseUrl: "", setAsRuntime: false });
		expect(keyInput.value).toBe("");
		expect(container.innerHTML).not.toContain(secretKey2);
		expect(container.querySelector('[data-provider-key-baseurl="openai"]')?.textContent).toBe("默认官方地址");

		// cancelling must leave the stored credential untouched
		const action = (label: string) => [...container.querySelectorAll<HTMLButtonElement>(
			'[data-provider-key-row="openai"] button')].find(b => b.textContent === label)!;
		act(() => action("删除").click());
		act(() => action("取消").click());
		expect(requests.some(r => r.method === "DELETE")).toBe(false);
		act(() => { container.querySelector<HTMLButtonElement>('[data-provider-key-delete="openai"]')!.click(); });
		act(() => action("确认删除").click());
		await flushUntil(() => container.querySelector('[data-provider-key-row="openai"]') === null);
		expect(requests.some((r) => r.method === "DELETE" && r.url.endsWith("/api/settings/provider-keys/openai")))
			.toBe(true);
		expect(container.querySelector('[data-provider-key-row="gemini"]')).not.toBeNull();
	});

	it("validates inputs, surfaces 400 backend errors, and blocks mutations cleanly on 403 non-Owner", async () => {
		mockLocation("https://remote.example.org/settings");
		let mode: "ok" | "400" | "403" = "ok";
		const calls: Array<{ method: string; url: string }> = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ method, url });
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, settings: {}, models: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.endsWith("/api/settings/provider-keys")) {
				if (mode === "403") return jsonRes({ code: "FORBIDDEN", error: "Owner role required" }, 403);
				if (method === "GET") return jsonRes({ ok: true, providers: [] });
				if (mode === "400") return jsonRes({ code: "BAD_REQUEST", error: "apiKey or apiKeyEnv is required" }, 400);
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		act(() => { root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
		await flush();

		const keyInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!;
		const urlInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
		const saveBtn = container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!;

		// Client validation: missing API key for cloud provider
		act(() => { saveBtn.click(); });
		expect(container.querySelector("[data-provider-key-error]")?.textContent).toContain("API Key");
		expect(calls.some((c) => c.method === "POST")).toBe(false);

		// Client validation: invalid URL scheme
		act(() => { setInput(urlInput, "ftp://bad.example.com"); setInput(keyInput, "sk-test-123456"); });
		act(() => { saveBtn.click(); });
		expect(container.querySelector("[data-provider-key-error]")?.textContent).toContain("http://");
		expect(calls.some((c) => c.method === "POST")).toBe(false);

		// Backend 400 error surfaced cleanly
		mode = "400";
		act(() => { setInput(urlInput, "https://other.example.com/v1"); });
		act(() => { saveBtn.click(); });
		await flushUntil(() => (container.querySelector("[data-provider-key-error]")?.textContent ??
			"").includes("apiKey or apiKeyEnv is required"));

		// 403 non-Owner disables form cleanly
		mode = "403";
		act(() => {
			root.unmount();
			root = createRoot(container);
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => (container.querySelector("[data-provider-key-error]")?.textContent ?? "").includes("Owner"));
		expect(container.querySelector<HTMLButtonElement>("[data-provider-key-save]")?.disabled).toBe(true);
	});
});

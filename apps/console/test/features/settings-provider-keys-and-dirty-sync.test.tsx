// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppLocation, confirmRouteLeave, HOME_LOCATION } from "@/core/state/app-route.ts";
import { notifySettingsUpdated, resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import type { ProviderCredentialSummary } from "@/features/settings/ProviderKeysSection.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushUntil, setInputValue } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

describe("Budget and concurrency undo dirty-state sync", () => {
	const SETTINGS_LOC: AppLocation = { ...HOME_LOCATION, tab: "settings" };

	const CHAT_LOC: AppLocation = { ...HOME_LOCATION, tab: "chat" };

	describe("Settings budget & concurrency undo/sync consistency and cross-section unsaved leave guard", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			resetActiveRuntimeCacheForTest();
			vi.restoreAllMocks();
		});

		function createHarness() {
			let dailyLimitCents: number | null = null;
			let monthlyLimitCents: number | null = 5000;
			let cliMaxConcurrent: Record<string, number> = { "cli-codex": 4, "cli-claude-code": 2 };
			let maxConcurrent = 6;
			const providers: ProviderCredentialSummary[] = [
				{
					provider: "openai",
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: "sk-o...1234",
					baseUrl: "https://old-relay.example/v1",
					apiMode: "chat",
				},
			];
			const settingsWrites: Record<string, unknown>[] = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/runtime-pools")) return jsonRes({ ok: true, clientLocality: "local", slots: [] });
				if (url.endsWith("/api/onboarding/local-tools?quick=1")) {
					return jsonRes({ ok: true, codingClis: [{ id: "cli-codex", readiness: "ready" }, {
						id: "cli-claude-code", readiness: "ready" }] });
				}
				if (url.endsWith("/api/onboarding/status")) {
					return jsonRes({ workspaceDir: "/tmp/ws", activeProviderKind: "openai", providerKind: "openai" });
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
					return jsonRes({ ok: true, providers: providers.map((p) => ({ ...p })) });
				}
				if (url.includes("/api/monitor/spend")) {
					return jsonRes({
						window: "24h",
						totalUsd: 1,
						pools: [],
						breakdown: [],
						destinations: [],
						budget: {
							daily: {
								spentCents: 100,
								limitCents: dailyLimitCents,
								percent: dailyLimitCents ? Math.round((10000 / dailyLimitCents) * 10) / 10 : null,
								exceeded: dailyLimitCents !== null && 100 >= dailyLimitCents,
								warning: false,
							},
							monthly: {
								spentCents: 100,
								limitCents: monthlyLimitCents,
								percent: monthlyLimitCents ? Math.round((10000 / monthlyLimitCents) * 10) / 10 : null,
								exceeded: monthlyLimitCents !== null && 100 >= monthlyLimitCents,
								warning: false,
							},
						},
					});
				}
				if (url.endsWith("/api/settings") && method === "PUT") {
					const patch = (JSON.parse(String(init?.body ?? "{}")) as { settings: Record<string, unknown> }).settings;
					settingsWrites.push(structuredClone(patch));
					if ("dailyBudgetCents" in patch) dailyLimitCents = (patch.dailyBudgetCents as number | null) ?? null;
					if ("monthlyBudgetCents" in patch) monthlyLimitCents = (patch.monthlyBudgetCents as number | null) ?? null;
					if (patch.cliMaxConcurrent && typeof patch.cliMaxConcurrent === "object") {
						cliMaxConcurrent = { ...cliMaxConcurrent, ...(patch.cliMaxConcurrent as Record<string, number>) };
						maxConcurrent = typeof patch.maxConcurrent === "number"
							? patch.maxConcurrent
							: Math.min(64, Object.values(cliMaxConcurrent).reduce((sum, n) => sum + n, 0));
					} else if (typeof patch.maxConcurrent === "number") {
						maxConcurrent = patch.maxConcurrent;
					}
					return jsonRes({
						ok: true,
						settings: {
							workspaceDir: "/tmp/ws",
							rootRuntime: "api",
							projectRuntime: "api",
							activeProviderKind: "openai",
							providerKind: "openai",
							reasoningEffort: "medium",
							compactAtTokens: 300000,
							"desktop.imports": { codingCliIds: ["cli-codex", "cli-claude-code"] },
							cliMaxConcurrent: { ...cliMaxConcurrent },
							maxConcurrent,
							dailyBudgetCents: dailyLimitCents,
							monthlyBudgetCents: monthlyLimitCents,
						},
						credentials: providers.map((p) => ({ ...p })),
					});
				}
				if (url.endsWith("/api/settings")) {
					return jsonRes({
						ok: true,
						settings: {
							workspaceDir: "/tmp/ws",
							rootRuntime: "api",
							projectRuntime: "api",
							activeProviderKind: "openai",
							providerKind: "openai",
							reasoningEffort: "medium",
							compactAtTokens: 300000,
							"desktop.imports": { codingCliIds: ["cli-codex", "cli-claude-code"] },
							cliMaxConcurrent: { ...cliMaxConcurrent },
							maxConcurrent,
						},
						fields: [{ key: "maxConcurrent", value: maxConcurrent }],
						credentials: providers.map((p) => ({ ...p })),
					});
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			return {
				fetchImpl,
				settingsWrites,
				setExternalBudget: (daily: number | null, monthly: number | null) => {
					dailyLimitCents = daily;
					monthlyLimitCents = monthly;
				},
				setExternalConcurrency: (next: Record<string, number>, total: number) => {
					cliMaxConcurrent = { ...next };
					maxConcurrent = total;
				},
				getBudget: () => ({ dailyLimitCents, monthlyLimitCents }),
				getConcurrency: () => ({ cliMaxConcurrent, maxConcurrent }),
			};
		}

		async function mountSettings(fetchImpl: typeof fetch) {
			await act(async () => {
				root.render(<SettingsPage showDesktopCapabilities fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(
				() => container.querySelector('[data-settings-dirty="false"]') !== null
					&& container.querySelector('[data-budget-periods] input') !== null
					&& container.querySelector('[data-concurrency-limit="cli-codex"]') !== null,
			);
		}

		it("clears budget dirty state on undo, syncs external budget updates, and only writes the edited period",
			async () => {
			const h = createHarness();
			await mountSettings(h.fetchImpl);

			const budgetCard = container.querySelector("[data-spend-pools]")!;
			const [dailyInput, monthlyInput] = [...budgetCard.querySelectorAll<HTMLInputElement>(
				"input")] as [HTMLInputElement, HTMLInputElement];
			const saveBudgetBtn = [...budgetCard.querySelectorAll<HTMLButtonElement>("button")].find((
				b) => b.textContent?.includes("保存预算"))!;

			expect(dailyInput.value).toBe("");
			expect(monthlyInput.value).toBe("50.00");
			expect(saveBudgetBtn.disabled).toBe(true);

			// Type 2 then delete back to empty -> save button must return to disabled
			act(() => setInputValue(dailyInput, "2"));
			expect(saveBudgetBtn.disabled).toBe(false);
			act(() => setInputValue(dailyInput, ""));
			expect(saveBudgetBtn.disabled).toBe(true);

			// External sync sets daily limit to $3.00 -> input must sync to "3.00"
			h.setExternalBudget(300, 5000);
			act(() => notifySettingsUpdated(true));
			await flushUntil(() => budgetCard.textContent?.includes("$3.00") ?? false);
			expect(dailyInput.value).toBe("3.00");
			expect(saveBudgetBtn.disabled).toBe(true);

			// Edit only monthly budget 50 -> 51 and save -> PUT must NOT overwrite dailyBudgetCents
			act(() => setInputValue(monthlyInput, "51"));
			expect(saveBudgetBtn.disabled).toBe(false);
			await act(async () => saveBudgetBtn.click());
			await flushUntil(() => h.settingsWrites.length === 1);
			expect(h.settingsWrites[0]).toEqual({ monthlyBudgetCents: 5100 });
			expect(h.getBudget()).toEqual({ dailyLimitCents: 300, monthlyLimitCents: 5100 });
			expect(dailyInput.value).toBe("3.00");

			// Typing equivalent numeric form ("3.00" -> "4" -> "3") clears dirty without snapping while backspacing
			act(() => setInputValue(dailyInput, "3.0"));
			expect(dailyInput.value).toBe("3.0");
			expect(saveBudgetBtn.disabled).toBe(true);
			act(() => setInputValue(dailyInput, "4"));
			expect(saveBudgetBtn.disabled).toBe(false);
			act(() => setInputValue(dailyInput, "3"));
			expect(saveBudgetBtn.disabled).toBe(true);
			h.setExternalBudget(100, 5100);
			act(() => notifySettingsUpdated(true));
			await flushUntil(() => dailyInput.value === "1.00");
		});

		it("clears concurrency draft on undo, syncs external lower limit, and only writes the edited CLI", async () => {
			const h = createHarness();
			await mountSettings(h.fetchImpl);

			const form = container.querySelector<HTMLFormElement>("[data-cli-concurrency]")!;
			const codexInput = container.querySelector<HTMLInputElement>('[data-concurrency-limit="cli-codex"]')!;
			const claudeInput = container.querySelector<HTMLInputElement>('[data-concurrency-limit="cli-claude-code"]')!;
			const saveBtn = form.querySelector<HTMLButtonElement>("button")!;

			expect(codexInput.value).toBe("4");
			expect(claudeInput.value).toBe("2");
			expect(saveBtn.disabled).toBe(true);

			// Codex 4 -> 5 -> 4
			act(() => setInputValue(codexInput, "5"));
			expect(saveBtn.disabled).toBe(false);
			act(() => setInputValue(codexInput, "4"));
			expect(saveBtn.disabled).toBe(true);

			// External sync lowers Codex to 1 -> input must reflect 1 instead of resurrected 4
			h.setExternalConcurrency({ "cli-codex": 1, "cli-claude-code": 2 }, 3);
			act(() => notifySettingsUpdated(true));
			await flushUntil(() => form.textContent?.includes("总并发上限 3") ?? false);
			expect(codexInput.value).toBe("1");
			expect(saveBtn.disabled).toBe(true);

			// Edit only Claude 2 -> 3 and save -> PUT must NOT write stale Codex=4 back
			act(() => setInputValue(claudeInput, "3"));
			expect(saveBtn.disabled).toBe(false);
			await act(async () => saveBtn.click());
			await flushUntil(() => h.settingsWrites.length === 1);
			expect(h.settingsWrites[0]).toEqual({ cliMaxConcurrent: { "cli-claude-code": 3 } });
			expect(h.getConcurrency()).toEqual({ cliMaxConcurrent: { "cli-codex": 1, "cli-claude-code": 3 }, maxConcurrent: 4 });
		});

		it(
			"guards route leave and beforeunload when editing only budget, concurrency, or provider Base " +
				"URL, and clears on revert",
			async () => {
			const h = createHarness();
			await mountSettings(h.fetchImpl);

			const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
			const checkUnloadBlocked = () => {
				const ev = new Event("beforeunload", { cancelable: true });
				window.dispatchEvent(ev);
				return ev.defaultPrevented;
			};

			// Clean state: leave allowed, no confirm, no beforeunload block
			expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC)).toBe(true);
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(checkUnloadBlocked()).toBe(false);

			// 1) Budget-only edit blocks leave with in-app confirmation (never window.confirm) and clears when reverted
			const dailyInput = container.querySelector<HTMLInputElement>("[data-budget-periods] input")!;
			act(() => setInputValue(dailyInput, "5"));
			expect(confirmRouteLeave(SETTINGS_LOC, SETTINGS_LOC)).toBe(true);
			expect(confirmSpy).not.toHaveBeenCalled();
			const proceed1 = vi.fn();
			act(() => { expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC, proceed1)).toBe(false); });
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(container.querySelector("[data-settings-leave-dialog]")).not.toBeNull();
			act(() => container.querySelector<HTMLButtonElement>("[data-settings-leave-cancel]")!.click());
			expect(proceed1).not.toHaveBeenCalled();
			expect(container.querySelector("[data-settings-leave-dialog]")).toBeNull();
			expect(checkUnloadBlocked()).toBe(true);

			act(() => setInputValue(dailyInput, ""));
			expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC)).toBe(true);
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(checkUnloadBlocked()).toBe(false);

			// 2) Concurrency-only edit blocks leave and clears when reverted
			const codexInput = container.querySelector<HTMLInputElement>('[data-concurrency-limit="cli-codex"]')!;
			act(() => setInputValue(codexInput, "5"));
			act(() => { expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC)).toBe(false); });
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(container.querySelector("[data-settings-leave-dialog]")).not.toBeNull();
			act(() => container.querySelector<HTMLButtonElement>("[data-settings-leave-cancel]")!.click());
			expect(checkUnloadBlocked()).toBe(true);

			act(() => setInputValue(codexInput, "4"));
			expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC)).toBe(true);
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(checkUnloadBlocked()).toBe(false);

			// 3) Provider Base URL edit blocks leave (clicking Edit alone does not) and clears on revert
			act(() => container.querySelector<HTMLButtonElement>("[data-provider-keys-toggle]")!.click());
			await flushUntil(() => container.querySelector('[data-provider-key-edit="openai"]') !== null);
			act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-edit="openai"]')!.click());
			expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC)).toBe(true);
			expect(confirmSpy).not.toHaveBeenCalled();

			const baseUrlInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
			act(() => setInputValue(baseUrlInput, "https://new-relay.example/v1"));
			act(() => { expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC)).toBe(false); });
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(container.querySelector("[data-settings-leave-dialog]")).not.toBeNull();
			act(() => container.querySelector<HTMLButtonElement>("[data-settings-leave-cancel]")!.click());
			expect(checkUnloadBlocked()).toBe(true);

			act(() => setInputValue(baseUrlInput, "https://old-relay.example/v1"));
			expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC)).toBe(true);
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(checkUnloadBlocked()).toBe(false);

			// 4) Editing multiple sections at once triggers only a single in-app confirm dialog and invokes proceed on confirm
			const wsInput = container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')!;
			act(() => {
				setInputValue(wsInput, "/tmp/ws-dirty");
				setInputValue(dailyInput, "9");
				setInputValue(codexInput, "6");
			});
			const proceedMulti = vi.fn();
			act(() => { expect(confirmRouteLeave(CHAT_LOC, SETTINGS_LOC, proceedMulti)).toBe(false); });
			expect(confirmSpy).not.toHaveBeenCalled();
			expect(container.querySelectorAll("[data-settings-leave-dialog]")).toHaveLength(1);
			act(() => container.querySelector<HTMLButtonElement>("[data-settings-leave-confirm]")!.click());
			expect(proceedMulti).toHaveBeenCalledOnce();
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("ProviderKeysSection local CLI defaults and external sync", () => {
	function setControlValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
		const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	describe("ProviderKeysSection local_cli default setAsRuntime & external settings sync while expanded", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
			delete (window as unknown as { __LEAF_DESKTOP_HOST__?: unknown }).__LEAF_DESKTOP_HOST__;
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it(
			"does not default-check setAsRuntime for local_cli users adding their first API provider and " +
				"truthfully describes runtime switching",
			async () => {
			let providers: ProviderCredentialSummary[] = [];
			let rootRuntime = "codex-cli";
			let projectRuntime = "codex-cli";
			let activeProviderKind = "local_cli";
			const keyWrites: Record<string, unknown>[] = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({
						ok: true,
						settings: { rootRuntime, projectRuntime, activeProviderKind, providerKind: activeProviderKind },
						credentials: [...providers],
						models: [],
					});
				}
				if (url.endsWith("/api/onboarding/status")) {
					return jsonRes({ workspaceDir: "/tmp/ws", activeProviderKind, providerKind: activeProviderKind });
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
					return jsonRes({ ok: true, providers: [...providers] });
				}
				if (url.endsWith("/api/settings/provider-keys") && (method === "POST" || method === "PUT")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					keyWrites.push(body);
					const next: ProviderCredentialSummary = {
						provider: body.provider as ProviderCredentialSummary["provider"],
						configured: true,
						source: "provider-keys.json",
						...(typeof body.baseUrl === "string" && body.baseUrl ? { baseUrl: body.baseUrl } : {}),
					};
					providers = [...providers.filter((p) => p.provider !== next.provider), next];
					if (body.setAsRuntime === true) {
						rootRuntime = "api";
						projectRuntime = "api";
						activeProviderKind = next.provider;
					}
					return jsonRes({ ok: true, credential: next, providers: [...providers] });
				}
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
					mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<SettingsPage showDesktopCapabilities={true} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(() => container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')
				?.getAttribute("aria-pressed") === "true");

			// Expand provider keys card
			act(() => container.querySelector<HTMLButtonElement>("[data-provider-keys-toggle]")!.click());
			await flushUntil(() => container.querySelector("[data-provider-keys-empty]") !== null &&
				!container.textContent?.includes("正在读取"));

			const runtimeCb = container.querySelector<HTMLInputElement>('[data-provider-key-input="setAsRuntime"]')!;
			expect(runtimeCb.checked).toBe(false);
			expect(runtimeCb.closest("label")?.textContent).toContain("主对话");
			expect(runtimeCb.closest("label")?.textContent).toContain("后台任务");

			// Add first loopback custom API provider without checking setAsRuntime -> must NOT switch runtimes
			act(() => {
				setControlValue(container.querySelector<HTMLSelectElement>('[data-provider-key-input="provider"]')!, "custom");
				setControlValue(container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!,
					"http://127.0.0.1:11434/v1");
			});
			act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
			await flushUntil(() => container.querySelector('[data-provider-key-row="custom"]') !== null);

			expect(keyWrites).toHaveLength(1);
			expect(keyWrites[0]).toMatchObject({
				provider: "custom",
				baseUrl: "http://127.0.0.1:11434/v1",
				setAsRuntime: false,
			});
			expect(rootRuntime).toBe("codex-cli");
			expect(projectRuntime).toBe("codex-cli");
			expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.getAttribute(
				"aria-pressed")).toBe("true");
			expect(container.querySelector('[data-runtime-option="projectRuntime:codex-cli"]')?.getAttribute(
				"aria-pressed")).toBe("true");
			expect(container.querySelector<HTMLButtonElement>('[data-provider-key-activate="custom"]')?.title).toContain("主对话");

			// Explicit opt-in still switches runtime when user intentionally checks the box
			act(() => {
				setControlValue(container.querySelector<HTMLSelectElement>('[data-provider-key-input="provider"]')!, "openai");
				setControlValue(container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!,
					"sk-explicit-opt-in-1234");
			});
			expect(runtimeCb.checked).toBe(false);
			act(() => runtimeCb.click());
			expect(runtimeCb.checked).toBe(true);
			act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
			await flushUntil(() => container.querySelector('[data-provider-key-active="openai"]') !== null);

			expect(keyWrites).toHaveLength(2);
			expect(keyWrites[1]).toMatchObject({ provider: "openai", setAsRuntime: true });
			expect(rootRuntime).toBe("api");
			expect(projectRuntime).toBe("api");
		});

		it("syncs expanded provider list and edit form when external settings updates modify, replace, or remove providers",
			async () => {
			let providers: ProviderCredentialSummary[] = [
				{
					provider: "openai",
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: "sk-o...1111",
					baseUrl: "https://old-relay.example/v1",
					apiMode: "chat",
				},
			];
			let activeProviderKind: string | null = "openai";

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({
						ok: true,
						settings: {
							rootRuntime: activeProviderKind === "local_cli" ? "codex-cli" : "api",
							projectRuntime: activeProviderKind === "local_cli" ? "codex-cli" : "api",
							...(activeProviderKind ? { activeProviderKind, providerKind: activeProviderKind } : {}),
						},
						credentials: providers.map((p) => ({ ...p })),
						models: [],
					});
				}
				if (url.endsWith("/api/onboarding/status")) {
					return jsonRes({ workspaceDir: "/tmp/ws", activeProviderKind, providerKind: activeProviderKind });
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
					return jsonRes({ ok: true, providers: providers.map((p) => ({ ...p })) });
				}
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
					mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<SettingsPage showDesktopCapabilities={true} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(() => container.querySelector("[data-provider-keys-toggle]") !== null);

			// Expand provider keys card -> populates local `providers` state via GET /api/settings/provider-keys
			act(() => container.querySelector<HTMLButtonElement>("[data-provider-keys-toggle]")!.click());
			await flushUntil(() => container.querySelector('[data-provider-key-baseurl="openai"]')
				?.textContent === "https://old-relay.example/v1");

			// Open edit form on openai -> shows old URL and chat apiMode
			act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-edit="openai"]')!.click());
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')?.value)
				.toBe("https://old-relay.example/v1");
			expect(container.querySelector<HTMLSelectElement>('[data-provider-key-input="apiMode"]')?.value).toBe("chat");

			// 1) External update modifies openai's baseUrl & apiMode while card remains expanded
			providers = [
				{
					provider: "openai",
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: "sk-o...1111",
					baseUrl: "https://new-relay.example/v1",
					apiMode: "responses",
				},
			];
			act(() => notifySettingsUpdated(true));
			await flushUntil(() => container.querySelector('[data-provider-key-baseurl="openai"]')
				?.textContent === "https://new-relay.example/v1");

			// Both the expanded list and the active edit form must immediately reflect the updated URL & protocol
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')?.value)
				.toBe("https://new-relay.example/v1");
			expect(container.querySelector<HTMLSelectElement>('[data-provider-key-input="apiMode"]')?.value).toBe("responses");

			// Re-clicking edit also loads the refreshed URL (not stale pre-sync state)
			act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-edit="openai"]')!.click());
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')?.value)
				.toBe("https://new-relay.example/v1");

			// 2) External update deletes openai and replaces it with anthropic while card remains expanded & editing openai
			providers = [
				{
					provider: "anthropic",
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: "sk-a...9999",
					baseUrl: "https://anthropic-proxy.example",
				},
			];
			activeProviderKind = "anthropic";
			act(() => notifySettingsUpdated(true));
			await flushUntil(() => container.querySelector('[data-provider-key-row="anthropic"]') !== null);

			// Deleted openai row must vanish immediately; anthropic must appear as active; stale edit state must reset
			expect(container.querySelector('[data-provider-key-row="openai"]')).toBeNull();
			expect(container.querySelector('[data-provider-key-active="anthropic"]')?.textContent).toBe("当前默认");
			expect(container.querySelector('[data-provider-key-baseurl="anthropic"]')?.textContent).toBe(
				"https://anthropic-proxy.example");
			expect(container.querySelector("[data-provider-key-cancel]")).toBeNull();
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')?.value).toBe("");
			expect(container.querySelector<HTMLButtonElement>("[data-provider-key-save]")?.textContent).toBe("保存配置");

			// 3) External update deletes all API credentials and switches back to local_cli
			providers = [];
			activeProviderKind = "local_cli";
			act(() => notifySettingsUpdated(true));
			await flushUntil(() => container.querySelector("[data-provider-keys-empty]") !== null);

			expect(container.querySelector('[data-provider-key-row="anthropic"]')).toBeNull();
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="setAsRuntime"]')?.checked).toBe(false);
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

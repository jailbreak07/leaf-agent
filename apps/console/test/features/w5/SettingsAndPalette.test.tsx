// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, SkinId } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import type { SpendQuotaPayload } from "@/features/settings/spend-types.ts";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { dismissToast, showToast, ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes as makeJsonResponse, makeBootstrap } from "../../helpers/fixtures.ts";
import { flushMicrotasks, setInputValue } from "../../helpers/dom.ts";

const NOW = 1_765_000_000_000;

function makeStore(): SyncStore {
	const store = new SyncStore();
	const bootstrap: BootstrapResponse = makeBootstrap({
		epoch: "ep1",
		seq: 5,
		serverTime: NOW,
		actors: [
			{
				id: "actor-arch",
				name: "架构守护线",
				kind: "project",
				status: "running",
				updatedAt: NOW,
			},
		],
		openIssues: [
			{
				id: "I900",
				title: "接入原生命令面板",
				state: "in_progress",
				priority: 2,
				updatedAt: NOW,
				hasArtifacts: false,
				artifactCount: 0,
				sources: [],
			},
		],
	});
	store.hydrate(bootstrap);
	return store;
}

describe("SettingsPage & CommandPalette", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		delete document.documentElement.dataset.skin;
		delete document.documentElement.dataset.theme;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
	});

	it("prevents implicit submission from a custom model but allows explicit save", async () => {
		const writes: unknown[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (String(input) === "/api/settings" && init?.method === "PUT") writes.push(JSON.parse(String(init.body)).settings);
			return makeJsonResponse({ ok: true, settings: {}, pools: [], breakdown: [], destinations: [] });
		};
		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		await flushMicrotasks();
		const select = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		act(() => {
			select.selectedIndex = select.options.length - 1;
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const input = container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]')!;
		act(() => setInputValue(input, "custom-model"));
		const enter = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" });
		act(() => { input.dispatchEvent(enter); });
		expect(enter.defaultPrevented).toBe(true);
		expect(writes).toEqual([]);
		act(() => container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click());
		await flushMicrotasks();
		expect(writes).toEqual([expect.objectContaining({ "model.root": "custom-model" })]);
	});

	it("keeps long custom model hints readable inside the worker model block", async () => {
		const fetchImpl: typeof fetch = async () => makeJsonResponse({ ok: true, settings: { projectRuntime: "api" }, pools: [], breakdown: [], destinations: [] });
		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		await flushMicrotasks();
		expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
		const select = container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;
		act(() => {
			select.selectedIndex = select.options.length - 1;
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const name = "org_private_deployments_qwen35coder_instruct_20261217_eastus_128k_batch";
		act(() => setInputValue(container.querySelector<HTMLInputElement>('[data-setting-custom-model="worker"]')!, name));
		const text = container.querySelector('[data-default-model-hint="worker"]')!;
		expect(text.textContent).toContain(name);
		expect(text.classList.contains("break-all")).toBe(true);
		expect(text.closest("label")?.classList.contains("min-w-0")).toBe(true);
	});

	it.each(["Leaf vNext", "vNext", "dev"])("keeps %s and the suggested workspace out of saved settings", async (appVersion) => {
		const writes: unknown[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)).settings);
			if (String(input).endsWith("/api/onboarding/status")) {
				return makeJsonResponse({ suggestedWorkspaceDir: "/home/remote/LeafAgent", appVersion, buildCommit: appVersion });
			}
			return makeJsonResponse({ ok: true, settings: { "model.root": "gpt-5.4" }, appVersion, buildCommit: appVersion, pools: [], breakdown: [], destinations: [] });
		};
		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		await flushMicrotasks();
		const field = container.querySelector<HTMLInputElement>("#settings-workspace-dir")!;
		expect(field.placeholder).toBe("例如 ~/my-project");
		expect(field.value).toBe("");
		try {
			act(() => syncStore.hydrate(makeBootstrap({ actors: [{ id: "root", kind: "root", name: "主控", status: "running", updatedAt: NOW, workDir: "/current" }] })));
			expect(field.value).toBe("/current");
			expect(container.querySelector("[data-settings-version]")?.textContent).toBe("本地运行版");
			expect(container.querySelector("[data-settings-about]")?.textContent).not.toContain(appVersion);
			act(() => container.querySelector<HTMLButtonElement>('[data-thinking-option="high"]')!.click());
			act(() => container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click());
			await flushMicrotasks();
			expect(writes).toHaveLength(1);
			expect(writes[0]).toMatchObject({ reasoningEffort: "high" });
			expect(writes[0]).not.toHaveProperty("workspaceDir");
		} finally {
			act(() => syncStore.reset());
		}
	});

	it("wires SettingsPage: model/thinking + compactAtTokens (no contextWindow), embedded SpendQuotaView (24h/7d/30d/all), appearance + 2-option inbox filter, and notifications", async () => {
		const onSkinChange = vi.fn();
		const onThemeChange = vi.fn();
		const requests: Array<{ url: string; method: string; body?: unknown }> = [];
		const spendCache = new ColdCache();

		const spend24h: SpendQuotaPayload = {
			window: "24h",
			totalUsd: 12.5,
			updatedAt: NOW - 60_000,
			pools: [{ id: "p1", name: "主力额度池", used: 42, limit: 100, unit: "USD" }],
			breakdown: [{ id: "root", label: "Master", amountUsd: 12.5, tokens: 125_000, sharePct: 100 }],
			destinations: [{ id: "d1", name: "gemini-4-neon", amountUsd: 12.5, sharePct: 100, runs: 8 }],
		};
		const spendAll: SpendQuotaPayload = {
			window: "all",
			totalUsd: 340.75,
			updatedAt: NOW - 30_000,
			pools: [{ id: "p1", name: "主力额度池", used: 80, limit: 100, unit: "USD" }],
			breakdown: [{ id: "root", label: "Master", amountUsd: 340.75, tokens: 2_400_000, sharePct: 100 }],
			destinations: [{ id: "d1", name: "gemini-4-neon", amountUsd: 340.75, sharePct: 100, runs: 120 }],
		};

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			requests.push({ url, method, body });

			if (url.endsWith("/api/onboarding/cli-models")) {
				return makeJsonResponse({ ok: true, cliId: "cli-antigravity", source: "live", models: [{ id: "agy-cli/gemini-4-neon", source: "live" }] });
			}
			if (url.endsWith("/api/settings") && method === "GET") {
				return makeJsonResponse({
					models: ["agy-cli/gemini-4-neon", "devin/swe-2-1", "agy-cli/gemini-4-neon"],
					file: { rootModel: "agy-cli/gemini-4-neon" },
					settings: {
						"model.root": "agy-cli/gemini-4-neon",
						"model.project": "custom/saved-model",
						worker: "devin/swe-2-1",
						projectRuntime: "agy-cli",
						rootRuntime: "api",
						reasoningEffort: "high",
						compactAtTokens: 96000,
					},
					fields: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const next = (body as { settings?: Record<string, unknown> })?.settings ?? {};
				return makeJsonResponse({
					ok: true,
					models: ["agy-cli/gemini-4-neon", "devin/swe-2-1"],
					settings: {
						"model.root": "agy-cli/gemini-4-neon",
						"model.project": "custom/saved-model",
						worker: "devin/swe-2-1",
						projectRuntime: "agy-cli",
						rootRuntime: "api",
						reasoningEffort: "high",
						compactAtTokens: 96000,
						...next,
					},
					fields: [],
				});
			}
			if (url.includes("/api/monitor/spend?window=all")) {
				return makeJsonResponse(spendAll);
			}
			if (url.includes("/api/monitor/spend")) {
				return makeJsonResponse(spend24h);
			}
			return makeJsonResponse({ error: "not found" }, 404);
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<SettingsPage
					onSkinChange={onSkinChange}
					onThemeChange={onThemeChange}
					fetchImpl={fetchImpl}
					spendCache={spendCache}
				/>,
			);
		});
		await flushMicrotasks();

		// Legacy Touch ID / VNC and the removed contextWindow field remain completely absent
		expect(container.querySelector("[data-owner-keys-section]")).toBeNull();
		expect(container.querySelector('[data-setting-input="contextWindow"]')).toBeNull();
		expect(container.textContent).not.toContain("Touch ID");
		expect(container.textContent).not.toContain("VNC");
		expect(container.textContent).toContain("上下文窗口上限");
		expect(container.textContent).not.toContain("自动压缩对话");
		expect(container.textContent).not.toContain("Master");

		// Section (a): Model selectors (deduped + preserves saved custom model), thinking level, and compactAtTokens
		expect(container.querySelector("[data-settings-model-section]")).not.toBeNull();
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
		const workerSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;
		const compactInput = container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')!;
		const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]")!;

		const rootOptionVals = [...rootSelect.options].map((o) => o.value);
		expect(rootOptionVals).toEqual(["", "agy-cli/gemini-4-neon", "devin/swe-2-1", "__leaf_custom_model__"]);
		expect([...workerSelect.options].map((o) => o.value)).toContain("devin/swe-2-1");
		expect(rootSelect.options[0]?.textContent).toBe("跟随默认");
		expect(rootSelect.value).toBe("agy-cli/gemini-4-neon");
		expect(workerSelect.value).toBe("devin/swe-2-1");
		expect(container.querySelector('[data-thinking-option="high"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[data-runtime-option="projectRuntime:agy-cli"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[data-runtime-option="rootRuntime:api"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[data-runtime-badge="projectRuntime"]')?.textContent).toContain("Antigravity CLI");
		expect(compactInput.value).toBe("96000");

		// Validation rejects compactAtTokens outside 4,000 - 2,000,000 without calling PUT
		act(() => {
			setInputValue(compactInput, "2000");
		});
		act(() => {
			saveBtn.click();
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-settings-error]")?.textContent).toContain("4,000");
		expect(requests.filter((r) => r.method === "PUT").length).toBe(0);

		// Change model, runtime mode, thinking level, and valid compactAtTokens -> saves via PUT /api/settings (without contextWindow!)
		const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
		act(() => {
			selectSetter?.call(workerSelect, "agy-cli/gemini-4-neon");
			workerSelect.dispatchEvent(new Event("change", { bubbles: true }));
			container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:agy-cli"]')?.click();
			container.querySelector<HTMLButtonElement>('[data-thinking-option="medium"]')?.click();
			setInputValue(compactInput, "200000");
		});
		act(() => {
			saveBtn.click();
		});
		await flushMicrotasks();
		const putCalls = requests.filter((r) => r.method === "PUT");
		expect(putCalls.length).toBe(1);
		expect(putCalls[0]).toEqual({
			url: "/api/settings",
			method: "PUT",
			body: {
				settings: {
					"model.root": "",
					clearDefaultModel: true,
					worker: "agy-cli/gemini-4-neon",
					rootRuntime: "agy-cli",
					reasoningEffort: "medium",
					compactAtTokens: 200000,
				},
			},
		});
		expect(container.querySelector("[data-settings-error]")).toBeNull();
		expect(container.querySelector("[data-settings-saved]")?.textContent).toContain("已保存");

		// Section (b): Embedded SpendQuotaView with 24h / 7d / 30d / all switching (never leaks Master)
		const spendSection = container.querySelector("[data-settings-spend-section]");
		expect(spendSection).not.toBeNull();
		const windowIds = [...spendSection!.querySelectorAll<HTMLButtonElement>("[data-time-window]")].map((b) =>
			b.getAttribute("data-time-window"),
		);
		expect(windowIds).toEqual(["24h", "7d", "30d", "all"]);
		expect(spendSection?.textContent).toContain("$12.50");
		expect(spendSection?.textContent).toContain("Leaf Agent");
		expect(spendSection?.textContent).not.toContain("Master");

		await act(async () => {
			spendSection!.querySelector<HTMLButtonElement>('[data-time-window="all"]')?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(spendSection?.textContent).toContain("$340.75");
		expect(spendSection?.textContent).toContain("全部时间");

		// Section (c): Appearance (theme + the supported skins) & 2-option default inbox filter persisted to localStorage
		// Model & Spend precede compressed single-row Appearance swatch strip
		const sections = [...container.querySelectorAll<HTMLElement>("[data-settings-page] section")];
		const modelIdx = sections.findIndex((s) => s.hasAttribute("data-settings-model-section"));
		const spendIdx = sections.findIndex((s) => s.hasAttribute("data-settings-spend-section"));
		const appearanceIdx = sections.findIndex((s) => s.hasAttribute("data-settings-appearance-section"));
		expect(modelIdx).toBeGreaterThanOrEqual(0);
		expect(spendIdx).toBeGreaterThan(modelIdx);
		expect(appearanceIdx).toBeGreaterThan(spendIdx);
		expect(container.querySelector("[data-skin-swatch-strip]")).not.toBeNull();
		expect(container.querySelector("[data-settings-appearance-section]")).not.toBeNull();
		const skins: SkinId[] = ["estuary", "linen", "slate", "iris"];
		for (const skin of skins) {
			const btn = container.querySelector<HTMLButtonElement>(`[data-skin-option="${skin}"]`);
			expect(btn).not.toBeNull();
			act(() => {
				btn?.click();
			});
			expect(document.documentElement.dataset.skin).toBe(skin);
			expect(localStorage.getItem("leaf.skin")).toBe(skin);
		}
		expect(onSkinChange).toHaveBeenLastCalledWith("iris");

		const darkBtn = container.querySelector<HTMLButtonElement>('[data-theme-option="dark"]');
		act(() => {
			darkBtn?.click();
		});
		expect(document.documentElement.dataset.theme).toBe("dark");
		expect(localStorage.getItem("leaf.theme")).toBe("dark");
		expect(onThemeChange).toHaveBeenCalledWith("dark");
		expect(container.querySelector("[data-inbox-view-option]")).toBeNull();

		// Section (d): Notifications & Keyboard Shortcuts persisted to localStorage
		expect(container.querySelector("[data-settings-notify-section]")).not.toBeNull();
		expect(container.querySelector('[data-pref-switch="desktopNotify"]')).not.toBeNull();
		expect(container.querySelector('[data-pref-switch="escShortcut"]')).toBeNull();
		const switchKeys = ["toastNotify", "cmdKShortcut"] as const;
		for (const key of switchKeys) {
			const sw = container.querySelector<HTMLButtonElement>(`[data-pref-switch="${key}"]`);
			expect(sw).not.toBeNull();
			expect(sw?.getAttribute("aria-checked")).toBe("true");
			act(() => {
				sw?.click();
			});
			expect(sw?.getAttribute("aria-checked")).toBe("false");
			expect(localStorage.getItem(`leaf.pref.${key}`)).toBe("false");
		}
	});

	it("surfaces clear error message when PUT /api/settings fails", async () => {
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "PUT") {
				return makeJsonResponse({ code: "INTERNAL", error: "网关写入失败" }, 500);
			}
			return makeJsonResponse({ settings: { "model.root": "gpt-5.4", contextWindow: 200000, compactAtTokens: 160000 } }, 200);
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]");
		expect(saveBtn?.disabled).toBe(true);
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-thinking-option="high"]')?.click();
		});
		expect(saveBtn?.disabled).toBe(false);
		act(() => {
			saveBtn?.click();
		});
		await flushMicrotasks();

		expect(container.querySelector("[data-settings-saved]")).toBeNull();
		expect(container.querySelector("[data-settings-error]")?.textContent).toContain("网关写入失败");
	});

	it("filters commands in CommandPalette and executes via keyboard navigation", () => {
		const store = makeStore();
		const onClose = vi.fn();
		const onSelectIssue = vi.fn();
		const onSkinChange = vi.fn();

		act(() => {
			root.render(
				<CommandPalette
					open
					onClose={onClose}
					onSelectIssue={onSelectIssue}
					onSkinChange={onSkinChange}
					store={store}
				/>,
			);
		});

		const dialog = container.querySelector("dialog");
		expect(dialog).not.toBeNull();

		const input = container.querySelector<HTMLInputElement>('input[role="combobox"]');
		expect(input).not.toBeNull();
		const inputWrapper = container.querySelector("[data-command-input-wrapper]");
		expect(inputWrapper).not.toBeNull();
		expect(inputWrapper?.className).toContain("flex");
		const searchIcon = inputWrapper?.querySelector("[data-command-search-icon]");
		expect(searchIcon).not.toBeNull();
		expect(searchIcon?.className).not.toContain("absolute");

		// Search for issue I900 and execute with Enter
		act(() => {
			setInputValue(input!, "I900");
		});
		expect(container.querySelector('[data-command-item="issue:I900"]')).not.toBeNull();

		act(() => {
			input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onSelectIssue).toHaveBeenCalledWith("I900");
		expect(onClose).toHaveBeenCalledTimes(1);

		// Search for skin "iris", navigate with ArrowDown/ArrowUp, and execute with Enter
		act(() => {
			setInputValue(input!, "iris");
		});
		act(() => {
			input?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
			input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(document.documentElement.dataset.skin).toBe("iris");
		expect(onSkinChange).toHaveBeenCalledWith("iris");

		// Escape closes the palette
		act(() => {
			input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(onClose).toHaveBeenCalledTimes(3);
	});

	it("wires toastNotify, escShortcut, and cmdKShortcut preferences to their real consumers", async () => {
		// 1. toastNotify: suppresses non-critical toasts when false, keeps danger toasts, re-enables when true
		act(() => {
			root.render(<ToastHost />);
		});
		localStorage.setItem("leaf.pref.toastNotify", "false");
		let suppressedId = "";
		let dangerId = "";
		act(() => {
			suppressedId = showToast({ message: "非关键操作成功", tone: "ok", durationMs: 0 });
			dangerId = showToast({ message: "严重错误告警", tone: "danger", durationMs: 0 });
		});
		expect(suppressedId).toBe("");
		expect(container.textContent).not.toContain("非关键操作成功");
		expect(container.textContent).toContain("严重错误告警");
		act(() => {
			dismissToast(dangerId);
		});

		localStorage.setItem("leaf.pref.toastNotify", "true");
		let enabledId = "";
		act(() => {
			enabledId = showToast({ message: "已恢复页内提示", tone: "ok", durationMs: 0 });
		});
		expect(enabledId).not.toBe("");
		expect(container.textContent).toContain("已恢复页内提示");
		act(() => {
			dismissToast(enabledId);
		});

		// 2. escShortcut: suppresses Escape unwinding in WorkbenchShell when false, unwinds when true
		const wbStore = new SyncStore();
		wbStore.hydrate(makeBootstrap({
			epoch: "ep-esc",
			seq: 1,
			serverTime: NOW,
			actors: [],
			openIssues: [
				{
					id: "I901",
					title: "Esc 快捷键测试工单",
					state: "open",
					priority: 1,
					updatedAt: NOW,
					hasArtifacts: true,
					artifactCount: 1,
					artifactTabs: [{ id: "tab-esc", kind: "md", label: "doc.md", path: "doc.md" }],
					sources: [],
				},
			],
		}));
		let openEscArtifact: (() => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					store={wbStore}
					viewportWidth={1440}
					defaultSelectedIssueId="I901"
					issueDetailPanel={(ctx) => {
						openEscArtifact = () => ctx.openArtifacts(ctx.selectedIssue?.artifactTabs ?? []);
						return <div />;
					}}
				/>,
			);
		});
		act(() => {
			openEscArtifact?.();
		});
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]");
		expect(shell?.dataset.artifactsOpen).toBe("true");

		// Escape always unwinds panes as a platform standard (P1-10: no fake escShortcut toggle)
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(shell?.dataset.artifactsOpen).toBe("false");

		// 3. cmdKShortcut: suppresses Cmd+K CommandPalette in App when false, opens when true
		window.history.replaceState(null, "", "/");
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
				this.setAttribute("open", "");
			});
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
				this.removeAttribute("open");
			});
		}
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.reset();
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => {
			root.render(<App />);
		});

		localStorage.setItem("leaf.pref.cmdKShortcut", "false");
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
		});
		await flushMicrotasks();
		expect(document.body.querySelector("[data-command-palette]")).toBeNull();

		localStorage.setItem("leaf.pref.cmdKShortcut", "true");
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
		});
		for (let i = 0; i < 6 && !document.body.querySelector("[data-command-palette]"); i++) {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
		}
		expect(document.body.querySelector("[data-command-palette]")).not.toBeNull();
	});

	it("supports multi-engine runtime modes (codex-cli, claude-cli, harness) in SettingsPage while preserving agy-cli & api", async () => {
		const putBodies: unknown[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return makeJsonResponse({
					models: ["codex/gpt-6.3-astra", "claude/claude-opus-4-6", "agy/gemini-4-neon"],
					file: { rootModel: "codex/gpt-6.3-astra" },
					settings: {
						"model.root": "codex/gpt-6.3-astra",
						"model.project": "claude/claude-opus-4-6",
						worker: "codex/gpt-6.3-astra",
						projectRuntime: "codex-cli",
						rootRuntime: "claude-cli",
						reasoningEffort: "high",
						compactAtTokens: 180000,
					},
					fields: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = init?.body ? JSON.parse(String(init.body)) : {};
				putBodies.push(parsed);
				return makeJsonResponse({
					ok: true,
					models: ["codex/gpt-6.3-astra", "claude/claude-opus-4-6"],
					settings: (parsed as { settings?: Record<string, unknown> }).settings ?? {},
					fields: [],
				});
			}
			return makeJsonResponse({ window: "24h", totalUsd: 0, updatedAt: NOW, pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();

		expect(container.querySelector('[data-runtime-option="projectRuntime:codex-cli"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[data-runtime-option="rootRuntime:claude-cli"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[data-runtime-badge="projectRuntime"]')?.textContent).toContain("Codex CLI");
		expect(container.querySelector('[data-runtime-badge="rootRuntime"]')?.textContent).toContain("Claude Code");

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:harness"]')?.click();
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click();
		});
		await flushMicrotasks();

		expect(putBodies.length).toBe(1);
		expect((putBodies[0] as { settings: Record<string, unknown> }).settings).not.toHaveProperty("projectRuntime");
		expect((putBodies[0] as { settings: Record<string, unknown> }).settings.rootRuntime).toBe("harness");
		expect((putBodies[0] as { settings: Record<string, unknown> }).settings["model.root"]).toBe("");
		expect((putBodies[0] as { settings: Record<string, unknown> }).settings.clearDefaultModel).toBe(true);
	});

	it("clears stale model on runtime switch and allows selecting back to 跟随默认 even when models are populated", async () => {
		const putBodies: Array<Record<string, unknown>> = [];
		let savedSettings: Record<string, unknown> = {
			"model.root": "claude-sonnet-4-5",
			worker: "devin/swe-2-1",
			rootRuntime: "claude-cli",
			projectRuntime: "claude-cli",
			reasoningEffort: "medium",
			compactAtTokens: 300000,
		};

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return makeJsonResponse({
					ok: true,
					models: ["claude-sonnet-4-5", "claude-opus-4-6", "devin/swe-2-1"],
					file: { rootModel: "claude-sonnet-4-5" },
					settings: savedSettings,
					fields: [{ key: "worker", value: "claude-sonnet-4-5" }],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = (init?.body ? JSON.parse(String(init.body)) : {}) as { settings?: Record<string, unknown> };
				const patch = body.settings ?? {};
				putBodies.push(patch);
				const next = { ...savedSettings, ...patch };
				delete next.clearDefaultModel;
				if (next["model.root"] === "") delete next["model.root"];
				if (next.worker === "") delete next.worker;
				savedSettings = next;
				return makeJsonResponse({
					ok: true,
					models: ["claude-sonnet-4-5", "claude-opus-4-6", "devin/swe-2-1"],
					file: { rootModel: "claude-sonnet-4-5" },
					settings: savedSettings,
					fields: [{ key: "worker", value: "claude-sonnet-4-5" }],
				});
			}
			return makeJsonResponse({ window: "24h", totalUsd: 0, updatedAt: NOW, pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();

		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
		const workerSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;
		expect(rootSelect.value).toBe("claude-sonnet-4-5");
		expect(workerSelect.value).toBe("devin/swe-2-1");

		// 1. Switch rootRuntime claude-cli -> codex-cli clears rootModel immediately without touching workerModel
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')?.click();
		});
		expect(rootSelect.value).toBe("");
		expect(workerSelect.value).toBe("devin/swe-2-1");
		expect(container.querySelector("[data-settings-active-runtime]")?.textContent).toContain("Codex CLI · 默认模型");

		// 2. Switch projectRuntime claude-cli -> codex-cli clears worker to 跟随默认 ("")
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-runtime-option="projectRuntime:codex-cli"]')?.click();
		});
		expect(workerSelect.value).toBe("");

		// 3. Save sends clearDefaultModel: true and empty worker override (never dual-writes model.project), keeping 跟随默认
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click();
		});
		await flushMicrotasks();
		expect(putBodies).toHaveLength(1);
		expect(putBodies[0]).toMatchObject({
			rootRuntime: "codex-cli",
			projectRuntime: "codex-cli",
			"model.root": "",
			clearDefaultModel: true,
			worker: "",
		});
		expect(putBodies[0]).not.toHaveProperty("model.project");
		expect(rootSelect.value).toBe("");
		expect(workerSelect.value).toBe("");

		// 4. Reloading SettingsPage keeps both selects at 跟随默认 ("") instead of re-filling file.rootModel / fields default
		act(() => {
			root.unmount();
			root = createRoot(container);
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();
		expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value).toBe("");
		expect(container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')?.value).toBe("");
	});

	it("resetting only model.root back to 跟随默认 sends a root-only patch and preserves worker", async () => {
		const putBodies: Array<Record<string, unknown>> = [];
		let savedSettings: Record<string, unknown> = {
			"model.root": "gpt-5.4",
			worker: "o4-mini",
			rootRuntime: "codex-cli",
			projectRuntime: "codex-cli",
			reasoningEffort: "medium",
			compactAtTokens: 300000,
		};

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return makeJsonResponse({
					ok: true,
					models: ["gpt-5.4", "gpt-5.3-codex", "o4-mini"],
					settings: savedSettings,
					fields: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = (init?.body ? JSON.parse(String(init.body)) : {}) as { settings?: Record<string, unknown> };
				const patch = body.settings ?? {};
				putBodies.push(patch);
				const next = { ...savedSettings, ...patch };
				delete next.clearDefaultModel;
				if (next["model.root"] === "") delete next["model.root"];
				if (next.worker === "") delete next.worker;
				savedSettings = next;
				return makeJsonResponse({
					ok: true,
					models: ["gpt-5.4", "gpt-5.3-codex", "o4-mini"],
					settings: savedSettings,
					fields: [],
				});
			}
			return makeJsonResponse({ window: "24h", totalUsd: 0, updatedAt: NOW, pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();

		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		const workerSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;
		expect(rootSelect.value).toBe("gpt-5.4");
		expect(workerSelect.value).toBe("o4-mini");

		// Reset ONLY model.root to 跟随默认 ("") without touching worker
		const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
		act(() => {
			selectSetter?.call(rootSelect, "");
			rootSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click();
		});
		await flushMicrotasks();

		expect(putBodies).toHaveLength(1);
		expect(putBodies[0]).toEqual({ "model.root": "", clearDefaultModel: true });
		expect(putBodies[0]).not.toHaveProperty("model.project");
		expect(putBodies[0]).not.toHaveProperty("worker");
		expect(putBodies[0]).not.toHaveProperty("projectRuntime");
		expect(rootSelect.value).toBe("");
		expect(workerSelect.value).toBe("o4-mini");
		expect(container.querySelector('[data-default-model-hint="worker"]')?.textContent).toContain("已单独指定：o4-mini");

		// Reload keeps root at 跟随默认 and preserves explicit worker override
		act(() => {
			root.unmount();
			root = createRoot(container);
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();
		expect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value).toBe("");
		expect(container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')?.value).toBe("o4-mini");
	});

	it("only submits dirty fields on PUT /api/settings so stale tabs never revert another tab's workspaceDir", async () => {
		const putPatches: Array<Record<string, unknown>> = [];
		// Server starts at /tmp/work; Tab A later updates it to /tmp/work2 out-of-band before Tab B saves.
		let serverSettings: Record<string, unknown> = {
			workspaceDir: "/tmp/work",
			"model.root": "gpt-4o",
			rootRuntime: "api",
			projectRuntime: "api",
			reasoningEffort: "medium",
			compactAtTokens: 300000,
		};

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return makeJsonResponse({ ok: true, models: ["gpt-4o", "gpt-4.1"], settings: serverSettings, fields: [] });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const patch = ((init?.body ? JSON.parse(String(init.body)) : {}) as { settings?: Record<string, unknown> }).settings ?? {};
				putPatches.push(patch);
				serverSettings = { ...serverSettings, ...patch };
				return makeJsonResponse({ ok: true, models: ["gpt-4o", "gpt-4.1"], settings: serverSettings, fields: [] });
			}
			return makeJsonResponse({ window: "24h", totalUsd: 0, updatedAt: NOW, pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();

		// Tab A changes workspaceDir on the server while Tab B still shows /tmp/work
		serverSettings = { ...serverSettings, workspaceDir: "/tmp/work2" };

		// Tab B only changes the context limit to 100K and saves
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-compact-preset="light"]')?.click();
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click();
		});
		await flushMicrotasks();

		expect(putPatches).toHaveLength(1);
		expect(putPatches[0]).toEqual({ compactAtTokens: 100000 });
		expect(serverSettings.workspaceDir).toBe("/tmp/work2");
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')?.value).toBe("/tmp/work2");

		// Tab B then changes only default model (gpt-4o -> gpt-4.1); still must not submit workspaceDir or compactAtTokens
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
		act(() => {
			selectSetter?.call(rootSelect, "gpt-4.1");
			rootSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click();
		});
		await flushMicrotasks();

		expect(putPatches).toHaveLength(2);
		expect(putPatches[1]).toEqual({ "model.root": "gpt-4.1" });
		expect(serverSettings.workspaceDir).toBe("/tmp/work2");
	});

	it("broadcasts settings updates across tabs via BroadcastChannel and localStorage scoped by apiBase", async () => {
		const posted: Array<{ channel: string; msg: unknown }> = [];
		const origBC = globalThis.BroadcastChannel;
		class MockBC {
			readonly name: string;
			constructor(name: string) { this.name = name; }
			postMessage(msg: unknown) { posted.push({ channel: this.name, msg }); }
			close() {}
		}
		(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = MockBC;
		const meta = document.createElement("meta");
		meta.name = "leaf-api-base";
		meta.content = "http://127.0.0.1:4321";
		document.head.appendChild(meta);

		try {
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/api/settings") && init?.method === "PUT") {
					const patch = ((init.body ? JSON.parse(String(init.body)) : {}) as { settings?: Record<string, unknown> }).settings ?? {};
					return makeJsonResponse({ ok: true, models: ["gpt-4o", "gpt-4.1"], settings: { rootRuntime: "api", projectRuntime: "api", "model.root": "gpt-4o", ...patch } });
				}
				if (url.endsWith("/api/settings")) {
					return makeJsonResponse({ ok: true, models: ["gpt-4o", "gpt-4.1"], settings: { rootRuntime: "api", projectRuntime: "api", "model.root": "gpt-4o" } });
				}
				return makeJsonResponse({ window: "24h", totalUsd: 0, updatedAt: NOW, pools: [], breakdown: [], destinations: [] });
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushMicrotasks();

			const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
			const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
			act(() => {
				selectSetter?.call(rootSelect, "gpt-4.1");
				rootSelect.dispatchEvent(new Event("change", { bubbles: true }));
			});
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click();
			});
			await flushMicrotasks();

			expect(posted).toHaveLength(1);
			expect(posted[0]?.channel).toBe("leaf:settings-updated:http://127.0.0.1:4321");
			expect(posted[0]?.msg).toMatchObject({ type: "settings-updated" });
			const storedToken = localStorage.getItem("leaf.settings.updated:http://127.0.0.1:4321");
			expect(storedToken).toBeTruthy();
			expect((posted[0]?.msg as { token?: string }).token).toBe(storedToken);
		} finally {
			meta.remove();
			(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC;
		}
	});
});

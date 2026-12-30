// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { ProjectTag } from "@/ui/primitives/ProjectTag.tsx";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil, setInputValue } from "../helpers/dom.ts";
import { allStyleRules, findStyleRule, loadConsoleCss, mountStylesheet } from "../helpers/cssom.ts";

function setSelectValue(select: HTMLSelectElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
	select.dispatchEvent(new Event("change", { bubbles: true }));
}

function hexToRgb(h: string): [number, number, number] {
	const clean = h.replace("#", "");
	const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
	return [parseInt(full.slice(0, 2), 16) / 255, parseInt(full.slice(2, 4), 16) / 255, parseInt(
		full.slice(4, 6), 16) / 255];
}

function oklchToRgb(L: number, C: number, H: number): [number, number, number] {
	const hr = (H * Math.PI) / 180;
	const a = C * Math.cos(hr);
	const b = C * Math.sin(hr);
	const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
	const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
	const s_ = L - 0.0894841775 * a - 1.291485548 * b;
	const l = l_ ** 3;
	const m = m_ ** 3;
	const s = s_ ** 3;
	const enc = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.max(0, c) ** (1 / 2.4) - 0.055);
	const clamp = (c: number) => Math.min(1, Math.max(0, enc(c)));
	return [
		clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
		clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
		clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
	];
}

function parseCssColor(val: string): [number, number, number] | null {
	const v = val.trim();
	if (v.startsWith("#")) return hexToRgb(v);
	const mix = /^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*(.+)\)$/.exec(v);
	if (mix) {
		const ink = parseCssColor(mix[1]!), sheet = parseCssColor(mix[3]!), weight = Number(mix[2]) / 100;
		if (!ink || !sheet) return null;
		return ink.map((value, i) => weight * value + (1 - weight) * sheet[i]!) as [number, number, number];
	}
	const m = /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(v);
	if (!m) return null;
	const L = m[1]!.endsWith("%") ? parseFloat(m[1]!) / 100 : parseFloat(m[1]!);
	return oklchToRgb(L, parseFloat(m[2]!), parseFloat(m[3]!));
}

function contrastRatio(c1: [number, number, number], c2: [number, number, number]): number {
	const lum = ([r, g, b]: [number, number, number]) => {
		const lin = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
		return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
	};
	const l1 = lum(c1);
	const l2 = lum(c2);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function resolveSkinThemeTokens(
	skin: string,
	theme: "light" | "dark" | "system-dark",
	tokens: readonly string[],
): Record<string, string> {
	const style = mountStylesheet(loadConsoleCss("skin-theme.css"), {
		prefersDark: theme === "system-dark",
	});
	try {
		document.documentElement.dataset.skin = skin;
		if (theme === "system-dark") {
			delete document.documentElement.dataset.theme;
		} else {
			document.documentElement.dataset.theme = theme;
		}
		const computed = getComputedStyle(document.documentElement);
		const out: Record<string, string> = {};
		for (const token of tokens) {
			out[token] = computed.getPropertyValue(token).trim();
		}
		return out;
	} finally {
		delete document.documentElement.dataset.skin;
		delete document.documentElement.dataset.theme;
		style.remove();
	}
}

describe("console regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: 1440, configurable: true });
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

	it("combines target capabilities in one preference and explains model adjustments", async () => {
		const fetchImpl = (async (input: RequestInfo | URL) => {
			if (String(input).endsWith("/api/settings")) return jsonRes({ ok: true, settings: {
				rootRuntime: "api", "model.root": "llama3:8b", projectRuntime: "codex-cli",
				worker: "o3", reasoningEffort: "medium",
			}, models: ["llama3:8b", "gpt-5.4", "gemini-3-pro"] });
			if (String(input).endsWith("/api/onboarding/cli-models")) return jsonRes({
				ok: true, cliId: "cli-codex", source: "live", authState: "authenticated", models: [
					{ id: "gpt-6", source: "live", effortLevels: ["medium", "xhigh", "max"] },
					{ id: "o3", source: "live", effortLevels: ["low", "medium", "high"] },
				],
			});
			return jsonRes({});
		}) as typeof fetch;
		act(() => { root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
		const options = () => [...container.querySelectorAll("[data-thinking-option]")].map(b =>
			b.getAttribute("data-thinking-option"));
		await flushUntil(() => options().includes("high"));
		expect(container.querySelectorAll('[role="group"][aria-label="思考深度"]')).toHaveLength(1);
		expect(container.querySelector('[data-thinking-role="root"]')?.textContent).toContain("不可调节");
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		const workerSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;
		act(() => setSelectValue(rootSelect, "gpt-5.4"));
		expect(options()).toEqual(["none", "minimal", "low", "medium", "high", "xhigh"]);
		act(() => container.querySelector<HTMLButtonElement>('[data-thinking-option="xhigh"]')!.click());
		expect(container.querySelector('[data-thinking-role="worker"]')?.textContent).toContain("调整为 高");
		act(() => {
			setSelectValue(workerSelect, "gpt-6");
			setSelectValue(rootSelect, "gemini-3-pro");
		});
		expect(options()).toEqual(["low", "medium", "high", "xhigh", "max"]);
		act(() => container.querySelector<HTMLButtonElement>('[data-thinking-option="max"]')!.click());
		expect(container.querySelector('[data-thinking-role="root"]')?.textContent).toContain("调整为 高");
	});

	it(
		"renders per-model dynamic effortLevels, disables unsupported models, and preserves saved high/special effort levels",
		async () => {
		const putPayloads: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					models: [],
					settings: {
						rootRuntime: "claude-cli",
						projectRuntime: "claude-cli",
						"model.root": "",
						workspaceDir: "/tmp/ws-old",
						reasoningEffort: "xhigh",
						compactAtTokens: 300000,
					},
					fields: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings: Record<string, unknown> };
				putPayloads.push(parsed.settings);
				return jsonRes({ ok: true, models: [], settings: parsed.settings });
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({ ok: true, workspaceDir: "/tmp/ws-old" });
			}
			if (url.endsWith("/api/onboarding/cli-models") && method === "POST") {
				return jsonRes({
					ok: true,
					cliId: "cli-claude-code",
					source: "live",
					authState: "authenticated",
					defaultModel: "claude-sonnet-4-6",
					models: [
						{ id: "claude-sonnet-4-6", isDefault: true, source: "live", effortLevels: ["low", "medium", "high", "xhigh"] },
						{ id: "claude-opus-4-6", source: "live", effortLevels: ["low", "medium", "high", "xhigh", "max"] },
						{ id: "claude-haiku-4-5", source: "live", effortLevels: [] },
						{ id: "claude-haiku-legacy", source: "live" },
					],
					cached: false,
					latencyMs: 8,
				});
			}
			return jsonRes({ window: "24h", totalUsd: 0, updatedAt: Date.now(), pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		act(() => { root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
		await flushUntil(() => container.querySelector('[data-thinking-option="xhigh"]') !== null);

		// Default model (claude-sonnet-4-6): exact dynamic options, no hardcoded "none" or "max", saved "xhigh" preserved
		const getEffortIds = () => [...container.querySelectorAll<HTMLButtonElement>('[data-thinking-option]')]
			.map((b) => b.dataset.thinkingOption);
		expect(getEffortIds()).toEqual(["low", "medium", "high", "xhigh"]);
		expect(container.querySelector('[data-thinking-option="xhigh"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector('[data-thinking-option="none"]')).toBeNull();

		// Switching to claude-opus-4-6 dynamically exposes "max"
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		act(() => { setSelectValue(rootSelect, "claude-opus-4-6"); });
		expect(getEffortIds()).toEqual(["low", "medium", "high", "xhigh", "max"]);

		// Switching to claude-haiku-4-5 (empty effortLevels) shows clear disabled unsupported state
		act(() => { setSelectValue(rootSelect, "claude-haiku-4-5"); });
		expect(getEffortIds()).toEqual([]);
		const unsupportedBtn = container.querySelector<HTMLButtonElement>("[data-thinking-unsupported]");
		expect(unsupportedBtn).not.toBeNull();
		expect(unsupportedBtn?.disabled).toBe(true);
		expect(container.querySelector("[data-thinking-hint]")?.textContent).toContain("不支持调节思考深度");

		// Sibling model without effortLevels in live catalog with effort metadata is also treated as unsupported
		act(() => { setSelectValue(rootSelect, "claude-haiku-legacy"); });
		expect(getEffortIds()).toEqual([]);
		expect(container.querySelector("[data-thinking-unsupported]")).not.toBeNull();

		// Editing an unrelated field (workspaceDir) and saving MUST keep "xhigh" and NEVER downgrade to "medium"
		act(() => { setSelectValue(rootSelect, ""); });
		const wsInput = container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')!;
		act(() => { setInputValue(wsInput, "/tmp/ws-new"); });
		act(() => { container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click(); });
		await flushUntil(() => putPayloads.length === 1);
		expect(putPayloads[0]).toEqual({ workspaceDir: "/tmp/ws-new" });
		expect(container.querySelector('[data-thinking-option="xhigh"]')?.getAttribute("aria-pressed")).toBe("true");
	});

	it("normalizeThinkingLevel never silently overwrites max/minimal/persistent to medium when saving unrelated fields",
		async () => {
		for (const savedEffort of ["max", "minimal", "persistent"] as const) {
			const putPayloads: Array<Record<string, unknown>> = [];
			const serverSettings: Record<string, unknown> = {
				rootRuntime: "api",
				projectRuntime: "api",
				"model.root": "gpt-5.4",
				workspaceDir: "/tmp/a",
				reasoningEffort: savedEffort,
				compactAtTokens: 300000,
			};
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({ ok: true, models: ["gpt-5.4"], settings: { ...serverSettings } });
				}
				if (url.endsWith("/api/settings") && method === "PUT") {
					const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings: Record<string, unknown> };
					putPayloads.push(parsed.settings);
					Object.assign(serverSettings, parsed.settings);
					return jsonRes({ ok: true, models: ["gpt-5.4"], settings: { ...serverSettings } });
				}
				if (url.endsWith("/api/onboarding/status")) return jsonRes({ ok: true, workspaceDir: "/tmp/a" });
				return jsonRes({ window: "24h", totalUsd: 0, updatedAt: Date.now(), pools: [], breakdown: [], destinations: [] });
			}) as unknown as typeof fetch;

			act(() => { root.render(<SettingsPage key={savedEffort} fetchImpl={fetchImpl} spendCache={new ColdCache()} />); });
			await flushUntil(() =>
				container.querySelector(`[data-thinking-option="${savedEffort}"]`)?.getAttribute("aria-pressed") === "true"
				|| container.textContent?.includes(`「${savedEffort}」`) === true
			);
			act(() => { setInputValue(container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')!,
				`/tmp/b-${savedEffort}`); });
			act(() => { container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click(); });
			await flushUntil(() => putPayloads.length === 1);
			expect(putPayloads[0]).toEqual({ workspaceDir: `/tmp/b-${savedEffort}` });
			expect(serverSettings.reasoningEffort).toBe(savedEffort);
			const effortBtn = container.querySelector(`[data-thinking-option="${savedEffort}"]`);
			if (effortBtn) {
				expect(effortBtn.getAttribute("aria-pressed")).toBe("true");
			} else {
				expect(container.textContent).toContain(`「${savedEffort}」`);
			}
		}
	});

	it("keeps saved annotations distinct from the page and readable across skins", () => {
		const style = mountStylesheet(loadConsoleCss());
		try {
			const highlight = findStyleRule(allStyleRules(style), "::highlight(leaf-annotation)")!.style;
			expect(highlight.color).toBe("var(--strong)");
			expect(highlight.backgroundColor).toBe("var(--annotation-surface)");
			for (const skin of ["estuary", "linen", "slate", "iris"]) {
				for (const theme of ["light", "dark"] as const) {
					const colors = resolveSkinThemeTokens(skin, theme, ["--strong", "--annotation-surface", "--sheet"]);
					const fill = parseCssColor(colors["--annotation-surface"]!)!;
					expect(contrastRatio(fill, parseCssColor(colors["--strong"]!)!), `${skin}/${theme} text`).toBeGreaterThanOrEqual(4.5);
					expect(contrastRatio(fill, parseCssColor(colors["--sheet"]!)!), `${skin}/${theme} paper`).toBeGreaterThanOrEqual(2);
				}
			}
		} finally { style.remove(); }
	});

	it("all supported skins x light/dark meet WCAG contrast for inverse, focus, sig, accent and keep dark scrim consistent",
		() => {
		const tokenList = [
			"--inverse", "--inverse-ink", "--sig", "--sig-ink",
			"--accent", "--accent-ink", "--focus", "--bg", "--sheet", "--well", "--scrim", "--selected",
			"--priority-high", "--priority-high-bg", "--priority-urgent", "--priority-urgent-bg",
		];
		for (const skin of ["estuary", "linen", "slate", "iris"] as const) {
			for (const theme of ["light", "dark"] as const) {
				const t = resolveSkinThemeTokens(skin, theme, tokenList);
				const ratio = (k1: string, k2: string) => {
					const c1 = parseCssColor(t[k1] ?? "");
					const c2 = parseCssColor(t[k2] ?? "");
					expect(c1, `${skin}/${theme} ${k1}=${t[k1]}`).not.toBeNull();
					expect(c2, `${skin}/${theme} ${k2}=${t[k2]}`).not.toBeNull();
					return contrastRatio(c1!, c2!);
				};
				for (const tone of ["--priority-high", "--priority-urgent"]) {
					for (const surface of [tone + "-bg", "--sheet", "--selected", "--well"]) {
						expect(ratio(tone, surface), [skin, theme, tone, surface].join("/")).toBeGreaterThanOrEqual(4.5);
					}
				}
				expect(ratio("--inverse", "--inverse-ink"), `${skin}/${theme} inverse`).toBeGreaterThanOrEqual(4.5);
				expect(ratio("--sig", "--sig-ink"), `${skin}/${theme} sig`).toBeGreaterThanOrEqual(4.5);
				expect(ratio("--accent", "--accent-ink"), `${skin}/${theme} accent`).toBeGreaterThanOrEqual(4.5);
				expect(ratio("--focus", "--bg"), `${skin}/${theme} focus/bg`).toBeGreaterThanOrEqual(3);
				expect(ratio("--focus", "--sheet"), `${skin}/${theme} focus/sheet`).toBeGreaterThanOrEqual(3);
				expect(ratio("--focus", "--well"), `${skin}/${theme} focus/well`).toBeGreaterThanOrEqual(3);
				if (theme === "dark") {
					expect(t["--scrim"], `${skin}/dark scrim`).toBe("oklch(0 0 0 / .55)");
				}
			}
		}
	});

	it("keeps secondary text readable and uses the same palette before dark theme initialization", () => {
		const tokenList = [
			"--strong", "--ink", "--ink-2", "--muted", "--selected", "--input-surface", "--bubble",
			"--input-edge", "--info", "--info-ink", "--radius-md", "--radius-sm", "--faint", "--placeholder", "--project-tint", "--hover", "--sheet", "--bg", "--well",
		];
		const tag = renderToStaticMarkup(<ProjectTag name="Leaf" />);
		expect(tag).toContain("var(--project-tint, 72%)");
		for (const skin of ["estuary", "linen", "slate", "iris"] as const) {
			const dark = resolveSkinThemeTokens(skin, "dark", tokenList);
			const system = resolveSkinThemeTokens(skin, "system-dark", tokenList);
			for (const token of ["--strong", "--ink", "--ink-2", "--muted", "--selected", "--input-surface", "--bubble",
				"--faint", "--placeholder", "--project-tint"]) {
				expect(system[token], `${skin} ${token}`).toBe(dark[token]);
			}
			expect(dark["--project-tint"]).toBe("50%");
			expect(system["--hover"]).toBe(dark["--hover"]);
			for (const theme of ["light", "dark"] as const) {
				const t = resolveSkinThemeTokens(skin, theme, tokenList);
				const color = (token: string) => parseCssColor(t[token]!)!;
				for (const token of ["--input-edge", "--input-surface", "--info", "--info-ink"]) expect(t[token]).toBeTruthy();
				expect(t["--selected"]).toBeTruthy();
				expect(contrastRatio(color("--placeholder"), color("--input-surface")), `${skin}/${theme} placeholder`)
					.toBeGreaterThanOrEqual(4.5);
				const sheet = color("--sheet");
				const ladder = ["--strong", "--ink", "--ink-2", "--muted", "--faint"].map((tok) =>
					contrastRatio(color(tok), sheet),
				);
				expect(ladder[1]!, `${skin}/${theme} --ink on --sheet (AAA)`).toBeGreaterThanOrEqual(7);
				expect(ladder[2]!, `${skin}/${theme} --ink-2 on --sheet (AAA)`).toBeGreaterThanOrEqual(7);
				for (let i = 1; i < ladder.length; i++) {
					expect(ladder[i - 1]!, `${skin}/${theme} hierarchy step ${i}`).toBeGreaterThan(ladder[i]!);
				}
				for (const bg of ["--bg", "--sheet", "--well", "--selected", "--bubble"]) {
					expect(contrastRatio(color("--faint"), color(bg)), `${skin}/${theme} faint on ${bg}`).toBeGreaterThanOrEqual(4.5);
				}
			}
		}
	});

	it(
		"keeps one chat trigger in the workspace header across tab changes",
		async () => {
		const now = Date.UTC(2026, 11, 19, 12, 0, 0);
		const bootstrap: BootstrapResponse = {
			epoch: "e-4125", minSeq: 1, seq: 10, serverTime: now, build: "test",
			actors: [{ id: "agent1", name: "主线", kind: "root", status: "idle", updatedAt: now }],
			openIssues: [{
				id: "I4125", title: "工单头按钮无遮挡验证", state: "open", status: "doing", priority: 2, updatedAt: now,
				hasArtifacts: true, artifactCount: 1, sources: [],
				artifactTabs: [{ id: "tab-report", kind: "md", label: "report.md", path: "deliverables/I4125/report.md",
					updatedAt: now }],
			}],
			issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
			onboardingDone: true,
		};
		vi.spyOn(syncEngine, "start").mockImplementation(() => { syncStore.hydrate(bootstrap); });
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/api/session")) return jsonRes({ authRequired: false, authenticated: true });
			if (url.includes("/api/issues/owner-rail")) return jsonRes({ items: [] });
			if (url.includes("/api/issues/I4125")) {
				return jsonRes({
					id: "I4125", title: "工单头按钮无遮挡验证", state: "open", status: "doing", priority: 2, updatedAt: now,
					body: "交付物说明\n\n![[deliverables/I4125/report.md]]",
					artifactTabs: [{ id: "tab-report", kind: "md", label: "report.md", path: "deliverables/I4125/report.md",
						updatedAt: now }],
					replies: [], history: [],
				});
			}
			if (url.includes("/api/work-file")) return jsonRes({ path: "deliverables/I4125/report.md",
				name: "report.md", kind: "markdown", text: "# Report\nOK", size: 11 });
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api",
				projectRuntime: "api" }, models: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true,
				configuredRuntimeCount: 1 });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		});

		syncStore.setAuthState({ checked: true, authenticated: true });
		window.history.replaceState(null, "", "/issue/I4125");
		act(() => { root.render(<App />); });
		// The stage, chat and issue actions load independently. The stage's
		// empty portal host can appear while either pane is still importing.
		await act(async () => { await vi.dynamicImportSettled(); });
		const collapse = container.querySelector<HTMLButtonElement>("[data-chat-collapse]");
		expect(collapse).not.toBeNull();
		act(() => { collapse!.click(); });
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		expect(shell.dataset.chatMode).toBe("collapsed");
		const reopen = container.querySelectorAll<HTMLButtonElement>("[data-chat-reopen]");
		expect(reopen).toHaveLength(1);
		expect(container.querySelector("[data-stage-controls] [data-chat-reopen]")).toBe(reopen[0]);
		expect(reopen[0]!.className).not.toContain("absolute");
		expect(container.querySelector("[data-workspace-actions] [data-issue-more-trigger]")).not.toBeNull();

		const openArtifactSelector = '[data-ref-embed-card="deliverables/I4125/report.md"] [data-ref-action="open-pane"]';
		await flushUntil(() => container.querySelector(openArtifactSelector) !== null);
		act(() => { container.querySelector<HTMLButtonElement>(openArtifactSelector)!.click(); });
		await act(async () => { await vi.dynamicImportSettled(); });
		expect(container.querySelector("[data-workspace-actions] [data-artifact-more]")).not.toBeNull();
		expect(shell.dataset.artifactsOpen).toBe("true");
		expect(container.querySelectorAll("[data-chat-reopen]")).toHaveLength(1);
		expect(container.querySelector("[data-stage-controls] [data-chat-reopen]")).toBe(reopen[0]);
		expect(container.querySelector("[data-artifacts-pane] header")).toBeNull();
		const toggle = container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!;
		expect(toggle.getAttribute("aria-label")).toBe("退出全屏");
		act(() => toggle.click());
		expect(container.querySelector("[data-chat-reopen]")).toBeNull();
		expect(shell.dataset.chatMode).toBe("dock");
	});
});

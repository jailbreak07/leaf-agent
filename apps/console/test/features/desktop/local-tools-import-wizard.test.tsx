// @vitest-environment jsdom
import "./setup.ts";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { LocalToolsImportWizard } from "@/features/settings/onboarding/LocalToolsImportWizard.tsx";
import type { CapabilityConfig, LeafDesktopHostBridge } from "@/data/desktop/contracts.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { buildScanSnapshotFromLive } from "@/data/desktop/gateway-onboarding-client.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";

async function scanned(opts: Parameters<typeof createMockHostBridge>[0] = {}) {
	const bridge = createMockHostBridge(opts);
	const user = userEvent.setup();
	const onImported = vi.fn();
	const utils = render(<LocalToolsImportWizard bridge={bridge} onImported={onImported} />);
	await user.click(screen.getByRole("button", { name: /扫描工具/ }));
	await screen.findByText(/共发现/);
	return { bridge, user, onImported, ...utils };
}

describe("LocalToolsImportWizard", () => {
	it.each(["windows", "linux"] as const)("uses the scanned %s host without a platform prop", async (platform) => {
		const { container } = await scanned({ window: { platform } });
		expect(container.innerHTML).toContain("系统凭据库");
		expect(container.innerHTML).not.toContain("钥匙串");
	});

	it("refreshes mock tools and onboarding together when switching hosts", async () => {
		const bridge = createMockHostBridge();
		bridge.controls.setWindowState({ platform: "windows" });
		const snapshot = await bridge.scanLocalTools();
		expect(snapshot.codingClis[0]?.binaryPath).toContain("claude.cmd");
		expect((await bridge.getOnboardingStatus!()).platform).toBe("windows");
	});

	it("introduces the reference-only credential handling", () => {
		render(<LocalToolsImportWizard bridge={createMockHostBridge()} />);
		expect(screen.getByRole("heading", { name: "选择编码 CLI" })).toBeInTheDocument();
		expect(screen.getByText("凭证留在本机")).toBeInTheDocument();
		expect(screen.queryByText(/零上传/)).toBeNull();
	});

	it("counts and displays only coding CLIs even when the host also finds other tools", async () => {
		const { bridge, container } = await scanned();
		expect(bridge.controls.calls).toContain("scanLocalTools");
		expect(screen.getByText(/共发现/)).toBeInTheDocument();
		expect(container.textContent).toContain("凭证留在本机");
		expect(container.textContent).not.toContain("上传的凭证");
		expect(container.textContent).not.toContain("秒完成");
		expect(screen.getByText("共发现 2 个编码 CLI")).toBeInTheDocument();
		expect(screen.getAllByRole("checkbox")).toHaveLength(2);
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Codex CLI" })).toBeChecked();
		expect(container.textContent).not.toMatch(/MCP|GitHub|Linear|Postgres|凭证名|重新授权|代码仓库|浏览器资料|Chrome|Ollama|本地模型/);
	});

	it("keeps scan summary jargon-free even when scan exceeds 2s", async () => {
		const { container } = await scanned({ scanLatencyMs: 3400 });
		expect(screen.getByText(/共发现/)).toBeInTheDocument();
		expect(container.textContent).not.toContain("秒完成");
		expect(container.textContent).not.toContain("< 2 秒");
	});

	it("saves only selected CLIs, promotes a remaining CLI and allows clearing all CLIs", async () => {
		const { bridge, user, onImported } = await scanned();
		await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
		expect(screen.getByRole("radio", { name: "将 Codex CLI 设为首选工具" })).toBeChecked();
		const codex = screen.getByRole("checkbox", { name: "Codex CLI" });
		await user.click(screen.getByRole("button", { name: "保存所选 1 项" }));
		expect(await screen.findByText(/已保存选择/)).toBeInTheDocument();
		expect(onImported).toHaveBeenCalledTimes(1);
		expect(onImported.mock.calls[0]![0]).toEqual({
			codingCliIds: ["cli-codex"],
			primaryCodingCliId: "cli-codex",
			modelRuntimeIds: [],
		});
		expect(bridge.controls.calls).toContain("saveCapabilityConfig");
		expect((await bridge.scanLocalTools()).savedImports).toEqual(onImported.mock.calls[0]![0]);

		// Uncheck last CLI -> allows saving zero-CLI selection cleanly instead of deadlocking
		await user.click(codex);
		const clearBtn = screen.getByRole("button", { name: "保存配置" });
		expect(clearBtn).toBeEnabled();
		await user.click(clearBtn);
		expect(await screen.findByText(/已保存选择/)).toBeInTheDocument();
		expect(onImported).toHaveBeenCalledTimes(2);
		expect(onImported.mock.calls[1]![0]).toEqual({
			codingCliIds: [],
			modelRuntimeIds: [],
		});
	});

	it("shows a calm retry state when the scan fails", async () => {
		const bridge = createMockHostBridge();
		const failing = { ...bridge, scanLocalTools: vi.fn().mockRejectedValueOnce(new Error("磁盘没有响应")).mockImplementation(bridge.scanLocalTools) };
		const user = userEvent.setup();
		render(<LocalToolsImportWizard bridge={failing} />);
		await user.click(screen.getByRole("button", { name: /扫描工具/ }));
		expect(await screen.findByText("扫描没有完成")).toBeInTheDocument();
		expect(screen.getByText("磁盘没有响应")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "再试一次" }));
		expect(await screen.findByText(/共发现/)).toBeInTheDocument();
	});

	it("auto-scans once on mount when asked", async () => {
		const bridge = createMockHostBridge();
		render(<LocalToolsImportWizard bridge={bridge} autoScan />);
		expect(await screen.findByText(/共发现/)).toBeInTheDocument();
		expect(bridge.controls.calls.filter((c) => c === "scanLocalTools")).toHaveLength(1);
	});
});

it.each(["gateway", "tauri"] as const)("discloses the %s runtime switch before saving", async (kind) => {
	const bridge = { ...createMockHostBridge(), kind };
	render(<LocalToolsImportWizard bridge={bridge} autoScan />);
	const button = await screen.findByRole("button", { name: /保存并切换到/ });
	const name = button.textContent!.replace("保存并切换到 ", "");
	expect(screen.getByText(`主对话和项目将改用 ${name}，切换工具可能重置默认模型`)).toBeInTheDocument();
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("LocalToolsImportWizard regressions", () => {
	it("buildScanSnapshotFromLive propagates saved primaryCodingCliId and falls back to rootRuntime", () => {
		const localToolsRes = {
			ok: true,
			platform: "linux" as const,
			codingClis: [
				{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/local/bin/codex", version: "0.98.0", readiness: "ready" as const },
				{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/local/bin/claude", version: "2.4.1", readiness: "ready" as const },
			],
		};

		const fromExplicit = buildScanSnapshotFromLive(
			{ ok: true, nodes: [] },
			{
				ok: true,
				settings: {
					rootRuntime: "claude-cli",
					"desktop.imports": {
						codingCliIds: ["cli-codex", "cli-claude-code"],
						primaryCodingCliId: "cli-claude-code",
					},
				},
			},
			Date.now(),
			localToolsRes,
		);
		expect(fromExplicit.primaryCodingCliId).toBe("cli-claude-code");

		const fromRootRuntime = buildScanSnapshotFromLive(
			{ ok: true, nodes: [] },
			{
				ok: true,
				settings: {
					rootRuntime: "claude-cli",
					"desktop.imports": {
						codingCliIds: ["cli-codex", "cli-claude-code"],
					},
				},
			},
			Date.now(),
			localToolsRes,
		);
		expect(fromRootRuntime.primaryCodingCliId).toBe("cli-claude-code");

		const fromApiRuntime = buildScanSnapshotFromLive(
			{ ok: true, nodes: [] },
			{
				ok: true,
				settings: {
					rootRuntime: "api",
				},
			},
			Date.now(),
			localToolsRes,
		);
		expect(fromApiRuntime.primaryCodingCliId).toBeUndefined();
	});

	it("preserves saved Claude Code primary CLI across wizard re-entry even when Codex scans first", async () => {
		let persistedSettings: Record<string, unknown> = {};
		const putBodies: Array<Record<string, unknown>> = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/nodes")) {
				return jsonResponse({ ok: true, nodes: [] });
			}
			if (url.split("?")[0]?.endsWith("/api/onboarding/local-tools")) {
				return jsonResponse({
					ok: true,
					platform: "linux",
					codingClis: [
						{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/local/bin/codex", version: "0.98.0", readiness: "ready" },
						{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/local/bin/claude", version: "2.4.1", readiness: "ready" },
					],
					localModels: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonResponse({ ok: true, settings: persistedSettings });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				const patch = parsed.settings ?? {};
				putBodies.push(patch);
				persistedSettings = { ...persistedSettings, ...patch };
				return jsonResponse({ ok: true, settings: persistedSettings });
			}
			return jsonResponse({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const user = userEvent.setup();

		// First entry: both Codex and Claude Code scanned (Codex first), user selects Claude Code as primary and imports.
		const first = render(<LocalToolsImportWizard bridge={bridge} autoScan />);
		await screen.findByText("Claude Code");
		const claudeRadio1 = first.container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-claude-code"]')!;
		await user.click(claudeRadio1);
		expect(claudeRadio1).toHaveAttribute("aria-checked", "true");
		await user.click(screen.getByRole("button", { name: "保存并切换到 Claude Code" }));
		await screen.findByText("已保存选择");
		expect(putBodies).toHaveLength(1);
		expect(putBodies[0]).toMatchObject({
			rootRuntime: "claude-cli",
			projectRuntime: "claude-cli",
			"desktop.imports": {
				codingCliIds: ["cli-codex", "cli-claude-code"],
				primaryCodingCliId: "cli-claude-code",
			},
		});
		await user.click(screen.getByRole("button", { name: "重新扫描" }));
		await user.click(await screen.findByRole("checkbox", { name: "Codex CLI" }));
		await user.click(screen.getByRole("button", { name: "保存并切换到 Claude Code" }));
		await screen.findByText("已保存选择");
		first.unmount();

		// Re-enter wizard: Codex still scans first, but saved primary is Claude Code.
		const second = render(<LocalToolsImportWizard bridge={bridge} autoScan />);
		await screen.findByText("Claude Code");
		const claudeRadio2 = second.container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-claude-code"]')!;
		const codexRadio2 = second.container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-codex"]')!;
		expect(claudeRadio2).toHaveAttribute("aria-checked", "true");
		expect(claudeRadio2).toHaveTextContent("首选工具");
		expect(codexRadio2).toHaveAttribute("aria-checked", "false");
		expect(codexRadio2).toHaveTextContent("设为首选");
		expect(screen.getByRole("checkbox", { name: "Codex CLI" })).not.toBeChecked();
		expect(screen.getByRole("button", { name: "保存并切换到 Claude Code" })).toBeInTheDocument();

		// Importing again without changing selection must NOT switch to codex-cli or clear default model.
		await user.click(screen.getByRole("button", { name: "保存并切换到 Claude Code" }));
		await screen.findByText("已保存选择");
		expect(putBodies).toHaveLength(3);
		expect(putBodies[2]).toMatchObject({
			rootRuntime: "claude-cli",
			projectRuntime: "claude-cli",
			"desktop.imports": {
				primaryCodingCliId: "cli-claude-code",
			},
		});
		expect(putBodies[2]?.["desktop.imports"]).toMatchObject({ codingCliIds: ["cli-claude-code"] });
		expect(putBodies[2]).not.toHaveProperty("clearDefaultModel", true);
	});

	it("locks checkboxes and primary CLI switch buttons while import is in flight, and unlocks on error", async () => {
		const mock = createMockHostBridge({ latencyMs: 0 });
		const importGate1 = deferred<CapabilityConfig>();
		const importGate2 = deferred<CapabilityConfig>();
		let saveCalls = 0;
		const savedPatches: unknown[] = [];
		const bridge: LeafDesktopHostBridge = {
			...mock,
			kind: "gateway",
			saveCapabilityConfig: async (patch) => {
				saveCalls += 1;
				savedPatches.push(patch);
				return saveCalls === 1 ? importGate1.promise : importGate2.promise;
			},
		};

		const user = userEvent.setup();
		const { container } = render(<LocalToolsImportWizard bridge={bridge} autoScan />);
		await screen.findByText("Claude Code");

		// Select Codex as primary, then start importing.
		const codexRadio = container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-codex"]')!;
		const claudeRadio = container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-claude-code"]')!;
		await user.click(codexRadio);
		expect(codexRadio).toHaveAttribute("aria-checked", "true");

		const importBtn = screen.getByRole("button", { name: "保存并切换到 Codex CLI" });
		await user.click(importBtn);

		// While importing: every checkbox and primary CLI radio must be disabled.
		const allCheckboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
		expect(allCheckboxes.length).toBeGreaterThan(0);
		for (const cb of allCheckboxes) {
			expect(cb).toBeDisabled();
		}
		expect(codexRadio).toBeDisabled();
		expect(claudeRadio).toBeDisabled();

		// Clicking Claude Code primary button or toggling a checkbox mid-flight must not mutate selection or footer copy.
		await user.click(claudeRadio);
		await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
		expect(codexRadio).toHaveAttribute("aria-checked", "true");
		expect(claudeRadio).toHaveAttribute("aria-checked", "false");
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeChecked();
		expect(screen.getByRole("button", { name: "保存并切换到 Codex CLI" })).toBeDisabled();

		// Reject first import -> returns to review and unlocks controls.
		await act(async () => {
			importGate1.reject(new Error("保存超时"));
		});
		expect(await screen.findByText("保存超时")).toBeInTheDocument();
		expect(claudeRadio).toBeEnabled();
		expect(codexRadio).toBeEnabled();
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeEnabled();

		// Retry import and resolve -> reaches done with the exact locked payload.
		await user.click(screen.getByRole("button", { name: "保存并切换到 Codex CLI" }));
		expect(claudeRadio).toBeDisabled();
		await act(async () => {
			importGate2.resolve(await mock.getCapabilityConfig());
		});
		expect(await screen.findByText("已保存选择")).toBeInTheDocument();
		expect(savedPatches[1]).toMatchObject({
			imports: {
				primaryCodingCliId: "cli-codex",
			},
		});
	});
});

describe("LocalToolsImportWizard scan, unknown readiness handling, and preserved imports", () => {
	it.each([
		{ rootRuntime: "api", providerKind: "local_cli" },
		{ rootRuntime: "harness", providerKind: "local_cli" },
		{ rootRuntime: "codex-cli", providerKind: "custom" },
		{ rootRuntime: "api", providerKind: "custom" },
	])("preserves the main engine in embedded management for %o", async (runtime) => {
		const mock = createMockHostBridge({ latencyMs: 0 });
		const scanLocalTools = vi.fn(async () => ({ ...await mock.scanLocalTools(), ...runtime }));
		const saveCapabilityConfig = vi.fn(mock.saveCapabilityConfig);
		const bridge: LeafDesktopHostBridge = { ...mock, kind: "tauri", scanLocalTools, saveCapabilityConfig };
		const user = userEvent.setup();
		render(<LocalToolsImportWizard bridge={bridge} embedded autoScan />);
		const save = await screen.findByRole("button", { name: "保存配置" });
		expect(screen.queryByText(/主对话和项目将改用|保存并切换到/)).toBeNull();
		expect(scanLocalTools.mock.calls).toEqual([[{ quick: true }]]);
		await user.click(save);
		expect(saveCapabilityConfig).toHaveBeenCalledWith({ imports: expect.any(Object), switchToPrimaryCli: false });
	});

	it("rechecks the live API engine on direct Gateway save and allows explicit switches", async () => {
		const puts: Record<string, unknown>[] = [];
		const bridge = createGatewayHostBridge({
			eventSourceImpl: null,
			fetchImpl: async (_input, init) => {
				if (init?.method === "PUT") puts.push(JSON.parse(String(init.body)).settings);
				return jsonResponse({ settings: { rootRuntime: "api", activeProviderKind: "custom", "model.root": "remote" }, nodes: [] });
			},
		});
		const imports = {
			codingCliIds: ["cli-codex"], primaryCodingCliId: "cli-codex",
			modelRuntimeIds: [],
		};
		await bridge.saveCapabilityConfig({ imports });
		expect(puts).toEqual([{ "desktop.imports": imports }]);
		await bridge.saveCapabilityConfig({ imports, switchToPrimaryCli: true });
		expect(puts[1]).toMatchObject({ rootRuntime: "codex-cli", activeProviderKind: "local_cli", "model.root": "" });
	});

	it("runs one quick scan then one full probe for unknown readiness and preserves existing modelRuntimeIds on save", async () => {
		const requestedPaths: string[] = [];
		const putBodies: Array<Record<string, unknown>> = [];
		let persistedSettings: Record<string, unknown> = {
			rootRuntime: "codex-cli",
			"desktop.imports": {
				codingCliIds: ["cli-codex"],
				primaryCodingCliId: "cli-codex",
				modelRuntimeIds: ["rt-ollama"],
			},
		};

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, "http://127.0.0.1:17820");
			const method = (init?.method ?? "GET").toUpperCase();
			requestedPaths.push(url.pathname + url.search);
			if (url.pathname === "/api/nodes") {
				return jsonResponse({ ok: true, nodes: [] });
			}
			if (url.pathname === "/api/onboarding/local-tools") {
				const isQuick = url.searchParams.get("quick") === "1";
				return jsonResponse({
					ok: true,
					platform: "linux",
					codingClis: [
						{
							id: "cli-codex",
							name: "Codex CLI",
							binaryPath: "/usr/local/bin/codex",
							version: "0.98.0",
							readiness: isQuick ? "unknown" : "ready",
							credential: isQuick ? null : { kind: "oauth_session", locator: "codex login status（本机已登录）", uploaded: false },
						},
						{
							id: "cli-antigravity",
							name: "Antigravity CLI",
							binaryPath: "/usr/local/bin/agy",
							version: "1.4.0",
							readiness: isQuick ? "unknown" : "ready",
							credential: isQuick ? null : { kind: "oauth_session", locator: "agy acp（本机已登录）", uploaded: false },
							ideDetected: true,
							ideInstallPath: "/home/owner/.config/Antigravity",
						},
					],
					localModels: [],
				});
			}
			if (url.pathname === "/api/settings" && method === "GET") {
				return jsonResponse({ ok: true, settings: persistedSettings });
			}
			if (url.pathname === "/api/settings" && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				const patch = parsed.settings ?? {};
				putBodies.push(patch);
				persistedSettings = { ...persistedSettings, ...patch };
				return jsonResponse({ ok: true, settings: persistedSettings });
			}
			return jsonResponse({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const user = userEvent.setup();
		const { container } = render(<LocalToolsImportWizard bridge={bridge} embedded />);

		await user.click(screen.getByRole("button", { name: /扫描工具/ }));
		await screen.findByText("Antigravity CLI");

		expect(requestedPaths.filter(p => p.startsWith("/api/onboarding/local-tools"))).toEqual([
			"/api/onboarding/local-tools?quick=1", "/api/onboarding/local-tools",
		]);
		expect(container.textContent).not.toContain("暂不支持");
		expect(container.textContent).not.toContain("未找到命令行工具");
		expect(container.textContent).toContain("已登录 · 本机登录会话（OAuth）");

		// Switch primary CLI to Antigravity and save: existing modelRuntimeIds MUST stay intact.
		const agyRadio = container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-antigravity"]')!;
		await user.click(agyRadio);
		await user.click(screen.getByRole("button", { name: "保存并切换到 Antigravity CLI" }));
		await screen.findByText("已保存选择");

		expect(putBodies).toHaveLength(1);
		expect(putBodies[0]).toMatchObject({ rootRuntime: "agy-cli", providerKind: "local_cli" });
		expect(putBodies[0]?.["desktop.imports"]).toEqual({
			codingCliIds: ["cli-codex", "cli-antigravity"],
			primaryCodingCliId: "cli-antigravity",
			modelRuntimeIds: ["rt-ollama"],
		});
	});

	it("renders 检测中… (never 暂不支持 / 未找到命令行工具) for unknown readiness, auto-follows up with full scan, and settles unresolved unknown to 待确认", async () => {
		const mock = createMockHostBridge({ latencyMs: 0 });
		const baseSnap = await mock.scanLocalTools();
		const followUpGate = deferred<typeof baseSnap>();

		const quickSnap: typeof baseSnap = {
			...baseSnap,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/usr/local/bin/agy",
					version: null,
					readiness: "unknown",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "/home/owner/.config/Antigravity",
					note: "检测到 Antigravity IDE 与 agy CLI，暂未确认 agy CLI 的独立登录状态（IDE 登录态不会自动共享给 CLI），可稍后重新检测或在终端确认。",
				},
				{
					id: "cli-codex",
					name: "Codex CLI",
					binaryPath: "/usr/local/bin/codex",
					version: null,
					readiness: "unknown",
					credential: null,
					alreadyImported: false,
				},
			],
		};
		const resolvedSnap: typeof baseSnap = {
			...baseSnap,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/usr/local/bin/agy",
					version: "1.4.0",
					readiness: "ready",
					credential: { kind: "oauth_session", locator: "agy acp（本机已登录）", uploaded: false },
					alreadyImported: false,
					ideDetected: true,
				},
				{
					id: "cli-codex",
					name: "Codex CLI",
					binaryPath: "/usr/local/bin/codex",
					version: null,
					readiness: "unknown",
					credential: null,
					alreadyImported: false,
					note: "本机鉴权状态探测超时或暂未确认，可稍后重新检测或在终端确认登录状态。",
				},
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					note: "仅检测到伴生 IDE，未安装独立命令行工具。",
				},
			],
		};

		let scanCalls = 0;
		const bridge: LeafDesktopHostBridge = {
			...mock,
			kind: "tauri",
			scanLocalTools: vi.fn(async () => {
				scanCalls += 1;
				return scanCalls === 1 ? quickSnap : followUpGate.promise;
			}),
		};

		const { container } = render(<LocalToolsImportWizard bridge={bridge} autoScan />);

		// After initial quick scan returns unknown: shows neutral 检测中…, never yellow 暂不支持 / 未找到命令行工具.
		expect(await screen.findAllByText("检测中…")).toHaveLength(2);
		expect(container.textContent).not.toContain("暂不支持");
		expect(container.textContent).not.toContain("未找到命令行工具");
		expect(scanCalls).toBe(2);

		// Resolve follow-up full scan: agy flips to 已登录 and auto-checks; persistent unknown Codex settles to 待确认; unsupported IDE-only shows 未找到命令行工具.
		await act(async () => {
			followUpGate.resolve(resolvedSnap);
		});
		expect(await screen.findByText("已登录 · 本机登录会话（OAuth）")).toBeInTheDocument();
		expect(screen.getByText("待确认")).toBeInTheDocument();
		expect(screen.getByText("未找到命令行工具")).toBeInTheDocument();
		expect(screen.getByRole("checkbox", { name: "Antigravity CLI" })).toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Codex CLI" })).not.toBeDisabled();
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeDisabled();
	});
});

describe("blocks unauthenticated (needs_sign_in) CLI in LocalToolsImportWizard and gateway-host-bridge", () => {
	it("disables checkbox and primary radio for needs_sign_in CLIs while keeping ready CLIs selectable", async () => {
		const mock = createMockHostBridge({ latencyMs: 0 });
		const baseSnap = await mock.scanLocalTools();
		const savedPatches: unknown[] = [];
		const bridge: LeafDesktopHostBridge = {
			...mock,
			kind: "gateway",
			scanLocalTools: vi.fn(async () => ({
				...baseSnap,
				primaryCodingCliId: "cli-codex",
				codingClis: [
					{
						id: "cli-codex",
						name: "Codex CLI",
						binaryPath: "/usr/local/bin/codex",
						version: "0.98.0",
						readiness: "ready" as const,
						credential: { kind: "oauth_session" as const, locator: "codex login status（本机已登录）", uploaded: false as const },
						alreadyImported: true,
					},
					{
						id: "cli-claude-code",
						name: "Claude Code",
						binaryPath: "/usr/local/bin/claude",
						version: "2.4.1",
						readiness: "needs_sign_in" as const,
						credential: null,
						alreadyImported: false,
					},
				],
			})),
			saveCapabilityConfig: vi.fn(async (patch) => {
				savedPatches.push(patch);
				return mock.saveCapabilityConfig(patch);
			}),
		};

		const user = userEvent.setup();
		const { container } = render(<LocalToolsImportWizard bridge={bridge} autoScan />);
		await screen.findByText("Claude Code");

		const claudeCb = screen.getByRole("checkbox", { name: "Claude Code" }) as HTMLInputElement;
		const claudeRadio = container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-claude-code"]')!;
		const codexRadio = container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-codex"]')!;

		expect(claudeCb).toBeDisabled();
		expect(claudeCb).not.toBeChecked();
		expect(claudeRadio).toBeDisabled();
		expect(codexRadio).toHaveAttribute("aria-checked", "true");
		expect(container.innerHTML).not.toContain("仍可直接勾选使用");

		await user.click(claudeRadio);
		expect(claudeRadio).toHaveAttribute("aria-checked", "false");
		expect(codexRadio).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("button", { name: "保存并切换到 Codex CLI" })).toBeEnabled();
	});

	it("disables saving when all scanned CLIs require sign-in (even if previously imported)", async () => {
		const mock = createMockHostBridge({ latencyMs: 0 });
		const baseSnap = await mock.scanLocalTools();
		const saveSpy = vi.fn(mock.saveCapabilityConfig);
		const bridge: LeafDesktopHostBridge = {
			...mock,
			kind: "gateway",
			scanLocalTools: vi.fn(async () => ({
				...baseSnap,
				primaryCodingCliId: "cli-claude-code",
				codingClis: [
					{
						id: "cli-claude-code",
						name: "Claude Code",
						binaryPath: "/usr/local/bin/claude",
						version: "2.4.1",
						readiness: "needs_sign_in" as const,
						credential: null,
						alreadyImported: true,
					},
				],
			})),
			saveCapabilityConfig: saveSpy,
		};

		render(<LocalToolsImportWizard bridge={bridge} autoScan />);
		await screen.findByText("Claude Code");

		expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeDisabled();
		expect(screen.getByRole("button", { name: /保存/ })).toBeDisabled();
		expect(screen.getByText(/需先在本机完成登录后重新扫描/)).toBeInTheDocument();
		expect(saveSpy).not.toHaveBeenCalled();
	});

	it("gateway-host-bridge saveCapabilityConfig rejects switching to a scanned needs_sign_in CLI before calling PUT /api/settings", async () => {
		const putCalls: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/nodes")) return jsonResponse({ ok: true, nodes: [] });
			if (url.split("?")[0]?.endsWith("/api/onboarding/local-tools")) {
				return jsonResponse({
					ok: true,
					platform: "linux",
					codingClis: [
						{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/local/bin/claude", version: "2.4.1", readiness: "needs_sign_in", credential: null },
					],
					localModels: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonResponse({ ok: true, settings: { rootRuntime: "codex-cli" } });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				putCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return jsonResponse({ ok: true, settings: {} });
			}
			return jsonResponse({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		await bridge.scanLocalTools();

		await expect(
			bridge.saveCapabilityConfig({
				imports: {
					codingCliIds: ["cli-claude-code"],
					primaryCodingCliId: "cli-claude-code",
					modelRuntimeIds: [],
				},
			}),
		).rejects.toThrow(/Claude Code.*需登录/);
		expect(putCalls).toHaveLength(0);
	});
});

describe("LocalToolsImportWizard keeps CLI list visible after saving instead of collapsing", () => {
	it("shows inline 已保存选择 status while keeping CLI checkboxes and primary radios visible and directly editable", async () => {
		const { user } = await scanned();
		await user.click(screen.getByRole("button", { name: "保存所选 2 项" }));
		expect(await screen.findByText("已保存选择")).toBeInTheDocument();
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeInTheDocument();
		expect(screen.getByRole("checkbox", { name: "Codex CLI" })).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: "重新扫描" })).toHaveLength(1);
		// User can edit directly after saving without clicking 重新扫描 first
		await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
		expect(screen.queryByText("已保存选择")).toBeNull();
		expect(screen.getByRole("button", { name: "保存所选 1 项" })).toBeEnabled();
	});
});

// @vitest-environment jsdom
import "./setup.ts";
import { renderAdvanced } from "./helpers/render-advanced.ts";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { HostBridgeError } from "@/data/desktop/contracts.ts";
import { createAutoDesktopHostBridge, createGatewayHostBridge } from "@/data/desktop/live-bridge.ts";
import { computeOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";
import { validateCustomBaseUrl, validateWorkspacePath } from "@/data/desktop/workspace-path.ts";
import { jsonRes } from "./helpers/http.ts";

afterEach(() => {
	delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
	delete (globalThis as Record<string, unknown>).__TAURI__;
	vi.restoreAllMocks();
});

it("leads with the ready CLI, keeps workspace selection visible, and reveals tools on demand", async () => {
	const bridge = createGatewayHostBridge({ fetchImpl: async input => {
		const path = new URL(String(input), window.location.href).pathname;
		if (path === "/api/onboarding/local-tools") return jsonRes({ ok: true, platform: "linux", codingClis: [
			{ id: "cli-codex", name: "Codex", binaryPath: "/bin/codex", readiness: "ready" },
		] });
		if (path === "/api/onboarding/cli-models") return jsonRes({ ok: true, cliId: "cli-codex", authState: "authenticated" });
		return jsonRes({ ok: true, settings: {}, nodes: [] });
	} });
	const initialStatus = { ...computeOnboardingStatus({ settings: {} }, { nodes: [] }), suggestedWorkspaceDir: "/workspace" };
	const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={initialStatus} />);
	expect(await screen.findByRole("heading", { name: "已就绪，直接开始对话" })).toBeVisible();
	expect(container.querySelector("[data-ready-engine]")).toHaveTextContent("Codex");
	const toggle = screen.getByRole("button", { name: "高级运行环境与目录设置" });
	expect(toggle).toHaveAttribute("aria-expanded", "false");
	expect(container.querySelector("[data-workspace-input]")).toBeVisible();
	expect(screen.queryByRole("tablist")).toBeNull();
	expect(container.querySelector("[data-onboarding-verify]")).toBeEnabled();
	await userEvent.click(toggle);
	expect(screen.getByRole("tablist")).toBeVisible();
	expect(container.querySelector("[data-workspace-input]")).toBeVisible();
	await userEvent.click(toggle);
	expect(container.querySelector("[data-ready-engine]")).toBeVisible();
});

it("blocks launch inside the Gateway data directory and only probes configured tools", async () => {
	const probes: string[] = [];
	const bridge = createGatewayHostBridge({ fetchImpl: async (input, init) => {
		const url = new URL(String(input), window.location.href);
		if (url.pathname === "/api/onboarding/status") return jsonRes({
			ok: true, configured: false, platform: "linux", dataDir: "/data/runtime", suggestedWorkspaceDir: "/work/project",
		});
		if (url.pathname === "/api/onboarding/local-tools") return jsonRes({ ok: true, platform: "linux", codingClis: [
			{ id: "cli-codex", name: "Codex", binaryPath: "/bin/codex", readiness: "ready" },
			{ id: "cli-claude-code", name: "Claude", binaryPath: "/bin/claude", readiness: "needs_sign_in" },
			{ id: "cli-antigravity", name: "Antigravity", binaryPath: "/bin/agy", readiness: "needs_sign_in" },
		] });
		if (url.pathname === "/api/onboarding/cli-models") {
			const { cliId } = JSON.parse(String(init?.body));
			probes.push(cliId);
			return jsonRes({ ok: true, cliId, authState: "authenticated" });
		}
		return jsonRes({ ok: true, settings: {}, nodes: [] });
	} });
	const initialStatus = await bridge.getOnboardingStatus!();
	expect(initialStatus.dataDir).toBe("/data/runtime");
	const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={initialStatus} />);
	const launch = container.querySelector("[data-onboarding-verify]");
	await waitFor(() => expect(launch).toBeEnabled());
	const input = container.querySelector("[data-workspace-input]")!;
	fireEvent.change(input, { target: { value: "/data/runtime/state" } });
	expect(container.querySelector("[data-workspace-error]")).toHaveTextContent("不能将 Leaf 内部数据目录设为工作目录，请另选项目文件夹。");
	expect(launch).toBeDisabled();
	fireEvent.change(input, { target: { value: "/data/runtime-project" } });
	expect(launch).toBeEnabled();
	expect(probes).toEqual(["cli-codex"]);
});

it("keeps workspace selection visible when the suggested directory is not an existing binding", async () => {
	const bridge = createGatewayHostBridge({ fetchImpl: async () => jsonRes({ ok: true, settings: {}, nodes: [] }) });
	const initialStatus = {
		...computeOnboardingStatus({ settings: {} }, { nodes: [] }),
		workspaceDir: null,
		launchWorkspaceDir: null,
		suggestedWorkspaceDir: "/workspace/new-project",
		workspaceExists: false,
	};
	const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={initialStatus} />);
	const step = container.querySelector<HTMLElement>('[data-onboarding-step="2"]');
	expect(step).not.toBeNull();
	expect(step).not.toHaveAttribute("hidden");
	expect(container.querySelector("[data-workspace-input]")).toBeVisible();
});

it("starts either optional channel in one click and keeps the dialog launch action independent", async () => {
	const requests: unknown[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const path = new URL(String(input), window.location.href).pathname;
		if (path.endsWith("/pairing")) {
			requests.push([path, JSON.parse(String(init?.body))]);
			return jsonRes({ pairing: { sessionId: path, verificationUri: "https://example.test" + path, expiresAt: Date.now() + 60_000, intervalMs: 10_000 } });
		}
		if (path === "/api/onboarding/local-tools") return jsonRes({ ok: true, platform: "linux", codingClis: [
			{ id: "cli-codex", name: "Codex", binaryPath: "/bin/codex", readiness: "ready" },
		] });
		if (path === "/api/onboarding/cli-models") return jsonRes({ ok: true, cliId: "cli-codex", authState: "authenticated" });
		return jsonRes({ ok: true, settings: {}, nodes: [], projects: [] });
	});
	const bridge = createGatewayHostBridge({ fetchImpl: globalThis.fetch });
	const initialStatus = { ...computeOnboardingStatus({ settings: {} }, { nodes: [] }), suggestedWorkspaceDir: "/workspace" };
	const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={initialStatus} embeddedInDialog onDismiss={vi.fn()} />);
	const channelsToggle = await screen.findByRole("button", { name: "连接飞书或钉钉（可选，支持手机远程发任务）" });
	expect(channelsToggle).toHaveAttribute("aria-expanded", "false");
	expect(screen.queryByRole("button", { name: "飞书" })).toBeNull();
	await userEvent.click(channelsToggle);
	expect(channelsToggle).toHaveAttribute("aria-expanded", "true");
	const feishu = await screen.findByRole("button", { name: "飞书" });
	const dingtalk = screen.getByRole("button", { name: "钉钉" });
	expect(container.querySelector("[data-onboarding-channels]")).toHaveTextContent("手机扫码即可随时远程发任务、收进展；也可跳过，稍后在「设置 → 消息通道」绑定。");
	expect(container.querySelectorAll("footer button")).toHaveLength(2);
	expect(screen.getByRole("button", { name: "稍后再配置" })).toBeVisible();
	expect(requests).toEqual([]);
	const scroll = vi.fn();
	container.querySelector<HTMLElement>("[data-pairing-panel]")!.scrollIntoView = scroll;
	await act(async () => feishu.click());
	expect(await screen.findByRole("img", { name: "飞书授权二维码" })).toBeVisible();
	expect(feishu).toHaveAttribute("aria-pressed", "true");
	expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
	scroll.mockClear();
	await act(async () => dingtalk.click());
	expect(await screen.findByRole("img", { name: "钉钉授权二维码" })).toBeVisible();
	expect(feishu).toHaveAttribute("aria-pressed", "false");
	expect(dingtalk).toHaveAttribute("aria-pressed", "true");
	expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
	expect(screen.queryByRole("img", { name: "飞书授权二维码" })).toBeNull();
	await act(async () => dingtalk.click());
	expect(requests).toEqual([
		["/api/settings/channels/feishu/pairing", { action: "begin" }],
		["/api/settings/channels/dingtalk/pairing", { action: "begin" }],
	]);
	expect(screen.getByRole("button", { name: "验证并进入主对话" })).toBeEnabled();
	await act(async () => screen.getByRole("button", { name: "取消" }).click());
	expect(screen.queryByRole("img", { name: "钉钉授权二维码" })).toBeNull();
	expect(dingtalk).toHaveAttribute("aria-pressed", "false");
	expect(screen.getByRole("button", { name: "验证并进入主对话" })).toBeEnabled();
});

it("does not import CLI history when clicking the primary launch button", async () => {
	const importBodies: unknown[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const path = new URL(String(input), window.location.href).pathname;
		if (path === "/api/onboarding/local-tools") return jsonRes({ ok: true, platform: "linux", codingClis: [
			{ id: "cli-codex", name: "Codex", binaryPath: "/bin/codex", readiness: "ready" },
		] });
		if (path === "/api/onboarding/cli-models") return jsonRes({ ok: true, cliId: "cli-codex", authState: "authenticated" });
		if (path === "/api/onboarding/cli-history") return jsonRes({
			projects: [
				{ projectPath: "/work/alpha", projectName: "alpha", sources: ["codex"], segmentCount: 3, lastActiveAt: null },
				{ projectPath: "/work/beta", projectName: "beta", sources: ["claude"], segmentCount: 2, lastActiveAt: null },
			],
		});
		if (path === "/api/onboarding/cli-history/import" && init?.method === "POST") {
			importBodies.push(JSON.parse(String(init.body ?? "{}")));
			return jsonRes({ ok: true, imported: 3 });
		}
		if (path === "/api/onboarding/verify") return jsonRes({ ok: true, latencyMs: 5, gatewayOk: true, workspaceExists: true, workspaceValid: true });
		if (path === "/api/onboarding/complete") return jsonRes({
			ok: true,
			status: { configured: true, onboardingCompleted: true, workspaceDir: "/workspace", configuredRuntimeCount: 1, configuredModels: [], providerKind: "local_cli", providerBaseUrl: null, platform: "linux" },
		});
		return jsonRes({ ok: true, settings: {}, nodes: [] });
	});
	const onComplete = vi.fn();
	const bridge = createGatewayHostBridge({ fetchImpl: globalThis.fetch });
	const initialStatus = { ...computeOnboardingStatus({ settings: {} }, { nodes: [] }), suggestedWorkspaceDir: "/workspace" };
	render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={initialStatus} onComplete={onComplete} />);
	expect(await screen.findByText("顺手导入本机 Claude / Codex 历史会话")).toBeVisible();
	const startBtn = screen.getByRole("button", { name: "开始使用" });
	await userEvent.click(startBtn);
	expect(onComplete).toHaveBeenCalledTimes(1);
	expect(importBodies).toEqual([]);
});

it("reuses suggested workspace and settings on mount, then reads fresh settings on rescan", async () => {
	const paths: string[] = [];
	const bridge = createGatewayHostBridge({ fetchImpl: async (input) => {
		const url = new URL(String(input), window.location.href);
		paths.push(url.pathname + url.search);
		return jsonRes({ ok: true, settings: {}, nodes: [] });
	} });
	const initialStatus = {
		...computeOnboardingStatus({ settings: {} }, { nodes: [] }),
		suggestedWorkspaceDir: "/tmp/first",
		workspaceExists: true,
	};
	const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={initialStatus} initialSettings={{}} />);
	expect(screen.getByRole("heading", { name: "连接工具与工作区" })).toBeVisible();
	expect(screen.getByRole("tablist")).toBeVisible();
	expect(container.querySelector("[data-workspace-input]")).toBeVisible();
	const scan = container.querySelector<HTMLButtonElement>("[data-onboarding-scan]")!;
	await waitFor(() => expect(scan).toBeEnabled());
	expect(container.querySelector("[data-workspace-input]")).toHaveValue("/tmp/first");
	expect(container.querySelector("[data-workspace-exists]")).toHaveAttribute("data-workspace-exists", "true");
	expect(paths).toContain("/api/onboarding/local-tools?quick=1");
	expect(paths).not.toContain("/api/onboarding/status");
	expect(paths).not.toContain("/api/settings");
	await userEvent.click(scan);
	await waitFor(() => expect(paths.filter((p) => p === "/api/settings")).toHaveLength(1));
});

describe("Workspace path & custom Base URL cross-platform validation", () => {
	it("accepts macOS/Linux POSIX and Windows drive/UNC/tilde paths and rejects invalid ones", () => {
		expect(validateWorkspacePath("/Users/ada/workspace/leaf/")).toEqual({
			valid: true,
			normalized: "/Users/ada/workspace/leaf",
			style: "posix",
		});
		expect(validateWorkspacePath("~/projects/workspace", { home: "/Users/ada" })).toEqual({
			valid: true,
			normalized: "~/projects/workspace",
			style: "posix",
		});
		expect(validateWorkspacePath("c:\\Users\\Ada\\Projects\\leaf\\")).toEqual({
			valid: true,
			normalized: "C:\\Users\\Ada\\Projects\\leaf",
			style: "windows",
		});
		expect(validateWorkspacePath("D:/work/leaf-agent")).toEqual({
			valid: true,
			normalized: "D:\\work\\leaf-agent",
			style: "windows",
		});
		expect(validateWorkspacePath("\\\\devbox\\share\\repo")).toEqual({
			valid: true,
			normalized: "\\\\devbox\\share\\repo",
			style: "windows",
		});
		expect(validateWorkspacePath("relative/path").valid).toBe(false);
		expect(validateWorkspacePath("/Users/ada/../etc").valid).toBe(false);
		expect(validateWorkspacePath("C:\\Users\\bad<name>").valid).toBe(false);
		const dataDir = "/data/runtime";
		for (const input of [dataDir, dataDir + "/workspace", dataDir + "/state/logs"]) {
			expect(validateWorkspacePath(input, { dataDir })).toEqual({
				valid: false, error: "不能将 Leaf 内部数据目录设为工作目录，请另选项目文件夹。",
			});
		}
		expect(validateWorkspacePath("/data", { dataDir }).valid).toBe(false);
		expect(validateWorkspacePath("/data/runtime-project", { dataDir }).valid).toBe(true);
		expect(validateWorkspacePath("~/runtime/state", { home: "/data", dataDir }).valid).toBe(false);
		expect(validateWorkspacePath("C:/DATA/state", { dataDir: "c:\\data" }).valid).toBe(false);
		expect(validateWorkspacePath(dataDir + "/workspaces/project", { dataDir, containerIsolated: true }).valid).toBe(true);
	});

	it("validates custom OpenAI/Anthropic Base URLs and blocks embedded credentials", () => {
		expect(validateCustomBaseUrl("https://api.openai.com/v1/")).toEqual({
			valid: true,
			normalized: "https://api.openai.com/v1",
		});
		expect(validateCustomBaseUrl("http://127.0.0.1:11434/v1")).toEqual({
			valid: true,
			normalized: "http://127.0.0.1:11434/v1",
		});
		expect(validateCustomBaseUrl("https://user:secret@api.openai.com/v1").valid).toBe(false);
		expect(validateCustomBaseUrl("ftp://example.com").valid).toBe(false);
		expect(validateCustomBaseUrl("https://api.openai.com/v1?key=secret").valid).toBe(false);
		expect(validateCustomBaseUrl("https://api.openai.com/v1#frag").valid).toBe(false);
		expect(validateCustomBaseUrl("https://api.openai.com/v1?").valid).toBe(false);
		expect(validateCustomBaseUrl("https://api.openai.com/v1#").valid).toBe(false);
	});
});

describe("Live Gateway & Native Host Bridge wiring (zero-fake-live invariant)", () => {
	it("auto-selects real live gateway bridge by default and fails closed when Gateway is unreachable", async () => {
		const fetchImpl = vi.fn(async () => {
			throw new Error("ECONNREFUSED");
		}) as unknown as typeof fetch;

		const bridge = createAutoDesktopHostBridge({ fetchImpl, eventSourceImpl: null });
		expect(bridge.kind).toBe("gateway");
		const fallback = await bridge.fetchCliModels!({ cliId: "cli-codex" });
		expect(fallback).toMatchObject({ ok: false, source: "curated", authState: "unknown" });
		expect(fallback.models.length).toBeGreaterThan(0);
		expect(fallback.defaultModel).toBe(fallback.models[0]?.id);
		await expect(bridge.getCapabilityConfig()).rejects.toMatchObject({
			name: "HostBridgeError",
			code: "unavailable",
		} satisfies Partial<HostBridgeError>);
		await expect(bridge.scanLocalTools()).rejects.toMatchObject({
			code: "unavailable",
		});
	});

	it("uses same-origin onboarding and import routes inside Tauri", async () => {
		const invoke = vi.fn(async () => ({
			nodeId: "desktop", secretsUploaded: 0, scanLatencyMs: 1,
			codingClis: [{ id: "cli-codex", alreadyImported: false }], localModels: [], warnings: [],
		}));
		(globalThis as Record<string, unknown>).__TAURI__ = { core: { invoke } };
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
			if (String(input) === "/api/onboarding/verify-provider") {
				return jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["local"], detail: "ok" });
			}
			return jsonRes({ ok: true, settings: {}, models: [], nodes: [] });
		});
		const bridge = createAutoDesktopHostBridge({ fetchImpl, eventSourceImpl: null });
		expect(bridge.kind).toBe("tauri");
		const req = { workspaceDir: "/workspace", mode: "custom_api", protocol: "openai",
			baseUrl: "http://127.0.0.1:11434/v1", model: "local" } as const;
		await bridge.getOnboardingStatus!();
		expect((await bridge.verifyConnectivity!(req)).ok).toBe(true);
		expect((await bridge.completeOnboarding!(req)).ok).toBe(true);
		await bridge.saveCapabilityConfig({ imports: { codingCliIds: ["cli-codex"], modelRuntimeIds: [] } });
		expect(invoke).not.toHaveBeenCalled();
		const imports = { codingCliIds: ["cli-codex"], modelRuntimeIds: [] };
		const scan = await bridge.scanLocalTools({ quick: true, initialSettings: { "desktop.imports": imports } });
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_scan_local_tools", { opts: { quick: true } });
		expect(scan.codingClis[0]?.alreadyImported).toBe(true);
		expect(scan.savedImports).toMatchObject(imports);
		expect(fetchImpl.mock.calls.map(([url]) => url)).toContain("/api/onboarding/status");
		expect(fetchImpl.mock.calls.filter(([url, init]) => url === "/api/settings" && init?.method === "PUT")).toHaveLength(2);
	});

	it("maps OAR runtimes (Claude Code, Codex, Antigravity, OpenCode, Ollama) from live /api/nodes and round-trips CLI imports", async () => {
		let savedSettings: Record<string, unknown> = {};
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/nodes")) {
				return jsonRes({
					ok: true,
					nodes: [
						{
							nodeId: "node-win-01",
							deviceLabel: "Windows 开发机",
							os: "win32",
							connected: true,
							runtimes: ["claude", "codex", "agy", "opencode", "ollama:qwen3:14b"],
						},
					],
				});
			}
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, models: [], settings: savedSettings });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = JSON.parse(String(init?.body)) as { settings?: Record<string, unknown> };
				savedSettings = { ...savedSettings, ...(body.settings ?? {}) };
				return jsonRes({ ok: true, models: [], settings: savedSettings });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const scan = await bridge.scanLocalTools();
		expect(scan.secretsUploaded).toBe(0);
		expect(scan.codingClis.map((c) => c.name)).toEqual(["Claude Code", "Codex", "Antigravity", "OpenCode"]);
		expect(scan.localModels[0]?.runtime).toBe("ollama");
		expect(scan.localModels[0]?.models[0]?.name).toBe("qwen3:14b");

		const imports = { codingCliIds: ["cli-codex"], primaryCodingCliId: "cli-codex", modelRuntimeIds: [] };
		await bridge.saveCapabilityConfig({ imports });
		expect(savedSettings["desktop.imports"]).toEqual(imports);
		expect((await bridge.scanLocalTools()).savedImports).toEqual(imports);
	});
});

describe("30-Second Zero-Config Cold-Start Onboarding Wizard", () => {
	it("completes 3-step Windows workspace + local OAR CLI/Ollama scan import + 2s verify and jumps to chat", async () => {
		const putPayloads: Record<string, unknown>[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/onboarding/cli-models")) {
				return jsonRes({ ok: true, cliId: JSON.parse(String(init?.body)).cliId, authState: "authenticated" });
			}
			if (url.endsWith("/api/nodes")) {
				return jsonRes({
					ok: true,
					nodes: [
						{
							nodeId: "node-win",
							deviceLabel: "Windows PC",
							os: "win32",
							connected: true,
							runtimes: ["claude", "codex", "agy", "opencode", "ollama:qwen3:8b"],
							capabilities: [],
						},
					],
				});
			}
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, models: [], settings: {} });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = JSON.parse(String(init?.body)) as { settings: Record<string, unknown> };
				putPayloads.push(body.settings);
				return jsonRes({ ok: true, models: [], settings: body.settings });
			}
			if (url.endsWith("/healthz")) {
				return jsonRes({ ok: true });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const onComplete = vi.fn();
		const user = userEvent.setup();
		renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} platform="windows" onComplete={onComplete} />);

		// Single-screen top workspace bar + auto-scanned local OAR CLI/Ollama radio cards
		const wsInput = screen.getByLabelText("工作目录");
		await user.clear(wsInput);
		await user.type(wsInput, "C:\\Users\\Alice\\leaf-project");
		expect(screen.getByText(/待验证/)).toBeInTheDocument();

		// Auto-triggered local tool scan exposes selectable primary engines as radio cards
		expect(await screen.findByRole("radio", { name: /Antigravity/ })).toBeInTheDocument();
		expect(screen.getByRole("radio", { name: /OpenCode/ })).toBeInTheDocument();
		expect(screen.getByRole("radio", { name: /Ollama/ })).toBeInTheDocument();

		// Verify & jump directly to chat
		await user.click(screen.getByRole("button", { name: /开始使用/ }));
		expect(onComplete).toHaveBeenCalledTimes(1);
		expect(onComplete.mock.calls[0]?.[0]).toMatchObject({
			workspaceDir: "C:\\Users\\Alice\\leaf-project",
			mode: "local_tools",
			jumpToChat: true,
			status: { rootRuntime: putPayloads[0]?.rootRuntime },
		});
		expect(putPayloads[0]).toMatchObject({
			workspaceDir: "C:\\Users\\Alice\\leaf-project",
			onboardingCompleted: true,
		});
	});

	it("supports OpenAI/Anthropic Base URL + API Key fallback, fails honestly on 401, and never persists API key to /api/settings", async () => {
		const secretKey = "sk-ant-" + "test-local-only-987654321";
		let failAuthOnce = true;
		const putBodies: string[] = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, models: [], settings: {} });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				putBodies.push(String(init?.body ?? ""));
				return jsonRes({ ok: true, models: ["claude-sonnet-5-6"], settings: { onboardingCompleted: true } });
			}
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				if (failAuthOnce) {
					failAuthOnce = false;
					return jsonRes(
						{
							ok: false,
							latencyMs: 12,
							gatewayOk: true,
							providerOk: false,
							endpointChecked: "https://proxy.example.test/v1/models",
							statusCode: 401,
							detail: "模型服务鉴权失败（HTTP 401），请检查 API Key 是否正确",
						},
						200,
					);
				}
				return jsonRes(
					{
						ok: true,
						latencyMs: 15,
						gatewayOk: true,
						providerOk: true,
						endpointChecked: "https://proxy.example.test/v1/models",
						statusCode: 200,
						models: ["claude-sonnet-5-6"],
						detail: "Gateway 与 Anthropic 兼容端点均已连通",
					},
					200,
				);
			}
			if (url.endsWith("/api/bootstrap")) {
				return jsonRes({ ok: true, seq: 42, epoch: "ep-live-test" });
			}
			return jsonRes({ ok: true, nodes: [] });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const onComplete = vi.fn();
		const user = userEvent.setup();
		renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} platform="macos" onComplete={onComplete} />);

		// Top workspace bar: macOS path
		const wsInput = screen.getByLabelText("工作目录");
		await user.clear(wsInput);
		await user.type(wsInput, "/Users/alice/dev");
		expect(screen.getByText(/待验证/)).toBeInTheDocument();

		// Custom Anthropic-compatible API
		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		await user.click(screen.getByRole("button", { name: "Anthropic 兼容协议" }));
		const urlInput = screen.getByLabelText(/接口地址/);
		await user.clear(urlInput);
		await user.type(urlInput, "https://proxy.example.test/v1");
		await user.type(screen.getByLabelText(/^API Key/), secretKey);
		await user.selectOptions(screen.getByLabelText("默认模型"), "claude-sonnet-5-6");

		// First verify returns 401 -> must fail honestly without completing
		await user.click(screen.getByRole("button", { name: /开始使用/ }));
		expect(await screen.findByText(/鉴权失败（HTTP 401）/)).toBeInTheDocument();
		expect(onComplete).not.toHaveBeenCalled();

		// Retry succeeds -> completes onboarding & never sends raw API key to /api/settings
		await user.click(screen.getByRole("button", { name: /开始使用/ }));
		expect(onComplete).toHaveBeenCalledTimes(1);
		expect(putBodies.length).toBe(1);
		expect(putBodies[0]).not.toContain(secretKey);
		expect(putBodies[0]).toContain("https://proxy.example.test/v1");
		expect(putBodies[0]).toContain("/Users/alice/dev");
	});

	it("[P0-1] proxies custom API verification through POST /api/onboarding/verify-provider and never makes direct cross-origin fetch", async () => {
		const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		let nextResponse: Response = jsonRes({ ok: true });
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			calls.push({
				url,
				method: init?.method ?? "GET",
				body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
			});
			return nextResponse;
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });

		// 404 route missing on older Gateway -> clean Chinese message
		nextResponse = jsonRes({ error: "not_found" }, 404);
		const missingRoute = await bridge.verifyConnectivity!({
			workspaceDir: "/Users/alice/dev",
			mode: "custom_api",
			protocol: "anthropic",
			baseUrl: "https://api.anthropic.com",
			apiKey: "sk-ant-" + "test-key",
		});
		expect(missingRoute.ok).toBe(false);
		expect(missingRoute.detail).toContain("/api/onboarding/verify-provider");
		expect(calls.at(-1)?.url).toBe("/api/onboarding/verify-provider");
		expect(calls.at(-1)?.method).toBe("POST");
		expect(calls.at(-1)?.body).toMatchObject({
			providerKind: "anthropic",
			baseUrl: "https://api.anthropic.com",
			apiKey: "sk-ant-" + "test-key",
			workspaceDir: "/Users/alice/dev",
		});

		// Upstream error reported by proxy -> fails closed and never leaks raw key
		nextResponse = jsonRes({
			ok: false,
			latencyMs: 22,
			gatewayOk: true,
			providerOk: false,
			endpointChecked: "https://api.anthropic.com/v1/models",
			statusCode: 401,
			detail: "鉴权失败（HTTP 401）key=sk-ant-" + "test-key",
		});
		const authFail = await bridge.verifyConnectivity!({
			workspaceDir: "/Users/alice/dev",
			mode: "custom_api",
			protocol: "anthropic",
			baseUrl: "https://api.anthropic.com",
			apiKey: "sk-ant-" + "test-key",
		});
		expect(authFail.ok).toBe(false);
		expect(authFail.detail).toContain("401");
		expect(authFail.detail).not.toContain("sk-ant-" + "test-key");

		// Healthy proxy verification succeeds
		nextResponse = jsonRes({
			ok: true,
			latencyMs: 18,
			gatewayOk: true,
			providerOk: true,
			endpointChecked: "http://127.0.0.1:11434/v1/models",
			statusCode: 200,
			models: ["qwen3:14b"],
			workspaceExists: true,
			detail: "Gateway 与本地 Ollama 端点均已连通",
		});
		const okRes = await bridge.verifyConnectivity!({
			workspaceDir: "/Users/alice/dev",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "http://127.0.0.1:11434/v1",
		});
		expect(okRes.ok).toBe(true);
		expect(calls.every((c) => c.url === "/api/onboarding/verify-provider")).toBe(true);
	});

	it("[D4-B2] renders pickWorkspaceDirectory errors cleanly on Step 1", async () => {
		const baseBridge = createGatewayHostBridge({
			fetchImpl: vi.fn(async () => jsonRes({ ok: true, settings: {}, models: [], nodes: [] })) as unknown as typeof fetch,
			eventSourceImpl: null,
		});
		const bridge = {
			...baseBridge,
			pickWorkspaceDirectory: vi.fn(async () => {
				throw new HostBridgeError("unavailable", "当前环境无法打开系统目录选择器，请直接输入路径");
			}),
		};
		const user = userEvent.setup();
		renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} platform="macos" />);
		await user.click(screen.getByRole("button", { name: "更换目录" }));
		expect(await screen.findByText(/当前环境无法打开系统目录选择器/)).toBeInTheDocument();
	});

	it("computeOnboardingStatus ignores static catalog models/file.rootModel on fresh installs and recognizes real credentials/CLI runtime/Ollama", async () => {
		// Brand-new DB where GET /api/settings returns static catalog models + fallback file.rootModel
		const fresh = computeOnboardingStatus(
			{
				ok: true,
				models: ["gpt-5.4", "claude-sonnet-4-5"],
				credentials: [],
				file: { rootModel: "gpt-5.4" },
				settings: {},
			},
			{ ok: true, nodes: [] },
		);
		expect(fresh.configured).toBe(false);
		expect(fresh.onboardingCompleted).toBe(false);
		expect(fresh.configuredRuntimeCount).toBe(0);
		expect(fresh.configuredModels).toEqual([]);

		// Real provider credential configured -> configured: true
		const withCred = computeOnboardingStatus(
			{
				ok: true,
				models: ["gpt-5.4"],
				credentials: [{ provider: "openai", configured: true, source: "provider-keys.json" }],
				settings: {},
			},
			{ ok: true, nodes: [] },
		);
		expect(withCred.configured).toBe(true);
		expect(withCred.configuredRuntimeCount).toBe(1);

		// Explicit CLI rootRuntime saved -> configured: true
		const withCli = computeOnboardingStatus(
			{
				ok: true,
				models: [],
				credentials: [],
				settings: { rootRuntime: "claude-cli", onboardingCompleted: true },
			},
			{ ok: true, nodes: [] },
		);
		expect(withCli.rootRuntime).toBe("claude-cli");
		expect(withCli.configured).toBe(true);
		expect(withCli.onboardingCompleted).toBe(true);
		expect(withCli.configuredRuntimeCount).toBe(1);

		// Loopback Ollama custom_api without apiKey still persists to /api/settings/provider-keys
		const calls: Array<{ url: string; method: string; body: string }> = [];
		const ollamaFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method, body: String(init?.body ?? "") });
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				return jsonRes({ ok: true, gatewayOk: true, providerOk: true, statusCode: 200, models: ["llama3.2", "qwen3:8b"], detail: "ok" });
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") return jsonRes({ ok: true });
			if (url.endsWith("/api/settings") && method === "PUT") {
				return jsonRes({
					ok: true,
					settings: { onboardingCompleted: true, providerBaseUrl: "http://127.0.0.1:11434/v1", "model.root": "qwen3:8b" },
					credentials: [{ provider: "custom", configured: true, source: "provider-keys.json" }],
				});
			}
			return jsonRes({ ok: true, nodes: [] });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl: ollamaFetch, eventSourceImpl: null });
		const done = await bridge.completeOnboarding!({
			workspaceDir: "/Users/ada/work",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "http://127.0.0.1:11434/v1",
			model: "qwen3:8b",
		});
		expect(done.status.configured).toBe(true);
		const credCall = calls.find((c) => c.url.endsWith("/api/settings/provider-keys"));
		expect(credCall).toBeDefined();
		expect(JSON.parse(credCall!.body)).toMatchObject({
			provider: "custom",
			baseUrl: "http://127.0.0.1:11434/v1",
			model: "qwen3:8b",
		});

		// Blocker 3: Official OpenAI custom_api with blank model defaults to gpt-6.2-sol
		calls.length = 0;
		await bridge.completeOnboarding!({
			workspaceDir: "/Users/ada/work",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "https://api.openai.com/v1",
			apiKey: "sk-proj-" + "blank-model-check-1234",
		});
		const openAiSettingsPut = calls.find((c) => c.url.endsWith("/api/settings") && c.method === "PUT");
		expect(JSON.parse(openAiSettingsPut!.body).settings["model.root"]).toBe("gpt-6.2-sol");
		const openAiCredPost = calls.find((c) => c.url.endsWith("/api/settings/provider-keys"));
		expect(JSON.parse(openAiCredPost!.body).model).toBe("gpt-6.2-sol");

		// Blocker 3 & P1-07/P1-08: rt-ollama (and legacy cli-ollama migrated to local model runtime) persists loopback endpoint, api runtime, & model
		for (const imports of [
			{ codingCliIds: [], modelRuntimeIds: ["rt-ollama"] },
			{ codingCliIds: ["cli-ollama"], modelRuntimeIds: [] },
		]) {
			calls.length = 0;
			await bridge.completeOnboarding!({
				workspaceDir: "/Users/ada/work",
				mode: "local_tools",
				imports,
				model: "llama3.2",
			});
			const oCred = calls.find((c) => c.url.endsWith("/api/settings/provider-keys"));
			expect(oCred).toBeDefined();
			expect(JSON.parse(oCred!.body)).toMatchObject({
				provider: "custom",
				baseUrl: "http://127.0.0.1:11434/v1",
				model: "llama3.2",
			});
			const oPut = calls.find((c) => c.url.endsWith("/api/settings") && c.method === "PUT");
			expect(JSON.parse(oPut!.body).settings).toMatchObject({
				rootRuntime: "api",
				projectRuntime: "api",
				activeProviderKind: "custom",
				providerKind: "ollama",
				providerBaseUrl: "http://127.0.0.1:11434/v1",
				"model.root": "llama3.2",
			});
		}
	});
});

describe("Onboarding stale verify/save race & dismiss cancellation", () => {
	function createDeferred<T>() {
		let resolve!: (value: T | PromiseLike<T>) => void;
		let reject!: (reason?: unknown) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	}

	function makeOllamaLocalToolsResponse() {
		return {
			ok: true,
			codingClis: [],
			localModels: [
				{
					id: "rt-ollama",
					runtime: "ollama",
					endpoint: "http://127.0.0.1:11434",
					reachable: true,
					models: [
						{ name: "qwen3:8b", sizeBytes: 5_000_000_000, quantization: "Q4_K_M", contextLength: 32768 },
						{ name: "qwen3:14b", sizeBytes: 9_000_000_000, quantization: "Q4_K_M", contextLength: 32768 },
					],
				},
			],
		};
	}

	async function flushAsync() {
		await act(async () => {
			for (let i = 0; i < 6; i += 1) {
				await Promise.resolve();
			}
		});
	}

	it("aborts slow Ollama 8b second-round verify-provider when user switches to 14b and submits, never letting stale 8b overwrite model.root after 14b closes the modal", async () => {
		const user = userEvent.setup();
		const slow8bSecondVerify = createDeferred<Response>();
		let slow8bSignal: AbortSignal | undefined;
		let verify8bCount = 0;
		const providerKeyPosts: Array<Record<string, unknown>> = [];
		const settingsPuts: Array<Record<string, unknown>> = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.includes("/api/onboarding/local-tools")) {
				return jsonRes(makeOllamaLocalToolsResponse());
			}
			if (url.endsWith("/api/nodes") && method === "GET") {
				return jsonRes({ ok: true, nodes: [] });
			}
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, settings: {} });
			}
			if (url.endsWith("/healthz") && method === "GET") {
				return jsonRes({ ok: true });
			}
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model === "qwen3:8b") {
					verify8bCount += 1;
					// 1st verify-provider is verifyConnectivity -> resolves fast so 8b enters completeOnboarding's liveCheck.
					if (verify8bCount === 1) {
						return jsonRes({
							ok: true,
							gatewayOk: true,
							providerOk: true,
							models: ["qwen3:8b", "qwen3:14b"],
							detail: "8b first verify ok",
						});
					}
					// 2nd verify-provider (inside completeOnboarding) hangs even after abort to simulate a late wire response.
					slow8bSignal = init?.signal ?? undefined;
					return await slow8bSecondVerify.promise;
				}
				return jsonRes({
					ok: true,
					gatewayOk: true,
					providerOk: true,
					models: ["qwen3:8b", "qwen3:14b"],
					detail: "14b fast ok",
				});
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				providerKeyPosts.push(body);
				return jsonRes({ ok: true, staged: true, stagingId: `stg-${String(body.model ?? "unknown")}` });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				settingsPuts.push(body.settings ?? {});
				return jsonRes({
					ok: true,
					settings: { onboardingCompleted: true, ...(body.settings ?? {}) },
					credentials: [{ provider: "custom", configured: true, source: "provider-keys.json" }],
				});
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const onComplete = vi.fn();
		const { container, unmount } = render(
			<ColdStartOnboardingWizard
				bridge={bridge}
				platform="linux"
				initialWorkspaceDir="/home/owner/LeafAgent"
				embeddedInDialog
				onDismiss={vi.fn()}
				onComplete={(ev) => {
					onComplete(ev);
					unmount();
				}}
			/>,
		);

		const modelSelect = await waitFor(() => {
			const sel = container.querySelector<HTMLSelectElement>('[data-model-select="local_model"]');
			expect(sel).not.toBeNull();
			return sel!;
		});

		// 1. Submit with qwen3:8b -> enters completeOnboarding's slow 2nd verify-provider
		await user.selectOptions(modelSelect, "qwen3:8b");
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(verify8bCount).toBe(2));
		expect(slow8bSignal).toBeDefined();
		expect(slow8bSignal?.aborted).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")?.textContent).toContain("正在验证");

		// 2. While 8b is still verifying/saving, switch model to qwen3:14b -> MUST immediately abort 8b's signal
		await user.selectOptions(modelSelect, "qwen3:14b");
		expect(slow8bSignal?.aborted).toBe(true);
		await waitFor(() =>
			expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")?.textContent).not.toContain("正在验证"),
		);

		// 3. Submit qwen3:14b -> completes fast and closes/unmounts modal
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
		expect(providerKeyPosts).toHaveLength(1);
		expect(providerKeyPosts[0]?.model).toBe("qwen3:14b");
		expect(settingsPuts).toHaveLength(1);
		expect(settingsPuts[0]?.["model.root"]).toBe("qwen3:14b");

		// 4. Stale 8b verify-provider resolves late after 14b already succeeded & modal unmounted
		slow8bSecondVerify.resolve(
			jsonRes({
				ok: true,
				gatewayOk: true,
				providerOk: true,
				models: ["qwen3:8b", "qwen3:14b"],
				detail: "late 8b ok",
			}),
		);
		await flushAsync();

		// 5. Stale 8b MUST NOT emit provider-keys or PUT /api/settings to overwrite 14b back to 8b!
		expect(providerKeyPosts).toHaveLength(1);
		expect(providerKeyPosts[0]?.model).toBe("qwen3:14b");
		expect(settingsPuts).toHaveLength(1);
		expect(settingsPuts[0]?.["model.root"]).toBe("qwen3:14b");
		expect(onComplete).toHaveBeenCalledTimes(1);
	});

	it("cancels in-flight verify-provider and provider-keys immediately when clicking 稍后再说 to unmount, never issuing provider-keys or PUT /api/settings", async () => {
		const user = userEvent.setup();

		// Phase A: Dismiss during completeOnboarding's liveCheck (/api/onboarding/verify-provider)
		{
			const slowVerify = createDeferred<Response>();
			let secondVerifySignal: AbortSignal | undefined;
			let verifyCount = 0;
			const providerKeyCalls: unknown[] = [];
			const settingsPutCalls: unknown[] = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				if (url.includes("/api/onboarding/local-tools")) return jsonRes(makeOllamaLocalToolsResponse());
				if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.endsWith("/api/settings") && method === "GET") return jsonRes({ ok: true, settings: {} });
				if (url.endsWith("/healthz")) return jsonRes({ ok: true });
				if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
					verifyCount += 1;
					if (verifyCount === 1) {
						return jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b", "qwen3:14b"], detail: "ok" });
					}
					secondVerifySignal = init?.signal ?? undefined;
					return await slowVerify.promise;
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
					providerKeyCalls.push(init?.body);
					return jsonRes({ ok: true, staged: true, stagingId: "stg-should-not-run" });
				}
				if (url.endsWith("/api/settings") && method === "PUT") {
					settingsPutCalls.push(init?.body);
					return jsonRes({ ok: true, settings: { onboardingCompleted: true } });
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
			const onComplete = vi.fn();
			const onDismiss = vi.fn();
			const { container, unmount } = render(
				<ColdStartOnboardingWizard
					bridge={bridge}
					platform="linux"
					initialWorkspaceDir="/home/owner/LeafAgent"
					embeddedInDialog
					onDismiss={() => {
						onDismiss();
						unmount();
					}}
					onComplete={onComplete}
				/>,
			);

			await waitFor(() => expect(container.querySelector('[data-model-select="local_model"]')).not.toBeNull());
			await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
			await waitFor(() => expect(verifyCount).toBe(2));
			expect(secondVerifySignal?.aborted).toBe(false);

			await user.click(container.querySelector<HTMLButtonElement>('[aria-label="稍后再配置"]')!);
			expect(onDismiss).toHaveBeenCalledTimes(1);
			expect(secondVerifySignal?.aborted).toBe(true);

			// Late response arrives after unmount -> must NOT call provider-keys or PUT /api/settings
			slowVerify.resolve(jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b"], detail: "late ok" }));
			await flushAsync();

			expect(providerKeyCalls).toHaveLength(0);
			expect(settingsPutCalls).toHaveLength(0);
			expect(onComplete).not.toHaveBeenCalled();
		}

		// Phase B: Dismiss while POST /api/settings/provider-keys is in flight -> must NEVER issue PUT /api/settings
		{
			const slowCredPost = createDeferred<Response>();
			let credSignal: AbortSignal | undefined;
			const settingsPutCalls: unknown[] = [];
			const bridgeEvents: string[] = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				if (url.includes("/api/onboarding/local-tools")) return jsonRes(makeOllamaLocalToolsResponse());
				if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.endsWith("/api/settings") && method === "GET") return jsonRes({ ok: true, settings: {} });
				if (url.endsWith("/healthz")) return jsonRes({ ok: true });
				if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
					return jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b", "qwen3:14b"], detail: "ok" });
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
					credSignal = init?.signal ?? undefined;
					return await slowCredPost.promise;
				}
				if (url.endsWith("/api/settings") && method === "PUT") {
					settingsPutCalls.push(init?.body);
					return jsonRes({ ok: true, settings: { onboardingCompleted: true } });
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
			const unsub = bridge.subscribe((ev) => bridgeEvents.push(ev.type));
			const onComplete = vi.fn();
			const { container, unmount } = render(
				<ColdStartOnboardingWizard
					bridge={bridge}
					platform="linux"
					initialWorkspaceDir="/home/owner/LeafAgent"
					embeddedInDialog
					onDismiss={() => unmount()}
					onComplete={onComplete}
				/>,
			);

			await waitFor(() => expect(container.querySelector('[data-model-select="local_model"]')).not.toBeNull());
			await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
			await waitFor(() => expect(credSignal).toBeDefined());
			expect(credSignal?.aborted).toBe(false);

			await user.click(container.querySelector<HTMLButtonElement>('[aria-label="稍后再配置"]')!);
			expect(credSignal?.aborted).toBe(true);

			// Late provider-keys response resolves after dismiss/unmount -> must NOT issue PUT /api/settings or emit config
			slowCredPost.resolve(jsonRes({ ok: true, staged: true, stagingId: "stg-late" }));
			await flushAsync();
			unsub();

			expect(settingsPutCalls).toHaveLength(0);
			expect(onComplete).not.toHaveBeenCalled();
			expect(bridgeEvents).not.toContain("config");
		}
	});

	it("supersedes an earlier in-flight bridge.completeOnboarding() by generation even without an external AbortSignal", async () => {
		const slow8bVerify = createDeferred<Response>();
		let slow8bSignal: AbortSignal | undefined;
		const providerKeyModels: string[] = [];
		const settingsPutModels: string[] = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model === "qwen3:8b") {
					slow8bSignal = init?.signal ?? undefined;
					return await slow8bVerify.promise;
				}
				return jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b", "qwen3:14b"], detail: "ok" });
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				providerKeyModels.push(String(body.model ?? ""));
				return jsonRes({ ok: true, staged: true, stagingId: `stg-${body.model}` });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				settingsPutModels.push(String(body.settings?.["model.root"] ?? ""));
				return jsonRes({
					ok: true,
					settings: { onboardingCompleted: true, ...(body.settings ?? {}) },
					credentials: [{ provider: "custom", configured: true, source: "provider-keys.json" }],
				});
			}
			return jsonRes({ ok: true, nodes: [] });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const imports = {
			codingCliIds: [],
			modelRuntimeIds: ["rt-ollama"],
		};

		const firstPromise = bridge.completeOnboarding!({
			workspaceDir: "/home/owner/LeafAgent",
			mode: "local_tools",
			imports,
			model: "qwen3:8b",
		});
		await waitFor(() => expect(slow8bSignal).toBeDefined());
		expect(slow8bSignal?.aborted).toBe(false);

		const secondResult = await bridge.completeOnboarding!({
			workspaceDir: "/home/owner/LeafAgent",
			mode: "local_tools",
			imports,
			model: "qwen3:14b",
		});
		expect(secondResult.ok).toBe(true);
		expect(slow8bSignal?.aborted).toBe(true);
		expect(providerKeyModels).toEqual(["qwen3:14b"]);
		expect(settingsPutModels).toEqual(["qwen3:14b"]);

		// Late 8b response resolves -> first call rejects as cancelled and never writes provider-keys or settings
		slow8bVerify.resolve(jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b", "qwen3:14b"], detail: "late 8b" }));
		await expect(firstPromise).rejects.toThrow(HostBridgeError);
		await expect(firstPromise).rejects.toThrow("请求已取消");
		expect(providerKeyModels).toEqual(["qwen3:14b"]);
		expect(settingsPutModels).toEqual(["qwen3:14b"]);
	});

	it("aborts slow first-round verifyConnectivity when switching Ollama model from 8b to 14b", async () => {
		const user = userEvent.setup();
		const slow8bFirstVerify = createDeferred<Response>();
		let slow8bSignal: AbortSignal | undefined;
		const providerKeyModels: string[] = [];
		const settingsPutModels: string[] = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.includes("/api/onboarding/local-tools")) return jsonRes(makeOllamaLocalToolsResponse());
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.endsWith("/api/settings") && method === "GET") return jsonRes({ ok: true, settings: {} });
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model === "qwen3:8b") {
					slow8bSignal = init?.signal ?? undefined;
					return await slow8bFirstVerify.promise;
				}
				return jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b", "qwen3:14b"], detail: "14b ok" });
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				providerKeyModels.push(String(body.model ?? ""));
				return jsonRes({ ok: true, staged: true, stagingId: `stg-${body.model}` });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				settingsPutModels.push(String(body.settings?.["model.root"] ?? ""));
				return jsonRes({
					ok: true,
					settings: { onboardingCompleted: true, ...(body.settings ?? {}) },
					credentials: [{ provider: "custom", configured: true, source: "provider-keys.json" }],
				});
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const onComplete = vi.fn();
		const { container, unmount } = render(
			<ColdStartOnboardingWizard
				bridge={bridge}
				platform="linux"
				initialWorkspaceDir="/home/owner/LeafAgent"
				embeddedInDialog
				onDismiss={vi.fn()}
				onComplete={(ev) => {
					onComplete(ev);
					unmount();
				}}
			/>,
		);

		const modelSelect = await waitFor(() => {
			const sel = container.querySelector<HTMLSelectElement>('[data-model-select="local_model"]');
			expect(sel).not.toBeNull();
			return sel!;
		});

		await user.selectOptions(modelSelect, "qwen3:8b");
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(slow8bSignal).toBeDefined());
		expect(slow8bSignal?.aborted).toBe(false);

		await user.selectOptions(modelSelect, "qwen3:14b");
		expect(slow8bSignal?.aborted).toBe(true);

		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
		expect(providerKeyModels).toEqual(["qwen3:14b"]);
		expect(settingsPutModels).toEqual(["qwen3:14b"]);

		slow8bFirstVerify.resolve(jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b", "qwen3:14b"], detail: "late 8b" }));
		await flushAsync();

		expect(providerKeyModels).toEqual(["qwen3:14b"]);
		expect(settingsPutModels).toEqual(["qwen3:14b"]);
		expect(onComplete).toHaveBeenCalledTimes(1);
	});
});

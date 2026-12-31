// @vitest-environment jsdom
import "./setup.ts";
import { renderAdvanced } from "./helpers/render-advanced.ts";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { LocalToolsImportWizard } from "@/features/settings/onboarding/LocalToolsImportWizard.tsx";
import {
	HostBridgeError,
	type CliModelsProbeResult,
	type CliOnboardingActionJob,
	type LeafDesktopHostBridge,
	type NodeScanSnapshot,
	type OnboardingCompleteRequest,
} from "@/data/desktop/contracts.ts";
import { startCliActionOnGateway, submitCliActionInputOnGateway } from "@/data/desktop/gateway-onboarding-client.ts";
import { formatDisplayVersion } from "@/core/desktop-format.ts";
import type { ExtendedOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import {
	SLOW_CLI_PROBE_TIMEOUT_MS,
	buildOnboardingSettingsPatch,
	getDefaultCliProbeTimeoutMs,
	getSlowCliProbePhaseHint,
} from "@/data/desktop/gateway-onboarding-client.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import { makeScanSnapshot } from "./helpers/fixtures.ts";
import { jsonRes } from "./helpers/http.ts";


function makeUnauthAgySnapshot(): NodeScanSnapshot {
	return makeScanSnapshot({
		nodeId: "node-test-cli",
		codingClis: [
			{
				id: "cli-antigravity",
				name: "Antigravity CLI",
				binaryPath: "/usr/local/bin/agy",
				version: "1.5.32",
				readiness: "needs_sign_in",
				credential: null,
				alreadyImported: false,
			},
		],
	});
}

describe("Real-Mac Bug 2: explicit primary CLI runtime selection in Quick Setup", () => {
	it("buildOnboardingSettingsPatch honors explicit primaryCodingCliId over hardcoded claude > codex > agy", () => {
		const patch = buildOnboardingSettingsPatch({
			workspaceDir: "/Users/alice/workspace",
			mode: "local_tools",
			model: "gemini-3-pro",
			imports: {
				codingCliIds: ["cli-claude-code", "cli-codex", "cli-antigravity"],
				primaryCodingCliId: "cli-antigravity",
				modelRuntimeIds: [],
			},
		});
		expect(patch.providerKind).toBe("local_cli");
		expect(patch.rootRuntime).toBe("agy-cli");
		expect(patch.projectRuntime).toBe("agy-cli");
		expect(patch["model.root"]).toBe("gemini-3-pro");

		// Legacy omitted primaryCodingCliId stays backwards compatible
		const legacyPatch = buildOnboardingSettingsPatch({
			workspaceDir: "/Users/alice/workspace",
			mode: "local_tools",
			imports: {
				codingCliIds: ["cli-claude-code", "cli-antigravity"],
				modelRuntimeIds: [],
			},
		});
		expect(legacyPatch.rootRuntime).toBe("claude-cli");
		expect(legacyPatch.projectRuntime).toBe("claude-cli");
	});

	it("lets the user pick Antigravity CLI as primary runtime in ColdStartOnboardingWizard and submits primaryCodingCliId", async () => {
		const user = userEvent.setup();
		const completedRequests: OnboardingCompleteRequest[] = [];
		const baseBridge = createMockHostBridge({ latencyMs: 0 });
		const snapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-mac-01",
			nodeName: "MacBook Pro",
			scannedAt: "2026-12-18T00:00:00.000Z",
			scanLatencyMs: 85,
			codingClis: [
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "/Users/alice/.nvm/versions/node/v24.21.0/bin/claude",
					version: null,
					readiness: "ready",
					credential: { kind: "file", locator: "~/.claude/.credentials.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/opt/homebrew/bin/agy",
					version: null,
					readiness: "ready",
					credential: { kind: "file", locator: "~/.gemini/antigravity-cli/antigravity-oauth-token", uploaded: false },
					alreadyImported: false,
				},
			],
		});

		const bridge: LeafDesktopHostBridge = {
			...baseBridge,
			scanLocalTools: vi.fn(async () => snapshot),
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 12,
				gatewayOk: true,
				endpointChecked: "http://127.0.0.1:3140/healthz",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req: OnboardingCompleteRequest) => {
				completedRequests.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 2,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "local_cli" as const,
						providerBaseUrl: null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/alice/workspace" />,
		);

		// Wait for auto-scan to render primary CLI radio cards
		await screen.findByText("Antigravity（反重力）");

		// Default primary is first ready CLI (Claude Code). Picking a Claude model and then switching
		// primary to Antigravity CLI must clear the stale model selection so it cannot leak into agy/codex.
		const claudePrimaryBtn = container.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-claude-code"]')!;
		const agyPrimaryBtn = container.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-antigravity"]')!;
		const claudeModelSelect = container.querySelector<HTMLSelectElement>('[data-model-select="cli"]')!;
		expect(claudePrimaryBtn.getAttribute("aria-checked")).toBe("true");
		expect(agyPrimaryBtn.getAttribute("aria-checked")).toBe("false");

		await user.selectOptions(claudeModelSelect, "opus");
		expect(claudeModelSelect.value).toBe("opus");

		await user.click(agyPrimaryBtn);
		expect(agyPrimaryBtn.getAttribute("aria-checked")).toBe("true");
		expect(claudePrimaryBtn.getAttribute("aria-checked")).toBe("false");
		const agyModelSelect = container.querySelector<HTMLSelectElement>('[data-model-select="cli"]')!;
		expect(agyModelSelect.value).toBe("");
		expect(container.querySelector("[data-primary-cli-summary]")?.textContent).toContain("Antigravity（反重力）");

		// Verify & launch directly on single screen: model must be omitted (not stale opus)
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(completedRequests).toHaveLength(1);
		expect(completedRequests[0]?.imports?.primaryCodingCliId).toBe("cli-antigravity");
		expect(completedRequests[0]?.model).toBeUndefined();
		expect(completedRequests[0]?.imports?.codingCliIds).toContain("cli-claude-code");
		expect(completedRequests[0]?.imports?.codingCliIds).toContain("cli-antigravity");
	});

	it("[Owner Addendum] filters out cli-gemini/cli-opencli, unlocks needs_sign_in primary CLIs (macOS Keychain agy), and de-clutters Step 2", async () => {
		const user = userEvent.setup();
		const completedRequests: OnboardingCompleteRequest[] = [];
		const baseBridge = createMockHostBridge({ latencyMs: 0 });
		const longCodexPath = "/Users/example-user/.nvm/versions/node/v24.21.0/lib/node_modules/@openai/codex/bin/codex.js";
		const snapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-mac-02",
			nodeName: "MacBook Pro",
			scannedAt: "2026-12-18T05:40:00.000Z",
			scanLatencyMs: 42,
			codingClis: [
				{
					id: "cli-codex",
					name: "Codex CLI",
					binaryPath: longCodexPath,
					version: "0.98.0",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.codex/auth.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/Users/example-user/.local/bin/agy",
					version: "1.0.0",
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
				{
					id: "cli-devin",
					name: "Devin CLI",
					binaryPath: "/opt/homebrew/bin/devin",
					version: "1.2.0",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.devin/auth.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-gemini",
					name: "Gemini CLI",
					binaryPath: "/opt/homebrew/bin/gemini",
					version: "1.12.0",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.gemini/oauth.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-opencli",
					name: "OpenCLI",
					binaryPath: "/opt/homebrew/bin/opencli",
					version: "0.5.0",
					readiness: "ready",
					credential: null,
					alreadyImported: false,
				},
			],
		});

		let signedIn = false;
		const bridge: LeafDesktopHostBridge = {
			...baseBridge,
			scanLocalTools: vi.fn(async () => snapshot),
			fetchCliModels: async ({ cliId }) => ({
				ok: true, cliId, source: "curated", defaultModel: null, models: [], cached: false, latencyMs: 10,
				authState: signedIn || cliId === "cli-codex" ? "authenticated" : "unknown",
				subscriptionType: cliId === "cli-codex" ? "plus" : "Google AI Pro",
				accountUsage: { rateLimited: false, windows: [{ label: "5h", usedRatio: 0 }] },
				note: signedIn ? undefined : "实时模型探测失败",
			}),
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 10,
				gatewayOk: true,
				endpointChecked: "http://127.0.0.1:3140/healthz",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req: OnboardingCompleteRequest) => {
				completedRequests.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 3,
						configuredModels: [],
						providerKind: "local_cli" as const,
						providerBaseUrl: null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = renderAdvanced(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		// Auto-scan triggers immediately
		expect(await screen.findByText("Antigravity（反重力）")).toBeInTheDocument();

		// Gemini CLI and OpenCLI are filtered out. Only ready tools take part in arrow navigation.
		expect(container.querySelector('[data-cli-row="cli-gemini"]')).toBeNull();
		expect(container.querySelector('[data-cli-row="cli-opencli"]')).toBeNull();
		expect(screen.queryByText("Gemini CLI")).not.toBeInTheDocument();
		expect(screen.queryByText("OpenCLI")).not.toBeInTheDocument();
		expect(container.querySelectorAll("[data-cli-row]")).toHaveLength(3);
		expect(container.querySelectorAll("[data-primary-cli-btn]")).toHaveLength(3);
		const codex = screen.getByRole("radio", { name: /Codex/ });
		const devin = screen.getByRole("radio", { name: /Devin/ });
		codex.focus();
		await user.keyboard("{ArrowUp}");
		expect(devin).toHaveFocus();
		expect(devin).toBeChecked();
		await user.keyboard("{ArrowDown}");
		expect(codex).toHaveFocus();
		expect(codex).toBeChecked();
		expect(container.querySelector("[data-cli-login-hint]")).toBeNull();

		// 2. De-cluttered layout: no robotic latency/upload text, long binary path moved into ⓘ tooltip (not main row text)
		expect(container.textContent).not.toContain("上传凭证");
		expect(container.textContent).not.toContain("用时");
		expect(container.textContent).not.toContain(longCodexPath);
		const codexTip = container.querySelector('[data-engine-tooltip="cli-codex"]');
		expect(codexTip?.getAttribute("title")).toContain("codex.js");

		// Antigravity can be made primary only after signing in.
		const agyRow = container.querySelector<HTMLElement>('[data-cli-row="cli-antigravity"]')!;
		const agyLogin = screen.getByRole("button", { name: /Antigravity.*登录设置/, expanded: false });
		expect(agyLogin).toBeEnabled();
		expect(agyLogin.tabIndex).toBe(0);
		expect(agyRow.textContent).toContain("待确认");

		// Opening login for an unconfirmed tool keeps the connected CLI as default.
		await user.click(agyLogin);
		expect(agyLogin).toHaveAttribute("aria-expanded", "true");
		expect(agyLogin).not.toHaveAttribute("aria-checked");
		expect(agyRow.querySelector("input[type=checkbox]")).not.toBeChecked();
		expect(container.querySelector("[data-primary-cli-btn=cli-codex]")).toBeChecked();

		const launch = container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!;
		expect(launch).toBeEnabled();
		expect(agyRow.textContent).not.toContain("尚未登录");
		expect(agyRow.textContent).not.toContain("实时模型探测失败");
		expect(agyRow.textContent).not.toContain("一键登录");
		expect(agyRow.querySelector("[data-cli-login-hint] code")?.textContent).toContain("agy");
		expect(container.querySelector(".ldk-onboard-scroll")).not.toContainElement(launch);
		signedIn = true;
		await user.click(agyRow.querySelector<HTMLButtonElement>("[data-model-refresh]")!);
		await waitFor(() => expect(agyRow.querySelector("input[type=checkbox]")).toBeChecked());
		const agyPrimaryBtn = screen.getByRole("radio", { name: /Antigravity/ });
		await user.click(agyPrimaryBtn);
		expect(agyPrimaryBtn).toBeChecked();
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(completedRequests).toHaveLength(1);
		expect(completedRequests[0]?.imports?.primaryCodingCliId).toBe("cli-antigravity");
		expect(completedRequests[0]?.imports?.codingCliIds).toContain("cli-antigravity");
		expect(completedRequests[0]?.imports?.codingCliIds).not.toContain("cli-gemini");
		expect(completedRequests[0]?.imports?.codingCliIds).not.toContain("cli-opencli");
	});

	it("surfaces pure Antigravity IDE installs honestly as unsupported (disabled, no primary button, renders all warnings)", async () => {
		const baseBridge = createMockHostBridge({ latencyMs: 0 });
		const mcpWarning = "部分 MCP 配置格式异常，已跳过无效项";
		const ideWarning =
			"仅检测到 Antigravity IDE，未在 PATH 中找到独立的 agy CLI。Leaf 无法直接复用 IDE 登录态，请安装并登录 agy CLI 后再勾选使用。";
		const customScan: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-win-ide-only",
			nodeName: "Windows PC",
			platform: "windows",
			scannedAt: "2026-12-18T12:00:00.000Z",
			scanLatencyMs: 25,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity IDE",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
					note: ideWarning,
				},
			],
			warnings: [mcpWarning, ideWarning],
		});

		const bridge: LeafDesktopHostBridge = {
			...baseBridge,
			scanLocalTools: async () => customScan,
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="windows" initialWorkspaceDir="C:\\Users\\Ada\\LeafAgent" />,
		);

		// Unsupported Antigravity IDE is kept out of the main radio list and surfaced honestly in warnings + collapsible hint
		expect(await screen.findByText(/暂未检测到可用对话引擎/)).toBeInTheDocument();
		expect(container.querySelector('[data-primary-cli-btn="cli-antigravity"]')).toBeNull();
		expect(container.querySelector('[data-cli-row="cli-antigravity"]')).toBeNull();
		// Both MCP warning AND pure Antigravity IDE warning are displayed together
		expect(container.textContent).toContain(mcpWarning);
		expect(container.textContent).toContain(ideWarning);
		expect(screen.getByRole("button", { name: /开始使用/ })).toBeDisabled();
	});

	it("skips unsupported tools and lets Tab reach each login disclosure independently", async () => {
		const user = userEvent.setup();
		const completedRequests: OnboardingCompleteRequest[] = [];
		const baseBridge = createMockHostBridge({ latencyMs: 0 });

		// Case A: Mixed install — Claude Code (ready) + Antigravity IDE (unsupported)
		const mixedScan: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-win-mixed",
			nodeName: "Windows PC",
			platform: "windows",
			scannedAt: "2026-12-18T12:15:00.000Z",
			scanLatencyMs: 20,
			codingClis: [
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\claude\\claude.exe",
					version: null,
					readiness: "ready",
					credential: { kind: "file", locator: "%USERPROFILE%\\.claude\\.credentials.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-antigravity",
					name: "Antigravity IDE",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
					note: "仅检测到 Antigravity IDE，未找到独立的 agy CLI。",
				},
			],
		});

		const bridgeA: LeafDesktopHostBridge = {
			...baseBridge,
			scanLocalTools: async () => mixedScan,
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 5,
				gatewayOk: true,
				endpointChecked: "http://127.0.0.1:17820/healthz",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req: OnboardingCompleteRequest) => {
				completedRequests.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: [],
						providerKind: "local_cli" as const,
						providerBaseUrl: null,
						onboardingCompleted: true,
						platform: "windows" as const,
					},
				};
			}),
		};

		const first = renderAdvanced(
			<ColdStartOnboardingWizard bridge={bridgeA} platform="windows" initialWorkspaceDir="C:\\Users\\Ada\\LeafAgent" />,
		);

		expect(await screen.findByText("Claude Code")).toBeInTheDocument();

		const claudeRadio = first.container.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-claude-code"]')!;
		expect(claudeRadio.getAttribute("aria-checked")).toBe("true");
		expect(claudeRadio.tabIndex).toBe(0);

		// Press every arrow key while focused on Claude Code radio -> must NEVER jump to unsupported Antigravity IDE
		claudeRadio.focus();
		await user.keyboard("{ArrowDown}{ArrowRight}{ArrowUp}{ArrowLeft}");
		expect(claudeRadio.getAttribute("aria-checked")).toBe("true");
		expect(first.container.querySelector('[data-cli-row="cli-claude-code"]')?.getAttribute("data-selected")).toBe("true");
		expect(first.container.querySelector("[data-primary-cli-summary]")?.textContent).not.toContain("Antigravity");

		await user.click(first.container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(completedRequests).toHaveLength(1);
		expect(completedRequests[0]?.imports?.primaryCodingCliId).toBe("cli-claude-code");
		expect(completedRequests[0]?.imports?.codingCliIds).toEqual(["cli-claude-code"]);
		first.unmount();

		// An unsupported IDE followed by two signed-out CLIs has no radio group.
		const leadingUnsupportedScan: NodeScanSnapshot = {
			...mixedScan,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity IDE",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
				},
				{
					id: "cli-codex",
					name: "Codex CLI",
					binaryPath: "C:\\Users\\Ada\\AppData\\Roaming\\npm\\codex.cmd",
					version: null,
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
				{
					id: "cli-opencode",
					name: "OpenCode",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WinGet\\Links\\opencode.exe",
					version: null,
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
			],
		};

		const second = render(
			<ColdStartOnboardingWizard
				bridge={{ ...baseBridge, scanLocalTools: async () => leadingUnsupportedScan }}
				platform="windows"
				initialWorkspaceDir="C:\\Users\\Ada\\LeafAgent"
			/>,
		);
		expect(await screen.findByText("Codex")).toBeInTheDocument();

		const codex = screen.getByRole("button", { name: "Codex 登录设置", expanded: false });
		const opencode = screen.getByRole("button", { name: "OpenCode 登录设置", expanded: false });
		expect(screen.queryByRole("radio")).toBeNull();
		codex.focus();
		await user.keyboard("{ArrowDown}");
		expect(codex).toHaveFocus();
		expect(second.container.querySelector("[data-cli-login-hint]")).toBeNull();
		await user.tab();
		expect(opencode).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(opencode).toHaveAttribute("aria-expanded", "true");
		expect(second.container.querySelector('[data-cli-row="cli-opencode"] [data-cli-login-hint]')).not.toBeNull();
		await user.tab({ shift: true });
		expect(codex).toHaveFocus();
		await user.keyboard(" ");
		expect(opencode).toHaveAttribute("aria-expanded", "false");
		expect(codex).toHaveAttribute("aria-expanded", "true");
		expect(second.container.querySelector('[data-cli-row="cli-codex"] [data-cli-login-hint]')).not.toBeNull();
		expect(second.container.querySelector("[data-onboarding-verify]")).toBeDisabled();
		second.unmount();
	});
});

it("scrolls the onboarding card to a repeated save failure", async () => {
	const user = userEvent.setup();
	const scrollIntoView = vi.fn();
	Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
		configurable: true,
		value: scrollIntoView,
	});
	const base = createMockHostBridge({ latencyMs: 0 });
	const bridge: LeafDesktopHostBridge = {
		...base,
		completeOnboarding: vi.fn(async () => {
			throw new Error("HTTP 500 暂时不能保存");
		}),
	};
	const { container } = renderAdvanced(
		<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/alice/workspace" />,
	);

	await screen.findByText("Claude Code");
	await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
	await waitFor(() => expect(container.querySelector("[data-onboarding-submit-error]")).not.toBeNull());
	await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));

	await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
	await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));
});

it("scrolls the onboarding card when connectivity verification fails", async () => {
	const user = userEvent.setup();
	const scrollIntoView = vi.fn();
	Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
		configurable: true,
		value: scrollIntoView,
	});
	const base = createMockHostBridge({ latencyMs: 0 });
	const bridge: LeafDesktopHostBridge = {
		...base,
		verifyConnectivity: vi.fn(async () => ({
			ok: false,
			latencyMs: 1,
			gatewayOk: true,
			providerOk: false,
			endpointChecked: "http://127.0.0.1:3140/healthz",
			detail: "暂时不能验证",
		})),
	};
	const { container } = renderAdvanced(
		<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/alice/workspace" />,
	);

	await screen.findByText("Claude Code");
	await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
	await waitFor(() => expect(container.querySelector("[data-onboarding-verify-error]")).not.toBeNull());
	await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
});

it("preserves excluded CLIs on rescan", async () => {
	const user = userEvent.setup();
	const base = createMockHostBridge({ latencyMs: 0 });
	const bridge = {
		...base,
		scanLocalTools: vi.fn(base.scanLocalTools),
		completeOnboarding: vi.fn(base.completeOnboarding),
	};
	const { container } = renderAdvanced(
		<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/alice/workspace" />,
	);
	const delegate = await screen.findByRole("checkbox", { name: /接入 Codex/ });
	expect(delegate).toBeChecked();
	await user.click(delegate);
	await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-scan]")!);
	expect(bridge.scanLocalTools).toHaveBeenCalledTimes(2);
	expect(await screen.findByRole("checkbox", { name: /接入 Codex/ })).not.toBeChecked();
	await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
	expect(bridge.completeOnboarding.mock.calls[0]?.[0].imports).toMatchObject({
		codingCliIds: ["cli-claude-code"],
	});
});

describe("Antigravity IDE-only explicit main card, 0-model local runtime denoising & 3-step intuition", () => {
	it("uses the window receiver for native Claude and Antigravity probes without a bridge catalog method", async () => {
		const snapshot = makeScanSnapshot({
			codingClis: ["cli-claude-code", "cli-antigravity"].map((id) => ({
				id, name: id, binaryPath: "/Users/mac/.local/bin/" + id, version: null,
				credential: null, alreadyImported: false, readiness: "needs_sign_in" as const,
			})),
		});
		const bridge: LeafDesktopHostBridge = {
			...createMockHostBridge({ latencyMs: 0 }), kind: "tauri",
			scanLocalTools: async () => snapshot, fetchCliModels: undefined,
		};
		vi.stubGlobal("fetch", async function (this: unknown, _url: string, init: RequestInit) {
			if (this !== globalThis) throw new TypeError("Illegal invocation");
			const { cliId } = JSON.parse(String(init.body));
			return Response.json({ ok: true, cliId, models: [], source: "live", authState: "authenticated" });
		});
		try {
			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/mac/Leaf" />,
			);
			fireEvent.click(await screen.findByRole("button", { name: /重新扫描/ }));
			for (const { id } of snapshot.codingClis) {
				await waitFor(() => expect(container.querySelector(`[data-cli-row="${id}"]`)?.textContent).toContain("就绪"));
			}
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("shows Antigravity IDE-only card explicitly in the main engine area with 需装 CLI badge, copyable guide, and working in-place rescan", async () => {
		const user = userEvent.setup();
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});

		const ideOnlySnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-mac-agy-ide",
			nodeName: "MacBook Pro",
			scannedAt: "2026-12-18T16:40:00.000Z",
			scanLatencyMs: 32,
			codingClis: [
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "/opt/homebrew/bin/claude",
					version: "2.1.320",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.claude/.credentials.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-antigravity",
					name: "Antigravity IDE",
					binaryPath: "/Applications/Antigravity.app",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "/Applications/Antigravity.app",
					note: "仅检测到 Antigravity IDE，未在 PATH 中找到独立的 agy CLI。",
				},
			],
		});

		const upgradedSnapshot: NodeScanSnapshot = {
			...ideOnlySnapshot,
			codingClis: [
				ideOnlySnapshot.codingClis[0]!,
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/opt/homebrew/bin/agy",
					version: "1.5.25",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.gemini/antigravity-cli/antigravity-oauth-token", uploaded: false },
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "/Applications/Antigravity.app",
				},
			],
		};

		let scanCalls = 0;
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => {
				scanCalls += 1;
				return scanCalls === 1 ? ideOnlySnapshot : upgradedSnapshot;
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		// Antigravity IDE-only card is immediately visible in the main engine area (NOT hidden inside collapsed extras!)
		const ideCard = await waitFor(() => {
			const el = container.querySelector<HTMLElement>('[data-ide-only-card="cli-antigravity"]');
			expect(el).not.toBeNull();
			return el!;
		});
		expect(container.querySelector("[data-extras-disclosure]")).toBeNull();
		expect(ideCard.textContent).toContain("Antigravity");
		expect(ideCard.textContent).toContain("需装 CLI");
		expect(ideCard.textContent).toContain("仅检测到 Antigravity 桌面端，缺少独立的 agy 命令行工具。请安装并登录 agy CLI，或直接选用其他已就绪的 CLI。");
		expect(ideCard.textContent).toContain("curl -fsSL https://antigravity.google/cli/install.sh | bash");
		expect(ideCard.textContent).toContain("agy acp --login");
		expect(ideCard.textContent).not.toContain("agy login");

		// Clicking copy button copies install/login guide and displays feedback
		const copyBtn = ideCard.querySelector<HTMLButtonElement>('[data-copy-cli-guide="cli-antigravity"]')!;
		await user.click(copyBtn);
		expect(writeText).toHaveBeenCalledTimes(1);
		expect(writeText.mock.calls[0]?.[0]).toContain("curl -fsSL https://antigravity.google/cli/install.sh | bash");
		expect(writeText.mock.calls[0]?.[0]).toContain("agy acp --login");
		expect(writeText.mock.calls[0]?.[0]).not.toContain("agy login");
		expect(copyBtn.textContent).toContain("已复制");

		// Clicking in-place rescan re-runs scanLocalTools and promotes Antigravity to a selectable radio card once CLI is installed
		const rescanBtn = ideCard.querySelector<HTMLButtonElement>('[data-ide-rescan="cli-antigravity"]')!;
		await user.click(rescanBtn);
		expect(await screen.findByText("Antigravity（反重力）")).toBeInTheDocument();
		expect(container.querySelector('[data-ide-only-card="cli-antigravity"]')).toBeNull();
		expect(container.querySelector('[data-primary-cli-btn="cli-antigravity"]')).not.toBeNull();
	});

	it("collapses empty local models and preserves clean 3-step top-to-bottom order", async () => {
		const user = userEvent.setup();
		const noisySnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-mac-noisy",
			nodeName: "MacBook Pro",
			scannedAt: "2026-12-18T16:45:00.000Z",
			scanLatencyMs: 28,
			codingClis: [
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "/opt/homebrew/bin/claude",
					version: "2.1.320",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.claude/.credentials.json", uploaded: false },
					alreadyImported: false,
				},
			],
			localModels: [
				{
					id: "rt-ollama",
					runtime: "ollama",
					endpoint: "http://127.0.0.1:11434",
					reachable: true,
					models: [],
				},
				{
					id: "rt-lmstudio",
					runtime: "lm_studio",
					endpoint: "http://127.0.0.1:1234",
					reachable: true,
					models: [],
				},
			],
		});

		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => noisySnapshot),
		};

		const { container } = renderAdvanced(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		expect(await screen.findByText("Claude Code")).toBeInTheDocument();

		// 1. 0-model Ollama & LM Studio MUST NOT appear as primary engine cards
		expect(container.querySelector('[data-local-model-row="rt-ollama"]')).toBeNull();
		expect(container.querySelector('[data-local-model-row="rt-lmstudio"]')).toBeNull();
		expect(container.querySelectorAll('[role="radio"]')).toHaveLength(1);

		// 2. First screen (default collapsed) collapses local services without chat models
		expect(container.querySelector("[data-extras-body]")).toBeNull();
		const extrasToggle = container.querySelector<HTMLButtonElement>("[data-extras-toggle]")!;
		expect(extrasToggle).toHaveAttribute("aria-expanded", "false");
		expect(extrasToggle.textContent).toContain("未就绪的本地模型服务");
		expect(container.textContent).not.toContain("0 个可用模型");

		// 3. Expanding 未就绪的本地模型服务 reveals only local model services
		await user.click(extrasToggle);
		expect(extrasToggle).toHaveAttribute("aria-expanded", "true");
		const extrasBody = container.querySelector<HTMLElement>("[data-extras-body]")!;
		expect(extrasBody.textContent).toContain("Ollama");
		expect(extrasBody.textContent).toContain("LM Studio");
		expect(extrasBody.textContent).toContain("无模型");

		// 4. Top-to-bottom DOM order keeps the optional channel step before the start action.
		const steps = [...container.querySelectorAll<HTMLElement>("[data-onboarding-step]")];
		expect(steps.map((s) => s.getAttribute("data-onboarding-step"))).toEqual(["1", "2", "4", "3"]);
		expect(steps[0]?.textContent).toContain("选择连接方式");
		expect(steps[1]?.textContent).toContain("确认默认工作目录");
		expect(steps[2]?.textContent).toContain("连接飞书或钉钉（可选，支持手机远程发任务）");
		expect(steps[3]?.textContent).toContain("开始使用");
	});

	it("gives clear guidance with rescan & custom API switch when zero engines are detected", async () => {
		const user = userEvent.setup();
		const emptySnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-empty",
			nodeName: "Fresh Mac",
			scannedAt: "2026-12-18T16:50:00.000Z",
			scanLatencyMs: 18,
			localModels: [
				{ id: "rt-ollama", runtime: "ollama", endpoint: "http://127.0.0.1:11434", reachable: true, models: [] },
			],
		});

		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => emptySnapshot),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		expect(await screen.findByText("暂未检测到可用对话引擎")).toBeInTheDocument();
		expect(container.textContent).toContain("自定义 API 接口");
		expect(container.querySelector('[data-local-model-row="rt-ollama"]')).toBeNull();
		expect(screen.getByRole("button", { name: /开始使用/ })).toBeDisabled();

		await user.click(screen.getByRole("button", { name: "改用自定义 API" }));
		expect(container.querySelector('[data-mode-tab="custom_api"]')?.getAttribute("aria-selected")).toBe("true");
		expect(container.querySelector("[data-baseurl-input]")).not.toBeNull();
	});

	it("A-P0-1: displays Windows PowerShell install.ps1 + agy acp --login guide on Windows hosts", async () => {
		const user = userEvent.setup();
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});

		const winIdeSnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-win-agy-ide",
			nodeName: "Windows PC",
			platform: "windows",
			scannedAt: "2026-12-19T03:00:00.000Z",
			scanLatencyMs: 25,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity IDE",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
				},
			],
		});

		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => winIdeSnapshot),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="windows" initialWorkspaceDir="C:\\Users\\Ada\\LeafAgent" />,
		);

		const ideCard = await waitFor(() => {
			const el = container.querySelector<HTMLElement>('[data-ide-only-card="cli-antigravity"]');
			expect(el).not.toBeNull();
			return el!;
		});
		expect(ideCard.textContent).toContain("irm https://antigravity.google/cli/install.ps1 | iex");
		expect(ideCard.textContent).toContain("agy acp --login");
		expect(ideCard.textContent).not.toContain("install.sh");
		expect(ideCard.textContent).not.toContain("agy login");

		await user.click(ideCard.querySelector<HTMLButtonElement>('[data-copy-cli-guide="cli-antigravity"]')!);
		expect(writeText.mock.calls[0]?.[0]).toContain("irm https://antigravity.google/cli/install.ps1 | iex");
		expect(writeText.mock.calls[0]?.[0]).toContain("agy acp --login");
	});

	it("defers signed-out CLI probes until rescan, then distinguishes authenticated and unsupported CLIs", async () => {
		const multiCliSnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-mac-parallel-probe",
			nodeName: "MacBook Pro",
			scannedAt: "2026-12-19T03:05:00.000Z",
			scanLatencyMs: 22,
			codingClis: [
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "/opt/homebrew/bin/claude",
					version: "2.1.320",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.claude/.credentials.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/usr/local/bin/agy",
					version: null,
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
				{
					id: "cli-opencode",
					name: "OpenCode",
					binaryPath: "/usr/local/bin/opencode",
					version: null,
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
			],
		});

		const probedIds: string[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => multiCliSnapshot),
			fetchCliModels: vi.fn(async (req) => {
				probedIds.push(req.cliId);
				if (req.cliId === "cli-antigravity") {
					return {
						ok: true,
						cliId: "cli-antigravity",
						source: "live" as const,
						authState: "authenticated" as const,
						installationState: "available" as const,
						version: "1.5.32",
						defaultModel: "gemini-3-pro",
						models: [{ id: "gemini-3-pro", isDefault: true, source: "live" as const }],
						cached: false,
						latencyMs: 18,
					};
				}
				if (req.cliId === "cli-opencode") {
					return {
						ok: true,
						cliId: "cli-opencode",
						source: "curated" as const,
						authState: "unknown" as const,
						installationState: "unsupported" as const,
						installationCode: "version_unsupported",
						defaultModel: null,
						models: [],
						cached: false,
						latencyMs: 12,
						note: "当前 CLI 版本不满足最低要求，请升级后重试",
					};
				}
				return {
					ok: true,
					cliId: req.cliId,
					source: "live" as const,
					authState: "authenticated" as const,
					defaultModel: "sonnet",
					models: [{ id: "sonnet", isDefault: true, source: "live" as const }],
					cached: false,
					latencyMs: 10,
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await waitFor(() => expect(probedIds).toEqual(["cli-claude-code"]));
		fireEvent.click(container.querySelector("[data-onboarding-scan]")!);
		await waitFor(() => {
			expect(probedIds).toContain("cli-antigravity");
			expect(probedIds).toContain("cli-opencode");
			const agyRow = container.querySelector<HTMLElement>('[data-cli-row="cli-antigravity"]');
			const opencodeRow = container.querySelector<HTMLElement>('[data-cli-row="cli-opencode"]');
			expect(agyRow?.getAttribute("data-cli-readiness")).toBe("ready");
			expect(agyRow?.textContent).toContain("就绪");
			expect(opencodeRow?.getAttribute("data-cli-readiness")).toBe("unsupported");
			expect(opencodeRow?.textContent).toContain("需升级");
		});
	});
});

describe("agy 90s slow-unpack phased diagnostics & in-app one-click install/login loop", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps slow probe guidance on the waiting row without choosing a primary", async () => {
		vi.useFakeTimers();
		const scan = makeUnauthAgySnapshot();
		const agy = scan.codingClis[0]!;
		const bridge: LeafDesktopHostBridge = {
			...createMockHostBridge({ latencyMs: 0 }),
			scanLocalTools: async () => ({ ...scan, codingClis: [agy, { ...agy, id: "cli-codex" }] }),
			fetchCliModels: async ({ cliId }) => cliId === agy.id ? new Promise<CliModelsProbeResult>(() => {}) : {
				ok: true, cliId, source: "live", authState: "unauthenticated",
				defaultModel: null, models: [], cached: false, latencyMs: 1,
			},
		};
		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} />);
		await act(async () => { await Promise.resolve(); });
		await act(async () => { fireEvent.click(container.querySelector("[data-onboarding-scan]")!); });
		await act(async () => { vi.advanceTimersByTime(16_000); });
		expect(container.querySelector('[data-cli-row="cli-antigravity"] [data-cli-probe-phase-hint]')).toHaveTextContent("1 GB");
		expect(container.querySelector('[data-primary-cli="true"], [data-primary-cli-blocked], [data-cli-login-hint]')).toBeNull();
		expect(container.querySelector("[data-onboarding-verify]")).toBeDisabled();
	});

	it("passes 90s timeout for cli-antigravity, displays 15s (~1GB unpack) & 30s (IPv6) phased hints while loading, and renders recoverable timeout diagnostics", async () => {
		vi.useFakeTimers();

		const agySnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-win-agy",
			nodeName: "Windows PC",
			platform: "windows",
			scannedAt: "2026-12-19T05:40:00.000Z",
			scanLatencyMs: 25,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\agy\\bin\\agy.exe",
					version: null,
					readiness: "ready",
					credential: { kind: "keychain", locator: "Windows Credential Manager", uploaded: false },
					alreadyImported: false,
				},
			],
		});

		let resolveProbe!: (res: CliModelsProbeResult) => void;
		const seenTimeouts: number[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => agySnapshot),
			fetchCliModels: vi.fn(
				(req) =>
					new Promise<CliModelsProbeResult>((resolve) => {
						if (req.timeoutMs !== undefined) seenTimeouts.push(req.timeoutMs);
						resolveProbe = resolve;
					}),
			),
		};

		expect(getDefaultCliProbeTimeoutMs("cli-antigravity")).toBe(90_000);
		expect(SLOW_CLI_PROBE_TIMEOUT_MS).toBe(90_000);
		expect(getSlowCliProbePhaseHint("cli-antigravity", 14_000)).toBeNull();
		expect(getSlowCliProbePhaseHint("cli-antigravity", 16_000)).toContain("1 GB");
		expect(getSlowCliProbePhaseHint("cli-antigravity", 31_000)).toContain("IPv6");

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="windows" initialWorkspaceDir="C:\\Users\\Ada\\LeafAgent" />,
		);

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(seenTimeouts[0]).toBe(90_000);
		expect(container.querySelector("[data-cli-probe-phase-hint]")).toBeNull();

		// Advance 16s -> ~1 GB unpack phased hint appears
		await act(async () => {
			vi.advanceTimersByTime(16_000);
		});
		expect(container.querySelector("[data-cli-probe-phase-hint]")?.textContent).toContain("1 GB");

		// Advance to 31s -> IPv6 diagnostic hint appears
		await act(async () => {
			vi.advanceTimersByTime(15_000);
		});
		const hint31 = container.querySelector("[data-cli-probe-phase-hint]")?.textContent ?? "";
		expect(hint31).toContain("IPv6");
		expect(hint31).toContain("Google");

		// Resolve with timeout diagnostics -> renders recoverable diagnostic box (never silently empty)
		await act(async () => {
			resolveProbe({
				ok: true,
				cliId: "cli-antigravity",
				source: "curated",
				authState: "unknown",
				installationState: "available",
				defaultModel: null,
				models: [],
				cached: false,
				timedOut: true,
				note: "Antigravity（agy）探测超时：首次运行正在解压约 1 GB 运行时组件，或因异常 IPv6 导致 Google 连接卡死。",
				diagnosticHints: [
					"首次运行 agy 会自动解压约 1 GB 运行时组件，解压完成后重新检测即可。",
					"若超过 30 秒仍无响应，请排查异常 IPv6 网络导致 Google 连接卡死。",
				],
				latencyMs: 90_000,
			});
			await Promise.resolve();
		});

		const diagBox = container.querySelector<HTMLElement>("[data-cli-probe-diagnostics]");
		expect(diagBox).not.toBeNull();
		expect(diagBox?.getAttribute("data-cli-probe-timed-out")).toBe("true");
		expect(diagBox?.textContent).toContain("1 GB");
		expect(diagBox?.textContent).toContain("IPv6");
		expect(diagBox?.querySelector("[data-cli-diagnostic-retry]")).not.toBeNull();
	});

	it("supports one-click in-app install on Antigravity IDE-only card with live progress and auto-rescan + model refresh on completion", async () => {
		const user = userEvent.setup();

		const ideOnlySnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-win-ide-only",
			nodeName: "Windows PC",
			platform: "windows",
			scannedAt: "2026-12-19T05:45:00.000Z",
			scanLatencyMs: 20,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity IDE",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
				},
			],
		});

		const installedSnapshot: NodeScanSnapshot = {
			...ideOnlySnapshot,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "C:\\Users\\Ada\\AppData\\Local\\agy\\bin\\agy.exe",
					version: "1.5.32",
					readiness: "ready",
					credential: { kind: "keychain", locator: "Windows Credential Manager", uploaded: false },
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "C:\\Users\\Ada\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
				},
			],
		};

		let installed = false;
		const fetchCalls: Array<{ cliId: string; refresh?: boolean }> = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => (installed ? installedSnapshot : ideOnlySnapshot)),
			fetchCliModels: vi.fn(async (req): Promise<CliModelsProbeResult> => {
				fetchCalls.push({ cliId: req.cliId, refresh: req.refresh });
				return {
					ok: true,
					cliId: "cli-antigravity",
					source: "live",
					authState: "authenticated",
					installationState: "available",
					version: "1.5.32",
					defaultModel: "gemini-3-pro",
					models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro", isDefault: true, source: "live" }],
					cached: false,
					latencyMs: 24,
				};
			}),
			startCliAction: vi.fn(async (req): Promise<CliOnboardingActionJob> => {
				expect(req.cliId).toBe("cli-antigravity");
				expect(req.action).toBe("install");
				installed = true;
				return {
					jobId: "job-install-agy",
					cliId: "cli-antigravity",
					action: "install",
					status: "succeeded",
					startedAt: "2026-12-19T05:45:01.000Z",
					updatedAt: "2026-12-19T05:45:03.000Z",
					finishedAt: "2026-12-19T05:45:03.000Z",
					exitCode: 0,
					message: "Antigravity CLI 安装完成，正在自动刷新扫描与模型列表…",
					outputTail: ["Downloading agy...", "Installed to %LOCALAPPDATA%\\agy\\bin"],
					fallbackCommand: "irm https://antigravity.google/cli/install.ps1 | iex",
					authUrl: null,
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="windows" initialWorkspaceDir="C:\\Users\\Ada\\LeafAgent" />,
		);

		const installBtn = await waitFor(() => {
			const el = container.querySelector<HTMLButtonElement>('[data-cli-install-btn="cli-antigravity"]');
			expect(el).not.toBeNull();
			return el!;
		});

		await user.click(installBtn);

		// Auto-rescans and promotes Antigravity to selectable primary engine card with live models!
		await waitFor(() => {
			expect(container.querySelector('[data-ide-only-card="cli-antigravity"]')).toBeNull();
			expect(container.querySelector('[data-primary-cli-btn="cli-antigravity"]')).not.toBeNull();
			expect(container.querySelector<HTMLSelectElement>('[data-model-select="cli"]')?.textContent).toContain("Gemini 3 Pro");
		});
		expect(fetchCalls.some((c) => c.cliId === "cli-antigravity" && c.refresh === true)).toBe(true);
	});

	it("supports one-click in-app login with live auth URL, failure fallback command, and auto-refresh to 就绪", async () => {
		const user = userEvent.setup();

		const unauthSnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-agy-unauth",
			nodeName: "MacBook Pro",
			scannedAt: "2026-12-19T05:50:00.000Z",
			scanLatencyMs: 18,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/usr/local/bin/agy",
					version: "1.5.32",
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
			],
		});

		let signedIn = false;
		let loginAttempt = 0;
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => unauthSnapshot),
			fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> =>
				signedIn
					? {
							ok: true,
							cliId: "cli-antigravity",
							source: "live",
							authState: "authenticated",
							subscriptionType: "Google AI Pro",
							accountUsage: { rateLimited: false, windows: [{ label: "5h", usedRatio: 0 }] },
							installationState: "available",
							version: "1.5.32",
							defaultModel: "gemini-3-pro",
							models: [{ id: "gemini-3-pro", isDefault: true, source: "live" }],
							cached: false,
							latencyMs: 15,
						}
					: {
							ok: true,
							cliId: "cli-antigravity",
							source: "curated",
							authState: "unauthenticated",
							installationState: "available",
							version: "1.5.32",
							defaultModel: null,
							models: [],
							cached: false,
							latencyMs: 12,
						},
			),
			startCliAction: vi.fn(async (): Promise<CliOnboardingActionJob> => {
				loginAttempt += 1;
				if (loginAttempt === 1) {
					return {
						jobId: "job-login-fail",
						cliId: "cli-antigravity",
						action: "login",
						status: "failed",
						startedAt: "2026-12-19T05:50:01.000Z",
						updatedAt: "2026-12-19T05:50:02.000Z",
						finishedAt: "2026-12-19T05:50:02.000Z",
						exitCode: 1,
						message: "Antigravity CLI 登录未完成（退出码 1）",
						outputTail: ["Browser launch failed"],
						fallbackCommand: "agy acp --login",
						authUrl: "https://accounts.google.com/o/oauth2/device",
					};
				}
				signedIn = true;
				return {
					jobId: "job-login-ok",
					cliId: "cli-antigravity",
					action: "login",
					status: "succeeded",
					startedAt: "2026-12-19T05:50:05.000Z",
					updatedAt: "2026-12-19T05:50:06.000Z",
					finishedAt: "2026-12-19T05:50:06.000Z",
					exitCode: 0,
					message: "Antigravity CLI 登录完成，正在自动刷新模型列表…",
					outputTail: ["Signed in successfully"],
					fallbackCommand: "agy acp --login",
					authUrl: null,
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		const loginBtn = await waitFor(() => {
			const el = container.querySelector<HTMLButtonElement>("[data-cli-login-btn]");
			expect(el).not.toBeNull();
			return el!;
		});

		// First attempt fails -> shows authUrl + fallback manual command + retry button
		await user.click(loginBtn);
		const fallbackEl = await waitFor(() => {
			const el = container.querySelector<HTMLElement>('[data-cli-action-fallback="cli-antigravity"]');
			expect(el).not.toBeNull();
			return el!;
		});
		expect(fallbackEl.textContent).toContain("agy acp --login");
		expect(container.querySelector<HTMLAnchorElement>('[data-cli-action-auth-url="cli-antigravity"]')?.href).toBe(
			"https://accounts.google.com/o/oauth2/device",
		);

		// Retry succeeds -> automatically refreshes models and unlocks launch CTA!
		await user.click(container.querySelector<HTMLButtonElement>('[data-cli-action-retry="cli-antigravity"]')!);
		await waitFor(() => {
			expect(container.querySelector('[data-cli-row="cli-antigravity"]')?.getAttribute("data-cli-readiness")).toBe(
				"ready",
			);
			expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")).not.toBeDisabled();
		});
		expect(container.querySelector('[data-model-select="cli"]')).not.toBeNull();
	});

	it("wires startCliAction / getCliActionStatus / cancelCliAction and 90s agy probe timeout through createGatewayHostBridge", async () => {
		const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			requests.push({ url, method, body });

			if (url.endsWith("/api/onboarding/cli-models")) {
				return jsonRes({
					ok: true,
					cliId: "cli-antigravity",
					source: "live",
					authState: "authenticated",
					defaultModel: "gemini-3-pro",
					models: [{ id: "gemini-3-pro", isDefault: true, source: "live" }],
					cached: true,
					cacheSource: "disk",
					latencyMs: 2,
				});
			}
			if (url.endsWith("/api/onboarding/cli-action")) {
				return jsonRes({
					ok: true,
					job: {
						jobId: "job-gw-1",
						cliId: "cli-antigravity",
						action: "install",
						status: "running",
						startedAt: "2026-12-19T05:55:00.000Z",
						updatedAt: "2026-12-19T05:55:00.000Z",
						finishedAt: null,
						exitCode: null,
						message: "正在安装…",
						outputTail: [],
						fallbackCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
						authUrl: null,
					},
				});
			}
			if (url.endsWith("/api/onboarding/cli-action/job-gw-1")) {
				return jsonRes({
					ok: true,
					job: {
						jobId: "job-gw-1",
						cliId: "cli-antigravity",
						action: "install",
						status: "succeeded",
						startedAt: "2026-12-19T05:55:00.000Z",
						updatedAt: "2026-12-19T05:55:02.000Z",
						finishedAt: "2026-12-19T05:55:02.000Z",
						exitCode: 0,
						message: "安装完成",
						outputTail: ["ok"],
						fallbackCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
						authUrl: null,
					},
				});
			}
			if (url.endsWith("/api/onboarding/cli-action/job-gw-1/cancel")) {
				return jsonRes({
					ok: true,
					job: {
						jobId: "job-gw-1",
						cliId: "cli-antigravity",
						action: "install",
						status: "cancelled",
						startedAt: "2026-12-19T05:55:00.000Z",
						updatedAt: "2026-12-19T05:55:03.000Z",
						finishedAt: "2026-12-19T05:55:03.000Z",
						exitCode: null,
						message: "已取消",
						outputTail: [],
						fallbackCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
						authUrl: null,
					},
				});
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const probe = await bridge.fetchCliModels!({ cliId: "cli-antigravity" });
		expect(probe.cached).toBe(true);
		expect(probe.cacheSource).toBe("disk");
		expect(requests[0]?.body?.timeoutMs).toBe(90_000);

		const started = await bridge.startCliAction!({ cliId: "cli-antigravity", action: "install" });
		expect(started.jobId).toBe("job-gw-1");
		expect(started.status).toBe("running");

		const status = await bridge.getCliActionStatus!("job-gw-1");
		expect(status.status).toBe("succeeded");

		const cancelled = await bridge.cancelCliAction!("job-gw-1");
		expect(cancelled.status).toBe("cancelled");
	});
});

describe("& Desktop UI CLI login (deviceCode + interactive auth code) and browser-mode local tool scan", () => {
	it("parses Codex deviceCode & awaitingInput from Gateway and renders deviceCode + interactive agy auth-code input", async () => {
		const fullOAuthUrl =
			"https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&prompt=consent&redirect_uri=http%3A%2F%2Flocalhost%3A51121%2Foauth-callback&response_type=code&scope=openid+email&state=full-intact-state";

		// 1. Direct client parsing + input submission
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/onboarding/cli-action")) {
				return jsonRes({
					ok: true,
					job: {
						jobId: "job-codex-1",
						cliId: "cli-codex",
						action: "login",
						status: "running",
						startedAt: "2026-12-19T00:00:00Z",
						updatedAt: "2026-12-19T00:00:01Z",
						finishedAt: null,
						exitCode: null,
						message: "请打开授权链接并输入设备码",
						outputTail: ["Enter code AJGY-5O8Z9"],
						fallbackCommand: "codex login --device-auth",
						authUrl: "https://auth.openai.com/codex/device",
						deviceCode: "AJGY-5O8Z9",
					},
				});
			}
			if (url.endsWith("/api/onboarding/cli-action/job-agy-1/input")) {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
				expect(parsed.input).toBe("4/0AY0e-auth-code");
				return jsonRes({
					ok: true,
					job: {
						jobId: "job-agy-1",
						cliId: "cli-antigravity",
						action: "login",
						status: "running",
						startedAt: "2026-12-19T00:00:00Z",
						updatedAt: "2026-12-19T00:00:02Z",
						finishedAt: null,
						exitCode: null,
						message: "已提交授权码，正在等待 CLI 完成登录验证…",
						outputTail: [],
						fallbackCommand: "agy acp --login",
						authUrl: fullOAuthUrl,
						deviceCode: null,
						awaitingInput: false,
					},
				});
			}
			return jsonRes({ ok: false }, 404);
		}) as unknown as typeof fetch;

		const parsedCodex = await startCliActionOnGateway(
			{ cliId: "cli-codex", action: "login" },
			{ fetchImpl: fetchMock, urlFor: (p) => `http://127.0.0.1:3140${p}` },
		);
		expect(parsedCodex.deviceCode).toBe("AJGY-5O8Z9");
		expect(parsedCodex.authUrl).toBe("https://auth.openai.com/codex/device");

		const submitted = await submitCliActionInputOnGateway("job-agy-1", "  4/0AY0e-auth-code  ", {
			fetchImpl: fetchMock,
			urlFor: (p) => `http://127.0.0.1:3140${p}`,
		});
		expect(submitted.awaitingInput).toBeUndefined();
		expect(submitted.message).toContain("已提交授权码");

		// 2. Wizard rendering: Codex deviceCode + Antigravity interactive auth-code form
		const scanSnap: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "gateway-local",
			nodeName: "Leaf Gateway",
			platform: "linux",
			scannedAt: "2026-12-19T00:00:00Z",
			scanLatencyMs: 5,
			codingClis: [
				{
					id: "cli-codex",
					name: "Codex CLI",
					binaryPath: "/usr/local/bin/codex",
					version: "1.0.0",
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
					suggestedModels: [{ id: "gpt-5.3-codex", source: "curated" }],
				},
				{
					id: "cli-antigravity",
					name: "Antigravity CLI",
					binaryPath: "/usr/local/bin/agy",
					version: "1.0.0",
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
					suggestedModels: [],
				},
			],
		});

		let agyCodeSubmitted = false;
		const submitSpy = vi.fn(async (jobId: string, input: string): Promise<CliOnboardingActionJob> => {
			expect(jobId).toBe("job-agy-live");
			expect(input).toBe("http://localhost:51121/oauth-callback?code=ok123");
			agyCodeSubmitted = true;
			return {
				jobId,
				cliId: "cli-antigravity",
				action: "login",
				status: "succeeded",
				startedAt: "2026-12-19T00:00:00Z",
				updatedAt: "2026-12-19T00:00:05Z",
				finishedAt: "2026-12-19T00:00:05Z",
				exitCode: 0,
				message: "Antigravity CLI 登录完成",
				outputTail: [],
				fallbackCommand: "agy acp --login",
				authUrl: fullOAuthUrl,
				deviceCode: null,
				awaitingInput: false,
			};
		});

		const baseMock = createMockHostBridge({ latencyMs: 0 });
		const bridge = {
			...baseMock,
			scanLocalTools: vi.fn(async () => scanSnap),
			fetchCliModels: vi.fn(async (req: { cliId: string }) => ({
				ok: true,
				cliId: req.cliId,
				source: "curated" as const,
				authState: "unauthenticated" as const,
				installationState: "available" as const,
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 5,
			})),
			startCliAction: vi.fn(async (req: { cliId: string; action: "install" | "login" }): Promise<CliOnboardingActionJob> => {
				if (req.cliId === "cli-codex") {
					return {
						jobId: "job-codex-live",
						cliId: "cli-codex",
						action: "login",
						status: "running",
						startedAt: "2026-12-19T00:00:00Z",
						updatedAt: "2026-12-19T00:00:01Z",
						finishedAt: null,
						exitCode: null,
						message: "请打开授权链接并输入设备码",
						outputTail: [],
						fallbackCommand: "codex login --device-auth",
						authUrl: "https://auth.openai.com/codex/device",
						deviceCode: "WXYZ-48291",
					};
				}
				return {
					jobId: "job-agy-live",
					cliId: "cli-antigravity",
					action: "login",
					status: "running",
					startedAt: "2026-12-19T00:00:00Z",
					updatedAt: "2026-12-19T00:00:01Z",
					finishedAt: null,
					exitCode: null,
					message: "请打开授权链接并回填授权码",
					outputTail: [],
					fallbackCommand: "agy acp --login",
					authUrl: fullOAuthUrl,
					deviceCode: null,
					awaitingInput: true,
				};
			}),
			getCliActionStatus: vi.fn(async (jobId: string): Promise<CliOnboardingActionJob> => ({
				jobId,
				cliId: jobId === "job-codex-live" ? "cli-codex" : "cli-antigravity",
				action: "login",
				status: agyCodeSubmitted && jobId === "job-agy-live" ? "succeeded" : "running",
				startedAt: "2026-12-19T00:00:00Z",
				updatedAt: "2026-12-19T00:00:02Z",
				finishedAt: null,
				exitCode: null,
				message: "等待授权中",
				outputTail: [],
				fallbackCommand: jobId === "job-codex-live" ? "codex login --device-auth" : "agy acp --login",
				authUrl: jobId === "job-codex-live" ? "https://auth.openai.com/codex/device" : fullOAuthUrl,
				deviceCode: jobId === "job-codex-live" ? "WXYZ-48291" : null,
				awaitingInput: jobId === "job-agy-live" && !agyCodeSubmitted,
			})),
			submitCliActionInput: submitSpy,
			cancelCliAction: vi.fn(async (jobId: string): Promise<CliOnboardingActionJob> => ({
				jobId,
				cliId: "cli-codex",
				action: "login",
				status: "cancelled",
				startedAt: "2026-12-19T00:00:00Z",
				updatedAt: "2026-12-19T00:00:03Z",
				finishedAt: "2026-12-19T00:00:03Z",
				exitCode: null,
				message: "已取消",
				outputTail: [],
				fallbackCommand: "codex login --device-auth",
				authUrl: null,
				deviceCode: null,
			})),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/tmp/ws" />,
		);

		// With multiple signed-out tools, open Codex login explicitly.
		fireEvent.click(await screen.findByRole("button", { name: "Codex 登录设置" }));
		const codexLoginBtn = await waitFor(() => {
			const el = container.querySelector('[data-cli-row="cli-codex"] [data-cli-login-btn]');
			expect(el).not.toBeNull();
			return el as HTMLButtonElement;
		});
		fireEvent.click(codexLoginBtn);

		await waitFor(() => {
			const codeEl = container.querySelector('[data-cli-action-device-code="cli-codex"]');
			expect(codeEl?.textContent).toBe("WXYZ-48291");
		});
		expect(container.querySelector('[data-cli-action-copy-device-code="cli-codex"]')).not.toBeNull();

		// Switch to Antigravity card & trigger login -> intact URL + interactive code input appear
		fireEvent.click(screen.getByRole("button", { name: /Antigravity.*登录设置/ }));

		const agyLoginBtn = await waitFor(() => {
			const el = container.querySelector('[data-cli-row="cli-antigravity"] [data-cli-login-btn]');
			expect(el).not.toBeNull();
			return el as HTMLButtonElement;
		});
		fireEvent.click(agyLoginBtn);

		const inputEl = await waitFor(() => {
			const el = container.querySelector('[data-cli-action-input="cli-antigravity"]');
			expect(el).not.toBeNull();
			return el as HTMLInputElement;
		});
		const authLink = container.querySelector('[data-cli-action-auth-url="cli-antigravity"]') as HTMLAnchorElement;
		expect(authLink.href).toBe(fullOAuthUrl);

		fireEvent.change(inputEl, { target: { value: "http://localhost:51121/oauth-callback?code=ok123" } });
		const submitBtn = container.querySelector('[data-cli-action-submit-input="cli-antigravity"]') as HTMLButtonElement;
		fireEvent.click(submitBtn);

		await waitFor(() => {
			expect(submitSpy).toHaveBeenCalledWith("job-agy-live", "http://localhost:51121/oauth-callback?code=ok123");
		});
	});

	it("GatewayHostBridge discovers local CLIs & Ollama models via /api/onboarding/local-tools when /api/nodes is empty (leaf up browser mode)", async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/nodes")) {
				return jsonRes({ ok: true, nodes: [], credentials: [], summary: null });
			}
			if (url.endsWith("/api/settings")) {
				return jsonRes({ ok: true, settings: {}, models: [] });
			}
			if (url.split("?")[0]?.endsWith("/api/onboarding/local-tools")) {
				return jsonRes({
					ok: true,
					platform: "linux",
					scannedAt: "2026-12-19T00:00:00Z",
					scanLatencyMs: 12,
					codingClis: [
						{
							id: "cli-codex",
							name: "Codex CLI",
							binaryPath: "/usr/local/bin/codex",
							version: "0.90.0",
							readiness: "ready",
							credential: { kind: "oauth_session", locator: "codex login status（本机已登录）", uploaded: false },
							configuredModel: "gpt-5.3-codex",
							suggestedModels: [{ id: "gpt-5.3-codex", isDefault: true, source: "local_config" }],
						},
					],
					localModels: [
						{
							id: "rt-ollama",
							runtime: "ollama",
							endpoint: "http://127.0.0.1:11434",
							reachable: true,
							models: ["qwen2.5-coder:7b"],
						},
					],
				});
			}
			if (url.endsWith("/api/onboarding/cli-models")) {
				return jsonRes({
					ok: true,
					cliId: "cli-codex",
					source: "live",
					authState: "authenticated",
					defaultModel: "gpt-5.3-codex",
					models: [{ id: "gpt-5.3-codex", isDefault: true, source: "live" }],
					cached: false,
					latencyMs: 5,
				});
			}
			return jsonRes({ ok: false }, 404);
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:3140",
			fetchImpl,
			eventSourceImpl: null,
		});

		const snap = await bridge.scanLocalTools();
		expect(snap.warnings).toEqual([]);
		expect(snap.codingClis).toHaveLength(1);
		expect(snap.codingClis[0]?.id).toBe("cli-codex");
		expect(snap.codingClis[0]?.readiness).toBe("ready");
		expect(snap.localModels).toHaveLength(1);
		expect(snap.localModels[0]?.id).toBe("rt-ollama");
		expect(snap.localModels[0]?.models.map((m) => m.name)).toEqual(["qwen2.5-coder:7b"]);

		// Render ColdStartOnboardingWizard with this browser-mode bridge -> NOT stuck in empty state!
		renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/tmp/ws" />);
		await waitFor(() => {
			expect(screen.getByText("Codex")).toBeInTheDocument();
		});
		const submitBtn = screen.getByRole("button", { name: /开始使用/ });
		expect(submitBtn).not.toBeDisabled();

		// Graceful fallback when /api/onboarding/local-tools returns 404 (older Gateway)
		const legacyBridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:3140",
			fetchImpl: vi.fn(async (input: string | URL | Request) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.endsWith("/api/settings")) return jsonRes({ ok: true, settings: {} });
				return jsonRes({ error: "not found" }, 404);
			}) as unknown as typeof fetch,
			eventSourceImpl: null,
		});
		const legacySnap = await legacyBridge.scanLocalTools();
		expect(legacySnap.codingClis).toEqual([]);
		expect(legacySnap.warnings.length).toBeGreaterThan(0);
	});
});

describe("CLI install/login polling resilience & button unlock on poll exceptions", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("retries transient single poll exception and recovers to succeeded without locking the button", async () => {
		vi.useFakeTimers();

		let signedIn = false;
		let pollCount = 0;
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeUnauthAgySnapshot()),
			fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> =>
				signedIn
					? {
							ok: true,
							cliId: "cli-antigravity",
							source: "live",
							authState: "authenticated",
							installationState: "available",
							defaultModel: "gemini-3-pro",
							models: [{ id: "gemini-3-pro", isDefault: true, source: "live" }],
							cached: false,
							latencyMs: 10,
						}
					: {
							ok: true,
							cliId: "cli-antigravity",
							source: "curated",
							authState: "unauthenticated",
							installationState: "available",
							defaultModel: null,
							models: [],
							cached: false,
							latencyMs: 10,
						},
			),
			startCliAction: vi.fn(async (): Promise<CliOnboardingActionJob> => ({
				jobId: "job-login-transient",
				cliId: "cli-antigravity",
				action: "login",
				status: "running",
				startedAt: "2026-12-19T10:00:01.000Z",
				updatedAt: "2026-12-19T10:00:01.000Z",
				finishedAt: null,
				exitCode: null,
				message: "正在等待浏览器登录完成…",
				outputTail: [],
				fallbackCommand: "agy acp --login",
				authUrl: null,
			})),
			getCliActionStatus: vi.fn(async (): Promise<CliOnboardingActionJob> => {
				pollCount += 1;
				if (pollCount === 1) {
					throw new Error("temporary gateway hiccup");
				}
				signedIn = true;
				return {
					jobId: "job-login-transient",
					cliId: "cli-antigravity",
					action: "login",
					status: "succeeded",
					startedAt: "2026-12-19T10:00:01.000Z",
					updatedAt: "2026-12-19T10:00:03.000Z",
					finishedAt: "2026-12-19T10:00:03.000Z",
					exitCode: 0,
					message: "登录完成",
					outputTail: ["ok"],
					fallbackCommand: "agy acp --login",
					authUrl: null,
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		const loginBtn = container.querySelector<HTMLButtonElement>("[data-cli-login-btn]")!;
		expect(loginBtn).not.toBeNull();
		fireEvent.click(loginBtn);

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.querySelector('[data-cli-action-panel="cli-antigravity"]')?.getAttribute("data-cli-action-status")).toBe("running");

		// Poll #1 throws transient error -> retries automatically (still running, shows retry hint)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(650);
		});
		expect(pollCount).toBe(1);
		expect(container.querySelector('[data-cli-action-panel="cli-antigravity"]')?.textContent).toContain("正在自动重试");

		// Poll #2 succeeds -> recovers cleanly and flips CLI to 就绪
		await act(async () => {
			await vi.advanceTimersByTimeAsync(650);
		});
		expect(pollCount).toBe(2);
		expect(container.querySelector('[data-cli-row="cli-antigravity"]')?.getAttribute("data-cli-readiness")).toBe("ready");
	});

	it("tolerates >1.8s transient jitter via exponential backoff, enters interrupted state after >=15s without falsifying job failure, and resumes polling existing jobId before spawning a new job", async () => {
		vi.useFakeTimers();

		let startCount = 0;
		let failPolling = true;
		let serverGone = false;
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeUnauthAgySnapshot()),
			fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> => ({
				ok: true,
				cliId: "cli-antigravity",
				source: "curated",
				authState: "unauthenticated",
				installationState: "available",
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 10,
			})),
			startCliAction: vi.fn(async (): Promise<CliOnboardingActionJob> => {
				startCount += 1;
				return {
					jobId: `job-login-${startCount}`,
					cliId: "cli-antigravity",
					action: "login",
					status: "running",
					startedAt: "2026-12-19T10:00:01.000Z",
					updatedAt: "2026-12-19T10:00:01.000Z",
					finishedAt: null,
					exitCode: null,
					message: "正在等待浏览器登录完成…",
					outputTail: [],
					fallbackCommand: "agy acp --login",
					authUrl: null,
				};
			}),
			getCliActionStatus: vi.fn(async (jobId): Promise<CliOnboardingActionJob> => {
				if (serverGone) {
					throw new HostBridgeError("not_found", "任务已过期");
				}
				if (failPolling) {
					throw new Error("HTTP 502 Bad Gateway");
				}
				return {
					jobId,
					cliId: "cli-antigravity",
					action: "login",
					status: "succeeded",
					startedAt: "2026-12-19T10:00:01.000Z",
					updatedAt: "2026-12-19T10:00:04.000Z",
					finishedAt: "2026-12-19T10:00:04.000Z",
					exitCode: 0,
					message: "登录完成",
					outputTail: ["done"],
					fallbackCommand: "agy acp --login",
					authUrl: null,
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		const loginBtn = () => container.querySelector<HTMLButtonElement>("[data-cli-login-btn]")!;
		fireEvent.click(loginBtn());
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(loginBtn()).toBeDisabled();

		// F-05: After 2.5s (> old 1.8s cutoff), exponential backoff MUST still be actively retrying (never false failure!)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(2_500);
		});
		const panelAt2s = container.querySelector<HTMLElement>('[data-cli-action-panel="cli-antigravity"]')!;
		expect(panelAt2s.getAttribute("data-cli-action-status")).toBe("running");
		expect(panelAt2s.textContent).toContain("正在自动重试");

		// Exhaust bounded exponential backoff (>=15.6s total)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(14_000);
		});

		// Poll state transitions to "interrupted" (unlocks button + shows retry & fallback without falsifying job failure)
		const panel = container.querySelector<HTMLElement>('[data-cli-action-panel="cli-antigravity"]')!;
		expect(panel.getAttribute("data-cli-action-status")).toBe("interrupted");
		expect(panel).toHaveTextContent("状态同步暂时中断，请点击重试");
		expect(panel).not.toHaveTextContent("HTTP 502 Bad Gateway");
		expect(loginBtn()).not.toBeDisabled();
		expect(container.querySelector('[data-cli-action-cancel="cli-antigravity"]')).toBeNull();
		const retryBtn = container.querySelector<HTMLButtonElement>('[data-cli-action-retry="cli-antigravity"]')!;
		expect(retryBtn).not.toBeNull();

		// Clicking retry probes the existing job-login-1 FIRST (zero duplicate startCliAction!)
		failPolling = false;
		fireEvent.click(retryBtn);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(startCount).toBe(1);
		expect(container.querySelector('[data-cli-action-panel="cli-antigravity"]')?.getAttribute("data-cli-action-status")).toBe("succeeded");

		// Also verify: if interrupted job later returns 404 not_found on retry, runCliAction cleanly spawns startCount=2
		failPolling = true;
		fireEvent.click(loginBtn());
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(startCount).toBe(2);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(16_500);
		});
		expect(container.querySelector('[data-cli-action-panel="cli-antigravity"]')?.getAttribute("data-cli-action-status")).toBe("interrupted");
		serverGone = true;
		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-cli-action-retry="cli-antigravity"]')!);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(startCount).toBe(3);
	});

	it("immediately unlocks button on non-retryable HostBridgeError('not_found') during polling", async () => {
		vi.useFakeTimers();

		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeUnauthAgySnapshot()),
			fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> => ({
				ok: true,
				cliId: "cli-antigravity",
				source: "curated",
				authState: "unauthenticated",
				installationState: "available",
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 10,
			})),
			startCliAction: vi.fn(async (): Promise<CliOnboardingActionJob> => ({
				jobId: "job-gone",
				cliId: "cli-antigravity",
				action: "login",
				status: "running",
				startedAt: "2026-12-19T10:00:01.000Z",
				updatedAt: "2026-12-19T10:00:01.000Z",
				finishedAt: null,
				exitCode: null,
				message: "登录中…",
				outputTail: [],
				fallbackCommand: "agy acp --login",
				authUrl: null,
			})),
			getCliActionStatus: vi.fn(async () => {
				throw new HostBridgeError("not_found", "任务已失效（HTTP 404）");
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-cli-login-btn]")!);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		await act(async () => {
			await vi.advanceTimersByTimeAsync(650);
		});

		expect(bridge.getCliActionStatus).toHaveBeenCalledTimes(1);
		expect(container.querySelector<HTMLButtonElement>("[data-cli-login-btn]")).not.toBeDisabled();
		const panel = container.querySelector<HTMLElement>('[data-cli-action-panel="cli-antigravity"]')!;
		expect(panel.getAttribute("data-cli-action-status")).toBe("failed");
		expect(panel).toHaveTextContent("状态同步暂时中断，请点击重试");
		expect(panel).not.toHaveTextContent("任务已失效（HTTP 404）");
	});

	it("unlocks IDE-only one-click install button when polling fails or cancelCliAction rejects", async () => {
		vi.useFakeTimers();

		const ideOnlySnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-ide-cancel",
			scanLatencyMs: 10,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity IDE",
					binaryPath: "/Applications/Antigravity.app",
					version: null,
					readiness: "unsupported",
					credential: null,
					alreadyImported: false,
					ideDetected: true,
					ideInstallPath: "/Applications/Antigravity.app",
				},
			],
		});

		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => ideOnlySnapshot),
			startCliAction: vi.fn(async (): Promise<CliOnboardingActionJob> => ({
				jobId: "job-install-1",
				cliId: "cli-antigravity",
				action: "install",
				status: "running",
				startedAt: "2026-12-19T10:00:01.000Z",
				updatedAt: "2026-12-19T10:00:01.000Z",
				finishedAt: null,
				exitCode: null,
				message: "正在安装…",
				outputTail: [],
				fallbackCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
				authUrl: null,
			})),
			getCliActionStatus: vi.fn(async (): Promise<CliOnboardingActionJob> => ({
				jobId: "job-install-1",
				cliId: "cli-antigravity",
				action: "install",
				status: "running",
				startedAt: "2026-12-19T10:00:01.000Z",
				updatedAt: "2026-12-19T10:00:02.000Z",
				finishedAt: null,
				exitCode: null,
				message: "正在安装…",
				outputTail: [],
				fallbackCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
				authUrl: null,
			})),
			cancelCliAction: vi.fn(async () => {
				throw new Error("cancel endpoint unreachable");
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		const installBtn = () => container.querySelector<HTMLButtonElement>('[data-cli-install-btn="cli-antigravity"]')!;
		fireEvent.click(installBtn());
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(installBtn()).toBeDisabled();

		// Click cancel while cancelCliAction throws -> button MUST unlock and surface error
		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-cli-action-cancel="cli-antigravity"]')!);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(installBtn()).not.toBeDisabled();
		const panel = container.querySelector<HTMLElement>('[data-cli-action-panel="cli-antigravity"]')!;
		expect(panel.getAttribute("data-cli-action-status")).toBe("failed");
		expect(panel.textContent).toContain("cancel endpoint unreachable");
	});
});

describe("onboarding workspace safety & CLI version v-prefix formatting", () => {
	it("formatDisplayVersion prepends v only for numeric/semver prefixes and avoids double prefixes", () => {
		expect(formatDisplayVersion("0.179.0")).toBe("v0.179.0");
		expect(formatDisplayVersion("2.4.1-beta.1")).toBe("v2.4.1-beta.1");
		expect(formatDisplayVersion("  0.1.2  ")).toBe("v0.1.2");
		expect(formatDisplayVersion("codex-cli 0.179.0")).toBe("codex-cli 0.179.0");
		expect(formatDisplayVersion("claude 2.4.1 (Claude Code)")).toBe("claude 2.4.1 (Claude Code)");
		expect(formatDisplayVersion("v0.179.0")).toBe("v0.179.0");
		expect(formatDisplayVersion("V1.0.0")).toBe("V1.0.0");
		expect(formatDisplayVersion("")).toBeNull();
		expect(formatDisplayVersion("   ")).toBeNull();
		expect(formatDisplayVersion(null)).toBeNull();
		expect(formatDisplayVersion(undefined)).toBeNull();
	});

	it("rejects forbidden edits and picker returns, then accepts project directories", async () => {
		const bridge = createMockHostBridge({ latencyMs: 0 });
		const home = "/volumes/team/alice";
		const initialStatus = {
			...await bridge.getOnboardingStatus!(),
			workspaceDir: null,
			suggestedWorkspaceDir: home + "/LeafAgent",
			workspaceExists: true,
		};
		bridge.pickWorkspaceDirectory = async () => home;
		const { container } = renderAdvanced(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialStatus={initialStatus} />,
		);
		const input = screen.getByLabelText("工作目录");
		const bar = input.closest("[data-workspace-bar]");
		const launch = container.querySelector("[data-onboarding-verify]");
		await waitFor(() => expect(launch).toBeEnabled());
		expect(bar).toHaveTextContent("已就绪");
		await userEvent.click(screen.getByRole("button", { name: "更换目录" }));
		await waitFor(() => expect(input).toHaveValue(home));
		for (const value of [home, home.toUpperCase(), "/volumes/team", "~", "~\\", "~/", "/tmp",
			"/private/tmp/", "/var/tmp", "~/.leaf", home + "/.leaf", "~/.ssh", home + "/.ssh/keys",
			"/", "C:\\", "\\\\server\\share"]) {
			fireEvent.change(input, { target: { value } });
			expect(input, value).toHaveAttribute("aria-invalid", "true");
			expect(bar).not.toHaveTextContent("已就绪");
			expect(launch).toBeDisabled();
		}
		for (const value of [home + "/project", "/tmp/project", "~/LeafAgent", "C:\\Projects\\Leaf"]) {
			fireEvent.change(input, { target: { value } });
			expect(input, value).not.toHaveAttribute("aria-invalid");
			expect(launch).toBeEnabled();
		}
	});

	it.each([false, true])("blocks an invalid data directory before save even with provider ok=%s", async (ok) => {
		const base = createMockHostBridge({ latencyMs: 0 });
		const error = "工作目录不能与 Leaf 运行数据目录重合或包含状态目录";
		const completeOnboarding = vi.fn(base.completeOnboarding!);
		const bridge: LeafDesktopHostBridge = {
			...base,
			completeOnboarding,
			verifyConnectivity: async ({ workspaceDir }) => ({
				ok, gatewayOk: ok, providerOk: ok, latencyMs: 1, endpointChecked: workspaceDir, detail: ok ? "ok" : error,
				workspaceValid: false, workspaceError: error,
			}),
		};
		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/example/instance/runtime" />);
		const launch = container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!;
		await waitFor(() => expect(launch).toBeEnabled());
		const input = screen.getByLabelText("工作目录");
		expect(input.closest("[data-workspace-bar]")).toHaveTextContent("待验证");
		await userEvent.click(launch);
		await waitFor(() => expect(input).toHaveAttribute("aria-invalid", "true"));
		expect(container.querySelector("[data-workspace-error]")).toHaveTextContent(error);
		expect(launch).toBeDisabled();
		expect(completeOnboarding).not.toHaveBeenCalled();
		fireEvent.change(input, { target: { value: "/example/instance/project" } });
		expect(launch).toBeEnabled();
	});

	it("marks protected suggestedWorkspaceDir from /api/onboarding/status as unavailable with server reason and disables launch", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({
					configured: false,
					workspaceDir: null,
					suggestedWorkspaceDir: "/dev/shm/sandbox/LeafAgent",
					workspaceExists: false,
					workspaceValid: false,
					workspaceError: "工作目录不能设为系统受保护目录或 Leaf 状态根目录",
					configuredRuntimeCount: 0,
					configuredModels: [],
					providerKind: null,
					providerBaseUrl: null,
					onboardingCompleted: false,
					platform: "linux",
				});
			}
			if (url.split("?")[0]?.endsWith("/api/onboarding/local-tools")) {
				return jsonRes({
					ok: true,
					codingClis: [
						{
							id: "cli-codex",
							name: "Codex CLI",
							binaryPath: "/usr/local/bin/codex",
							version: "codex-cli 0.179.0",
							readiness: "ready",
							credential: { kind: "file", locator: "~/.codex/auth.json", uploaded: false },
						},
					],
					localModels: [],
				});
			}
			return jsonRes({ ok: true, nodes: [], settings: {} });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const user = userEvent.setup();
		render(<ColdStartOnboardingWizard bridge={bridge} platform="linux" />);

		const input = screen.getByLabelText("工作目录") as HTMLInputElement;
		await waitFor(() => expect(input.value).toBe("/dev/shm/sandbox/LeafAgent"));

		// Must show server error instead of green "已就绪"
		const errBadge = await screen.findByText("工作目录不能设为系统受保护目录或 Leaf 状态根目录");
		expect(errBadge).toBeInTheDocument();
		expect(input.closest("[data-workspace-bar]")).not.toHaveTextContent("已就绪");
		expect(input).toHaveAttribute("aria-invalid", "true");

		// Launch button must be disabled while workspace is invalid
		const launchBtn = screen.getByRole("button", { name: /开始使用/ });
		expect(launchBtn).toBeDisabled();

		// Changing to a valid directory clears the server error
		await user.clear(input);
		await user.type(input, "/home/alice/LeafAgent");
		expect(screen.queryByText("工作目录不能设为系统受保护目录或 Leaf 状态根目录")).not.toBeInTheDocument();
		expect(screen.getByText("待验证")).toBeInTheDocument();
	});

	it("renders CLI versions without prepending v to non-numeric prefixes in ColdStartOnboardingWizard and LocalToolsImportWizard", async () => {
		const mock = createMockHostBridge({ window: { platform: "linux" } });
		const origScan = mock.scanLocalTools.bind(mock);
		mock.scanLocalTools = async () => {
			const snap = await origScan();
			return {
				...snap,
				codingClis: [
					{
						id: "cli-codex",
						name: "Codex CLI",
						binaryPath: "/usr/local/bin/codex",
						version: "codex-cli 0.179.0",
						readiness: "ready",
						credential: { kind: "file", locator: "~/.codex/auth.json", uploaded: false },
						alreadyImported: false,
						configuredModel: null,
						suggestedModels: [],
					},
					{
						id: "cli-claude-code",
						name: "Claude Code",
						binaryPath: "/usr/local/bin/claude",
						version: "2.4.1",
						readiness: "ready",
						credential: { kind: "file", locator: "~/.claude.json", uploaded: false },
						alreadyImported: false,
						configuredModel: null,
						suggestedModels: [],
					},
				],
			};
		};

		const { unmount } = render(
			<ColdStartOnboardingWizard bridge={mock} platform="linux" initialWorkspaceDir="/home/alice/LeafAgent" />,
		);

		expect(await screen.findByTitle(/codex-cli 0.179.0/)).not.toHaveAttribute("title", expect.stringContaining("vcodex-cli"));
		expect(screen.getByTitle(/v2.4.1/)).toBeInTheDocument();
		unmount();

		const user = userEvent.setup();
		render(<LocalToolsImportWizard bridge={mock} platform="linux" />);
		await user.click(screen.getByRole("button", { name: /扫描工具/ }));
		expect(await screen.findByText("codex-cli 0.179.0")).toBeInTheDocument();
		expect(screen.queryByText("vcodex-cli 0.179.0")).not.toBeInTheDocument();
		expect(screen.getByText("v2.4.1")).toBeInTheDocument();
	});
});

describe("ColdStartOnboardingWizard stabilizes probe workspaceDir across hydration and honors explicit refresh", () => {
	it("omits unhydrated placeholder workspaceDir before status resolves and sends refresh=true on explicit 重新检测", async () => {
		let resolveStatus!: (val: ExtendedOnboardingStatus | null) => void;
		const statusPromise = new Promise<ExtendedOnboardingStatus | null>((resolve) => {
			resolveStatus = resolve;
		});
		const calls: Array<{ cliId: string; workspaceDir?: string; refresh?: boolean }> = [];
		const base = createMockHostBridge({ latencyMs: 0, window: { platform: "linux" } });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: async () => ({
				...(await base.scanLocalTools()),
				codingClis: [
					{
						id: "cli-claude-code",
						name: "Claude Code",
						binaryPath: "/usr/local/bin/claude",
						version: "2.1.0",
						readiness: "unknown",
						credential: null,
						alreadyImported: false,
						configuredModel: null,
						suggestedModels: [],
					},
				],
				localModels: [],
			}),
			fetchCliModels: vi.fn(async (req) => {
				calls.push({ cliId: req.cliId, workspaceDir: req.workspaceDir, refresh: req.refresh });
				return {
					ok: true,
					cliId: req.cliId,
					source: "curated" as const,
					authState: "unknown" as const,
					installationState: "available" as const,
					defaultModel: null,
					models: [],
					cached: false,
					latencyMs: 5,
					note: "暂无法实时读取模型列表，可点击「重新检测」重试",
				};
			}),
		};

		const user = userEvent.setup();
		render(<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialStatus={statusPromise} />);

		await waitFor(() => expect(calls.length).toBe(1));
		expect(calls[0]).toEqual({ cliId: "cli-claude-code", workspaceDir: undefined, refresh: false });

		resolveStatus({
			configured: false,
			workspaceDir: null,
			suggestedWorkspaceDir: "/tmp/isolated-work",
			configuredRuntimeCount: 0,
			configuredModels: [],
			providerKind: null,
			providerBaseUrl: null,
			onboardingCompleted: false,
			platform: "linux",
		});
		const input = screen.getByLabelText("工作目录") as HTMLInputElement;
		await waitFor(() => expect(input.value).toBe("/tmp/isolated-work"));

		const rescanBtn = screen.getByRole("button", { name: /重新扫描/ });
		await user.click(rescanBtn);
		await waitFor(() => expect(calls.length).toBe(2));
		expect(calls[1]).toEqual({ cliId: "cli-claude-code", workspaceDir: "/tmp/isolated-work", refresh: true });
	});
});

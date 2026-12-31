// @vitest-environment jsdom
import "./setup.ts";
import { renderAdvanced } from "./helpers/render-advanced.ts";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { LocalToolsImportWizard } from "@/features/settings/onboarding/LocalToolsImportWizard.tsx";
import { createGatewayHostBridge } from "@/data/desktop/live-bridge.ts";
import { LOCAL_RUNTIME_EXITED_EVENT_CHANNEL } from "@/features/desktop/runtime-events.ts";
import { NativePanicAlertsBanner, SHORTCUT_WARNING_EVENT_CHANNEL } from "@/features/desktop/NativePanicAlertsBanner.tsx";
import { NativeQuitConfirmationDialog } from "@/features/desktop/NativeQuitConfirmationDialog.tsx";
import { AUTO_RESTART_QUIET_GRACE_MS, NativeRuntimeRecoveryBanner } from "@/features/desktop/NativeRuntimeRecoveryBanner.tsx";
import { platformQuickWorkspacePresets } from "@/data/desktop/workspace-path.ts";
import { type LeafDesktopHostBridge, type NodeScanSnapshot } from "@/data/desktop/contracts.ts";
import { computeOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";
import { loadDesktopBootHtml } from "../../helpers/cssom.ts";
import { makeScanSnapshot } from "./helpers/fixtures.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import { jsonRes } from "./helpers/http.ts";

afterEach(() => {
	vi.restoreAllMocks();
});


it("resyncs once after manual restart or crash without navigating the Console", () => {
	const listeners = new Map<string, (payload: unknown) => void>();
	const listen = async (channel: string, handler: (payload: unknown) => void) => {
		listeners.set(channel, handler);
		return () => { listeners.delete(channel); };
	};
	const onRecovered = vi.fn();
	render(<NativeRuntimeRecoveryBanner invoke={null} listen={listen} onRecovered={onRecovered} />);
	const boot = listeners.get("leaf-desktop://boot-status")!;
	const ready = { phase: "ready", gatewayUrl: "http://127.0.0.1:17820" };
	act(() => boot({ ...ready, launchGeneration: 1 }));
	expect(onRecovered).not.toHaveBeenCalled();
	act(() => boot({ phase: "starting", launchGeneration: 2 }));
	act(() => boot({ ...ready, launchGeneration: 1 }));
	expect(onRecovered).not.toHaveBeenCalled();
	act(() => boot({ ...ready, launchGeneration: 2 }));
	act(() => boot({ ...ready, launchGeneration: 2 }));
	expect(onRecovered).toHaveBeenCalledTimes(1);
	expect(onRecovered).toHaveBeenCalledWith(ready.gatewayUrl);
	act(() => listeners.get(LOCAL_RUNTIME_EXITED_EVENT_CHANNEL)?.({ phase: "crashed", launchGeneration: 2 }));
	act(() => boot({ ...ready, launchGeneration: 3 }));
	expect(onRecovered).toHaveBeenCalledTimes(2);
});

describe("auto-restart backoff recovery banner, boot screen, and Linux Node guidance", () => {
	it("stays quiet during auto-restart grace, surfaces if stalled past grace, and immediately surfaces on circuit open", async () => {
		vi.useFakeTimers();
		try {
			const listeners = new Map<string, (payload: unknown) => void>();
			const onRecovered = vi.fn();
			const invoke = vi.fn(async (cmd: string) => {
				if (cmd === "leaf_desktop_get_local_runtime_status") {
					return { phase: "ready", launchGeneration: 1, gatewayUrl: "http://127.0.0.1:17820" };
				}
				if (cmd === "leaf_desktop_retry_local_runtime") {
					return { phase: "starting", launchGeneration: 3 };
				}
				return null;
			});
			const listen = async (channel: string, handler: (payload: unknown) => void) => {
				listeners.set(channel, handler);
				return () => {
					listeners.delete(channel);
				};
			};

			const { container } = render(<NativeRuntimeRecoveryBanner invoke={invoke} listen={listen} onRecovered={onRecovered} />);
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(listeners.has(LOCAL_RUNTIME_EXITED_EVENT_CHANNEL)).toBe(true);

			// 1. Auto-restart attempt 1/3 -> stays completely quiet during grace (even across "starting" transition)
			act(() => {
				listeners.get("leaf-desktop://boot-status")?.({
					phase: "crashed",
					launchGeneration: 2,
					autoRestarting: true,
					circuitOpen: false,
					restartAttempt: 1,
					maxRestartAttempts: 3,
					nextRetryDelayMs: 1000,
					detail: "本地 Leaf Agent 后台服务意外退出（退出码 1）。正在自动重启本地服务（第 1/3 次，1 秒后重试）…",
					logPath: "/tmp/runtime.log",
				});
				listeners.get(LOCAL_RUNTIME_EXITED_EVENT_CHANNEL)?.({
					phase: "crashed",
					generation: 2,
					launchGeneration: 2,
					exitCode: 1,
					canRestart: false,
					autoRestarting: true,
					circuitOpen: false,
					restartAttempt: 1,
					maxRestartAttempts: 3,
					nextRetryDelayMs: 1000,
					detail: "本地 Leaf Agent 后台服务意外退出（退出码 1）。正在自动重启本地服务（第 1/3 次，1 秒后重试）…",
					logPath: "/tmp/runtime.log",
				});
			});
			expect(container.querySelector("[data-native-runtime-recovery]")).toBeNull();

			act(() => {
				listeners.get("leaf-desktop://boot-status")?.({
					phase: "starting",
					launchGeneration: 2,
				});
			});
			expect(container.querySelector("[data-native-runtime-recovery]")).toBeNull();

			// Quick self-recovery within grace clears silently and calls onRecovered
			act(() => {
				listeners.get("leaf-desktop://boot-status")?.({
					phase: "ready",
					launchGeneration: 2,
					gatewayUrl: "http://127.0.0.1:17820",
				});
			});
			expect(container.querySelector("[data-native-runtime-recovery]")).toBeNull();
			expect(onRecovered).toHaveBeenCalledTimes(1);

			// 2. Auto-restart stalls past quiet grace -> surfaces warn banner with disabled button (no race)
			act(() => {
				listeners.get("leaf-desktop://boot-status")?.({
					phase: "crashed",
					launchGeneration: 3,
					circuitOpen: false,
					restartAttempt: 2,
					maxRestartAttempts: 3,
					nextRetryDelayMs: 2000,
					detail: "正在自动重启本地服务（第 2/3 次，2 秒后重试）…",
				});
			});
			expect(container.querySelector("[data-native-runtime-recovery]")).toBeNull();

			act(() => {
				vi.advanceTimersByTime(AUTO_RESTART_QUIET_GRACE_MS);
			});
			const banner = container.querySelector("[data-native-runtime-recovery]");
			expect(banner).not.toBeNull();
			expect(banner?.getAttribute("data-tone")).toBe("warn");
			expect(banner?.textContent).toContain("正在自动重启本地 Leaf 服务（第 2/3 次）…");
			expect(banner?.textContent).not.toContain("请点击一键重启恢复");
			const restartBtn = container.querySelector<HTMLButtonElement>("[data-native-runtime-restart]")!;
			expect(restartBtn).toBeDisabled();
			expect(restartBtn).toHaveTextContent("自动重启中…");
			fireEvent.click(restartBtn);
			expect(invoke).not.toHaveBeenCalledWith("leaf_desktop_retry_local_runtime");

			// 3. Circuit breaker opens -> danger banner & manual restart CTA become available immediately
			act(() => {
				listeners.get(LOCAL_RUNTIME_EXITED_EVENT_CHANNEL)?.({
					phase: "crashed",
					generation: 3,
					launchGeneration: 3,
					errorCode: "runtime_restart_exhausted",
					exitCode: 1,
					canRestart: true,
					autoRestarting: false,
					circuitOpen: true,
					restartAttempt: 3,
					maxRestartAttempts: 3,
					nextRetryDelayMs: null,
					detail: "本地服务连续异常，自动重启已停止（已重试 3/3 次），请查看日志后手动点击重启。",
				});
			});
			const dangerBanner = container.querySelector("[data-native-runtime-recovery]");
			expect(dangerBanner?.getAttribute("data-tone")).toBe("danger");
			const enabledBtn = container.querySelector<HTMLButtonElement>("[data-native-runtime-restart]")!;
			expect(enabledBtn).toBeEnabled();
			expect(enabledBtn).toHaveTextContent("重启本地服务");
			await act(async () => {
				fireEvent.click(enabledBtn);
				await Promise.resolve();
			});
			expect(invoke).toHaveBeenCalledWith("leaf_desktop_retry_local_runtime");
		} finally {
			vi.useRealTimers();
		}
	});

});

describe("audit: Windows/Linux platform copy, provider fallback & gemini CLI cleanup", () => {
			it("LocalToolsImportWizard & ColdStartOnboardingWizard use 系统凭据库 instead of 钥匙串 on Windows/Linux", async () => {
		const bridge = createMockHostBridge({ window: { platform: "windows" } });
		const { container: wizContainer, unmount } = render(
			<LocalToolsImportWizard bridge={bridge} platform="windows" autoScan />,
		);
		await screen.findByText(/共发现/);
		expect(wizContainer.innerHTML).toContain("系统凭据库");
		expect(wizContainer.innerHTML).not.toContain("钥匙串");
		unmount();

		const scanWithNeedsSignIn = createMockHostBridge({ window: { platform: "linux" } });
		const origScan = scanWithNeedsSignIn.scanLocalTools;
		scanWithNeedsSignIn.scanLocalTools = async () => {
			const snap = await origScan();
			return {
				...snap,
				codingClis: [
					{
						id: "cli-agy",
						name: "Antigravity CLI",
						binaryPath: "/usr/local/bin/agy",
						version: "1.0.0",
						readiness: "needs_sign_in",
						credential: null,
						alreadyImported: false,
					},
				],
			};
		};
		const { container: onbContainer } = render(
			<ColdStartOnboardingWizard bridge={scanWithNeedsSignIn} platform="linux" initialWorkspaceDir="~/LeafAgent" />,
		);
		await screen.findByText("需登录");
		expect(onbContainer.innerHTML).toContain("系统凭据库");
		expect(onbContainer.innerHTML).not.toContain("系统钥匙串");
	});

	it("computeOnboardingStatus recognizes lmstudio, gemini, custom and case/trim/hyphen aliases as valid providers", () => {
		for (const [input, expected] of [
			["lmstudio", "lmstudio"],
			["lm_studio", "lmstudio"],
			[" LM-Studio ", "lmstudio"],
			["gemini", "gemini"],
			[" GEMINI ", "gemini"],
			["google", "gemini"],
			[" Custom ", "custom"],
		] as const) {
			const status = computeOnboardingStatus(
				{
					ok: true,
					models: [],
					credentials: [],
					settings: { providerKind: input },
				},
				{ ok: true, nodes: [] },
			);
			expect(status.providerKind).toBe(expected);
			expect(status.configured).toBe(true);
			expect(status.configuredRuntimeCount).toBeGreaterThanOrEqual(1);
		}
	});

	it("mock-bridge omits cli-gemini, reports platform from windowState, and supports pause on Windows", async () => {
		const bridge = createMockHostBridge({ window: { platform: "windows" } });
		const snap = await bridge.scanLocalTools();
		expect(snap.platform).toBe("windows");
		expect(snap.codingClis.map((c) => c.id)).not.toContain("cli-gemini");

		const linuxSnap = await createMockHostBridge({ window: { platform: "linux" } }).scanLocalTools();
		expect(linuxSnap.platform).toBe("linux");

		const paused = await bridge.pauseNode({ paused: true });
		expect(paused.paused).toBe(true);
	});
});

describe("Track B desktop P0/P1 remediations", () => {
	it("[P0-2] pre-fills suggestedWorkspaceDir from /api/onboarding/status and distinguishes existing vs auto-created directories", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({
					configured: false,
					workspaceDir: null,
					suggestedWorkspaceDir: "/home/alice/LeafAgent",
					workspaceExists: false,
					configuredRuntimeCount: 0,
					configuredModels: [],
					providerKind: null,
					providerBaseUrl: null,
					onboardingCompleted: false,
					platform: "linux",
				});
			}
			return jsonRes({ ok: true, nodes: [], settings: {} });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} platform="linux" />);

		// Default before status resolves is ~/LeafAgent (never fake /home/owner/workspace)
		const input = screen.getByLabelText("工作目录") as HTMLInputElement;
		expect(input.value).toBe("~/LeafAgent");
		expect(input.value).not.toContain("/home/owner/");

		// After /api/onboarding/status resolves, pre-fills suggestedWorkspaceDir with honest "将自动创建"
		await waitFor(() => expect(input.value).toBe("/home/alice/LeafAgent"));
		expect(screen.getByText(/将自动创建/)).toBeInTheDocument();
		expect(screen.queryByText(/已识别为 macOS/)).not.toBeInTheDocument();

		const user = userEvent.setup();
		await user.clear(input);
		await user.type(input, "/home/alice/code");
		const preset = screen.getByRole("button", { name: /默认工作目录/ });
		expect(preset).toHaveTextContent("/home/alice/LeafAgent");
		expect(document.querySelectorAll("[data-workspace-presets] button")).toHaveLength(1);
		await user.click(preset);
		expect(input).toHaveValue("/home/alice/LeafAgent");
		expect(platformQuickWorkspacePresets("linux").map(p => p.path)).toEqual(["~/LeafAgent"]);
		expect(platformQuickWorkspacePresets("windows").map(p => p.path)).toEqual(["~\\LeafAgent"]);
	});

	it("[P0-3] auto-scans Step 2, keeps Next disabled when 0 tools detected, removes backticks/leaf node scan, and offers Gemini/Ollama/LM Studio presets", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, settings: {}, models: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const user = userEvent.setup();
		render(<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/home/alice/LeafAgent" />);

		// Auto-scan triggers immediately and shows clean empty warning without backticks or `leaf node scan`
		expect(await screen.findByText(/暂未检测到可用对话引擎/)).toBeInTheDocument();
		expect(document.body.textContent).not.toContain("leaf node scan");
		expect(document.body.textContent).not.toContain("`");

		// Launch button MUST stay disabled with 0 tools selected
		const launchBtn = screen.getByRole("button", { name: /开始使用/ });
		expect(launchBtn).toBeDisabled();

		// Switch to Custom API mode -> verify Google Gemini, Ollama, LM Studio presets exist and set endpoints
		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		await user.click(screen.getByRole("button", { name: "Google Gemini" }));
		expect((screen.getByLabelText(/接口地址/) as HTMLInputElement).value).toContain("generativelanguage.googleapis.com");

		await user.click(screen.getByRole("button", { name: "Ollama 本地" }));
		expect((screen.getByLabelText(/接口地址/) as HTMLInputElement).value).toBe("http://127.0.0.1:11434/v1");

		await user.click(screen.getByRole("button", { name: "LM Studio 本地" }));
		expect((screen.getByLabelText(/接口地址/) as HTMLInputElement).value).toBe("http://127.0.0.1:1234/v1");
		expect(launchBtn).toBeEnabled();
	});

});

describe("Track B — Astra Max R1 Remediation Suite", () => {
	it("[P1-05] parses real Gateway RuntimeCapability[] objects and cli:* / cli-auth:* / local-model:* tags across nodes into all 5 primary CLIs", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/nodes")) {
				return jsonRes({
					ok: true,
					nodes: [
						{
							nodeId: "node-1",
							deviceLabel: "MacBook Pro",
							os: "darwin",
							connected: true,
							runtimes: [
								{ agentType: "claude-cli", models: ["claude-sonnet-4-5"], health: "ready", driverVersion: "1.0.2" },
								{ agentType: "codex-cli", models: ["gpt-5"], health: "degraded" },
								{ agentType: "agy-cli", models: [], health: "ready" },
								{ agentType: "ollama", models: ["qwen3:8b"], health: "ready" },
							],
							capabilities: [
								"cli:opencode",
								"cli-auth:claude:authenticated",
								"cli-auth:opencode:needs_sign_in",
								"local-model:lmstudio:http://127.0.0.1:1234/v1:llama3.2",
							],
						},
						{
							nodeId: "node-2",
							deviceLabel: "Linux Workstation",
							os: "linux",
							connected: true,
							runtimes: [
								{ agentType: "devin", models: ["devin-default"], health: "ready" },
								{ agentType: "claude-cli", models: ["claude-sonnet-4-5"], health: "ready" },
							],
							capabilities: ["cli:devin", "cli:gemini"],
						},
					],
				});
			}
			if (url.endsWith("/api/settings")) {
				return jsonRes({ ok: true, models: [], settings: {} });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const snap = await bridge.scanLocalTools();

		const cliIds = snap.codingClis.map((c) => c.id);
		expect(cliIds).toEqual(
			expect.arrayContaining(["cli-claude-code", "cli-codex", "cli-antigravity", "cli-opencode", "cli-devin"]),
		);
		// Strictly deduplicated to the 5 primary CLIs (no duplicate claude, no cli-gemini, no cli-ollama)
		expect(cliIds).toHaveLength(5);
		expect(cliIds).not.toContain("cli-ollama");
		expect(cliIds).not.toContain("cli-gemini");

		// Auth status: explicit authenticated -> ready, absent/needs_sign_in -> advisory needs_sign_in (never dropped)
		const byId = new Map(snap.codingClis.map((c) => [c.id, c]));
		expect(byId.get("cli-claude-code")?.readiness).toBe("ready");
		expect(byId.get("cli-opencode")?.readiness).toBe("needs_sign_in");
		expect(byId.get("cli-devin")?.readiness).toBe("needs_sign_in");

		// Local model runtimes include both Ollama and LM Studio
		const rtIds = snap.localModels.map((r) => r.id);
		expect(rtIds).toContain("rt-ollama");
		expect(rtIds).toContain("rt-lmstudio");
	});

	it("[P1-06 / ] LocalToolsImportWizard unlocks unknown primary CLIs while blocking needs_sign_in CLIs and excluding cli-ollama", async () => {
		const user = userEvent.setup();
		const base = createMockHostBridge({ latencyMs: 0 });
		const savedPayloads: unknown[] = [];
		const snap: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-mac-01",
			nodeName: "MacBook Pro",
			scannedAt: "2026-12-18T06:00:00.000Z",
			scanLatencyMs: 25,
			codingClis: [
				{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/local/bin/claude", version: "1.0", readiness: "needs_sign_in", credential: null, alreadyImported: false },
				{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/local/bin/codex", version: "1.0", readiness: "unknown", credential: null, alreadyImported: false },
				{ id: "cli-antigravity", name: "Antigravity CLI", binaryPath: "/usr/local/bin/agy", version: "1.0", readiness: "unknown", credential: null, alreadyImported: true },
				{ id: "cli-opencode", name: "OpenCode", binaryPath: "/usr/local/bin/opencode", version: "1.0", readiness: "unknown", credential: null, alreadyImported: false },
				{ id: "cli-devin", name: "Devin CLI", binaryPath: "/usr/local/bin/devin", version: "1.0", readiness: "unknown", credential: null, alreadyImported: false },
				{ id: "cli-ollama", name: "Ollama CLI", binaryPath: "/usr/local/bin/ollama", version: "0.5", readiness: "ready", credential: null, alreadyImported: false },
			],
		});
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: async () => snap,
			saveCapabilityConfig: async (patch) => {
				savedPayloads.push(patch);
				return base.saveCapabilityConfig(patch);
			},
		};

		const { container } = render(<LocalToolsImportWizard bridge={bridge} autoScan />);

		await screen.findByText("Claude Code");
		// cli-ollama must NOT appear in coding CLI import options
		expect(container.querySelector('[data-import-primary-cli="cli-ollama"]')).toBeNull();
		expect(container.textContent).not.toContain("Ollama CLI");

		// needs_sign_in Claude Code is blocked; unknown CLIs stay selectable
		const cliCheckboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
		expect(cliCheckboxes).toHaveLength(5);
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeDisabled();
		expect(container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-claude-code"]')).toBeDisabled();
		for (const name of ["Codex CLI", "Antigravity CLI", "OpenCode", "Devin CLI"]) {
			expect(screen.getByRole("checkbox", { name })).toBeEnabled();
		}
		expect(container.textContent).toContain("需登录");

		// Preserves alreadyImported unknown cli-antigravity as primary and allows submitting
		const agyRadio = container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-antigravity"]')!;
		expect(agyRadio.getAttribute("aria-checked")).toBe("true");

		await user.click(screen.getByRole("button", { name: /保存所选/ }));
		expect(savedPayloads).toHaveLength(1);
		expect(savedPayloads[0]).toMatchObject({
			imports: {
				primaryCodingCliId: "cli-antigravity",
			},
		});
	});

	it("[P1-07, P1-08, P2-05] excludes cli-ollama, blocks empty-model scans, and maps rt-lmstudio to api runtime", async () => {
		const base = createMockHostBridge({ latencyMs: 0 });
		const offlineSnapshot: NodeScanSnapshot = makeScanSnapshot({
			nodeId: "node-1",
			nodeName: "Linux Box",
			platform: "linux",
			scannedAt: "2026-12-18T06:00:00.000Z",
			scanLatencyMs: 20,
			codingClis: [
				{ id: "cli-ollama", name: "Ollama CLI", binaryPath: "/usr/bin/ollama", version: "0.5", readiness: "ready", credential: null, alreadyImported: false },
			],
			localModels: [
				{ id: "rt-ollama", runtime: "ollama", endpoint: "http://127.0.0.1:11434", reachable: false, models: [] },
			],
		});

		const offlineBridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: async () => offlineSnapshot,
		};

		const { unmount } = render(
			<ColdStartOnboardingWizard bridge={offlineBridge} platform="linux" initialWorkspaceDir="/home/alice/work" />,
		);

		// Offline empty-model runtime + excluded cli-ollama => zero selectable chat targets!
		expect(await screen.findByText(/暂未检测到可用对话引擎/)).toBeInTheDocument();
		expect(screen.queryByText("Ollama CLI")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /开始使用/ })).toBeDisabled();
		unmount();

		// Gateway bridge fails closed when attempting to verify/complete with empty imports
		const putCalls: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/nodes")) {
				return jsonRes({
					ok: true,
					nodes: [
						{
							nodeId: "node-lm",
							deviceLabel: "LM Host",
							os: "linux",
							connected: true,
							runtimes: [],
							capabilities: ["local-model:lmstudio:http://127.0.0.1:1234/v1:qwen2.5-coder:7b"],
						},
					],
				});
			}
			if (url.endsWith("/api/settings") && init?.method === "PUT") {
				putCalls.push(JSON.parse(String(init.body)));
				return jsonRes({ ok: true, settings: {} });
			}
			if (url.endsWith("/api/settings/provider-keys")) {
				return jsonRes({ ok: true });
			}
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			if (url.endsWith("/api/onboarding/verify-provider")) {
				return jsonRes({
					ok: true,
					gatewayOk: true,
					providerOk: true,
					statusCode: 200,
					latencyMs: 12,
					models: ["qwen2.5-coder:7b"],
					detail: "ok",
				});
			}
			return jsonRes({ ok: true, settings: {} });
		}) as unknown as typeof fetch;

		const gwBridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const emptyVerify = await gwBridge.verifyConnectivity!({
			workspaceDir: "/home/alice/work",
			mode: "local_tools",
			selectedCliIds: [],
			selectedModelRuntimeIds: [],
		});
		expect(emptyVerify.ok).toBe(false);

		await expect(
			gwBridge.completeOnboarding!({
				workspaceDir: "/home/alice/work",
				mode: "local_tools",
				imports: { codingCliIds: [], modelRuntimeIds: [] },
			}),
		).rejects.toThrow();
		expect(putCalls).toHaveLength(0);

		// Reachable LM Studio runtime maps cleanly to api runtime + activeProviderKind: "custom"
		await gwBridge.scanLocalTools();
		await gwBridge.completeOnboarding!({
			workspaceDir: "/home/alice/work",
			mode: "local_tools",
			imports: { codingCliIds: [], modelRuntimeIds: ["rt-lmstudio"] },
		});
		expect(putCalls).toHaveLength(1);
		expect((putCalls[0] as { settings: Record<string, unknown> }).settings).toMatchObject({
			rootRuntime: "api",
			projectRuntime: "api",
			activeProviderKind: "custom",
			providerKind: "lmstudio",
			providerBaseUrl: "http://127.0.0.1:1234/v1",
			"model.root": "qwen2.5-coder:7b",
			onboardingCompleted: true,
		});
	});

	it("[P1-09, P1-03 UI, P1-10, P1-11, P2-04, P3-01] keeps Gemini /v1beta/openai on openai protocol, blocks on gatewayOk:false, clears stale CLI model, and persists activeProviderKind", async () => {
		const user = userEvent.setup();
		const verifyBodies: Array<Record<string, unknown>> = [];
		const settingsPuts: Array<Record<string, unknown>> = [];
		let forceGatewayFalse = true;

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/onboarding/verify-provider")) {
				verifyBodies.push(JSON.parse(String(init?.body ?? "{}")));
				if (forceGatewayFalse) {
					forceGatewayFalse = false;
					return jsonRes({ ok: true, gatewayOk: false, providerOk: true, latencyMs: 10, detail: "gateway down" });
				}
				return jsonRes({ ok: true, gatewayOk: true, providerOk: true, latencyMs: 12, statusCode: 200, detail: "ok" });
			}
			if (url.endsWith("/api/settings/provider-keys")) return jsonRes({ ok: true });
			if (url.endsWith("/api/settings") && init?.method === "PUT") {
				settingsPuts.push(JSON.parse(String(init.body)));
				return jsonRes({ ok: true, settings: {} });
			}
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true, settings: {} });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null, connectivityTimeoutMs: 3000 });
		const onComplete = vi.fn();

		render(<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/home/alice/work" onComplete={onComplete} />);
		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		await user.click(screen.getByRole("button", { name: "Google Gemini" }));

		// P3-01: API key copy must honestly distinguish local persistence vs verification auth (without Unix 0600 jargon)
		expect(document.body.textContent).toContain("验证与对话时直连所选接口");
		expect(document.body.textContent).not.toContain("0600");

		await user.type(screen.getByLabelText(/^API Key/), "AI" + "zaSyTestKey123456789");

		// First attempt: gatewayOk: false MUST block advance even if ok: true
		await user.click(screen.getByRole("button", { name: /开始使用/ }));
		expect(onComplete).not.toHaveBeenCalled();
		// P1-09: Gemini OpenAI-compat URL MUST send providerKind: "openai", NEVER "gemini"
		expect(verifyBodies[0]).toMatchObject({
			providerKind: "openai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
			timeoutMs: 3000,
		});

		// Second attempt succeeds and persists activeProviderKind
		await user.click(screen.getByRole("button", { name: /开始使用/ }));
		await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
		expect((settingsPuts[0] as { settings: Record<string, unknown> }).settings).toMatchObject({
			rootRuntime: "api",
			projectRuntime: "api",
			activeProviderKind: "openai",
		});

		// P1-10: Switching primary CLI with blank model sends explicit "" to clear stale model override
		settingsPuts.length = 0;
		await bridge.completeOnboarding!({
			plan: "Pro-200",
			workspaceDir: "/home/alice/work",
			mode: "local_tools",
			imports: {
				codingCliIds: ["cli-codex"],
				primaryCodingCliId: "cli-codex",
				modelRuntimeIds: [],
			},
			model: "",
		});
		expect(settingsPuts[0]).toHaveProperty("plan", "Pro-200");
		expect(settingsPuts[0]).not.toHaveProperty("settings.plan");
		expect(settingsPuts[0]).not.toHaveProperty("settings.maxConcurrent");
		expect((settingsPuts[0] as { settings: Record<string, unknown> }).settings).toMatchObject({
			rootRuntime: "codex-cli",
			projectRuntime: "codex-cli",
			"model.root": "",
			defaultModel: "",
		});
	});

		it("[R2 P1-06, P1-08, P1-10, P1-11, P1-12] routes saveCapabilityConfig primary CLI to runtime settings, stops LM Studio model leak onto agy-cli, revalidates local models live, and rejects credential 404", async () => {
		const putPayloads: Array<Record<string, unknown>> = [];
		const verifyCalls: Array<Record<string, unknown>> = [];
		let verifyOk = false;
		let credStatus = 200;

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/nodes")) {
				return jsonRes({
					ok: true,
					nodes: [
						{
							nodeId: "n1",
							deviceLabel: "Local",
							os: "linux",
							connected: true,
							runtimes: [{ agentType: "agy", health: "healthy" }],
							capabilities: [
								"cli:agy",
								"cli:devin",
								"local-model:lmstudio:http://127.0.0.1:1234/v1:qwen3:8b",
							],
						},
					],
				});
			}
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				verifyCalls.push(body);
				if (!verifyOk) {
					return jsonRes({ ok: false, gatewayOk: true, providerOk: false, models: [], detail: "LM Studio offline" });
				}
				return jsonRes({ ok: true, gatewayOk: true, providerOk: true, models: ["qwen3:8b"], detail: "ok" });
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				return jsonRes(credStatus === 200 ? { ok: true, staged: true, stagingId: "stg-1" } : { error: "not_found" }, credStatus);
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings: Record<string, unknown> };
				putPayloads.push(parsed.settings);
				return jsonRes({ ok: true, settings: parsed.settings });
			}
			return jsonRes({ ok: true, settings: { rootRuntime: "agy-cli", projectRuntime: "agy-cli" } });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });

		// 1. P1-06: saveCapabilityConfig with primaryCodingCliId:"cli-devin" updates rootRuntime & projectRuntime to "devin"
		await bridge.saveCapabilityConfig({
			imports: {
				codingCliIds: ["cli-devin"],
				primaryCodingCliId: "cli-devin",
				modelRuntimeIds: [],
			},
		});
		expect(putPayloads.at(-1)).toMatchObject({
			rootRuntime: "devin",
			projectRuntime: "devin",
			providerKind: "local_cli",
			activeProviderKind: "local_cli",
			clearDefaultModel: true,
		});

		// 2. P1-10: Scanning LM Studio (qwen3:8b) + selecting agy with blank CLI model NEVER writes agy-cli/qwen3:8b
		await bridge.scanLocalTools();
		await bridge.completeOnboarding!({
			workspaceDir: "/home/alice/work",
			mode: "local_tools",
			model: "",
			imports: {
				codingCliIds: ["cli-antigravity"],
				primaryCodingCliId: "cli-antigravity",
				modelRuntimeIds: ["rt-lmstudio"],
			},
		});
		expect(putPayloads.at(-1)).toMatchObject({
			rootRuntime: "agy-cli",
			projectRuntime: "agy-cli",
			"model.root": "",
			clearDefaultModel: true,
		});

		// 3. P1-08 / P1-12: Offline rt-lmstudio with explicit model "demo" fails both verify and save via live verify-provider
		verifyOk = false;
		const offlineVerify = await bridge.verifyConnectivity!({
			workspaceDir: "/home/alice/work",
			mode: "local_tools",
			selectedCliIds: [],
			selectedModelRuntimeIds: ["rt-lmstudio"],
			model: "demo",
		});
		expect(offlineVerify.ok).toBe(false);
		expect(verifyCalls.length).toBeGreaterThan(0);

		await expect(
			bridge.completeOnboarding!({
				workspaceDir: "/home/alice/work",
				mode: "local_tools",
				model: "demo",
				imports: {
					codingCliIds: [],
					modelRuntimeIds: ["rt-lmstudio"],
				},
			}),
		).rejects.toThrow();

		// 4. P1-04 / P1-11: Credential 404 fails closed (never completes onboarding)
		credStatus = 404;
		await expect(
			bridge.completeOnboarding!({
				workspaceDir: "/home/alice/work",
				mode: "custom_api",
				protocol: "openai",
				baseUrl: "https://api.openai.com/v1",
				apiKey: "sk-test-404",
			}),
		).rejects.toThrow("服务连接暂时异常，请确认本地服务正在运行后重试");
	});

	it("[R3-P2-02] selects the online reachable local model runtime when both offline Ollama and online LM Studio are checked", async () => {
		const putPayloads: Array<Record<string, unknown>> = [];
		const credPayloads: Array<Record<string, unknown>> = [];
		const verifiedKinds: string[] = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			if (url.endsWith("/api/nodes")) {
				return jsonRes({
					ok: true,
					nodes: [
						{
							nodeId: "n1",
							deviceLabel: "Local",
							os: "linux",
							connected: true,
							runtimes: [],
							capabilities: [
								"local-model:ollama:http://127.0.0.1:11434",
								"local-model:lmstudio:http://127.0.0.1:1234/v1:qwen3:8b",
							],
						},
					],
				});
			}
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				verifiedKinds.push(String(body.providerKind ?? ""));
				if (body.providerKind === "ollama") {
					return jsonRes({ ok: false, gatewayOk: true, providerOk: false, models: [], detail: "Ollama offline" });
				}
				return jsonRes({
					ok: true,
					gatewayOk: true,
					providerOk: true,
					endpointChecked: "http://127.0.0.1:1234/v1/models",
					models: ["qwen3:8b"],
					detail: "LM Studio ready",
				});
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				credPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return jsonRes({ ok: true, staged: true, stagingId: "stg-lmstudio" });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings: Record<string, unknown> };
				putPayloads.push(parsed.settings);
				return jsonRes({ ok: true, settings: parsed.settings });
			}
			return jsonRes({ ok: true, settings: {} });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		await bridge.scanLocalTools();
		await bridge.completeOnboarding!({
			workspaceDir: "/home/alice/work",
			mode: "local_tools",
			imports: {
				codingCliIds: [],
				modelRuntimeIds: ["rt-ollama", "rt-lmstudio"],
			},
		});

		expect(verifiedKinds).toContain("ollama");
		expect(verifiedKinds).toContain("lmstudio");
		expect(credPayloads.at(-1)).toMatchObject({
			provider: "custom",
			baseUrl: "http://127.0.0.1:1234/v1",
			model: "qwen3:8b",
			stage: true,
		});
		expect(putPayloads.at(-1)).toMatchObject({
			rootRuntime: "api",
			projectRuntime: "api",
			providerKind: "lmstudio",
			activeProviderKind: "custom",
			providerBaseUrl: "http://127.0.0.1:1234/v1",
			"model.root": "qwen3:8b",
			providerKeyStagingId: "stg-lmstudio",
		});
		const savedImports = putPayloads.at(-1)?.["desktop.imports"] as { modelRuntimeIds?: string[] } | undefined;
		expect(savedImports?.modelRuntimeIds?.[0]).toBe("rt-lmstudio");
	});
});

describe("Desktop language", () => {
	it("keeps retained desktop diagnostic & onboarding surfaces free of System 1 / Tier / Leaf Gateway jargon and stale Cmd/Ctrl+K quick-dispatch copy", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		render(
			<NativePanicAlertsBanner
				invoke={async () => null}
				listen={async (ch, cb) => {
					listeners.set(ch, cb);
					return () => listeners.delete(ch);
				}}
			/>,
		);
		await waitFor(() => expect(listeners.has(SHORTCUT_WARNING_EVENT_CHANNEL)).toBe(true));
		act(() => {
			listeners.get(SHORTCUT_WARNING_EVENT_CHANNEL)?.({
				action: "quick_dispatch",
				registered: false,
				requestedShortcut: "Cmd+Shift+L",
			});
		});
		const warn = await screen.findByText(/全局快速派发快捷键未注册/);
		const bannerText = warn.closest("[data-native-shortcut-warning]")?.textContent ?? "";
		expect(bannerText).toContain("可通过系统托盘触发快速派发，或直接在主界面发送消息。");
		expect(bannerText).not.toContain("Cmd/Ctrl+K");

		const bannedJargon = /System 1|Tier 1|Tier 2|Tier 3|Tier 4|本地 Leaf Gateway|Cmd\/Ctrl\+K/;
		expect(bannerText).not.toMatch(bannedJargon);

		const bootDoc = new DOMParser().parseFromString(loadDesktopBootHtml(), "text/html");
		expect(bootDoc.body.textContent ?? "", "desktop boot HTML").not.toMatch(bannedJargon);

		const recoveryListeners = new Map<string, (payload: unknown) => void>();
		const recoveryView = render(
			<NativeRuntimeRecoveryBanner
				invoke={null}
				listen={async (ch, cb) => {
					recoveryListeners.set(ch, cb);
					return () => recoveryListeners.delete(ch);
				}}
			/>,
		);
		await waitFor(() => expect(recoveryListeners.has("leaf-desktop://boot-status")).toBe(true));
		act(() => {
			recoveryListeners.get("leaf-desktop://boot-status")?.({ phase: "error", errorCode: "boot_failed", detail: "boom" });
		});
		expect(recoveryView.container.textContent ?? "", "NativeRuntimeRecoveryBanner").not.toMatch(bannedJargon);

		const quitView = render(
			<NativeQuitConfirmationDialog
				invoke={async () => null}
				listen={null}
				initialPrompt={{ activeTaskCount: 2, unknown: false, message: null }}
			/>,
		);
		expect(quitView.container.textContent ?? "", "NativeQuitConfirmationDialog").not.toMatch(bannedJargon);

		const wizardView = render(<ColdStartOnboardingWizard bridge={createMockHostBridge({ latencyMs: 0 })} />);
		await waitFor(() => expect(wizardView.container.textContent ?? "").not.toBe(""));
		expect(wizardView.container.textContent ?? "", "ColdStartOnboardingWizard").not.toMatch(bannedJargon);
	});
});

// @vitest-environment jsdom
import "./setup.ts";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { NativeQuitConfirmationDialog } from "@/features/desktop/NativeQuitConfirmationDialog.tsx";
import { NativeRuntimeRecoveryBanner } from "@/features/desktop/NativeRuntimeRecoveryBanner.tsx";
import { NodePairingSection } from "@/features/settings/onboarding/NodePairingSection.tsx";
import { createGatewayHostBridge } from "@/data/desktop/live-bridge.ts";
import { LOCAL_RUNTIME_EXITED_EVENT_CHANNEL } from "@/features/desktop/runtime-events.ts";
import { type CliModelsProbeResult, type CliOnboardingActionJob, type LeafDesktopHostBridge } from "@/data/desktop/contracts.ts";
import { makeScanSnapshot } from "./helpers/fixtures.ts";
import { jsonRes } from "./helpers/http.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	delete document.documentElement.dataset.leafPlatform;
});

describe("Desktop UI banners, onboarding poll resilience, and pairing poll stability", () => {
	it("F-05: onboarding CLI action polling survives >3s transient jitter and clicking retry on interrupted polling resumes original jobId without concurrent startCliAction", async () => {
		vi.useFakeTimers();

		let startCalls = 0;
		let pollCalls = 0;
		let outageActive = true;
		let jobFinished = false;

		const snapshot = makeScanSnapshot({
			nodeId: "node-f05",
			scanLatencyMs: 8,
			codingClis: [
				{
					id: "cli-antigravity",
					name: "Antigravity（反重力）",
					binaryPath: "/usr/local/bin/agy",
					version: "0.2.0",
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
			],
		});

		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => snapshot),
			fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> => ({
				ok: true,
				cliId: "cli-antigravity",
				source: "curated",
				authState: jobFinished ? "authenticated" : "unauthenticated",
				installationState: "available",
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 5,
			})),
			startCliAction: vi.fn(async (): Promise<CliOnboardingActionJob> => {
				startCalls += 1;
				return {
					jobId: `job-f05-${startCalls}`,
					cliId: "cli-antigravity",
					action: "login",
					status: "running",
					startedAt: "2026-12-22T10:00:00.000Z",
					updatedAt: "2026-12-22T10:00:00.000Z",
					finishedAt: null,
					exitCode: null,
					message: "等待浏览器授权…",
					outputTail: [],
					fallbackCommand: "agy acp --login",
					authUrl: null,
				};
			}),
			getCliActionStatus: vi.fn(async (jobId): Promise<CliOnboardingActionJob> => {
				pollCalls += 1;
				if (outageActive) {
					throw new Error("ECONNRESET transient proxy switch");
				}
				return {
					jobId,
					cliId: "cli-antigravity",
					action: "login",
					status: jobFinished ? "succeeded" : "running",
					startedAt: "2026-12-22T10:00:00.000Z",
					updatedAt: "2026-12-22T10:00:20.000Z",
					finishedAt: jobFinished ? "2026-12-22T10:00:20.000Z" : null,
					exitCode: jobFinished ? 0 : null,
					message: jobFinished ? "登录完成" : "仍在后台执行登录…",
					outputTail: [],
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

		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-cli-login-btn]")!);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(startCalls).toBe(1);

		const getPanel = () => container.querySelector<HTMLElement>('[data-cli-action-panel="cli-antigravity"]')!;

		// 4 seconds of transient failure (> 1.8s): still actively retrying in "running" state!
		await act(async () => {
			await vi.advanceTimersByTimeAsync(4_000);
		});
		expect(getPanel().getAttribute("data-cli-action-status")).toBe("running");

		// Exhaust full ~15.6s backoff -> enters "interrupted" without marking job failed
		await act(async () => {
			await vi.advanceTimersByTimeAsync(13_000);
		});
		expect(getPanel().getAttribute("data-cli-action-status")).toBe("interrupted");
		expect(pollCalls).toBe(6);

		// Network recovers while original background job is STILL running -> clicking retry resumes polling job-f05-1 (startCalls stays 1!)
		outageActive = false;
		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-cli-action-retry="cli-antigravity"]')!);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(startCalls).toBe(1);
		expect(getPanel().getAttribute("data-cli-action-status")).toBe("running");

		// Original background job finishes on next poll -> succeeds cleanly
		jobFinished = true;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(650);
		});
		expect(startCalls).toBe(1);
		expect(getPanel().getAttribute("data-cli-action-status")).toBe("succeeded");
	});

	it("F-06a: NativeQuitConfirmationDialog upgradePending banner mounts .window-banner and data-tauri-drag-region on macOS overlay (both explicit prop and auto-detected)", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const listen = async (channel: string, handler: (payload: unknown) => void) => {
			listeners.set(channel, handler);
			return () => {
				listeners.delete(channel);
			};
		};
		const invoke = vi.fn(async (cmd: string) => (cmd === "leaf_desktop_upgrade_pending" ? true : { ok: true }));

		// 1. Auto-detected from :root[data-leaf-platform="macos-desktop"] even when macOverlay prop is omitted (as in Console App.tsx)
		document.documentElement.dataset.leafPlatform = "macos-desktop";
		const { container, unmount } = render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		const banner = container.querySelector<HTMLElement>("[data-native-upgrade-pending]")!;
		expect(banner).not.toBeNull();
		expect(banner.classList.contains("window-banner")).toBe(true);
		expect(banner.classList.contains("ldk-notice")).toBe(true);
		expect(banner.hasAttribute("data-tauri-drag-region")).toBe(true);
		expect(banner.textContent).toContain("新版已安装，重启后生效");
		unmount();

		// 2. Non-macOS platform (linux-desktop): keeps .window-banner layout class without macOS drag region attribute
		document.documentElement.dataset.leafPlatform = "linux-desktop";
		const linuxView = render(<NativeQuitConfirmationDialog invoke={invoke} listen={listen} />);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		const linuxBanner = linuxView.container.querySelector<HTMLElement>("[data-native-upgrade-pending]")!;
		expect(linuxBanner.classList.contains("window-banner")).toBe(true);
		expect(linuxBanner.hasAttribute("data-tauri-drag-region")).toBe(false);
		linuxView.unmount();
	});

	it("F-06b: NativeRuntimeRecoveryBanner redacts secrets in crash detail and retryError before rendering", async () => {
		const listeners = new Map<string, (payload: unknown) => void>();
		const listen = async (channel: string, handler: (payload: unknown) => void) => {
			listeners.set(channel, handler);
			return () => {
				listeners.delete(channel);
			};
		};
		const rawProxySecret = "mySuperSecretProxyPass99";
		const rawOpenAiKey = "sk-proj-" + "1234567890abcdefghijklmnop";
		const rawBearer = "eyJ" + "hbGciOiJIUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.signatureSecretToken123";

		const invoke = vi.fn(async (cmd: string) => {
			if (cmd === "leaf_desktop_retry_local_runtime") {
				throw new Error(`Retry failed with Authorization: Bearer ${rawBearer} and OPENAI_API_KEY=${rawOpenAiKey}`);
			}
			return null;
		});

		const { container } = render(<NativeRuntimeRecoveryBanner invoke={invoke} listen={listen} macOverlay={true} />);
		await act(async () => {
			await Promise.resolve();
		});

		act(() => {
			listeners.get(LOCAL_RUNTIME_EXITED_EVENT_CHANNEL)?.({
				phase: "crashed",
				launchGeneration: 1,
				detail: `Upstream proxy error connecting to http://proxyuser:${rawProxySecret}@proxy.example.com:8080 with key ${rawOpenAiKey}`,
				logPath: "logs/runtime.log",
			});
		});

		const banner = container.querySelector<HTMLElement>("[data-native-runtime-recovery]")!;
		expect(banner).not.toBeNull();
		expect(banner.textContent).not.toContain(rawProxySecret);
		expect(banner.textContent).not.toContain(rawOpenAiKey);
		expect(banner.textContent).toContain("•••");
		expect(banner.querySelector("[data-runtime-log-path]")?.textContent).toContain("logs/runtime.log");
		expect(banner.querySelector("[data-runtime-copy-log-path]")?.textContent).toBe("复制日志路径");
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: vi.fn(async () => undefined) },
		});
		await act(async () => {
			fireEvent.click(banner.querySelector<HTMLButtonElement>("[data-runtime-copy-log-path]")!);
			await Promise.resolve();
		});
		expect(banner.querySelector("[data-runtime-copy-log-path]")?.textContent).toBe("已复制路径");

		// Trigger manual restart failure -> retryError must also be redacted
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-native-runtime-restart]")!);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(banner.textContent).toContain("本地运行环境未能自动恢复，请重试");
		expect(banner.textContent).not.toContain(rawBearer);
		expect(banner.textContent).not.toContain(rawOpenAiKey);
	});

	it("F-07: NodePairingSection 5s background poll transient failure never unmounts paired nodes or interrupts revoke confirmation", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

		let shouldFailPoll = false;
		let revoked = false;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/revoke") && init?.method === "POST") {
				revoked = true;
				return jsonRes({ ok: true });
			}
			if (shouldFailPoll) {
				throw new Error("Gateway poll timeout");
			}
			return jsonRes({
				ok: true,
				nodes: [
					{
						nodeId: "node-studio-1",
						deviceLabel: "工作室主机",
						connected: true,
						status: "online",
						credentialStatus: revoked ? "revoked" : "active",
						os: "darwin",
						arch: "arm64",
						capabilities: ["cli:claude"],
						runtimes: ["claude"],
						lastHeartbeatAt: Date.now(),
					},
				],
				network: null,
			});
		});

		const bridge = createGatewayHostBridge({
			apiBase: "http://127.0.0.1:17820",
			fetchImpl,
			eventSourceImpl: null,
		});

		const { container } = render(<NodePairingSection bridge={bridge} />);
		expect(await screen.findByText("工作室主机")).toBeInTheDocument();

		// Open inline revoke confirmation
		await user.click(container.querySelector<HTMLButtonElement>('[data-revoke-node="node-studio-1"]')!);
		expect(screen.getByRole("button", { name: "确认吊销" })).toBeInTheDocument();

		// Next 5s background poll fails transiently -> device row and "确认吊销" MUST remain mounted!
		shouldFailPoll = true;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(screen.getByText("工作室主机")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "确认吊销" })).toBeInTheDocument();
		expect(screen.queryByText("无法读取设备列表")).not.toBeInTheDocument();

		// Second consecutive background poll failure surfaces non-blocking weak warning while STILL keeping confirmation open
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(container.querySelector("[data-node-poll-warning]")).not.toBeNull();
		expect(screen.getByRole("button", { name: "确认吊销" })).toBeInTheDocument();

		// Recovery clears warning and completing "确认吊销" succeeds
		shouldFailPoll = false;
		await user.click(screen.getByRole("button", { name: "确认吊销" }));
		expect(await screen.findByText("已吊销")).toBeInTheDocument();
		expect(container.querySelector("[data-node-poll-warning]")).toBeNull();
	});
});

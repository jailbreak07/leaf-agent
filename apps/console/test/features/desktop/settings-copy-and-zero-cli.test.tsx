// @vitest-environment jsdom
import "./setup.ts";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { LocalToolsImportWizard } from "@/features/settings/onboarding/LocalToolsImportWizard.tsx";
import { NativePanicAlertsBanner, PANIC_ERROR_EVENT_CHANNEL } from "@/features/desktop/NativePanicAlertsBanner.tsx";
import { HOST_BRIDGE_EVENT_CHANNEL } from "@/data/desktop/invoke-bridge.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import { makeScanSnapshot } from "./helpers/fixtures.ts";

afterEach(() => {
	cleanup();
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

describe("Desktop-UI UX & copy regressions", () => {
	it("1. NativePanicAlertsBanner keeps the hold after a failed resume and retries pauseNode on Windows/Linux", async () => {
		for (const platform of ["windows", "linux"] as const) {
			cleanup();
			const listeners = new Map<string, (payload: unknown) => void>();
			let attempts = 0;
			const invoke = vi.fn(async (cmd: string) => {
				if (cmd === "leaf_desktop_get_capability_config") {
					return {
						panic: { engaged: true, engagedAt: "2026-12-22T15:00:00Z", source: "hotkey" },
						desktopControl: {
							platform,
							panicHotkey: platform === "windows" ? "Ctrl+Alt+Shift+Escape" : "Ctrl+Shift+Escape",
							panicHotkeyRegistered: true,
						},
					};
				}
				if (cmd === "leaf_desktop_pause_node") {
					if (++attempts === 1) throw new Error("offline");
					return { paused: false };
				}
				return null;
			});
			const listen = vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
				listeners.set(channel, handler);
				return () => {
					listeners.delete(channel);
				};
			});

			const { container } = render(<NativePanicAlertsBanner invoke={invoke} listen={listen} />);
			await waitFor(() => {
				expect(container.querySelector("[data-native-panic-banner]")).not.toBeNull();
				expect(listeners.has(PANIC_ERROR_EVENT_CHANNEL)).toBe(true);
				expect(listeners.has(HOST_BRIDGE_EVENT_CHANNEL)).toBe(true);
			});

			const resumeBtn = container.querySelector<HTMLButtonElement>("[data-native-panic-resume]")!;
			fireEvent.click(resumeBtn);
			await waitFor(() => {
				expect(container.querySelector("[data-native-panic-resume-error]")?.textContent).toBe("异常提示处理未完成，请稍后重试");
			});
			expect(invoke).toHaveBeenLastCalledWith("leaf_desktop_pause_node", { request: { paused: false } });
			expect(resumeBtn).toBeEnabled();
			fireEvent.click(resumeBtn);
			await waitFor(() => expect(container.querySelector("[data-native-panic-banner]")).toBeNull());
			expect(attempts).toBe(2);
		}
	});

	it("4a. LocalToolsImportWizard allows unchecking all CLIs to save codingCliIds=[] and keeps CLIs unchecked on rescan/reopen", async () => {
		const putPayloads: Array<Record<string, unknown>> = [];
		let persistedSettings: Record<string, unknown> = {
			rootRuntime: "api",
			projectRuntime: "api",
			providerKind: "openai",
			"desktop.imports": {
				codingCliIds: ["cli-codex"],
				primaryCodingCliId: "cli-codex",
				modelRuntimeIds: ["rt-ollama"],
			},
		};
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "http://127.0.0.1:17820");
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.pathname === "/api/nodes") return jsonResponse({ ok: true, nodes: [] });
			if (url.pathname === "/api/onboarding/local-tools") {
				return jsonResponse({
					ok: true,
					platform: "linux",
					codingClis: [
						{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/bin/codex", version: "0.98.0", readiness: "ready" },
						{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/bin/claude", version: "2.4.1", readiness: "ready" },
					],
					localModels: [],
				});
			}
			if (url.pathname === "/api/settings" && method === "GET") {
				return jsonResponse({ ok: true, settings: persistedSettings });
			}
			if (url.pathname === "/api/settings" && method === "PUT") {
				const patch = (JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> }).settings ?? {};
				putPayloads.push(patch);
				persistedSettings = { ...persistedSettings, ...patch };
				return jsonResponse({ ok: true, settings: persistedSettings });
			}
			return jsonResponse({ ok: true });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
		const user = userEvent.setup();
		const first = render(<LocalToolsImportWizard bridge={bridge} embedded autoScan />);
		const codexCb = await screen.findByRole("checkbox", { name: "Codex CLI" });
		expect(codexCb).toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).not.toBeChecked();

		await user.click(codexCb);
		const saveBtn = screen.getByRole("button", { name: "保存配置" });
		expect(saveBtn).toBeEnabled();
		await user.click(saveBtn);
		await screen.findByText("已保存选择");

		expect(putPayloads).toHaveLength(1);
		expect(putPayloads[0]?.["desktop.imports"]).toEqual({
			codingCliIds: [],
			modelRuntimeIds: ["rt-ollama"],
		});
		first.unmount();

		// Reopening wizard preserves empty codingCliIds=[] instead of auto-rechecking ready CLIs
		render(<LocalToolsImportWizard bridge={bridge} embedded autoScan />);
		expect(await screen.findByRole("checkbox", { name: "Codex CLI" })).not.toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Claude Code" })).not.toBeChecked();
	});

	it("4b. ColdStartOnboardingWizard probe-bypass notice matches dialog CTA label instead of referencing nonexistent 开始使用", async () => {
		for (const [props, expectedCta] of [
			[{ embeddedInDialog: true }, "验证并进入主对话"],
			[{ embeddedInDialog: true, sendAfterSetup: true }, "验证并发送"],
			[{}, "开始使用"],
		] as const) {
			cleanup();
			const mock = createMockHostBridge({ latencyMs: 0 });
			const bridge = {
				...mock,
				scanLocalTools: vi.fn(async () => makeScanSnapshot()),
				getOnboardingStatus: vi.fn(async () => ({
					configured: false,
					workspaceDir: "/tmp/ws",
					configuredRuntimeCount: 0,
					configuredModels: [],
					providerKind: null,
					providerBaseUrl: null,
					onboardingCompleted: false,
					platform: "linux" as const,
				})),
				verifyConnectivity: vi.fn(async () => ({
					ok: false,
					latencyMs: 18,
					gatewayOk: true,
					endpointChecked: "https://relay.example.com/v1/models",
					statusCode: 404,
					detail: "上游未开放 /models（HTTP 404）",
				})),
			};

			const { container } = render(<ColdStartOnboardingWizard bridge={bridge} {...props} />);
			await waitFor(() => {
				expect(container.querySelector('[data-mode-tab="custom_api"]')).not.toBeNull();
			});
			fireEvent.click(container.querySelector('[data-mode-tab="custom_api"]')!);
			fireEvent.change(container.querySelector("[data-baseurl-input]")!, {
				target: { value: "https://relay.example.com/v1" },
			});
			fireEvent.change(container.querySelector("[data-apikey-input]")!, {
				target: { value: "sk-test-relay-key" },
			});
			fireEvent.click(container.querySelector("[data-test-provider-btn]")!);

			await waitFor(() => {
				expect(screen.getByText("无法通过模型列表自动校验")).toBeInTheDocument();
			});
			expect(container.querySelector("[data-onboarding-verify]")?.textContent).toContain(expectedCta);
			expect(container.textContent).toContain(`点击「${expectedCta}」`);
			if (expectedCta !== "开始使用") {
				expect(container.textContent).not.toContain("点击「开始使用」");
			}
		}
	});
});

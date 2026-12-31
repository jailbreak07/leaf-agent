// @vitest-environment jsdom
import "./setup.ts";
import { render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { type ConnectivityCheckRequest } from "@/data/desktop/contracts.ts";
import { createLiveTauriBridge, makeScanSnapshot } from "./helpers/fixtures.ts";

describe("& onboarding project cwd quick paths, step 1/2 layout, and keyless WSL2/Docker/LAN local models", () => {
	it("shows project cwd as default with both current project and ~/LeafAgent in quick paths, and places unready local models + login notice inside step 1 above step 2", async () => {
		const user = userEvent.setup();
		const scan = makeScanSnapshot({
			codingClis: [
				{
					id: "cli-codex",
					name: "Codex",
					binaryPath: "/usr/local/bin/codex",
					version: null,
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
			],
			localModels: [
				{ id: "rt-ollama", runtime: "ollama", endpoint: "http://127.0.0.1:11434", reachable: false, models: [] },
				{ id: "rt-lmstudio", runtime: "lm_studio", endpoint: "http://127.0.0.1:1234", reachable: false, models: [] },
			],
		});
		const { bridge } = createLiveTauriBridge({
			scanLocalTools: async () => scan,
			pickWorkspaceDirectory: undefined,
		});

		const { container } = render(
			<ColdStartOnboardingWizard
				bridge={bridge}
				platform="linux"
				embeddedInDialog
				initialStatus={{
					configured: false,
					onboardingCompleted: false,
					configuredRuntimeCount: 0,
					configuredModels: [],
					workspaceDir: null,
					providerKind: null,
					providerBaseUrl: null,
					platform: "linux",
					suggestedWorkspaceDir: "/home/dev/projects/demo-app",
					defaultWorkspaceDir: "/home/dev/LeafAgent",
					launchWorkspaceDir: "/home/dev/projects/demo-app",
					workspaceQuickPaths: [
						{ label: "当前项目目录", path: "/home/dev/projects/demo-app" },
						{ label: "默认工作目录", path: "/home/dev/LeafAgent" },
					],
					workspaceExists: true,
					workspaceValid: true,
				}}
			/>,
		);

		const wsInput = container.querySelector<HTMLInputElement>("[data-workspace-input]")!;
		expect(wsInput.value).toBe("/home/dev/projects/demo-app");
		expect(wsInput).not.toBeVisible();
		wsInput.scrollIntoView = vi.fn();
		const advanced = container.querySelector<HTMLButtonElement>("[data-onboarding-advanced]")!;
		await user.click(advanced);
		expect(wsInput).toBeVisible();
		expect(wsInput.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
		expect(advanced).toHaveFocus();

		// Expand quick paths and verify both options exist and switch cleanly
		await user.click(container.querySelector<HTMLButtonElement>("[data-workspace-quick-paths]")!);
		const presetButtons = [...container.querySelectorAll<HTMLButtonElement>("[data-workspace-presets] button")];
		expect(presetButtons.map((b) => b.textContent)).toEqual([
			"当前项目目录：/home/dev/projects/demo-app",
			"默认工作目录：/home/dev/LeafAgent",
		]);
		await user.click(presetButtons[1]!);
		expect(wsInput.value).toBe("/home/dev/LeafAgent");
		await user.click(presetButtons[0]!);
		expect(wsInput.value).toBe("/home/dev/projects/demo-app");

		// Wait for scan to finish and verify step 1 contains unready local models & unauthenticated CLI notice BEFORE step 2
		await waitFor(() => expect(container.querySelector("[data-extras-disclosure]")).not.toBeNull());
		await waitFor(() => expect(container.querySelector("[data-primary-cli-blocked]")).not.toBeNull());
		const step1 = container.querySelector('[data-onboarding-step="1"]')!;
		const step2 = container.querySelector('[data-onboarding-step="2"]')!;
		const permissionNotice = container.querySelector("[data-onboarding-permission-notice]")!;
		expect(step2.contains(permissionNotice)).toBe(true);
		expect(permissionNotice.textContent?.trim()).toBe(
			"本地模式默认以当前系统账号权限读写所选工作目录，建议指定具体项目文件夹而非个人主目录。",
		);
		const extras = container.querySelector("[data-extras-disclosure]")!;
		const cliBlocked = container.querySelector("[data-primary-cli-blocked]")!;
		expect(step1.contains(extras)).toBe(true);
		expect(step1.contains(cliBlocked)).toBe(true);
		expect(extras.compareDocumentPosition(step2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(cliBlocked.compareDocumentPosition(step2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("allows blank API Key on WSL2, Docker, and LAN Ollama/LM Studio URLs while keeping cloud URLs required", async () => {
		const user = userEvent.setup();
		const verifyCalls: ConnectivityCheckRequest[] = [];
		const verifyConnectivity = vi.fn(async (req: ConnectivityCheckRequest) => {
			verifyCalls.push(req);
			return {
				ok: true,
				latencyMs: 12,
				gatewayOk: true,
				providerOk: true,
				endpointChecked: `${req.baseUrl}/models`,
				models: ["qwen3:14b"],
				detail: "已连通",
			};
		});
		const completeOnboarding = vi.fn(async () => ({
			ok: true,
			status: {
				configured: true,
				onboardingCompleted: true,
				configuredRuntimeCount: 1,
				configuredModels: ["qwen3:14b"],
				workspaceDir: "/home/dev/projects/demo-app",
				providerKind: "custom" as const,
				providerBaseUrl: "http://192.168.1.50:11434/v1",
				platform: "linux" as const,
			},
		}));
		const { bridge } = createLiveTauriBridge({
			scanLocalTools: async () => makeScanSnapshot({ codingClis: [], localModels: [] }),
			verifyConnectivity,
			completeOnboarding,
		});

		const { container } = render(
			<ColdStartOnboardingWizard
				bridge={bridge}
				platform="linux"
				embeddedInDialog
				initialWorkspaceDir="/home/dev/projects/demo-app"
			/>,
		);

		await user.click(container.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)')!);
		await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="ollama"]')!);

		const urlInput = container.querySelector<HTMLInputElement>("[data-baseurl-input]")!;
		const apiKeyInput = container.querySelector<HTMLInputElement>("[data-apikey-input]")!;
		const launchBtn = container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!;

		for (const lanUrl of [
			"http://192.168.1.50:11434/v1",
			"http://172.24.16.1:11434/v1",
			"http://host.docker.internal:11434/v1",
		]) {
			await user.clear(urlInput);
			await user.type(urlInput, lanUrl);
			expect(apiKeyInput).not.toBeRequired();
			expect(launchBtn).toBeEnabled();
		}

		// Public cloud URL still requires API Key
		await user.clear(urlInput);
		await user.type(urlInput, "https://api.openai.com/v1");
		expect(apiKeyInput).toBeRequired();
		expect(launchBtn).toBeDisabled();

		// Switch back to LAN Ollama and verify + complete without API Key
		await user.clear(urlInput);
		await user.type(urlInput, "http://192.168.1.50:11434/v1");
		expect(launchBtn).toBeEnabled();
		await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);
		await waitFor(() => expect(container.querySelector('[data-api-test-status="ok"]')).not.toBeNull());
		expect(verifyCalls.at(-1)?.baseUrl).toBe("http://192.168.1.50:11434/v1");
		expect(verifyCalls.at(-1)?.apiKey).toBeUndefined();

		await user.click(launchBtn);
		await waitFor(() => expect(completeOnboarding).toHaveBeenCalledOnce());
	});

	it("renders verification failure notices adjacent to connection setup and above CLI history import", async () => {
		const user = userEvent.setup();
		const origFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/api/onboarding/cli-history")) {
				return Response.json({
					projects: [{
						projectPath: "/home/dev/projects/demo-app",
						projectName: "demo-app",
						sources: ["Claude Code"],
						segmentCount: 3,
						lastActiveAt: "2026-01-01T00:00:00Z",
					}],
				});
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;
		try {
			const { bridge } = createLiveTauriBridge({
				scanLocalTools: async () => makeScanSnapshot({ codingClis: [], localModels: [] }),
				verifyConnectivity: vi.fn(async () => ({
					ok: false,
					latencyMs: 14,
					gatewayOk: true,
					statusCode: 401,
					endpointChecked: "https://api.openai.com/v1/models",
					detail: "鉴权失败（HTTP 401）",
				})),
			});
			const { container } = render(
				<ColdStartOnboardingWizard
					bridge={bridge}
					platform="linux"
					embeddedInDialog
					initialWorkspaceDir="/home/dev/projects/demo-app"
				/>,
			);
			await waitFor(() => expect(container.querySelector("[data-cli-history-import]")).not.toBeNull());
			await user.click(container.querySelector<HTMLButtonElement>('[data-mode-tab="custom_api"]')!);
			await user.type(container.querySelector<HTMLInputElement>("[data-baseurl-input]")!, "https://api.openai.com/v1");
			await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-test-1234");
			await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
			await waitFor(() => expect(container.querySelector("[data-onboarding-verify-error]")).not.toBeNull());
			const err = container.querySelector("[data-onboarding-verify-error]")!;
			const history = container.querySelector("[data-cli-history-import]")!;
			expect(err.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});

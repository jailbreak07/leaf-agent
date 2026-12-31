// @vitest-environment jsdom
import "./setup.ts";
import { renderAdvanced } from "./helpers/render-advanced.ts";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { readCliConcurrency } from "@/features/settings/onboarding/CliConcurrency.tsx";
import { OnboardingModelPicker } from "@/features/settings/onboarding/OnboardingModelPicker.tsx";
import {
	type CliModelOption,
	type CliModelsProbeResult,
	type ConnectivityCheckRequest,
	type ConnectivityCheckResult,
	type LeafDesktopHostBridge,
	type NodeScanSnapshot,
	type OnboardingCompleteRequest,
} from "@/data/desktop/contracts.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import {
	CLI_LOGIN_COMMANDS,
	buildScanSnapshotFromLive,
	buildOnboardingSettingsPatch,
	getCliInstallCommand,
	hasCliSubscription,
} from "@/data/desktop/gateway-onboarding-client.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import { deferred } from "./helpers/async.ts";
import { makeScanSnapshot } from "./helpers/fixtures.ts";
import { jsonRes } from "./helpers/http.ts";


function makeRichSnapshot(): NodeScanSnapshot {
	return makeScanSnapshot({
		nodeId: "node-mac-picker",
		nodeName: "MacBook Pro",
		scannedAt: "2026-12-18T16:00:00.000Z",
		scanLatencyMs: 65,
		codingClis: [
			{
				id: "cli-claude-code",
				name: "Claude Code",
				binaryPath: "/Users/example-user/.nvm/versions/node/v24.21.0/bin/claude",
				version: "2.1.320",
				readiness: "ready",
				credential: { kind: "file", locator: "~/.claude/.credentials.json", uploaded: false },
				alreadyImported: false,
				configuredModel: "sonnet",
				suggestedModels: [
					{ id: "sonnet", label: "Claude Sonnet", isDefault: true, source: "local_config" },
					{ id: "opus", label: "Claude Opus", source: "curated" },
				],
			},
			{
				id: "cli-codex",
				name: "Codex CLI",
				binaryPath: "/opt/homebrew/Cellar/codex/0.99.0/bin/codex",
				version: "0.99.0",
				readiness: "needs_sign_in",
				credential: null,
				alreadyImported: false,
				configuredModel: "gpt-5.3-codex",
				suggestedModels: [
					{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", isDefault: true, source: "local_config" },
					{ id: "gpt-5.2-codex", label: "GPT-5.2 Codex", source: "curated" },
				],
			},
		],
		localModels: [
			{
				id: "rt-ollama",
				runtime: "ollama",
				endpoint: "http://127.0.0.1:11434",
				reachable: true,
				models: [
					{ name: "qwen3:14b", sizeBytes: 9_000_000_000, quantization: "Q4_K_M", contextLength: 40960 },
					{ name: "deepseek-r1:32b", sizeBytes: 18_000_000_000, quantization: "Q4_K_M", contextLength: 32768 },
				],
			},
		],
	});
}

function makeReadyCliSnapshot(): NodeScanSnapshot {
	return makeScanSnapshot({
		nodeId: "node-test-model",
		codingClis: [
			{
				id: "cli-claude-code",
				name: "Claude Code",
				binaryPath: "/usr/local/bin/claude",
				version: "2.1.0",
				readiness: "ready",
				credential: { kind: "file", locator: "~/.claude/.credentials.json", uploaded: false },
				alreadyImported: false,
			},
		],
	});
}

const SAMPLE_OPTIONS: CliModelOption[] = [
	{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", isDefault: true, source: "live" },
	{ id: "gpt-4o", label: "GPT-4o", source: "live" },
];

function PickerHarness({
	mode = "cli",
	initialValue = "gpt-5.3-codex",
	initialEngineName = "Codex",
	initialOptions = SAMPLE_OPTIONS,
}: {
	mode?: "cli" | "custom_api";
	initialValue?: string;
	initialEngineName?: string;
	initialOptions?: readonly CliModelOption[];
}) {
	const [value, setValue] = useState(initialValue);
	const [engineName, setEngineName] = useState(initialEngineName);
	const [options, setOptions] = useState<readonly CliModelOption[]>(initialOptions);
	return (
		<div>
			<OnboardingModelPicker
				mode={mode}
				engineName={engineName}
				value={value}
				onChange={setValue}
				options={options}
				defaultModel="gpt-5.3-codex"
				source="live"
			/>
			<button
				type="button"
				data-switch-engine=""
				onClick={() => {
					setEngineName("Claude Code");
					setValue("");
				}}
			>
				switch-engine
			</button>
			<button
				type="button"
				data-external-select=""
				onClick={() => {
					setOptions([...options, { id: "qwen3:14b", source: "live" }]);
					setValue("qwen3:14b");
				}}
			>
				external-select
			</button>
			<output data-current-value="">{value}</output>
		</div>
	);
}

const availableUsage = { rateLimited: false, windows: [{ label: "Current session", usedRatio: 0.25 }] };

describe("Desktop Onboarding Redesign: real model catalog, clean radio cards, zero jargon", () => {
	it("shows L0/L2 models immediately, refreshes live L1 models asynchronously, upgrades needs_sign_in -> 就绪, and supports custom model input", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const probeCalls: Array<{ cliId: string; refresh?: boolean }> = [];

		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeRichSnapshot()),
			fetchCliModels: vi.fn(async (req): Promise<CliModelsProbeResult> => {
				probeCalls.push({ cliId: req.cliId, refresh: req.refresh });
				if (req.cliId === "cli-codex") {
					return {
						ok: true,
						cliId: "cli-codex",
						source: "live",
						authState: "authenticated",
						subscriptionType: "Plus", accountUsage: availableUsage,
						defaultModel: "gpt-5.4-codex",
						models: [
							{ id: "gpt-5.4-codex", label: "GPT-5.4 Codex", isDefault: true, source: "live", effortLevels: ["low", "medium", "high"] },
							{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", source: "live" },
						],
						cached: false,
						latencyMs: 42,
					};
				}
				return {
					ok: true,
					cliId: "cli-claude-code",
					source: "live",
					authState: "authenticated",
					subscriptionType: "Max", accountUsage: availableUsage, subscriptionExpiresAt: "2099-01-02T00:00:00Z", defaultModel: "sonnet",
					models: [
						{ id: "sonnet", label: "Claude Sonnet 4.5", isDefault: true, source: "live" },
						{ id: "opus", label: "Claude Opus 4.1", source: "live" },
						{ id: "haiku", label: "Claude Haiku 4.5", source: "live" },
					],
					cached: false,
					latencyMs: 38,
				};
			}),
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 12,
				gatewayOk: true,
				endpointChecked: "http://127.0.0.1:17820/healthz",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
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

		const { container } = renderAdvanced(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		// Wait for Claude Code radio card and live L1 model list
		expect(await screen.findByText("Claude Code")).toBeInTheDocument();
		await waitFor(() => expect(probeCalls.some((c) => c.cliId === "cli-claude-code")).toBe(true));

		expect(container.textContent).toContain("Max · 2099-01-02到期 · 默认 sonnet");
		expect(container.querySelector('[data-missing-cli-toggle]')).toHaveTextContent("查看其他支持的工具");
		await user.click(container.querySelector<HTMLButtonElement>('[data-missing-cli-toggle]')!);
		expect(container.querySelector('[data-missing-cli="cli-antigravity"]')).toHaveTextContent("Antigravity（反重力）");
		expect(container.querySelector('[data-missing-cli="cli-kimi"]')).toHaveTextContent("Kimi Code");
		expect(container.textContent).not.toContain("并发");

		// Main rows must NOT render raw long binary paths — paths stay inside ⓘ tooltips
		expect(container.textContent).not.toContain("/.nvm/versions/node/");
		expect(container.textContent).not.toContain("/opt/homebrew/Cellar/");
		expect(container.querySelector('[data-engine-tooltip="cli-claude-code"]')?.getAttribute("title")).toContain("claude");

		expect(probeCalls.some((c) => c.cliId === "cli-codex")).toBe(false);
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-scan]")!);
		const codexRow = container.querySelector<HTMLElement>('[data-cli-row="cli-codex"]')!;
		await waitFor(() => expect(codexRow.textContent).toContain("就绪"));
		await user.click(container.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-codex"]')!);
		expect(codexRow.textContent).toContain("Plus · 默认 gpt-5.4-codex");
		expect(screen.getByRole("checkbox", { name: "接入 Codex" })).toBeChecked();
		expect(container.querySelector("[data-concurrency-limit]")).toBeNull();

		// A second refresh should fetch the selected model list again.
		probeCalls.length = 0;
		await user.click(container.querySelector<HTMLButtonElement>("[data-model-refresh]")!);
		await waitFor(() => expect(probeCalls.some((c) => c.cliId === "cli-codex" && c.refresh === true)).toBe(true));

		// Custom model input fallback works inside dropdown
		const select = container.querySelector<HTMLSelectElement>('[data-model-select="cli"]')!;
		await user.selectOptions(select, "__leaf_custom_model__");
		const customInput = container.querySelector<HTMLInputElement>("[data-local-model-input]")!;
		await user.type(customInput, "o3-pro");

		const allowClaude = screen.getByRole("checkbox", { name: "接入 Claude Code" });
		expect(allowClaude).toBeChecked();
		await user.click(allowClaude);
		expect(container.querySelector("[data-extras-toggle]")).toBeNull();
		expect(container.textContent).not.toContain("仅引用凭证名");
		expect(container.textContent).not.toContain("上传的凭证");
		expect(container.textContent).not.toContain("本机工具引用");

		// Launch submits selected primary CLI + custom model
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(completed).toHaveLength(1);
		expect(completed[0]?.imports?.primaryCodingCliId).toBe("cli-codex");
		expect(completed[0]?.model).toBe("o3-pro");
		expect(completed[0]?.imports?.codingCliIds).toEqual(["cli-codex"]);
		expect(completed[0]?.plan).toBe("Plus");
		expect(completed[0]?.maxConcurrent).toBeUndefined();
		expect(completed[0]?.cliMaxConcurrent).toEqual({ "cli-codex": 3 });
	});

	it.each(["ready", "unknown"] as const)("selects the only ready Antigravity CLI after a %s scan without subscription metadata", async readiness => {
		const base = createMockHostBridge({ latencyMs: 0 });
		const complete = vi.fn(base.completeOnboarding!);
		const cli = { ...makeReadyCliSnapshot().codingClis[0]!, id: "cli-antigravity", readiness };
		const bridge: LeafDesktopHostBridge = {
			...base, completeOnboarding: complete,
			scanLocalTools: async () => makeScanSnapshot({ codingClis: [cli] }),
			fetchCliModels: async ({ cliId }) => ({
				ok: true, cliId, source: "live", authState: "authenticated",
				defaultModel: null, models: [], cached: false, latencyMs: 1,
			}),
			verifyConnectivity: async () => ({ ok: true, gatewayOk: true, latencyMs: 1, endpointChecked: "", detail: "" }),
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} />);
		expect(await screen.findByRole("radio", { name: /Antigravity/ })).toBeChecked();
		expect(screen.getByRole("checkbox")).toBeChecked();
		expect(container.textContent).not.toContain("并发");
		const launch = container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!;
		expect(launch).toBeEnabled();
		await userEvent.click(launch);
		await waitFor(() => expect(complete.mock.calls[0]?.[0].imports).toMatchObject({
			primaryCodingCliId: cli.id, codingCliIds: [cli.id],
		}));
	});

	it("explains a missing login without making an unchecked tool the primary", async () => {
		const scan = buildScanSnapshotFromLive({ nodes: [] }, { settings: {} }, Date.now(), {
			codingClis: ["cli-antigravity", "cli-codex"].map(id => ({ id, binaryPath: "/bin/" + id, readiness: "unknown" })),
		});
		let signedIn = false;
		const bridge: LeafDesktopHostBridge = {
			...createMockHostBridge({ latencyMs: 0 }),
			scanLocalTools: async () => scan,
			fetchCliModels: async ({ cliId }) => ({
				ok: true, cliId, source: "live", defaultModel: null, models: [], cached: false, latencyMs: 1,
				authState: signedIn && cliId === "cli-codex" ? "authenticated" : "unauthenticated",
			}),
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} />);
		const launch = container.querySelector("[data-onboarding-verify]");
		const login = await screen.findByRole("button", { name: "Codex 登录设置", expanded: false });
		expect(login).not.toHaveAttribute("aria-checked");
		expect(screen.queryByRole("radiogroup")).toBeNull();
		const expectNoPrimary = () => {
			expect(launch).toBeDisabled();
			expect(container.querySelector('input:checked, [role="radio"][aria-checked="true"]')).toBeNull();
			expect(container.querySelector('[data-primary-cli="true"], [data-primary-cli-summary]')).toBeNull();
			const reason = container.querySelector('[data-primary-cli-blocked="unauthenticated"]');
			expect(reason).toHaveTextContent("登录");
			expect(reason).not.toHaveTextContent(/Antigravity|Codex/);
		};
		expectNoPrimary();
		expect(container.querySelector("[data-cli-login-hint]")).toBeNull();
		await userEvent.click(login);
		expectNoPrimary();
		expect(screen.getByRole("button", { name: "Codex 收起设置", expanded: true })).toBe(login);
		expect(login).toHaveTextContent("收起设置");
		const hint = container.querySelector<HTMLElement>('[data-cli-row="cli-codex"] [data-cli-login-hint]')!;
		expect(document.getElementById(login.getAttribute("aria-controls")!)).toContainElement(hint);
		expect(hint).toHaveTextContent("codex login");
		signedIn = true;
		await userEvent.click(hint.querySelector("[data-model-refresh]")!);
		await waitFor(() => expect(launch).toBeEnabled());
		const primary = screen.getByRole("radio", { name: /Codex/ });
		expect(primary).toBeChecked();
		expect(primary).not.toHaveAttribute("aria-expanded");
		expect(screen.getByRole("checkbox", { name: "接入 Codex" })).toBeChecked();
		expect(container.querySelector("[data-primary-cli-blocked]")).toBeNull();
	});

	it("keeps an explicitly unchecked CLI out of the primary slot when the default loses login", async () => {
		let revoked = false;
		const scan = makeReadyCliSnapshot();
		const bridge: LeafDesktopHostBridge = {
			...createMockHostBridge({ latencyMs: 0 }),
			scanLocalTools: async () => ({ ...scan, codingClis: ["cli-antigravity", "cli-codex"].map(id => ({
				...scan.codingClis[0]!, id,
			})) }),
			fetchCliModels: async ({ cliId }) => ({
				ok: true, cliId, source: "live", defaultModel: null, models: [], cached: false, latencyMs: 1,
				authState: revoked && cliId === "cli-codex" ? "unauthenticated" : "authenticated",
				subscriptionType: "pro", accountUsage: availableUsage,
			}),
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} />);
		const agy = await screen.findByRole("checkbox", { name: /接入 Antigravity/ });
		await userEvent.click(agy);
		expect(screen.getByRole("radio", { name: /Codex/ })).toBeChecked();
		revoked = true;
		await userEvent.click(container.querySelector("[data-onboarding-scan]")!);
		await screen.findByRole("button", { name: "Codex 登录设置", expanded: false });
		expect(agy).not.toBeChecked();
		expect(container.querySelector('[data-primary-cli="true"], [data-model-select="cli"]')).toBeNull();
		expect(container.querySelector("[data-primary-cli-blocked]")).toHaveTextContent("设为默认");
		expect(container.querySelector("[data-onboarding-verify]")).toBeDisabled();
		await userEvent.click(agy);
		expect(screen.getByRole("radio", { name: /Antigravity/ })).toBeChecked();
		expect(container.querySelector("[data-primary-cli-blocked]")).toBeNull();
		expect(container.querySelector("[data-onboarding-verify]")).toBeEnabled();
	});

	it.each([
		["cli-codex", "cli-antigravity"],
		["cli-antigravity", "cli-codex"],
	])("keeps rows stable when %s needs login before %s finishes probing", async (first, late) => {
		const slow = deferred<CliModelsProbeResult>();
		const scan = buildScanSnapshotFromLive({ nodes: [] }, { settings: {} }, Date.now(), {
			codingClis: [first, late].map(id => ({ id, binaryPath: "/bin/" + id, readiness: "unknown" })),
		});
		const bridge: LeafDesktopHostBridge = {
			...createMockHostBridge({ latencyMs: 0 }),
			scanLocalTools: async () => scan,
			fetchCliModels: async ({ cliId }) => cliId === late ? slow.promise : {
				ok: true, cliId, source: "live", authState: "unauthenticated",
				defaultModel: null, models: [], cached: false, latencyMs: 1,
			},
		};
		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} />);
		const rows = () => Array.from(container.querySelectorAll<HTMLElement>("[data-cli-row]"), row => row.dataset.cliRow);
		const login = await screen.findByRole("button", { name: /登录设置/, expanded: false });
		expect(container.querySelector("[data-cli-login-hint], [data-primary-cli-blocked]")).toBeNull();
		expect(container.querySelector("[data-onboarding-verify]")).toBeDisabled();
		const order = rows();
		expect(order).toEqual(["cli-antigravity", "cli-codex"]);
		expect(login.tabIndex).toBe(0);
		login.focus();
		await userEvent.keyboard("{ArrowDown}");
		expect(login).toHaveFocus();
		expect(container.querySelector("[data-onboarding-verify]")).toBeDisabled();
		await userEvent.keyboard("{Enter}");
		expect(container.querySelector("[data-cli-login-hint]")).toBeInTheDocument();
		await userEvent.click(login);
		expect(container.querySelector("[data-cli-login-hint]")).toBeNull();
		await act(async () => slow.resolve({
			ok: true, cliId: late, source: "live", authState: "authenticated",
			defaultModel: null, models: [], cached: false, latencyMs: 1700,
		}));
		expect(rows()).toEqual(order);
		expect(container.querySelector("[data-cli-login-hint], [data-primary-cli-blocked]")).toBeNull();
		expect(container.querySelector(`[data-primary-cli-btn="${late}"]`)).toBeChecked();
		expect(container.querySelector("[data-onboarding-verify]")).toBeEnabled();
	});

	it("prefers the first ready tool, honors a manual switch across rescans and falls back to a local model", async () => {
		const user = userEvent.setup();
		const scan = makeRichSnapshot();
		const codingClis = scan.codingClis.map(cli => ({ ...cli, readiness: "ready" as const }));
		const bridge: LeafDesktopHostBridge = {
			...createMockHostBridge({ latencyMs: 0 }), fetchCliModels: undefined,
			scanLocalTools: async () => ({ ...scan, codingClis }),
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} />);
		await waitFor(() => expect(screen.getByRole("radio", { name: /Claude Code/ })).toBeChecked());
		const codex = screen.getByRole("radio", { name: /Codex/ });
		await user.click(codex);
		const rescan = container.querySelector<HTMLButtonElement>("[data-onboarding-scan]")!;
		await user.click(rescan);
		expect(codex).toBeChecked();
		codingClis.length = 0;
		await user.click(rescan);
		expect(screen.getByRole("radio", { name: /Ollama/ })).toBeChecked();
		expect(container.querySelector("[data-onboarding-verify]")).toBeEnabled();
	});

	it("keeps the ready primary pinned when another probe finishes during verification", async () => {
		const base = createMockHostBridge({ latencyMs: 0 });
		const complete = vi.fn(base.completeOnboarding!);
		const scan = makeRichSnapshot();
		const codingClis = scan.codingClis.map((cli, i) => ({ ...cli, readiness: i ? "ready" as const : "unknown" as const }));
		const probe = deferred<CliModelsProbeResult>();
		const verification = deferred<ConnectivityCheckResult>();
		const bridge: LeafDesktopHostBridge = {
			...base, completeOnboarding: complete,
			scanLocalTools: async () => makeScanSnapshot({ codingClis }),
			fetchCliModels: async ({ cliId }) => cliId === "cli-claude-code" ? probe.promise : {
				ok: true, cliId, source: "live", authState: "authenticated",
				defaultModel: null, models: [], cached: false, latencyMs: 1,
			},
			verifyConnectivity: () => verification.promise,
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} />);
		expect(await screen.findByRole("radio", { name: /Codex/ })).toBeChecked();
		await userEvent.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await act(async () => probe.resolve({
			ok: true, cliId: "cli-claude-code", source: "live", authState: "authenticated",
			defaultModel: null, models: [], cached: false, latencyMs: 1,
		}));
		expect(screen.getByRole("radio", { name: /Codex/ })).toBeChecked();
		await act(async () => verification.resolve({ ok: true, gatewayOk: true, latencyMs: 1, endpointChecked: "", detail: "" }));
		await waitFor(() => expect(complete.mock.calls[0]?.[0].imports?.codingCliIds).toEqual(["cli-codex"]));
	});

	it("drops a revoked secondary CLI while the primary is being verified", async () => {
		const base = createMockHostBridge({ latencyMs: 0 });
		const complete = vi.fn(base.completeOnboarding!);
		let revoke!: (result: CliModelsProbeResult) => void;
		let verify!: (result: ConnectivityCheckResult) => void;
		const bridge: LeafDesktopHostBridge = {
			...base, completeOnboarding: complete,
			fetchCliModels: req => req.cliId === "cli-codex" ? new Promise(resolve => { revoke = resolve; }) : base.fetchCliModels!(req),
			verifyConnectivity: () => new Promise(resolve => { verify = resolve; }),
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/Users/example-user/LeafAgent" />);
		const pending = await screen.findByRole("checkbox", { name: "接入 Codex" });
		expect(pending).not.toBeChecked();
		await userEvent.click(pending);
		await userEvent.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await act(async () => revoke({ cliId: "cli-codex", ok: true, source: "live", authState: "unauthenticated",
			defaultModel: null, models: [], cached: false, latencyMs: 1 }));
		await act(async () => verify({ ok: true, gatewayOk: true, latencyMs: 1, endpointChecked: "", detail: "" }));
		await waitFor(() => expect(complete).toHaveBeenCalledOnce());
		expect(complete.mock.calls[0]?.[0].imports?.codingCliIds).toEqual(["cli-claude-code"]);
		expect(complete.mock.calls[0]?.[0].cliMaxConcurrent).not.toHaveProperty("cli-codex");
	});

	it.each([
		{ runtime: "agy-cli", settings: {}, expected: "gemini-4-carbon-high" },
		{ runtime: "agy-cli", settings: { "model.root": "" }, expected: "" },
		{ runtime: "codex-cli", settings: {}, expected: "" },
	])("uses matching status on reopen ($runtime, $settings) without another settings request", async ({ runtime, settings, expected }) => {
		const paths: string[] = [];
		const id = "cli-antigravity";
		const model = "gemini-4-carbon-high";
		const bridge = createGatewayHostBridge({ fetchImpl: async input => {
			const path = new URL(String(input), window.location.href).pathname;
			paths.push(path);
			if (path === "/api/onboarding/status") return jsonRes({
				onboardingCompleted: true, rootRuntime: runtime, providerKind: "local_cli", defaultModel: model,
			});
			if (path === "/api/onboarding/local-tools") return jsonRes({
				ok: true, codingClis: [{ id, readiness: "unknown", binaryPath: "/bin/agy" }],
			});
			if (path === "/api/onboarding/cli-models") return jsonRes({
				ok: true, cliId: id, authState: "authenticated", defaultModel: model, models: [{ id: model }],
			});
			return jsonRes({ nodes: [] });
		} });
		const initialSettings = Promise.resolve({
			...settings, onboardingCompleted: true, "desktop.imports": { codingCliIds: [id], primaryCodingCliId: id },
		});
		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialSettings={initialSettings} />);
		await waitFor(() => expect(container.querySelector('[data-model-select="cli"]')).toHaveValue(expected));
		expect(paths.filter(path => path === "/api/onboarding/status")).toHaveLength(1);
		expect(paths).not.toContain("/api/settings");
	});

	it("preserves an explicit switch back to CLI default when saved settings arrive late", async () => {
		const settings = deferred<Record<string, unknown>>();
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={createMockHostBridge({ latencyMs: 0 })} initialSettings={settings.promise} />);
		const picker = await screen.findByRole("combobox");
		await userEvent.selectOptions(picker, "opus");
		await userEvent.selectOptions(picker, "");
		await act(async () => settings.resolve({
			onboardingCompleted: true, "model.root": "opus",
			"desktop.imports": { codingCliIds: ["cli-claude-code"], primaryCodingCliId: "cli-claude-code" },
		}));
		expect(container.querySelector('[data-model-select="cli"]')).toHaveValue("");
	});

	it("restores saved LM Studio 14b on reopen over Ollama 8b, marks 14b as 当前默认, and resubmits rt-lmstudio / 14b", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const localOnlyScan: NodeScanSnapshot = {
			...makeRichSnapshot(),
			codingClis: [],
			localModels: [
				{
					id: "rt-ollama",
					runtime: "ollama",
					endpoint: "http://127.0.0.1:11434",
					reachable: true,
					models: [
						{ name: "qwen3:8b", sizeBytes: 0, quantization: null, contextLength: null },
						{ name: "qwen3:14b", sizeBytes: 0, quantization: null, contextLength: null },
					],
				},
				{
					id: "rt-lmstudio",
					runtime: "lm_studio",
					endpoint: "http://127.0.0.1:1234",
					reachable: true,
					models: [
						{ name: "qwen3:8b", sizeBytes: 0, quantization: null, contextLength: null },
						{ name: "qwen3:14b", sizeBytes: 0, quantization: null, contextLength: null },
					],
				},
			],
		};
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => localOnlyScan),
			verifyConnectivity: vi.fn(async (req) => ({
				ok: true,
				latencyMs: 10,
				gatewayOk: true,
				endpointChecked: req.baseUrl ?? "http://127.0.0.1:1234/v1",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req: OnboardingCompleteRequest) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "lmstudio" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};
		const initialSettings = Promise.resolve({
			onboardingCompleted: true,
			rootRuntime: "api",
			providerKind: "lmstudio",
			activeProviderKind: "custom",
			providerBaseUrl: "http://127.0.0.1:1234/v1",
			"model.root": "qwen3:14b",
			"desktop.imports": { codingCliIds: [], modelRuntimeIds: ["rt-lmstudio"] },
		});
		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/Users/example-user/LeafAgent" initialSettings={initialSettings} />,
		);

		await waitFor(() => {
			expect(container.querySelector('[data-primary-engine-btn="rt-lmstudio"]')).toHaveAttribute("aria-checked", "true");
		});
		expect(container.querySelector('[data-primary-engine-btn="rt-ollama"]')).toHaveAttribute("aria-checked", "false");
		const lmSelect = container.querySelector<HTMLSelectElement>('[data-local-model-row="rt-lmstudio"] [data-model-select="local_model"]')!;
		expect(lmSelect.value).toBe("qwen3:14b");
		const opt14b = Array.from(lmSelect.options).find((o) => o.value === "qwen3:14b");
		const opt8b = Array.from(lmSelect.options).find((o) => o.value === "qwen3:8b");
		expect(opt14b?.textContent).toContain("当前默认");
		expect(opt8b?.textContent).not.toContain("当前默认");

		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(1));
		expect(completed[0]?.imports?.modelRuntimeIds).toEqual(["rt-lmstudio"]);
		expect(completed[0]?.model).toBe("qwen3:14b");
	});

	it("preserves manually picked local model when clicking already-selected Ollama card or switching local runtimes", async () => {
		const user = userEvent.setup();
		const base = createMockHostBridge({ latencyMs: 0 });
		const localOnlyScan: NodeScanSnapshot = {
			...makeRichSnapshot(),
			codingClis: [],
			localModels: [
				{
					id: "rt-ollama",
					runtime: "ollama",
					endpoint: "http://127.0.0.1:11434",
					reachable: true,
					models: [
						{ name: "qwen3:8b", sizeBytes: 0, quantization: null, contextLength: null },
						{ name: "qwen3:14b", sizeBytes: 0, quantization: null, contextLength: null },
					],
				},
				{
					id: "rt-lmstudio",
					runtime: "lm_studio",
					endpoint: "http://127.0.0.1:1234",
					reachable: true,
					models: [
						{ name: "lm-7b", sizeBytes: 0, quantization: null, contextLength: null },
						{ name: "lm-14b", sizeBytes: 0, quantization: null, contextLength: null },
					],
				},
			],
		};
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => localOnlyScan),
		};
		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		const ollamaSelect = () =>
			container.querySelector<HTMLSelectElement>('[data-local-model-row="rt-ollama"] [data-model-select="local_model"]')!;
		await waitFor(() => expect(ollamaSelect()).not.toBeNull());
		expect(ollamaSelect().value).toBe("qwen3:8b");

		await user.selectOptions(ollamaSelect(), "qwen3:14b");
		expect(ollamaSelect().value).toBe("qwen3:14b");

		// Re-clicking the already-checked Ollama card must NOT reset 14b back to 8b
		await user.click(container.querySelector<HTMLButtonElement>('[data-primary-engine-btn="rt-ollama"]')!);
		expect(ollamaSelect().value).toBe("qwen3:14b");

		// Switching to LM Studio and back to Ollama also preserves Ollama's 14b selection
		await user.click(container.querySelector<HTMLButtonElement>('[data-primary-engine-btn="rt-lmstudio"]')!);
		await user.click(container.querySelector<HTMLButtonElement>('[data-primary-engine-btn="rt-ollama"]')!);
		expect(ollamaSelect().value).toBe("qwen3:14b");
	});

	it("keeps Custom API model when re-clicking active preset and clears API Key input on provider switch", async () => {
		const user = userEvent.setup();
		const base = createMockHostBridge({ latencyMs: 0 });
		const { container } = render(
			<ColdStartOnboardingWizard bridge={base} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		const modelSelect = () => container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
		const apiKeyInput = () => container.querySelector<HTMLInputElement>("[data-apikey-input]")!;

		await user.selectOptions(modelSelect(), "gpt-6.2-sol");
		await user.type(apiKeyInput(), "DEMO-ONLY-OPENAI-KEY");
		expect(modelSelect().value).toBe("gpt-6.2-sol");
		expect(apiKeyInput().value).toBe("DEMO-ONLY-OPENAI-KEY");

		// Re-clicking already-selected "OpenAI 兼容协议" must NOT clear gpt-6.2-sol or the key
		await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="openai"]')!);
		expect(modelSelect().value).toBe("gpt-6.2-sol");
		expect(apiKeyInput().value).toBe("DEMO-ONLY-OPENAI-KEY");

		// Switching to DeepSeek must clear the previous provider's API Key input and reset model
		await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="deepseek"]')!);
		expect(modelSelect().value).toBe("");
		expect(apiKeyInput().value).toBe("");

		// Switching from DeepSeek to Ollama must also clear the DeepSeek API Key input
		await user.type(apiKeyInput(), "DEMO-ONLY-DEEPSEEK-KEY");
		expect(apiKeyInput().value).toBe("DEMO-ONLY-DEEPSEEK-KEY");
		await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="ollama"]')!);
		expect(apiKeyInput().value).toBe("");
	});

	it("prefers an authenticated coding CLI over saved LM Studio when codingCliIds is empty, while honoring late-settings user overrides", async () => {
		const user = userEvent.setup();
		const base = createMockHostBridge({ latencyMs: 0 });
		const snapWithCliAndLocals: NodeScanSnapshot = {
			...makeRichSnapshot(),
			localModels: [
				{
					id: "rt-ollama",
					runtime: "ollama",
					endpoint: "http://127.0.0.1:11434",
					reachable: true,
					models: [
						{ name: "qwen3:8b", sizeBytes: 0, quantization: null, contextLength: null },
						{ name: "qwen3:14b", sizeBytes: 0, quantization: null, contextLength: null },
					],
				},
				{
					id: "rt-lmstudio",
					runtime: "lm_studio",
					endpoint: "http://127.0.0.1:1234",
					reachable: true,
					models: [
						{ name: "qwen3:8b", sizeBytes: 0, quantization: null, contextLength: null },
						{ name: "qwen3:14b", sizeBytes: 0, quantization: null, contextLength: null },
					],
				},
			],
		};
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => snapWithCliAndLocals),
			getOnboardingStatus: vi.fn(async () => ({
				configured: true,
				onboardingCompleted: true,
				rootRuntime: "api",
				providerKind: "custom" as const,
				providerBaseUrl: "http://127.0.0.1:1234/v1",
				configuredRuntimeCount: 1,
				configuredModels: ["qwen3:14b"],
				workspaceDir: "/Users/example-user/LeafAgent",
				platform: "macos" as const,
			})),
		};

		// 1) Empty codingCliIds must not let saved LM Studio hijack an authenticated ready CLI.
		const initialSettings = Promise.resolve({
			onboardingCompleted: true,
			"desktop.imports": { codingCliIds: [], modelRuntimeIds: ["rt-lmstudio"] },
		});
		const first = render(<ColdStartOnboardingWizard bridge={bridge} initialSettings={initialSettings} />);
		await waitFor(() => {
			expect(first.container.querySelector('[data-primary-engine-btn="cli-claude-code"]')).toHaveAttribute("aria-checked", "true");
		});
		first.unmount();

		// 2) Late initialSettings must NOT overwrite a manual switch to Ollama 14b
		const lateSettings = deferred<Record<string, unknown>>();
		const localOnlyBridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => ({ ...snapWithCliAndLocals, codingClis: [] })),
		};
		const second = render(
			<ColdStartOnboardingWizard
				bridge={localOnlyBridge}
				initialWorkspaceDir="/Users/example-user/LeafAgent"
				initialSettings={lateSettings.promise}
			/>,
		);
		const ollamaSelect = () =>
			second.container.querySelector<HTMLSelectElement>(
				'[data-local-model-row="rt-ollama"] [data-model-select="local_model"]',
			)!;
		await waitFor(() => expect(ollamaSelect()).not.toBeNull());
		await user.selectOptions(ollamaSelect(), "qwen3:14b");
		await act(async () =>
			lateSettings.resolve({
				onboardingCompleted: true,
				rootRuntime: "api",
				providerKind: "lmstudio",
				providerBaseUrl: "http://127.0.0.1:1234/v1",
				"model.root": "qwen3:8b",
				"desktop.imports": { codingCliIds: [], modelRuntimeIds: ["rt-lmstudio"] },
			}),
		);
		expect(second.container.querySelector('[data-primary-engine-btn="rt-ollama"]')).toHaveAttribute("aria-checked", "true");
		expect(ollamaSelect().value).toBe("qwen3:14b");
	});

	it("uses all applicable windows for a subscription and only one available agy group is needed", () => {
		const probe: CliModelsProbeResult = {
			ok: true, cliId: "cli-codex", authState: "authenticated", source: "live",
			subscriptionType: "pro", defaultModel: null, models: [], cached: false, latencyMs: 1,
			accountUsage: { rateLimited: false, windows: [{ label: "5h", usedRatio: 1 }, { label: "7d", usedRatio: 0.2 }] },
		};
		expect(hasCliSubscription(probe)).toBe(false);
		expect(hasCliSubscription({ ...probe, subscriptionType: "free", accountUsage: availableUsage })).toBe(false);
		const scope = { kind: "models" as const, name: "Gemini Models" };
		const windows = probe.accountUsage!.windows.map(w => ({ ...w, scope }));
		const agy = { ...probe, cliId: "cli-antigravity", subscriptionType: "Google AI Ultra", accountUsage: { rateLimited: false, windows } };
		expect(hasCliSubscription(agy)).toBe(false);
		windows.push({ label: "Weekly Limit", usedRatio: 0.1, scope: { ...scope, name: "Claude and GPT models" } });
		expect(hasCliSubscription(agy)).toBe(true);
	});

	it("requires paid usage for automatic secondary selection and distinguishes credits from subscription windows", async () => {
		const scan = makeReadyCliSnapshot();
		const bridge: LeafDesktopHostBridge = {
			...createMockHostBridge({ latencyMs: 0 }),
			scanLocalTools: async () => ({ ...scan, codingClis: ["cli-claude-code", "cli-codex", "cli-devin", "cli-antigravity"].map(id => ({
				...scan.codingClis[0]!, id,
			})) }),
			fetchCliModels: async ({ cliId }) => ({
				ok: true, cliId, source: "live", authState: "authenticated",
				subscriptionType: cliId === "cli-antigravity" ? "Google AI Ultra" : "pro",
				accountUsage: cliId === "cli-devin" ? undefined : cliId === "cli-antigravity" ? availableUsage : {
					rateLimited: cliId !== "cli-codex", windows: [{ label: "5h", usedRatio: 1 }],
					credits: { available: cliId === "cli-codex", balance: cliId === "cli-codex" ? "62287" : "0" },
				},
				defaultModel: null, models: [], cached: false, latencyMs: 1,
			}),
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/Users/example-user/LeafAgent" />);
		await screen.findByText("Claude Code");
		expect(screen.getByRole("checkbox", { name: "接入 Claude Code" })).not.toBeChecked();
		expect(screen.getByRole("checkbox", { name: "接入 Devin" })).not.toBeChecked();
		expect(screen.getByRole("checkbox", { name: "接入 Devin" })).toBeEnabled();
		expect(screen.getByRole("checkbox", { name: "接入 Codex" })).toBeChecked();
		expect(container.querySelector('[data-cli-row="cli-antigravity"] input')).toBeChecked();
		expect(container.textContent).toContain("62287 Credits");
		expect(container.textContent).toContain("剩余 75%");
	});

	it("does not auto-connect CLIs until authentication and quota are verified", async () => {
		const base = createMockHostBridge({ latencyMs: 0 });
		const scan = makeScanSnapshot({
			codingClis: ["cli-claude-code", "cli-codex"].map((id) => ({
				id,
				name: id === "cli-claude-code" ? "Claude Code" : "Codex CLI",
				binaryPath: "/usr/local/bin/" + id,
				version: "1.0.0",
				readiness: "ready" as const,
				credential: { kind: "file" as const, locator: "local credential", uploaded: false },
				alreadyImported: false,
			})),
		});
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: async () => scan,
			fetchCliModels: async ({ cliId }) => ({
				ok: true,
				cliId,
				source: "live" as const,
				authState: cliId === "cli-claude-code" ? "unknown" as const : "authenticated" as const,
				accountUsage: { rateLimited: cliId === "cli-codex", windows: [{ label: "5h", usedRatio: 1 }] },
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 1,
			}),
		};
		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/Users/example-user/LeafAgent" />);
		await screen.findByText("Claude Code");
		await waitFor(() => expect(container.querySelectorAll('[data-cli-readiness="unknown"], [data-cli-readiness="unsupported"]').length).toBeGreaterThan(0));
		expect(screen.getByRole("checkbox", { name: "接入 Claude Code" })).not.toBeChecked();
		expect(screen.getByRole("checkbox", { name: "接入 Codex" })).not.toBeChecked();
		expect(container.querySelector("[data-onboarding-verify]")).toBeDisabled();
	});

	it("connects only available tools and moves the default while preserving per-CLI recommendations", async () => {
		const user = userEvent.setup();
		const base = createMockHostBridge({ latencyMs: 0 });
		const complete = vi.fn(base.completeOnboarding!);
		const scan = makeReadyCliSnapshot();
		const bridge: LeafDesktopHostBridge = {
			...base, completeOnboarding: complete,
			scanLocalTools: async () => ({ ...scan, codingClis: ["cli-claude-code", "cli-codex", "cli-devin", "cli-kimi", "cli-opencode"].map(id => ({
				...scan.codingClis[0]!, id,
			})) }),
			fetchCliModels: async ({ cliId }) => ({
				ok: true, cliId, source: "live", authState: "authenticated",
				subscriptionType: cliId === "cli-devin" ? "Free" : "pro",
				accountUsage: cliId === "cli-devin" ? undefined : availableUsage,
				subscriptionExpiresAt: cliId === "cli-kimi" ? "2001-01-01" : undefined,
				models: cliId === "cli-opencode" ? [{ id: "a", source: "live", disabledReason: "quota" }] : [],
				defaultModel: null, cached: false, latencyMs: 1,
			}),
			verifyConnectivity: async () => ({ ok: true, gatewayOk: true, latencyMs: 1, endpointChecked: "", detail: "" }),
		};
		const { container } = renderAdvanced(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/Users/example-user/LeafAgent" />);
		await screen.findByText("Claude Code");
		const claude = screen.getByRole("checkbox", { name: "接入 Claude Code" });
		const codex = screen.getByRole("checkbox", { name: "接入 Codex" });
		expect(claude).toBeChecked();
		expect(codex).toBeChecked();
		expect(screen.getAllByRole("checkbox", { checked: false })).toHaveLength(3);
		await user.click(claude);
		expect(codex).toBeDisabled();
		expect(screen.getByRole("radio", { name: /Codex/ })).toBeChecked();
		await user.click(claude);
		expect(screen.getByRole("radio", { name: /Codex/ })).toBeChecked();
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(complete).toHaveBeenCalledOnce());
		expect(complete.mock.calls[0]?.[0].cliMaxConcurrent).toEqual({ "cli-codex": 6, "cli-claude-code": 3 });
		expect(complete.mock.calls[0]?.[0].imports?.codingCliIds).toEqual(["cli-codex", "cli-claude-code"]);
	});

	it.each([["pro", 3], ["max", 4]] as const)(
		"saves the per-CLI recommendation for %s without overriding the runner ceiling",
		async (subscriptionType, expected) => {
			const base = createMockHostBridge({ latencyMs: 0 });
			const complete = vi.fn(base.completeOnboarding!);
			const bridge: LeafDesktopHostBridge = {
				...base, completeOnboarding: complete, scanLocalTools: async () => makeReadyCliSnapshot(),
				fetchCliModels: async ({ cliId }) => ({
					ok: true, cliId, source: "live", authState: "authenticated", subscriptionType, accountUsage: availableUsage,
					defaultModel: "sonnet", models: [], cached: false, latencyMs: 1,
				}),
				verifyConnectivity: async () => ({ ok: true, gatewayOk: true, latencyMs: 1, endpointChecked: "", detail: "" }),
			};
			const { container } = renderAdvanced(
				<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
			);
			await screen.findByText("Claude Code");
			expect(container.querySelector("[data-concurrency-limit]")).toBeNull();
			await userEvent.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
			await waitFor(() => expect(complete).toHaveBeenCalledOnce());
			expect(complete.mock.calls[0]?.[0].maxConcurrent).toBeUndefined();
			expect(complete.mock.calls[0]?.[0].plan).toBe(subscriptionType);
			expect(complete.mock.calls[0]?.[0].cliMaxConcurrent).toEqual({ "cli-claude-code": expected });
		},
	);

	it("lets the user pick Ollama as primary engine and select a non-first local model instead of hardcoding models[0]", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeRichSnapshot()),
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 15,
				gatewayOk: true,
				endpointChecked: "http://127.0.0.1:11434/v1",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "ollama" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = renderAdvanced(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		// Select Ollama radio card
		const ollamaBtn = await screen.findByRole("radio", { name: /Ollama/ });
		await user.click(ollamaBtn);

		// Dropdown displays BOTH real scanned models and lets user pick the 2nd one
		const localSelect = container.querySelector<HTMLSelectElement>('[data-model-select="local_model"]')!;
		expect(localSelect.value).toBe("qwen3:14b");
		await user.selectOptions(localSelect, "deepseek-r1:32b");
		expect(localSelect.value).toBe("deepseek-r1:32b");

		// Launch submits Ollama with chosen model, explicit maxConcurrent=1, and empty codingCliIds
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(completed).toHaveLength(1);
		expect(completed[0]?.model).toBe("deepseek-r1:32b");
		expect(container.querySelector("[data-concurrency-limit]")).toBeNull();
		expect(completed[0]?.maxConcurrent).toBe(1);
		expect(completed[0]?.imports?.modelRuntimeIds).toEqual(["rt-ollama"]);
		expect(completed[0]?.imports?.codingCliIds).toEqual([]);
	});

	it("sends explicit maxConcurrent=1 when reconfiguring dual-CLI (8) to Ollama, and clears CLI grants on custom_api", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeRichSnapshot()),
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 12,
				gatewayOk: true,
				endpointChecked: "http://127.0.0.1:11434/v1",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req: OnboardingCompleteRequest) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: (req.mode === "custom_api" ? "openai" : "ollama") as "openai" | "ollama",
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const initialSettings = Promise.resolve({
			onboardingCompleted: true,
			rootRuntime: "codex-cli",
			"desktop.imports": { codingCliIds: ["cli-codex", "cli-claude-code"], primaryCodingCliId: "cli-codex" },
			cliMaxConcurrent: { "cli-codex": 4, "cli-claude-code": 4 },
			maxConcurrent: 8,
		});

		const { container, unmount } = renderAdvanced(
			<ColdStartOnboardingWizard
				bridge={bridge}
				platform="macos"
				initialWorkspaceDir="/Users/example-user/LeafAgent"
				initialSettings={initialSettings}
			/>,
		);

		// Switch to Ollama
		const ollamaBtn = await screen.findByRole("radio", { name: /Ollama/ });
		await user.click(ollamaBtn);
		expect(container.querySelector("[data-concurrency-limit]")).toBeNull();
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(1));
		expect(completed[0]?.maxConcurrent).toBe(1);
		expect(completed[0]?.cliMaxConcurrent).toBeUndefined();
		expect(completed[0]?.imports?.codingCliIds).toEqual([]);
		expect(completed[0]?.imports?.modelRuntimeIds).toEqual(["rt-ollama"]);

		// Switch to Custom API (remote default = 3)
		await user.click(container.querySelector<HTMLButtonElement>('[data-mode-tab="custom_api"]')!);
		expect(container.querySelector("[data-concurrency-limit]")).toBeNull();
		await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-test-key");
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(2));
		expect(completed[1]?.mode).toBe("custom_api");
		expect(completed[1]?.maxConcurrent).toBe(3);
		expect(completed[1]?.cliMaxConcurrent).toBeUndefined();

		// Switching Custom API preset to loopback Ollama submits maxConcurrent = 1 without typing
		await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="ollama"]')!);
		expect(container.querySelector("[data-concurrency-limit]")).toBeNull();
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(3));
		expect(completed[2]?.mode).toBe("custom_api");
		expect(completed[2]?.maxConcurrent).toBe(1);

		// buildOnboardingSettingsPatch for custom_api MUST explicitly write desktop.imports.codingCliIds = []
		const customPatch = buildOnboardingSettingsPatch({
			workspaceDir: "/Users/example-user/LeafAgent",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "https://api.openai.com/v1",
			maxConcurrent: 2,
		});
		expect(customPatch["desktop.imports"]).toEqual({ codingCliIds: [], modelRuntimeIds: [] });
		expect(customPatch.maxConcurrent).toBe(2);
		expect(customPatch.cliMaxConcurrent).toBeUndefined();

		// Custom API clears both CLI and local model imports.
		const customWithImports = buildOnboardingSettingsPatch({
			workspaceDir: "/Users/example-user/LeafAgent",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "https://api.openai.com/v1",
			imports: {
				codingCliIds: ["cli-codex"],
				primaryCodingCliId: "cli-codex",
				modelRuntimeIds: ["rt-ollama"],
			},
		});
		expect(customWithImports["desktop.imports"]).toEqual({
			codingCliIds: [],
			modelRuntimeIds: [],
		});
		expect(customWithImports["desktop.tier2Enabled"]).toBe(false);
		expect(readCliConcurrency({ ...customPatch, cliMaxConcurrent: { "cli-codex": 4 } }).tools).toEqual([]);
		unmount();
	});

	it("matches Gateway concurrency defaults for exact provider IDs and loopback endpoints", () => {
		for (const providerKind of ["ollama", "lmstudio"]) {
			expect(readCliConcurrency({ providerKind }).defaultLimit).toBe(1);
		}
		for (const providerKind of ["lm_studio", "lm-studio", "rt-ollama", "OLLAMA", "vllm", "custom"]) {
			expect(readCliConcurrency({ providerKind, providerBaseUrl: "https://relay.example:11434/v1" }).defaultLimit).toBe(3);
		}
		expect(readCliConcurrency({ providerKind: "custom", providerBaseUrl: "http://localhost:8000/v1" }).defaultLimit).toBe(1);
	});

	it("fetches real upstream models in-place in Custom API mode via 测试并拉取模型 and eliminates 0600 / 30 秒 jargon", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			verifyConnectivity: vi.fn(async () =>
				Object.assign(
					{
						ok: true,
						latencyMs: 120,
						gatewayOk: true,
						endpointChecked: "https://api.openai.com/v1/models",
						detail: "ok",
					},
					{ providerOk: true, models: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"] },
				),
			),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "openai" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = renderAdvanced(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		expect(container.textContent).not.toContain("0600");
		expect(container.textContent).not.toContain("30 秒");
		expect(container.textContent).not.toContain("2 秒验证");
		// On macOS, workspace hint should not clutter with Windows C:\ example
		await user.click(screen.getByRole("button", { name: "快捷路径" }));
		expect(container.textContent).not.toContain("C:\\Users\\");

		await user.type(screen.getByLabelText(/^API Key/), "sk-test-1234567890");
		await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);

		// Inline status reports live fetched model count and populates dropdown
		expect(await screen.findByText(/已连通（120 ms），获取到 3 个可用模型/)).toBeInTheDocument();
		const apiSelect = container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
		expect(apiSelect.value).toBe("gpt-4.1");
		await user.selectOptions(apiSelect, "o4-mini");

		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(completed).toHaveLength(1);
		expect(completed[0]?.mode).toBe("custom_api");
		expect(completed[0]?.model).toBe("o4-mini");
	});
});

it.each([
	{ mode: "local_tools", models: ["qwen3:14b"], expected: "qwen3:14b" },
	{ mode: "custom_api", models: ["gpt-4.1-mini"], expected: "gpt-4.1-mini" },
	{ mode: "custom_api", models: ["gpt-4.1-mini", "gpt-4o"], expected: "gpt-4o" },
])("locks the verified workspace and submits $expected for $mode", async ({ mode, models, expected }) => {
	const user = userEvent.setup();
	const base = createMockHostBridge({ latencyMs: 0 });
	let finish!: () => void;
	const pending = new Promise<void>((resolve) => { finish = resolve; });
	const verifyConnectivity = vi.fn(async () => {
		await pending;
		return { ok: true, gatewayOk: true, latencyMs: 1, endpointChecked: "test", detail: "ok", models };
	});
	const completeOnboarding = vi.fn(base.completeOnboarding!);
	const onComplete = vi.fn();
	const bridge = {
		...base,
		scanLocalTools: async () => makeRichSnapshot(),
		pickWorkspaceDirectory: async () => "/Users/demo/B",
		verifyConnectivity,
		completeOnboarding,
	};
	const { container } = renderAdvanced(
		<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/demo/A" onComplete={onComplete} />,
	);
	const ollama = await screen.findByRole("radio", { name: /Ollama/ });
	if (mode === "local_tools") await user.click(ollama);
	else {
		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		await user.type(screen.getByLabelText(/^API Key/), "sk-test-1234567890");
	}
	const input = container.querySelector<HTMLInputElement>("[data-workspace-input]")!;
	await user.click(input);
	await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
	expect(verifyConnectivity).toHaveBeenCalledOnce();
	expect(input).toBeDisabled();
	expect(screen.getByRole("button", { name: "更换目录" })).toBeDisabled();
	expect(container.querySelector("[data-workspace-bar] .ldk-preset-btn")).toBeDisabled();
	await user.type(input, "B");
	expect(input.value).toBe("/Users/demo/A");
	finish();
	await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
	expect(completeOnboarding).toHaveBeenCalledWith(expect.objectContaining({ mode, workspaceDir: input.value, model: expected }));
	expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ workspaceDir: input.value }));
});

it("waits for a pending native workspace picker before verifying the selected path", async () => {
	const user = userEvent.setup();
	const base = createMockHostBridge({ latencyMs: 0 });
	let select!: (path: string) => void;
	const picked = new Promise<string>((resolve) => { select = resolve; });
	const verifyConnectivity = vi.fn(base.verifyConnectivity!);
	const bridge = {
		...base,
		scanLocalTools: async () => makeRichSnapshot(),
		pickWorkspaceDirectory: () => picked,
		verifyConnectivity,
	};
	const { container } = renderAdvanced(
		<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/demo/A" />,
	);
	await user.click(await screen.findByRole("radio", { name: /Ollama/ }));
	const launch = container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!;
	await user.click(screen.getByRole("button", { name: "更换目录" }));
	expect(launch).toBeDisabled();
	select("/Users/demo/B");
	await waitFor(() => expect(launch).toBeEnabled());
	await user.click(launch);
	expect(verifyConnectivity).toHaveBeenCalledWith(expect.objectContaining({ workspaceDir: "/Users/demo/B" }));
});

describe("Onboarding P1 fixes", () => {
	const originalClipboard = navigator.clipboard;
	const originalExecCommand = document.execCommand;

	afterEach(() => {
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: originalClipboard,
		});
		Object.defineProperty(document, "execCommand", {
			configurable: true,
			value: originalExecCommand,
		});
	});

	describe("1. Custom API preset switching resets model selection cleanly", () => {
		it("resets selected or auto-fetched customModel when switching presets so stale models never leak across providers", async () => {
			const user = userEvent.setup();
			const verifyCalls: ConnectivityCheckRequest[] = [];
			const base = createMockHostBridge({ latencyMs: 0 });
			const bridge: LeafDesktopHostBridge = {
				...base,
				verifyConnectivity: vi.fn(async (req) => {
					verifyCalls.push(req);
					if (req.baseUrl?.includes("11434")) {
						return Object.assign(
							{
								ok: true,
								latencyMs: 14,
								gatewayOk: true,
								endpointChecked: "http://127.0.0.1:11434/v1/models",
								detail: "ok",
							},
							{ providerOk: true, models: ["qwen3:14b", "llama3.3"] },
						);
					}
					return Object.assign(
						{
							ok: true,
							latencyMs: 25,
							gatewayOk: true,
							endpointChecked: `${req.baseUrl}/models`,
							detail: "ok",
						},
						{ providerOk: true, models: ["claude-sonnet-4-5", "claude-opus-4-1"] },
					);
				}),
				completeOnboarding: vi.fn(async (req) => ({
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "anthropic" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				})),
			};

			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
			);

			await user.click(screen.getByRole("tab", { name: /自定义 API/ }));

			// 1) Pick an OpenAI model
			const select = () => container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
			await user.selectOptions(select(), "gpt-6.2-sol");
			expect(select().value).toBe("gpt-6.2-sol");

			// 2) Switch to Anthropic -> model resets to "" (auto default) and does NOT drop into custom input with "gpt-6.2-sol"
			await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="anthropic"]')!);
			expect(select().value).toBe("");
			expect(container.querySelector("[data-model-input]")).toBeNull();

			// 3) Switch to Ollama, fetch live models (auto-fills qwen3:14b), then switch to Gemini -> resets to ""
			await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="ollama"]')!);
			await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);
			expect(await screen.findByText(/获取到 2 个可用模型/)).toBeInTheDocument();
			expect(select().value).toBe("qwen3:14b");

			await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="gemini"]')!);
			expect(select().value).toBe("");
			expect(container.querySelector("[data-model-input]")).toBeNull();

			// 4) Switch to Anthropic and submit without picking a model -> verifyConnectivity receives model: undefined (not qwen3:14b / gpt-4.1)
			await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="anthropic"]')!);
			await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-ant-" + "test-key");
			await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
			const lastCall = verifyCalls.at(-1);
			expect(lastCall?.protocol).toBe("anthropic");
			expect(lastCall?.model).toBeUndefined();
		});

		it("ignores stale in-flight 测试并拉取模型 responses after user switches to another preset", async () => {
			const user = userEvent.setup();
			let resolveOpenAiFetch!: (res: ConnectivityCheckResult) => void;
			const base = createMockHostBridge({ latencyMs: 0 });
			const bridge: LeafDesktopHostBridge = {
				...base,
				verifyConnectivity: vi.fn(
					() =>
						new Promise<ConnectivityCheckResult>((resolve) => {
							resolveOpenAiFetch = resolve;
						}),
				),
			};

			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
			);

			await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
			await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-test-openai-key");
			await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);
			// Switch preset while OpenAI fetch is still in flight
			await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="anthropic"]')!);

			resolveOpenAiFetch(
				Object.assign(
					{
						ok: true,
						latencyMs: 50,
						gatewayOk: true,
						endpointChecked: "https://api.openai.com/v1/models",
						detail: "ok",
					},
					{ providerOk: true, models: ["gpt-4.1", "o3"] },
				),
			);

			await waitFor(() => {
				const select = container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
				expect(select.value).toBe("");
				expect(container.querySelector("[data-api-test-status]")).toBeNull();
			});
		});
	});

	describe("2. Browser/Gateway CLI preflight & L1 wizard gating", () => {
		it("keeps inconclusive host probes selectable without claiming ready or requiring login", async () => {
			const ids = ["cli-codex", "cli-claude-code", "cli-antigravity"];
			const scan = buildScanSnapshotFromLive({ nodes: [] }, { settings: {} }, Date.now(), {
				codingClis: ids.map((id) => ({ id, binaryPath: "/bin/" + id, readiness: "unknown" })),
			});
			expect(scan.codingClis.map((c) => c.readiness)).toEqual(ids.map(() => "unknown"));
			const bridge = createMockHostBridge();
			bridge.scanLocalTools = async () => scan;
			bridge.fetchCliModels = async ({ cliId }) => ({
				ok: true, cliId, source: "curated", authState: "unknown", timedOut: true,
				models: [], defaultModel: null, latencyMs: 1, cached: false,
			});
			const { container } = render(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/Users/example-user/LeafAgent" />);
			await waitFor(() => expect(container.querySelectorAll('[data-cli-readiness="unknown"]')).toHaveLength(3));
			expect(screen.queryByRole("radio")).toBeNull();
			const codex = screen.getByRole("checkbox", { name: "接入 Codex" });
			expect(codex).not.toBeChecked();
			expect(screen.getByRole("button", { name: /开始使用/ })).toBeDisabled();
			await userEvent.click(codex);
			expect(screen.getByRole("button", { name: /开始使用/ })).toBeEnabled();
		});

		it("runGatewayConnectivityCheck probes /api/onboarding/cli-models and blocks unauthenticated, unsupported, and not_found CLIs", async () => {
			let cliProbePayload: Record<string, unknown> = {
				ok: true,
				cliId: "cli-claude-code",
				source: "curated",
				authState: "unauthenticated",
				installationState: "available",
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 12,
			};
			const probedBodies: Array<Record<string, unknown>> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/healthz")) return jsonRes({ ok: true });
				if (url.endsWith("/api/onboarding/cli-models")) {
					probedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
					return jsonRes(cliProbePayload);
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });

			// Case A: unauthenticated Claude Code -> fails closed with `claude auth login`
			const unauth = await bridge.verifyConnectivity!({
				workspaceDir: "/Users/example-user/LeafAgent",
				mode: "local_tools",
				selectedCliIds: ["cli-claude-code"],
				selectedModelRuntimeIds: [],
			});
			expect(unauth.ok).toBe(false);
			expect(unauth.gatewayOk).toBe(true);
			expect(unauth.detail).toContain("Claude Code");
			expect(unauth.detail).toContain("claude auth login");
			expect(unauth.detail).not.toContain("`claude login`");
			expect(probedBodies.at(-1)).toMatchObject({ cliId: "cli-claude-code", refresh: true });

			// Case B: unsupported CLI version -> fails closed with upgrade note
			cliProbePayload = {
				ok: true,
				cliId: "cli-opencode",
				source: "curated",
				authState: "unknown",
				installationState: "unsupported",
				installationCode: "version_unsupported",
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 9,
				note: "当前 CLI 版本不满足最低要求，请升级后重试",
			};
			const unsupported = await bridge.verifyConnectivity!({
				workspaceDir: "/Users/example-user/LeafAgent",
				mode: "local_tools",
				selectedCliIds: ["cli-opencode"],
				selectedModelRuntimeIds: [],
			});
			expect(unsupported.ok).toBe(false);
			expect(unsupported.gatewayOk).toBe(true);
			expect(unsupported.detail).toContain("版本不满足最低要求");

			// Case C: not_found CLI -> fails closed
			cliProbePayload = {
				ok: true,
				cliId: "cli-codex",
				source: "curated",
				authState: "unknown",
				installationState: "not_found",
				defaultModel: null,
				models: [],
				cached: false,
				latencyMs: 6,
			};
			const missing = await bridge.verifyConnectivity!({
				workspaceDir: "/Users/example-user/LeafAgent",
				mode: "local_tools",
				selectedCliIds: ["cli-codex"],
				selectedModelRuntimeIds: [],
			});
			expect(missing.ok).toBe(false);
			expect(missing.detail).toContain("未找到 Codex CLI");

			// Case D: authenticated CLI -> passes
			cliProbePayload = {
				ok: true,
				cliId: "cli-claude-code",
				source: "live",
				authState: "authenticated",
				installationState: "available",
				defaultModel: "sonnet",
				models: [{ id: "sonnet", isDefault: true, source: "live" }],
				cached: false,
				latencyMs: 11,
			};
			const ready = await bridge.verifyConnectivity!({
				workspaceDir: "/Users/example-user/LeafAgent",
				mode: "local_tools",
				selectedCliIds: ["cli-claude-code"],
				selectedModelRuntimeIds: [],
			});
			expect(ready.ok).toBe(true);
			expect(ready.detail).toContain("Claude Code 已就绪");

			cliProbePayload = { ...cliProbePayload, subscriptionExpiresAt: new Date(Date.now() - 60_000).toISOString() };
			const expired = await bridge.verifyConnectivity!({
				workspaceDir: "/Users/example-user/LeafAgent", mode: "local_tools", selectedCliIds: ["cli-claude-code"],
			});
			expect(expired.ok).toBe(false);
			expect(expired.detail).toContain("订阅已过期");

			cliProbePayload = { ...cliProbePayload, authState: "unknown", timedOut: true };
			const retry = await bridge.verifyConnectivity!({
				workspaceDir: "/Users/example-user/LeafAgent", mode: "local_tools", selectedCliIds: ["cli-claude-code"],
			});
			expect(retry).toMatchObject({ ok: false, gatewayOk: true, providerOk: false });
			expect(retry.detail).toContain("暂未确认");
			expect(probedBodies.at(-1)?.refresh).toBe(true);
		});

		it("gives agy 90s and accepts a live memory hit only on the final preflight", async () => {
			let cacheSource = "memory";
			const bodies: unknown[] = [];
			const fetchImpl: typeof fetch = async (input, init) => {
				if (String(input).endsWith("/healthz")) return jsonRes({ ok: true });
				bodies.push(JSON.parse(String(init?.body)));
				return jsonRes({
					ok: true, cliId: "cli-antigravity", source: "live",
					authState: "authenticated", cached: true, cacheSource,
				});
			};
			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
			const request = { workspaceDir: "/workspace", mode: "local_tools" as const, selectedCliIds: ["cli-antigravity"] };
			expect((await bridge.verifyConnectivity!(request)).ok).toBe(true);
			expect(bodies[0]).toMatchObject({ cliId: "cli-antigravity", refresh: true, preflight: true, timeoutMs: 90_000 });
			cacheSource = "disk";
			expect((await bridge.verifyConnectivity!(request)).ok).toBe(false);
		});

		it("distinguishes missing Pi host dependencies from a CLI that needs upgrading", async () => {
			const snapshot = makeScanSnapshot({
				codingClis: [{
					id: "cli-pi", name: "Pi CLI", binaryPath: "/bin/pi", version: "1.4.0",
					readiness: "ready", credential: null, alreadyImported: false,
				}],
			});
			let installationCode = "dependency_missing";
			const bridge: LeafDesktopHostBridge = {
				...createMockHostBridge({ latencyMs: 0 }),
				scanLocalTools: async () => snapshot,
				startCliAction: vi.fn(),
				fetchCliModels: async () => ({
					ok: true, cliId: "cli-pi", source: "curated", authState: "unknown",
					installationState: "unsupported", installationCode, defaultModel: null,
					models: [], cached: false, latencyMs: 10,
				}),
			};
			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/workspace" />,
			);
			const scan = await screen.findByRole("button", { name: /重新扫描/ });
			await act(async () => scan.click());
			const badge = await screen.findByText("缺少运行组件");
			const summary = "当前运行环境缺少内置适配依赖，无需升级本机 CLI";
			expect(badge).toHaveAttribute("title", summary);
			const row = container.querySelector('[data-cli-row="cli-pi"]')!;
			expect(row).toHaveTextContent(summary);
			expect(row).not.toHaveTextContent(/不兼容|一键升级 CLI|请升级/);
			expect(row.querySelector("[data-cli-install-btn]")).toBeNull();
			expect(row.querySelector("[data-primary-cli-btn]")).toBeDisabled();

			installationCode = "version_unsupported";
			await act(async () => row.querySelector<HTMLButtonElement>("[data-cli-recheck]")!.click());
			expect(await screen.findByRole("button", { name: "一键升级 CLI" })).toBeEnabled();
			expect(row).toHaveTextContent("需升级");
		});

		it("blocks unsupported L1 CLI cards from selection/launch and unlocks cleanly after recheck succeeds", async () => {
			const user = userEvent.setup();
			const snapshot: NodeScanSnapshot = makeScanSnapshot({
				nodeId: "node-unsupported-only",
				nodeName: "MacBook Pro",
				scannedAt: "2026-12-19T04:10:00.000Z",
				scanLatencyMs: 20,
				codingClis: [
					{
						id: "cli-opencode",
						name: "OpenCode",
						binaryPath: "/usr/local/bin/opencode",
						version: "0.1.0",
						readiness: "needs_sign_in",
						credential: null,
						alreadyImported: false,
					},
				],
			});

			let upgraded = false;
			const base = createMockHostBridge({ latencyMs: 0 });
			const bridge: LeafDesktopHostBridge = {
				...base,
				scanLocalTools: vi.fn(async () => snapshot),
				fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> =>
					upgraded
						? {
								ok: true,
								cliId: "cli-opencode",
								source: "live",
								authState: "authenticated",
								installationState: "available",
								version: "1.4.0",
								defaultModel: "claude-sonnet-4-5",
								models: [{ id: "claude-sonnet-4-5", isDefault: true, source: "live" }],
								cached: false,
								latencyMs: 15,
							}
						: {
								ok: true,
								cliId: "cli-opencode",
								source: "curated",
								authState: "unknown",
								installationState: "unsupported",
								installationCode: "version_unsupported",
								defaultModel: null,
								models: [],
								cached: false,
								latencyMs: 10,
								note: "当前 CLI 版本不满足最低要求，请升级后重试",
							},
				),
			};

			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
			);
			await user.click(await screen.findByRole("button", { name: /重新扫描/ }));

			await waitFor(() => {
				expect(container.querySelector('[data-cli-row="cli-opencode"]')?.getAttribute("data-cli-readiness")).toBe(
					"unsupported",
				);
			});

			// Unsupported tools cannot join the radio group or enable launch.
			expect(screen.queryByRole("radio")).toBeNull();
			expect(container.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-opencode"]')).toBeDisabled();
			expect(container.querySelector('[data-model-select="cli"]')).toBeNull();
			expect(container.querySelector('[data-cli-unavailable-guide="cli-opencode"]')).not.toBeNull();
			expect(container.querySelector('[data-primary-cli-blocked="unsupported"]')).not.toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")).toBeDisabled();

			// After user upgrades CLI and clicks 重新检测, it unlocks and becomes launchable
			upgraded = true;
			await user.click(container.querySelector<HTMLButtonElement>('[data-cli-recheck="cli-opencode"]')!);
			await waitFor(() => {
				expect(container.querySelector('[data-cli-row="cli-opencode"]')?.getAttribute("data-cli-readiness")).toBe("ready");
				expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")).not.toBeDisabled();
			});
			expect(container.querySelector('[data-model-select="cli"]')).not.toBeNull();
		});

		it("blocks unauthenticated L1 CLI from launching, hides model dropdown, shows `claude auth login`, and unlocks after login + refresh", async () => {
			const user = userEvent.setup();
			const snapshot: NodeScanSnapshot = makeScanSnapshot({
				nodeId: "node-unauth-claude",
				nodeName: "MacBook Pro",
				scannedAt: "2026-12-19T04:12:00.000Z",
				scanLatencyMs: 22,
				codingClis: [
					{
						id: "cli-claude-code",
						name: "Claude Code",
						binaryPath: "/opt/homebrew/bin/claude",
						version: "2.1.320",
						readiness: "needs_sign_in",
						credential: null,
						alreadyImported: false,
					},
				],
			});

			let signedIn = false;
			const verifySpy = vi.fn();
			const base = createMockHostBridge({ latencyMs: 0 });
			const bridge: LeafDesktopHostBridge = {
				...base,
				scanLocalTools: vi.fn(async () => snapshot),
				fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> =>
					signedIn
						? {
								ok: true,
								cliId: "cli-claude-code",
								source: "live",
								authState: "authenticated",
								subscriptionType: "pro", accountUsage: availableUsage,
								installationState: "available",
								defaultModel: "sonnet",
								models: [{ id: "sonnet", isDefault: true, source: "live" }],
								cached: false,
								latencyMs: 18,
							}
						: {
								ok: true,
								cliId: "cli-claude-code",
								source: "curated",
								authState: "unauthenticated",
								installationState: "available",
								defaultModel: null,
								models: [],
								cached: false,
								latencyMs: 14,
							},
				),
				verifyConnectivity: verifySpy,
			};

			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
			);
			await user.click(await screen.findByRole("button", { name: /重新扫描/ }));

			const loginHint = await waitFor(() => {
				const el = container.querySelector<HTMLElement>("[data-cli-login-hint]");
				expect(el).not.toBeNull();
				return el!;
			});

			// Canonical Claude Code login command is `claude auth login` (NOT bare `claude` or `claude login`)
			expect(CLI_LOGIN_COMMANDS["cli-claude-code"]).toBe("claude auth login");
			expect(loginHint.querySelector("code")?.textContent).toBe("claude auth login");

			// Model dropdown is hidden while unauthenticated and launch CTA is disabled
			expect(container.querySelector('[data-model-select="cli"]')).toBeNull();
			expect(container.querySelector('[data-primary-cli-blocked="unauthenticated"]')).not.toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")).toBeDisabled();
			expect(verifySpy).not.toHaveBeenCalled();

			// After user runs `claude auth login` and clicks 重新检测, card upgrades to 就绪 and enables launch
			signedIn = true;
			await user.click(loginHint.querySelector<HTMLButtonElement>("[data-model-refresh]")!);
			await waitFor(() => {
				expect(container.querySelector('[data-cli-row="cli-claude-code"]')?.getAttribute("data-cli-readiness")).toBe(
					"ready",
				);
				expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")).not.toBeDisabled();
			});
			expect(container.querySelector('[data-model-select="cli"]')).not.toBeNull();
		});

		it("uses `npm install -g devin` for Devin CLI and `claude auth login` for Claude Code", () => {
			for (const platform of ["macos", "linux", "windows"] as const) {
				const installCmd = getCliInstallCommand("cli-devin", platform);
				expect(installCmd).toBe("npm install -g devin");
				expect(installCmd).not.toContain("@cognition/devin");
			}
			expect(CLI_LOGIN_COMMANDS["cli-claude-code"]).toBe("claude auth login");
		});
	});

	describe("3. Clipboard fallback & explicit failure feedback for copy buttons", () => {
		it("falls back to execCommand('copy') and shows explicit failure feedback when both clipboard APIs fail", async () => {
			const user = userEvent.setup();

			// Simulate restricted environment where navigator.clipboard.writeText throws
			Object.defineProperty(navigator, "clipboard", {
				configurable: true,
				value: {
					writeText: vi.fn(async () => {
						throw new Error("Clipboard permission denied");
					}),
				},
			});

			// First, execCommand succeeds -> fallback copies cleanly
			const execCommandMock = vi.fn(() => true);
			Object.defineProperty(document, "execCommand", {
				configurable: true,
				value: execCommandMock,
			});

			const snapshot: NodeScanSnapshot = makeScanSnapshot({
				nodeId: "node-clipboard-test",
				nodeName: "Linux Workstation",
				platform: "linux",
				scannedAt: "2026-12-19T04:15:00.000Z",
				scanLatencyMs: 18,
				codingClis: [
					{
						id: "cli-claude-code",
						name: "Claude Code",
						binaryPath: "/usr/local/bin/claude",
						version: "2.1.320",
						readiness: "needs_sign_in",
						credential: null,
						alreadyImported: false,
					},
					{
						id: "cli-antigravity",
						name: "Antigravity IDE",
						binaryPath: "/opt/antigravity",
						version: null,
						readiness: "unsupported",
						credential: null,
						alreadyImported: false,
						ideDetected: true,
						ideInstallPath: "/opt/antigravity",
					},
				],
			});

			const base = createMockHostBridge({ latencyMs: 0 });
			const bridge: LeafDesktopHostBridge = {
				...base,
				scanLocalTools: vi.fn(async () => snapshot),
				fetchCliModels: vi.fn(async () => ({
					ok: true,
					cliId: "cli-claude-code",
					source: "curated" as const,
					authState: "unauthenticated" as const,
					installationState: "available" as const,
					defaultModel: null,
					models: [],
					cached: false,
					latencyMs: 10,
				})),
			};

			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/home/owner/LeafAgent" />,
			);

			const loginCopyBtn = await waitFor(() => {
				const btn = container.querySelector<HTMLButtonElement>("[data-copy-login-cmd]");
				expect(btn).not.toBeNull();
				return btn!;
			});
			const ideCopyBtn = container.querySelector<HTMLButtonElement>('[data-copy-cli-guide="cli-antigravity"]')!;

			// Fallback succeeds via execCommand('copy')
			await user.click(loginCopyBtn);
			expect(execCommandMock).toHaveBeenCalledWith("copy");
			expect(loginCopyBtn.getAttribute("data-copy-state")).toBe("copied");
			expect(loginCopyBtn.textContent).toContain("已复制");

			await user.click(ideCopyBtn);
			expect(ideCopyBtn.getAttribute("data-copy-state")).toBe("copied");
			expect(ideCopyBtn.textContent).toContain("已复制指引");

			// Now simulate both clipboard API and execCommand failing -> explicit failure feedback (never silent swallow)
			execCommandMock.mockReturnValue(false);

			await user.click(loginCopyBtn);
			expect(loginCopyBtn.getAttribute("data-copy-state")).toBe("failed");
			expect(loginCopyBtn.textContent).toContain("复制失败，请手动复制");

			await user.click(ideCopyBtn);
			expect(ideCopyBtn.getAttribute("data-copy-state")).toBe("failed");
			expect(ideCopyBtn.textContent).toContain("复制失败，请手动复制");
		});
	});
});

describe("OnboardingModelPicker custom mode transitions", () => {
	it("keeps custom input open when switching from a selected list model to CUSTOM_SENTINEL and when clearing input via backspace", async () => {
		const user = userEvent.setup();
		const { container } = render(<PickerHarness mode="cli" initialValue="gpt-5.3-codex" />);

		const select = container.querySelector<HTMLSelectElement>('[data-model-select="cli"]')!;
		expect(select.value).toBe("gpt-5.3-codex");
		expect(container.querySelector("[data-local-model-input]")).toBeNull();

		// Switching from an existing list model to CUSTOM_SENTINEL clears value to "" but MUST keep the custom input open
		await user.selectOptions(select, "__leaf_custom_model__");
		expect(select.value).toBe("__leaf_custom_model__");
		const input = container.querySelector<HTMLInputElement>("[data-local-model-input]");
		expect(input).not.toBeNull();
		expect(input!.value).toBe("");

		// Typing a custom model name and backspacing all the way to "" MUST NOT collapse the input
		await user.type(input!, "o3-pro");
		expect(input!.value).toBe("o3-pro");
		await user.clear(input!);
		expect(container.querySelector<HTMLInputElement>("[data-local-model-input]")).not.toBeNull();
		expect(container.querySelector<HTMLInputElement>("[data-local-model-input]")!.value).toBe("");

		// Typing a prefix that temporarily matches a list option ("gpt-4o") on the way to "gpt-4o-mini" stays in custom input
		await user.type(container.querySelector<HTMLInputElement>("[data-local-model-input]")!, "gpt-4o-mini");
		expect(container.querySelector<HTMLInputElement>("[data-local-model-input]")!.value).toBe("gpt-4o-mini");
		expect(container.querySelector<HTMLElement>("[data-current-value]")!.textContent).toBe("gpt-4o-mini");

		// Explicit "恢复默认" exits custom mode and resets value
		await user.click(screen.getByRole("button", { name: "恢复默认" }));
		expect(container.querySelector("[data-local-model-input]")).toBeNull();
		expect(select.value).toBe("");
	});

	it("keeps custom input open when clearing an initially-custom value, and exits custom mode on engine switch or external option selection", async () => {
		const user = userEvent.setup();
		const { container } = render(<PickerHarness mode="custom_api" initialValue="my-custom-v1" />);

		const input = container.querySelector<HTMLInputElement>("[data-model-input]");
		expect(input).not.toBeNull();
		expect(input!.value).toBe("my-custom-v1");

		// Clearing an initially-custom value (entered implicitly via non-matching prop) still keeps custom input open
		await user.clear(input!);
		expect(container.querySelector<HTMLInputElement>("[data-model-input]")).not.toBeNull();

		// External live model fetch setting a matching option exits custom mode cleanly
		await user.click(container.querySelector<HTMLButtonElement>("[data-external-select]")!);
		expect(container.querySelector("[data-model-input]")).toBeNull();
		expect(container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!.value).toBe("qwen3:14b");

		// Re-enter custom mode from the selected option, then switch engine -> exits custom mode
		await user.selectOptions(
			container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!,
			"__leaf_custom_model__",
		);
		expect(container.querySelector("[data-model-input]")).not.toBeNull();
		await user.click(container.querySelector<HTMLButtonElement>("[data-switch-engine]")!);
		expect(container.querySelector("[data-model-input]")).toBeNull();
	});
});

describe("Custom API race guards, cross-mode error cleanup & non-official endpoint model persistence", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("drops account-specific choices on key rotation and ignores a model fetch after manual input", async () => {
		const user = userEvent.setup();
		const response = { ok: true, latencyMs: 10, gatewayOk: true, endpointChecked: "test", detail: "ok", models: ["account-a-only"] };
		let settle!: (res: ConnectivityCheckResult) => void;
		const base = createMockHostBridge({ latencyMs: 0 });
		const verifyConnectivity = vi.fn<NonNullable<LeafDesktopHostBridge["verifyConnectivity"]>>()
			.mockResolvedValueOnce(response)
			.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }))
			.mockResolvedValue(response);
		const bridge = { ...base, scanLocalTools: async () => makeReadyCliSnapshot(), verifyConnectivity };
		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/demo/A" />);
		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		const key = screen.getByLabelText(/^API Key/), test = container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!;
		const model = container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
		await user.type(key, "key-a");
		await user.click(test);
		expect(model).toHaveValue("account-a-only");
		await user.clear(key);
		await user.type(key, "key-b");
		expect(model).toHaveValue("");
		expect(model.textContent).not.toContain("account-a-only");
		await user.click(test);
		expect(verifyConnectivity.mock.calls[1]?.[0].model).toBeUndefined();
		await user.selectOptions(model, "__leaf_custom_model__");
		await user.type(screen.getByLabelText("自定义默认模型名"), "manual-choice");
		await act(async () => settle(response));
		expect(screen.getByLabelText("自定义默认模型名")).toHaveValue("manual-choice");
		expect(model.textContent).not.toContain("account-a-only");
		expect(container.querySelector("[data-api-test-status]")).toBeNull();
		await user.clear(key);
		await user.type(key, "key-c");
		expect(screen.getByLabelText("自定义默认模型名")).toHaveValue("manual-choice");
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(verifyConnectivity).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: "key-c", model: "manual-choice" }));
	});

	it("discards stale concurrent 测试并拉取模型 responses across baseUrl/apiKey changes and clears stale models on edit or empty/failed re-test", async () => {
		const user = userEvent.setup();
		const resolvers: Array<(res: ConnectivityCheckResult) => void> = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeReadyCliSnapshot()),
			verifyConnectivity: vi.fn(
				() =>
					new Promise<ConnectivityCheckResult>((resolve) => {
						resolvers.push(resolve);
					}),
			),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		const baseUrlInput = container.querySelector<HTMLInputElement>("[data-baseurl-input]")!;
		const apiKeyInput = container.querySelector<HTMLInputElement>("[data-apikey-input]")!;
		await user.type(apiKeyInput, "sk-test-model");
		const testBtn = () => container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!;
		const modelSelect = () => container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;

		// Request #1 on endpoint A (stays pending)
		await user.clear(baseUrlInput);
		await user.type(baseUrlInput, "https://endpoint-a.example/v1");
		await user.click(testBtn());
		expect(resolvers).toHaveLength(1);

		// Edit baseUrl to endpoint B while #1 is in flight -> invalidates #1 and starts Request #2
		await user.clear(baseUrlInput);
		await user.type(baseUrlInput, "https://endpoint-b.example/v1");
		await user.click(testBtn());
		expect(resolvers).toHaveLength(2);

		// Request #2 resolves first with endpoint B models
		await act(async () => {
			resolvers[1]!(
				Object.assign(
					{
						ok: true,
						latencyMs: 30,
						gatewayOk: true,
						endpointChecked: "https://endpoint-b.example/v1/models",
						detail: "ok",
					},
					{ providerOk: true, models: ["deepseek-chat", "deepseek-reasoner"] },
				),
			);
			await Promise.resolve();
		});

		await waitFor(() => {
			expect(modelSelect().value).toBe("deepseek-chat");
			expect(container.querySelector("[data-api-test-status]")?.textContent).toContain("获取到 2 个可用模型");
		});

		// Late Request #1 resolves afterwards -> MUST be ignored (no cross-talk!)
		await act(async () => {
			resolvers[0]!(
				Object.assign(
					{
						ok: true,
						latencyMs: 90,
						gatewayOk: true,
						endpointChecked: "https://endpoint-a.example/v1/models",
						detail: "ok",
					},
					{ providerOk: true, models: ["stale-model-a"] },
				),
			);
			await Promise.resolve();
		});

		expect(modelSelect().value).toBe("deepseek-chat");
		expect(modelSelect().textContent).not.toContain("stale-model-a");
		expect(container.querySelector("[data-api-test-status]")?.textContent).toContain("30 ms");

		// Editing baseUrl clears stale fetched models and model auto-selected from endpoint B
		await user.clear(baseUrlInput);
		await user.type(baseUrlInput, "https://endpoint-c.example/v1");
		expect(container.querySelector("[data-api-test-status]")).toBeNull();
		expect(modelSelect().value).toBe("");
		expect(modelSelect().textContent).not.toContain("deepseek-chat");

		// Re-testing endpoint C with ok:true and models:[] must NOT report stale model count
		await user.click(testBtn());
		expect(resolvers).toHaveLength(3);
		await act(async () => {
			resolvers[2]!(
				Object.assign(
					{
						ok: true,
						latencyMs: 18,
						gatewayOk: true,
						endpointChecked: "https://endpoint-c.example/v1/models",
						detail: "ok",
					},
					{ providerOk: true, models: [] },
				),
			);
			await Promise.resolve();
		});

		await waitFor(() => {
			const statusText = container.querySelector("[data-api-test-status]")?.textContent ?? "";
			expect(statusText).toContain("已连通（18 ms）");
			expect(statusText).not.toContain("获取到");
		});
	});

	it("clears lingering verification/submission errors when switching modes and discards in-flight verify results from previous mode", async () => {
		const user = userEvent.setup();
		let resolveSlowVerify!: (res: ConnectivityCheckResult) => void;
		let verifyCallCount = 0;
		const onComplete = vi.fn();
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeReadyCliSnapshot()),
			fetchCliModels: vi.fn(async (): Promise<CliModelsProbeResult> => ({
				ok: true,
				cliId: "cli-claude-code",
				source: "live",
				authState: "authenticated",
				subscriptionType: "pro", accountUsage: availableUsage,
				installationState: "available",
				defaultModel: "sonnet",
				models: [{ id: "sonnet", isDefault: true, source: "live" }],
				cached: false,
				latencyMs: 10,
			})),
			verifyConnectivity: vi.fn(() => {
				verifyCallCount += 1;
				if (verifyCallCount === 1) {
					return Promise.resolve({
						ok: false,
						latencyMs: 22,
						gatewayOk: true,
						endpointChecked: "http://127.0.0.1:17820/healthz",
						detail: "本机工具模式验证失败（模拟）",
					});
				}
				return new Promise<ConnectivityCheckResult>((resolve) => {
					resolveSlowVerify = resolve;
				});
			}),
		};

		const { container } = renderAdvanced(
			<ColdStartOnboardingWizard
				bridge={bridge}
				platform="macos"
				initialWorkspaceDir="/Users/example-user/LeafAgent"
				onComplete={onComplete}
			/>,
		);

		await waitFor(() => {
			expect(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")).not.toBeDisabled();
		});

		// 1. Fail in local_tools mode -> alert appears
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(await screen.findByText(/本机工具模式验证失败（模拟）/)).toBeInTheDocument();

		// 2. Switch to custom_api mode -> lingering local_tools error MUST be cleared
		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		expect(screen.queryByText(/本机工具模式验证失败（模拟）/)).toBeNull();

		// 3. Start slow verify in custom_api, then switch back to local_tools before it resolves
		await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-test-slow");
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await user.click(screen.getByRole("tab", { name: /本机工具与本地模型/ }));

		await act(async () => {
			resolveSlowVerify({
				ok: false,
				latencyMs: 45,
				gatewayOk: true,
				endpointChecked: "https://api.openai.com/v1/models",
				detail: "自定义 API 过期失败不应串台",
			});
			await Promise.resolve();
		});

		expect(screen.queryByText(/自定义 API 过期失败不应串台/)).toBeNull();
		expect(onComplete).not.toHaveBeenCalled();
	});

	it("persists discovered/selected model accurately on non-official endpoints and clears stale model overrides when non-official model is blank", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const verifyCalls: ConnectivityCheckRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeReadyCliSnapshot()),
			verifyConnectivity: vi.fn(async (req) => {
				verifyCalls.push(req);
				return Object.assign(
					{
						ok: true,
						latencyMs: 25,
						gatewayOk: true,
						endpointChecked: `${req.baseUrl}/models`,
						detail: "ok",
					},
					{ providerOk: true, models: ["deepseek-chat", "deepseek-reasoner"] },
				);
			}),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "custom" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		const baseUrlInput = container.querySelector<HTMLInputElement>("[data-baseurl-input]")!;
		await user.clear(baseUrlInput);
		await user.type(baseUrlInput, "https://api.deepseek.com/v1");
		await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-deepseek-test");

		// Submit without clicking "测试并拉取模型" first: verifyConnectivity returns ["deepseek-chat", "deepseek-reasoner"]
		// Non-official endpoint should persist the real discovered model ("deepseek-chat") instead of dropping model=undefined
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(1));
		expect(completed[0]?.baseUrl).toBe("https://api.deepseek.com/v1");
		expect(completed[0]?.model).toBe("deepseek-chat");

		// buildOnboardingSettingsPatch: explicit custom model persists to model.root & defaultModel under activeProviderKind="custom"
		const explicitPatch = buildOnboardingSettingsPatch({
			workspaceDir: "/Users/example-user/LeafAgent",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "https://api.deepseek.com/v1",
			model: "deepseek-reasoner",
		});
		expect(explicitPatch).toMatchObject({
			activeProviderKind: "custom",
			providerBaseUrl: "https://api.deepseek.com/v1",
			"model.root": "deepseek-reasoner",
			defaultModel: "deepseek-reasoner",
		});
		expect(explicitPatch.clearDefaultModel).toBeUndefined();

		// buildOnboardingSettingsPatch: blank model on non-official endpoint explicitly clears stale model override
		const blankNonOfficialPatch = buildOnboardingSettingsPatch({
			workspaceDir: "/Users/example-user/LeafAgent",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "https://api.deepseek.com/v1",
			model: "",
		});
		expect(blankNonOfficialPatch).toMatchObject({
			activeProviderKind: "custom",
			providerBaseUrl: "https://api.deepseek.com/v1",
			"model.root": "",
			defaultModel: "",
			clearDefaultModel: true,
		});
	});

	it("keeps OnboardingModelPicker custom input visible in custom_api mode even when options is empty and preserves select consistency under filterQuery", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();

		// 1. Empty options (e.g. Ollama / LM Studio preset) with non-empty custom value must render custom input
		const { container, rerender } = render(
			<OnboardingModelPicker
				mode="custom_api"
				engineName="Ollama 本地"
				value="qwen3:14b"
				onChange={onChange}
				options={[]}
			/>,
		);
		const select = container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
		const customInput = container.querySelector<HTMLInputElement>("[data-model-input]");
		expect(select.value).toBe("__leaf_custom_model__");
		expect(customInput).not.toBeNull();
		expect(customInput!.value).toBe("qwen3:14b");

		// 2. >8 options with active filter that doesn't match selected model still keeps select.value intact;
		//    shrinking options to <=8 clears hidden filterQuery so new models remain visible
		const manyOptions: CliModelOption[] = Array.from({ length: 10 }, (_, idx) => ({
			id: `model-${idx + 1}`,
			source: "live",
		}));
		rerender(
			<OnboardingModelPicker
				mode="custom_api"
				engineName="OpenAI 兼容协议"
				catalogKey="https://endpoint-a.example/v1"
				value="model-1"
				onChange={onChange}
				options={manyOptions}
			/>,
		);
		const filterInput = container.querySelector<HTMLInputElement>("[data-model-filter-input]")!;
		await user.type(filterInput, "model-9");
		expect(container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!.value).toBe("model-1");

		// Switch to <=8 options on new baseUrl -> filterQuery resets and all new options render
		rerender(
			<OnboardingModelPicker
				mode="custom_api"
				engineName="OpenAI 兼容协议"
				catalogKey="https://endpoint-b.example/v1"
				value="deepseek-chat"
				onChange={onChange}
				options={[
					{ id: "deepseek-chat", source: "live" },
					{ id: "deepseek-reasoner", source: "live" },
				]}
			/>,
		);
		const updatedSelect = container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
		expect(updatedSelect.value).toBe("deepseek-chat");
		expect(updatedSelect.textContent).toContain("deepseek-reasoner");
	});
});

describe("Onboarding custom API blank key guard", () => {
	it("blocks blank API Key on cloud custom_api presets before calling verifyConnectivity, and allows loopback/Ollama presets without key", async () => {
		const user = userEvent.setup();
		const verifyConnectivity = vi.fn(async () => ({
			ok: true,
			latencyMs: 12,
			gatewayOk: true,
			providerOk: true,
			endpointChecked: "https://api.openai.com/v1/models",
			detail: "ok",
		}));
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			verifyConnectivity,
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "openai" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		const apiKeyInput = container.querySelector<HTMLInputElement>("[data-apikey-input]")!;

		const launch = container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!;
		expect(launch).toBeDisabled();
		expect(apiKeyInput).toBeRequired();
		await user.type(apiKeyInput, "   ");
		expect(launch).toBeDisabled();
		await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);
		expect(verifyConnectivity).not.toHaveBeenCalled();
		expect(container.querySelector("[data-apikey-error]")).toHaveTextContent("请先填写 API Key");
		expect(apiKeyInput).toHaveAttribute("aria-invalid", "true");
		await user.clear(apiKeyInput);

		for (const id of ["ollama", "lmstudio"]) {
			await user.click(container.querySelector<HTMLButtonElement>(`[data-api-preset="${id}"]`)!);
			expect(apiKeyInput).not.toBeRequired();
			expect(launch).toBeEnabled();
		}
		const url = container.querySelector<HTMLInputElement>("[data-baseurl-input]")!;
		await user.clear(url);
		await user.type(url, "https://api.example.org/v1");
		expect(launch).toBeDisabled();
		await user.clear(url);
		await user.type(url, "http://localhost:8080/v1");
		expect(launch).toBeEnabled();
		await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);
		expect(verifyConnectivity).toHaveBeenCalledTimes(1);

		await user.click(container.querySelector<HTMLButtonElement>('[data-api-preset="anthropic"]')!);
		expect(launch).toBeDisabled();
		await user.type(apiKeyInput, "sk-ant-" + "valid-key");
		expect(container.querySelector("[data-apikey-error]")).toBeNull();
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(1));
		expect(verifyConnectivity).toHaveBeenCalledTimes(2);
	});
});

describe("Non-chat model filtering & verification engine-switch race guards", () => {
	it("OpenAI: 测试并拉取模型 skips text-embedding-* / whisper / tts and defaults to real chat model (gpt-4o / gpt-4.1)", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeReadyCliSnapshot()),
			verifyConnectivity: vi.fn(async () =>
				Object.assign(
					{
						ok: true,
						latencyMs: 25,
						gatewayOk: true,
						endpointChecked: "https://api.openai.com/v1/models",
						detail: "ok",
					},
					{
						providerOk: true,
						models: ["text-embedding-3-small", "whisper-1", "tts-1", "gpt-4o", "gpt-4.1"],
					},
				),
			),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "openai" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-test-r85-p1");
		await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);

		const modelSelect = () => container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')!;
		await waitFor(() => {
			expect(modelSelect().value).toBe("gpt-4.1");
		});
		expect(modelSelect().textContent).not.toContain("text-embedding-3-small");
		expect(modelSelect().textContent).not.toContain("whisper-1");
		expect(modelSelect().textContent).not.toContain("tts-1");

		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(1));
		expect(completed[0]?.model).toBe("gpt-4.1");
	});

	it("OpenAI embed-only: rejects embedding-only catalogs and blocks onboarding completion", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => makeReadyCliSnapshot()),
			verifyConnectivity: vi.fn(async () =>
				Object.assign(
					{
						ok: true,
						latencyMs: 20,
						gatewayOk: true,
						endpointChecked: "https://api.openai.com/v1/models",
						detail: "ok",
					},
					{
						providerOk: true,
						models: ["text-embedding-3-small", "text-embedding-3-large"],
					},
				),
			),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "openai" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		await user.click(screen.getByRole("tab", { name: /自定义 API/ }));
		await user.type(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-test-r85-embed");
		await user.click(container.querySelector<HTMLButtonElement>("[data-test-provider-btn]")!);

		await waitFor(() => {
			expect(container.querySelector('[data-api-test-status="error"]')?.textContent).toContain("非对话模型");
		});
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => {
			expect(container.textContent).toContain("非对话模型");
		});
		expect(completed).toHaveLength(0);
	});

	it("Ollama: skips nomic-embed-text:latest / bge-* and selects qwen3:14b as default chat model", async () => {
		const user = userEvent.setup();
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const ollamaSnap: NodeScanSnapshot = {
			...makeReadyCliSnapshot(),
			codingClis: [],
			localModels: [
				{
					id: "rt-ollama",
					runtime: "ollama",
					endpoint: "http://127.0.0.1:11434",
					reachable: true,
					models: [
						{ name: "bge-m3:latest", sizeBytes: 1_200_000_000, quantization: null, contextLength: null },
						{ name: "nomic-embed-text:latest", sizeBytes: 300_000_000, quantization: null, contextLength: null },
						{ name: "qwen3:14b", sizeBytes: 9_000_000_000, quantization: null, contextLength: null },
					],
				},
			],
		};
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => ollamaSnap),
			verifyConnectivity: vi.fn(async () =>
				Object.assign(
					{
						ok: true,
						latencyMs: 15,
						gatewayOk: true,
						endpointChecked: "http://127.0.0.1:11434/v1/models",
						detail: "ok",
					},
					{ providerOk: true, models: ["qwen3:14b"] },
				),
			),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "ollama" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		};

		const { container } = render(
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		const modelSelect = await waitFor(() => {
			const sel = container.querySelector<HTMLSelectElement>('[data-model-select="local_model"]');
			expect(sel).not.toBeNull();
			return sel!;
		});
		expect(modelSelect.value).toBe("qwen3:14b");
		expect(modelSelect.textContent).not.toContain("nomic-embed-text:latest");
		expect(modelSelect.textContent).not.toContain("bge-m3:latest");

		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(1));
		expect(completed[0]?.model).toBe("qwen3:14b");
		expect(completed[0]?.imports?.modelRuntimeIds).toEqual(["rt-ollama"]);
	});

	it("switch during verify: switching from Claude to Codex while Claude verification is in flight discards stale Claude completion", async () => {
		const user = userEvent.setup();
		const verifyResolvers: Array<(res: ConnectivityCheckResult) => void> = [];
		const completed: OnboardingCompleteRequest[] = [];
		const onComplete = vi.fn();
		const base = createMockHostBridge({ latencyMs: 0 });
		const twoReadyClis: NodeScanSnapshot = {
			...makeReadyCliSnapshot(),
			codingClis: [
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "/usr/local/bin/claude",
					version: "1.0.50",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.claude/.credentials.json", uploaded: false },
					alreadyImported: false,
				},
				{
					id: "cli-codex",
					name: "Codex",
					binaryPath: "/usr/local/bin/codex",
					version: "0.45.0",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.codex/auth.json", uploaded: false },
					alreadyImported: false,
				},
			],
		};
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => twoReadyClis),
			fetchCliModels: vi.fn(async ({ cliId }): Promise<CliModelsProbeResult> => ({
				ok: true,
				cliId,
				source: "live",
				authState: "authenticated",
				subscriptionType: cliId === "cli-codex" ? "plus" : "pro", accountUsage: availableUsage,
				installationState: "available",
				defaultModel: cliId === "cli-codex" ? "gpt-5.3-codex" : "sonnet",
				models:
					cliId === "cli-codex"
						? [{ id: "gpt-5.3-codex", isDefault: true, source: "live" }]
						: [{ id: "sonnet", isDefault: true, source: "live" }],
				cached: false,
				latencyMs: 5,
			})),
			verifyConnectivity: vi.fn(
				() =>
					new Promise<ConnectivityCheckResult>((resolve) => {
						verifyResolvers.push(resolve);
					}),
			),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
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
			<ColdStartOnboardingWizard
				bridge={bridge}
				platform="macos"
				initialWorkspaceDir="/Users/example-user/LeafAgent"
				onComplete={onComplete}
			/>,
		);

		await waitFor(() => {
			expect(container.querySelector('[data-primary-cli-btn="cli-claude-code"]')?.getAttribute("aria-checked")).toBe(
				"true",
			);
		});

		// Start verifying Claude (stays pending)
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(verifyResolvers).toHaveLength(1);

		// While Claude verification is in flight, switch primary engine to Codex
		await user.click(container.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-codex"]')!);
		expect(container.querySelector('[data-primary-cli-btn="cli-codex"]')?.getAttribute("aria-checked")).toBe("true");

		// Now the stale Claude verifyConnectivity resolves -> MUST be discarded!
		await act(async () => {
			verifyResolvers[0]!({
				ok: true,
				latencyMs: 40,
				gatewayOk: true,
				endpointChecked: "local",
				detail: "claude ok",
			});
			await Promise.resolve();
		});
		expect(completed).toHaveLength(0);
		expect(onComplete).not.toHaveBeenCalled();

		// User verifies Codex -> submits cli-codex cleanly
		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		expect(verifyResolvers).toHaveLength(2);
		await act(async () => {
			verifyResolvers[1]!({
				ok: true,
				latencyMs: 20,
				gatewayOk: true,
				endpointChecked: "local",
				detail: "codex ok",
			});
			await Promise.resolve();
		});

		await waitFor(() => expect(completed).toHaveLength(1));
		expect(completed[0]?.imports?.primaryCodingCliId).toBe("cli-codex");
		expect(onComplete).toHaveBeenCalledTimes(1);
	});

	it("late Claude auth probe after a rescan never steals Codex primary selection or leaks gpt-5.3-codex onto claude-cli", async () => {
		const user = userEvent.setup();
		let resolveClaudeProbe!: (res: CliModelsProbeResult) => void;
		const completed: OnboardingCompleteRequest[] = [];
		const base = createMockHostBridge({ latencyMs: 0 });
		const mixedSnap: NodeScanSnapshot = {
			...makeReadyCliSnapshot(),
			codingClis: [
				{
					id: "cli-claude-code",
					name: "Claude Code",
					binaryPath: "/usr/local/bin/claude",
					version: "1.0.50",
					readiness: "needs_sign_in",
					credential: null,
					alreadyImported: false,
				},
				{
					id: "cli-codex",
					name: "Codex",
					binaryPath: "/usr/local/bin/codex",
					version: "0.45.0",
					readiness: "ready",
					credential: { kind: "file", locator: "~/.codex/auth.json", uploaded: false },
					alreadyImported: false,
				},
			],
		};
		const bridge: LeafDesktopHostBridge = {
			...base,
			scanLocalTools: vi.fn(async () => mixedSnap),
			fetchCliModels: vi.fn(({ cliId }): Promise<CliModelsProbeResult> => {
				if (cliId === "cli-claude-code") {
					return new Promise<CliModelsProbeResult>((resolve) => {
						resolveClaudeProbe = resolve;
					});
				}
				return Promise.resolve({
					ok: true,
					cliId,
					source: "live" as const,
					authState: "authenticated" as const,
					subscriptionType: "plus", accountUsage: availableUsage,
					installationState: "available" as const,
					defaultModel: "gpt-5.2-codex",
					models: [
						{ id: "gpt-5.2-codex", isDefault: true, source: "live" as const },
						{ id: "gpt-5.3-codex", source: "live" as const },
					],
					cached: false,
					latencyMs: 5,
				});
			}),
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 12,
				gatewayOk: true,
				endpointChecked: "local",
				detail: "ok",
			})),
			completeOnboarding: vi.fn(async (req) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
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
			<ColdStartOnboardingWizard bridge={bridge} platform="macos" initialWorkspaceDir="/Users/example-user/LeafAgent" />,
		);

		// Codex is auto-selected because Claude is initially needs_sign_in
		const codexModelSelect = await waitFor(() => {
			expect(container.querySelector('[data-primary-cli-btn="cli-codex"]')?.getAttribute("aria-checked")).toBe("true");
			const sel = container.querySelector<HTMLSelectElement>('[data-model-select="cli"]');
			expect(sel).not.toBeNull();
			expect(sel!.textContent).toContain("gpt-5.3-codex");
			return sel!;
		});

		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-scan]")!);
		// User selects gpt-5.3-codex on Codex
		await user.selectOptions(codexModelSelect, "gpt-5.3-codex");
		expect(codexModelSelect.value).toBe("gpt-5.3-codex");

		// Delayed background probe for Claude now resolves as authenticated
		await act(async () => {
			resolveClaudeProbe({
				ok: true,
				cliId: "cli-claude-code",
				source: "live",
				authState: "authenticated",
				subscriptionType: "pro", accountUsage: availableUsage,
				installationState: "available",
				defaultModel: "sonnet",
				models: [{ id: "sonnet", isDefault: true, source: "live" }],
				cached: false,
				latencyMs: 80,
			});
			await Promise.resolve();
		});

		// Primary selection MUST remain Codex with gpt-5.3-codex (never hijacked back to Claude)
		expect(container.querySelector('[data-primary-cli-btn="cli-codex"]')?.getAttribute("aria-checked")).toBe("true");
		expect(container.querySelector<HTMLSelectElement>('[data-model-select="cli"]')?.value).toBe("gpt-5.3-codex");

		// Even if user explicitly switches to Claude afterwards, gpt-5.3-codex MUST NOT leak to Claude
		await user.click(container.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-claude-code"]')!);
		expect(container.querySelector('[data-primary-cli-btn="cli-claude-code"]')?.getAttribute("aria-checked")).toBe(
			"true",
		);
		expect(container.querySelector<HTMLSelectElement>('[data-model-select="cli"]')?.value).toBe("");

		await user.click(container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!);
		await waitFor(() => expect(completed).toHaveLength(1));
		expect(completed[0]?.imports?.primaryCodingCliId).toBe("cli-claude-code");
		expect(completed[0]?.model).toBeUndefined();
	});

	describe("quick-path auto-scroll, embedded footer seam, and initial quick-scan probing consistency", () => {
		it("scrolls expanded workspace quick paths into view when clicking 快捷路径", async () => {
			const user = userEvent.setup();
			const bridge = createMockHostBridge({ latencyMs: 0 });
			const originalRaf = window.requestAnimationFrame;
			const originalCancelRaf = window.cancelAnimationFrame;
			window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
				cb(0);
				return 1;
			}) as typeof window.requestAnimationFrame;
			window.cancelAnimationFrame = vi.fn();

			try {
				const { container } = renderAdvanced(
					<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/home/owner/LeafAgent" embeddedInDialog />,
				);
				await screen.findByText("Codex");

				const scrollEl = container.querySelector<HTMLDivElement>(".ldk-onboard-scroll")!;
				Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, value: 900 });
				Object.defineProperty(scrollEl, "clientHeight", { configurable: true, value: 500 });
				scrollEl.scrollTop = 100;
				scrollEl.getBoundingClientRect = () =>
					({ top: 0, bottom: 500, left: 0, right: 640, width: 640, height: 500, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
				const scrollToSpy = vi.fn(({ top }: ScrollToOptions) => {
					if (typeof top === "number") scrollEl.scrollTop = top;
				});
				scrollEl.scrollTo = scrollToSpy as unknown as typeof scrollEl.scrollTo;

				const scrollIntoViewSpy = vi.fn();
				const origProtoScrollIntoView = HTMLElement.prototype.scrollIntoView;
				HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;
				const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
				HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
					if (this.classList.contains("ldk-workspace-bar-extra")) {
						return { top: 520, bottom: 610, left: 0, right: 600, width: 600, height: 90, x: 0, y: 520, toJSON: () => ({}) } as DOMRect;
					}
					return origGetBoundingClientRect.call(this);
				};

				try {
					const quickBtn = screen.getByRole("button", { name: "快捷路径" });
					expect(quickBtn).toHaveAttribute("aria-expanded", "false");
					await user.click(quickBtn);

					expect(screen.getByRole("button", { name: "收起快捷路径" })).toHaveAttribute("aria-expanded", "true");
					expect(container.querySelector("[data-workspace-presets]")).not.toBeNull();
					expect(scrollToSpy.mock.calls.length + scrollIntoViewSpy.mock.calls.length).toBeGreaterThan(0);
					if (scrollToSpy.mock.calls.length > 0) {
						expect(scrollEl.scrollTop).toBeGreaterThanOrEqual(210);
					}
				} finally {
					HTMLElement.prototype.scrollIntoView = origProtoScrollIntoView;
					HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
				}
			} finally {
				window.requestAnimationFrame = originalRaf;
				window.cancelAnimationFrame = originalCancelRaf;
			}
		});

		it("eliminates the embedded scroll-to-footer gap and bottom radius clipping seam in components.css", async () => {
			const { findStyleRule, loadConsoleCss, mountStylesheet, topLevelStyleRules } = await import("../../helpers/cssom.ts");
			const style = mountStylesheet(loadConsoleCss("components.css"));
			try {
				const rules = topLevelStyleRules(style);
				const embeddedPanel = findStyleRule(rules, ".ldk-panel.ldk-onboarding-embedded");
				expect(embeddedPanel?.style.getPropertyValue("gap")).toMatch(/^0(?:px)?$/);
				const scrollRule = findStyleRule(rules, ".ldk-onboarding-embedded .ldk-onboard-scroll");
				expect(scrollRule?.style.getPropertyValue("border-radius")).toMatch(/^0(?:px)?$/);
				const footRule = findStyleRule(rules, ".ldk-onboarding-embedded .ldk-onboard-foot");
				expect(footRule?.style.getPropertyValue("margin-top")).toMatch(/^0(?:px)?$/);
				const extraRule = findStyleRule(rules, ".ldk-workspace-bar-extra");
				expect(extraRule?.style.getPropertyValue("scroll-margin-bottom")).not.toBe("");
			} finally {
				style.remove();
			}
		});

		it("never shows contradictory 暂未确认/未登录 hints or enables 设为默认 while initial quick-scan probe is still loading", async () => {
			let resolveCodexProbe!: (res: CliModelsProbeResult) => void;
			const quickSnapshot: NodeScanSnapshot = makeScanSnapshot({
				nodeId: "node-quick-probe",
				nodeName: "Linux Dev",
				platform: "linux",
				scannedAt: "2026-12-21T16:00:00.000Z",
				scanLatencyMs: 18,
				codingClis: [
					{
						id: "cli-codex",
						name: "Codex",
						binaryPath: "/usr/local/bin/codex",
						version: "0.99.0",
						readiness: "unknown",
						credential: null,
						alreadyImported: false,
					},
				],
			});

			const baseBridge = createMockHostBridge({ latencyMs: 0 });
			const bridge: LeafDesktopHostBridge = {
				...baseBridge,
				scanLocalTools: vi.fn(async () => quickSnapshot),
				fetchCliModels: vi.fn(
					() =>
						new Promise<CliModelsProbeResult>((resolve) => {
							resolveCodexProbe = resolve;
						}),
				),
			};

			const { container } = render(
				<ColdStartOnboardingWizard bridge={bridge} platform="linux" initialWorkspaceDir="/home/owner/LeafAgent" />,
			);

			const codexRow = await waitFor(() => {
				const row = container.querySelector<HTMLElement>('[data-cli-row="cli-codex"]');
				expect(row).not.toBeNull();
				return row!;
			});

			// While initial quick-scan auth probe is still in flight:
			// 1. Header shows 检测中 + 正在确认登录态与可用模型…
			// 2. Disabled while probing, outside the radio group
			// 3. No contradictory 暂未确认 / codex login hint is shown in the card body
			expect(codexRow.getAttribute("data-cli-readiness")).toBe("probing");
			expect(codexRow.textContent).toContain("检测中");
			expect(codexRow.textContent).toContain("正在确认登录态与可用模型…");
			expect(codexRow.textContent).not.toContain("设为默认");
			expect(codexRow.textContent).not.toContain("暂未确认");
			expect(codexRow.textContent).not.toContain("codex login");
			expect(codexRow.querySelector("[data-cli-login-hint]")).toBeNull();
			expect(codexRow.querySelector<HTMLInputElement>('input[type="checkbox"]')).toBeDisabled();
			expect(codexRow.querySelector('[role="radio"]')).toBeNull();
			expect(codexRow.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-codex"]')).toBeDisabled();

			// Once the full probe settles as unauthenticated, login guidance appears cleanly
			await act(async () => {
				resolveCodexProbe({
					ok: true,
					cliId: "cli-codex",
					source: "curated",
					authState: "unauthenticated",
					installationState: "available",
					defaultModel: null,
					models: [],
					cached: false,
					latencyMs: 320,
				});
				await Promise.resolve();
			});

			await waitFor(() => {
				expect(codexRow.getAttribute("data-cli-readiness")).toBe("needs_sign_in");
				expect(codexRow.querySelector("[data-cli-login-hint]")).not.toBeNull();
			});
			expect(codexRow.textContent).toContain("codex login");
			const toggle = screen.getByRole("button", { name: "Codex 收起设置", expanded: true });
			await userEvent.click(toggle);
			expect(codexRow.querySelector("[data-cli-login-hint]")).toBeNull();
			expect(toggle).toHaveAccessibleName("Codex 登录设置");
			expect(toggle).toHaveAttribute("aria-expanded", "false");
			await userEvent.click(toggle);
			expect(codexRow.querySelector("[data-cli-login-hint]")).toBeVisible();
			expect(codexRow.querySelector<HTMLButtonElement>('[data-primary-cli-btn="cli-codex"]')).toBeEnabled();
		});

		it("OnboardingModelPicker suppresses login-failure hints while auth probe is loading", () => {
			const { container, rerender } = render(
				<OnboardingModelPicker
					mode="cli"
					engineName="Codex"
					value=""
					onChange={() => {}}
					options={[]}
					loading={true}
					authState="unconfirmed"
					loginCommand="codex login"
					onRefresh={() => {}}
				/>,
			);
			expect(container.querySelector("[data-cli-login-hint]")).toBeNull();
			expect(container.textContent).not.toContain("暂未确认");
			expect(container.textContent).not.toContain("codex login");
			expect(container.querySelector("[data-cli-auth-probing]")).not.toBeNull();

			rerender(
				<OnboardingModelPicker
					mode="cli"
					engineName="Codex"
					value=""
					onChange={() => {}}
					options={[]}
					loading={false}
					authState="unconfirmed"
					loginCommand="codex login"
					onRefresh={() => {}}
				/>,
			);
			expect(container.querySelector("[data-cli-login-hint]")).not.toBeNull();
			expect(container.textContent).toContain("codex login");
		});
	});
});

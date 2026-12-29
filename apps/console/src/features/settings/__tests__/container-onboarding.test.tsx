// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { coldCache } from "@/data/cold-cache.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { probeOnboardingStatusLight } from "@/features/settings/onboarding-status.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { createMockHostBridge } from "../../../../test/features/desktop/helpers/mock-bridge.ts";
import { makeScanSnapshot } from "../../../../test/features/desktop/helpers/fixtures.ts";

afterEach(() => {
	cleanup();
	coldCache.clear();
	vi.unstubAllGlobals();
});

function gateway(containerIsolated = true, models: string[] = []): typeof fetch {
	return async input => {
		const url = new URL(String(input), location.origin).pathname;
		if (url === "/api/onboarding/status") return Response.json({ configured: false, containerIsolated, suggestedWorkspaceDir: "/tmp/projects" });
		if (url === "/api/onboarding/local-tools") return Response.json({
			ok: true, codingClis: [], localModels: [{
				id: "rt-ollama", runtime: "ollama", endpoint: "http://host.docker.internal:11434", reachable: models.length > 0, models,
			}],
		});
		if (url === "/api/settings") return Response.json({ settings: { rootRuntime: "api", workspaceDir: "/tmp/current" } });
		if (url === "/api/nodes") return Response.json({ nodes: [] });
		return Response.json({ code: "NOT_FOUND" }, { status: 404 });
	};
}

const hint = "当前运行在隔离容器中，容器内默认不包含本机命令行工具。建议直接配置云端模型密钥，或在宿主机运行 leaf node connect 配对本机环境。";

it("selects API after an empty container scan via the lightweight cold-start status and respects a manual switch", async () => {
	const fetchImpl = gateway();
	vi.stubGlobal("fetch", fetchImpl);
	const status = await probeOnboardingStatusLight();
	expect(status?.containerIsolated).toBe(true);
	const bridge = createGatewayHostBridge({ fetchImpl });
	const view = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={status!} />);
	await waitFor(() => expect(view.container.querySelector('[data-mode-tab="custom_api"]')?.getAttribute("aria-selected")).toBe("true"));
	expect(view.queryByText(hint)).toBeNull();
	fireEvent.click(view.container.querySelector('[data-mode-tab="local_tools"]')!);
	expect(view.getByText(hint)).toBeTruthy();
	expect(view.container.querySelector("[data-zero-cli-quick-install]")).toBeNull();
});

it("keeps an explicit local choice when the container status arrives after the scan", async () => {
	const bridge = createGatewayHostBridge({ fetchImpl: gateway() });
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const promise = gate.then(() => bridge.getOnboardingStatus!());
	const view = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={promise} />);
	await waitFor(() => expect(view.container.querySelector("[data-zero-cli-quick-install]")).toBeTruthy());
	fireEvent.click(view.container.querySelector('[data-mode-tab="local_tools"]')!);
	release();
	expect(await view.findByText(hint)).toBeTruthy();
});

it("explains Gemini CLI separately from the IDE and offers agy installation without selecting gemini", async () => {
	const note = "已检测到 Gemini CLI，但此项需使用独立的 Antigravity CLI（agy）。请安装并登录 agy，或直接选用其他已就绪的 CLI。";
	const base = gateway(false);
	const bridge = createGatewayHostBridge({
		fetchImpl: async (input, init) => new URL(String(input), location.origin).pathname === "/api/onboarding/local-tools"
			? Response.json({ ok: true, codingClis: [{
				id: "cli-antigravity", name: "Antigravity CLI", binaryPath: "", readiness: "unsupported", note,
			}], localModels: [] })
			: base(input, init),
	});
	const view = render(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/tmp/projects" />);
	const card = (await view.findByText(note)).closest("[data-engine-card]");
	expect(card?.textContent).not.toContain("Antigravity IDE");
	expect(card?.textContent).toContain("agy acp --login");
	expect(card?.querySelector("[data-cli-install-cmd]")).toBeTruthy();
	expect(card?.querySelector('[role="radio"]')).toBeNull();
});

it("hides host CLI install actions in an isolated server deployment", async () => {
	const base = createMockHostBridge({ latencyMs: 0 });
	const bridge = {
		...base,
		getOnboardingStatus: async () => ({
			configured: false,
			containerIsolated: true,
			workspaceDir: "/tmp/projects",
			configuredRuntimeCount: 0,
			configuredModels: [],
			providerKind: null,
			providerBaseUrl: null,
			onboardingCompleted: false,
			platform: "linux" as const,
		}),
		scanLocalTools: async () => makeScanSnapshot({
			codingClis: [{
				id: "cli-antigravity",
				name: "Antigravity IDE",
				binaryPath: "/opt/antigravity/Antigravity",
				version: null,
				readiness: "unsupported",
				credential: null,
				alreadyImported: false,
				ideDetected: true,
				ideInstallPath: "/opt/antigravity/Antigravity",
			}],
			localModels: [],
		}),
	};
	const view = render(<ColdStartOnboardingWizard bridge={bridge} initialWorkspaceDir="/tmp/projects" />);
	await waitFor(() => expect(view.container.querySelector('[data-ide-only-card="cli-antigravity"]')).toBeTruthy());
	expect(view.container.querySelectorAll("[data-cli-install-btn]")).toHaveLength(0);
});

it.each([true, false])("keeps local tools when a model is usable and gates the container notice (isolated=%s)", async isolated => {
	const bridge = createGatewayHostBridge({ fetchImpl: gateway(isolated, ["chat"]) });
	const view = render(<ColdStartOnboardingWizard bridge={bridge} />);
	await waitFor(() => expect(view.container.querySelector('[data-local-model-row="rt-ollama"]')).toBeTruthy());
	expect(Boolean(view.queryByText(hint))).toBe(isolated);
});

it.each(["discovery", "onboarding"])("guards the settings %s action until discard is confirmed", async action => {
	const open = vi.fn();
	const view = render(<SettingsPage fetchImpl={gateway()}
		onOpenSetup={action === "onboarding" ? open : undefined}
		onOpenDiscovery={action === "discovery" ? open : undefined} />);
	const input = await view.findByDisplayValue("/tmp/current") as HTMLInputElement;
	await waitFor(() => expect(input.disabled).toBe(false));
	const button = view.container.querySelector(`[data-open-${action}]`)!;
	fireEvent.change(input, { target: { value: "/tmp/draft" } });
	fireEvent.click(button);
	expect(open).not.toHaveBeenCalled();
	fireEvent.click(document.querySelector("[data-settings-leave-cancel]")!);
	expect(input.value).toBe("/tmp/draft");
	fireEvent.click(button);
	fireEvent.click(document.querySelector("[data-settings-leave-confirm]")!);
	expect(open).toHaveBeenCalledOnce();
});

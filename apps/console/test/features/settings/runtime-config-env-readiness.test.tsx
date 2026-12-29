// @vitest-environment jsdom
import {
	publishActiveRuntimeConfig,
	refreshActiveRuntimeConfig,
	resetActiveRuntimeCacheForTest,
	useActiveRuntimeConfigured,
	useRuntimeSnapshot,
} from "@/data/runtime-config.ts";
import { syncStore } from "@/data/sync-store.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap } from "../../helpers/fixtures.ts";

function RuntimeProbe() {
	const configured = useActiveRuntimeConfigured();
	const snap = useRuntimeSnapshot();
	return (
		<div
			data-probe
			data-configured={String(configured)}
			data-managed={String(snap?.managedRuntime === true)}
			data-managed-daily-used={String(snap?.managedQuota?.dailyUsedTokens ?? "")}
			data-workspace={snap?.workspaceDir ?? ""}
			data-provider={snap?.providerKind ?? ""}
			data-root-model={snap?.rootModel ?? ""}
			data-worker-model={snap?.workerModel ?? ""}
		/>
	);
}

describe("env-backed API provider readiness in runtime-config", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		resetActiveRuntimeCacheForTest();
		syncStore.reset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetActiveRuntimeCacheForTest();
		syncStore.reset();
		vi.restoreAllMocks();
	});

	it("recognizes env API credentials paired with LEAF_DEFAULT_MODEL and reads worker from fields when settings is non-empty", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					settings: { maxConcurrent: 4 },
					fields: [
						{ key: "worker", value: "openai/gpt-5" },
						{ key: "rootRuntime", value: "api" },
						{ key: "projectRuntime", value: "api" },
					],
					file: { rootModel: "openai/gpt-5" },
					models: ["openai/gpt-5"],
					credentials: [{ provider: "openai", configured: true, source: "env" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);

		act(() => root.render(<RuntimeProbe />));
		await act(async () => {
			await refreshActiveRuntimeConfig();
		});

		const el = container.querySelector("[data-probe]");
		expect(el?.getAttribute("data-configured")).toBe("true");
		expect(el?.getAttribute("data-provider")).toBe("openai");
		expect(el?.getAttribute("data-root-model")).toBe("openai/gpt-5");
		expect(el?.getAttribute("data-worker-model")).toBe("openai/gpt-5");
	});

	it("resolves built-in vendor default model for env-only keys in server onboardingDone=true mode while gating local onboardingDone=false", () => {
		syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
		act(() => {
			root.render(<RuntimeProbe />);
			publishActiveRuntimeConfig({
				settings: { maxConcurrent: 4 },
				fields: [{ key: "worker", value: "" }],
				file: { rootModel: "" },
				models: [],
				credentials: [{ provider: "anthropic", configured: true, source: "env" }],
			});
		});

		const el = container.querySelector("[data-probe]");
		expect(el?.getAttribute("data-configured")).toBe("true");
		expect(el?.getAttribute("data-provider")).toBe("anthropic");
		expect(el?.getAttribute("data-root-model")).toBe("claude-sonnet-5-6");
		expect(el?.getAttribute("data-worker-model")).toBe("claude-sonnet-5-6");

		// OpenAI and Gemini env-only keys also resolve to the shared official defaults
		act(() => {
			publishActiveRuntimeConfig({
				settings: {},
				file: { rootModel: "" },
				models: [],
				credentials: [{ provider: "openai", configured: true, source: "env" }],
			});
		});
		expect(el?.getAttribute("data-configured")).toBe("true");
		expect(el?.getAttribute("data-provider")).toBe("openai");
		expect(el?.getAttribute("data-root-model")).toBe("gpt-6.2-sol");
		expect(el?.getAttribute("data-worker-model")).toBe("gpt-6.2-sol");

		act(() => {
			publishActiveRuntimeConfig({
				settings: {},
				file: { rootModel: "" },
				models: [],
				credentials: [{ provider: "gemini", configured: true, source: "env" }],
			});
		});
		expect(el?.getAttribute("data-configured")).toBe("true");
		expect(el?.getAttribute("data-provider")).toBe("gemini");
		expect(el?.getAttribute("data-root-model")).toBe("gemini-3.8-flash");
		expect(el?.getAttribute("data-worker-model")).toBe("gemini-3.8-flash");

		// If bootstrap subsequently reports onboardingDone: false (local unauthenticated host-env guard),
		// useActiveRuntimeConfigured reactively flips to false so the setup banner stays visible.
		act(() => {
			syncStore.hydrate(makeBootstrap({ epoch: "ep-local-guard", onboardingDone: false }));
		});
		expect(el?.getAttribute("data-configured")).toBe("false");
		expect(el?.getAttribute("data-root-model")).toBe("");

		// Non-official custom baseUrl without model stays unconfigured even when onboardingDone is true.
		act(() => {
			syncStore.hydrate(makeBootstrap({ epoch: "ep-custom-relay", onboardingDone: true }));
			publishActiveRuntimeConfig({
				settings: {},
				file: { rootModel: "" },
				models: [],
				credentials: [
					{
						provider: "openai",
						configured: true,
						source: "env",
						baseUrl: "https://relay.example.invalid/v1",
					},
				],
			});
		});
		expect(el?.getAttribute("data-configured")).toBe("false");
		expect(el?.getAttribute("data-root-model")).toBe("");
	});

	it("preserves explicit empty settings.worker clear without falling back to stale fields", () => {
		act(() => {
			root.render(<RuntimeProbe />);
			publishActiveRuntimeConfig({
				settings: { "model.root": "gpt-5", worker: "" },
				fields: [{ key: "worker", value: "stale-worker-model" }],
				file: { rootModel: "gpt-5" },
				credentials: [{ provider: "openai", configured: true, source: "provider-keys.json" }],
			});
		});
		const el = container.querySelector("[data-probe]");
		expect(el?.getAttribute("data-configured")).toBe("true");
		expect(el?.getAttribute("data-root-model")).toBe("gpt-5");
		expect(el?.getAttribute("data-worker-model")).toBe("gpt-5");
	});

	it("keeps hosted runtime and quota after settings refresh", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({
				managedRuntime: true,
				settings: { onboardingCompleted: false },
				fields: [{ key: "workspaceDir", value: "/should/not/be-used" }],
			}), { status: 200, headers: { "content-type": "application/json" } }),
		);
		act(() => {
			root.render(<RuntimeProbe />);
			publishActiveRuntimeConfig({
				managedRuntime: true,
				managedQuota: { dailyLimitTokens: 100_000, hourlyLimitTokens: 20_000, dailyUsedTokens: 12_500, hourlyUsedTokens: 3_000 },
				workspaceDir: "/should/not/be-used",
				configured: true,
			});
		});
		const beforeRefresh = container.querySelector("[data-probe]");
		expect(beforeRefresh?.getAttribute("data-managed")).toBe("true");
		expect(beforeRefresh?.getAttribute("data-configured")).toBe("true");
		expect(beforeRefresh?.getAttribute("data-workspace")).toBe("");
		await act(async () => { await refreshActiveRuntimeConfig(); });

		const el = container.querySelector("[data-probe]");
		expect(el?.getAttribute("data-managed")).toBe("true");
		expect(el?.getAttribute("data-configured")).toBe("true");
		expect(el?.getAttribute("data-managed-daily-used")).toBe("12500");
		expect(el?.getAttribute("data-workspace")).toBe("");
	});
});

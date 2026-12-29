// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const NOW = Date.UTC(2026, 11, 25, 8, 0, 0);

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function setViewportWidth(width: number) {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, writable: true, value: width });
	window.dispatchEvent(new Event("resize"));
}

describe(
	"Settings dirty leave guard, direct-entry back fallback, non-contradictory CLI/API model card, " +
		"and Conversations root label & parked issues",
	() => {
	let dom: DomHarness;
	const origInnerWidth = window.innerWidth;
	const origFetch = globalThis.fetch;

	beforeEach(() => {
		dom = createDomHarness();
		localStorage.clear();
		resetActiveRuntimeCacheForTest();
		window.history.replaceState(null, "", "/");
		setViewportWidth(1440);
	});

	afterEach(() => {
		dom.unmount();
		setViewportWidth(origInnerWidth);
		globalThis.fetch = origFetch;
		localStorage.clear();
		syncStore.reset();
		resetActiveRuntimeCacheForTest();
		window.history.replaceState(null, "", "/");
		vi.restoreAllMocks();
	});

	it(
		"navigates cleanly to / when clicking ← 返回 on direct entry to /settings (including " +
			"self-referential /settings origin)",
		async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail({}));
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api",
				projectRuntime: "api" }, models: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true,
				workspaceDir: "/tmp/ws" });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			return jsonRes({ ok: true, items: [], nodes: [] });
		}) as unknown as typeof fetch;

		// 1) Direct entry to /settings with no prior history state -> ← 返回 navigates to /
		window.history.replaceState(null, "", "/settings");
		dom.render(<App />);
		await flushUntil(() => dom.container.querySelector("[data-settings-back]") !== null);

		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-settings-back]")!.click(); });
		await flushUntil(() => window.location.pathname === "/");
		expect(window.location.pathname).toBe("/");

		// 2) Self-referential /settings?window=7d -> /settings origin -> ← 返回 still falls back cleanly to /
		dom.unmount();
		dom = createDomHarness();
		window.history.replaceState({ origin: "/settings?window=7d", originLabel: "设置", leafIndex: 0 }, "", "/settings");
		dom.render(<App />);
		await flushUntil(() => dom.container.querySelector("[data-settings-back]") !== null);

		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-settings-back]")!.click(); });
		await flushUntil(() => window.location.pathname === "/");
		expect(window.location.pathname).toBe("/");
	});

	it("guards in-app navigation and ← 返回 immediately after editing thinking effort or memory notes without race windows",
		async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail({}));
			if (url.includes("/api/notes")) return jsonRes({ notes: [{ id: "note1", text: "初始记忆" }] });
			if (url.includes("/api/settings")) {
				return jsonRes({
					ok: true,
					settings: { rootRuntime: "api", projectRuntime: "api", reasoningEffort: "medium",
						compactAtTokens: 300000, workspaceDir: "/tmp/ws" },
					file: { rootModel: "gpt-5.4" },
					models: ["gpt-5.4"],
				});
			}
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true,
				workspaceDir: "/tmp/ws" });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			return jsonRes({ ok: true, items: [], nodes: [] });
		}) as unknown as typeof fetch;

		window.history.replaceState(null, "", "/settings");
		dom.render(<App />);
		await flushUntil(() => dom.container.querySelector<HTMLButtonElement>('[data-thinking-option="xhigh"]')
			?.disabled === false);

		// Click thinking effort "极高" and immediately click in-app nav in the next synchronous step
		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-thinking-option="xhigh"]')!.click();
		});
		expect(dom.container.querySelector('[data-settings-dirty="true"]')).not.toBeNull();

		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-rail-kanban]")!.click();
		});
		expect(dom.container.querySelector("[data-settings-leave-dialog]")).not.toBeNull();
		expect(window.location.pathname).toBe("/settings");

		// Cancel leave -> stay on /settings with "极高" still selected
		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-settings-leave-cancel]")!.click();
		});
		expect(dom.container.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(dom.container.querySelector('[data-thinking-option="xhigh"]')?.getAttribute("aria-pressed")).toBe("true");

		// Clicking ← 返回 while dirty also prompts; confirming discard navigates cleanly to / without double-prompting
		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-settings-back]")!.click();
		});
		expect(dom.container.querySelector("[data-settings-leave-dialog]")).not.toBeNull();
		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-settings-leave-confirm]")!.click();
		});
		await flushUntil(() => window.location.pathname === "/");
		expect(window.location.pathname).toBe("/");

		// Re-open /settings, edit a pinned memory note draft, and verify in-app navigation prompts before discarding
		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click();
		});
		await flushUntil(() => dom.container.querySelector('[data-settings-toc-item="settings-sec-memory"]') !== null);
		act(() => {
			dom.container.querySelector<HTMLAnchorElement>('[data-settings-toc-item="settings-sec-memory"]')!.click();
		});
		await flushUntil(() => dom.container.textContent?.includes("初始记忆") === true);
		const noteRowBtn = [...dom.container.querySelectorAll<HTMLButtonElement>("#settings-sec-memory button")]
			.find((b) => b.textContent?.includes("初始记忆"))!;
		act(() => { noteRowBtn.click(); });
		const noteArea = dom.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="记忆内容"]')!;
		act(() => { setTextareaValue(noteArea, "修改后的未保存记忆"); });

		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click();
		});
		expect(dom.container.querySelector("[data-settings-leave-dialog]")).not.toBeNull();
		expect(window.location.pathname).toBe("/settings");
	});

	it("eliminates contradictory API · 未配置 vs 当前实际使用 display when a CLI runtime is active or when API is unconfigured",
		async () => {
		// Case A: Real Gateway default payload (no explicit rootRuntime in settings, fields default to api, credentials=[])
		// while rootActor in syncStore is actively served by codex-cli/gpt-5.4
		syncStore.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", model: "codex-cli/gpt-5.4", updatedAt: NOW }],
		}));
		const cliFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) {
				return jsonRes({
					ok: true,
					settings: {},
					fields: [
						{ key: "rootRuntime", value: "api", file: "api", applies: "now" },
						{ key: "projectRuntime", value: "api", file: "api", applies: "new" },
					],
					credentials: [],
					models: ["gpt-5.4"],
					file: { rootModel: "gpt-5.4" },
				});
			}
			if (url.includes("/api/onboarding/local-tools")) {
				return jsonRes({ ok: true, codingClis: [{ id: "cli-codex", readiness: "ready" }] });
			}
			if (url.includes("/api/onboarding/cli-models")) {
				return jsonRes({ ok: true, cliId: "cli-codex", installationState: "available",
					authState: "authenticated", defaultModel: "gpt-5.4", models: ["gpt-5.4"] });
			}
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			return jsonRes({ ok: true, nodes: [] });
		}) as unknown as typeof fetch;

		dom.render(<SettingsPage showDesktopCapabilities fetchImpl={cliFetch} spendCache={new ColdCache()} />);
		await flushUntil(() => dom.container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')
			?.getAttribute("aria-pressed") === "true");

		const modelCard = dom.container.querySelector<HTMLElement>("[data-settings-model-section]")!;
		const apiPill = modelCard.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:api"]')!;
		expect(apiPill.textContent?.trim()).toBe("API");
		expect(modelCard.textContent).not.toContain("API · 未配置");
		expect(modelCard.textContent).not.toContain("API 未配置可用凭证");
		expect(modelCard.querySelector('[role="alert"]')).toBeNull();
		expect(modelCard.querySelector("[data-settings-api-optional-hint]")?.textContent).toBe("API 密钥未配置（当前使用本地 CLI）");
		expect(modelCard.querySelector('[data-default-model-hint="root"]')?.textContent).toContain(
			"当前实际使用 Codex CLI 默认（gpt-5.4）");

		// Case B: Unconfigured API mode (no CLI active, credentials=[]) -> never claims "当前实际使用 gpt-5.4"
		dom.unmount();
		dom = createDomHarness();
		syncStore.reset();
		resetActiveRuntimeCacheForTest();
		const unconfiguredApiFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) {
				return jsonRes({
					ok: true,
					settings: { rootRuntime: "api", projectRuntime: "api" },
					credentials: [],
					models: ["gpt-5.4"],
					file: { rootModel: "gpt-5.4" },
				});
			}
			if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			return jsonRes({ ok: true, nodes: [] });
		}) as unknown as typeof fetch;

		dom.render(<SettingsPage showDesktopCapabilities fetchImpl={unconfiguredApiFetch} spendCache={new ColdCache()} />);
		await flushUntil(() => dom.container.querySelector('[data-runtime-option="rootRuntime:api"]')
			?.textContent?.includes("未配置") === true);

		const unconfCard = dom.container.querySelector<HTMLElement>("[data-settings-model-section]")!;
		expect(unconfCard.querySelector("[data-settings-active-runtime]")?.textContent).toContain("API · 未配置密钥");
		expect(unconfCard.querySelector('[data-default-model-hint="root"]')?.textContent).toBe("跟随默认（配置 API 密钥后将使用 gpt-5.4）");
		expect(unconfCard.querySelector('[data-default-model-hint="root"]')?.textContent).not.toContain("当前实际使用");
	});

	it("omits issue ID prefix on root coordinator in /conversations and includes parked issues in 关联工单", async () => {
		const rootActor = {
			id: "agent1",
			name: "Master",
			kind: "root" as const,
			role: "root",
			status: "running" as const,
			issueId: "I6",
			updatedAt: NOW - 1_000,
		} as WireActor;
		const workerActor: WireActor = {
			id: "w-parked-owner",
			name: "归档巡检助手",
			kind: "worker",
			status: "running",
			parentId: "agent1",
			issueId: "I101",
			model: "codex-cli/gpt-5.4",
			updatedAt: NOW - 500,
		};
		const issues: WireIssueSummary[] = [
			makeIssue({ id: "I6", title: "主控刚建的待办工单", assigneeId: "agent1", state: "todo", status: "todo",
				updatedAt: NOW - 800 }),
			makeIssue({ id: "I101", title: "正在推进的主工单", assigneeId: "w-parked-owner", state: "in_progress",
				status: "doing", updatedAt: NOW - 500 }),
			makeIssue({ id: "I102", title: "暂时搁置的关联工单", assigneeId: "w-parked-owner", state: "todo",
				status: "todo", deferUntil: -1, updatedAt: NOW - 600 }),
		];
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [rootActor, workerActor], openIssues: issues }));
		const lane = new LiveLaneStore();
		vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ entries: [], truncated: false, agents: [] })));
		localStorage.setItem("leaf.chat.treeOpen", "true");
		localStorage.setItem("leaf.chat.issuesOpen", "true");

		dom.render(
			<ConversationsPage
				actorId="w-parked-owner"
				store={store}
				onSelectActor={() => {}}
				onOpenIssue={() => {}}
				renderConversation={(ctx) => (
					<BranchConversation
						actor={ctx.actor}
						issues={ctx.issues}
						headerLeading={ctx.headerLeading}
						headerTrailing={ctx.headerTrailing}
						headerExtra={ctx.issueStrip}
						issueCardHiddenClass={ctx.issueCardHiddenClass}
						onOpenIssue={ctx.onOpenIssue}
						store={store}
						liveLane={lane}
					/>
				)}
			/>,
		);
		await flushMicrotasks();

		// 1) The worker row shows the human title exactly once.
		const rootRow = dom.container.querySelector<HTMLElement>('[data-actor-row="agent1"]')!;
		expect(rootRow).not.toBeNull();
		expect(rootRow.querySelector("[data-actor-row-issue]")).toBeNull();
		expect(rootRow.textContent).toContain("Leaf Agent");
		expect(rootRow.textContent).not.toContain("I6");

		const workerRow = dom.container.querySelector<HTMLElement>('[data-actor-row="w-parked-owner"]')!;
		expect(workerRow.querySelector('[data-actor-row-issue="I101"]')?.textContent).toBe("正在推进的主工单");
		expect(workerRow.textContent?.match(/正在推进的主工单/g)).toHaveLength(1);
		expect(workerRow.textContent).not.toMatch(/I\d+/);

		// 2) Parked linked issue I102 is shown in 关联工单 toggle count, strip, and BranchSummary pane
		const toggleBtn = dom.container.querySelector<HTMLButtonElement>("[data-chat-toggle-issues]");
		expect(toggleBtn).not.toBeNull();
		expect(toggleBtn?.textContent).toContain("2");

		const strip = dom.container.querySelector<HTMLElement>("[data-linked-issue-strip]")!;
		expect(strip).not.toBeNull();
		expect(strip.textContent).toContain("暂时搁置的关联工单");
		expect(strip.textContent).not.toMatch(/I\d+/);

		const summaryPane = dom.container.querySelector<HTMLElement>("[data-branch-summary-pane]")!;
		expect(summaryPane).not.toBeNull();
		expect(summaryPane.querySelector('[data-linked-issue="I101"]')).not.toBeNull();
		const parkedItem = summaryPane.querySelector<HTMLElement>('[data-linked-issue="I102"]');
		expect(parkedItem).not.toBeNull();
		expect(parkedItem?.textContent).toContain("暂时搁置的关联工单");
	});
});

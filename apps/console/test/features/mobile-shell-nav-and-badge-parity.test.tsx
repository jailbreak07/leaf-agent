// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { compile } from "tailwindcss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { ChatRuntimeStatusStrip } from "@/features/chat/ChatRuntimeStatusStrip.tsx";
import { mediaStyleRules, mountStylesheet, topLevelStyleRules } from "../helpers/cssom.ts";
import { flushLazy } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";

describe("390×844 workbench navigation", () => {
	beforeEach(() => {
		vi.stubGlobal("innerWidth", 390);
		vi.stubGlobal("innerHeight", 844);
		localStorage.clear();
		coldCache.clear();
		syncStore.reset();
	});

	afterEach(() => {
		cleanup();
		window.history.replaceState(null, "", "/");
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		localStorage.clear();
	});

	function openApp(path: string) {
		window.history.replaceState(null, "", path);
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		const boot = makeBootstrap({ onboardingDone: true });
		boot.actors.push({ id: "worker", name: "Review", kind: "worker", status: "running", parentId: "root", updatedAt: Date.now() });
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(boot);
		const rail = seedOwnerRail(syncStore, { pending: [
			makeOwnerRailItem({ id: "I1", attentionKind: "needs_reply" }),
			makeOwnerRailItem({ id: "I2", status: "done", attentionKind: "unread", isUnread: true, latestVisibleSeq: 9, result: "Report" }),
		] });
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(rail);
			if (url.includes("/api/agents")) return jsonRes({ actors: boot.actors });
			if (url.includes("/api/branches/")) return jsonRes({ entries: [], truncated: false });
			if (url.includes("/api/settings")) return jsonRes({ settings: {}, fields: [], providers: [] });
			if (url.includes("/api/session")) return jsonRes({ authenticated: true });
			return jsonRes({}, 404);
		});
		return render(<App />).container;
	}

	it("keeps both bars on direct list entry and falls back to the overview", async () => {
		const page = openApp("/conversations");
		await flushLazy(() => !!page.querySelector("[data-topbar]") && !!page.querySelector("[data-branch-tree]"));
		expect(page.querySelector("[data-topbar]")).not.toBeNull();
		expect(page.querySelectorAll("[data-mobile-nav] [data-mobile-nav-tab]")).toHaveLength(5);
		expect(page.querySelector("[data-mobile-nav] [aria-current]")?.getAttribute("data-mobile-nav-tab")).toBe("chat");
		fireEvent.click(page.querySelector("[data-branch-tree] [data-chat-back]")!);
		expect(window.location.pathname).toBe("/");
	});

	it("opens the list from settings, isolates the thread and restores each origin on back", async () => {
		const page = openApp("/settings");
		const open = await screen.findByRole("button", { name: "打开列表" }, { timeout: 3000 });
		expect(page.textContent).toContain("后台对话记录");
		expect(page.textContent).toContain("查看后台子任务的历史对话");
		fireEvent.click(open);
		expect(window.location.pathname).toBe("/conversations");
		await flushLazy(() => !!page.querySelector('[data-actor-row="worker"]'));
		fireEvent.click(page.querySelector('[data-actor-row="worker"]')!);
		expect(window.location.pathname).toBe("/conversations/worker");
		await flushLazy(() => !!page.querySelector("[data-branch-conversation]"));
		expect(page.querySelector("[data-topbar], [data-mobile-nav]")).toBeNull();
		fireEvent.click(page.querySelector("[data-branch-conversation] [data-chat-back]")!);
		await flushLazy(() => !!page.querySelector("[data-branch-tree]"));
		expect(window.location.pathname).toBe("/conversations");
		expect(page.querySelector("[data-mobile-nav]")).not.toBeNull();
		fireEvent.click(page.querySelector("[data-branch-tree] [data-chat-back]")!);
		await flushLazy(() => !!page.querySelector("[data-settings-page]"));
		expect(window.location.pathname).toBe("/settings");
	});

	it("counts both the reply and unread result on both bars and labels the home action", async () => {
		const page = openApp("/chat");
		const brand = await screen.findByRole("button", { name: "返回工作台首页" }, { timeout: 3000 });
		expect(brand.title).toBe("返回工作台首页");
		const badge = brand.querySelector<HTMLElement>("[data-todo-count]");
		expect(badge?.textContent).toBe("2");
		expect(badge?.title).toBe("待处理 2 项");
		expect(page.querySelector("[data-mobile-todo-count]")?.textContent).toBe("2");
		fireEvent.click(brand);
		expect(window.location.pathname).toBe("/");
	});

	it("keeps a single login status line with inline reauth and switch-tool actions on small screens", async () => {
		const onOpenSettings = vi.fn();
		const { container } = render(<ChatRuntimeStatusStrip
			actor={{ id: "root", kind: "root", name: "Leaf Agent", status: "held", holdReason: "auth_required:codex", updatedAt: Date.now() }}
			allActors={[]} activeIssueId={null} messages={[]} awaitingReplySince={null} onOpenSettings={onOpenSettings}
		/>);
		const strip = container.querySelector('[data-chat-auth-recovery="true"]')!;
		const message = screen.getByText("当前命令行工具登录已过期，重新登录后将自动继续刚才的对话。").parentElement!;
		expect(message.textContent).toBe("当前命令行工具登录已过期，重新登录后将自动继续刚才的对话。");
		expect(strip.classList.contains("h-7")).toBe(true);
		expect(strip.classList.contains("min-w-0")).toBe(true);
		expect(strip.classList.contains("overflow-hidden")).toBe(true);
		expect(message.title).toBe(message.textContent);
		expect(strip.querySelector("[data-chat-inline-reauth]")?.textContent).toBe("重新登录");
		const switchToolBtn = strip.querySelector<HTMLButtonElement>("[data-runtime-open-settings]");
		expect(switchToolBtn?.textContent).toBe("更换工具");
		expect(strip.querySelectorAll("button")).toHaveLength(2);
		expect(screen.queryByRole("button", { name: "前往登录" })).toBeNull();
		fireEvent.click(switchToolBtn!);
		expect(onOpenSettings).toHaveBeenCalledOnce();

		// jsdom has no layout engine. Inspect the responsive CSS generated for the rendered message.
		const compiler = await compile("@theme { --breakpoint-sm: 40rem; } @tailwind utilities;");
		const sheet = mountStylesheet(compiler.build([...message.classList]));
		try {
			const mobile = [...topLevelStyleRules(sheet), ...mediaStyleRules(sheet, "width < 40rem")];
			const values = (property: string) => mobile.map(rule => rule.style.getPropertyValue(property)).filter(Boolean);
			expect(values("white-space")).toContain("nowrap");
			expect(values("text-overflow")).toContain("ellipsis");
		} finally {
			sheet.remove();
		}
	});
});

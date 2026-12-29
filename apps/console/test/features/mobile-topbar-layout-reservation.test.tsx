// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import type { WireIssueDetail } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { flushLazy } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";

const topBarGate = vi.hoisted(() => {
	let release: (() => void) | null = null;
	let pending: Promise<void> | null = null;
	return {
		hold() {
			pending = new Promise<void>((resolve) => { release = resolve; });
		},
		release() {
			release?.();
			release = null;
			pending = null;
		},
		wait() {
			return pending ?? Promise.resolve();
		},
	};
});

vi.mock("@/features/workbench/TopBar.tsx", async (importOriginal) => {
	await topBarGate.wait();
	return importOriginal();
});

const NOW = Date.UTC(2026, 11, 22, 6, 30, 0);

function setViewportWidth(w: number): void {
	Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
	Object.defineProperty(document.documentElement, "clientWidth", { value: w, configurable: true, writable: true });
}

function seedFixture() {
	const issue = makeIssue({ id: "I101", title: "待拍板工单", status: "doing", openRequestCount: 1,
		ownerSignal: "needs_decision" });
	const boot = makeBootstrap({
		epoch: "e-5054",
		onboardingDone: true,
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [issue],
		recentMessages: [{ id: "inbox:1", seq: 1, threadId: "issue:I101", issueId: "I101", senderId: "root",
			role: "assistant", text: "请确认方案", createdAt: NOW }],
	});
	const rail = makeOwnerRail({
		pending: [railItemFromIssue(issue, { attentionKind: "needs_reply", openRequestCount: 1 })],
		recent: [],
	});
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.includes("/api/autopilot")) return jsonRes({ ok: true, mode: "daily", remainingMs: null,
			autopilotUntil: null });
		if (url.includes("/api/issues/owner-rail")) return jsonRes(rail);
		if (url.includes("/api/issues/I101")) return jsonRes({ ...issue, body: "# 方案说明",
			replies: boot.recentMessages } satisfies WireIssueDetail);
		return jsonRes({ ok: true });
	}));
	syncStore.setAuthState({ authenticated: true, checked: true });
	syncStore.hydrate(boot);
	seedOwnerRail(syncStore, rail);
}

describe("mobile inbox reserves 52px slot while lazy TopBar loads", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origInnerWidth = window.innerWidth;

	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		localStorage.clear();
		localStorage.setItem("leaf.onboarding.dismissed", "1");
		coldCache.clear();
		syncStore.reset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
	});

	afterEach(() => {
		topBarGate.release();
		act(() => root.unmount());
		container.remove();
		setViewportWidth(origInnerWidth);
		localStorage.clear();
		window.history.replaceState(null, "", "/");
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("omits the TopBar placeholder on mobile issue detail and desktop viewports", async () => {
		topBarGate.hold();
		seedFixture();

		// Mobile issue detail (/issue/I101): no TopBar and no placeholder
		setViewportWidth(320);
		window.history.replaceState(null, "", "/issue/I101");
		act(() => root.render(<App />));
		await flushLazy(() => !!container.querySelector('[data-chat-context-bar] [data-mobile-issue-tabs]'));
		expect(container.querySelector("[data-topbar]")).toBeNull();
		expect(container.querySelector("[data-topbar-placeholder]")).toBeNull();

		// Desktop (/): no TopBar and no placeholder
		act(() => root.unmount());
		root = createRoot(container);
		setViewportWidth(1440);
		window.history.replaceState(null, "", "/");
		act(() => root.render(<App />));
		await flushLazy(() => !!container.querySelector('[data-inbox-item="I101"]'));
		expect(container.querySelector("[data-topbar]")).toBeNull();
		expect(container.querySelector("[data-topbar-placeholder]")).toBeNull();
	});

	it("renders a 52px mobile TopBar placeholder while TopBar chunk is pending, then swaps seamlessly to TopBar",
		async () => {
		topBarGate.hold();
		seedFixture();
		setViewportWidth(320);

		act(() => root.render(<App />));
		await flushLazy(() => !!container.querySelector('[data-inbox-item="I101"]'));

		// Inbox rail is already interactive with its built-in mobile header hidden
		expect(container.querySelector("[data-inbox-header]")).toBeNull();
		expect(container.querySelector("[data-topbar]")).toBeNull();

		const placeholder = container.querySelector<HTMLElement>("[data-topbar-placeholder]");
		expect(placeholder).not.toBeNull();
		expect(placeholder!.getAttribute("aria-hidden")).toBe("true");
		const placeholderClasses = placeholder!.className.split(/\s+/);
		for (const cls of ["h-12", "max-md:h-[52px]", "shrink-0", "w-full", "border-b", "border-rule", "bg-bg"]) {
			expect(placeholderClasses).toContain(cls);
		}
		const shellWrapper = container.querySelector("[data-workbench-shell]")?.parentElement;
		expect(placeholder!.nextElementSibling).toBe(shellWrapper);

		// Release delayed TopBar chunk and verify swap in the exact same slot
		await act(async () => { topBarGate.release(); });
		await flushLazy(() => !!container.querySelector("[data-topbar]"));
		expect(container.querySelector("[data-topbar-placeholder]")).toBeNull();
		const topbar = container.querySelector<HTMLElement>("[data-topbar]")!;
		expect(topbar.nextElementSibling).toBe(shellWrapper);
		const topbarClasses = topbar.className.split(/\s+/);
		for (const cls of ["h-12", "max-md:h-[52px]", "shrink-0", "border-b"]) {
			expect(topbarClasses).toContain(cls);
		}
	});
});

// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://console.example.org/"}
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { isLocalHostAccess } from "@/core/state/platform.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { flushLazy, setInputValue, setTextareaValue } from "../../helpers/dom.ts";
import { makeBootstrap, makeIssue } from "../../helpers/fixtures.ts";
import { makeOwnerRail } from "../../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../../helpers/render.ts";

let dom: DomHarness;
const get = (selector: string) => document.querySelector<HTMLElement>(selector);
const waitFor = async (selector: string) => {
	await flushLazy(() => !!get(selector), 5000);
	expect(get(selector), selector).toBeTruthy();
	return get(selector)!;
};

beforeEach(() => {
	dom = createDomHarness();
	localStorage.clear();
	coldCache.clear();
	window.history.replaceState(null, "", "/");
	Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
	vi.spyOn(syncEngine, "start").mockImplementation(() => {});
	vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
	vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
	syncStore.reset();
});
afterEach(() => {
	dom.unmount();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	syncStore.reset();
});

function boot(onboardingDone: boolean) {
	const issue = makeIssue({ id: "I11", title: "New task" });
	const writes: unknown[] = [];
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		const path = String(url);
		if (path.includes("/api/onboarding/status")) {
			return Response.json({ configured: onboardingDone, onboardingCompleted: onboardingDone });
		}
		if (path.includes("/api/issues/owner-rail")) return Response.json(makeOwnerRail({}));
		if (init?.method === "POST" && (path.endsWith("/api/issues") || path.endsWith("/say"))) {
			writes.push([path, JSON.parse(String(init.body))]);
			return Response.json({ issue, seq: 11, inboxSeq: 11 });
		}
		if (path.includes("/api/issues/I11")) return Response.json({ issue, replies: [] });
		return Response.json({ settings: {}, items: [], issues: [] });
	});
	syncStore.hydrate(makeBootstrap({ onboardingDone }));
	syncStore.setAuthState({ checked: true, authenticated: true });
	syncStore.setConnectionStatus("open");
	dom.render(<App />);
	return writes;
}

it("offers onboarding to a signed-in remote owner and keeps desktop settings local", async () => {
	expect(isLocalHostAccess()).toBe(false);
	boot(false);
	await waitFor("[data-desktop-onboarding-modal]");
	expect((await waitFor("[data-empty-open-setup]")).textContent).toContain("立即配置");
	expect(get("[data-chat-setup-banner]")).toBeNull();
	expect(get("[data-local-onboarding-tour]")).toBeNull();
});

it("keeps remote reconfiguration available with no desktop controls", async () => {
	window.history.replaceState(null, "", "/settings");
	boot(true);
	await waitFor("[data-open-onboarding]");
	expect(get("[data-settings-desktop-capabilities]")).toBeNull();
});

it("creates from the rail and sends a reply after reopening the desktop chat to that same issue", async () => {
	const writes = boot(true);
	const create = await waitFor("[data-inbox-create]");
	act(() => create.click());
	const title = await waitFor("[data-create-issue-title]");
	act(() => setInputValue(title as HTMLInputElement, "New task"));
	act(() => get("[data-create-issue-save]")!.click());
	await waitFor('[data-issue-detail-pane="I11"]');
	expect(window.location.pathname).toBe("/issue/I11");
	expect(writes).toEqual([["/api/issues", {
		title: "New task", priority: 2, assignee: null, clientMutationId: expect.any(String), idempotencyKey: expect.any(String),
	}]]);
	const collapse = await waitFor("[data-chat-collapse]");
	act(() => collapse.click());
	const reopen = await waitFor("[data-chat-reopen]");
	expect(get("[data-issue-detail-pane] :is(input, textarea, [data-chat-pane])")).toBeNull();
	expect(get("[data-unified-composer]")).toBeNull();
	act(() => reopen.click());
	const input = await waitFor('[data-pane="chat"] textarea') as HTMLTextAreaElement;
	expect(document.querySelectorAll("[data-unified-composer] textarea")).toHaveLength(1);
	act(() => setTextareaValue(input, "Proceed"));
	act(() => get('[data-pane="chat"] [data-chat-send]')!.click());
	await flushLazy(() => writes.length === 2, 8000);
	expect(writes[1]).toEqual(["/api/issues/I11/say", expect.objectContaining({ text: "Proceed" })]);
});

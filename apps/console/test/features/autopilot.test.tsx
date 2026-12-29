// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SyncStore } from "@/data/sync-store.ts";
import { AutopilotControl, AutopilotProvider } from "@/features/workbench/AutopilotControl.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

const daily = { ok: true, mode: "daily", remainingMs: null, autopilotUntil: null };
const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json(daily));
const host = document.createElement("div");
let store: SyncStore, root: ReturnType<typeof createRoot>;
const render = (key = "chat") => act(async () => root.render(<AutopilotProvider store={store}><AutopilotControl key={key} /><ToastHost /></AutopilotProvider>));
const get = (key: string) => document.querySelector<HTMLButtonElement>(`[data-autopilot-${key}]`)!;
const click = async (key: string) => {
	await act(async () => get(key).click());
	if (key === "trigger" && get("panel")) await act(async () => { await vi.dynamicImportSettled(); });
};
const mode = () => host.querySelector<HTMLElement>("[data-autopilot]")!.dataset.autopilot;
const expectAction = (action: string, allowDiscovery = ["once", "stop"].includes(action) ? undefined : false, autopilotUntil?: number) => expect(request).toHaveBeenLastCalledWith("/api/autopilot", expect.objectContaining({ method: "POST", body: JSON.stringify({ action, allowDiscovery, autopilotUntil }) }));
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("fetch", request);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	store = new SyncStore();
	store.hydrate(makeBootstrap({ onboardingDone: true }));
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	request.mockClear();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("tracks standby across actor, ready queue, discovery and timed lease transitions", async () => {
	const lease = { ...daily, ok: true, mode: "continuous", allowDiscovery: false, hasReadyTodo: false } as const;
	request.mockResolvedValueOnce(Response.json(lease));
	await render();
	const standby = () => {
		expect(get("trigger").textContent).toBe("一直推进 · 待命中");
		expect(get("trigger").title).toBe("当前无待办且无运行中任务，有新任务会自动继续");
		expect(get("trigger").firstElementChild?.className).not.toMatch(/bg-ok|animate/);
	};
	standby();
	for (const kind of ["worker", "root"] as const) {
		const update = (status: "running" | "idle") => act(() => {
			store.applyAction({ seq: store.appliedSeq + 1, entityType: "actor", entityId: kind, op: "upsert",
				payload: { id: kind, kind, name: kind, status, updatedAt: Date.now() } });
		});
		update("running");
		expect(get("trigger").textContent).toBe("一直推进");
		expect(get("trigger").firstElementChild?.className).toContain("bg-ok");
		update("idle");
		await act(async () => { await vi.advanceTimersByTimeAsync(250); });
		standby();
	}
	for (const ready of [true, false]) {
		request.mockResolvedValueOnce(Response.json({ ...lease, hasReadyTodo: ready }));
		act(() => { store.applyAction({ seq: store.appliedSeq + 1, entityType: "issue", entityId: "I1", op: "upsert",
			payload: makeIssue({ status: ready ? "todo" : "doing" }) }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(250); });
		expect(get("trigger").textContent).toBe(ready ? "一直推进" : "一直推进 · 待命中");
	}
	act(() => store.setAutopilot({ ...lease, allowDiscovery: true }));
	expect(get("trigger").textContent).toBe("一直推进");
	act(() => store.setAutopilot({ ...lease, mode: "timed", remainingMs: 7200000, autopilotUntil: Date.now() + 7200000 }));
	expect(get("trigger").textContent).toMatch(/02:00:00.* · 待命中$/);
	await click("stop");
	expectAction("stop");
	expect(mode()).toBe("daily");
});

it("restores focus on Escape but leaves the trigger unfocused after an outside click", async () => {
	await render();
	await click("trigger");
	act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
	expect(document.activeElement).toBe(get("trigger"));
	await click("trigger");
	act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
	expect(document.activeElement).not.toBe(get("trigger"));
	expect(get("trigger").getAttribute("aria-expanded")).toBe("false");
});

it("keeps the dialog popover open while trapping Tab at both ends", async () => {
	await render();
	await click("trigger");
	const first = get("seg=daily"), last = get("seg=active");
	act(() => { last.focus(); last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
	expect(document.activeElement).toBe(first);
	expect(get("trigger").getAttribute("aria-expanded")).toBe("true");
	act(() => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })); });
	expect(document.activeElement).toBe(last);
	expect(get("trigger").getAttribute("aria-expanded")).toBe("true");
});

it("switches seg=active to tier-picking view without posting or closing, toggles back to daily cleanly, and starts once only on explicit tier click", async () => {
	await render();
	await click("trigger");
	expect(get("trigger").title).toBe("查看或切换推进模式");
	expect(get("desc").textContent).toBe("只按你的对话指令执行，做完即停");
	expect(get("seg=daily").getAttribute("aria-pressed")).toBe("true");
	expect(get("seg=active").getAttribute("aria-pressed")).toBe("false");
	expect(get("seg=active").title).not.toContain("立即开启");
	expect(document.querySelectorAll("[data-autopilot-action]")).toHaveLength(0);
	expect(get("discovery")).toBeNull();
	expect(get("timer-label")).toBeNull();
	expect(get("panel").querySelectorAll("button")).toHaveLength(2);

	const callsBeforeSeg = request.mock.calls.length;
	await click("seg=active");
	expect(request.mock.calls.length).toBe(callsBeforeSeg);
	expect(mode()).toBe("daily");
	expect(get("seg=active").getAttribute("aria-pressed")).toBe("true");
	expect(get("seg=daily").getAttribute("aria-pressed")).toBe("false");
	expect(get("view").dataset.autopilotView).toBe("active");
	expect(get("discovery").textContent).toBe("待办清空后探索新活");
	expect(document.querySelectorAll("[data-autopilot-action]")).toHaveLength(5);

	await click("seg=daily");
	expect(request.mock.calls.length).toBe(callsBeforeSeg);
	expect(mode()).toBe("daily");
	expect(get("seg=daily").getAttribute("aria-pressed")).toBe("true");
	expect(get("seg=active").getAttribute("aria-pressed")).toBe("false");
	expect(get("view").dataset.autopilotView).toBe("daily");

	await click("seg=active");
	act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
	await click("trigger");
	expect(get("seg=daily").getAttribute("aria-pressed")).toBe("true");
	expect(get("view").dataset.autopilotView).toBe("daily");

	await click("seg=active");
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "once", inboxSeq: 42 }));
	await click("action=once");
	expectAction("once");
	expect(get("action=once")).toBeNull();
	expect(mode()).toBe("once");
	const callsAfterStart = request.mock.calls.length;
	await click("trigger");
	expect(get("seg=active").getAttribute("aria-pressed")).toBe("true");
	expect(get("action=once").getAttribute("aria-pressed")).toBe("true");
	await click("seg=active");
	expect(request.mock.calls.length).toBe(callsAfterStart);
	await render("collapsed");
	expect(mode()).toBe("once");
	expect(get("stop").parentNode).toBe(get("trigger").parentNode);
	act(() => store.hydrate(makeBootstrap({ actors: [{ id: "root", kind: "root", name: "Root", status: "running", updatedAt: Date.now() }] })));
	act(() => store.hydrate(makeBootstrap()));
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "once", inboxSeq: 42 }));
	await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
	expect(mode()).toBe("once");
	act(() => store.hydrate(makeBootstrap()));
	await act(async () => { await vi.advanceTimersByTimeAsync(250); });
	expect(mode()).toBe("daily");
});

it.each(["2h", "8h", "24h"] as const)("starts %s, highlights only the chosen timed gear when reopened, and rechecks on expiry", async action => {
	await render();
	await click("trigger");
	await click("seg=active");
	const until = Date.now() + 2000;
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "timed", remainingMs: 2000, autopilotUntil: until }));
	await click(`action="${action}"`);
	expectAction(action);
	expect(get("trigger").textContent).toContain("00:00:02");
	await click("trigger");
	for (const gear of ["2h", "8h", "24h", "continuous"]) {
		const btn = get(`action="${gear}"`);
		expect(btn.getAttribute("aria-pressed")).toBe(String(gear === action));
		expect(btn.className).not.toMatch(/\bborder\b/);
		expect(btn.classList.contains("bg-selected")).toBe(gear === action);
		expect(!!btn.querySelector("svg.lucide-check")).toBe(gear === action);
	}
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "timed", remainingMs: 1500, autopilotUntil: until }));
	await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
	expect(get(`action="${action}"`).getAttribute("aria-pressed")).toBe("true");
	await click("trigger");
	act(() => vi.advanceTimersByTime(1000));
	expect(get("trigger").textContent).toContain("00:00:01");
	await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
	expect(mode()).toBe("daily");
	expect(request.mock.calls.at(-1)?.[1].method).toBe("GET");
});

it.each([
	[7_100_000, "2h"],
	[28_700_000, "8h"],
	[86_300_000, "24h"],
] as const)("infers %s timed gear from server/SSE snapshot without local click", async (remainingMs, expectedGear) => {
	const until = Date.now() + remainingMs;
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "timed", remainingMs, autopilotUntil: until }));
	await render();
	await click("trigger");
	for (const gear of ["2h", "8h", "24h", "continuous"]) {
		const btn = get(`action="${gear}"`);
		expect(btn.getAttribute("aria-pressed")).toBe(String(gear === expectedGear));
		expect(btn.className).not.toMatch(/\bborder\b/);
		expect(btn.classList.contains("bg-selected")).toBe(gear === expectedGear);
		expect(!!btn.querySelector("svg.lucide-check")).toBe(gear === expectedGear);
	}
	const nextUntil = Date.now() + 7_200_000;
	act(() => store.setAutopilot({ ok: true, mode: "timed", remainingMs: 7_200_000, autopilotUntil: nextUntil }));
	expect(get('action="2h"').getAttribute("aria-pressed")).toBe("true");
	expect(get('action="2h"').classList.contains("bg-selected")).toBe(true);
});

it.each(["stop", "popover-stop"])("stops continuous mode via %s", async target => {
	await render();
	await click("trigger");
	await click("seg=active");
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "continuous" }));
	await click("action=continuous");
	expectAction("continuous");
	expect(get("trigger").textContent).toBe("一直推进");
	expect(mode()).toBe("continuous");
	if (target !== "stop") await click("trigger");
	await click(target);
	expectAction("stop");
	expect(mode()).toBe("daily");
});

it.each([
	["timed", 'action="2h"'],
	["continuous", 'action="continuous"'],
	["once", "action=once"],
] as const)("previews daily while %s is active and stops only on explicit confirmation", async (runningMode, action) => {
	await render();
	await click("trigger");
	await click("seg=active");
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: runningMode, remainingMs: runningMode === "timed" ? 7_200_000 : null, autopilotUntil: runningMode === "timed" ? Date.now() + 7_200_000 : null }));
	await click(action);
	expect(mode()).toBe(runningMode);
	await click("trigger");
	const callsBeforePreview = request.mock.calls.length;
	await click("seg=daily");
	expect(request.mock.calls.length).toBe(callsBeforePreview);
	expect(get("view").dataset.autopilotView).toBe("daily");
	expect(get("desc").textContent).toBe("只按你的对话指令执行，做完即停");
	expect(get("confirm-daily")).not.toBeNull();
	await click("seg=active");
	expect(request.mock.calls.length).toBe(callsBeforePreview);
	expect(get("view").dataset.autopilotView).toBe("active");
	await click("seg=daily");
	request.mockResolvedValueOnce(Response.json(daily));
	await click("confirm-daily");
	expectAction("stop");
	expect(mode()).toBe("daily");
	expect(get("trigger").getAttribute("aria-expanded")).toBe("false");
	expect(get("confirm-daily")).toBeNull();
});

it("uses the initial GET through cold start and rechecks only on recovery", async () => {
	await render();
	await act(async () => store.setConnectionStatus("connecting"));
	await act(async () => store.setConnectionStatus("open"));
	expect(request).toHaveBeenCalledTimes(1);
	await act(async () => store.setConnectionStatus("offline"));
	await act(async () => store.setConnectionStatus("connecting"));
	await act(async () => store.setConnectionStatus("open"));
	expect(request).toHaveBeenCalledTimes(2);
});

it("ignores late GETs and keeps current mode on failed POST", async () => {
	let resolve!: (res: Response) => void;
	request.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
	await render();
	await click("trigger");
	await click("seg=active");
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "continuous" }));
	await click("action=continuous");
	await act(async () => resolve(Response.json(daily)));
	request.mockRejectedValueOnce(new Error());
	await click("stop");
	expect(mode()).toBe("continuous");
	expect(document.body.textContent).toContain("切换运行模式失败，请稍后重试");
	await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
	expect(mode()).toBe("daily");
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "continuous" }));
	await act(async () => store.setConnectionStatus("reconnecting"));
	await act(async () => store.setConnectionStatus("open"));
	expect(mode()).toBe("continuous");
});

it.each([
	[501, "NOT_IMPLEMENTED", "Kernel does not support autopilot", "当前服务不支持主动推进"],
	[409, "WORKSPACE_BUDGET_EXCEEDED", "已达到每日 API 预算上限", "已达到每日 API 预算上限"],
	[403, "FORBIDDEN", "Owner required", "当前账号无权切换运行模式"],
	[401, "UNAUTHORIZED", "Sign in required", "登录状态已失效"],
	[500, "INTERNAL_ERROR", "Request failed (500)", "服务暂时不可用"],
	[400, "BAD_REQUEST", "Expected action once, 2h, 8h, 24h, continuous or stop", "切换运行模式失败，请稍后重试"],
] as const)("reports %s in plain Chinese without HTTP/code leakage and keeps daily mode", async (status, code, error, reason) => {
	await render();
	await click("trigger");
	await click("seg=active");
	request.mockResolvedValueOnce(Response.json({ ok: false, code, error }, { status }));
	await click('action="2h"');
	expect(mode()).toBe("daily");
	const text = Array.from(document.querySelectorAll('[data-toast-host] [role="alert"], [data-toast-host] [role="status"]')).at(-1)?.textContent ?? "";
	expect(text).toContain(reason);
	expect(text).not.toMatch(/HTTP\s+\d+/i);
	expect(text).not.toContain(code);
});

it("atomically switches an existing schedule to a single round", async () => {
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "continuous" }));
	await render();
	await click("trigger");
	request.mockResolvedValueOnce(Response.json({ ...daily, mode: "once", inboxSeq: 42 }));
	await click("action=once");
	expect(request.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init.body)).action)).toEqual(["once"]);
	expect(mode()).toBe("once");
});

it("keeps discovery local until starting a lease, updates it in place and clears it on stop", async () => {
	await render();
	await click("trigger");
	await click("seg=active");
	const checked = () => get("discovery").getAttribute("aria-checked");
	expect(get("discovery").getAttribute("role")).toBe("switch");
	expect(get("discovery").textContent).toBe("待办清空后探索新活");
	expect(get("panel").textContent).not.toMatch(/默认关闭|每次重置/);
	expect(checked()).toBe("false");
	await click("discovery");
	expect(checked()).toBe("true");
	await click("trigger");
	await click("trigger");
	await click("seg=active");
	expect(checked()).toBe("false");
	await click("discovery");
	await click("seg=daily");
	expect(get("discovery")).toBeNull();
	await click("seg=active");
	expect(checked()).toBe("true");
	await click("discovery");
	expect(checked()).toBe("false");
	await click("discovery");
	expect(checked()).toBe("true");
	expect(request).toHaveBeenCalledTimes(1);

	const autopilotUntil = Date.now() + 7_200_000;
	const lease = { ok: true, mode: "timed", remainingMs: 7_199_000, autopilotUntil };
	request.mockResolvedValueOnce(Response.json({ ...lease, allowDiscovery: true }));
	await click('action="2h"');
	expectAction("2h", true);
	await click("trigger");
	expect(checked()).toBe("true");
	request.mockResolvedValueOnce(Response.json({ ...lease, allowDiscovery: false }));
	await click("discovery");
	expectAction("discovery", false, autopilotUntil);
	expect(checked()).toBe("false");
	request.mockResolvedValueOnce(Response.json({ ...lease, allowDiscovery: true }));
	await click("discovery");
	expectAction("discovery", true, autopilotUntil);
	expect(checked()).toBe("true");
	const callsBeforeDailyPreview = request.mock.calls.length;
	await click("seg=daily");
	expect(request.mock.calls.length).toBe(callsBeforeDailyPreview);
	expect(get("view").dataset.autopilotView).toBe("daily");
	expect(get("confirm-daily")).not.toBeNull();
	expect(get("discovery")).toBeNull();
	await click("seg=active");
	expect(checked()).toBe("true");
});

it("shows the server's automatic stop of discovery without ending continuous mode", async () => {
	const lease = { ...daily, mode: "continuous", autopilotUntil: Number.MAX_SAFE_INTEGER };
	request.mockResolvedValueOnce(Response.json({ ...lease, allowDiscovery: true }));
	await render();
	await click("trigger");
	expect(get("discovery").getAttribute("aria-checked")).toBe("true");
	request.mockResolvedValueOnce(Response.json({ ...lease, allowDiscovery: false }));
	act(() => store.hydrate(makeBootstrap({ onboardingDone: true })));
	await act(async () => { await vi.advanceTimersByTimeAsync(250); });
	expect(mode()).toBe("continuous");
	expect(get("discovery").getAttribute("aria-checked")).toBe("false");
});

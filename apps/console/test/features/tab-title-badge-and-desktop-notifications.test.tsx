// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { type DesktopNotifyTarget, requestDesktopNotifyPermission, useDesktopAlerts } from "@/data/desktop-notify.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 19, 6, 0, 0);

interface MockNotificationInstance {
	title: string;
	options?: NotificationOptions;
	onclick: ((this: Notification, ev: Event) => unknown) | null;
	close: ReturnType<typeof vi.fn>;
}

function installMockNotification(initialPerm: NotificationPermission) {
	const instances: MockNotificationInstance[] = [];
	const requestPermission = vi.fn(async () => MockNotification.permission);
	class MockNotification {
		static permission: NotificationPermission = initialPerm;
		static requestPermission = requestPermission;
		title: string;
		options?: NotificationOptions;
		onclick: ((this: Notification, ev: Event) => unknown) | null = null;
		close = vi.fn();
		constructor(title: string, options?: NotificationOptions) {
			this.title = title;
			this.options = options;
			instances.push(this);
		}
	}
	vi.stubGlobal("Notification", MockNotification);
	return { MockNotification, instances, requestPermission };
}

function setDocumentHidden(hidden: boolean): void {
	Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
	document.dispatchEvent(new Event("visibilitychange"));
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i3828",
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW }],
		...overrides,
	});
}

function AlertsHarness({
	store,
	enabled = true,
	onNavigate,
}: {
	store: SyncStore;
	enabled?: boolean;
	onNavigate?: (target: DesktopNotifyTarget) => void;
}) {
	useDesktopAlerts({ store, enabled, onNavigate });
	return null;
}

describe("tab title badge, restrained desktop notifications, and SettingsPage toggle", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origTitle = document.title;

	beforeEach(() => {
		localStorage.clear();
		document.title = "Leaf Agent";
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		setDocumentHidden(false);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		document.title = origTitle;
		setDocumentHidden(false);
	});

	it("updates document.title badge for pending issues and error actors, and restores original title when cleared",
		() => {
		const store = new SyncStore();
		const issueA: WireIssueSummary = {
			id: "I101", title: "方案拍板", state: "doing", status: "doing", priority: 1,
			assigneeId: "user", ownerSignal: "needs_decision", updatedAt: NOW, hasArtifacts: false,
				artifactCount: 0, sources: [],
		};
		store.hydrate(makeBootstrap({ openIssues: [issueA] }));
		seedOwnerRail(store, {
			pending: [makeOwnerRailItem({ id: "I101", title: "方案拍板", status: "doing", priority: 1,
				attentionKind: "needs_reply", openRequestCount: 1, lastActivityAt: NOW })],
		});

		act(() => root.render(<AlertsHarness store={store} />));
		expect(document.title).toBe("(1) Leaf Agent");

		// Adding an errored worker bumps badge count to 2
		const errWorker: WireActor = { id: "del-w1", name: "Worker 1", kind: "worker", status: "error",
			updatedAt: NOW + 1000 };
		act(() => { store.applyAction({ seq: 11, op: "upsert", entityType: "actor", entityId: errWorker.id,
			payload: errWorker }); });
		expect(document.title).toBe("(2) Leaf Agent");

		// Resolving active items restores the original title
		act(() => {
			store.applyBatch([
				{ seq: 12, op: "upsert", entityType: "issue", entityId: "I101", payload: { ...issueA,
					state: "done", status: "done", ownerSignal: "quiet", updatedAt: NOW + 2000 } },
				{ seq: 13, op: "upsert", entityType: "actor", entityId: errWorker.id, payload: { ...errWorker,
					status: "exited", updatedAt: NOW + 2000 } },
			]);
			seedOwnerRail(store, {
				recent: [makeOwnerRailItem({ id: "I101", title: "方案拍板", status: "done", priority: 1,
					section: "recent", attentionKind: null, openRequestCount: 0, isUnread: false, lastActivityAt: NOW + 2000 })],
			});
		});
		expect(document.title).toBe("Leaf Agent");
	});

	it(
		"fires restrained desktop notifications in the background, stays silent on normal progress/" +
			"hydrate, dedupes repeats, and focuses + navigates on click",
		() => {
		const { instances } = installMockNotification("granted");
		const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
		const onNavigate = vi.fn();
		const store = new SyncStore();

		const existingDecision: WireIssueSummary = {
			id: "I200", title: "已有待拍板工单", state: "doing", status: "doing", priority: 1,
			assigneeId: "user", ownerSignal: "needs_decision", updatedAt: NOW, hasArtifacts: false,
				artifactCount: 0, sources: [],
		};
		const runningIssue: WireIssueSummary = {
			id: "I201", title: "后台调研报告", state: "doing", status: "doing", priority: 1,
			assigneeId: "agent1", ownerSignal: "quiet", updatedAt: NOW, hasArtifacts: false, artifactCount: 0, sources: [],
		};
		store.hydrate(makeBootstrap({ openIssues: [existingDecision, runningIssue] }));
		const existingRailItem = makeOwnerRailItem({ id: "I200", title: "已有待拍板工单", status: "doing",
			priority: 1, attentionKind: "needs_reply", openRequestCount: 1, lastActivityAt: NOW });
		seedOwnerRail(store, { pending: [existingRailItem] });

		// Initial hydrate never spams even if tab is hidden
		setDocumentHidden(true);
		act(() => root.render(<AlertsHarness store={store} onNavigate={onNavigate} />));
		expect(instances.length).toBe(0);

		// Normal background progress stays completely silent
		act(() => {
			store.applyBatch([
				{ seq: 11, op: "upsert", entityType: "issue", entityId: "I201", payload: { ...runningIssue,
					updatedAt: NOW + 1000 } },
				{
					seq: 12, op: "upsert", entityType: "message", entityId: "m-quiet",
					payload: { id: "m-quiet", threadId: "main", role: "assistant", signal: "quiet", text: "普通进度同步",
						createdAt: NOW + 1000 },
				},
				{
					seq: 13, op: "upsert", entityType: "message", entityId: "m-issue-chat",
					payload: { id: "m-issue-chat", threadId: "issue:I201", issueId: "I201", role: "agent",
						text: "工单内部进展", createdAt: NOW + 1000 },
				},
			]);
		});
		expect(instances.length).toBe(0);

		// Issue newly enters needs_reply while hidden -> 1 Chinese desktop notification
		act(() => {
			store.applyAction({
				seq: 14, op: "upsert", entityType: "issue", entityId: "I201",
				payload: { ...runningIssue, status: "doing", state: "doing", ownerSignal: "needs_decision",
					openRequestCount: 1, updatedAt: NOW + 2000 },
			});
			seedOwnerRail(store, {
				pending: [
					existingRailItem,
					makeOwnerRailItem({ id: "I201", title: "后台调研报告", status: "doing", priority: 1,
						attentionKind: "needs_reply", openRequestCount: 1, lastActivityAt: NOW + 2000 }),
				],
			});
		});
		expect(instances.length).toBe(1);
		expect(instances[0]!.title).toBe("需要你拍板 · I201");
		expect(instances[0]!.options?.body).toContain("后台调研报告");

		// Clicking notification focuses window, navigates to I201, and closes notification
		instances[0]!.onclick?.call(instances[0] as unknown as Notification, new Event("click"));
		expect(focusSpy).toHaveBeenCalledTimes(1);
		expect(onNavigate).toHaveBeenCalledWith({ kind: "issue", issueId: "I201" });
		expect(instances[0]!.close).toHaveBeenCalledTimes(1);

		// Subsequent unrelated update to I201 while still needs_decision must NOT repeat popup
		act(() => {
			store.applyAction({
				seq: 15, op: "upsert", entityType: "issue", entityId: "I201",
				payload: { ...runningIssue, status: "doing", state: "doing", ownerSignal: "needs_decision",
					artifactCount: 1, updatedAt: NOW + 3000 },
			});
		});
		expect(instances.length).toBe(1);

		// Master delivery in main chat while hidden -> notification + transient tab badge cleared on return
		localStorage.setItem("leaf.pref.desktopNotifyLevel", "all");
		const deliveryMsg: WireMessage = {
			id: "m-done", threadId: "main", role: "assistant", senderId: "agent1", text: "**深度调研**已完成，请查看结论。",
				createdAt: NOW + 4000,
		};
		act(() => {
			store.applyAction({ seq: 16, op: "upsert", entityType: "message", entityId: deliveryMsg.id, payload: deliveryMsg });
		});
		expect(instances.length).toBe(2);
		expect(instances[1]!.title).toBe("Leaf 有新回复");
		expect(instances[1]!.options?.body).toContain("深度调研已完成");
		expect(document.title).toBe("(3) Leaf Agent"); // I200 + I201 + 1 unseen bg delivery

		instances[1]!.onclick?.call(instances[1] as unknown as Notification, new Event("click"));
		expect(onNavigate).toHaveBeenLastCalledWith({ kind: "main" });

		// Returning to visible clears the transient background delivery badge (leaving only persistent I200 + I201)
		act(() => setDocumentHidden(false));
		expect(document.title).toBe("(2) Leaf Agent");

		// While visible, new severe alert does NOT fire desktop notification
		act(() => {
			store.applyAction({
				seq: 17, op: "upsert", entityType: "message", entityId: "m-alert-visible",
				payload: { id: "m-alert-visible", threadId: "main", role: "system", kind: "alert", meta: {
					event: "runner.runtime.auth_required" }, text: "运行槽位登录已失效", createdAt: NOW + 5000 },
			});
		});
		expect(instances.length).toBe(2);

		// While hidden again, severe alert fires desktop notification unless user disabled desktopNotify pref
		act(() => setDocumentHidden(true));
		act(() => {
			store.applyAction({
				seq: 18, op: "upsert", entityType: "message", entityId: "m-alert-bg",
				payload: { id: "m-alert-bg", threadId: "main", role: "system", kind: "engine_halt_alert",
					text: "引擎遇到致命错误停摆", createdAt: NOW + 6000 },
			});
		});
		expect(instances.length).toBe(3);
		expect(instances[2]!.title).toBe("后台任务异常告警");

		// Internal wait updates advance the cursor without firing desktop notifications
		act(() => {
			store.applyAction({
				seq: 19, op: "delete", entityType: "message", entityId: "internal:wait:wait-1",
			});
		});
		expect(instances.length).toBe(3);

		localStorage.setItem("leaf.pref.desktopNotify", "false");
		act(() => {
			store.applyAction({
				seq: 20, op: "upsert", entityType: "issue", entityId: "I202",
				payload: { ...runningIssue, id: "I202", title: "静音测试单", status: "doing", state: "doing",
					ownerSignal: "needs_decision", updatedAt: NOW + 8000 },
			});
		});
		expect(instances.length).toBe(3);
	});

	it.each([null, "true", "false"])("respects legacy desktopNotify=%s, tracking passive counts while suppressing ordinary replies", (value) => {
		if (value !== null) localStorage.setItem("leaf.pref.desktopNotify", value);
		const { instances } = installMockNotification("granted");
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, {});
		setDocumentHidden(true);
		act(() => root.render(<AlertsHarness store={store} />));
		act(() => store.applyAction({ seq: 11, op: "upsert", entityType: "message", entityId: "reply",
			payload: { id: "reply", threadId: "main", role: "assistant", text: "FYI", createdAt: NOW + 1 } }));
		const item = makeOwnerRailItem({ id: "I7", title: "Draft", attentionKind: "unread", latestVisibleSeq: 1 });
		act(() => { seedOwnerRail(store, { pending: [item] }); });
		expect(instances).toHaveLength(0);
		expect(document.title).toBe("(2) Leaf Agent");

		const request = { ...item, attentionKind: "needs_reply" as const, openRequestCount: 1 };
		act(() => { seedOwnerRail(store, { pending: [request] }); });
		act(() => { seedOwnerRail(store, { pending: [{ ...request, latestVisibleSeq: 2 }] }); });
		act(() => store.applyAction({ seq: 12, op: "upsert", entityType: "message", entityId: "alarm",
			payload: { id: "alarm", threadId: "main", role: "system", meta: { event: "runner.actor.auth_held" },
				text: "Login required", createdAt: NOW + 2 } }));
		act(() => store.applyAction({ seq: 13, op: "upsert", entityType: "actor", entityId: "worker",
			payload: { id: "worker", kind: "worker", status: "error", name: "Worker", updatedAt: NOW + 3 } }));
		expect(instances.map(n => n.title)).toEqual(value === "false" ? [] : ["需要你拍板 · I7", "后台任务异常告警", "后台任务异常停摆"]);
		localStorage.setItem("leaf.pref.desktopNotify", "true");
		localStorage.setItem("leaf.pref.desktopNotifyLevel", "all");
		act(() => { seedOwnerRail(store, { pending: [request] }); });
		expect(instances).toHaveLength(value === "false" ? 0 : 3);
	});

	it("notifies once per new owner-visible delivery in all mode, skipping initial, manual and unchanged unread items", () => {
		localStorage.setItem("leaf.pref.desktopNotifyLevel", "all");
		const { instances } = installMockNotification("granted");
		const store = new SyncStore(), onNavigate = vi.fn();
		const item = makeOwnerRailItem({ id: "I7", title: "Delivery", attentionKind: "unread", latestVisibleSeq: 1 });
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, { pending: [item] });
		setDocumentHidden(true);
		act(() => root.render(<AlertsHarness store={store} onNavigate={onNavigate} />));
		act(() => { seedOwnerRail(store, { pending: [item, { ...item, id: "I6", manualUnread: true }] }); });
		expect(instances).toHaveLength(0);
		const update = { ...item, latestVisibleSeq: 2 };
		act(() => { seedOwnerRail(store, { pending: [update] }); });
		act(() => { seedOwnerRail(store, { pending: [{ ...update, status: "done" }] }); });
		expect(instances).toHaveLength(1);
		expect(instances[0]?.options?.body).toBe("Delivery");
		vi.spyOn(window, "focus").mockImplementation(() => {});
		instances[0]!.onclick?.call(instances[0] as unknown as Notification, new Event("click"));
		expect(onNavigate).toHaveBeenCalledWith({ kind: "issue", issueId: item.id });
		const artifact = makeOwnerRailItem({ id: "I8", status: "done", title: "Report", attentionKind: "unread", hasUnreadDeliverable: true });
		act(() => { seedOwnerRail(store, { pending: [artifact] }); });
		expect(instances[1]?.options?.body).toBe("Report");
		expect(document.title).toBe("(1) Leaf Agent");
	});

	it("masks batched decisions and progress in the browser while preserving the click destination", () => {
		localStorage.setItem("leaf.pref.desktopNotifyHidePreview", "true");
		localStorage.setItem("leaf.pref.desktopNotifyLevel", "all");
		const { instances } = installMockNotification("granted");
		const store = new SyncStore(), onNavigate = vi.fn();
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, {});
		setDocumentHidden(true);
		act(() => root.render(<AlertsHarness store={store} onNavigate={onNavigate} />));
		const pending = ["I7", "I8"].map(id => makeOwnerRailItem({ id, title: "Sensitive", attentionKind: "needs_reply" }));
		act(() => {
			store.applyAction({ seq: 11, op: "upsert", entityType: "actor", entityId: "worker",
				payload: { id: "worker", kind: "worker", status: "error", name: "Sensitive", updatedAt: NOW + 1 } });
			seedOwnerRail(store, { pending });
		});
		expect(instances).toHaveLength(1);
		expect(instances[0]).toMatchObject({ title: "Leaf Agent", options: { body: "有 2 项待你拍板的事项" } });
		vi.spyOn(window, "focus").mockImplementation(() => {});
		instances[0]!.onclick?.call(instances[0] as unknown as Notification, new Event("click"));
		expect(onNavigate).toHaveBeenCalledWith({ kind: "issue", issueId: pending[0]!.id });
		act(() => store.applyAction({ seq: 12, op: "upsert", entityType: "message", entityId: "reply",
			payload: { id: "reply", threadId: "main", role: "assistant", text: "Sensitive", createdAt: NOW + 2 } }));
		expect(instances[1]).toMatchObject({ title: "Leaf Agent", options: { body: "后台任务有新进展" } });
	});

	it("mirrors the pending count and clears it in native hosts even with banners off", async () => {
		localStorage.setItem("leaf.pref.desktopNotify", "false");
		const invoke = vi.fn(async (_cmd: string, _args?: unknown) => null);
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, {});
		setDocumentHidden(true);
		await act(async () => root.render(<AlertsHarness store={store} />));
		const pending = [makeOwnerRailItem({ id: "I7", attentionKind: "needs_reply" })];
		await act(async () => { seedOwnerRail(store, { pending }); });
		await act(async () => { seedOwnerRail(store, { pending }); });
		await act(async () => { seedOwnerRail(store, {}); });
		expect(invoke.mock.calls.filter(([cmd]) => cmd === "leaf_desktop_set_unread_count").map(([, args]) => args))
			.toEqual([{ count: 0 }, { count: 1 }, { count: 0 }]);
		expect(invoke.mock.calls.some(([cmd]) => cmd === "leaf_desktop_send_notification")).toBe(false);
	});

	it("keeps private text out of native IPC and tolerates hosts without badge support", async () => {
		localStorage.setItem("leaf.pref.desktopNotifyHidePreview", "true");
		const invoke = vi.fn(async (cmd: string, _args?: unknown) => {
			if (cmd === "leaf_desktop_set_unread_count") throw new Error("unsupported");
			return null;
		});
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, {});
		setDocumentHidden(true);
		await act(async () => root.render(<AlertsHarness store={store} />));
		const item = makeOwnerRailItem({ id: "I7", title: "Sensitive", attentionKind: "needs_reply" });
		await act(async () => { seedOwnerRail(store, { pending: [item] }); });
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_send_notification",
			{ title: "Leaf Agent", body: "有 1 项待你拍板的事项", target: item.id });
		await act(async () => { store.applyAction({ seq: 11, op: "upsert", entityType: "message", entityId: "error",
			payload: { id: "error", threadId: "main", role: "system", kind: "alert", text: "Sensitive", createdAt: NOW + 1 } }); });
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_send_notification",
			{ title: "Leaf Agent", body: "后台任务有新进展", target: "main" });
		expect(JSON.stringify(invoke.mock.calls)).not.toContain("Sensitive");
		expect(document.title).toBe("(2) Leaf Agent");
		await act(async () => root.render(<AlertsHarness store={store} enabled={false} />));
		expect(invoke).toHaveBeenLastCalledWith("leaf_desktop_set_unread_count", { count: 0 });
	});

	it("keeps settings levels, permission switch, and privacy consistent on the real settings page", async () => {
		const { instances } = installMockNotification("granted");
		const fetchImpl = vi.fn(async () => Response.json({ settings: {} }));
		await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
		const row = container.querySelector<HTMLElement>("[data-desktop-notify-row]")!;
		const level = row.querySelector<HTMLSelectElement>('[data-setting-select="desktopNotifyLevel"]')!;
		const privacy = row.querySelector<HTMLButtonElement>('[data-pref-switch="desktopNotifyHidePreview"]')!;
		const toggle = row.querySelector<HTMLButtonElement>('[data-pref-switch="desktopNotify"]')!;
		expect(level.value).toBe("action_required");
		expect(Array.from(level.options, o => o.text)).toEqual(["仅待拍板与异常（推荐）", "全部新进展", "关闭通知"]);
		expect(privacy.getAttribute("aria-checked")).toBe("false");
		const select = (value: string) => act(() => { level.value = value; level.dispatchEvent(new Event("change", { bubbles: true })); });
		select("all");
		expect(localStorage.getItem("leaf.pref.desktopNotifyLevel")).toBe("all");
		select("off");
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(row.querySelector("[data-desktop-notify-test]")).toBeNull();
		act(() => toggle.click());
		expect(level.value).toBe("all");
		select("off");
		select("action_required");
		expect(localStorage.getItem("leaf.pref.desktopNotify")).toBe("true");
		expect(localStorage.getItem("leaf.pref.desktopNotifyLevel")).toBe("action_required");
		act(() => privacy.click());
		expect(privacy.getAttribute("aria-checked")).toBe("true");
		expect(localStorage.getItem("leaf.pref.desktopNotifyHidePreview")).toBe("true");
		act(() => row.querySelector<HTMLButtonElement>("[data-desktop-notify-test]")!.click());
		expect(instances[0]).toMatchObject({ title: "Leaf Agent", options: { body: "后台任务有新进展" } });
	});

	it("visible but unfocused Tauri window sends native alerts, restores tray focus and navigates only on click",
		async () => {
		localStorage.setItem("leaf.pref.desktopNotifyLevel", "all");
		const { instances, requestPermission } = installMockNotification("denied");
		const invoke = vi.fn(async () => null), unlisten = vi.fn(), onNavigate = vi.fn();
		let emit!: (event: { payload: unknown }) => void;
		const listen = vi.fn(async (_channel: string, cb: typeof emit) => { emit = cb; return unlisten; });
		vi.stubGlobal("__TAURI__", { core: { invoke }, event: { listen } });
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, { pending: [] });
		await act(async () => root.render(<AlertsHarness store={store} onNavigate={onNavigate} />));
		expect(listen).toHaveBeenCalledWith("leaf-desktop://event", expect.any(Function));
		expect(await requestDesktopNotifyPermission()).toBe("native");
		expect(requestPermission).not.toHaveBeenCalled();
		expect(document.hidden).toBe(false);
		vi.mocked(document.hasFocus).mockReturnValue(false);
		act(() => store.applyAction({ seq: 11, op: "upsert", entityType: "message", entityId: "new",
			payload: { id: "new", threadId: "main", role: "assistant", text: "收到新回复", createdAt: NOW + 1 } }));
		expect(document.title).toBe("(1) Leaf Agent");
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_set_unread_count", { count: 1 });
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_send_notification", { title: "Leaf 有新回复",
			body: "收到新回复", target: "main" });
		expect(instances).toHaveLength(0);
		expect(onNavigate).not.toHaveBeenCalled();
		emit({ payload: { type: "notification_click", target: "main" } });
		expect(invoke).toHaveBeenLastCalledWith("leaf_desktop_focus_main_window", undefined);
		expect(onNavigate).toHaveBeenLastCalledWith({ kind: "main" });
		vi.mocked(document.hasFocus).mockReturnValue(true);
		act(() => { window.dispatchEvent(new Event("focus")); });
		expect(document.title).toBe("Leaf Agent");
		expect(invoke).toHaveBeenLastCalledWith("leaf_desktop_set_unread_count", { count: 0 });

		act(() => setDocumentHidden(true));
		act(() => seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I4938", title: "审核",
			attentionKind: "needs_reply" })] }));
		expect(invoke).toHaveBeenLastCalledWith("leaf_desktop_send_notification", expect.objectContaining(
			{ target: "I4938" }));
		emit({ payload: { type: "notification_click", target: "I4938" } });
		expect(onNavigate).toHaveBeenLastCalledWith({ kind: "issue", issueId: "I4938" });
		emit({ payload: { type: "notification_click", target: null } });
		emit({ payload: { type: "notification_click", target: "unrelated" } });
		emit({ payload: { type: "open_issue", target: "main" } });
		emit({ payload: { type: "open_issue", target: "/issue/I4968" } });
		emit({ payload: { type: "open_issue", target: "I1234567890123" } });
		expect(onNavigate).toHaveBeenCalledTimes(2);
		emit({ payload: { type: "open_issue", target: "I4968" } });
		expect(onNavigate).toHaveBeenLastCalledWith({ kind: "issue", issueId: "I4968" });
		act(() => root.render(null));
		expect(unlisten).toHaveBeenCalledOnce();
		expect(invoke).toHaveBeenLastCalledWith("leaf_desktop_set_unread_count", { count: 0 });
	});

	it.each(["denied", "missing"])("Tauri settings bypass %s WebView notifications and respect the local toggle",
		async (state) => {
		const { requestPermission } = installMockNotification("denied");
		if (state === "missing") vi.stubGlobal("Notification", undefined);
		const invoke = vi.fn(async () => null);
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
		const fetchImpl = vi.fn(async () => Response.json({ settings: {} }));
		await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
		const row = container.querySelector<HTMLElement>("[data-desktop-notify-row]")!;
		const toggle = row.querySelector<HTMLButtonElement>('[data-pref-switch="desktopNotify"]')!;
		expect(row.textContent).not.toMatch(/浏览器|不支持/);
		expect(toggle.disabled).toBe(false);
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		await act(async () => row.querySelector<HTMLButtonElement>("[data-desktop-notify-test]")!.click());
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_send_notification", expect.objectContaining(
			{ title: "Leaf 桌面通知已就绪" }));
		await act(async () => toggle.click());
		expect(row.textContent).not.toContain("浏览器");
		expect(localStorage.getItem("leaf.pref.desktopNotify")).toBe("false");
		await act(async () => toggle.click());
		expect(requestPermission).not.toHaveBeenCalled();
		expect(localStorage.getItem("leaf.pref.desktopNotify")).toBe("true");
	});

	it(
		"SettingsPage desktop notification switch guides permission request, shows blocked state, and " +
			"supports test notification",
		async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ settings: {} }), { status: 200,
			headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

		// 1. Default (not yet authorized): switch is OFF, clicking requests permission -> granted -> ON + test button
		const { MockNotification, instances, requestPermission } = installMockNotification("default");
		requestPermission.mockImplementationOnce(async () => {
			MockNotification.permission = "granted";
			return "granted";
		});

		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} />));
		const sw = () => container.querySelector<HTMLButtonElement>('[data-pref-switch="desktopNotify"]')!;
		const status = () => container.querySelector<HTMLElement>("[data-desktop-notify-status]")!;
		const level = () => container.querySelector<HTMLSelectElement>('[data-setting-select="desktopNotifyLevel"]')!;

		expect(status().textContent).toBe("未授权");
		expect(level().disabled).toBe(true);
		expect(sw().getAttribute("aria-checked")).toBe("false");
		expect(container.querySelector("[data-desktop-notify-test]")).toBeNull();

		await act(async () => {
			sw().click();
			await Promise.resolve();
		});
		expect(requestPermission).toHaveBeenCalledTimes(1);
		expect(status().textContent).toBe("已开启");
		expect(level().disabled).toBe(false);
		expect(level().value).toBe("action_required");
		expect(sw().getAttribute("aria-checked")).toBe("true");
		expect(localStorage.getItem("leaf.pref.desktopNotify")).toBe("true");

		// One-click test notification fires a real desktop notification
		const testBtn = container.querySelector<HTMLButtonElement>("[data-desktop-notify-test]");
		expect(testBtn).not.toBeNull();
		act(() => testBtn!.click());
		expect(instances.length).toBe(1);
		expect(instances[0]!.title).toContain("桌面通知");

		// Toggling off disables without re-requesting permission
		await act(async () => { sw().click(); });
		expect(status().textContent).toBe("已关闭");
		expect(sw().getAttribute("aria-checked")).toBe("false");
		expect(localStorage.getItem("leaf.pref.desktopNotify")).toBe("false");
		expect(requestPermission).toHaveBeenCalledTimes(1);

		// 2. Denied (blocked by browser): clear warning badge & disabled switch
		MockNotification.permission = "denied";
		act(() => { window.dispatchEvent(new Event("focus")); });
		expect(status().textContent).toBe("已被浏览器拦截");
		expect(level().disabled).toBe(true);
		expect(sw().disabled).toBe(true);
		expect(sw().getAttribute("aria-checked")).toBe("false");
	});

	it("renders InboxRail expanded footer as a symmetric equal-width 3-column centered grid", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		act(() => root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />));
		const footer = container.querySelector<HTMLElement>("[data-inbox-footer]");
		expect(footer).not.toBeNull();
		expect(footer?.className).toContain("grid");
		expect(footer?.className).toContain("grid-cols-3");
		expect(footer?.className).not.toContain("justify-between");
		for (const sel of ["[data-rail-artifacts]", "[data-rail-kanban]", "[data-rail-settings]"]) {
			const btn = footer?.querySelector<HTMLButtonElement>(sel);
			expect(btn).not.toBeNull();
			expect(btn?.className).toContain("w-full");
			expect(btn?.className).toContain("justify-center");
		}
	});
});

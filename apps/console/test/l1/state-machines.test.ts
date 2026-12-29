import { describe, expect, it, vi } from "vitest";
import type { WireArtifactTab, WireIssueDetail } from "../../src/core/protocol/types.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread, readDraft, subscribeDraft, writeDraft } from "../../src/core/state/drafts.ts";
import {
	collectIssueArtifactTabs,
	dedupeArtifactTabs,
	extractRawArtifactTabs,
	isDeliverableTabNew,
	isSameArtifactTarget,
} from "../../src/core/state/issue-artifacts.ts";
import {
	FOLDED_RAIL_WIDTH,
	OPEN_RAIL_WIDTH,
	activateArtifact,
	breakpointOf,
	closeArtifact,
	initialPaneState,
	openArtifact,
	pinRail,
	toggleDominant,
	unwindEsc,
} from "../../src/core/state/multipane-state.ts";
import { normalizeReceipt } from "../../src/core/state/actor-label.ts";
import {
	UNDO_WINDOW_MS,
	remainingUndoMs,
	undoScheduler,
} from "../../src/core/state/receipt-undo.ts";

describe("multipane-state L1 tests", () => {
	it("computes breakpoints and folded 56px rail widths across 1440/1280/1024/mobile", () => {
		expect(breakpointOf(1440)).toBe("wide");
		expect(breakpointOf(1280)).toBe("medium");
		expect(breakpointOf(1024)).toBe("narrow");
		expect(breakpointOf(390)).toBe("mobile");

		expect(FOLDED_RAIL_WIDTH).toBe(56);
		expect(OPEN_RAIL_WIDTH).toBe(272);
	});

	it("transitions standalone chat previews between split and dominant and unwinds Esc layer-by-layer", () => {
		let state = initialPaneState(1440);
		expect(state.mode).toBe("three_pane");

		state = openArtifact(state, "tab-a");
		expect(state.mode).toBe("four_pane");
		expect(state.tabs).toEqual(["tab-a"]);
		expect(state.active).toBe("tab-a");

		state = openArtifact(state, "tab-b");
		expect(state.tabs).toEqual(["tab-a", "tab-b"]);
		expect(state.active).toBe("tab-b");

		state = activateArtifact(state, "tab-a");
		expect(state.active).toBe("tab-a");

		state = toggleDominant(state);
		expect(state.mode).toBe("dominant");

		// Esc 1: dominant -> four_pane
		const esc1 = unwindEsc(state, "board_split");
		expect(esc1?.state?.mode).toBe("four_pane");
		state = esc1!.state!;

		// Esc 2: four_pane -> three_pane (tabs closed)
		const esc2 = unwindEsc(state, "board_split");
		expect(esc2?.state?.mode).toBe("three_pane");
		expect(esc2?.state?.tabs).toEqual([]);
		state = esc2!.state!;

		// Esc 3 on board_split -> boardFull
		const esc3 = unwindEsc(state, "board_split");
		expect(esc3).toEqual({ state: null, boardFull: true });

		// Esc 3 on overview -> null
		expect(unwindEsc(state, "overview")).toBeNull();

		// Closing last tab returns to three_pane
		state = openArtifact(state, "tab-only");
		state = closeArtifact(state, "tab-only");
		expect(state.mode).toBe("three_pane");
		expect(state.active).toBeNull();

		// pinRail is safe even without browser localStorage
		state = pinRail(state, 1440, true);
		expect(state.railPinned).toBe(true);
	});
});

describe("issue-artifacts L1 tests", () => {
	const tab1: WireArtifactTab = { id: "t1", kind: "md", label: "report.md", path: "/tmp/report.md" };

	it("computes subtle tab new badge from deliverable updatedAt and tabSeenAt cutover", () => {
		const newTab: WireArtifactTab = { id: "t-new", kind: "md", label: "report.md", path: "deliver/report.md", updatedAt: 2000 };
		expect(isDeliverableTabNew(newTab, {}, 1000)).toBe(true);
		expect(isDeliverableTabNew(newTab, { "deliver/report.md": 2000 }, 1000)).toBe(false);
		expect(isDeliverableTabNew({ ...newTab, updatedAt: 500 }, {}, 1000)).toBe(false);
	});

	it("collectIssueArtifactTabs extracts embedded paths while ignoring fenced code blocks", () => {
		const issue: WireIssueDetail = {
			id: "I99",
			title: "Deliverables",
			state: "open",
			priority: 2,
			updatedAt: 1000,
			hasArtifacts: true,
			artifactCount: 2,
			sources: [],
			artifactTabs: [tab1],
			body: [
				"See report:",
				"![[/tmp/report.md]]",
				"![[/tmp/chart.png]]",
				"```md",
				"![[/tmp/ignored-in-code.html]]",
				"```",
			].join("\n"),
		};
		const tabs = collectIssueArtifactTabs(issue);
		expect(tabs.map((t) => t.path)).toEqual(["/tmp/report.md", "/tmp/chart.png"]);
		expect(tabs[1]?.kind).toBe("image");
	});

	it("supports spaces in embedded file paths, mints canonical path: IDs (never positional file:N:), and deduplicates canonical paths before ID collisions", () => {
		const issueWithSpaces: WireIssueDetail = {
			id: "I3714",
			title: "Spaced Paths",
			state: "open",
			priority: 2,
			updatedAt: 2000,
			hasArtifacts: true,
			artifactCount: 2,
			sources: [],
			body: [
				"![[/abs/path/with spaces/report.md]]",
				"![[/abs/path/with%20spaces/report.md]]",
				"![[~/LeafAgent/deliver/My Folder/Q4 Report.html|Q4 Report]]",
			].join("\n"),
		};
		const spacedTabs = collectIssueArtifactTabs(issueWithSpaces);
		expect(spacedTabs).toHaveLength(2);
		expect(spacedTabs[0]).toMatchObject({
			id: "path:/abs/path/with spaces/report.md",
			kind: "md",
			label: "report.md",
			path: "/abs/path/with spaces/report.md",
		});
		expect(spacedTabs[1]).toMatchObject({
			id: "path:local:~/LeafAgent/deliver/My Folder/Q4 Report.html",
			kind: "html",
			label: "Q4 Report",
			path: "local:~/LeafAgent/deliver/My Folder/Q4 Report.html",
		});
		expect(spacedTabs.every((t) => !t.id.startsWith("file:"))).toBe(true);

		// Fallback extraction from files/bodies mints canonical `path:<filePath>` (never positional `file:<n>:`)
		const extracted = extractRawArtifactTabs({
			files: [
				{ n: 1, path: "/Users/me/LeafAgent/deliver/with spaces/summary.md", name: "summary.md", format: "md" },
				{ n: 2, path: "/abs/path/with spaces/chart.png", format: "image" },
			],
		});
		expect(extracted.map((t) => t.id)).toEqual([
			"path:local:~/LeafAgent/deliver/with spaces/summary.md",
			"path:/abs/path/with spaces/chart.png",
		]);
		expect(extracted.some((t) => /^file:\d+:/.test(t.id))).toBe(false);

		// dedupeArtifactTabs checks canonical path before ID collisions:
		// 1) Duplicate canonical paths with different IDs collapse to one.
		// 2) Distinct canonical paths that collide on the same ID are both retained via canonical path ID fallback.
		const deduped = dedupeArtifactTabs([
			[
				{ id: "shared-id", kind: "md", label: "a.md", path: "/Users/me/LeafAgent/deliver/a.md" },
				{ id: "other-id", kind: "md", label: "a dup", path: "mac:~/LeafAgent/deliver/a.md" },
				{ id: "shared-id", kind: "html", label: "b.html", path: "/abs/path/with spaces/b.html" },
			],
		]);
		expect(deduped).toEqual([
			{ id: "shared-id", kind: "md", label: "a.md", path: "local:~/LeafAgent/deliver/a.md" },
			{ id: "path:/abs/path/with spaces/b.html", kind: "html", label: "b.html", path: "/abs/path/with spaces/b.html" },
		]);

		// MAX_ISSUE_TABS (6) cap remains unchanged
		const manyBody = Array.from({ length: 8 }, (_, idx) => `![[/abs/dir with spaces/file ${idx + 1}.md]]`).join("\n");
		const capped = collectIssueArtifactTabs({ ...issueWithSpaces, body: manyBody });
		expect(capped).toHaveLength(6);
	});

	it("deduplicates alias-expanded server tabs against body embeds and matches local deliverable targets across host/alias prefixes", () => {
		expect(isSameArtifactTarget(
			"/tmp/leaf-r162/work/deliverables/I101/benchmark-report.md",
			"local:~/LeafAgent/projects/Master/deliverables/I101/benchmark-report.md",
		)).toBe(true);
		expect(isSameArtifactTarget(
			"local:/tmp/leaf-r162/deliver/cutover-decision.html",
			"local:~/LeafAgent/deliver/cutover-decision.html",
		)).toBe(true);
		expect(isSameArtifactTarget(
			"remote-box:~/LeafAgent/deliver/cutover-decision.html",
			"local:~/LeafAgent/deliver/cutover-decision.html",
		)).toBe(false);
		expect(isSameArtifactTarget(
			"node-a:~/LeafAgent/deliver/cutover-decision.html",
			"node-b:~/LeafAgent/deliver/cutover-decision.html",
		)).toBe(false);
		expect(isSameArtifactTarget(
			"https://example.com/deliverables/I101/benchmark-report.md",
			"local:~/LeafAgent/projects/Master/deliverables/I101/benchmark-report.md",
		)).toBe(false);

		const issue: WireIssueDetail = {
			id: "I101",
			title: "双源去重",
			state: "open",
			priority: 2,
			updatedAt: 3000,
			hasArtifacts: true,
			artifactCount: 2,
			sources: [],
			artifactTabs: [
				{ id: "path:/tmp/leaf-r162/work/deliverables/I101/benchmark-report.md", kind: "md", label: "benchmark-report.md", path: "/tmp/leaf-r162/work/deliverables/I101/benchmark-report.md", updatedAt: 2500 },
				{ id: "path:local:/tmp/leaf-r162/deliver/cutover-decision.html", kind: "html", label: "cutover-decision.html", path: "local:/tmp/leaf-r162/deliver/cutover-decision.html", updatedAt: 2600 },
			],
			body: [
				"请审阅：",
				"![[local:~/LeafAgent/projects/Master/deliverables/I101/benchmark-report.md|网关与桌面端压测报告]]",
				"![[deliverables/I101/benchmark-report.md|重复相对路径]]",
				"![[local:~/LeafAgent/deliver/cutover-decision.html|多机切流方案对比确认]]",
			].join("\n"),
		};
		const tabs = collectIssueArtifactTabs(issue);
		expect(tabs).toHaveLength(2);
		expect(tabs[0]).toMatchObject({
			path: "/tmp/leaf-r162/work/deliverables/I101/benchmark-report.md",
			label: "网关与桌面端压测报告",
			title: "网关与桌面端压测报告",
			updatedAt: 2500,
		});
		expect(tabs[1]).toMatchObject({
			path: "local:/tmp/leaf-r162/deliver/cutover-decision.html",
			label: "多机切流方案对比确认",
			title: "多机切流方案对比确认",
			updatedAt: 2600,
		});
	});
});

describe("receipt-undo & drafts L1 tests", () => {
	it("normalizes actual message receipts without leaking internal actor names", () => {
		expect(normalizeReceipt(null)).toBeNull();
		expect(normalizeReceipt(undefined)).toBeUndefined();

		const masterReceipt = normalizeReceipt({ replyId: "r1", deliveredAt: 1000, wokenAt: 2000, readAt: 3000, readerId: "agent1", readerName: "Master" });
		expect(masterReceipt).toEqual({ replyId: "r1", deliveredAt: 1000, wokenAt: 2000, readAt: 3000, readerId: "agent1", readerName: "Leaf Agent" });

		const workerReceipt = normalizeReceipt({ replyId: "r2", deliveredAt: 1000, readerName: "agy:del-sim-1234" });
		expect(workerReceipt?.readerName).toBe("后台助手");

		const publicReceipt = { replyId: "r3", deliveredAt: 1000, readerName: "调度线" };
		expect(normalizeReceipt(publicReceipt)).toBe(publicReceipt);
	});

	it("computes remainingUndoMs accurately for pending entries", () => {
		const t0 = 10_000;
		const entry = {
			id: "u1",
			draftKey: draftKeyForIssue("I42"),
			draftText: "Approve with note",
			label: "发送回复",
			payload: { text: "Approve with note" },
			createdAt: t0,
			commitAt: t0 + UNDO_WINDOW_MS,
		};
		expect(remainingUndoMs(entry, t0 + 1_200)).toBe(UNDO_WINDOW_MS - 1_200);
		expect(remainingUndoMs(entry, t0 + UNDO_WINDOW_MS + 500)).toBe(0);
		expect(draftKeyForThread("main")).toContain("main");
	});

	it("handles localStorage drafts safely including throwing privacy mode", () => {
		const map = new Map<string, string>();
		const fakeStorage = {
			getItem: (k: string) => map.get(k) ?? null,
			setItem: (k: string, v: string) => void map.set(k, v),
			removeItem: (k: string) => void map.delete(k),
		};
		const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true });
		try {
			const key = draftKeyForIssue("I100");
			expect(writeDraft(key, "unsent reply")).toBe(true);
			expect(readDraft(key)).toBe("unsent reply");
			expect(clearDraft(key)).toBe(true);
			expect(readDraft(key)).toBe("");

			// Privacy mode getter throws
			Object.defineProperty(globalThis, "localStorage", {
				get() {
					throw new Error("SecurityError");
				},
				configurable: true,
			});
			expect(readDraft(key)).toBe("");
			expect(writeDraft(key, "will not crash")).toBe(false);
		} finally {
			if (prev) Object.defineProperty(globalThis, "localStorage", prev);
			else delete (globalThis as Record<string, unknown>).localStorage;
		}
	});

	it("notifies subscribeDraft listeners on same-page writes and clears", () => {
		const key = draftKeyForIssue("I202");
		const seen: string[] = [];
		const unsub = subscribeDraft(key, (val) => seen.push(val));
		try {
			writeDraft(key, "hello");
			writeDraft(key, "hello world");
			clearDraft(key);
			expect(seen).toEqual(["hello", "hello world", ""]);
		} finally {
			unsub();
		}
	});

	it("module-level undoScheduler supports enqueue, cancel, flushAll, and subscribe", async () => {
		const committed: string[] = [];
		const cancelled: string[] = [];
		let notifications = 0;
		const unsub = undoScheduler.subscribe(() => {
			notifications++;
		});
		try {
			undoScheduler.enqueue(
				{ id: "m1", draftKey: "k1", draftText: "a", label: "A", payload: "A" },
				{
					windowMs: 60_000,
					commit: (item) => {
						committed.push(item.payload);
					},
					onCancel: (item) => {
						cancelled.push(item.payload);
					},
				},
			);
			undoScheduler.enqueue(
				{ id: "m2", draftKey: "k2", draftText: "b", label: "B", payload: "B" },
				{
					windowMs: 60_000,
					commit: (item) => {
						committed.push(item.payload);
					},
				},
			);
			expect(undoScheduler.getPending().map((e) => e.id)).toEqual(["m1", "m2"]);

			undoScheduler.cancel("m1");
			expect(cancelled).toEqual(["A"]);
			expect(undoScheduler.getPending().map((e) => e.id)).toEqual(["m2"]);

			await undoScheduler.flushAll();
			expect(committed).toEqual(["B"]);
			expect(undoScheduler.getPending()).toHaveLength(0);
			expect(notifications).toBeGreaterThanOrEqual(4);
		} finally {
			unsub();
		}
	});

	it("undoScheduler flushes synchronously once on beforeunload+pagehide with unload context and cleans up listeners", async () => {
		const listeners = new Map<string, Set<EventListener>>();
		const fakeWindow = {
			addEventListener: (type: string, fn: EventListener) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)!.add(fn);
			},
			removeEventListener: (type: string, fn: EventListener) => {
				listeners.get(type)?.delete(fn);
			},
			dispatchEvent: (ev: Event) => {
				for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
				return !ev.defaultPrevented;
			},
		};
		vi.stubGlobal("window", fakeWindow);
		try {
			const calls: Array<{ id: string; ctxUnload: boolean | undefined; isUnloading: boolean }> = [];
			undoScheduler.enqueue(
				{ id: "u-5356", draftKey: "k-5356", draftText: "", label: "关闭", payload: "I5356" },
				{
					windowMs: 3_000,
					commit: (entry, ctx) => {
						calls.push({ id: entry.id, ctxUnload: ctx?.unload, isUnloading: undoScheduler.isUnloading });
					},
				},
			);
			expect(listeners.get("beforeunload")?.size).toBe(1);
			expect(listeners.get("pagehide")?.size).toBe(1);

			fakeWindow.dispatchEvent(new Event("beforeunload", { cancelable: true }));
			fakeWindow.dispatchEvent(new Event("pagehide"));
			await undoScheduler.flushAll();

			expect(calls).toEqual([{ id: "u-5356", ctxUnload: true, isUnloading: true }]);
			expect(undoScheduler.isUnloading).toBe(false);
			expect(undoScheduler.getPending()).toHaveLength(0);
			expect(listeners.get("beforeunload")?.size).toBe(0);
			expect(listeners.get("pagehide")?.size).toBe(0);
		} finally {
			undoScheduler.discardAll();
			vi.unstubAllGlobals();
		}
	});
});

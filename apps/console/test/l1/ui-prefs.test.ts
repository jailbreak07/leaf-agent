// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { flushUi, hydrateUi, readUi, writeUi } from "../../src/core/state/ui-prefs.ts";
import { standaloneDeliverableUrl } from "../../src/core/state/utils.ts";
import { SyncEngine } from "../../src/data/sync-engine.ts";
import { SyncStore } from "../../src/data/sync-store.ts";
import { FakeEventSource, jsonRes, makeBootstrap } from "../helpers/fixtures.ts";

it("retains dirty fields offline and sends edits made during a save without reading retired keys", async () => {
	localStorage.setItem("leaf.theme", "light");
	localStorage.setItem("pp.theme", "dark");
	localStorage.setItem("leaf.pref.chatWidth", "480");
	hydrateUi({ uiPrefs: {}, uiPrefsUpdatedAt: 0 });
	const failed = vi.fn().mockRejectedValue(new Error("offline"));
	await flushUi(failed);
	expect(failed).toHaveBeenCalledWith({ theme: "light" });
	hydrateUi({ uiPrefs: { theme: "dark", hints: false }, uiPrefsUpdatedAt: 1 });
	expect(readUi("theme")).toBe("light");
	expect(localStorage.getItem("pp.theme")).toBe("dark");
	expect(readUi("hints")).toBe(false);
	const patches: unknown[] = [];
	await flushUi(async patch => {
		patches.push(patch);
		if (patches.length === 1) writeUi("theme", "system");
		return { uiPrefs: { ...patch, hints: false }, uiPrefsUpdatedAt: 1 + patches.length };
	});
	expect(patches).toEqual([{ theme: "light" }, { theme: "system" }]);
	expect(readUi("theme")).toBe("system");
	expect(localStorage.getItem("leaf.pref.chatWidth")).toBe("480");
});

it("honors a newer SSE edit received before an older PUT resolves", async () => {
	localStorage.setItem("leaf.traces.theme", "dark");
	writeUi("theme", "light");
	expect(localStorage.getItem("leaf.traces.theme")).toBeNull();
	await flushUi(async patch => {
		hydrateUi({ uiPrefs: { theme: "system" }, uiPrefsUpdatedAt: 6 });
		return { uiPrefs: patch, uiPrefsUpdatedAt: 5 };
	});
	expect(readUi("theme")).toBe("system");
});

it("hydrates, fans out live unsequenced frames, receives peer edits and rejects foreign, stale or invalid snapshots", async () => {
	const store = new SyncStore(), source = new FakeEventSource("/api/sync/stream");
	const postMessage = vi.fn();
	let receive!: (ev: { data: unknown }) => void;
	const engine = new SyncEngine({
		store,
		createChannel: () => ({ postMessage, addEventListener: (_, fn) => { receive = fn; }, close() {} }),
		createEventSource: () => source,
		fetchJson: async <T>(path: string) => (path === "/api/bootstrap"
			? makeBootstrap({ uiPrefs: { theme: "dark" }, uiPrefsUpdatedAt: 10 })
			: { epoch: "ep-test", minSeq: 1, seq: 10, actions: [], hasMore: false }) as T,
	});
	const fetch = vi.fn().mockResolvedValue(jsonRes({ settings: { uiPrefs: { theme: "dark", skin: "iris" }, uiPrefsUpdatedAt: 13 } }));
	vi.stubGlobal("fetch", fetch);
	try {
		engine.start();
		await vi.waitFor(() => expect(source.onopen).toBeTruthy());
		source.open();
		expect(readUi("theme")).toBe("dark");
		const snapshot = { uiPrefs: { theme: "light", railCollapsed: true }, uiPrefsUpdatedAt: 11 };
		source.emit("ui_prefs", JSON.stringify(snapshot));
		expect(readUi("railCollapsed")).toBe(true);
		expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "ui_prefs", epoch: "ep-test", snapshot }));
		const send = (theme: string, uiPrefsUpdatedAt: number, epoch = "ep-test") =>
			receive({ data: { type: "ui_prefs", epoch, from: "peer", snapshot: { uiPrefs: { theme }, uiPrefsUpdatedAt } } });
		send("dark", 12);
		send("light", 13, "other");
		send("light", 11);
		send("invalid", 14);
		expect(readUi("theme")).toBe("dark");
		expect(store.appliedSeq).toBe(10);
		expect(fetch).not.toHaveBeenCalled();
		writeUi("skin", "iris");
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
		expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ settings: { uiPrefs: { skin: "iris" } } });
	} finally { engine.stop(); vi.unstubAllGlobals(); }
});

it("forwards non-default supported skins on standalone deliverable URLs and omits default or unknown values", () => {
	const base = "/api/deliverables/report.html/1/page";
	try {
		for (const skin of ["linen", "slate", "iris"] as const) {
			document.documentElement.dataset.skin = skin;
			expect(standaloneDeliverableUrl(base, "I100")).toBe(`${base}?standalone=1&issueId=I100&skin=${skin}`);
		}
		document.documentElement.dataset.skin = "estuary";
		expect(standaloneDeliverableUrl(`${base}?skin=iris`, "I100")).toBe(`${base}?standalone=1&issueId=I100`);
		document.documentElement.dataset.skin = "unknown";
		expect(standaloneDeliverableUrl(base, "I100")).toBe(`${base}?standalone=1&issueId=I100`);
	} finally {
		delete document.documentElement.dataset.skin;
	}
});

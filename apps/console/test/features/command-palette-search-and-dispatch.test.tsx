// @vitest-environment jsdom
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { draftKeyForThread, readDraft } from "@/core/state/drafts.ts";
import { writeSendShortcut } from "@/core/state/platform.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushUntil } from "../helpers/dom.ts";
import { type RealGatewayHarness, startRealGatewayHarness } from "../helpers/real-gateway.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressKey(el: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
	const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
	el.dispatchEvent(ev);
	return ev;
}

describe(
	"CommandPalette & QuickDispatch search-vs-dispatch guard, idempotent retry dedup, and in-flight draft preservation",
	() => {
	let dom: DomHarness;
	let activeHarness: RealGatewayHarness | null = null;
	let bridgeListeners = new Set<(ev: unknown) => void>();

	const emitQuickDispatch = (request: { prefill?: string } = {}) => {
		for (const listener of [...bridgeListeners]) {
			listener({ type: "quick_dispatch_requested", request });
		}
	};

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		writeSendShortcut("enter");
		window.history.replaceState({}, "", "/issue/I3501");
		bridgeListeners = new Set();
		(globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {
			listen: (channel: string, cb: (payload: unknown) => void) => {
				expect(channel).toBe("leaf-desktop://event");
				bridgeListeners.add(cb);
				return () => {
					bridgeListeners.delete(cb);
				};
			},
		};
		dom = createDomHarness();
	});

	afterEach(async () => {
		dom.unmount();
		delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		bridgeListeners.clear();
		if (activeHarness) {
			await activeHarness.cleanup();
			activeHarness = null;
		}
		localStorage.clear();
		coldCache.clear();
		window.history.replaceState({}, "", "/");
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function bootGatewayWithIssues(): Promise<{ gw: RealGatewayHarness; store: SyncStore }> {
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5249-5251-",
			seed: (db, paths) => {
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', NULL, NULL, 'agy-cli/" +
						"default', ?, 0, 0, ?)",
				).run(paths.workDir, Date.now());
			},
		});
		activeHarness = gw;
		await apiFetch("/api/issues", {
			method: "POST",
			body: { id: "I3501", num: 3501, title: "检查旧登录配置与接口状态", body: "当前处理工单正文" },
			fetchImpl: gw.fetch,
		});
		await apiFetch("/api/issues", {
			method: "POST",
			body: { id: "I3502", num: 3502, title: "四季度发布复盘", body: "归档摘要：上周发布确认记录已签字归档" },
			fetchImpl: gw.fetch,
		});
		// Close so it is not in openIssues (must be discovered via full-text /api/search, matching repro)
		await apiFetch("/api/issues/I3502", {
			method: "PATCH",
			body: { status: "done" },
			fetchImpl: gw.fetch,
		});
		const store = new SyncStore();
		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		store.hydrate(boot);
		gw.requests.length = 0;
		return { gw, store };
	}

	it("plain Enter during 200ms debounce, in-flight /api/search, or zero/weak results never dispatches to active issue",
		async () => {
		const { gw, store } = await bootGatewayWithIssues();
		// Keep /api/issues (recent done archive) empty so is strictly only found via /api/search
		const wrappedFetch: typeof fetch = async (input, init) => {
			const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(raw, gw.baseUrl);
			if (parsed.pathname === "/api/issues" && (!init?.method || init.method === "GET")) {
				return Response.json({ issues: [] });
			}
			return gw.fetch(input, init);
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(wrappedFetch);

		const onSelectIssue = vi.fn();
		let reopenPalette!: () => void;
		function PaletteHost() {
			const [open, setOpen] = useState(true);
			const [draft, setDraft] = useState("");
			reopenPalette = () => setOpen(true);
			return (
				<>
					{open && (
						<CommandPalette
							open={open}
							onClose={() => setOpen(false)}
							query={draft}
							onQueryChange={setDraft}
							onSelectIssue={onSelectIssue}
							store={store}
							fetchImpl={wrappedFetch}
						/>
					)}
					<ToastHost />
				</>
			);
		}
		dom.render(<PaletteHost />);

		// 1. Plain Enter within 200ms debounce window ("正在搜索…") flushes /api/search immediately, posts 0 /say, and
		// opens when search resolves
		const searchHold = gw.holdRoute("GET", "/api/search");
		const input1 = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
		act(() => setFieldValue(input1, "上周发布确认记录"));
		expect(document.body.textContent).toContain("正在搜索…");
		expect(searchHold.count).toBe(0);

		act(() => { pressKey(input1, "Enter"); });
		// Debounce was flushed immediately without waiting 200ms, and zero POST /say occurred!
		await searchHold.waitForRequest(0);
		expect(gw.requests.filter((r) => r.method === "POST")).toHaveLength(0);
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(0);

		act(() => { searchHold.releaseAll(); });
		await flushUntil(() => onSelectIssue.mock.calls.length === 1);
		expect(onSelectIssue).toHaveBeenCalledWith("I3502");
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(0);

		// 2. Plain Enter while /api/search is already in flight (after 200ms debounce) waits and opens without POST /say
		onSelectIssue.mockClear();
		act(() => reopenPalette());
		const input2 = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
		act(() => setFieldValue(input2, "上周发布确认记录"));
		await searchHold.waitForRequest(1);
		expect(document.body.textContent).toContain("正在搜索…");
		act(() => { pressKey(input2, "Enter"); });
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(0);
		act(() => { searchHold.dispose(); });
		await flushUntil(() => onSelectIssue.mock.calls.length === 1);
		expect(onSelectIssue).toHaveBeenCalledWith("I3502");
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(0);

		// 3. No matching full-text results: plain Enter during search AND after "没有匹配的结果" never dispatches to
		onSelectIssue.mockClear();
		act(() => reopenPalette());
		const input3 = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
		act(() => setFieldValue(input3, "完全不存在的归档检索词"));
		act(() => { pressKey(input3, "Enter"); });
		await flushUntil(() => Boolean(document.body.textContent?.includes("没有匹配的结果")));
		act(() => { pressKey(input3, "Enter"); });
		expect(onSelectIssue).not.toHaveBeenCalled();
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(0);
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();

		// 4. Arbitrary text remains a search query even with a '>' prefix or Ctrl+Enter.
		act(() => setFieldValue(input3, "> 显式前缀直派指令"));
		act(() => { pressKey(input3, "Enter"); });
		await flushUntil(() => document.body.textContent?.includes("没有匹配的结果"));
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(0);
		expect(document.querySelector("[data-command-direct-dispatch]")).toBeNull();
		expect(document.querySelector("[data-command-dispatch-bar]")).toBeNull();

		act(() => { pressKey(input3, "Enter", { ctrlKey: true }); });
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(0);
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();
	});

	it(
		"deduplicates in real SQLite inbox when HTTP 200 receipt is dropped across Ctrl+K in-place " +
			"retry, Ctrl+K close/reopen, and QuickDispatchModal Esc close/reopen, while rotating after " +
			"confirm or edit",
		async () => {
		const { gw, store } = await bootGatewayWithIssues();
		let dropNextSayResponse = false;
		const postedCmids: string[] = [];

		const lossyFetch: typeof fetch = async (input, init) => {
			const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const parsed = new URL(raw, gw.baseUrl);
			const method = (init?.method ?? "GET").toUpperCase();
			if (method === "POST" && (parsed.pathname.endsWith("/say") || parsed.pathname === "/api/say")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as { clientMutationId?: string };
				if (body.clientMutationId) postedCmids.push(body.clientMutationId);
				const shouldDrop = dropNextSayResponse;
				dropNextSayResponse = false;
				const res = await gw.fetch(input, init);
				expect(res.status).toBe(200);
				if (shouldDrop) throw new TypeError("Failed to fetch (simulated lost HTTP 200 receipt)");
				return res;
			}
			return gw.fetch(input, init);
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(lossyFetch);

		function AppShellHarness() {
			const [paletteOpen, setPaletteOpen] = useState(true);
			const [paletteDraft, setPaletteDraft] = useState("");
			return (
				<>
					{paletteOpen && (
						<CommandPalette
							open={paletteOpen}
							onClose={() => setPaletteOpen(false)}
							query={paletteDraft}
							onQueryChange={setPaletteDraft}
							store={store}
							fetchImpl={lossyFetch}
						/>
					)}
					<QuickDispatchModal activeIssueId="I3501" store={store} fetchImpl={lossyFetch} />
					<ToastHost />
				</>
			);
		}
		dom.render(<AppShellHarness />);

		// QuickDispatchModal drops first 200 receipt -> in-place Enter retry reuses cmid -> only +1 row!
		act(() => emitQuickDispatch({}));
		await flushUntil(() => document.querySelector("[data-quick-dispatch-input]") !== null);
		const qdInPlace = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setFieldValue(qdInPlace, "快速派发原地重试"));
		dropNextSayResponse = true;
		act(() => { pressKey(qdInPlace, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch-error]") !== null);
		const cIdx2 = postedCmids.length - 1;
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(1);
		const seqInPlace = gw.listInbox({ refId: "I3501" })[0]!.seq;
		act(() => { pressKey(qdInPlace, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch]") === null);
		expect(postedCmids[cIdx2 + 1]).toBe(postedCmids[cIdx2]);
		expect(gw.listInbox({ refId: "I3501" }).map((r) => r.seq)).toEqual([seqInPlace]);

		// Group 3: QuickDispatchModal drops first 200 receipt -> Esc close -> reopen same target + same body -> Enter
		// reuses cmid -> only +1 row!
		act(() => emitQuickDispatch({}));
		await flushUntil(() => document.querySelector("[data-quick-dispatch-input]") !== null);
		const qdInput1 = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setFieldValue(qdInput1, "快速派发关窗重开同文重试"));
		dropNextSayResponse = true;
		act(() => { pressKey(qdInput1, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch-error]") !== null);
		const cIdx3 = postedCmids.length - 1;
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(2);
		const seq3 = gw.listInbox({ refId: "I3501" })[1]!.seq;

		// Press Escape to close QuickDispatchModal
		act(() => { pressKey(qdInput1, "Escape"); });
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();

		// Reopen QuickDispatchModal (unsent draft & target preserved) and press Enter
		act(() => emitQuickDispatch({}));
		await flushUntil(() => document.querySelector("[data-quick-dispatch-input]") !== null);
		const qdInput1Reopened = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		expect(qdInput1Reopened.value).toBe("快速派发关窗重开同文重试");
		act(() => { pressKey(qdInput1Reopened, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch]") === null);
		expect(postedCmids[cIdx3 + 1]).toBe(postedCmids[cIdx3]);
		expect(gw.listInbox({ refId: "I3501" }).map((r) => r.seq)).toEqual([seqInPlace, seq3]);

		// Group 4a: Intentional second send of identical text AFTER confirmed success rotates cmid and inserts a new row
		act(() => emitQuickDispatch({}));
		await flushUntil(() => document.querySelector("[data-quick-dispatch-input]") !== null);
		const qdInput2 = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setFieldValue(qdInput2, "快速派发关窗重开同文重试"));
		act(() => { pressKey(qdInput2, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch]") === null);
		expect(postedCmids.at(-1)).not.toBe(postedCmids[cIdx3 + 1]);
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(3);

		// Group 4b: Editing draft text OR switching target after error rotates cmid even if reverted back
		act(() => emitQuickDispatch({}));
		await flushUntil(() => document.querySelector("[data-quick-dispatch-input]") !== null);
		const qdInput3 = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setFieldValue(qdInput3, "修改后再改回"));
		dropNextSayResponse = true;
		act(() => { pressKey(qdInput3, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch-error]") !== null);
		const failedEditCmid = postedCmids.at(-1)!;
		act(() => {
			setFieldValue(qdInput3, "修改后再改回（已编辑）");
			setFieldValue(qdInput3, "修改后再改回");
		});
		act(() => { pressKey(qdInput3, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch]") === null);
		expect(postedCmids.at(-1)).not.toBe(failedEditCmid);
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(5);

		act(() => emitQuickDispatch({}));
		await flushUntil(() => document.querySelector("[data-quick-dispatch-input]") !== null);
		const qdInput4 = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setFieldValue(qdInput4, "切换目标再切回"));
		dropNextSayResponse = true;
		act(() => { pressKey(qdInput4, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch-error]") !== null);
		const failedTargetCmid = postedCmids.at(-1)!;
		act(() => {
			document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="main"]')!.click();
			document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="issue:I3501"]')!.click();
		});
		act(() => { pressKey(qdInput4, "Enter"); });
		await flushUntil(() => document.querySelector("[data-quick-dispatch]") === null);
		expect(postedCmids.at(-1)).not.toBe(failedTargetCmid);
		expect(gw.listInbox({ refId: "I3501" })).toHaveLength(7);
	});

	it("typing in the pure-search palette preserves the draft and never sends it", async () => {
		const { gw, store } = await bootGatewayWithIssues();
		vi.spyOn(globalThis, "fetch").mockImplementation(gw.fetch);

		let latestDraft = "";
		let setOpenExternal!: (open: boolean) => void;
		function PaletteDraftHost() {
			const [open, setOpen] = useState(true);
			const [draft, setDraft] = useState("");
			latestDraft = draft;
			setOpenExternal = setOpen;
			return (
				<>
					{open && (
						<CommandPalette
							open={open}
							onClose={() => setOpen(false)}
							query={draft}
							onQueryChange={setDraft}
							store={store}
							fetchImpl={gw.fetch}
						/>
					)}
					<ToastHost />
				</>
			);
		}
		dom.render(<PaletteDraftHost />);

		const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
		act(() => setFieldValue(input, "纯搜索草稿 A"));
		act(() => { pressKey(input, "Enter"); });
		await flushUntil(() => document.body.textContent?.includes("没有匹配的结果"));
		expect(gw.requests.filter((request) => request.method === "POST")).toHaveLength(0);
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();

		act(() => setFieldValue(input, "纯搜索草稿 B"));
		expect(input.value).toBe("纯搜索草稿 B");
		expect(latestDraft).toBe("纯搜索草稿 B");

		act(() => { pressKey(input, "Escape"); });
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"]')).toBeNull();
		expect(latestDraft).toBe("纯搜索草稿 B");

		act(() => setOpenExternal(true));
		const reopenedInput = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
		expect(reopenedInput.value).toBe("纯搜索草稿 B");
		act(() => { pressKey(reopenedInput, "Enter"); });
		await flushUntil(() => document.body.textContent?.includes("没有匹配的结果"));
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();
		expect(latestDraft).toBe("纯搜索草稿 B");
		expect(gw.requests.filter((request) => request.method === "POST")).toHaveLength(0);
	});

	it("labels imported cli_history hits as 导入历史, expands redacted content inline, and quotes into chat draft", async () => {
		const { gw, store } = await bootGatewayWithIssues();
		const fullContent = "排查 imported-history-sentinel 支付超时重试链路\n第二行详细上下文 [REDACTED]";
		const historyId = "cli-history-demo001";
		const projectPath = "/work/payments-demo";
		const meta = JSON.stringify({
			source: "claude",
			projectPath,
			projectName: "payments-demo",
			sessionId: "sess-1",
			content: fullContent,
			importedAt: Date.now(),
		});
		gw.db.raw.prepare(
			"INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)",
		).run(historyId, `payments-demo: ${fullContent.slice(0, 80)}`, Date.now(), meta);
		gw.db.raw.prepare(
			"INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) SELECT rowid, id, kind, actor_id, summary || ' ' || COALESCE(json_extract(meta, '$.content'), '') FROM messages_meta WHERE id = ?",
		).run(historyId);
		vi.spyOn(globalThis, "fetch").mockImplementation(gw.fetch);

		const onSelectActor = vi.fn();
		function HistoryPaletteHost() {
			const [open, setOpen] = useState(true);
			const [draft, setDraft] = useState("");
			return open ? (
				<CommandPalette
					open={open}
					onClose={() => setOpen(false)}
					query={draft}
					onQueryChange={setDraft}
					onSelectActor={onSelectActor}
					store={store}
					fetchImpl={gw.fetch}
				/>
			) : null;
		}
		dom.render(<HistoryPaletteHost />);

		const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
		act(() => setFieldValue(input, "imported-history-sentinel"));
		await flushUntil(() => document.querySelector(`[data-command-item="message:${historyId}"]`) !== null);
		const row = document.querySelector<HTMLElement>(`[data-command-item="message:${historyId}"]`)!;
		expect(row.textContent).toContain("导入历史");
		expect(row.textContent).not.toContain("Leaf");

		// Clicking expands inline full redacted content without closing the palette
		act(() => row.click());
		await flushUntil(() => {
			const detail = document.querySelector(`[data-cli-history-detail="${historyId}"]`);
			return Boolean(detail?.textContent?.includes("第二行详细上下文 [REDACTED]"));
		});
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();
		const detail = document.querySelector<HTMLElement>(`[data-cli-history-detail="${historyId}"]`)!;
		expect(detail.textContent).toContain(projectPath);
		expect(detail.textContent).toContain("Claude Code");

		// Collapse keeps palette open and hides expanded detail
		act(() => { document.querySelector<HTMLButtonElement>("[data-cli-history-collapse]")!.click(); });
		expect(document.querySelector(`[data-cli-history-detail="${historyId}"]`)).toBeNull();
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();

		// Re-expand and quote into chat draft
		act(() => row.click());
		await flushUntil(() => document.querySelector("[data-cli-history-quote]") !== null);
		act(() => { document.querySelector<HTMLButtonElement>("[data-cli-history-quote]")!.click(); });
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"]')).toBeNull();
		expect(onSelectActor).toHaveBeenCalledWith("root");
		const quotedDraft = readDraft(draftKeyForThread());
		expect(quotedDraft).toContain("导入历史");
		expect(quotedDraft).toContain(projectPath);
		expect(quotedDraft).toContain("第二行详细上下文 [REDACTED]");
	});
});

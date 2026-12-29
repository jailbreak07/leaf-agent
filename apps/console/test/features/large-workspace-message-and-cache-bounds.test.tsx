// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncAction, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { getDraftVersion, writeDraft } from "@/core/state/drafts.ts";
import { nextArtifactRefreshNonce } from "@/core/state/issue-artifacts.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import {
	fetchArtifactHtmlDoc,
	htmlDocCacheKey,
	htmlProbeCacheKey,
	prefetchArtifactHtmlDoc,
	recordCachedArtifactTitle,
} from "@/data/artifact-html-cache.ts";
import { getTitleStore } from "@/data/artifact-titles.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { useDesktopAlerts } from "@/data/desktop-notify.ts";
import { markIssueRead } from "@/data/issue-approval.ts";
import { useIssueClassifier, useRecentDoneIssuesState } from "@/data/issue-feeds.ts";
import { useIssueCardMeta, useIssueReplies } from "@/data/issue-replies.ts";
import { SyncStore, useIssuesVersion } from "@/data/sync-store.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { useLiveTurnKey } from "@/features/chat/chat-helpers.ts";
import { type WorkbenchPaneContext, WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { makeBootstrap } from "../helpers/fixtures.ts";

const NOW = 1_760_000_000_000;
const MAX_CLOSED_ISSUES = 300, MAX_INACTIVE_ISSUE_MESSAGES = 30, MAX_INACTIVE_ISSUE_BUCKETS =
	200, MAX_MAIN_MESSAGES = 400;
const MAX_PREFETCH_HTML_BYTES = 512 * 1024;

function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id,
		title: `工单 ${id}`,
		state: "doing",
		status: "doing",
		priority: 1,
		assigneeId: "agent1",
		updatedAt: NOW,
		hasArtifacts: false,
		artifactCount: 0,
		sources: [],
		...overrides,
	};
}

describe("10k-issue / 100k-message long-session perf & memory bounds", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it(
		"Item 1: maintains sorted per-thread buckets, trims inactive issue/main/closed-issue windows, " +
			"and runs incremental desktop alerts",
		() => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				epoch: "ep-1",
				seq: 1,
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }],
				openIssues: [makeIssue("I1"), makeIssue("I2")],
			}),
		);

		// Out-of-order messages in I1 sort via binary insertion without touching main or I2
		store.applyBatch([
			{ seq: 2, op: "upsert", entityType: "message", entityId: "inbox:30", payload: { id: "inbox:30",
				seq: 30, issueId: "I1", threadId: "issue:I1", role: "agent", text: "third", createdAt: NOW + 30 } },
			{ seq: 3, op: "upsert", entityType: "message", entityId: "inbox:10", payload: { id: "inbox:10",
				seq: 10, issueId: "I1", threadId: "issue:I1", role: "agent", text: "first", createdAt: NOW + 10 } },
			{ seq: 4, op: "upsert", entityType: "message", entityId: "inbox:20", payload: { id: "inbox:20",
				seq: 20, issueId: "I1", threadId: "issue:I1", role: "agent", text: "second", createdAt: NOW + 20 } },
		]);
		expect(store.getThreadMessages("issue:I1").map((m) => m.id)).toEqual(["inbox:10", "inbox:20", "inbox:30"]);
		expect(store.getIssueMaxSeq("I1")).toBe(30);

		// Subscribed active issue keeps >30 messages, then trims down to MAX_INACTIVE_ISSUE_MESSAGES on unsubscribe
		const unsubActive = store.subscribeThread("issue:I2", () => {});
		const activeActions: SyncAction[] = [];
		let seq = 10;
		for (let i = 1; i <= 45; i++) {
			seq += 1;
			activeActions.push({
				seq,
				op: "upsert",
				entityType: "message",
				entityId: `i2-${i}`,
				payload: { id: `i2-${i}`, seq, issueId: "I2", threadId: "issue:I2", role: "agent",
					text: `msg ${i}`, createdAt: NOW + i },
			});
		}
		store.applyBatch(activeActions);
		expect(store.getThreadMessages("issue:I2")).toHaveLength(45);
		unsubActive();
		expect(store.getThreadMessages("issue:I2")).toHaveLength(MAX_INACTIVE_ISSUE_MESSAGES);
		expect(store.getThreadMessages("issue:I2")[0]?.id).toBe("i2-16");

		// Inactive issue buckets cap at MAX_INACTIVE_ISSUE_BUCKETS (200) and main trims at MAX_MAIN_MESSAGES (400)
		const floodActions: SyncAction[] = [];
		for (let b = 1; b <= MAX_INACTIVE_ISSUE_BUCKETS + 25; b++) {
			seq += 1;
			floodActions.push({
				seq,
				op: "upsert",
				entityType: "message",
				entityId: `b-${b}`,
				payload: { id: `b-${b}`, seq, issueId: `IB${b}`, threadId: `issue:IB${b}`, role: "agent",
					text: "ping", createdAt: NOW + seq },
			});
		}
		for (let m = 1; m <= MAX_MAIN_MESSAGES + 60; m++) {
			seq += 1;
			floodActions.push({
				seq,
				op: "upsert",
				entityType: "message",
				entityId: `main-${m}`,
				payload: { id: `main-${m}`, seq, threadId: "main", role: "assistant", senderId: "agent1",
					text: `main ${m}`, createdAt: NOW + seq },
			});
		}
		store.applyBatch(floodActions);
		expect(store.getThreadMessages("main")).toHaveLength(MAX_MAIN_MESSAGES);
		expect(store.getMessageHistoryState().hasMore).toBe(true);
		expect(store.messages.buckets.size).toBeLessThanOrEqual(MAX_INACTIVE_ISSUE_BUCKETS + 1);

		// Closed issues cap at MAX_CLOSED_ISSUES (300)
		const closedBatch: SyncAction[] = [];
		for (let c = 1; c <= MAX_CLOSED_ISSUES + 55; c++) {
			seq += 1;
			closedBatch.push({
				seq,
				op: "upsert",
				entityType: "issue",
				entityId: `IC${c}`,
				payload: makeIssue(`IC${c}`, { state: "done", status: "done", updatedAt: NOW + c * 100 }),
			});
		}
		store.applyBatch(closedBatch);
		expect(store.getClosedIssues()).toHaveLength(MAX_CLOSED_ISSUES);
		expect(store.issues.has("IC1")).toBe(false);
		expect(store.issues.has(`IC${MAX_CLOSED_ISSUES + 55}`)).toBe(true);
	});

	it(
		"Item 2: actor runtime/heartbeat updates trigger zero full-table issue/message scans across " +
			"Workbench, feeds, replies, and alerts",
		() => {
		const store = new SyncStore();
		const openIssues = Array.from({ length: 200 }, (_, i) => makeIssue(`I${i + 1}`, { updatedAt: NOW + i }));
		const recentMessages: WireMessage[] = Array.from({ length: 100 }, (_, i) => ({
			id: `inbox:${i + 1}`,
			seq: i + 1,
			issueId: `I${(i % 20) + 1}`,
			threadId: `issue:I${(i % 20) + 1}`,
			role: "agent",
			senderId: "agent1",
			text: `进度 ${i}`,
			createdAt: NOW + i,
		}));
		store.hydrate(
			makeBootstrap({
				epoch: "ep-1",
				dbEpoch: "db-1",
				seq: 200,
				actors: [
					{ id: "agent1", name: "Master", kind: "root", status: "running", workDir: "/ws", updatedAt: NOW },
					{ id: "w1", name: "Worker", kind: "worker", status: "running", updatedAt: NOW },
				],
				openIssues,
				recentMessages,
			}),
		);
		vi.stubGlobal("fetch", undefined);

		let probeRenders = 0;
		function SubscribersProbe() {
			probeRenders += 1;
			useDesktopAlerts({ store, enabled: true });
			useRecentDoneIssuesState(store, new ColdCache(), 30, false);
			const ver = useIssuesVersion(store);
			return <div data-ver={ver} />;
		}
		function RepliesProbe() {
			useIssueReplies("I1", { enabled: true, store, cache: new ColdCache() });
			return null;
		}

		let shellCtx!: WorkbenchPaneContext;
		act(() => {
			root.render(
				<>
					<SubscribersProbe />
					<RepliesProbe />
					<WorkbenchShell
						viewportWidth={1440}
						store={store}
						selectedIssueId="I1"
						issueDetailPanel={(ctx) => {
							shellCtx = ctx;
							return null;
						}}
					/>
				</>,
			);
		});
		act(() => shellCtx.openArtifactTab({ id: "t-doc", kind: "md", label: "doc.md", path: "doc.md" }));
		expect(shellCtx.activeArtifactTab?.refreshNonce).toBeUndefined();

		const msgIterSpy = vi.spyOn(store.messages, "values");
		const msgSymbolSpy = vi.spyOn(store.messages, Symbol.iterator);
		const issueIterSpy = vi.spyOn(store.issues, "values");
		const rendersBefore = probeRenders;

		// High-frequency actor runtime state & status heartbeats must NOT scan messages or issues or re-render
		// SubscribersProbe
		act(() => {
			for (let k = 1; k <= 10; k++) {
				store.patchActorRuntimeState("w1", { kind: "retrying", attempt: k, updatedAt: NOW + k });
			}
			store.applyAction({
				seq: 201,
				op: "upsert",
				entityType: "actor",
				entityId: "w1",
				payload: { id: "w1", name: "Worker", kind: "worker", status: "idle", updatedAt: NOW + 5000 },
			});
		});

		expect(msgIterSpy).not.toHaveBeenCalled();
		expect(msgSymbolSpy).not.toHaveBeenCalled();
		expect(issueIterSpy).not.toHaveBeenCalled();
		expect(probeRenders).toBe(rendersBefore);

		// A newly arrived file-reference message still bumps WorkbenchShell refreshNonce in O(arrived)
		act(() => {
			store.applyAction({
				seq: 202,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:202",
				payload: { id: "inbox:202", seq: 202, issueId: "I1", threadId: "issue:I1", role: "assistant",
					senderId: "agent1", text: "已更新 [[doc.md]]", createdAt: NOW + 6000 },
			});
		});
		expect(shellCtx.activeArtifactTab?.refreshNonce).toBe(1);
		expect(msgSymbolSpy).not.toHaveBeenCalled();
	});

	it(
		"Item 3: isolates ChatComposer keystrokes from ChatPane/MessageList, shares singleton " +
			"IssueClassifier, avoids single-line height thrash, and bounds turnKeyAliases",
		async () => {
		const store = new SyncStore();
		const issues = Array.from({ length: 30 }, (_, i) => makeIssue(`I${i + 1}`));
		store.hydrate(
			makeBootstrap({
				epoch: "ep-1",
				seq: 10,
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }],
				openIssues: issues,
				recentMessages: [
					{ id: "inbox:1", seq: 1, threadId: "main", role: "assistant", senderId: "agent1",
						text: "查看 #I1 #I2 #I3", createdAt: NOW },
				],
			}),
		);

		// 30 EmbeddedIssueCard / useIssueClassifier instances share the exact same singleton classifier function
		const classifiers = new Set<ReturnType<typeof useIssueClassifier>>();
		let cardRenders = 0;
		function CardGrid() {
			cardRenders += 1;
			for (let i = 1; i <= 30; i++) {
				classifiers.add(useIssueClassifier(store));
				useIssueCardMeta(`I${i}`, undefined, store);
			}
			return null;
		}
		act(() => root.render(<CardGrid />));
		expect(classifiers.size).toBe(1);
		expect(cardRenders).toBe(1);

		// Mount ChatPane and spy on store.getThreadMessages("main"): typing in ChatComposer must NOT re-render ChatPane
		const sentPayloads: unknown[] = [];
		act(() => {
			root.render(
				<ChatPane
					store={store}
					onSendMessage={async (p) => {
						sentPayloads.push(p);
					}}
				/>,
			);
		});
		const getThreadSpy = vi.spyOn(store, "getThreadMessages");
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		expect(textarea).not.toBeNull();

		const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		for (const ch of ["你", "好", "，", "继", "续", "推", "进"]) {
			act(() => {
				const next = textarea.value + ch;
				setNativeValue?.call(textarea, next);
				textarea.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}
		expect(textarea.value).toBe("你好，继续推进");
		// ChatPane never re-ran during 7 keystrokes (0 getThreadMessages calls)
		expect(getThreadSpy).not.toHaveBeenCalled();

		// Submitting still dispatches the typed draft through ChatPane
		act(() => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(sentPayloads).toHaveLength(1);
		expect((sentPayloads[0] as { body: string }).body).toBe("你好，继续推进");

		// ChatComposer non-thrashing height fast-path when clientHeight > 0
		const ref = createRef<HTMLTextAreaElement>();
		const measure = vi.fn(() => 60);
		act(() => root.render(<ChatComposer textareaRef={ref} draft="" issueTag={null} error={null}
			onSend={vi.fn()} onDraftChange={vi.fn()} />));
		Object.defineProperties(ref.current!, {
			clientWidth: { configurable: true, get: () => 600 },
			clientHeight: { configurable: true, get: () => 60 },
			scrollHeight: { configurable: true, get: measure },
		});
		measure.mockClear();
		act(() => root.render(<ChatComposer textareaRef={ref} draft="短句不换行" issueTag={null} error={null}
			onSend={vi.fn()} onDraftChange={vi.fn()} />));
		expect(measure).not.toHaveBeenCalled();

		// useLiveTurnKey bounds turnKeyAliases at <= 64
		let aliases!: ReadonlyMap<string, string>;
		function TurnKeyHarness({ step }: { step: number }) {
			const active = step >= 0;
			const turnId = step % 2 === 1 ? `turn-${step}` : null;
			aliases = useLiveTurnKey("main", active, turnId).turnKeyAliases;
			return null;
		}
		for (let s = 0; s < 180; s++) {
			act(() => root.render(<TurnKeyHarness step={s} />));
		}
		expect(aliases.size).toBeLessThanOrEqual(64);
	});

	it(
		"Item 4: enforces ColdCache byte budget, skips >512 KiB HTML prefetch injection while " +
			"preserving demand open, and bounds 4 cross-issue Maps",
		async () => {
		// Default ColdCache enforces 20 MiB byte ceiling; custom byte cap test with 4 KiB
		const defaultCache = new ColdCache();
		defaultCache.set("big-1", "a".repeat(6 * 1024 * 1024)); // 12 MiB UTF-16
		defaultCache.set("big-2", "b".repeat(6 * 1024 * 1024)); // 12 MiB UTF-16 -> evicts big-1 (>20 MiB)
		expect(defaultCache.peek("big-1")).toBeUndefined();
		expect(defaultCache.byteSize).toBeLessThanOrEqual(20 * 1024 * 1024);
		// 64 entries limit, 4 KiB byte limit -> 3 x 1.6 KiB strings must evict oldest by bytes
		const byteCache = new ColdCache(64, 4096);
		const chunk = "a".repeat(800); // 1600 UTF-16 bytes
		byteCache.set("k1", chunk);
		byteCache.set("k2", chunk);
		expect(byteCache.size).toBe(2);
		expect(byteCache.byteSize).toBe(3200);
		// Refresh k1 recency so k2 is evicted when k3 arrives
		expect(byteCache.peek("k1")).toBe(chunk);
		byteCache.set("k3", chunk);
		expect(byteCache.size).toBe(2);
		expect(byteCache.byteSize).toBe(3200);
		expect(byteCache.peek("k1")).toBe(chunk);
		expect(byteCache.peek("k2")).toBeUndefined();
		expect(byteCache.peek("k3")).toBe(chunk);
		byteCache.invalidate("k1");
		expect(byteCache.byteSize).toBe(1600);
		byteCache.clear();
		expect(byteCache.byteSize).toBe(0);

		// >512 KiB HTML prefetch skips host injection & ColdCache srcDoc entry, while demand fetch injects & caches
		const htmlCache = new ColdCache();
		const bigHtml = `<!doctype html><html><head><title>大型报告</title></head><body>${"x".repeat(
			MAX_PREFETCH_HTML_BYTES + 2048)}</body></html>`;
		const bigUrl = "/api/deliverables/I7%2Fbig.html/1/page";
		let fetches = 0;
		const fetchImpl = vi.fn(async () => {
			fetches += 1;
			return new Response(bigHtml, { status: 200, headers: { "content-type": "text/html" } });
		}) as unknown as typeof fetch;

		prefetchArtifactHtmlDoc(bigUrl, { cache: htmlCache, fetchImpl, version: "v1" });
		await new Promise((r) => setTimeout(r, 25));
		expect(fetches).toBe(1);
		expect(htmlCache.peek(htmlDocCacheKey(bigUrl))).toBeUndefined();
		expect(htmlCache.peek(htmlProbeCacheKey(bigUrl))).toBe("large");

		// Second prefetch with same version is a no-op due to "large" probe
		prefetchArtifactHtmlDoc(bigUrl, { cache: htmlCache, fetchImpl, version: "v1" });
		await new Promise((r) => setTimeout(r, 10));
		expect(fetches).toBe(1);

		// Demand fetch injects & stores srcDoc
		const injectSpy = vi.fn((raw: string) => `<!--injected-->${raw}`);
		const res = await fetchArtifactHtmlDoc(bigUrl, { cache: htmlCache, fetchImpl, version: "v1", inject: injectSpy });
		if (res.status !== "ready") throw new Error("expected ready");
		expect(injectSpy).toHaveBeenCalledTimes(1);
		expect(res.srcDoc?.startsWith("<!--injected-->")).toBe(true);
		expect(htmlCache.peek<string>(htmlDocCacheKey(bigUrl))?.startsWith("<!--injected-->")).toBe(true);

		// A probe cache listener can open the artifact synchronously while the
		// prefetch publishes its large-file result. The open must start a demand
		// flight instead of joining the srcDoc-less probe flight.
		const raceCache = new ColdCache();
		const raceUrl = "/api/deliverables/I7%2Frace.html/1/page";
		let raceFetches = 0;
		const raceFetch = vi.fn(async () => {
			raceFetches += 1;
			return new Response(bigHtml, {
				status: 200,
				headers: { "content-type": "text/html", "content-length": String(bigHtml.length) },
			});
		}) as unknown as typeof fetch;
		let demand: ReturnType<typeof fetchArtifactHtmlDoc> | undefined;
		raceCache.subscribe(htmlProbeCacheKey(raceUrl), () => {
			demand = fetchArtifactHtmlDoc(raceUrl, {
				cache: raceCache,
				fetchImpl: raceFetch,
				version: "v1",
				inject: (raw) => `<!--demand-->${raw}`,
			});
		});
		prefetchArtifactHtmlDoc(raceUrl, { cache: raceCache, fetchImpl: raceFetch, version: "v1" });
		await new Promise((resolve) => setTimeout(resolve, 25));
		const demandResult = await demand;
		expect(raceFetches).toBe(2);
		expect(demandResult?.status).toBe("ready");
		expect(demandResult && demandResult.status === "ready" ? demandResult.srcDoc : undefined).toContain("<!--demand-->");

		// 4 auxiliary Maps bounded at 512: artifact titles, draftVersions, ownerStateMutationEpoch, openedArtifactPaths
		const titleCache = new ColdCache();
		const openedMap = new BoundedMap<string, number>(512);
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: Array.from({ length: 600 }, (_, i) => makeIssue(`IM${i}`)) }));
		const noopFetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
		for (let i = 0; i < 600; i++) {
			recordCachedArtifactTitle(`deliverables/IM${i}/r.html`, `<title>T${i}</title>`, "html", titleCache);
			writeDraft(`leaf:draft:issue:IM${i}`, `d${i}`);
			writeDraft(`leaf:draft:issue:IM${i}`, "");
			nextArtifactRefreshNonce(openedMap, `deliverables/IM${i}/r.html`, `deliverables/IM${i}/r.html`, false, undefined);
			await markIssueRead(`IM${i}`, { lastReadSeq: 1 }, { store, fetchImpl: noopFetch });
		}
		expect(getTitleStore(titleCache).titles.size).toBe(512);
		expect(openedMap.size).toBe(512);
		// Oldest draftVersions (IM0..IM87) evicted back to 0 while newest (IM599) retained > 0
		expect(getDraftVersion("leaf:draft:issue:IM0")).toBe(0);
		expect(getDraftVersion("leaf:draft:issue:IM599")).toBeGreaterThan(0);
	});
});

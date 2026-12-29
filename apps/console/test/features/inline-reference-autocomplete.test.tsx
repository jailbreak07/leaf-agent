// @vitest-environment jsdom
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { classifyRefKind } from "@/core/markdown/refs.ts";
import { resolveRefAction } from "@/core/state/issue-artifacts.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { act, createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushUntil } from "../helpers/dom.ts";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { type RealGatewayHarness, startRealGatewayHarness } from "../helpers/real-gateway.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

function typeIntoTextarea(el: HTMLTextAreaElement, next: string, caret = next.length) {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, next);
	el.setSelectionRange(caret, caret);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressKey(el: HTMLTextAreaElement, key: string, extra: KeyboardEventInit = {}): boolean {
	const down = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra });
	const notCancelled = el.dispatchEvent(down);
	el.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true, ...extra }));
	return notCancelled;
}

describe("Inline # / @ reference autocomplete Enter safety & out-of-window historical search", () => {
	let dom: DomHarness;
	let activeGateway: RealGatewayHarness | null = null;

	beforeEach(() => {
		dom = createDomHarness();
		window.localStorage.clear();
		window.sessionStorage.clear();
		coldCache.clear();
		syncStore.reset();
		syncStore.hydrate(makeBootstrap());
		window.history.replaceState(null, "", "/");
	});

	afterEach(async () => {
		dom.unmount();
		if (activeGateway) {
			await activeGateway.cleanup();
			activeGateway = null;
		}
		coldCache.clear();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("guards the WebKit confirmation Enter before both sending and selecting a full-width reference", async () => {
		const issue = makeIssue({ title: "sample" }), onSend = vi.fn();
		syncStore.hydrate(makeBootstrap({ openIssues: [issue] }));
		coldCache.set("artifacts:human-embedded", { items: [{ path: "docs/spec.md", title: "spec.md" }] });
		const ref = createRef<HTMLTextAreaElement>();
		function Composer() {
			const [draft, setDraft] = useState("");
			return <ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} onDraftChange={setDraft} onSend={onSend} />;
		}
		dom.render(<Composer />);
		const ta = ref.current!;
		const confirm = () => {
			ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
			expect(pressKey(ta, "Enter", { keyCode: 13, isComposing: false })).toBe(false);
		};
		act(() => { ta.focus(); typeIntoTextarea(ta, "拼音"); });
		act(confirm);
		expect(onSend).not.toHaveBeenCalled();
		act(() => { pressKey(ta, "Enter"); });
		expect(onSend).toHaveBeenCalledTimes(1);
		for (const [trigger, query, result] of [["＃", "sample", issue.id], ["【【", "sample", issue.id], ["＠", "spec.md", "docs/spec.md"]] as const) {
			const text = "看" + trigger + query;
			act(() => typeIntoTextarea(ta, text));
			expect(dom.container.querySelector("[data-inline-ref-menu]")).not.toBeNull();
			act(confirm);
			expect(ta.value).toBe(text);
			await act(async () => { pressKey(ta, "Enter"); });
			expect(ta.value).toBe("看[[" + result + "]] ");
		}
		expect(onSend).toHaveBeenCalledTimes(1);
		act(() => typeIntoTextarea(ta, "＃sample"));
		act(() => { pressKey(ta, "Escape"); });
		expect(document.activeElement).toBe(ta);
		expect(dom.container.querySelector("[data-inline-ref-menu]")).toBeNull();
		act(() => { pressKey(ta, "Escape"); });
		expect(document.activeElement).not.toBe(ta);
	});

	it("measures textarea height once for a burst of width changes", () => {
		const ref = createRef<HTMLTextAreaElement>();
		let resize!: ResizeObserverCallback;
		vi.stubGlobal("ResizeObserver", class {
			constructor(fn: ResizeObserverCallback) { resize = fn; }
			observe() {} disconnect() {}
		});
		dom.render(<ChatComposer textareaRef={ref} draft="multiline" issueTag={null} error={null} onDraftChange={vi.fn()} onSend={vi.fn()} />);
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
		const ta = ref.current!, measure = vi.fn(() => 100);
		Object.defineProperties(ta, { clientWidth: { value: 100 }, scrollHeight: { get: measure } });
		for (const width of [200, 150, 100]) resize([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
		expect(measure).not.toHaveBeenCalled();
		expect(frames).toHaveLength(1);
		frames[0]!(0);
		expect(measure).toHaveBeenCalledTimes(1);
		expect(ta.style.height).toBe("100px");
	});

	it("1. never hijacks default Enter send on ordinary sentences (#1, trailing #/@, C#, 100% @ 2026, @2026, #todo)",
		() => {
		const issue1 = makeIssue({ id: "I1", title: "活跃主线任务", updatedAt: 9_000 });
		const issue2 = makeIssue({ id: "I2", title: "清理 todo 注释与标签", updatedAt: 10_000 });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue1, issue2] }));
		const cache = new ColdCache();
		cache.set("artifacts:human-embedded", {
			items: [{ path: "deliverables/I2/2026-roadmap.html", title: "2026 年度路线图", issueId: "I2" }],
		});

		const sentMessages: string[] = [];
		function ComposerHarness() {
			const [draft, setDraft] = useState("");
			const ref = createRef<HTMLTextAreaElement>();
			return (
				<ChatComposer
					textareaRef={ref}
					draft={draft}
					issueTag={null}
					error={null}
					store={store}
					cache={cache}
					onDraftChange={setDraft}
					onSend={() => {
						sentMessages.push(draft);
						setDraft("");
					}}
				/>
			);
		}

		dom.render(<ComposerHarness />);
		const ta = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;

		// Case A: "先处理第 #1" selects the first matching issue on Enter
		act(() => { typeIntoTextarea(ta, "先处理第 #1"); });
		const passiveMenu = dom.container.querySelector<HTMLElement>("[data-inline-ref-menu]");
		expect(passiveMenu).not.toBeNull();
		expect(passiveMenu?.hasAttribute("data-inline-ref-passive")).toBe(false);
		expect(ta.getAttribute("aria-activedescendant")).not.toBeNull();
		act(() => { pressKey(ta, "Enter"); });
		expect(sentMessages).toEqual([]);
		expect(ta.value).toBe("先处理第 [[I1]] ");

		// Case B: Trailing bare "#" ("为什么末尾带个井号发不出去 #") sends verbatim on Enter
		for (const sentence of [
			"为什么末尾带个井号发不出去 #",
			"用 C# 重写序列化模块",
			"100% @ 2026",
			"预算目标 100% @2026",
			"句末带个裸符号 @",
			"顺便加个 #unknown",
		]) {
			act(() => { typeIntoTextarea(ta, sentence); });
			act(() => { pressKey(ta, "Enter"); });
			expect(sentMessages[sentMessages.length - 1]).toBe(sentence);
			expect(ta.value).toBe("");
		}
		expect(sentMessages).toHaveLength(6);
	});

	it("2. completes via Tab, ArrowDown/ArrowUp + Enter, mouse click, and direct Enter on explicit #I<num> / @<name>",
		() => {
		const issue1 = makeIssue({ id: "I1", title: "首项工单", updatedAt: 9_000 });
		const issue12 = makeIssue({ id: "I12", title: "次项工单", updatedAt: 8_000 });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue1, issue12] }));
		const cache = new ColdCache();
		cache.set("artifacts:human-embedded", {
			items: [{ path: "deliverables/I12/perf-report.html", title: "性能剖析报告", issueId: "I12" }],
		});

		const onSend = vi.fn();
		function ComposerHarness() {
			const [draft, setDraft] = useState("");
			const ref = createRef<HTMLTextAreaElement>();
			return <ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} store={store}
				cache={cache} onDraftChange={setDraft} onSend={onSend} />;
		}

		dom.render(<ComposerHarness />);
		const ta = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;

		// "#1" + Tab completes top matching issue [[I1]]
		act(() => { typeIntoTextarea(ta, "关联 #1"); });
		expect(dom.container.querySelector("[data-inline-ref-passive]")).toBeNull();
		act(() => { pressKey(ta, "Tab"); });
		expect(ta.value).toBe("关联 [[I1]] ");
		expect(onSend).not.toHaveBeenCalled();

		// "#1" starts on index 0. ArrowDown once selects index 1 -> I12.
		act(() => { typeIntoTextarea(ta, "再看 #1"); });
		act(() => { pressKey(ta, "ArrowDown"); });
		expect(dom.container.querySelector("[data-inline-ref-passive]")).toBeNull();
		act(() => { pressKey(ta, "Enter"); });
		expect(ta.value).toBe("再看 [[I12]] ");
		expect(onSend).not.toHaveBeenCalled();

		// Passive bare "#" + ArrowUp wraps to last option (I12) + Enter completes [[I12]]
		act(() => { typeIntoTextarea(ta, "挑选 #"); });
		act(() => { pressKey(ta, "ArrowUp"); });
		act(() => { pressKey(ta, "Enter"); });
		expect(ta.value).toBe("挑选 [[I12]] ");

		// Mouse mousedown on option completes immediately
		act(() => { typeIntoTextarea(ta, "点选 #1"); });
		const secondOpt = dom.container.querySelectorAll<HTMLButtonElement>("[data-inline-ref-option='issue']")[1]!;
		act(() => { secondOpt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
		expect(ta.value).toBe("点选 [[I12]] ");

		// Explicit "#I12" and path-like "@report.html" auto-highlight index 0 and complete directly on Enter
		act(() => { typeIntoTextarea(ta, "直接补全 #I12"); });
		expect(dom.container.querySelector("[data-inline-ref-passive]")).toBeNull();
		act(() => { pressKey(ta, "Enter"); });
		expect(ta.value).toBe("直接补全 [[I12]] ");

		act(() => { typeIntoTextarea(ta, `${ta.value}以及 @perf-report.html`); });
		act(() => { pressKey(ta, "Enter"); });
		expect(ta.value).toBe("直接补全 [[I12]] 以及 [[deliverables/I12/perf-report.html]] ");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("keeps fast Enter on a prefix-only #I<num> query as a normal send while remote search is pending", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I3503", title: "相近活跃工单", updatedAt: 9_000 })] }));
		const cache = new ColdCache();
		const fetchImpl: typeof fetch = vi.fn(() => new Promise<Response>(() => {}));
		const sent: string[] = [];
		function ComposerHarness() {
			const [draft, setDraft] = useState("");
			const ref = createRef<HTMLTextAreaElement>();
			return <ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} store={store}
				cache={cache} fetchImpl={fetchImpl} onDraftChange={setDraft} onSend={() => { sent.push(draft); setDraft(""); }} />;
		}

		dom.render(<ComposerHarness />);
		const ta = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => { typeIntoTextarea(ta, "参考 #I350"); });
		expect(dom.container.querySelector("[data-inline-ref-primary='I3503']")).not.toBeNull();
		act(() => { pressKey(ta, "Enter"); });
		expect(sent).toEqual([]);
		expect(ta.value).toBe("参考 [[I3503]] ");
	});

	it("classifies slugged note references as records and normalizes note: record IDs", () => {
		expect(classifyRefKind("note-arch-rule")).toBe("record");
		expect(classifyRefKind("mem-legacy-1")).toBe("record");
		expect(classifyRefKind("note:custom.1")).toBe("record");
		expect(resolveRefAction("note:custom.1")).toEqual({
			kind: "artifact",
			tab: { id: "record:custom.1", kind: "record", label: "笔记 custom.1", recordId: "custom.1" },
		});
	});

	it(
		"3. retrieves out-of-window historical closed issues (done/cancelled, 35+ issues) and cold " +
			"deliverables via real Gateway",
		{ timeout: 60_000 }, async () => {
		const gw = await startRealGatewayHarness({
			prefix: "leaf-i5520-inline-ref-",
			seed: (db, paths) => {
				db.raw.prepare(
					"INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, " +
						"status_line, model, work_dir, budget_cents, spent_cents, updated_at)\n" +
						"\t\t\t\t\t VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', NULL, NULL, 'agy-cli/" +
						"default', ?, 0, 0, ?)",
				).run(paths.workDir, Date.now());
			},
		});
		activeGateway = gw;

		// Seed 1 active issue I1 (with 2 deliverables)
		await apiFetch("/api/issues", {
			method: "POST",
			body: {
				id: "I1",
				num: 1,
				title: "当前活跃工作台任务",
				body: "活跃附件 ![[deliverables/I1/live-a.html]] 与 ![[deliverables/I1/live-b.html]]",
			},
			fetchImpl: gw.fetch,
		});

		// Seed 36 closed historical issues (I10..I44 + I100), including done I10 with q3-retro.html and cancelled I44
		const seedClosedIssue = async (n: number) => {
			const id = `I${n}`;
			const body = n === 10
				? "季度复盘归档报告：[Q3 复盘报告](deliverables/I10/q3-retro.html)\n![[deliverables/I10/q3-retro.html]]"
				: `历史归档工单正文 ${id}`;
			await apiFetch("/api/issues", {
				method: "POST",
				body: { id, num: n, title: n === 10 ? "第三季度历史复盘" : n === 44 ? "已取消的旧版方案" : `历史结单 ${id}`, body },
				fetchImpl: gw.fetch,
			});
			await apiFetch(`/api/issues/${id}`, {
				method: "PATCH",
				body: { status: n === 44 ? "cancelled" : "done" },
				fetchImpl: gw.fetch,
			});
		};
		await seedClosedIssue(10);
		for (let start = 11; start <= 43; start += 11) {
			const batch: Promise<void>[] = [];
			for (let n = start; n < start + 11 && n <= 43; n += 1) batch.push(seedClosedIssue(n));
			await Promise.all(batch);
		}
		await seedClosedIssue(44);
		await apiFetch("/api/issues", {
			method: "POST",
			body: { id: "I100", num: 100, title: "百号近期归档工单", body: "用于校验 #I10 精确匹配优先于 I100" },
			fetchImpl: gw.fetch,
		});
		await apiFetch("/api/issues/I100", {
			method: "PATCH",
			body: { status: "done" },
			fetchImpl: gw.fetch,
		});
		// Hydrate store strictly from /api/bootstrap (only open issue I1 is in store.issues; coldCache is completely empty)
		const store = new SyncStore();
		const boot = await apiFetch<BootstrapResponse>("/api/bootstrap", { fetchImpl: gw.fetch });
		store.hydrate(boot);
		expect([...store.issues.keys()]).toEqual(["I1"]);

		const cache = new ColdCache();
		expect(cache.peek("artifacts:human-embedded")).toBeUndefined();

		const sent: string[] = [];
		function LiveComposer() {
			const [draft, setDraft] = useState("");
			const ref = createRef<HTMLTextAreaElement>();
			return (
				<ChatComposer
					textareaRef={ref}
					draft={draft}
					issueTag={null}
					error={null}
					store={store}
					cache={cache}
					fetchImpl={gw.fetch}
					onDraftChange={setDraft}
					onSend={() => {
						sent.push(draft);
						setDraft("");
					}}
				/>
			);
		}

		dom.render(<LiveComposer />);
		const ta = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;

		// A. Typing "参考 #I10" finds closed historical I10 outside memory window, ranks I10 ahead of I100, and
		// completes on Enter
		act(() => { typeIntoTextarea(ta, "参考 #I10"); });
		await flushUntil(() => dom.container.querySelector("[data-inline-ref-primary='I10']") !== null);
		const issueOptions = [...dom.container.querySelectorAll<HTMLElement>("[data-inline-ref-option='issue']")].map(
			(el) => el.getAttribute("data-inline-ref-primary"),
		);
		expect(issueOptions[0]).toBe("I10");
		expect(issueOptions).toContain("I100");
		act(() => { pressKey(ta, "Enter"); });
		expect(ta.value).toBe("参考 [[I10]] ");
		expect(sent).toHaveLength(0);

		// Seed a dense newer ID window to verify pure numeric #10 still queries exact I10.
		const denseClosed = Array.from({ length: 21 }, (_, offset) => 1_000 + offset);
		await Promise.all(denseClosed.map((n) => seedClosedIssue(n)));

		// B. Cancelled historical issue "#I44" and title search "#第三季度" + Tab are retrievable and completable
		act(() => { typeIntoTextarea(ta, "废弃对照 #I44"); });
		await flushUntil(() => dom.container.querySelector("[data-inline-ref-primary='I44']") !== null);
		act(() => { pressKey(ta, "Enter"); });
		expect(ta.value).toBe("废弃对照 [[I44]] ");

		act(() => { typeIntoTextarea(ta, "回溯 #第三季度"); });
		await flushUntil(() => dom.container.querySelector("[data-inline-ref-primary='I10']") !== null);
		expect(dom.container.querySelector("[data-inline-ref-passive]")).toBeNull();
		act(() => { pressKey(ta, "Tab"); });
		expect(ta.value).toBe("回溯 [[I10]] ");

		// B2. Pure numeric "#10" normalizes the remote query to I10 despite 21 newer I10xx hits.
		act(() => { typeIntoTextarea(ta, "纯数字回溯 #10"); });
		await flushUntil(() => dom.container.querySelector("[data-inline-ref-primary='I10']") !== null);
		expect(dom.container.querySelector("[data-inline-ref-primary='I10']")).not.toBeNull();
		act(() => { pressKey(ta, "Tab"); });
		expect(ta.value).toBe("纯数字回溯 [[I10]] ");

		// C. Cold "@q3" (before ever opening /artifacts, with fresh empty ColdCache) finds deliverables/I10/q3-retro.html
		cache.clear();
		expect(cache.peek("artifacts:human-embedded")).toBeUndefined();
		act(() => { typeIntoTextarea(ta, "请看 @q3"); });
		await flushUntil(() => dom.container.querySelector("[data-inline-ref-option='file']") !== null);
		const fileOption = dom.container.querySelector<HTMLElement>("[data-inline-ref-option='file']")!;
		expect(fileOption.textContent).toContain("q3-retro.html");
		act(() => { pressKey(ta, "ArrowDown"); });
		act(() => { pressKey(ta, "Enter"); });
		expect(ta.value).toBe("请看 [[deliverables/I10/q3-retro.html]] ");

		// D. Cold bare "请看 @" also warms global deliverables catalog beyond active issue I1's 2 files
		cache.clear();
		act(() => { typeIntoTextarea(ta, "请看 @"); });
		await flushUntil(() => dom.container.querySelectorAll("[data-inline-ref-option='file']").length >= 3);
		const allListedText = dom.container.querySelector("[data-inline-ref-menu]")?.textContent ?? "";
		expect(allListedText).toContain("q3-retro.html");
	});
});

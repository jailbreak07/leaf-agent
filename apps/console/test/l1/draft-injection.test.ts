// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { addDraftAnnotation, packDraftAnnotations, removeDraftAnnotation } from "@/core/state/artifact-annotations.ts";
import {
	getActiveComposerDraftKey,
	injectComposerDraft,
	registerComposerDraftKey,
	subscribeDraftInjection,
} from "@/core/state/draft-injection.ts";
import { clearDraft, flushDraftPersistence, readDraft, resetDraftMemory, subscribeDraft, writeDraft } from "@/core/state/drafts.ts";

let seq = 0;
function freshKey(): string {
	seq += 1;
	return `leaf:draft:test:inject-${seq}`;
}

describe("draft-injection: non-destructive click-to-draft (Option 1)", () => {
	afterEach(() => {
		localStorage.clear();
	});

	it("empty draft -> inserts text and tracks [0, len]", () => {
		const key = freshKey();
		expect(readDraft(key)).toBe("");
		const res = injectComposerDraft(key, "选择：A");
		expect(res).toEqual({ draft: "选择：A", range: { start: 0, end: 4, text: "选择：A" }, status: "replaced" });
		expect(readDraft(key)).toBe("选择：A");
	});

	it("replace_block surgically swaps ONLY the untouched injected block, preserving user prefix + suffix 100%", () => {
		const key = freshKey();
		injectComposerDraft(key, "选择：A");
		// User types AFTER the block without touching it.
		writeDraft(key, "选择：A\n\n我的补充说明");
		const res = injectComposerDraft(key, "选择：A、B");
		expect(res.status).toBe("replaced");
		expect(res.draft).toBe("选择：A、B\n\n我的补充说明");
		expect(res.range).toEqual({ start: 0, end: "选择：A、B".length, text: "选择：A、B" });

		// User now also types a prefix BEFORE the block (shifting it) -> still located and replaced in place.
		writeDraft(key, "前缀说明：\n选择：A、B\n\n我的补充说明");
		const res2 = injectComposerDraft(key, "选择：C");
		expect(res2.status).toBe("replaced");
		expect(readDraft(key)).toBe("前缀说明：\n选择：C\n\n我的补充说明");
		expect(res2.range).toEqual({ start: "前缀说明：\n".length, end: "前缀说明：\n选择：C".length, text: "选择：C" });
	});

	it("replace_block with a user prefix typed before an appended block keeps both prefix and suffix intact", () => {
		const key = freshKey();
		writeDraft(key, "你好，");
		const first = injectComposerDraft(key, "选择：A");
		expect(first.status).toBe("appended");
		expect(first.draft).toBe("你好，\n\n选择：A");
		expect(first.range).toEqual({ start: 5, end: 9, text: "选择：A" });

		// User appends a suffix after the injected block (prefix untouched).
		writeDraft(key, "你好，\n\n选择：A\n\n谢谢");
		const res = injectComposerDraft(key, "选择：B、C");
		expect(res.status).toBe("replaced");
		expect(res.draft).toBe("你好，\n\n选择：B、C\n\n谢谢");
		expect(res.draft.startsWith("你好，")).toBe(true);
		expect(res.draft.endsWith("谢谢")).toBe(true);
	});

	it("never clobbers a user-edited injected segment: appends after \\n\\n with appended_after_user_edit", () => {
		const key = freshKey();
		injectComposerDraft(key, "选择：A");
		writeDraft(key, "选择：甲（我改了这里）");
		const res = injectComposerDraft(key, "选择：B");
		expect(res.status).toBe("appended_after_user_edit");
		expect(res.draft).toBe("选择：甲（我改了这里）\n\n选择：B");
		expect(res.range).toEqual({ start: "选择：甲（我改了这里）\n\n".length, end: res.draft.length, text: "选择：B" });

		// The newly appended block becomes the replaceable one; the user's edit is never touched.
		const next = injectComposerDraft(key, "选择：C");
		expect(next.status).toBe("replaced");
		expect(next.draft).toBe("选择：甲（我改了这里）\n\n选择：C");

		// Ambiguous duplicates of the injected text after an edit -> append, never guess.
		writeDraft(key, "选择：C 和 选择：C");
		expect(injectComposerDraft(key, "选择：D")).toMatchObject({ status: "appended_after_user_edit", draft: "选择：C 和 选择：C\n\n选择：D" });
	});

	it("replace_block with no prior injection preserves user-typed text and appends", () => {
		const key = freshKey();
		writeDraft(key, "我先写的内容");
		const res = injectComposerDraft(key, "选择：A");
		expect(res.status).toBe("appended");
		expect(res.draft).toBe("我先写的内容\n\n选择：A");
	});

	it("append mode always adds a new block (respecting existing trailing newlines)", () => {
		const key = freshKey();
		const a = injectComposerDraft(key, "第一条", "append");
		expect(a).toMatchObject({ draft: "第一条", status: "appended" });
		const b = injectComposerDraft(key, "第二条", "append");
		expect(b.draft).toBe("第一条\n\n第二条");
		expect(b.range).toEqual({ start: 5, end: 8, text: "第二条" });
		writeDraft(key, "第一条\n\n第二条\n");
		expect(injectComposerDraft(key, "第三条", "append").draft).toBe("第一条\n\n第二条\n\n第三条");
		writeDraft(key, "x\n\n");
		expect(injectComposerDraft(key, "y", "append").draft).toBe("x\n\ny");
	});

	it("clears tracking once the draft is emptied (e.g. after send) and re-inserts from scratch", () => {
		const key = freshKey();
		injectComposerDraft(key, "选择：A");
		clearDraft(key);
		const res = injectComposerDraft(key, "选择：B");
		expect(res).toEqual({ draft: "选择：B", range: { start: 0, end: 4, text: "选择：B" }, status: "replaced" });
		// Whitespace-only drafts are treated as empty too.
		writeDraft(key, "   ");
		expect(injectComposerDraft(key, "选择：C").draft).toBe("选择：C");
	});

	it("tolerates out-of-range tracked blocks after the user deletes text (never throws, never clobbers)", () => {
		const key = freshKey();
		writeDraft(key, "很长的前缀内容");
		injectComposerDraft(key, "选择：A");
		writeDraft(key, "短");
		const res = injectComposerDraft(key, "选择：B");
		expect(res.status).toBe("appended_after_user_edit");
		expect(res.draft).toBe("短\n\n选择：B");
	});

	it("keeps per-draftKey state isolated and notifies draft + injection subscribers", () => {
		const issueKey = freshKey();
		const threadKey = freshKey();
		const draftListener = vi.fn();
		const injectionListener = vi.fn();
		const offDraft = subscribeDraft(issueKey, draftListener);
		const offInjection = subscribeDraftInjection(injectionListener);

		injectComposerDraft(issueKey, "工单草稿");
		writeDraft(threadKey, "主对话已有内容");
		const threadRes = injectComposerDraft(threadKey, "工单草稿");
		expect(threadRes.status).toBe("appended");
		expect(readDraft(issueKey)).toBe("工单草稿");
		expect(draftListener).toHaveBeenCalledWith("工单草稿");
		expect(injectionListener).toHaveBeenCalledWith(issueKey, expect.objectContaining({ status: "replaced" }));
		expect(injectionListener).toHaveBeenCalledWith(threadKey, expect.objectContaining({ status: "appended" }));

		offDraft();
		offInjection();
		injectComposerDraft(issueKey, "再次");
		expect(injectionListener).toHaveBeenCalledTimes(2);
	});

	it("never clobbers inline user edits around an injected block (line/block boundaries required)", () => {
		const key = freshKey();
		injectComposerDraft(key, "选择：A");
		writeDraft(key, "选择：A（改）");
		const res = injectComposerDraft(key, "选择：B");
		expect(res.status).toBe("appended_after_user_edit");
		expect(res.draft).toBe("选择：A（改）\n\n选择：B");

		const key2 = freshKey();
		injectComposerDraft(key2, "选择：A");
		writeDraft(key2, "前缀选择：A");
		expect(injectComposerDraft(key2, "选择：C")).toMatchObject({
			status: "appended_after_user_edit",
			draft: "前缀选择：A\n\n选择：C",
		});

		const key3 = freshKey();
		injectComposerDraft(key3, "选择：A");
		writeDraft(key3, "选择：A（但我不同意）\n\n其他");
		expect(injectComposerDraft(key3, "选择：D").draft).toBe("选择：A（但我不同意）\n\n其他\n\n选择：D");
	});

	it("after send (draft cleared) new user text never triggers a false appended_after_user_edit", () => {
		const key = freshKey();
		injectComposerDraft(key, "选择：A");
		clearDraft(key); // composer send
		writeDraft(key, "新的一条消息");
		const res = injectComposerDraft(key, "选择：B");
		expect(res.status).toBe("appended");
		expect(res.draft).toBe("新的一条消息\n\n选择：B");

		// Emptying via writeDraft(k, "") behaves the same.
		writeDraft(key, "");
		writeDraft(key, "另一条");
		expect(injectComposerDraft(key, "选择：C").status).toBe("appended");
	});

	it("isolates replaceable blocks per artifact frame so artifact B never overwrites artifact A", () => {
		const key = freshKey();
		const a1 = injectComposerDraft(key, "A：方案一", "replace_block", "frame-A");
		expect(a1.status).toBe("replaced");
		const b1 = injectComposerDraft(key, "B：预算 10 万", "replace_block", "frame-B");
		expect(b1.status).toBe("appended");
		expect(b1.draft).toBe("A：方案一\n\nB：预算 10 万");
		const a2 = injectComposerDraft(key, "A：方案二", "replace_block", "frame-A");
		expect(a2.status).toBe("replaced");
		expect(a2.draft).toBe("A：方案二\n\nB：预算 10 万");
		const b2 = injectComposerDraft(key, "B：预算 20 万", "replace_block", "frame-B");
		expect(b2).toMatchObject({ status: "replaced", draft: "A：方案二\n\nB：预算 20 万" });
	});

	it("tracks the most recently registered visible composer draft key", () => {
		expect(getActiveComposerDraftKey()).toBeNull();
		const offA = registerComposerDraftKey("leaf:draft:issue:I1");
		const offB = registerComposerDraftKey("leaf:draft:thread:main");
		expect(getActiveComposerDraftKey()).toBe("leaf:draft:thread:main");
		offB();
		expect(getActiveComposerDraftKey()).toBe("leaf:draft:issue:I1");
		offA();
		expect(getActiveComposerDraftKey()).toBeNull();
	});

	it("replaces an edited annotation pack in place while preserving surrounding text and separate batches", () => {
		const key = freshKey();
		writeDraft(key, "开头说明：");
		const annA = {
			id: "ann-a",
			sourceId: "deliverables/plan.md",
			title: "plan.md",
			kind: "text" as const,
			quote: "上线时间周三",
			comment: "改为周一",
		};
		addDraftAnnotation(key, annA);
		const first = packDraftAnnotations(key, "plan.md", [annA]);
		expect(first?.status).toBe("appended");
		expect(readDraft(key)).toContain("开头说明：");
		expect(readDraft(key)).toContain("改为周一");

		// User adds trailing text after the injected annotation block.
		writeDraft(key, `${readDraft(key)}\n\n改完请同步我。`);

		// Edit the same annotation and re-pack: old wording must be replaced in place.
		const annAEdited = { ...annA, comment: "改为周五" };
		addDraftAnnotation(key, annAEdited);
		const second = packDraftAnnotations(key, "plan.md", [annAEdited]);
		expect(second?.status).toBe("replaced");
		expect(readDraft(key)).toContain("开头说明：");
		expect(readDraft(key)).toContain("改为周五");
		expect(readDraft(key)).not.toContain("改为周一");
		expect(readDraft(key)).toContain("改完请同步我。");

		// Add a second annotation to the same rail and re-pack: replaces the pack with both items, no duplicate first item.
		const annB = {
			id: "ann-b",
			sourceId: "deliverables/plan.md",
			title: "plan.md",
			kind: "text" as const,
			quote: "预算明细",
			comment: "补充对比表",
		};
		addDraftAnnotation(key, annB);
		const third = packDraftAnnotations(key, "plan.md", [annAEdited, annB]);
		expect(third?.status).toBe("replaced");
		expect(readDraft(key).match(/改为周五/g)).toHaveLength(1);
		expect(readDraft(key)).toContain("补充对比表");

		// Persist and reload memory, then edit annB: persisted choice still replaces in place.
		expect(flushDraftPersistence(key)).toBe(true);
		resetDraftMemory();
		const annBEdited = { ...annB, comment: "补充柱状图" };
		addDraftAnnotation(key, annBEdited);
		const fourth = packDraftAnnotations(key, "plan.md", [annAEdited, annBEdited]);
		expect(fourth?.status).toBe("replaced");
		expect(readDraft(key)).toContain("改为周五");
		expect(readDraft(key)).toContain("补充柱状图");
		expect(readDraft(key)).not.toContain("补充对比表");

		// Clearing the rail and packing an unrelated new annotation appends without overwriting the earlier pack.
		removeDraftAnnotation(key, annA.id);
		removeDraftAnnotation(key, annB.id);
		const annC = {
			id: "ann-c",
			sourceId: "deliverables/other.md",
			title: "other.md",
			kind: "text" as const,
			quote: "风险项",
			comment: "标记高优先级",
		};
		addDraftAnnotation(key, annC);
		const fifth = packDraftAnnotations(key, "other.md", [annC]);
		expect(fifth?.status).toBe("appended");
		expect(readDraft(key)).toContain("改为周五");
		expect(readDraft(key)).toContain("补充柱状图");
		expect(readDraft(key)).toContain("标记高优先级");

		// Editing only the new annotation replaces only its own block in place.
		const annCEdited = { ...annC, comment: "标记中优先级" };
		addDraftAnnotation(key, annCEdited);
		const sixth = packDraftAnnotations(key, "other.md", [annCEdited]);
		expect(sixth?.status).toBe("replaced");
		expect(readDraft(key)).toContain("改为周五");
		expect(readDraft(key)).toContain("补充柱状图");
		expect(readDraft(key)).toContain("标记中优先级");
		expect(readDraft(key)).not.toContain("标记高优先级");
	});

	it("coalesces separately staged annotation packs while preserving prose between them", () => {
		const key = freshKey();
		writeDraft(key, "开头保留");
		const annA = { id: "ann-separate-a", sourceId: "deliverables/a.md", title: "a.md", kind: "text" as const, quote: "甲", comment: "旧甲" };
		const annB = { id: "ann-separate-b", sourceId: "deliverables/b.md", title: "b.md", kind: "text" as const, quote: "乙", comment: "旧乙" };
		addDraftAnnotation(key, annA);
		packDraftAnnotations(key, annA.title, [annA]);
		writeDraft(key, `${readDraft(key)}\n\n中间手写说明`);
		addDraftAnnotation(key, annB);
		packDraftAnnotations(key, annB.title, [annB]);
		writeDraft(key, `${readDraft(key)}\n\n结尾保留`);

		const updatedA = { ...annA, comment: "新甲" };
		addDraftAnnotation(key, updatedA);
		packDraftAnnotations(key, annA.title, [updatedA, annB]);
		const result = readDraft(key);
		expect(result).toContain("开头保留");
		expect(result).toContain("中间手写说明");
		expect(result).toContain("结尾保留");
		expect(result).toContain("新甲");
		expect(result).not.toContain("旧甲");
		expect(result).toContain("旧乙");
		expect(result.match(/关于本单的 2 条批注：/g)).toHaveLength(1);
	});
});

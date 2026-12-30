// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, readDraftState, writeDraft } from "@/core/state/drafts.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { MessageRow } from "@/features/chat/MessageRow.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import * as toast from "@/ui/feedback/Toast.tsx";
import { flush, flushLazy, flushUntil } from "../../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../../helpers/render.ts";

let dom: DomHarness;
const main = draftKeyForThread(), issue = draftKeyForIssue("I1");
const get = (selector: string) => dom.container.querySelector<HTMLElement>(selector)!;
beforeEach(() => { dom = createDomHarness(); });
afterEach(() => {
	dom.unmount();
	window.getSelection()?.removeAllRanges();
	resetWorkspaceDrafts(true);
	coldCache.clear();
	window.history.replaceState(null, "", "/");
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function select(selector: string, rect?: () => DOMRect) {
	const range = document.createRange();
	range.selectNodeContents(get(selector));
	if (rect) range.getBoundingClientRect = rect;
	act(() => {
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
		document.dispatchEvent(new Event("selectionchange"));
	});
}

it("moves only the opened issue's preview blocks and files and resyncs the HTML choice", async () => {
	const path = "deliverables/I1/report.html";
	const tab: WireArtifactTab = { id: "report", kind: "html", path, label: "Report" };
	const sourceId = "/" + path;
	const base = { frameId: "preview", draftId: "pick", sourceId, createdAt: Date.now() };
	const pick = { ...base, mode: "toggle" as const, itemId: "a", group: "plan", text: "[[I1]] Plan A" };
	writeDraft(main, "typed [[I1]]");
	writeDraft(issue, "prior reply");
	injectArtifactDraft({ ...pick, text: "Plan B", itemId: "b" }, issue);
	injectArtifactDraft(pick, main);
	injectArtifactDraft({ ...pick, sourceId: "/deliverables/I2/other.html", text: "[[I2]] Other" }, main);
	injectArtifactDraft({ ...base, text: "[[I1]] Notes\n> excerpt\n", quote: true, mode: "append" }, main);
	appendDraftAttachments(main, [
		{ id: "art-I1-crop", name: "crop", kind: "image", url: "/api/images/crop" },
		{ id: "art-I2-frame", name: "frame", kind: "image", url: "/api/images/frame" },
		{ id: "own", name: "own", kind: "file", url: "/api/files/own" },
	]);
	const open = vi.fn();
	const fetchImpl = async () => new Response("<p>Report</p>", { headers: { "content-type": "text/html" } });
	dom.render(<ArtifactsPane tabs={[tab]} draftKey={main} onOpenIssue={open} fetchImpl={fetchImpl} />);
	act(() => get("[data-artifact-open-issue]").click());
	expect(open).toHaveBeenCalledWith("I1");
	expect(readDraft(main)).toBe("typed [[I1]]\n\n[[I2]] Other");
	expect(readDraftState(main).choices[0]?.start).toBe(readDraft(main).indexOf("[[I2]]"));
	expect(readDraft(issue)).toBe("prior reply\n\nPlan A\n\nNotes\n> excerpt\n");
	expect(readDraftState(issue).choices[1]?.itemId).toBe("Notes\n> excerpt\n");
	expect(readDraftAttachments(main).map(file => file.name)).toEqual(["frame", "own"]);
	expect(readDraftAttachments(issue).map(file => file.name)).toEqual(["crop"]);
	dom.render(<ArtifactViewer tab={tab} issueId="I1" fetchImpl={fetchImpl}
		onHtmlDraft={req => injectArtifactDraft(req, issue)} />);
	await flush();
	const messages: Record<string, unknown>[] = [];
	const frame = get("iframe");
	Object.defineProperty(frame, "contentWindow", {
		value: { postMessage: (msg: Record<string, unknown>) => messages.push(msg) }, configurable: true,
	});
	act(() => { frame.dispatchEvent(new Event("load")); });
	expect(messages.find(m => m.leaf === "challenge")?.draftItems).toEqual([
		{ id: "a", group: "plan", text: "Plan A" },
	]);
});

it.each([undefined, "I1"])("quotes workspace Markdown into the active conversation with issue %s", async issueId => {
	const show = vi.spyOn(toast, "showToast").mockReturnValue("");
	dom.render(<ArtifactViewer tab={{ id: "guide", label: "guide.md", path: "docs/guide.md", kind: "md" }}
		draftKey={main} issueId={issueId} fetchImpl={async () => new Response("selected")}
		cache={new ColdCache()} onHtmlDraft={req => injectArtifactDraft(req, main)} />);
	await flushUntil(() => !!get("[data-artifact-markdown] p"));
	select("[data-artifact-markdown] p", () => new DOMRect(innerWidth - 40, 12, 20, innerHeight));
	const button = document.querySelector<HTMLButtonElement>("[data-artifact-quote-selection]")!;
	expect(button.textContent).toBe("引用追问");
	const toolbar = button.parentElement!;
	expect(toolbar.querySelector("[data-artifact-annotation-selection]")).toBeVisible();
	expect(parseFloat(toolbar.style.top)).toBe(innerHeight - 44);
	expect(parseFloat(toolbar.style.left)).toBeLessThan(innerWidth - 100);
	await act(async () => button.click());
	expect(readDraft(main)).toContain("> selected");
	expect(readDraft(issue)).toBe("");
	expect(show).toHaveBeenCalledWith({ tone: "ok", message: "已加入当前对话草稿" });
});

it("enables image and video annotations in an unlinked branch preview", async () => {
	const key = draftKeyForThread("actor:branch");
	const render = (kind: "image" | "video", name: string) => dom.render(
		<ArtifactViewer tab={{ id: kind, label: name, path: name, kind }} draftKey={key}
			fetchImpl={async () => new Response(null, { headers: { "content-type": kind + "/mp4" } })}
			onHtmlDraft={req => injectArtifactDraft(req, key)} />);
	render("image", "example.png");
	await flush();
	expect(get("[data-artifact-image-crop]")).toBeTruthy();
	render("video", "example.mp4");
	await flush();
	await act(async () => get("[data-video-quote-time]").click());
	expect(readDraft(key)).toContain("00:00");
	expect(readDraft(main)).toBe("");
});

it.each([
	["![[reports/plan-1700000000000.md|Plan]]", true],
	["deliverables/archive/report-20250131.md", true],
	["Merged abcdef1234, see ![[reports/plan-1700000000000.md|Plan]]", false],
	["Prior reply", false],
] as const)("checks the closing prose for duplicates and commits outside file paths (%s)", async (result, visible) => {
	const detail = { ...makeIssue({ status: "done" }), body: "Original", result,
		replies: [{ id: "r1", senderId: "root", role: "assistant", text: "Prior reply", createdAt: Date.now() }] };
	dom.render(<IssueDetailPane issueId={detail.id} store={makeStore()} cache={new ColdCache()}
		fetchImpl={async () => Response.json(detail)} />);
	await flushUntil(() => !!get("[data-issue-body] p"));
	expect(!!get("[data-issue-result]")).toBe(visible);
});

it("shares live issue cards between the body and result while preserving code fences", async () => {
	const other = makeIssue({ id: "I2", title: "Linked", status: "todo" });
	const store = makeStore({ openIssues: [other] }), open = vi.fn();
	const detail = { ...makeIssue({ status: "done" }), body: "![[I2]]\n\n```\n![[I2]]\n```", result: "Result\n\n![[I2]]" };
	dom.render(<IssueDetailPane issueId="I1" store={store} cache={new ColdCache()} onSelectIssue={open}
		fetchImpl={async () => Response.json(detail)} />);
	await flushUntil(() => !!get("[data-issue-body] pre"));
	const cards = () => [...dom.container.querySelectorAll<HTMLButtonElement>('[data-issue-card="I2"]')];
	expect(cards()).toHaveLength(2);
	expect(get("[data-issue-body] pre").textContent).toContain("![[I2]]");
	for (const card of cards()) expect(card.textContent).toContain("Linked");
	act(() => store.upsertIssue({ ...other, status: "done", state: "done", updatedAt: other.updatedAt! + 1 }));
	for (const card of cards()) expect(card.textContent).toContain("已完成");
	act(() => cards()[0]!.click());
	expect(open).toHaveBeenCalledWith(other.id);
});

it("replaces the structured section quote without rewriting an existing issue reply", async () => {
	const detail = { ...makeIssue({ status: "done" }), body: "Original", result: "Result" };
	writeDraft(issue, "Existing");
	dom.render(<IssueDetailPane issueId="I1" store={makeStore()} cache={new ColdCache()}
		fetchImpl={async () => Response.json(detail)} />);
	await flushUntil(() => !!get("[data-issue-result] p"));
	for (const section of ["[data-issue-result]", "[data-issue-body]"]) {
		expect(get(section)).toBeVisible();
		let y = 400;
		select(section + " p", () => new DOMRect(110, y, 180, 20));
		for (y of [-20, innerHeight]) {
			act(() => { window.dispatchEvent(new Event("scroll")); });
			expect(document.querySelector("[data-quote-selection]")).toBeNull();
		}
		y = 400;
		act(() => { window.dispatchEvent(new Event("scroll")); });
		const quote = document.querySelector<HTMLButtonElement>("[data-quote-selection]")!;
		expect(quote.style.top).toBe("360px");
		expect(quote.style.left).toBe("110px");
		expect(quote.textContent).toBe("引用追问");
		act(() => quote.click());
		const result = section === "[data-issue-result]";
		expect(readDraftState(issue).quote).toMatchObject({
			scopeKey: issue, excerpt: result ? "Result" : "Original", authorLabel: result ? "结果说明" : "工单正文",
		});
		expect(readDraft(issue)).toBe("Existing");
	}
	expect(readDraft(main)).toBe("");
});

it("keeps a scrolled message quote near the selected paragraph as the pane moves", () => {
	const onQuote = vi.fn();
	const message = { id: "msg", threadId: "main", role: "assistant" as const, text: "passage", createdAt: Date.now() };
	dom.render(<MessageRow store={makeStore()} message={message} onQuoteMessage={onQuote} />);
	dom.container.style.overflowY = "auto";
	dom.container.getBoundingClientRect = () => new DOMRect(0, 100, 400, 500);
	let y = 520;
	select("[data-turn-answer] p", () => new DOMRect(50, y, 150, 20));
	const button = document.querySelector<HTMLButtonElement>("[data-quote-selection]")!;
	expect(button.style.top).toBe("480px");
	y = 105;
	act(() => { dom.container.dispatchEvent(new Event("scroll")); });
	expect(button.style.top).toBe("133px");
	act(() => button.click());
	expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ excerpt: "passage" }));
});

it("carries the selected option from a main chat card through the issue route into the composer", async () => {
	const path = "deliverables/I1/plan.html";
	const summary = makeIssue({
		hasArtifacts: true, artifactCount: 1, artifactTabs: [{ id: "plan", label: "Plan", kind: "html", path }],
	});
	const boot = makeBootstrap({ openIssues: [summary], recentMessages: [{
		id: "m1", seq: 1, threadId: "main", senderId: "root", role: "assistant",
		text: `![[${path}]]`, createdAt: Date.now(),
	}] });
	vi.spyOn(syncEngine, "start").mockImplementation(() => {});
	vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
	vi.stubGlobal("innerWidth", 1440);
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/page")) return new Response("<body>Plan A</body>", {
			headers: { "content-type": "text/html" },
		});
		if (url.includes("/api/bootstrap")) return jsonRes(boot);
		if (url.includes("/api/issues/I1")) return jsonRes({ ...summary, body: "Choose" });
		return jsonRes({ ok: true });
	});
	syncStore.setAuthState({ checked: true, authenticated: true });
	syncStore.hydrate(boot);
	dom.render(<App />);
	const open = '[data-ref-embed-card] [data-ref-action="open-pane"]';
	await flushLazy(() => !!get(open));
	act(() => get(open).click());
	await flushLazy(() => !!get("[data-artifact-html] iframe"));
	const frame = get("[data-artifact-html] iframe") as HTMLIFrameElement;
	const source = frame.contentWindow!;
	const post = vi.spyOn(source, "postMessage");
	vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
	act(() => { frame.dispatchEvent(new Event("load")); frame.focus(); });
	const { key, cap } = post.mock.calls.find(([payload]) => payload.leaf === "challenge")![0];
	await act(async () => {
		window.dispatchEvent(new MessageEvent("message", {
			source, origin: "null", data: {
				leaf: "draft", key, cap, id: "choice", mode: "toggle", itemId: "a", text: "Plan A",
			},
		}));
	});
	expect(readDraft(main)).toBe("[[I1]] Plan A");
	act(() => get("[data-artifact-open-issue]").click());
	const composer = () => dom.container.querySelector<HTMLTextAreaElement>('[data-chat-context="issue:I1"] textarea');
	await flushLazy(() => !!composer());
	expect(window.location.pathname).toBe("/issue/I1");
	expect(composer()?.value).toBe("Plan A");
	expect(readDraft(main)).toBe("");
});

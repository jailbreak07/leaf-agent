// @vitest-environment jsdom
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import { readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { injectComposerDraft, registerComposerDraftKey } from "@/core/state/draft-injection.ts";
import { type DraftQuote, makeQuoteExcerpt } from "@/core/state/draft-quote.ts";
import { draftKeyForIssue, readDraft, writeDraftState } from "@/core/state/drafts.ts";
import * as blobs from "@/core/state/local-blob-cache.ts";
import { resolveMessageSeq } from "@/core/state/issue-classify.ts";
import { attachHistoricalTurnTraces, type TurnTrace } from "@/core/state/turn-trace.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey } from "@/data/issue-feeds.ts";
import { syncStore } from "@/data/sync-store.ts";
import { ImageArtifactView } from "@/features/artifacts/ArtifactRenderers.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { VideoArtifactView } from "@/features/artifacts/VideoArtifactView.tsx";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { MessageActionButtons } from "@/features/chat/MessageRow.tsx";
import { IssueRepliesSection } from "@/features/issue/IssueRepliesSection.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { parseUploadedFileKind } from "@/ui/markdown/AttachmentPreview.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act, createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const flush = async (ticks = 5) => {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
};

function typeIntoTextarea(el: HTMLTextAreaElement, next: string, caret = next.length) {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, next);
	el.setSelectionRange(caret, caret);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Super Input & Video Deliverables UX enhancements (#1–#6)", () => {
	let dom: DomHarness;

	beforeEach(() => {
		dom = createDomHarness();
		window.localStorage.clear();
		window.sessionStorage.clear();
		coldCache.clear();
		syncStore.hydrate(makeBootstrap());
	});

	afterEach(() => {
		dom.unmount();
		window.localStorage.clear();
		window.sessionStorage.clear();
		coldCache.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it(
		"#1: renders video poster thumbnail cards from declared sidecars, caches missing VTT, and " +
			"degrades video decode failure with poster + download link",
		async () => {
		const head = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
			init?.method === "HEAD"
				? new Response(null, { status: 200, headers: { "X-Leaf-Video-Sidecars": "poster.webp" } })
				: new Response(null, { status: 404 }),
		) as unknown as typeof fetch;
		vi.stubGlobal("fetch", head);
		dom.render(
			<MarkdownView
				issueId="I5221"
				source={"走查实录：\n\n![[deliverables/I5221/walkthrough.mp4|15秒实录]]"}
			/>,
		);
		await flush(2);
		const thumb = dom.container.querySelector("[data-video-embed-thumb]");
		expect(thumb).not.toBeNull();
		const thumbImg = thumb?.querySelector("img");
		expect(thumbImg?.getAttribute("src")).toBe("/api/deliverables/deliverables%2FI5221%2Fwalkthrough.poster.webp/1/raw");

		// Simulate missing poster -> falls back cleanly to Film icon without thumb
		act(() => { thumbImg?.dispatchEvent(new Event("error")); });
		expect(dom.container.querySelector("[data-video-embed-thumb]")).toBeNull();

		const cache = new ColdCache();
		const vttCalls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			vttCalls.push(String(input));
			return new Response("Not Found", { status: 404 });
		}) as unknown as typeof fetch;

		const videoUrl = "/api/deliverables/deliverables%2FI5221%2Fdemo.mp4/1/raw";
		dom.render(
			<VideoArtifactView url={videoUrl} title="demo.mp4" sidecars={["vtt", "poster.webp"]} cache={cache} fetchImpl={fetchImpl} />,
		);
		await flush();
		expect(vttCalls).toHaveLength(1);

		// The known sidecar list drives the poster directly, without a hidden probe request.
		expect(dom.container.querySelector("[data-video-poster-probe]")).toBeNull();
		const video = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		expect(video.getAttribute("poster")).toBe("/api/deliverables/deliverables%2FI5221%2Fdemo.poster.webp/1/raw");

		act(() => { video.dispatchEvent(new Event("error")); });
		expect(dom.container.querySelector("[data-video-error-poster]")).not.toBeNull();
		expect(dom.container.querySelector<HTMLAnchorElement>("[data-artifact-video-error-download]")
			?.getAttribute("href")).toBe(videoUrl);

		// Remount with same ColdCache -> zero duplicate 404 .vtt fetch and cached poster state
		dom.render(<div />);
		dom.render(
			<VideoArtifactView url={videoUrl} title="demo.mp4" sidecars={["vtt", "poster.webp"]} cache={cache} fetchImpl={fetchImpl} />,
		);
		await flush();
		expect(vttCalls).toHaveLength(1);

		// A video without declared sidecars appends #t=0.001 and does not probe guessed files.
		const missingUrl = "/api/deliverables/deliverables%2FI5221%2Fno-poster.mp4/1/raw";
		dom.render(
			<VideoArtifactView url={missingUrl} title="no-poster.mp4" cache={cache} fetchImpl={fetchImpl} />,
		);
		await flush();
		expect(dom.container.querySelector("[data-video-poster-probe]")).toBeNull();
		expect(dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")?.getAttribute(
			"src")).toBe(`${missingUrl}#t=0.001`);
	});

	it(
		"#2: captures paused video frame to WebP draft attachment + timestamp quote, and wires " +
			"ImageArtifactView crop annotation",
		async () => {
		const drawImage = vi.fn();
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({ drawImage })) as never);
		vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (cb) {
			cb(new Blob(["webp-frame-bytes"], { type: "image/webp" }));
		});

		const uploadedNames: string[] = [];
		vi.spyOn(blobs, "createLocalBlobUrl").mockReturnValue("blob:frame");
		const register = vi.spyOn(blobs, "registerLocalBlob");
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const u = String(input);
			if (u.includes("/api/deliverables/") && init?.method === "HEAD") {
				return new Response(null, { status: 200, headers: { "content-type": "video/mp4", "content-length": "1024" } });
			}
			if (u.endsWith(".vtt/1/raw")) return new Response("Not Found", { status: 404 });
			if (u.includes("/api/images")) {
				uploadedNames.push((init?.body as File | undefined)?.name ?? "");
				return jsonRes({ ok: true, id: "img-frame-1", url: "/api/images/img-frame-1", mime: "image/webp", size: 16 });
			}
			return new Response("Not Found", { status: 404 });
		}) as unknown as typeof fetch;

		const draftKey = draftKeyForIssue("I5221");
		dom.render(
			<ArtifactViewer
				tab={{ id: "v1", kind: "video", label: "demo.mp4", path: "deliverables/I5221/demo.mp4" }}
				issueId="I5221"
				draftKey={draftKey}
				cache={new ColdCache()}
				fetchImpl={fetchImpl}
				onHtmlDraft={(req) => injectArtifactDraft(req, draftKey)}
			/>,
		);
		await flush();

		const video = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });
		Object.defineProperty(video, "videoWidth", { configurable: true, get: () => 1920 });
		Object.defineProperty(video, "videoHeight", { configurable: true, get: () => 1080 });
		video.currentTime = 8;
		act(() => { video.dispatchEvent(new Event("seeked")); });

		const quoteBtn = dom.container.querySelector<HTMLButtonElement>("[data-video-quote-time]")!;
		expect(quoteBtn.textContent).toContain("引用当前画面 (00:08)");

		await act(async () => { quoteBtn.click(); });
		await flush();

		expect(drawImage).toHaveBeenCalled();
		expect(uploadedNames[0]).toBe("demo-00-08.webp");
		expect(register).toHaveBeenCalledWith("/api/images/img-frame-1", "blob:frame", undefined, new Blob(["webp-frame-bytes"]).size);
		blobs.clearLocalBlobCache();
		expect(readDraftAttachments(draftKey)).toEqual([
			expect.objectContaining({ kind: "image", url: "/api/images/img-frame-1", name: "demo-00-08.webp" }),
		]);
		expect(readDraft(draftKey)).toContain("00:08 处画面：");

		// ImageArtifactView exposes [data-artifact-image-crop] when onAnnotateCrop is provided
		const onAnnotateCrop = vi.fn();
		dom.render(
			<ImageArtifactView
				url="/api/deliverables/deliverables%2FI5221%2Fscreen.png/1/raw"
				title="screen.png"
				onAnnotateCrop={onAnnotateCrop}
			/>,
		);
		const cropBtn = dom.container.querySelector<HTMLButtonElement>("[data-artifact-image-crop]");
		expect(cropBtn).not.toBeNull();
		await act(async () => { cropBtn!.click(); });
		await flushUntil(() => !!document.body.querySelector("[data-image-crop-dialog]"));
		expect(document.body.querySelector("[data-image-crop-dialog]")).not.toBeNull();
	});

	it(
		"#3: completes # / [[ / @ inline references across ChatComposer, QuickDispatchModal (inline), " +
			"and KanbanBoard create dialog (inline)",
		async () => {
		const issueA = makeIssue({ id: "I5190", title: "Gateway 206 流式视频", updatedAt: 3_000,
			bodyPreview: "![[deliverables/I5190/stream.mp4]]" });
		const issueB = makeIssue({ id: "I5176", title: "Super Input 代码审计", updatedAt: 5_000 });
		syncStore.hydrate(makeBootstrap({ openIssues: [issueA, issueB] }));
		coldCache.set("artifacts:human-embedded", {
			items: [{ path: "deliverables/I5176/super-input-audit.html", title: "审计报告", issueId: "I5176" }],
		});

		function ControlledComposer() {
			const [draft, setDraft] = useState("");
			const ref = createRef<HTMLTextAreaElement>();
			return (
				<ChatComposer
					textareaRef={ref}
					draft={draft}
					issueTag="#I5190"
					error={null}
					onDraftChange={setDraft}
					onSend={() => {}}
				/>
			);
		}
		dom.render(<ControlledComposer />);
		const ta = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;

		// A partial issue number requires explicit selection before Enter.
		act(() => { typeIntoTextarea(ta, "参考 #I519"); });
		expect(dom.container.querySelectorAll("[data-inline-ref-option='issue']")).toHaveLength(1);
		act(() => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
		act(() => {
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(ta.value).toBe("参考 [[I5190]] ");

		// Type @审计 -> matches ColdCache deliverable -> Tab inserts [[deliverables//super-input-audit.html]]
		act(() => { typeIntoTextarea(ta, `${ta.value}@审计`); });
		expect(dom.container.querySelector("[data-inline-ref-option='file']")?.textContent).toContain("审计报告");
		act(() => {
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
		});
		expect(ta.value).toBe("参考 [[I5190]] [[deliverables/I5176/super-input-audit.html]] ");

		// QuickDispatchModal renders inline menu and Escape closes menu without dismissing modal
		dom.render(
			<QuickDispatchModal
				store={syncStore}
				listenHostEvents={false}
				externalRequest={{ seq: 1 }}
			/>,
		);
		await flush();
		const qdInput = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => { typeIntoTextarea(qdInput, "跟进 #I5176"); });
		expect(document.body.querySelector("[data-inline-ref-menu]")?.className).not.toContain("bottom-full");
		act(() => {
			qdInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(document.body.querySelector("[data-inline-ref-menu]")).toBeNull();
		expect(document.body.querySelector("[data-quick-dispatch-input]")).not.toBeNull();

		// KanbanBoard create-issue body supports inline # completion
		dom.render(<KanbanBoard store={syncStore} />);
		await flush();
		const newBtn = dom.container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]");
		if (newBtn) {
			act(() => { newBtn.click(); });
			const bodyTa = document.body.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
			act(() => { typeIntoTextarea(bodyTa, "关联 [[I519"); });
			expect(document.body.querySelector("[data-inline-ref-option='issue']")).not.toBeNull();
		}
	});

	it(
		"#4: plays uploaded .mp4/.webm/.mov/.m4a inline in AttachmentPreview",
		async () => {
		expect(parseUploadedFileKind("/api/files/f-1", "repro.mp4")).toBe("video");
		expect(parseUploadedFileKind("/api/files/f-2", "clip.MOV")).toBe("video");
		expect(parseUploadedFileKind("/api/files/f-3", "screen.webm")).toBe("video");
		expect(parseUploadedFileKind("/api/files/f-4", "memo.m4a")).toBe("audio");
		expect(parseUploadedFileKind("/api/files/f-5", "voice.mp3")).toBe("audio");
		expect(parseUploadedFileKind("/api/files/f-6", "sound.wav")).toBe("audio");

		const fetchSpy = vi.spyOn(globalThis, "fetch");
		dom.render(<MarkdownView source="[复现录屏.mp4](/api/files/abc-123)" />);
		const trigger = dom.container.querySelector<HTMLButtonElement>('[data-upload-preview-trigger="video"]');
		expect(trigger).not.toBeNull();
		act(() => { trigger!.click(); });
		expect(fetchSpy).not.toHaveBeenCalled();
		const videoEl = document.body.querySelector<HTMLVideoElement>("[data-upload-preview-video]");
		expect(videoEl).not.toBeNull();
		expect(videoEl?.getAttribute("src")).toContain("/api/files/abc-123");

	});

	it(
		"#5: quotes tail 30 lines of failed TurnTraceBlock tool step with safe fence and quotes " +
			"selected snippet in IssueRepliesSection",
		async () => {
		const targetKey = draftKeyForIssue("I5221");
		const unregister = registerComposerDraftKey(targetKey);
		try {
			const noisyLines = Array.from({ length: 45 }, (_, i) => (i === 40 ? "Error: failed at ```nested``` block"
				: `line-${i + 1}`)).join("\n");
			const trace: TurnTrace = {
				id: "tr-err",
				turnId: "turn-err",
				issueId: "I5221",
				status: "error",
				live: false,
				startedAt: 1_000,
				updatedAt: 2_000,
				latestSummary: "bash failed",
				streamedTokens: "",
				steps: [
					{
						id: "step-1",
						kind: "tool",
						text: "bash",
						toolName: "bash",
						detail: "npm test",
						output: noisyLines,
						status: "error",
						ts: 1_000,
						endTs: 2_000,
					},
				],
			};
			dom.render(<><div data-issue-detail-pane={trace.issueId}><TurnTraceBlock trace={trace} /></div>
				<div data-chat-composer-bar=""><textarea /></div></>);
			const quoteBtn = dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-quote]");
			expect(quoteBtn).not.toBeNull();
			expect(quoteBtn?.textContent).toBe("引用追问");
			await act(async () => { quoteBtn!.click(); });
			expect(document.activeElement).toBe(dom.container.querySelector("textarea"));

			const injected = readDraft(targetKey);
			expect(injected).toContain("关于工具步骤 `bash`");
			expect(injected).toContain("````"); // 4-backtick safe fence escaping inner ```
			expect(injected).toContain("line-45");
			expect(injected).not.toContain("\nline-5\n"); // truncated to last 30 lines
		} finally {
			unregister();
		}

		// IssueRepliesSection text selection -> MessageActionButtons [data-quote-selection]
		const capturedQuotes: DraftQuote[] = [];
		const reply = { id: "m-101", seq: 101, threadId: "issue:I5221", issueId: "I5221",
			role: "assistant" as const, senderName: "Leaf", text: "关键根因在于 Range 响应头缺失", createdAt: 2_000 };
		dom.render(
			<IssueRepliesSection
				issueId="I5221"
				replies={[reply]}
				attachedTraces={attachHistoricalTurnTraces([reply], [])}
				liveActorId={undefined}
				liveTurn={null}
				activeArtifactTarget={null}
				onRefClick={() => {}}
				renderReplyActions={(message, authorLabel, sel) => (
					<MessageActionButtons
						store={syncStore}
						message={message}
						authorLabel={authorLabel}
						onQuote={(q) => capturedQuotes.push(q)}
						selectedSnippet={sel?.text}
						onQuoteSnippet={sel && (() => {
							const sourceSeq = resolveMessageSeq(message) || undefined;
							capturedQuotes.push({ scopeKey: "issue:I5221", sourceMessageId: message.id, ...(sourceSeq
								? { sourceSeq } : {}), authorLabel, excerpt: makeQuoteExcerpt(sel.text) });
							sel.clear();
						})}
					/>
				)}
			/>,
		);
		const replyRow = dom.container.querySelector<HTMLElement>('[data-issue-reply="m-101"]')!;
		const textNode = Array.from(replyRow.querySelectorAll("p")).find((p) => p.textContent?.includes("Range"))?.firstChild;
		expect(textNode).toBeTruthy();
		const range = document.createRange();
		range.setStart(textNode!, 6);
		range.setEnd(textNode!, 16);
		const sel = window.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(range);
		act(() => { document.dispatchEvent(new Event("selectionchange")); });

		const selBtn = dom.container.querySelector<HTMLButtonElement>("[data-quote-selection]");
		expect(selBtn).not.toBeNull();
		act(() => { selBtn!.click(); });
		expect(capturedQuotes).toHaveLength(1);
		expect(capturedQuotes[0]?.excerpt).toContain("Range");
		sel.removeAllRanges();
	});

	it(
		"#6: restores quick-fill on static HTML issues until leafBridge draft choices are selected, " +
			"and leaves the preview read-only after a draft change",
		async () => {
		// ChatPane shows [data-quick-fill] on needs_reply issue with static .html deliverable,
		// and hides it when leafBridge draft choices exist in draft state
		const htmlIssue = makeIssue({
			id: "I5221",
			title: "静态 HTML 审计报告待拍板",
			state: "doing",
			openRequestCount: 1,
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "rep", kind: "html", label: "audit.html", path: "deliverables/I5221/audit.html" }],
			bodyPreview: "请审阅报告并拍板。",
		});
		const store = makeStore({ openIssues: [htmlIssue] });
		const proposal = { id: "inbox:21", seq: 21, threadId: `issue:${htmlIssue.id}`, issueId: htmlIssue.id, role: "assistant" as const,
			senderId: "agent1", text: "推荐方案：请审阅报告并拍板。", createdAt: Date.now() };
		seedOwnerRail(store, { pending: [railItemFromIssue(htmlIssue, {
			attentionKind: "needs_reply",
			openRequestCount: 1,
			openRequests: [{ issueId: htmlIssue.id, inboxSeq: 21, requestNum: 1, requestRef: "Q1", senderId: "agent1",
				summary: "推荐方案：请审阅报告并拍板。", createdAt: proposal.createdAt, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null }],
		})] });
		const cache = new ColdCache();
		cache.set(issueDetailCacheKey("I5221", false), { issue: { ...htmlIssue, body: "请审阅报告并拍板。", replies: [] } });
		const noopFetch = vi.fn(async () => jsonRes({ replies: [], hasMore: false })) as unknown as typeof fetch;

		dom.render(<ChatPane issueId={htmlIssue.id} selectedIssue={htmlIssue} store={store} cache={cache} messages={[proposal]} fetchImpl={noopFetch} />);
		await flush();
		expect(dom.container.querySelector("[data-quick-fill]")?.textContent).toContain("按推荐方案推进");

		// When choices exist in draft state (from leafBridge HTML picks) -> quickFill hides
		act(() => {
			writeDraftState(draftKeyForIssue("I5221"), {
				text: "选择方案 A",
				choices: [{ sourceId: "s", group: "g", itemId: "1", start: 0, text: "选择方案 A" }],
				quote: null,
			});
		});
		await flush();
		expect(dom.container.querySelector("[data-quick-fill]")).toBeNull();

		const domKey = draftKeyForIssue("I5299");
		dom.render(
			<ArtifactsPane
				issueId="I5299"
				draftKey={domKey}
				isDominant
				tabs={[{ id: "t1", kind: "md", label: "plan.md", path: "deliverables/I5299/plan.md" }]}
				activeTabId="t1"
				store={store}
				cache={new ColdCache()}
				fetchImpl={(async () => new Response("# Plan", { status: 200, headers: {
					"content-type": "text/markdown" } })) as unknown as typeof fetch}
			/>,
		);
		await flush();
		expect(dom.container.querySelector("textarea")).toBeNull();

		act(() => { injectComposerDraft(domKey, "同意按此执行", "append", "test-src"); });
		await flush();
		expect(dom.container.querySelector("textarea")).toBeNull();
	});
});

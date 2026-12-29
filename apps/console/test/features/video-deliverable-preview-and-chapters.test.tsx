// @vitest-environment jsdom
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { draftKeyForIssue, readDraft, writeDraft } from "@/core/state/drafts.ts";
import {
	BINARY_ARTIFACT_EXT_RE,
	collectIssueArtifactTabs,
	inferFileArtifactKind,
	resolveRefAction,
} from "@/core/state/issue-artifacts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { resolveOpenInNewTabUrl } from "@/features/artifacts/artifact-loader.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, flushMicrotasks } from "../helpers/dom.ts";
import { jsonRes, makeStore } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const SAMPLE_VTT = [
	"WEBVTT",
	"",
	"NOTE 录屏走查字幕",
	"",
	"1",
	"00:00.000 --> 00:04.800",
	"首次打开引导：自动勾选唯一就绪引擎",
	"",
	"2",
	"00:04.800 --> 00:11.200 align:start",
	"点击进入主对话：<b>顶栏即刻显示所选模型</b>",
	"",
].join("\n");

describe("native video deliverable preview, WebVTT chapter pills, and timestamp draft quoting", () => {
	let dom: DomHarness;

	beforeEach(() => {
		dom = createDomHarness();
		window.localStorage.clear();
		window.sessionStorage.clear();
	});

	afterEach(() => {
		dom.unmount();
		window.localStorage.clear();
		window.sessionStorage.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it(
		"classifies .mp4/.webm/.mov as video (not binary) and renders Markdown embed card with '视频' " +
			"subtitle and open-in-new-tab link",
		async () => {
		expect(BINARY_ARTIFACT_EXT_RE.test("demo.mp4")).toBe(false);
		expect(BINARY_ARTIFACT_EXT_RE.test("demo.webm")).toBe(false);
		expect(BINARY_ARTIFACT_EXT_RE.test("demo.mov")).toBe(false);
		expect(BINARY_ARTIFACT_EXT_RE.test("legacy.mkv")).toBe(true);
		expect(BINARY_ARTIFACT_EXT_RE.test("audio.m4a")).toBe(true);

		expect(inferFileArtifactKind("deliverables/I5197/onboarding-fix.mp4")).toBe("video");
		expect(inferFileArtifactKind("deliverables/I5197/CLIP.WEBM?v=2")).toBe("video");
		expect(inferFileArtifactKind("deliverables/I5197/screen.MOV")).toBe("video");
		expect(inferFileArtifactKind("deliverables/I5197/stream", "video")).toBe("video");
		expect(inferFileArtifactKind("deliverables/I5197/legacy.mkv")).toBe("binary");

		const action = resolveRefAction("deliverables/I5197/onboarding-fix.mp4");
		expect(action).toMatchObject({
			kind: "artifact",
			tab: { kind: "video", label: "onboarding-fix.mp4", path: "deliverables/I5197/onboarding-fix.mp4" },
		});
		if (action?.kind === "artifact") {
			expect(resolveOpenInNewTabUrl(action.tab, "I5197")).toBe(
				"/api/deliverables/deliverables%2FI5197%2Fonboarding-fix.mp4/1/raw",
			);
		}

		const tabs = collectIssueArtifactTabs({
			id: "I5197",
			title: "Video Deliverables",
			state: "doing",
			priority: 1,
			updatedAt: 1000,
			hasArtifacts: true,
			artifactCount: 1,
			sources: [],
			body: "走查实录：\n\n![[deliverables/I5197/onboarding-fix.mp4|12秒实录：冷启动唯一就绪引擎自动勾选]]",
		});
		expect(tabs).toHaveLength(1);
		expect(tabs[0]).toMatchObject({
			kind: "video",
			label: "12秒实录：冷启动唯一就绪引擎自动勾选",
			path: "deliverables/I5197/onboarding-fix.mp4",
		});

		const onRefClick = vi.fn();
		dom.render(
			<MarkdownView
				issueId="I5197"
				source="![[deliverables/I5197/onboarding-fix.mp4|12秒实录：冷启动唯一就绪引擎自动勾选]]"
				onRefClick={onRefClick}
			/>,
		);
		await flushMicrotasks();

		const card = dom.container.querySelector('[data-ref-embed-card="deliverables/I5197/onboarding-fix.mp4"]');
		expect(card).not.toBeNull();
		expect(card?.textContent).toContain("12秒实录：冷启动唯一就绪引擎自动勾选");
		expect(card?.textContent).toContain("视频");
		const openTabLink = card?.querySelector<HTMLAnchorElement>('[data-ref-action="open-tab"]');
		expect(openTabLink?.getAttribute("href")).toBe(
			"/api/deliverables/deliverables%2FI5197%2Fonboarding-fix.mp4/1/raw",
		);
		act(() => card?.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')?.click());
		expect(onRefClick).toHaveBeenCalledWith("deliverables/I5197/onboarding-fix.mp4");
	});

	it(
		"renders video player, 1x/1.5x/2x playback rates, sibling .vtt track + chapter pills, and " +
			"seeks/highlights active chapter",
		async () => {
		const tab: WireArtifactTab = {
			id: "v1",
			kind: "video",
			label: "12秒实录：冷启动唯一就绪引擎自动勾选",
			path: "deliverables/I5197/onboarding-fix.mp4",
		};
		const calls: Array<{ url: string; method: string }> = [];
		const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method });
			if (url.includes("onboarding-fix.mp4") && method === "HEAD") {
				return new Response(null, { status: 200, headers: { "content-type": "video/mp4", "content-length": "524288", "X-Leaf-Video-Sidecars": "vtt,poster.webp" } });
			}
			if (url.includes("onboarding-fix.vtt") && method === "GET") {
				return new Response(SAMPLE_VTT, { status: 200, headers: { "content-type": "text/vtt; charset=utf-8" } });
			}
			return new Response(null, { status: 404 });
		});

		const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);

		dom.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />);
		await flushMicrotasks();

		expect(calls).toEqual([
			{ url: "/api/deliverables/deliverables%2FI5197%2Fonboarding-fix.mp4/1/raw", method: "HEAD" },
			{ url: "/api/deliverables/deliverables%2FI5197%2Fonboarding-fix.vtt/1/raw", method: "GET" },
		]);
		expect(dom.container.querySelector("[data-artifact-binary]")).toBeNull();
		expect(dom.container.querySelector("[data-artifact-video]")).not.toBeNull();

		const video = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		expect(video).not.toBeNull();
		expect(video.controls).toBe(true);
		expect(video.playsInline).toBe(true);
		expect(video.getAttribute("preload")).toBe("metadata");
		expect(video.getAttribute("src")).toBe("/api/deliverables/deliverables%2FI5197%2Fonboarding-fix.mp4/1/raw");

		const track = video.querySelector<HTMLTrackElement>("track");
		expect(track).not.toBeNull();
		expect(track?.getAttribute("kind")).toBe("captions");
		expect(track?.hasAttribute("default")).toBe(true);
		expect(track?.getAttribute("src")).toBe("/api/deliverables/deliverables%2FI5197%2Fonboarding-fix.vtt/1/raw");

		// Download link
		const dl = dom.container.querySelector<HTMLAnchorElement>("[data-artifact-download]");
		expect(dl?.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI5197%2Fonboarding-fix.mp4/1/raw?download=1");
		expect(dl?.getAttribute("download")).toBe("onboarding-fix.mp4");

		// Quote button hidden without issueId + onHtmlDraft
		expect(dom.container.querySelector("[data-video-quote-time]")).toBeNull();

		// Playback rate pills: 1x -> 1.5x -> 2x, preserved across refresh
		const rate1 = dom.container.querySelector<HTMLButtonElement>('[data-video-rate="1"]')!;
		const rate15 = dom.container.querySelector<HTMLButtonElement>('[data-video-rate="1.5"]')!;
		const rate2 = dom.container.querySelector<HTMLButtonElement>('[data-video-rate="2"]')!;
		expect(rate1.getAttribute("aria-pressed")).toBe("true");
		act(() => rate15.click());
		expect(rate15.getAttribute("aria-pressed")).toBe("true");
		expect(video.playbackRate).toBe(1.5);
		act(() => rate2.click());
		expect(rate2.getAttribute("aria-pressed")).toBe("true");
		expect(video.playbackRate).toBe(2);

		// Chapter pills: Chapter 0 active at 0s, clicking Chapter 1 seeks to 4.8s, calls play(), and highlights Chapter 1
		const chapters = dom.container.querySelectorAll<HTMLButtonElement>("[data-video-chapter]");
		expect(chapters).toHaveLength(2);
		expect(chapters[0]!.textContent).toContain("00:00");
		expect(chapters[0]!.textContent).toContain("首次打开引导：自动勾选唯一就绪引擎");
		expect(chapters[0]!.dataset.active).toBe("true");
		expect(chapters[1]!.textContent).toContain("00:04");
		expect(chapters[1]!.textContent).toContain("点击进入主对话：顶栏即刻显示所选模型");
		expect(chapters[1]!.dataset.active).toBe("false");

		act(() => chapters[1]!.click());
		expect(video.currentTime).toBeCloseTo(4.8, 3);
		expect(playSpy).toHaveBeenCalledTimes(1);
		expect(chapters[0]!.dataset.active).toBe("false");
		expect(chapters[1]!.dataset.active).toBe("true");
		expect(chapters[1]!.getAttribute("aria-current")).toBe("step");

		const group = dom.container.querySelector<HTMLElement>("[data-artifact-video]")!;
		const keyDown = (el: HTMLElement, key: string) => act(() => {
			el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }));
		});
		Object.defineProperties(video, { readyState: { value: 1 }, duration: { value: 12 } });
		keyDown(rate2, "ArrowRight");
		expect(video.currentTime).toBeCloseTo(9.8);
		keyDown(group, "ArrowLeft");
		expect(video.currentTime).toBeCloseTo(4.8);
		keyDown(group, "ArrowLeft");
		expect(video.currentTime).toBe(0);
		keyDown(group, " ");
		expect(playSpy).toHaveBeenCalledTimes(2);
		Object.defineProperty(video, "paused", { value: false });
		const pause = vi.spyOn(video, "pause").mockImplementation(() => {});
		keyDown(chapters[1]!, " ");
		expect(pause).toHaveBeenCalledOnce();

		// Refresh button reloads video & vtt with _retry=1 while retaining 2x playback rate
		act(() => dom.container.querySelector<HTMLButtonElement>("[data-artifact-refresh]")!.click());
		await flushMicrotasks();
		const refreshedVideo = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		expect(refreshedVideo.getAttribute("src")).toContain("_retry=1");
		expect(refreshedVideo.playbackRate).toBe(2);
	});

	it(
		"silently ignores 404 .vtt, handles video 404 / unsafe URLs / error recovery, and quotes " +
			"current timestamp into issue draft",
		async () => {
		const draftKey = draftKeyForIssue("I27");
		writeDraft(draftKey, "先记一句现有草稿");

		const vttTab: WireArtifactTab = {
			id: "v-quote",
			kind: "video",
			label: "12秒实录",
			path: "local:~/LeafAgent/projects/Master/deliverables/I27/onboarding-fix.mp4",
		};
		const fetchWithVtt: typeof fetch = vi.fn(async (input, init) => {
			const url = String(input);
			if (init?.method === "HEAD") return new Response(null, { status: 200, headers: { "content-type": "video/mp4", "X-Leaf-Video-Sidecars": "vtt,poster.webp" } });
			if (url.includes(".vtt")) return new Response(SAMPLE_VTT, { status: 200, headers: { "content-type": "text/vtt" } });
			return new Response(null, { status: 404 });
		});

		dom.render(
			<ArtifactViewer
				tab={vttTab}
				issueId="I27"
				cache={new ColdCache()}
				fetchImpl={fetchWithVtt}
				onHtmlDraft={(req) => injectArtifactDraft(req, draftKey)}
			/>,
		);
		await flushMicrotasks(12);
		expect(dom.container.querySelectorAll("[data-video-chapter]")).toHaveLength(2);

		const video = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		act(() => {
			video.currentTime = 6.4;
			video.dispatchEvent(new Event("timeupdate"));
		});

		const quoteBtn = dom.container.querySelector<HTMLButtonElement>("[data-video-quote-time]")!;
		expect(quoteBtn).not.toBeNull();
		expect(quoteBtn.textContent).toContain("引用当前时间点 (00:06)");

		act(() => quoteBtn.click());
		await flushMicrotasks();

		expect(readDraft(draftKey)).toBe(
			"先记一句现有草稿\n\n关于交付物「onboarding-fix.mp4」00:06（点击进入主对话：顶栏即刻显示所选模型）处：\n> ",
		);

		// Video without .vtt (404): silently omits <track> and chapter bar, and still quotes clean timestamp
		const noVttTab: WireArtifactTab = { id: "v-novtt", kind: "video", label: "clip.webm",
			path: "deliverables/I27/clip.webm" };
		const fetchNoVtt: typeof fetch = vi.fn(async (_input, init) =>
			init?.method === "HEAD" ? new Response(null, { status: 200, headers: { "content-type": "video/webm" } })
				: new Response(null, { status: 404 }),
		);
		dom.render(
			<ArtifactViewer
				tab={noVttTab}
				issueId="I27"
				cache={new ColdCache()}
				fetchImpl={fetchNoVtt}
				onHtmlDraft={(req) => injectArtifactDraft(req, draftKey)}
			/>,
		);
		await flushMicrotasks();

		const noVttVideo = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		expect(noVttVideo.querySelector("track")).toBeNull();
		expect(dom.container.querySelector("[data-video-chapters]")).toBeNull();
		expect(dom.container.querySelector("[data-artifact-error]")).toBeNull();

		act(() => {
			noVttVideo.currentTime = 12.9;
			noVttVideo.dispatchEvent(new Event("timeupdate"));
		});
		act(() => dom.container.querySelector<HTMLButtonElement>("[data-video-quote-time]")!.click());
		await flushMicrotasks();
		expect(readDraft(draftKey)).toContain("关于交付物「clip.webm」00:12 处：\n> ");

		// Playback error state and retry recovery
		act(() => { noVttVideo.dispatchEvent(new Event("error")); });
		expect(dom.container.querySelector("[data-artifact-video-error]")).not.toBeNull();
		act(() => dom.container.querySelector<HTMLButtonElement>("[data-artifact-video-retry]")!.click());
		expect(dom.container.querySelector("[data-artifact-video-error]")).toBeNull();
		expect(dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")?.getAttribute(
			"src")).toContain("_retry=1");

		// Missing video (HEAD 404) & unsafe URL blocking
		const fetch404: typeof fetch = vi.fn(async () => new Response(null, { status: 404 }));
		dom.render(<ArtifactViewer tab={{ id: "gone", kind: "video", label: "gone.mp4",
			path: "deliverables/I27/gone.mp4" }} cache={new ColdCache()} fetchImpl={fetch404} />);
		await flushMicrotasks();
		expect(dom.container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();

		dom.render(<ArtifactViewer tab={{ id: "bad", kind: "video", label: "bad.mp4", url: "javascript:alert(1)" }}
			cache={new ColdCache()} fetchImpl={fetch404} />);
		await flushMicrotasks();
		expect(dom.container.querySelector("[data-artifact-video-blocked]")).not.toBeNull();
	});

	it("surfaces Film icon in ArtifactsPane and supports '视频' filter in ArtifactsLibraryPage", async () => {
		const store = makeStore();
		const cache = new ColdCache();
		const videoTab: WireArtifactTab = { id: "tab-v", kind: "video", label: "walkthrough.mov",
			path: "deliverables/I5197/walkthrough.mov" };
		const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
			const url = new URL(String(input), location.href);
			if (init?.method === "HEAD") return new Response(null, { status: 200, headers: {
				"content-type": "video/quicktime" } });
			if (url.pathname === "/api/artifacts") {
				const kind = url.searchParams.get("kind");
				const all = [
					{ id: "a1", issueId: "I5197", issueTitle: "视频工单", issueStatus: "doing", projectId: null,
						kind: "video", name: "walkthrough.mov", label: "walkthrough.mov", path: "deliverables/I5197/walkthrough.mov",
							updatedAt: 100 },
					{ id: "a2", issueId: "I5197", issueTitle: "视频工单", issueStatus: "doing", projectId: null,
						kind: "md", name: "notes.md", label: "notes.md", path: "deliverables/I5197/notes.md", updatedAt: 90 },
				];
				return jsonRes({ items: all.filter((i) => !kind || i.kind === kind) });
			}
			return new Response(null, { status: 404 });
		});

		dom.render(<ArtifactsPane issueId="I5197" tabs={[videoTab]} store={store} cache={cache} fetchImpl={fetchImpl} />);
		await flushMicrotasks();
		expect(dom.container.querySelector('[role="tab"] svg.lucide-film')).not.toBeNull();
		expect(dom.container.querySelector<HTMLAnchorElement>("[data-artifacts-open-tab]")?.getAttribute("href")).toBe(
			"/api/deliverables/deliverables%2FI5197%2Fwalkthrough.mov/1/raw",
		);
		expect(dom.container.querySelector("[data-artifact-video-player]")).not.toBeNull();

		dom.render(<ArtifactsLibraryPage store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
		await flush();
		const videoFilter = dom.container.querySelector<HTMLButtonElement>('[data-artifacts-kind="video"]')!;
		expect(videoFilter).not.toBeNull();
		expect(videoFilter.textContent).toBe("视频");
		act(() => videoFilter.click());
		await flush();
		expect(dom.container.querySelector("[data-artifacts-count]")?.textContent).toBe("1");
		expect(dom.container.querySelector('[role="option"]')?.textContent).toContain("视频 ·");
		expect(dom.container.querySelector("[data-artifact-video-player]")).not.toBeNull();
	});
});

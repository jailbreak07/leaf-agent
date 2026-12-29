// @vitest-environment jsdom
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { clearDraft, draftKeyForIssue, flushDraftPersistence, isDraftMemoryOnly, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, setTextareaValue } from "../helpers/dom.ts";

function makeLongMarkdown(title: string, paragraphs = 80): string {
	return [`# ${title}`, ...Array.from({ length: paragraphs }, (_, i) => `第 ${i +
		1} 段：${title} 正文内容用于验证阅读位置恢复。`)].join("\n\n");
}

describe("Console UX fixes: draft quota fallback, markdown scroll memory, image retry", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
		vi.useRealTimers();
		window.localStorage.clear();
	});

	it(
		"preserves latest draft in window memory on localStorage quota error, never revives old draft " +
			"after clear/send, recovers when space frees, and keeps secrets memory-only",
		async () => {
		const backing = new Map<string, string>();
		let quotaFull = false;
		let removeBlocked = false;
		const fakeStorage = {
			getItem: (k: string) => backing.get(k) ?? null,
			setItem: (k: string, v: string) => {
				if (quotaFull) throw new DOMException("Quota exceeded", "QuotaExceededError");
				backing.set(k, v);
			},
			removeItem: (k: string) => {
				if (removeBlocked) throw new DOMException("Storage blocked", "SecurityError");
				backing.delete(k);
			},
			clear: () => backing.clear(),
		};
		const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true });

		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const onSendMessage = vi.fn(async () => undefined);
		const keyA = draftKeyForIssue("I3759-A");
		const keyB = draftKeyForIssue("I3759-B");

		const renderIssue = (issueId: string) => {
			act(() => {
				root.render(
					<ChatPane
						issueId={issueId}
						messages={[]}
						store={store}
						liveLane={lane}
						undoWindowMs={0}
						onSendMessage={onSendMessage}
					/>,
				);
			});
		};

		try {
			// 1. Initial persisted draft: "同意"
			expect(writeDraft(keyA, "同意")).toBe(true);
			expect(backing.get(keyA)).toBe("同意");
			renderIssue("I3759-A");
			expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("同意");
			expect(container.querySelector("[data-draft-memory-only]")).toBeNull();

			// 2. Quota fills up; user edits to opposite meaning "同意前先暂停"
			quotaFull = true;
			act(() => {
				setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "同意前先暂停");
				flushDraftPersistence(keyA);
			});
			expect(readDraft(keyA)).toBe("同意前先暂停");
			expect(isDraftMemoryOnly(keyA)).toBe(true);
			expect(backing.has(keyA)).toBe(false); // A reload must not resurrect the superseded draft.
			expect(container.querySelector("[data-draft-memory-only]")?.textContent).toContain("仅保留在本窗口");
			expect(container.querySelector("[data-draft-copy]")).not.toBeNull();

			// 3. Switch to another issue and back -> latest text preserved (never silently reverts to "同意")
			renderIssue("I3759-B");
			expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");
			expect(container.querySelector("[data-draft-memory-only]")).toBeNull();

			renderIssue("I3759-A");
			expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("同意前先暂停");
			expect(container.querySelector("[data-draft-memory-only]")?.textContent).toContain("仅保留在本窗口");

			// 4. Clearing draft removes BOTH memory fallback and old persisted value -> old sentence never resurrects
			act(() => {
				setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "");
			});
			expect(readDraft(keyA)).toBe("");
			expect(backing.get(keyA)).toBeUndefined();
			expect(isDraftMemoryOnly(keyA)).toBe(false);
			renderIssue("I3759-B");
			renderIssue("I3759-A");
			expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");

			// 5. Sending after quota-exceeded edit clears both memory and old persisted value -> old sentence never resurrects
			quotaFull = false;
			expect(writeDraft(keyA, "同意")).toBe(true);
			renderIssue("I3759-A");
			quotaFull = true;
			act(() => {
				setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "同意前先暂停");
				flushDraftPersistence(keyA);
			});
			expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("同意前先暂停");
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-chat-send]")?.click();
			});
			await flushMicrotasks();
			expect(onSendMessage).toHaveBeenCalledTimes(1);
			expect(readDraft(keyA)).toBe("");
			expect(backing.get(keyA)).toBeUndefined();
			renderIssue("I3759-B");
			renderIssue("I3759-A");
			expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");

			// 6. Even if removeItem also throws while stale value remains in storage, clearDraft keeps old sentence suppressed
			backing.set(keyA, "旧句");
			removeBlocked = true;
			expect(writeDraft(keyA, "新句")).toBe(true);
			expect(flushDraftPersistence(keyA)).toBe(false);
			expect(readDraft(keyA)).toBe("新句");
			expect(clearDraft(keyA)).toBe(false);
			expect(readDraft(keyA)).toBe("");
			removeBlocked = false;
			clearDraft(keyA);

			// 7. When storage space recovers, next edit persists normally and clears memory-only hint
			quotaFull = false;
			act(() => {
				setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "空间恢复后已持久保存");
			});
			expect(backing.get(keyA)).toBe("空间恢复后已持久保存");
			expect(isDraftMemoryOnly(keyA)).toBe(false);
			expect(container.querySelector("[data-draft-memory-only]")).toBeNull();

			// 8. Secret text stays strictly memory-only and never leaks to localStorage
			const secret = "sk-proj-" + "abcdefghijklmnop123456";
			expect(writeDraft(keyA, secret)).toBe(false);
			expect(backing.get(keyA)).toBeUndefined();
			expect(readDraft(keyA)).toBe(secret);
			expect(isDraftMemoryOnly(keyA)).toBe(false);
		} finally {
			clearDraft(keyA);
			clearDraft(keyB);
			if (prevDesc) Object.defineProperty(globalThis, "localStorage", prevDesc);
			else delete (globalThis as Record<string, unknown>).localStorage;
		}
	});

	it("coalesces 60 small edits into the first write and one backup after 120 ms of quiet", () => {
		vi.useFakeTimers();
		const key = draftKeyForIssue("I1"), link = "leaf:draft:port:" + key;
		localStorage.setItem(link, JSON.stringify({ page: "/api/deliverables/sample/1/page", dbEpoch: "test", revision: 0 }));
		const setItem = vi.spyOn(Storage.prototype, "setItem"), getItem = vi.spyOn(Storage.prototype, "getItem");
		const backup = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		for (let i = 1; i <= 60; i += 1) {
			writeDraft(key, "x".repeat(i));
			expect(readDraft(key)).toBe("x".repeat(i));
			vi.advanceTimersByTime(10);
		}
		expect(getItem.mock.calls.filter(([k]) => k === key).length).toBeLessThan(10);
		vi.advanceTimersByTime(109);
		expect(setItem.mock.calls.filter(([k]) => k === key)).toEqual([[key, "x"]]);
		expect(backup).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect(setItem.mock.calls.filter(([k]) => k === key)).toEqual([[key, "x"], [key, "x".repeat(60)]]);
		expect(backup).toHaveBeenCalledTimes(2);
		expect(JSON.parse(String(backup.mock.calls[1]![1]?.body)).raw).toBe("x".repeat(60));
	});

	it("does not resurrect pending edits after another tab sends or clears the draft", () => {
		vi.useFakeTimers();
		const key = draftKeyForIssue("shared");
		writeDraft(key, "first");
		writeDraft(key, "second");
		localStorage.removeItem(key);
		expect(flushDraftPersistence(key)).toBe(false);
		expect(readDraft(key)).toBe("");
		vi.advanceTimersByTime(120);
		expect(localStorage.getItem(key)).toBeNull();
	});

	it(
		"restores markdown scroll position across cached tab switches with 0 extra fetches and preserves it on updates",
		async () => {
		const cache = new ColdCache();
		let docAV2 = false;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("doc-a.md")) {
				return new Response(
					makeLongMarkdown(docAV2 ? "报告甲 V2（新版内容）" : "报告甲 V1"),
					{ status: 200, headers: { "content-type": "text/markdown" } },
				);
			}
			return new Response(makeLongMarkdown("报告乙"), { status: 200, headers: { "content-type": "text/markdown" } });
		}) as unknown as typeof fetch;

		const tabA: WireArtifactTab = { id: "md-a", kind: "md", label: "doc-a.md", path: "docs/doc-a.md", updatedAt: 1000 };
		const tabB: WireArtifactTab = { id: "md-b", kind: "md", label: "doc-b.md", path: "docs/doc-b.md", updatedAt: 1000 };

		// 1. Open Doc A -> fetch #1, scroll to 1200
		act(() => {
			root.render(<ArtifactViewer tab={tabA} issueId="docs" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const mdA1 = container.querySelector<HTMLDivElement>("[data-artifact-markdown]")!;
		expect(mdA1.scrollTop).toBe(0);
		mdA1.scrollTop = 1200;
		mdA1.dispatchEvent(new Event("scroll"));

		// 2. Switch to Doc B -> fetch #2, starts at 0, scroll to 900 (without dispatching scroll event)
		act(() => {
			root.render(<ArtifactViewer tab={tabB} issueId="docs" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		const mdB1 = container.querySelector<HTMLDivElement>("[data-artifact-markdown]")!;
		expect(mdB1.scrollTop).toBe(0);
		mdB1.scrollTop = 900;

		// 3. Switch back and forth A <-> B: 0 extra fetches, both scroll positions restored
		for (let i = 0; i < 3; i++) {
			act(() => {
				root.render(<ArtifactViewer tab={tabA} issueId="docs" cache={cache} fetchImpl={fetchImpl} />);
			});
			await flushMicrotasks();
			expect(fetchImpl).toHaveBeenCalledTimes(2);
			expect(container.querySelector<HTMLDivElement>("[data-artifact-markdown]")?.scrollTop).toBe(1200);

			act(() => {
				root.render(<ArtifactViewer tab={tabB} issueId="docs" cache={cache} fetchImpl={fetchImpl} />);
			});
			await flushMicrotasks();
			expect(fetchImpl).toHaveBeenCalledTimes(2);
			expect(container.querySelector<HTMLDivElement>("[data-artifact-markdown]")?.scrollTop).toBe(900);
		}

		// 4. Same path replaced with newer content -> keeps the logical reading position.
		docAV2 = true;
		const tabAV2: WireArtifactTab = { ...tabA, updatedAt: 2000 };
		act(() => {
			root.render(<ArtifactViewer tab={tabAV2} issueId="docs" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(container.textContent).toContain("报告甲 V2（新版内容）");
		expect(container.querySelector<HTMLDivElement>("[data-artifact-markdown]")?.scrollTop).toBe(1200);

		// 5. An in-place update that shortens the document clamps the previous position.
		const current = container.querySelector<HTMLDivElement>("[data-artifact-markdown]")!;
		Object.defineProperties(current, { scrollHeight: { value: 720 }, clientHeight: { value: 300 } });
		act(() => {
			root.render(<ArtifactViewer tab={{ ...tabAV2, updatedAt: 3000 }} issueId="docs" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(fetchImpl).toHaveBeenCalledTimes(4);
		expect(container.querySelector<HTMLDivElement>("[data-artifact-markdown]")?.scrollTop).toBe(420);

		// 6. Same path under a different issueId is isolated -> starts from top
		act(() => {
			root.render(<ArtifactViewer tab={tabB} issueId="other" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(container.querySelector<HTMLDivElement>("[data-artifact-markdown]")?.scrollTop).toBe(0);
	});

	it("toggles a full-size scrollable image, refreshes its URL and resets zoom on tab change", () => {
		const tab = { id: "chart", kind: "image" as const, label: "chart.png", url: "/api/images/chart?v=2" };
		const img = () => container.querySelector("img")!;
		const zoom = () => container.querySelector<HTMLButtonElement>("[data-artifact-image-zoom]")!;
		act(() => root.render(<ArtifactViewer tab={tab} />));
		expect(zoom().textContent).toBe("原图比例");
		act(() => img().click());
		expect(zoom().textContent).toBe("适应窗口");
		expect(img().classList.contains("max-w-none")).toBe(true);
		expect(img().closest(".overflow-auto")).not.toBeNull();
		act(() => container.querySelector<HTMLButtonElement>("[data-artifact-refresh]")!.click());
		expect(img().getAttribute("src")).toMatch(/^\/api\/images\/chart\?v=2&_retry=\d+$/);
		act(() => zoom().click());
		expect(img().classList.contains("max-h-full")).toBe(true);
		act(() => zoom().click());
		act(() => root.render(<ArtifactViewer tab={{ ...tab, id: "other", url: "/api/images/other" }} />));
		expect(zoom().textContent).toBe("原图比例");
		expect(img().getAttribute("src")).toBe("/api/images/other");
	});

	it(
		"keeps retry button and safe original-image link after image load failure, reloads in-place on " +
			"retry, and blocks unsafe URLs",
		async () => {
		const cache = new ColdCache();

		// 1. Direct same-origin image URL fails -> retry button + 原图 link remain -> clicking retry reloads with
		// cache-bust param
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "img-1", kind: "image", label: "example.png", url: "/api/images/example" }}
					cache={cache}
				/>,
			);
		});
		const initialImg = container.querySelector<HTMLImageElement>("img");
		expect(initialImg?.getAttribute("src")).toBe("/api/images/example");
		expect(container.querySelector<HTMLAnchorElement>("a")?.getAttribute("href")).toBe("/api/images/example");

		act(() => {
			initialImg!.dispatchEvent(new Event("error"));
			window.dispatchEvent(new Event("online"));
		});
		expect(container.querySelector("[data-artifact-image-error]")?.textContent).toContain("图片加载失败");
		expect(container.querySelector("img")).toBeNull();
		const origLink = container.querySelector<HTMLAnchorElement>("a");
		expect(origLink?.getAttribute("href")).toBe("/api/images/example");
		expect(origLink?.textContent).toContain("原图");
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-artifact-image-retry]");
		expect(retryBtn?.textContent).toContain("重试");

		act(() => {
			retryBtn!.click();
		});
		const reloadedImg = container.querySelector<HTMLImageElement>("img");
		expect(reloadedImg).not.toBeNull();
		expect(reloadedImg?.getAttribute("src")).toBe("/api/images/example?_retry=1");
		expect(container.querySelector("[data-artifact-image-error]")).toBeNull();

		// 2. Deliverable image where HEAD probe succeeds (200) but actual <img> load fails -> also supports in-place retry
		const fetchImpl = vi.fn(async () => new Response("", { status: 200 })) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "img-2", kind: "image", label: "chart.png", path: "shots/chart.png" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		const probedImg = container.querySelector<HTMLImageElement>("img");
		expect(probedImg?.getAttribute("src")).toBe("/api/deliverables/shots%2Fchart.png/1/raw");
		act(() => {
			probedImg!.dispatchEvent(new Event("error"));
		});
		expect(container.querySelector("[data-artifact-image-retry]")).not.toBeNull();
		expect(container.querySelector<HTMLAnchorElement>("a")?.getAttribute("href")).toBe(
			"/api/deliverables/shots%2Fchart.png/1/raw");
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-artifact-image-retry]")!.click();
		});
		expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(
			"/api/deliverables/shots%2Fchart.png/1/raw?_retry=1");

		// 3. Unsafe URLs remain strictly blocked with zero links, images, or retry buttons
		for (const badUrl of ["javascript:alert(1)", "data:image/svg+xml,<svg onload=alert(1)>", "//evil.example/a.png"]) {
			act(() => {
				root.render(
					<ArtifactViewer
						tab={{ id: `bad-${badUrl}`, kind: "image", label: "bad.png", url: badUrl }}
						cache={cache}
					/>,
				);
			});
			expect(container.querySelector("[data-artifact-image-blocked]")).not.toBeNull();
			expect(container.querySelector("a")).toBeNull();
			expect(container.querySelector("img")).toBeNull();
			expect(container.querySelector("button")).toBeNull();
		}
	});
});

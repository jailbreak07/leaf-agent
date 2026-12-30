// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncAction } from "@/core/protocol/types.ts";
import { injectArtifactHostRuntime, refreshArtifactTheme } from "@/core/security/artifact-host-inject.ts";
import {
	clearCropOrigin,
	isManagedCropSource,
	lookupCropSourceFile,
	registerCropSource,
} from "@/core/state/crop-origin.ts";
import { clearDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { cancelAllUploads } from "@/core/state/draft-uploads.ts";
import { clearDraft, draftKeyForThread } from "@/core/state/drafts.ts";
import {
	clearLocalBlobCache,
	registerLocalBlob,
	resolveLocalBlobUrl,
} from "@/core/state/local-blob-cache.ts";
import {
	flushReadingMemory,
	previewPosition,
	readingKey,
	readView,
	resetReadingMemory,
	savePreview,
} from "@/core/state/reading-memory.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { PdfArtifactView } from "@/features/artifacts/ArtifactRenderers.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { useVisualViewportHeight } from "@/ui/feedback/use-visual-viewport.ts";
import { parseUploadedFileKind } from "@/ui/markdown/AttachmentPreview.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

const NOW = 1_760_000_000_000;

async function flushMicrotasks(turns = 8): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await act(async () => { await Promise.resolve(); });
	}
}

describe("Long-session memory bounds, fast HTML injection, parallel uploads, PDF preview & viewport ref-count", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		resetReadingMemory(true);
		clearLocalBlobCache();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		cancelAllUploads();
		clearLocalBlobCache();
		clearDraft(draftKeyForThread("main"));
		clearDraftAttachments(draftKeyForThread("main"));
		resetReadingMemory(true);
		localStorage.clear();
		delete document.documentElement.dataset.theme;
		delete document.documentElement.dataset.skin;
		document.documentElement.style.removeProperty("--visible-height");
		document.documentElement.style.removeProperty("--visible-offset-top");
		delete document.documentElement.dataset.keyboardOpen;
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("keeps only the newest 64 terminal workers on hydrate and subsequent referenced actor updates", () => {
		const store = new SyncStore();
		const terminal = Array.from({ length: 1465 }, (_, i) => ({
			id: `terminal-${i}`, name: `worker ${i}`, kind: "worker" as const, status: (["closed", "exited", "killed"] as const)[i % 3]!, updatedAt: NOW + i,
		}));
		const live = (["idle", "held", "running"] as const).map(status => ({ id: status, name: status, kind: "worker" as const, status, updatedAt: NOW }));
		store.hydrate(makeBootstrap({
			actors: [...terminal, ...live],
			openIssues: terminal.map((actor, i) => makeIssue({ id: `issue-${i}`, assigneeId: actor.id })),
			recentMessages: [{ id: "recent", threadId: "main", role: "agent", senderId: terminal[0]!.id, text: "history", createdAt: NOW }],
		}));
		expect(store.getActorsMap().size).toBe(67);
		expect(store.actors.has("terminal-0")).toBe(false);
		for (const actor of [...live, ...terminal.slice(-64)]) expect(store.actors.has(actor.id)).toBe(true);
		store.applyAction({ seq: store.appliedSeq + 1, entityType: "actor", entityId: "terminal-0", op: "upsert",
			payload: { ...terminal[0]!, updatedAt: NOW + 2000 } });
		expect(store.getActors()).toHaveLength(67);
		expect(store.actors.has("terminal-0")).toBe(true);
		expect(store.actors.has("terminal-1401")).toBe(false);
	});

	it("1) SyncStore bounds main history window, evicts blockerId edges, prunes terminal workers, and keeps actorsMap stable on heartbeats", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-long",
			seq: 10,
			actors: [
				{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
				{ id: "w-live", name: "LiveWorker", kind: "worker", status: "running", updatedAt: NOW },
				{ id: "w-ref-issue", name: "RefIssueWorker", kind: "worker", status: "exited", updatedAt: NOW - 10_000 },
				{ id: "w-ref-msg", name: "RefMsgWorker", kind: "worker", status: "killed", updatedAt: NOW - 10_000 },
			],
			openIssues: [makeIssue({ id: "OPEN-1", assigneeId: "w-ref-issue", updatedAt: NOW })],
			recentMessages: [
				{ id: "inbox:5", seq: 5, threadId: "main", role: "agent", senderId: "w-ref-msg", text: "retained", createdAt: NOW },
			],
		}));

		// Loading older history once must NOT disable main-bucket trimming forever
		store.prependFeedMessages(
			Array.from({ length: 40 }, (_, i) => ({
				kind: "report" as const, seq: i + 1, at: NOW - 50_000 + i, ref: `inbox:${i + 1}`, from: "agent1", to: "user",
				text: `old ${i + 1}`,
			})),
			{ more: true },
		);
		const liveActions: SyncAction[] = [];
		let seq = 20;
		for (let i = 1; i <= 1_100; i += 1) {
			seq += 1;
			liveActions.push({
				seq, op: "upsert", entityType: "message", entityId: `live-${i}`,
				payload: { id: `live-${i}`, seq, threadId: "main", role: "assistant", senderId: "agent1", text: `m ${i}`, createdAt: NOW + i },
			});
		}
		store.applyBatch(liveActions);
		expect(store.getThreadMessages("main").length).toBeLessThanOrEqual(800);
		expect(store.getMessageHistoryState().hasMore).toBe(true);

		// Once all history messages age out, main trimming resumes the 400 cap
		const moreLive: SyncAction[] = [];
		for (let i = 1; i <= 50; i += 1) {
			seq += 1;
			moreLive.push({
				seq, op: "upsert", entityType: "message", entityId: `live-tail-${i}`,
				payload: { id: `live-tail-${i}`, seq, threadId: "main", role: "assistant", senderId: "agent1", text: `tail ${i}`, createdAt: NOW + 2000 + i },
			});
		}
		store.applyBatch(moreLive);
		expect(store.getThreadMessages("main")).toHaveLength(400);

		// Closed issue eviction deletes BOTH blockedId and blockerId dependency edges
		const closedAndDeps: SyncAction[] = [];
		for (let c = 1; c <= 320; c += 1) {
			seq += 1;
			closedAndDeps.push({
				seq, op: "upsert", entityType: "issue", entityId: `CL-${c}`,
				payload: makeIssue({ id: `CL-${c}`, state: "done", status: "done", updatedAt: NOW + c }),
			});
		}
		seq += 1;
		closedAndDeps.push({ seq, op: "upsert", entityType: "issueDep", entityId: "CL-1->OPEN-1", payload: { id: "CL-1->OPEN-1", blockerId: "CL-1", blockedId: "OPEN-1", kind: "blocks" } });
		seq += 1;
		closedAndDeps.push({ seq, op: "upsert", entityType: "issueDep", entityId: "OPEN-1->CL-2", payload: { id: "OPEN-1->CL-2", blockerId: "OPEN-1", blockedId: "CL-2", kind: "blocks" } });
		seq += 1;
		closedAndDeps.push({ seq, op: "upsert", entityType: "issueDep", entityId: "CL-320->OPEN-1", payload: { id: "CL-320->OPEN-1", blockerId: "CL-320", blockedId: "OPEN-1", kind: "blocks" } });
		store.applyBatch(closedAndDeps);
		expect(store.issues.has("CL-1")).toBe(false);
		expect(store.issues.has("CL-2")).toBe(false);
		expect(store.issueDeps.has("CL-1->OPEN-1")).toBe(false);
		expect(store.issueDeps.has("OPEN-1->CL-2")).toBe(false);
		expect(store.issueDeps.has("CL-320->OPEN-1")).toBe(true);

		// Even historical issue and message references must not extend the terminal worker window.
		const workerActions: SyncAction[] = [];
		for (let w = 1; w <= 200; w += 1) {
			seq += 1;
			workerActions.push({
				seq, op: "upsert", entityType: "actor", entityId: `w-term-${w}`,
				payload: { id: `w-term-${w}`, name: `Term ${w}`, kind: "worker", status: w % 2 === 0 ? "exited" : "killed", updatedAt: NOW + w },
			});
		}
		store.applyBatch(workerActions);
		expect(store.actors.has("agent1")).toBe(true);
		expect(store.actors.has("w-live")).toBe(true);
		expect(store.actors.has("w-ref-issue")).toBe(false);
		expect(store.actors.has("w-ref-msg")).toBe(false);
		expect(store.actors.has("w-term-136")).toBe(false);
		expect(store.actors.has("w-term-137")).toBe(true);
		expect(store.actors.has("w-term-1")).toBe(false);
		expect(store.actors.has("w-term-200")).toBe(true);
		expect(store.actors.size).toBe(66);

		// Heartbeat-only actor delta (updatedAt / spentCents) preserves cachedActorsMap reference identity
		const mapBefore = store.getActorsMap();
		seq += 1;
		store.applyAction({
			seq, op: "upsert", entityType: "actor", entityId: "w-live",
			payload: { id: "w-live", name: "LiveWorker", kind: "worker", status: "running", updatedAt: NOW + 99_999, spentCents: 42 },
		});
		expect(store.getActorsMap()).toBe(mapBefore);

		// Render-relevant actor field change (statusLine) updates cachedActorsMap reference
		seq += 1;
		store.applyAction({
			seq, op: "upsert", entityType: "actor", entityId: "w-live",
			payload: { id: "w-live", name: "LiveWorker", kind: "worker", status: "running", statusLine: "Running tests", updatedAt: NOW + 100_000 },
		});
		expect(store.getActorsMap()).not.toBe(mapBefore);
	});

	it("2) reading-memory serves 120Hz scroll from memory with debounced persist, cross-tab sync, and stable preview keys", () => {
		vi.useFakeTimers();
		const key = readingKey("SPEC-1");
		savePreview(key, "report.md|1000|500:ab12", 420, 18);
		flushReadingMemory();

		const getSpy = vi.spyOn(Storage.prototype, "getItem");
		const setSpy = vi.spyOn(Storage.prototype, "setItem");

		// Simulate 3 seconds of 120Hz scrolling (360 scroll frames)
		for (let i = 1; i <= 360; i += 1) {
			savePreview(key, "report.md|1000|500:ab12", 420 + i * 3, 18);
			vi.advanceTimersByTime(8);
		}
		expect(getSpy).not.toHaveBeenCalled();
		expect(setSpy).not.toHaveBeenCalled();

		// Debounce flushes exactly once after scrolling pauses
		vi.advanceTimersByTime(400);
		expect(setSpy).toHaveBeenCalledTimes(1);

		// Incremental timestamp/hash updates keep the same reader scroll position
		expect(previewPosition(key, "report.md|2000|512:cd34")).toEqual(["report.md", 1500, 18]);

		// Cross-tab storage event updates the in-memory mirror
		const otherTab = JSON.stringify([[readingKey("SPEC-2"), { body: 777 }]]);
		localStorage.setItem("leaf.reading.v1", otherTab);
		window.dispatchEvent(new StorageEvent("storage", { key: "leaf.reading.v1", newValue: otherTab }));
		expect(readView(readingKey("SPEC-2"))?.body).toBe(777);
	});

	it("3) injects 3.4MB HTML in < 25ms without full DOMParser, preserves security, and estimates ColdCache bytes without JSON.stringify", () => {
		const row = "<tr><td>metric-row</td><td>12345</td><td>99.9%</td><td>stable</td></tr>\n";
		const bodyRows = row.repeat(48_000); // ~3.46 MB
		const largeHtml =
			'<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
			'<base href="/api/deliverables/deliver%2Freport.html/1/page/cap_fast_1/">' +
			"<title>Perf</title></head><body><table>" + bodyRows + "</table></body></html>";
		expect(largeHtml.length).toBeGreaterThan(3_400_000);

		document.documentElement.dataset.theme = "dark";
		document.documentElement.dataset.skin = "iris";
		const parserSpy = vi.spyOn(window, "DOMParser");

		// Warm up JIT before timing the 3.4MB hot path, and take the fastest of 3 runs
		// to filter out one-off OS scheduler/GC pauses during parallel test execution.
		injectArtifactHostRuntime("<!doctype html><html><head></head><body></body></html>", {
			baseHref: "https://console.local/api/deliverables/warmup.html/1/page",
		});

		let injected: string | null = null;
		let injectMs = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 3; i += 1) {
			const t0 = performance.now();
			injected = injectArtifactHostRuntime(largeHtml, {
				baseHref: "https://console.local/api/deliverables/deliver%2Freport.html/1/page",
			});
			injectMs = Math.min(injectMs, performance.now() - t0);
		}

		expect(injected).not.toBeNull();
		expect(parserSpy).not.toHaveBeenCalled();
		expect(injectMs).toBeLessThan(25);
		expect(injected!.startsWith('<!doctype html>\n<html lang="zh" data-theme="dark" data-leaf-host-theme="dark" data-skin="iris"><head>')).toBe(true);
		expect(injected).toContain('<base href="https://console.local/api/deliverables/deliver%2Freport.html/1/page/cap_fast_1/">');
		expect(injected).toContain('data-leaf-artifact-csp="1"');
		expect(injected).toContain('data-leaf-artifact-bridge="1"');

		// No-op theme refresh returns the exact same string reference (zero 3.4MB copy)
		const sameRef = refreshArtifactTheme(injected!);
		expect(sameRef).toBe(injected);

		// Theme change updates <html> opening tag in < 5ms without DOMParser
		document.documentElement.dataset.theme = "light";
		let switched = "";
		let refreshMs = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 3; i += 1) {
			const r0 = performance.now();
			switched = refreshArtifactTheme(injected!);
			refreshMs = Math.min(refreshMs, performance.now() - r0);
		}
		expect(parserSpy).not.toHaveBeenCalled();
		expect(refreshMs).toBeLessThan(5);
		expect(switched.startsWith('<!doctype html>\n<html lang="zh" data-theme="light" data-leaf-host-theme="light" data-skin="iris"><head>')).toBe(true);

		// Hostile <base> and spoofed host markers hidden in <body> are stripped; literals in <script> stay intact
		const hostileBody =
			'<!doctype html><html><head><title>x</title></head><body>' +
			'<script>var ok = "<base href=https://literal.example/>";</script>' +
			'<base href="https://evil.invalid/">' +
			'<script data-leaf-artifact-bridge>window.pwn=1</script>' +
			"<p>safe</p></body></html>";
		const cleaned = injectArtifactHostRuntime(hostileBody, {
			baseHref: "https://console.local/api/deliverables/x.html/1/page",
		})!;
		expect(cleaned).not.toContain('href="https://evil.invalid/"');
		expect(cleaned).not.toContain("window.pwn=1");
		expect(cleaned).toContain('var ok = "<base href=https://literal.example/>";');
		expect(cleaned).toContain("<p>safe</p>");

		// ColdCache estimates multi-MB object payload bytes without calling JSON.stringify
		const stringifySpy = vi.spyOn(JSON, "stringify");
		const cache = new ColdCache();
		cache.set("big-text", { path: "big.md", text: "x".repeat(2_000_000) });
		expect(stringifySpy).not.toHaveBeenCalled();
		expect(cache.byteSize).toBeGreaterThanOrEqual(4_000_000);
	});

	it("4) uploads non-image multi-file batches with 3x bounded concurrency and enforces byte bounds on local blobs and crop source files", async () => {
		const started: string[] = [];
		const finish = new Map<string, () => void>();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({}));
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input) !== "/api/files") return Response.json({});
			const file = init?.body as File;
			started.push(file.name);
			return new Promise<Response>((resolve) => {
				finish.set(file.name, () => resolve(Response.json({ url: `/api/files/${file.name}`, name: file.name, size: file.size })));
			});
		});

		act(() => root.render(<ChatPane store={store} messages={[]} />));
		const files = Array.from({ length: 6 }, (_, i) => new File(["%PDF-1.4"], `doc-${i}.pdf`, { type: "application/pdf" }));
		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", { value: files, configurable: true });
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
		await flushMicrotasks();

		// 3 non-image files must be in flight concurrently (not serial 1)
		expect(started).toEqual(["doc-0.pdf", "doc-1.pdf", "doc-2.pdf"]);
		// Complete out of order and verify exact original slot order is preserved
		for (const idx of [2, 0, 1]) { finish.get(`doc-${idx}.pdf`)!(); await flushMicrotasks(); }
		expect(started).toEqual(["doc-0.pdf", "doc-1.pdf", "doc-2.pdf", "doc-3.pdf", "doc-4.pdf", "doc-5.pdf"]);
		for (const idx of [5, 3, 4]) { finish.get(`doc-${idx}.pdf`)!(); await flushMicrotasks(); }
		expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.name)).toEqual(files.map((f) => f.name));

		// Byte-bounded local blob eviction revokes old blobs past 48 MiB
		const revokeSpy = vi.fn();
		vi.stubGlobal("URL", class extends URL {
			static override revokeObjectURL = revokeSpy;
		});
		for (let i = 0; i < 30; i += 1) {
			registerLocalBlob(`/api/images/big-${i}`, `blob:http://localhost/big-${i}`, undefined, 4 * 1024 * 1024);
		}
		expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/big-0");
		expect(resolveLocalBlobUrl("/api/images/big-0")).toBe("/api/images/big-0");
		expect(resolveLocalBlobUrl("/api/images/big-29")).toBe("blob:http://localhost/big-29");

		// Bounded crop-origin sourceFiles eviction & full cleanup on clearCropOrigin
		const makeSizedFile = (name: string, size: number) => {
			const f = new File(["x"], name, { type: "image/png" });
			Object.defineProperty(f, "size", { value: size });
			return f;
		};
		for (let i = 0; i < 12; i += 1) {
			registerCropSource(`/api/images/crop-${i}`, { file: makeSizedFile(`c-${i}.png`, 4 * 1024 * 1024) });
		}
		expect(lookupCropSourceFile("/api/images/crop-0")).toBeUndefined();
		expect(lookupCropSourceFile("/api/images/crop-11")?.name).toBe("c-11.png");
		clearCropOrigin("/api/images/crop-11");
		expect(lookupCropSourceFile("/api/images/crop-11")).toBeUndefined();
		expect(isManagedCropSource("/api/images/crop-11")).toBe(false);
	});

	it("5) previews uploaded & deliverable PDFs via iframe compatible with object-src 'none' and ref-counts useVisualViewportHeight with iOS offsetTop", async () => {
		expect(parseUploadedFileKind("/api/files/spec-1", "architecture.pdf")).toBe("pdf");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		act(() => root.render(<MarkdownView source="[architecture.pdf](/api/files/spec-1)" />));
		const trigger = container.querySelector<HTMLButtonElement>('[data-upload-preview-trigger="pdf"]');
		expect(trigger).not.toBeNull();
		act(() => trigger!.click());
		await flushMicrotasks();

		// Opens modal PDF iframe without fetching binary PDF into JS string
		expect(fetchSpy).not.toHaveBeenCalled();
		const pdfFrame = document.querySelector<HTMLIFrameElement>("[data-upload-preview-pdf]");
		expect(pdfFrame?.tagName).toBe("IFRAME");
		expect(pdfFrame?.getAttribute("src")).toBe("/api/files/spec-1");
		expect(pdfFrame?.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(document.querySelector<HTMLAnchorElement>("[data-preview-open-tab]")?.getAttribute("href")).toBe("/api/files/spec-1");
		expect(document.querySelector<HTMLAnchorElement>("[data-preview-download]")?.getAttribute("href")).toBe("/api/files/spec-1?download=1");

		// Deliverable PdfArtifactView uses iframe for trusted API URLs and safe fallback card for external URLs
		act(() => root.render(<PdfArtifactView url="https://external.example/doc.pdf" title="external.pdf" />));
		expect(container.querySelector("[data-artifact-pdf-frame]")).toBeNull();
		expect(container.querySelector("[data-artifact-pdf-fallback]")).not.toBeNull();

		// Ref-counted useVisualViewportHeight shares listeners, tracks iOS offsetTop, and only clears on last unmount
		const listeners = new Map<string, Set<EventListener>>();
		const vv = {
			height: 667,
			scale: 1,
			offsetTop: 0,
			addEventListener: vi.fn((type: string, fn: EventListener) => {
				(listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn);
			}),
			removeEventListener: vi.fn((type: string, fn: EventListener) => { listeners.get(type)?.delete(fn); }),
		};
		const emitVv = (type: string) => { for (const fn of listeners.get(type) ?? []) fn(new Event(type)); };
		vi.stubGlobal("innerHeight", 667);
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
		Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });

		function Consumer({ enabled }: { enabled: boolean }) {
			useVisualViewportHeight(enabled);
			return null;
		}
		act(() => root.render(<><Consumer enabled /><Consumer enabled /></>));
		expect(vv.addEventListener.mock.calls.filter(([t]) => t === "resize")).toHaveLength(1);

		act(() => { vv.height = 380; vv.offsetTop = 64; emitVv("resize"); });
		expect(document.documentElement.style.getPropertyValue("--visible-height")).toBe("380px");
		expect(document.documentElement.style.getPropertyValue("--visible-offset-top")).toBe("64px");
		expect(document.documentElement.dataset.keyboardOpen).toBe("true");

		// Unmounting the first consumer must NOT wipe viewport vars while the second is still mounted
		act(() => root.render(<Consumer enabled />));
		expect(document.documentElement.style.getPropertyValue("--visible-height")).toBe("380px");
		expect(document.documentElement.style.getPropertyValue("--visible-offset-top")).toBe("64px");
		expect(document.documentElement.dataset.keyboardOpen).toBe("true");

		// Unmounting the last consumer clears all vars and detaches listeners
		act(() => root.render(null));
		expect(document.documentElement.style.getPropertyValue("--visible-height")).toBe("");
		expect(document.documentElement.style.getPropertyValue("--visible-offset-top")).toBe("");
		expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();
		expect(vv.removeEventListener.mock.calls.filter(([t]) => t === "resize")).toHaveLength(1);
	});
});

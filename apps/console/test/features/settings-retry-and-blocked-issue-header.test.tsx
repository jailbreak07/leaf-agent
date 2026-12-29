// @vitest-environment jsdom
import type { WireIssueSummary } from "@/core/protocol/types.ts";
import { resolveLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes as makeJsonResponse, makeStore as makeStoreBase } from "../helpers/fixtures.ts";
import { flushMicrotasks } from "../helpers/dom.ts";

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeStore(): SyncStore {
	const now = Date.UTC(2026, 11, 14, 15, 0, 0);
	return makeStoreBase({
		epoch: "ep-i3681-ui",
		seq: 1,
		serverTime: now,
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
	});
}

describe("SettingsPage retry & save race, narrow blocked IssueHeaderBar, ChatPane ABA upload race", () => {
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
		localStorage.clear();
		vi.restoreAllMocks();
	});

	it(
		"NB5: SettingsPage offers Retry recovery after transient GET /api/settings failure and guards " +
			"savingModelConfig in finally",
		async () => {
		let getAttempts = 0;
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (new URL(url, window.location.href).pathname === "/api/settings" && (init?.method ?? "GET") === "GET") {
				getAttempts += 1;
				if (getAttempts === 1) {
					return Promise.resolve(makeJsonResponse({ error: "transient 503" }, 503));
				}
				return Promise.resolve(
					makeJsonResponse({
						models: ["model-recovered"],
						settings: { "model.root": "model-recovered", reasoningEffort: "high", compactAtTokens: 150000 },
					}),
				);
			}
			return Promise.resolve(makeJsonResponse({ ok: true, windows: {} }));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();

		// Initial GET failed -> form stays locked, error banner shows Retry button
		expect(getAttempts).toBe(1);
		expect(container.querySelector("[data-settings-error]")?.textContent).toContain("服务暂时无响应，请稍后重试");
		expect(container.querySelector<HTMLButtonElement>("[data-settings-save]")?.disabled).toBe(true);
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-settings-retry]");
		expect(retryBtn).not.toBeNull();

		// Click Retry -> re-fetches GET /api/settings -> recovers and unlocks form
		act(() => {
			retryBtn!.click();
		});
		await flushMicrotasks();

		expect(getAttempts).toBe(2);
		expect(container.querySelector("[data-settings-error]")).toBeNull();
		expect(container.querySelector("[data-settings-retry]")).toBeNull();
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.value).toBe("150000");
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.disabled).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("[data-settings-save]")?.disabled).toBe(true);

		// Now verify finally race guard: slow PUT #1 superseded by a new GET/reload must not clobber active save/load state
		const slowPut = deferred<Response>();
		const secondGet = deferred<Response>();
		const raceFetch1 = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (new URL(url, window.location.href).pathname === "/api/settings" && init?.method === "PUT") {
				return slowPut.promise;
			}
			if (new URL(url, window.location.href).pathname === "/api/settings") {
				return Promise.resolve(
					makeJsonResponse({
						models: ["gpt-5.4"],
						settings: { "model.root": "gpt-5.4", reasoningEffort: "medium", compactAtTokens: 100000 },
					}),
				);
			}
			return Promise.resolve(makeJsonResponse({ ok: true, windows: {} }));
		}) as unknown as typeof fetch;

		const raceFetch2 = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (new URL(url, window.location.href).pathname === "/api/settings" && (init?.method ?? "GET") === "GET") {
				return secondGet.promise;
			}
			return Promise.resolve(makeJsonResponse({ ok: true, windows: {} }));
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={raceFetch1} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();

		// Dirty form then start PUT #1 (in-flight)
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-thinking-option="high"]')?.click();
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-save]")?.click();
		});
		expect(container.querySelector<HTMLButtonElement>("[data-settings-save]")?.textContent).toContain("保存中");

		// Supersede with a new fetchImpl reload (increments modelConfigRequestIdRef)
		act(() => {
			root.render(<SettingsPage fetchImpl={raceFetch2} spendCache={new ColdCache()} />);
		});

		// Resolve stale PUT #1 while GET #2 is still loading -> must NOT write stale saved banner or unlock form
		slowPut.resolve(
			makeJsonResponse({
				models: ["m-stale"],
				settings: { "model.root": "m-stale", compactAtTokens: 50000 },
			}),
		);
		await flushMicrotasks();
		expect(container.querySelector("[data-settings-saved]")).toBeNull();
		expect(container.querySelector<HTMLButtonElement>("[data-settings-save]")?.disabled).toBe(true);

		// Finish GET #2 -> fresh settings load cleanly and form unlocks
		secondGet.resolve(
			makeJsonResponse({
				models: ["m2"],
				settings: { "model.root": "m2", reasoningEffort: "low", compactAtTokens: 180000 },
			}),
		);
		await flushMicrotasks();
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.value).toBe("180000");
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')?.disabled).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("[data-settings-save]")?.disabled).toBe(true);
	});

	it("preserves a visible compact blocked status pill at <= 499px in IssueHeaderBar without duplicating Badge",
		() => {
		const onSelectIssue = vi.fn();
		const issue: WireIssueSummary = {
			id: "I3681",
			title: "窄四栏阻塞态指示回归",
			status: "todo",
			state: "open",
			priority: 1,
			updatedAt: Date.now(),
			hasArtifacts: true,
			artifactCount: 2,
			sources: [],
		};

		// 1. Waiting-blocked issue (column === "blocked" with active blockers)
		act(() => {
			root.render(
				<IssueHeaderBar
					issueId="I3681"
					isModal={false}
					backLabel="工单列表"
					stateMeta={{ column: "blocked", label: "等 #I3650", tone: "neutral", blockers: ["I3650"] }}
					effectiveIssue={issue}
					onSelectIssue={onSelectIssue}
				/>,
			);
		});

		const blockerPill = container.querySelector<HTMLButtonElement>("[data-issue-blocker-pill]");
		expect(blockerPill).not.toBeNull();
		expect(blockerPill?.textContent).toBe("等 #I3650");
		expect(blockerPill?.className).toContain("shrink-0");
		expect(blockerPill?.className).toContain("truncate");

		act(() => {
			blockerPill!.click();
		});
		expect(onSelectIssue).toHaveBeenCalledWith("I3650");

		// 2. Non-waiting-blocked issue (e.g. review) that ALSO has a blocker: blocker pill stays visible & clickable
		act(() => {
			root.render(
				<IssueHeaderBar
					issueId="I3681"
					isModal={false}
					backLabel="工单列表"
					stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: ["I3650"] }}
					effectiveIssue={issue}
					onSelectIssue={onSelectIssue}
				/>,
			);
		});

		const secondaryBlockerPill = container.querySelector<HTMLButtonElement>("[data-issue-blocker-pill]");
		expect(secondaryBlockerPill?.textContent).toBe("等 #I3650");
	});

	it("guards ChatPane attachment upload against A -> B -> A quick-switch ABA race (both resolve and reject)",
		async () => {
		const store = makeStore();
		const lane = new LiveLaneStore();

		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		let urlCounter = 0;
		const createUrlSpy = vi.fn(() => `blob:roundtrip-${++urlCounter}`);
		const revokeUrlSpy = vi.fn();
		Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createUrlSpy });
		Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeUrlSpy });

		try {
			const uploadResolveDeferred = deferred<Response>();
			const uploadSecondDeferred = deferred<Response>();
			const uploadRejectDeferred = deferred<Response>();
			let uploadAttempt = 0;

			vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
				const url = String(input);
				if (url === "/api/images") {
					uploadAttempt += 1;
					if (uploadAttempt === 1) return uploadResolveDeferred.promise;
					if (uploadAttempt === 2) return uploadSecondDeferred.promise;
					return uploadRejectDeferred.promise;
				}
				return Promise.resolve(makeJsonResponse({ ok: true }));
			});

			// Mount on A (I100)
			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} issueId="I100" undoWindowMs={0} />);
			});

			const triggerUpload = (files: File[]) => {
				const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
				Object.defineProperty(fileInput, "files", { configurable: true, value: files });
				act(() => {
					fileInput.dispatchEvent(new Event("change", { bubbles: true }));
				});
			};

			// Case 1: Start uploading [a1.png, a2.png] on A, quickly switch A -> B -> A before a1 resolves
			triggerUpload([
				new File(["img1"], "a1.png", { type: "image/png" }),
				new File(["img2"], "a2.png", { type: "image/png" }),
			]);
			expect(uploadAttempt).toBe(2);
			expect(createUrlSpy).toHaveBeenCalledTimes(2);

			// Switch A -> B
			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} issueId="I200" undoWindowMs={0} />);
			});
			// Switch B -> A (same draftKey as origin!)
			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} issueId="I100" undoWindowMs={0} />);
			});

			// Now a1 resolves -> stale blob revoked & not registered in local cache,
			// Both uploads stay with the origin draft through the round trip.
			uploadResolveDeferred.resolve(makeJsonResponse({ url: "/api/images/aba-stale-1", name: "a1.png" }));
			await flushMicrotasks();

			expect(revokeUrlSpy).toHaveBeenCalledWith("blob:roundtrip-1");
			expect(resolveLocalBlobUrl("/api/images/aba-stale-1")).toBe("/api/images/aba-stale-1");
			expect(uploadAttempt).toBe(2);
			expect(container.textContent).toContain("a1.png");
			expect(container.textContent).toContain("a2.png");

			uploadSecondDeferred.resolve(makeJsonResponse({ url: "/api/images/aba-stale-2", name: "a2.png" }));
			await flushMicrotasks();

			// Case 2: Start uploading on A, switch A -> B -> A, then reject -> blob revoked and failure stays retryable
			// on A without leaking to B
			triggerUpload([new File(["img3"], "a3.png", { type: "image/png" })]);
			expect(uploadAttempt).toBe(3);

			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} issueId="I200" undoWindowMs={0} />);
			});
			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} issueId="I100" undoWindowMs={0} />);
			});

			uploadRejectDeferred.reject(new Error("ABA stale upload failure"));
			await flushMicrotasks();

			expect(revokeUrlSpy).toHaveBeenCalledWith("blob:roundtrip-3");
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("a3.png");
			expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();
			act(() => {
				root.render(<ChatPane store={store} liveLane={lane} issueId="I200" undoWindowMs={0} />);
			});
			expect(container.querySelector("[data-composer-error]")).toBeNull();
		} finally {
			Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: origCreateObjectURL });
			Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: origRevokeObjectURL });
		}
	});
});

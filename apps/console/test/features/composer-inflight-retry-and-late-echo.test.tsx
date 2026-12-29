// @vitest-environment jsdom
import { flushUntil } from "../helpers/dom.ts";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import { clearDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { cancelAllUploads } from "@/core/state/draft-uploads.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread, readDraft, readDraftState } from "@/core/state/drafts.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function makeJsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(turns = 6): Promise<void> {
	for (let i = 0; i < turns; i++) {
		await act(async () => { await Promise.resolve(); });
	}
}

describe("Console composer retry, multi-inflight restore, late echo, remount uploads & choice ownership", () => {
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
		cancelAllUploads();
		cancelAllUploads();
		clearDraft(draftKeyForIssue("I100"));
		clearDraft(draftKeyForThread("main"));
		clearDraftAttachments(draftKeyForIssue("I100"));
		clearDraftAttachments(draftKeyForThread("main"));
		localStorage.clear();
		vi.restoreAllMocks();
	});

	it.each(["main", "issue"])("keeps the tab's workspace and mutation ID when Send is clicked again in %s", async (target) => {
		const store = new SyncStore(), issue = target === "issue" ? makeIssue() : null;
		store.hydrate(makeBootstrap({ dbEpoch: "workspace", openIssues: issue ? [issue] : [] }));
		const path = issue ? `/api/issues/${issue.id}/say` : "/api/say";
		const ids: string[] = [], epochs: Array<string | null> = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (String(input) !== path) return makeJsonResponse({ ok: true, replies: [] });
			ids.push(JSON.parse(String(init?.body)).clientMutationId);
			epochs.push(new Headers(init?.headers).get("x-leaf-db-epoch"));
			switch (ids.length) {
				case 1: return makeJsonResponse({ code: "UNAUTHORIZED", error: "Missing credentials" }, 401);
				case 2: return makeJsonResponse({ code: "CSRF_ORIGIN_DENIED", error: "Cross-scheme Origin request is not allowed" }, 403);
				case 3: case 4: case 5: case 6: return new Response("Bad Gateway", { status: 502 });
				case 7: case 8: case 9: case 10: throw new TypeError("Failed to fetch");
				case 11: return makeJsonResponse({ code: "DB_EPOCH_MISMATCH", error: "Workspace changed" }, 409);
				default: return makeJsonResponse({ ok: true, inboxSeq: 15 });
			}
		};
		act(() => root.render(<ChatPane store={store} selectedIssue={issue} issueId={issue?.id ?? null} messages={[]} undoWindowMs={0} fetchImpl={fetchImpl} />));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "保留这条消息"));
		const send = async () => { act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click()); await flush(); };
		localStorage.setItem("leaf.workspace.dbEpoch", "other-tab");
		for (const [index, message] of ["登录状态已失效，请刷新页面重新登录后重试", "请求被网关安全策略拦截（403），请检查反向代理配置或刷新页面重试",
			"本地 Leaf 服务暂时不可用", "无法连接到本地 Leaf 服务", "页面状态已更新，请刷新页面后重试"].entries()) {
			await send();
			if (index === 2 || index === 3) {
				for (let i = 0; i < 3; i++) await act(async () => { window.dispatchEvent(new Event("online")); });
			}
			expect(textarea.value).toBe("保留这条消息");
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain(message);
			localStorage.removeItem("leaf.workspace.dbEpoch");
		}
		expect(ids).toHaveLength(11);
		await send();
		expect(ids).toHaveLength(12);
		expect(ids[0]).toBeTruthy();
		expect(new Set(ids).size).toBe(1);
		expect(new Set(epochs)).toEqual(new Set(["workspace"]));
		expect(textarea.value).toBe("");
	});

	it.each([null, "I100"])(
		"P1 #1: retry next to upload failure retries the failed file upload and never resends the old failed message (%s)",
			async (issueId) => {
		const store = new SyncStore();
		const issue = issueId ? makeIssue({ id: issueId, title: "工单测试" }) : null;
		store.hydrate(makeBootstrap({ openIssues: issue ? [issue] : [] }));

		const sayCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fileCalls: Array<{ name: string }> = [];
		let fileAttempt = 0;

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/say" || url === `/api/issues/${issueId}/say`) {
				sayCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
				return makeJsonResponse({ error: "server_error" }, 500);
			}
			if (url === "/api/files") {
				fileAttempt += 1;
				const headers = init?.headers as Record<string, string> | undefined;
				const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
				fileCalls.push({ name });
				if (fileAttempt === 1) return makeJsonResponse({ error: "upload_failed" }, 500);
				return makeJsonResponse({ id: "f-list", url: "/api/files/f-list", name: name || "清单.csv" }, 200);
			}
			return makeJsonResponse({ ok: true, replies: [] });
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId={issueId}
			messages={[]} undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "按原计划上线"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		expect(sayCalls).toHaveLength(1);
		expect(container.querySelector("[data-composer-error]")).not.toBeNull();
		expect(textarea.value).toBe("按原计划上线");

		// User edits the restored draft and uploads 清单.csv which returns HTTP 500
		act(() => setTextareaValue(textarea, "暂停，先核对清单"));
		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", {
			value: [new File(["a,b\n1,2"], "清单.csv", { type: "text/csv" })],
			configurable: true,
		});
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
		await flushUntil(() => !!container.querySelector("[data-failed-upload]"));

		expect(fileCalls).toHaveLength(1);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("附件上传失败（网络或服务异常），请点击重试");
		const retryBtn = container.querySelector<HTMLButtonElement>("[data-chat-error-retry]");
		expect(retryBtn).not.toBeNull();

		// Click retry next to upload error: MUST retry /api/files and NEVER call /api/say again
		act(() => retryBtn!.click());
		await flush();

		expect(fileCalls).toHaveLength(2);
		expect(fileCalls[1]?.name).toBe("清单.csv");
		expect(sayCalls).toHaveLength(1);
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(textarea.value).toBe("暂停，先核对清单");
		expect(container.textContent).toContain("清单.csv");
		expect(readDraftAttachments(issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main"))
			.map((a) => a.name)).toEqual(["清单.csv"]);
	});

	it(
		"P1 #2a: stopping two in-flight opposite single-choice sends preserves only the newer decision " +
			"with intact choice ownership",
		async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I100", title: "发布审批" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		const key = draftKeyForIssue("I100");

		const saySignals: AbortSignal[] = [];
		const sayBodies: Array<{ text: string; clientMutationId: string }> = [];
		let interruptBody: Record<string, unknown> | null = null;

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/issues/I100/say") {
				sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; clientMutationId: string });
				saySignals.push(init!.signal!);
				return new Promise<Response>(() => {});
			}
			if (url.endsWith("/interrupt")) {
				interruptBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				return makeJsonResponse({ ok: true, data: { interrupted: true } });
			}
			return makeJsonResponse({ ok: true, replies: [] });
		});

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId="I100"
			liveActorId="agent1" messages={[]} undoWindowMs={0}
				fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

		const pick = (itemId: "yes" | "no") => {
			let res!: ReturnType<typeof injectArtifactDraft>;
			act(() => {
				res = injectArtifactDraft({
					sourceId: "deliverables/I100/plan.html", frameId: "f1", draftId: itemId, createdAt: Date.now(),
					mode: "toggle", group: "release", itemId, text: itemId === "yes" ? "同意今天上线" : "暂缓上线",
				}, key);
			});
			return res;
		};

		pick("yes");
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		pick("no");
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();

		// second send stays queued locally behind the active first POST.
		expect(sayBodies.map((b) => b.text)).toEqual(["同意今天上线"]);
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
		await flush();

		expect(saySignals.every((s) => s.aborted)).toBe(true);
		expect((interruptBody as { clientMutationIds?: string[] } | null)?.clientMutationIds).toEqual(
			sayBodies.map((b) => b.clientMutationId));
		expect(container.querySelector("textarea")!.value).toBe("暂缓上线");
		expect(readDraft(key)).toBe("暂缓上线");
		expect(readDraftState(key).choices.map((c) => c.itemId)).toEqual(["no"]);
		expect(pick("yes").status).toBe("replaced");
		expect(container.querySelector("textarea")!.value).toBe("同意今天上线");
	});

	it(
		"P1 #2b: head 500 failure with queued follow-up preserves original send order for plain text " +
			"and newer choice for same-group decisions",
		async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I100", title: "顺序测试" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		const key = draftKeyForIssue("I100");

		const pending: Array<ReturnType<typeof deferred<Response>>> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL) => {
			if (String(input) === "/api/issues/I100/say") {
				const d = deferred<Response>();
				pending.push(d);
				return d.promise;
			}
			return Promise.resolve(makeJsonResponse({ ok: true, replies: [] }));
		});

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId="I100" messages={[]}
			undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "按原计划上线"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		act(() => setTextareaValue(textarea, "暂停上线，等我确认"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(pending).toHaveLength(1);

		pending[0]!.resolve(makeJsonResponse({ error: "fail1" }, 500));
		await flush();
		expect(pending).toHaveLength(1);
		expect(textarea.value).toBe("按原计划上线\n暂停上线，等我确认");

		// Now verify same-group choice precedence when head fails while newer decision is queued
		act(() => setTextareaValue(textarea, ""));
		pending.length = 0;
		const pick = (itemId: "yes" | "no") => act(() => {
			injectArtifactDraft({
				sourceId: "deliverables/I100/plan.html", frameId: "f1", draftId: itemId, createdAt: Date.now(),
				mode: "toggle", group: "release", itemId, text: itemId === "yes" ? "同意今天上线" : "暂缓上线",
			}, key);
		});
		pick("yes");
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		pick("no");
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(pending).toHaveLength(1);

		pending[0]!.resolve(makeJsonResponse({ error: "fail1" }, 500));
		await flush();
		expect(pending).toHaveLength(1);
		expect(textarea.value).toBe("暂缓上线");
		expect(readDraftState(key).choices.map((c) => c.itemId)).toEqual(["no"]);
		// Must not offer a stale single-message retry for the superseded "yes".
		expect(container.querySelector("[data-chat-error-retry]")).toBeNull();
	});

	it(
		"P1 #3: late authoritative echo after 504 clears the restored prefix and error so the next " +
			"send never resends the delivered instruction",
		async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I100", title: "验收工单" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		const sayCalls: Array<{ text: string; clientMutationId: string }> = [];
		const pending: Array<ReturnType<typeof deferred<Response>>> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/issues/I100/say") {
				sayCalls.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; clientMutationId: string });
				const d = deferred<Response>();
				pending.push(d);
				return d.promise;
			}
			return Promise.resolve(makeJsonResponse({ ok: true, replies: [] }));
		});

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId="I100" messages={[]}
			undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "再创建一张验收工单"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		// While first POST is in flight, user writes a follow-up question
		act(() => setTextareaValue(textarea, "另查本周费用"));

		// Exhaust the transient retry budget before the authoritative echo arrives.
		for (let i = 0; i < 4; i++) {
			if (i) await act(async () => { window.dispatchEvent(new Event("online")); });
			pending[i]!.resolve(makeJsonResponse({ error: "gateway_timeout" }, 504));
			await flush();
		}
		expect(new Set(sayCalls.map(c => c.clientMutationId)).size).toBe(1);

		expect(container.querySelector("[data-composer-error]")).not.toBeNull();
		expect(textarea.value).toBe("再创建一张验收工单\n另查本周费用");

		// Authoritative echo with matching clientMutationId arrives late via SyncStore
		const firstCmid = sayCalls[0]!.clientMutationId;
		act(() => {
			store.applyAction({
				seq: 11,
				ts: Date.now(),
				entityType: "message",
				entityId: "inbox:777",
				op: "upsert",
				clientMutationId: firstCmid,
				payload: {
					id: "inbox:777", threadId: "issue:I100", issueId: "I100",
					role: "user", senderName: "Owner", text: "再创建一张验收工单",
					createdAt: Date.now(), clientMutationId: firstCmid,
				},
			} as Parameters<SyncStore["applyAction"]>[0]);
		});
		await flush();

		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(container.querySelector("[data-chat-error-retry]")).toBeNull();
		expect(textarea.value).toBe("另查本周费用");

		// Sending the follow-up MUST send ONLY "另查本周费用"
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(sayCalls).toHaveLength(5);
		expect(sayCalls[4]!.text).toBe("另查本周费用");
		expect(sayCalls[4]!.clientMutationId).not.toBe(firstCmid);
	});

	it(
		"P1 #4: switching from issue multi-file upload to standalone main chat and back keeps " +
			"in-flight file visible, Send disabled, and never aborts the 2nd upload",
		async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I100", title: "报表对比" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		const uploads: Array<{ name: string; signal: AbortSignal; resolve: (res: Response) => void }> = [];
		const sayBodies: Array<{ text: string; files?: string[] }> = [];

		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/files") {
				const headers = init?.headers as Record<string, string> | undefined;
				const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
				const d = deferred<Response>();
				uploads.push({ name, signal: init!.signal!, resolve: d.resolve });
				return d.promise;
			}
			if (url === "/api/issues/I100/say") {
				sayBodies.push(JSON.parse(String(init?.body ?? "{}")) as { text: string; files?: string[] });
				return Promise.resolve(makeJsonResponse({ ok: true, seq: 1 }));
			}
			return Promise.resolve(makeJsonResponse({ ok: true, replies: [] }));
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);

		function Shell({ view }: { view: "issue" | "main" }) {
			return (
				<>
					<ToastHost />
					{view === "issue"
						? <ChatPane key="issue-pane" store={store} selectedIssue={issue} issueId="I100" messages={[]}
							undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} />
						: <ChatPane key="main-pane" store={store} issueId={null} messages={[]} undoWindowMs={0}
							fetchImpl={fetchMock as unknown as typeof fetch} />}
				</>
			);
		}

		act(() => root.render(<Shell view="issue" />));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "对比两个月的报表"));

		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", {
			value: [
				new File(["m1"], "1.csv", { type: "text/csv" }),
				new File(["m2"], "2.csv", { type: "text/csv" }),
			],
			configurable: true,
		});
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

		// 1.csv finishes, 2.csv starts uploading
		uploads[0]!.resolve(makeJsonResponse({ id: "f1", url: "/api/files/f1", name: "1.csv" }));
		await flush();
		expect(uploads.map((u) => u.name)).toEqual(["1.csv", "2.csv"]);
			expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		// Navigate to standalone main chat (unmounts issue ChatPane) and return to I100 while 2.csv is still in flight
		act(() => root.render(<Shell view="main" />));
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);

		act(() => root.render(<Shell view="issue" />));
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(2);
		expect(container.textContent).toContain("1.csv");
		expect(container.textContent).toContain("2.csv");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		expect(uploads[1]!.signal.aborted).toBe(false);

		// 2.csv finishes -> Send enables and sends BOTH files
		uploads[1]!.resolve(makeJsonResponse({ id: "f2", url: "/api/files/f2", name: "2.csv" }));
		await flush();
		expect(uploads[1]!.signal.aborted).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(sayBodies).toHaveLength(1);
		expect(sayBodies[0]!.files).toEqual(["/api/files/f1", "/api/files/f2"]);
		expect(sayBodies[0]!.text).toContain("[1.csv](/api/files/f1)");
		expect(sayBodies[0]!.text).toContain("[2.csv](/api/files/f2)");
	});

	it(
		"P1 #5: retrying an earlier failed plain message preserves HTML single-choice ownership " +
			"selected while it was in flight",
		async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I100", title: "单选归属" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		const key = draftKeyForIssue("I100");

		const sayBodies: string[] = [];
		const pending: Array<ReturnType<typeof deferred<Response>>> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/issues/I100/say") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: string };
				sayBodies.push(parsed.text);
				const d = deferred<Response>();
				pending.push(d);
				return d.promise;
			}
			return Promise.resolve(makeJsonResponse({ ok: true, replies: [] }));
		});

		act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId="I100" messages={[]}
			undoWindowMs={0} fetchImpl={fetchMock as unknown as typeof fetch} /><ToastHost /></>));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "先检查测试报告"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

		const pick = (itemId: "yes" | "no") => {
			let res!: ReturnType<typeof injectArtifactDraft>;
			act(() => {
				res = injectArtifactDraft({
					sourceId: "deliverables/I100/plan.html", frameId: "f1", draftId: itemId, createdAt: Date.now(),
					mode: "toggle", group: "release", itemId, text: itemId === "yes" ? "同意今天上线" : "暂缓上线",
				}, key);
			});
			return res;
		};

		// Pick "同意今天上线" while the first plain message is still in flight
		expect(pick("yes").status).toBe("appended");
		expect(textarea.value).toBe("同意今天上线");

		// First message fails -> prepends "先检查测试报告\n" and shifts choice offset to 8
		pending[0]!.resolve(makeJsonResponse({ error: "fail" }, 500));
		await flush();
		expect(textarea.value).toBe("先检查测试报告\n同意今天上线");

		// Retry first message -> removes "先检查测试报告\n" and MUST shift choice back to offset 0
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
		pending[1]!.resolve(makeJsonResponse({ ok: true, seq: 1 }));
		await flush();

		expect(textarea.value).toBe("同意今天上线");
		expect(readDraftState(key).choices).toHaveLength(1);
		expect(readDraftState(key).choices[0]?.start).toBe(0);

		// Switching choice in the same group MUST replace rather than append a second opposite answer
		const switched = pick("no");
		expect(switched.selected).toBe(true);
		expect(switched.status).toBe("replaced");
		expect(textarea.value).toBe("暂缓上线");

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		pending[2]!.resolve(makeJsonResponse({ ok: true, seq: 2 }));
		await flush();
		expect(sayBodies).toEqual(["先检查测试报告", "先检查测试报告", "暂缓上线"]);
	});
});

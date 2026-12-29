// @vitest-environment jsdom
import { ApiError } from "@/core/protocol/types.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { apiFetch, clearAuthRequiredHandler, composerRequestError, setAuthRequiredHandler, throwHttpError } from "@/data/api.ts";
import {
	fetchArtifactHtmlDoc,
	htmlProbeCacheKey,
	isNotFoundError,
	prefetchArtifactHtmlDoc,
} from "@/data/artifact-html-cache.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { checkDesktopUpdate, resetDesktopUpdateStoreForTests, useDesktopUpdateState } from "@/data/desktop-update.ts";
import { handleDesktopDownload } from "@/data/download.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { uploadComposerFile } from "@/data/upload-attachment.ts";
import { downloadWorkspace } from "@/data/workspace-backup.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { loadArtifactResult } from "@/features/artifacts/artifact-loader.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ProviderKeysSection } from "@/features/settings/ProviderKeysSection.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { UploadedFileLink } from "@/ui/markdown/AttachmentPreview.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushUntil } from "../helpers/dom.ts";
import { FakeEventSource, jsonRes, makeBootstrap, makeStore } from "../helpers/fixtures.ts";

describe("Console error boundaries & API contract alignment (F-01..F-04, F-09, F-10)", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		sessionStorage.clear();
		resetDesktopUpdateStoreForTests();
		clearAuthRequiredHandler();
		document.head.querySelectorAll('meta[name="leaf-api-base"]').forEach((el) => el.remove());
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		clearAuthRequiredHandler();
		resetDesktopUpdateStoreForTests();
		document.head.querySelectorAll('meta[name="leaf-api-base"]').forEach((el) => el.remove());
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("F-01: isNotFoundError returns false for non-404 ApiErrors (502 ENOENT / 500 ) and never pollutes coldCache",
		async () => {
		expect(isNotFoundError(new ApiError("connect ENOENT kernel.sock", { status: 502, code: "KERNEL_ERROR" })))
			.toBe(false);
		expect(isNotFoundError(new ApiError("Failed loading issue I4040", { status: 500,
			code: "INTERNAL_ERROR" }))).toBe(false);
		expect(isNotFoundError(new ApiError("Path not found in allowed roots", { status: 403,
			code: "FORBIDDEN" }))).toBe(false);
		expect(isNotFoundError(new ApiError("Rate limited on tool404", { status: 429, code: "RATE_LIMITED" }))).toBe(false);
		expect(isNotFoundError(new ApiError("Referenced file not retained", { status: 404,
			code: "FILE_NOT_FOUND" }))).toBe(true);

		const cache = new ColdCache();
		const res502 = await loadArtifactResult(
			{ id: "t1", label: "report.md", kind: "md", path: "deliverables/I4040/report.md" },
			{
				cache,
				needsDirectImageProbe: false,
				fetchImpl: async () => jsonRes({ code: "KERNEL_ERROR", error: "connect ENOENT kernel.sock" }, 502),
			},
		);
		expect(res502?.status).toBe("error");

		// Prefetch encountering a thrown 502 ApiError must NOT write "not_found" negative probe into coldCache
		const htmlUrl = "/api/deliverables/deliverables%2FI4040%2Findex.html/1/page";
		prefetchArtifactHtmlDoc(htmlUrl, {
			cache,
			version: 1,
			fetchImpl: async () => {
				throw new ApiError("connect ENOENT kernel.sock", { status: 502, code: "KERNEL_ERROR" });
			},
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(cache.peek(htmlProbeCacheKey(htmlUrl))).toBeUndefined();
	});

	it(
		"F-02a: triggers authRequiredHandler on 401 across all 4 bare fetch paths (while ignoring " +
			"external 401) and distinguishes HTTP copy failures from offline errors",
		async () => {
		const authCalls: Array<string | undefined> = [];
		setAuthRequiredHandler((reason) => authCalls.push(reason));
		const cache = new ColdCache();

		// 1. HTML deliverable fetch 401 -> triggers authRequiredHandler
		await fetchArtifactHtmlDoc("/api/deliverables/report.html/1/page", {
			cache,
			fetchImpl: async () => jsonRes({ code: "UNAUTHORIZED", error: "Sign in required" }, 401),
		});
		expect(authCalls).toEqual(["Sign in required"]);

		// External untrusted URL returning 401 must NEVER spoof a Leaf session logout
		await fetchArtifactHtmlDoc("https://external.example.org/private.html", {
			cache,
			fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
		});
		expect(authCalls).toHaveLength(1);

		// 2. Direct image HEAD probe 401 -> triggers authRequiredHandler
		const imgProbe = await loadArtifactResult(
			{ id: "img-1", label: "chart.png", kind: "image", path: "deliverables/I1/chart.png" },
			{
				cache,
				directImageUrl: "/api/deliverables/deliverables%2FI1%2Fchart.png/1/raw",
				needsDirectImageProbe: true,
				fetchImpl: async () => new Response(null, { status: 401 }),
			},
		);
		expect(imgProbe?.status).toBe("error");
		expect(authCalls).toHaveLength(2);

		// 3. AttachmentPreview UploadedFileLink 401 -> dispatches auth-required event via window without ui->data import
		vi.stubGlobal("fetch", vi.fn(async () => new Response("Unauthorized", { status: 401 })));
		await act(async () => {
			root.render(
				<UploadedFileLink href="/api/files/att-1" label="notes.txt" kind="text" onRefClick={() => {}}
					renderMarkdown={(s) => s} />,
			);
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-upload-preview-trigger]")?.click();
		});
		await flushUntil(() => container.querySelector("[data-upload-preview-error]") !== null);
		expect(authCalls).toHaveLength(3);

		// 4. ArtifactViewer HTML copy fallback: only 401 triggers reauthentication. Server responses are not network failures.
		let copyStatus: number | null = null;
		const viewerFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("/page")) {
				return new Response("<html><body><h1>Hello</h1></body></html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			}
			if (copyStatus === null) throw new TypeError("Failed to fetch");
			return new Response("fail", { status: copyStatus });
		};
		await act(async () => {
			root.render(
				<>
					<ToastHost />
					<ArtifactViewer
						tab={{ id: "h1", label: "demo.html", kind: "html", path: "deliverables/I1/demo.html" }}
						cache={new ColdCache()}
						fetchImpl={viewerFetch}
					/>
				</>,
			);
		});
		await flushUntil(() => container.querySelector("[data-artifact-copy]") !== null);
		const lastAlert = () => container.querySelector("[data-toast-host] [role=alert]:last-child");
		for (const [status, message] of [
			[401, "交付物加载失败，请稍后重试"],
			[404, "未找到该交付物文件"],
			[500, "交付物加载失败，请稍后重试"],
			[null, "获取原文失败（可能离线），请重试或下载原文件"],
		] as const) {
			copyStatus = status;
			const previous = lastAlert();
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click();
			});
			await flushUntil(() => lastAlert() !== previous);
			expect(lastAlert()?.textContent).toBe(message);
			expect(authCalls).toHaveLength(4);
		}
	});

	it(
		"F-02b: handleDesktopDownload intercepts decoupled leaf-api-base cross-origin downloads with " +
			"credentials:'include', triggers 401 reauth, and preserves HTTP error status",
		async () => {
		const meta = Object.assign(document.createElement("meta"), { name: "leaf-api-base",
			content: "http://127.0.0.1:3140" });
		document.head.appendChild(meta);

		const authCalls: number[] = [];
		setAuthRequiredHandler(() => authCalls.push(1));

		const invoke = vi.fn().mockResolvedValue(true);
		let status = 200;
		const fetchSpy = vi.fn(async () =>
			status === 200 ? new Response(new Uint8Array([1, 2, 3])) : new Response("denied", { status }),
		);
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
		vi.stubGlobal("fetch", fetchSpy);

		const clickCrossOrigin = (href: string) => {
			const link = Object.assign(document.createElement("a"), { href, download: "report.pdf" });
			const event = new MouseEvent("click", { cancelable: true });
			Object.defineProperty(event, "target", { value: link });
			return { event, done: handleDesktopDownload(event) };
		};

		const okClick = clickCrossOrigin("http://127.0.0.1:3140/api/files/f1?download=1");
		expect(okClick.event.defaultPrevented).toBe(true);
		await okClick.done;
		expect(fetchSpy).toHaveBeenCalledWith("http://127.0.0.1:3140/api/files/f1?download=1", { credentials: "include" });

		status = 401;
		await expect(clickCrossOrigin("http://127.0.0.1:3140/api/files/f1?download=1").done).rejects
			.toThrow("文件下载失败，请稍后重试");
		expect(authCalls).toHaveLength(1);

		status = 403;
		let caught: unknown;
		try {
			await clickCrossOrigin("http://127.0.0.1:3140/api/files/f1?download=1").done;
		} catch (err) {
			caught = err;
		}
		expect(errorMessage(caught, "下载失败，请检查网络和保存位置")).toBe("文件下载失败，请稍后重试");
	});

	it(
		"F-03: downloadWorkspace never silently downloads a 404 or HTML fallback response as " +
			"leaf-workspace.json when showSaveFilePicker is absent",
		async () => {
		vi.stubGlobal("showSaveFilePicker", undefined);
		const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
		const authCalls: number[] = [];
		setAuthRequiredHandler(() => authCalls.push(1));

		// 1. HEAD 404 -> falls through to GET open(), throws 404 ApiError, never clicks anchor
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonRes({ code: "NOT_FOUND", error: "Not found" }, 404)),
		);
		await expect(downloadWorkspace()).rejects.toThrow();
		expect(clickSpy).not.toHaveBeenCalled();

		// 2. HEAD 401 -> triggers authRequiredHandler and throws 401 ApiError without clicking anchor
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonRes({ code: "UNAUTHORIZED", error: "Sign in required" }, 401)),
		);
		await expect(downloadWorkspace()).rejects.toThrow();
		expect(authCalls.length).toBeGreaterThanOrEqual(1);
		expect(clickSpy).not.toHaveBeenCalled();

		// 3. Reverse proxy SPA fallback returning 200 text/html -> rejects with "无效的备份文件", never clicks anchor
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("<!doctype html><html></html>", { status: 200, headers: {
				"content-type": "text/html" } })),
		);
		await expect(downloadWorkspace()).rejects.toThrow("无效的备份文件");
		expect(clickSpy).not.toHaveBeenCalled();
	});

	it(
		"F-04: throwHttpError unpacks nested error/detail, SettingsPage surfaces provider-models " +
			"warning, and ProviderKeysSection surfaces 404 without auto-checking setAsRuntime",
		async () => {
		// 1. throwHttpError compatibility for nested { error: { code, message } } and { detail }
		expect(() =>
			throwHttpError(
				new Response(null, { status: 404 }),
				{ found: false, error: { code: "NOT_FOUND", message: "Record not found: input9" } },
				"Cold fetch failed (404)",
			),
		).toThrowError(expect.objectContaining({ status: 404, code: "NOT_FOUND", message: "Record not found: input9" }));

		expect(() =>
			throwHttpError(
				new Response(null, { status: 400 }),
				{ ok: false, detail: "鉴权失败，请为该地址填写 API Key" },
				"Request failed (400)",
			),
		).toThrowError(expect.objectContaining({ status: 400, message: "鉴权失败，请为该地址填写 API Key" }));

		expect(() =>
			throwHttpError(
				new Response(null, { status: 403 }),
				{ ok: false, code: "forbidden", reason: "仅允许工作区管理员操作" },
				"Request failed (403)",
			),
		).toThrowError(expect.objectContaining({ status: 403, code: "forbidden", message: "仅允许工作区管理员操作" }));

		// Lowercase Gateway 403 error codes ("forbidden", "permission_denied") must not be misclassified as proxy CSRF rejections.
		expect(
			composerRequestError(new ApiError("无权修改该工单", { status: 403, code: "forbidden" }), "发送失败"),
		).toBe("无权修改该工单");
		expect(
			composerRequestError(new ApiError("权限不足，无法执行此操作", { status: 403, code: "permission_denied" }), "发送失败"),
		).toBe("权限不足，无法执行此操作");

		// Any 401 response with reauth enabled notifies authRequiredHandler regardless of custom error code.
		const auth401Reasons: Array<string | undefined> = [];
		setAuthRequiredHandler((reason) => auth401Reasons.push(reason));
		await expect(
			apiFetch("/api/settings", {
				fetchImpl: async () => jsonRes({ code: "SESSION_EXPIRED", reason: "会话已过期，请重新登录" }, 401),
			}),
		).rejects.toThrow("会话已过期，请重新登录");
		expect(auth401Reasons).toEqual(["会话已过期，请重新登录"]);
		await expect(
			apiFetch("/api/settings", {
				reauth: false,
				fetchImpl: async () => jsonRes({ code: "SESSION_EXPIRED", reason: "ignored when reauth=false" }, 401),
			}),
		).rejects.toThrow("ignored when reauth=false");
		expect(auth401Reasons).toHaveLength(1);
		clearAuthRequiredHandler();

		// 2. ProviderKeysSection 404 -> shows error + retry button and keeps setAsRuntime unchecked
		await act(async () => {
			root.render(
				<ProviderKeysSection
					cardCls=""
					defaultExpanded
					fetchImpl={async () => jsonRes({ code: "NOT_FOUND", error: "Route missing" }, 404)}
				/>,
			);
		});
		await flushUntil(() => container.querySelector("[data-provider-key-error]") !== null);
		expect(container.querySelector("[data-provider-key-retry]")).not.toBeNull();
		const runtimeCheckbox = container.querySelector<HTMLInputElement>('[data-provider-key-input="setAsRuntime"]');
		expect(runtimeCheckbox?.checked).toBe(false);

		// 3. SettingsPage displays warning from POST /api/settings/provider-models
		const settingsFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/settings") && (!init?.method || init.method === "GET")) {
				return jsonRes({
					ok: true,
					settings: { rootRuntime: "api", projectRuntime: "api", activeProviderKind: "openai" },
					credentials: [{ provider: "openai", configured: true, source: "provider-keys.json", keyFingerprint: "****1234" }],
				});
			}
			if (url.endsWith("/api/settings/provider-models")) {
				return jsonRes({
					ok: true,
					models: [],
					statusCode: 401,
					warning: "模型服务鉴权失败（HTTP 401），请检查 API Key 是否正确或已过期",
				});
			}
			if (url.endsWith("/api/settings/provider-keys")) {
				return jsonRes({
					ok: true,
					providers: [{ provider: "openai", configured: true, source: "provider-keys.json", keyFingerprint: "****1234" }],
				});
			}
			return jsonRes({ ok: true });
		};
		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities={false} showDesktopUpdateCheck={false}
				fetchImpl={settingsFetch} />);
		});
		await flushUntil(() => container.querySelector('[data-setting-models-warning="model.root"]') !== null);
		expect(container.querySelector('[data-setting-models-warning="model.root"]')?.textContent)
			.toContain("模型服务鉴权失败（HTTP 401）");
	});

	it("F-09: uploadComposerFile preserves Gateway 408 timeout and 429 concurrency / Retry-After localized messages",
		async () => {
		const doc = new File(["hello"], "notes.txt", { type: "text/plain" });

		await expect(
			uploadComposerFile(doc, async () =>
				jsonRes({ code: "UPLOAD_TIMEOUT", error: "上传流读取超时，请检查网络连接后重试" }, 408),
			),
		).rejects.toThrow("上传流读取超时，请检查网络连接后重试");

		await expect(
			uploadComposerFile(doc, async () =>
				jsonRes(
					{ code: "UPLOAD_CONCURRENCY_LIMIT", error: "并发上传请求过多，请稍后重试" },
					{ status: 429, headers: { "retry-after": "3" } },
				),
			),
		).rejects.toThrow("并发上传请求过多，请 3 秒后重试");

		await expect(
			uploadComposerFile(doc, async () =>
				jsonRes(
					{ code: "RATE_LIMITED", error: "Upload rate limit exceeded; please try again later" },
					{ status: 429, headers: { "retry-after": "12" } },
				),
			),
		).rejects.toThrow("文件上传过于频繁，请 12 秒后重试");
	});

	it("F-10a: ChatPane history jump distinguishes 502/network failures from deleted messages", async () => {
		const store = makeStore();
		let feedMode: "502" | "missing" = "502";
		const closed: number[] = [];
		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/feed")) {
				return feedMode === "502"
					? jsonRes({ code: "KERNEL_ERROR", error: "Service unavailable" }, 502)
					: jsonRes({ feed: [] }, 200);
			}
			return jsonRes({ ok: true });
		};

		await act(async () => {
			root.render(
				<>
					<ToastHost />
					<ChatPane
						store={store}
						fetchImpl={fetchImpl}
						mainSearch={{ id: "inbox:99", seq: 99, close: () => closed.push(1) }}
					/>
				</>,
			);
		});
		await flushUntil(() => closed.length === 1);
		expect(container.textContent).toContain("加载历史消息失败");
		expect(container.textContent).not.toContain("可能已被删除");

		feedMode = "missing";
		await act(async () => {
			root.render(
				<>
					<ToastHost />
					<ChatPane
						store={store}
						fetchImpl={fetchImpl}
						mainSearch={{ id: "inbox:100", seq: 100, close: () => closed.push(2) }}
					/>
				</>,
			);
		});
		await flushUntil(() => closed.length === 2);
		expect(container.textContent).toContain("未能定位这条历史消息");
	});

	it(
		"F-10b: checkDesktopUpdate ignores AbortError without poisoning status as offline, and " +
			"classifies Gateway 4xx/5xx as error",
		async () => {
		function Probe() {
			const st = useDesktopUpdateState();
			return <div data-probe-status={st.status} data-probe-checking={String(st.checking)}>{st.message ?? ""}</div>;
		}
		await act(async () => root.render(<Probe />));
		expect(container.querySelector("[data-probe-status]")?.getAttribute("data-probe-status")).toBe("idle");

		// 1. Aborted check leaves status at "idle" (never "offline")
		const ctrl = new AbortController();
		await act(async () => {
			const abortedCheck = checkDesktopUpdate({
				signal: ctrl.signal,
				fetchImpl: (_input, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							const err = new Error("Aborted");
							err.name = "AbortError";
							reject(err);
						});
					}),
			});
			ctrl.abort();
			await abortedCheck;
		});
		expect(container.querySelector("[data-probe-status]")?.getAttribute("data-probe-status")).toBe("idle");
		expect(container.querySelector("[data-probe-checking]")?.getAttribute("data-probe-checking")).toBe("false");

		// 2. Gateway 502 ApiError -> classified as "error", not "offline"
		await act(async () => {
			await checkDesktopUpdate({
				force: true,
				fetchImpl: async () => jsonRes({ code: "BAD_GATEWAY", error: "Upstream manifest failed" }, 502),
			});
		});
		expect(container.querySelector("[data-probe-status]")?.getAttribute("data-probe-status")).toBe("error");
		expect(container.textContent).toContain("检查更新失败");
	});

	it(
		"F-10c: SyncEngine honors 429 ApiError.retryAfterMs on both /api/bootstrap and /api/sync " +
			"instead of hammering at baseBackoffMs",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		let bootCalls = 0;
		let syncCalls = 0;
		const sources: FakeEventSource[] = [];

		const engine = new SyncEngine({
			store,
			baseBackoffMs: 500,
			maxBackoffMs: 30_000,
			createChannel: () => null,
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootCalls += 1;
					if (bootCalls === 1) throw new ApiError("Rate limited", { status: 429, code: "RATE_LIMITED",
						retryAfterMs: 8_000 });
					return makeBootstrap({ seq: 10 }) as T;
				}
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					if (syncCalls === 1) throw new ApiError("Rate limited", { status: 429, code: "RATE_LIMITED",
						retryAfterMs: 12_000 });
					return { epoch: "ep-test", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
				}
				return { items: [] } as T;
			},
		});

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(bootCalls).toBe(1);

		// Must NOT retry at baseBackoffMs (500ms) or 7s; must wait full 8000ms Retry-After
		await vi.advanceTimersByTimeAsync(7_500);
		expect(bootCalls).toBe(1);
		await vi.advanceTimersByTimeAsync(600);
		expect(bootCalls).toBe(2);
		expect(sources).toHaveLength(1);
		sources[0]!.open();

		// Trigger SSE error -> waits baseBackoffMs (500ms) -> catchUpDelta (/api/sync) hits 429 with retryAfterMs=12_000
		sources[0]!.onerror?.();
		await vi.advanceTimersByTimeAsync(500);
		expect(syncCalls).toBe(1);

		await vi.advanceTimersByTimeAsync(11_500);
		expect(syncCalls).toBe(1);
		await vi.advanceTimersByTimeAsync(600);
		expect(syncCalls).toBe(2);

		engine.stop();
	});
});

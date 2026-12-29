// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMarkdownRefResolvers } from "@/app/ref-resolvers.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { registerMarkdownRefResolvers } from "@/ui/markdown/FootnoteRef.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "@/app/App.tsx";
import { ApiError } from "@/core/protocol/types.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { flushLazy } from "../helpers/dom.ts";
import { makeBootstrap } from "../helpers/fixtures.ts";

describe("Closed issue markdown reference resolution", () => {
	it("loads closed issue titles after refresh without adding them to open issues", async () => {
		const store = new SyncStore();
		const container = document.createElement("div");
		const root = createRoot(container);
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ issue: {
			id: "I1", title: "巡检测试", status: "done" } }));
		installMarkdownRefResolvers(new ColdCache(), store);
		try {
			await act(async () => root.render(<MarkdownView source="查看 [[I1]] 和 [[I1]]" />));
			expect(fetchMock).toHaveBeenCalledOnce();
			expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/issues/I1?replies=none");
			expect(container.textContent).toBe("查看 I1 和 I1");
			const links = container.querySelectorAll<HTMLAnchorElement>('a[data-ref="I1"]');
			expect([...links].map(link => link.title)).toEqual(["I1 · 巡检测试", "I1 · 巡检测试"]);
			expect(store.issues.size).toBe(0);
		} finally {
			act(() => root.unmount());
			registerMarkdownRefResolvers({ loadIssueTitle: null, resolveIssueTitle: null, loadRecordPreview: null });
			fetchMock.mockRestore();
		}
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("LoginGate passphrase handling and localized errors", () => {
	function setInputValue(el: HTMLInputElement, value: string) {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		setter?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	}

	describe("LoginGate passphrase trim, visibility toggle, and Chinese error mapping", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			syncStore.setAuthState({ checked: true, authenticated: false });
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it("toggles passphrase visibility and trims whitespace before submitting to /api/session", async () => {
			const postedBodies: unknown[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (url.endsWith("/api/session") && init?.method === "POST") {
						postedBodies.push(JSON.parse(String(init.body ?? "{}")));
						return new Response(
							JSON.stringify({ ok: true, session: { signedIn: true, needSignIn: false, mode: "owner", role: "owner" } }),
							{ status: 200, headers: { "content-type": "application/json" } },
						);
					}
					return new Response(JSON.stringify({ signedIn: false, needSignIn: true, mode: "anonymous", role: "anonymous" }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}),
			);

			act(() => root.render(<App />));
			const input = container.querySelector<HTMLInputElement>('input[name="password"]')!;
			const toggle = container.querySelector<HTMLButtonElement>("[data-toggle-passphrase]")!;
			const form = container.querySelector<HTMLFormElement>("form")!;

			expect(input.type).toBe("password");
			expect(toggle.getAttribute("aria-pressed")).toBe("false");
			expect(toggle.getAttribute("aria-label")).toBe("显示口令");

			act(() => toggle.click());
			expect(input.type).toBe("text");
			expect(toggle.getAttribute("aria-pressed")).toBe("true");
			expect(toggle.getAttribute("aria-label")).toBe("隐藏口令");

			act(() => toggle.click());
			expect(input.type).toBe("password");

			// Whitespace-only input does not trigger network submission
			act(() => setInputValue(input, "   \t  "));
			await act(async () => {
				form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
				await Promise.resolve();
			});
			expect(postedBodies).toHaveLength(0);

			// Leading/trailing whitespace is stripped before POST /api/session
			act(() => setInputValue(input, "  my-copied-passphrase-2026  \n"));
			await act(async () => {
				form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(postedBodies).toEqual([{ passphrase: "my-copied-passphrase-2026" }]);
		});

		it("renders Chinese error alerts on LoginGate even when gateway returns legacy English 401/429 messages",
			async () => {
			let call = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (url.endsWith("/api/session") && init?.method === "POST") {
						call += 1;
						if (call === 1) {
							return new Response(JSON.stringify({ ok: false, code: "signin", error: "Invalid credentials" }), {
								status: 401,
								headers: { "content-type": "application/json" },
							});
						}
						return new Response(
							JSON.stringify({ ok: false, code: "RATE_LIMITED",
								error: "Too many failed sign-in attempts; please try again later" }),
							{ status: 429, headers: { "content-type": "application/json", "retry-after": "45" } },
						);
					}
					return new Response(JSON.stringify({ signedIn: false, needSignIn: true, mode: "anonymous", role: "anonymous" }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}),
			);

			act(() => root.render(<App />));
			const input = container.querySelector<HTMLInputElement>('input[name="password"]')!;
			const form = container.querySelector<HTMLFormElement>("form")!;

			act(() => setInputValue(input, "wrong-pass-1"));
			await act(async () => {
				form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
				await Promise.resolve();
				await Promise.resolve();
			});
			const alert1 = container.querySelector('[role="alert"]')?.textContent ?? "";
			expect(alert1).toContain("访问口令错误");
			expect(alert1).not.toContain("Invalid credentials");

			act(() => setInputValue(input, "wrong-pass-2"));
			await act(async () => {
				form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
				await Promise.resolve();
				await Promise.resolve();
			});
			const alert2 = container.querySelector('[role="alert"]')?.textContent ?? "";
			expect(alert2).toContain("45 秒后再试");
			expect(alert2).not.toContain("Too many failed");
		});

		it("maps high-frequency Gateway error codes and statuses to Chinese while preserving Chinese messages", () => {
			expect(errorMessage(new ApiError("自定义中文报错", { status: 400, code: "BAD_REQUEST" }), "默认兜底")).toBe("自定义中文报错");
			expect(errorMessage(new ApiError("Invalid credentials", { status: 401, code: "signin" }),
				"口令验证失败")).toContain("访问口令错误");
			expect(errorMessage(new ApiError("Too many failed", { status: 429, code: "RATE_LIMITED",
				retryAfterMs: 30_000 }), "失败")).toContain("30 秒后再试");
			expect(errorMessage(new ApiError("No passphrase", { status: 403, code: "signin", details: {
				kind: "no_passphrase" } }), "失败")).toContain("尚未配置访问口令");
			expect(errorMessage(new ApiError("Owner session required", { status: 403, code: "FORBIDDEN" }),
				"失败")).toContain("权限不足");
			expect(errorMessage(new ApiError("A passphrase is required", { status: 400, code: "PASSPHRASE_REQUIRED" }),
				"失败")).toContain("设置访问口令");
			expect(errorMessage(new ApiError("Invalid code", { status: 401, code: "INVALID_PAIRING_CODE" }),
				"失败")).toContain("配对码无效");
			expect(errorMessage(new ApiError("Already registered", { status: 409, code: "NODE_ID_CONFLICT" }),
				"失败")).toContain("节点 ID 已被注册");
			expect(errorMessage(new ApiError("Request body too large", { status: 413, code: "PAYLOAD_TOO_LARGE" }),
				"失败")).toContain("过大");
			expect(errorMessage(new ApiError("Raw unmapped English error", { status: 400, code: "BAD_REQUEST" }),
				"保存设置失败，请稍后重试")).toBe("保存设置失败，请稍后重试");
		});

		it("keeps native exceptions and generic HTTP diagnostics out of localized errors", () => {
			const fallback = "消息操作未完成，请稍后重试";
			for (const msg of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource.", "Network request failed (offline)"])
				expect(errorMessage(new TypeError(msg), fallback)).toBe("网络连接中断，请稍后重试");
			for (const err of [new Error("unexpected token"), new DOMException("Aborted", "AbortError"), "IPC unavailable", { message: "broken pipe" }])
				expect(errorMessage(err, fallback)).toBe(fallback);
			expect(errorMessage(new ApiError("Bad Gateway", { status: 502 }), fallback)).toBe("服务暂时无响应，请稍后重试");
			expect(errorMessage({ code: "http_503", message: "upstream unavailable" }, fallback)).toBe("服务暂时无响应，请稍后重试");
			expect(errorMessage(new ApiError("Invalid payload", { status: 422 }), fallback)).toBe("请求未能完成，请刷新后重试");
			expect(errorMessage(new ApiError("模型不可用", { status: 503 }), fallback)).toBe("模型不可用");
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("NativeDesktopOverlays across auth and loading states", () => {
	type TauriHandler = (event: { payload: unknown }) => void;

	interface TauriHarness {
		listeners: Map<string, Set<TauriHandler>>;
		listenCalls: Map<string, number>;
		invoke: ReturnType<typeof vi.fn>;
		emit: (channel: string, payload: unknown) => void;
		cleanup: () => void;
	}

	function installTauriHarness(): TauriHarness {
		const listeners = new Map<string, Set<TauriHandler>>();
		const listenCalls = new Map<string, number>();
		const invoke = vi.fn(async (command: string) => {
			if (command === "leaf_desktop_get_local_runtime_status") {
				return { phase: "ready", generation: 1 };
			}
			return { ok: true };
		});
		const listen = vi.fn(async (channel: string, handler: TauriHandler) => {
			listenCalls.set(channel, (listenCalls.get(channel) ?? 0) + 1);
			let set = listeners.get(channel);
			if (!set) {
				set = new Set();
				listeners.set(channel, set);
			}
			set.add(handler);
			return () => {
				set?.delete(handler);
			};
		});

		const win = window as unknown as Record<string, unknown>;
		const prevTauri = win.__TAURI__;
		win.__TAURI__ = { core: { invoke }, event: { listen } };

		return {
			listeners,
			listenCalls,
			invoke,
			emit: (channel, payload) => {
				for (const cb of listeners.get(channel) ?? []) {
					cb({ payload });
				}
			},
			cleanup: () => {
				if (prevTauri === undefined) delete win.__TAURI__;
				else win.__TAURI__ = prevTauri;
			},
		};
	}

	describe("NativeDesktopOverlays mounted across loading, LoginGate, and authenticated states", () => {
		let container: HTMLDivElement;
		let root: Root;
		let tauri: TauriHarness | null = null;

		beforeEach(() => {
			window.history.replaceState(null, "", "/");
			Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });

			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			vi.spyOn(syncEngine, "resync").mockResolvedValue(undefined);
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);

			coldCache.clear();
			syncStore.reset();
			syncStore.hydrate(makeBootstrap());

			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => {
				root.unmount();
			});
			container.remove();
			tauri?.cleanup();
			tauri = null;
			vi.restoreAllMocks();
		});

		it("mounts NativeDesktopOverlays in auth-checking loading state without bypassing auth gate", async () => {
			tauri = installTauriHarness();
			syncStore.setAuthState({ checked: false, authenticated: false });

			act(() => {
				root.render(<App />);
			});

			expect(container.querySelector("[data-auth-checking]")).not.toBeNull();
			expect(container.querySelector("[data-workbench-shell]")).toBeNull();

			await flushLazy(
				() =>
					(tauri!.listeners.get("leaf-desktop://runtime-exited")?.size ?? 0) === 1 &&
					(tauri!.listeners.get("leaf-desktop://quit-confirmation-needed")?.size ?? 0) === 1,
			);

			act(() => {
				tauri!.emit("leaf-desktop://runtime-exited", {
					phase: "crashed",
					detail: "local runtime exited unexpectedly",
					logPath: "/tmp/desktop-local-runtime.log",
					generation: 2,
				});
			});

			const recoveryBanner = container.querySelector<HTMLElement>("[data-native-runtime-recovery]");
			expect(recoveryBanner).not.toBeNull();
			expect(recoveryBanner?.textContent).toContain("本地 Leaf 服务意外退出");
			expect(recoveryBanner?.textContent).toContain("/tmp/desktop-local-runtime.log");
			expect(container.querySelector("[data-native-runtime-restart]")).not.toBeNull();

			act(() => {
				tauri!.emit("leaf-desktop://quit-confirmation-needed", {
					activeTaskCount: 2,
					unknown: false,
					source: "native_quit",
				});
			});

			const quitDialog = container.querySelector<HTMLElement>("[data-native-quit-confirmation]");
			expect(quitDialog).not.toBeNull();
			expect(quitDialog?.textContent).toContain("仍有 2 个任务在运行");
			expect(container.querySelector("[data-workbench-shell]")).toBeNull();
		});

		it("mounts NativeDesktopOverlays in LoginGate state and triggers resync on runtime recovery", async () => {
			tauri = installTauriHarness();
			syncStore.setAuthState({ checked: true, authenticated: false, reason: "Sign in required" });

			act(() => {
				root.render(<App />);
			});

			expect(container.querySelector('input[type="password"]')).not.toBeNull();
			expect(container.textContent).toContain("输入访问口令以连接工作区");
			expect(container.querySelector("[data-workbench-shell]")).toBeNull();

			await flushLazy(
				() =>
					(tauri!.listeners.get("leaf-desktop://runtime-exited")?.size ?? 0) === 1 &&
					(tauri!.listeners.get("leaf-desktop://boot-status")?.size ?? 0) === 1 &&
					(tauri!.listeners.get("leaf-desktop://quit-confirmation-needed")?.size ?? 0) === 1,
			);

			act(() => {
				tauri!.emit("leaf-desktop://runtime-exited", {
					phase: "crashed",
					exitCode: 137,
					generation: 3,
				});
			});

			expect(container.querySelectorAll("[data-native-runtime-recovery]")).toHaveLength(1);
			expect(container.textContent).toContain("退出码 137");

			act(() => {
				tauri!.emit("leaf-desktop://quit-confirmation-needed", {
					activeTaskCount: null,
					unknown: true,
					source: "tray",
				});
			});

			const quitDialog = container.querySelector<HTMLElement>("[data-native-quit-confirmation]");
			expect(quitDialog).not.toBeNull();
			expect(quitDialog?.dataset.quitUnknown).toBe("true");
			expect(quitDialog?.textContent).toContain("暂时无法确认是否仍有任务在运行");

			act(() => {
				tauri!.emit("leaf-desktop://boot-status", {
					phase: "ready",
					generation: 3,
				});
			});

			expect(container.querySelector("[data-native-runtime-recovery]")).toBeNull();
			expect(syncEngine.resync).toHaveBeenCalledTimes(1);
			// Auth gate remains intact until signed in
			expect(container.querySelector('input[type="password"]')).not.toBeNull();
			expect(container.querySelector("[data-workbench-shell]")).toBeNull();
		});

		it(
			"keeps a single NativeDesktopOverlays mount without duplicating listeners across loading -> " +
				"LoginGate -> authenticated transitions",
			async () => {
			tauri = installTauriHarness();
			syncStore.setAuthState({ checked: false, authenticated: false });

			act(() => {
				root.render(<App />);
			});

			await flushLazy(
				() =>
					(tauri!.listeners.get("leaf-desktop://runtime-exited")?.size ?? 0) === 1 &&
					(tauri!.listeners.get("leaf-desktop://quit-confirmation-needed")?.size ?? 0) === 1,
			);

			act(() => {
				syncStore.setAuthState({ checked: true, authenticated: false });
			});
			expect(container.querySelector('input[type="password"]')).not.toBeNull();

			act(() => {
				syncStore.setAuthState({ checked: true, authenticated: true });
			});
			expect(container.querySelector("[data-workbench-shell]")).not.toBeNull();
			await flushLazy(() => container.querySelector("[data-chat-pane]") !== null);

			expect(tauri.listenCalls.get("leaf-desktop://runtime-exited")).toBe(1);
			expect(tauri.listenCalls.get("leaf-desktop://quit-confirmation-needed")).toBe(1);
			expect(tauri.listeners.get("leaf-desktop://runtime-exited")?.size).toBe(1);
			expect(tauri.listeners.get("leaf-desktop://quit-confirmation-needed")?.size).toBe(1);

			act(() => {
				tauri!.emit("leaf-desktop://runtime-exited", { phase: "crashed", generation: 4 });
				tauri!.emit("leaf-desktop://quit-confirmation-needed", { activeTaskCount: 1, unknown: false });
			});
			expect(container.querySelectorAll("[data-native-runtime-recovery]")).toHaveLength(1);
			expect(container.querySelectorAll("[data-native-quit-confirmation]")).toHaveLength(1);
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

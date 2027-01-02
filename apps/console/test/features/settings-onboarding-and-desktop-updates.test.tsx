// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { DesktopOnboardingModal } from "@/features/settings/DesktopOnboardingModal.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { onboardingFetch } from "@/features/settings/onboarding-status.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";
import {
	checkDesktopUpdate,
	isUpdateVersionDismissed,
	readDismissedUpdateVersion,
	resetDesktopUpdateStoreForTests,
	useDesktopUpdateState,
	writeDismissedUpdateVersion,
} from "@/data/desktop-update.ts";
import { DesktopUpdateBanner } from "@/features/settings/DesktopUpdateBanner.tsx";
import { sendDesktopNotification } from "@/data/desktop-notify.ts";
import { ToastHost } from "@/ui/feedback/Toast.tsx";

describe("Onboarding CLI scans across route changes", () => {
	function gateway(wait?: Promise<void>) {
		const inventories: string[] = [], probes: { cliId: string; workspaceDir?: string; refresh?: boolean }[] = [];
		let workspaceDir = "/tmp/first";
		const fetchImpl: typeof fetch = async (input, init) => {
			const { pathname, search } = new URL(String(input), location.origin);
			if (pathname === "/api/settings") return jsonRes({ settings: { rootRuntime: "codex-cli",
				projectRuntime: "api", workspaceDir } });
			if (pathname === "/api/nodes") return jsonRes({ nodes: [] });
			if (pathname === "/api/onboarding/status") return jsonRes({ configured: false, workspaceDir });
			if (pathname === "/api/onboarding/local-tools") {
				inventories.push(search);
				await wait;
				init?.signal?.throwIfAborted();
				return jsonRes({ ok: true, codingClis: [{ id: "cli-codex", binaryPath: "/bin/codex",
					readiness: "unknown" }], localModels: [] });
			}
			if (pathname === "/api/onboarding/cli-models") {
				const request = JSON.parse(String(init?.body));
				probes.push(request);
				await wait;
				init?.signal?.throwIfAborted();
				return jsonRes({ ok: true, cliId: request.cliId, authState: "unauthenticated", models: [] });
			}
			return jsonRes({ ok: true });
		};
		return { inventories, probes, fetchImpl, switchWorkspace: () => { workspaceDir = "/tmp/second"; } };
	}

	describe("automatic onboarding scans across route changes", () => {
		let root: Root, container: HTMLDivElement;
		beforeEach(() => {
			vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
			container = document.body.appendChild(document.createElement("div"));
			root = createRoot(container);
		});
		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			localStorage.clear();
			coldCache.clear();
			resetActiveRuntimeCacheForTest();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		it("shares pending and fresh results across Settings remounts and separates workspaces and sessions", async () => {
			localStorage.setItem("leaf.onboarding.dismissed", "1");
			localStorage.setItem("leaf.onboarding.dismissed.user", "1");
			let release!: () => void;
			const api = gateway(new Promise<void>(resolve => { release = resolve; }));
			const visit = async () => {
				await act(async () => root.render(null));
				await act(async () => root.render(<SettingsPage fetchImpl={api.fetchImpl} />));
			};
			await visit();
			await visit();
			await act(async () => release());
			await visit();
			expect(api.inventories).toEqual(["?quick=1"]);
			expect(api.probes.map(p => p.workspaceDir)).toEqual(["/tmp/first"]);
			expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.textContent).toContain("需登录");
			api.switchWorkspace();
			await visit();
			expect(api.probes.map(p => p.workspaceDir)).toEqual(["/tmp/first", "/tmp/second"]);
			coldCache.clear();
			await visit();
			expect(api.inventories).toHaveLength(2);
			expect(api.probes).toHaveLength(3);
			const later = Date.now() + 60_000;
			vi.spyOn(Date, "now").mockReturnValue(later);
			await visit();
			expect(api.inventories).toHaveLength(3);
			expect(api.probes).toHaveLength(4);
		});

		it("preserves the slow CLI startup budget and retries a failed request immediately", async () => {
			const deadlines = vi.spyOn(AbortSignal, "timeout");
			const source = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
				.mockResolvedValueOnce(jsonRes({ ok: true }));
			const probe = onboardingFetch(source);
			const request = { method: "POST", body: JSON.stringify({ cliId: "cli-antigravity", timeoutMs: 90_000 }) };
			expect((await probe("/api/onboarding/cli-models", request)).status).toBe(503);
			expect((await probe("/api/onboarding/cli-models", request)).ok).toBe(true);
			expect(deadlines.mock.calls[0]![0]).toBeGreaterThanOrEqual(90_000);
		});

		it("reuses a quick scan on reopen, but re-detect forces both probes and keeps the API fallback usable", async () => {
			const api = gateway();
			const actions = () => container.querySelectorAll<HTMLButtonElement>(
				"[data-primary-cli-blocked] .ldk-notice-actions button");
			const open = async () => {
				await act(async () => root.render(<DesktopOnboardingModal open fetchImpl={api.fetchImpl}
					onClose={() => root.render(null)} />));
				await flushUntil(() => actions().length === 2);
				expect(actions()).toHaveLength(2);
			};
			await open();
			await act(async () => container.querySelector<HTMLButtonElement>("dialog header button")!.click());
			expect(sessionStorage.getItem("leaf.onboarding.dismissed.session")).toBe("1");
			expect(localStorage.getItem("leaf.onboarding.dismissed.user")).toBeNull();
			await open();
			expect(api.inventories).toEqual(["?quick=1"]);
			expect(api.probes).toHaveLength(1);
			await act(async () => actions()[0]!.click());
			await flushUntil(() => api.probes.length === 2 && actions().length === 2);
			expect(api.inventories).toEqual(["?quick=1", "?refresh=1"]);
			expect(api.probes[1]?.refresh).toBe(true);
			await act(async () => actions()[1]!.click());
			expect(container.querySelector('[data-mode-tab="custom_api"]')?.getAttribute("aria-selected")).toBe("true");
		});

		it("opens the onboarding dialog without focusing the deep workspace field", async () => {
			const api = gateway();
			await act(async () => root.render(<DesktopOnboardingModal open fetchImpl={api.fetchImpl}
				onClose={() => root.render(null)} />));
			await flushUntil(() => container.querySelector('[data-cli-row="cli-codex"] input') !== null);

			const dialog = container.querySelector<HTMLDialogElement>("dialog")!;
			const scroll = container.querySelector<HTMLElement>(".ldk-onboard-scroll")!;
			expect(document.activeElement).toBe(dialog.querySelector("header button"));
			expect(scroll.scrollTop).toBe(0);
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

describe("Desktop update banner and dismissal persistence", () => {
	describe("Desktop update check banner, dismissal persistence & SettingsPage manual check", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			localStorage.clear();
			resetDesktopUpdateStoreForTests();
			delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
			delete (window as unknown as Record<string, unknown>).__TAURI__;
			delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => {
				root.unmount();
			});
			container.remove();
			resetDesktopUpdateStoreForTests();
			vi.restoreAllMocks();
		});

		it("persists dismissed target version and only suppresses that exact version", () => {
			expect(readDismissedUpdateVersion()).toBeNull();
			expect(isUpdateVersionDismissed("0.1.3")).toBe(false);

			writeDismissedUpdateVersion("v0.1.3");
			expect(readDismissedUpdateVersion()).toBe("0.1.3");
			expect(isUpdateVersionDismissed("0.1.3")).toBe(true);
			expect(isUpdateVersionDismissed("v0.1.3")).toBe(true);
			expect(isUpdateVersionDismissed("0.1.4")).toBe(false);
		});

		it("does not fetch or render update banner in pure Web Console", async () => {
			const fetchSpy = vi.fn<typeof fetch>();
			await act(async () => {
				root.render(<DesktopUpdateBanner enabled={false} delayMs={0} fetchImpl={fetchSpy} />);
			});
			await new Promise((r) => setTimeout(r, 20));
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(container.querySelector("[data-desktop-update-banner]")).toBeNull();
		});

		it("renders non-intrusive update banner on desktop and remembers dismissed version", async () => {
			const fetchSpy = vi.fn<typeof fetch>(async () =>
				jsonRes({
					ok: true,
					status: "update_available",
					currentVersion: "0.1.2",
					latestVersion: "0.1.3",
					updateAvailable: true,
					downloadUrl: "https://github.com/jailbreak07/leaf-agent/releases/latest",
					releaseNotes: "修复桌面冷启动与同步体验\n- 更多细节",
					publishedAt: "2026-12-20T01:00:00Z",
					checkedAt: "2026-12-20T01:05:00Z",
					cached: false,
				}),
			);

			await act(async () => {
				root.render(<DesktopUpdateBanner enabled delayMs={0} fetchImpl={fetchSpy} />);
			});

			await flushUntil(() => container.querySelector("[data-desktop-update-banner]") !== null);

			const banner = container.querySelector("[data-desktop-update-banner]");
			expect(banner?.classList.contains("bg-well")).toBe(true);
			expect(banner?.querySelector("[data-desktop-update-dismiss]")?.classList.contains("hover:bg-hover")).toBe(true);
			expect(banner?.textContent).toContain("v0.1.2 → v0.1.3");
			expect(banner?.textContent).toContain("修复桌面冷启动与同步体验");

			const link = container.querySelector<HTMLAnchorElement>("[data-desktop-update-download]");
			expect(link?.href).toBe("https://github.com/jailbreak07/leaf-agent/releases/latest");
			expect(link?.target).toBe("_blank");
			expect(link?.rel).toContain("noopener");

			const dismissBtn = container.querySelector<HTMLButtonElement>("[data-desktop-update-dismiss]");
			expect(dismissBtn).not.toBeNull();
			await act(async () => {
				dismissBtn?.click();
			});

			expect(container.querySelector("[data-desktop-update-banner]")).toBeNull();
			expect(readDismissedUpdateVersion()).toBe("0.1.3");
		});

		it("dismisses only the selected build and shows the next build of the same version", async () => {
			writeDismissedUpdateVersion("0.1.2");
			const renderBuild = async (latestBuildSha: string) => {
				const fetchImpl = async () => jsonRes({
					ok: true, status: "update_available", currentVersion: "0.1.2",
					latestVersion: "0.1.2", latestBuildSha, updateAvailable: true,
				});
				await act(async () => {
					root.render(<DesktopUpdateBanner enabled delayMs={0} fetchImpl={fetchImpl} />);
				});
			};
			await renderBuild("98C7DC36");
			expect(container.textContent).toContain("发现新构建 v0.1.2（98c7dc36）");
			await act(async () => { container.querySelector<HTMLButtonElement>("[data-desktop-update-dismiss]")?.click(); });
			expect(readDismissedUpdateVersion()).toBe("0.1.2@98c7dc36");
			await renderBuild("98c7dc36" + "a".repeat(32));
			expect(container.querySelector("[data-desktop-update-banner]")).toBeNull();
			await renderBuild("deadbeef");
			expect(container.textContent).toContain("发现新构建 v0.1.2（deadbeef）");
		});

		it("stays completely silent in background banner when offline or up to date", async () => {
			const offlineFetch = vi.fn<typeof fetch>(async () => {
				throw new TypeError("Failed to fetch");
			});
			await act(async () => {
				root.render(<DesktopUpdateBanner enabled delayMs={0} fetchImpl={offlineFetch} />);
			});
			await flushUntil(() => offlineFetch.mock.calls.length > 0);
			await new Promise((r) => setTimeout(r, 20));
			expect(container.querySelector("[data-desktop-update-banner]")).toBeNull();
		});

		it("hides manual update check button in pure Web Console SettingsPage and supports manual check on desktop",
			async () => {
			const requestedUrls: string[] = [];
			let updateMode: "update_available" | "offline" = "update_available";
			const fetchImpl = vi.fn<typeof fetch>(async (input) => {
				const url = String(input);
				requestedUrls.push(url);
				if (url.includes("/api/settings")) {
					return jsonRes({ ok: true, appVersion: "0.1.2", settings: {}, models: [], credentials: [] });
				}
				if (url.includes("/api/onboarding/status")) {
					return jsonRes({ ok: true, appVersion: "0.1.2" });
				}
				if (url.includes("/api/desktop/update-check")) {
					if (updateMode === "offline") {
						return jsonRes({
							ok: true,
							status: "offline",
							currentVersion: "0.1.2",
							latestVersion: null,
							updateAvailable: false,
							downloadUrl: null,
							releaseNotes: null,
							publishedAt: null,
							checkedAt: "2026-12-20T01:05:00Z",
							cached: false,
							message: "当前处于离线或受限网络环境，暂无法检查更新",
						});
					}
					return jsonRes({
						ok: true,
						status: "update_available",
						currentVersion: "0.1.2",
						latestVersion: "0.1.4",
						updateAvailable: true,
						downloadUrl: "https://github.com/jailbreak07/leaf-agent/releases/latest",
						releaseNotes: "性能优化与稳定性提升",
						publishedAt: "2026-12-20T01:00:00Z",
						checkedAt: "2026-12-20T01:05:00Z",
						cached: false,
					});
				}
				return jsonRes({ ok: true });
			});

			// 1. Pure Web Console: version shown, no desktop update check button
			await act(async () => {
				root.render(<SettingsPage showDesktopCapabilities={false} showDesktopUpdateCheck={false} fetchImpl={fetchImpl} />);
			});
			await flushUntil(() => container.querySelector("[data-settings-version]")?.textContent === "v0.1.2");
			expect(container.querySelector("[data-settings-check-update]")).toBeNull();

			// 2. Desktop: manual check button appears, calls ?force=1, renders update info + download link
			await act(async () => {
				root.render(<SettingsPage showDesktopCapabilities={false} showDesktopUpdateCheck fetchImpl={fetchImpl} />);
			});
			const checkBtn = container.querySelector<HTMLButtonElement>("[data-settings-check-update]");
			expect(checkBtn).not.toBeNull();

			await act(async () => {
				checkBtn?.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-update-status='update_available']") !== null);
			expect(requestedUrls.some((u) => u.includes("/api/desktop/update-check?force=1"))).toBe(true);
			const downloadLink = container.querySelector<HTMLAnchorElement>("[data-settings-update-download]");
			expect(downloadLink?.href).toBe("https://github.com/jailbreak07/leaf-agent/releases/latest");

			// 3. Offline fallback shows gentle neutral status (not role="alert")
			updateMode = "offline";
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-settings-check-update]")?.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-update-status='offline']") !== null);
			const offlineBox = container.querySelector("[data-settings-update-status='offline']");
			expect(offlineBox?.getAttribute("role")).toBe("status");
			expect(offlineBox?.textContent).toContain("离线或受限网络");
		});

		it("preserves the installer digest and size in the result and store, and clears stale metadata", async () => {
			function InstallerMetadata() {
				const { sha256, sizeBytes } = useDesktopUpdateState();
				return <span>{JSON.stringify({ sha256, sizeBytes })}</span>;
			}
			act(() => root.render(<InstallerMetadata />));
			const sha256 = "ab".repeat(32);
			for (const [input, expected] of [
				[{ sha256, sizeBytes: 123456 }, { sha256, sizeBytes: 123456 }],
				[{ sha256: "invalid", sizeBytes: -1 }, { sha256: null, sizeBytes: null }],
				[{}, { sha256: null, sizeBytes: null }],
			] as const) {
				await act(async () => {
					const result = await checkDesktopUpdate({ fetchImpl: async () => jsonRes({
						status: "update_available", currentVersion: "0.1.4", latestVersion: "0.1.5",
						updateAvailable: true, downloadUrl: "https://example.org/installer", ...input,
					}) });
					expect(result).toMatchObject(expected);
				});
				expect(JSON.parse(container.textContent!)).toEqual(expected);
			}
		});

		it("passes validated client platform, arch, and currentVersion query params from desktop runtime metadata", async () => {
			const requestedUrls: string[] = [];
			const fetchImpl = vi.fn<typeof fetch>(async (input) => {
				requestedUrls.push(String(input));
				return jsonRes({
					ok: true,
					status: "up_to_date",
					currentVersion: "0.1.4",
					latestVersion: "0.1.4",
					updateAvailable: false,
					downloadUrl: null,
					releaseNotes: null,
					publishedAt: null,
					checkedAt: "2026-12-26T00:00:00Z",
					cached: false,
				});
			});
			const g = globalThis as Record<string, unknown>;
			const prevInternals = g.__TAURI_INTERNALS__;
			const prevBridge = g.__LEAF_DESKTOP_BRIDGE__;
			try {
				delete g.__TAURI_INTERNALS__;
				delete g.__LEAF_DESKTOP_BRIDGE__;
				await checkDesktopUpdate({ force: false, fetchImpl });
				expect(requestedUrls.at(-1)).toBe("/api/desktop/update-check");

				g.__TAURI_INTERNALS__ = {
					invoke: vi.fn(async (cmd: string) =>
						cmd === "leaf_desktop_get_local_runtime_status"
							? { platform: "macos", arch: "aarch64", appVersion: "0.1.4", buildSha: "abc12345" }
							: null,
					),
				};
				await checkDesktopUpdate({ force: true, fetchImpl });
				const desktopUrl = new URL(requestedUrls.at(-1)!, "http://127.0.0.1");
				expect(desktopUrl.pathname).toBe("/api/desktop/update-check");
				expect(desktopUrl.searchParams.get("force")).toBe("1");
				expect(desktopUrl.searchParams.get("platform")).toBe("darwin");
				expect(desktopUrl.searchParams.get("arch")).toBe("arm64");
				expect(desktopUrl.searchParams.get("currentVersion")).toBe("0.1.4+abc12345");

				g.__TAURI_INTERNALS__ = {
					invoke: vi.fn(async () => ({ platform: "bsd", arch: "mips", appVersion: "dev" })),
				};
				await checkDesktopUpdate({ force: false, fetchImpl });
				expect(requestedUrls.at(-1)).toBe("/api/desktop/update-check");
			} finally {
				if (prevInternals === undefined) delete g.__TAURI_INTERNALS__;
				else g.__TAURI_INTERNALS__ = prevInternals;
				if (prevBridge === undefined) delete g.__LEAF_DESKTOP_BRIDGE__;
				else g.__LEAF_DESKTOP_BRIDGE__ = prevBridge;
			}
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

describe("Web desktop test notification failure feedback", () => {
	const stubSettingsFetch = () =>
		vi.fn(async () => new Response(JSON.stringify({ settings: {} }), {
			status: 200,
			headers: { "content-type": "application/json" },
		})) as unknown as typeof fetch;

	function clearAllToasts(container: HTMLElement) {
		act(() => {
			for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-toast-host] button[aria-label="关闭提示"]')) {
				btn.click();
			}
		});
	}

	describe("Web desktop test notification failure feedback", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			clearAllToasts(container);
			act(() => root.unmount());
			container.remove();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		it("invokes onError when Web new Notification throws TypeError, fires onerror, or lacks granted permission", () => {
			// 1. Constructor throws TypeError
			class ThrowingNotification {
				static permission: NotificationPermission = "granted";
				constructor() {
					throw new TypeError("Illegal constructor");
				}
			}
			vi.stubGlobal("Notification", ThrowingNotification);
			const onThrowError = vi.fn();
			expect(sendDesktopNotification("标题", "正文", { tag: "leaf:test", onError: onThrowError })).toBeNull();
			expect(onThrowError).toHaveBeenCalledTimes(1);

			// 2. Constructor succeeds, then async onerror fires
			const instances: Array<{ onerror: ((ev: Event) => unknown) | null }> = [];
			class AsyncErrorNotification {
				static permission: NotificationPermission = "granted";
				onclick: ((ev: Event) => unknown) | null = null;
				onerror: ((ev: Event) => unknown) | null = null;
				close = vi.fn();
				constructor() {
					instances.push(this);
				}
			}
			vi.stubGlobal("Notification", AsyncErrorNotification);
			const onAsyncError = vi.fn();
			const created = sendDesktopNotification("标题", "正文", { tag: "leaf:test", onError: onAsyncError });
			expect(created).not.toBeNull();
			expect(onAsyncError).not.toHaveBeenCalled();
			instances[0]!.onerror?.(new Event("error"));
			expect(onAsyncError).toHaveBeenCalledTimes(1);

			// 3. Permission revoked before send
			AsyncErrorNotification.permission = "denied";
			const onDeniedError = vi.fn();
			expect(sendDesktopNotification("标题", "正文", { tag: "leaf:test", onError: onDeniedError })).toBeNull();
			expect(onDeniedError).toHaveBeenCalledTimes(1);
			// Calling without onError remains safe
			expect(sendDesktopNotification("标题", "正文", { tag: "leaf:test" })).toBeNull();

			// 4. Notification API unavailable
			vi.stubGlobal("Notification", undefined);
			const onMissingError = vi.fn();
			expect(sendDesktopNotification("标题", "正文", { tag: "leaf:test", onError: onMissingError })).toBeNull();
			expect(onMissingError).toHaveBeenCalledTimes(1);
		});

		it("shows danger Toast when clicking Web SettingsPage test notification throws TypeError (even with toastNotify off)",
			async () => {
			class ThrowingNotification {
				static permission: NotificationPermission = "granted";
				constructor() {
					throw new TypeError("Illegal constructor");
				}
			}
			vi.stubGlobal("Notification", ThrowingNotification);
			localStorage.setItem("leaf.pref.toastNotify", "false");

			await act(async () => {
				root.render(<><SettingsPage fetchImpl={stubSettingsFetch()} /><ToastHost /></>);
			});

			const status = container.querySelector<HTMLElement>("[data-desktop-notify-status]");
			const testBtn = container.querySelector<HTMLButtonElement>("[data-desktop-notify-test]");
			expect(status?.textContent).toBe("已开启");
			expect(testBtn).not.toBeNull();

			act(() => testBtn!.click());

			const toast = container.querySelector<HTMLElement>('[data-toast-host] [role="alert"]');
			expect(toast).not.toBeNull();
			expect(toast?.textContent).toContain("测试通知发送失败");
			expect(toast?.className).toContain("border-danger-edge");
		});

		it("shows danger Toast on async Notification onerror and refreshes badge if permission was externally revoked",
			async () => {
			const instances: Array<{ onerror: ((ev: Event) => unknown) | null }> = [];
			class MockNotification {
				static permission: NotificationPermission = "granted";
				onclick: ((ev: Event) => unknown) | null = null;
				onerror: ((ev: Event) => unknown) | null = null;
				close = vi.fn();
				constructor() {
					instances.push(this);
				}
			}
			vi.stubGlobal("Notification", MockNotification);

			await act(async () => {
				root.render(<><SettingsPage fetchImpl={stubSettingsFetch()} /><ToastHost /></>);
			});

			const testBtn = () => container.querySelector<HTMLButtonElement>("[data-desktop-notify-test]");
			const status = () => container.querySelector<HTMLElement>("[data-desktop-notify-status]");
			expect(testBtn()).not.toBeNull();

			// Async error event from browser Notification instance
			act(() => testBtn()!.click());
			expect(instances).toHaveLength(1);
			expect(container.querySelector('[data-toast-host] [role="alert"]')).toBeNull();

			act(() => {
				instances[0]!.onerror?.(new Event("error"));
			});
			expect(container.querySelector('[data-toast-host] [role="alert"]')?.textContent).toContain("测试通知发送失败");
			clearAllToasts(container);

			// Permission revoked externally without focus/visibilitychange before clicking test button
			MockNotification.permission = "denied";
			act(() => testBtn()!.click());
			expect(container.querySelector('[data-toast-host] [role="alert"]')?.textContent).toContain("测试通知发送失败");
			expect(status()?.textContent).toBe("已被浏览器拦截");
			expect(testBtn()).toBeNull();
		});

		it("keeps native Tauri test notification failure Toast free of browser wording", async () => {
			const invoke = vi.fn(async (cmd: string) => {
				if (cmd === "leaf_desktop_send_notification") throw new Error("dbus unavailable");
				return null;
			});
			vi.stubGlobal("__TAURI_INTERNALS__", { invoke });

			await act(async () => {
				root.render(<><SettingsPage fetchImpl={stubSettingsFetch()} /><ToastHost /></>);
			});

			const testBtn = container.querySelector<HTMLButtonElement>("[data-desktop-notify-test]");
			expect(testBtn).not.toBeNull();

			await act(async () => {
				testBtn!.click();
				await Promise.resolve();
			});

			const toast = container.querySelector<HTMLElement>('[data-toast-host] [role="alert"]');
			expect(toast?.textContent).toContain("测试通知发送失败");
			expect(toast?.textContent).not.toContain("浏览器");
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

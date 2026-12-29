// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColdCache } from "@/data/cold-cache.ts";
import * as toast from "@/ui/feedback/Toast.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil } from "../helpers/dom.ts";
import { refreshActiveRuntimeConfig, resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { DesktopOnboardingModal } from "@/features/settings/DesktopOnboardingModal.tsx";
import { createGatewayHostBridge } from "@/data/desktop/live-bridge.ts";

describe("Multi-machine remote node pairing settings", () => {
	describe("Multi-machine node pairing remains accessible in SettingsPage on LAN IP and remote server domains", () => {
		let container: HTMLDivElement;
		let root: Root;
		const originalLocation = window.location;

		function mockLocation(urlStr: string): void {
			const u = new URL(urlStr);
			Object.defineProperty(window, "location", {
				configurable: true,
				value: {
					href: u.href, origin: u.origin, protocol: u.protocol, host: u.host, hostname: u.hostname,
					port: u.port, pathname: u.pathname, search: u.search, hash: u.hash,
					assign: vi.fn(), replace: vi.fn(), reload: vi.fn(), toString: () => u.href,
				},
			});
		}

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			localStorage.clear();
			delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
			delete (window as unknown as Record<string, unknown>).__TAURI__;
			delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => { root.unmount(); });
			container.remove();
			Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		it.each([
			["Win32", "例如 C:\\Users\\你的用户名\\my-project", "（如系统或桌面快捷键）"],
			["Linux x86_64", "例如 ~/my-project", "（如系统或桌面快捷键）"],
			["MacIntel", "例如 ~/my-project", "（如 macOS 访达或聚焦搜索）"],
		])("matches the workspace and hotkey examples to %s", async (platform, placeholder, example) => {
			vi.spyOn(navigator, "userAgent", "get").mockReturnValue(platform);
			vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
			const showToast = vi.spyOn(toast, "showToast").mockReturnValue("");
			vi.stubGlobal("__LEAF_DESKTOP_BRIDGE__", {
				scanLocalTools: vi.fn(), getCapabilityConfig: vi.fn(), pickWorkspaceDirectory: vi.fn(),
				saveCapabilityConfig: async () => ({ desktopControl: { quickDispatchHotkeyEnabled: true, quickDispatchHotkeyRegistered: false } }),
			});
			await act(async () => root.render(<SettingsPage fetchImpl={async () => jsonRes({ ok: true, settings: {} })} />));
			const input = container.querySelector<HTMLInputElement>("#settings-workspace-dir")!;
			expect(input.placeholder).toBe(placeholder);
			expect(input.parentElement!.classList.contains("flex-wrap")).toBe(true);
			await act(async () => container.querySelector<HTMLButtonElement>('[data-pref-switch="quickDispatchHotkey"]')!.click());
			expect(showToast).toHaveBeenCalledWith({ message: `全局快捷键被系统或其他应用占用${example}，注册失败`, tone: "warn" });
		});

		it("uses the remote Gateway inventory for both model selectors and CLI management", async () => {
			mockLocation("https://leaf.example.com/settings");
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).endsWith("/api/settings")) return jsonRes({ settings: { rootRuntime: "codex-cli", projectRuntime: "codex-cli" } });
				if (String(input).includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [{ id: "cli-codex", readiness: "ready" }] });
				return jsonRes({ ok: true });
			});
			await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
			for (const role of ["rootRuntime", "projectRuntime"]) {
				expect(container.querySelector(`[data-runtime-option="${role}:codex-cli"]`)?.textContent).toContain("已就绪");
				expect(container.querySelector(`[data-runtime-option="${role}:claude-cli"]`)).not.toBeNull();
			}
			expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
			expect(container.querySelector("#settings-diagnostics-heading")).not.toBeNull();
			expect(container.textContent).toContain("本地数据");
		});

		it.each([
			["LAN IP", "http://192.168.1.88:17820/settings"],
			["remote server domain", "https://leaf.example.com/settings"],
		])("exposes node pairing section on %s without reported CLI tools", async (_label, urlStr) => {
			mockLocation(urlStr);
			vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Linux");
			let revoked = false;
			let removed = false;
			const calls: Array<{ method: string; url: string }> = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				calls.push({ method, url });

				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({ ok: true, settings: { rootRuntime: "api", projectRuntime: "api" }, models: [] });
				}
				if (url.endsWith("/api/onboarding/status")) return jsonRes({ ok: true, workspaceDir: "/tmp/example-workspace/leaf" });
				if (url.endsWith("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.endsWith("/api/nodes") && method === "GET") {
					return jsonRes({
						ok: true,
						nodes: removed ? [] : [
							{
								nodeId: "node-lan-01",
								deviceLabel: "书房 Mac Studio",
								os: "darwin",
								arch: "arm64",
								status: revoked ? "offline" : "online",
								connected: !revoked,
								credentialStatus: revoked ? "revoked" : "active",
								capabilities: ["shell"],
								runtimes: ["node24"],
								lastHeartbeatAt: "2026-12-19T12:00:00.000Z",
								revokedAt: revoked ? "2026-12-19T12:05:00.000Z" : null,
							},
						],
						network: {
							bindHost: "0.0.0.0",
							port: 17820,
							isLoopback: false,
							requireAuth: true,
							lanAddresses: ["192.168.1.88", "10.0.0.2"],
						},
					});
				}
				if (url.endsWith("/api/nodes/pair/start") && method === "POST") {
					return jsonRes({
						ok: true,
						pairId: "pair-remote-1",
						code: "LEAF-REM-7766",
						createdAt: Date.now(),
						expiresAt: Date.now() + 300_000,
						deviceLabel: null,
					});
				}
				if (url.endsWith("/api/nodes/node-lan-01/revoke") && method === "POST") {
					revoked = true;
					return jsonRes({ ok: true, nodeId: "node-lan-01", revoked: true });
				}
				if (url.endsWith("/api/nodes/node-lan-01") && method === "DELETE") {
					removed = true;
					return jsonRes({ ok: true, nodeId: "node-lan-01", deletedNode: true, deletedCredential: true });
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(() => container.querySelector("[data-settings-node-pairing]") !== null);

			// With no reported CLI, both the management drawer and CLI options stay hidden.
			expect(container.querySelector('[data-runtime-option$=":codex-cli"]')).not.toBeNull();
			expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
			expect(container.querySelector("[data-settings-node-pairing-drawer]")).toBeNull();
			expect(calls.some((c) => c.url.endsWith("/api/nodes"))).toBe(false);

			// Open node pairing drawer
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-toggle-node-pairing]")!.click();
			});
			await flushUntil(() => container.querySelector('[data-node-network-mode="lan"]') !== null);
			expect(container.querySelector("[data-settings-node-pairing-drawer]")).not.toBeNull();
			expect(container.textContent).toContain("书房 Mac Studio");
			expect(container.querySelector("[data-node-join-section]")).toBeNull();

			// Mint pairing code and verify countdown badge data-* attribute
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-mint-pair-code]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-node-pair-countdown]") !== null);
			expect(container.querySelector("[data-node-pair-code]")?.textContent).toBe("LEAF-REM-7766");
			expect(calls.some((c) => c.url.endsWith("/api/nodes/pair/start") && c.method === "POST")).toBe(true);

			const select = container.querySelector<HTMLSelectElement>("select.ldk-select")!;
			expect(select.value).toBe("192.168.1.88");
			expect(container.querySelector("[data-node-pair-url]")?.textContent).toBe("http://192.168.1.88:17820");
			act(() => {
				select.value = "10.0.0.2";
				select.dispatchEvent(new Event("change", { bubbles: true }));
			});
			const address = "http://10.0.0.2:17820";
			const command = `if leaf node pair --url ${address} --code LEAF-REM-7766; then leaf node connect; fi`;
			expect(container.querySelector("[data-node-pair-url]")?.textContent).toBe(address);
			expect(container.querySelector("[data-node-pair-command]")?.textContent).toBe(command);
			const writeText = vi.fn(async () => {});
			vi.stubGlobal("navigator", { clipboard: { writeText } });
			for (const label of ["复制主机地址", "复制连接命令"]) {
				await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === label)!.click(); });
			}
			expect(writeText.mock.calls).toEqual([[address], [command]]);

			// Revoke paired node
			const revokeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="吊销设备 书房 Mac Studio"]')!;
			expect(revokeBtn).not.toBeNull();
			act(() => { revokeBtn.click(); });
			expect(calls.some(c => c.url.endsWith("/revoke"))).toBe(false);
			act(() => [...container.querySelectorAll("button")].find(b => b.textContent === "确认吊销")!.click());
			await flushUntil(() => calls.some((c) => c.url.endsWith("/api/nodes/node-lan-01/revoke") && c.method === "POST"));
			await flushUntil(() => (container.textContent ?? "").includes("已吊销"));

			// Remove the revoked node cleanly
			const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除设备 书房 Mac Studio"]')!;
			expect(removeBtn).not.toBeNull();
			act(() => { removeBtn.click(); });
			act(() => [...container.querySelectorAll("button")].find(b => b.textContent === "确认移除")!.click());
			await flushUntil(() => calls.some((c) => c.url.endsWith("/api/nodes/node-lan-01") && c.method === "DELETE"));
			await flushUntil(() => (container.textContent ?? "").includes("还没有配对其他设备。"));

			// Collapse drawer cleanly
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-toggle-node-pairing]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-node-pairing-drawer]") === null);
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

describe("Sticky settings TOC layout and anchor clearance", () => {
	function makeFetch(): typeof fetch {
		return vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api",
				projectRuntime: "api" }, models: ["gemini-2.5-pro"] });
			if (url.endsWith("/api/onboarding/status")) return jsonRes({ ok: true, workspaceDir: "/tmp/ws" });
			if (url.endsWith("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;
	}

	const rect = (top: number, height: number, left = 0, width = 358): DOMRect =>
		({ top, bottom: top + height, left, right: left + width, width, height, x: left, y: top,
			toJSON: () => ({}) }) as DOMRect;

	describe("Settings sticky TOC flush top, opaque backdrop, anchor clearance, and narrow-screen scroll sync", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it(
			"keeps vertical padding off the scroll container so sticky top-0 TOC sits flush with opaque " +
				"bg and cards clear the sticky bar",
			async () => {
			act(() => root.render(<SettingsPage showDesktopCapabilities fetchImpl={makeFetch()}
				spendCache={new ColdCache()} />));
			await flushUntil(() => container.querySelector("[data-settings-toc]") !== null);

			const page = container.querySelector<HTMLElement>("[data-settings-page]")!;
			const pageTokens = page.className.split(/\s+/);
			// Vertical padding on the scroll container causes Chromium to offset sticky top-0 by 24–32px.
			expect(pageTokens.some((c) => /^(?:[a-z]+:)?p[ytb]?-/.test(c))).toBe(false);

			const inner = page.firstElementChild as HTMLElement;
			expect(inner.className).toContain("pt-6");
			expect(inner.className).toContain("sm:pt-8");

			const toc = container.querySelector<HTMLElement>("[data-settings-toc]")!;
			const tocTokens = toc.className.split(/\s+/);
			expect(tocTokens).toContain("sticky");
			expect(tocTokens).toContain("top-0");
			expect(tocTokens).toContain("bg-bg");
			expect(tocTokens.some((c) => c.startsWith("bg-bg/") || c.startsWith("backdrop-blur"))).toBe(false);

			const ids = [...toc.querySelectorAll<HTMLAnchorElement>("[data-settings-toc-item]")].map((
				a) => a.getAttribute("data-settings-toc-item")!);
			for (const id of ids) {
				const target = document.getElementById(id)!;
				expect(target).not.toBeNull();
				expect(target.className).toMatch(/\bscroll-mt-(?:1[6-9]|2\d)\b/);
			}
		});

		it(
			"highlights the final TOC section at scroll bottom and horizontally scrolls clipped TOC pills " +
				"into view on 390px mobile",
			async () => {
			act(() => root.render(<SettingsPage showDesktopCapabilities fetchImpl={makeFetch()}
				spendCache={new ColdCache()} />));
			await flushUntil(() => container.querySelector("[data-settings-toc]") !== null);

			const page = container.querySelector<HTMLElement>("[data-settings-page]")!;
			const toc = container.querySelector<HTMLElement>("[data-settings-toc]")!;
			const scrollToCalls: ScrollToOptions[] = [];
			let tocScrollLeft = 0;
			Object.defineProperties(page, {
				clientHeight: { value: 736, configurable: true },
				scrollHeight: { value: 2600, configurable: true },
				scrollTop: { value: 0, writable: true, configurable: true },
			});
			Object.defineProperties(toc, {
				clientWidth: { value: 358, configurable: true },
				scrollWidth: { value: 600, configurable: true },
				scrollLeft: { get: () => tocScrollLeft, set: (v: number) => { tocScrollLeft = v; }, configurable: true },
			});
			toc.scrollTo = vi.fn((arg: ScrollToOptions | number) => {
				if (typeof arg === "object" && arg) {
					scrollToCalls.push(arg);
					if (typeof arg.left === "number") tocScrollLeft = arg.left;
				}
			}) as unknown as typeof toc.scrollTo;
			page.getBoundingClientRect = () => rect(52, 736, 0, 390);
			toc.getBoundingClientRect = () => rect(52, 45, 16, 358);

			// Layout each TOC pill inside the 390px horizontal scroller.
			const pillStarts: Record<string, [number, number]> = {
				"settings-sec-model": [4, 86],
				"settings-sec-channels": [96, 74],
				"settings-sec-memory": [176, 86],
				"settings-sec-spend": [268, 86],
				"settings-sec-appearance": [360, 50],
				"settings-sec-nodes": [416, 86],
				"settings-sec-system": [508, 86],
			};
			for (const [id, [x, w]] of Object.entries(pillStarts)) {
				const pill = toc.querySelector<HTMLElement>(`[data-settings-toc-item="${id}"]`)!;
				pill.getBoundingClientRect = () => rect(60, 28, 16 + x - tocScrollLeft, w);
			}

			// Simulate scrolled to the very bottom where appearance passed top, while nodes & system remain below the top
			// threshold.
			const sectionTops: Record<string, number> = {
				"settings-sec-model": -1800,
				"settings-sec-channels": -1500,
				"settings-sec-memory": -1200,
				"settings-sec-spend": -700,
				"settings-sec-appearance": -120,
				"settings-sec-nodes": 220,
				"settings-sec-system": 340,
			};
			for (const [id, top] of Object.entries(sectionTops)) {
				document.getElementById(id)!.getBoundingClientRect = () => rect(top, 200);
			}

			page.scrollTop = 2600 - 736;
			act(() => {
				page.dispatchEvent(new Event("scroll"));
			});

			expect(toc.querySelector('[data-settings-toc-item="settings-sec-system"]')?.getAttribute(
				"aria-current")).toBe("location");
			expect(toc.querySelector('[data-settings-toc-item="settings-sec-appearance"]')?.getAttribute(
				"aria-current")).toBeNull();
			// Horizontal TOC scrolled right so the active "通知与数据" pill is fully visible inside [16, 374].
			expect(scrollToCalls.length).toBeGreaterThan(0);
			const sysPill = toc.querySelector<HTMLElement>('[data-settings-toc-item="settings-sec-system"]')!
				.getBoundingClientRect();
			expect(sysPill.right).toBeLessThanOrEqual(374);
			expect(sysPill.left).toBeGreaterThanOrEqual(16);

			// Scrolling back to the top restores highlight to the first section and scrolls TOC back left.
			for (const [id, top] of Object.entries({
				"settings-sec-model": 150,
				"settings-sec-channels": 400,
				"settings-sec-memory": 700,
				"settings-sec-spend": 1100,
				"settings-sec-appearance": 1500,
				"settings-sec-nodes": 1800,
				"settings-sec-system": 2000,
			})) {
				document.getElementById(id)!.getBoundingClientRect = () => rect(top, 200);
			}
			page.scrollTop = 0;
			act(() => {
				page.dispatchEvent(new Event("scroll"));
			});

			expect(toc.querySelector('[data-settings-toc-item="settings-sec-model"]')?.getAttribute(
				"aria-current")).toBe("location");
			const firstPill = toc.querySelector<HTMLElement>('[data-settings-toc-item="settings-sec-model"]')!
				.getBoundingClientRect();
			expect(firstPill.left).toBeGreaterThanOrEqual(16);
			expect(tocScrollLeft).toBe(0);
		});

		it(
			"calibrates mid-page scroll-spy against stuck TOC bottom, reveals clicked clipped pills via " +
				"scrollLeft fallback, and guards non-scrollable viewports",
			async () => {
			act(() => root.render(<SettingsPage showDesktopCapabilities fetchImpl={makeFetch()}
				spendCache={new ColdCache()} />));
			await flushUntil(() => container.querySelector("[data-settings-toc]") !== null);

			const page = container.querySelector<HTMLElement>("[data-settings-page]")!;
			const toc = container.querySelector<HTMLElement>("[data-settings-toc]")!;
			let tocScrollLeft = 0;
			Object.defineProperties(page, {
				clientHeight: { value: 900, configurable: true },
				scrollHeight: { value: 900, configurable: true },
				scrollTop: { value: 0, writable: true, configurable: true },
			});
			Object.defineProperties(toc, {
				clientWidth: { value: 358, configurable: true },
				scrollWidth: { value: 520, configurable: true },
				scrollLeft: { get: () => tocScrollLeft, set: (v: number) => { tocScrollLeft = v; }, configurable: true },
			});
			// Leave toc.scrollTo undefined (jsdom default) to verify scrollLeft assignment fallback.
			page.getBoundingClientRect = () => rect(0, 900, 0, 390);
			toc.getBoundingClientRect = () => rect(0, 45, 16, 358);

			// Non-scrollable page stays on first TOC item even though scrollTop + clientHeight === scrollHeight.
			for (const [id, top] of Object.entries({
				"settings-sec-model": 150,
				"settings-sec-channels": 200,
				"settings-sec-memory": 250,
				"settings-sec-spend": 350,
				"settings-sec-appearance": 450,
				"settings-sec-nodes": 550,
				"settings-sec-system": 650,
			})) {
				document.getElementById(id)!.getBoundingClientRect = () => rect(top, 80);
			}
			act(() => page.dispatchEvent(new Event("scroll")));
			expect(toc.querySelector('[data-settings-toc-item="settings-sec-model"]')?.getAttribute(
				"aria-current")).toBe("location");

			// Mid-page anchors land at scroll-mt-17 (68px from the top, 23px below the sticky TOC).
			Object.defineProperty(page, "scrollHeight", { value: 2600, configurable: true });
			page.scrollTop = 132;
			document.getElementById("settings-sec-model")!.getBoundingClientRect = () => rect(18, 50);
			document.getElementById("settings-sec-channels")!.getBoundingClientRect = () => rect(68, 50);
			act(() => page.dispatchEvent(new Event("scroll")));
			expect(toc.querySelector('[data-settings-toc-item="settings-sec-channels"]')?.getAttribute(
				"aria-current")).toBe("location");

			page.scrollTop = 900;
			for (const [id, top] of Object.entries({
				"settings-sec-model": -800,
				"settings-sec-channels": -550,
				"settings-sec-memory": -350,
				"settings-sec-spend": 68,
				"settings-sec-appearance": 420,
				"settings-sec-nodes": 700,
				"settings-sec-system": 900,
			})) {
				document.getElementById(id)!.getBoundingClientRect = () => rect(top, 200);
			}
			act(() => page.dispatchEvent(new Event("scroll")));
			expect(toc.querySelector('[data-settings-toc-item="settings-sec-spend"]')?.getAttribute(
				"aria-current")).toBe("location");

			// Clicking a partially clipped right-edge pill scrolls it fully into view via scrollLeft fallback.
			const nodesPill = toc.querySelector<HTMLAnchorElement>('[data-settings-toc-item="settings-sec-nodes"]')!;
			const nodesTarget = document.getElementById("settings-sec-nodes")!;
			nodesTarget.scrollIntoView = vi.fn();
			nodesPill.getBoundingClientRect = () => rect(8, 28, 16 + 336 - tocScrollLeft, 86);
			act(() => nodesPill.click());
			expect(nodesPill.getAttribute("aria-current")).toBe("location");
			expect(nodesPill.getBoundingClientRect().right).toBeLessThanOrEqual(374);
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

describe("Reopened onboarding wizard local model preservation", () => {
	describe("reopen onboarding wizard preserves saved LM Studio local model via refreshActiveRuntimeConfig", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			resetActiveRuntimeCacheForTest();
			localStorage.clear();
			if (typeof HTMLDialogElement !== "undefined") {
				HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
					this.setAttribute("open", "");
				});
				HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
					this.removeAttribute("open");
				});
			}
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => {
				root.unmount();
			});
			container.remove();
			resetActiveRuntimeCacheForTest();
			vi.restoreAllMocks();
		});

		it("forwards saved local model fields from refreshActiveRuntimeConfig and restores LM Studio 14b on modal reopen",
			async () => {
			const savedSettings = {
				onboardingCompleted: true,
				rootRuntime: "api",
				projectRuntime: "api",
				providerKind: "lmstudio",
				activeProviderKind: "custom",
				providerBaseUrl: "http://127.0.0.1:1234/v1",
				"model.root": "qwen3:14b",
				defaultModel: "qwen3:14b",
				workspaceDir: "/tmp/i5050-ws",
				"desktop.imports": {
					codingCliIds: [],
					modelRuntimeIds: ["rt-lmstudio"],
					mcpServerIds: [],
					gitRepoIds: [],
					browserProfileIds: [],
				},
			};
			const putPayloads: Record<string, unknown>[] = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const pathname = new URL(url, window.location.origin).pathname;
				const method = (init?.method ?? "GET").toUpperCase();
				if (pathname === "/api/settings" && method === "GET") {
					return jsonRes({ ok: true, settings: savedSettings });
				}
				if (pathname === "/api/settings" && method === "PUT") {
					const parsed = JSON.parse(String(init?.body)) as { settings: Record<string, unknown> };
					putPayloads.push(parsed.settings);
					return jsonRes({ ok: true, settings: parsed.settings });
				}
				if (pathname === "/api/settings/provider-keys" && method === "POST") {
					return jsonRes({ ok: true, staged: true, stagingId: "stg-i5050" });
				}
				if (pathname === "/api/onboarding/status") {
					return jsonRes({
						ok: true,
						onboardingCompleted: true,
						rootRuntime: "api",
						providerKind: "custom",
						activeProviderKind: "custom",
						providerBaseUrl: "http://127.0.0.1:1234/v1",
						defaultModel: "qwen3:14b",
						workspaceDir: "/tmp/i5050-ws",
						workspaceExists: true,
						workspaceValid: true,
					});
				}
				if (pathname === "/api/onboarding/local-tools") {
					return jsonRes({
						ok: true,
						codingClis: [],
						localModels: [
							{ id: "rt-ollama", runtime: "ollama", endpoint: "http://127.0.0.1:11434", reachable: true,
								models: [{ name: "qwen3:8b" }, { name: "qwen3:14b" }] },
							{ id: "rt-lmstudio", runtime: "lm_studio", endpoint: "http://127.0.0.1:1234", reachable: true,
								models: [{ name: "qwen3:8b" }, { name: "qwen3:14b" }] },
						],
					});
				}
				if (pathname === "/api/onboarding/verify-provider") {
					return jsonRes({
						ok: true,
						latencyMs: 12,
						verifiedBaseUrl: "http://127.0.0.1:1234/v1",
						models: ["qwen3:8b", "qwen3:14b"],
					});
				}
				if (pathname === "/api/nodes") return jsonRes({ ok: true, nodes: [] });
				if (pathname === "/healthz") return jsonRes({ ok: true });
				return jsonRes({ ok: true });
			});
			vi.stubGlobal("fetch", fetchImpl);

			const initialSettings = refreshActiveRuntimeConfig();
			const resolved = await initialSettings;
			expect(resolved?.["model.root"]).toBe("qwen3:14b");
			expect(resolved?.providerKind).toBe("lmstudio");
			expect(resolved?.rootRuntime).toBe("api");

			const bridge = createGatewayHostBridge({ fetchImpl: fetchImpl as unknown as typeof fetch });
			act(() => {
				root.render(
					<DesktopOnboardingModal
						open
						onClose={() => undefined}
						bridge={bridge}
						initialSettings={initialSettings}
					/>,
				);
			});

			await flushUntil(
				() => container.querySelector('[data-primary-engine-btn="rt-lmstudio"]')?.getAttribute("aria-checked") === "true",
			);
			expect(container.querySelector('[data-primary-engine-btn="rt-lmstudio"]')?.getAttribute(
				"aria-checked")).toBe("true");
			expect(container.querySelector('[data-primary-engine-btn="rt-ollama"]')?.getAttribute("aria-checked")).toBe("false");
			const lmSelect = container.querySelector<HTMLSelectElement>(
				'[data-local-model-row="rt-lmstudio"] [data-model-select="local_model"]');
			expect(lmSelect?.value).toBe("qwen3:14b");
			expect(Array.from(lmSelect?.options ?? []).find((o) => o.value === "qwen3:14b")?.textContent).toContain("当前默认");

			const verifyBtn = container.querySelector<HTMLButtonElement>("[data-onboarding-verify]");
			expect(verifyBtn).not.toBeNull();
			act(() => {
				verifyBtn?.click();
			});
			await flushUntil(() => putPayloads.length === 1);
			expect(putPayloads.length).toBe(1);
			expect((putPayloads[0]?.["desktop.imports"] as { modelRuntimeIds?: string[] })?.modelRuntimeIds)
				.toEqual(["rt-lmstudio"]);
			expect(putPayloads[0]?.["model.root"]).toBe("qwen3:14b");
			expect(putPayloads[0]?.providerKind).toBe("lmstudio");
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

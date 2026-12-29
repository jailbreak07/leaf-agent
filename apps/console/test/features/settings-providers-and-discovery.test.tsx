// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColdCache } from "@/data/cold-cache.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeStore } from "../helpers/fixtures.ts";
import Discovery from "@/features/settings/Discovery.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { setHintsEnabled } from "@/ui/ContextualHint.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";

describe("Multi-provider switching and custom model guards", () => {
	function setInput(el: HTMLInputElement, value: string): void {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	function setSelect(el: HTMLSelectElement, value: string): void {
		Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	describe("#5: SettingsPage multi-provider switching, custom model guard, no dual SSE, and loopback join UI", () => {
		let container: HTMLDivElement;
		let root: Root;
		let originalEventSource: typeof EventSource | undefined;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			delete (window as unknown as Record<string, unknown>).__TAURI__;
			delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
			delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_HOST__;
			delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
			originalEventSource = globalThis.EventSource;
			localStorage.clear();
			resetActiveRuntimeCacheForTest();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(async () => {
			await act(async () => {
				root.unmount();
			});
			container.remove();
			if (originalEventSource === undefined) {
				delete (globalThis as { EventSource?: typeof EventSource }).EventSource;
			} else {
				globalThis.EventSource = originalEventSource;
			}
			vi.restoreAllMocks();
		});

		it(
			"shows active provider badge, provides one-click activate button, preserves dirty top form " +
				"when saving/deleting inactive key, and avoids fake-save on custom model",
			async () => {
			let activeProvider = "openai";
			let rootModel = "";
			let providers: Array<{ provider: "openai" | "anthropic" | "gemini" | "custom"; configured: boolean;
				source: "env" | "provider-keys.json"; keyFingerprint?: string }> = [
				{ provider: "openai", configured: true, source: "env", keyFingerprint: "sk-o...1111" },
			];
			const putBodies: Array<Record<string, unknown>> = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({
						ok: true,
						settings: {
							rootRuntime: "api",
							projectRuntime: "api",
							activeProviderKind: activeProvider,
							providerKind: activeProvider,
							...(rootModel ? { "model.root": rootModel } : {}),
							reasoningEffort: "medium",
						},
						credentials: providers,
						models: [],
					});
				}
				if (url.endsWith("/api/settings") && method === "PUT") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
					const patch = body.settings ?? {};
					putBodies.push(patch);
					if (typeof patch.activeProviderKind === "string") {
						activeProvider = patch.activeProviderKind;
					}
					if (typeof patch["model.root"] === "string") {
						// Simulate Gateway rejecting unconfigured cross-vendor model
						if (patch["model.root"] === "gemini-2.5-pro" && activeProvider !== "gemini") {
							return jsonRes({ ok: false, error: '模型 "gemini-2.5-pro" 与当前默认 API 服务商（anthropic）不兼容' }, 400);
						}
						rootModel = patch["model.root"];
					}
					return jsonRes({
						ok: true,
						settings: {
							rootRuntime: patch.rootRuntime ?? "api",
							projectRuntime: patch.projectRuntime ?? "api",
							activeProviderKind: activeProvider,
							providerKind: activeProvider,
							...(rootModel ? { "model.root": rootModel } : {}),
							reasoningEffort: patch.reasoningEffort ?? "medium",
						},
						credentials: providers,
						models: [],
					});
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
					return jsonRes({ ok: true, providers });
				}
				if (url.endsWith("/api/settings/provider-keys") && (method === "POST" || method === "PUT")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as { provider: "anthropic" | "openai" |
						 "gemini" | "custom"; setAsRuntime?: boolean };
					providers = [
						...providers.filter((p) => p.provider !== body.provider),
						{ provider: body.provider, configured: true, source: "provider-keys.json", keyFingerprint: "sk-a...2222" },
					];
					if (body.setAsRuntime) activeProvider = body.provider;
					return jsonRes({ ok: true, providers });
				}
				if (url.endsWith("/api/onboarding/status")) {
					return jsonRes({ workspaceDir: "/tmp/ws", activeProviderKind: activeProvider, providerKind: activeProvider });
				}
				if (url.includes("/api/monitor/spend")) {
					return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
				}
				if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [{ id: "cli-codex", readiness: "ready" }] });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(() => container.querySelector('[data-provider-key-row="openai"]') !== null);

			// 1. OpenAI is shown as active default
			expect(container.querySelector('[data-provider-key-active="openai"]')?.textContent).toBe("当前默认");
			expect(container.querySelector('[data-provider-key-activate="openai"]')).toBeNull();

			// 2. Dirty top rootRuntime to codex-cli, then add Anthropic key with default setAsRuntime=false
			act(() => {
				container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')!.click();
			});
			expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.getAttribute(
				"aria-pressed")).toBe("true");

			act(() => {
				setSelect(container.querySelector<HTMLSelectElement>('[data-provider-key-input="provider"]')!, "anthropic");
			});
			act(() => {
				setInput(container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!, "sk-ant-" + "test-9999");
			});
			await act(async () => {
				container.querySelector<HTMLFormElement>("[data-provider-key-form]")!.dispatchEvent(new Event(
					"submit", { bubbles: true, cancelable: true }));
			});
			await flushUntil(() => container.querySelector('[data-provider-key-row="anthropic"]') !== null);

			// Top dirty codex-cli selection MUST NOT be wiped by saving an inactive provider key!
			expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.getAttribute(
				"aria-pressed")).toBe("true");
			// Anthropic row shows "设为默认" button while OpenAI remains active
			expect(container.querySelector('[data-provider-key-active="openai"]')).not.toBeNull();
			expect(container.querySelector('[data-provider-key-activate="anthropic"]')).not.toBeNull();

			// 3. Switch back to API runtime and enter custom model claude-sonnet-4-6 while activeProvider is still openai
			act(() => {
				container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:api"]')!.click();
			});
			act(() => {
				setSelect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!,
					"__leaf_custom_model__");
			});
			await flushUntil(() => container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]') !==
				null);
			act(() => {
				setInput(container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]')!,
					"claude-sonnet-4-6");
			});
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-saved]") !== null);

			// Must have passed activeProviderKind: "anthropic" and preserved claude-sonnet-4-6
			const lastPut = putBodies[putBodies.length - 1]!;
			expect(lastPut["model.root"]).toBe("claude-sonnet-4-6");
			expect(lastPut.activeProviderKind).toBe("anthropic");
			expect(container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]')
				?.value).toBe("claude-sonnet-4-6");
			expect(container.querySelector('[data-provider-key-active="anthropic"]')).not.toBeNull();

			// 4. Entering an unconfigured vendor model (gemini-2.5-pro) fails with error, never fake-saves
			act(() => {
				setInput(container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]')!, "gemini-2.5-pro");
			});
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-error]") !== null);
			expect(container.querySelector("[data-settings-saved]")).toBeNull();
			expect(container.querySelector("[data-settings-error]")?.textContent).toContain("不兼容");

			// 5. Clicking "设为默认" on OpenAI activates OpenAI cleanly
			act(() => {
				container.querySelector<HTMLButtonElement>('[data-provider-key-activate="openai"]')!.click();
			});
			await flushUntil(() => container.querySelector('[data-provider-key-active="openai"]') !== null);
			expect(putBodies[putBodies.length - 1]).toMatchObject({
				activeProviderKind: "openai",
				providerKind: "openai",
				rootRuntime: "api",
				projectRuntime: "api",
			});
		});

		it(
			"expanding NodePairing or DesktopCapabilities does NOT spawn secondary SSE, preserves top " +
				"form error, and exposes loopback join section",
			async () => {
			let bootstrapCalls = 0;
			const createdEs: unknown[] = [];
			class TrackingEventSource {
				constructor() {
					createdEs.push(this);
				}
				addEventListener() {}
				close() {}
			}
			globalThis.EventSource = TrackingEventSource as unknown as typeof EventSource;

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.endsWith("/api/bootstrap")) {
					bootstrapCalls += 1;
					return jsonRes({ seq: 1, epoch: "ep-r74" });
				}
				if (url.endsWith("/api/settings")) {
					return jsonRes({ ok: true, settings: { rootRuntime: "api", projectRuntime: "api" }, models: ["gpt-4.1"] });
				}
				if (url.endsWith("/api/nodes")) {
					return jsonRes({
						ok: true,
						nodes: [],
						network: {
							bindHost: "127.0.0.1",
							port: 13425,
							isLoopback: true,
							requireAuth: false,
							lanAddresses: ["192.168.1.10"],
							persistedLanEnabled: false,
							hasPersistedPassphrase: false,
							restartRequired: false,
						},
						remoteNode: null,
					});
				}
				if (url.endsWith("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
					mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
				if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<SettingsPage showDesktopCapabilities={true} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(() => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')
				?.disabled === false);

			// Trigger validation error in top form (compactAtTokens = 100)
			act(() => {
				container.querySelector<HTMLElement>("[data-settings-advanced-toggle]")!.click();
			});
			act(() => {
				setInput(container.querySelector<HTMLInputElement>('[data-setting-input="compactAtTokens"]')!, "100");
			});
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-error]") !== null);

			// Expand Node Pairing drawer
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-toggle-node-pairing]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-node-join-section]") !== null);

			// Loopback browser MUST see "作为子节点加入另一台电脑"
			expect(container.querySelector("[data-node-join-section]")?.textContent).toContain("作为子节点加入另一台电脑");
			// Zero secondary /api/bootstrap or EventSource spawned
			expect(bootstrapCalls).toBe(0);
			expect(createdEs.length).toBe(0);
			// Top form error MUST remain intact
			expect(container.querySelector("[data-settings-error]")).not.toBeNull();

			// Expand Desktop Capabilities drawer too
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-capabilities-drawer] .ldk-wizard") !== null);
			expect(bootstrapCalls).toBe(0);
			expect(createdEs.length).toBe(0);
			expect(container.querySelector("[data-settings-error]")).not.toBeNull();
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

describe("Discovery consent, receiver display, and scan retry", () => {
	const plan = { receiver: "codex-cli", model: "codex-cli/gpt-5", sources: [
		{ id: "workspace", label: "当前工作区", dir: "/work" },
		{ id: "repo:desktop", label: "Desktop", dir: "/Users/dev/Desktop", kind: "repo" },
		{ id: "repo:other", label: "Projects", dir: "/Users/dev/Projects", kind: "repo" },
		{ id: "agy", label: "Antigravity CLI", dir: "/home/dev/.gemini", kind: "agent" },
	] };

	const request = vi.fn(async (_url: string, init: RequestInit) => Response.json(init.method ===
		"GET" ? plan : { empty: true }));

	const close = vi.fn();

	let root: ReturnType<typeof createRoot>;

	const host = document.createElement("div");

	const button = (name: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === name)!;

	const click = (name: string) => act(async () => button(name).click());

	const mount = () => act(async () => root.render(<><Discovery close={close} /><ToastHost /></>));

	const body = () => JSON.parse(String(request.mock.calls.at(-1)![1].body));

	beforeEach(() => {
		vi.stubGlobal("fetch", request);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		document.body.append(host);
		root = createRoot(host);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		host.remove();
		localStorage.clear();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	it("renders the actual receiver, per-source consent, macOS hint and neutral empty result", async () => {
		vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
		await mount();
		expect(host.textContent).toContain("仅向 Codex · gpt-5 发送");
		const notice = [...host.querySelectorAll("p")].find(p => p.textContent.includes("仅向"))!.textContent;
		expect(notice.match(/。/g)).toHaveLength(2);
		expect(notice).toContain("只读不改");
		expect(notice).not.toContain("找待办");
		expect(host.textContent).toContain("Antigravity（反重力）");
		expect(host.querySelector("[data-first-run-intro]")).toBeNull();
		expect(host.textContent).toContain("回复编号或点名项目");
		expect(host.textContent).toContain("首次读取桌面");
		await click("取消全选");
		expect(button("开始盘点").disabled).toBe(true);
		await click("全部选中");
		await act(async () => host.querySelector<HTMLInputElement>("details input")!.click());
		expect(host.textContent).not.toContain("首次读取桌面");
		expect(host.textContent).toContain("已选 1/2");
		await click("开始盘点");
		expect(body()).toEqual({ plan, selected: ["workspace", "repo:other", "agy"] });
		expect(close).toHaveBeenCalledOnce();
		expect(host.querySelector('[role="alert"]')).toBeNull();
		expect(document.body.textContent).toContain("所选目录暂无近两周未收尾记录，已进入主对话");
	});

	it.each([false, true])("skips with an explicit empty selection even on network failure (%s)", async failed => {
		await mount();
		if (failed) request.mockRejectedValueOnce(new Error());
		await click("不扫描，直接对话");
		expect(body()).toEqual({ plan, selected: [] });
		expect(close).toHaveBeenCalledOnce();
		expect(host.querySelector('[role="alert"]')).toBeNull();
	});

	it("shows backend gaps only for empty scans and allows retry", async () => {
		await mount();
		request.mockResolvedValueOnce(Response.json({ empty: true, gaps: ["Desktop 权限不足"] }));
		await click("开始盘点");
		expect(host.textContent).toContain("Desktop 权限不足");
		expect(close).not.toHaveBeenCalled();
		request.mockResolvedValueOnce(Response.json({ empty: false, gaps: ["Desktop 权限不足"] }));
		await click("重试");
		expect(close).toHaveBeenCalledOnce();
	});

	it("keeps a clean-machine discovery modal neutral when there are zero sources", async () => {
		const onChat = vi.fn();
		request.mockResolvedValueOnce(Response.json({ ...plan, sources: [] }));
		await act(async () => root.render(<><Discovery close={close} onChat={onChat} /><ToastHost /></>));
		expect(host.querySelector("dialog")).not.toBeNull();
		expect(host.querySelector("input")).toBeNull();
		expect(host.querySelector('[role="alert"]')).toBeNull();
		expect(close).not.toHaveBeenCalled();
		expect(onChat).not.toHaveBeenCalled();
	});

	it("allows retry after load and scan errors and keeps skip available", async () => {
		request.mockRejectedValueOnce(new Error("invalid response"));
		await mount();
		expect(host.textContent).toContain("自动探索设置未能同步，请稍后重试");
		await click("重试");
		request.mockResolvedValueOnce(Response.json({ ok: true }));
		await click("开始盘点");
		expect(close).not.toHaveBeenCalled();
		request.mockResolvedValueOnce(Response.json({ code: "DISCOVERY_FAILED", error: "IPC unavailable" }, { status: 500 }));
		await click("开始盘点");
		expect(host.textContent).toContain("自动探索设置未能同步，请稍后重试");
		await click("不扫描，直接对话");
		expect(close).toHaveBeenCalledOnce();
	});

	it("honors dismissal for the current window if storage is full", async () => {
		const store = makeStore();
		await act(async () => root.render(<ChatPane store={store} onOpenDiscovery={vi.fn()} />));
		const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
		await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click());
		expect(host.querySelector("[data-open-discovery]")).toBeNull();
		write.mockRestore();
		act(() => setHintsEnabled("reset"));
		expect(host.querySelector("[data-open-discovery]")).not.toBeNull();
	});

	it.each([false, true])("keeps the main-chat hint until an approved scan succeeds (empty=%s)", async empty => {
		const store = makeStore(), open = vi.fn();
		const chat = <ChatPane store={store} onOpenDiscovery={open} />;
		const withDialog = () => act(async () => root.render(<>{chat}<Discovery close={close} /></>));
		const hint = () => host.querySelector("[data-open-discovery]");
		await withDialog();
		expect(hint()).not.toBeNull();
		request.mockRejectedValueOnce(new Error("offline"));
		await click("开始盘点");
		expect(hint()).not.toBeNull();
		request.mockResolvedValueOnce(Response.json({ empty: true, gaps: ["权限不足"] }));
		await click("开始盘点");
		expect(hint()).not.toBeNull();
		request.mockResolvedValueOnce(Response.json({ empty, gaps: [] }));
		await click("重试");
		expect(hint()).toBeNull();
		await act(async () => root.render(<ChatPane key="reload" store={store} onOpenDiscovery={open} />));
		expect(hint()).toBeNull();
		act(() => setHintsEnabled("reset"));
		expect(hint()).not.toBeNull();
	});

	it.each(["ok", "network-error", "empty-sources", "load-error"] as const)(
		"skipping or empty-sources marks scanned done so main-chat banner does not revive on first message (%s)",
		async mode => {
			const store = makeStore(), open = vi.fn();
			const hint = () => host.querySelector("[data-open-discovery]");
			if (mode === "empty-sources") request.mockResolvedValueOnce(Response.json({ ...plan, sources: [] }));
			else if (mode === "load-error") request.mockRejectedValueOnce(new Error("load failed"));
			await act(async () => root.render(<><ChatPane store={store} onOpenDiscovery={open} /><Discovery
				close={close} /></>));
			if (mode === "empty-sources") {
				expect(host.querySelector("dialog")).not.toBeNull();
				expect(close).not.toHaveBeenCalled();
				expect(hint()).not.toBeNull();
			} else {
				expect(hint()).not.toBeNull();
				if (mode === "network-error") request.mockRejectedValueOnce(new Error("skip failed"));
				await click("不扫描，直接对话");
				expect(close).toHaveBeenCalledOnce();
				expect(hint()).toBeNull();
			}
			// First user message in main chat and reload must not revive the scan banner; explicit hint reset restores it
			await act(async () => root.render(<ChatPane store={store} onOpenDiscovery={open} messages={[
				{ id: "inbox:1", seq: 1, threadId: "main", role: "user", senderId: "user", text: "你好",
					createdAt: 1_700_000_000_000 }]} />));
			if (mode === "empty-sources") expect(hint()).not.toBeNull(); else expect(hint()).toBeNull();
			await act(async () => root.render(<ChatPane key="reload" store={store} onOpenDiscovery={open} />));
			if (mode === "empty-sources") expect(hint()).not.toBeNull(); else expect(hint()).toBeNull();
			act(() => setHintsEnabled("reset"));
			expect(hint()).not.toBeNull();
		},
	);

	it("dismissing the dialog marks discovery complete", async () => {
		const store = makeStore(), open = vi.fn();
		const hint = () => host.querySelector("[data-open-discovery]");
		await act(async () => root.render(<><ChatPane store={store} onOpenDiscovery={open} /><Discovery close={close} /></>));
		expect(hint()).not.toBeNull();
		act(() => { host.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })); });
		expect(close).toHaveBeenCalledOnce();
		expect(hint()).toBeNull();
	});

	it("keeps skip dismissible and shows skip copy instead of scanning while POST selected: is pending", async () => {
		await mount();
		let resolveSkip!: (res: Response) => void;
		request.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveSkip = resolve; }));
		act(() => { button("不扫描，直接对话").click(); });
		expect(host.textContent).toContain("正在进入对话…");
		expect(host.textContent).not.toContain("正在盘点…");
		expect(button("开始盘点").getAttribute("aria-busy")).toBeNull();
		expect(button("正在进入对话…").getAttribute("aria-busy")).toBe("true");
		const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
		expect(closeBtn).not.toBeNull();
		act(() => { host.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })); });
		expect(close).toHaveBeenCalledOnce();
		await act(async () => { resolveSkip(Response.json({ empty: true })); });
		expect(close).toHaveBeenCalledOnce();
	});

	it("refreshes stale plan on 400 instead of resubmitting the old model and surfaces 409 budget errors", async () => {
		const oldPlan = { ...plan, model: "codex-cli/gpt-5.2" };
		const newPlan = { ...plan, model: "codex-cli/gpt-5.4" };
		request.mockResolvedValueOnce(Response.json(oldPlan));
		await mount();
		expect(host.textContent).toContain("仅向 Codex · gpt-5.2 发送");
		await act(async () => host.querySelector<HTMLInputElement>("details input")!.click());
		expect(host.textContent).toContain("已选 1/2");

		// 409 over-budget surfaces backend reason instead of generic fallback
		request.mockResolvedValueOnce(Response.json({ ok: false, code: "WORKSPACE_BUDGET_EXCEEDED",
			error: "已达每日预算上限（$1.00 / $1.00）" }, { status: 409 }));
		request.mockResolvedValueOnce(Response.json(oldPlan));
		await click("开始盘点");
		expect(host.querySelector('[role="alert"]')?.textContent).toContain("已达每日预算上限");
		expect(close).not.toHaveBeenCalled();

		// 409 with a newer plan on refresh immediately updates the displayed model instead of staying stuck on oldPlan
		const midPlan = { ...plan, model: "codex-cli/gpt-5.3" };
		request.mockResolvedValueOnce(Response.json({ ok: false, code: "WORKSPACE_BUDGET_EXCEEDED",
			error: "已达每日预算上限" }, { status: 409 }));
		request.mockResolvedValueOnce(Response.json(midPlan));
		await click("开始盘点");
		expect(host.textContent).toContain("仅向 Codex · gpt-5.3 发送");
		expect(host.querySelector('[role="alert"]')?.textContent).toContain("已更新");

		// 400 stale plan auto-refreshes to the latest model, preserves selection, and requires re-confirmation
		request.mockResolvedValueOnce(Response.json({ ok: false, code: "BAD_REQUEST", error: "请重新核对模型与范围" },
			{ status: 400 }));
		request.mockResolvedValueOnce(Response.json(newPlan));
		await click("开始盘点");
		expect(close).not.toHaveBeenCalled();
		expect(host.textContent).toContain("仅向 Codex · gpt-5.4 发送");
		expect(host.textContent).toContain("已选 1/2");
		expect(host.querySelector('[role="alert"]')?.textContent).toContain("已更新");

		// Next approval submits the refreshed plan (gpt-5.4), not the stale gpt-5.2 plan
		request.mockResolvedValueOnce(Response.json({ empty: false }));
		await click("开始盘点");
		expect(body()).toEqual({ plan: newPlan, selected: ["workspace", "repo:other", "agy"] });
		expect(close).toHaveBeenCalledOnce();
	});

	it("clears stale plan when 400 refresh fails so user cannot keep submitting old plan", async () => {
		request.mockResolvedValueOnce(Response.json(plan));
		await mount();
		request.mockResolvedValueOnce(Response.json({ ok: false, code: "BAD_REQUEST", error: "请重新核对模型与范围" },
			{ status: 400 }));
		request.mockResolvedValueOnce(Response.json({ ok: false, code: "CONFLICT", error: "请先确认模型和接收服务" }, { status: 409 }));
		await click("开始盘点");
		expect(host.querySelector('[role="alert"]')?.textContent).toContain("请先确认模型和接收服务");
		expect(button("开始盘点")).toBeUndefined();
		const refreshed = { ...plan, model: "codex-cli/gpt-5.4" };
		request.mockResolvedValueOnce(Response.json(refreshed));
		await click("重试");
		expect(host.textContent).toContain("仅向 Codex · gpt-5.4 发送");
		request.mockResolvedValueOnce(Response.json({ empty: false }));
		await click("开始盘点");
		expect(body()).toEqual({ plan: refreshed, selected: ["workspace", "repo:desktop", "repo:other", "agy"] });
		expect(close).toHaveBeenCalledOnce();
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

// @vitest-environment jsdom
import type { WireMessage } from "@/core/protocol/types.ts";
import { isMacOsTauriDesktop } from "@/core/state/platform.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatHeaderBar } from "@/features/chat/ChatHeaderBar.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import {
	publishActiveRuntimeConfig,
	publishOnboardingRuntime,
	refreshActiveRuntimeConfig,
	resetActiveRuntimeCacheForTest,
} from "@/data/active-runtime.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { TopBar } from "@/features/workbench/TopBar.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue, jsonRes as makeJsonResponse } from "../helpers/fixtures.ts";
import { flushLazy, flushMicrotasks } from "../helpers/dom.ts";

describe("Real-Mac Bugs 3 & 4: Active runtime/model badge in chat, clearer Settings copy, and alert switch action",
	() => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		resetActiveRuntimeCacheForTest();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetActiveRuntimeCacheForTest();
	});

	it("expands runtime details in place and navigates only on an explicit settings action", async () => {
		const onOpenSettings = vi.fn();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).endsWith("/api/onboarding/cli-models")) return makeJsonResponse({
				ok: true, cliId: "cli-antigravity", authState: "authenticated", source: "live",
				accountUsage: { rateLimited: false, windows: [{ label: "Weekly Limit", usedRatio: 0.4 }] },
			});
			if (String(input).includes("/api/settings")) {
				return makeJsonResponse({
					ok: true,
					settings: {
						rootRuntime: "agy-cli",
						projectRuntime: "agy-cli", workspaceDir: "/home/test/LeafAgent",
						"model.root": "",
					},
				});
			}
			return makeJsonResponse({ ok: true });
		}) as unknown as typeof fetch;

		const store = new SyncStore();
		act(() => {
			root.render(
				<ChatPane
					store={store}
					messages={[]}
					fetchImpl={fetchImpl}
					onOpenSettings={onOpenSettings}
				/>,
			);
		});
		await flushMicrotasks();

		const badge = container.querySelector<HTMLButtonElement>("[data-active-runtime-badge]");
		expect(badge).not.toBeNull();
		expect(badge?.getAttribute("data-runtime-mode")).toBe("agy-cli");
		expect(badge?.textContent).toContain("Antigravity CLI · 默认模型");
		expect(badge?.textContent).toContain("LeafAgent");
		expect(document.querySelector('[data-contextual-hint="workspace"]')?.textContent).toContain(
			"当前模型与工作区点击可原地切换模型与思考档位；本地任务默认沿用本机命令行权限运行，并行改代码时可按需开启隔离分支。");
		expect(document.activeElement).toBe(document.body);

		expect(badge?.title).not.toContain("剩余");
		await act(async () => { badge?.focus(); });
		expect(badge?.title).toContain("Weekly Limit 剩余 60%");
		act(() => {
			badge?.click();
		});
		expect(onOpenSettings).not.toHaveBeenCalled();
		expect(badge?.getAttribute("aria-expanded")).toBe("true");
		const panel = document.querySelector("[data-runtime-popover]");
		expect(panel?.textContent).toContain("Antigravity CLI · 默认模型");
		expect(panel?.textContent).toContain("/home/test/LeafAgent");
		expect(panel?.textContent).toContain("Weekly Limit 剩余 60%");
		await flushLazy(() => !!panel?.querySelector('[role="group"][aria-label="默认模型"]'));
		expect(panel?.querySelector('[role="group"][aria-label="默认模型"]')).toBeTruthy();
		expect(document.querySelector("[data-runtime-popover]")).toBe(panel);
		const settings = panel?.querySelector<HTMLButtonElement>("[data-more-settings]");
		expect(settings?.textContent).toContain("设置");
		act(() => settings!.click());
		expect(onOpenSettings).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-runtime-popover]")).toBeNull();
		await act(async () => root.render(<ChatPane key="reload" store={store} messages={[]}
			fetchImpl={fetchImpl} onOpenSettings={onOpenSettings} />));
		expect(document.querySelector('[data-contextual-hint="workspace"]')).toBeNull();
	});

	it("renders explicit model name for Claude Code runtime in main chat badge", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/api/settings")) {
				return makeJsonResponse({
					ok: true,
					settings: {
						rootRuntime: "claude-cli",
						"model.root": "claude/claude-sonnet-4-5",
					},
				});
			}
			return makeJsonResponse({ ok: true });
		}) as unknown as typeof fetch;

		const store = new SyncStore();
		act(() => {
			root.render(<ChatPane store={store} messages={[]} fetchImpl={fetchImpl} onOpenSettings={() => {}} />);
		});
		await flushMicrotasks();

		const badge = container.querySelector<HTMLElement>("[data-active-runtime-badge]");
		expect(badge?.getAttribute("data-runtime-mode")).toBe("claude-cli");
		expect(badge?.textContent).toContain("Claude Code · claude-sonnet-4-5");
	});

	it(
		"shows cleaner SettingsPage IA without server jargon, folds expert knobs into collapsed " +
			"advanced section, and maps raw 'default' spend label",
		async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/api/settings")) {
				return makeJsonResponse({
					ok: true,
					models: [],
					settings: {
						rootRuntime: "agy-cli",
						projectRuntime: "opencode",
					},
				});
			}
			if (String(input).includes("/api/monitor/spend")) {
				return makeJsonResponse({
					window: "24h",
					totalUsd: 1.25,
					pools: [],
					breakdown: [{ id: "root", label: "Leaf Agent", amountUsd: 1.25, sharePct: 100 }],
					destinations: [{ id: "d-default", name: "default", amountUsd: 1.25, sharePct: 100, runs: 3 }],
				});
			}
			return makeJsonResponse({ ok: true });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushMicrotasks();

		// Zero server jargon in local/desktop settings
		expect(container.textContent).not.toContain("服务器级");
		expect(container.textContent).not.toContain("由服务器决定");

		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		expect(rootSelect.options[0]?.textContent).toBe("跟随默认");
		expect(container.querySelector('[data-runtime-option="rootRuntime:agy-cli"]')?.getAttribute(
			"aria-pressed")).toBe("true");
		expect(container.querySelector('[data-runtime-option="projectRuntime:opencode"]')?.getAttribute(
			"aria-pressed")).toBe("true");
		expect(container.querySelector('[data-runtime-option="projectRuntime:devin"]')).not.toBeNull();

		// Expert knobs stay folded inside <details data-settings-advanced> by default
		const advanced = container.querySelector<HTMLDetailsElement>("[data-settings-advanced]");
		expect(advanced).not.toBeNull();
		expect(advanced?.open).toBe(false);
		expect(advanced?.querySelector('[data-setting-select="model.project"]')).toBeNull();
		expect(advanced?.querySelector('[data-setting-select="worker"]')).not.toBeNull();
		expect(advanced?.querySelector('[data-setting-input="compactAtTokens"]')).not.toBeNull();

		// Spend card replaces raw 'default' with friendly label
		const spendDest = container.querySelector('[data-spend-destination="d-default"]');
		expect(spendDest?.textContent).toContain("默认模型");
		expect(spendDest?.textContent).not.toContain("default");
	});

	it("shows saved CLI and model while settings are still loading, then reconciles", async () => {
		publishActiveRuntimeConfig({ settings: { rootRuntime: "api" } });
		const store = new SyncStore();
		act(() => root.render(<ChatPane store={store} messages={[]} />));
		const badge = () => container.querySelector("[data-active-runtime-badge]")?.textContent;
		expect(badge()).toContain("API");
		let finish!: (res: Response) => void;
		vi.stubGlobal("fetch", () => new Promise<Response>(resolve => { finish = resolve; }));
		try {
			const pending = refreshActiveRuntimeConfig();
			act(() => publishOnboardingRuntime({ rootRuntime: "agy-cli", configuredModels: ["agy/gemini-pro"],
				providerKind: null }));
			expect(badge()).toContain("Antigravity CLI");
			expect(badge()).toContain("gemini-pro");
			await act(async () => {
				finish(makeJsonResponse({ settings: { rootRuntime: "agy-cli", "model.root": "agy/gemini-flash" } }));
				await pending;
			});
			expect(badge()).toContain("gemini-flash");
		} finally { vi.unstubAllGlobals(); }
	});

	it.each([
		["pinned_node_offline", "指定协作设备当前离线", "查看协作设备"],
		["remote_cas_workdir_error", "工作目录不存在或无法访问", "检查工作目录"],
		["codex_cli_rate_limited_429", "当前工具触发限流冷却", "更换工具"],
		["auth_required", "登录状态已过期，需重新登录", "重新登录"],
	])("shows the reason once and the same action before and after expanding %s", async (code, reason, action) => {
		const message: WireMessage = { id: "alert", threadId: "main", role: "system", kind: "alert", senderId: "root",
			text: "codex:default " + code, createdAt: Date.now(), meta: { reason: code } };
		const open = vi.fn();
		const button = () => container.querySelector<HTMLButtonElement>("[data-alert-open-settings]")!;
		act(() => root.render(<ChatPane store={new SyncStore()} messages={[message]} onOpenSettings={open}
			fetchImpl={async () => makeJsonResponse({})} />));
		expect(button().textContent).toBe(action);
		act(() => container.querySelector<HTMLButtonElement>("[data-notice-group] > button")!.click());
		await flushLazy();
		const text = container.querySelector("[data-system-notice]")!.textContent!;
		expect(text).not.toContain(code);
		expect(text).not.toContain(":default");
		expect(text.split(reason)).toHaveLength(2);
		expect(button().textContent).toBe(action);
		act(() => button().click());
		expect(open).toHaveBeenCalledOnce();
	});

	it("renders a quick '更换工具' button on runtime CLI failure alert cards", async () => {
		const onOpenSettings = vi.fn();
		const store = new SyncStore();
		const alertMsg: WireMessage = {
			id: "m-alert-1",
			threadId: "main",
			role: "system",
			kind: "alert",
			senderId: "root",
			senderName: "系统告警",
			text: "ALERT: Turn retry exhausted for agent1 after 3/3 attempts (reason: claude_cli_exit_code:1).",
			createdAt: Date.now(),
			meta: { event: "turn.retry_exhausted", reason: "agy_cli_exit_code:1",
				detail: "Refusing linked or invalid\nagy login directory" },
		};

		act(() => {
			root.render(
				<ChatPane
					store={store}
					messages={[alertMsg]}
					fetchImpl={vi.fn(async () => makeJsonResponse({ ok: true, settings: {
						rootRuntime: "claude-cli" } })) as unknown as typeof fetch}
					onOpenSettings={onOpenSettings}
				/>,
			);
		});
		await flushMicrotasks();

		// Collapsed NoticeGroup immediately exposes quick "更换工具" action
		const switchBtnCollapsed = container.querySelector<HTMLButtonElement>("[data-alert-open-settings]");
		expect(switchBtnCollapsed).not.toBeNull();
		expect(switchBtnCollapsed?.textContent).toContain("更换工具");

		act(() => {
			switchBtnCollapsed?.click();
		});
		expect(onOpenSettings).toHaveBeenCalledTimes(1);

		// Expanding the NoticeGroup renders the full alert card with the action button inside it
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-notice-group] > button")?.click();
		});
		const expandedBtn = container.querySelector<HTMLButtonElement>("[data-system-notice] [data-alert-open-settings]");
		expect(expandedBtn).not.toBeNull();
		expect(container.querySelector("[data-system-notice]")?.textContent).toContain(
			"原因：Refusing linked or invalid agy login directory");
		act(() => {
			expandedBtn?.click();
		});
		expect(onOpenSettings).toHaveBeenCalledTimes(2);
	});

	it("unlocks model choices on the main tab while the issue stays selected", async () => {
		const store = new SyncStore(), issue = makeIssue();
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		const settings = { rootRuntime: "api", "model.root": "gpt-4o" };
		publishActiveRuntimeConfig({ settings });
		const fetchImpl = async () => makeJsonResponse({ ok: true, settings, models: ["gpt-4o"] });
		act(() => root.render(<ChatPane store={store} issueId={issue.id} messages={[]} dockedTabs
			fetchImpl={fetchImpl} onOpenSettings={() => {}} />));
		await flushLazy(() => !!container.querySelector("[data-active-runtime-badge]"));
		const click = async (selector: string) => {
			await flushLazy(() => !!container.querySelector<HTMLButtonElement>(selector));
			await act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); });
		};
		await click("[data-active-runtime-badge]");
		await flushMicrotasks();
		expect(document.querySelector("[data-quick-model]")).toBeNull();
		await click("[data-active-runtime-badge]");
		await click('[data-chat-tab="main"]');
		await click("[data-active-runtime-badge]");
		await flushLazy(() => !!document.querySelector("[data-quick-model]"));
		expect(document.querySelector('[data-quick-model="gpt-4o"]')).toBeTruthy();
	});

	it("shows root model on root-assigned and unassigned issues, and worker/explicit model on worker-assigned issues",
		() => {
		const BASE_TS = Date.UTC(2026, 11, 20, 22, 55, 0);
		publishActiveRuntimeConfig({
			settings: {
				rootRuntime: "api",
				projectRuntime: "api",
				"model.root": "gpt-4o",
				"model.project": "gpt-4.1",
			},
		});

		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				epoch: "ep-i4627",
				serverTime: BASE_TS,
				actors: [
					{ id: "agent1", name: "Master", kind: "root", status: "idle", model: "gpt-4o", updatedAt: BASE_TS },
					{ id: "worker-default", name: "Worker Default", kind: "worker", status: "running",
						issueId: "I4627-W1", updatedAt: BASE_TS },
					{ id: "worker-explicit", name: "Worker Explicit", kind: "worker", status: "running",
						issueId: "I4627-W2", model: "claude/claude-sonnet-4-5", updatedAt: BASE_TS },
					{ id: "worker-exited", name: "Worker Exited", kind: "worker", status: "exited", issueId: "I4627-EX",
						model: "gpt-4.1-mini", updatedAt: BASE_TS },
				],
				openIssues: [
					makeIssue({ id: "I4627-ROOT", title: "交给 Leaf 做", status: "doing", assigneeId: "agent1", updatedAt: BASE_TS }),
					makeIssue({ id: "I4627-UNASSIGNED", title: "先记下来", status: "todo", assigneeId: null, updatedAt: BASE_TS }),
					makeIssue({ id: "I4627-W1", title: "后台默认模型工单", status: "doing", assigneeId: "worker-default",
						updatedAt: BASE_TS }),
					makeIssue({ id: "I4627-W2", title: "指定模型工单", status: "doing", assigneeId: "worker-explicit", updatedAt: BASE_TS }),
					makeIssue({ id: "I4627-EX", title: "已退出 Worker 回退工单", status: "doing", assigneeId: "worker-exited",
						updatedAt: BASE_TS }),
				],
			}),
		);

		const readBadge = () => container.querySelector<HTMLElement>("[data-active-runtime-badge]");

		// 1. Root-assigned issue -> root model (gpt-4o), NOT background projectModel (gpt-4.1)
		act(() => {
			root.render(<ChatPane store={store} issueId="I4627-ROOT" messages={[]} onOpenSettings={() => {}} />);
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("api");
		expect(readBadge()?.textContent).toContain("API · gpt-4o");

		// 2. Unassigned issue -> root model (gpt-4o)
		act(() => {
			root.render(<ChatPane store={store} issueId="I4627-UNASSIGNED" messages={[]} onOpenSettings={() => {}} />);
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("api");
		expect(readBadge()?.textContent).toContain("API · gpt-4o");

		// 3. Unassigned issue even before actors hydrate -> root model (gpt-4o)
		const emptyStore = new SyncStore();
		act(() => {
			root.render(
				<ChatPane
					store={emptyStore}
					selectedIssue={makeIssue({ id: "I4627-EMPTY", title: "未指派工单", status: "todo", assigneeId: null,
						updatedAt: BASE_TS })}
					messages={[]}
					onOpenSettings={() => {}}
				/>,
			);
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("api");
		expect(readBadge()?.textContent).toContain("API · gpt-4o");

		// 4. Worker-assigned issue without explicit actor model -> fallback legacy model.project (gpt-4.1) when worker
		// is unset, NOT rootActor.model (gpt-4o)
		act(() => {
			root.render(<ChatPane store={store} issueId="I4627-W1" messages={[]} dockedTabs onOpenSettings={() => {}} />);
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("api");
		expect(readBadge()?.textContent).toBe("gpt-4.1");
		expect(readBadge()?.getAttribute("title")).toContain("正在使用 API · gpt-4.1");

		// 4b. : settings.worker takes priority over legacy model.project (and works standalone without model.project)
		act(() => {
			publishActiveRuntimeConfig({
				settings: {
					rootRuntime: "api",
					projectRuntime: "api",
					"model.root": "gpt-4o",
					"model.project": "gpt-4.1",
					worker: "gpt-5.4-mini",
				},
			});
		});
		expect(readBadge()?.textContent).toBe("gpt-5.4-mini");
		expect(readBadge()?.getAttribute("title")).toContain("正在使用 API · gpt-5.4-mini");

		act(() => {
			publishActiveRuntimeConfig({
				settings: {
					rootRuntime: "api",
					projectRuntime: "api",
					"model.root": "gpt-4o",
					worker: "o4-mini",
				},
			});
		});
		expect(readBadge()?.textContent).toBe("o4-mini");
		expect(readBadge()?.getAttribute("title")).toContain("正在使用 API · o4-mini");

		// Switching docked tab to 主对话 switches badge back to root model (gpt-4o)
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')?.click();
		});
		expect(readBadge()?.textContent).toBe("gpt-4o");
		expect(readBadge()?.getAttribute("title")).toContain("正在使用 API · gpt-4o");

		// 5. Worker-assigned issue WITH explicit actor model -> assigned actor's explicit runtime/model
		act(() => {
			root.render(<ChatPane store={store} issueId="I4627-W2" messages={[]} onOpenSettings={() => {}} />);
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("claude-cli");
		expect(readBadge()?.textContent).toContain("Claude Code · claude-sonnet-4-5");

		// 6. Exited worker falls back to root -> root model (gpt-4o)
		act(() => {
			root.render(<ChatPane store={store} issueId="I4627-EX" messages={[]} onOpenSettings={() => {}} />);
		});
		expect(readBadge()?.getAttribute("data-runtime-mode")).toBe("api");
		expect(readBadge()?.textContent).toContain("API · gpt-4o");
	});

	it("uses the hosted runtime badge and empty-state guide without local CLI controls or starters", async () => {
		const onOpenSettings = vi.fn();
		act(() => publishActiveRuntimeConfig({ managedRuntime: true, configured: true, rootRuntime: "api", projectRuntime: "api" }));
		act(() => root.render(<ChatPane store={new SyncStore()} messages={[]} onOpenSettings={onOpenSettings} />));
		await flushLazy(() => Boolean(container.querySelector("[data-managed-runtime-welcome]")));

		expect(container.querySelector("[data-managed-runtime-badge]")).toBeNull();
		expect(container.querySelector("[data-active-runtime-badge]")).toBeNull();
		expect(container.querySelector("[data-runtime-popover]")).toBeNull();
		const welcome = container.querySelector<HTMLElement>("[data-managed-runtime-welcome]");
		expect(welcome).not.toBeNull();
		expect(welcome?.textContent).toContain("有什么活，直接一股脑交代进来");
		expect(welcome?.textContent).toContain("像平时聊天一样交代任务，后台会自动组队、跨模型共享记忆并持续推进。");
		expect(welcome?.textContent).toContain("连着发，并行干");
		expect(welcome?.textContent).toContain("不用等上一句回完，多条任务连着发，后台自动拆给多个助手同时推进。");
		expect(welcome?.textContent).toContain("记忆互通，自动挑模型");
		expect(welcome?.textContent).toContain("交代过的背景和偏好跨模型共享，写方案、查资料、做页面自动调度最擅长的模型。");
		expect(welcome?.textContent).toContain("关掉网页接着跑");
		expect(welcome?.textContent).toContain("耗时任务在后台持续跑完，出结果或需要你拍板时自动收进左侧「待处理」。");
		expect(welcome?.querySelector("button")).toBeNull();
		expect(container.querySelector("[data-message-list-empty]")).toBeNull();
		expect(container.textContent).not.toContain("Antigravity CLI");

		const settingsFetch = vi.fn(async () => makeJsonResponse({ managedRuntime: true, settings: {}, fields: [], models: [], credentials: [] })) as unknown as typeof fetch;
		act(() => root.render(<SettingsPage onOpenDiscovery={() => {}} fetchImpl={settingsFetch} />));
		await flushMicrotasks();
		expect(container.querySelector("[data-open-discovery]")).toBeNull();
	});
});

describe("macOS Tauri Overlay traffic-light inset", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origPlatformDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
	const origUserAgentDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent");

	function mockRuntimeEnv(opts: { tauri?: boolean; platform: string; userAgent: string }) {
		const w = window as unknown as Record<string, unknown>;
		if (opts.tauri) w.__TAURI_INTERNALS__ = { invoke: vi.fn() };
		else {
			delete w.__TAURI_INTERNALS__;
			delete w.__TAURI__;
		}
		delete document.documentElement.dataset.leafPlatform;
		Object.defineProperty(navigator, "platform", { configurable: true, value: opts.platform });
		Object.defineProperty(navigator, "userAgent", { configurable: true, value: opts.userAgent });
	}

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		const w = window as unknown as Record<string, unknown>;
		delete w.__TAURI_INTERNALS__;
		delete w.__TAURI__;
		delete document.documentElement.dataset.leafPlatform;
		if (origPlatformDesc) Object.defineProperty(navigator, "platform", origPlatformDesc);
		if (origUserAgentDesc) Object.defineProperty(navigator, "userAgent", origUserAgentDesc);
	});

	it("activates traffic-light inset ONLY on macOS Tauri desktop and never on web/Linux/Windows", () => {
		// macOS Tauri -> true
		expect(isMacOsTauriDesktop({
			win: { __TAURI_INTERNALS__: {} },
			nav: { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
			doc: null,
		})).toBe(true);

		// macOS normal web browser -> false
		expect(isMacOsTauriDesktop({
			win: {},
			nav: { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
			doc: null,
		})).toBe(false);

		// Linux Tauri -> false
		expect(isMacOsTauriDesktop({
			win: { __TAURI_INTERNALS__: {} },
			nav: { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
			doc: null,
		})).toBe(false);

		// Windows Tauri -> false
		expect(isMacOsTauriDesktop({
			win: { __TAURI__: {} },
			nav: { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
			doc: null,
		})).toBe(false);
	});

	it(
		"applies safe inset and drag region to TopBar and InboxRail on macOS Tauri desktop, and omits " +
			"them on web/Linux/Windows",
		() => {
		const store = new SyncStore();

		// 1. macOS Tauri desktop -> inset & drag region active
		mockRuntimeEnv({
			tauri: true,
			platform: "MacIntel",
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		});
		act(() => {
			root.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />
				</div>,
			);
		});
		const topbarMac = container.querySelector<HTMLElement>("[data-topbar]");
		const railMac = container.querySelector<HTMLElement>("[data-inbox-rail]");
		const railHeadMac = container.querySelector<HTMLElement>("[data-inbox-header]");
		expect(topbarMac?.getAttribute("data-macos-traffic-inset")).toBe("true");
		expect(topbarMac?.hasAttribute("data-tauri-drag-region")).toBe(true);
		expect(topbarMac?.className).toContain("pl-[80px]");
		expect(railMac?.getAttribute("data-macos-traffic-inset")).toBe("true");
		expect(railHeadMac?.getAttribute("data-macos-traffic-inset")).toBe("true");
		expect(railHeadMac?.hasAttribute("data-tauri-drag-region")).toBe(true);
		expect(railHeadMac?.className).toContain("pl-[92px]");

		// Collapsed InboxRail on macOS Tauri -> top safe inset so expand button clears traffic lights
		act(() => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} collapsed store={store} />);
		});
		const collapsedRailMac = container.querySelector<HTMLElement>("[data-inbox-rail]");
		expect(collapsedRailMac?.getAttribute("data-macos-traffic-inset")).toBe("true");
		expect(collapsedRailMac?.className).toContain("pt-[38px]");

		// 2. macOS normal web browser -> NO traffic-light inset
		mockRuntimeEnv({
			tauri: false,
			platform: "MacIntel",
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		});
		act(() => {
			root.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />
				</div>,
			);
		});
		expect(container.querySelector("[data-topbar]")?.getAttribute("data-macos-traffic-inset")).toBeNull();
		expect(container.querySelector("[data-topbar]")?.className).not.toContain("pl-[80px]");
		expect(container.querySelector("[data-inbox-header]")?.getAttribute("data-macos-traffic-inset")).toBeNull();
		expect(container.querySelector("[data-inbox-header]")?.className).not.toContain("pl-[92px]");

		// 3. Windows Tauri -> NO traffic-light inset & NO drag region on ChatHeaderBar
		mockRuntimeEnv({
			tauri: true,
			platform: "Win32",
			userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
		});
		act(() => {
			root.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />
					<ChatHeaderBar minimalHeader={false} issueTag={null} issueTitle="" title="主对话" />
					<ChatHeaderBar
						minimalHeader={false}
						hasContextIssue
						activeDockTab="issue"
						onDockTabChange={() => {}}
						issueTag="#I1"
						issueTitle="工单"
						title="当前工单"
					/>
				</div>,
			);
		});
		expect(container.querySelector("[data-topbar]")?.getAttribute("data-macos-traffic-inset")).toBeNull();
		expect(container.querySelector("[data-topbar]")?.hasAttribute("data-tauri-drag-region")).toBe(false);
		expect(container.querySelector("[data-inbox-header]")?.getAttribute("data-macos-traffic-inset")).toBeNull();
		expect(container.querySelector("[data-inbox-header]")?.hasAttribute("data-tauri-drag-region")).toBe(false);
		for (const header of Array.from(container.querySelectorAll("[data-chat-context-bar]"))) {
			expect(header.hasAttribute("data-tauri-drag-region")).toBe(false);
		}

		// 4. Linux Tauri -> NO drag region on ChatHeaderBar either
		mockRuntimeEnv({
			tauri: true,
			platform: "Linux x86_64",
			userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
		});
		act(() => {
			root.render(
				<div>
					<ChatHeaderBar minimalHeader={false} issueTag={null} issueTitle="" title="主对话" />
					<ChatHeaderBar
						minimalHeader={false}
						hasContextIssue
						activeDockTab="issue"
						onDockTabChange={() => {}}
						issueTag="#I1"
						issueTitle="工单"
						title="当前工单"
					/>
				</div>,
			);
		});
		for (const header of Array.from(container.querySelectorAll("[data-chat-context-bar]"))) {
			expect(header.hasAttribute("data-tauri-drag-region")).toBe(false);
		}

		// 5. macOS Tauri -> ChatHeaderBar DOES enable drag region on both desktop header variants
		mockRuntimeEnv({
			tauri: true,
			platform: "MacIntel",
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		});
		act(() => {
			root.render(
				<div>
					<ChatHeaderBar minimalHeader={false} issueTag={null} issueTitle="" title="主对话" />
					<ChatHeaderBar
						minimalHeader={false}
						hasContextIssue
						activeDockTab="issue"
						onDockTabChange={() => {}}
						issueTag="#I1"
						issueTitle="工单"
						title="当前工单"
					/>
				</div>,
			);
		});
		const macChatHeaders = Array.from(container.querySelectorAll("[data-chat-context-bar]"));
		expect(macChatHeaders).toHaveLength(2);
		for (const header of macChatHeaders) {
			expect(header.hasAttribute("data-tauri-drag-region")).toBe(true);
		}
	});
});

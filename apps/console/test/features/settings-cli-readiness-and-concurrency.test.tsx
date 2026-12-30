// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushUntil, setInputValue } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";

describe("CLI pool concurrency editor", () => {
	describe("CLI concurrency in Settings", () => {
		let container: HTMLDivElement;
		let root: Root;
		const input = (id: string) => container.querySelector<HTMLInputElement>(`[data-concurrency-limit="${id}"]`)!;
		const form = () => container.querySelector<HTMLFormElement>("[data-cli-concurrency]")!;
		const save = () => form().querySelector<HTMLButtonElement>("button")!;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});
		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		async function mount(settings: Record<string, unknown>, failOnce = false, pools: {
			clientLocality: string; slots: unknown[] } = { clientLocality: "local", slots: [] }) {
			const writes: Record<string, unknown>[] = [];
			const fetchImpl: typeof fetch = async (url, init) => {
				if (String(url).endsWith("/api/runtime-pools")) return jsonRes({ ok: true, ...pools });
				if (String(url).split("?")[0]?.endsWith("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [
					{ id: "cli-antigravity", readiness: "ready" }, { id: "cli-codex", readiness: "ready" }, {
						id: "cli-pi", readiness: "needs_sign_in" },
				] });
				if (String(url).endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [{
					nodeId: "local", connected: true, runtimes: ["codex", "claude"], capabilities: ["cli:codex",
						"cli-auth:codex", "cli:claude", "cli-auth:claude"],
				}] });
				if (!String(url).endsWith("/api/settings")) return jsonRes({ ok: true });
				if (init?.method === "PUT") {
					const patch = JSON.parse(String(init.body)).settings;
					writes.push(structuredClone(patch));
					if (failOnce) {
						failOnce = false;
						return jsonRes({ error: "策略保存失败" }, 500);
					}
					if (patch.cliMaxConcurrent) {
						patch.cliMaxConcurrent = { ...(settings.cliMaxConcurrent as object), ...patch.cliMaxConcurrent };
						patch.maxConcurrent ??= Math.min(64, Object.values<number>(patch.cliMaxConcurrent).reduce(
							(sum, n) => sum + n, 0));
					}
					settings = { ...settings, ...patch };
					if (patch["desktop.imports"]) {
						settings = { ...settings, cliMaxConcurrent: { "cli-codex": 5, "cli-claude-code": 2 }, maxConcurrent: 7 };
					}
				}
				return jsonRes({ ok: true, settings, fields: [{ key: "maxConcurrent", value: settings.maxConcurrent ?? 6 }] });
			};
			await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} showDesktopCapabilities />));
			await flushUntil(() => !!container.querySelector('[data-settings-dirty="false"]'));
			return writes;
		}

		it("replaces the empty local pool with one editor and merges only the edited CLI", async () => {
			const writes = await mount({ cliMaxConcurrent: { "cli-codex": 3, "cli-antigravity": 5 }, maxConcurrent: 8 });
			const section = container.querySelector("[data-settings-runtime-pools]")!;
			expect(section.querySelector("h2")?.textContent).toBe("CLI 并发上限");
			expect(section.querySelector("[data-runtime-pools-empty]")).toBeNull();
			expect(section.contains(form())).toBe(true);
			expect(container.querySelectorAll("[data-cli-concurrency]")).toHaveLength(1);
			expect(input("cli-antigravity").value).toBe("5");
			act(() => setInputValue(input("cli-codex"), "7"));
			await act(async () => save().click());
			expect(writes).toEqual([{ cliMaxConcurrent: { "cli-codex": 7 } }]);
			expect(form().textContent).toContain("总并发上限 12 · 已保存");
			expect(input("cli-antigravity").value).toBe("5");
		});

		it("shows ready and configured legacy tools with the effective shared ceiling, without allocating it per tool",
			async () => {
			const writes = await mount({ "runtime.project": "claude-cli" });
			expect(input("cli-pi")).toBeNull();
			for (const id of ["cli-codex", "cli-claude-code", "cli-antigravity"]) expect(input(id).value).toBe("6");
			expect(save().disabled).toBe(true);
			act(() => setInputValue(input("cli-antigravity"), "4"));
			await act(async () => save().click());
			expect(writes).toEqual([{ cliMaxConcurrent: { "cli-antigravity": 4 }, maxConcurrent: 6 }]);
			expect(form().textContent).toContain("总并发上限 6 · 已保存");
		});

		it("retains configured pool rows and reauth controls", async () => {
			await mount({ maxConcurrent: 4 }, false, { clientLocality: "local", slots: [
				{ nodeId: "n", slotId: "account", cli: "codex", status: "auth_required", reauthSupported: true,
					reauthMode: "device_auth" },
			] });
			expect(container.querySelector("[data-settings-runtime-pools] h2")?.textContent).toBe("工具账号状态");
			expect(container.querySelector('[data-slot-reauth="account"]')?.textContent).toBe("重新登录");
		});

		it("shows active CLI concurrency on remote access without misleading empty pool text", async () => {
			await mount({ rootRuntime: "codex-cli" }, false, { clientLocality: "remote", slots: [] });
			expect(container.querySelector("[data-runtime-pools-empty]")).toBeNull();
			expect(container.querySelector('[data-runtime-pools-locality="remote"]')?.textContent).toContain("远端模式");
			expect(input("cli-codex").value).toBe("6");
		});

		it("shows only enabled tools and repairs a frozen ceiling without switching the primary or saving unrelated edits",
			async () => {
			const writes = await mount({
				"desktop.imports": { codingCliIds: ["cli-codex", "cli-claude-code"] },
				cliMaxConcurrent: { "cli-codex": 4, "cli-claude-code": 8, "cli-pi": 3 }, maxConcurrent: 2,
			});
			expect(input("cli-codex").value).toBe("4");
			expect(input("cli-claude-code").value).toBe("8");
			expect(input("cli-pi")).toBeNull();
			expect(input("cli-antigravity")).toBeNull();
			expect(form().textContent).toContain("总并发上限 2 · 保存后 12 路");
			act(() => container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')!.click());
			await act(async () => save().click());
			expect(writes).toEqual([{ maxConcurrent: 12 }]);
			expect(form().textContent).toContain("总并发上限 12 · 已保存");
			expect(save().disabled).toBe(true);
			expect(container.querySelector('[data-settings-dirty="true"]')).not.toBeNull();
			act(() => setInputValue(input("cli-codex"), "5"));
			await act(async () => save().click());
			expect(writes[1]).toEqual({ cliMaxConcurrent: { "cli-codex": 5 }, maxConcurrent: 13 });
		});

		it("validates edits, caps the total, and retains the draft on a failed save", async () => {
			const writes = await mount({
				"desktop.imports": { codingCliIds: ["cli-codex", "cli-kimi"] },
				cliMaxConcurrent: { "cli-codex": 3 }, maxConcurrent: 3,
			}, true);
			expect(input("cli-kimi").value).toBe("3");
			for (const value of ["", "0", "1.5", "65"]) {
				act(() => setInputValue(input("cli-kimi"), value));
				expect(input("cli-kimi").getAttribute("aria-invalid")).toBe("true");
				expect(save().disabled).toBe(true);
			}
			act(() => setInputValue(input("cli-kimi"), "64"));
			expect(form().textContent).toContain("保存后 64 路");
			await act(async () => save().click());
			expect(form().textContent).toContain("策略保存失败");
			expect(input("cli-kimi").value).toBe("64");
			await act(async () => save().click());
			expect(writes[1]).toEqual({ cliMaxConcurrent: { "cli-kimi": 64 } });
			expect(save().disabled).toBe(true);
		});

		it("refreshes the displayed limits after adding a second CLI through the import wizard", async () => {
			const writes = await mount({
				rootRuntime: "codex-cli", "desktop.imports": { codingCliIds: ["cli-codex"], primaryCodingCliId: "cli-codex" },
				cliMaxConcurrent: { "cli-codex": 5 }, maxConcurrent: 5,
			});
			expect(input("cli-claude-code")).toBeNull();
			const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.includes(text))!;
			await act(async () => container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click());
			await flushUntil(() => container.querySelector('[data-import-primary-cli="cli-claude-code"]') !== null);
			const claude = container.querySelector('[data-import-primary-cli="cli-claude-code"]')!.closest("article")!;
			await act(async () => claude.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
			await act(async () => button("保存并切换到").click());
			expect(writes[0]?.["desktop.imports"]).toMatchObject({ codingCliIds: ["cli-codex", "cli-claude-code"] });
			await flushUntil(() => !!input("cli-claude-code"));
			expect(input("cli-claude-code").value).toBe("2");
			expect(input("cli-codex").value).toBe("5");
			expect(form().textContent).toContain("总并发上限 7");
		});

		it("respects an explicitly empty CLI selection in API mode even when previous CLIs are still installed", async () => {
			await mount({ rootRuntime: "api", projectRuntime: "api", "desktop.imports": { codingCliIds: [] },
				cliMaxConcurrent: { "cli-codex": 2 }, maxConcurrent: 6 });
			expect(input("cli-codex")).toBeNull();
			expect(input("cli-antigravity")).toBeNull();
			expect(input("maxConcurrent").value).toBe("6");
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

describe("API and local-model concurrency controls", () => {
	describe("concurrency controls match active API/local-model/CLI runtime and remote access", () => {
		let container: HTMLDivElement;
		let root: Root;
		const input = (id: string) => container.querySelector<HTMLInputElement>(`[data-concurrency-limit="${id}"]`);
		const form = () => container.querySelector<HTMLFormElement>("[data-cli-concurrency]");
		const save = () => form()!.querySelector<HTMLButtonElement>("button")!;
		const poolHeading = () => container.querySelector("[data-settings-runtime-pools] h2")?.textContent;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		async function mount(
			initialSettings: Record<string, unknown>,
			opts?: {
				showDesktopCapabilities?: boolean;
				pools?: { clientLocality: "local" | "remote"; slots: unknown[] };
			},
		) {
			let settings = structuredClone(initialSettings);
			const writes: Record<string, unknown>[] = [];
			const pools = opts?.pools ?? { clientLocality: "local", slots: [] };
			const fetchImpl: typeof fetch = async (url, init) => {
				const u = String(url);
				if (u.endsWith("/api/runtime-pools")) return jsonRes({ ok: true, ...pools });
				if (u.endsWith("/api/onboarding/local-tools?quick=1")) {
					return jsonRes({
						ok: true,
						codingClis: [
							{ id: "cli-antigravity", readiness: "ready" },
							{ id: "cli-codex", readiness: "ready" },
						],
					});
				}
				if (u.includes("/api/onboarding/cli-models")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as { cliId?: string };
					return jsonRes({ ok: true, cliId: body.cliId, installationState: "available",
						authState: "authenticated", models: [] });
				}
				if (u.endsWith("/api/settings/provider-models")) return jsonRes({ ok: true, models: ["deepseek-chat"] });
				if (!u.endsWith("/api/settings")) return jsonRes({ ok: true });
				if (init?.method === "PUT") {
					const patch = JSON.parse(String(init.body)).settings as Record<string, unknown>;
					writes.push(structuredClone(patch));
					if (patch.cliMaxConcurrent) {
						patch.cliMaxConcurrent = { ...(settings.cliMaxConcurrent as object | undefined),
							...(patch.cliMaxConcurrent as object) };
						patch.maxConcurrent ??= Math.min(64, Object.values<number>(patch.cliMaxConcurrent as Record<string, number>)
							.reduce((s, n) => s + n, 0));
					}
					settings = { ...settings, ...patch };
					const imports = patch["desktop.imports"] as { codingCliIds?: string[] } | undefined;
					if (imports?.codingCliIds?.length && !patch.cliMaxConcurrent) {
						settings = {
							...settings,
							cliMaxConcurrent: Object.fromEntries(imports.codingCliIds.map((id) => [id, 2])),
							maxConcurrent: imports.codingCliIds.length * 2,
						};
					}
				}
				return jsonRes({
					ok: true,
					settings,
					credentials: [{ provider: "custom", configured: true, source: "provider-keys.json",
						baseUrl: "https://api.deepseek.com/v1" }],
					fields: [{ key: "maxConcurrent", value: settings.maxConcurrent ?? 2 }],
				});
			};
			await act(async () =>
				root.render(
					<SettingsPage
						fetchImpl={fetchImpl}
						showDesktopCapabilities={opts?.showDesktopCapabilities ?? true}
					/>,
				),
			);
			await flushUntil(() => !!container.querySelector('[data-settings-dirty="false"]'));
			return writes;
		}

		it("shows editable API concurrency instead of CLI prompt for pure API users with codingCliIds=[]", async () => {
			const writes = await mount({
				rootRuntime: "api",
				projectRuntime: "api",
				providerKind: "custom",
				providerBaseUrl: "https://api.deepseek.com/v1",
				"desktop.imports": { codingCliIds: [], modelRuntimeIds: [] },
				cliMaxConcurrent: { "cli-codex": 4 },
				maxConcurrent: 8,
			});

			expect(poolHeading()).toBe("并发上限");
			expect(container.textContent).not.toContain("请在「本机编码 CLI」中接入工具后设置并发上限");
			expect(input("cli-codex")).toBeNull();
			expect(input("cli-antigravity")).toBeNull();
			expect(form()).not.toBeNull();
			expect(form()!.textContent).toContain("API 服务");
			expect(input("maxConcurrent")?.value).toBe("8");
			expect(save().disabled).toBe(true);

			act(() => setInputValue(input("maxConcurrent")!, "4"));
			expect(form()!.textContent).toContain("总并发上限 8 · 保存后 4 路");
			await act(async () => save().click());
			expect(writes).toEqual([{ maxConcurrent: 4 }]);
			expect(form()!.textContent).toContain("总并发上限 4 · 已保存");
			expect(save().disabled).toBe(true);
		});

		it("shows editable local-model concurrency for Ollama / LM Studio users without CLI notice", async () => {
			const writes = await mount({
				rootRuntime: "api",
				projectRuntime: "api",
				providerKind: "ollama",
				providerBaseUrl: "http://127.0.0.1:11434/v1",
				"desktop.imports": { codingCliIds: [], modelRuntimeIds: ["rt-ollama"] },
				maxConcurrent: 1,
			});

			expect(poolHeading()).toBe("并发上限");
			expect(container.textContent).not.toContain("请在「本机编码 CLI」中接入工具后设置并发上限");
			expect(form()!.textContent).toContain("本地模型");
			expect(input("maxConcurrent")?.value).toBe("1");

			act(() => setInputValue(input("maxConcurrent")!, "2"));
			await act(async () => save().click());
			expect(writes).toEqual([{ maxConcurrent: 2 }]);
			expect(form()!.textContent).toContain("总并发上限 2 · 已保存");
		});

		it("does not leak unrelated local CLIs for explicit pure-API settings without desktop.imports", async () => {
			await mount({
				rootRuntime: "api",
				projectRuntime: "api",
				providerKind: "openai",
				maxConcurrent: 6,
			});

			expect(poolHeading()).toBe("并发上限");
			expect(input("cli-codex")).toBeNull();
			expect(input("cli-antigravity")).toBeNull();
			expect(input("maxConcurrent")?.value).toBe("6");
		});

		it("shows active CLI concurrency when rootRuntime is switched to a CLI despite codingCliIds=[]", async () => {
			const writes = await mount({
				rootRuntime: "codex-cli",
				projectRuntime: "api",
				"desktop.imports": { codingCliIds: [] },
				maxConcurrent: 4,
			});

			expect(poolHeading()).toBe("CLI 并发上限");
			expect(input("cli-codex")?.value).toBe("4");
			expect(input("cli-antigravity")).toBeNull();

			act(() => setInputValue(input("cli-codex")!, "3"));
			await act(async () => save().click());
			expect(writes).toEqual([{ cliMaxConcurrent: { "cli-codex": 3 }, maxConcurrent: 3 }]);
			expect(form()!.textContent).toContain("总并发上限 3 · 已保存");
		});

		it(
			"authorizes selected ready CLI in desktop.imports and reveals its concurrency input when " +
				"switching from API/Ollama in Settings",
			async () => {
			const writes = await mount({
				rootRuntime: "api",
				projectRuntime: "api",
				providerKind: "ollama",
				providerBaseUrl: "http://127.0.0.1:11434/v1",
				"desktop.imports": { codingCliIds: [], modelRuntimeIds: ["rt-ollama"] },
				maxConcurrent: 1,
			});

			expect(input("maxConcurrent")?.value).toBe("1");
			expect(input("cli-codex")).toBeNull();

			await flushUntil(() => container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')
				?.textContent?.includes("已就绪") === true);
			act(() => {
				container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')!.click();
			});
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click();
			});
			await flushUntil(() => input("cli-codex") !== null);

			expect(writes[0]).toMatchObject({
				rootRuntime: "codex-cli",
				"desktop.imports": {
					codingCliIds: ["cli-codex"],
					primaryCodingCliId: "cli-codex",
					modelRuntimeIds: ["rt-ollama"],
				},
			});
			expect(poolHeading()).toBe("CLI 并发上限");
			expect(input("cli-codex")?.value).toBe("2");
		});

		it(
			"keeps concurrency controls visible and editable on non-localhost / remote access without " +
				"misleading empty CLI pool notice",
			async () => {
			const writes = await mount(
				{
					rootRuntime: "api",
					projectRuntime: "api",
					providerKind: "custom",
					providerBaseUrl: "https://api.deepseek.com/v1",
					"desktop.imports": { codingCliIds: [] },
					maxConcurrent: 8,
				},
				{ showDesktopCapabilities: false, pools: { clientLocality: "remote", slots: [] } },
			);

			const section = container.querySelector("[data-settings-runtime-pools]")!;
			expect(section).not.toBeNull();
			expect(poolHeading()).toBe("并发上限");
			expect(section.querySelector('[data-runtime-pools-locality="remote"]')?.textContent).toContain("远端模式");
			expect(section.querySelector("[data-runtime-pools-empty]")).toBeNull();
			expect(input("maxConcurrent")?.value).toBe("8");

			act(() => setInputValue(input("maxConcurrent")!, "5"));
			await act(async () => save().click());
			expect(writes).toEqual([{ maxConcurrent: 5 }]);
			expect(form()!.textContent).toContain("总并发上限 5 · 已保存");
		});

		it("shows active CLI concurrency on remote access when CLI runtime is active", async () => {
			await mount(
				{
					rootRuntime: "codex-cli",
					projectRuntime: "codex-cli",
					cliMaxConcurrent: { "cli-codex": 4 },
					maxConcurrent: 4,
				},
				{ showDesktopCapabilities: false, pools: { clientLocality: "remote", slots: [] } },
			);

			expect(poolHeading()).toBe("CLI 并发上限");
			expect(input("cli-codex")?.value).toBe("4");
			expect(input("cli-antigravity")).toBeNull();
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

describe("Unknown CLI readiness and separate billing display", () => {
	describe("SettingsPage renders unknown CLI readiness without false 需登录 warning", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
			vi.restoreAllMocks();
		});

		it("shows connected CLI windows and credits separately from API billing", async () => {
			const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input).endsWith("/api/settings")) return jsonRes({ settings: {
					rootRuntime: "codex-cli", "desktop.imports": { codingCliIds: ["cli-codex", "cli-claude-code"] },
				} });
				if (String(input).endsWith("/api/onboarding/cli-models")) {
					const { cliId } = JSON.parse(String(init?.body));
					return jsonRes({ ok: true, cliId, source: "live", authState: "authenticated", models: [],
						subscriptionType: cliId === "cli-codex" ? "pro" : "max",
						accountUsage: { rateLimited: false, windows: [{ label: "5h", usedRatio: 0.25 }],
							credits: cliId === "cli-codex" ? { available: true, balance: "62287" } : undefined },
					});
				}
				return jsonRes({ ok: true });
			};
			await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
			const spend = container.querySelector("[data-settings-spend-section]")!;
			expect(spend.textContent).toContain("62287 Credits");
			expect(spend.textContent).toContain("Claude Code · max");
			expect(spend.textContent).toContain("5h 剩余 75%");
			expect(container.querySelector("[data-settings-active-runtime]")?.textContent).toContain("62287 Credits");
		});

		it("displays 待确认 instead of 需登录 or 不支持 when local-tools reports readiness='unknown'", async () => {
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/onboarding/local-tools")) {
					return jsonRes({
						ok: true,
						codingClis: [
							{ id: "cli-antigravity", readiness: "unknown" },
							{ id: "cli-codex", readiness: "ready" },
							{ id: "cli-kimi", readiness: "needs_sign_in" },
						],
					});
				}
				if (url.includes("/api/settings")) {
					return jsonRes({ settings: { rootRuntime: "agy-cli", projectRuntime: "api" } });
				}
				if (url.includes("/api/onboarding/cli-models")) {
					return jsonRes({ ok: true, cliId: "cli-antigravity", source: "curated", authState: "unknown", models: [] });
				}
				return jsonRes({ ok: true });
			});

			await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
			const option = (id: string) => container.querySelector<HTMLButtonElement>(
				`[data-runtime-option="rootRuntime:${id}"]`)!;
			await flushUntil(() => option("codex-cli")?.textContent?.includes("已就绪") === true);

			expect(option("agy-cli").textContent).toContain("待确认");
			expect(option("agy-cli").textContent).not.toContain("需登录");
			expect(option("agy-cli").textContent).not.toContain("不支持");
			expect(option("kimi").textContent).toContain("需登录");
			expect(container.textContent).not.toContain("Antigravity CLI 需登录");
		});

		it("Manage follows the quick probe with one full scan for unknown tools and preserves other imports", async () => {
			const localToolsRequests: string[] = [];
			const putPayloads: Array<Record<string, unknown>> = [];
			let serverSettings: Record<string, unknown> = {
				rootRuntime: "codex-cli",
				projectRuntime: "codex-cli",
				"desktop.imports": {
					codingCliIds: ["cli-codex"],
					primaryCodingCliId: "cli-codex",
					modelRuntimeIds: ["rt-ollama"],
					mcpServerIds: ["mcp-linear"],
					gitRepoIds: ["repo-leaf"],
					browserProfileIds: ["bp-chrome"],
				},
			};
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input), "http://127.0.0.1:17820");
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.pathname === "/api/onboarding/local-tools") {
					localToolsRequests.push(url.pathname + url.search);
					const isQuick = url.searchParams.get("quick") === "1";
					return jsonRes({
						ok: true,
						platform: "linux",
						codingClis: [
							{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/bin/codex", readiness: isQuick
								? "unknown" : "ready", credential: isQuick ? null : { kind: "oauth_session", locator: "codex",
									uploaded: false } },
							{ id: "cli-antigravity", name: "Antigravity CLI", binaryPath: "/usr/bin/agy", readiness: isQuick
								? "unknown" : "ready", credential: isQuick ? null : { kind: "oauth_session", locator: "agy",
									uploaded: false }, ideDetected: true },
						],
						localModels: [],
					});
				}
				if (url.pathname === "/api/nodes") return jsonRes({ ok: true, nodes: [] });
				if (url.pathname === "/api/settings" && method === "GET") return jsonRes({ ok: true, settings: {
					...serverSettings }, models: [] });
				if (url.pathname === "/api/settings" && method === "PUT") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
					const patch = body.settings ?? {};
					putPayloads.push(patch);
					serverSettings = { ...serverSettings, ...patch };
					return jsonRes({ ok: true, settings: { ...serverSettings }, models: [] });
				}
				return jsonRes({ ok: true });
			});

			await act(async () => root.render(<SettingsPage showDesktopCapabilities fetchImpl={fetchImpl} />));
			await flushUntil(() => container.querySelector("[data-settings-toggle-capabilities]") !== null);

			expect(localToolsRequests).toEqual(["/api/onboarding/local-tools?quick=1"]);
			const beforeOpen = localToolsRequests.length;
			act(() => { container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click(); });
			await flushUntil(() => container.querySelector('[data-import-primary-cli="cli-antigravity"]') !== null);

			const drawer = container.querySelector("[data-settings-capabilities-drawer]")!;
			const manualScan = ["/api/onboarding/local-tools?quick=1&refresh=1", "/api/onboarding/local-tools?refresh=1"];
			expect(localToolsRequests.slice(beforeOpen)).toEqual(manualScan);
			const rescan = Array.from(drawer.querySelectorAll("button")).find(b => b.textContent?.includes("重新扫描"))!;
			await act(async () => rescan.click());
			await flushUntil(() => drawer.querySelector('[data-import-primary-cli="cli-antigravity"]') !== null);
			expect(localToolsRequests.slice(beforeOpen)).toEqual([...manualScan, ...manualScan]);
			expect(drawer.textContent).not.toContain("暂不支持");
			expect(drawer.textContent).not.toContain("未找到命令行工具");

			act(() => { container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-antigravity"]')!.click(); });
			const saveBtn = Array.from(drawer.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
				(b.textContent ?? "").includes("保存并切换到"))!;
			act(() => { saveBtn.click(); });
			await flushUntil(() => putPayloads.length > 0);

			expect(putPayloads[0]?.["desktop.imports"]).toEqual({
				codingCliIds: ["cli-codex", "cli-antigravity"],
				primaryCodingCliId: "cli-antigravity",
				modelRuntimeIds: ["rt-ollama"],
			});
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

// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireActor, WireMessage } from "@/core/protocol/types.ts";
import { pickReauthTarget } from "@/data/runtime-reauth.ts";
import { ChatRuntimeStatusStrip } from "@/features/chat/ChatRuntimeStatusStrip.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { RuntimeReauthDialog } from "@/ui/feedback/RuntimeReauthDialog.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";
import { SyncStore } from "@/data/sync-store.ts";

describe("Single-account local CLI reauth from chat and settings", () => {
	const makeActor = (overrides: Partial<WireActor>): WireActor => ({
		id: "agent1", kind: "root", name: "Leaf Agent", status: "held", model: "codex-cli",
			updatedAt: Date.now(), ...overrides,
	});

	describe("Local single-account CLI reauth from chat strip and Settings page", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => { root.unmount(); });
			container.remove();
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

		it.each(["live", "bootstrap"])("launches the correct host login from %s state when only another CLI has slots", async (source) => {
			const onAuthRecovered = vi.fn();
			const reauthUrls: string[] = [];

			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/runtime-pools") && method === "GET") {
					return jsonRes({
						ok: true, localNodeId: "local", clientLocality: "local",
						slots: [{ nodeId: "local", slotId: "claude-1", cli: "claude", status: "healthy",
							quarantineReason: null, reauthMode: "browser_url", reauthSupported: true,
								reauthCommandHint: "claude auth login", clearAuthSupported: true }],
					});
				}
				if (url.endsWith("/reauth") && method === "POST") {
					reauthUrls.push(url);
					return jsonRes({
						ok: true,
						job: { jobId: "job-local-codex", status: "running", message: "等待设备码授权…",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "LOCL-5069", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth" },
					});
				}
				if (url.endsWith("/api/runtime-pools/reauth/job-local-codex") && method === "GET") {
					return jsonRes({
						ok: true,
						job: { jobId: "job-local-codex", status: "succeeded", message: "Codex CLI 登录完成，本机登录状态已刷新。",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "LOCL-5069", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth" },
					});
				}
				if (url.endsWith("/api/actors/agent1/resume") && method === "POST") return jsonRes({ ok: true,
					resumed: true, status: "idle" });
				return jsonRes({ ok: true });
			});

			const blockedActor = makeActor(source === "live" ? { model: undefined, runtimeState: { kind: "held",
				reason: "codex_cli_auth_required", pendingInboxCount: 1, updatedAt: Date.now() } }
				: { model: undefined, holdReason: "circuit_breaker", statusLine: "[turn_failed] auth_required:codex" });
			act(() => {
				root.render(
					<ChatRuntimeStatusStrip
						actor={blockedActor} allActors={[blockedActor]} activeIssueId={null} messages={[]} awaitingReplySince={null}
						fetchImpl={fetchImpl} onAuthRecovered={onAuthRecovered}
					/>,
				);
			});

			expect(container.textContent).toContain("当前命令行工具登录已过期，重新登录后将自动继续刚才的对话。");

			vi.useFakeTimers();
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			await act(async () => { await vi.dynamicImportSettled(); });
			expect(container.querySelector("[data-chat-auth-recovery-error]")).toBeNull();
			expect(reauthUrls).toEqual(["/api/runtime-pools/local/codex%3Adefault/reauth"]);
			expect(container.querySelector("[data-reauth-device-code]")?.textContent).toBe("LOCL-5069");

			await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
			expect(onAuthRecovered).toHaveBeenCalledTimes(1);
			expect(container.querySelector("[data-reauth-succeeded]")).not.toBeNull();

			await act(async () => { container.querySelector<HTMLButtonElement>("[data-reauth-done]")
				?.click(); await Promise.resolve(); });
			expect(container.querySelector("[data-chat-auth-recovered]")?.textContent).toContain("登录已恢复，正在继续刚才的任务");
			expect(container.querySelector("[data-chat-auth-recovered] button")).toBeNull();
			await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
			expect(container.querySelector("[data-chat-auth-recovered]")).toBeNull();
			expect(onAuthRecovered).toHaveBeenCalledOnce();
		});

		it(
			"exposes direct in-app CLI login entry in SettingsPage for local single-account mode (both " +
				"needs_sign_in and expired-but-ready)",
			async () => {
			let codexAuthState: "unauthenticated" | "authenticated" = "unauthenticated";
			let cliModelProbes = 0;
			const reauthUrls: string[] = [];

			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({ ok: true, settings: { rootRuntime: "codex-cli", projectRuntime: "codex-cli",
						maxConcurrent: 4 } });
				}
				if (url.endsWith("/api/runtime-pools") && method === "GET") {
					return jsonRes({ ok: true, localNodeId: "local", clientLocality: "local", slots: [] });
				}
				if (url.endsWith("/api/onboarding/local-tools")) {
					return jsonRes({ ok: true, codingClis: [{ id: "cli-codex", readiness: codexAuthState ===
						"authenticated" ? "ready" : "needs_sign_in" }] });
				}
				if (url.endsWith("/api/onboarding/cli-models") && method === "POST") {
					cliModelProbes += 1;
					return jsonRes({
						ok: true, cliId: "cli-codex", installationState: "installed", authState: codexAuthState, source: "live",
						defaultModel: "gpt-5.3-codex", models: codexAuthState === "authenticated" ? [{ id: "gpt-5.3-codex",
							source: "live", isDefault: true }] : [],
					});
				}
				if (url.endsWith("/reauth") && method === "POST") {
					reauthUrls.push(url);
					return jsonRes({
						ok: true,
						job: { jobId: "job-settings-codex", status: "running", message: "等待设备码授权…",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "SETG-5069", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth" },
					});
				}
				if (url.endsWith("/api/runtime-pools/reauth/job-settings-codex") && method === "GET") {
					codexAuthState = "authenticated";
					return jsonRes({
						ok: true,
						job: { jobId: "job-settings-codex", status: "succeeded", message: "Codex CLI 登录完成。",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "SETG-5069", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth" },
					});
				}
				return jsonRes({ ok: true });
			});

			await act(async () => { root.render(<SettingsPage fetchImpl={fetchImpl} showDesktopCapabilities={false} />); });
			await flushUntil(() => container.querySelector('[data-settings-warning-login="codex-cli"]') !== null);

			const cliLoginBtn = container.querySelector<HTMLButtonElement>('[data-settings-cli-login="codex-cli"]');
			expect(cliLoginBtn).not.toBeNull();
			expect(cliLoginBtn?.textContent).toContain("立即登录");
			const probesBefore = cliModelProbes;

			vi.useFakeTimers();
			await act(async () => {
				cliLoginBtn!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(reauthUrls).toEqual(["/api/runtime-pools/local/codex%3Adefault/reauth"]);
			expect(container.querySelector("[data-reauth-device-code]")?.textContent).toBe("SETG-5069");

			await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
			expect(container.querySelector("[data-reauth-succeeded]")).not.toBeNull();
			vi.useRealTimers();

			await flushUntil(() => cliModelProbes > probesBefore);
			await act(async () => { container.querySelector<HTMLButtonElement>("[data-reauth-done]")
				?.click(); await Promise.resolve(); });
			await flushUntil(() => container.querySelector('[data-settings-cli-login="codex-cli"]')
				?.textContent?.includes("重新登录") === true);
			expect(container.querySelector('[data-settings-warning-login="codex-cli"]')).toBeNull();
		});

		it("uses 'agy acp --login' for single-account agy reauth fallback and hides fake loading steps when launch fails",
			async () => {
			for (const hint of ["agy", "antigravity", "cli-antigravity"]) {
				const slot = pickReauthTarget([], hint, "local", "local");
				expect(slot?.cli).toBe("agy");
				expect(slot?.slotId).toBe("agy:default");
				expect(slot?.reauthCommandHint).toBe("agy acp --login");
			}

			// Direct dialog check: launch failure (modalErr set, job === null) must NOT render fake loading steps and
			// must show terminal fallback immediately
			const onRetry = vi.fn();
			act(() => {
				root.render(
					<RuntimeReauthDialog
						activeSlot={pickReauthTarget([], "agy", "local", "local")}
						job={null}
						locality="local"
						modalErr="无法启动重新登录：agy binary exited with code 1"
						codeInput=""
						submitting={false}
						onCodeChange={() => {}}
						onSubmitCode={(e) => e.preventDefault()}
						onRetry={onRetry}
						onClose={() => {}}
					/>,
				);
			});
			expect(container.querySelector("[data-reauth-error]")?.textContent).toContain("无法启动重新登录");
			expect(container.textContent).not.toContain("正在准备授权链接");
			expect(container.textContent).not.toContain("正在生成一次性设备码");
			expect(container.textContent).not.toContain("等待自动确认");
			expect(container.querySelector("[data-reauth-code-input]")).toBeNull();
			const fallbackBox = container.querySelector("[data-reauth-terminal-fallback]");
			expect(fallbackBox).not.toBeNull();
			expect(fallbackBox?.textContent).toContain("agy acp --login");
			expect(fallbackBox?.querySelector('button[aria-label="复制终端命令"]')).not.toBeNull();
			act(() => { container.querySelector<HTMLButtonElement>("[data-reauth-retry]")!.click(); });
			expect(onRetry).toHaveBeenCalledTimes(1);

			// Device-auth launch failure also avoids fake device-code loading state
			act(() => {
				root.render(
					<RuntimeReauthDialog
						activeSlot={pickReauthTarget([], "codex", "local", "local")}
						job={null}
						locality="local"
						modalErr="无法启动重新登录：network error"
						codeInput=""
						submitting={false}
						onCodeChange={() => {}}
						onSubmitCode={(e) => e.preventDefault()}
						onRetry={onRetry}
						onClose={() => {}}
					/>,
				);
			});
			expect(container.textContent).not.toContain("正在准备授权链接");
			expect(container.textContent).not.toContain("正在生成一次性设备码");
			expect(container.textContent).not.toContain("等待自动确认");
			expect(container.querySelector("[data-reauth-terminal-fallback]")?.textContent).toContain(
				"codex login --device-auth");

			// Integration via ChatRuntimeStatusStrip: POST /reauth returns 500 -> shows error + agy acp --login
			// immediately (no fake loading)
			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/runtime-pools") && method === "GET") {
					return jsonRes({ ok: true, localNodeId: "local", clientLocality: "local", slots: [] });
				}
				if (url.endsWith("/api/runtime-pools/local/agy%3Adefault/reauth") && method === "POST") {
					return jsonRes({ ok: false, error: "无法拉起本地 agy 登录进程" }, 500);
				}
				return jsonRes({ ok: true });
			});

			const agyBlocked = makeActor({ model: "agy-cli", runtimeState: { kind: "held",
				reason: "agy_cli_auth_required", pendingInboxCount: 1, updatedAt: Date.now() } });
			act(() => {
				root.render(
					<ChatRuntimeStatusStrip
						actor={agyBlocked} allActors={[agyBlocked]} activeIssueId={null} messages={[]} awaitingReplySince={null}
						fetchImpl={fetchImpl}
					/>,
				);
			});

			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			await flushUntil(() => container.querySelector("[data-reauth-error]") !== null);
			expect(container.querySelector("[data-reauth-error]")?.textContent).toContain("无法拉起本地 agy 登录进程");
			expect(container.textContent).not.toContain("正在准备授权链接");
			expect(container.textContent).not.toContain("等待自动确认");
			expect(container.querySelector("[data-reauth-terminal-fallback]")?.textContent).toContain("agy acp --login");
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

describe("Queued owner steering messages in runtime status strip", () => {
	const NOW = Date.UTC(2026, 11, 20, 14, 0, 0);

	const makeActor = (overrides: Partial<WireActor> = {}): WireActor => ({
		id: "agent1", kind: "root", name: "Leaf Agent", status: "running", updatedAt: NOW, ...overrides,
	});

	const makeUserMsg = (id: string, text: string, receipt: WireMessage["receipt"], pending = false): WireMessage => ({
		id, threadId: "main", role: "user", senderName: "你", text, createdAt: NOW, pending, receipt,
	});

	describe("ChatRuntimeStatusStrip shows queued owner steering messages while actor is running", () => {
		let container: HTMLDivElement;
		let root: Root;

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

		it("stays hidden when running with only the already-woken message being processed", () => {
			const actor = makeActor({ status: "running" });
			const messages: WireMessage[] = [
				makeUserMsg("m1", "初始任务", { deliveredAt: NOW - 2_000, wokenAt: NOW - 1_500 }),
			];
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null}
					messages={messages} awaitingReplySince={NOW - 2_000} />);
			});
			expect(container.querySelector("[data-chat-runtime-status]")).toBeNull();
		});

		it("shows queued steering notice while running when a new undrained owner message arrives", () => {
			const actor = makeActor({ status: "running" });
			const messages: WireMessage[] = [
				makeUserMsg("m1", "初始任务", { deliveredAt: NOW - 5_000, wokenAt: NOW - 4_500 }),
				makeUserMsg("m2", "先别改 A，去查 B", { deliveredAt: NOW - 500 }),
			];
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null}
					messages={messages} awaitingReplySince={NOW - 500} />);
			});
			const strip = container.querySelector('[data-chat-runtime-status="queued"]');
			expect(strip).not.toBeNull();
			expect(strip?.textContent).toContain("已排队，当前回合结束后处理");
		});

		it("shows count when multiple steering messages are queued while running", () => {
			const actor = makeActor({ status: "running" });
			const messages: WireMessage[] = [
				makeUserMsg("m1", "初始任务", { deliveredAt: NOW - 5_000, wokenAt: NOW - 4_500 }),
				makeUserMsg("m2", "纠偏 1", { deliveredAt: NOW - 800 }),
				makeUserMsg("m3", "纠偏 2", { deliveredAt: NOW - 200 }),
			];
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null}
					messages={messages} awaitingReplySince={NOW - 200} />);
			});
			const strip = container.querySelector('[data-chat-runtime-status="queued"]');
			expect(strip).not.toBeNull();
			expect(strip?.textContent).toContain("2 条消息已排队，当前回合结束后处理");
		});

		it("also surfaces actor.runtimeState queued count while running and suppresses idle queued copy", () => {
			const runningQueued = makeActor({
				status: "running",
				runtimeState: { kind: "queued", pendingInboxCount: 1, updatedAt: NOW },
			});
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={runningQueued} allActors={[runningQueued]}
					activeIssueId={null} messages={[]} awaitingReplySince={null} />);
			});
			expect(container.querySelector('[data-chat-runtime-status="queued"]')?.textContent).toContain("已排队，当前回合结束后处理");

			const idleActor = makeActor({ status: "idle" });
			const messages: WireMessage[] = [makeUserMsg("m1", "你好", { deliveredAt: NOW - 500 })];
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={idleActor} allActors={[idleActor]} activeIssueId={null}
					messages={messages} awaitingReplySince={null} />);
			});
			expect(container.querySelector("[data-chat-runtime-status]")).toBeNull();
		});

		it("keeps idle receipts quiet across system notices and follow-ups", () => {
			const idleActor = makeActor({ status: "idle" });
			const userMsg = makeUserMsg("m1", "你好", { deliveredAt: NOW - 2_000, wokenAt: NOW - 1_500 });
			const zeroDeliveryAlert: WireMessage = {
				id: "m2",
				threadId: "main",
				role: "system",
				kind: "alert",
				senderId: "alert",
				senderName: "系统告警",
				text: "本轮处理已结束，但回复未能正常发出。",
				createdAt: NOW - 500,
				meta: { kind: "alert", event: "turn.zero_delivery_guard" },
			};

			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={idleActor} allActors={[idleActor]} activeIssueId={null}
					messages={[userMsg, zeroDeliveryAlert]} awaitingReplySince={null} />);
			});
			expect(container.querySelector("[data-chat-runtime-status]")).toBeNull();

			const hookNotice: WireMessage = {
				id: "m-hook",
				threadId: "main",
				role: "system",
				kind: "hook",
				senderId: "hook",
				senderName: "Hook 通知",
				text: "Hook post-check ok",
				createdAt: NOW - 400,
			};
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={idleActor} allActors={[idleActor]} activeIssueId={null}
					messages={[userMsg, hookNotice]} awaitingReplySince={null} />);
			});
			expect(container.querySelector("[data-chat-runtime-status]")).toBeNull();

			const followUp = makeUserMsg("m3", "再试一次", { deliveredAt: NOW - 100 });
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={idleActor} allActors={[idleActor]} activeIssueId={null}
					messages={[userMsg, zeroDeliveryAlert, followUp]} awaitingReplySince={null} />);
			});
			expect(container.querySelector("[data-chat-runtime-status]")).toBeNull();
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

describe("Actor settle window anti-flicker guard", () => {
	function actor(id: string, status: WireActor["status"]): WireActor {
		return { id, name: id, kind: "worker", status, updatedAt: 1_700_000_000_000 };
	}

	describe("transient running flicker", () => {
		afterEach(() => vi.useRealTimers());

		it("keeps a just-settled actor visually running until the short settle window expires", () => {
			vi.useFakeTimers();
			const store = new SyncStore();
			store.applyAction({ seq: 1, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "running") });
			store.applyAction({ seq: 2, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "idle") });

			expect(store.actors.get("w1")?.status).toBe("idle");
			expect(store.getActors().find((item) => item.id === "w1")?.status).toBe("running");
			vi.advanceTimersByTime(249);
			expect(store.getActors().find((item) => item.id === "w1")?.status).toBe("running");
			vi.advanceTimersByTime(1);
			expect(store.getActors().find((item) => item.id === "w1")?.status).toBe("idle");
		});

		it("cancels the visual settle when the actor resumes", () => {
			vi.useFakeTimers();
			const store = new SyncStore();
			store.applyAction({ seq: 1, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "running") });
			store.applyAction({ seq: 2, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "idle") });
			store.applyAction({ seq: 3, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "running") });
			vi.advanceTimersByTime(300);

			expect(store.getActors().find((item) => item.id === "w1")?.status).toBe("running");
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

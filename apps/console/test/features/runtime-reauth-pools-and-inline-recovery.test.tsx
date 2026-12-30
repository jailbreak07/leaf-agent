// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickReauthTarget, type RuntimeSlotItem } from "@/data/runtime-reauth.ts";
import { RuntimePoolsSection } from "@/features/settings/RuntimePoolsSection.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flush, flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";
import type { WireActor } from "@/core/protocol/types.ts";
import { ChatRuntimeStatusStrip } from "@/features/chat/ChatRuntimeStatusStrip.tsx";
import { RuntimeReauthDialog } from "@/ui/feedback/RuntimeReauthDialog.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";

describe("Runtime pools slot status and relogin modal", () => {
	function setInput(el: HTMLInputElement, value: string): void {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	}

	describe("Step 1: Settings 工具账号状态 status list, 3-step modal, race safety & retry", () => {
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

		it("distinguishes temporary quota exhaustion, blocked accounts and expired logins", async () => {
			const base = { nodeId: "local", cli: "claude", reauthMode: "browser_url", reauthSupported: true };
			const slots = [
				{ ...base, slotId: "quota", status: "degraded", quarantineReason: "quota_exhausted" },
				{ ...base, slotId: "limited", status: "rate_limited", quarantineReason: "auth_expired" },
				{ ...base, slotId: "blocked", status: "halted_fatal", quarantineReason: "403 forbidden" },
				{ ...base, slotId: "expired", status: "auth_required" },
			];
			await act(async () => root.render(<RuntimePoolsSection cardCls="" fetchImpl={async () => jsonRes({ slots })} />));
			const subtitle = (id: string) => container.querySelector(`[data-runtime-slot="${id}"] p`)?.textContent;
			expect(subtitle("limited")).toBe("当前额度受限，恢复后自动可用");
			expect(subtitle("quota")).toBe(subtitle("limited"));
			expect(subtitle("blocked")).not.toMatch(/已过期|自动可用/);
			expect(subtitle("expired")).toContain("登录状态已过期");
		});

		it("keeps slot identities distinct and links recovery actions to the relevant settings", async () => {
			const base = { nodeId: "remote", reauthMode: "device_auth", reauthSupported: false, reauthCommandHint: "" };
			const slots = [
				{ ...base, cli: "codex", slotId: "codex:default", status: "offline" },
				{ ...base, cli: "agy", slotId: "agy:default", status: "rate_limited" },
				{ ...base, cli: "agy", slotId: "agy:second", status: "degraded", quarantineReason: "remote_cas_workdir_error" },
			];
			const fetchImpl = async () => jsonRes({ slots, localNodeId: "here" });
			await act(async () => root.render(<>
				<input id="settings-workspace-dir" />
				<RuntimePoolsSection cardCls="" fetchImpl={fetchImpl} />
			</>));
			expect(container.textContent).not.toContain("codex:default");
			expect(container.textContent).toContain("agy:default");
			expect(container.textContent).toContain("指定协作设备当前离线");
			expect(container.textContent).toContain("当前额度受限，恢复后自动可用");
			expect(container.textContent).toContain("工作目录不存在或无法访问");
			expect(container.textContent).not.toContain("remote_cas_workdir_error");
			act(() => container.querySelector<HTMLButtonElement>('[data-slot-runtime-action="检查工作目录"]')!.click());
			expect(document.activeElement).toBe(container.querySelector("input"));
		});

		it(
			"renders unified slot status list, handles transient poll retry without duplicate POST, " +
				"submits remote Claude code, and renders accessible labels",
			async () => {
			let codexStatus: "auth_required" | "healthy" = "auth_required";
			let claudeStatus: "auth_required" | "healthy" = "auth_required";
			let codexPostCount = 0;
			let codexPolls = 0;
			const submittedInputs: string[] = [];

			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const method = (init?.method ?? "GET").toUpperCase();

				if (url.endsWith("/api/runtime-pools") && method === "GET") {
					return jsonRes({
						ok: true, localNodeId: "node-1", clientLocality: "remote",
						slots: [
							{ nodeId: "node-1", slotId: "codex-1", cli: "codex", status: codexStatus,
								quarantineReason: codexStatus === "auth_required" ? "token expired" : null,
									reauthMode: "device_auth", reauthSupported: true, reauthCommandHint: "codex login --device-auth",
										clearAuthSupported: true },
							{ nodeId: "node-1", slotId: "claude-1", cli: "claude", status: claudeStatus,
								quarantineReason: claudeStatus === "auth_required" ? "401 unauthorized" : null,
									reauthMode: "manual_code", reauthSupported: true, reauthCommandHint: "claude auth login",
										clearAuthSupported: true },
							{ nodeId: "node-1", slotId: "devin-1", cli: "devin", status: "healthy", quarantineReason: null,
								reauthMode: "terminal_command", reauthSupported: false, reauthCommandHint: "devin auth login",
									clearAuthSupported: true },
						],
					});
				}
				if (url.endsWith("/api/runtime-pools/node-1/codex-1/reauth") && method === "POST") {
					codexPostCount += 1;
					return jsonRes({
						ok: true,
						job: { jobId: "job-codex", status: "running", message: "等待设备码授权…",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "WXYZ-4829", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth", outputTail: ["raw terminal should stay hidden"] },
					});
				}
				if (url.endsWith("/api/runtime-pools/reauth/job-codex") && method === "GET") {
					codexPolls += 1;
					if (codexPolls === 1) throw new Error("transient network glitch");
					codexStatus = "healthy";
					return jsonRes({
						ok: true,
						job: { jobId: "job-codex", status: "succeeded", message: "Codex CLI 登录完成，已自动解除该槽位认证隔离。",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "WXYZ-4829", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth" },
					});
				}
				if (url.endsWith("/api/runtime-pools/node-1/claude-1/reauth") && method === "POST") {
					return jsonRes({
						ok: true,
						job: { jobId: "job-claude", status: "running", message: "请粘贴 code#state",
							authUrl: "https://claude.ai/oauth/authorize", deviceCode: null, awaitingInput: true,
								reauthMode: "manual_code", fallbackCommand: "claude auth login" },
					});
				}
				if (url.endsWith("/api/runtime-pools/reauth/job-claude/input") && method === "POST") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
					if (body.input) submittedInputs.push(body.input);
					claudeStatus = "healthy";
					return jsonRes({ ok: true, job: { jobId: "job-claude", status: "succeeded",
						message: "Claude Code 登录完成。", authUrl: "https://claude.ai/oauth/authorize", deviceCode: null,
							awaitingInput: false, reauthMode: "manual_code", fallbackCommand: "claude auth login" } });
				}
				return jsonRes({ ok: true });
			});

			act(() => { root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" />); });
			await flushUntil(() => container.querySelector('[data-runtime-slot="codex-1"]') !== null);

			expect(container.querySelector('[data-runtime-pools-locality="remote"]')?.textContent).toContain("远端模式");
			expect(container.querySelector('[data-runtime-pools-attention="2"]')?.textContent).toContain("2 个需重登");

			// 1. Codex device-code modal: transient poll error -> retry resumes SAME jobId without second POST
			vi.useFakeTimers();
			await act(async () => { (container.querySelector('[data-slot-reauth="codex-1"]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			expect(container.querySelector('[data-reauth-device-code]')?.textContent).toBe("WXYZ-4829");
			expect(container.querySelector('[data-reauth-copy-code]')?.getAttribute("aria-label")).toBe("复制设备码");
			expect(container.textContent).not.toContain("raw terminal should stay hidden");

			await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
			expect(container.querySelector('[data-reauth-error]')?.textContent).toContain("查询登录状态失败：请稍后重试");

			await act(async () => { (container.querySelector('[data-reauth-retry]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
			expect(codexPostCount).toBe(1);
			expect(codexPolls).toBe(2);
			expect(container.querySelector('[data-reauth-succeeded]')?.textContent).toContain("登录已恢复，账号已恢复可用");
			await act(async () => { (container.querySelector('[data-reauth-done]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			vi.useRealTimers();
			await flush();
			expect(container.querySelector('[data-runtime-slot="codex-1"]')?.getAttribute("data-runtime-slot-status"))
				.toBe("healthy");

			// 2. Remote Claude Code manual_code flow + input aria-label
			await act(async () => { (container.querySelector('[data-slot-reauth="claude-1"]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			const input = container.querySelector('[data-reauth-code-input]') as HTMLInputElement;
			expect(input.getAttribute("aria-label")).toBe("授权回执码");
			await act(async () => { setInput(input, "mycode#mystate"); await Promise.resolve(); });
			await act(async () => { (container.querySelector('[data-reauth-submit-code]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			expect(submittedInputs).toEqual(["mycode#mystate"]);
			expect(container.querySelector('[data-reauth-succeeded]')).not.toBeNull();
			await act(async () => { (container.querySelector('[data-reauth-done]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });

			// 3. Devin honest terminal fallback + copy button aria-label
			await act(async () => { (container.querySelector('[data-slot-reauth="devin-1"]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			expect(container.querySelector('[data-reauth-terminal-fallback] button[aria-label="复制终端命令"]')).not.toBeNull();
		});

		it("prevents cross-slot async race and cancels orphan job when slot A response arrives after switching to slot B",
			async () => {
			let resolveSlotA!: (res: Response) => void;
			const cancelledUrls: string[] = [];

			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/runtime-pools") && method === "GET") {
					return jsonRes({
						ok: true, clientLocality: "remote",
						slots: [
							{ nodeId: "node-1", slotId: "slot-a", cli: "codex", status: "auth_required",
								quarantineReason: null, reauthMode: "device_auth", reauthSupported: true,
									reauthCommandHint: "codex login --device-auth", clearAuthSupported: true },
							{ nodeId: "node-1", slotId: "slot-b", cli: "kimi", status: "auth_required", quarantineReason: null,
								reauthMode: "device_auth", reauthSupported: true, reauthCommandHint: "kimi login", clearAuthSupported: true },
						],
					});
				}
				if (url.endsWith("/api/runtime-pools/node-1/slot-a/reauth")) {
					return await new Promise<Response>((resolve) => { resolveSlotA = resolve; });
				}
				if (url.endsWith("/api/runtime-pools/node-1/slot-b/reauth")) {
					return jsonRes({
						ok: true,
						job: { jobId: "job-b", status: "running", message: "等待 B", authUrl: "https://code.kimi.com/device",
							deviceCode: "BBBB-2222", reauthMode: "device_auth", fallbackCommand: "kimi login" },
					});
				}
				if (url.includes("/cancel") && method === "POST") {
					cancelledUrls.push(url);
					return jsonRes({ ok: true });
				}
				return jsonRes({ ok: true });
			});

			act(() => { root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" />); });
			await flushUntil(() => container.querySelector('[data-slot-reauth="slot-a"]') !== null);

			// Open slot A (POST in flight), close, then open slot B
			await act(async () => { (container.querySelector('[data-slot-reauth="slot-a"]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			await act(async () => { (container.querySelector('[data-reauth-close]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			await act(async () => { (container.querySelector('[data-slot-reauth="slot-b"]') as HTMLButtonElement)
				.click(); await Promise.resolve(); });
			expect(container.querySelector('[data-reauth-device-code]')?.textContent).toBe("BBBB-2222");

			// Now slot A's late POST resolves -> must NOT overwrite slot B and MUST cancel orphan job-a!
			await act(async () => {
				resolveSlotA(jsonRes({
					ok: true,
					job: { jobId: "job-a", status: "running", message: "等待 A", authUrl: "https://auth.openai.com/codex/device",
						deviceCode: "AAAA-1111", reauthMode: "device_auth", fallbackCommand: "codex login --device-auth" },
				}));
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(container.querySelector('[data-reauth-device-code]')?.textContent).toBe("BBBB-2222");
			expect(cancelledUrls.some((u) => u.includes("/job-a/cancel"))).toBe(true);
		});

		it("shows warning probation badge instead of danger relogin badge when only probation slots exist", async () => {
			const fetchImpl: typeof fetch = vi.fn(async () =>
				jsonRes({
					ok: true, localNodeId: "node-1", clientLocality: "remote",
					slots: [
						{ nodeId: "node-1", slotId: "codex-prob", cli: "codex", status: "probation",
							quarantineReason: "auth_probation", reauthMode: "device_auth", reauthSupported: true,
								reauthCommandHint: "codex login --device-auth", clearAuthSupported: true },
						{ nodeId: "node-1", slotId: "codex-ok", cli: "codex", status: "healthy", quarantineReason: null,
							reauthMode: "device_auth", reauthSupported: true, reauthCommandHint: "codex login --device-auth",
								clearAuthSupported: true },
					],
				}),
			);

			act(() => { root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" />); });
			await flushUntil(() => container.querySelector('[data-runtime-slot="codex-prob"]') !== null);

			expect(container.querySelector("[data-runtime-pools-attention]")).toBeNull();
			expect(container.textContent).not.toContain("需重登");
			const probBadge = container.querySelector('[data-runtime-pools-probation="1"]');
			expect(probBadge?.textContent).toBe("1 个观察中");
			expect(probBadge?.className).toContain("bg-warn-surface");
			expect(probBadge?.className).not.toContain("bg-danger-surface");
			expect(container.querySelector('[data-slot-clear-auth="codex-prob"]')).not.toBeNull();
			const reauthBtn = container.querySelector('[data-slot-reauth="codex-prob"]');
			expect(reauthBtn?.className).toContain("bg-sheet");
			expect(reauthBtn?.className).not.toContain("bg-sig");
		});

		it("separates auth_required and probation counts/tones in mixed pools and prioritizes auth_required in pickAuthSlot",
			async () => {
			const slots: RuntimeSlotItem[] = [
				{ nodeId: "node-1", slotId: "codex-prob-1", cli: "codex", status: "probation",
					quarantineReason: "auth_probation", reauthMode: "device_auth", reauthSupported: true,
						reauthCommandHint: "codex login --device-auth", clearAuthSupported: true },
				{ nodeId: "node-1", slotId: "codex-auth-1", cli: "codex", status: "auth_required",
					quarantineReason: "token expired", reauthMode: "device_auth", reauthSupported: true,
						reauthCommandHint: "codex login --device-auth", clearAuthSupported: true },
				{ nodeId: "node-1", slotId: "claude-prob-1", cli: "claude", status: "probation",
					quarantineReason: "ambiguous startup auth timeout", reauthMode: "manual_code", reauthSupported: true,
						reauthCommandHint: "claude auth login", clearAuthSupported: true },
			];
			const fetchImpl: typeof fetch = vi.fn(async () => jsonRes({ ok: true, localNodeId: "node-1",
				clientLocality: "remote", slots }));

			act(() => { root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" />); });
			await flushUntil(() => container.querySelector('[data-runtime-slot="codex-auth-1"]') !== null);

			const dangerBadge = container.querySelector('[data-runtime-pools-attention="1"]');
			expect(dangerBadge?.textContent).toBe("1 个需重登");
			expect(dangerBadge?.className).toContain("bg-danger-surface");

			const probBadge = container.querySelector('[data-runtime-pools-probation="2"]');
			expect(probBadge?.textContent).toBe("2 个观察中");
			expect(probBadge?.className).toContain("bg-warn-surface");

			expect(container.querySelector('[data-slot-reauth="codex-auth-1"]')?.className).toContain("bg-sig");
			expect(container.querySelector('[data-slot-reauth="codex-prob-1"]')?.className).toContain("bg-sheet");
			expect(pickReauthTarget(slots, "codex")?.slotId).toBe("codex-auth-1");
			expect(pickReauthTarget(slots, "claude")?.slotId).toBe("claude-prob-1");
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

describe("Inline chat auth recovery card", () => {
	function setInput(el: HTMLInputElement, value: string): void {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	}

	const makeActor = (overrides: Partial<WireActor>): WireActor => ({
		id: "agent1", kind: "root", name: "Leaf Agent", status: "idle", model: "delegate:codex",
			updatedAt: Date.now(), ...overrides,
	});

	describe("Step 2: Inline chat auth recovery card & loopback fallback", () => {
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

		it.each([
			["pinned_node_offline", "指定协作设备当前离线", "查看协作设备"],
			["remote_cas_workdir_error", "工作目录不存在或无法访问", "检查工作目录"],
			["codex_cli_rate_limited_429", "当前工具触发限流冷却", "更换工具"],
		])("explains held reason %s without offering login", (reason, label, action) => {
			const actor = makeActor({ runtimeState: { kind: "held", reason, updatedAt: Date.now() } });
			const open = vi.fn();
			act(() => root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null}
				messages={[]} awaitingReplySince={null} onOpenSettings={open} />));
			expect(container.textContent).toContain(label);
			expect(container.textContent).not.toContain(reason);
			expect(container.querySelector("[data-chat-inline-reauth]")).toBeNull();
			const button = container.querySelector<HTMLButtonElement>("[data-runtime-open-settings]")!;
			expect(button.textContent).toBe(action);
			act(() => button.click());
			expect(open).toHaveBeenCalledOnce();
		});

		it("names the unapproved tool and links to settings without asking for login", () => {
			const actor = makeActor({ runtimeState: { kind: "held", reason: "cli_not_authorized:agy",
				pendingInboxCount: 1, updatedAt: Date.now() } });
			const open = vi.fn();
			act(() => root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null}
				messages={[]} awaitingReplySince={Date.now()} onOpenSettings={open} />));
			expect(container.textContent).toMatch(/未授权.*Antigravity/);
			expect(container.textContent).not.toMatch(/登录|cli_not_authorized/);
			act(() => container.querySelector<HTMLButtonElement>("[data-runtime-open-settings]")!.click());
			expect(open).toHaveBeenCalledOnce();
		});

		it("does NOT show inline auth recovery card on normal timeout, network error, or 429 cooldown", () => {
			const nonAuthCases: WireActor[] = [
				makeActor({ status: "error", statusLine: "ETIMEDOUT: request timed out after 30s" }),
				makeActor({ status: "error", statusLine: "TypeError: fetch failed (502 Bad Gateway)" }),
				makeActor({ status: "idle", runtimeState: { kind: "cooldown", reason: "rate_limited",
					retryAt: Date.now() + 10_000, updatedAt: Date.now() } }),
				makeActor({ status: "idle" }),
			];
			for (const actor of nonAuthCases) {
				act(() => {
					root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null}
						messages={[]} awaitingReplySince={null} />);
				});
				expect(container.querySelector("[data-chat-auth-recovery]")).toBeNull();
				expect(container.querySelector("[data-chat-inline-reauth]")).toBeNull();
			}
		});

		it(
			"shows inline recovery card on auth_expired / invalid_grant / login_required, runs in-place " +
				"reauth modal, and automatically resumes the held task",
			async () => {
			const onAuthRecovered = vi.fn();
			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/runtime-pools") && method === "GET") {
					return jsonRes({
						ok: true, clientLocality: "remote",
						slots: [{ nodeId: "node-1", slotId: "codex-1", cli: "codex", status: "auth_required",
							quarantineReason: "invalid_grant", reauthMode: "device_auth", reauthSupported: true,
								reauthCommandHint: "codex login --device-auth", clearAuthSupported: true }],
					});
				}
				if (url.endsWith("/api/runtime-pools/node-1/codex-1/reauth") && method === "POST") {
					return jsonRes({
						ok: true,
						job: { jobId: "job-inline-1", status: "running", message: "等待设备码授权…",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "ABCD-9988", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth" },
					});
				}
				if (url.endsWith("/api/runtime-pools/reauth/job-inline-1") && method === "GET") {
					return jsonRes({
						ok: true,
						job: { jobId: "job-inline-1", status: "succeeded", message: "Codex CLI 登录完成，已自动解除该槽位认证隔离。",
							authUrl: "https://auth.openai.com/codex/device", deviceCode: "ABCD-9988", reauthMode: "device_auth",
								fallbackCommand: "codex login --device-auth" },
					});
				}
				if (url.endsWith("/api/actors/agent1/resume") && method === "POST") return jsonRes({ ok: true,
					resumed: true, status: "idle" });
				return jsonRes({ ok: true });
			});

			const blockedActor = makeActor({ status: "error", statusLine: "invalid_grant: codex token auth_expired" });
			act(() => {
				root.render(
					<ChatRuntimeStatusStrip
						actor={blockedActor} allActors={[blockedActor]} activeIssueId={null} messages={[]} awaitingReplySince={null}
						fetchImpl={fetchImpl} onAuthRecovered={onAuthRecovered}
					/>,
				);
			});

			expect(container.querySelector('[data-chat-auth-recovery="true"]')).not.toBeNull();
			const reauthBtn = container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]");
			expect(reauthBtn).not.toBeNull();

			vi.useFakeTimers();
			await act(async () => { reauthBtn!.click(); await Promise.resolve(); await Promise.resolve(); });
			await act(async () => { await vi.dynamicImportSettled(); });
			expect(container.querySelector("[data-reauth-device-code]")?.textContent).toBe("ABCD-9988");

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
			"renders remote loopback-blocked terminal fallback (no dead link) and local loopback " +
				"manual-paste toggle in shared RuntimeReauthDialog",
			async () => {
			const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
			const onCodeChange = vi.fn();

			// 1. Remote loopbackBlocked -> hides dead link and shows terminal command fallback
			act(() => {
				root.render(
					<RuntimeReauthDialog
						activeSlot={{ slotId: "pi:default", cli: "pi", reauthMode: "browser_url", reauthSupported: true,
							reauthCommandHint: "pi auth login" }}
						job={{ status: "running", message: "检测到纯本机回环回调链接，已拦截死链", authUrl: null, deviceCode: null,
							loopbackRedirect: true, loopbackBlocked: true, reauthMode: "terminal_command",
								fallbackCommand: "pi auth login" }}
						locality="remote" modalErr={null} codeInput="" submitting={false} onCodeChange={onCodeChange}
							onSubmitCode={onSubmit} onRetry={() => {}} onClose={() => {}}
					/>,
				);
			});
			expect(container.querySelector("[data-reauth-auth-url]")).toBeNull();
			expect(container.querySelector('[data-reauth-loopback-blocked="true"]')?.textContent).toContain("pi auth login");

			expect(container.textContent).toContain("远端服务账号 · 终端命令");
			expect(container.textContent).not.toContain("本机账号");
			expect(container.querySelector("[data-reauth-close]")?.textContent).toBe("关闭");

			// 2. Local browser_url with loopbackRedirect -> allows expanding manual callback URL paste fallback
			act(() => {
				root.render(
					<RuntimeReauthDialog
						activeSlot={{ slotId: "claude-1", cli: "claude", reauthMode: "browser_url", reauthSupported: true,
							reauthCommandHint: "claude auth login" }}
						job={{ status: "running", message: "等待浏览器回跳…",
							authUrl: "https://claude.ai/oauth/authorize?redirect_uri=http://localhost:54321/cb",
								deviceCode: null, loopbackRedirect: true, reauthMode: "browser_url", fallbackCommand: "claude auth login" }}
						locality="local" modalErr={null} codeInput="http://localhost:54321/cb?code=abc" submitting={false}
							onCodeChange={onCodeChange} onSubmitCode={onSubmit} onRetry={() => {}} onClose={() => {}}
					/>,
				);
			});
			expect(container.textContent).toContain("本机账号 · 浏览器自动回跳 · 账号 claude-1");
			expect(container.textContent).not.toContain("槽位");
			expect(container.querySelector("[data-reauth-close]")?.textContent).toBe("取消登录");
			const toggle = container.querySelector<HTMLButtonElement>("[data-reauth-loopback-paste-toggle]");
			expect(toggle).not.toBeNull();
			await act(async () => { toggle!.click(); await Promise.resolve(); });
			await flushUntil(() => container.querySelector("[data-reauth-code-input]") !== null);
			expect(container.querySelector("[data-reauth-loopback-hint]")?.textContent).toContain("localhost/127.0.0.1");
			const input = container.querySelector<HTMLInputElement>("[data-reauth-code-input]")!;
			act(() => { setInput(input, "http://localhost:54321/cb?code=abc"); });
			await act(async () => { container.querySelector<HTMLButtonElement>("[data-reauth-submit-code]")
				?.click(); await Promise.resolve(); });
			expect(onSubmit).toHaveBeenCalledTimes(1);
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

describe("Halted fatal slot reauth target selection", () => {
	const makeSlot = (overrides: Partial<RuntimeSlotItem>): RuntimeSlotItem => ({
		nodeId: "local", slotId: "agy-1", cli: "agy", status: "halted_fatal",
		quarantineReason: "HTTP 403 forbidden", reauthMode: "manual_code", reauthSupported: false,
		reauthCommandHint: "agy acp --login", clearAuthSupported: false, ...overrides,
	});

	const makeActor = (overrides: Partial<WireActor> = {}): WireActor => ({
		id: "agent1", kind: "root", name: "Leaf Agent", status: "held", model: "agy-cli", updatedAt: Date.now(),
		runtimeState: { kind: "held", reason: "agy_cli_auth_required", pendingInboxCount: 1, updatedAt: Date.now() },
		...overrides,
	});

	describe("inline reauth under halted_fatal slots, repeated failure feedback, settings link & actor resume compat",
		() => {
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

		it("pickReauthTarget selects halted_fatal slot instead of returning null when all matching CLI slots are halted",
			() => {
			const haltedAgy = makeSlot({ slotId: "agy-1", status: "halted_fatal" });
			const healthyClaude = makeSlot({ slotId: "claude-1", cli: "claude", status: "healthy",
				reauthMode: "browser_url", reauthSupported: true, reauthCommandHint: "claude auth login" });

			// All agy slots halted -> picks halted agy slot (never deadlocks with null)
			for (const hint of ["agy", "antigravity", "cli-antigravity", "cli-agy", "agy-cli"]) {
				expect(pickReauthTarget([haltedAgy, healthyClaude], hint)?.slotId).toBe("agy-1");
			}

			// Mixed pool -> still prefers non-halted slot over halted_fatal
			const authAgy = makeSlot({ slotId: "agy-2", status: "auth_required", reauthSupported: true });
			expect(pickReauthTarget([haltedAgy, authAgy], "agy")?.slotId).toBe("agy-2");

			// No matching CLI slots -> falls back to local default slot
			expect(pickReauthTarget([healthyClaude], "agy", "local", "local")).toMatchObject({
				slotId: "agy:default", cli: "agy", reauthCommandHint: "agy acp --login" });

			// No CLI hint -> still falls back to halted slot instead of null; returns null only when slots is empty
			expect(pickReauthTarget([haltedAgy], null)?.slotId).toBe("agy-1");
			expect(pickReauthTarget([], null)).toBeNull();
		});

		it("opens RuntimeReauthDialog with halted explanation and terminal command when all agy slots are halted_fatal",
			async () => {
			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.endsWith("/api/runtime-pools") && (init?.method ?? "GET").toUpperCase() === "GET") {
					return jsonRes({ ok: true, localNodeId: "local", clientLocality: "local", slots: [makeSlot(
						{ slotId: "agy-1" })] });
				}
				return jsonRes({ ok: true });
			});

			const actor = makeActor();
			act(() => {
				root.render(<ChatRuntimeStatusStrip actor={actor} allActors={[actor]} activeIssueId={null}
					messages={[]} awaitingReplySince={null} fetchImpl={fetchImpl} />);
			});

			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			await flushUntil(() => container.querySelector("[data-reauth-terminal-fallback]") !== null);

			expect(container.querySelector("[data-chat-auth-recovery-error]")).toBeNull();
			const fallback = container.querySelector("[data-reauth-terminal-fallback]");
			expect(fallback?.getAttribute("data-reauth-halted")).toBe("true");
			expect(fallback?.textContent).toContain("agy-1");
			expect(fallback?.textContent).toContain("HTTP 403 forbidden");
			expect(fallback?.textContent).toContain("agy acp --login");
		});

		it("keeps the inline login action available after repeated errors and reports each failed attempt",
			async () => {
			const onOpenSettings = vi.fn();
			const fetchImpl: typeof fetch = vi.fn(async () =>
				jsonRes({ ok: true, localNodeId: "local", clientLocality: "local", slots: [] }),
			);
			const genericHeld = makeActor({ model: undefined, runtimeState: { kind: "held", reason: "auth_required",
				pendingInboxCount: 1, updatedAt: Date.now() } });

			act(() => {
				root.render(
					<>
						<ToastHost />
						<ChatRuntimeStatusStrip actor={genericHeld} allActors={[genericHeld]} activeIssueId={null}
							messages={[]} awaitingReplySince={null} fetchImpl={fetchImpl} onOpenSettings={onOpenSettings} />
					</>,
				);
			});

			const reauthBtn = container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")!;
			await act(async () => { reauthBtn.click(); await Promise.resolve(); await Promise.resolve(); });
			const firstErr = container.querySelector("[data-chat-auth-recovery-error]");
			expect(firstErr?.getAttribute("role")).toBe("alert");
			expect(firstErr?.getAttribute("data-error-attempt")).toBe("1");
			expect(firstErr?.textContent).toBe("未找到可原地重登的账号，请前往设置页检查。");
			expect(container.querySelector("[data-toast-host]")?.textContent).toContain("未找到可原地重登的账号");

			// Second click with identical failure increments attempt and remounts alert node so user gets clear visual feedback
			await act(async () => { reauthBtn.click(); await Promise.resolve(); await Promise.resolve(); });
			const secondErr = container.querySelector("[data-chat-auth-recovery-error]");
			expect(secondErr).not.toBe(firstErr);
			expect(secondErr?.getAttribute("data-error-attempt")).toBe("2");
			expect(secondErr?.textContent).toContain("第 2 次");

			expect(reauthBtn.disabled).toBe(false);
			const switchToolBtn = container.querySelector<HTMLButtonElement>("[data-runtime-open-settings]");
			expect(switchToolBtn?.textContent).toBe("更换工具");
			act(() => { switchToolBtn?.click(); });
			expect(onOpenSettings).toHaveBeenCalledOnce();
		});

		async function startWithPendingResume() {
			const actor = makeActor(), onAuthRecovered = vi.fn();
			let finish!: (response: Response) => void;
			const resume = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
			const fetchImpl: typeof fetch = async (input, init) => {
				const url = String(input);
				if (url === "/api/runtime-pools") return jsonRes({ ok: true, slots: [] });
				if (url.endsWith("/reauth")) return jsonRes({ ok: true, job: { jobId: "job-ok", status: "succeeded" } });
				if (url === "/api/actors/agent1/resume" && init?.method === "POST") return resume();
				throw new Error(`Unexpected request ${url}`);
			};

			const render = (activeIssueId: string | null) => act(() => root.render(<ChatRuntimeStatusStrip
				actor={actor} allActors={[actor]} activeIssueId={activeIssueId} messages={[]} awaitingReplySince={null}
					fetchImpl={fetchImpl} onAuthRecovered={onAuthRecovered} />));
			render(null);
			await act(async () => { container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")!
				.click(); await flush(); });
			expect(resume).toHaveBeenCalledOnce();
			expect(onAuthRecovered).not.toHaveBeenCalled();
			expect(container.querySelector("[data-chat-auth-recovered], [data-reauth-succeeded]")).toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")?.disabled).toBe(true);
			return { render, finish, onAuthRecovered };
		}

		it.each([
			{ http: 404, body: { ok: false, error: "Not found" }, recovered: false },
			{ http: 501, body: { ok: false, code: "NOT_IMPLEMENTED", error: "Kernel bridge does not support actor.resume" },
				recovered: false },
			{ http: 200, body: { ok: false, error: "resume rejected" }, recovered: false },
			{ http: 200, body: { ok: false, error: { code: "CONFLICT" } }, recovered: false },
			{ http: 200, body: { ok: true, resumed: false, status: "held" }, recovered: false },
			{ http: 200, body: { ok: true, resumed: true, status: "idle" }, recovered: true },
			{ http: 200, body: { ok: true, resumed: false, status: "idle" }, recovered: true },
			{ http: 200, body: { ok: true, resumed: false, status: "running" }, recovered: true },
		])("waits for actor resume before confirming reauth ($http $body)", async ({ http, body, recovered }) => {
			const { finish, onAuthRecovered } = await startWithPendingResume();
			await act(async () => { finish(jsonRes(body, http)); await flush(); });
			if (recovered) {
				expect(onAuthRecovered).toHaveBeenCalledOnce();
				expect(container.querySelector("[data-chat-auth-recovered]")?.textContent).toContain("登录已恢复，正在继续刚才的任务");
				expect(container.querySelector("[data-chat-auth-recovery-error]")).toBeNull();
			} else {
				expect(onAuthRecovered).not.toHaveBeenCalled();
				expect(container.querySelector("[data-chat-auth-recovered], [data-reauth-succeeded]")).toBeNull();
				expect(container.querySelector("[data-chat-auth-recovery-error]")?.textContent).toBeTruthy();
				expect(container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")?.disabled).toBe(false);
			}
		});

		it("ignores a late resume response after switching issues", async () => {
			const { render, finish, onAuthRecovered } = await startWithPendingResume();
			render("I5374");
			await act(async () => { finish(jsonRes({ ok: true, resumed: true, status: "idle" })); await flush(); });
			expect(onAuthRecovered).not.toHaveBeenCalled();
			expect(container.querySelector(
				"[data-chat-auth-recovered], [data-reauth-succeeded], [data-chat-auth-recovery-error]")).toBeNull();
			expect(container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")?.disabled).toBe(false);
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

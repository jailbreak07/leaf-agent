// @vitest-environment jsdom
import type { RuntimeSlotItem } from "@/data/runtime-reauth.ts";
import { RuntimePoolsSection } from "@/features/settings/RuntimePoolsSection.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

function makeSlot(overrides: Partial<RuntimeSlotItem>): RuntimeSlotItem {
	return {
		nodeId: "local",
		slotId: "codex-a",
		cli: "codex",
		status: "halted_fatal",
		quarantineReason: "Account suspended (403)",
		reauthMode: "device_auth",
		reauthSupported: true,
		reauthCommandHint: "codex login --device-auth",
		clearAuthSupported: true,
		...overrides,
	};
}

describe("Settings runtime pools halted_fatal 403 recovery", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("includes halted_fatal slots in the attention badge count alongside auth_required while keeping probation separate", async () => {
		const fetchImpl: typeof fetch = vi.fn(async () =>
			jsonRes({
				ok: true,
				localNodeId: "local",
				clientLocality: "local",
				slots: [
					makeSlot({ slotId: "codex-a", status: "halted_fatal" }),
					makeSlot({
						slotId: "claude-a",
						cli: "claude",
						status: "auth_required",
						quarantineReason: "401 unauthorized",
						reauthMode: "browser_url",
						reauthCommandHint: "claude auth login",
					}),
					makeSlot({
						slotId: "codex-prob",
						status: "probation",
						quarantineReason: "auth_probation",
					}),
					makeSlot({
						slotId: "codex-ok",
						status: "healthy",
						quarantineReason: null,
					}),
				],
			}),
		);

		act(() => {
			root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" />);
		});
		await flushUntil(() => container.querySelector('[data-runtime-slot="codex-a"]') !== null);

		const attentionBadge = container.querySelector('[data-runtime-pools-attention="2"]');
		expect(attentionBadge).not.toBeNull();
		expect(attentionBadge?.textContent).toBe("2 个需重登");

		const probationBadge = container.querySelector('[data-runtime-pools-probation="1"]');
		expect(probationBadge?.textContent).toBe("1 个观察中");

		expect(container.querySelector('[data-slot-reauth="codex-a"]')?.textContent).toBe("重新登录");
		expect(container.querySelector('[data-slot-clear-auth="codex-a"]')?.textContent).toBe("解除隔离");
		expect(container.querySelector('[data-slot-clear-auth="codex-ok"]')).toBeNull();
	});

	it("keeps quota exhaustion manual and gives command-only slots distinct recovery guidance", async () => {
		const fetchImpl: typeof fetch = vi.fn(async () => jsonRes({
			ok: true,
			localNodeId: "local",
			clientLocality: "local",
			slots: [
				makeSlot({ slotId: "quota-a", status: "halted_fatal", quarantineReason: "quota_exhausted", reauthMode: "device_auth" }),
				makeSlot({ slotId: "terminal-a", status: "halted_fatal", quarantineReason: "manual_terminal_check", reauthMode: "terminal_command", reauthSupported: false, clearAuthSupported: false }),
			],
		}));

		act(() => {
			root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" />);
		});
		await flushUntil(() => container.querySelector('[data-runtime-slot="quota-a"]') !== null);

		const quotaRow = container.querySelector('[data-runtime-slot="quota-a"]')!;
		expect(quotaRow.textContent).toContain("额度已用尽");
		expect(quotaRow.textContent).toContain("当前账号额度已用尽，额度刷新后可手动恢复");
		expect(quotaRow.querySelector('[data-slot-clear-auth="quota-a"]')).not.toBeNull();
		expect(container.querySelector('[data-runtime-slot="terminal-a"]')?.textContent).toContain("需在终端完成登录或状态检查后恢复");
	});

	it("opens RuntimeReauthDialog for in-app relogin on a halted_fatal slot with reauthSupported=true and recovers health", async () => {
		let codexStatus: "halted_fatal" | "healthy" = "halted_fatal";
		const reauthPosts: string[] = [];
		const onAuthRecovered = vi.fn();

		const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? "GET").toUpperCase();

			if (url.endsWith("/api/runtime-pools") && method === "GET") {
				return jsonRes({
					ok: true,
					localNodeId: "local",
					clientLocality: "local",
					slots: [
						makeSlot({
							slotId: "codex-a",
							status: codexStatus,
							quarantineReason: codexStatus === "halted_fatal" ? "Account suspended (403)" : null,
						}),
					],
				});
			}

			if (url.endsWith("/api/runtime-pools/local/codex-a/reauth") && method === "POST") {
				reauthPosts.push(url);
				return jsonRes({
					ok: true,
					job: {
						jobId: "job-fatal-codex",
						status: "running",
						message: "等待设备码授权…",
						authUrl: "https://auth.openai.com/codex/device",
						deviceCode: "RCVR-4030",
						reauthMode: "device_auth",
						fallbackCommand: "codex login --device-auth",
					},
				});
			}

			if (url.endsWith("/api/runtime-pools/reauth/job-fatal-codex") && method === "GET") {
				codexStatus = "healthy";
				return jsonRes({
					ok: true,
					job: {
						jobId: "job-fatal-codex",
						status: "succeeded",
						message: "Codex CLI 登录完成，已解除 403 停用隔离。",
						authUrl: "https://auth.openai.com/codex/device",
						deviceCode: "RCVR-4030",
						reauthMode: "device_auth",
						fallbackCommand: "codex login --device-auth",
					},
				});
			}

			return jsonRes({ ok: true });
		});

		act(() => {
			root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" onAuthRecovered={onAuthRecovered} />);
		});
		await flushUntil(() => container.querySelector('[data-runtime-slot="codex-a"]') !== null);

		expect(container.querySelector('[data-runtime-pools-attention="1"]')?.textContent).toBe("1 个需重登");

		vi.useFakeTimers();
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-slot-reauth="codex-a"]')!.click();
			await Promise.resolve();
		});

		expect(reauthPosts).toEqual(["/api/runtime-pools/local/codex-a/reauth"]);
		expect(container.querySelector('[data-dialog-kind="runtime-reauth"]')).not.toBeNull();
		expect(container.querySelector("[data-reauth-terminal-fallback]")).toBeNull();
		expect(container.querySelector("[data-reauth-auth-url]")?.getAttribute("href")).toBe(
			"https://auth.openai.com/codex/device",
		);
		expect(container.querySelector("[data-reauth-device-code]")?.textContent).toBe("RCVR-4030");

		await act(async () => {
			await vi.advanceTimersByTimeAsync(1300);
		});

		expect(onAuthRecovered).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-reauth-succeeded]")?.textContent).toContain("登录已恢复");

		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-reauth-done]")!.click();
			await Promise.resolve();
		});
		vi.useRealTimers();
		await flush();

		expect(container.querySelector('[data-runtime-slot="codex-a"]')?.getAttribute("data-runtime-slot-status")).toBe(
			"healthy",
		);
		expect(container.querySelector("[data-runtime-pools-attention]")).toBeNull();
		expect(container.querySelector('[data-slot-clear-auth="codex-a"]')).toBeNull();
	});

	it("respects clearAuthSupported to unquarantine a halted_fatal slot and opens terminal fallback dialog when reauthSupported=false", async () => {
		let codexStatus: "halted_fatal" | "healthy" = "halted_fatal";
		const clearAuthPosts: string[] = [];
		const reauthPosts: string[] = [];
		const onAuthRecovered = vi.fn();

		const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? "GET").toUpperCase();

			if (url.endsWith("/api/runtime-pools") && method === "GET") {
				return jsonRes({
					ok: true,
					localNodeId: "local",
					clientLocality: "local",
					slots: [
						makeSlot({
							slotId: "codex-a",
							status: codexStatus,
							quarantineReason: codexStatus === "halted_fatal" ? "Account suspended (403)" : null,
							reauthSupported: true,
							clearAuthSupported: true,
						}),
						makeSlot({
							slotId: "agy-unseeded",
							cli: "agy",
							status: "halted_fatal",
							quarantineReason: "HTTP 403 forbidden",
							reauthMode: "manual_code",
							reauthSupported: false,
							reauthCommandHint: "agy acp --login",
							clearAuthSupported: false,
						}),
					],
				});
			}

			if (url.endsWith("/api/runtime-pools/local/codex-a/clear-auth") && method === "POST") {
				clearAuthPosts.push(url);
				codexStatus = "healthy";
				return jsonRes({
					ok: true,
					cleared: true,
					slot: { slotId: "codex-a", status: "healthy" },
				});
			}

			if (url.endsWith("/reauth") && method === "POST") {
				reauthPosts.push(url);
				return jsonRes({ ok: true });
			}

			return jsonRes({ ok: true });
		});

		act(() => {
			root.render(<RuntimePoolsSection fetchImpl={fetchImpl} cardCls="card" onAuthRecovered={onAuthRecovered} />);
		});
		await flushUntil(() => container.querySelector('[data-runtime-slot="codex-a"]') !== null);

		expect(container.querySelector('[data-runtime-pools-attention="2"]')?.textContent).toBe("2 个需重登");

		// Unseeded halted_fatal slot hides clear-auth when clearAuthSupported=false, but exposes terminal fallback guidance
		expect(container.querySelector('[data-slot-clear-auth="agy-unseeded"]')).toBeNull();
		const terminalBtn = container.querySelector<HTMLButtonElement>('[data-slot-reauth="agy-unseeded"]');
		expect(terminalBtn?.textContent).toBe("终端命令");

		await act(async () => {
			terminalBtn!.click();
			await Promise.resolve();
		});

		expect(reauthPosts).toEqual([]);
		const fallbackBox = container.querySelector('[data-reauth-terminal-fallback][data-reauth-halted="true"]');
		expect(fallbackBox).not.toBeNull();
		expect(fallbackBox?.textContent).toContain("agy-unseeded");
		expect(fallbackBox?.textContent).toContain("HTTP 403 forbidden");
		expect(fallbackBox?.textContent).toContain("agy acp --login");

		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-reauth-close]")!.click();
			await Promise.resolve();
		});

		// Seeded halted_fatal slot clears auth quarantine directly via POST /clear-auth
		const clearBtn = container.querySelector<HTMLButtonElement>('[data-slot-clear-auth="codex-a"]');
		expect(clearBtn).not.toBeNull();
		await act(async () => {
			clearBtn!.click();
			await flush();
		});

		expect(clearAuthPosts).toEqual(["/api/runtime-pools/local/codex-a/clear-auth"]);
		expect(onAuthRecovered).toHaveBeenCalledTimes(1);
		await flushUntil(
			() => container.querySelector('[data-runtime-slot="codex-a"]')?.getAttribute("data-runtime-slot-status") === "healthy",
		);
		expect(container.querySelector('[data-slot-clear-auth="codex-a"]')).toBeNull();
		expect(container.querySelector('[data-runtime-pools-attention="1"]')?.textContent).toBe("1 个需重登");
	});
});

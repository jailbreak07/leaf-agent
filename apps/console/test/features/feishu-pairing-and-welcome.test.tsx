// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChannelPairingPanel from "@/features/settings/FeishuPairingPanel.tsx";
import ChannelsSection from "@/features/settings/ChannelsSection.tsx";
import FeishuWelcomeEntry from "@/ui/integrations/FeishuWelcomeEntry.tsx";
import { jsonRes } from "../helpers/fixtures.ts";

describe("消息通道扫码接入", () => {
	let container: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("严格使用 begin/poll 会话字段，并从等待态进入已连接态", async () => {
		vi.useFakeTimers();
		let pollCount = 0;
		const requests: Array<{ action?: string; sessionId?: string }> = [];
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string; sessionId?: string };
			requests.push(body);
			if (body.action === "begin") return jsonRes({ pairing: { sessionId: "session-1", verificationUri: "https://example.test/verify", expiresAt: Date.now() + 10_000, intervalMs: 500 } });
			pollCount += 1;
			return jsonRes({ pairing: { sessionId: body.sessionId, status: pollCount > 1 ? "authorized" : "pending" } });
		});
		await act(async () => root.render(<ChannelPairingPanel fetchImpl={fetchImpl} />));
		await act(async () => container.querySelector<HTMLButtonElement>("[data-pairing-begin]")!.click());
		expect(requests[0]).toEqual({ action: "begin" });
		expect(container.textContent).toContain("等待手机飞书确认…");
		await act(async () => { await vi.dynamicImportSettled(); });
		const qrImg = container.querySelector<HTMLImageElement>("img[data-pairing-qr]");
		expect(qrImg?.src).toContain("data:image/svg+xml,");
		expect(qrImg?.style.backgroundColor).toBe("white");
		expect(qrImg?.classList.contains("bg-white")).toBe(false);
		await act(async () => { vi.advanceTimersByTime(500); await Promise.resolve(); });
		expect(requests[1]).toEqual({ action: "poll", sessionId: "session-1" });
		await act(async () => { vi.advanceTimersByTime(500); await Promise.resolve(); });
		expect(requests[2]).toEqual({ action: "poll", sessionId: "session-1" });
		expect(container.textContent).toContain("已连接 · 随时可在飞书发任务");
	});

	it.each(["local", "poll", "410"])("会话过期时只保留一个重新生成入口 (%s)", async (source) => {
		vi.useFakeTimers();
		let begins = 0;
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (JSON.parse(String(init?.body)).action === "poll") {
				return source === "410" ? jsonRes({ code: "PAIRING_SESSION_EXPIRED" }, 410) : jsonRes({ pairing: { status: "expired" } });
			}
			begins++;
			const expiresAt = Date.now() + (source === "local" && begins === 1 ? 200 : 10_000);
			return jsonRes({ pairing: { sessionId: String(begins), verificationUri: "https://example.test/" + begins, expiresAt, intervalMs: 500 } });
		});
		await act(async () => root.render(<ChannelPairingPanel fetchImpl={fetchImpl} />));
		await act(async () => container.querySelector<HTMLButtonElement>("[data-pairing-begin]")!.click());
		await act(async () => { await vi.advanceTimersByTimeAsync(source === "local" ? 200 : 500); });
		expect(fetchImpl).toHaveBeenCalledTimes(source === "local" ? 1 : 2);
		expect(container.textContent).toContain("二维码已过期");
		expect(container.querySelectorAll("button")).toHaveLength(1);
		const retry = container.querySelector<HTMLButtonElement>("[data-pairing-begin]")!;
		expect(retry.textContent).toBe("重新生成二维码");
		await act(async () => retry.click());
		expect(container.querySelector("a")?.href).toBe("https://example.test/2");
		expect(container.textContent).not.toContain("二维码已过期");
	});

	it.each(["begin", "poll"])("取消会中止在途请求，旧会话不能覆盖新二维码 (%s)", async (action) => {
		vi.useFakeTimers();
		const onConnected = vi.fn();
		const session = (id: string) => jsonRes({ pairing: { sessionId: id, verificationUri: "https://example.test/" + id, expiresAt: Date.now() + 10_000, intervalMs: 500 } });
		let resolveOld!: (response: Response) => void;
		let oldSignal: AbortSignal | null | undefined;
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (oldSignal) return session("new");
			if (JSON.parse(String(init?.body)).action !== action) return session("old");
			oldSignal = init?.signal;
			return new Promise<Response>(resolve => { resolveOld = resolve; });
		});
		await act(async () => root.render(<ChannelPairingPanel fetchImpl={fetchImpl} onConnected={onConnected} />));
		const clickAction = () => act(async () => container.querySelector("button")!.click());
		await clickAction();
		if (action === "poll") await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		expect(container.querySelectorAll("button")).toHaveLength(1);
		expect(container.querySelector("button")?.textContent).toBe("取消");
		await clickAction();
		expect(oldSignal?.aborted).toBe(true);
		expect(container.querySelector("[data-pairing-pending]")).toBeNull();
		await clickAction();
		await act(async () => resolveOld(action === "begin" ? session("old") : jsonRes({ pairing: { status: "authorized" } })));
		expect(container.querySelector("a")?.href).toBe("https://example.test/new");
		expect(onConnected).not.toHaveBeenCalled();
		await clickAction();
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		expect(fetchImpl).toHaveBeenCalledTimes(action === "begin" ? 2 : 3);
	});

	it("切换时中止旧轮询，忽略迟到的授权，卸载时中止当前请求", async () => {
		vi.useFakeTimers();
		const polls: AbortSignal[] = [];
		let authorize!: (response: Response) => void;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const id = String(input).split("/").at(-2);
			const body = JSON.parse(String(init?.body));
			if (body.action === "begin") return jsonRes({ pairing: { sessionId: id, verificationUri: "https://example.test/" + id, expiresAt: Date.now() + 10_000, intervalMs: 500 } });
			expect(body).toEqual({ action: "poll", sessionId: id });
			polls.push(init!.signal!);
			return new Promise<Response>(resolve => { authorize = resolve; });
		});
		const onConnected = vi.fn();
		await act(async () => root.render(<ChannelPairingPanel onboarding fetchImpl={fetchImpl} onConnected={onConnected} />));
		const [feishu, dingtalk] = container.querySelectorAll("button");
		await act(async () => feishu!.click());
		await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		await act(async () => dingtalk!.click());
		expect(polls[0]?.aborted).toBe(true);
		await act(async () => authorize(jsonRes({ pairing: { status: "authorized" } })));
		expect(onConnected).not.toHaveBeenCalled();
		expect(container.querySelector("a")?.href).toBe("https://example.test/dingtalk");
		await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		expect(polls[1]?.aborted).toBe(false);
		await act(async () => root.render(null));
		expect(polls[1]?.aborted).toBe(true);
	});

	it("钉钉授权后仍需认领时展示指令，切回不重复创建机器人", async () => {
		vi.useFakeTimers();
		const command = "/pair " + "a".repeat(32);
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (JSON.parse(String(init?.body)).action === "poll") return jsonRes({ pairing: {
				status: "authorized", channel: { pairing: { required: true, paired: false, command } },
			} });
			return jsonRes({ pairing: { sessionId: "session", verificationUri: "https://example.test/verify", expiresAt: Date.now() + 10_000, intervalMs: 500 } });
		});
		await act(async () => root.render(<ChannelPairingPanel onboarding fetchImpl={fetchImpl} />));
		const [feishu, dingtalk] = container.querySelectorAll("button");
		await act(async () => dingtalk!.click());
		await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		expect(container.querySelector("[data-settings-channel-pairing=dingtalk] code")?.textContent).toBe(command);
		expect(container.textContent).not.toContain("已连接");
		await act(async () => feishu!.click());
		expect(container.textContent).not.toContain(command);
		await act(async () => dingtalk!.click());
		expect(container.textContent).toContain(command);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
	});

	it("欢迎入口直达延迟挂载的消息通道，保留返回路径", async () => {
		const openSettings = vi.fn(() => window.history.replaceState({ origin: "/chat" }, "", "/settings"));
		await act(async () => root.render(<FeishuWelcomeEntry visible onOpenSettings={openSettings} />));
		const entry = container.querySelector<HTMLButtonElement>("[data-feishu-welcome-entry]");
		expect(entry).not.toBeNull();
		expect(container.textContent).toContain("连接飞书或钉钉，手机随时发任务");
		const icons = entry!.querySelectorAll("svg");
		expect(icons).toHaveLength(2);
		expect(icons[1]?.getAttribute("class")).toContain("ml-auto");
		await act(async () => entry!.click());
		expect(openSettings).toHaveBeenCalledTimes(1);
		expect(location.hash).toBe("#settings-sec-channels");
		expect(window.history.state.origin).toBe("/chat");
		await act(async () => root.render(<ChannelsSection cardCls="card" fetchImpl={async () => jsonRes({ channels: [] })} />));
		expect(document.activeElement).toBe(container.querySelector("#settings-sec-channels"));
		window.history.replaceState(null, "", "/");
	});

	it("已配置时隐藏欢迎入口", async () => {
		await act(async () => root.render(<FeishuWelcomeEntry visible={false} onOpenSettings={() => undefined} />));
		expect(container.querySelector("[data-feishu-welcome-entry]")).toBeNull();
	});
});

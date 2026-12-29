// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChannelsSection from "@/features/settings/ChannelsSection.tsx";
import { jsonRes } from "../helpers/fixtures.ts";

const feishuField = [
	{ key: "appId", label: "App ID", kind: "text" as const, required: true },
	{ key: "appSecret", label: "App Secret", kind: "secret" as const, required: true },
];
const unconfigured = () => ({ id: "feishu", displayName: "飞书 / Lark", capabilities: { deviceSetup: true }, configFields: feishuField, configured: false, health: { status: "stopped" } });

describe("消息通道设置卡片", () => {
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

	it("按渠道能力启用扫码和折叠表单，未声明能力时即使飞书也只展示表单", async () => {
		const channels = [
			{ ...unconfigured(), capabilities: { deviceSetup: false } },
			{ ...unconfigured(), id: "dingtalk", displayName: "钉钉", configFields: [{ key: "clientId", label: "Client ID", kind: "text" }] },
			{ ...unconfigured(), id: "custom", displayName: "Custom" },
			{ id: "manual", configFields: feishuField },
		];
		const fetchImpl = vi.fn(async () => jsonRes({ channels }));
		await act(async () => root.render(<ChannelsSection cardCls="card" fetchImpl={fetchImpl} />));
		expect(container.querySelectorAll("[data-pairing-panel]")).toHaveLength(2);
		expect(container.querySelectorAll("[data-settings-channel-manual]")).toHaveLength(2);
		for (const id of ["manual", "feishu"]) {
			expect(container.querySelector<HTMLFormElement>(`[data-settings-channel=${id}] form`)?.hidden).toBe(false);
		}
		expect(container.querySelector("[data-pairing-begin=custom]")?.textContent).toBe("扫码一键配对");
		expect(container.querySelector("[data-pairing-begin=dingtalk]")?.textContent).toBe("扫码一键接入钉钉");
		expect(container.textContent).toContain("用钉钉手机端扫码即可自动创建并连接 Stream 机器人，免配公网回调与繁琐权限。");
		const card = container.querySelector("[data-settings-channel=dingtalk]")!;
		expect(card.querySelector("form")?.hidden).toBe(true);
		await act(async () => card.querySelector<HTMLButtonElement>("[data-settings-channel-manual]")!.click());
		expect(card.querySelector("form")?.hidden).toBe(false);
		expect(card.querySelector("form")?.textContent).toContain("Client ID");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("钉钉授权后刷新认领指令，不打断飞书扫码", async () => {
		vi.useFakeTimers();
		const command = "/pair " + "b".repeat(32);
		let configured = false;
		const polls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const dingtalk = { ...unconfigured(), id: "dingtalk", displayName: "钉钉", configured,
				pairing: configured ? { required: true, paired: false, command } : null };
			if (init?.method === "GET") return jsonRes({ channels: [unconfigured(), dingtalk] });
			const id = String(input).split("/").at(-2)!;
			const body = JSON.parse(String(init?.body));
			if (body.action === "begin") return jsonRes({ pairing: {
				sessionId: id, verificationUri: "https://example.test/" + id, expiresAt: Date.now() + 10_000, intervalMs: 500,
			} });
			polls.push(id);
			if (id === "feishu") return jsonRes({ pairing: { status: "pending" } });
			configured = true;
			return jsonRes({ pairing: { status: "authorized" } });
		});
		await act(async () => root.render(<ChannelsSection cardCls="card" fetchImpl={fetchImpl} />));
		for (const id of ["feishu", "dingtalk"]) {
			await act(async () => container.querySelector<HTMLButtonElement>(`[data-pairing-begin=${id}]`)!.click());
		}
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		expect(polls).toEqual(["feishu", "dingtalk", "feishu"]);
		expect(container.querySelector("[data-settings-channel-pairing=dingtalk] code")?.textContent).toBe(command);
		expect(container.querySelector("[data-pairing-pending=feishu] a")?.getAttribute("href")).toBe("https://example.test/feishu");
	});

	it("显示未绑定表单，保存后直接显示待配对指令并可复制", async () => {
		let configured = false;
		const pairCommand = "/pair " + "a".repeat(32);
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (method === "GET") return jsonRes({ ok: true, channels: [configured ? { ...unconfigured(), configured: true, health: { status: "ready" }, pairing: { required: true, paired: false, command: pairCommand }, config: { appId: "cli_demo" } } : unconfigured()] });
			configured = true;
			return jsonRes({ ok: true, channel: { ...unconfigured(), configured: true, pairing: { required: true, paired: false, command: pairCommand }, health: { status: "ready" } } });
		});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
		await act(async () => root.render(<ChannelsSection cardCls="card" fetchImpl={fetchImpl} />));
		expect(container.querySelector("[data-settings-channel=feishu]")).not.toBeNull();
		expect(container.querySelector("[data-pairing-begin=feishu]")?.textContent).toBe("扫码一键接入飞书");
		expect(container.textContent).toContain("用飞书手机端扫码即可自动创建并连接专属机器人，免填 App ID 与回调地址。");
		const manual = container.querySelector<HTMLButtonElement>("[data-settings-channel-manual=feishu]")!;
		expect(manual.textContent).toBe("手动填写凭据");
		expect(manual.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
		expect(manual.getAttribute("aria-expanded")).toBe("false");
		await act(async () => manual.click());
		expect(manual.getAttribute("aria-expanded")).toBe("true");
		expect(container.querySelector("form")?.hidden).toBe(false);
		const appId = container.querySelector<HTMLInputElement>("input")!;
		await act(async () => { appId.value = "cli_demo"; appId.dispatchEvent(new Event("input", { bubbles: true })); appId.dispatchEvent(new Event("change", { bubbles: true })); });
		await act(async () => container.querySelector<HTMLButtonElement>("[data-settings-channel-save=feishu]")!.click());
		expect(container.querySelector("[data-settings-channel-pairing=feishu]")).not.toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>("[data-settings-channel-copy=feishu]")!.click());
		expect(navigator.clipboard.writeText).toHaveBeenCalledWith(pairCommand);
	});

	it("已配置密钥留空仍可更新其他字段，并通过行内确认解绑", async () => {
		let deleted = false;
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if ((init?.method ?? "GET") === "DELETE") { deleted = true; return jsonRes({ ok: true }); }
			return jsonRes({ ok: true, channels: [{ ...unconfigured(), configured: !deleted, health: { status: "ready" }, config: { appId: "cli_saved" } }] });
		});
		await act(async () => root.render(<ChannelsSection cardCls="card" fetchImpl={fetchImpl} />));
		expect(container.querySelector<HTMLInputElement>("input[type=password]")?.placeholder).toBe("已保存密钥，留空则保持不变");
		await act(async () => container.querySelector<HTMLButtonElement>("[data-settings-channel-unbind=feishu]")!.click());
		expect(container.querySelector("[data-settings-channel-confirm-unbind=feishu]")).not.toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>("[data-settings-channel-confirm-unbind=feishu]")!.click());
		expect(deleted).toBe(true);
	});

	it("在托管模式使用同一组件时保持消息通道区块可见", async () => {
		const fetchImpl = vi.fn(async () => jsonRes({ ok: true, channels: [unconfigured()] }));
		await act(async () => root.render(<ChannelsSection cardCls="card" fetchImpl={fetchImpl} />));
		expect(container.querySelector("#settings-sec-channels")).not.toBeNull();
		expect(container.textContent).toContain("消息通道");
	});
});

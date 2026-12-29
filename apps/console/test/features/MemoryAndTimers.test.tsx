// @vitest-environment jsdom
import { syncStore } from "@/data/sync-store.ts";
import { MemoryAndTimers } from "@/features/settings/MemoryAndTimers.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";

let host: HTMLDivElement;
let root: Root;
const request = vi.fn<typeof fetch>();
const click = async (label: string) => {
	const button = Array.from(host.querySelectorAll("button, summary")).find(el => el.textContent === label);
	await act(async () => (button as HTMLElement).click());
};
const open = async (label: string, expected: string) => {
	await click(label);
	await flushUntil(() => !!host.textContent?.includes(expected));
	expect(host.textContent).toContain(expected);
};
const editor = () => host.querySelector("textarea")!;

beforeEach(async () => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(<MemoryAndTimers cardCls="" fetchImpl={request} />));
	expect(request).not.toHaveBeenCalled();
});
afterEach(async () => {
	await act(async () => root.unmount());
	syncStore.reset();
	host.remove();
	vi.restoreAllMocks();
	request.mockReset();
});

it("edits raw Markdown, keeps failed drafts, and confirms removal", async () => {
	const notes = [{ id: "note7", text: "# **原文**\n正文" }];
	request.mockResolvedValueOnce(jsonRes({ notes }))
		.mockResolvedValueOnce(jsonRes({ error: "写入失败" }, 500))
		.mockResolvedValueOnce(jsonRes({ ok: true }))
		.mockResolvedValueOnce(jsonRes({ notes: [{ id: "note7", text: "  新文" }] }))
		.mockResolvedValueOnce(jsonRes({ ok: true }))
		.mockResolvedValueOnce(jsonRes({ notes: [] }));
	await open("记忆（置顶笔记）", "原文");
	expect(host.querySelector("li button")?.textContent).toBe("原文");
	expect(host.querySelector("li button")?.classList.contains("px-2.5")).toBe(true);
	expect(String(request.mock.calls[0]![0])).toContain("/api/notes?systemPin=true");
	await click("原文");
	expect(editor().value).toBe(notes[0]!.text);
	await act(async () => setTextareaValue(editor(), "  新文"));
	await click("保存");
	expect(host.textContent).toContain("写入失败");
	expect(editor().value).toBe("  新文");
	await click("保存");
	expect(request.mock.calls[2]![1]).toMatchObject({ method: "PUT", body: JSON.stringify({ text: "  新文" }) });
	expect(String(request.mock.calls[2]![0])).toContain("/api/notes/note7");
	await click("新文");
	await click("移出记忆");
	act(() => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button")!.click());
	expect(request).toHaveBeenCalledTimes(4);
	await click("移出记忆");
	await act(async () => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button:last-child")!.click());
	expect(request.mock.calls[4]![1]?.method).toBe("DELETE");
	expect(host.textContent).toContain("暂无置顶笔记");
});

it("creates a workspace pin from text alone", async () => {
	request.mockResolvedValueOnce(jsonRes({ notes: [] })).mockResolvedValueOnce(jsonRes({ ok: true }))
		.mockResolvedValueOnce(jsonRes({ notes: [{ id: "note8", text: "中文" }] }));
	await open("记忆（置顶笔记）", "暂无置顶笔记");
	await click("新增记忆");
	await click("保存");
	expect(request).toHaveBeenCalledTimes(1);
	await act(async () => setTextareaValue(editor(), "中文"));
	await click("保存");
	expect(request.mock.calls[1]![1]).toMatchObject({ method: "POST", body: JSON.stringify({ text: "中文" }) });
	expect(host.textContent).toContain("中文");
});

it("shows Beijing time and cancels the selected reminder", async () => {
	request.mockResolvedValueOnce(jsonRes({ timers: [
		{ id: "inbox:9", kind: "alarm", every: 86400000, at: Date.UTC(2026, 11, 1, 5), text: "复盘" },
		{ id: "wait", kind: "wait", at: Date.UTC(2026, 11, 2), text: "等待消息" },
	] })).mockResolvedValueOnce(jsonRes({ ok: true })).mockResolvedValueOnce(jsonRes({ timers: [] }));
	await open("定时任务", "复盘");
	expect(host.textContent).toContain("13:00:00");
	expect(host.textContent).toContain("周期任务 · 下次");
	expect(host.textContent).toContain("无固定时间");
	await click("取消");
	await click("返回");
	expect(host.textContent).not.toContain("确认取消");
	await click("取消");
	expect(request).toHaveBeenCalledTimes(1);
	await click("确认取消");
	expect(String(request.mock.calls[1]![0])).toContain("/api/timers/inbox%3A9/cancel");
	expect(request.mock.calls[1]![1]?.method).toBe("POST");
	expect(host.textContent).toContain("暂无定时任务");
});

it("distinguishes conditional deadlines from ordinary reminders and cancels by full body", async () => {
	const alarm = { kind: "alarm", at: Date.UTC(2026, 11, 1, 5), text: "检查发布" };
	const raw = "if agent1:idle and load5>=0 for 2m timeout 1h";
	request.mockResolvedValueOnce(jsonRes({ timers: [
		{ ...alarm, id: "inbox:1", payload: { body: "检查发布\n甲项目" } },
		{ ...alarm, id: "inbox:2", payload: { text: "检查发布\n乙项目" } },
		{ ...alarm, id: "inbox:3", payload: { _schedule: { kind: "conditional", raw } } },
	] })).mockResolvedValueOnce(jsonRes({ ok: true })).mockResolvedValueOnce(jsonRes({ timers: [] }));
	await open("定时任务", "检查发布");
	const [first, second, conditional] = host.querySelectorAll("li");
	expect(first!.textContent).toMatch(/13:00:00检查发布\n甲项目/);
	expect(first!.textContent).not.toMatch(/条件|截止|周期/);
	expect(conditional!.textContent).toMatch(/条件触发 · 截止 .*13:00:00 · 主对话空闲 且 5分钟负载 >= 0 持续 2 分钟/);
	expect(second!.textContent).toContain("检查发布\n乙项目");
	await act(async () => second!.querySelector("button")!.click());
	expect(second!.textContent).toContain("确认取消");
	expect(request).toHaveBeenCalledTimes(1);
	await click("确认取消");
	expect(String(request.mock.calls[1]![0])).toContain("/api/timers/inbox%3A2/cancel");
});

it("prefers structured conditions and preserves the hold time", async () => {
	const condition = { clauses: [{ kind: "agent_idle", actorId: "agent1" }, { kind: "load1", op: "<", threshold: 1.5 }], holdMs: 5000 };
	request.mockResolvedValueOnce(jsonRes({ timers: [
		{ id: "inbox:4", kind: "alarm", at: Date.now(), text: "部署", payload: { _schedule: { kind: "conditional", condition, raw: "if agent1:idle and load1<1.5 for 5s" } } },
	] }));
	await open("定时任务", "部署");
	expect(host.textContent).toContain("主对话空闲 且 1分钟负载 < 1.5 持续 5 秒");
});

it("shows the per-session pin limit above 50 and clears it after refresh", async () => {
	const notes = Array.from({ length: 51 }, (_, i) => ({ id: `note${51 - i}`, text: `规则${51 - i}` }));
	request.mockResolvedValueOnce(jsonRes({ notes })).mockResolvedValueOnce(jsonRes({ notes: notes.slice(0, 50) }));
	await open("记忆（置顶笔记）", "规则51");
	expect(host.querySelector('[role="status"]')?.textContent).toContain("最多 50 条");
	expect(host.querySelectorAll("li")).toHaveLength(51);
	await click("刷新");
	await flushUntil(() => host.querySelectorAll("li").length === 50);
	expect(host.querySelectorAll("li")).toHaveLength(50);
	expect(host.textContent).not.toContain("最多 50 条");
});

it("distinguishes same-time same-body periodic timers by cadence and recipient in both row and cancel confirm", async () => {
	const at = Date.UTC(2026, 11, 1, 5);
	request.mockResolvedValueOnce(jsonRes({ timers: [
		{ id: "inbox:10", kind: "alarm", at, every: 3_600_000, to: ["user"], target_actor_id: "user", text: "检查每日数据", payload: { body: "检查每日数据", _schedule: { kind: "periodic", everyMs: 3_600_000, raw: "13:00 every 1h" } } },
		{ id: "inbox:11", kind: "alarm", at, every: 86_400_000, to: ["agent1"], target_actor_id: "agent1", text: "检查每日数据", payload: { body: "检查每日数据", _schedule: { kind: "periodic", everyMs: 86_400_000, raw: "13:00 every 1d" } } },
	] })).mockResolvedValueOnce(jsonRes({ ok: true })).mockResolvedValueOnce(jsonRes({ timers: [] }));
	await open("定时任务", "检查每日数据");
	const [hourly, daily] = host.querySelectorAll("li");
	expect(hourly!.textContent).toContain("每小时");
	expect(hourly!.textContent).toContain("发给 你");
	expect(hourly!.textContent).not.toContain("每天");
	expect(hourly!.textContent).not.toContain("主对话");
	expect(daily!.textContent).toContain("每天");
	expect(daily!.textContent).toContain("发给 主对话");
	expect(daily!.textContent).not.toContain("每小时");
	expect(daily!.textContent).not.toContain("发给 你");

	await act(async () => daily!.querySelector("button")!.click());
	expect(request).toHaveBeenCalledTimes(1);
	expect(daily!.textContent).toContain("将取消：");
	expect(daily!.textContent).toContain("每天");
	expect(daily!.textContent).toContain("发给 主对话");
	expect(daily!.textContent).toContain("检查每日数据");
	expect(hourly!.textContent).not.toContain("将取消：");
	await click("确认取消");
	expect(String(request.mock.calls[1]![0])).toContain("/api/timers/inbox%3A11/cancel");
	expect(request.mock.calls[1]![1]?.method).toBe("POST");
});

it("formats named recipients, periodic commands, cron/raw schedules, and wait targets", async () => {
	const at = Date.UTC(2026, 11, 1, 5);
	act(() => syncStore.hydrate(makeBootstrap({
		actors: [{ id: "agent2", kind: "worker", name: "巡检助手", status: "idle", updatedAt: at }],
	})));
	request.mockResolvedValueOnce(jsonRes({ timers: [
		{ id: "periodic-1", kind: "periodic", at, interval_ms: 1_800_000, target_actor_id: "agent1", command: "echo heartbeat", text: "echo heartbeat" },
		{ id: "inbox:20", kind: "alarm", at: at + 1_000, every: 7_200_000, to: ["user", "agent2"], text: "同步状态" },
		{ id: "inbox:21", kind: "alarm", at: at + 2_000, target_actor_id: "agent2", text: "工作日巡检", payload: { _schedule: { kind: "periodic", cron: "0 9 * * 1-5" } } },
		{ id: "wait-1", kind: "wait", at: at + 3_000, target_actor_id: "agent2", text: "等待构建" },
	] }));
	await open("定时任务", "echo heartbeat");
	const [cmd, multi, cron, wait] = host.querySelectorAll("li");
	expect(cmd!.textContent).toContain("每 30 分钟");
	expect(cmd!.textContent).toContain("目标 主对话");
	expect(multi!.textContent).toContain("每 2 小时");
	expect(multi!.textContent).toContain("发给 你、巡检助手");
	expect(cron!.textContent).toContain("0 9 * * 1-5");
	expect(cron!.textContent).toContain("发给 巡检助手");
	expect(wait!.textContent).toContain("无固定时间");
	expect(wait!.textContent).toContain("目标 巡检助手");
});

it("keeps the saved row and list offset while the follow-up read is pending", async () => {
	let refresh!: (res: Response) => void;
	const notes = Array.from({ length: 24 }, (_, i) => ({ id: `note${i}`, text: `row ${i}` }));
	request.mockResolvedValueOnce(jsonRes({ notes })).mockResolvedValueOnce(jsonRes({ id: notes[12]!.id }))
		.mockReturnValueOnce(new Promise(resolve => { refresh = resolve; }));
	await open("记忆（置顶笔记）", "row 12");
	host.querySelector("ul")!.scrollTop = 160;
	await click("row 12");
	await act(async () => setTextareaValue(editor(), "updated"));
	await click("保存");
	expect(request).toHaveBeenCalledTimes(3);
	expect(host.querySelectorAll("li")).toHaveLength(24);
	expect(host.querySelector("ul")?.scrollTop).toBe(160);
	expect(host.textContent).toContain("updated");
	expect(host.querySelector("#settings-sec-memory [role=status]")).toBeNull();
	await act(async () => refresh(jsonRes({ notes: [...notes, { id: "extra", text: "added elsewhere" }] })));
	expect(host.querySelectorAll("li")).toHaveLength(25);
});

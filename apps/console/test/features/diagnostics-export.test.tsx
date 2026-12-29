// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as toast from "@/ui/feedback/Toast.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { syncStore } from "@/data/sync-store.ts";
import { makeBootstrap } from "../helpers/fixtures.ts";

const host = document.createElement("div");
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
const report = "Leaf 0.1.3\nRunner activeTurns=0";
let root: ReturnType<typeof createRoot>;
const load = vi.fn();
beforeEach(async () => {
	root = createRoot(host);
	load.mockReset().mockImplementation(() => Response.json({ text: report }));
	const fetchImpl: typeof fetch = async (url, options) =>
		String(url).endsWith("/api/diagnostics/export") ? load(options) : Response.json({});
	await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
	expect(load).not.toHaveBeenCalled();
});
afterEach(() => {
	act(() => root.unmount());
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("shows the live service build in diagnostics without requesting an export", () => {
	const section = host.querySelector('[aria-labelledby="settings-diagnostics-heading"]')!;
	act(() => syncStore.hydrate(makeBootstrap({ build: "0.1.3+5132d3b" })));
	expect(section.textContent).toContain("服务构建 0.1.3+5132d3b");
	act(() => syncStore.hydrate(makeBootstrap({ build: "0.1.4+7bb9fc5" })));
	expect(section.textContent).toContain("服务构建 0.1.4+7bb9fc5");
	expect(section.textContent).toContain("本页初次连接 0.1.3+5132d3b");
	expect(load).not.toHaveBeenCalled();
	act(() => syncStore.reset());
});

it("copies the fetched text once and resets the confirmation", async () => {
	vi.useFakeTimers();
	const writeText = vi.fn();
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	let resolve!: (r: Response) => void;
	load.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
	act(() => button("复制诊断日志").click());
	expect(button("复制诊断日志").disabled).toBe(true);
	expect(button("导出诊断文件").disabled).toBe(true);
	expect(writeText).not.toHaveBeenCalled();
	await act(async () => resolve(Response.json({ text: report })));
	expect(load).toHaveBeenCalledWith(expect.objectContaining({ method: "GET", credentials: "include" }));
	expect(writeText).toHaveBeenCalledWith(report);
	expect(button("已复制")).toBeDefined();
	act(() => vi.advanceTimersByTime(1600));
	expect(button("复制诊断日志").disabled).toBe(false);
});

it("copies a fetched report over HTTP and removes the temporary field even if copying throws", async () => {
	vi.stubGlobal("navigator", { clipboard: undefined });
	let value: string | undefined;
	document.execCommand = () => {
		value = document.querySelector("textarea")?.value;
		return true;
	};
	try {
		await act(async () => button("复制诊断日志").click());
		expect(value).toBe(report);
		expect(button("已复制")).toBeDefined();
		document.execCommand = () => { throw new Error("denied"); };
		await act(async () => button("已复制").click());
		expect(host.textContent).toContain("复制失败");
		expect(button("已复制")).toBeUndefined();
		expect(document.querySelector("textarea")).toBeNull();
	} finally { Reflect.deleteProperty(document, "execCommand"); }
});

it("starts a WebKit clipboard write within the click gesture", async () => {
	vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Promise<Blob>>) {} });
	const write = vi.fn(async ([item]) => {
		const blob = await item.data["text/plain"];
		expect(await blob.text()).toBe(report);
	});
	vi.stubGlobal("navigator", { clipboard: { write } });
	await act(async () => {
		button("复制诊断日志").click();
		expect(write).toHaveBeenCalledOnce();
	});
	expect(button("已复制")).toBeDefined();
});

it("downloads a fresh plain text report with local time in its filename", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(2026, 0, 2, 9, 4, 5));
	const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
	const capture = vi.fn((_blob: Blob) => "blob:diagnostics");
	vi.stubGlobal("URL", class extends URL { static createObjectURL = capture; });
	await act(async () => button("导出诊断文件").click());
	expect(click.mock.contexts[0]).toMatchObject({ download: "leaf-diagnostics-20260102-090405.txt", href: "blob:diagnostics" });
	expect(await capture.mock.calls[0]![0].text()).toBe(report);
});

it("keeps server errors private, rejects empty reports and handles clipboard denials", async () => {
	const writeText = vi.fn().mockRejectedValue(new Error("denied"));
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
	load.mockReturnValueOnce(Response.json({ error: "private" }, { status: 403 })).mockReturnValueOnce(Response.json({}));
	await act(async () => button("导出诊断文件").click());
	expect(host.textContent).toContain("导出失败");
	expect(host.textContent).not.toContain("private");
	expect(click).not.toHaveBeenCalled();
	await act(async () => button("复制诊断日志").click());
	expect(writeText).not.toHaveBeenCalled();
	await act(async () => button("复制诊断日志").click());
	expect(writeText).toHaveBeenCalledOnce();
	expect(host.textContent).toContain("复制失败");
	expect(button("已复制")).toBeUndefined();
});

it.each([true, false])("reports a successful native export only when saved=%s", async saved => {
	const showToast = vi.spyOn(toast, "showToast").mockReturnValue("");
	const invoke = vi.fn().mockResolvedValue(saved);
	vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
	await act(async () => button("导出诊断文件").click());
	expect(invoke).toHaveBeenCalledWith("leaf_desktop_save_text_file", {
		name: expect.stringMatching(/^leaf-diagnostics-\d{8}-\d{6}\.txt$/), text: report,
	});
	if (saved) expect(showToast).toHaveBeenCalledWith({ message: "诊断文件已导出。", tone: "ok" });
	else expect(showToast).not.toHaveBeenCalled();
	expect(host.textContent).not.toContain("导出失败");
});

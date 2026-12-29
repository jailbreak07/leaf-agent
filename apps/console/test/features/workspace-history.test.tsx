// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { MessageActionButtons } from "@/features/chat/MessageRow.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";

const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(() => { document.body.append(host); root = createRoot(host); });
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
const dialog = () => document.querySelector("[data-confirm-popover]")!;
const confirm = () => dialog().querySelector<HTMLButtonElement>("button:last-child")!.click();
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label || b.ariaLabel === label)!;

it.each([["inbox:42", "inbox/42"], ["42", "inbox/42"], ["inbox:agent:3", "messages/inbox%3Aagent%3A3"]])("confirms before removing %s, retaining it on denial", async (id, path) => {
	const store = new SyncStore();
	const message = { id, text: "hello", role: "user" as const, threadId: "main", createdAt: 1 };
	store.messages.set(id, message);
	const request = vi.fn().mockResolvedValueOnce(Response.json({ code: "PERMISSION_DENIED" }, { status: 403 })).mockResolvedValueOnce(Response.json({ ok: true }));
	vi.stubGlobal("fetch", request);
	act(() => root.render(<MessageActionButtons message={message} authorLabel="你" store={store} />));
	await act(async () => button("删除消息").click());
	expect(dialog().textContent).toContain("不可恢复");
	act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(dialog()).toBeNull();
	expect(request).not.toHaveBeenCalled();
	await act(async () => button("删除消息").click());
	await act(async () => confirm());
	expect(store.messages.has(id)).toBe(true);
	await act(async () => button("删除消息").click());
	await act(async () => confirm());
	expect(request).toHaveBeenCalledWith(expect.stringContaining(`/api/${path}?confirm=true`), expect.objectContaining({ method: "DELETE", credentials: "include" }));
	expect(store.messages.has(id)).toBe(false);
	expect(store.deletedMessages.has(id)).toBe(true);
	act(() => root.render(<MessageActionButtons message={{ ...message, meta: { systemPin: true } }} authorLabel="你" store={store} />));
	expect(button("删除消息")).toBeUndefined();
});

it.each(["inbox:1", "1"])("a late delete response for %s cannot hide a new message with the same sequence", async id => {
	const message = { id, text: "old", role: "user" as const, threadId: "main", createdAt: 1 };
	const store = makeStore({ dbEpoch: "old", recentMessages: [message] });
	const remove = vi.spyOn(store, "removeHistory");
	let reply!: (res: Response) => void;
	const pending = new Promise<Response>(resolve => { reply = resolve; });
	const request = vi.fn(() => pending);
	vi.stubGlobal("fetch", request);
	act(() => root.render(<MessageActionButtons message={message} authorLabel="你" store={store} />));
	act(() => button("删除消息").click());
	act(confirm);
	act(() => root.render(null));

	const fresh = makeBootstrap({ dbEpoch: "new", recentMessages: [{ ...message, id: "inbox:1", text: "new" }] });
	store.hydrate(fresh);
	await act(async () => reply(Response.json({ ok: true })));
	expect(remove).not.toHaveBeenCalled();
	expect(store.deletedMessages.size).toBe(0);
	expect(store.messages.get("inbox:1")?.text).toBe("new");
	store.hydrate(fresh);
	expect(store.messages.get("inbox:1")?.text).toBe("new");
	expect(request).toHaveBeenCalledWith(expect.stringContaining("/api/inbox/1?confirm=true&dbEpoch=old"), expect.objectContaining({ method: "DELETE" }));
});

it("a stale page keeps its original epoch and prompts to reload on conflict", async () => {
	const message = { id: "inbox:1", text: "old", role: "user" as const, threadId: "main", createdAt: 1 };
	const store = makeStore({ dbEpoch: "old", recentMessages: [message] });
	const request = vi.fn(async () => Response.json({ code: "DB_EPOCH_MISMATCH" }, { status: 409 }));
	vi.stubGlobal("fetch", request);
	act(() => root.render(<><MessageActionButtons message={message} authorLabel="你" store={store} /><ToastHost /></>));
	store.hydrate(makeBootstrap({ dbEpoch: "new", recentMessages: [{ ...message, text: "new" }] }));
	await act(async () => button("删除消息").click());
	await act(async () => confirm());
	expect(request).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("dbEpoch=old"), expect.objectContaining({ method: "DELETE" }));
	expect(host.textContent).toContain("请刷新后重新确认删除");
	expect(store.messages.get(message.id)?.text).toBe("new");
});

it("removes an issue from the list and closes the detail after confirmation", async () => {
	const store = new SyncStore(), onClose = vi.fn();
	store.issues.set("I9", { id: "I9", title: "test", priority: 1, state: "open", updatedAt: 1, hasArtifacts: false, artifactCount: 0, sources: [] });
	const request = vi.fn(async () => Response.json({ ok: true }));
	act(() => root.render(<IssueHeaderBar issueId="I9" isModal={false} backLabel="返回" onClose={onClose} store={store} fetchImpl={request}
		stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }} />));
	act(() => button("更多操作").click());
	await act(async () => button("删除工单").click());
	expect(dialog().textContent).toMatch(/I9.*不可恢复/);
	await act(async () => confirm());
	expect(request).toHaveBeenCalledWith(expect.stringContaining("/api/issues/I9?confirm=true"), expect.objectContaining({ method: "DELETE" }));
	expect(store.issues.has("I9")).toBe(false);
	expect(onClose).toHaveBeenCalledOnce();
});

it("a late issue deletion leaves the restored issue and detail open", async () => {
	const issue = makeIssue(), store = makeStore({ dbEpoch: "old", openIssues: [issue] }), onClose = vi.fn();
	const request = vi.fn(async () => {
		store.hydrate(makeBootstrap({ dbEpoch: "new", openIssues: [{ ...issue, title: "restored" }] }));
		return Response.json({ ok: true });
	});
	act(() => root.render(<IssueHeaderBar issueId={issue.id} isModal={false} backLabel="返回" onClose={onClose} store={store} fetchImpl={request}
		stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }} />));
	act(() => button("更多操作").click());
	await act(async () => button("删除工单").click());
	await act(async () => confirm());
	expect(store.issues.get(issue.id)?.title).toBe("restored");
	expect(onClose).not.toHaveBeenCalled();
	expect(request).toHaveBeenCalledWith(expect.stringContaining("/api/issues/I1?confirm=true&dbEpoch=old"), expect.objectContaining({ method: "DELETE" }));
});

it("shows export progress and 429, then downloads the JSON backup on retry", async () => {
	let resolve!: (response: Response) => void;
	const pending = new Promise<Response>(done => { resolve = done; });
	let busy = true;
	const request: typeof fetch = async input => String(input).endsWith("/api/workspace/export?attachments=true")
		? busy ? pending : Response.json({ version: 2, attachmentsComplete: false }) : Response.json({});
	const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
	vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:backup"; } });
	await act(async () => root.render(<SettingsPage fetchImpl={request} />));
	act(() => button("导出备份").click());
	expect(button("正在导出…").disabled).toBe(true);
	await act(async () => resolve(Response.json({ code: "EXPORT_BUSY" }, { status: 429 })));
	expect(host.textContent).toContain("已有导出任务");
	expect(click).not.toHaveBeenCalled();
	busy = false;
	await act(async () => button("导出备份").click());
	expect(click.mock.contexts[0]).toMatchObject({ download: "leaf-workspace.json" });
	expect(host.textContent).toContain("原件未经脱敏");
	expect(host.textContent).toContain("另存缺失的原件");
});

it("warns that an anchor download cannot verify completeness before reset", async () => {
	const methods: string[] = [];
	vi.stubGlobal("showSaveFilePicker", undefined);
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		if (String(url).includes("/workspace/export")) methods.push(init?.method ?? "GET");
		return Response.json({});
	});
	const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
	await act(async () => root.render(<SettingsPage />));
	await act(async () => button("导出备份").click());
	expect(methods).toEqual(["HEAD"]);
	expect(click.mock.contexts[0]).toMatchObject({ download: "leaf-workspace.json" });
	expect(host.textContent).toContain("已发起下载，完整性未验证，清空前请核对");
	expect(host.textContent).not.toContain("备份已导出");
});

function enterWorkspace(field: HTMLInputElement, path: string) {
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, path);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it.each(["browser", "desktop without picker"])("keeps the workspace editable in a %s", async environment => {
	if (environment === "desktop without picker") {
		vi.stubGlobal("__LEAF_DESKTOP_BRIDGE__", { scanLocalTools: vi.fn(), getCapabilityConfig: vi.fn() });
	}
	await act(async () => root.render(<SettingsPage fetchImpl={async () => Response.json({ settings: {} })} />));
	expect(button("选择文件夹")).toBeUndefined();
	const field = host.querySelector<HTMLInputElement>("#settings-workspace-dir")!;
	expect(field.disabled).toBe(false);
	enterWorkspace(field, "/manual project");
	expect(field.value).toBe("/manual project");
	expect(button("保存更改").disabled).toBe(false);
});

it("locks a manual workspace draft while the native picker is open and restores editing on cancel", async () => {
	let cancel!: () => void;
	const pending = new Promise<null>(resolve => { cancel = () => resolve(null); });
	const invoke = vi.fn(() => pending);
	vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
	await act(async () => root.render(<SettingsPage fetchImpl={async () => Response.json({ settings: { workspaceDir: "/old" } })} />));
	const field = host.querySelector<HTMLInputElement>("#settings-workspace-dir")!;
	enterWorkspace(field, "/manual draft");
	expect(button("保存更改").disabled).toBe(false);
	act(() => button("选择文件夹").click());
	expect(button("选择文件夹").disabled).toBe(true);
	expect(field.disabled).toBe(true);
	expect(button("保存更改").disabled).toBe(true);
	await act(async () => cancel());
	expect(invoke).toHaveBeenCalledOnce();
	expect(field.value).toBe("/manual draft");
	expect(field.disabled).toBe(false);
	expect(button("选择文件夹").disabled).toBe(false);
	expect(button("保存更改").disabled).toBe(false);
	expect(host.textContent).not.toContain("选择文件夹失败");
});

it("preserves the workspace on cancel or failure and saves a native selection only on submit", async () => {
	const invoke = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce("/new project");
	vi.stubGlobal("__TAURI__", { core: { invoke } });
	const writes: unknown[] = [];
	const request: typeof fetch = async (input, init) => {
		if (String(input).endsWith("/api/settings") && init?.method === "PUT") writes.push(JSON.parse(String(init.body)));
		return Response.json({ ok: true, settings: { workspaceDir: "/old" }, workspaceDir: "/old" });
	};
	await act(async () => root.render(<SettingsPage fetchImpl={request} />));
	const field = host.querySelector<HTMLInputElement>("#settings-workspace-dir")!;
	await act(async () => button("选择文件夹").click());
	expect(invoke).toHaveBeenCalledWith("leaf_desktop_pick_workspace_directory", undefined);
	expect(field.value).toBe("/old");
	expect(host.textContent).not.toContain("选择文件夹失败");
	await act(async () => button("选择文件夹").click());
	expect(field.value).toBe("/old");
	expect(host.textContent).toContain("选择文件夹失败");
	await act(async () => button("选择文件夹").click());
	expect(field.value).toBe("/new project");
	expect(host.textContent).not.toContain("选择文件夹失败");
	expect(writes).toHaveLength(0);
	expect(button("保存更改").disabled).toBe(false);
	await act(async () => { field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
	expect(writes).toMatchObject([{ settings: { workspaceDir: "/new project" } }]);
});

it("streams bounded UTF-8 chunks to Save As and aborts a partial write without navigation", async () => {
	const invoke = vi.fn().mockResolvedValue(true);
	vi.stubGlobal("__TAURI__", { core: { invoke } });
	const click = vi.spyOn(HTMLAnchorElement.prototype, "click");
	const text = JSON.stringify({ data: "备份".repeat(50000), attachmentsComplete: true }) + "\n";
	const request: typeof fetch = async input => String(input).endsWith("/api/workspace/export?attachments=true")
		? new Response(text, { headers: { "content-type": "application/json" } }) : Response.json({});
	await act(async () => root.render(<SettingsPage fetchImpl={request} />));
	await act(async () => button("导出备份").click());
	const calls = invoke.mock.calls.map(([, args]) => args);
	expect(calls[0]).toMatchObject({ name: "leaf-workspace.json", phase: "start" });
	expect(calls.at(-1)).toMatchObject({ stream: calls[0].stream, phase: "finish" });
	const chunks = calls.slice(1, -1);
	expect(chunks.length).toBeGreaterThan(3);
	expect(chunks.every(a => a.phase === "append" && a.text.length <= 65536)).toBe(true);
	expect(chunks.map(a => a.text).join("")).toBe(text);
	expect(host.textContent).toContain("备份已导出");
	invoke.mockResolvedValueOnce(false);
	await act(async () => button("导出备份").click());
	expect(host.textContent).not.toContain("备份已导出");
	invoke.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("disk full"));
	await act(async () => button("导出备份").click());
	expect(invoke.mock.calls.at(-1)?.[1].phase).toBe("abort");
	expect(host.textContent).toContain("导出失败");
	expect(click).not.toHaveBeenCalled();
});

it("posts a selected backup as a File only after confirmation and reports conflicts and success", async () => {
	const changed = vi.spyOn(syncEngine, "workspaceChanged");
	const restore = vi.fn().mockResolvedValueOnce(Response.json({ code: "RESTORE_CONFLICT" }, { status: 409 }))
		.mockResolvedValueOnce(Response.json({ ok: true, dbEpoch: "imported", issues: 2, messages: 4, files: 3, incomplete: true }));
	const request: typeof fetch = async (input, init) => String(input).endsWith("/api/workspace/import") ? restore(init) : Response.json({});
	await act(async () => root.render(<SettingsPage fetchImpl={request} />));
	const picker = host.querySelector<HTMLInputElement>('input[type="file"][accept*="json"]')!;
	const pick = vi.spyOn(picker, "click");
	act(() => button("导入恢复").click());
	expect(pick).toHaveBeenCalledOnce();
	const file = new File(["{}"], "backup.json");
	Object.defineProperty(picker, "files", { value: [file] });
	const select = () => act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
	await select();
	expect(dialog().textContent).toContain("只导入可信来源的备份");
	act(() => dialog().querySelector("button")!.click());
	expect(restore).not.toHaveBeenCalled();
	await select();
	await act(async () => confirm());
	expect(host.textContent).toContain("同名文件");
	expect(restore.mock.calls[0]?.[0].body).toBe(file);
	expect(changed).not.toHaveBeenCalled();
	await select();
	await act(async () => confirm());
	expect(changed).toHaveBeenCalledWith("imported");
	expect(host.textContent).toContain("已恢复 2 个工单、4 条消息和 3 个文件");
	expect(host.textContent).toContain("可能缺少文件");
	expect(button("刷新查看")).toBeDefined();
});

it("opens native Save As before fetching workspace export and skips fetch on cancel (no WAL lock)", async () => {
	const events: string[] = [];
	const invoke = vi.fn(async (_cmd: string, args?: { phase?: string }) => {
		events.push(`save:${args?.phase}`);
		return args?.phase === "start" ? events.length > 1 : true;
	});
	vi.stubGlobal("__TAURI__", { core: { invoke } });
	const text = JSON.stringify({ data: "ok", attachmentsComplete: true }) + "\n";
	const request: typeof fetch = async input => {
		if (!String(input).endsWith("/api/workspace/export?attachments=true")) return Response.json({});
		events.push("fetch:export");
		return new Response(text, { headers: { "content-type": "application/json" } });
	};
	await act(async () => root.render(<SettingsPage fetchImpl={request} />));
	// 1st click: Save As returns false (user cancelled) -> export endpoint MUST NOT be called at all.
	await act(async () => button("导出备份").click());
	expect(events).toEqual(["save:start"]);
	// 2nd click: Save As returns true -> save:start runs BEFORE fetch:export.
	await act(async () => button("导出备份").click());
	expect(events.slice(1, 3)).toEqual(["save:start", "fetch:export"]);
	expect(events.at(-1)).toBe("save:finish");
});

it("streams browser backup via showSaveFilePicker before fetching and never buffers response.blob()", async () => {
	const events: string[] = [];
	const written: Uint8Array[] = [];
	const showSaveFilePicker = vi.fn(async () => {
		events.push("picker");
		return {
			createWritable: async () => ({
				write: async (chunk: Uint8Array) => { written.push(chunk); },
				close: async () => { events.push("close"); },
				abort: async () => { events.push("abort"); },
			}),
		};
	});
	vi.stubGlobal("showSaveFilePicker", showSaveFilePicker);
	const text = JSON.stringify({ version: 3, attachmentsComplete: true }) + "\n";
	const request: typeof fetch = async input => {
		if (!String(input).endsWith("/api/workspace/export?attachments=true")) return Response.json({});
		events.push("fetch:export");
		const res = new Response(text, { headers: { "content-type": "application/json" } });
		vi.spyOn(res, "blob").mockRejectedValue(new Error("must not call blob() when streaming"));
		return res;
	};
	await act(async () => root.render(<SettingsPage fetchImpl={request} />));
	await act(async () => button("导出备份").click());
	expect(events).toEqual(["picker", "fetch:export", "close"]);
	expect(Buffer.concat(written.map(c => Buffer.from(c))).toString("utf8")).toBe(text);
	expect(host.textContent).toContain("备份已导出");
});

it("surfaces native desktop download completion and failure feedback via ToastHost", async () => {
	let handler: ((ev: { payload?: { ok?: boolean; fileName?: string } }) => void) | undefined;
	const unlisten = vi.fn();
	vi.stubGlobal("__TAURI__", {
		event: {
			listen: vi.fn(async (event: string, cb: typeof handler) => {
				if (event === "leaf-desktop://download-result") handler = cb;
				return unlisten;
			}),
		},
	});
	await act(async () => root.render(<ToastHost />));
	expect(handler).toBeDefined();
	await act(async () => handler?.({ payload: { ok: true, fileName: "Owner's report.pdf" } }));
	expect(host.textContent).toContain("已保存 Owner's report.pdf");
	await act(async () => handler?.({ payload: { ok: false, fileName: "broken.zip" } }));
	expect(host.textContent).toContain("下载失败：broken.zip");
});

it("requires strong two-step confirmation for workspace reset, surfaces 409 busy, and succeeds when idle", async () => {
	const changed = vi.spyOn(syncEngine, "workspaceChanged");
	const reset = vi.fn()
		.mockResolvedValueOnce(Response.json({ code: "RESET_BUSY" }, { status: 409 }))
		.mockResolvedValueOnce(Response.json({ ok: true, dbEpoch: "empty", issues: 3, messages: 9 }));
	const request: typeof fetch = async (input, init) => String(input).includes("/api/workspace/reset") ? reset(input, init) : Response.json({});
	await act(async () => root.render(<SettingsPage fetchImpl={request} />));
	act(() => button("清空数据").click());
	const input = host.querySelector<HTMLInputElement>('input[aria-label="确认清空工作区"]')!;
	expect(input).toBeDefined();
	expect(button("确认清空").disabled).toBe(true);
	enterWorkspace(input, "wrong");
	expect(button("确认清空").disabled).toBe(true);
	expect(reset).not.toHaveBeenCalled();
	enterWorkspace(input, "清空");
	expect(button("确认清空").disabled).toBe(false);
	await act(async () => button("确认清空").click());
	expect(reset).toHaveBeenCalledWith(
		expect.stringContaining("/api/workspace/reset?confirm=true"),
		expect.objectContaining({ method: "POST", body: JSON.stringify({ confirm: true }) }),
	);
	expect(host.textContent).toContain("当前有运行中的任务");
	expect(changed).not.toHaveBeenCalled();
	await act(async () => button("确认清空").click());
	expect(changed).toHaveBeenCalledWith("empty");
	expect(host.textContent).toContain("工作区数据已清空，可刷新或立即导入备份");
	expect(host.querySelector('input[aria-label="确认清空工作区"]')).toBeNull();
	expect(button("刷新查看")).toBeDefined();
});

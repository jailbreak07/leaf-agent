// @vitest-environment jsdom
import { handleDesktopDownload } from "@/data/download.ts";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

function clickDownload(href = "/api/files/f1?download=1", options: MouseEventInit = {}) {
	const link = Object.assign(document.createElement("a"), { href, download: "附件.bin" });
	const icon = link.appendChild(document.createElement("span"));
	const event = new MouseEvent("click", { cancelable: true, ...options });
	Object.defineProperty(event, "target", { value: icon });
	const done = handleDesktopDownload(event);
	return { event, done };
}

it("prevents navigation immediately and streams arbitrary bytes after native Save As", async () => {
	const bytes = new Uint8Array(65539);
	bytes.set([0, 255, 128, 1], 65535);
	const invoke = vi.fn().mockResolvedValue(true);
	const fetch = vi.fn(async () => new Response(bytes));
	vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
	vi.stubGlobal("fetch", fetch);
	const { event, done } = clickDownload();
	expect(event.defaultPrevented).toBe(true);
	await done;
	expect(invoke.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[0]!);
	expect(fetch).toHaveBeenCalledWith(new URL("/api/files/f1?download=1", location.href).href, { mode: "same-origin", credentials: "same-origin" });
	const args = invoke.mock.calls.map(([command, payload]) => {
		expect(command).toBe("leaf_desktop_save_text_file");
		expect(payload.name).toBe("附件.bin");
		return payload;
	});
	expect(new Set(args.map(a => a.stream)).size).toBe(1);
	expect(args.map(a => a.phase)).toEqual(["startBinary", "append", "append", "finish"]);
	expect(args[1].bytes).toHaveLength(65536);
	expect(Uint8Array.from([...args[1].bytes, ...args[2].bytes])).toEqual(bytes);
});

it("does not open a request or emit an error when Save As is cancelled", async () => {
	const invoke = vi.fn().mockResolvedValue(false), fetch = vi.fn();
	vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
	vi.stubGlobal("fetch", fetch);
	await clickDownload().done;
	expect(invoke).toHaveBeenCalledTimes(1);
	expect(fetch).not.toHaveBeenCalled();
});

it.each(["http", "read", "write"])("aborts instead of publishing a partial file on %s failure", async (failure) => {
	const invoke = vi.fn(async (_, { phase }) => {
		if (phase === "append" && failure === "write") throw new Error("disk full");
		return true;
	});
	vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
	vi.stubGlobal("fetch", async () => {
		if (failure !== "read") return new Response("data", { status: failure === "http" ? 403 : 200 });
		let first = true;
		return new Response(new ReadableStream({
			pull(controller) {
				if (first) controller.enqueue(new Uint8Array([255]));
				else controller.error(new Error("connection lost"));
				first = false;
			},
		}));
	});
	await expect(clickDownload().done).rejects.toThrow();
	expect(invoke.mock.calls.map(([, arg]) => arg.phase)).toEqual(failure === "http"
		? ["startBinary", "abort"] : ["startBinary", "append", "abort"]);
});

it("leaves external, blob and modified clicks to the WebView", async () => {
	const invoke = vi.fn();
	vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
	for (const { event, done } of [clickDownload("https://example.org/file"), clickDownload("blob:" + location.origin + "/x"), clickDownload(undefined, { ctrlKey: true })]) {
		await done;
		expect(event.defaultPrevented).toBe(false);
	}
	expect(invoke).not.toHaveBeenCalled();
});

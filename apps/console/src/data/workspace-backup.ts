import { isNativeDesktopHost } from "../core/state/platform.ts";
import { apiFetch, notifyAuthIf401, resolveApiUrl, throwHttpError } from "./api.ts";
import { downloadText, triggerAnchor } from "./download.ts";

const COMPLETE_RE = /,"attachmentsComplete":(?:true|false)}\s*$/;
type SavePicker = (opts?: { suggestedName?: string; types?: { accept: Record<string, string[]> }[] }) => Promise<{ createWritable(): Promise<{ write(d: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }> }>;
async function streamBackup(open: () => Promise<Response>, write: (b: Uint8Array, d: TextDecoder) => Promise<string>, finish: () => Promise<unknown>, abort: () => Promise<unknown>) {
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		const res = await open();
		if (!res.body) throw new Error("备份中断");
		reader = res.body.getReader();
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let tail = "";
		for (let r = await reader.read(); !r.done; r = await reader.read()) tail = (tail + await write(r.value, decoder)).slice(-96);
		if (!COMPLETE_RE.test(tail = (tail + decoder.decode()).slice(-96))) throw new Error("备份中断");
		await finish(); return tail;
	} catch (error) { await abort().catch(() => {}); throw error; } finally { await reader?.cancel().catch(() => {}); }
}
// Pick destination before opening the export stream so SQLite WAL is never held open during Save As.
async function downloadBackup(name: string, open: () => Promise<Response>, directUrl?: string) {
	if (isNativeDesktopHost()) {
		const save = (await import("@/data/desktop/native-bridge-detect.ts")).detectNativeDesktopHostBridge()?.saveTextChunk;
		if (!save) throw new Error("无法连接桌面保存对话框");
		const id = crypto.randomUUID();
		if (!await save(name, id, "start")) return null;
		return streamBackup(open, async (bytes, decoder) => {
			let tail = "";
			for (let i = 0; i < bytes.length; i += 65536) { const t = decoder.decode(bytes.subarray(i, i + 65536), { stream: true }); await save(name, id, "append", t); tail = (tail + t).slice(-96); }
			return tail;
		}, () => save(name, id, "finish"), () => save(name, id, "abort"));
	}
	const picker = (globalThis as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
	if (typeof picker === "function") {
		let handle: Awaited<ReturnType<SavePicker>>;
		try { handle = await picker({ suggestedName: name, types: [{ accept: { "application/json": [".json"] } }] }); } catch (err) { if ((err as { name?: string })?.name === "AbortError") return null; throw err; }
		const w = await handle.createWritable();
		return streamBackup(open, async (b, d) => { await w.write(b); return d.decode(b, { stream: true }); }, () => w.close(), () => w.abort());
	}
	if (directUrl) {
		const head = await fetch(directUrl, { method: "HEAD", credentials: "include" });
		notifyAuthIf401(head.status, directUrl);
		if ((head.ok && (!head.headers.get("content-type") || head.headers.get("content-type")!.includes("application/json"))) || head.status === 405) { triggerAnchor(directUrl, name); return undefined; }
	}
	const blob = await (await open()).blob(); await downloadText(name, blob); return blob.slice(-96).text();
}

export async function downloadWorkspace(fetchImpl?: typeof fetch) {
	const url = resolveApiUrl("/api/workspace/export?attachments=true");
	const tail = await downloadBackup("leaf-workspace.json", async () => {
		const res = await (fetchImpl ?? fetch)(url, { credentials: "include" });
		if (!res.ok) throwHttpError(res, await res.json().catch(() => null), "导出失败");
		if (!res.headers.get("content-type")?.includes("application/json")) throw new Error("无效的备份文件");
		return res;
	}, fetchImpl ? undefined : url);
	if (tail === undefined) return "已发起下载，完整性未验证，清空前请核对。";
	return tail === null ? null : /,"attachmentsComplete":true}\s*$/.test(tail) ? "" : "部分报告或附件未备份，请另存缺失的原件。";
}

export async function importWorkspace(file: File, fetchImpl?: typeof fetch) {
	const result = await apiFetch<{ ok: boolean; dbEpoch?: string; issues: number; messages: number; files: number; incomplete: boolean }>("/api/workspace/import", {
		method: "POST", headers: { "content-type": "application/json" }, body: file, fetchImpl,
	});
	if (!result?.ok) throw new Error("恢复失败");
	return result;
}
export const resetWorkspace = (fetchImpl?: typeof fetch) => apiFetch<{ ok: boolean; dbEpoch?: string }>("/api/workspace/reset?confirm=true", { method: "POST", body: { confirm: true }, fetchImpl }).then(r => { if (!r?.ok) throw new Error("清空失败"); return r; });

export async function downloadConversationMarkdown(fetchImpl?: typeof fetch, issueId?: string) {
	const query = issueId ? `&issue=${encodeURIComponent(issueId)}` : "";
	const url = resolveApiUrl(`/api/workspace/export?format=markdown${query}`);
	const res = await (fetchImpl ?? fetch)(url, { credentials: "include" });
	if (!res.ok) throwHttpError(res, await res.json().catch(() => null), "导出失败");
	const body = await res.blob();
	await downloadText(issueId ? `leaf-${issueId}-conversation.md` : "leaf-conversation.md", body);
}

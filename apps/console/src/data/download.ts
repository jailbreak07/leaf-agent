import { isNativeDesktopHost } from "../core/state/platform.ts";
import { isTrustedApiUrl, resolveApiFetchCredentials } from "../core/state/utils.ts";
import { notifyAuthIf401 } from "./api.ts";
export function triggerAnchor(href: string, download: string, revoke?: boolean) {
	const link = Object.assign(document.createElement("a"), { href, download });
	document.body.appendChild(link);
	try { link.click(); } finally { link.remove(); if (revoke) setTimeout(() => URL.revokeObjectURL(href), 60_000); }
}
export async function handleDesktopDownload(event: MouseEvent) {
	const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[download][href]");
	if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
	if (!/^https?:$/.test(link.protocol) || !isTrustedApiUrl(link.href)) return;
	event.preventDefault();
	const { href, download } = link, credentials = resolveApiFetchCredentials(href);
	const save = (await import("@/data/desktop/native-bridge-detect.ts")).detectNativeDesktopHostBridge()?.saveBinaryFile;
	if (!save) throw new Error("无法连接桌面保存对话框");
	await save(download, async () => {
		const res = await fetch(href, credentials === "same-origin" ? { mode: "same-origin", credentials } : { credentials });
		if (!res.ok || !res.body) { notifyAuthIf401(res.status, href); throw new Error("文件下载失败，请稍后重试"); }
		return res.body;
	});
}
// Keep generated files out of WebView navigation. The host owns the destination.
export async function downloadText(name: string, source: Blob | string) {
	if (isNativeDesktopHost()) {
		const bridge = (await import("@/data/desktop/native-bridge-detect.ts")).detectNativeDesktopHostBridge();
		if (bridge?.saveTextFile) return bridge.saveTextFile(name, typeof source === "string" ? source : await source.text());
		if ("__TAURI__" in window || "__TAURI_INTERNALS__" in window) throw new Error("无法连接桌面保存对话框");
	}
	triggerAnchor(URL.createObjectURL(typeof source === "string" ? new Blob([source], { type: "text/plain;charset=utf-8" }) : source), name, true);
}

import { ArrowUpCircle, ExternalLink, X } from "lucide-react";
import { useEffect } from "react";
import { isNativeDesktopHost } from "@/core/state/platform.ts";
import { checkDesktopUpdate, desktopUpdateLabel, dismissDesktopUpdate, isUpdateVersionDismissed, useDesktopUpdateState } from "@/data/desktop-update.ts";

interface Props { enabled?: boolean; delayMs?: number; fetchImpl?: typeof fetch; macOverlay?: boolean; }
const summarizeNotes = (notes: string | null): string | null =>
	notes ? notes.split(/\r?\n/).map((line) => line.replace(/^[-*#\s]+/, "").trim()).find(Boolean) ?? null : null;

export function DesktopUpdateBanner({ enabled, delayMs = 1500, fetchImpl, macOverlay }: Props) {
	const isDesktop = enabled ?? isNativeDesktopHost(), state = useDesktopUpdateState();
	useEffect(() => {
		if (!isDesktop) return;
		const controller = new AbortController();
		const run = () => { if (!controller.signal.aborted) void checkDesktopUpdate({ force: false, fetchImpl, signal: controller.signal }); };
		if (delayMs <= 0) { run(); return () => controller.abort(); }
		const timer = setTimeout(run, delayMs);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [isDesktop, delayMs, fetchImpl]);

	if (!isDesktop || state.status !== "update_available" || !state.updateAvailable || !state.latestVersion) return null;
	const target = state.latestBuildSha ? `${state.latestVersion}@${state.latestBuildSha}` : state.latestVersion;
	if (isUpdateVersionDismissed(target, state.dismissedVersion)) return null;

	const summary = summarizeNotes(state.releaseNotes), latestLabel = `v${state.latestVersion}`;

	return <div role="status" aria-live="polite" data-desktop-update-banner="" data-target-version={state.latestVersion} data-tauri-drag-region={macOverlay ? "" : undefined}
		className="window-banner flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-rule bg-well px-4 py-2 text-caption text-ink">
		<div data-tauri-drag-region={macOverlay ? "" : undefined} className="flex min-w-0 flex-1 items-center gap-2">
			<ArrowUpCircle className="size-4 shrink-0 text-accent" aria-hidden="true" />
			<span className="shrink-0 font-medium text-ink">{desktopUpdateLabel(state)}</span>
			{summary && <span data-desktop-update-summary="" className="min-w-0 truncate text-muted max-sm:hidden" title={state.releaseNotes ?? summary}>· {summary}</span>}
		</div>
		<div className="flex shrink-0 items-center gap-2">
			{state.downloadUrl && <a href={state.downloadUrl} target="_blank" rel="noopener noreferrer" data-desktop-update-download=""
				className="inline-flex h-7 items-center gap-1 rounded-md bg-sig px-2.5 text-caption font-medium text-sig-ink transition-opacity hover:opacity-90"><span>下载新版本</span><ExternalLink className="size-3" aria-hidden="true" /></a>}
			<button type="button" data-desktop-update-dismiss="" aria-label={`忽略 ${latestLabel} 更新提醒`} onClick={() => dismissDesktopUpdate(target)}
				className="inline-flex h-7 items-center gap-1 rounded-md border border-rule bg-sheet px-2 text-caption text-muted transition-colors hover:bg-hover hover:text-ink">
				<span>{state.latestBuildSha ? "忽略此构建" : "忽略此版本"}</span><X className="size-3" aria-hidden="true" />
			</button>
		</div>
	</div>;
}

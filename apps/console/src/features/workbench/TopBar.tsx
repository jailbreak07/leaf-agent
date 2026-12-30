import { AutopilotControl } from "./AutopilotControl.tsx";
import { NavigationIcon } from "@/ui/primitives/NavigationIcon.tsx";
import { Moon, Sun } from "lucide-react";
import type { ThemeMode } from "@/core/protocol/types.ts";
import { isMacOsTauriDesktop, modKeyLabel, resolveEffectiveTheme } from "@/core/state/platform.ts";
import { apiFetch } from "@/data/api.ts";
import { useConnectionNotice } from "@/data/connection-notice.ts";
import { useOwnerRail } from "@/data/owner-rail.ts";
import { syncStore, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { Button, LeafMark } from "@/ui/primitives/index.ts";
import { useEffect, useState } from "react";

type ExternalChannelWarning = "disconnected" | "backlog" | null;
type GatewayHealth = {
	channels?: { feishu?: { status: "ready" | "degraded" | "stopped" } };
	outbound?: { pendingUserInboxCount: number };
};

function readExternalChannelWarning(health: GatewayHealth): ExternalChannelWarning {
	const status = health?.channels?.feishu?.status;
	if (status !== "degraded" && status !== "stopped") return null;
	return (health.outbound?.pendingUserInboxCount ?? 0) > 0 ? "backlog" : "disconnected";
}

export function TopBar({ onNavChange, theme, onThemeChange, onOpenCommandPalette, mainChat = false, store = syncStore }: {
	onNavChange?: (nav: "overview") => void; theme: ThemeMode; onThemeChange?: (next: ThemeMode) => void; onOpenCommandPalette?: () => void; mainChat?: boolean; store?: SyncStore;
}) {
	const count = useOwnerRail(store)?.counts.pending ?? 0, transport = useSyncSlice((s) => s.getConnectionStatus(), Object.is, store);
	const [externalChannelWarning, setExternalChannelWarning] = useState<ExternalChannelWarning>(null);
	useEffect(() => {
		if (transport !== "open") {
			setExternalChannelWarning(null);
			return;
		}
		const controller = new AbortController();
		const { signal } = controller;
		const read = async () => {
			try {
				const health = await apiFetch<GatewayHealth>("/healthz", { signal, reauth: false });
				if (!signal.aborted) setExternalChannelWarning(readExternalChannelWarning(health));
			} catch { /* Health is advisory. Retry on the next poll. */ }
			if (!signal.aborted) timer = setTimeout(read, 30_000);
		};
		let timer = setTimeout(read, 1_500);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [transport]);
	const connection = useConnectionNotice(store, false);
	const connMeta = connection === "open" ? { label: "连接正常", dot: "bg-ok" } : connection === "offline" || connection === "auth_required" ? { label: "已离线", dot: "bg-danger" } : connection === "idle" ? null : { label: "连接中", dot: "bg-warn animate-breathe" };
	const isDark = resolveEffectiveTheme(theme) === "dark", macOverlay = isMacOsTauriDesktop(), drag = macOverlay ? "" : undefined;
	return <header data-topbar="" data-touch-compact="" data-macos-traffic-inset={macOverlay ? "true" : undefined} data-tauri-drag-region={drag}
		className={`sticky top-0 z-20 flex h-12 max-md:h-[52px] w-full max-w-full min-w-0 shrink-0 items-center justify-between gap-2 overflow-x-hidden border-b border-rule bg-bg ${macOverlay ? "pl-[80px] pr-4" : "px-3"}`}>
		<button type="button" onClick={() => onNavChange?.("overview")} aria-label="返回工作台首页" title="返回工作台首页" className="inline-flex h-9 min-w-0 shrink-0 items-center gap-2 rounded-sm pr-1.5 select-none text-meta font-semibold tracking-tight text-ink">
			<LeafMark data-leaf-logo="" aria-hidden="true" className="h-[18px] text-accent" /><span className="whitespace-nowrap">Leaf</span>
			{count > 0 && <span data-todo-count="" title={`待处理 ${count} 项`} className="inline-flex items-center text-[11px] font-medium text-faint num-tabular">{count > 99 ? "99+" : count}</span>}
			{connMeta && <span data-connection-dot={connection} title={connMeta.label} aria-label={connMeta.label} className={`size-1.5 shrink-0 rounded-pill ${connMeta.dot}`} />}
		</button>
		<div data-tauri-drag-region={drag} className="flex min-w-0 shrink-0 items-center justify-end gap-0.5">
			{externalChannelWarning && <span role="status" data-tauri-drag-region={drag} data-external-channel-warning={externalChannelWarning}
				title={externalChannelWarning === "backlog" ? "飞书连接已中断（有待补发消息）" : "飞书连接已中断"} className="hidden max-w-[240px] truncate px-2 py-0.5 text-[11px] font-medium text-warn-ink sm:inline-flex">
				{externalChannelWarning === "backlog" ? "飞书连接已中断（有待补发消息）" : "飞书连接已中断"}
			</span>}
			{mainChat && <AutopilotControl />}
			<Button variant="ghost" size="icon" aria-label={isDark ? "切换为亮色模式" : "切换为暗色模式"} title="切换深浅色" data-theme-toggle="" onClick={() => {
				const next = theme === "system" ? (isDark ? "light" : "dark") : theme === "dark" ? "system" : "dark";
				onThemeChange?.(next);
			}} className="h-7 w-7 text-muted max-sm:h-9 max-sm:w-9">{isDark ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}</Button>
			<Button variant="ghost" size="icon" aria-label="搜索与命令" title={`搜索（${modKeyLabel()}K）`} data-cmd-k="" onClick={onOpenCommandPalette} className="h-7 w-7 text-muted max-sm:h-9 max-sm:w-9 max-md:order-last"><NavigationIcon name="search" /></Button>
		</div>
	</header>;
}

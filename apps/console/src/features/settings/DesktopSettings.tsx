import { Monitor, Terminal } from "lucide-react";
import { startTransition, useCallback, useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { subscribeUi, writeUi } from "@/core/state/ui-prefs.ts";
import { getDesktopNotifyPermission } from "@/data/desktop-notify.ts";
import type { ImportReadiness, NodeScanSnapshot, ReferenceImportSelection } from "@/data/desktop/contracts.ts";
import { createAutoDesktopHostBridge } from "@/data/desktop/live-bridge.ts";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { onboardingFetch } from "./onboarding-status.ts";
import { useUi } from "./skin-storage.ts";

const loadPairing = () => import("./onboarding/NodePairingSection.tsx");
const loadLocalTools = () => import("./onboarding/LocalToolsImportWizard.tsx");
const NodePairingSection = lazyWithReload(() => loadPairing().then(m => ({ default: m.NodePairingSection })));
const LocalToolsImportWizard = lazyWithReload(() => loadLocalTools().then(m => ({ default: m.LocalToolsImportWizard })));

function drawerToggle(load: () => Promise<unknown>, setOpen: (toggle: (v: boolean) => boolean) => void) {
	const warm = () => { void load().catch(() => undefined); };
	return { onPointerEnter: warm, onFocus: warm, onClick: () => startTransition(() => setOpen(v => !v)) };
}

function subscribeNotifyPermission(refresh: () => void) {
	// The permission switch also writes the preference when granting its default value.
	const unsubscribe = subscribeUi(refresh);
	window.addEventListener("focus", refresh);
	document.addEventListener("visibilitychange", refresh);
	return () => {
		unsubscribe();
		window.removeEventListener("focus", refresh);
		document.removeEventListener("visibilitychange", refresh);
	};
}

function NotificationPreferences() {
	const enabled = useUi("desktopNotify"), level = useUi("desktopNotifyLevel"), hidden = useUi("desktopNotifyHidePreview");
	const permission = useSyncExternalStore(subscribeNotifyPermission, getDesktopNotifyPermission);
	const allowed = permission === "native" || permission === "granted";
	function changeLevel(next: string) {
		// Keep the last active tier when the existing permission switch turns banners off.
		if (next === "action_required" || next === "all") writeUi("desktopNotifyLevel", next);
		if (enabled !== (next !== "off")) writeUi("desktopNotify", next !== "off");
	}
	return <div className="w-full space-y-3">
		<label className="flex flex-wrap items-center justify-between gap-2 text-meta font-medium text-ink">
			桌面通知提醒
			<select data-setting-select="desktopNotifyLevel" value={enabled && allowed ? level : "off"} disabled={!allowed}
				onChange={e => changeLevel(e.target.value)}
				className="h-9 max-w-full rounded-lg border border-input-edge bg-input-surface px-3 text-caption font-normal text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50">
				<option value="action_required" className="bg-sheet text-ink">仅待拍板与异常（推荐）</option>
				<option value="all" className="bg-sheet text-ink">全部新进展</option>
				<option value="off" className="bg-sheet text-ink">关闭通知</option>
			</select>
		</label>
		<div className="flex items-center justify-between gap-4">
			<div className="min-w-0">
				<p className="text-meta font-medium text-ink">隐藏通知正文摘要</p>
				<p id="desktop-notify-preview-hint" className="mt-0.5 text-caption text-muted">开启后横幅仅提示有新进展，不在锁屏或投屏时露出工单标题与内容片段。</p>
			</div>
			<button type="button" role="switch" aria-label="隐藏通知正文摘要" aria-describedby="desktop-notify-preview-hint"
				aria-checked={hidden} data-pref-switch="desktopNotifyHidePreview" onClick={() => writeUi("desktopNotifyHidePreview", !hidden)}
				className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-pill border transition-colors ${hidden ? "border-transparent bg-accent" : "border-edge bg-well"}`}>
				<span aria-hidden="true" style={{ transform: hidden ? "translateX(22px)" : "translateX(4px)" }} className="inline-block size-4 rounded-pill bg-sheet shadow-soft transition-transform" />
			</button>
		</div>
	</div>;
}

interface DesktopSettingsProps {
	cardCls: string;
	canShowDesktopCapabilities: boolean;
	fetchImpl?: typeof fetch;
	onConfig: () => void;
	onSnapshot: (scan: NodeScanSnapshot) => void;
	readiness: Record<string, ImportReadiness>;
	onImported: (selection: ReferenceImportSelection) => void;
}

export function DesktopSettings({ cardCls, canShowDesktopCapabilities, fetchImpl, onConfig, onImported, onSnapshot, readiness }: DesktopSettingsProps) {
	// The notification permission row lives outside the optional local tools group.
	const [notifyRow, setNotifyRow] = useState<Element | null>(null);
	const bindSettings = useCallback((section: HTMLElement | null) => {
		setNotifyRow(section?.closest("[data-settings-page]")?.querySelector("[data-desktop-notify-row]") ?? null);
	}, []);
	const [localCliOpen, setLocalCliOpen] = useState(false);
	const [nodePairingOpen, setNodePairingOpen] = useState(false);
	const needsDesktopBridge = (canShowDesktopCapabilities && localCliOpen) || nodePairingOpen;
	const desktopBridge = useMemo(() => needsDesktopBridge
		? createAutoDesktopHostBridge({ fetchImpl: onboardingFetch(fetchImpl, "manage"), eventSourceImpl: null })
		: null, [needsDesktopBridge, fetchImpl]);
	const refresh = useEffectEvent(onConfig);
	useEffect(() => desktopBridge?.subscribe((event) => {
		if (event.type === "config") refresh();
	}), [desktopBridge]);

	return <>
		{notifyRow && createPortal(<NotificationPreferences />, notifyRow)}
		<section ref={bindSettings} id="settings-sec-nodes-card" data-settings-node-pairing="" aria-labelledby="settings-nodes-heading" className={cardCls}>
			<div className="flex flex-wrap items-center justify-between gap-2.5 px-5 py-4 max-md:px-4">
				<div className="min-w-0"><div className="flex items-center gap-2"><Monitor className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-nodes-heading" className="text-meta font-semibold text-ink">多机节点</h2></div><p className="mt-0.5 text-caption text-muted">生成一次性配对码，接入或吊销其它电脑节点</p></div>
				<Button size="sm" variant={nodePairingOpen ? "primary" : "secondary"} data-settings-toggle-node-pairing="" {...drawerToggle(loadPairing, setNodePairingOpen)} className="rounded-lg"><Monitor className="size-3.5" aria-hidden="true" /><span>{nodePairingOpen ? "收起" : "管理"}</span></Button>
			</div>
			{nodePairingOpen && desktopBridge && <div data-settings-node-pairing-drawer="" className="border-t border-rule px-5 py-4 max-md:px-4"><NodePairingSection bridge={desktopBridge} embedded /></div>}
		</section>
		{canShowDesktopCapabilities && <section data-settings-desktop-capabilities="" aria-labelledby="settings-capabilities-heading" className={cardCls}>
			<div className="flex flex-wrap items-center justify-between gap-2.5 px-5 py-4 max-md:px-4">
				<div className="min-w-0"><div className="flex items-center gap-2"><Terminal className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-capabilities-heading" className="text-meta font-semibold text-ink">本机编码 CLI</h2></div><p className="mt-0.5 text-caption text-muted">接入本机工具，选择首选工具</p></div>
				<Button size="sm" variant={localCliOpen ? "primary" : "secondary"} data-settings-toggle-capabilities="" {...drawerToggle(loadLocalTools, setLocalCliOpen)} className="rounded-lg"><Terminal className="size-3.5" aria-hidden="true" /><span>{localCliOpen ? "收起" : "管理"}</span></Button>
			</div>
			{localCliOpen && desktopBridge && <div data-settings-capabilities-drawer="" className="border-t border-rule px-5 py-4 max-md:px-4">
				<LocalToolsImportWizard bridge={desktopBridge} embedded autoScan onImported={onImported} onSnapshot={onSnapshot} readiness={readiness} />
			</div>}
		</section>}
	</>;
}

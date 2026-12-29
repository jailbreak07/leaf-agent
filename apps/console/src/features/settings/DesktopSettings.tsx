import { Monitor, Terminal } from "lucide-react";
import { startTransition, useEffect, useEffectEvent, useMemo, useState } from "react";
import type { ImportReadiness, NodeScanSnapshot, ReferenceImportSelection } from "@/data/desktop/contracts.ts";
import { createAutoDesktopHostBridge } from "@/data/desktop/live-bridge.ts";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { onboardingFetch } from "./onboarding-status.ts";

const loadPairing = () => import("./onboarding/NodePairingSection.tsx");
const loadLocalTools = () => import("./onboarding/LocalToolsImportWizard.tsx");
const NodePairingSection = lazyWithReload(() => loadPairing().then(m => ({ default: m.NodePairingSection })));
const LocalToolsImportWizard = lazyWithReload(() => loadLocalTools().then(m => ({ default: m.LocalToolsImportWizard })));

function drawerToggle(load: () => Promise<unknown>, setOpen: (toggle: (v: boolean) => boolean) => void) {
	const warm = () => { void load().catch(() => undefined); };
	return { onPointerEnter: warm, onFocus: warm, onClick: () => startTransition(() => setOpen(v => !v)) };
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
		<section id="settings-sec-nodes-card" data-settings-node-pairing="" aria-labelledby="settings-nodes-heading" className={cardCls}>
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

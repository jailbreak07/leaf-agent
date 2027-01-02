import { writeStorage } from "@/core/state/drafts.ts";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import type { ColdStartOnboardingWizardProps } from "./onboarding/onboarding-model.ts";
import { ColdStartOnboardingWizard, READY_TITLE } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { createAutoDesktopHostBridge, createGatewayHostBridge } from "@/data/desktop/live-bridge.ts";
import { type LeafDesktopHostBridge } from "@/data/desktop/contracts.ts";
import { useMemo, useState } from "react";
import { onboardingFetch } from "./onboarding-status.ts";
export { parseOnboardingStatusWire } from "@/data/desktop/gateway-live-mappers.ts";

export async function readOnboardingStatus() {
	const auto = createAutoDesktopHostBridge();
	try { return await auto.getOnboardingStatus?.(); }
	catch { return auto.kind !== "gateway" ? await createGatewayHostBridge().getOnboardingStatus?.() : undefined; }
}
type DesktopOnboardingModalProps = Pick<ColdStartOnboardingWizardProps, "initialStatus" | "initialSettings" | "sendAfterSetup" | "onComplete" | "platform">
	& { open: boolean; onClose: () => void; bridge?: LeafDesktopHostBridge; fetchImpl?: typeof fetch };
export function DesktopOnboardingModal({ open, onClose, onComplete, bridge: injectedBridge, fetchImpl, ...props }: DesktopOnboardingModalProps) {
	const bridge = useMemo(() => injectedBridge ?? createAutoDesktopHostBridge({ fetchImpl: onboardingFetch(fetchImpl, "wizard") }), [injectedBridge, fetchImpl]);
	const [ready, setReady] = useState(false);
	if (!open) return null;
	const markSessionDismissed = () => {
		try { if (typeof window !== "undefined") window.sessionStorage.setItem("leaf.onboarding.dismissed.session", "1"); } catch { /* Storage may be disabled. */ }
	};
	const markDismissed = () => { writeStorage("leaf.onboarding.dismissed", "1"); writeStorage("leaf.onboarding.dismissed.user", "1"); };
	const dismiss = () => { markDismissed(); onClose(); };
	return <Dialog
		open={open}
		onClose={() => { markSessionDismissed(); onClose(); }}
		dialogRoleAttr="onboarding"
		initialFocus="close"
		title={ready ? READY_TITLE : "连接工具与工作区"}
		description={props.sendAfterSetup ? "配置成功后将自动发送刚才的消息。关闭窗口会保留草稿。" : ready ? undefined : "选用本机已登录的编程工具或配置模型接口，凭证仅保留在本机。"}
		className="[--container-dialog:40rem] max-md:max-h-[calc(100dvh-24px)]! max-md:[&>div>header]:py-3"
		bodyClassName="grid grid-rows-[minmax(0,1fr)] p-0"
	>
		<div
			data-desktop-onboarding-modal=""
			className="grid min-h-0 grid-rows-[minmax(0,1fr)] max-md:[&_.ldk-onboarding-embedded]:grid-rows-[minmax(0,1fr)_auto]! max-md:[&_.ldk-onboarding-embedded]:overflow-hidden max-md:[&_.ldk-onboard-scroll]:min-h-0 max-md:[&_[data-cli-row]]:py-1.5! max-md:[&_[data-primary-cli-blocked]]:py-2">
			<ColdStartOnboardingWizard {...props} bridge={bridge} onReadyChange={setReady} embeddedInDialog onDismiss={dismiss} onComplete={ev => { markDismissed(); onComplete?.(ev); onClose(); }} />
		</div>
	</Dialog>;
}

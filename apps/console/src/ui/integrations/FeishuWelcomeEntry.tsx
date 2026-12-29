import { ArrowUpRight, MessageCircle } from "lucide-react";

interface FeishuWelcomeEntryProps {
	visible: boolean;
	onOpenSettings?: () => void;
}

function FeishuWelcomeEntry({ visible, onOpenSettings }: FeishuWelcomeEntryProps) {
	if (!visible) return null;
	return <button type="button" data-feishu-welcome-entry="" onClick={() => {
		onOpenSettings?.();
		if (window.location.pathname === "/settings") window.history.replaceState(window.history.state, "", "#settings-sec-channels");
	}}
		className="group flex items-center gap-3 rounded-xl border border-card-edge bg-sheet px-3.5 py-3 text-left text-[13px] font-medium text-ink-2 shadow-xs transition-colors hover:border-accent/50 hover:bg-hover hover:text-ink">
		<MessageCircle className="size-4 shrink-0 text-accent" aria-hidden="true" /><span>连接飞书或钉钉，手机随时发任务</span>
		<ArrowUpRight className="ml-auto size-3.5 shrink-0 text-muted group-hover:text-accent" aria-hidden="true" />
	</button>;
}

export default FeishuWelcomeEntry;

import type { WireReceipt } from "@/core/protocol/types.ts";
import { displayActorName } from "@/core/state/actor-label.ts";
import { formatLocalTime } from "@/core/state/relative-time.ts";
import { Check } from "lucide-react";
import { Badge } from "../primitives/Badge.tsx";

function formatReadTime(ts: number | string | null | undefined, today?: number): string {
	if (ts === null || ts === undefined || ts === "") return "";
	const ms = typeof ts === "number" ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts);
	return formatLocalTime(ms, today);
}

export function ReceiptBadge({ receipt, today, variant = "inline", className = "" }: {
	receipt: WireReceipt | null | undefined; today?: number; variant?: "pill" | "inline"; className?: string;
}) {
	if (!receipt) return null;
	if (receipt.failed) return <span data-receipt-stage="failed" className="text-[11px] text-warn-ink">处理失败</span>;
	if (variant === "pill") return <Badge tone="neutral" className={className} data-receipt-pill="">已回复</Badge>;

	const reader = (receipt.readerName ? displayActorName(receipt.readerName, receipt.readerId) : "") || "对方";
	const delivered = Boolean(receipt.deliveredAt), woken = Boolean(receipt.wokenAt), readTime = formatReadTime(receipt.readAt, today);
	const steps = [delivered && `已送达 ${reader}`, woken && "已接收", readTime && `已读于 ${readTime}`].filter(Boolean) as string[];

	if (steps.length === 0) return null;
	const label = readTime ? "已读" : woken ? "已接收" : "已送达", stage = readTime ? "read" : woken ? "woken" : "delivered";
	return <span data-receipt-inline="" data-receipt-stage={stage} title={readTime ? `已读于 ${readTime}` : steps.join(" · ") || label}
		className={["inline-flex items-center gap-0.5 text-[11px] num-tabular", readTime ? "text-ok-ink" : "text-muted", className].filter(Boolean).join(" ")}>
		<Check className="size-3 shrink-0" aria-hidden="true" />
		<span>{label}</span>
	</span>;
}

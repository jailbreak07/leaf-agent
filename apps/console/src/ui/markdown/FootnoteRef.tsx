import { describeRefSource, formatSuperscriptOrdinal, type MarkdownRefKind } from "@/core/markdown/refs.ts";
import { formatRelativeTime } from "@/core/state/relative-time.ts";
import { cx, isAbortError } from "@/core/state/utils.ts";
import { Badge, type BadgeTone } from "../primitives/Badge.tsx";
import { ArrowUpRight, FileText } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { useMinuteNow } from "../view-memory.ts";
import { registeredIssueTitleLoader, registeredIssueTitleResolver, registeredPreviewLoader, type IssueTitleResolver, type RefPreviewLoader, type RefRecordPreview } from "./ref-registry.ts";
export { registerMarkdownRefResolvers, type IssueTitleResolver, type RefPreviewLoader, type RefRecordPreview } from "./ref-registry.ts";

interface PopoverCoords { left: number; top: number; placement: "above" | "below"; }
const POPOVER_WIDTH = 288, VIEWPORT_MARGIN = 12;

function computePopoverCoords(anchor: HTMLElement | null): PopoverCoords | null {
	if (!anchor || typeof window === "undefined") return null;
	const rect = anchor.getBoundingClientRect();
	if (rect.width === 0 && rect.height === 0) return { left: VIEWPORT_MARGIN, top: 48, placement: "below" };
	const vw = window.innerWidth || 1024;
	const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left + rect.width / 2 - POPOVER_WIDTH / 2, vw - POPOVER_WIDTH - VIEWPORT_MARGIN));
	const placeAbove = rect.top >= 156;
	return { left, top: placeAbove ? rect.top - 8 : rect.bottom + 8, placement: placeAbove ? "above" : "below" };
}

export function FootnoteRef({ target, href, kind, ordinal, isEmbed = false, onRefClick, loadRecordPreview }: {
	target: string; href: string; kind: MarkdownRefKind; ordinal: number; isEmbed?: boolean;
	onRefClick?: (refTarget: string) => void; loadRecordPreview?: RefPreviewLoader;
}) {
	const [open, setOpen] = useState(false), [coords, setCoords] = useState<PopoverCoords | null>(null);
	const [preview, setPreview] = useState<RefRecordPreview | null>(null);
	const [status, setStatus] = useState<"idle" | "loading" | "loaded" | "error">("idle");
	const anchorRef = useRef<HTMLAnchorElement | null>(null), closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const fetchedTargetRef = useRef<string | null>(null);

	const sourceLabel = describeRefSource(target), superscript = formatSuperscriptOrdinal(ordinal);
	const effectiveLoader = loadRecordPreview ?? registeredPreviewLoader;

	const cancelClose = useCallback(() => {
		if (closeTimerRef.current !== null) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null; }
	}, []);
	const handleOpen = useCallback(() => { cancelClose(); setCoords(computePopoverCoords(anchorRef.current)); setOpen(true); }, [cancelClose]);
	const scheduleClose = useCallback(() => { cancelClose(); closeTimerRef.current = setTimeout(() => setOpen(false), 120); }, [cancelClose]);

	useEffect(() => cancelClose, [cancelClose]);
	useEffect(() => {
		if (!open || fetchedTargetRef.current === target) return;
		const fallback = (summary: string, expired?: boolean): RefRecordPreview => ({ id: target, sourceLabel, summary, ...(expired ? { expired: true } : {}) });
		if (!effectiveLoader) { fetchedTargetRef.current = target; setPreview(fallback("点击查看关联记录完整内容")); setStatus("loaded"); return; }
		const controller = new AbortController();
		let settled = false;
		setStatus("loading");
		void effectiveLoader(target, controller.signal)
			.then((res) => { if (!controller.signal.aborted) { settled = true; fetchedTargetRef.current = target; setPreview(res ?? fallback("该记录暂不可预览，点击尝试打开详情", true)); setStatus("loaded"); } })
			.catch((err: unknown) => { if (!controller.signal.aborted && !isAbortError(err)) { settled = true; fetchedTargetRef.current = target; setPreview(fallback("该记录暂不可预览，点击尝试打开详情", true)); setStatus("error"); } });
		return () => {
			controller.abort();
			if (!settled) { if (fetchedTargetRef.current === target) fetchedTargetRef.current = null; setStatus("idle"); }
		};
	}, [open, effectiveLoader, target, sourceLabel]);

	const handleClick = (ev: MouseEvent<HTMLElement>) => { ev.preventDefault(); cancelClose(); setOpen(false); onRefClick?.(target); };
	const handleKeyDown = (ev: KeyboardEvent<HTMLAnchorElement>) => { if (ev.key === "Escape" && open) { ev.preventDefault(); ev.stopPropagation(); cancelClose(); setOpen(false); } };
	const now = useMinuteNow(), timeLabel = formatRelativeTime(preview?.at, now);
	const popoverNode = open && coords ?
		<span role="tooltip" data-footnote-popover={target} onMouseEnter={cancelClose} onMouseLeave={scheduleClose} onClick={handleClick}
			style={{ left: `${coords.left}px`, top: `${coords.top}px`, transform: coords.placement === "above" ? "translateY(-100%)" : undefined }}
			className="fixed z-50 block w-72 max-w-[calc(100vw-1.5rem)] cursor-pointer rounded-lg border border-card-edge bg-sheet p-3 text-left shadow-float">
			<span className="flex items-center justify-between gap-2 text-caption">
				<span className="inline-flex items-center gap-1 rounded-pill bg-well px-2 py-0.5 font-medium text-ink-2">
					<FileText className="size-3 shrink-0 text-muted" aria-hidden="true" /><span>{preview?.sourceLabel || sourceLabel}</span>
				</span>
				{timeLabel && <span className="shrink-0 font-mono text-faint num-tabular">{timeLabel}</span>}
			</span>
			{preview?.title && preview.title !== preview.summary && <span className="mt-1.5 block truncate text-caption font-semibold text-ink">{preview.title}</span>}
			<span className="mt-1 line-clamp-3 text-caption leading-relaxed text-ink-2">{status === "loading" ? "正在读取引用摘要…" : preview?.summary || "点击查看完整记录"}</span>
			<span className="mt-2 flex items-center justify-between border-t border-rule pt-1.5 text-[11px] text-muted">
				<span>引用 {superscript}</span>
				<span className="inline-flex items-center gap-0.5 font-medium text-ink"><span>查看详情</span><ArrowUpRight className="size-3" aria-hidden="true" /></span>
			</span>
		</span> : null;
	const portalTarget = popoverNode && typeof document !== "undefined" ? (anchorRef.current?.closest("dialog[open]") ?? document.body) : null;

	return <span data-footnote-wrap={target} className="relative inline-block align-baseline" onMouseEnter={handleOpen} onMouseLeave={scheduleClose}>
		<a ref={anchorRef} href={href} data-ref={target} data-ref-kind={kind} data-ref-footnote={String(ordinal)} data-ref-embed={isEmbed ? "inline" : undefined}
			aria-label={`引用 ${ordinal} · ${sourceLabel}`} onFocus={handleOpen} onBlur={scheduleClose} onKeyDown={handleKeyDown} onClick={handleClick}
			className="mx-0.5 inline-flex h-[1.25em] min-w-[1.25em] items-center justify-center rounded-pill border border-rule bg-well px-1 text-[12px] leading-none font-medium text-muted no-underline transition-colors hover:border-edge hover:bg-selected hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus">
			{superscript}
		</a>
		{popoverNode && portalTarget ? createPortal(popoverNode, portalTarget) : popoverNode}
	</span>;
}

export function IssueRefLink({ target, href, label, isEmbed = false, onRefClick, resolveIssueTitle }: {
	target: string; href: string; label?: string; isEmbed?: boolean; onRefClick?: (refTarget: string) => void; resolveIssueTitle?: IssueTitleResolver;
}) {
	const alias = label && label !== target ? label : undefined;
	const knownTitle = alias ?? (resolveIssueTitle ?? registeredIssueTitleResolver)?.(target);
	const [loaded, setLoaded] = useState<{ id: string; title: string }>();
	useEffect(() => {
		if (knownTitle || resolveIssueTitle || !registeredIssueTitleLoader) return;
		let active = true;
		void registeredIssueTitleLoader(target).then(title => { if (active && title) setLoaded({ id: target, title }); }).catch(() => {});
		return () => { active = false; };
	}, [target, knownTitle, resolveIssueTitle]);
	const title = knownTitle ?? (loaded?.id === target ? loaded.title : undefined), tooltip = title ? `${target} · ${title}` : target;
	// Keep the ID in the text flow so Chinese punctuation follows normal line-breaking rules.
	return <a href={href} data-ref={target} data-ref-kind="issue" data-ref-embed={isEmbed ? "inline" : undefined} title={tooltip} aria-label={tooltip}
		onClick={(ev) => { ev.preventDefault(); onRefClick?.(target); }}
		className="mx-px inline-flex cursor-pointer items-baseline rounded-[5px] border border-rule bg-sheet px-1 align-baseline text-[0.86em] leading-tight whitespace-nowrap font-medium text-ink no-underline transition-colors hover:border-edge hover:bg-selected focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus">
		<span className="font-mono num-tabular">{target}</span>
			{alias && <span className="ml-1 inline-block max-w-[16em] truncate align-baseline font-normal leading-tight text-ink-2">{alias}</span>}
	</a>;
}

export function IssueEmbedCard({ issueId, title, preview, statusMeta, onRefClick }: {
	issueId: string; title: string; preview?: string;
	statusMeta: { title?: string; dotClass: string; label: string; tone: BadgeTone } | null; onRefClick?: (refTarget: string) => void;
}) {
	return <div className="my-2"><button type="button" data-ref={issueId} data-ref-kind="issue" data-ref-embed="issue-card" data-embed={issueId} data-issue-card={issueId} title={title} onClick={() => onRefClick?.(issueId)}
		className="group/card flex w-full items-start gap-3 rounded-lg border border-card-edge bg-sheet px-3 py-2.5 text-left transition-colors hover:border-edge">
		<span aria-hidden="true" className={cx("mt-[5px] size-2.5 shrink-0 rounded-pill", statusMeta?.dotClass ?? "bg-muted")} />
		<span className="min-w-0 flex-1">
			<span className="mb-1 flex flex-wrap items-center gap-1.5"><Badge title={statusMeta?.title} tone={statusMeta?.tone ?? "neutral"}>{statusMeta?.label ?? "工单"}</Badge></span>
			<span className="line-clamp-2 text-meta font-medium leading-snug text-ink">{title}</span>
			{preview && <span className="mt-0.5 block truncate text-caption text-muted">{preview}</span>}
		</span>
		<ArrowUpRight className="mt-0.5 size-4 shrink-0 text-faint transition-colors group-hover/card:text-ink" aria-hidden="true" />
	</button></div>;
}

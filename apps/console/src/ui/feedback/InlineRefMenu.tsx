import { FileText, Hash } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

interface InlineRefMenuItem { key: string; kind: "issue" | "file"; primary: string; secondary?: string; }

export function InlineRefMenu({ items, activeIndex, onSelect, listId, inline = false }: {
	items: readonly InlineRefMenuItem[]; activeIndex: number; onSelect: (index: number) => void; listId?: string; inline?: boolean;
}) {
	const anchorRef = useRef<HTMLSpanElement>(null), menuRef = useRef<HTMLDivElement>(null), [position, setPosition] = useState<{ top: number; left: number; width: number }>(), [anchorMetrics, setAnchorMetrics] = useState({ top: 0, left: 0, width: 0, height: 0 });
	useLayoutEffect(() => {
		if (inline) return;
		const anchor = anchorRef.current?.parentElement;
		if (!anchor) return;
		const place = () => {
			const rect = anchor.getBoundingClientRect(), height = menuRef.current?.offsetHeight ?? 192;
			const width = Math.min(Math.max(240, rect.width), 420, Math.max(0, window.innerWidth - 16));
			const next = { top: Math.max(8, Math.min(window.innerHeight - height - 8, rect.top - height - 6)), left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.left)), width };
			setPosition((prev) => prev && prev.top === next.top && prev.left === next.left && prev.width === next.width ? prev : next);
			setAnchorMetrics((prev) => prev.top === rect.top && prev.left === rect.left && prev.width === rect.width && prev.height === rect.height ? prev : { top: rect.top, left: rect.left, width: rect.width, height: rect.height });
		};
		place();
		window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		observer?.observe(anchor);
		return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); observer?.disconnect(); };
	}, [inline, items.length, activeIndex < 0, anchorMetrics.top, anchorMetrics.left, anchorMetrics.width, anchorMetrics.height]);
	if (items.length === 0) return null;
	const menu = <div ref={menuRef} id={listId} role="listbox" aria-label="引用候选" data-inline-ref-menu="" data-inline-ref-passive={activeIndex < 0 ? "" : undefined}
		style={!inline ? { position: "fixed", top: position?.top ?? 8, left: position?.left ?? 8, width: position?.width, maxHeight: "min(12rem, 100dvh - 16px)", zIndex: 50 } : undefined}
		className={`${inline ? "mb-1.5" : ""} max-h-48 overflow-y-auto rounded-md border border-card-edge bg-sheet p-1 shadow-float`}>
		{items.map((item, idx) => {
			const active = idx === activeIndex, Icon = item.kind === "issue" ? Hash : FileText;
			return <button key={item.key} id={listId ? `${listId}-${idx}` : undefined} ref={(el) => { if (active) el?.scrollIntoView?.({ block: "nearest" }); }} type="button" role="option" aria-selected={active} data-inline-ref-option={item.kind} data-inline-ref-primary={item.primary}
				onMouseDown={(e) => { e.preventDefault(); onSelect(idx); }}
				className={`flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${active ? "bg-active text-ink" : "text-ink-2 hover:bg-hover hover:text-ink"}`}>
				<Icon className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
				<span className={`shrink-0 font-medium text-ink ${item.kind === "issue" ? "font-mono num-tabular" : "max-w-[45%] truncate"}`}>{item.primary}</span>
				{item.secondary && <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted">{item.secondary}</span>}
			</button>;
		})}
		{activeIndex < 0 && <div aria-hidden="true" data-inline-ref-hint="" className="px-2.5 py-1 text-[11px] text-faint">Tab 或 ↑↓ 选择补全 · Enter 保持原文</div>}
	</div>;
	return inline ? menu : <span ref={anchorRef} className="contents">{menu}</span>;
}

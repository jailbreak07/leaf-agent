import type { DraftAnnotation } from "@/core/state/artifact-annotations.ts";
import { createImeGuard } from "@/core/state/ime-composition.ts";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

export interface PendingArtifactAnnotation {
	sourceId: string;
	title: string;
	kind: "text" | "diff";
	quote: string;
	beforeText?: string;
	afterText?: string;
	lineStart?: number;
	lineEnd?: number;
}

interface Props {
	annotations: readonly DraftAnnotation[];
	pending?: PendingArtifactAnnotation | null;
	onSave: (annotation: DraftAnnotation) => void;
	onCancel: () => void;
	onSelect?: (id: string) => void;
	onDelete?: (id: string) => void;
	onPack?: () => void;
	onClear?: () => void;
}

const idFor = () => `annotation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function ArtifactAnnotationRail({ annotations, pending, onSave, onCancel, onSelect, onDelete, onPack, onClear }: Props) {
	const [expanded, setExpanded] = useState<boolean | null>(null);
	const [ime] = useState(createImeGuard);
	const [editing, setEditing] = useState<DraftAnnotation | null>(null), [comment, setComment] = useState("");
	const shellRef = useRef<HTMLDivElement>(null), [hostWidth, setHostWidth] = useState(0);
	const placeholder = useMemo(() => typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
		? "写下修改意见（⌘Enter 保存）" : "写下修改意见（Ctrl+Enter 保存）", []);
	const draft = editing ?? pending;
	const visible = annotations.length > 0 || !!pending;
	// The issue card and the library preview have different widths in the same window.
	useLayoutEffect(() => {
		const host = shellRef.current?.parentElement;
		if (!host) return;
		const sync = () => setHostWidth(host.clientWidth);
		sync();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(sync);
		observer.observe(host);
		return () => observer.disconnect();
	}, [visible]);
	const compact = hostWidth > 0 && hostWidth < 720;
	useLayoutEffect(() => { setExpanded(null); }, [compact, pending]);
	if (!visible) return null;
	const open = expanded ?? (!!draft || !compact);
	const cancel = () => { setEditing(null); setComment(""); onCancel(); };
	const save = () => {
		if (!draft || !comment.trim()) return;
		onSave({ ...draft, id: editing?.id ?? idFor(), comment: comment.trim() });
		setEditing(null); setComment("");
	};
	const startEdit = (item: DraftAnnotation) => { setEditing(item); setComment(item.comment); };
	const select = (id: string) => {
		if (compact) setExpanded(false);
		onSelect?.(id);
	};
	return <div ref={shellRef} data-artifact-annotation-shell="" data-artifact-annotation-compact={compact ? "true" : undefined}
		className={`relative self-stretch shrink-0 ${compact ? "w-full" : open ? "w-[248px]" : "w-0"}`}>
		{!open && <button type="button" data-annotation-capsule="" className="absolute bottom-3 right-3 z-20 inline-flex whitespace-nowrap rounded-pill border border-rule bg-sheet px-3 py-1.5 text-caption font-medium text-ink shadow-soft" onClick={() => setExpanded(true)}>{annotations.length + (pending ? 1 : 0)} 条批注</button>}
		<aside data-artifact-annotation-rail="" className={`flex flex-col overflow-y-auto border-rule bg-sheet ${compact ? "relative z-20 w-full rounded-md border shadow-soft" : "absolute inset-0 border-l"} ${open ? "" : "hidden"}`}
			style={compact ? { maxHeight: "min(360px, 40vh)" } : undefined}>
			<header className="flex h-10 shrink-0 items-center gap-2 border-b border-rule px-3 text-caption font-medium text-ink">
				<span>批注 · {annotations.length}</span>
				<button type="button" className="-mr-2 ml-auto size-8 rounded-sm text-muted hover:bg-hover hover:text-ink" onClick={() => setExpanded(false)} aria-label="收起">×</button>
			</header>
			{draft && <div className="border-b border-rule px-3 py-3">
				<div title={draft.title} className="mb-1 truncate text-[11px] text-accent">{editing ? "批注" : `批注 · ${draft.title}`}</div>
				<div className="mb-2 max-h-20 overflow-auto break-words rounded-sm bg-well px-2 py-1 text-caption leading-relaxed text-muted">{draft.quote}</div>
				<textarea autoFocus {...ime.props} value={comment} onChange={event => setComment(event.target.value)}
					onKeyDown={event => {
						if (ime.guard(event)) return;
						if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); save(); }
						if (event.key === "Escape") { event.preventDefault(); cancel(); }
					}}
					placeholder={placeholder} className="min-h-[76px] w-full resize-y rounded-sm border border-input-edge bg-input-surface px-2 py-1.5 text-caption text-ink outline-none focus:border-focus" />
				<div className="mt-2 flex justify-end gap-2 text-caption">
					<button type="button" className="px-2 py-1 text-muted hover:text-ink" onClick={cancel}>取消</button>
					<button type="button" className="rounded-sm bg-accent px-2.5 py-1 font-medium text-accent-ink disabled:opacity-50" disabled={!comment.trim()} onClick={save}>保存</button>
				</div>
			</div>}
			<div className="min-h-0 flex-1 overflow-y-auto p-2">
				{annotations.map((item, index) => <article key={item.id} data-annotation-id={item.id} className="group/note cursor-pointer rounded-sm px-2 py-2 hover:bg-hover" onClick={() => select(item.id)}>
					<div className="relative flex items-start gap-2">
						<button type="button" className="flex size-5 shrink-0 items-center justify-center rounded-pill bg-accent-surface font-mono text-[11px] text-accent" onClick={event => { event.stopPropagation(); select(item.id); }}>{index + 1}</button>
						<span className="min-w-0 flex-1 truncate pr-1 text-[11px] text-muted" title={item.title}>{item.title}</span>
						<span className="right-0 top-0 flex shrink-0 items-center gap-0.5 text-caption
							[@media(hover:hover)]:absolute [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0
							group-hover/note:static group-hover/note:pointer-events-auto group-hover/note:opacity-100
							group-focus-within/note:static group-focus-within/note:pointer-events-auto group-focus-within/note:opacity-100">
							<button type="button" className="rounded-sm px-1 text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent" onClick={event => { event.stopPropagation(); startEdit(item); }}>编辑</button>
							<button type="button" className="rounded-sm px-1 text-muted hover:text-danger-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent" onClick={event => { event.stopPropagation(); onDelete?.(item.id); }}>删除</button>
						</span>
					</div>
					<div className="mt-1 line-clamp-3 rounded-sm bg-well px-2 py-1 text-caption text-muted">{item.quote}</div>
					<div className="mt-1 line-clamp-3 text-caption leading-relaxed text-ink-2">{item.comment}</div>
				</article>)}
			</div>
			{annotations.length > 0 && <footer className="flex shrink-0 items-center gap-2 border-t border-rule px-3 py-2">
				<button type="button" className="text-caption font-medium text-accent hover:underline" onClick={onPack}>带入回复框</button>
				<button type="button" className="ml-auto text-caption text-muted hover:text-ink" onClick={onClear}>清空</button>
			</footer>}
		</aside>
	</div>;
}


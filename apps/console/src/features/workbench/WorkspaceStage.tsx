import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from "react";
import { BookOpen, Maximize2, Minimize2, X } from "lucide-react";
import type { WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { isDeliverableTabNew } from "@/core/state/issue-artifacts.ts";
import { listenWindow, rovingTabKey } from "@/core/state/utils.ts";
import { canSplit, closePane, moveTab, resizeSplit, selectTab, type DropZone, type TileLeaf, type TileNode, type TileSplit, type WorkspaceLayout } from "@/core/state/workspace-layout.ts";
import { useUnreadCutoverAt, type SyncStore } from "@/data/sync-store.ts";
import { WorkspaceHeader } from "@/ui/WorkspaceHeader.ts";
import { Button } from "@/ui/primitives/Button.tsx";

type Rect = { left: number; top: number; width: number; height: number };
type Pane = { leaf: TileLeaf; rect: Rect };
type Sash = { split: TileSplit; rect: Rect; min: number; max: number };
type Drop = { id: string; zone: DropZone; before?: string };
const labels = { left: "靠左分屏", right: "靠右分屏", top: "靠上分屏", bottom: "靠下分屏", center: "合并到当前栏" };
const HTML_KEEP_ALIVE_LIMIT = 6;
const percent = (value: number) => value * 100 + "%";
const bounds = ({ left, top, width, height }: Rect): CSSProperties => ({
	left: percent(left), top: percent(top), width: percent(width), height: percent(height),
});

// Keep the bodies in document order. Reparenting even a keyed iframe reloads its document.
// Fit the dividers to the current viewport without overwriting the user's preferred ratios.
function positions(root: TileNode, width: number, height: number) {
	const panes: Pane[] = [], sashes: Sash[] = [];
	const tracks = (node: TileNode, dir: TileSplit["dir"]): number => {
		if (node.kind === "leaf") return 1;
		const a = tracks(node.first, dir), b = tracks(node.second, dir);
		return node.dir === dir ? a + b : Math.max(a, b);
	};
	const minWidth = width ? Math.min(196 / width, 1 / (tracks(root, "row") + 0.3)) : 0;
	const minHeight = height ? Math.min(112 / height, 1 / (tracks(root, "col") + 0.3)) : 0;
	function visit(node: TileNode, rect: Rect) {
		if (node.kind === "leaf") { panes.push({ leaf: node, rect }); return; }
		const row = node.dir === "row", size = row ? "width" : "height", start = row ? "left" : "top";
		const minimum = (row ? minWidth : minHeight) / rect[size];
		const min = Math.max(0.2, tracks(node.first, node.dir) * minimum);
		const max = Math.min(0.8, 1 - tracks(node.second, node.dir) * minimum);
		const ratio = Math.min(max, Math.max(min, node.ratio));
		sashes.push({ split: { ...node, ratio }, rect, min, max });
		const cut = rect[size] * ratio;
		visit(node.first, { ...rect, [size]: cut });
		visit(node.second, { ...rect, [start]: rect[start] + cut, [size]: rect[size] - cut });
	}
	visit(root, { left: 0, top: 0, width: 1, height: 1 });
	return { panes, sashes };
}

function dropZone(event: DragEvent): DropZone {
	const rect = event.currentTarget.getBoundingClientRect();
	const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
	const distances = [x, 1 - x, y, 1 - y], min = Math.min(...distances);
	return min <= 0.24 ? (["left", "right", "top", "bottom"] as const)[distances.indexOf(min)]! : "center";
}

interface StageProps {
	layout: WorkspaceLayout; onChange: (next: WorkspaceLayout) => void;
	issueId: string; issue?: WireIssueSummary; tabs: readonly WireArtifactTab[]; store: SyncStore;
	nativeIds: ReadonlySet<string>; onCloseTab: (id: string) => void;
	issuePanel: ReactNode; renderArtifact: (tab: WireArtifactTab, visible: boolean, pane?: string) => ReactNode;
	windowControls: ReactNode; toggleFullscreen: () => void;
}

function PaneHeader({ leaf, rect, layout, tabs, issueId, issue, store, nativeIds, onCloseTab, windowControls, toggleFullscreen,
	onChange, register, onDrag, onDrop, preview, multiple, panelId }: Omit<StageProps, "issuePanel" | "renderArtifact"> & Pane & {
	register: (id: string, host: HTMLElement | null) => void; onDrag: (tab: string) => void;
	onDrop: (event: DragEvent, target: Drop) => void; preview?: Drop; multiple: boolean; panelId: string;
}) {
	const host = useCallback((el: HTMLElement | null) => register(leaf.id, el), [register, leaf.id]);
	const list = useRef<HTMLDivElement>(null), cutover = useUnreadCutoverAt(store);
	const topRight = rect.top === 0 && rect.left + rect.width > 0.9999;
	useLayoutEffect(() => {
		const el = list.current!;
		const reveal = () => el.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
		// Its initial delivery runs after layout, before paint. Calling
		// scrollIntoView here as well forces layout of the entire new pane.
		if (typeof ResizeObserver === "undefined") return reveal();
		const observer = new ResizeObserver(reveal);
		observer.observe(el);
		for (const tab of el.children) observer.observe(tab);
		return () => observer.disconnect();
	}, [leaf.activeTab, leaf.tabs.length]);
	const headerDrop = (event: DragEvent) => {
		const target = (event.target as Element).closest<HTMLElement>("[data-workspace-tab]");
		const box = target?.getBoundingClientRect(), tab = target?.dataset.workspaceTab;
		const before = tab && box && event.clientX > box.left + box.width / 2 ? leaf.tabs[leaf.tabs.indexOf(tab) + 1] : tab;
		onDrop(event, { id: leaf.id, zone: "center", before });
	};
	const activate = (tab: string) => onChange(selectTab(layout, tab));
	return <header data-workspace-header={leaf.id} data-touch-compact="" data-top-left={rect.left === 0 && rect.top === 0 || undefined}
		onDragOver={headerDrop} onDrop={headerDrop} className="flex h-14 min-w-0 shrink-0 items-center gap-1 bg-sheet px-2">
		<div ref={list} role="tablist" aria-label="交付物标签页" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:thin]"
			onKeyDown={e => rovingTabKey(e, leaf.tabs.indexOf(leaf.activeTab), leaf.tabs.length, i => activate(leaf.tabs[i]!))}>
			{leaf.tabs.map(id => {
				const tab = tabs.find(t => t.id === id), selected = id === leaf.activeTab;
				const close = tab && !nativeIds.has(id), label = tab?.label ?? "工单详情";
				const unread = isDeliverableTabNew(tab, issue?.tabSeenAt, cutover);
				return <div key={id} role="presentation" data-workspace-tab={id} data-artifact-tab={tab?.id}
					data-insert={preview?.before === id || undefined}
					className={`inline-flex h-8 max-w-[min(13rem,100%)] shrink-0 items-center rounded-md px-2 text-caption ${selected ? "bg-selected font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}>
					<button type="button" draggable role="tab" data-tab-id={id} aria-selected={selected} aria-controls={panelId}
						aria-label={label} title={label} aria-keyshortcuts={close ? "Delete" : undefined} tabIndex={selected ? 0 : -1}
						onDragStart={e => {
							if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("application/x-leaf-tab", id); }
							onDrag(id);
						}}
						onClick={() => activate(id)}
						onKeyDown={close ? e => { if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); e.stopPropagation(); onCloseTab(id); } } : undefined}
						className="inline-flex h-full min-w-0 cursor-grab items-center gap-1.5 text-left active:cursor-grabbing">
						{tab ? <><BookOpen className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{tab.label}</span></>
							: <><span className="shrink-0">工单</span><span data-issue-header-id={issueId} className="truncate font-mono text-[11.5px] text-muted num-tabular">{issueId}</span></>}
						{unread && <span data-artifact-tab-new={id} className="size-1.5 shrink-0 rounded-pill bg-accent" />}
					</button>
					{tab && close && <button type="button" aria-label={`关闭 ${tab.label}`} tabIndex={-1}
						onClick={() => onCloseTab(id)} className="-mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink"><X className="size-3" /></button>}
				</div>;
			})}
		</div>
		<div ref={host} data-workspace-actions="" className="flex min-w-0 items-center" />
		{multiple && <Button size="icon" variant="ghost" data-split-pane-close="" aria-label="关闭分屏" title="关闭此分屏"
			onClick={() => onChange(closePane(layout, leaf.id))} className="size-7 shrink-0 text-muted"><X className="size-3.5" /></Button>}
		{topRight && <div data-stage-controls="" className="flex shrink-0 items-center gap-1">
			<Button size="icon" variant="ghost" data-stage-fullscreen-toggle="" aria-label={layout.fullscreen ? "退出全屏" : "全屏"}
				title={layout.fullscreen ? "退出全屏 (Esc)" : "全屏"} onClick={toggleFullscreen} className="size-8">
				{layout.fullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
			</Button>
			{windowControls}
		</div>}
	</header>;
}

export function WorkspaceStage({ issuePanel, renderArtifact, ...props }: StageProps) {
	const { layout, onChange, tabs } = props;
	const stage = useRef<HTMLDivElement>(null), baseId = useId();
	const [hosts, setHosts] = useState<Record<string, HTMLElement | null>>({});
	const register = useCallback((id: string, host: HTMLElement | null) => setHosts(prev => ({ ...prev, [id]: host })), []);
	const [drag, setDrag] = useState<string | null>(null), [preview, setPreview] = useState<Drop>();
	const [resize, setResize] = useState<{ id: string; ratio: number }>();
	const cancel = useRef<() => void>(undefined), focusTab = useRef(false);
	const current = resize ? resizeSplit(layout, resize.id, resize.ratio) : layout;
	const [size, setSize] = useState({ width: 0, height: 0 });
	useLayoutEffect(() => {
		const el = stage.current!;
		const measure = () => {
			const width = el.clientWidth, height = el.clientHeight;
			setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	const { panes, sashes } = positions(current.root, size.width, size.height);
	const [recent, setRecent] = useState<string[]>([]);
	const activeKey = panes.map(p => p.leaf.activeTab).join("\u0000");
	const kept = useMemo(() => {
		const kinds = new Map(tabs.map(t => [t.id, t.kind]));
		const ids = [...new Set([...activeKey.split("\u0000"), ...recent])];
		// Bound the extra DOM to the last Markdown preview. Switching to an
		// iframe and back can reuse the progressive render and scroll position.
		return [
			...ids.filter(id => kinds.get(id) === "html").slice(0, HTML_KEEP_ALIVE_LIMIT),
			...ids.filter(id => kinds.get(id) === "md").slice(0, 1),
		];
	}, [activeKey, tabs, recent]);
	useEffect(() => setRecent(prev => prev.length === kept.length && prev.every((id, i) => id === kept[i]) ? prev : kept), [kept]);
	const endDrag = useCallback(() => { setDrag(null); setPreview(undefined); }, []);
	useEffect(() => {
		if (!drag) return;
		const offs = [listenWindow("dragend", endDrag), listenWindow("drop", endDrag), listenWindow("blur", endDrag)];
		return () => offs.forEach(off => off());
	}, [drag, endDrag]);
	useEffect(() => () => cancel.current?.(), []);
	useLayoutEffect(() => {
		if (!focusTab.current) return;
		focusTab.current = false;
		stage.current?.querySelector<HTMLElement>('[data-focused] [aria-selected=true]')?.focus({ preventScroll: true });
	}, [layout]);
	const commit = (next: WorkspaceLayout) => { focusTab.current = next !== layout; onChange(next); };
	const drop = (event: DragEvent, target: Drop) => {
		if (!drag) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
		if (event.type === "drop") {
			commit(moveTab(layout, drag, target.id, target.zone, target.before));
			endDrag();
		} else if (preview?.id !== target.id || preview.zone !== target.zone || preview.before !== target.before) setPreview(target);
	};
	const focus = (leaf: TileLeaf) => { if (leaf.id !== layout.focused) onChange({ ...layout, focused: leaf.id }); };
	return <div ref={stage} data-workspace-stage="" data-dragging-tab={drag ?? undefined} data-resizing={resize ? "true" : undefined}
		className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
		{panes.map(({ leaf, rect }) => {
			const over = preview?.id === leaf.id ? preview : undefined;
			const handleDrop = (e: DragEvent) => drop(e, { id: leaf.id, zone: drag && canSplit(layout, drag, leaf.id) ? dropZone(e) : "center" });
			return <section key={leaf.id} data-workspace-pane={leaf.id} data-focused={layout.focused === leaf.id || undefined}
				style={bounds(rect)} className="absolute flex flex-col [container-type:inline-size]">
				<PaneHeader {...props} leaf={leaf} rect={rect} panelId={baseId + leaf.id} register={register} multiple={panes.length > 1}
					onChange={commit} onCloseTab={id => { focusTab.current = true; props.onCloseTab(id); }}
					onDrag={setDrag} onDrop={drop} preview={over} />
				{drag && <div data-drop-target={leaf.id} onDragOver={handleDrop} onDrop={handleDrop}
					className="relative z-20 flex-1">
					{over && <div data-drop-zone={over.zone} aria-label={labels[over.zone]}
						className="pointer-events-none absolute inset-1 rounded-lg border-2 border-accent bg-accent/10" />}
				</div>}
			</section>;
		})}
		{["issue", ...tabs.map(t => t.id)].map(id => {
			const pane = panes.find(p => p.leaf.activeTab === id), tab = tabs.find(t => t.id === id);
			if (!pane && tab && !kept.includes(id)) return null;
			return <div key={id} data-workspace-body={id} role="tabpanel" id={pane ? baseId + pane.leaf.id : undefined}
				aria-label={tab?.label ?? "工单详情"} hidden={!pane} inert={!pane || undefined} aria-hidden={!pane || undefined}
				onPointerDownCapture={() => pane && focus(pane.leaf)} onFocusCapture={() => pane && focus(pane.leaf)}
				className={pane ? "absolute flex min-h-0 min-w-0 flex-col overflow-hidden [container-type:inline-size]" : "hidden"}
				style={pane ? { ...bounds(pane.rect), top: `calc(${percent(pane.rect.top)} + 3.5rem)`, height: `calc(${percent(pane.rect.height)} - 3.5rem)` } : undefined}>
				<WorkspaceHeader value={pane ? hosts[pane.leaf.id] ?? null : null}>
					{tab ? renderArtifact(tab, Boolean(pane), pane?.leaf.id) : issuePanel}
				</WorkspaceHeader>
			</div>;
		})}
		{sashes.map(({ split, rect, min, max }) => {
			const row = split.dir === "row";
			const clamp = (ratio: number) => Math.min(max, Math.max(min, ratio));
			const step = (ratio: number) => onChange(resizeSplit(layout, split.id, clamp(ratio)));
			return <div key={split.id} style={bounds(rect)} className="pointer-events-none absolute">
				<div role="separator" tabIndex={0} data-split-resizer={split.id} data-resizing={resize?.id === split.id || undefined}
					aria-label={row ? "调整左右分屏比例" : "调整上下分屏比例"} aria-orientation={row ? "vertical" : "horizontal"}
					aria-valuemin={Math.round(min * 100)} aria-valuemax={Math.round(max * 100)} aria-valuenow={Math.round(split.ratio * 100)}
					style={{ [row ? "left" : "top"]: percent(split.ratio) }}
					className={`pointer-events-auto absolute z-10 touch-none ${row ? "inset-y-0 -ml-1 w-2 cursor-col-resize" : "inset-x-0 -mt-1 h-2 cursor-row-resize"}`}
					onDoubleClick={() => onChange(resizeSplit(layout, split.id, 0.5))}
					onKeyDown={e => {
						if (e.key === "Home") step(0.2);
						else if (e.key === "End") step(0.8);
						else if (e.key === (row ? "ArrowLeft" : "ArrowUp")) step(split.ratio - 0.05);
						else if (e.key === (row ? "ArrowRight" : "ArrowDown")) step(split.ratio + 0.05);
						else return;
						e.preventDefault();
					}}
					onPointerDown={e => {
						if (cancel.current || e.button > 0) return;
						e.preventDefault();
						const { currentTarget: el, pointerId } = e, box = el.parentElement!.getBoundingClientRect();
						const size = row ? box.width : box.height, start = row ? e.clientX : e.clientY;
						if (!size) return;
						const initial = split.ratio;
						let ratio = initial;
						const move = (event: PointerEvent) => {
							if (event.pointerId !== pointerId) return;
							ratio = clamp(initial + ((row ? event.clientX : event.clientY) - start) / size);
							setResize({ id: split.id, ratio });
						};
						const finish = (event?: PointerEvent) => {
							if (event && event.pointerId !== pointerId) return;
							offs.forEach(off => off()); cancel.current = undefined;
							if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId);
							setResize(undefined);
							if (event?.type === "pointerup" && initial !== ratio) step(ratio);
						};
						const offs = [listenWindow("pointermove", move), listenWindow("pointerup", finish), listenWindow("pointercancel", finish), listenWindow("blur", () => finish())];
						cancel.current = finish;
						try { el.setPointerCapture?.(pointerId); } catch { /* Window listeners still handle the drag. */ }
						setResize({ id: split.id, ratio });
					}} />
			</div>;
		})}
	</div>;
}

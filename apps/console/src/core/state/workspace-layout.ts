export type WorkspaceTabId = string;
export type DropZone = "left" | "right" | "top" | "bottom" | "center";
export type TileLeaf = { kind: "leaf"; id: string; tabs: WorkspaceTabId[]; activeTab: WorkspaceTabId };
export type TileSplit = { kind: "split"; id: string; dir: "row" | "col"; ratio: number; first: TileNode; second: TileNode };
export type TileNode = TileLeaf | TileSplit;
export interface WorkspaceLayout { root: TileNode; focused: string; fullscreen: boolean }

const MAX_PANES = 4;
const clampRatio = (ratio: number) => Number.isFinite(ratio) ? Math.max(0.2, Math.min(0.8, ratio)) : 0.5;
const pinned = (tabs: string[]) => tabs.indexOf("issue") > 0 ? ["issue", ...tabs.filter(t => t !== "issue")] : tabs;
export const leaves = (node: TileNode): TileLeaf[] => node.kind === "leaf" ? [node] : [...leaves(node.first), ...leaves(node.second)];

function edit(node: TileNode, id: string, fn: (node: TileNode) => TileNode | null): TileNode | null {
	if (node.id === id) return fn(node);
	if (node.kind === "leaf") return node;
	const first = edit(node.first, id, fn), second = edit(node.second, id, fn);
	if (!first || !second) return first ?? second;
	return first === node.first && second === node.second ? node : { ...node, first, second };
}

export function singlePane(ids: string[] = [], active?: string | null, fullscreen = false): WorkspaceLayout {
	const tabs = [...new Set(["issue", ...ids])];
	return { root: { kind: "leaf", id: "0", tabs, activeTab: active && tabs.includes(active) ? active : "issue" }, focused: "0", fullscreen };
}

// Rebuild a bounded tree from reading metadata. Never trust persisted depth, ids, or tab membership.
export function reconcileWorkspace(layout: WorkspaceLayout, ids: string[]): WorkspaceLayout {
	const remaining = new Set(["issue", ...ids]), keys = new Set<string>();
	function visit(node: TileNode, depth: number): TileNode | null {
		if (!node || !node.id || depth > MAX_PANES || typeof node.id !== "string" || keys.has(node.id) || keys.size >= 2 * MAX_PANES - 1) return null;
		keys.add(node.id);
		if (node.kind === "split") {
			const first = visit(node.first, depth + 1), second = visit(node.second, depth + 1);
			return first && second ? { kind: "split", id: node.id, dir: node.dir === "row" ? "row" : "col", ratio: clampRatio(node.ratio), first, second } : first ?? second;
		}
		if (node.kind !== "leaf" || !Array.isArray(node.tabs)) return null;
		const tabs = pinned(node.tabs.filter(t => remaining.delete(t)));
		return tabs.length ? { kind: "leaf", id: node.id, tabs, activeTab: tabs.includes(node.activeTab) ? node.activeTab : tabs[0]! } : null;
	}
	const root = visit(layout.root, 1);
	if (!root) return singlePane(ids);
	const panes = leaves(root), home = panes.find(p => p.tabs.includes("issue")) ?? panes[0]!;
	home.tabs = pinned([...home.tabs, ...remaining]);
	return { root, focused: panes.find(p => p.id === layout.focused)?.id ?? home.id, fullscreen: layout.fullscreen === true };
}

function without(source: TileLeaf, tab: string): TileLeaf | null {
	const tabs = source.tabs.filter(t => t !== tab);
	if (!tabs.length) return null;
	const activeTab = source.activeTab === tab ? tabs[source.tabs.indexOf(tab)] ?? tabs.at(-1)! : source.activeTab;
	return { ...source, tabs, activeTab };
}

export function removeTab(layout: WorkspaceLayout, tab: string): WorkspaceLayout {
	const source = leaves(layout.root).find(p => p.tabs.includes(tab));
	if (!source || tab === "issue") return layout;
	const root = edit(layout.root, source.id, () => without(source, tab))!;
	return { ...layout, root, focused: leaves(root).find(p => p.id === layout.focused)?.id ?? leaves(root)[0]!.id };
}

export function canSplit(layout: WorkspaceLayout, tab: string, target: string) {
	const panes = leaves(layout.root), source = panes.find(p => p.tabs.includes(tab));
	return !!source && panes.some(p => p.id === target) && (source.tabs.length > 1 ? panes.length < MAX_PANES : source.id !== target);
}

export function moveTab(layout: WorkspaceLayout, tab: string, to: string, zone: DropZone, before?: string): WorkspaceLayout {
	const panes = leaves(layout.root), source = panes.find(p => p.tabs.includes(tab)), target = panes.find(p => p.id === to);
	if (!source || !target || (zone !== "center" && !canSplit(layout, tab, to))) return layout;
	if (source === target && zone === "center" && (before === tab || source.tabs.length === 1)) return selectTab(layout, tab);
	const root = edit(layout.root, source.id, () => without(source, tab))!;
	const dest = (source === target ? leaves(root).find(p => p.id === to) : target)!;
	if (zone === "center") {
		const tabs = [...dest.tabs], index = before ? tabs.indexOf(before) : -1;
		tabs.splice(index < 0 ? tabs.length : index, 0, tab);
		return { ...layout, focused: to, root: edit(root, to, () => ({ ...dest, tabs: pinned(tabs), activeTab: tab }))! };
	}
	let seq = 1;
	const exists = (n: TileNode): boolean => n.id === String(seq) || n.kind === "split" && (exists(n.first) || exists(n.second));
	const fresh = () => { while (exists(layout.root)) seq++; return String(seq++); };
	const leaf: TileLeaf = { kind: "leaf", id: fresh(), tabs: [tab], activeTab: tab };
	const start = zone === "left" || zone === "top";
	const split: TileSplit = { kind: "split", id: fresh(), dir: zone === "left" || zone === "right" ? "row" : "col",
		ratio: 0.5, first: start ? leaf : dest, second: start ? dest : leaf };
	return { ...layout, focused: leaf.id, root: edit(root, to, () => split)! };
}

// A tab click selects it in place. A link follows the pane where it was opened,
// unless another pane is already displaying the requested document.
export function selectTab(layout: WorkspaceLayout, tab: string, target?: string): WorkspaceLayout {
	const source = leaves(layout.root).find(p => p.tabs.includes(tab));
	if (!source) return layout;
	if (target && source.activeTab !== tab && source.id !== target) return moveTab(layout, tab, target, "center");
	if (source.activeTab === tab && layout.focused === source.id) return layout;
	return { ...layout, focused: source.id, root: edit(layout.root, source.id, () => ({ ...source, activeTab: tab }))! };
}

export function closePane(layout: WorkspaceLayout, id: string): WorkspaceLayout {
	const parent = (node: TileNode): TileSplit | undefined => node.kind === "leaf" ? undefined :
		node.first.id === id || node.second.id === id ? node : parent(node.first) ?? parent(node.second);
	const split = parent(layout.root);
	if (!split) return layout;
	const [closed, sibling] = split.first.id === id ? [split.first, split.second] : [split.second, split.first];
	if (closed.kind !== "leaf") return layout;
	const into = leaves(sibling)[0]!;
	const merged = edit(sibling, into.id, () => ({ ...into, tabs: pinned([...into.tabs, ...closed.tabs]) }))!;
	return { ...layout, root: edit(layout.root, split.id, () => merged)!, focused: layout.focused === id ? into.id : layout.focused };
}

export function resizeSplit(layout: WorkspaceLayout, id: string, ratio: number): WorkspaceLayout {
	return { ...layout, root: edit(layout.root, id, n => n.kind === "split" ? { ...n, ratio: clampRatio(ratio) } : n)! };
}

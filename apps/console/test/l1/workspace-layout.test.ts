import { describe, expect, it } from "vitest";
import {
	canSplit, closePane, leaves, moveTab, reconcileWorkspace, removeTab, resizeSplit, selectTab, singlePane,
	type DropZone, type TileNode, type WorkspaceLayout,
} from "@/core/state/workspace-layout.ts";

const docs = ["a", "b", "c", "d", "e"];
function assertLayout(layout: WorkspaceLayout, tabs = docs) {
	const panes = leaves(layout.root);
	expect(panes.length).toBeLessThanOrEqual(4);
	expect(panes.map(p => p.id)).toContain(layout.focused);
	expect(panes.flatMap(p => p.tabs).sort()).toEqual(["issue", ...tabs].sort());
	const ids = new Set<string>();
	function visit(node: TileNode) {
		expect(ids.has(node.id)).toBe(false);
		ids.add(node.id);
		if (node.kind === "leaf") {
			expect(node.tabs).toContain(node.activeTab);
			expect(node.tabs.indexOf("issue")).toBeLessThanOrEqual(0);
		} else {
			expect(node.ratio).toBeGreaterThanOrEqual(0.2);
			expect(node.ratio).toBeLessThanOrEqual(0.8);
			visit(node.first);
			visit(node.second);
		}
	}
	visit(layout.root);
}

function grid() {
	const start = singlePane(docs);
	const pair = moveTab(start, "a", start.focused, "right");
	const three = moveTab(pair, "b", start.focused, "bottom");
	return moveTab(three, "c", pair.focused, "bottom");
}

describe("workspace layout", () => {
	it("keeps one copy of each tab through every move from a four-pane grid", () => {
		const layout = grid(), panes = leaves(layout.root);
		const snapshot = structuredClone(layout);
		expect(panes.map(p => p.activeTab)).toEqual(["issue", "b", "a", "c"]);
		for (const source of panes) for (const id of source.tabs) for (const target of panes) {
			const split = source.tabs.length === 1 && source !== target;
			expect(canSplit(layout, id, target.id)).toBe(split);
			for (const edge of ["top", "bottom", "left", "right", "center"] as DropZone[]) {
				const next = moveTab(layout, id, target.id, edge);
				if (edge !== "center" && !split) expect(next).toBe(layout);
				else expect(leaves(next.root).find(p => p.id === next.focused)?.activeTab).toBe(id);
				assertLayout(next);
			}
		}
		expect(layout).toEqual(snapshot);
	});

	it("selects visible documents in place and opens background documents where requested", () => {
		const layout = grid(), right = layout.focused;
		const visible = selectTab(layout, "b", right);
		expect(visible.focused).not.toBe(right);
		expect(leaves(visible.root)).toEqual(leaves(layout.root));
		const moved = selectTab(visible, "d", right);
		expect(leaves(moved.root).at(-1)).toMatchObject({ id: right, tabs: ["c", "d"], activeTab: "d" });
		const ordered = moveTab(moved, "d", right, "center", "c");
		expect(leaves(ordered.root).at(-1)?.tabs).toEqual(["d", "c"]);
		const closed = removeTab(ordered, "b");
		expect(leaves(closed.root)).toHaveLength(3);
		expect(removeTab(closed, "issue")).toBe(closed);
		assertLayout(closed, ["a", "c", "d", "e"]);
	});

	it("collapses empty branches, merging into a surviving sibling even when it is split", () => {
		let layout = grid();
		while (layout.root.kind === "split") {
			layout = closePane(layout, leaves(layout.root)[0]!.id);
			assertLayout(layout);
		}
		expect(closePane(layout, layout.root.id)).toBe(layout);
		expect(moveTab(singlePane(), "issue", "0", "left")).toEqual(singlePane());
	});

	it("restores asymmetric proportions, prunes gone documents and safely repairs malformed stored state", () => {
		const layout = grid();
		const resized = resizeSplit({ ...layout, fullscreen: true }, layout.root.id, 0.73);
		const restored = reconcileWorkspace(JSON.parse(JSON.stringify(resized)), ["a", "c", "new"]);
		expect(restored).toMatchObject({ fullscreen: true, root: { ratio: 0.73 } });
		expect(leaves(restored.root)).toHaveLength(3);
		assertLayout(restored, ["a", "c", "new"]);
		const bad = { ...resized, focused: "missing", root: { ...resized.root, ratio: Infinity,
			first: { kind: "leaf", id: "bad", tabs: ["a", "issue", "a", "unknown"], activeTab: "unknown" },
		} } as WorkspaceLayout;
		assertLayout(reconcileWorkspace(bad, docs));
		expect(reconcileWorkspace({} as WorkspaceLayout, docs)).toEqual(singlePane(docs));
	});
});

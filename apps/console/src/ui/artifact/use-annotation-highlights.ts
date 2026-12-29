import { indexAnnotationText } from "@leaf/platform/artifact-bridge";
import type { DraftAnnotation } from "@/core/state/artifact-annotations.ts";
import { useLayoutEffect, type RefObject } from "react";

const name = "leaf-annotation";

export function useAnnotationHighlights(ref: RefObject<HTMLElement | null>, items: DraftAnnotation[], sourceId?: string, oldPath?: string | null) {
	useLayoutEffect(() => {
		const root = ref.current;
		if (!root || !sourceId || typeof Highlight === "undefined" || !globalThis.CSS?.highlights) return;
		const matching = items.filter(item => item.sourceId === sourceId || item.sourceId === oldPath);
		if (!matching.length) return;
		// Multiple preview panes share one document-wide highlight registry.
		let ranges: Range[] = [];
		const clear = () => {
			const highlight = CSS.highlights.get(name);
			if (!highlight) return;
			for (const range of ranges) highlight.delete(range);
			if (!highlight.size) CSS.highlights.delete(name);
		};
		const sync = () => {
			clear();
			const index = indexAnnotationText(root);
			ranges = matching.map(index.find).filter(range => !!range);
			if (!ranges.length) return;
			const highlight = CSS.highlights.get(name) ?? new Highlight();
			for (const range of ranges) highlight.add(range);
			CSS.highlights.set(name, highlight);
		};
		sync();
		// Progressive Markdown and virtualized diffs replace their text nodes.
		const observer = new MutationObserver(sync);
		observer.observe(root, { childList: true, subtree: true, characterData: true });
		return () => { observer.disconnect(); clear(); };
	}, [ref, items, sourceId, oldPath]);
}

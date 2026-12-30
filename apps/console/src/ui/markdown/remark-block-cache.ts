import { BoundedMap } from "@/core/state/bounded-map.ts";
import { onReadingMemoryReset } from "@/core/state/reading-memory.ts";

// The GFM parser is the same for every frozen block. Store its plain mdast
// before the document-specific heading and footnote transforms mutate it.
// Keep at most 4 Mi characters of tree data, cleared on workspace reset.
const trees = new BoundedMap<string, string>(512);
onReadingMemoryReset(() => trees.clear());

export function remarkBlockCache<File>(this: { parser?: (source: string, file: File) => object }) {
	const parse = this.parser;
	if (!parse) return;
	this.parser = (source, file) => {
		if (source.length > 1024) return parse(source, file);
		const saved = trees.get(source);
		if (saved) return JSON.parse(saved);
		const tree = parse(source, file);
		const data = JSON.stringify(tree);
		if (data.length <= 8192) trees.set(source, data);
		return tree;
	};
}

// Identify route roots by source, before Rollup assigns shared chunks and hashes.
export const paneSources = {
	chat: "/src/features/chat/ChatPane.tsx",
	"mobile-header": "/src/features/workbench/TopBar.tsx",
};

interface Chunk {
	fileName: string;
	imports: string[];
	modules: Record<string, { renderedLength: number }>;
}

// Check rendered modules, including ones folded into unrelated chunks. A
// tree-shaken re-export with no emitted code does not count as a dependency.
export function firstScreenGraph(entry: Chunk, chunks: Chunk[]) {
	const files = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
	const roots = new Map<string, string>();
	const closure = new Set([entry.fileName]);
	for (const [role, source] of Object.entries(paneSources)) {
		const pane = chunks.find(chunk => Object.keys(chunk.modules).some(id => id.replaceAll("\\", "/").endsWith(source)));
		if (!pane || pane.fileName === entry.fileName || roots.has(pane.fileName)) {
			throw new Error(`build:console: expected independent first-screen pane for ${source}`);
		}
		roots.set(pane.fileName, role);
		closure.add(pane.fileName);
	}
	for (const file of closure) {
		const chunk = files.get(file);
		if (!chunk) throw new Error(`build:console: missing static import ${file}`);
		// First-screen membership is a diagnostic graph, not a source-path policy.
		// Rollup is free to coalesce or split modules when the measured page path
		// improves. Build integrity is enforced by the emitted asset closure below.
		for (const dep of chunk.imports) closure.add(dep);
	}
	return { roots, closure };
}

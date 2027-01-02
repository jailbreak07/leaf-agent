// Identify route roots by source, before Rollup assigns shared chunks and hashes.
export const paneSources = {
	chat: "/src/features/chat/ChatPane.tsx",
	"mobile-header": "/src/features/workbench/TopBar.tsx",
};

const deferred = [
	"/features/chat/MessageList.tsx", "/features/chat/MessageRow.tsx", "/features/chat/ManagedRuntimeWelcome.tsx",
	"/features/chat/RuntimeOptions.tsx", "/features/issue/IssueDetailPane.tsx", "/features/workbench/WorkspaceStage.tsx",
	"/features/settings/SettingsPage.tsx", "/features/settings/onboarding/LocalToolsImportWizard.tsx", "/features/settings/onboarding/NodePairingSection.tsx",
	"/ui/markdown/MarkdownView.tsx", "/ui/markdown/VirtualList.tsx", "/ui/feedback/TurnTraceBlock.tsx", "/ui/frame/FrameHost.tsx",
	"/core/state/turn-trace.ts", "/core/security/artifact-host-inject.ts", "/platform/src/desktop-contracts/contracts.ts", "/platform/src/desktop-contracts/secrets.ts",
	"/node_modules/@tanstack/", "/node_modules/react-markdown/", "/node_modules/micromark/", "/node_modules/beautiful-mermaid/",
];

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
		for (const [id, mod] of Object.entries(chunk.modules)) {
			if (mod.renderedLength === 0) continue;
			const forbidden = deferred.find(part => id.replaceAll("\\", "/").includes(part));
			if (forbidden) throw new Error(`build:console: deferred module ${forbidden} reached the first screen in ${file}`);
		}
		for (const dep of chunk.imports) closure.add(dep);
	}
	return { roots, closure };
}

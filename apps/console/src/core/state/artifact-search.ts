import { isSameArtifactTarget } from "./issue-artifacts.ts";

// Navigation may reuse a mounted tab or finish before its frame is ready.
// Consume a search once so future visits can restore the user's scroll position.
let pending: { path: string; text: string; until: number } | undefined;
const listeners = new Set<() => void>();

export function targetArtifactMatch(path: string, text: string) {
	pending = text ? { path, text, until: Date.now() + 30_000 } : undefined;
	// Let navigation unmount the outgoing viewer before a reused tab consumes the hit.
	if (pending) requestAnimationFrame(() => { for (const listener of listeners) listener(); });
}

export function watchArtifactMatch(path: string, show: (text: string) => void) {
	const check = () => {
		if (!pending || pending.until < Date.now() || !isSameArtifactTarget(path, pending.path)) return;
		const { text } = pending;
		pending = undefined;
		show(text);
	};
	listeners.add(check);
	check();
	return () => { listeners.delete(check); };
}

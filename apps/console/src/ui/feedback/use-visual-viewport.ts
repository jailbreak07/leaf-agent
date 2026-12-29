import { useEffect } from "react";

let activeViewportMounts = 0;
let sharedController: { vv: VisualViewport | null; sync: () => void; dispose: () => void } | null = null;

function clearViewportVars(root: HTMLElement): void {
	root.style.removeProperty("--visible-height");
	root.style.removeProperty("--visible-offset-top");
	delete root.dataset.keyboardOpen;
}

function attachSharedViewport(): { vv: VisualViewport | null; sync: () => void; dispose: () => void } {
	const root = document.documentElement, vv = window.visualViewport ?? null;
	if (!vv) {
		clearViewportVars(root);
		return { vv: null, sync: () => clearViewportVars(root), dispose: () => clearViewportVars(root) };
	}
	let pending = false, rafId: number | null = null;
	const sync = () => {
		pending = false; rafId = null;
		if (vv.scale <= 1.02 && window.innerHeight - vv.height > 40 && vv.height > 180) {
			root.style.setProperty("--visible-height", `${Math.round(vv.height)}px`);
			const offsetTop = Number.isFinite(vv.offsetTop) && vv.offsetTop > 0 ? Math.round(vv.offsetTop) : 0;
			if (offsetTop > 0) root.style.setProperty("--visible-offset-top", `${offsetTop}px`);
			else root.style.removeProperty("--visible-offset-top");
			root.dataset.keyboardOpen = "true";
		} else clearViewportVars(root);
	};
	const schedule = () => {
		if (pending) return;
		pending = true;
		if (typeof requestAnimationFrame === "function") { const id = requestAnimationFrame(sync); if (pending) rafId = id; } else sync();
	};
	sync();
	vv.addEventListener("resize", schedule);
	vv.addEventListener("scroll", schedule);
	window.addEventListener("orientationchange", schedule);
	return {
		vv,
		sync,
		dispose: () => {
			if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
			vv.removeEventListener("resize", schedule);
			vv.removeEventListener("scroll", schedule);
			window.removeEventListener("orientationchange", schedule);
			clearViewportVars(root);
		},
	};
}

/** Ref-counted visual viewport tracker: shares one listener across mounts, ignores pinch zoom, and tracks iOS offsetTop. */
export function useVisualViewportHeight(enabled: boolean): void {
	useEffect(() => {
		if (!enabled || typeof window === "undefined" || typeof document === "undefined") return;
		activeViewportMounts += 1;
		const currentVv = window.visualViewport ?? null;
		if (!sharedController || sharedController.vv !== currentVv) {
			sharedController?.dispose();
			sharedController = attachSharedViewport();
		} else {
			sharedController.sync();
		}
		return () => {
			activeViewportMounts = Math.max(0, activeViewportMounts - 1);
			if (activeViewportMounts === 0 && sharedController) {
				sharedController.dispose();
				sharedController = null;
			}
		};
	}, [enabled]);
}

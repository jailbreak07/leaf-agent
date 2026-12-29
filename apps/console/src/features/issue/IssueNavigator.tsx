import { useEffect, useEffectEvent, type RefObject } from "react";
import { hasOpenNativeDialog, listenWindow, isEditableTarget, isImeComposing } from "@/core/state/utils.ts";

interface IssueNeighbors { prevId: string | null; nextId: string | null; position: number; total: number; }

export function resolveIssueNeighbors(order: readonly string[], issueId: string): IssueNeighbors {
	const idx = order.indexOf(issueId);
	if (idx < 0) return { prevId: null, nextId: null, position: 0, total: order.length };
	return { prevId: idx > 0 ? (order[idx - 1] ?? null) : null, nextId: order[idx + 1] ?? null, position: idx + 1, total: order.length };
}

/** Accumulate J/K repeats, but load only the final issue. Brackets and Alt+arrows remain immediate. */
export function useIssueStepShortcuts(neighbors: IssueNeighbors, onSelect: ((issueId: string) => void) | undefined, excludeModalSelector?: string, paneRef?: RefObject<HTMLElement | null>, order?: readonly string[]): void {
	const { prevId, nextId, position } = neighbors;
	const select = useEffectEvent((id: string) => onSelect?.(id));
	const enabled = Boolean(onSelect);
	useEffect(() => {
		if (!enabled || typeof window === "undefined") return;
		let frame: number | undefined, index = position - 1;
		const reset = () => { if (frame !== undefined) cancelAnimationFrame(frame); frame = undefined; index = position - 1; };
		const blocked = () => hasOpenNativeDialog(excludeModalSelector) || isEditableTarget(document.activeElement) ||
			document.fullscreenElement || document.querySelector('[data-layout="dominant"][data-artifacts-open="true"], [data-artifacts-pane][data-dominant="true"]') ||
			[...document.querySelectorAll('[role="dialog"]:not(dialog)')].some(dialog =>
				!dialog.closest('[hidden], [aria-hidden="true"], [inert]') && (!excludeModalSelector || !dialog.matches(excludeModalSelector))) ||
			document.querySelector('[data-collaboration-drawer], [data-chat-overlay-open="true"], [data-portal-popover]:not([role="tooltip"],[role="status"]), [data-issue-more-menu]');
		const off = listenWindow("keydown", (event: KeyboardEvent) => {
			if (!/^[jk]$/i.test(event.key) && !["[", "]", "ArrowUp", "ArrowDown"].includes(event.key)) return;
			const root = paneRef?.current, t = event.target instanceof Element ? event.target : null, ae = document.activeElement;
			if ((paneRef && (!root || !root.isConnected)) || event.defaultPrevented || event.metaKey || event.ctrlKey || isImeComposing(event) || blocked() || isEditableTarget(event.target)) return;
			if (t?.closest("video, audio") || (ae instanceof Element && ae.closest("video, audio"))) return;
			for (let cur: HTMLElement | null = root ?? null; cur; cur = cur.parentElement) {
				if (cur.hidden || cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("inert") || cur.classList.contains("invisible")) return;
				if (typeof getComputedStyle === "function") { const cs = getComputedStyle(cur); if (cs.display === "none" || cs.visibility === "hidden") return; }
			}
			if (!event.altKey && !event.shiftKey && /^[jk]$/i.test(event.key)) {
				const step = event.key.toLowerCase() === "j" ? 1 : -1;
				if (order && !position && index === -1) index = step > 0 ? -1 : order.length;
				const target = order ? order[index + step] : step > 0 ? nextId : prevId;
				if (!target) return;
				event.preventDefault();
				index += step;
				if (frame !== undefined) cancelAnimationFrame(frame);
				frame = requestAnimationFrame(() => {
					frame = undefined;
					if (!blocked() && (!order || target !== order[position - 1])) select(target);
				});
				return;
			}
			const dir = event.altKey && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown") ? (event.key === "ArrowUp" ? -1 : 1) : !event.altKey && (event.key === "[" || event.key === "]") ? (event.key === "[" ? -1 : 1) : 0;
			const target = dir < 0 ? prevId : dir > 0 ? nextId : null;
			if (target) { event.preventDefault(); reset(); select(target); }
		});
		return () => { reset(); off(); };
	}, [prevId, nextId, enabled, excludeModalSelector, paneRef, order, position]);
}

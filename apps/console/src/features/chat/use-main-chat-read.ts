import type { WireMessage } from "@/core/protocol/types.ts";
import { resolveMessageSeq } from "@/core/state/issue-classify.ts";
import { isDocumentVisible, isMainMessageInViewport, scanVisibleMainSeen, writeMainChatSeen } from "@/ui/view-memory.ts";
import { useEffect } from "react";

interface MainSeenSnapshot { at: number; seq: number; dbEpoch?: string; }

export function useMainChatReadTracking({
	pageVisible, unreadMainById, mainScrollEl, mainSeen,
}: {
	pageVisible: boolean; unreadMainById: ReadonlyMap<string, WireMessage>;
	mainScrollEl: HTMLDivElement | null; mainSeen: MainSeenSnapshot;
}) {
	useEffect(() => {
		if (!pageVisible || unreadMainById.size === 0 || !mainScrollEl) return;
		const commit = ({ at, seq }: MainSeenSnapshot) => {
			if (at > mainSeen.at || seq > mainSeen.seq) writeMainChatSeen(at, seq, mainSeen.dbEpoch);
		};
		const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
			if (!isDocumentVisible() || !mainScrollEl.isConnected) return;
			let at = 0, seq = 0;
			for (const entry of entries) {
				if (!entry.isIntersecting || !mainScrollEl.contains(entry.target) || !isMainMessageInViewport(entry.intersectionRect, entry.boundingClientRect)) continue;
				const id = entry.target.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
				const message = unreadMainById.get(id ?? "");
				if (message) { at = Math.max(at, message.createdAt); seq = Math.max(seq, resolveMessageSeq(message)); }
			}
			commit({ at, seq });
		}, { root: mainScrollEl, threshold: [0, 0.01, 0.1, 0.5, 1] }) : null;
		let pending = false, frame = 0;
		const syncRows = () => {
			pending = false;
			if (document.documentElement.dataset.resizing === "true" || !mainScrollEl.isConnected || !isDocumentVisible()) return;
			if (!io) { commit(scanVisibleMainSeen(mainScrollEl, unreadMainById)); return; }
			// Reobserve after virtualization or a soft keyboard resize, without reading layout.
			io.disconnect();
			for (const row of mainScrollEl.querySelectorAll<HTMLElement>("[data-message-id]")) {
				if (unreadMainById.has(row.dataset.messageId ?? "")) io.observe(row.querySelector("[data-turn-answer]") ?? row);
			}
		};
		const schedule = () => {
			if (pending) return;
			pending = true;
			frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(syncRows) : window.setTimeout(syncRows, 16);
		};
		const selector = "[data-message-id],[data-turn-answer]";
		const mo = typeof MutationObserver === "function" ? new MutationObserver((records) => {
			if (pending) return;
			for (const record of records) for (const node of [...record.addedNodes, ...record.removedNodes]) {
				if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) {
					schedule();
					return;
				}
			}
		}) : null;
		mo?.observe(mainScrollEl, { childList: true, subtree: true });
		const drag = typeof MutationObserver === "function" ? new MutationObserver(() => {
			if (document.documentElement.dataset.resizing !== "true") schedule();
		}) : null;
		drag?.observe(document.documentElement, { attributeFilter: ["data-resizing"] });
		const ro = !io && typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
		ro?.observe(mainScrollEl);
		if (mainScrollEl.firstElementChild) ro?.observe(mainScrollEl.firstElementChild);
		const vv = window.visualViewport;
		if (!io) mainScrollEl.addEventListener("scroll", schedule, { passive: true });
		window.addEventListener("resize", schedule);
		vv?.addEventListener("resize", schedule);
		vv?.addEventListener("scroll", schedule);
		syncRows();
		return () => {
			drag?.disconnect(); mo?.disconnect(); ro?.disconnect(); io?.disconnect();
			if (pending) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
				else clearTimeout(frame);
			}
			mainScrollEl.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", schedule);
			vv?.removeEventListener("resize", schedule);
			vv?.removeEventListener("scroll", schedule);
		};
	}, [pageVisible, unreadMainById, mainScrollEl, mainSeen]);
}

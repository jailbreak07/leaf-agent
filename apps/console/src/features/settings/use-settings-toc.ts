import { useCallback, useEffect, useRef, useState, type RefObject, type UIEvent } from "react";

const SETTINGS_TOC = [
	{ id: "settings-sec-model", label: "模型与凭据" }, { id: "settings-sec-channels", label: "消息通道" }, { id: "settings-sec-memory", label: "记忆与并发" }, { id: "settings-sec-spend", label: "额度与花费" },
	{ id: "settings-sec-appearance", label: "外观" }, { id: "settings-sec-nodes", label: "节点与工具" }, { id: "settings-sec-system", label: "通知与数据" },
] as const;
const MANAGED_SETTINGS_TOC = SETTINGS_TOC.filter((item) => item.id !== "settings-sec-nodes").map((item) =>
	item.id === "settings-sec-model" ? { ...item, label: "托管模型与共享额度" } :
	item.id === "settings-sec-memory" ? { ...item, label: "记忆（置顶笔记）" } : item);

export function useSettingsToc(pageRef: RefObject<HTMLElement | null>, managedRuntime = false) {
	const tocItems = managedRuntime ? MANAGED_SETTINGS_TOC : SETTINGS_TOC;
	const [activeToc, setActiveToc] = useState<string>(tocItems[0]!.id);
	const resolvedActiveToc = tocItems.some((item) => item.id === activeToc) ? activeToc : tocItems[0]!.id;
	const tocRef = useRef<HTMLElement>(null), bottomRef = useRef<HTMLDivElement>(null);
	const tocClickLockRef = useRef<{ id: string; until: number } | null>(null);
	const hasIO = typeof IntersectionObserver === "function";
	useEffect(() => {
		const sc = pageRef.current;
		if (!hasIO || !sc) return;
		const visible = new Set<string>(), tops = new Map<string, number>();
		let bottomVisible = false;
		const io = new IntersectionObserver((entries) => {
			let rootTop = 0;
			for (const entry of entries) {
				if (entry.rootBounds) rootTop = entry.rootBounds.top;
				if (entry.target === bottomRef.current) { bottomVisible = entry.isIntersecting; continue; }
				const id = entry.target.id;
				if (!id) continue;
				tops.set(id, entry.boundingClientRect.top);
				if (entry.isIntersecting) visible.add(id); else visible.delete(id);
			}
			const nearBottom = sc.scrollHeight > sc.clientHeight + 2 && sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 24;
			const atBottom = bottomVisible || nearBottom;
			let next: string = atBottom ? tocItems[tocItems.length - 1]!.id : tocItems[0]!.id;
			const clickLock = tocClickLockRef.current;
			if (clickLock && Date.now() < clickLock.until) next = clickLock.id;
			else if (!atBottom) {
				const firstVisible = tocItems.find((item) => visible.has(item.id));
				if (firstVisible) next = firstVisible.id;
				else for (const item of tocItems) { const top = tops.get(item.id); if (top !== undefined && top <= rootTop + 80) next = item.id; }
			}
			setActiveToc((prev) => (prev === next ? prev : next));
		}, { root: sc, rootMargin: "-76px 0px 0px 0px", threshold: [0, 0.1, 0.5] });
		for (const item of tocItems) { const el = document.getElementById(item.id); if (el) io.observe(el); }
		if (bottomRef.current) io.observe(bottomRef.current);
		return () => io.disconnect();
	}, [hasIO, pageRef, tocItems]);
	useEffect(() => {
		const nav = tocRef.current, item = nav?.querySelector<HTMLElement>(`[data-settings-toc-item="${resolvedActiveToc}"]`);
		if (!nav || !item || nav.scrollWidth <= nav.clientWidth) return;
		const nr = nav.getBoundingClientRect(), ir = item.getBoundingClientRect(), maxLeft = nav.scrollWidth - nav.clientWidth;
		const next = ir.left < nr.left + 12 ? Math.max(0, nav.scrollLeft + ir.left - nr.left - 12)
			: ir.right > nr.right - 12 ? Math.min(maxLeft, nav.scrollLeft + ir.right - nr.right + 12) : null;
		if (next !== null && Math.abs(next - nav.scrollLeft) >= 1) { if (typeof nav.scrollTo === "function") nav.scrollTo({ left: next, behavior: "smooth" }); else nav.scrollLeft = next; }
	}, [resolvedActiveToc]);
	const handleScroll = useCallback((event: UIEvent<HTMLElement>) => {
		const sc = event.currentTarget, atBottom = sc.scrollHeight > sc.clientHeight + 2 && sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2;
		const tr = tocRef.current?.getBoundingClientRect(), top = (tr?.height ? tr.bottom : sc.getBoundingClientRect().top + 48) + 32;
		let cur: string = atBottom ? (tocItems[tocItems.length - 1]?.id ?? tocItems[0]!.id) : tocItems[0]!.id;
		if (!atBottom) for (const item of tocItems) { const el = document.getElementById(item.id); if (el && el.getBoundingClientRect().top <= top) cur = item.id; }
		setActiveToc((prev) => (prev === cur ? prev : cur));
	}, [tocItems]);
	return { activeToc: resolvedActiveToc, setActiveToc, tocRef, bottomRef, tocClickLockRef, hasIO, handleScroll, tocItems };
}

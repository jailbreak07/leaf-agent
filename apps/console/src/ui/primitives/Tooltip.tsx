import { useLatest } from "../use-latest.ts";
import { focusableItems, hasOpenNativeDialog, isEditableTarget, listenWindow, nextFocusIndex, trapTabFocus } from "@/core/state/utils.ts";
import { useCallback, useId, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

// Reserve the single slot on entry, so a delayed hover cannot outlive its trigger.
let activeGroupUntil = 0, active: { id: string; hover: boolean; close: () => void } | undefined, dismissingOnDown = false, dismissalTimer: number | undefined;
const releaseDismissal = () => {
	dismissingOnDown = false;
	if (dismissalTimer !== undefined) { clearTimeout(dismissalTimer); dismissalTimer = undefined; }
	for (const type of ["pointerup", "mouseup", "click", "pointercancel"] as const) window.removeEventListener(type, releaseDismissal, true);
};
const armDismissal = () => {
	releaseDismissal();
	dismissingOnDown = true;
	for (const type of ["pointerup", "mouseup", "click", "pointercancel"] as const) window.addEventListener(type, releaseDismissal, { capture: true, once: true });
	dismissalTimer = window.setTimeout(releaseDismissal, 1_000);
};
export function dismissRailTooltip() { active?.close(); active = undefined; }

export function isAnchorHidden(anchor: HTMLElement, rect = anchor.getBoundingClientRect()): boolean {
	if (!anchor.isConnected) return true;
	for (let cur: HTMLElement | null = anchor; cur; cur = cur.parentElement) {
		if (cur.hidden || cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("inert")) return true;
		if (typeof getComputedStyle === "function") {
			const cs = getComputedStyle(cur);
			if (cs.display === "none" || cs.visibility === "hidden") return true;
		}
	}
	const doc = anchor.ownerDocument.documentElement.getBoundingClientRect();
	const hasLayout = doc.width > 0 || doc.height > 0 || rect.top !== 0 || rect.left !== 0 || Object.hasOwn(anchor, "getBoundingClientRect") || "mock" in anchor.getBoundingClientRect;
	return hasLayout && rect.width === 0 && rect.height === 0;
}

/** Portal tooltip for the inbox rail (Astra §3.4): 100ms delay, instant sibling switch, 8px right, 90ms opacity. */
export function RailTooltip({ content, enabled = true, sideOffset = 8, delay = 100, children }: {
	content: ReactNode; enabled?: boolean; sideOffset?: number; delay?: number;
	children: (bind: {
		onPointerEnter: (e: PointerEvent<HTMLElement>) => void; onPointerMove: (e: PointerEvent<HTMLElement>) => void; onPointerLeave: () => void;
		onFocus: (e: FocusEvent<HTMLElement>) => void; onBlur: () => void;
		"aria-describedby"?: string;
	}) => ReactNode;
}) {
	const tooltipId = useId(), [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const hide = useCallback(() => { if (active?.id === tooltipId) dismissRailTooltip(); }, [tooltipId]);
	useLayoutEffect(() => hide, [hide, enabled]);
	const show = (button: HTMLElement, hover = false) => {
		if (!enabled) return;
		dismissRailTooltip();
		const controller = new AbortController(), capture = { capture: true, signal: controller.signal };
		// Focus may scroll the rail after focusin. PortalPopover follows that scroll.
		window.addEventListener("scroll", () => {
			if (hover || !button.matches(":focus-visible")) hide();
		}, capture);
		for (const type of ["wheel", "pointerdown", "pointercancel", "click", "visibilitychange"]) window.addEventListener(type, hide, capture);
		window.addEventListener("blur", hide, { signal: controller.signal });
		window.addEventListener("keydown", e => { if (e.key === "Escape") hide(); }, capture);
		window.addEventListener("pointermove", e => { if (!e.composedPath().includes(button)) hide(); }, capture);
		let timer: number | undefined;
		const reveal = () => { timer = undefined; setAnchor(button); };
		const close = () => {
			controller.abort();
			if (timer !== undefined) clearTimeout(timer); else activeGroupUntil = Date.now() + 400;
			setAnchor(null);
		};
		active = { id: tooltipId, hover, close };
		if (hover && Date.now() > activeGroupUntil) timer = window.setTimeout(reveal, delay);
		else reveal();
	};
	// Scrolling a new row under a stationary pointer also fires pointerenter.
	// Wait for real movement before replacing the keyboard tooltip.
	const pendingHover = useRef(false);
	const onPointerEnter = (e: PointerEvent<HTMLElement>) => {
		if (e.buttons || e.pointerType === "touch") return;
		pendingHover.current = active?.hover === false;
		if (!pendingHover.current) show(e.currentTarget, true);
	};
	const onPointerMove = (e: PointerEvent<HTMLElement>) => {
		if (pendingHover.current && !active) onPointerEnter(e);
	};
	const onPointerLeave = () => { pendingHover.current = false; if (active?.hover) hide(); };
	const onFocus = (e: FocusEvent<HTMLElement>) => { if (e.currentTarget.matches(":focus-visible")) show(e.currentTarget); };
	return <>
		{children({ onPointerEnter, onPointerMove, onPointerLeave, onFocus, onBlur: hide, "aria-describedby": anchor && enabled ? tooltipId : undefined })}
		{anchor && enabled && <PortalPopover open anchorRef={{ current: anchor }} role="tooltip" dataAttrs={{ id: tooltipId, "data-rail-tooltip": "" }} placement="right" minLeft={62} offset={sideOffset} estWidth={280} onClose={hide}
			className="pointer-events-none z-50 w-max max-w-[min(280px,calc(100vw-70px))] [overflow-wrap:anywhere] rounded-[7px] bg-inverse px-[9px] py-[6px] text-[12px] leading-[18px] text-inverse-ink shadow-menu transition-opacity duration-[90ms]">{content}</PortalPopover>}
	</>;
}

/** Capture dismissal before the enclosing dialog or workbench handles the same key. */
export function useMenuFocus(open: boolean | object | null, anchorRef: RefObject<HTMLElement | null>, onClose: () => void, closeOnClick = false, keyboardRestoreOnly = false, passive = false, dialogFocus = false) {
	const panelRef = useRef<HTMLDivElement>(null), close = useLatest(onClose);
	useLayoutEffect(() => {
		const panel = panelRef.current, anchor = anchorRef.current;
		if (!open || !panel) return;
		let restore = !passive && !keyboardRestoreOnly, skipClick = passive;
		// A status popover can mount from a React click handler while that native
		// click is still bubbling. Ignore that one event instead of dismissing the
		// freshly mounted panel as an outside click.
		if (passive) queueMicrotask(() => { if (!dismissingOnDown) skipClick = false; });
		const blocked = () => hasOpenNativeDialog(anchor ?? panel);
		if (!passive) {
			const items = focusableItems(panel);
			const checked = panel.matches('[role="radiogroup"], [role="listbox"]') ? items.find(el => el.matches('[aria-checked="true"], [aria-selected="true"]')) : null;
			if (!blocked()) (checked ?? items[0])?.focus();
		}
		const off = listenWindow("keydown", e => {
			skipClick = false;
			if (e.defaultPrevented || e.isComposing || !panel.isConnected || blocked()) return;
			if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); restore = !passive || panel.contains(document.activeElement); close.current(); return; }
			if (!passive && e.key === "Tab") {
				if (dialogFocus) { trapTabFocus(panel, e); return; }
				e.preventDefault(); e.stopPropagation(); restore = panel.contains(document.activeElement); close.current(); return;
			}
			if (passive || !panel.contains(document.activeElement) || isEditableTarget(e.target) || !/^(Arrow|Home|End)/.test(e.key)) return;
			const options = focusableItems(panel);
			options[nextFocusIndex(e, options.indexOf(document.activeElement as HTMLElement), options.length, "both")]?.focus();
		}, true);
		const outside = (e: Event) => {
			if (e.type === "mousedown") skipClick = false;
			else if (e.type === "click" && skipClick) { skipClick = false; return; }
			if (passive && blocked()) return;
			const path = typeof e.composedPath === "function" ? e.composedPath() : [];
			const hit = path.length ? path.includes(panel) || Boolean(anchor && path.includes(anchor)) : !(e.target instanceof Node) || panel.contains(e.target) || Boolean(anchor?.contains(e.target));
			if (hit) return;
			restore = false;
			if (passive && e.type === "mousedown") { armDismissal(); close.current(); }
			else close.current();
		};
		document.addEventListener("mousedown", outside);
		if (!passive) document.addEventListener("focusin", outside);
		if (closeOnClick) document.addEventListener("click", outside, !passive);
		return () => {
			off(); document.removeEventListener("mousedown", outside); document.removeEventListener("focusin", outside); document.removeEventListener("click", outside, !passive);
			if (restore && anchor && !blocked() && (document.activeElement === document.body || panel.contains(document.activeElement))) anchor.focus();
		};
	}, [open, anchorRef, closeOnClick, keyboardRestoreOnly, passive]);
	return panelRef;
}

/** Viewport-clamped fixed Portal popover anchored to a trigger element (escapes overflow-hidden rails). */
export function PortalPopover({
	open, anchorRef, keyboardRestoreOnly, placement, estWidth, estHeight = 180, offset = 8, minLeft = 8, positionFrom, onClose, role = "dialog", ariaLabel, dataAttrs, className = "", children,
}: {
	open: boolean; anchorRef: RefObject<HTMLElement | null>; placement: "right" | "right-start" | "right-end" | "top-start" | "bottom-start" | "bottom-end"; estWidth: number; estHeight?: number; offset?: number; minLeft?: number;
	positionFrom?: (anchor: HTMLElement) => HTMLElement | null;
	keyboardRestoreOnly?: boolean; onClose: () => void; role?: "dialog" | "menu" | "listbox" | "status" | "tooltip"; ariaLabel?: string; dataAttrs?: Record<string, string>; className?: string; children: ReactNode;
}) {
	const [visible, setVisible] = useState(true), activeOpen = open && visible;
	const panelRef = useMenuFocus(activeOpen && role !== "tooltip", anchorRef, onClose, role === "status" || role === "listbox", keyboardRestoreOnly, role === "status", role === "dialog");
	useLayoutEffect(() => {
		const anchor = anchorRef.current;
		if (!open || !anchor) return;
		const updatePos = () => {
			const rect = (positionFrom?.(anchor) ?? anchor).getBoundingClientRect();
			if (isAnchorHidden(anchor, rect) || (role === "status" && document.querySelector("[data-collaboration-drawer]"))) { setVisible(false); return; }
			const panel = panelRef.current;
			if (!panel) { setVisible(true); return; }
			setVisible(true);
			const size = panel.getBoundingClientRect();
			const w = panel.offsetWidth || size.width || estWidth, h = panel.offsetHeight || size.height || estHeight, pad = 8;
			const clamp = (v: number, max: number) => Math.max(pad, Math.min(max - pad, Math.round(v)));
			const flip = rect.right + offset + w > window.innerWidth - pad;
			const right = placement.startsWith("right") && (!flip || rect.left >= w + offset + pad);
			const start = placement === "top-start" || placement === "right-start" || placement === "bottom-start";
			const above = (placement === "top-start" || (!right && rect.bottom + offset + h > window.innerHeight - pad)) && rect.top >= h + offset + pad;
			const side = flip ? rect.left - w - offset : rect.right + offset;
			const left = clamp(Math.max(minLeft, right ? side : start ? rect.left : rect.right - w), window.innerWidth - w);
			const top = right ? (placement === "right" ? rect.top + (rect.height - h) / 2 : placement === "right-start" ? rect.top : rect.bottom - h) : above ? rect.top - h - offset : rect.bottom + offset;
			const originX = right ? (flip ? "right" : "left") : start ? "left" : "right";
			const originY = right ? (placement === "right" ? "center" : placement === "right-start" ? "top" : "bottom") : above ? "bottom" : "top";
			panel.style.transformOrigin = `${originX} ${originY}`;
			panel.style.left = `${left}px`;
			panel.style.top = `${clamp(top, window.innerHeight - h)}px`;
			if (role === "status") {
				panel.toggleAttribute("data-above", above);
				panel.style.setProperty("--tip-x", Math.max(15, Math.min(w - 15, rect.left + rect.width / 2 - left)) + "px");
			}
		};
		updatePos();
		const resize = listenWindow("resize", updatePos), scroll = listenWindow("scroll", updatePos, true);
		const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePos) : null;
		observer?.observe(anchor); if (panelRef.current) observer?.observe(panelRef.current);
		// A top-level banner can move the whole workbench without changing the
		// anchor's own size. Observe its layout container so fixed popovers follow
		// that vertical shift instead of remaining at their old coordinates.
		const offsetParent = anchor.offsetParent instanceof Element ? anchor.offsetParent : document.documentElement;
		observer?.observe(offsetParent);
		const workbench = anchor.closest<HTMLElement>(".workbench-grid");
		if (workbench && workbench !== offsetParent) observer?.observe(workbench);
		const mutations = typeof MutationObserver !== "undefined" ? new MutationObserver(updatePos) : null;
		mutations?.observe(offsetParent, { childList: true, subtree: true });
		return () => { resize(); scroll(); observer?.disconnect(); mutations?.disconnect(); };
	}, [open, visible, anchorRef, placement, estWidth, estHeight, offset, role, minLeft, positionFrom]);

	return activeOpen && typeof document !== "undefined" ? createPortal(
		<div ref={panelRef} data-portal-popover="" role={role} aria-label={ariaLabel} style={{ position: "fixed" }} className={className} {...dataAttrs}>{children}</div>, document.body,
	) : null;
}

export function ConfirmPopover({ anchorRef, message, label = "确认删除", onConfirm, onClose }: {
	anchorRef: RefObject<HTMLElement | null>; message: string; label?: string; onConfirm: () => void; onClose: () => void;
}) {
	return <PortalPopover open anchorRef={anchorRef} placement="bottom-end" estWidth={272} estHeight={108}
		ariaLabel={message} onClose={onClose} dataAttrs={{ "data-confirm-popover": "" }}
		className="z-[80] w-[272px] max-w-[calc(100vw-16px)] rounded-lg border border-rule bg-sheet p-3 text-meta text-ink shadow-menu">
		<p className="break-words">{message}</p>
		<div className="mt-2 flex justify-end gap-2">
			<button type="button" className="h-8 rounded-md px-3 text-muted hover:bg-hover" onClick={onClose}>取消</button>
			<button type="button" className="h-8 rounded-md bg-danger px-3 font-medium text-sheet hover:opacity-90"
				onClick={() => { onClose(); onConfirm(); }}>{label}</button>
		</div>
	</PortalPopover>;
}

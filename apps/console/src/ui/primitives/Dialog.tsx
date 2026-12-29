import { useCallback, useEffect, useId, useLayoutEffect, useRef, type ComponentPropsWithoutRef, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";
import { useLatest } from "../use-latest.ts";
import { captureOpener } from "@/core/state/opener-focus.ts";
import { focusableItems, isImeComposing, trapTabFocus } from "@/core/state/utils.ts";
import { createImeGuard } from "@/core/state/ime-composition.ts";

type FocusDocument = Document & { __leafLastFocused?: HTMLElement };
let focusDocument: Document | null = null, lastFocused: HTMLElement | null = null;
const rememberFocus = (target: EventTarget | null) => {
	if (target instanceof HTMLElement && target !== document.body && target !== document.documentElement) lastFocused = target;
};
const trackFocus = () => {
	if (typeof document === "undefined" || focusDocument === document) return;
	focusDocument = document; lastFocused = null;
	document.addEventListener("focusin", (event) => rememberFocus(event.target), true);
	document.addEventListener("focusout", (event) => rememberFocus(event.target), true);
};
export function useBackdropDismiss<E extends HTMLElement = HTMLElement>(onClose: () => void, enabled = true) {
	const downRef = useRef(false);
	useEffect(() => { if (!enabled) downRef.current = false; }, [enabled]);
	const onDown = (e: PointerEvent<E> | MouseEvent<E>) => { downRef.current = enabled && e.button === 0 && e.target === e.currentTarget; };
	const onUp = (e: PointerEvent<E> | MouseEvent<E>) => { if (e.target !== e.currentTarget) downRef.current = false; };
	return {
		onPointerDown: onDown, onMouseDown: onDown, onPointerUp: onUp, onMouseUp: onUp,
		onPointerCancel: () => { downRef.current = false; },
		onClick: (e: MouseEvent<E>) => { const armed = downRef.current; downRef.current = false; if (enabled && armed && e.target === e.currentTarget) onClose(); },
	};
}

export function useRestoreFocus(open: boolean, containerRef: RefObject<HTMLElement | null>, skipRestoreFocusRef?: RefObject<boolean>) {
	const prevRef = useRef<HTMLElement | null>(null), openerRef = useRef<Element | null>(null), pendingRestoreRef = useRef(0);
	const restore = useCallback((el = containerRef.current) => {
		const prev = prevRef.current, opener = openerRef.current;
		prevRef.current = openerRef.current = null;
		if (!prev || skipRestoreFocusRef?.current || typeof document === "undefined") return;
		const token = ++pendingRestoreRef.current;
		const focusIfSafe = () => {
			if (pendingRestoreRef.current !== token || !prev.isConnected || prev.closest("[inert]")) return;
			pendingRestoreRef.current = 0;
			const active = document.activeElement;
			if (!active || active === document.body || active === document.documentElement || active === opener || el?.contains(active)) prev.focus({ preventScroll: true });
		};
		// React can run this cleanup before the sibling inert attributes are removed.
		// Let the commit finish before retrying the trigger focus in that case.
		if (prev.closest("[inert]") || (el?.matches("dialog[open]") && prev !== opener)) queueMicrotask(focusIfSafe);
		else focusIfSafe();
	}, [containerRef, skipRestoreFocusRef]);
	useLayoutEffect(() => {
		if (!open) return;
		pendingRestoreRef.current += 1;
		trackFocus();
		const el = containerRef.current, active = typeof document !== "undefined" ? document.activeElement : null;
		const saved = (document as FocusDocument).__leafLastFocused; (document as FocusDocument).__leafLastFocused = undefined;
		const focused = active instanceof HTMLElement && active !== document.body && active !== document.documentElement ? active : null;
		const candidate = captureOpener() ?? saved ?? focused ?? lastFocused;
		openerRef.current = active;
		if (candidate && candidate.isConnected && !el?.contains(candidate)) prevRef.current = candidate;
		return () => restore(el);
	}, [open, containerRef, restore]);
	return restore;
}

interface DialogProps extends Pick<ComponentPropsWithoutRef<"dialog">, "aria-label" | "onKeyDown"> {
	open: boolean; onClose: () => void; title: string; description?: string; closeLabel?: string;
	skipRestoreFocusRef?: RefObject<boolean>; dismissible?: boolean; align?: "center" | "top"; dialogRoleAttr?: string;
	initialFocus?: "content" | "close";
	children: ReactNode; footer?: ReactNode; className?: string; bodyClassName?: string;
}

export function Dialog({
	open, onClose, title, description, skipRestoreFocusRef, dismissible = true, align = "center", dialogRoleAttr, initialFocus = "content", children, footer, className = "", bodyClassName = "", closeLabel = "关闭", ...dialogProps
}: DialogProps) {
	const dialogRef = useRef<HTMLDialogElement>(null), headerRef = useRef<HTMLElement>(null), closeButtonRef = useRef<HTMLButtonElement>(null), bodyRef = useRef<HTMLDivElement>(null);
	const padding = /(?:^|\s)p[xy]?-/.test(bodyClassName) ? "" : "px-5 py-4";
	const gutter = /(?:^|\s)p-0(?:\s|$)/.test(bodyClassName) ? "" : "scroll-stable";
	const titleId = useId(), descId = useId(), restoreFocus = useRestoreFocus(open, dialogRef, skipRestoreFocusRef), backdropProps = useBackdropDismiss<HTMLDialogElement>(onClose, open && dismissible);
	const closeDialog = (el: HTMLDialogElement) => { if (el.open) { if (typeof el.close === "function") el.close(); else el.removeAttribute("open"); } };
	useLayoutEffect(() => {
		const el = dialogRef.current;
		if (!el || !open) return;
		const opener = document.activeElement;
		if (!el.open) {
			const contentItems = focusableItems(el).filter(item => !headerRef.current?.contains(item));
			const preferred = initialFocus === "close"
				? closeButtonRef.current ?? undefined
				: contentItems.find(item => item.hasAttribute("data-autofocus"))
					?? contentItems.find(item => item.matches("input:not([type=hidden]), textarea, select"));
			const initial = preferred ?? bodyRef.current ?? el;
			// Let the native focusing steps skip the header close button unless explicitly requested.
			const hadAutofocus = initial.hasAttribute("autofocus");
			if (!hadAutofocus) initial.setAttribute("autofocus", "");
			try {
				if (typeof el.showModal === "function") el.showModal(); else el.setAttribute("open", "");
			} finally { if (!hadAutofocus) initial.removeAttribute("autofocus"); }
			if (document.activeElement !== initial) initial.focus({ preventScroll: true });
		}
		return () => {
			closeDialog(el);
			// Native close() may independently refocus the opener.
			if (skipRestoreFocusRef?.current && opener instanceof HTMLElement && document.activeElement === opener) opener.blur();
		};
	}, [open, initialFocus, skipRestoreFocusRef]);

	const close = useLatest({ dismissible, onClose });
	useLayoutEffect(() => {
		const el = dialogRef.current;
		if (!el || !open) return;
		const { props: { onCompositionStart, onCompositionEnd, onBlur }, guard, active } = createImeGuard();
		// Native cancel carries no composition flags and may follow compositionend.
		const onCancel = (ev: Event) => {
			ev.preventDefault();
			if (close.current.dismissible && !active() && !isImeComposing(ev as KeyboardEvent)) close.current.onClose();
		};
		const onTab = (event: KeyboardEvent) => {
			if (event.key === "Tab" && document.activeElement === bodyRef.current) {
				const contentItems = focusableItems(el).filter(item => !headerRef.current?.contains(item));
				if (contentItems.length === 0) {
					event.preventDefault();
					focusableItems(el)[0]?.focus();
					return;
				}
			}
			trapTabFocus(el, event);
		};
		const onCloseEv = () => { if (!el.open) restoreFocus(el); };
		document.addEventListener("keydown", onTab, true);
		el.addEventListener("compositionstart", onCompositionStart, true);
		el.addEventListener("compositionend", onCompositionEnd, true);
		el.addEventListener("keydown", guard, true);
		el.addEventListener("blur", onBlur, true);
		el.addEventListener("cancel", onCancel);
		el.addEventListener("close", onCloseEv);
		return () => {
			document.removeEventListener("keydown", onTab, true);
			el.removeEventListener("compositionstart", onCompositionStart, true);
			el.removeEventListener("compositionend", onCompositionEnd, true);
			el.removeEventListener("keydown", guard, true);
			el.removeEventListener("blur", onBlur, true);
			el.removeEventListener("cancel", onCancel);
			el.removeEventListener("close", onCloseEv);
		};
	}, [open, close, restoreFocus]);

	return <dialog {...dialogProps} ref={dialogRef} tabIndex={-1} data-dialog-kind={dialogRoleAttr} aria-labelledby={dialogProps["aria-label"] ? undefined : titleId} aria-describedby={description ? descId : undefined}
		{...backdropProps}
		className={["leaf-dialog", align === "top" ? "leaf-dialog-top" : "", className].filter(Boolean).join(" ")}>
		<div className="flex max-h-[calc(100dvh-32px)] flex-col bg-sheet text-ink">
			<header ref={headerRef} data-touch-compact="" className="flex items-start justify-between gap-3 border-b border-rule px-5 py-4">
				<div className="min-w-0">
					<h2 id={titleId} className="text-title font-semibold text-ink">{title}</h2>
					{description && <p id={descId} className="mt-1 text-meta text-muted">{description}</p>}
				</div>
				{dismissible && <button ref={closeButtonRef} type="button" onClick={onClose} aria-label={closeLabel} className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink max-md:size-9">
					<X className="h-4 w-4" />
				</button>}
			</header>
			<div ref={bodyRef} tabIndex={-1} className={`min-h-0 flex-1 overflow-y-auto overscroll-contain focus:outline-none ${padding} ${gutter} ${bodyClassName}`}>{children}</div>
			{footer && <footer className="flex items-center justify-end gap-2 border-t border-rule bg-well/60 px-5 py-3">{footer}</footer>}
		</div>
	</dialog>;
}

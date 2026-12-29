const interactive = 'button,a[href],summary,input,textarea,select,iframe,[contenteditable],[role="button"],[tabindex]:not([tabindex="-1"])';
let pointerOpener: HTMLElement | null = null, expiry: number | undefined;

// On macOS WebKit a button click can focus its nearest tabindex="-1" ancestor.
// Track pointer openers once at module load before any lazy dialog or drawer mounts.
if (typeof document !== "undefined") {
	const clear = () => { window.clearTimeout(expiry); pointerOpener = null; };
	const remember = (event: PointerEvent) => {
		clear();
		if (event.button !== 0 || !(event.target instanceof Element)) return;
		const target = event.target.closest(interactive);
		if (!(target instanceof HTMLElement)) return;
		pointerOpener = target;
		expiry = window.setTimeout(clear, 1000);
	};
	document.addEventListener("pointerdown", remember, true);
	document.addEventListener("pointercancel", clear, true);
	document.addEventListener("keydown", clear, true);
}

export function hasLayoutFocus(el: Element | null) {
	return !el || el === document.body || el === document.documentElement ||
		el.matches("[data-workbench-shell],[data-pane],[data-chat-page-shell]") ||
		(el instanceof HTMLElement && el.tabIndex === -1 && !el.matches(interactive) && !el.matches('dialog,[role="dialog"]'));
}

export function captureOpener() {
	if (typeof document === "undefined") return null;
	const active = document.activeElement, pointer = pointerOpener;
	window.clearTimeout(expiry);
	pointerOpener = null;
	if (!hasLayoutFocus(active)) return active instanceof HTMLElement ? active : null;
	return pointer?.isConnected && !pointer.closest(":disabled,[inert]") ? pointer : null;
}

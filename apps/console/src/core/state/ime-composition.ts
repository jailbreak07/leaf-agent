import { isImeComposing } from "./utils.ts";
type ImeKey = Pick<KeyboardEvent, "key" | "keyCode" | "preventDefault" | "stopPropagation"> & Parameters<typeof isImeComposing>[0];

// WebKit may deliver the confirming/cancelling key after compositionend.
export function createImeGuard() {
	let composing = false, until = 0, pending = false;
	const active = () => composing || Date.now() < until;
	const reset = () => { composing = pending = false; until = 0; };
	const props = {
		onCompositionStart: () => composing = true,
		onCompositionEnd: () => (composing = false, pending = true, until = Date.now() + 120),
		onBlur: reset,
	};
	function guard(e: ImeKey) {
		const native = isImeComposing(e), key = e.key, trailing = pending && active();
		pending = false;
		if (native && key === "Escape") until = Date.now() + 120;
		if (key !== "Escape" && key !== "Enter") return composing || native;
		if (!composing && !native && !trailing) return;
		if (key === "Escape" || (!composing && !native)) e.preventDefault();
		e.stopPropagation();
		return true;
	}
	return { props, guard, active };
}

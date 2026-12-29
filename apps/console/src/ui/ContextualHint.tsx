import { readLocal, saveLocal, readUi, subscribeUi, writeUi } from "@/core/state/ui-prefs.ts";
import { createListeners } from "@/core/state/utils.ts";
import { getHintScopeKey, subscribeHintScope } from "@/core/state/hint-scope.ts";
import { isAnchorHidden, PortalPopover } from "./primitives/Tooltip.tsx";
import { X } from "lucide-react";
import { createContext, useContext, useId, useLayoutEffect, useSyncExternalStore, type ReactNode, type RefObject } from "react";

// Only mounted, visible panes compete. A real warning temporarily preempts all hints.
const order = ["blocked", "failure", "draft", "tour", "html", "board", "pending", "workers", "kanban", "workspace", "discovery"] as const;
type Kind = typeof order[number];
export const HintScope = createContext(true);
const candidates = new Map<string, Kind>(), changes = createListeners();
let hintScopeKey = getHintScopeKey();
const key = (name: string) => `leaf.hint.${hintScopeKey ? `${hintScopeKey}.` : ""}${name}.v1`;
const seen = (name: string) => readLocal(key(name)) === "1", save = (name: string, value: boolean) => saveLocal(key(name), value ? "1" : "");
subscribeUi(refresh);
export const discoveryDone = () => seen("scanned");
subscribeHintScope((next) => { hintScopeKey = next; refresh(); });
export function markHintDone(kind: Kind | "scanned" | "artifactDraft") {
	if (seen(kind)) return false;
	save(kind, true); refresh(); return true;
}
export function setHintsEnabled(value: boolean | "reset") {
	if (value === "reset") for (const name of [...order, "artifactDraft", "scanned"]) save(name, false);
	writeUi("hints", !!value);
}
if (typeof window !== "undefined") window.addEventListener("storage", e => { if (!e.key || e.key.startsWith("leaf.hint.")) refresh(); });
let current: string | undefined;
function refresh() {
	current = undefined;
	const entries = [...candidates];
	if (readUi("hints")) for (const kind of order) {
		const match = entries.find(([, k]) => k === kind);
		if (!match || seen(kind) || (kind === "discovery" && discoveryDone()) || (kind === "html" && seen("artifactDraft"))) continue;
		current = match[0]; break;
	}
	changes.emit();
}

export function useHintVisible(kind: Kind) {
	const id = useId(), visible = useContext(HintScope);
	useLayoutEffect(() => {
		if (!visible) return;
		candidates.set(id, kind); refresh();
		return () => { candidates.delete(id); refresh(); };
	}, [id, kind, visible]);
	return useSyncExternalStore(changes.subscribe, () => current === id, () => false);
}

type HintPlacement = "right" | "right-start" | "right-end" | "top-start" | "bottom-start" | "bottom-end";
export function ContextualHint({
	kind, anchorRef, title, children, actions, placement, minLeft, className = "",
}: {
	kind: Kind; anchorRef?: RefObject<HTMLElement | null>; title?: string; children?: ReactNode;
	actions?: ReactNode; placement?: HintPlacement; minLeft?: number; className?: string;
}) {
	const selected = useHintVisible(kind);
	useLayoutEffect(() => {
		const target = anchorRef?.current;
		if (!selected || !target || isAnchorHidden(target)) return;
		target.dataset.spotlight = kind;
		return () => { delete target.dataset.spotlight; };
	}, [selected, anchorRef, kind]);
	if (!selected || kind === "blocked") return null;
	const dismiss = () => markHintDone(kind);
	const close = <button type="button" aria-label="关闭提示" onClick={(event) => { event.stopPropagation(); dismiss(); }} className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink"><X className="size-3.5" aria-hidden="true" /></button>;
	if (anchorRef && title) return <PortalPopover open role="status" anchorRef={anchorRef} ariaLabel={title} placement={placement ?? (kind === "kanban" ? "top-start" : "bottom-end")} estWidth={320} offset={10} minLeft={minLeft ?? (kind === "workspace" ? 64 : undefined)}
		onClose={dismiss} dataAttrs={{ "data-contextual-hint": kind }} className="spotlight z-30 w-80 max-w-[calc(100vw-16px)] rounded-lg border border-accent bg-sheet px-3 py-2 text-[13px] leading-relaxed text-ink-2 shadow-menu">
		<div className="flex items-start justify-between gap-1 font-medium text-ink">{title}{close}</div>{children}{actions}
	</PortalPopover>;
	return <div data-contextual-hint={kind} role="status" className={`flex min-w-0 shrink-0 items-center gap-1.5 rounded-lg bg-well px-2.5 py-1.5 text-caption text-ink-2 ${className}`}>
		<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1"><span className="flex-[1_1_8rem]">{children}</span>{actions}</div>
		{close}
	</div>;
}

import { remainingUndoMs, type PendingUndoEntry } from "@/core/state/receipt-undo.ts";
import { RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";

export type UndoCountdownEntry = Pick<PendingUndoEntry, "id" | "label" | "createdAt" | "commitAt">;

export function UndoCountdownBar({ entry, onUndo, className = "" }: { entry: UndoCountdownEntry; onUndo: (id: string) => void; className?: string }) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const current = Date.now();
		setNow(current);
		if (current >= entry.commitAt) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const tick = () => {
			const nextNow = Date.now();
			setNow(nextNow);
			if (nextNow < entry.commitAt) timer = setTimeout(tick, Math.min(100, Math.max(16, entry.commitAt - nextNow)));
		};
		timer = setTimeout(tick, Math.min(100, Math.max(16, entry.commitAt - current)));
		return () => { if (timer !== null) clearTimeout(timer); };
	}, [entry.id, entry.commitAt]);

	const leftMs = remainingUndoMs(entry as PendingUndoEntry, now);
	const secondsLeft = leftMs > 0 ? Math.max(1, Math.ceil(leftMs / 1000)) : 0;
	const progressPct = Math.max(0, Math.min(100, (leftMs / Math.max(1, entry.commitAt - entry.createdAt)) * 100));

	return <div role="status" aria-live="polite" data-undo-banner={entry.id}
		className={["animate-rise relative overflow-hidden rounded-lg border border-rule bg-well/75 text-caption text-ink-2", className].filter(Boolean).join(" ")}>
		<div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
			<div className="flex min-w-0 items-center gap-2">
				<span aria-hidden="true" className="size-1.5 shrink-0 rounded-pill bg-muted/70" />
				<span className="truncate font-medium text-ink-2">{entry.label}</span>
				<span data-undo-countdown="" className="shrink-0 text-[11px] text-muted num-tabular">{secondsLeft}s</span>
			</div>
			<button type="button" onClick={() => onUndo(entry.id)} data-undo-action="" data-undo-button={entry.id}
				className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-card-edge bg-sheet px-2 py-0.5 text-caption font-medium text-ink transition-colors hover:border-edge hover:bg-hover">
				<RotateCcw className="size-3" aria-hidden="true" />
				<span>撤回</span>
			</button>
		</div>
		<div aria-hidden="true" data-undo-progress="" className="h-[2px] w-full bg-rule/50"><div className="h-full bg-muted/45 transition-[width] duration-100 ease-linear" style={{ width: `${progressPct}%` }} /></div>
	</div>;
}

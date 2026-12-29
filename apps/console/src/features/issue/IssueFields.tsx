import { createImeGuard } from "@/core/state/ime-composition.ts";
import { Check, ChevronDown, CirclePause, CirclePlay, Pencil } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { WireIssueSummary } from "@/core/protocol/types.ts";
import { isIssueDeferred, normalizePriority } from "@/core/state/issue-classify.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { updateIssueFields } from "@/data/issue-approval.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { PRIORITY_TITLES, PriorityIcon } from "@/ui/primitives/PriorityIcon.tsx";
import { Button, PortalPopover, showToast } from "@/ui/index.ts";

interface FieldProps {
	issue: WireIssueSummary;
	store: SyncStore;
	fetchImpl?: typeof fetch;
}

function useIssueEdit({ issue, store, fetchImpl }: FieldProps) {
	const [saving, setSaving] = useState(false);
	async function save(patch: Parameters<typeof updateIssueFields>[1]) {
		if (saving) return false;
		setSaving(true);
		try {
			await updateIssueFields(issue, patch, { store, fetchImpl });
			return true;
		} catch (error) {
			showToast({ message: errorMessage(error, "操作失败"), tone: "danger" });
			return false;
		} finally {
			setSaving(false);
		}
	}
	return { saving, save };
}

export function IssueTitle(props: FieldProps) {
	const { title } = props.issue;
	const [draft, setDraft] = useState<string | null>(null);
	const suppressEditRef = useRef(false), [ime] = useState(createImeGuard);
	const { saving, save } = useIssueEdit(props);
	if (draft === null) return (
		<h1 data-issue-title="" className="issue-title text-ink">
			<button type="button" onMouseUp={(event) => {
				const selection = window.getSelection();
				suppressEditRef.current = Boolean(selection && selection.toString().trim().length > 0 && (event.currentTarget.contains(selection.anchorNode) || event.currentTarget.contains(selection.focusNode)));
			}} onClick={(event) => {
				const selection = window.getSelection();
				if (suppressEditRef.current || (selection && selection.toString().trim().length > 0 && (event.currentTarget.contains(selection.anchorNode) || event.currentTarget.contains(selection.focusNode)))) {
					suppressEditRef.current = false;
					return;
				}
				setDraft(title);
			}}
				className="group max-w-full cursor-text text-left [overflow-wrap:anywhere]">
				{title}
				<Pencil aria-hidden="true" className="ml-2 inline size-4 text-faint group-hover:text-accent" />
			</button>
		</h1>
	);
	const submit = async () => {
		const next = draft.trim();
		if (next && (next === title || await save({ title: next }))) setDraft(null);
	};
	return (
		<div className="mb-3 flex flex-wrap justify-end gap-2">
			<input autoFocus {...ime.props} aria-label="标题" data-issue-title-input="" value={draft} disabled={saving}
				onChange={e => setDraft(e.target.value)}
				onKeyDown={e => {
					if (ime.guard(e) || (e.key !== "Enter" && e.key !== "Escape")) return;
					e.preventDefault();
					e.stopPropagation();
					if (e.key === "Escape") setDraft(null);
					else void submit();
				}}
				className="w-full rounded-md border border-input-edge bg-input-surface px-3 py-2 font-medium text-ink" />
			<Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>取消</Button>
			<Button size="sm" variant="primary" loading={saving} disabled={!draft.trim()} onClick={submit}>保存</Button>
		</div>
	);
}

export function IssuePriority(props: FieldProps) {
	const { saving, save } = useIssueEdit(props);
	const value = normalizePriority(props.issue.priority);
	const [open, setOpen] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null), menuId = useId();
	return (
		<span data-issue-priority-control="" className="inline-flex items-center">
			<button ref={trigger} type="button" data-issue-priority="" aria-label={`优先级 P${value}`} aria-haspopup="listbox"
				aria-expanded={open} aria-controls={open ? menuId : undefined} aria-disabled={saving}
				onClick={() => { if (!saving) setOpen(!open); }}
				onKeyDown={(event) => {
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault();
						if (!saving) setOpen(true);
					}
				}}
				className="inline-flex h-7 items-center gap-1 rounded-md px-1 transition-colors hover:bg-hover aria-expanded:bg-hover aria-disabled:opacity-60">
				<PriorityIcon priority={value} showLabel />
				<ChevronDown aria-hidden="true" className={`size-3 text-faint transition-transform ${open ? "rotate-180" : ""}`} />
			</button>
			<PortalPopover open={open} anchorRef={trigger} placement="bottom-end" estWidth={144} offset={4}
				role="listbox" ariaLabel="优先级" dataAttrs={{ id: menuId }} onClose={() => setOpen(false)}
				className="z-50 w-36 rounded-md border border-rule bg-sheet p-1 text-meta shadow-menu">
				{PRIORITY_TITLES.map((_, priority) => (
					<button key={priority} type="button" role="option" aria-selected={value === priority} data-issue-priority-option={priority}
						onClick={() => {
							setOpen(false);
							if (priority !== value) void save({ priority });
						}}
						className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-ink-2 transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:font-semibold focus-visible:outline-none aria-selected:bg-selected aria-selected:font-medium aria-selected:text-ink">
						<PriorityIcon priority={priority} showLabel />
						{value === priority && <Check aria-hidden="true" className="ml-auto size-3.5 shrink-0 self-center text-muted" strokeWidth={1.5} />}
					</button>
				))}
			</PortalPopover>
		</span>
	);
}

export function ParkIssueButton(props: FieldProps & {
	className: string; onDismiss?: () => void; disabled?: boolean;
}) {
	const { saving, save } = useIssueEdit(props);
	const parked = isIssueDeferred(props.issue);
	const Icon = parked ? CirclePlay : CirclePause;
	return (
		<button type="button" data-action-park={parked ? "resume" : "park"} disabled={saving || props.disabled}
			className={props.className} role={props.onDismiss ? "menuitem" : undefined}
			onClick={() => {
				props.onDismiss?.();
				void save({ defer_until: parked ? null : -1 });
			}}>
			<Icon className="size-3.5" aria-hidden="true" />
			{parked ? "恢复推进" : "暂时搁置"}
		</button>
	);
}

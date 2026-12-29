import { ConfirmPopover } from "@/ui/primitives/Tooltip.tsx";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Clock, NotebookPen } from "lucide-react";
import { stripMarkdown } from "@/core/markdown/refs.ts";
import { displayActorName, isRootActorId } from "@/core/state/actor-label.ts";
import { confirmRouteLeave, HOME_LOCATION, originLabelFor, parseAppLocation, registerRouteLeaveGuard } from "@/core/state/app-route.ts";
import { useActorsMap } from "@/data/sync-store.ts";
import { apiFetch } from "@/data/api.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { Badge } from "@/ui/primitives/Badge.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { useLatest } from "@/ui/use-latest.ts";

type Note = { id: string; kind?: string; text: string; scopeLabel?: string; workerVisible?: boolean; orphanedTarget?: boolean; wasPinned?: boolean; unpinnedAt?: number | null };
type NoteDraft = Note & { initial: string; pinned?: boolean };
type Clause = { kind: "agent_idle"; actorId: string } | { kind: "load1" | "load5"; op: string; threshold: number };
type Schedule = { kind: string; raw?: string; everyMs?: number; cron?: string; condition?: { clauses: Clause[]; holdMs: number } };
type Timer = Note & {
	kind: string; at: number; every?: number | null; interval_ms?: number; deliver_at?: number; refId?: string | null; ref_id?: string | null;
	to?: string[]; target_actor_id?: string; command?: string; payload?: string | (Record<string, unknown> & { _schedule?: Schedule; about?: unknown });
};
type Props = { fetchImpl?: typeof fetch; cardCls: string; onDirtyChange?: (dirty: boolean) => void; onOpenIssue?: (issueId: string) => void };
const time = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "medium" });

function parseSectionHash(rawHash: string): { section: "memory" | "timers"; noteId?: string } | null {
	const clean = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
	if (clean === "settings-sec-timers") return { section: "timers" };
	if (clean === "settings-sec-memory") return { section: "memory" };
	if (clean.startsWith("settings-sec-memory:")) {
		let noteId = clean.slice("settings-sec-memory:".length);
		try { noteId = decodeURIComponent(noteId); } catch { /* keep raw */ }
		return { section: "memory", ...(noteId.trim() ? { noteId: noteId.trim() } : {}) };
	}
	return null;
}

function jumpToIssue(issueId: string, onOpenIssue?: (id: string) => void) {
	if (onOpenIssue) { onOpenIssue(issueId); return; }
	const from = `${window.location.pathname}${window.location.search}`;
	const cur = parseAppLocation(window.location.pathname, window.location.search).location;
	const next = { ...HOME_LOCATION, issueId };
	const commit = () => {
		const prevIdx = typeof window.history.state?.leafIndex === "number" ? window.history.state.leafIndex : 0;
		window.history.pushState({ origin: from, originLabel: originLabelFor(from), leafIndex: prevIdx + 1 }, "", `/issue/${encodeURIComponent(issueId)}`);
		window.dispatchEvent(new PopStateEvent("popstate"));
	};
	if (confirmRouteLeave(next, cur, commit)) commit();
}

const noteHeading = (row: Pick<Note, "id" | "text">) => stripMarkdown(row.text.trimStart().split("\n", 1)[0] ?? "") || stripMarkdown(row.text) || row.id;

export const MemoryAndTimers = ({ onDirtyChange, ...props }: Props) => <><Section {...props} onDirtyChange={onDirtyChange} title="记忆（置顶笔记）" /><Section {...props} title="定时任务" timers /></>;

function Section({ title, timers, cardCls, fetchImpl, onDirtyChange, onOpenIssue }: Props & { title: string; timers?: boolean }) {
	const sectionKey = timers ? "timers" : "memory";
	const initHash = typeof window !== "undefined" ? parseSectionHash(window.location.hash) : null;
	const detailsRef = useRef<HTMLDetailsElement>(null);
	const [open, setOpen] = useState(() => initHash?.section === sectionKey);
	const [pendingNoteId, setPendingNoteId] = useState<string | undefined>(() => (!timers ? initHash?.noteId : undefined));
	const [rows, setRows] = useState<(Note | Timer)[]>(), [unpinned, setUnpinned] = useState<Note[]>([]), [showUnpinned, setShowUnpinned] = useState(false);
	const listTop = useRef(0);
	const rememberList = useCallback((el: HTMLUListElement | null) => {
		if (!el) return;
		el.scrollTop = listTop.current;
		return () => { listTop.current = el.scrollTop; };
	}, []);
	const [draft, setDraft] = useState<NoteDraft>();
	const [busy, setBusy] = useState(false), [error, setError] = useState(""), [reload, setReload] = useState(0);
	const [confirmId, setConfirmId] = useState<string>(), actors = useActorsMap(), Icon = timers ? Clock : NotebookPen;
	const isDirty = Boolean(!timers && draft && draft.kind !== "compact" && (draft.id ? draft.text !== draft.initial : draft.text.trim().length > 0)), isDirtyRef = useLatest(isDirty), onDirtyRef = useLatest(onDirtyChange);
	const draftRef = useLatest(draft), prevHashRef = useRef(typeof window !== "undefined" ? window.location.hash : ""), reenteringGuardRef = useRef(false), approvedNoteIdRef = useRef<string | undefined>(undefined);
	const clearNoteHash = () => {
		if (typeof window === "undefined" || !parseSectionHash(window.location.hash)?.noteId) return;
		window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}#settings-sec-memory`);
		prevHashRef.current = "#settings-sec-memory";
	};
	const removeRef = useRef<HTMLButtonElement>(null), [removeId, setRemoveId] = useState<string>();
	const [discard, setDiscard] = useState<() => void>();
	const confirmNoteSwitch = useCallback((proceed: () => void) => {
		const cur = parseAppLocation(window.location.pathname, window.location.search).location;
		reenteringGuardRef.current = true;
		let allowed = true;
		try { allowed = confirmRouteLeave(null, cur, proceed); }
		finally { reenteringGuardRef.current = false; }
		if (!allowed) return false;
		if (onDirtyRef.current) return true;
		setDiscard(() => proceed);
		return false;
	}, [onDirtyRef]);
	useLayoutEffect(() => { onDirtyRef.current?.(isDirty); }, [isDirty, onDirtyRef]);
	useLayoutEffect(() => () => { onDirtyRef.current?.(false); }, [onDirtyRef]);
	useLayoutEffect(() => {
		if (timers) return;
		return registerRouteLeaveGuard((next, _cur, proceed) => {
			if (reenteringGuardRef.current || !isDirtyRef.current) return null;
			if (next?.tab === "settings") {
				const targetHash = (next as { hash?: string }).hash;
				const hit = targetHash ? parseSectionHash(targetHash) : null;
				if (!hit?.noteId || hit.noteId === draftRef.current?.id) return null;
				const noteId = hit.noteId;
				const approvedProceed = () => { approvedNoteIdRef.current = noteId; try { proceed?.(); } finally { approvedNoteIdRef.current = undefined; } };
				const ok = confirmNoteSwitch(approvedProceed);
				if (ok) { approvedNoteIdRef.current = noteId; queueMicrotask(() => { if (approvedNoteIdRef.current === noteId) approvedNoteIdRef.current = undefined; }); }
				return ok;
			}
			if (onDirtyRef.current) return null;
			setDiscard(() => proceed);
			return false;
		});
	}, [confirmNoteSwitch, draftRef, isDirtyRef, onDirtyRef, timers]);

	useEffect(() => {
		const syncFromHash = () => {
			const rawHash = window.location.hash, hit = parseSectionHash(rawHash);
			if (hit?.section !== sectionKey) { prevHashRef.current = rawHash; return; }
			if (timers) { prevHashRef.current = rawHash; setOpen(true); detailsRef.current?.scrollIntoView?.({ block: "nearest" }); return; }
			if (!hit.noteId) {
				prevHashRef.current = rawHash; setOpen(true); setPendingNoteId(undefined);
				if (!isDirtyRef.current) setDraft(undefined);
				detailsRef.current?.scrollIntoView?.({ block: "nearest" });
				return;
			}
			if (draftRef.current?.id === hit.noteId) {
				prevHashRef.current = rawHash; setOpen(true); setPendingNoteId(undefined);
				detailsRef.current?.scrollIntoView?.({ block: "nearest" });
				return;
			}
			const noteId = hit.noteId;
			const applyNoteTarget = () => {
				approvedNoteIdRef.current = undefined; prevHashRef.current = rawHash;
				if (window.location.hash !== rawHash) window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${rawHash}`);
				setOpen(true); setDraft(undefined); setPendingNoteId(noteId);
				detailsRef.current?.scrollIntoView?.({ block: "nearest" });
			};
			if (isDirtyRef.current && approvedNoteIdRef.current !== noteId) {
				const restoreHash = prevHashRef.current;
				if (!confirmNoteSwitch(applyNoteTarget)) {
					if (window.location.hash !== restoreHash) window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${restoreHash}`);
					return;
				}
			}
			applyNoteTarget();
		};
		if (parseSectionHash(window.location.hash)?.section === sectionKey) detailsRef.current?.scrollIntoView?.({ block: "nearest" });
		window.addEventListener("hashchange", syncFromHash);
		window.addEventListener("popstate", syncFromHash);
		return () => { window.removeEventListener("hashchange", syncFromHash); window.removeEventListener("popstate", syncFromHash); };
	}, [confirmNoteSwitch, draftRef, isDirtyRef, sectionKey, timers]);

	useEffect(() => {
		if (!open || draft) return;
		const controller = new AbortController(), options = { fetchImpl, signal: controller.signal };
		setConfirmId(undefined); setError("");
		if (timers) {
			apiFetch<{ timers: Timer[] }>("/api/timers", options)
				.then(data => { if (!controller.signal.aborted) setRows([...data.timers].sort((a, b) => a.at - b.at)); })
				.catch(err => { if (!controller.signal.aborted) setError(errorMessage(err, "操作失败，请重试")); });
		} else {
			apiFetch<{ notes: Note[]; unpinned?: Note[] }>("/api/notes?systemPin=true&detail=true", options)
				.then(data => {
					if (controller.signal.aborted) return;
					setRows(data.notes ?? []);
					setUnpinned(Array.isArray(data.unpinned) ? data.unpinned : []);
				})
				.catch(err => { if (!controller.signal.aborted) setError(errorMessage(err, "操作失败，请重试")); });
		}
		return () => controller.abort();
	}, [fetchImpl, open, timers, reload, draft]);

	useEffect(() => {
		if (timers || !open || !rows || !pendingNoteId) return;
		const target = pendingNoteId;
		const pinnedHit = (rows as Note[]).find(n => n.id === target);
		if (pinnedHit) { setPendingNoteId(undefined); setDraft({ ...pinnedHit, initial: pinnedHit.text, pinned: true }); return; }
		const unpinnedHit = unpinned.find(n => n.id === target);
		if (unpinnedHit) { setPendingNoteId(undefined); setShowUnpinned(true); setDraft({ ...unpinnedHit, initial: unpinnedHit.text, pinned: false }); return; }
		const controller = new AbortController();
		apiFetch<{ note?: Note & { systemPin?: boolean } }>(`/api/notes/${encodeURIComponent(target)}`, { fetchImpl, signal: controller.signal })
			.then(res => {
				if (controller.signal.aborted) return;
				setPendingNoteId(undefined);
				if (res?.note) setDraft({ ...res.note, initial: res.note.text, pinned: Boolean(res.note.systemPin) });
				else setError(`找不到笔记 ${target}`);
			})
			.catch(err => {
				if (!controller.signal.aborted) { setPendingNoteId(undefined); setError(errorMessage(err, "操作失败，请重试")); }
			});
		return () => controller.abort();
	}, [timers, open, rows, unpinned, pendingNoteId, fetchImpl]);

	async function write(path: string, method: "POST" | "PUT" | "DELETE", text?: string, { repin, timerId }: { repin?: Note; timerId?: string } = {}) {
		setBusy(true); setError("");
		try {
			const body = repin ? { ...(text !== undefined ? { text } : {}), systemPin: true } : text === undefined ? undefined : { text };
			const result = await apiFetch<{ id?: string }>(path, { method, fetchImpl, body });
			const id = timerId ?? result?.id ?? repin?.id ?? draft?.id;
			if (id) {
				if (timerId || method === "DELETE") {
					const removed = rows?.find(row => row.id === id);
					if (removed && !timerId) setUnpinned(prev => [removed, ...prev.filter(row => row.id !== id)]);
					setRows(prev => prev?.filter(row => row.id !== id));
				} else if (text !== undefined) {
					if (repin) setUnpinned(prev => prev.filter(row => row.id !== id));
					setRows(prev => prev?.some(row => row.id === id)
						? prev.map(row => row.id === id ? { ...row, text } : row)
						: [{ ...repin, id, text }, ...(prev ?? [])]);
				}
			}
			clearNoteHash(); setDraft(undefined); setReload(n => n + 1);
		}
		catch (err) { setError(errorMessage(err, "操作失败，请重试")); }
		finally { setBusy(false); }
	}

	const notePath = draft?.id ? "/api/notes/" + encodeURIComponent(draft.id) : "/api/notes";
	const isReadOnlyDraft = draft?.kind === "compact", isUnpinnedDraft = Boolean(draft?.id && !isReadOnlyDraft && draft.pinned === false);
	return <details ref={detailsRef} id={timers ? "settings-sec-timers" : "settings-sec-memory-card"} open={open} className={`group ${cardCls}`} onToggle={event => {
		const nextOpen = event.currentTarget.open;
		setOpen(nextOpen);
		if (!nextOpen && typeof window !== "undefined" && parseSectionHash(window.location.hash)?.section === sectionKey) {
			window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
			prevHashRef.current = "";
		}
	}}>
		<summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 text-meta font-semibold text-ink transition-colors select-none hover:bg-hover/50 max-md:px-4 [&::-webkit-details-marker]:hidden">
			<span className="flex min-w-0 items-center gap-2"><Icon className="size-4 shrink-0 text-muted" aria-hidden="true" /><span>{title}</span></span>
			<ChevronRight className="size-4 shrink-0 text-muted transition-transform duration-150 group-open:rotate-90" aria-hidden="true" />
		</summary>
		<div className="space-y-3 border-t border-rule p-5 text-meta text-ink max-md:p-4">
			{draft ? <>
				{draft.id && <div className="flex flex-wrap items-center gap-2 text-caption text-muted">
					<span className="font-mono font-medium text-ink">{draft.id}</span>
					{isUnpinnedDraft && <Badge tone="neutral">已移出（历史笔记）</Badge>}
					{draft.scopeLabel && <Badge tone={draft.workerVisible === false || draft.orphanedTarget ? "warn" : "neutral"} data-note-scope={draft.id}>{draft.scopeLabel}</Badge>}
				</div>}
				<textarea aria-label="记忆内容" rows={10} readOnly={busy || isReadOnlyDraft} value={draft.text}
					className="w-full resize-y rounded-lg border border-input-edge bg-well p-3 font-mono"
					onChange={event => setDraft({ ...draft, text: event.target.value })} />
				<div className="flex items-center gap-2">
					{!isReadOnlyDraft && (isUnpinnedDraft ? (
						<Button variant="primary" data-repin-note={draft.id} disabled={busy || !draft.text.trim()} onClick={() => write(notePath, "PUT", draft.text, { repin: draft })}>重新加入记忆</Button>
					) : (
						<Button variant="primary" disabled={busy || !draft.text.trim()} onClick={() => write(notePath, draft.id ? "PUT" : "POST", draft.text)}>保存</Button>
					))}
					<Button disabled={busy} onClick={() => { clearNoteHash(); setDraft(undefined); }}>返回列表</Button>
					{draft.id && !isReadOnlyDraft && !isUnpinnedDraft && <Button ref={removeRef} className="ml-auto" disabled={busy} onClick={() => setRemoveId(draft.id)}>移出记忆</Button>}
					{removeId && removeId === draft.id && <ConfirmPopover anchorRef={removeRef} label="确认" message="确认将这条内容移出记忆？移出后，后续对话和任务将不再自动加载。"
						onClose={() => setRemoveId(undefined)} onConfirm={() => void write(notePath, "DELETE")} />}
					{discard && <ConfirmPopover anchorRef={detailsRef} message="当前记忆草稿尚未保存，确认放弃修改？" label="确认丢弃" onClose={() => setDiscard(undefined)} onConfirm={discard} />}
				</div>
			</> : <>
				<div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
					{timers ? "时间为北京时间。想新建定时任务，直接在主对话里说一句即可。" : <div className="flex flex-wrap items-center gap-2">
						<Button size="sm" onClick={() => { clearNoteHash(); setError(""); setDraft({ id: "", text: "", initial: "" }); }}>新增记忆</Button>
						{rows !== undefined && <Button size="sm" variant={showUnpinned ? "secondary" : "ghost"} data-toggle-unpinned-notes="" aria-expanded={showUnpinned} onClick={() => setShowUnpinned(v => !v)}>{unpinned.length > 0 ? `已移出（历史笔记） (${unpinned.length})` : "已移出（历史笔记）"}</Button>}
					</div>}
					<Button size="sm" variant="ghost" disabled={busy} onClick={() => setReload(n => n + 1)}>刷新</Button>
				</div>
				{!error && !rows && <p role="status">加载中…</p>}
				{rows?.length === 0 && <p className="text-muted">{timers ? "暂无定时任务" : "暂无置顶笔记"}</p>}
				{!timers && rows && rows.length > 50 && <p role="status" className="text-caption text-muted">已置顶 {rows.length} 条。主聊和助手各自按适用范围从新到旧读取，最多 50 条，超出的较早笔记会被省略。</p>}
				<ul className="max-h-96 divide-y divide-rule overflow-y-auto" ref={rememberList}>
					{rows?.map(row => {
						const meta = "at" in row ? timerMeta(row, actors) : undefined;
						return <li key={row.id}>
							{meta ? <div className="flex flex-wrap items-center justify-between gap-3 py-3">
								<div className="min-w-0 flex-1 break-words">
									<p className="flex flex-wrap items-center gap-1.5 text-caption text-muted">
										<span>{meta.label}</span>
										{meta.issueId && <a href={`/issue/${meta.issueId}`} data-timer-issue={meta.issueId} onClick={e => {
											if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
											e.preventDefault(); jumpToIssue(meta.issueId!, onOpenIssue);
										}} className="inline-flex items-center rounded-sm border border-rule bg-well px-1.5 py-0.5 font-mono text-caption font-medium text-link no-underline transition-colors hover:border-card-edge hover:bg-hover hover:text-link-hover">#{meta.issueId}</a>}
									</p>
									<p className="whitespace-pre-wrap">{meta.body}</p>
									{confirmId === row.id && <p className="mt-1 text-caption text-danger">将取消：{meta.confirm}</p>}
								</div>
								{confirmId === row.id ? <div className="flex shrink-0 gap-1">
									<Button size="sm" variant="danger" disabled={busy} onClick={() => { setConfirmId(undefined); void write("/api/timers/" + encodeURIComponent(row.id) + "/cancel", "POST", undefined, { timerId: row.id }); }}>确认取消</Button>
									<Button size="sm" variant="ghost" onClick={() => setConfirmId(undefined)}>返回</Button>
								</div> : <Button size="sm" disabled={busy} onClick={() => setConfirmId(row.id)}>取消</Button>}
							</div> : <div className="flex items-center justify-between gap-2">
								<button type="button" className="min-w-0 flex-1 truncate rounded-sm px-2.5 py-3 text-left hover:bg-hover" onClick={() => setDraft({ ...row, initial: row.text, pinned: true })}>{noteHeading(row)}</button>
								{row.scopeLabel && <Badge tone={row.workerVisible === false || row.orphanedTarget ? "warn" : "neutral"} data-note-scope={row.id} className="shrink-0">{row.scopeLabel}</Badge>}
							</div>}
						</li>;
					})}
				</ul>
				{!timers && showUnpinned && <div data-unpinned-notes-panel="" className="space-y-2 border-t border-rule pt-3">
					<p className="text-caption font-medium text-muted">已移出（历史笔记）</p>
					{unpinned.length === 0 ? <p className="text-caption text-muted">暂无已移出的历史笔记</p> : <div className="max-h-72 divide-y divide-rule overflow-y-auto">
						{unpinned.map(item => <div key={item.id} data-unpinned-note={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
							<button type="button" className="min-w-0 flex-1 truncate rounded-sm px-2.5 py-1.5 text-left text-ink-2 hover:bg-hover hover:text-ink" onClick={() => setDraft({ ...item, initial: item.text, pinned: false })}>{noteHeading(item)}</button>
							<div className="flex shrink-0 items-center gap-2">
								{item.scopeLabel && <Badge tone="neutral" data-unpinned-note-scope={item.id}>{item.scopeLabel}</Badge>}
								<Button size="sm" variant="secondary" data-repin-note={item.id} disabled={busy} onClick={() => void write("/api/notes/" + encodeURIComponent(item.id), "PUT", item.text, { repin: item })}>重新加入记忆</Button>
							</div>
						</div>)}
					</div>}
				</div>}
			</>}
			{error && <p role="alert" className="text-danger">{error}</p>}
		</div>
	</details>;
}

function timerBody({ payload, command, text }: Timer) {
	if (typeof payload === "string") return payload;
	for (const key of ["text", "body", "message", "content", "prompt", "next", "summary"]) {
		const value = payload?.[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return command ?? text;
}
const actorLabel = (id: string, actors: ReturnType<typeof useActorsMap>) =>
	/^(?:user|owner)$/i.test(id) ? "你" : isRootActorId(id) || actors.get(id)?.kind === "root" ? "主对话" : displayActorName(actors.get(id)?.name ?? id, id) || id;
function formatEvery(ms: number) {
	for (const [u, s, l] of [[86400000, "每天", "天"], [3600000, "每小时", "小时"], [60000, "每分钟", "分钟"], [1000, "每秒", "秒"]] as const) if (ms % u === 0) return ms === u ? s : `每 ${ms / u} ${l}`;
	return `每 ${ms} 毫秒`;
}
function timerMeta(timer: Timer, actors: ReturnType<typeof useActorsMap>) {
	const schedule = typeof timer.payload === "object" ? timer.payload?._schedule : undefined;
	const rawRef = timer.refId ?? timer.ref_id ?? (typeof timer.payload === "object" && typeof timer.payload?.about === "string" ? timer.payload.about : null);
	const issueId = typeof rawRef === "string" && /^I\d+$/i.test(rawRef.trim()) ? rawRef.trim().toUpperCase() : undefined;
	const ids = timer.to?.length ? timer.to : timer.target_actor_id ? [timer.target_actor_id] : [];
	const names = [...new Set(ids.map(id => id.trim()).filter(Boolean).map(id => actorLabel(id, actors)))];
	const target = names.length ? `${timer.kind === "alarm" ? "发给" : "目标"} ${names.join("、")}` : "";
	const everyMs = timer.every ?? timer.interval_ms ?? (schedule?.kind === "periodic" ? schedule.everyMs : undefined);
	const cadence = everyMs && everyMs > 0 ? formatEvery(everyMs) : schedule?.cron?.trim() || (schedule?.kind === "periodic" ? schedule.raw?.trim() : "") || "";
	let base = (timer.kind === "periodic" || cadence ? "周期任务 · 下次 " : "") + time.format(timer.at);
	if (schedule?.kind === "conditional") {
		const deadline = "条件触发 · 截止 " + time.format(timer.at), idle = (id: string) => actorLabel(id, actors) + "空闲";
		if (schedule.condition?.clauses?.length) {
			const clauses = schedule.condition.clauses.map(x => x.kind === "agent_idle" ? idle(x.actorId) : `${x.kind === "load1" ? 1 : 5}分钟负载 ${x.op} ${x.threshold}`);
			base = deadline + " · " + clauses.join(" 且 ") + (schedule.condition.holdMs ? " 持续 " + schedule.condition.holdMs / 1000 + " 秒" : "");
		} else {
			const units: Record<string, string> = { ms: "毫秒", s: "秒", m: "分钟", h: "小时", d: "天" };
			const raw = schedule.raw?.trim().replace(/^if\s+/i, "").replace(/\s+timeout\s+[\d.]+\s*(ms|s|m|h|d)\b/i, "")
				.replace(/([\w.-]+):idle\b/gi, (_, id) => idle(id)).replace(/\bload([15])\s*([<>]=?)\s*/gi, "$1分钟负载 $2 ")
				.replace(/\s+and\s+/gi, " 且 ").replace(/\s+for\s+([\d.]+)\s*(ms|s|m|h|d)\b/i, (_, n, unit) => ` 持续 ${n} ${units[unit.toLowerCase()]}`);
			base = raw ? deadline + " · " + raw : deadline;
		}
	} else if (timer.kind === "wait" && timer.deliver_at == null) base = "等待中 · 无固定时间";
	const body = timerBody(timer), flat = body.replace(/\s+/g, " "), preview = flat.length > 60 ? flat.slice(0, 59) + "…" : flat;
	const when = timer.kind === "wait" && timer.deliver_at == null ? "无固定时间" : (schedule?.kind === "conditional" ? "截止 " : "") + time.format(timer.at);
	return { body, issueId, label: [base, cadence, target].filter(Boolean).join(" · "), confirm: [issueId ? `#${issueId}` : "", cadence, target, when, preview].filter(Boolean).join(" · ") };
}

import { detectAccidentalSecret } from "@/core/security/secret-detect.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import type * as CropOriginModule from "@/core/state/crop-origin.ts";
type CropOriginRecord = CropOriginModule.CropOriginRecord;
import { removeBlock } from "@/core/state/draft-injection.ts";
import { hasUpload, inUploadOrder, localUploads, releaseUpload, remoteUploads, reserveUpload, subscribeUploads } from "@/core/state/draft-uploads.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { appendDraftAttachments, cancellingDraftCmids, draftResetEpoch, dropPendingDraftCmid, onWorkspaceDraftsReset, onWorkspaceDraftsSuspend, readDraftAttachments, reconcilePendingDraftEcho, removeDraftAttachment, restoreDraftAttachments, RETRY_PREFIX, sanitizeAttachments, type DraftAttachment } from "@/core/state/draft-attachments.ts";
import { formatQuotedMessage, type DraftQuote } from "@/core/state/draft-quote.ts";
import { ApiError, type WireMessage } from "@/core/protocol/types.ts";
import { type DraftChoice, type DraftState, clearDraftIfUnchanged, cutDraftBlock, getDraftVersion, getStorage, readDraftState, readStorage, sanitizeQuote, shiftChoices, writeDraftState, writeStorage } from "@/core/state/drafts.ts";
import { createLocalBlobUrl, revokeLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { resolveTurnRowKey } from "@/core/state/turn-trace.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { composerRequestError } from "@/data/api.ts";
import { formatAttachmentsMarkdown, isModelImageFile, uploadComposerAttachment, withComposerUploadSlot } from "@/data/upload-attachment.ts";
import { syncStore, useSyncSlice, type SyncStore } from "@/data/sync-store.ts";
import { stopOrInterruptActor, type LiveLaneStore } from "@/data/live-lane.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { useQuoteJump, useSyncedDraft, useSyncedDraftAttachments } from "@/ui/feedback/draft-undo-hooks.ts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { ComposerAttachment } from "./ChatComposer.tsx";

export interface DraftSendSnapshot { dbEpoch?: string; draftKey: string; draftText: string; choices?: DraftChoice[]; attachments: readonly DraftAttachment[]; quote: DraftQuote | null; sendSeq?: number; }
interface PreparedSend extends DraftSendSnapshot { body: string; draftVersion: number; cmid: string; sendSeq: number; reused?: boolean; }
export interface ChatSendPayload { route?: "root"; body: string; issueId: string | null; threadId: string; clientMutationId: string; kind: "message"; seenRequestSeqs?: readonly number[]; noInterrupt?: boolean; }
export type SlowSend = DraftSendSnapshot & { payload: ChatSendPayload };
type RestoreDraftResult = { textMode: "separate" } | {
	textMode: "none" | "exact" | "prepended" | "inserted"; restoredText: string; sendSeq?: number; cmid?: string;
	restoredDraftText: string; restoredDraftVersion: number; restoredAttachments: readonly DraftAttachment[]; addedAttachmentIds: readonly string[]; appliedQuote: DraftQuote | null;
};
interface FailedSend<T> { snapshot: DraftSendSnapshot; extra: T; restored: RestoreDraftResult; message: string; transient?: boolean; cancelled?: boolean; unsubscribe?: () => void; }
interface FailedUpload { id: string; key: string; name: string; kind: "image" | "file"; size?: number; message: string; file?: File; }

// Keep failed sends in memory for the session and persist separate replies & failed uploads across page reloads.
type RetryExtra = { cmid: string };
const cleanSnap = (s: DraftSendSnapshot): DraftSendSnapshot => ({ dbEpoch: s.dbEpoch, draftKey: s.draftKey, draftText: s.draftText, ...(s.choices?.length ? { choices: s.choices } : {}), attachments: s.attachments, quote: s.quote });
const hasRetrySecret = (s: DraftSendSnapshot, extra: unknown, raw?: string) => Boolean(detectAccidentalSecret(s.draftText) || detectAccidentalSecret(s.quote?.excerpt ?? "") || detectAccidentalSecret(raw ?? JSON.stringify(extra)));
const hasUploadSecret = (u: Pick<FailedUpload, "name" | "message">) => Boolean(detectAccidentalSecret(u.name) || detectAccidentalSecret(u.message));
function readStoredArray(sk: string): unknown[] {
	const raw = readStorage(sk);
	if (!raw) return [];
	if (detectAccidentalSecret(raw)) { writeStorage(sk, ""); return []; }
	try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) return parsed; } catch { /* corrupt */ }
	writeStorage(sk, ""); return [];
}
function readAllPrefixed<R>(prefix: string, readOne: (k: string) => R[]): R[] {
	const out: R[] = [];
	try { for (const sk of Object.keys(getStorage() ?? {})) if (sk.startsWith(prefix)) out.push(...readOne(sk.slice(prefix.length))); } catch { /* ignore */ }
	return out;
}
function writeStoredArray(sk: string, list: readonly unknown[]) { const raw = list.length ? JSON.stringify(list) : ""; writeStorage(sk, raw && !detectAccidentalSecret(raw) ? raw : ""); }

class RetryQueue<T extends RetryExtra> {
	private entries: FailedSend<T>[] = []; private uploads: FailedUpload[] = []; private listeners = new Set<() => void>();
	private inflight = new Map<string, InflightSend<T>>(); private inflightUploads = new Map<string, FailedUpload>();
	private unloadDirty = new Set<string>(); private uploadUnloadDirty = new Set<string>();
	private prefix: string; private uploadPrefix: string; private offReset?: () => void; private offSuspend?: () => void; seenEpoch = draftResetEpoch;
	constructor(scope: string, private sanitizeExtra: (raw: unknown) => T | null) { this.prefix = `${RETRY_PREFIX}${scope}:`; this.uploadPrefix = `${RETRY_PREFIX}upload:${scope}:`; this.entries = this.readAll(); this.uploads = this.readAllUploads(); }
	private emit() { for (const fn of this.listeners) fn(); }
	private hasAnyInflight() { return this.inflight.size > 0 || this.inflightUploads.size > 0; }
	private bindUnload(on: boolean) { if (typeof window !== "undefined") { const op = on ? "addEventListener" : "removeEventListener"; window[op]("pagehide", this.onUnload); window[op]("beforeunload", this.onUnload); } }
	private bindSuspend(on: boolean) { if (on) { if (!this.offSuspend) this.offSuspend = onWorkspaceDraftsSuspend(() => this.suspendInflightUploads()); } else { this.offSuspend?.(); this.offSuspend = undefined; } }
	private suspendInflightUploads() {
		if (this.seenEpoch !== draftResetEpoch) { this.clearInflight(); return; }
		if (this.inflightUploads.size === 0) return;
		const interrupted = [...this.inflightUploads.values()];
		this.inflightUploads.clear(); this.bindSuspend(false);
		if (!this.hasAnyInflight()) this.bindUnload(false);
		const message = composerRequestError(new ApiError("signin", { status: 401, code: "signin" }), "附件上传失败");
		for (const u of interrupted) this.replaceUpload(undefined, { ...u, message });
	}
	private clearInflight() { this.bindSuspend(false); if (this.hasAnyInflight()) { this.inflight.clear(); this.inflightUploads.clear(); this.bindUnload(false); } }
	private readKey(draftKey: string): FailedSend<T>[] {
		const out: FailedSend<T>[] = [], seen = new Set<string>();
		for (const item of readStoredArray(this.prefix + draftKey)) {
			if (!item || typeof item !== "object") continue;
			const r = item as Record<string, unknown>, s = r.snapshot as Record<string, unknown> | undefined, extra = this.sanitizeExtra(r.extra);
			if (!s || s.draftKey !== draftKey || typeof s.draftText !== "string" || !extra || seen.has(extra.cmid)) continue;
			const choices = Array.isArray(s.choices) ? s.choices.filter((c: DraftChoice) => c && typeof c.sourceId === "string" && typeof c.group === "string" && typeof c.itemId === "string" && Number.isSafeInteger(c.start) && typeof c.text === "string") : undefined;
			const snapshot: DraftSendSnapshot = { dbEpoch: typeof s.dbEpoch === "string" ? s.dbEpoch : undefined, draftKey, draftText: s.draftText, ...(choices?.length ? { choices } : {}), attachments: sanitizeAttachments(s.attachments), quote: sanitizeQuote(draftKey, s.quote) };
			if (hasRetrySecret(snapshot, extra)) continue;
			seen.add(extra.cmid);
			out.push({ snapshot, extra, restored: { textMode: "separate" }, ...(r.cancelled === true ? { cancelled: true } : {}), message: typeof r.message === "string" && r.message.trim() ? r.message : "发送失败" });
		}
		return out;
	}
	private readAll = () => readAllPrefixed(this.prefix, k => this.readKey(k));
	private writeKey(draftKey: string, list: readonly FailedSend<T>[]) {
		const seen = new Set<string>(), safe: Array<{ snapshot: DraftSendSnapshot; extra: T; message: string; cancelled?: true }> = [];
		for (const e of list) if (!seen.has(e.extra.cmid) && !hasRetrySecret(e.snapshot, e.extra)) { seen.add(e.extra.cmid); safe.push({ snapshot: cleanSnap(e.snapshot), extra: e.extra, message: e.message, ...(e.cancelled ? { cancelled: true } : {}) }); }
		writeStoredArray(this.prefix + draftKey, safe);
	}
	private syncKey(draftKey: string) { this.writeKey(draftKey, this.entries.filter(e => e.snapshot.draftKey === draftKey && e.restored.textMode === "separate")); }
	private readUploadKey(draftKey: string): FailedUpload[] {
		const out: FailedUpload[] = [], seen = new Set<string>();
		for (const item of readStoredArray(this.uploadPrefix + draftKey)) {
			if (!item || typeof item !== "object") continue;
			const r = item as Record<string, unknown>, id = typeof r.id === "string" && r.id.trim() ? r.id : "", name = typeof r.name === "string" && r.name.trim() ? r.name : "";
			const kind = r.kind === "image" || r.kind === "file" ? r.kind : null, message = typeof r.message === "string" && r.message.trim() ? r.message : "附件上传失败";
			if (!id || !name || !kind || seen.has(id) || hasUploadSecret({ name, message })) continue;
			seen.add(id);
			const size = typeof r.size === "number" && Number.isFinite(r.size) && r.size >= 0 ? r.size : undefined;
			out.push({ id, key: draftKey, name, kind, ...(size !== undefined ? { size } : {}), message });
		}
		return out;
	}
	private readAllUploads = () => readAllPrefixed(this.uploadPrefix, k => this.readUploadKey(k));
	private writeUploadKey(draftKey: string, list: readonly FailedUpload[]) {
		const seen = new Set<string>(), safe: Array<{ id: string; name: string; kind: "image" | "file"; size?: number; message: string }> = [];
		for (const u of list) if (!seen.has(u.id) && !hasUploadSecret(u)) { seen.add(u.id); safe.push({ id: u.id, name: u.name, kind: u.kind, ...(u.size !== undefined ? { size: u.size } : {}), message: u.message }); }
		writeStoredArray(this.uploadPrefix + draftKey, safe);
	}
	private syncUploadKey(draftKey: string) { this.writeUploadKey(draftKey, this.uploads.filter(u => u.key === draftKey)); }
	private onStorage = (ev: StorageEvent) => {
		if (ev.storageArea && ev.storageArea !== getStorage()) return;
		const hitEntries = ev.key === null || ev.key.startsWith(this.prefix), hitUploads = ev.key === null || ev.key.startsWith(this.uploadPrefix);
		if (!hitEntries && !hitUploads) return;
		if (hitEntries) {
			const targetKey = ev.key === null ? null : ev.key.slice(this.prefix.length), kept: FailedSend<T>[] = [], prevByCmid = new Map<string, FailedSend<T>>();
			for (const e of this.entries) if (e.restored.textMode !== "separate" || (targetKey && e.snapshot.draftKey !== targetKey) || hasRetrySecret(e.snapshot, e.extra)) kept.push(e); else prevByCmid.set(e.extra.cmid, e);
			const fresh = targetKey ? this.readKey(targetKey) : this.readAll(), freshCmids = new Set(fresh.map(e => e.extra.cmid));
			for (const [cmid, prev] of prevByCmid) if (!freshCmids.has(cmid)) prev.unsubscribe?.();
			this.entries = [...kept, ...fresh.map(e => ({ ...e, unsubscribe: prevByCmid.get(e.extra.cmid)?.unsubscribe }))];
		}
		if (hitUploads) {
			const targetKey = ev.key === null ? null : ev.key.slice(this.uploadPrefix.length), kept: FailedUpload[] = [], prevById = new Map<string, FailedUpload>();
			for (const u of this.uploads) if ((targetKey && u.key !== targetKey) || hasUploadSecret(u)) kept.push(u); else prevById.set(u.id, u);
			const fresh = targetKey ? this.readUploadKey(targetKey) : this.readAllUploads();
			this.uploads = [...kept, ...fresh.map(u => { const f = prevById.get(u.id)?.file; return f ? { ...u, file: f } : u; })];
		}
		this.emit();
	};
	private onUnload = () => {
		if (this.seenEpoch !== draftResetEpoch) { this.clearInflight(); return; }
		const byKey = new Map<string, InflightSend<T>[]>(), uploadsByKey = new Map<string, FailedUpload[]>();
		for (const e of this.inflight.values()) (byKey.get(e.draftKey) ?? byKey.set(e.draftKey, []).get(e.draftKey)!).push(e);
		for (const [draftKey, list] of byKey) { this.unloadDirty.add(draftKey); this.writeKey(draftKey, [...this.readKey(draftKey), ...this.entries.filter(e => e.snapshot.draftKey === draftKey && e.restored.textMode === "separate"), ...list.map(e => ({ snapshot: e, extra: e.extra, restored: { textMode: "separate" as const }, message: "发送未完成，请重试" }))]); }
		for (const u of this.inflightUploads.values()) (uploadsByKey.get(u.key) ?? uploadsByKey.set(u.key, []).get(u.key)!).push(u);
		for (const [draftKey, list] of uploadsByKey) { this.uploadUnloadDirty.add(draftKey); this.writeUploadKey(draftKey, [...list, ...this.uploads.filter(u => u.key === draftKey), ...this.readUploadKey(draftKey)]); }
	};
	reset() { this.seenEpoch = draftResetEpoch; this.clearInflight(); this.unloadDirty.clear(); this.uploadUnloadDirty.clear(); for (const e of this.entries) e.unsubscribe?.(); this.entries = this.readAll(); this.uploads = this.readAllUploads(); this.emit(); }
	subscribe = (fn: () => void) => {
		if (this.seenEpoch !== draftResetEpoch) this.reset();
		if (this.listeners.size === 0) { this.offReset = onWorkspaceDraftsReset(() => this.reset()); if (typeof window !== "undefined") window.addEventListener("storage", this.onStorage); }
		this.listeners.add(fn);
		return () => { this.listeners.delete(fn); if (this.listeners.size === 0) { this.offReset?.(); this.offReset = undefined; if (typeof window !== "undefined") window.removeEventListener("storage", this.onStorage); } };
	};
	read = () => this.entries; readUploads = () => this.uploads;
	trackInflight(entry: InflightSend<T>) { const wasEmpty = !this.hasAnyInflight(); this.inflight.set(entry.cmid, entry); if (wasEmpty) this.bindUnload(true); }
	untrackInflight(cmid: string, draftKey: string, ctrl: AbortController) { if (this.inflight.get(cmid)?.ctrl !== ctrl) return; this.inflight.delete(cmid); if (!this.hasAnyInflight()) this.bindUnload(false); if (this.unloadDirty.delete(draftKey)) this.syncKey(draftKey); }
	trackUpload(entry: FailedUpload) { const wasEmpty = !this.hasAnyInflight(); this.inflightUploads.set(entry.id, entry); this.bindSuspend(true); if (wasEmpty) this.bindUnload(true); }
	untrackUpload(id: string, draftKey: string, settled: boolean) { if (!this.inflightUploads.delete(id)) return; if (this.inflightUploads.size === 0) this.bindSuspend(false); if (!this.hasAnyInflight()) this.bindUnload(false); if (settled && this.uploadUnloadDirty.delete(draftKey)) this.syncUploadKey(draftKey); }
	hasFailedUploads(draftKey: string) {
		if (this.uploads.some(u => u.key === draftKey)) return true;
		const stored = this.readUploadKey(draftKey);
		if (!stored.length) return false;
		this.uploads = [...this.uploads, ...stored]; this.emit(); return true;
	}
	replace(previous: FailedSend<T> | undefined, next?: FailedSend<T>) {
		if (previous && !this.entries.includes(previous)) return false;
		const dup = next ? this.entries.find(e => e !== previous && e.extra.cmid === next.extra.cmid) : undefined;
		if (previous && previous.unsubscribe !== next?.unsubscribe) previous.unsubscribe?.();
		if (dup && dup.unsubscribe !== next?.unsubscribe) dup.unsubscribe?.();
		this.entries = [...this.entries.filter(entry => entry !== previous && entry !== dup), ...(next ? [next] : [])];
		for (const key of new Set([previous?.snapshot.draftKey, dup?.snapshot.draftKey, next?.snapshot.draftKey].filter((k): k is string => Boolean(k)))) if (previous?.restored.textMode === "separate" || dup?.restored.textMode === "separate" || next?.restored.textMode === "separate" || this.unloadDirty.delete(key)) this.syncKey(key);
		this.emit(); return true;
	}
	confirmCancelled(draftKey: string, cmids: readonly string[]) { for (const id of cmids) { dropPendingDraftCmid(draftKey, id); const f = this.entries.find(e => e.extra.cmid === id); if (f && !f.cancelled) this.replace(f, { ...f, cancelled: true, unsubscribe: undefined }); } }
	replaceUpload(previous: FailedUpload | undefined, next?: FailedUpload) {
		if (previous && !this.uploads.includes(previous)) return false;
		const dup = next ? this.uploads.find(e => e !== previous && e.id === next.id) : undefined;
		this.uploads = [...(next ? [next] : []), ...this.uploads.filter(entry => entry !== previous && entry !== dup)];
		for (const key of new Set([previous?.key, dup?.key, next?.key].filter((k): k is string => Boolean(k)))) { this.uploadUnloadDirty.delete(key); this.syncUploadKey(key); }
		this.emit(); return true;
	}
}

export interface InflightSend<TExtra = unknown> extends DraftSendSnapshot { cmid: string; targetActorId?: string; issueId?: string | null; ctrl: AbortController; dispatched?: boolean; extra: TExtra; }
export interface QueuedSendEntry<TExtra extends RetryExtra = RetryExtra> { entry: InflightSend<TExtra>; extra: TExtra; run: (entry: InflightSend<TExtra>, extra: TExtra, retry: boolean) => Promise<boolean>; }

class ThreadSendQueue<TExtra extends RetryExtra> {
	private lanes = new Map<string, { active: QueuedSendEntry<TExtra> | null; queued: QueuedSendEntry<TExtra>[] }>();
	private listeners = new Set<() => void>(); private counts: Record<string, number> = {};
	subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
	readCounts = () => this.counts;
	hasPending = (key: string) => (this.counts[key] ?? 0) > 0;
	private emit() {
		const next: Record<string, number> = {};
		for (const [k, l] of this.lanes) { const n = (l.active ? 1 : 0) + l.queued.length; if (n) next[k] = n; }
		this.counts = next; for (const fn of this.listeners) fn();
	}
	enqueue(item: QueuedSendEntry<TExtra>, retry = false) {
		const key = item.entry.draftKey, lane = this.lanes.get(key) ?? { active: null, queued: [] };
		this.lanes.set(key, lane);
		if (!lane.active) { lane.active = item; this.emit(); void this.pump(key, item, retry); } else { lane.queued.push(item); this.emit(); }
	}
	enqueueFront(item: QueuedSendEntry<TExtra>, retry = false) {
		const key = item.entry.draftKey, lane = this.lanes.get(key) ?? { active: null, queued: [] };
		this.lanes.set(key, lane);
		if (!lane.active) { lane.active = item; this.emit(); void this.pump(key, item, retry); } else { lane.queued.unshift(item); this.emit(); }
	}
	private async pump(key: string, item: QueuedSendEntry<TExtra>, retry: boolean) {
		const lane = this.lanes.get(key);
		if (lane?.active !== item) return;
		item.entry.dispatched = true;
		const ctrl = item.entry.ctrl, advance = await item.run(item.entry, item.extra, retry);
		if (this.lanes.get(key)?.active !== item || item.entry.ctrl !== ctrl) return;
		const next = advance ? (lane.queued.shift() ?? null) : null;
		lane.active = next; if (!next && !lane.queued.length) this.lanes.delete(key); this.emit();
		if (next) void this.pump(key, next, false);
	}
	retryActive(key: string, cmid: string): boolean {
		const item = this.lanes.get(key)?.active;
		if (!item || item.entry.cmid !== cmid) return false;
		const prev = item.entry.ctrl; item.entry.ctrl = new AbortController(); prev.abort(); void this.pump(key, item, true);
		return true;
	}
	drainQueued(key: string): QueuedSendEntry<TExtra>[] {
		const lane = this.lanes.get(key);
		if (!lane?.queued.length) return [];
		const followers = lane.queued.splice(0); if (!lane.active) this.lanes.delete(key); this.emit(); return followers;
	}
	// Recalling the tail must leave earlier sends in this thread running.
	cancelLatest(key: string, cmid: string): InflightSend<TExtra>[] {
		const lane = this.lanes.get(key);
		if (!lane?.queued.length) return this.cancelActiveAndQueued(key, cmid).map(item => item.entry);
		if (lane.queued.at(-1)?.entry.cmid !== cmid) return [];
		const item = lane.queued.pop()!;
		this.emit();
		return [item.entry];
	}
	cancelActiveAndQueued(key: string, cmid?: string): QueuedSendEntry<TExtra>[] {
		const lane = this.lanes.get(key);
		if (!lane || (cmid && lane.active?.entry.cmid !== cmid)) return [];
		const items = [...(lane.active ? [lane.active] : []), ...lane.queued];
		lane.active?.entry.ctrl.abort(); this.lanes.delete(key); this.emit(); return items;
	}
	cancelOne(key: string, cmid: string, deferPump = false): QueuedSendEntry<TExtra>[] {
		const lane = this.lanes.get(key);
		if (!lane) return [];
		if (lane.active?.entry.cmid === cmid) {
			const item = lane.active;
			item.entry.ctrl.abort();
			const next = lane.queued.shift() ?? null;
			lane.active = deferPump ? null : next;
			if (deferPump && next) lane.queued.unshift(next);
			if (!lane.active && !lane.queued.length) this.lanes.delete(key);
			this.emit();
			if (lane.active && !deferPump) void this.pump(key, lane.active, false);
			return [item];
		}
		const index = lane.queued.findIndex((entry) => entry.entry.cmid === cmid);
		if (index < 0) return [];
		const [item] = lane.queued.splice(index, 1);
		item!.entry.ctrl.abort();
		this.emit();
		return [item!];
	}
}

export function createRetryQueues<T extends RetryExtra>(scope: string, sanitizeExtra: (raw: unknown) => T | null) {
	const queues = new WeakMap<SyncStore, RetryQueue<T>>();
	return (store: SyncStore) => { let q = queues.get(store); if (!q) queues.set(store, q = new RetryQueue<T>(scope, sanitizeExtra)); else if (q.seenEpoch !== draftResetEpoch) q.reset(); return q; };
}
export const createSendQueues = <T extends RetryExtra>() => { const q = new WeakMap<SyncStore, ThreadSendQueue<T>>(); return (s: SyncStore) => q.get(s) ?? (q.set(s, new ThreadSendQueue<T>()), q.get(s)!); };
export const withoutKey = <T,>(m: Record<string, T>, k: string) => Object.fromEntries(Object.entries(m).filter(([key]) => key !== k));

let sendSeqCounter = 0;
const nextSendSeq = (): number => ++sendSeqCounter;
interface TrackedRestoredSegment { sendSeq: number; text: string; }
const restoredSegmentsByKey = new Map<string, TrackedRestoredSegment[]>();
const setTrackedSegments = (key: string, next: TrackedRestoredSegment[]) => { if (next.length) restoredSegmentsByKey.set(key, next); else restoredSegmentsByKey.delete(key); };

function matchTrackedSegments(key: string, raw: string): { segments: TrackedRestoredSegment[]; tailStart: number } {
	const tracked = restoredSegmentsByKey.get(key);
	if (tracked?.length) {
		const prefix = tracked.map((s) => s.text).join("\n");
		if (raw === prefix || raw.startsWith(prefix + "\n")) return { segments: tracked, tailStart: Math.min(raw.length, prefix.length + 1) };
		restoredSegmentsByKey.delete(key);
	}
	return { segments: [], tailStart: 0 };
}

const isSameQuote = (a: DraftQuote | null | undefined, b: DraftQuote | null | undefined): boolean =>
	!a && !b ? true : Boolean(a && b && a.sourceMessageId.trim() === b.sourceMessageId.trim() && a.excerpt.trim() === b.excerpt.trim());

/** Selectively removes ONLY draft content restored by a failed send, preserving pre/post-failure user edits and choice ownership. */
function clearRestoredDraftOnRetry(draftKey: string, restored: RestoreDraftResult): void {
	if (restored.textMode === "separate") return;
	const state = readDraftState(draftKey);
	// A queued storage event can leave the local version behind the persisted draft.
	if (!isSameQuote(state.quote, restored.appliedQuote)) return;
	const nextPending = restored.cmid ? state.pending?.filter((p) => p.cmid !== restored.cmid) : state.pending;
	const pendingField = nextPending?.length ? { pending: nextPending } : {};
	if (restored.textMode === "exact" && state.text === restored.restoredText) {
		if (clearDraftIfUnchanged(draftKey, restored.restoredDraftVersion)) restoredSegmentsByKey.delete(draftKey);
	} else if (restored.textMode === "prepended" && state.text.startsWith(restored.restoredText + "\n")) {
		writeDraftState(draftKey, { ...cutDraftBlock(state.text, state.choices, 0, restored.restoredText.length), quote: state.quote, ...pendingField });
		const tracked = restoredSegmentsByKey.get(draftKey);
		if (tracked?.length && (restored.sendSeq === undefined ? tracked[0]!.text === restored.restoredText : tracked[0]!.sendSeq === restored.sendSeq)) setTrackedSegments(draftKey, tracked.slice(1));
	} else if ((restored.textMode === "inserted" || restored.textMode === "exact") && restored.sendSeq !== undefined && restored.restoredText) {
		const matched = matchTrackedSegments(draftKey, state.text);
		for (let i = 0, pos = 0; i < matched.segments.length; pos += matched.segments[i++]!.text.length + 1) {
			const seg = matched.segments[i]!;
			if (seg.sendSeq === restored.sendSeq && seg.text === restored.restoredText) {
				writeDraftState(draftKey, { ...cutDraftBlock(state.text, state.choices, pos, seg.text.length), quote: state.quote, ...pendingField });
				setTrackedSegments(draftKey, matched.segments.filter((_, idx) => idx !== i));
				break;
			}
		}
	}
	for (const id of restored.addedAttachmentIds) removeDraftAttachment(draftKey, id);
}

const formatStopErrorMessage = (err: unknown): string => !(err instanceof ApiError) ? formatChatErrorMessage(err, "停止回复失败，请稍后重试。")
	: err.status === 403 ? "停止回复被拒绝，当前回复可能仍在继续。" : err.status === 404 ? "未找到目标会话，无法停止当前回复。" : "停止回复失败，请稍后重试。";

export const restoreDraftSnapshot = (s: DraftSendSnapshot, pendingCmid?: string, allowReuse = true): RestoreDraftResult => restoreDraft(s.draftKey, s.draftText, s.attachments, s.quote, s.choices, s.sendSeq, pendingCmid, allowReuse);

function cancelScopedInflightSends<T extends RetryExtra>(
	entries: readonly InflightSend<T>[], rollback: (cmid: string) => void, queue: RetryQueue<T>,
	onEntry?: (entry: InflightSend<T>, restored: RestoreDraftResult, failure?: FailedSend<T>) => void, followerMsg = "已取消发送",
) {
	const clientMutationIds: string[] = []; let separate = false;
	for (const e of entries) { queue.untrackInflight(e.cmid, e.draftKey, e.ctrl); rollback(e.cmid); if (e.dispatched !== false) { clientMutationIds.push(e.cmid); cancellingDraftCmids.add(e.cmid); } }
	// Restore in send order (restoreDraft merges by sendSeq so both order and newer-choice precedence are preserved).
	entries.forEach((e, idx) => {
		const sent = e.dispatched !== false, restored = restoreDraftSnapshot(e, sent ? e.cmid : undefined, !sent);
		const failure: FailedSend<T> | undefined = restored.textMode === "separate" ? { snapshot: e, extra: e.extra, restored, message: idx > 0 ? followerMsg : "已取消发送" } : undefined;
		if (failure) { separate = true; queue.replace(undefined, failure); }
		onEntry?.(e, restored, failure);
	});
	return { clientMutationIds, cancelledCount: entries.length, separate };
}

/** Non-destructive restore: never clobber text, attachments, or quote created while the send was in flight. */
export function restoreDraft(key: string, text: string, attachments?: readonly DraftAttachment[], quote?: DraftQuote | null, choices: DraftChoice[] = [], sendSeq?: number, pendingCmid?: string, allowReuse = true): RestoreDraftResult {
	const trimmed = text.trim(), state = readDraftState(key), { text: prevRaw, choices: current } = state, prevTrimmed = prevRaw.trim();
	// A quote owns the entire reply, including its attachments. A newly selected
	// quote is already a draft even before the user starts typing.
	const existing = readDraftAttachments(key);
	if (state.quote || (quote && (prevRaw || existing.length || localUploads(key).length || remoteUploads(key).length))) return { textMode: "separate" };
	let textMode: RestoreDraftResult["textMode"] = "none", restoredText = "", next = state;
	if (trimmed || quote) {
		if (!prevTrimmed) {
			next = { ...state, text, choices }; textMode = "exact"; restoredText = text;
			setTrackedSegments(key, !quote && sendSeq !== undefined ? [{ sendSeq, text }] : []);
		} else {
			const matched = matchTrackedSegments(key, prevRaw);
			if (prevTrimmed !== trimmed || (sendSeq !== undefined && matched.segments.length > 0 && !matched.segments.some((s) => s.sendSeq === sendSeq))) {
				const parts: Array<{ sendSeq: number; text: string; choices: DraftChoice[]; isTail: boolean }> = [];
				let pos = 0;
				for (const seg of matched.segments) {
					const segEnd = pos + seg.text.length;
					parts.push({ sendSeq: seg.sendSeq, text: seg.text, choices: current.filter((c) => c.start >= pos && c.start + c.text.length <= segEnd).map((c) => ({ ...c, start: c.start - pos })), isTail: false });
					pos = segEnd + 1;
				}
				const tail = prevRaw.slice(matched.tailStart);
				if (tail.length > 0) parts.push({ sendSeq: Number.POSITIVE_INFINITY, text: tail, choices: current.filter((c) => c.start >= matched.tailStart).map((c) => ({ ...c, start: c.start - matched.tailStart })), isTail: true });
				const incomingPart = { sendSeq: sendSeq ?? Number.NEGATIVE_INFINITY, text, choices: [...choices], isTail: false };
				const insertIdx = parts.findIndex((p) => p.sendSeq > incomingPart.sendSeq);
				if (insertIdx === -1) parts.push(incomingPart); else parts.splice(insertIdx, 0, incomingPart);
				// Newer decisions (further right: later sendSeq, or live tail draft) supersede older same-group choices.
				const seenGroups = new Set<string>();
				for (let i = parts.length - 1; i >= 0; i--) {
					const part = parts[i]!;
					if (!part.choices.length) continue;
					const kept: DraftChoice[] = [], dropped: DraftChoice[] = [];
					for (const c of part.choices) { const gk = `${c.sourceId}\0${c.group || "\0" + c.itemId}`; if (seenGroups.has(gk)) dropped.push(c); else { seenGroups.add(gk); kept.push(c); } }
					if (dropped.length) {
						let partText = part.text, nextKept = kept;
						for (const old of dropped.sort((a, b) => b.start - a.start)) { const cut = removeBlock(partText, old.start, old.text.length); partText = cut.draft; nextKept = shiftChoices(nextKept, cut.to, cut.from - cut.to); }
						part.text = partText; part.choices = nextKept;
					}
				}
				const surviving = parts.filter((p) => p.text.trim().length > 0);
				if (surviving.length > 0) {
					let mergedText = ""; const mergedChoices: DraftChoice[] = [];
					for (let i = 0; i < surviving.length; i++) {
						const part = surviving[i]!;
						if (i > 0) mergedText += "\n";
						const offset = mergedText.length; mergedText += part.text;
						for (const c of part.choices) mergedChoices.push({ ...c, start: c.start + offset });
					}
					next = { ...state, text: mergedText, choices: mergedChoices };
					setTrackedSegments(key, surviving.filter((p) => !p.isTail && Number.isFinite(p.sendSeq)).map((p) => ({ sendSeq: p.sendSeq, text: p.text })));
					const incomingIdx = surviving.indexOf(incomingPart);
					if (incomingIdx !== -1) { restoredText = incomingPart.text; textMode = surviving.length === 1 ? "exact" : incomingIdx === 0 ? "prepended" : "inserted"; }
				}
			}
		}
	}
	const existingIds = new Set(existing.map((a) => a.id));
	if (attachments?.length) restoreDraftAttachments(key, attachments, sendSeq);
	const restoredAttachments = readDraftAttachments(key), addedAttachmentIds = restoredAttachments.filter((a) => !existingIds.has(a.id)).map((a) => a.id);
	const prevPending = state.pending ?? [], hasContent = textMode !== "none" || addedAttachmentIds.length > 0;
	const reusable = allowReuse && existing.length === 0 && addedAttachmentIds.length === (attachments?.length ?? 0) && ((textMode !== "none" && restoredText.trim() === trimmed) || (!trimmed && !quote && addedAttachmentIds.length > 0));
	const nextPending =
		pendingCmid && hasContent
			? [
				...prevPending.filter((p) => p.cmid !== pendingCmid),
				{
					cmid: pendingCmid, text: restoredText, ...(quote ? { quoteId: quote.sourceMessageId, quoteExcerpt: quote.excerpt } : {}),
					...(addedAttachmentIds.length ? { attachmentIds: addedAttachmentIds } : {}), ...(reusable ? { reusable: true } : {}),
				},
			]
			: prevPending;
	if (next !== state || nextPending !== prevPending) writeDraftState(key, { ...next, quote: quote ?? null, ...(nextPending.length ? { pending: nextPending } : {}) });
	const restoredDraftVersion = getDraftVersion(key);
	return { textMode, restoredText, sendSeq, ...(pendingCmid ? { cmid: pendingCmid } : {}), restoredDraftText: next.text, restoredDraftVersion, restoredAttachments, addedAttachmentIds, appliedQuote: quote ?? null };
}

let mutationSeq = 0;
export const createMutationId = (prefix = "chat"): string => `${prefix}-${Date.now()}-${++mutationSeq}`;
export const isCancelledSendError = (err: unknown): boolean => err instanceof ApiError && err.status === 409 && /cancelled/i.test(err.message);
function reusablePendingCmid(state: DraftState, attachments: readonly DraftAttachment[]): string | undefined {
	const p = state.pending?.length === 1 ? state.pending[0] : undefined;
	if (!p?.reusable || p.text !== state.text) return undefined;
	const ids = p.attachmentIds ?? [];
	return ids.length === attachments.length && ids.every((id, i) => attachments[i]?.id === id) ? p.cmid : undefined;
}
export const formatIssueTag = (issueId: string): string => (issueId.startsWith("#") ? issueId : `#${issueId}`);

export const createOptimisticUserMessage = (payload: ChatSendPayload): WireMessage => ({
	id: `opt:${payload.clientMutationId}`, threadId: payload.threadId, issueId: payload.issueId,
	role: "user", senderName: "你", text: payload.body, createdAt: Date.now(), clientMutationId: payload.clientMutationId, pending: true,
});

/** Astra §4.2: Stable UI key alias map so an active turn starting without turnId keeps its mounted row key once turnId arrives & settles. */
export function useLiveTurnKey(scope: string, active: boolean, liveTurnId: string | null, liveFallbackId?: string) {
	const turnKeyAliasesRef = useRef<Map<string, string>>(new BoundedMap(64)), activeAliasRef = useRef<{ scope: string; key: string; boundTurnId: string | null } | null>(null), aliasSeqRef = useRef(0);
	let liveTurnKey = `live-tail:${scope}`;
	if (!active) activeAliasRef.current = null;
	else {
		if (activeAliasRef.current && activeAliasRef.current.scope !== scope) activeAliasRef.current = null;
		if (liveTurnId) {
			if (activeAliasRef.current?.boundTurnId === null && !turnKeyAliasesRef.current.has(liveTurnId)) { turnKeyAliasesRef.current.set(liveTurnId, activeAliasRef.current.key); activeAliasRef.current.boundTurnId = liveTurnId; }
			liveTurnKey = turnKeyAliasesRef.current.get(liveTurnId) ?? resolveTurnRowKey(liveTurnId, liveFallbackId ?? liveTurnKey);
		} else {
			if (!activeAliasRef.current || activeAliasRef.current.boundTurnId !== null) activeAliasRef.current = { scope, key: `live-tail:${scope}:${++aliasSeqRef.current}`, boundTurnId: null };
			liveTurnKey = activeAliasRef.current.key;
		}
	}
	return { liveTurnKey, turnKeyAliases: turnKeyAliasesRef.current };
}

export { useTraceExpansion } from "@/ui/feedback/use-trace-expansion.ts";

const NETWORK_ERR_RE = /failed to fetch|load failed|networkerror|fetch failed|err_connection_refused|econnrefused|network request failed/i;
const KERNEL_DISCONNECT_RE = /kernel(?:client)?\s+(?:socket\s+closed|bridge\s+is\s+closed|is\s+not\s+connected|closed\s+during\s+connect|write\s+failed)|execd\s+socket\s+closed|socket\s+hang\s+up|econnreset|epipe|connect\s+enoent\b.*kernel\.sock|\bservice[_\s]+unavailable\b|request failed \(50[23]\)/i;
const isKernelUnavailable = (err: unknown): boolean => err instanceof Error && (KERNEL_DISCONNECT_RE.test(err.message) || (err instanceof ApiError && (err.status === 502 || err.status === 503 || /^KERNEL_|^(?:SERVICE_)?UNAVAILABLE$/.test(err.code))));
export const isTransientConnectionError = (err: unknown): boolean => (err instanceof Error && NETWORK_ERR_RE.test(err.message)) || isKernelUnavailable(err);
export function formatChatErrorMessage(err: unknown, fallback: string): string {
	if (err instanceof Error && NETWORK_ERR_RE.test(err.message)) return "无法连接到本地 Leaf 服务，请确认后台服务正在运行后重试。";
	if (isKernelUnavailable(err) && !/[\u4e00-\u9fff]/.test((err as Error).message)) return "本地 Leaf 服务暂时不可用，连接恢复后可重试发送。";
	if (err instanceof ApiError) return composerRequestError(err, "发送失败，请稍后重试");
	return err instanceof Error && err.message.trim() ? err.message : fallback;
}

// Keep image lineage off the first screen. A loaded store can also release
// local URLs synchronously when the user removes an attachment.
type CropStore = typeof CropOriginModule;
let cropStore: CropStore | undefined;
const loadCropStore = () => import("@/core/state/crop-origin.ts").then(store => cropStore = store).catch(() => undefined);
function withCropStore(run: (store: CropStore) => void) {
	if (cropStore) run(cropStore);
	else void loadCropStore().then(store => { if (store) run(store); });
}
const newAttachmentId = () => crypto.randomUUID?.() ?? createMutationId(`att-${crypto.getRandomValues(new Uint32Array(1))[0]}`);
// A slot can be superseded while a previous network request is unwinding.
const activeImages = new Map<string, { file: File; controller: AbortController }>();
function readUploadsForKey(key: string) { const remote = remoteUploads(key); return { key, files: [...localUploads(key), ...remote], expiresAt: Math.min(...remote.map(file => file.expiresAt)) }; }

/** Shared composer session for ChatPane & BranchConversation: draft, uploads, quote jump, send snapshot, retry & stop-turn. */
export function useComposerSession<TExtra extends { cmid: string }>(
	draftKey: string, textareaRef: RefObject<HTMLTextAreaElement | null>, queue: RetryQueue<TExtra>, quoteJumpOverride?: ReturnType<typeof useQuoteJump>,
	sessionOpts?: { store?: SyncStore; fetchImpl?: typeof fetch; onLateEcho?: (extra: TExtra, snapshot: DraftSendSnapshot) => void; hasDelivered?: (cmid: string, key: string) => boolean },
) {
	const store = sessionOpts?.store ?? syncStore, hasDelivered = sessionOpts?.hasDelivered;
	const { draft, quote, setQuote, clearQuote, refreshDraft, memoryOnly, setDraft, clear: clearDraftStore } = useSyncedDraft(draftKey);
	const [errorState, setErrorState] = useState<{ key: string; message: string; transient?: boolean } | null>(null), error = errorState?.key === draftKey ? errorState : null;
	const [stoppingByKey, setStoppingByKey] = useState<Record<string, true>>({}), stoppingKeysRef = useRef(new Set<string>()), stoppingTurn = Boolean(stoppingByKey[draftKey]);
	const failures = useSyncExternalStore(queue.subscribe, queue.read, queue.read).filter(f => f.snapshot.draftKey === draftKey), failedSend = failures.find(f => f.restored.textMode !== "separate");
	const failedUploads = useSyncExternalStore(queue.subscribe, queue.readUploads, queue.readUploads).filter(u => u.key === draftKey);
	const { attachments: persistedAttachments, refreshAttachments, removeAttachment: removePersisted, clearAttachments: clearPersisted } = useSyncedDraftAttachments(draftKey);
	const [uploadsState, setUploadsState] = useState(() => readUploadsForKey(draftKey)), refreshUploads = useCallback(() => setUploadsState(readUploadsForKey(draftKey)), [draftKey]);
	useEffect(() => { const off = subscribeUploads(draftKey, refreshUploads); refreshUploads(); return off; }, [draftKey, refreshUploads]);
	useEffect(() => { if (!Number.isFinite(uploadsState.expiresAt)) return; const t = window.setTimeout(refreshUploads, uploadsState.expiresAt - Date.now()); return () => window.clearTimeout(t); }, [uploadsState, refreshUploads]);
	const uploadingAttachments = uploadsState.key === draftKey ? uploadsState.files : readUploadsForKey(draftKey).files;
	const internalQuoteJump = useQuoteJump(draftKey), { quoteJump, highlightedMessageId, jump: handleJumpToQuote } = quoteJumpOverride ?? internalQuoteJump;
	const uploadEpochRef = useRef(0), mountedRef = useRef(true), draftKeyRef = useLatest(draftKey), sessionCancellingRef = useRef(new Set<string>());
	const lateEchoRef = useRef(new Map<string, { unsub?: () => void; deliver: () => void }>()), onLateEchoRef = useLatest(sessionOpts?.onLateEcho), hasDeliveredRef = useLatest(hasDelivered);
	const clearLateEcho = useCallback((cmid: string) => { const cur = lateEchoRef.current.get(cmid); if (cur) { lateEchoRef.current.delete(cmid); cur.unsub?.(); } }, []);
	const setError = useCallback((message: string | null, key = draftKeyRef.current, transient = false) => setErrorState((prev) => (message ? { key, message, ...(transient ? { transient: true } : {}) } : (!prev || prev.key === key ? null : prev))), [draftKeyRef]);
	useEffect(() => {
		const sc = sessionCancellingRef.current, le = lateEchoRef.current; mountedRef.current = true;
		return () => { mountedRef.current = false; uploadEpochRef.current += 1; for (const id of sc) cancellingDraftCmids.delete(id); sc.clear(); for (const c of le.values()) c.unsub?.(); le.clear(); };
	}, []);
	useEffect(() => { uploadEpochRef.current += 1; setErrorState((p) => (p && p.key !== draftKey ? null : p)); }, [draftKey]);
	const deletedMessages = useSyncSlice(s => s.deletedMessages, Object.is, store, store.subscribeMessages), messagesRev = useSyncSlice(s => s.getMessagesRev(), Object.is, store, store.subscribeMessages);
	const connStatus = useSyncSlice(s => s.getConnectionStatus(), Object.is, store), hydrateGen = useSyncSlice(s => s.getHydrateGen(), Object.is, store), prevConnRef = useRef({ connStatus, hydrateGen });
	useEffect(() => {
		const prev = prevConnRef.current; prevConnRef.current = { connStatus, hydrateGen };
		if (connStatus !== "open" || (prev.connStatus === "open" && prev.hydrateGen === hydrateGen)) return;
		for (const f of queue.read()) if (f.transient && f.restored.textMode !== "separate") queue.replace(f);
		setErrorState(p => (p?.transient ? null : p));
	}, [connStatus, hydrateGen, queue]);
	const quotedId = quote?.sourceMessageId;
	useEffect(() => { if (quotedId && deletedMessages.has(quotedId)) clearQuote(); }, [quotedId, deletedMessages, clearQuote]);

	const watchLateEcho = useCallback((extra: TExtra, snapshot: DraftSendSnapshot, restored: RestoreDraftResult, failure?: FailedSend<TExtra>) => {
		const { cmid } = extra;
		const onDelivered = () => {
			if (cancellingDraftCmids.has(cmid)) return;
			clearLateEcho(cmid); reconcilePendingDraftEcho(snapshot.draftKey, cmid);
			const cur = queue.read().find(f => f.extra.cmid === cmid);
			if (cur?.cancelled) return;
			if (cur) queue.replace(cur);
			clearRestoredDraftOnRetry(snapshot.draftKey, cur?.restored ?? restored);
			if (mountedRef.current) setError(null, snapshot.draftKey);
			onLateEchoRef.current?.(extra, snapshot);
		};
		if (!cancellingDraftCmids.has(cmid) && (store.findUserEcho(cmid) || hasDeliveredRef.current?.(cmid, snapshot.draftKey))) { onDelivered(); return; }
		clearLateEcho(cmid);
		const unsub = store.subscribeMessageEcho(cmid, onDelivered), onFailure = Boolean(failure && (!mountedRef.current || restored.textMode === "exact" || restored.textMode === "separate"));
		if (onFailure) failure!.unsubscribe = () => { lateEchoRef.current.delete(cmid); unsub(); };
		lateEchoRef.current.set(cmid, { unsub: onFailure ? undefined : unsub, deliver: onDelivered });
	}, [clearLateEcho, hasDeliveredRef, onLateEchoRef, queue, setError, store]);

	const settleCancelEchoes = useCallback((originKey: string, ids: readonly string[], confirmed: boolean) => {
		if (confirmed) { for (const id of ids) clearLateEcho(id); store.confirmCancelledMutations(ids); return; }
		for (const id of ids) if (store.findUserEcho(id) || hasDeliveredRef.current?.(id, originKey)) {
			const tracked = lateEchoRef.current.get(id);
			if (tracked) { tracked.deliver(); continue; }
			reconcilePendingDraftEcho(originKey, id); const f = queue.read().find((e) => e.extra.cmid === id);
			if (f && !f.cancelled) { queue.replace(f); clearRestoredDraftOnRetry(originKey, f.restored); onLateEchoRef.current?.(f.extra, f.snapshot); }
		}
	}, [clearLateEcho, hasDeliveredRef, onLateEchoRef, queue, store]);

	useEffect(() => {
		void messagesRev;
		for (const f of failures) if (f.restored.textMode === "separate" && !f.cancelled && !cancellingDraftCmids.has(f.extra.cmid)) {
			if (store.findUserEcho(f.extra.cmid) || hasDelivered?.(f.extra.cmid, f.snapshot.draftKey)) { reconcilePendingDraftEcho(f.snapshot.draftKey, f.extra.cmid); queue.replace(f); }
			else if (!f.unsubscribe) watchLateEcho(f.extra, f.snapshot, f.restored, f);
		}
	}, [failures, hasDelivered, messagesRev, queue, store, watchLateEcho]);

	const attachments = useMemo<ComposerAttachment[]>(() => {
		const saved = cropStore && persistedAttachments.length ? persistedAttachments.map(a => {
			const thumbnail = cropStore?.cropThumbnail(a.url);
			return thumbnail ? { ...a, thumbnail } : a;
		}) : persistedAttachments;
		if (uploadingAttachments.length === 0) return saved;
		const seen = new Set(persistedAttachments.map((a) => a.id));
		return inUploadOrder(draftKey, [...saved, ...uploadingAttachments.filter((a) => !seen.has(a.id))]);
	}, [draftKey, persistedAttachments, uploadingAttachments]);
	useEffect(() => {
		const images = persistedAttachments.filter(att => att.kind === "image");
		if (images.length) withCropStore(store => { for (const att of images) store.registerManagedCropUrl(att.url); });
	}, [persistedAttachments]);

	const handleUploadFiles = useCallback(async (files: readonly File[], reuseId?: string, original?: CropOriginRecord) => {
		if (files.length === 0) return;
		const originKey = draftKeyRef.current, originEpoch = uploadEpochRef.current;
		const isViewStale = () => !mountedRef.current || draftKeyRef.current !== originKey || uploadEpochRef.current !== originEpoch;
		const prevFailed = reuseId ? queue.readUploads().find(u => u.key === originKey && u.id === reuseId) : undefined;
		if (prevFailed) queue.replaceUpload(prevFailed);
		const uploads = files.map((file, index) => {
			const tempId = (index === 0 && reuseId) || newAttachmentId(), isImage = isModelImageFile(file);
			const name = file.name || (isImage ? "image.png" : "file"), kind: "image" | "file" = isImage ? "image" : "file";
			const thumbnail = isImage ? createLocalBlobUrl(file) : null;
			const controller = reserveUpload(originKey, tempId, name, { kind, url: thumbnail ?? "", ...(file.type ? { mime: file.type } : {}), size: file.size });
			if (thumbnail) activeImages.set(tempId, { file, controller });
			queue.trackUpload({ id: tempId, key: originKey, file, name, kind, size: file.size, message: "上传因页面刷新中断" });
			return { file, tempId, controller, isImage, name, kind, thumbnail };
		});
		setErrorState((p) => (p?.key === originKey ? null : p));
		const upload = async ({ file, tempId, controller, isImage, name, kind, thumbnail }: typeof uploads[number]) => {
			let localBlobUrl = thumbnail, keepSlot = false;
			try {
				await withComposerUploadSlot(controller.signal, async () => {
					if (controller.signal.aborted || !hasUpload(originKey, tempId)) return;
					const [result, crops] = await Promise.all([
						uploadComposerAttachment(file, sessionOpts?.fetchImpl, controller.signal), isImage ? cropStore ?? loadCropStore() : undefined,
					]);
					if (controller.signal.aborted || !hasUpload(originKey, tempId)) return;
					const { attachment, previewFile } = result;
					if (crops) {
						const stale = isViewStale();
						if (crops.cacheComposerImage(attachment.url, file, stale ? null : thumbnail, stale ? undefined : previewFile, original) && !stale) localBlobUrl = null;
					}
					appendDraftAttachments(originKey, [{ id: tempId, ...attachment }]);
					queue.untrackUpload(tempId, originKey, true);
				}, isImage ? "image" : originKey.includes(":thread:") && file.type === "application/pdf" ? "pdf" : "file");
			} catch (err) {
				if (controller.signal.aborted || !hasUpload(originKey, tempId)) return;
				const msg = formatChatErrorMessage(err, errorMessage(err, "附件上传失败"));
				keepSlot = queue.replaceUpload(undefined, { id: tempId, key: originKey, file, name, kind, size: file.size, message: msg });
				if (!mountedRef.current || draftKeyRef.current !== originKey) showToast({ message: `${name}：${msg}`, tone: "danger" });
			} finally {
				revokeLocalBlobUrl(localBlobUrl);
				const active = activeImages.get(tempId);
				if (!thumbnail || active?.controller === controller) {
					activeImages.delete(tempId);
					queue.untrackUpload(tempId, originKey, !controller.signal.aborted);
					releaseUpload(originKey, tempId, keepSlot);
				}
			}
		};
		await Promise.all(uploads.map(upload));
	}, [draftKeyRef, queue, sessionOpts?.fetchImpl]);

	const handleRemoveAttachment = useCallback((id: string) => {
		const old = readDraftAttachments(draftKey).find(a => a.id === id);
		queue.untrackUpload(id, draftKey, false); releaseUpload(draftKey, id); refreshUploads(); removePersisted(id);
		if (old?.kind === "image") withCropStore(store => store.releaseComposerImages([old], readDraftAttachments(draftKey)));
		const s = readDraftState(draftKey);
		if (s.pending?.length) writeDraftState(draftKey, { text: s.text, choices: s.choices, quote: s.quote });
	}, [draftKey, queue, refreshUploads, removePersisted]);
	const handleReplaceAttachment = useCallback(async (id: string, file: File) => {
		const key = draftKeyRef.current, epoch = uploadEpochRef.current;
		const { replaceCroppedAttachment } = await import("./replace-cropped-attachment.ts");
		return replaceCroppedAttachment(key, id, file, {
			current: () => mountedRef.current && draftKeyRef.current === key && uploadEpochRef.current === epoch,
			source: activeImages.get(id)?.file, upload: handleUploadFiles, newAttachmentId,
		});
	}, [draftKeyRef, handleUploadFiles]);
	const clearComposer = useCallback(() => {
		const prevAttachments = readDraftAttachments(draftKey);
		clearDraftStore();
		for (const u of localUploads(draftKey)) { queue.untrackUpload(u.id, draftKey, false); releaseUpload(draftKey, u.id); }
		for (const u of queue.readUploads()) if (u.key === draftKey && queue.replaceUpload(u)) releaseUpload(draftKey, u.id);
		clearPersisted();
		if (prevAttachments.length) withCropStore(store => store.releaseComposerImages(prevAttachments, readDraftAttachments(draftKey)));
		refreshUploads();
	}, [clearDraftStore, clearPersisted, draftKey, queue, refreshUploads]);

	// Normal sends and retries must both check storage while cross-tab events are queued.
	const readCurrentDraft = useCallback((reportConflict: boolean) => {
		if (draftKeyRef.current !== draftKey) return null;
		if (localUploads(draftKey).length) { refreshUploads(); return null; }
		const state = readDraftState(draftKey);
		if (!remoteUploads(draftKey).length && state.text === draft && JSON.stringify(state.quote) === JSON.stringify(quote)
			&& JSON.stringify(readDraftAttachments(draftKey)) === JSON.stringify(persistedAttachments)) return state;
		refreshDraft(); refreshAttachments(); refreshUploads();
		if (reportConflict) setError("其他页面更新了草稿，请确认正文、引用和附件后再发送。");
		return null;
	}, [draft, draftKey, draftKeyRef, persistedAttachments, quote, refreshAttachments, refreshDraft, refreshUploads, setError]);

	const prepareSend = useCallback((cmidPrefix: string): PreparedSend | null => {
		if (queue.hasFailedUploads(draftKey)) return null;
		const state = readCurrentDraft(true);
		if (!state) return null;
		const rawBody = [draft.trim(), formatAttachmentsMarkdown(attachments)].filter(Boolean).join("\n\n");
		if (!rawBody) return null;
		restoredSegmentsByKey.delete(draftKey);
		if (failedSend) queue.replace(failedSend);
		setError(null);
		const reused = reusablePendingCmid(state, persistedAttachments);
		const snapshot: PreparedSend = { dbEpoch: store.dbEpoch, draftKey, draftText: draft, choices: state.choices, draftVersion: getDraftVersion(draftKey), attachments: persistedAttachments, quote, body: formatQuotedMessage(quote, rawBody), cmid: reused ?? createMutationId(cmidPrefix), sendSeq: nextSendSeq(), ...(reused ? { reused: true } : {}) };
		clearPersisted();
		return snapshot;
	}, [attachments, clearPersisted, draft, draftKey, failedSend, persistedAttachments, queue, quote, readCurrentDraft, setError, store]);

	const preserveSeparateSend = useCallback((snapshot: DraftSendSnapshot, extra: TExtra, message: string) => {
		const failure: FailedSend<TExtra> = { snapshot, extra, restored: { textMode: "separate" }, message };
		queue.replace(undefined, failure); return failure;
	}, [queue]);

	const recoverFailedSend = useCallback((snapshot: DraftSendSnapshot, extra: TExtra, err: unknown, fallback: string) => {
		const restored = restoreDraftSnapshot(snapshot, extra.cmid), message = formatChatErrorMessage(err, restored.textMode === "separate" ? "发送失败" : fallback);
		const failure: FailedSend<TExtra> = { snapshot, extra, restored, message, ...(isTransientConnectionError(err) ? { transient: true } : {}) };
		const previous = restored.textMode === "separate" ? undefined : queue.read().find(f => f.snapshot.draftKey === snapshot.draftKey && f.restored.textMode !== "separate");
		queue.replace(previous, failure); if (!mountedRef.current || draftKeyRef.current !== snapshot.draftKey) showToast({ message, tone: "danger" }); return failure;
	}, [draftKeyRef, queue]);

	const restored = failedSend?.restored, staleRetry = failedSend && restored && restored.textMode !== "separate" && (
		restored.restoredDraftVersion !== getDraftVersion(draftKey) || restored.restoredDraftText !== draft || restored.restoredText.trim() !== failedSend.snapshot.draftText.trim()
		|| JSON.stringify(failedSend.snapshot.quote) !== JSON.stringify(quote) || JSON.stringify(restored.restoredAttachments) !== JSON.stringify(attachments));
	useEffect(() => { if (staleRetry) queue.replace(failedSend); }, [staleRetry, queue, failedSend]);

	const handleQuoteMessage = useCallback((next: DraftQuote) => {
		if (draftKeyRef.current !== draftKey) return;
		const scoped = { ...next, scopeKey: draftKey };
		if (failedSend?.snapshot.quote && !staleRetry && failedSend.restored.textMode === "exact") {
			if (!isSameQuote(scoped, quote) && readCurrentDraft(true) && queue.replace(failedSend, { ...failedSend, restored: { textMode: "separate" } })) { writeDraftState(draftKey, { text: "", choices: [], quote: scoped }); clearPersisted(); }
		} else setQuote(scoped);
		textareaRef.current?.focus();
	}, [clearPersisted, draftKey, draftKeyRef, failedSend, queue, quote, readCurrentDraft, setQuote, staleRetry, textareaRef]);

	const takeRetryTarget = useCallback((cmid: string, rotatePrefix?: string) => {
		const target = failures.find(f => f.extra.cmid === cmid);
		if (!target || draftKeyRef.current !== draftKey || !queue.replace(target)) return null;
		setError(null);
		if (target.restored.textMode !== "separate" && (staleRetry || !readCurrentDraft(false))) return null;
		clearRestoredDraftOnRetry(draftKey, target.restored);
		const nextCmid = rotatePrefix && (target.cancelled || cancellingDraftCmids.has(cmid)) ? createMutationId(rotatePrefix) : cmid;
		if (nextCmid !== cmid) clearLateEcho(cmid);
		return nextCmid === cmid ? target : { ...target, extra: { ...target.extra, cmid: nextCmid } };
	}, [clearLateEcho, draftKey, draftKeyRef, failures, queue, readCurrentDraft, setError, staleRetry]);

	const stopTurn = useCallback(async (opts: {
		cancelInflight?: () => readonly InflightSend<TExtra>[]; actorId?: string; issueId?: string | null; needsServerInterrupt: boolean; throughInboxSeq?: number; slowOnly?: boolean;
		liveLane: LiveLaneStore; fetchImpl?: typeof fetch; onRollbackOptimistic: (cmid: string) => void;
		onCancelledEntry?: (entry: InflightSend<TExtra>, restored: RestoreDraftResult, failure?: FailedSend<TExtra>) => void;
		onConfirmedCancel?: (cmids: readonly string[]) => void; onUnconfirmedCancel?: (cmids: readonly string[]) => void;
		localSendOnly?: boolean; workerOnly?: boolean; onLocalCancelled?: () => void; onQueueCancelled?: () => void; onInterrupted?: () => void; onNoActiveTurn?: () => void; onStoppedActors?: (ids: string[]) => void;
	}) => {
		const originKey = draftKey, slow = Boolean(opts.slowOnly);
		if (!slow) { if (stoppingKeysRef.current.has(originKey)) return; stoppingKeysRef.current.add(originKey); setStoppingByKey((prev) => (prev[originKey] ? prev : { ...prev, [originKey]: true })); }
		const isCurrent = () => mountedRef.current && draftKeyRef.current === originKey;
		let cancelledIds: string[] = [];
		const releaseCancelling = () => { for (const id of cancelledIds) { cancellingDraftCmids.delete(id); sessionCancellingRef.current.delete(id); } };
		try {
			const onEntry = (entry: InflightSend<TExtra>, res: RestoreDraftResult, failure?: FailedSend<TExtra>) => {
				if (entry.dispatched !== false && (mountedRef.current || failure)) watchLateEcho(entry.extra, entry, res, failure);
				opts.onCancelledEntry?.(entry, res, failure);
			};
			const { clientMutationIds, cancelledCount, separate } = cancelScopedInflightSends(opts.cancelInflight?.() ?? [], opts.onRollbackOptimistic, queue, onEntry, slow ? "前一条消息已取消，此条已暂停发送" : "已取消发送");
			cancelledIds = clientMutationIds; for (const id of cancelledIds) sessionCancellingRef.current.add(id);
			if (slow && !cancelledCount) return;
			const cancelMessage = separate ? "已取消发送，保留了当前草稿" : "已取消发送，草稿已恢复";
			if (cancelledCount) opts.onLocalCancelled?.();
			if (slow && cancelledCount > 1) showToast({ message: "已取消发送，队列中的消息已按顺序恢复到草稿", tone: "neutral" });
			if (!opts.needsServerInterrupt && (opts.localSendOnly || !clientMutationIds.length)) {
				releaseCancelling();
				if (cancelledCount && !slow) showToast({ message: cancelMessage, tone: "neutral" });
				return;
			}
			// Aborting fetch cannot retract a POST that already reached the server.
			const outcome = !opts.actorId ? "no_active_turn" : opts.workerOnly
				? await stopOrInterruptActor(opts.actorId, { mode: "issue_workers", lane: opts.liveLane, issueId: opts.issueId, fetchImpl: opts.fetchImpl, onStoppedActors: opts.onStoppedActors })
				: await stopOrInterruptActor(opts.actorId, { mode: "interrupt", lane: opts.liveLane, issueId: opts.issueId, fetchImpl: opts.fetchImpl, throughInboxSeq: opts.throughInboxSeq, clientMutationIds, onlyInflight: !opts.needsServerInterrupt });
			releaseCancelling();
			const inactive = outcome === "no_active_turn";
			if (clientMutationIds.length) {
				if (!inactive) { queue.confirmCancelled(originKey, clientMutationIds); settleCancelEchoes(originKey, clientMutationIds, true); opts.onConfirmedCancel?.(clientMutationIds); }
				else { settleCancelEchoes(originKey, clientMutationIds, false); opts.onUnconfirmedCancel?.(clientMutationIds); }
			}
			// An interrupted active turn leaves its queued follow-ups intact.
			if (opts.needsServerInterrupt && opts.throughInboxSeq && outcome === "cancelled") opts.onQueueCancelled?.();
			if (inactive) opts.onNoActiveTurn?.(); else opts.onInterrupted?.();
			if (!slow) {
				if (isCurrent()) setErrorState(prev => prev === errorState ? null : prev);
				const message = inactive ? (opts.workerOnly ? "当前没有运行中的后台任务" : "当前没有活跃回复，已结束等待")
					: cancelledCount ? cancelMessage
					: outcome === "cancelled" ? "已取消排队中的消息" : opts.workerOnly ? "已停止本工单后台任务" : "已停止当前回复";
				showToast({ message, tone: "neutral" });
			}
		} catch (err) {
			releaseCancelling();
			if (cancelledIds.length) { settleCancelEchoes(originKey, cancelledIds, false); opts.onUnconfirmedCancel?.(cancelledIds); }
			if (err instanceof ApiError && err.status === 404) opts.onNoActiveTurn?.();
			const msg = formatStopErrorMessage(err);
			if (isCurrent()) setErrorState(prev => prev === errorState ? { key: originKey, message: msg, ...(isTransientConnectionError(err) ? { transient: true } : {}) } : prev);
			else showToast({ message: msg, tone: "danger" });
		} finally {
			releaseCancelling();
			if (!slow) { stoppingKeysRef.current.delete(originKey); if (mountedRef.current) setStoppingByKey((prev) => (originKey in prev ? withoutKey(prev, originKey) : prev)); }
		}
	}, [draftKey, draftKeyRef, errorState, queue, settleCancelEchoes, watchLateEcho]);

	const composerProps = {
		textareaRef, draft, draftMemoryOnly: memoryOnly, error: error?.message ?? null, stopping: stoppingTurn,
		failedSends: [
			...failedUploads.map(u => ({
				id: u.id, blocksSend: true, quote: null, preview: "",
				message: u.file ? `${u.name}：${u.message}` : `${u.name}（${[u.kind === "image" ? "图片" : "文件", u.size ? `${Math.max(1, Math.round(u.size / 1024))} KB` : ""].filter(Boolean).join(" · ")}）：${u.message}（页面已刷新，请重新选择或移除）`,
				dismiss: () => { if (queue.replaceUpload(u)) releaseUpload(draftKey, u.id); },
				...(u.file ? { retry: () => { if (draftKeyRef.current === draftKey && queue.replaceUpload(u)) void handleUploadFiles([u.file!], u.id); } } : { reselect: true, retryLabel: "重新选择" }),
			})),
			...failures.map(f => ({ id: f.extra.cmid, message: f.message, quote: f.snapshot.quote, dismiss: () => queue.replace(f), preview: f.restored.textMode === "exact" ? "" : [f.snapshot.draftText, ...f.snapshot.attachments.map(a => a.name)].filter(Boolean).join("\n") })),
		],
		attachments, quote, onClearQuote: clearQuote, onJumpToQuote: handleJumpToQuote,
		onDraftChange: setDraft, onUploadFiles: handleUploadFiles, onRemoveAttachment: handleRemoveAttachment, onReplaceAttachment: handleReplaceAttachment,
	};

	return { composerProps, setError, failedSend, failures, deletedMessages, clearComposer, clearLateEcho, watchLateEcho, highlightedMessageId, quoteJump, handleQuoteMessage, mountedRef, draftKeyRef, prepareSend, preserveSeparateSend, recoverFailedSend, takeRetryTarget, stopTurn };
}

import { cancelAllUploads, dropUploadSlots, inUploadOrder } from "./draft-uploads.ts";
import { DRAFT_PREFIX, consumePendingDraftEcho, draftKeyForIssue, draftKeyForThread, dropPendingDraftCmid, flushDraftPersistence, getStorage, resetDraftMemory, writeStorage } from "./drafts.ts";
import { undoScheduler } from "./receipt-undo.ts";
import { pickString, subscribeByKey } from "./utils.ts";
/** Shared uploaded attachments (Layer 0, pure TS). */
export { readDraftQuote, writeDraftQuote, clearDraftQuote } from "./drafts.ts";

export interface DraftAttachment { id: string; kind: "image" | "file"; name: string; url: string; mime?: string; size?: number; }
type DraftAttachmentInput = Partial<DraftAttachment> & { uploading?: unknown };

const ATT_PREFIX = "leaf:draft-att:"; export const RETRY_PREFIX = "leaf:draft-retry:";
const mem = new Map<string, DraftAttachment[]>(), subs = new Map<string, Set<(next: DraftAttachment[]) => void>>(), resetSubs = new Set<() => void>(), suspendSubs = new Set<() => void>(), restoredSeqByKey = new Map<string, Map<string, number>>();
export { dropPendingDraftCmid }; export const cancellingDraftCmids = new Set<string>();
export let draftResetEpoch = 0;
export const onWorkspaceDraftsReset = (fn: () => void) => { resetSubs.add(fn); return () => { resetSubs.delete(fn); }; };
export const onWorkspaceDraftsSuspend = (fn: () => void) => { suspendSubs.add(fn); return () => { suspendSubs.delete(fn); }; };
const notify = (k: string, v: DraftAttachment[]) => { for (const fn of subs.get(k) ?? []) fn([...v]); };
let listening = false;
function pruneRestoredSeq(k: string, current: readonly DraftAttachment[]): void {
	const seqs = restoredSeqByKey.get(k);
	if (!seqs) return;
	const ids = new Set(current.map((a) => a.id));
	for (const id of seqs.keys()) if (!ids.has(id)) seqs.delete(id);
	if (seqs.size === 0) restoredSeqByKey.delete(k);
}
export function resetWorkspaceDrafts(clearStorage: boolean) {
	if (clearStorage) try { for (const key of Object.keys(getStorage() ?? {})) if (key.startsWith(DRAFT_PREFIX) || key.startsWith(ATT_PREFIX) || key.startsWith(RETRY_PREFIX) || key.startsWith("leaf:upload:")) writeStorage(key, ""); } catch { /* Storage may be disabled. */ }
	draftResetEpoch += 1; cancellingDraftCmids.clear(); undoScheduler.discardAll(); cancelAllUploads(); resetDraftMemory(); mem.clear(); restoredSeqByKey.clear();
	for (const key of subs.keys()) notify(key, readRaw(key));
	for (const fn of resetSubs) fn();
}
export function suspendWorkspaceDrafts() {
	for (const pending of [...undoScheduler.getPending()]) undoScheduler.cancel(pending.id);
	for (const fn of [...suspendSubs]) fn();
	cancelAllUploads(); flushDraftPersistence(); resetDraftMemory({ preserveMemoryDrafts: true });
	for (const key of subs.keys()) notify(key, readRaw(key));
}
export function hasPersistedWorkspaceDrafts(): boolean {
	try {
		const s = getStorage();
		if (!s) return false;
		for (const key of Object.keys(s)) {
			if (((key.startsWith(DRAFT_PREFIX) && !key.startsWith("leaf:draft:port:")) || key.startsWith(ATT_PREFIX) || key.startsWith(RETRY_PREFIX)) && s.getItem(key)) return true;
		}
	} catch { /* Storage may be disabled. */ }
	return false;
}
export function sanitizeAttachments(raw: unknown): DraftAttachment[] {
	if (!Array.isArray(raw)) return [];
	const out: DraftAttachment[] = [], seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>, id = pickString(r.id), name = pickString(r.name), url = pickString(r.url), kind = r.kind === "image" || r.kind === "file" ? r.kind : null;
		if (r.uploading === true || !id || !kind || !name || !url || !/^\/api\/(?:files|images)\/[^/\s]+$/.test(url) || seen.has(id)) continue;
		seen.add(id);
		const mime = pickString(r.mime), size = typeof r.size === "number" && Number.isFinite(r.size) && r.size >= 0 ? r.size : undefined;
		out.push({ id, kind, name, url, ...(mime ? { mime } : {}), ...(size !== undefined ? { size } : {}) });
	}
	return out;
}
function readRaw(k: string): DraftAttachment[] {
	if (mem.has(k)) return mem.get(k)!;
	const s = getStorage(), sk = `${ATT_PREFIX}${k}`;
	if (!s) return [];
	try {
		const raw = s.getItem(sk);
		if (raw === null) return [];
		const clean = sanitizeAttachments(JSON.parse(raw));
		try { if (clean.length === 0) s.removeItem(sk); else { const ser = JSON.stringify(clean); if (ser !== raw) s.setItem(sk, ser); } } catch { /* quota */ }
		return clean;
	} catch { try { s.removeItem(sk); } catch { /* ignore */ } return []; }
}
function ensureListening(): void {
	if (listening || typeof window === "undefined") return;
	listening = true;
	window.addEventListener("storage", (event) => {
		if (event.storageArea && event.storageArea !== getStorage()) return;
		if (event.key === null) { mem.clear(); restoredSeqByKey.clear(); for (const key of subs.keys()) notify(key, readRaw(key)); }
		else if (event.key.startsWith(ATT_PREFIX)) { const key = event.key.slice(ATT_PREFIX.length); mem.delete(key); const next = readRaw(key); pruneRestoredSeq(key, next); if (subs.has(key)) notify(key, next); }
	});
}
function writeRaw(k: string, raw: unknown): boolean {
	ensureListening();
	const clean = sanitizeAttachments(raw);
	if (clean.length === 0) return clearDraftAttachments(k);
	const s = getStorage(), sk = `${ATT_PREFIX}${k}`;
	let ok = false;
	if (s) { try { s.setItem(sk, JSON.stringify(clean)); mem.delete(k); ok = true; } catch { mem.set(k, clean); try { s.removeItem(sk); } catch { /* ignore */ } } } else mem.set(k, clean);
	notify(k, clean);
	return ok;
}
export const readDraftAttachments = (draftKey: string): DraftAttachment[] => [...readRaw(draftKey)];
export function clearDraftAttachments(draftKey: string): boolean {
	const prev = readRaw(draftKey);
	if (prev.length) dropUploadSlots(draftKey, prev.map((a) => a.id));
	restoredSeqByKey.delete(draftKey); mem.delete(draftKey);
	const ok = writeStorage(ATT_PREFIX + draftKey, ""); notify(draftKey, []); return ok;
}
export const subscribeDraftAttachments = (draftKey: string, fn: (next: DraftAttachment[]) => void): (() => void) => { ensureListening(); return subscribeByKey(subs, draftKey, fn); };
export function appendDraftAttachments(draftKey: string, additions: readonly DraftAttachmentInput[]): boolean {
	const clean = sanitizeAttachments(additions);
	return clean.length > 0 ? writeRaw(draftKey, inUploadOrder(draftKey, [...readRaw(draftKey), ...clean])) : false;
}
export function restoreDraftAttachments(draftKey: string, additions: readonly DraftAttachmentInput[], sendSeq?: number): boolean {
	const cur = readRaw(draftKey), existingIds = new Set(cur.map((a) => a.id));
	const clean = sanitizeAttachments(additions).filter((a) => !existingIds.has(a.id));
	if (clean.length === 0) return false;
	dropUploadSlots(draftKey, clean.map((a) => a.id));
	pruneRestoredSeq(draftKey, cur);
	const seqs = restoredSeqByKey.get(draftKey), incomingSeq = sendSeq ?? Number.NEGATIVE_INFINITY;
	const insertIdx = cur.findIndex((a) => (seqs?.get(a.id) ?? Number.POSITIVE_INFINITY) > incomingSeq);
	const merged = insertIdx === -1 ? [...cur, ...clean] : [...cur.slice(0, insertIdx), ...clean, ...cur.slice(insertIdx)];
	if (sendSeq !== undefined && Number.isFinite(sendSeq)) {
		const nextSeqs = seqs ?? new Map<string, number>();
		for (const a of clean) nextSeqs.set(a.id, sendSeq);
		restoredSeqByKey.set(draftKey, nextSeqs);
	}
	return writeRaw(draftKey, inUploadOrder(draftKey, merged));
}
export function removeDraftAttachment(draftKey: string, attachmentId: string): boolean {
	const cur = readRaw(draftKey), next = cur.filter((a) => a.id !== attachmentId);
	if (next.length === cur.length) return false;
	dropUploadSlots(draftKey, [attachmentId]);
	const seqs = restoredSeqByKey.get(draftKey);
	if (seqs) { seqs.delete(attachmentId); if (seqs.size === 0) restoredSeqByKey.delete(draftKey); }
	return writeRaw(draftKey, next);
}
export function replaceDraftAttachment(draftKey: string, attachmentId: string, replacement: DraftAttachmentInput): boolean {
	const [clean] = sanitizeAttachments([{ ...replacement, id: attachmentId }]);
	if (!clean) return false;
	const current = readDraftAttachments(draftKey), index = current.findIndex(a => a.id === attachmentId);
	if (index < 0) return false;
	current[index] = clean;
	return writeRaw(draftKey, current);
}
export function reconcilePendingDraftEcho(key: string, cmid: string): boolean {
	if (cancellingDraftCmids.has(cmid)) return false;
	const attachmentIds = cmid ? consumePendingDraftEcho(key, cmid) : null;
	if (!attachmentIds) return false;
	for (const id of attachmentIds) removeDraftAttachment(key, id);
	return true;
}
export function reconcileMessageDraftEcho(msg: { role?: string; pending?: boolean; clientMutationId?: string; issueId?: string | null; threadId?: string }): boolean {
	if (msg.role !== "user" || msg.pending || !msg.clientMutationId) return false;
	const issueId = msg.issueId || (msg.threadId?.startsWith("issue:") ? msg.threadId.slice(6) : null);
	return reconcilePendingDraftEcho(issueId ? draftKeyForIssue(issueId) : draftKeyForThread(msg.threadId || "main"), msg.clientMutationId);
}

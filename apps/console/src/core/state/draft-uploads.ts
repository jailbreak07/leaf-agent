import type { DraftAttachment } from "./draft-attachments.ts";
import { readStorage, writeStorage } from "./drafts.ts";
import { listenWindow, subscribeByKey } from "./utils.ts";

interface UploadMeta extends DraftAttachment { uploading: true; }

// Per-file leases survive remounts. A NUL separates expiry from the filename (legacy values lack it).
const UPLOAD_TTL_MS = 120_000;
const prefix = (key: string) => `leaf:upload:${encodeURIComponent(key)}:`;
const local = new Map<string, { key: string; controller: AbortController; memoryOnly: boolean; meta: UploadMeta }>();
const localListeners = new Map<string, Set<() => void>>();

// Retain completed slots until active and retryable uploads for the draft settle, even across composer remounts.
let nextSlot = 0;
const slotsByDraft = new Map<string, Map<string, number>>(), retainedSlotsByDraft = new Map<string, Set<string>>();
const pruneDraftSlots = (key: string) => { if (![...local.values()].some((u) => u.key === key) && !retainedSlotsByDraft.get(key)?.size) { slotsByDraft.delete(key); retainedSlotsByDraft.delete(key); } };
export function dropUploadSlots(key: string, ids: readonly string[]): void {
	const slots = slotsByDraft.get(key);
	if (!slots) return;
	const retained = retainedSlotsByDraft.get(key);
	for (const id of ids) if (local.get(id)?.key !== key && !retained?.has(id)) slots.delete(id);
	pruneDraftSlots(key);
}
export function inUploadOrder<T extends { id: string }>(key: string, attachments: T[]): T[] {
	const slots = slotsByDraft.get(key);
	if (!slots) return attachments;
	// Leave other tabs' attachments and restored drafts in place.
	const ordered = attachments.filter((a) => slots.has(a.id)).sort((a, b) => slots.get(a.id)! - slots.get(b.id)!);
	let next = 0;
	return attachments.map((a) => slots.has(a.id) ? ordered[next++]! : a);
}

function notifyLocal(key: string): void { for (const fn of [...(localListeners.get(key) ?? [])]) fn(); }

// Component unmounts keep the queue alive. Leaving the document ends it.
export function cancelAllUploads() { for (const [id, entry] of [...local]) releaseUpload(entry.key, id); slotsByDraft.clear(); retainedSlotsByDraft.clear(); }
const releaseOnExit = (event: PageTransitionEvent) => { if (!event.persisted) cancelAllUploads(); };

export function reserveUpload(key: string, id: string, name: string, meta?: Partial<Omit<DraftAttachment, "id" | "name">>): AbortController {
	const renew = () => writeStorage(prefix(key) + id, `${Date.now() + UPLOAD_TTL_MS}\0${name}`);
	if (!local.size) window.addEventListener("pagehide", releaseOnExit);
	const slots = slotsByDraft.get(key) ?? new Map<string, number>();
	if (!slots.has(id)) slots.set(id, ++nextSlot);
	slotsByDraft.set(key, slots);
	retainedSlotsByDraft.get(key)?.delete(id);
	const controller = new AbortController();
	const entry = { key, controller, memoryOnly: !renew(), meta: { ...meta, id, name, kind: meta?.kind ?? "file", url: meta?.url ?? "", uploading: true } satisfies UploadMeta };
	local.set(id, entry);
	const heartbeat = window.setInterval(() => {
		if (!hasUpload(key, id)) releaseUpload(key, id);
		else entry.memoryOnly = !renew();
	}, UPLOAD_TTL_MS / 4);
	controller.signal.addEventListener("abort", () => window.clearInterval(heartbeat), { once: true });
	notifyLocal(key);
	return controller;
}

export const localUploads = (key: string) => [...local.values()].filter(e => e.key === key).map(e => e.meta);

function readLease(entry: string) {
	const raw = readStorage(entry);
	if (raw === null) return;
	const [expiry, name] = raw.split("\0");
	const expiresAt = Number(expiry), now = Date.now();
	if (name && expiresAt > now && expiresAt <= now + UPLOAD_TTL_MS) return { name, expiresAt };
	// Avoid removing a renewal observed since the initial read.
	if (readStorage(entry) === raw) writeStorage(entry, "");
}
export const hasUpload = (key: string, id: string) => {
	const entry = local.get(id);
	return (entry?.key === key && entry.memoryOnly) || Boolean(readLease(prefix(key) + id));
};

export function releaseUpload(key: string, id: string, retainSlot = false): void {
	const entry = local.get(id);
	if (retainSlot && slotsByDraft.get(key)?.has(id)) (retainedSlotsByDraft.get(key) ?? retainedSlotsByDraft.set(key, new Set()).get(key)!).add(id);
	else retainedSlotsByDraft.get(key)?.delete(id);
	if (entry) {
		local.delete(id);
		if (!local.size) window.removeEventListener("pagehide", releaseOnExit);
		entry.controller.abort();
	}
	pruneDraftSlots(key);
	writeStorage(prefix(key) + id, "");
	if (entry) notifyLocal(key);
}

export function remoteUploads(key: string) {
	const start = prefix(key);
	const pending: (UploadMeta & { remote: true; expiresAt: number })[] = [];
	try {
		for (const entry of Object.keys(globalThis.localStorage)) {
			if (!entry.startsWith(start)) continue;
			const id = entry.slice(start.length);
			if (local.has(id)) continue;
			const lease = readLease(entry);
			if (lease) pending.push({ id, ...lease, kind: "file", url: "", uploading: true, remote: true });
		}
	} catch { /* Storage is unavailable. */ }
	return pending;
}

export function subscribeUploads(key: string, refresh: () => void) {
	const start = prefix(key);
	const unsubLocal = subscribeByKey(localListeners, key, refresh);
	const unsubStorage = listenWindow("storage", event => {
		if (event.key !== null && !event.key.startsWith(start)) return;
		for (const [id, entry] of [...local]) if (entry.key === key && !hasUpload(key, id)) releaseUpload(key, id);
		refresh();
	});
	return () => { unsubLocal(); unsubStorage(); };
}

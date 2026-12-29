import { detectAccidentalSecret } from "@/core/security/secret-detect.ts";
import { RETRY_PREFIX } from "@/core/state/draft-attachments.ts";
import { readStorage, writeStorage } from "@/core/state/drafts.ts";
import { pickString } from "@/core/state/utils.ts";

const KB_META_KEY = `${RETRY_PREFIX}kanban-create`;
export interface PersistedCreateFailed {
	id: string; kind: "image" | "file"; name: string; mime?: string; size?: number; error: string;
}
interface PersistedCreateMeta { priority?: number; failedUploads?: PersistedCreateFailed[]; }

export function readCreateMeta(): PersistedCreateMeta {
	const raw = readStorage(KB_META_KEY);
	if (!raw) return {};
	if (detectAccidentalSecret(raw)) {
		writeStorage(KB_META_KEY, "");
		return {};
	}
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			writeStorage(KB_META_KEY, "");
			return {};
		}
		const priority =
			typeof parsed.priority === "number" && [0, 1, 2, 3].includes(parsed.priority) ? parsed.priority : undefined;
		const seen = new Set<string>(),
			failedUploads: PersistedCreateFailed[] = [];
		for (const item of Array.isArray(parsed.failedUploads) ? parsed.failedUploads : []) {
			if (!item || typeof item !== "object") continue;
			const f = item as Record<string, unknown>,
				id = pickString(f.id),
				name = pickString(f.name),
				err = pickString(f.error);
			const kind = f.kind === "image" || f.kind === "file" ? f.kind : null;
			if (!id || !name || !err || !kind || seen.has(id) || detectAccidentalSecret(name) || detectAccidentalSecret(err))
				continue;
			seen.add(id);
			const mime = pickString(f.mime),
				size = typeof f.size === "number" && Number.isFinite(f.size) && f.size >= 0 ? f.size : undefined;
			failedUploads.push({
				id, kind, name,
				...(mime ? { mime } : {}),
				...(size !== undefined ? { size } : {}), error: err,
			});
		}
		return { ...(priority !== undefined ? { priority } : {}), ...(failedUploads.length ? { failedUploads } : {}) };
	} catch {
		writeStorage(KB_META_KEY, "");
		return {};
	}
}
export function writeCreateMeta(meta: PersistedCreateMeta): void {
	const priority =
		typeof meta.priority === "number" && meta.priority !== 2 && [0, 1, 2, 3].includes(meta.priority)
			? meta.priority
			: undefined;
	const failedUploads = (meta.failedUploads ?? []).filter(
		(f) => !detectAccidentalSecret(f.name) && !detectAccidentalSecret(f.error),
	);
	if (priority === undefined && !failedUploads.length) {
		writeStorage(KB_META_KEY, "");
		return;
	}
	const raw = JSON.stringify({
		...(priority !== undefined ? { priority } : {}),
		...(failedUploads.length ? { failedUploads } : {}),
	});
	writeStorage(KB_META_KEY, detectAccidentalSecret(raw) ? "" : raw);
}

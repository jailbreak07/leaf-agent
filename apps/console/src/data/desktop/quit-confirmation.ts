export const QUIT_CONFIRMATION_EVENT_CHANNEL = "leaf-desktop://quit-confirmation-needed";

export interface NativeQuitConfirmationPayload {
	activeTaskCount: number | null;
	unknown: boolean;
	source?: "tray" | "native_quit" | "window_close" | string;
	message?: string | null;
}

export function normalizeQuitPayload(raw: unknown): NativeQuitConfirmationPayload | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const countRaw = rec.activeTaskCount;
	const activeTaskCount =
		typeof countRaw === "number" && Number.isSafeInteger(countRaw) && countRaw >= 0
			? countRaw
			: null;
	const unknown = rec.unknown === true || activeTaskCount === null;
	// Only the host can authorize exit. An idle event requires no prompt or reply.
	if (!unknown && activeTaskCount === 0) return null;
	const source = typeof rec.source === "string" && rec.source.trim() ? rec.source.trim() : undefined;
	const message = typeof rec.message === "string" && rec.message.trim() ? rec.message.trim() : null;
	return { activeTaskCount, unknown, source, message };
}

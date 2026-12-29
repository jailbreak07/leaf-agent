/** Small, locale-aware formatters shared by the desktop components (zh-CN first, tabular digits). */

/** Compare both dates in the selected time zone, including around midnight. */
export function formatClock(value: string | number, timeZone?: string, now = Date.now()): string {
	const ts = new Date(value).getTime();
	if (!(ts > 0)) return "--:--";
	const clock = new Intl.DateTimeFormat("zh-CN", {
		timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
	});
	const parts = (at: number) => Object.fromEntries(clock.formatToParts(at).map(p => [p.type, p.value]));
	const d = parts(ts), today = parts(now);
	const time = `${d.hour}:${d.minute}`;
	if (d.year === today.year && d.month === today.month && d.day === today.day) return time;
	return `${d.year === today.year ? "" : d.year + "-"}${d.month}-${d.day} ${time}`;
}

/** Collapse $HOME-like prefixes so paths read calmly: /Users/ada/code/x → ~/code/x, C:\Users\ada\code\x → ~\code\x. */
export function tildePath(path: string): string {
	if (/^[A-Za-z]:\\Users\\[^\\]+/i.test(path)) {
		return path.replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~");
	}
	return path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

/** Prefix numeric/semver versions with "v" while keeping non-numeric strings (e.g. "codex-cli 0.179.0" or "v1.2.3") untouched. */
export function formatDisplayVersion(raw: string | null | undefined): string | null {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed) return null;
	return /^\d/.test(trimmed) ? `v${trimmed}` : trimmed;
}

export function cx(...parts: ReadonlyArray<string | false | null | undefined>): string {
	return parts.filter(Boolean).join(" ");
}

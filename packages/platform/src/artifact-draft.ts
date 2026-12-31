// Shared by the Console and the trusted standalone host. Keep the factory self-contained:
// Gateway embeds the stripped function in its nonced script. Nothing here runs inside the artifact.
export interface DraftQuote { scopeKey: string; sourceScopeKey?: string; sourceMessageId: string; sourceSeq?: number; authorLabel: string; excerpt: string; }
export interface DraftChoice { sourceId: string; group: string; itemId: string; mountId?: string; start: number; text: string; }

/** A lightweight, client-owned review note attached to a text or diff range. */
export interface DraftAnnotation {
	readonly id: string;
	readonly sourceId: string;
	readonly title: string;
	readonly kind: "text" | "diff";
	readonly quote: string;
	readonly beforeText?: string;
	readonly afterText?: string;
	readonly lineStart?: number;
	readonly lineEnd?: number;
	readonly comment: string;
}

interface PendingDraftSend { cmid: string; text: string; quoteId?: string; quoteExcerpt?: string; attachmentIds?: string[]; reusable?: boolean; }
export interface DraftState { text: string; choices: DraftChoice[]; quote: DraftQuote | null; pending?: PendingDraftSend[]; annotations?: DraftAnnotation[]; }

export function createArtifactDraftTools() {
	const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
		["PEM 私钥", /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----/i],
		["API Key (sk-)", /(?<![A-Za-z0-9_-])sk-(?:ant-(?:api\d{2}-)?[A-Za-z0-9_-]{12,}|(?:proj|svcacct|admin|live|test|org)-[A-Za-z0-9_]{12,}|[A-Za-z0-9]{20,})(?![A-Za-z0-9])/],
		["AWS Access Key", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/],
		["阿里云 AccessKey", /(?<![A-Za-z0-9])LTAI[A-Za-z0-9]{12,}(?![A-Za-z0-9])/],
		["GitHub Token", /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{16,})/],
		["Slack Token", /(?<![A-Za-z0-9])xox[bpasr]-[A-Za-z0-9-]{8,}/],
		["Google OAuth Token", /(?<![A-Za-z0-9])ya29\.[A-Za-z0-9._-]{16,}/],
		["Google API Key", /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{12,}/],
		["Bearer Token", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9._~+/=-])/],
		["含密码的连接串", /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|https?|ftp|sftp):\/\/[^/\s:@]{1,64}:[^/\s@]{4,}@[^\s/]+/i],
		["密钥环境变量赋值", /\b[A-Za-z0-9_]*(?:_SECRET|_API_KEY|_ACCESS_KEY|_PRIVATE_KEY|_AUTH_TOKEN)\s*=\s*['"]?(?!\$\{)(?!<)(?!\[?REDACTED\]?)(?!your[-_])[A-Za-z0-9._~+/=-]{8,}['"]?/i],
	];

	function detectAccidentalSecret(text: string): string | null {
		if (!text) return null;
		for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) return label;
		return null;
	}

	const VOLATILE_SRC_PARAMS = /^(?:_|t|ts|v|nonce|reload|reloadNonce|mount|cb|cacheBust)$/i;
	const HOST_PATH_RE = /^([A-Za-z0-9._-]{2,}:~\/|~\/|[A-Za-z0-9._-]{2,}:\/)(.*)$/;
	const WIN_DRIVE_PATH_RE = /^([A-Za-z]):\/(.*)$/;

	function normalizeSourceQuery(rawQuery: string): string {
		if (!rawQuery) return "";
		try {
			const params = new URL("http://leaf.invalid/?" + rawQuery).searchParams;
			for (const name of Array.from(params.keys())) if (VOLATILE_SRC_PARAMS.test(name)) params.delete(name);
			params.sort();
			const query = params.toString();
			return query ? `?${query}` : "";
		} catch { return ""; }
	}

	function normalizePathSegments(rawPath: string): string {
		const out: string[] = [];
		for (const seg of rawPath.split("/")) {
			if (!seg || seg === ".") continue;
			if (seg === "..") { if (out.length) out.pop(); }
			else out.push(seg);
		}
		return out.join("/");
	}

	function normalizeArtifactSourceId(ref: string): string {
		const trimmed = ref.trim();
		if (!trimmed) return "";
		const noHash = trimmed.split("#", 1)[0]!;
		const qIdx = noHash.indexOf("?");
		const rawBase = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
		const rawQuery = qIdx >= 0 ? noHash.slice(qIdx + 1) : "";
		if (!/^https?:\/\//i.test(rawBase)) {
			const slashBase = rawBase.replace(/\\/g, "/");
			const winMatch = WIN_DRIVE_PATH_RE.exec(slashBase);
			if (winMatch) return `${winMatch[1]!.toUpperCase()}:/${normalizePathSegments(winMatch[2]!)}${normalizeSourceQuery(rawQuery)}`;
			const hostMatch = HOST_PATH_RE.exec(slashBase);
			if (hostMatch) return `${hostMatch[1]!}${normalizePathSegments(hostMatch[2]!)}${normalizeSourceQuery(rawQuery)}`;
		}
		try {
			const url = new URL(trimmed, "http://leaf.invalid");
			for (const name of Array.from(url.searchParams.keys())) if (VOLATILE_SRC_PARAMS.test(name)) url.searchParams.delete(name);
			url.searchParams.sort();
			const query = url.searchParams.toString();
			const origin = url.origin === "http://leaf.invalid" ? "" : url.origin === "null" ? url.protocol : url.origin;
			const pathname = !origin ? url.pathname.replace(/^\/deliverables\//, "deliverables/") : url.pathname;
			return `${origin}${pathname}${query ? `?${query}` : ""}`;
		} catch { return noHash; }
	}

	/** A single choice can only own complete lines at its recorded offset. */
	function intactAt(current: string, { start, text }: Pick<DraftChoice, "start" | "text">): boolean {
		const end = start + text.length;
		return text.length > 0 && start >= 0 && current.startsWith(text, start) &&
			(start === 0 || current[start - 1] === "\n") && (end === current.length || current[end] === "\n");
	}

	function findLineBlocks(current: string, text: string, from = 0, to = current.length): number[] {
		const hits: number[] = [];
		if (!text || from > to - text.length) return hits;
		for (let at = current.indexOf(text, from); at >= 0 && at + text.length <= to; at = current.indexOf(text, at + 1)) {
			if (intactAt(current, { start: at, text })) hits.push(at);
		}
		return hits;
	}

	/** Free-form blocks also support a unique match shifted by a typed prefix. */
	function locateUntouchedBlock(current: string, last: { start: number; text: string }): number | null {
		if (intactAt(current, last)) return last.start;
		const hits = findLineBlocks(current, last.text);
		return hits.length === 1 ? hits[0]! : null;
	}

	function lineBounds(lines: readonly string[], fromLine: number, toLine: number): { start: number; end: number } | null {
		if (fromLine >= toLine) return null;
		let start = 0;
		for (let i = 0; i < fromLine; i++) start += lines[i]!.length + 1;
		let end = start - 1;
		for (let i = fromLine; i < toLine; i++) end += lines[i]!.length + 1;
		return { start, end };
	}

	const originTexts = new WeakMap<object, string>();
	function isValidChoice(c: unknown): c is DraftChoice {
		if (!c || typeof c !== "object") return false;
		const r = c as DraftChoice;
		return typeof r.sourceId === "string" && typeof r.group === "string" && typeof r.itemId === "string" &&
			(r.mountId === undefined || typeof r.mountId === "string") &&
			Number.isSafeInteger(r.start) && r.start >= 0 && typeof r.text === "string" && r.text.length > 0;
	}
	function isValidAnnotation(a: unknown): a is DraftAnnotation {
		if (!a || typeof a !== "object") return false;
		const r = a as Partial<DraftAnnotation>;
		return typeof r.id === "string" && /^[\w:.-]{1,128}$/.test(r.id) &&
			typeof r.sourceId === "string" && r.sourceId.length <= 2048 &&
			typeof r.title === "string" && r.title.length <= 512 &&
			(r.kind === "text" || r.kind === "diff") && typeof r.quote === "string" && r.quote.length > 0 && r.quote.length <= 20_000 &&
			(r.beforeText === undefined || (typeof r.beforeText === "string" && r.beforeText.length <= 512)) &&
			(r.afterText === undefined || (typeof r.afterText === "string" && r.afterText.length <= 512)) &&
			(r.lineStart === undefined || (Number.isSafeInteger(r.lineStart) && r.lineStart > 0)) &&
			(r.lineEnd === undefined || (Number.isSafeInteger(r.lineEnd) && r.lineEnd >= (r.lineStart ?? 1))) &&
			typeof r.comment === "string" && r.comment.length > 0 && r.comment.length <= 20_000;
	}
	function sanitizeAnnotations(raw: unknown): DraftAnnotation[] {
		if (!Array.isArray(raw)) return [];
		const seen = new Set<string>(), out: DraftAnnotation[] = [];
		for (const item of raw) {
			if (!isValidAnnotation(item) || seen.has(item.id)) continue;
			seen.add(item.id);
			out.push({ id: item.id.trim(), sourceId: item.sourceId.trim(), title: item.title.trim(), kind: item.kind, quote: item.quote.trim(),
				...(item.beforeText?.trim() ? { beforeText: item.beforeText.trim() } : {}), ...(item.afterText?.trim() ? { afterText: item.afterText.trim() } : {}),
				...(item.lineStart !== undefined ? { lineStart: item.lineStart } : {}), ...(item.lineEnd !== undefined ? { lineEnd: item.lineEnd } : {}), comment: item.comment.trim() });
		}
		return out;
	}
	function overlaps(ranges: ReadonlyArray<readonly [number, number]>, start: number, end: number): boolean {
		return ranges.some(([a, b]) => start < b && a < end);
	}
	function nonOverlappingIn(text: string, choices: readonly DraftChoice[]): boolean {
		const seen: Array<[number, number]> = [];
		for (const c of choices) {
			const end = c.start + c.text.length;
			if (!intactAt(text, c) || overlaps(seen, c.start, end)) return false;
			seen.push([c.start, end]);
		}
		return true;
	}
	function rememberOrigin(choices: DraftChoice[], text: string): DraftChoice[] {
		originTexts.set(choices, text);
		for (const c of choices) originTexts.set(c, text);
		return choices;
	}
	function resolveOrigin(raw: readonly unknown[], choices: readonly DraftChoice[]): string | undefined {
		if (!choices.length) return undefined;
		const direct = raw.length === choices.length ? originTexts.get(raw) : undefined;
		if (direct !== undefined && nonOverlappingIn(direct, choices)) return direct;
		const shared = originTexts.get(choices[0]!);
		return shared !== undefined && choices.every(c => originTexts.get(c) === shared) && nonOverlappingIn(shared, choices) ? shared : undefined;
	}
	function cloneChoice(c: DraftChoice, start = c.start): DraftChoice {
		return { sourceId: c.sourceId, group: c.group, itemId: c.itemId, ...(c.mountId !== undefined ? { mountId: c.mountId } : {}), start, text: c.text };
	}

	function relocateChoices(text: string, rawChoices: readonly unknown[]): DraftChoice[] {
		if (!text || !Array.isArray(rawChoices) || !rawChoices.length) return [];
		const valid = rawChoices.filter(isValidChoice);
		if (!valid.length) return [];
		const prev = resolveOrigin(rawChoices, valid);
		if (prev === text) return valid.map(c => cloneChoice(c));

		const relocated = new Map<number, number>(), taken: Array<[number, number]> = [], prevTaken: Array<[number, number]> = [];
		const place = (idx: number, at: number) => {
			const c = valid[idx]!, end = at + c.text.length;
			if (!overlaps(taken, at, end) && intactAt(text, { start: at, text: c.text })) {
				taken.push([at, end]);
				prevTaken.push([c.start, c.start + c.text.length]);
				relocated.set(idx, at);
			}
		};

		let prevMid: { start: number; end: number } | null = null;
		let nextMid: { start: number; end: number } | null = { start: 0, end: text.length };

		if (prev !== undefined) {
			const pLines = prev.split("\n"), nLines = text.split("\n");
			let p = 0, s = 0;
			while (p < pLines.length && p < nLines.length && pLines[p] === nLines[p]) p++;
			while (p > 0) {
				const end = lineBounds(pLines, 0, p)!.end;
				if (valid.some(c => c.start <= end && c.start + c.text.length > end)) p--;
				else break;
			}
			while (s < pLines.length - p && s < nLines.length - p && pLines[pLines.length - 1 - s] === nLines[nLines.length - 1 - s]) s++;
			while (s > 0) {
				const start = lineBounds(pLines, pLines.length - s, pLines.length)!.start;
				if (valid.some(c => c.start < start && c.start + c.text.length >= start)) s--;
				else break;
			}
			const prefixEnd = p > 0 ? lineBounds(pLines, 0, p)!.end : -1;
			const suffixStart = s > 0 ? lineBounds(pLines, pLines.length - s, pLines.length)!.start : prev.length + 1;
			const delta = text.length - prev.length;
			for (let i = 0; i < valid.length; i++) {
				const c = valid[i]!;
				if (p > 0 && c.start + c.text.length <= prefixEnd) place(i, c.start);
				else if (s > 0 && c.start >= suffixStart) place(i, c.start + delta);
			}
			prevMid = lineBounds(pLines, p, pLines.length - s);
			nextMid = lineBounds(nLines, p, nLines.length - s);
		}

		const remaining = valid.map((_, i) => i).filter(i => !relocated.has(i));
		if (remaining.length && nextMid) {
			const groups = new Map<string, number[]>();
			for (const idx of remaining) {
				const key = valid[idx]!.text, list = groups.get(key);
				if (list) list.push(idx); else groups.set(key, [idx]);
			}
			const orderedGroups = Array.from(groups.entries()).sort((a, b) => b[0].length - a[0].length);
			for (const [blockText, indices] of orderedGroups) {
				indices.sort((a, b) => valid[a]!.start - valid[b]!.start);
				const hits = findLineBlocks(text, blockText, nextMid.start, nextMid.end)
					.filter(at => !overlaps(taken, at, at + blockText.length));
				if (prev !== undefined && prevMid) {
					const prevHits = findLineBlocks(prev, blockText, prevMid.start, prevMid.end)
						.filter(at => !overlaps(prevTaken, at, at + blockText.length));
					if (hits.length === prevHits.length) {
						for (const idx of indices) {
							const rank = prevHits.indexOf(valid[idx]!.start);
							if (rank >= 0) place(idx, hits[rank]!);
						}
					}
				} else if (hits.length === indices.length) {
					for (let k = 0; k < indices.length; k++) place(indices[k]!, hits[k]!);
				} else if (hits.length > 0) {
					for (const idx of indices) {
						if (hits.includes(valid[idx]!.start)) place(idx, valid[idx]!.start);
					}
				}
			}
		}

		const out: DraftChoice[] = [];
		for (let i = 0; i < valid.length; i++) {
			const start = relocated.get(i);
			if (start !== undefined) out.push(cloneChoice(valid[i]!, start));
		}
		return out;
	}

	/** Shifts choices at or after a programmatic edit boundary. */
	const shiftChoices = (choices: DraftChoice[], to: number, delta: number) =>
		choices.map(c => c.start < to ? c : { ...c, start: c.start + delta });

	/** Removes a block plus exactly one adjacent separator so the surrounding user text stays intact. */
	function removeBlock(cur: string, at: number, len: number): { draft: string; from: number; to: number } {
		let s = at, e = at + len;
		if (cur.startsWith("\n\n", e)) e += 2;
		else if (s >= 2 && cur.startsWith("\n\n", s - 2)) s -= 2;
		else if (cur[e] === "\n") e += 1;
		else if (s > 0 && cur[s - 1] === "\n") s -= 1;
		return { draft: cur.slice(0, s) + cur.slice(e), from: s, to: e };
	}

	function sanitizeQuote(key: string, raw: unknown): DraftQuote | null {
		if (!raw || typeof raw !== "object") return null;
		const r = raw as Record<string, unknown>;
		const scopeKey = typeof r.scopeKey === "string" ? r.scopeKey.trim() : "", sourceMessageId = typeof r.sourceMessageId === "string" ? r.sourceMessageId.trim() : "";
		const sourceSeq = typeof r.sourceSeq === "number" && Number.isFinite(r.sourceSeq) && r.sourceSeq > 0 ? Math.trunc(r.sourceSeq) : undefined, authorLabel = typeof r.authorLabel === "string" ? r.authorLabel.trim() : "", excerpt = typeof r.excerpt === "string" ? r.excerpt.trim() : "";
		const sourceScopeKey = typeof r.sourceScopeKey === "string" ? r.sourceScopeKey.trim() : "";
		return scopeKey === key && sourceMessageId && excerpt ? { scopeKey, ...(sourceScopeKey ? { sourceScopeKey } : {}), sourceMessageId, ...(sourceSeq ? { sourceSeq } : {}), authorLabel: authorLabel || "Agent", excerpt } : null;
	}

	function sanitizePending(raw: unknown, text: string, quote: DraftQuote | null): PendingDraftSend[] {
		if (!Array.isArray(raw)) return [];
		const out: PendingDraftSend[] = [], seen = new Set<string>(), qId = quote?.sourceMessageId ?? "", qEx = quote?.excerpt ?? "";
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const r = item as Record<string, unknown>, cmid = typeof r.cmid === "string" ? r.cmid.trim() : "", pText = typeof r.text === "string" ? r.text : null;
			const quoteId = typeof r.quoteId === "string" ? r.quoteId.trim() : "", quoteExcerpt = typeof r.quoteExcerpt === "string" ? r.quoteExcerpt.trim() : "";
			if (!cmid || seen.has(cmid) || pText === null || quoteId !== qId || quoteExcerpt !== qEx || (pText && locateUntouchedBlock(text, { start: 0, text: pText }) === null)) continue;
			seen.add(cmid);
			const attachmentIds = Array.isArray(r.attachmentIds) ? r.attachmentIds.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
			out.push({ cmid, text: pText, ...(quoteId ? { quoteId, quoteExcerpt } : {}), ...(attachmentIds.length ? { attachmentIds } : {}), ...(r.reusable === true ? { reusable: true } : {}) });
		}
		return out;
	}

	// Keep plain drafts backwards compatible. Write quotes, choices and pending sends atomically with text.
	const STATE_PREFIX = "\0leaf:draft:v1:";
	const editedGroups = new Map<string, Map<string, string | null>>();
	const groupSlot = (sourceId: string, group: string) => `${sourceId}\0${group}`;
	function clearEditedGroups(key?: string, sourceId?: string, group?: string): void {
		if (!key) { editedGroups.clear(); return; }
		if (!sourceId || !group) { editedGroups.delete(key); return; }
		const map = editedGroups.get(key);
		if (!map) return;
		map.delete(groupSlot(sourceId, group));
		if (!map.size) editedGroups.delete(key);
	}
	function consumeEditedGroup(key: string, sourceId: string, group: string, currentText?: string): boolean {
		const map = key && sourceId && group ? editedGroups.get(key) : undefined;
		if (!map) return false;
		const slot = groupSlot(sourceId, group);
		if (!map.has(slot)) return false;
		const baseline = map.get(slot) ?? null;
		map.delete(slot);
		if (!map.size) editedGroups.delete(key);
		if (currentText !== undefined && !currentText.trim()) return false;
		if (baseline !== null && currentText !== undefined && normalizeChoiceText(currentText) === baseline) return false;
		return true;
	}
	function normalizeChoiceText(value: string): string {
		return value.replace(/\r\n?/g, "\n").replace(/[ \t\f\u00a0]+/g, " ").replace(/ *\n */g, "\n").trim();
	}

	function decodeDraft(key: string, raw: string): DraftState {
		if (!raw.trim()) editedGroups.delete(key);
		if (raw.startsWith(STATE_PREFIX)) {
			try {
				const state = JSON.parse(raw.slice(STATE_PREFIX.length));
				if (typeof state?.text === "string") {
					if (!state.text.trim()) editedGroups.delete(key);
					const choices = rememberOrigin(relocateChoices(state.text, state.choices), state.text);
					const quote = sanitizeQuote(key, state.quote), pending = sanitizePending(state.pending, state.text, quote), annotations = sanitizeAnnotations(state.annotations);
					return { text: state.text, choices, quote, ...(pending.length ? { pending } : {}), ...(annotations.length ? { annotations } : {}) };
				}
			} catch { /* Legacy plain text. */ }
		}
		return { text: raw, choices: [], quote: null };
	}

	function encodeDraft(key: string, state: DraftState) {
		const { text, choices } = state, quote = sanitizeQuote(key, state.quote), pending = sanitizePending(state.pending, text, quote), annotations = sanitizeAnnotations(state.annotations);
		const valid = Array.isArray(choices) ? choices.filter(isValidChoice) : [];
		const prev = resolveOrigin(choices, valid);
		const intact = rememberOrigin(relocateChoices(text, valid), text);
		if (!text.trim()) editedGroups.delete(key);
		else {
			const normText = normalizeChoiceText(text);
			const existing = editedGroups.get(key);
			if (existing) {
				for (const [slot, baseline] of existing) {
					if (baseline !== null && normText !== baseline) existing.set(slot, null);
				}
			}
			for (const c of valid) {
				if (c.group && !intact.some(ic => ic.sourceId === c.sourceId && ic.group === c.group)) {
					const afterRemove = prev !== undefined && intactAt(prev, c)
						? normalizeChoiceText(removeBlock(prev, c.start, c.text.length).draft)
						: null;
					let map = editedGroups.get(key);
					if (!map) editedGroups.set(key, map = new Map());
					map.set(groupSlot(c.sourceId, c.group), afterRemove !== null && normText === afterRemove ? afterRemove : null);
				}
			}
			for (const c of intact) if (c.group) clearEditedGroups(key, c.sourceId, c.group);
		}
		const nextState: DraftState = { text, choices: intact, quote, ...(pending.length ? { pending } : {}), ...(annotations.length ? { annotations } : {}) };
		const raw = quote || intact.length || pending.length || annotations.length || text.startsWith(STATE_PREFIX) ? STATE_PREFIX + JSON.stringify(nextState) : text;
		return { raw, nextState };
	}

	function containsSecret(raw: string, state: DraftState) {
		// Only user-authored composer text is eligible for the destructive secret
		// guard. Quoted assistant excerpts and encoded choice metadata can contain
		// credentials as examples without being secrets the user is about to send.
		// Loopback connection strings are local development configuration and are
		// safe to keep in the draft, even when they include a password.
		const annotationText = (state.annotations ?? []).flatMap(annotation => [annotation.sourceId, annotation.title, annotation.quote, annotation.beforeText ?? "", annotation.afterText ?? "", annotation.comment]);
		const text = [state.text, ...annotationText].join("\n").replace(/\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|https?|ftp|sftp):\/\/[^/\s:@]{1,64}:[^/\s@]{4,}@(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[^\s]*/gi, "");
		return Boolean(detectAccidentalSecret(text));
	}

	const itemIdPattern = /^[\w:.-]{1,128}$/;
	function selectedItems(
		{ choices }: DraftState,
		sourceId: string,
		opts?: { includeText?: boolean; optionTexts?: Readonly<Record<string, string>> },
	): Array<{ id: string; group?: string; text?: string }> {
		const withText = opts?.includeText === true, optionTexts = opts?.optionTexts;
		return choices.filter(c => {
			if (c.sourceId !== sourceId || !itemIdPattern.test(c.itemId) || (c.group && !itemIdPattern.test(c.group))) return false;
			if (!optionTexts) return true;
			const groupKey = c.group ? `${c.group}\0${c.itemId}` : "";
			const current = groupKey && Object.prototype.hasOwnProperty.call(optionTexts, groupKey)
				? optionTexts[groupKey]
				: Object.prototype.hasOwnProperty.call(optionTexts, c.itemId) ? optionTexts[c.itemId] : undefined;
			return current === undefined || normalizeChoiceText(current) === normalizeChoiceText(c.text);
		}).map(c => ({ id: c.itemId, ...(c.group ? { group: c.group } : {}), ...(withText ? { text: c.text } : {}) }));
	}

	// A group owns one slot. A checkbox owns only its own item. An empty item ID
	// is reserved for setDraft's replaceable block and is never sent to the iframe.
	function toggleChoice(state: DraftState, sourceId: string, itemId: string, text: string, group = "", mountId?: string, beforeNote?: number) {
		const current = state.text;
		const prev = state.choices.find(c => c.sourceId === sourceId && c.group === group && (group || c.itemId === itemId));
		const others = state.choices.filter(c => c !== prev);
		if (itemId && prev?.itemId === itemId && prev.text === text && (!mountId || prev.mountId === mountId)) {
			const { draft, from, to } = removeBlock(current, prev.start, prev.text.length);
			const choices = shiftChoices(others, to, from - to);
			originTexts.set(choices, draft);
			return { draft, choices, to,
				range: { start: from, end: from, text: "" }, status: "removed" as const, selected: false };
		}
		// Standalone keeps selections above the notes field. Console appends to
		// the current composer. Replacing an existing choice never reorders it.
		const sep = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
		const prefix = prev ? current.slice(0, prev.start) : beforeNote !== undefined
			? (beforeNote ? current.slice(0, beforeNote) + "\n" : "") : current.trim() ? current + sep : "";
		const start = prefix.length, to = prev ? prev.start + prev.text.length : beforeNote ?? current.length;
		const draft = prefix + text + (!prev && beforeNote === 0 && current ? "\n" : "") + current.slice(to);
		const choices = shiftChoices(others, to, draft.length - current.length);
		choices.push({ sourceId, group, itemId, ...(mountId !== undefined ? { mountId } : {}), start, text });
		originTexts.set(choices, draft);
		return { draft, choices, to, range: { start, end: start + text.length, text },
			status: prev ? "replaced" as const : "appended" as const, selected: true };
	}

	/** Replace several intact, ungrouped blocks as one staged block.
	 *
	 * Annotation packs can arrive from separate deliverable tabs. Their choices
	 * are independent, so replacing only one source leaves a stale pack behind.
	 * Remove the old block text from right to left, preserving everything typed
	 * outside those blocks, then place the merged text at the first block's
	 * position.
	 */
	function replaceDraftBlocks(state: DraftState, sourceIds: readonly string[], sourceId: string, text: string) {
		const candidates = state.choices
			.filter(c => sourceIds.includes(c.sourceId))
			.filter(c => {
				const start = locateUntouchedBlock(state.text, c);
				return start !== null && (c.start = start, true);
			});
		if (!candidates[0]) return null;
		const firstStart = candidates[0]!.start;
		let draft = state.text;
		let choices = state.choices;
		for (let i = candidates.length - 1; i >= 0; i -= 1) {
			const choice = candidates[i]!, start = choice.start;
			draft = draft.slice(0, start) + draft.slice(start + choice.text.length);
			choices = shiftChoices(choices.filter(item => item !== choice), start + choice.text.length, -choice.text.length);
		}
		draft = draft.slice(0, firstStart) + text + draft.slice(firstStart);
		choices = shiftChoices(choices, firstStart, text.length);
		choices.push({ sourceId, group: "", itemId: "", start: firstStart, text });
		return { draft, choices, range: { start: firstStart, end: firstStart + text.length, text } };
	}

	// Only drafts opened in a verified loopback viewer have a backup link.
	// Keep updating it after that viewer closes, including on Console send/clear.
	type Store = Pick<Storage, "getItem" | "setItem">;
	type Link = { page: string; dbEpoch: string; revision: number };
	const linkKey = (key: string) => "leaf:draft:port:" + key;
	function readLink(storage: Store, key: string): Link | null {
		try {
			const link = JSON.parse(storage.getItem(linkKey(key)) || "null");
			return link && typeof link.page === "string" && typeof link.dbEpoch === "string" &&
				Number.isSafeInteger(link.revision) && link.revision >= 0 ? link : null;
		} catch { return null; }
	}
	function backupUrl(key: string, page: string) {
		const issue = /^leaf:draft:issue:(I\d{1,12})$/.exec(key)?.[1];
		if ((!issue && !key.startsWith("leaf:draft:page:")) || !/^\/api\/deliverables\/[^/?#\\]+\/\d+\/page$/.test(page) ||
			!["127.0.0.1", "[::1]", "localhost"].includes(location.hostname)) return null;
		return location.origin + page + "/state?part=draft" + (issue ? "&issueId=" + issue : "");
	}
	async function backupDraft(storage: Store | null, key: string, raw: string) {
		if (!storage || !/^leaf:draft:(issue|page):/.test(key)) return;
		try {
			const link = readLink(storage, key);
			if (!link) return;
			const epoch = storage.getItem("leaf.workspace.dbEpoch");
			if (epoch && epoch !== link.dbEpoch) return;
			const revision = Math.max(Date.now(), link.revision + 1);
			storage.setItem(linkKey(key), JSON.stringify({ ...link, revision }));
			const url = backupUrl(key, link.page);
			if (!url) return false;
			const body = JSON.stringify({ raw, revision });
			const response = await fetch(url, { method: "PUT", redirect: "error", body, keepalive: body.length < 20000,
				headers: { "Content-Type": "application/json", "X-Leaf-Draft": link.dbEpoch } });
			return response.ok;
		} catch { return false; }
	}

	return { detectAccidentalSecret, normalizeArtifactSourceId, normalizeChoiceText, locateUntouchedBlock, shiftChoices, removeBlock, replaceDraftBlocks, sanitizeQuote, sanitizeAnnotations,
		decodeDraft, encodeDraft, containsSecret, itemIdPattern, selectedItems, toggleChoice, clearEditedGroups, consumeEditedGroup,
		linkKey, readLink, backupUrl, backupDraft };
}

export const artifactDraftTools = createArtifactDraftTools();

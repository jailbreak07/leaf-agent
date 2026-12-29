import { collectIssueArtifactTabs, extractDeliverableIssueId, formatArtifactShortPath } from "@/core/state/issue-artifacts.ts";
import { isAbortError, isImeComposing } from "@/core/state/utils.ts";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { apiFetch } from "./api.ts";
import { coldCache, type ColdCache } from "./cold-cache.ts";
import { syncStore, useIssuesVersion, type SyncStore } from "./sync-store.ts";

interface InlineRefCandidate { key: string; kind: "issue" | "file"; insertText: string; primary: string; secondary?: string; }
interface CatalogPage { items?: readonly { path?: string; name?: string; label?: string; title?: string; issueId?: string }[]; }
interface CachedIssuePage { issues?: readonly { id?: string; title?: string; updatedAt?: number }[]; }
interface SearchApiHit {
	kind?: string; id?: string; title?: string; updated_at?: number; file_path?: string; file_name?: string;
	source_kind?: string; source_id?: string;
}
interface RemoteEntry {
	issues?: readonly { id: string; title: string; updatedAt: number }[];
	files?: readonly { path: string; label?: string; ownerId?: string; workspace?: boolean }[];
}

const TRIGGER_RE = /(?:^|[\s([（【，。：；、！？“‘「『《<]|(?=\[\[|【【)|(?<=[\u4e00-\u9fff]))([#＃@＠]|\[\[|【【)([^\s[\]【】]{0,72})$/, MAX_ITEMS = 6;
const ARTIFACTS_CATALOG_KEY = "artifacts:human-embedded", REMOTE_DEBOUNCE_MS = 80, MAX_REMOTE_CACHE = 32;
const isExplicitRefQuery = (trigger: "#" | "@" | "[[", query: string): boolean =>
	trigger === "[[" ? query.length > 0 : trigger === "#" ? /^i\d+$/i.test(query) : /[./\\]/.test(query);

const issueMatchRank = (it: { id: string; title: string }, q: string): number => {
	const id = it.id.toLowerCase(), num = id.startsWith("i") ? id.slice(1) : id;
	if (id === q || `i${q}` === id) return 4;
	if (id.startsWith(q) || num.startsWith(q)) return 3;
	return id.includes(q) ? 2 : it.title.toLowerCase().includes(q) ? 1 : 0;
};

function workspaceRelativePath(rawPath: string): string {
	const clean = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
	if (!clean.startsWith("/") && !/^[A-Za-z]:\//.test(clean)) return clean;
	const marker = /(?:^|\/)(apps|packages|docs|test|tests|scripts|src|\.github|backend|frontend|server|client|cmd|lib|crates|components|public|config|include|examples|tools)\//i.exec(clean);
	if (marker) return clean.slice(marker.index + (clean[marker.index] === "/" ? 1 : 0));
	const parts = clean.split("/").filter(Boolean);
	return parts.slice(-3).join("/") || clean;
}

export function useInlineRefAutocomplete({
	value, onChange, textareaRef, composingRef, issueId, store = syncStore, cache = coldCache, fetchImpl,
}: {
	value: string; onChange: (next: string) => void; textareaRef: RefObject<HTMLTextAreaElement | null>;
	composingRef?: RefObject<boolean>; issueId?: string | null; store?: SyncStore; cache?: ColdCache; fetchImpl?: typeof fetch;
}) {
	const issuesVer = useIssuesVersion(store), listId = useId(), remoteCacheRef = useRef(new Map<string, RemoteEntry>());
	const [caret, setCaret] = useState<number | null>(null), [dismissedSig, setDismissedSig] = useState("");
	const [activeIdx, setActiveIdx] = useState(0), [navigatedSig, setNavigatedSig] = useState("");
	const [remoteVer, setRemoteVer] = useState(0), [catalogVer, setCatalogVer] = useState(0);
	useEffect(() => { if (!value) setCaret(null); }, [value]);
	useEffect(() => cache.subscribe(ARTIFACTS_CATALOG_KEY, () => setCatalogVer((v) => v + 1)), [cache]);

	const match = useMemo(() => {
		if (caret === null || caret < 0 || caret > value.length) return null;
		const before = value.slice(0, caret), m = TRIGGER_RE.exec(before);
		if (!m) return null;
		const raw = m[1]!, query = m[2]!;
		const trigger = raw === "＃" || raw === "#" ? "#" : raw === "＠" || raw === "@" ? "@" : "[[";
		const from = before.length - trigger.length - query.length, sig = `${from}:${trigger}:${query}`;
		if (trigger === "#" && (/^[#＃]/.test(query) || /[#＃]/.test(before[from - 1] ?? ""))) return null;
		return sig === dismissedSig ? null : { trigger, query, from, to: caret, sig } as const;
	}, [caret, composingRef, dismissedSig, value]);

	useEffect(() => {
		if (match?.trigger !== "@" || cache.peek(ARTIFACTS_CATALOG_KEY) || typeof (fetchImpl ?? globalThis.fetch) !== "function") return;
		const ctrl = new AbortController();
		void cache.fetchJson<CatalogPage>(ARTIFACTS_CATALOG_KEY, "/api/artifacts?limit=200", { signal: ctrl.signal, fetchImpl, reauth: false }).catch(() => {});
		return () => ctrl.abort();
	}, [cache, fetchImpl, match?.trigger]);

	useEffect(() => {
		const rawQ = match?.query.trim() ?? "";
		if (!match || !rawQ || typeof (fetchImpl ?? globalThis.fetch) !== "function") return;
		const key = `${match.trigger === "@" ? "@" : "#"}:${rawQ.toLowerCase()}`;
		if (remoteCacheRef.current.has(key)) return;
		const ctrl = new AbortController(), { signal } = ctrl;
		const put = (entry: RemoteEntry) => {
			if (signal.aborted) return;
			const map = remoteCacheRef.current;
			if (map.size >= MAX_REMOTE_CACHE) map.delete(map.keys().next().value!);
			map.set(key, entry);
			setRemoteVer((v) => v + 1);
		};
		const timer = setTimeout(() => {
			if (match.trigger !== "@") {
				const issueQ = /^\d+$/.test(rawQ) ? `I${rawQ}` : /^i\d+$/i.test(rawQ) ? rawQ.toUpperCase() : rawQ;
				const fixed = /\s/.test(rawQ) ? "" : "&fixed=1";
				void apiFetch<{ hits?: readonly SearchApiHit[] }>(`/api/search?q=${encodeURIComponent(issueQ)}&scope=issues${fixed}&limit=12&view=console`, { signal, fetchImpl, reauth: false })
					.then((res) => put({ issues: (res?.hits ?? []).filter((h): h is SearchApiHit & { id: string } => h?.kind === "issue" && typeof h.id === "string" && h.id.length > 0).map((h) => ({ id: h.id, title: typeof h.title === "string" ? h.title : "", updatedAt: typeof h.updated_at === "number" ? h.updated_at : 0 })) }))
					.catch((err) => { if (!isAbortError(err)) { /* preserve local hits */ } });
				return;
			}
			void Promise.allSettled([
				apiFetch<CatalogPage>(`/api/artifacts?q=${encodeURIComponent(rawQ)}&limit=12`, { signal, fetchImpl, reauth: false }),
				apiFetch<{ hits?: readonly SearchApiHit[] }>(
					`/api/search?q=${encodeURIComponent(rawQ)}&scope=deliverables${/\s/.test(rawQ) ? "" : "&fixed=1"}&limit=12&view=console`,
					{ signal, fetchImpl, reauth: false },
				),
				apiFetch<{ hits?: readonly SearchApiHit[] }>(
					`/api/search?q=${encodeURIComponent(rawQ)}&scope=files${/\s/.test(rawQ) ? "" : "&fixed=1"}&limit=12&view=console`,
					{ signal, fetchImpl, reauth: false },
				),
			]).then(([artRes, searchRes, fileRes]) => {
				if (signal.aborted || [artRes, searchRes, fileRes].every((res) => res.status === "rejected")) return;
				const files: { path: string; label?: string; ownerId?: string; workspace?: boolean }[] = [];
				if (artRes.status === "fulfilled") for (const c of artRes.value?.items ?? []) if (c?.path) files.push({ path: c.path, label: c.title || c.label || c.name, ownerId: c.issueId });
				if (searchRes.status === "fulfilled") for (const h of searchRes.value?.hits ?? []) if (h?.file_path) files.push({
					path: h.file_path, label: h.title || h.file_name,
					ownerId: h.source_kind === "issue" && typeof h.source_id === "string" ? h.source_id : undefined,
				});
				if (fileRes.status === "fulfilled") for (const h of fileRes.value?.hits ?? []) if (h?.file_path) files.push({
					path: h.file_path, label: h.title || h.file_name,
					workspace: h.kind === "docs" || h.kind === "code_file" || h.source_kind === "code_file",
				});
				put({ files });
			});
		}, REMOTE_DEBOUNCE_MS);
		return () => { clearTimeout(timer); ctrl.abort(); };
	}, [fetchImpl, match]);
	const sortedIssues = useMemo(() => [...store.issues.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)), [issuesVer, store]);

	const items = useMemo<readonly InlineRefCandidate[]>(() => {
		void issuesVer; void remoteVer; void catalogVer;
		if (!match) return [];
		const q = match.query.trim().toLowerCase();
		const remote = q ? remoteCacheRef.current.get(`${match.trigger === "@" ? "@" : "#"}:${q}`) : undefined;
		if (match.trigger !== "@") {
			const byId = new Map<string, { id: string; title: string; updatedAt: number; remoteHit: boolean }>();
			for (const it of sortedIssues) byId.set(it.id, { id: it.id, title: it.title, updatedAt: it.updatedAt ?? 0, remoteHit: false });
			for (const key of ["palette:closed:200", "board:done:30"]) {
				for (const row of cache.peek<CachedIssuePage>(key)?.issues ?? []) {
					if (row?.id && !byId.has(row.id)) byId.set(row.id, { id: row.id, title: row.title ?? "", updatedAt: row.updatedAt ?? 0, remoteHit: false });
				}
			}
			for (const hit of remote?.issues ?? []) {
				const prev = byId.get(hit.id);
				if (prev) prev.remoteHit = true;
				else byId.set(hit.id, { id: hit.id, title: hit.title, updatedAt: hit.updatedAt, remoteHit: true });
			}
			const hits = [...byId.values()].filter((it) => !q || it.remoteHit || it.id.toLowerCase().includes(q) || it.title.toLowerCase().includes(q));
			hits.sort((a, b) => (q ? issueMatchRank(b, q) - issueMatchRank(a, q) : 0) || (b.updatedAt - a.updatedAt));
			return hits.slice(0, MAX_ITEMS).map((it) => ({ key: `i:${it.id}`, kind: "issue", insertText: `[[${it.id}]] `, primary: it.id, secondary: it.title }));
		}
		const seen = new Set<string>(), ranked: { cand: InlineRefCandidate; rank: number; order: number }[] = [];
		const pushFile = (rawPath?: string, label?: string, ownerId?: string, remoteHit = false, workspace = false) => {
			if (!rawPath || (!q && ranked.length >= MAX_ITEMS)) return;
			if (workspace && extractDeliverableIssueId(rawPath)) return;
			const short = workspace ? workspaceRelativePath(rawPath) : formatArtifactShortPath(rawPath);
			if (!short || seen.has(short)) return;
			const base = short.split("/").pop() || short, name = label?.trim() || base, iss = ownerId || extractDeliverableIssueId(short);
			const shortLow = short.toLowerCase(), nameLow = name.toLowerCase(), baseLow = base.toLowerCase(), issLow = iss?.toLowerCase() ?? "";
			if (q && !remoteHit && !shortLow.includes(q) && !nameLow.includes(q) && !baseLow.includes(q) && !issLow.includes(q)) return;
			seen.add(short);
			const rank = !q ? 0 : (nameLow === q || baseLow === q) ? 4 :
				(nameLow.startsWith(q) || baseLow.startsWith(q)) ? 3 :
				(nameLow.includes(q) || baseLow.includes(q)) ? 2 :
				(shortLow.includes(q) || issLow.includes(q)) ? 1 : 0;
			ranked.push({ cand: {
				key: `f:${short}`, kind: "file", insertText: workspace ? `\`${short}\` ` : `[[${short}]] `,
				primary: name, secondary: short !== name ? short : (workspace ? "代码仓文件" : iss),
			}, rank, order: ranked.length });
		};
		if (issueId) for (const t of collectIssueArtifactTabs(store.getIssueById(issueId))) if (t.kind !== "live_lens" && t.kind !== "worker") pushFile(t.path, t.title || t.label, issueId);
		for (const c of cache.peek<CatalogPage>(ARTIFACTS_CATALOG_KEY)?.items ?? []) pushFile(c.path, c.title || c.label || c.name, c.issueId);
		for (const f of remote?.files ?? []) pushFile(f.path, f.label, f.ownerId, true, f.workspace);
		for (const iss of sortedIssues) for (const t of collectIssueArtifactTabs(iss)) if (t.kind !== "live_lens" && t.kind !== "worker") pushFile(t.path, t.title || t.label, iss.id);
		if (q) ranked.sort((a, b) => (b.rank - a.rank) || (a.order - b.order));
		return ranked.slice(0, MAX_ITEMS).map((x) => x.cand);
	}, [cache, catalogVer, issueId, issuesVer, match, remoteVer, store]);

	const open = items.length > 0, isNavigated = match !== null && navigatedSig === match.sig;
	// Issue references are safe to confirm against the first matching issue. Deliverable
	// references require an explicit path or deliberate keyboard/mouse navigation so a
	// casual @mention, decorator, or prose token is never rewritten on Enter.
	const autoConfirm = match !== null && (isNavigated || (match.trigger === "#" ? match.query.trim().length > 0 && items.length > 0 : isExplicitRefQuery(match.trigger, match.query)));
	const effectiveIdx = open && autoConfirm ? Math.min(activeIdx, items.length - 1) : -1;
	const sync = (el?: HTMLTextAreaElement | null) => {
		const node = el ?? textareaRef.current;
		if (!node || composingRef?.current) return;
		const next = node.value && node.selectionStart === node.selectionEnd ? (node.selectionStart ?? node.value.length) : null;
		setCaret((prev) => { if (prev !== next) setActiveIdx(0); return next; });
	};
	const dismiss = () => { if (match) setDismissedSig(match.sig); setNavigatedSig(""); setCaret(null); };
	const selectIndex = (idx: number) => {
		const item = items[idx];
		if (!match || !item) return;
		const closing = value.slice(match.to, match.to + 2);
		const end = closing === "]]" || (closing === "】】" && value.startsWith("【【", match.from)) ? match.to + 2 : match.to;
		const next = `${value.slice(0, match.from)}${item.insertText}${value.slice(end)}`, pos = match.from + item.insertText.length;
		setNavigatedSig(""); setCaret(null); onChange(next);
		queueMicrotask(() => { const el = textareaRef.current; if (el) { el.focus({ preventScroll: true }); el.setSelectionRange?.(pos, pos); } });
	};
	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
		if (!open || !match || composingRef?.current || isImeComposing(e)) return false;
		const livePos = e.currentTarget.selectionStart === e.currentTarget.selectionEnd ? (e.currentTarget.selectionStart ?? e.currentTarget.value.length) : null;
		if (livePos !== caret) { setCaret(livePos); return false; }
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const nextIdx = effectiveIdx < 0 ? (e.key === "ArrowDown" ? 0 : items.length - 1) : (effectiveIdx + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
			setNavigatedSig(match.sig); setActiveIdx(nextIdx);
			return true;
		}
		if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); selectIndex(effectiveIdx >= 0 ? effectiveIdx : 0); return true; }
		if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
			if (effectiveIdx < 0) { dismiss(); return false; }
			e.preventDefault(); selectIndex(effectiveIdx); return true;
		}
		if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); dismiss(); return true; }
		return false;
	};
	const inputProps = open
		? { role: "combobox" as const, "aria-autocomplete": "list" as const, "aria-expanded": true, "aria-controls": listId, ...(effectiveIdx >= 0 ? { "aria-activedescendant": `${listId}-${effectiveIdx}` } : {}) }
		: { "aria-autocomplete": "list" as const };
	return { items, activeIndex: effectiveIdx, listId, inputProps, selectIndex, onKeyDown, sync, dismiss };
}

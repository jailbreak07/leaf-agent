import { onboardingDefaultLimit } from "@leaf/platform/onboarding-concurrency";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage } from "@/data/desktop/hooks.ts";
import { CLI_DISPLAY_NAMES, normalizeSavedPrimaryCliId } from "@/data/desktop/gateway-onboarding-client.ts";
import { Button } from "@/ui/desktop/primitives.tsx";
import { localModelByRuntimeId } from "@leaf/platform/provider-descriptors";

export function validLimit(value: string | number) {
	const n = Number(value);
	return Number.isInteger(n) && n >= 1 && n <= 64;
}

function LimitField({ id, name, value, disabled, shared, onChange }: {
	id: string; name: string; value: string | number; disabled: boolean; shared?: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<label className="ldk-limit-row">
			{shared ? "共享总上限" : "并发"}
			<input type="number" className="ldk-input" min={1} max={64} step={1} data-concurrency-limit={id}
				aria-label={name + " 并发"} disabled={disabled} aria-invalid={!validLimit(value)} value={value}
				onChange={e => onChange(e.target.value)} />
		</label>
	);
}

function cliTools(ids: unknown[], saved?: Record<string, unknown>) {
	return [...new Set(ids.map(normalizeSavedPrimaryCliId))].flatMap(id => {
		if (!id) return [];
		const limit = saved?.[id];
		return [{ id, label: CLI_DISPLAY_NAMES[id] ?? id, limit: typeof limit === "number" && validLimit(limit) ? limit : undefined }];
	});
}

export function readCliConcurrency(settings: Record<string, unknown>) {
	const imports = settings["desktop.imports"] as { codingCliIds?: unknown; primaryCodingCliId?: unknown } | undefined;
	const saved = settings.cliMaxConcurrent as Record<string, unknown> | undefined;
	const activeRuntimes = [
		settings.rootRuntime ?? settings["runtime.root"],
		settings.projectRuntime ?? settings["runtime.project"],
		settings.runtimeMode,
	];
	const activeClis = activeRuntimes.map(normalizeSavedPrimaryCliId).filter((id): id is string => Boolean(id));
	const explicitApi = activeRuntimes.some(rt => rt === "api") && !activeClis.length && !Object.keys(saved ?? {}).length && !imports?.primaryCodingCliId;
	// Only legacy settings without an allowlist (and not explicitly API-only) permit discovery.
	const discover = imports?.codingCliIds === undefined && !explicitApi;
	const enabled = discover
		? [...Object.keys(saved ?? {}), imports?.primaryCodingCliId, ...activeRuntimes]
		: [...(Array.isArray(imports?.codingCliIds) ? imports.codingCliIds : []), ...activeClis];
	const current = settings.maxConcurrent;
	const tools = cliTools(enabled, saved);
	const allocated = tools.reduce((sum, tool) => sum + (tool.limit ?? 0), 0);
	const autoTotal = current === Math.min(64, allocated) && Object.keys(saved ?? {}).every(id => tools.some(t => t.id === id));
	const defaultLimit = onboardingDefaultLimit({
		localModel: Boolean(localModelByRuntimeId(settings.providerKind)),
		apiBaseUrl: settings.providerBaseUrl,
	});
	return {
		tools, discover, autoTotal, defaultLimit, localModel: defaultLimit === 1,
		current: typeof current === "number" && validLimit(current) ? current : undefined,
	};
}

export function CliConcurrency({ tools, current, discover, autoTotal, defaultLimit = onboardingDefaultLimit({}), localModel = false, readyIds, onSave, onDirtyChange }: ReturnType<typeof readCliConcurrency> & {
	readyIds: string[];
	onSave: (patch: { cliMaxConcurrent?: Record<string, number>; maxConcurrent?: number }) => Promise<void>;
	onDirtyChange?: (dirty: boolean) => void;
}) {
	const [draft, setDraft] = useState<Record<string, { base: number; text: string }>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const extra = discover ? cliTools(readyIds).filter(t => !tools.some(tool => tool.id === t.id)) : [];
	const sharedLimit = current ?? defaultLimit;
	const cliRows = [...tools, ...extra].map(tool => {
		const initial = tool.limit ?? sharedLimit;
		const entry = draft[tool.id];
		const active = entry && entry.base === initial ? entry.text : undefined;
		const value = active ?? String(initial);
		return { ...tool, initial, value, edited: active !== undefined && Number(value) !== initial };
	});
	const isGlobal = cliRows.length === 0;
	const globalEntry = draft.maxConcurrent;
	const globalActive = globalEntry && globalEntry.base === sharedLimit ? globalEntry.text : undefined;
	const globalValue = globalActive ?? String(sharedLimit);
	const rows = isGlobal
		? [{ id: "maxConcurrent", label: localModel ? "本地模型" : "API 服务", initial: sharedLimit, limit: sharedLimit, value: globalValue, edited: globalActive !== undefined && Number(globalValue) !== sharedLimit }]
		: cliRows;
	const edits = rows.filter(row => row.edited);
	const dirty = edits.length > 0;
	const rowsKey = rows.map(r => `${r.id}:${r.initial}`).join(",");
	useEffect(() => {
		const initials = new Map(rowsKey ? rowsKey.split(",").map(s => { const i = s.lastIndexOf(":"); return [s.slice(0, i), Number(s.slice(i + 1))] as const; }) : []);
		setDraft(prev => {
			let changed = false;
			const next = { ...prev };
			for (const [id, entry] of Object.entries(next)) if (initials.get(id) !== entry.base) { delete next[id]; changed = true; }
			return changed ? next : prev;
		});
	}, [rowsKey]);
	const onDirtyRef = useRef(onDirtyChange);
	useEffect(() => { onDirtyRef.current = onDirtyChange; }, [onDirtyChange]);
	useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);
	useEffect(() => () => { onDirtyRef.current?.(false); }, []);
	const valid = rows.every(row => validLimit(row.value));
	// Tools without a dedicated cap share the runner ceiling. Do not add it once per tool.
	const shared = !isGlobal && rows.some(row => row.limit === undefined && !row.edited);
	const sum = rows.reduce((total, row) => total + (row.edited ? Number(row.value) : row.limit ?? 0), 0);
	const maxConcurrent = Math.min(64, Math.max(shared ? sharedLimit : 0, sum));
	const changed = isGlobal ? edits.length > 0 : edits.length > 0 || (!shared && current !== maxConcurrent);

	async function save(event: FormEvent) {
		event.preventDefault();
		if (busy || !valid || !changed) return;
		setBusy(true);
		setError(null);
		try {
			// Let Gateway sum merged keys under its write lock unless we must retain a shared
			// ceiling or explicitly resync a previously overridden total.
			await onSave(isGlobal ? { maxConcurrent } : {
				...(edits.length > 0 && { cliMaxConcurrent: Object.fromEntries(edits.map(row => [row.id, Number(row.value)])) }),
				...((shared || !autoTotal) && { maxConcurrent }),
			});
			setDraft({});
			setSaved(true);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<form data-cli-concurrency="" className="ldk-cli-limits" onSubmit={save}>
			<div className="ldk-cli-limits-grid">
				{rows.map(({ id, label, initial, value, limit, edited }) => (
					<div key={id} className="ldk-cli-limits-row">
						<span>{label}</span>
						<LimitField id={id} name={label} value={value} disabled={busy} shared={!isGlobal && limit === undefined && !edited}
							onChange={next => {
								setDraft(prev => { const copy = { ...prev }; if (next === String(initial)) delete copy[id]; else copy[id] = { base: initial, text: next }; return copy; });
								setSaved(false); setError(null);
							}} />
					</div>
				))}
			</div>
			<div className="ldk-cli-limits-row">
				<span role="status" className="ldk-foot-note">
					{current !== undefined && `总并发上限 ${current}`}
					{valid && changed && current !== maxConcurrent && `${current === undefined ? "" : " · "}保存后 ${maxConcurrent} 路`}
					{valid && sum > 64 && "（最多 64 路）"}
					{saved && !changed && " · 已保存"}
				</span>
				<Button type="submit" variant="primary" className="ldk-btn-sm" busy={busy} disabled={!valid || !changed}>保存并发</Button>
			</div>
			{(!valid || error) && <p role="alert" className="ldk-cli-limits-error">{!valid ? (isGlobal ? "并发上限需为 1 至 64 的整数" : "每个工具的并发需为 1 至 64 的整数") : error}</p>}
		</form>
	);
}

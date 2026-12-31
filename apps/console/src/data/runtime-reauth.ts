import { ApiError } from "@/core/protocol/types.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

type ReauthMode = "device_auth" | "browser_url" | "manual_code" | "terminal_command";
export type SlotStatus = "healthy" | "probation" | "auth_required" | "rate_limited" | "halted_fatal" | "degraded" | "unavailable" | "offline";
export interface RuntimeSlotItem { nodeId: string; slotId: string; cli: string; status: SlotStatus; quarantineReason: string | null; reauthMode: ReauthMode; reauthSupported: boolean; reauthCommandHint: string; clearAuthSupported: boolean; }
interface ReauthJob { jobId: string; status: "running" | "succeeded" | "failed" | "cancelled"; message: string; authUrl: string | null; deviceCode: string | null; awaitingInput?: boolean; loopbackRedirect?: boolean; loopbackBlocked?: boolean; reauthMode?: ReauthMode; fallbackCommand: string; outputTail?: string[]; }
interface ReauthRes { job?: ReauthJob; error?: string; message?: string; }

export const POOL_API = "/api/runtime-pools";
const REAUTH_API = `${POOL_API}/reauth`, enc = encodeURIComponent;
export const CLI_LABEL: Record<string, string> = { codex: "Codex", claude: "Claude Code", agy: "Antigravity", kimi: "Kimi Code", opencode: "OpenCode", pi: "Pi", devin: "Devin" };
export const MODE_LABEL: Record<ReauthMode, string> = { device_auth: "设备码登录", browser_url: "浏览器自动回跳", manual_code: "粘贴回执码", terminal_command: "终端命令" };
const CLI_ALIAS: Record<string, string> = { antigravity: "agy", "claude-code": "claude" };
const LOCAL_CMD: Record<string, string> = { codex: "codex login --device-auth", claude: "claude auth login", agy: "agy acp --login", kimi: "kimi login", pi: "pi auth login <provider>", opencode: "opencode auth login", devin: "devin auth login" };
const normalizeCli = (raw?: string | null): string | null => { const k = raw?.trim().toLowerCase().replace(/^cli-|-cli$/g, "") ?? ""; const c = CLI_ALIAS[k] ?? k; return c in CLI_LABEL ? c : null; };
function makeLocalDefaultSlot(cli: string, nodeId = "local", locality: "local" | "remote" = "local"): RuntimeSlotItem {
	const reauthMode: ReauthMode = cli === "codex" || cli === "kimi" ? "device_auth" : cli === "agy" || (cli === "claude" && locality === "remote") ? "manual_code" : cli === "claude" || (cli === "pi" && locality === "local") ? "browser_url" : "terminal_command";
	return { nodeId, slotId: `${cli}:default`, cli, status: "auth_required", quarantineReason: null, reauthMode, reauthSupported: reauthMode !== "terminal_command", reauthCommandHint: LOCAL_CMD[cli] ?? `${cli} login`, clearAuthSupported: false };
}
export async function fetchRuntimePools(fetchImpl?: typeof fetch, signal?: AbortSignal): Promise<{ localNodeId: string; locality: "local" | "remote"; slots: RuntimeSlotItem[] }> {
	try {
		const res = await apiFetch<{ localNodeId?: string; clientLocality?: "local" | "remote"; slots?: RuntimeSlotItem[] }>(POOL_API, { method: "GET", signal, fetchImpl });
		return { localNodeId: res?.localNodeId || "local", locality: res?.clientLocality === "remote" ? "remote" : "local", slots: Array.isArray(res?.slots) ? res.slots : [] };
	} catch (err: unknown) { if (err instanceof ApiError && err.status === 404) return { localNodeId: "local", locality: "local", slots: [] }; throw err; }
}
export function pickReauthTarget(slots: readonly RuntimeSlotItem[], cliHint?: string | null, nodeId = "local", locality: "local" | "remote" = "local"): RuntimeSlotItem | null {
	const hintParts = (cliHint ?? "").split("#");
	const c = normalizeCli(hintParts[0]), exactNode = hintParts[1]?.trim() || undefined, exactSlot = hintParts[2]?.trim() || undefined;
	const ok = slots.filter((s) => s.status !== "halted_fatal");
	const req = (s: RuntimeSlotItem) => s.status === "auth_required", prob = (s: RuntimeSlotItem) => s.status === "probation";
	const exact = exactNode && exactSlot ? slots.find((s) => s.nodeId === exactNode && s.slotId === exactSlot) : exactNode ? slots.find((s) => s.nodeId === exactNode && (!c || s.cli === c)) : undefined;
	if (exact) return exact;
	return c
		? (ok.find((s) => s.cli === c && req(s)) ?? ok.find((s) => s.cli === c && prob(s)) ?? ok.find((s) => s.cli === c) ?? slots.find((s) => s.cli === c) ?? makeLocalDefaultSlot(c, nodeId, locality))
		: (ok.find(req) ?? ok.find(prob) ?? ok[0] ?? slots[0] ?? null);
}
export function useRuntimeReauth({ fetchImpl, locality, onSucceeded }: { fetchImpl?: typeof fetch; locality: "local" | "remote"; onSucceeded?: (slot: RuntimeSlotItem) => void }) {
	const [activeSlot, setActiveSlot] = useState<RuntimeSlotItem | null>(null), [job, setJob] = useState<ReauthJob | null>(null);
	const [modalErr, setModalErr] = useState<string | null>(null), [codeInput, setCodeInput] = useState(""), [submitting, setSubmitting] = useState(false);
	const mountedRef = useRef(true), pollRef = useRef<ReturnType<typeof setTimeout> | null>(null), jobIdRef = useRef<string | null>(null), seqRef = useRef(0), slotRef = useRef<RuntimeSlotItem | null>(null);
	slotRef.current = activeSlot;
	const stopPoll = useCallback(() => { if (pollRef.current) { clearTimeout(pollRef.current); pollRef.current = null; } }, []);
	const cancelJob = useCallback((id: string) => { void apiFetch(`${REAUTH_API}/${enc(id)}/cancel`, { method: "POST", fetchImpl }).catch(() => undefined); }, [fetchImpl]);
	useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; seqRef.current += 1; stopPoll(); }; }, [stopPoll]);
	const poll = useCallback((jobId: string, seq: number) => {
		stopPoll();
		pollRef.current = setTimeout(async () => {
			if (!mountedRef.current || seqRef.current !== seq || jobIdRef.current !== jobId) return;
			try {
				const res = await apiFetch<ReauthRes>(`${REAUTH_API}/${enc(jobId)}`, { method: "GET", fetchImpl });
				if (!mountedRef.current || seqRef.current !== seq || jobIdRef.current !== jobId || !res?.job) return;
				setJob(res.job); setModalErr(null);
				if (res.job.status === "running") poll(jobId, seq);
				else if (res.job.status === "succeeded" && slotRef.current) onSucceeded?.(slotRef.current);
			} catch (err: unknown) { if (mountedRef.current && seqRef.current === seq && jobIdRef.current === jobId) setModalErr(`查询登录状态失败：${errorMessage(err, "请稍后重试")}`); }
		}, 1200);
	}, [fetchImpl, onSucceeded, stopPoll]);
	const startReauth = useCallback(async (slot: RuntimeSlotItem, locOverride?: "local" | "remote") => {
		const prevId = job?.status === "running" ? job.jobId : null, seq = ++seqRef.current;
		stopPoll(); jobIdRef.current = null; slotRef.current = slot; setActiveSlot(slot); setJob(null); setModalErr(null); setCodeInput("");
		if (prevId) cancelJob(prevId);
		if (!slot.reauthSupported) return;
		try {
			const res = await apiFetch<ReauthRes>(`${POOL_API}/${enc(slot.nodeId)}/${enc(slot.slotId)}/reauth`, { method: "POST", body: { clientLocality: locOverride ?? locality }, fetchImpl });
			if (!mountedRef.current || seqRef.current !== seq) { if (res?.job?.status === "running") cancelJob(res.job.jobId); return; }
			if (!res?.job) return setModalErr(res?.error || res?.message || "启动重登流程失败");
			jobIdRef.current = res.job.jobId; setJob(res.job);
			if (res.job.status === "running") poll(res.job.jobId, seq);
			else if (res.job.status === "succeeded") onSucceeded?.(slot);
		} catch (err: unknown) { if (mountedRef.current && seqRef.current === seq) setModalErr(`无法启动重新登录：${errorMessage(err, "请稍后重试")}`); }
	}, [cancelJob, fetchImpl, job, locality, onSucceeded, poll, stopPoll]);
	const closeModal = useCallback(() => {
		const id = job?.status === "running" ? job.jobId : null;
		seqRef.current += 1; stopPoll(); jobIdRef.current = null; setActiveSlot(null); setJob(null); setModalErr(null); setCodeInput("");
		if (id) cancelJob(id);
	}, [cancelJob, job, stopPoll]);
	const handleRetry = useCallback(() => {
		if (!activeSlot) return;
		if (job?.status === "running" && jobIdRef.current === job.jobId) { setModalErr(null); poll(job.jobId, seqRef.current); } else void startReauth(activeSlot);
	}, [activeSlot, job, poll, startReauth]);
	const submitCode = useCallback(async (e: FormEvent) => {
		e.preventDefault(); const cleaned = codeInput.trim();
		if (!cleaned || !job || submitting) return;
		const seq = seqRef.current, targetId = job.jobId; setSubmitting(true); setModalErr(null);
		try {
			const res = await apiFetch<ReauthRes>(`${REAUTH_API}/${enc(targetId)}/input`, { method: "POST", body: { input: cleaned }, fetchImpl });
			if (!mountedRef.current || seqRef.current !== seq || jobIdRef.current !== targetId) return;
			if (res?.job) { setJob(res.job); if (res.job.status === "succeeded" && slotRef.current) onSucceeded?.(slotRef.current); }
			setCodeInput("");
		} catch (err: unknown) { if (mountedRef.current && seqRef.current === seq) setModalErr(`提交回执码失败：${errorMessage(err, "请检查授权码后重试")}`); }
		finally { if (mountedRef.current && seqRef.current === seq) setSubmitting(false); }
	}, [codeInput, fetchImpl, job, onSucceeded, submitting]);
	return { activeSlot, job, modalErr, codeInput, setCodeInput, submitting, startReauth, closeModal, handleRetry, submitCode };
}

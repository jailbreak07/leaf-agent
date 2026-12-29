import { runtimeReasonCopy } from "@/core/state/actor-label.ts";
import { errorMessage, isAbortError } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import {
	CLI_LABEL,
	MODE_LABEL,
	POOL_API,
	fetchRuntimePools,
	pickReauthTarget,
	useRuntimeReauth,
	type RuntimeSlotItem,
	type SlotStatus,
} from "@/data/runtime-reauth.ts";
import { RuntimeReauthDialog } from "@/ui/feedback/RuntimeReauthDialog.tsx";
import { Badge, type BadgeTone } from "@/ui/primitives/Badge.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { RefreshCw, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

const STATUS_META: Record<SlotStatus, readonly [string, BadgeTone]> = {
	healthy: ["正常", "ok"],
	probation: ["观察中", "warn"],
	auth_required: ["需要重新登录", "danger"],
	rate_limited: ["限流冷却中", "warn"],
	halted_fatal: ["账号受限，需重新登录", "danger"],
	degraded: ["部分受限", "warn"],
	unavailable: ["不可用", "neutral"],
	offline: ["离线", "neutral"],
};

function slotReason(slot: RuntimeSlotItem, localNodeId: string) {
	const reason = runtimeReasonCopy(slot.quarantineReason);
	if (slot.status === "rate_limited" || reason?.kind === "rate") {
		return runtimeReasonCopy("rate_limited");
	}
	// A fatal account restriction alone does not establish that a login expired.
	if (slot.status === "halted_fatal") return reason;
	return reason ?? runtimeReasonCopy(slot.status === "offline" && slot.nodeId !== localNodeId ? "pinned_node_offline" : slot.status);
}

const enc = encodeURIComponent;

interface RuntimePoolsSectionProps {
	fetchImpl?: typeof fetch;
	cardCls: string;
	children?: ReactNode;
	concurrencyTitle?: string;
	onRefresh?: () => void;
	loginRequest?: { cli: string; seq: number } | null;
	onAuthRecovered?: () => void;
}

export function RuntimePoolsSection({
	fetchImpl,
	cardCls,
	children,
	concurrencyTitle = "CLI 并发上限",
	onRefresh,
	loginRequest,
	onAuthRecovered,
}: RuntimePoolsSectionProps) {
	const [slots, setSlots] = useState<RuntimeSlotItem[]>([]);
	const [locality, setLocality] = useState<"local" | "remote">();
	const [localNodeId, setLocalNodeId] = useState("local");
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [clearingKey, setClearingKey] = useState<string | null>(null);
	const mountedRef = useRef(true);
	const lastLoginSeqRef = useRef(0);

	const loadPools = useCallback(
		async (signal?: AbortSignal) => {
			setLoading(true);
			setError(null);
			try {
				const res = await fetchRuntimePools(fetchImpl, signal);
				if (!signal?.aborted && mountedRef.current) {
					setSlots(res.slots);
					setLocality(res.locality);
					setLocalNodeId(res.localNodeId);
				}
			} catch (err: unknown) {
				if (!signal?.aborted && mountedRef.current && !isAbortError(err)) {
					setError(`读取账号与运行池状态失败：${errorMessage(err, "请稍后重试")}`);
				}
			} finally {
				if (!signal?.aborted && mountedRef.current) {
					setLoading(false);
				}
			}
		},
		[fetchImpl],
	);

	useEffect(() => {
		mountedRef.current = true;
		const c = new AbortController();
		void loadPools(c.signal);
		return () => {
			mountedRef.current = false;
			c.abort();
		};
	}, [loadPools]);

	const reauth = useRuntimeReauth({
		fetchImpl,
		locality: locality ?? "local",
		onSucceeded: useCallback(() => {
			void loadPools();
			onAuthRecovered?.();
		}, [loadPools, onAuthRecovered]),
	});

	useEffect(() => {
		if (!loginRequest || loginRequest.seq === lastLoginSeqRef.current) return;
		lastLoginSeqRef.current = loginRequest.seq;
		void (async () => {
			try {
				const res = locality ? { localNodeId, locality, slots } : await fetchRuntimePools(fetchImpl);
				if (!mountedRef.current) return;
				if (!locality) {
					setSlots(res.slots);
					setLocality(res.locality);
					setLocalNodeId(res.localNodeId);
				}
				const target = pickReauthTarget(res.slots, loginRequest.cli, res.localNodeId, res.locality);
				if (target) {
					void reauth.startReauth(target, res.locality);
				} else {
					setError("该工具当前槽位已停用或暂不支持自动重新登录。");
				}
			} catch (err: unknown) {
				if (mountedRef.current) {
					setError(`读取账号与运行池状态失败：${errorMessage(err, "请稍后重试")}`);
				}
			}
		})();
	}, [fetchImpl, localNodeId, locality, loginRequest, reauth, slots]);

	const clearAuth = async (slot: RuntimeSlotItem) => {
		const key = `${slot.nodeId}:${slot.slotId}`;
		setClearingKey(key);
		setError(null);
		try {
			await apiFetch(`${POOL_API}/${enc(slot.nodeId)}/${enc(slot.slotId)}/clear-auth`, {
				method: "POST",
				body: {},
				fetchImpl,
			});
			if (mountedRef.current) {
				void loadPools();
				onAuthRecovered?.();
			}
		} catch (err: unknown) {
			if (mountedRef.current) {
				setError(`解除隔离失败：${errorMessage(err, "请稍后重试")}`);
			}
		} finally {
			if (mountedRef.current) {
				setClearingKey(null);
			}
		}
	};

	const dialog = (
		<RuntimeReauthDialog
			activeSlot={reauth.activeSlot}
			job={reauth.job}
			locality={locality ?? "local"}
			modalErr={reauth.modalErr}
			codeInput={reauth.codeInput}
			submitting={reauth.submitting}
			onCodeChange={reauth.setCodeInput}
			onSubmitCode={reauth.submitCode}
			onRetry={reauth.handleRetry}
			onClose={reauth.closeModal}
		/>
	);

	const poolEmpty = !slots.length && !error;
	const concurrencyOnly = poolEmpty && Boolean(children);
	if (poolEmpty && locality === "local" && !children) {
		return reauth.activeSlot ? dialog : null;
	}

	const rows = slots.map(slot => ({ slot, reasonCopy: slotReason(slot, localNodeId) }));
	const attention = rows.filter(({ slot, reasonCopy }) => reasonCopy?.kind !== "rate" && (slot.status === "auth_required" || slot.status === "halted_fatal")).length;
	const probation = slots.filter((s) => s.status === "probation").length;

	return (
		<section data-settings-runtime-pools="" aria-labelledby="settings-runtime-pools-heading" className={cardCls}>
			<div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-5 py-4 max-md:px-4">
				<div className="flex flex-wrap items-center gap-2">
					<Users className="size-4 text-muted" aria-hidden="true" />
					<h2 id="settings-runtime-pools-heading" className="text-meta font-semibold text-ink">
						{concurrencyOnly ? concurrencyTitle : "账号与运行池"}
					</h2>
					{locality && (
						<Badge tone="neutral" data-runtime-pools-locality={locality}>
							{locality === "remote" ? "远端模式" : "本机模式"}
						</Badge>
					)}
					{attention > 0 && <Badge tone="danger" data-runtime-pools-attention={attention}>{attention} 个需重登</Badge>}
					{probation > 0 && <Badge tone="warn" data-runtime-pools-probation={probation}>{probation} 个观察中</Badge>}
				</div>
				<Button
					type="button"
					size="sm"
					variant="secondary"
					data-runtime-pools-refresh=""
					disabled={loading}
					onClick={() => {
						void loadPools();
						onRefresh?.();
					}}
					className="rounded-lg"
				>
					<RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
					<span>刷新</span>
				</Button>
			</div>
			<div className="divide-y divide-rule">
				{error && (
					<div role="alert" data-runtime-pools-error="" className="px-5 py-3 text-caption text-danger-ink max-md:px-4">
						{error}
					</div>
				)}
				{loading && !locality && !children ? (
					<p className="px-5 py-4 text-caption text-muted max-md:px-4">正在读取运行池账号状态…</p>
				) : slots.length === 0 && locality === "remote" && !error && !children ? (
					<p data-runtime-pools-empty="" className="px-5 py-4 text-caption text-muted max-md:px-4">
						暂未配置 CLI 运行池槽位。
					</p>
				) : (
					rows.map(({ slot, reasonCopy }) => {
						const quotaExhausted = slot.status === "halted_fatal" && /额度耗尽|额度受限|quota/i.test(slot.quarantineReason ?? "");
						const effectiveReasonCopy = quotaExhausted
							? { kind: "quota" as const, reason: "当前账号额度已用尽，额度刷新后可手动恢复", action: "解除隔离" }
							: reasonCopy;
						const reasonKind = effectiveReasonCopy?.kind;
						const limited = slot.status === "rate_limited" || reasonKind === "rate";
						const [stText, tone] = quotaExhausted
							? (["额度已用尽", "danger"] as const)
							: STATUS_META[limited ? "rate_limited" : slot.status] ?? ["未知", "neutral" as BadgeTone];
						const slotLabel = slot.slotId.endsWith(":default") && !slots.some(other => other !== slot && other.cli === slot.cli && other.nodeId === slot.nodeId)
							? slot.slotId.slice(0, -":default".length)
							: slot.slotId;
						const isAuthRequired = slot.status === "auth_required";
						const isHaltedFatal = slot.status === "halted_fatal";
						const canClearAuth =
							Boolean(slot.clearAuthSupported) &&
							(isAuthRequired || isHaltedFatal || slot.status === "probation");
						const canShowReauth = Boolean(slot.reauthSupported || slot.reauthCommandHint?.trim());
						const primaryReauth = !limited && (isAuthRequired || (isHaltedFatal && slot.reauthSupported));
						const key = `${slot.nodeId}:${slot.slotId}`;

						return (
							<div
								key={key}
								data-runtime-slot={slot.slotId}
								data-runtime-slot-status={slot.status}
								className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 max-md:px-4"
							>
								<div className="min-w-0 flex-1 space-y-0.5">
									<div className="flex flex-wrap items-center gap-2">
										<span className="text-meta font-medium text-ink">{CLI_LABEL[slot.cli] ?? slot.cli}</span>
										<span className="rounded border border-rule bg-well/50 px-1.5 py-0.5 font-mono text-[11px] text-muted">
											{slotLabel}
										</span>
										<Badge tone={tone}>{stText}</Badge>
									</div>
									<p className="text-caption text-muted">
										{limited ? "当前额度受限，恢复后自动可用" : effectiveReasonCopy?.reason ?? (slot.reauthMode === "terminal_command" ? "需在终端完成登录或状态检查后恢复" : MODE_LABEL[slot.reauthMode])}
									</p>
								</div>
								<div className="flex shrink-0 flex-wrap items-center gap-1.5">
									{canClearAuth && (
										<Button
											type="button"
											size="sm"
											variant="ghost"
											data-slot-clear-auth={slot.slotId}
											loading={clearingKey === key}
											onClick={() => void clearAuth(slot)}
										>
											解除隔离
										</Button>
									)}
									{effectiveReasonCopy && reasonKind !== "auth" && reasonKind !== "quota" && (
										<Button type="button" size="sm" variant="ghost" data-slot-runtime-action={effectiveReasonCopy.action} onClick={() => {
												const target = document.getElementById(reasonKind === "workdir" ? "settings-workspace-dir" : reasonKind === "node" ? "settings-sec-nodes" : "settings-sec-model");
												target?.scrollIntoView?.({ block: "center" }); target?.focus({ preventScroll: true });
											}}>
											{effectiveReasonCopy.action}
										</Button>
									)}
									{canShowReauth && (
										<Button
											type="button"
											size="sm"
											variant={primaryReauth ? "primary" : "secondary"}
											data-slot-reauth={slot.slotId}
											onClick={() => void reauth.startReauth(slot)}
											className="rounded-lg"
										>
											{slot.reauthSupported ? "重新登录" : "终端命令"}
										</Button>
									)}
								</div>
							</div>
						);
					})
				)}
			</div>
			{children && (
				<>
					{!concurrencyOnly && <h3 className="px-5 py-3 text-meta font-medium text-ink">{concurrencyTitle}</h3>}
					{children}
				</>
			)}
			{dialog}
		</section>
	);
}

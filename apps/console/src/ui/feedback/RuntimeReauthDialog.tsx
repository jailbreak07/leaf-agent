import { Button } from "@/ui/primitives/Button.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { useCopyFeedback } from "./draft-undo-hooks.ts";
import { Check, Copy, ExternalLink, ShieldCheck } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";

type ReauthMode = "device_auth" | "browser_url" | "manual_code" | "terminal_command";

interface DialogSlot {
	slotId: string;
	cli: string;
	status?: string;
	quarantineReason?: string | null;
	reauthMode: ReauthMode;
	reauthSupported: boolean;
	reauthCommandHint: string;
}

interface DialogJob {
	status: "running" | "succeeded" | "failed" | "cancelled";
	message: string;
	authUrl: string | null;
	deviceCode: string | null;
	awaitingInput?: boolean;
	loopbackRedirect?: boolean;
	loopbackBlocked?: boolean;
	reauthMode?: ReauthMode;
	fallbackCommand: string;
	outputTail?: string[];
}

const CLI_LABEL: Record<string, string> = {
	codex: "Codex",
	claude: "Claude Code",
	agy: "Antigravity",
	kimi: "Kimi Code",
	opencode: "OpenCode",
	pi: "Pi",
	devin: "Devin",
};

const MODE_LABEL: Record<ReauthMode, string> = {
	device_auth: "设备码登录",
	browser_url: "浏览器自动回跳",
	manual_code: "粘贴回执码",
	terminal_command: "终端命令",
};

const STEP_BOX_CLASS = "space-y-2 rounded-lg border border-rule bg-well/30 p-3.5";

interface CopyBtnProps {
	text: string;
	label: string;
	textLabel?: string;
	variant?: "ghost" | "secondary";
	attr?: string;
}

function CopyBtn({ text, label, textLabel, variant = "ghost", attr }: CopyBtnProps) {
	const { copyState, copy } = useCopyFeedback();
	return (
		<Button
			type="button"
			size="sm"
			variant={variant}
			aria-label={label}
			{...(attr ? { [attr]: "" } : {})}
			onClick={() => copy(text)}
		>
			{copyState === "copied" ? <Check className="size-3.5 text-ok-ink" /> : <Copy className="size-3.5" />}
			<span aria-live="polite">
				{copyState === "error" ? "复制失败" : copyState === "copied" ? "已复制" : textLabel}
			</span>
		</Button>
	);
}

interface RuntimeReauthDialogProps {
	activeSlot: DialogSlot | null;
	job: DialogJob | null;
	locality: "local" | "remote";
	modalErr: string | null;
	codeInput: string;
	submitting: boolean;
	onCodeChange: (v: string) => void;
	onSubmitCode: (e: FormEvent) => void;
	onRetry: () => void;
	onClose: () => void;
}

export function RuntimeReauthDialog({
	activeSlot,
	job,
	locality,
	modalErr,
	codeInput,
	submitting,
	onCodeChange,
	onSubmitCode,
	onRetry,
	onClose,
}: RuntimeReauthDialogProps) {
	const [manualFallback, setManualFallback] = useState(false);

	useEffect(() => {
		setManualFallback(false);
	}, [activeSlot?.slotId, job?.status]);

	const mode: ReauthMode = job?.reauthMode ?? activeSlot?.reauthMode ?? "terminal_command";
	const blocked = Boolean(job?.loopbackBlocked) || Boolean(activeSlot && !activeSlot.reauthSupported);
	const launchFailed = Boolean(modalErr) && job === null;
	const jobEnded = job?.status === "failed" || job?.status === "cancelled";
	const needsPaste = mode === "manual_code" || Boolean(job?.awaitingInput) || manualFallback;
	const fallbackCmd = job?.fallbackCommand || activeSlot?.reauthCommandHint || "";

	const dialogTitle = activeSlot ? `重新登录 ${CLI_LABEL[activeSlot.cli] ?? activeSlot.cli}` : "重新登录";
	const account = locality === "remote" ? "远端服务账号" : "本机账号";
	const slotLabel = activeSlot && !activeSlot.slotId.endsWith(":default") ? ` · 槽位 ${activeSlot.slotId}` : "";
	const dialogDescription = activeSlot
		? `${account} · ${MODE_LABEL[blocked ? "terminal_command" : mode]}${slotLabel}`
		: undefined;

	const blockedMessage = activeSlot
		? job?.loopbackBlocked
			? job.message
			: activeSlot.status === "halted_fatal"
				? `${account}${slotLabel} 已停用（${activeSlot.quarantineReason && !/_/.test(activeSlot.quarantineReason) ? activeSlot.quarantineReason : "403 认证受限"}），暂不支持页内自动重登，请检查账号权限或在终端执行以下命令：`
				: `当前引擎在${locality === "remote" ? "远端模式" : "该节点"}下暂不支持页内直连登录，请复制以下命令在终端执行：`
		: "";

	const stepTwoTitle =
		mode === "device_auth"
			? "输入一次性设备码"
			: needsPaste
				? "粘贴授权回执码或完整回调 URL"
				: "浏览器自动回跳确认";

	const footer =
		job?.status === "succeeded" ? (
			<Button type="button" size="sm" variant="primary" data-reauth-done="" onClick={onClose}>
				完成
			</Button>
		) : (
			<>
				{(jobEnded || modalErr) && activeSlot?.reauthSupported && !job?.loopbackBlocked && (
					<Button type="button" size="sm" variant="primary" data-reauth-retry="" onClick={onRetry}>
						重试
					</Button>
				)}
				<Button type="button" size="sm" variant="secondary" data-reauth-close="" onClick={onClose}>
					{!blocked && mode !== "terminal_command" && job?.status === "running" ? "取消登录" : "关闭"}
				</Button>
			</>
		);

	return (
		<Dialog
			open={activeSlot !== null}
			onClose={onClose}
			dialogRoleAttr="runtime-reauth"
			title={dialogTitle}
			description={dialogDescription}
			footer={footer}
		>
			{activeSlot && (
				<div className="space-y-3.5 text-caption">
					{blocked ? (
						<div
							data-reauth-terminal-fallback=""
							data-reauth-loopback-blocked={job?.loopbackBlocked ? "true" : undefined}
							data-reauth-halted={activeSlot.status === "halted_fatal" ? "true" : undefined}
							className={STEP_BOX_CLASS}
						>
							<p className="text-ink">{blockedMessage}</p>
							<div className="flex items-center justify-between gap-2 rounded-md border border-rule bg-sheet px-3 py-2 font-mono text-ink">
								<span className="truncate">{fallbackCmd}</span>
								<CopyBtn key={fallbackCmd} text={fallbackCmd} label="复制终端命令" />
							</div>
						</div>
					) : job?.status === "succeeded" ? (
						<div
							data-reauth-succeeded=""
							className="flex items-start gap-2.5 rounded-lg border border-ok-edge bg-ok-surface p-3.5 text-ok-ink"
						>
							<ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
							<div>
								<p className="font-medium">
									{activeSlot.slotId.endsWith(":default")
										? "登录已恢复，可继续使用"
										: "登录已恢复，槽位已重新标为健康"}
								</p>
								<p className="mt-0.5 text-ink-2">{job.message}</p>
							</div>
						</div>
					) : launchFailed ? (
						<>
							<div
								role="alert"
								data-reauth-error=""
								className="rounded-lg border border-danger-edge bg-danger-surface px-3 py-2 text-danger-ink"
							>
								{modalErr}
							</div>
							{fallbackCmd && (
								<div data-reauth-terminal-fallback="" className={STEP_BOX_CLASS}>
									<p className="text-ink">页内重登暂未启动，可直接复制以下命令在终端完成登录：</p>
									<div className="flex items-center justify-between gap-2 rounded-md border border-rule bg-sheet px-3 py-2 font-mono text-ink">
										<span className="truncate">{fallbackCmd}</span>
										<CopyBtn key={fallbackCmd} text={fallbackCmd} label="复制终端命令" textLabel="复制" />
									</div>
								</div>
							)}
						</>
					) : (
						<>
							{modalErr && (
								<div
									role="alert"
									data-reauth-error=""
									className="rounded-lg border border-danger-edge bg-danger-surface px-3 py-2 text-danger-ink"
								>
									{modalErr}
								</div>
							)}
							<div className={STEP_BOX_CLASS}>
								<p className="font-medium text-ink">1. 打开官方授权页</p>
								{job?.authUrl ? (
									<div className="flex flex-wrap items-center gap-2">
										<a
											href={job.authUrl}
											target="_blank"
											rel="noopener noreferrer"
											data-reauth-auth-url=""
											className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-sig px-3 font-medium text-sig-ink hover:opacity-90"
										>
											<span>打开授权页</span>
											<ExternalLink className="size-3.5" aria-hidden="true" />
										</a>
										<CopyBtn
											key={job.authUrl}
											text={job.authUrl}
											label="复制授权链接"
											textLabel="复制链接"
											variant="secondary"
										/>
									</div>
								) : (
									<p className="text-muted">{jobEnded ? "未获取到授权链接" : "正在准备授权链接…"}</p>
								)}
							</div>
							<div className={STEP_BOX_CLASS}>
								<p className="font-medium text-ink">2. {stepTwoTitle}</p>
								{mode === "device_auth" ? (
									job?.deviceCode ? (
										<div className="flex items-center justify-between gap-2 rounded-md border border-rule bg-sheet px-3.5 py-2.5">
											<span
												data-reauth-device-code=""
												className="font-mono text-title font-semibold tracking-wider text-ink"
											>
												{job.deviceCode}
											</span>
											<CopyBtn
												key={job.deviceCode}
												text={job.deviceCode}
												label="复制设备码"
												textLabel="复制设备码"
												variant="secondary"
												attr="data-reauth-copy-code"
											/>
										</div>
									) : (
										<p className="text-muted">{jobEnded ? "未生成一次性设备码" : "正在生成一次性设备码…"}</p>
									)
								) : needsPaste ? (
									<>
										<form onSubmit={onSubmitCode} className="flex flex-wrap items-center gap-2">
											<input
												type="text"
												aria-label="授权回执码"
												data-reauth-code-input=""
												value={codeInput}
												disabled={submitting || job?.status !== "running"}
												onChange={(e) => onCodeChange(e.target.value)}
												placeholder={
													activeSlot.cli === "claude"
														? "粘贴 code#state 或完整回调 URL"
														: "粘贴授权码或跳转后的完整 URL"
												}
												className="h-9 min-w-0 flex-1 rounded-lg border border-input-edge bg-input-surface px-3 font-mono text-caption text-ink"
											/>
											<Button
												type="submit"
												size="sm"
												variant="primary"
												data-reauth-submit-code=""
												disabled={!codeInput.trim() || submitting || job?.status !== "running"}
												loading={submitting}
											>
												提交
											</Button>
										</form>
										{job?.loopbackRedirect && (
											<p data-reauth-loopback-hint="" className="text-[11.5px] text-muted">
												若浏览器跳转 localhost/127.0.0.1 无法打开属正常现象，直接复制地址栏完整 URL 粘贴即可。
											</p>
										)}
									</>
								) : (
									<div className="space-y-1.5 text-muted">
										<p>在打开的浏览器完成授权后会自动回跳确认，无需手动复制粘贴。</p>
										{job?.loopbackRedirect && job.status === "running" && (
											<button
												type="button"
												data-reauth-loopback-paste-toggle=""
												onClick={() => setManualFallback(true)}
												className="font-medium text-ink underline-offset-2 hover:underline"
											>
												回跳未自动完成？手动粘贴完整回调 URL
											</button>
										)}
									</div>
								)}
							</div>
							<p className="rounded-lg border border-rule bg-well/30 px-3.5 py-2.5 text-muted">
								3. {jobEnded ? job.message : "等待自动确认并恢复健康状态…"}
							</p>
							{jobEnded && (
								<details open className="rounded-lg border border-rule bg-well/20 px-3 py-2">
									<summary className="cursor-pointer text-muted">查看脱敏诊断详情与终端兜底命令</summary>
									<div className="mt-2 space-y-2">
										<div className="flex items-center justify-between gap-2 rounded bg-sheet px-2.5 py-1.5 font-mono text-ink">
											<span className="truncate">{fallbackCmd}</span>
											<CopyBtn key={fallbackCmd} text={fallbackCmd} label="复制兜底命令" textLabel="复制" />
										</div>
										{job.outputTail && job.outputTail.length > 0 && (
											<pre className="max-h-28 overflow-auto rounded bg-sheet p-2 font-mono text-[11px] text-muted">
												{job.outputTail.slice(-6).join("\n")}
											</pre>
										)}
									</div>
								</details>
							)}
						</>
					)}
				</div>
			)}
		</Dialog>
	);
}

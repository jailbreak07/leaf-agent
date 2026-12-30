import { ConfirmPopover } from "@/ui/primitives/Tooltip.tsx";
import { useRef, useState } from "react";
import { ApiError } from "@/core/protocol/types.ts";
import { downloadConversationMarkdown, downloadWorkspace, importWorkspace, resetWorkspace } from "@/data/workspace-backup.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { Button } from "@/ui/primitives/Button.tsx";

export function WorkspaceBackupSection({ className, fetchImpl, managedRuntime = false }: { className: string; fetchImpl?: typeof fetch; managedRuntime?: boolean }) {
	const picker = useRef<HTMLInputElement>(null), [busy, setBusy] = useState<"export" | "markdown" | "import" | "reset" | null>(null);
	const [backupError, setBackupError] = useState(""), [backupResult, setBackupResult] = useState<{ text: string; restored?: boolean }>();
	const [resetConfirm, setResetConfirm] = useState<string | null>(null);
	const importRef = useRef<HTMLButtonElement>(null), [pendingFile, setPendingFile] = useState<File>();
	const runAction = async (kind: "export" | "markdown" | "import" | "reset", file?: File) => {
		if (busy) return;
		setBusy(kind); setBackupError(""); setBackupResult(undefined);
		try {
			if (kind === "markdown") {
				await downloadConversationMarkdown(fetchImpl); setBackupResult({ text: "对话记录已导出。" });
			} else if (kind === "import" && file) {
				const { issues, messages, files, incomplete, dbEpoch } = await importWorkspace(file, fetchImpl);
				syncEngine.workspaceChanged(dbEpoch);
				setBackupResult({ restored: true, text: `已恢复 ${issues} 个工单、${messages} 条消息和 ${files} 个文件。${incomplete ? "旧版或不完整备份可能缺少文件。" : ""}` });
			} else if (kind === "reset") {
				syncEngine.workspaceChanged((await resetWorkspace(fetchImpl)).dbEpoch); setResetConfirm(null);
				setBackupResult({ restored: true, text: "工作区数据已清空，可刷新或立即导入备份。" });
			} else {
				const warning = await downloadWorkspace(fetchImpl);
				if (warning) setBackupError(warning); else if (warning === "") setBackupResult({ text: "备份已导出。" });
			}
		} catch (err) {
			const status = err instanceof ApiError ? err.status : 0;
			setBackupError(status === 429 ? "已有导出任务、恢复或清空任务，请稍后重试" : status === 409
				? (kind === "reset" ? "当前有运行中的任务，请先停止后再清空工作区。" : "工作区已有历史记录或同名文件，请先点击「清空数据」后再导入恢复。")
				: kind === "reset" ? "清空失败，请检查权限和连接后重试。" : kind === "import" ? "恢复失败，请检查备份文件和写入权限。" : "导出失败，请检查权限和连接后重试");
		} finally { setBusy(null); }
	};
	return <section className={className}><div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 max-md:px-4">
		<div className="min-w-0 flex-1 basis-64"><h2 className="text-meta font-semibold text-ink">{managedRuntime ? "工作区数据备份" : "本地数据"}</h2>
			<p className="text-caption text-muted">备份对话、工单、记忆、报告和附件。文件原件未经脱敏。恢复前需先清空当前工作区。</p>
		</div>
		<Button size="sm" variant="secondary" loading={busy === "export"} disabled={!!busy} onClick={() => void runAction("export")}>{busy === "export" ? "正在导出…" : "导出备份"}</Button>
		<Button size="sm" variant="secondary" loading={busy === "markdown"} disabled={!!busy} onClick={() => void runAction("markdown")}>{busy === "markdown" ? "正在导出…" : "导出对话记录 (.md)"}</Button>
		<Button ref={importRef} size="sm" variant="secondary" loading={busy === "import"} disabled={!!busy} onClick={() => picker.current?.click()}>{busy === "import" ? "正在恢复…" : "导入恢复"}</Button>
		<Button size="sm" variant="danger" className="ml-2 max-md:ml-0" loading={busy === "reset"} disabled={!!busy} onClick={() => { setResetConfirm(resetConfirm === null ? "" : null); setBackupError(""); }}>{busy === "reset" ? "正在清空…" : "清空数据"}</Button>
		<input hidden ref={picker} type="file" accept=".json,application/json" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; setPendingFile(file); }} />
		{pendingFile && <ConfirmPopover anchorRef={importRef} message="只导入可信来源的备份。恢复历史记录和文件到当前空工作区？" label="确认"
			onClose={() => setPendingFile(undefined)} onConfirm={() => void runAction("import", pendingFile)} />}
		{resetConfirm !== null && <div className="flex basis-full flex-wrap items-center gap-2 rounded-lg border border-danger-edge bg-danger-surface px-3.5 py-2 text-caption text-danger-ink">
			<span>{managedRuntime ? "将永久清空全部对话、工单、记忆、报告和附件，请输入「清空」确认：" : "将永久清空全部对话、工单、记忆、报告和附件（保留代码目录与模型配置），请输入「清空」确认："}</span>
			<input type="text" value={resetConfirm} onChange={e => setResetConfirm(e.target.value)} placeholder="输入「清空」" aria-label="确认清空工作区" className="h-7 w-28 rounded-sm border border-input-edge bg-sheet px-2 text-caption text-ink" />
			<Button size="sm" variant="danger" loading={busy === "reset"} disabled={!!busy || resetConfirm.trim() !== "清空"} onClick={() => void runAction("reset")}>确认清空</Button>
			<Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setResetConfirm(null)}>取消</Button>
		</div>}
		{backupError && <span role="alert" className="basis-full text-caption text-danger-ink">{backupError}</span>}
		{backupResult && <span role="status" className="basis-full text-caption text-muted">{backupResult.text}{backupResult.restored && <button className="underline" onClick={() => location.reload()}>刷新查看</button>}</span>}
	</div></section>;
}

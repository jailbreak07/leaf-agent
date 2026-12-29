import { Activity } from "lucide-react";
import { useState } from "react";
import { downloadDiagnostics, fetchDiagnostics } from "@/data/api.ts";
import { useSyncSlice } from "@/data/sync-store.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { Button, useCopyFeedback } from "@/ui/index.ts";

export function DiagnosticsSection({ className, fetchImpl }: { className: string; fetchImpl?: typeof fetch }) {
	const build = useSyncSlice(s => s.build), initial = useSyncSlice(s => s.initialBuild);
	const [busy, setBusy] = useState<"copy" | "save" | null>(null);
	const [error, setError] = useState(""), { copyState, copy, reset } = useCopyFeedback();

	async function run(action: "copy" | "save") {
		setBusy(action);
		setError(""); reset();
		try {
			if (action === "save") {
				if (await downloadDiagnostics(fetchImpl)) showToast({ message: "诊断文件已导出。", tone: "ok" });
			} else if (!await copy(fetchDiagnostics(fetchImpl))) setError("复制失败");
		} catch { setError("导出失败"); }
		finally { setBusy(null); }
	}

	return <section aria-labelledby="settings-diagnostics-heading" className={className}>
		<div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 max-md:px-4">
			<div className="flex items-center gap-2"><Activity className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-diagnostics-heading" className="text-meta font-semibold text-ink">诊断日志</h2></div>
			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" loading={busy === "copy"} disabled={!!busy} onClick={() => run("copy")} aria-live="polite">{copyState === "copied" ? "已复制" : "复制诊断日志"}</Button>
				<Button size="sm" loading={busy === "save"} disabled={!!busy} onClick={() => run("save")}>导出诊断文件</Button>
				{error && <span role="alert" className="text-caption text-danger-ink">{error}</span>}
			</div>
		</div>
		{build && <p className="break-all px-5 pb-4 text-caption text-muted max-md:px-4">服务构建 {build}{initial !== build && ` · 本页初次连接 ${initial}`}</p>}
	</section>;
}

import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@/core/state/utils.ts";
import { ApiError } from "@/core/protocol/types.ts";
import { formatActiveRuntimeDisplay, normalizeRuntimeMode } from "@/data/active-runtime.ts";
import { apiFetch } from "@/data/api.ts";
import { markHintDone } from "@/ui/ContextualHint.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { Button } from "@/ui/primitives/index.ts";
const endpoint = "/api/onboarding/discovery";
const discoveryFallback = "自动探索设置未能同步，请稍后重试";
interface Source { id: string; label: string; dir: string; kind?: "agent" | "repo" }
interface Plan { receiver: string; model: string; sources: Source[] }
const cliLabels: Record<string, string> = { "agy-cli": "Antigravity（反重力）", "claude-cli": "Claude Code", "codex-cli": "Codex", kimi: "Kimi Code" };
function receiverLabel({ receiver, model }: Plan) {
	const display = formatActiveRuntimeDisplay({ runtimeMode: normalizeRuntimeMode(receiver), model });
	return display.isLocalCli ? `${cliLabels[display.runtimeMode] ?? display.runtimeLabel} · ${display.modelLabel}` : `${receiver} · ${model}`;
}
export default function Discovery({ close, onChat }: { close: () => void; onChat?: () => void }) {
	const [plan, setPlan] = useState<Plan>(), [selected, select] = useState<string[]>([]);
	const [pending, setPending] = useState<"" | "scan" | "skip">(""), [attempt, retry] = useState(0);
	const [error, setError] = useState(""), [gaps, setGaps] = useState<string[]>([]);
	const mounted = useRef(true), dismissed = useRef(false);
	const handleClose = () => { dismissed.current = true; markHintDone("scanned"); close(); };
	useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
	useEffect(() => {
		const controller = new AbortController();
		void apiFetch<Plan>(endpoint, { signal: controller.signal }).then(data => {
			if (!controller.signal.aborted) { if (!data.sources.length) { setPlan(data); select([]); setError(""); return; } select(data.sources.map(s => s.id)); setPlan(data); setError(""); }
		}).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err, discoveryFallback)); });
		return () => controller.abort();
	}, [attempt]);
	async function submit(ids: string[]) {
		const isSkip = !ids.length, enterChat = () => { if (mounted.current && !dismissed.current) { close(); onChat?.(); } };
		const finish = () => { markHintDone("scanned"); enterChat(); };
		dismissed.current = false;
		if (!plan) return isSkip ? finish() : enterChat();
		setPending(isSkip ? "skip" : "scan"); setError(""); setGaps([]);
		try {
			const result = await apiFetch<{ empty?: boolean; gaps?: string[] }>(endpoint, { method: "POST", body: { plan, selected: ids } });
			if (isSkip) return finish();
			if (typeof result.empty !== "boolean") throw new Error("盘点结果无效");
			if (result.empty && result.gaps?.length) return setGaps(result.gaps);
			if (result.empty) showToast({ message: "所选目录暂无近两周未收尾记录，已进入主对话" });
			finish();
		} catch (err) {
			if (isSkip) return finish();
			if (err instanceof ApiError && (err.status === 400 || err.status === 409)) {
				try {
					const next = await apiFetch<Plan>(endpoint);
					if (!mounted.current) return;
					if (!next.sources.length) { setPlan(next); select([]); setError(""); return; }
					const kept = ids.filter(id => next.sources.some(s => s.id === id));
					setPlan(next); select(kept.length ? kept : next.sources.map(s => s.id));
					setError(err.status === 400 || next.model !== plan.model || next.receiver !== plan.receiver ? "模型或扫描范围已更新，请重新核对后再批准。" : errorMessage(err, discoveryFallback));
				} catch (e) {
					if (!mounted.current) return;
					setPlan(undefined); select([]); setError(errorMessage(e, discoveryFallback));
				}
				return;
			}
			setError(errorMessage(err, discoveryFallback));
		} finally { if (mounted.current) setPending(""); }
	}

	const scanning = pending === "scan", skipping = pending === "skip", busy = !!pending, sources = plan?.sources ?? [];
	if (!plan && !error) return null;
	const workspace = sources.filter(s => s.id === "workspace"), repos = sources.filter(s => s.id !== "workspace" && (s.kind === "repo" || s.id.startsWith("repo:"))), agents = sources.filter(s => !workspace.includes(s) && !repos.includes(s));
	const macProtected = /mac/i.test(navigator.platform) && sources.some(s => selected.includes(s.id) && /\/(Desktop|Documents|Downloads)(\/|$)/i.test(s.dir));
	const count = (group: Source[]) => group.filter(s => selected.includes(s.id)).length;
	function checkbox(group: Source[], label: string, hint?: string) {
		const n = count(group);
		return <label key={group[0]!.id} className="flex cursor-pointer items-start gap-2 py-1 break-all">
			<input type="checkbox" className="mt-1 shrink-0 accent-accent" disabled={busy} checked={n === group.length} ref={el => { if (el) el.indeterminate = n > 0 && n < group.length; }}
				onChange={e => select(e.target.checked ? [...new Set([...selected, ...group.map(s => s.id)])] : selected.filter(id => !group.some(s => s.id === id)))} />
			<span className={hint ? "font-medium" : "text-caption text-ink-2"}>{label}{hint && <span className="block text-caption font-normal text-muted">{hint}</span>}</span>
		</label>;
	}
	return <Dialog open onClose={handleClose} dismissible={!scanning} className="[--container-dialog:560px]" title="盘点本机现有项目" description={macProtected ? "首次读取桌面、文稿或下载目录时，Mac 可能会询问是否允许访问。" : "Leaf 会在主对话列出可以接着做的事。"}
		footer={<div className="flex flex-wrap justify-end gap-2">
			<Button variant="ghost" loading={skipping} disabled={scanning} onClick={() => void submit([])}>{skipping ? "正在进入对话…" : "不扫描，直接对话"}</Button>
			{!plan && error ? <Button onClick={() => retry(attempt + 1)}>重试</Button> : <Button variant="primary" loading={scanning} disabled={busy || !selected.length} onClick={() => void submit(selected)}>{scanning ? "正在盘点…" : gaps.length ? "重试" : "开始盘点"}</Button>}
		</div>}>
		<div className="space-y-3 text-meta">
			{error && <p role="alert">{error}</p>}
			{gaps.length > 0 && <ul role="status" className="list-inside list-disc rounded-md bg-warn-surface p-3 break-all text-warn-ink" ref={el => el?.scrollIntoView?.({ block: "nearest" })}>{gaps.map((gap, i) => <li key={i}>{gap}</li>)}</ul>}
			{plan && sources.length > 0 && <>
				<div className="rounded-[10px] border border-rule p-3">
					<div className="mb-1 flex items-center justify-between font-medium">要盘点哪些内容？<button type="button" disabled={busy} className="text-caption text-accent" onClick={() => select(selected.length === sources.length ? [] : sources.map(s => s.id))}>{selected.length === sources.length ? "取消全选" : "全部选中"}</button></div>
					{!!workspace.length && checkbox(workspace, "当前工作目录", workspace[0]!.dir + " · 读取分支、变更文件名、近期提交与项目规则")}
					{!!repos.length && <>{checkbox(repos, `桌面、文稿、下载等目录中的项目（共 ${repos.length} 项）`, "只扫描勾选的目录")}<details className="ml-5 text-caption"><summary className="cursor-pointer text-accent">选择目录（已选 {count(repos)}/{repos.length}）</summary>{repos.map(s => checkbox([s], s.label + " · " + s.dir))}</details></>}
					{!!agents.length && <>{checkbox(agents, `近期编程工具提问记录（共 ${agents.length} 项）`, "读取近 14 天的提问片段")}<div className="ml-5 flex flex-wrap gap-x-3">{agents.map(s => <span key={s.id} title={s.dir}>{checkbox([s], cliLabels[normalizeRuntimeMode(s.id)] ?? s.label)}</span>)}</div></>}
				</div>
				<p className="text-caption break-words text-ink-2">盘点时只读不改，仅向 {receiverLabel(plan)} 发送所选路径、项目摘要、提问片段及工具的套餐和用量。Leaf 会记住目录，等你回复编号或点名项目后才可修改文件。</p>
			</>}
		</div>
	</Dialog>;
}

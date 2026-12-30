import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/data/api.ts";
import { Button } from "@/ui/desktop/primitives.tsx";

type Project = { projectPath: string; projectName: string; sources: string[]; segmentCount: number; lastActiveAt: string | null };
type Preview = { projects: Project[] };
type ImportResponse = { imported?: number; skipped?: number };

function normalizeProjectPath(rawPath: string): string {
	const raw = rawPath.trim();
	const windowsPath = /^[a-z]:[\\/]/i.test(raw) || raw.startsWith("\\\\");
	const normalized = raw.replace(/\\/g, "/").replace(/\/+/g, "/");
	const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
	return windowsPath ? trimmed.toLowerCase() : trimmed;
}

function isPathOrDescendant(path: string, parent: string): boolean {
	if (path === parent) return true;
	if (parent === "/") return path.startsWith("/");
	return path.startsWith(`${parent}/`);
}

function matchesWorkspace(projectPath: string, workspaceDir?: string | null): boolean {
	if (!workspaceDir?.trim()) return false;
	const project = normalizeProjectPath(projectPath);
	const workspace = normalizeProjectPath(workspaceDir);
	if (!project || !workspace) return false;
	return isPathOrDescendant(project, workspace) || isPathOrDescendant(workspace, project);
}

function defaultSelectedProjects(projects: readonly Project[], workspaceDir?: string | null): Set<string> {
	const match = projects.find(project => matchesWorkspace(project.projectPath, workspaceDir));
	return match ? new Set([match.projectPath]) : new Set();
}

function splitPathSegments(rawPath: string): string[] {
	return rawPath.replace(/\\/g, "/").split("/").filter(Boolean);
}

function buildProjectDisplayLabels(projects: readonly Project[]): Map<string, string> {
	const labels = new Map<string, string>();
	const byName = new Map<string, Project[]>();
	for (const project of projects) {
		const key = project.projectName.trim().toLowerCase();
		const group = byName.get(key);
		if (group) group.push(project);
		else byName.set(key, [project]);
	}
	for (const group of byName.values()) {
		if (group.length === 1) {
			const only = group[0]!;
			labels.set(only.projectPath, only.projectName);
			continue;
		}
		const segsList = group.map(project => splitPathSegments(project.projectPath));
		const maxDepth = Math.max(...segsList.map(segs => segs.length), 1);
		const candidateAt = (index: number, depth: number): string => {
			const segs = segsList[index]!;
			if (segs.length === 0 || depth > segs.length) return group[index]!.projectPath;
			return segs.slice(-depth).join("/");
		};
		for (let i = 0; i < group.length; i += 1) {
			const project = group[i]!;
			let chosen = project.projectPath;
			for (let depth = 2; depth <= maxDepth; depth += 1) {
				const candidate = candidateAt(i, depth);
				const collides = group.some((_, otherIdx) => otherIdx !== i && candidateAt(otherIdx, depth) === candidate);
				if (!collides) {
					chosen = candidate;
					break;
				}
			}
			labels.set(project.projectPath, chosen);
		}
	}
	return labels;
}

export function CliHistoryImportCard({
	onboarding = false,
	workspaceDir,
	onSelectedProjectsChange,
}: {
	onboarding?: boolean;
	workspaceDir?: string | null;
	onSelectedProjectsChange?: (projects: string[]) => void;
}) {
	const [projects, setProjects] = useState<Project[]>([]);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const selectionTouchedRef = useRef(false);
	const workspaceDirRef = useRef(workspaceDir);
	useEffect(() => { workspaceDirRef.current = workspaceDir; }, [workspaceDir]);
	const displayLabels = useMemo(() => buildProjectDisplayLabels(projects), [projects]);
	useEffect(() => {
		onSelectedProjectsChange?.(dismissed ? [] : [...selected]);
	}, [dismissed, onSelectedProjectsChange, selected]);
	const scan = useCallback(async (manual = false, signal?: AbortSignal) => {
		try {
			const result = await apiFetch<Preview>("/api/onboarding/cli-history", { signal });
			if (signal?.aborted) return;
			const list = (result.projects ?? []).filter(project => project.segmentCount > 0);
			setProjects(list);
			if (!selectionTouchedRef.current) {
				setSelected(defaultSelectedProjects(list, workspaceDirRef.current));
			}
			setStatus(list.length === 0 ? "暂未在本机发现可导入的 Claude Code 或 Codex 会话" : manual ? `已发现 ${list.length} 个可导入项目` : "");
		} catch { if (!signal?.aborted) setStatus("未能读取本机历史目录，请稍后重试"); }
	}, [onboarding]);
	useEffect(() => {
		const controller = new AbortController();
		void scan(false, controller.signal);
		return () => controller.abort();
	}, [scan]);
	useEffect(() => {
		if (!selectionTouchedRef.current) setSelected(defaultSelectedProjects(projects, workspaceDir));
	}, [projects, workspaceDir]);
	const toggle = (path: string) => {
		selectionTouchedRef.current = true;
		setSelected(prev => { const next = new Set(prev); if (next.has(path)) next.delete(path); else next.add(path); return next; });
	};
	const importSelected = async () => {
		if (busy || !selected.size) return;
		selectionTouchedRef.current = true;
		setBusy(true);
		try {
			const result = await apiFetch<ImportResponse>("/api/onboarding/cli-history/import", { method: "POST", body: { projects: [...selected] } });
			const imported = typeof result?.imported === "number" && Number.isFinite(result.imported) ? result.imported : 0;
			const skipped = typeof result?.skipped === "number" && Number.isFinite(result.skipped) ? result.skipped : 0;
			if (imported > 0) {
				setStatus("已导入所选项目会话，现在可以直接接着聊");
				setSelected(new Set());
				if (onboarding) setDismissed(true);
			} else if (skipped > 0) {
				setStatus("所选项目的会话此前已导入过，无需重复导入");
			} else {
				setStatus("未找到可导入的会话，请重新扫描后重试");
			}
		} catch { setStatus("导入未完成，请稍后重试"); }
		finally { setBusy(false); }
	};
	const clear = async () => {
		try { await apiFetch("/api/onboarding/cli-history", { method: "DELETE" }); setStatus("已从当前工作区清除导入的历史会话"); }
		catch { setStatus("清除未完成，请稍后重试"); }
	};
	if (onboarding && (dismissed || !projects.length)) {
		return dismissed && status ? <p role="status" className="ldk-field-hint">{status}</p> : null;
	}
	const projectRows = projects.map((project) => (
		<label key={project.projectPath} className="flex min-w-0 items-center gap-2 py-1.5 text-meta" title={project.projectPath}>
			<input type="checkbox" className="ldk-check" checked={selected.has(project.projectPath)}
				disabled={busy} onChange={() => toggle(project.projectPath)} />
			<span className="min-w-0 flex-1">
				<span className="block truncate font-medium">{displayLabels.get(project.projectPath) ?? project.projectName}</span>
				{!onboarding && <code className="block truncate text-caption text-muted">{project.projectPath}</code>}
			</span>
			<span className="shrink-0 text-caption text-muted">{project.sources.join(" · ")} · {project.segmentCount} 段会话</span>
		</label>
	));
	if (onboarding) return (
		<section className="ldk-step-block" data-cli-history-import="" aria-busy={busy}>
			<h3 className="ldk-step-title">顺手导入本机 Claude / Codex 历史会话</h3>
			<div className="max-h-28 overflow-y-auto">{projectRows}</div>
			<div className="flex items-center gap-2">
				<Button variant="secondary" busy={busy} disabled={!selected.size} onClick={() => void importSelected()}>一键导入</Button>
				<Button variant="ghost" disabled={busy} onClick={() => { setDismissed(true); setStatus(""); }}>暂不导入</Button>
			</div>
			{status && <p role="status" className="ldk-field-hint">{status}</p>}
		</section>
	);
	return <section className="ldk-step-block gap-1.5" data-cli-history-import="">
		<div className="ldk-step-head"><span className="ldk-step-title">接手本机已有的 Claude Code / Codex 项目记忆</span></div>
		<p className="ldk-field-hint">列出本机发现的历史会话项目，勾选你要接着推进的目录；导入后无需从头交代背景。</p>
		{projectRows}
		<div className="flex flex-wrap gap-2"><Button variant="secondary" disabled={busy} onClick={() => void scan(true)}>扫描本机历史会话</Button><Button variant="primary" busy={busy} disabled={!selected.size} onClick={() => void importSelected()}>导入所选项目</Button><Button variant="ghost" disabled={busy} onClick={() => void clear()}>清除已导入历史</Button></div>
		<p className="ldk-field-hint">先扫描本机项目目录摘要，只有你勾选并点击导入的会话才会写入当前工作区索引；全程只读、不修改原始 ~/.claude 或 ~/.codex 文件，且可随时一键清除。</p>{status ? <p role="status" className="ldk-field-hint">{status}</p> : null}
	</section>;
}

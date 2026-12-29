import type { TurnTraceStep } from "./turn-trace.ts";
import { asRecord, pickString } from "./utils.ts";

/** Backend 16 KB tool-output ceiling plus headroom for trailing truncation marker; 32 KB tool-argument ceiling. */
export const MAX_OUTPUT_CHARS = 16_640, MAX_DETAIL_CHARS = 32_768;
const MAX_SUMMARY_CHARS = 160, MAX_TARGET_CHARS = 72;
const CONTENT_ARG_KEYS = ["content", "contents", "patch", "diff", "old_string", "new_string", "oldString", "newString", "old_str", "new_str", "Target", "Replacement", "target", "replacement", "Edits", "edits", "Content", "CodeContent", "text"] as const;

const FILE_EDIT_TYPES = new Set(["file_change", "filechange", "file_edit", "edit_file", "write_file", "patch", "apply_patch", "multi_edit", "multi_replace_file_content"]);
const FILE_PATH_KEYS = ["path", "Path", "filePath", "file_path", "filename", "file", "File", "target", "Target", "TargetFile", "AbsolutePath"] as const;

function objectPath(value: Record<string, unknown>): string | undefined {
	for (const key of FILE_PATH_KEYS) if (typeof value[key] === "string" && value[key].trim()) return value[key] as string;
	return undefined;
}

function objectText(value: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) if (typeof value[key] === "string" && (value[key] as string).trim()) return value[key] as string;
	return undefined;
}

function countLines(text: string): number {
	return Math.max(1, text.split(/\r?\n/).length);
}

function makeUnifiedEdit(path: string | undefined, oldText: string | undefined, newText: string | undefined, rawDiff?: string): string | undefined {
	const diff = rawDiff?.trim();
	if (diff) {
		if (/^diff --git |^---\s|^@@\s/m.test(diff)) {
			if (path && !/^---\s/m.test(diff)) return `--- a/${path}\n+++ b/${path}\n${diff}`;
			return diff;
		}
		if (path) return `--- a/${path}\n+++ b/${path}\n${diff}`;
		return diff;
	}
	if (path === undefined || (oldText === undefined && newText === undefined)) return undefined;
	const before = oldText ?? "", after = newText ?? "";
	return [`--- a/${path}`, `+++ b/${path}`, `@@ -1,${countLines(before)} +1,${countLines(after)} @@`, ...before ? before.split(/\r?\n/).map((line) => `-${line}`) : [], ...after ? after.split(/\r?\n/).map((line) => `+${line}`) : []].join("\n");
}

function formatEditRecord(value: Record<string, unknown>, fallbackPath?: string): string | undefined {
	const explicitPath = objectText(value, ["path", "Path", "filePath", "file_path", "filename", "file", "File", "TargetFile", "AbsolutePath"]);
	const targetIsPath = !explicitPath && typeof value.Target === "string" && typeof value.Replacement === "string";
	const path = explicitPath ?? (targetIsPath ? value.Target as string : objectPath(value)) ?? fallbackPath;
	const rawDiff = objectText(value, ["diff", "patch", "unified_diff", "unifiedDiff"]);
	const oldText = objectText(value, ["old_string", "oldString", "old_str", "before", "original", ...(targetIsPath ? [] : ["Target"])]);
	const newText = objectText(value, ["new_string", "newString", "new_str", "after", "replacement", "Replacement", "content", "contents"]);
	const rendered = makeUnifiedEdit(path, oldText, newText, rawDiff);
	if (rendered) return rendered;
	if (path && typeof value.kind === "string") {
		const kind = value.kind.toLowerCase();
		if (kind === "delete" || kind === "deleted" || kind === "remove") return `--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@`;
		if (kind === "create" || kind === "created" || kind === "add" || kind === "added") return `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,0 @@`;
	}
	return undefined;
}

/** Converts common Codex file_change and multi-edit payloads into readable unified diff text. */
function formatFileEditPayload(input: unknown): string | undefined {
	if (typeof input === "string") {
		if (/^diff --git |^---\s|^@@\s/m.test(input)) return input.trim();
		try { return formatFileEditPayload(JSON.parse(input)); } catch { return undefined; }
	}
	const rec = asRecord(input);
	if (!rec) return undefined;
	const type = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
	const changes = Array.isArray(rec.changes) ? rec.changes : undefined;
	const edits = Array.isArray(rec.Edits) ? rec.Edits : Array.isArray(rec.edits) ? rec.edits : undefined;
	const records = changes ?? edits;
	if (records) {
		const rendered = records.map((item) => asRecord(item) ? formatEditRecord(asRecord(item)!) : undefined).filter((item): item is string => Boolean(item));
		if (rendered.length) return rendered.join("\n");
	}
	if (type && FILE_EDIT_TYPES.has(type)) {
		const rendered = formatEditRecord(rec);
		if (rendered) return rendered;
	}
	const direct = formatEditRecord(rec);
	if (direct && (FILE_EDIT_TYPES.has(type) || FILE_PATH_KEYS.some((key) => key in rec) && CONTENT_ARG_KEYS.some((key) => key in rec))) return direct;
	return undefined;
}

/** Human-facing file edit summary used by live and persisted tool rows. */
function formatFileEditSummary(input: unknown): string | undefined {
	let value = input;
	if (typeof value === "string") { try { value = JSON.parse(value); } catch { return undefined; } }
	const rec = asRecord(value);
	if (!rec) return undefined;
	const list = Array.isArray(rec.changes) ? rec.changes : Array.isArray(rec.Edits) ? rec.Edits : Array.isArray(rec.edits) ? rec.edits : undefined;
	const records = list?.map((item) => asRecord(item)).filter((item): item is Record<string, unknown> => Boolean(item));
	const entries = records && records.length ? records : [rec];
	const paths = entries.map(objectPath).filter((path): path is string => Boolean(path));
	if (!paths.length) return undefined;
	if (paths.length > 1) return `更新 ${paths[0]} 等 ${paths.length} 个文件`;
	const kind = typeof entries[0]!.kind === "string" ? entries[0]!.kind.toLowerCase() : "";
	const verb = kind === "create" || kind === "created" || kind === "add" || kind === "added" ? "新建" : kind === "delete" || kind === "deleted" || kind === "remove" ? "删除" : "更新";
	return `${verb} ${paths[0]}`;
}

export function isUnifiedDiffText(text: string | undefined): boolean {
	return Boolean(text && /^(?:diff --git |---\s+a?\/|\+\+\+\s+b?\/|@@\s)/m.test(text));
}

export function formatToolDetail(raw: string | undefined): string | undefined {
	if (!raw?.trim()) return undefined;
	const edit = formatFileEditPayload(raw);
	if (edit) return edit;
	if (raw.trimStart().startsWith("{")) {
		try {
			const rec = asRecord(JSON.parse(raw));
			const command = rec && pickString(rec.command, rec.cmd, rec.CommandLine, rec.commandLine);
			if (command) return command;
		} catch { /* retain non-JSON detail */ }
	}
	return raw;
}

export const READ_TOOLS = new Set(["read_file", "read", "view_file", "view_file_outline", "view_code_item", "cat"]);
export const SEARCH_TOOLS = new Set(["grep", "grep_search", "search", "find_by_name", "glob", "ripgrep", "rg"]);
export const EDIT_TOOLS = new Set(["edit_file", "write_file", "write", "edit", "patch", "apply_patch", "replace_file_content", "multi_replace_file_content", "create_file", "write_to_file", "file_change", "filechange", "file_edit", "multi_edit"]);
export const CMD_TOOLS = new Set(["run_command", "bash", "shell", "exec", "execute", "terminal"]);
export const USER_POST_RE = /\bctx(?:\.(?:exe|cmd|bat|ps1))?["']?\s+post\b(?:[^\n;&|]|`\r?\n)*?--to(?:\s+|=)["']?(?:[^"'\s;&|]*,)?user\b/i;
export const isUserPostCommand = (toolName: string | undefined, ...texts: Array<string | undefined>): boolean =>
	![READ_TOOLS, SEARCH_TOOLS, EDIT_TOOLS].some((g) => g.has(normalizeToolKey(toolName))) && texts.some((t) => Boolean(t && USER_POST_RE.test(t)));
const FILE_TOOLS = new Set([...READ_TOOLS, ...EDIT_TOOLS, "list_dir"]);
const toolLabels = (tools: ReadonlySet<string>, label: string) => Object.fromEntries([...tools].map(key => [key, label]));
const TOOL_VERBS: Readonly<Record<string, string>> = {
	...toolLabels(CMD_TOOLS, "运行命令"), ...toolLabels(READ_TOOLS, "读取文件"), ...toolLabels(EDIT_TOOLS, "编辑文件"), ...toolLabels(SEARCH_TOOLS, "搜索"),
	send_command_input: "运行命令", command_status: "查看命令状态", list_dir: "浏览目录", ls: "浏览目录",
	search_web: "网页搜索", web_search: "网页搜索", read_url_content: "读取网页", fetch_url: "读取网页", webfetch: "读取网页",
	invoke_subagent: "调用子代理", define_subagent: "调用子代理", manage_subagents: "调用子代理", agent: "调用子代理", task: "调用子代理", subagent: "调用子代理",
	send_message: "发送消息", ask_question: "询问确认", update_steps: "更新计划", todo_write: "更新计划",
};

export function clipLine(line: string, max = MAX_SUMMARY_CHARS): string {
	const flat = line.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
export function trimBlock(raw: string | undefined | null): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
	return cleaned.trim() ? cleaned : undefined;
}
export const capBlock = (raw: string, max: number): string => raw.length > max ? `${raw.slice(0, max)}…` : raw;
export const firstMeaningfulLine = (raw: string) => raw.split("\n").find((line) => line.trim())?.trim() ?? "";
const OUTPUT_GAP = "\n… 已省略中间刷屏输出，保留末尾关键日志 …\n";
const HEAD_CHARS = 5 * 1024, TAIL_CHARS = MAX_OUTPUT_CHARS - HEAD_CHARS - OUTPUT_GAP.length;
export function appendCapped(prev = "", chunk: string): string {
	if (prev.length + chunk.length <= MAX_OUTPUT_CHARS) return prev + chunk;
	const head = prev.length >= HEAD_CHARS ? prev.slice(0, HEAD_CHARS) : prev + chunk.slice(0, HEAD_CHARS - prev.length);
	const tail = chunk.length >= TAIL_CHARS ? chunk.slice(-TAIL_CHARS) : prev.slice(chunk.length - TAIL_CHARS) + chunk;
	return head + OUTPUT_GAP + tail;
}

export function pickBlock(...values: unknown[]): string | undefined {
	for (const v of values) if (typeof v === "string") { const b = trimBlock(v); if (b) return b; }
	return undefined;
}

export function stringifyCompactArg(input: unknown): string | undefined {
	if (typeof input === "string") return formatFileEditPayload(input) ?? trimBlock(input);
	const rec = asRecord(input);
	if (!rec) return undefined;
	const edit = formatFileEditPayload(rec);
	if (edit) return capBlock(edit, MAX_DETAIL_CHARS);
	const direct = pickBlock(rec.command, rec.cmd, rec.CommandLine, rec.commandLine, rec.query, rec.Query, rec.pattern, rec.Pattern, rec.url);
	if (direct) return direct;
	const bareTarget = pickBlock(rec.path, rec.Path, rec.filePath, rec.file_path, rec.File, rec.file, rec.DirectoryPath);
	if (!bareTarget) {
		const text = pickBlock(rec.text);
		if (text && Object.keys(rec).length === 1) return text;
	} else if (!CONTENT_ARG_KEYS.some((key) => rec[key] !== undefined && rec[key] !== null)) return bareTarget;
	try { return capBlock(JSON.stringify(rec, null, 2), MAX_DETAIL_CHARS); } catch { return undefined; }
}

export function formatToolDisplay(toolName: string, detail?: string): string {
	const firstLine = detail ? clipLine(firstMeaningfulLine(detail)) : "";
	return firstLine ? `${toolName}: ${firstLine}` : toolName;
}
export function normalizeToolKey(toolName?: string): string {
	const raw = toolName?.trim() ?? "";
	return raw.slice(raw.lastIndexOf(":") + 1).trim().toLowerCase();
}
export function humanizeToolName(toolName?: string): string {
	const key = normalizeToolKey(toolName);
	return !key || key === "tool" || key === "工具" ? "执行工具" : TOOL_VERBS[key] ?? toolName!.trim();
}
function shortenPathLastTwo(raw: string): string {
	const normalized = raw.trim().replace(/\\/g, "/").replace(/\/+$/, ""), segs = normalized.split("/").filter(Boolean);
	return segs.length <= 2 ? normalized : segs.slice(-2).join("/");
}

function extractJsonTarget(detail: string, fileTool: boolean): string | undefined {
	if (!detail.trimStart().startsWith("{")) return undefined;
	try {
		const rec = asRecord(JSON.parse(detail));
		if (!rec) return undefined;
		const summary = pickString(rec.toolSummary, rec.tool_summary);
		if (summary) return summary;
		return fileTool
			? pickString(rec.file_path, rec.filePath, rec.path, rec.Path, rec.File, rec.file, rec.DirectoryPath, rec.TargetFile, rec.AbsolutePath)
			: pickString(rec.CommandLine, rec.command, rec.cmd, rec.query, rec.Query, rec.pattern, rec.Pattern, rec.SearchPath, rec.url, rec.Url, rec.path, rec.Path, rec.filePath, rec.DirectoryPath, rec.File, rec.Prompt, rec.prompt);
	} catch { return undefined; }
}

/** Prioritizes `step.summary` -> shortened last-2-segments path for file tools -> cleaned 1-line head. */
export function formatToolTarget(step: Pick<TurnTraceStep, "toolName" | "summary" | "detail" | "text">, maxChars = MAX_TARGET_CHARS): string {
	const fileTool = FILE_TOOLS.has(normalizeToolKey(step.toolName));
	let target = step.summary?.trim();
	if (!target) {
		const name = step.toolName?.trim(), text = step.text.trim();
		const prefixed = name && text.toLowerCase().startsWith(`${name.toLowerCase()}:`);
		const source = step.detail?.trim() || (prefixed ? text.slice(name.length + 1).trim() : text);
		if (!source || (name && source.toLowerCase() === name.toLowerCase())) return "";
		target = source;
	}
	if (target.startsWith("{")) target = extractJsonTarget(target, fileTool) ?? "";
	else if (!step.summary) target = firstMeaningfulLine(target);
	const path = fileTool && /[\\/]/.test(target) && (!/\s/.test(target) || (!step.summary?.trim() && /^(?:\/|~[\\/]|(?:\.\.?[\\/])|[A-Za-z]:[\\/]|\\\\)/.test(target) && !/[\r\n]/.test(target)));
	return clipLine(path ? shortenPathLastTwo(target) : target, maxChars);
}

export function formatStepHumanSummary(step: TurnTraceStep): string {
	if (step.kind !== "tool") return "正在思考…";
	const fileSummary = formatFileEditSummary(step.detail);
	if (fileSummary) return fileSummary;
	if (EDIT_TOOLS.has(normalizeToolKey(step.toolName)) && step.summary && /^(?:新建|更新|删除)\s/.test(step.summary)) return step.summary;
	const verb = humanizeToolName(step.toolName), target = formatToolTarget(step);
	return target ? `${verb} · ${target}` : verb;
}
export function computeSummary(steps: readonly TurnTraceStep[]): string | null {
	for (let i = steps.length - 1; i >= 0; i -= 1) {
		const step = steps[i]!;
		if (step.kind === "tool") return formatStepHumanSummary(step);
		if (step.text.trim()) return "正在思考…";
	}
	return null;
}

export function formatWholeSeconds(totalSec: number): string {
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	return mins < 60 ? `${mins}m ${String(totalSec % 60).padStart(2, "0")}s` : `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
}
/** Compact step duration (`0.4s`, `3.2s`, `14s`, `1m 05s`); returns `null` if unknown/<=0. */
export const formatDurationShort = (ms: number | undefined | null): string | null =>
	typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 ? null : ms < 10_000 ? `${(Math.max(1, Math.round(ms / 100)) / 10).toFixed(1)}s` : formatWholeSeconds(Math.round(ms / 1000));

/** Merged interval union of `[ts, endTs ?? now]` across tool steps (excludes LLM gaps & parallel double-counting). */
export function computeToolExecMs(steps: readonly TurnTraceStep[], now?: number): number {
	const intervals: [number, number][] = [], liveNow = typeof now === "number" && Number.isFinite(now) ? now : undefined;
	for (const s of steps) {
		if (s.kind !== "tool" || !(s.ts > 0)) continue;
		const end = s.endTs !== undefined && Number.isFinite(s.endTs) ? s.endTs : s.status === "running" ? liveNow : undefined;
		if (end !== undefined && end > s.ts) intervals.push([s.ts, end]);
	}
	if (intervals.length === 0) return 0;
	intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let total = 0, [curStart, curEnd] = intervals[0]!;
	for (let i = 1; i < intervals.length; i += 1) {
		const [start, end] = intervals[i]!;
		if (start <= curEnd) curEnd = Math.max(curEnd, end);
		else { total += curEnd - curStart; curStart = start; curEnd = end; }
	}
	return total + (curEnd - curStart);
}

export function truncateByLines(raw: string, maxLines: number, maxChars?: number, tail = false): { text: string; totalLines: number; truncated: boolean } {
	const lines = raw.split(/\r?\n/), linesTrunc = lines.length > maxLines, byLines = linesTrunc ? (tail ? lines.slice(-maxLines) : lines.slice(0, maxLines)).join("\n") : raw;
	const charTrunc = maxChars !== undefined && byLines.length > maxChars;
	return { text: charTrunc ? tail ? `…${byLines.slice(-maxChars)}` : `${byLines.slice(0, maxChars)}…` : byLines, totalLines: lines.length, truncated: linesTrunc || charTrunc };
}

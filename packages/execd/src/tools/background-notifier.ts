// Types, duration parsers, output formatters, and Kernel Unix-socket RPC notifier
// for BackgroundTaskRegistry.

import crypto from "node:crypto";
import net from "node:net";
import { resolveIpcClientAddress } from "@leaf/platform/ipc-client-address";
import { parseWhenTime } from "../../../platform/src/time-parser.ts";

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
	ms: 1, s: 1_000, sec: 1_000, secs: 1_000,
	m: 60_000, min: 60_000, mins: 60_000,
	h: 3_600_000, hr: 3_600_000, hrs: 3_600_000,
	d: 86_400_000, day: 86_400_000, days: 86_400_000,
};

/**
 * Parse a `when` expression into an epoch millisecond `deliverAt` timestamp.
 * Supports relative durations ('30m', '10s', '2h', '1d'), unix timestamps (ms or s),
 * HH:MM time-of-day, and ISO/date strings.
 */
export function parseWhenToDeliverAt(when: unknown, nowMs: number = Date.now()): number | undefined {
	if (typeof when === "number" && Number.isFinite(when)) {
		if (when >= 1_000_000_000) {
			try {
				return parseWhenTime(String(when), nowMs);
			} catch {
				return undefined;
			}
		}
		if (when > 0) return nowMs + Math.floor(when * 1_000);
		return undefined;
	}
	if (typeof when !== "string") return undefined;
	const trimmed = when.trim();
	if (!trimmed) return undefined;

	const relMatch = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/i.exec(trimmed);
	if (relMatch) {
		const amount = Number(relMatch[1]);
		const unitMs = DURATION_UNIT_MS[relMatch[2]!.toLowerCase()];
		if (Number.isFinite(amount) && unitMs) return nowMs + Math.round(amount * unitMs);
	}
	try {
		return parseWhenTime(trimmed, nowMs);
	} catch {
		return undefined;
	}
}

const MAX_EXTEND_DURATION_MS = 7 * 86_400_000; // 7 days
const KERNEL_RPC_TIMEOUT_MS = 5_000;

export const TERMINAL_ACTOR_STATUSES: ReadonlySet<string> = new Set([
	"closed",
	"killed",
	"exited",
	"cancelled",
	"done",
]);
export const UNATTENDED_ACTOR_STATUSES: ReadonlySet<string> = new Set([
	...TERMINAL_ACTOR_STATUSES,
	"held",
	"stopped",
	"quarantined",
]);

export type BackgroundTaskStatus = "running" | "overdue" | "exited" | "killed";

export type BackgroundTaskErrorCode =
	| "INVALID_PARAMS"
	| "PERMISSION_DENIED"
	| "TASK_NOT_FOUND"
	| "INVALID_STATE"
	| "CAPACITY_EXCEEDED";

export class BackgroundTaskError extends Error {
	readonly code: BackgroundTaskErrorCode;

	constructor(code: BackgroundTaskErrorCode, message: string) {
		super(message);
		this.name = "BackgroundTaskError";
		this.code = code;
	}
}

export interface BackgroundTaskSnapshot {
	taskId: string;
	status: BackgroundTaskStatus;
	pid: number | null;
	actorId: string;
	actorKind: string | null;
	parentId: string | null;
	projectId: string | null;
	command: string;
	cwd: string;
	startedAt: number;
	finishedAt: number | null;
	elapsedMs: number;
	notifyAfterMs: number;
	notifyAt: number;
	renewalCount: number;
	exitCode: number | null;
	signal: string | null;
	stdoutTail: string;
	stderrTail: string;
	stdoutBytes: number;
	stderrBytes: number;
	outputTruncated: boolean;
	settled?: boolean;
}

export interface ActiveBackgroundTasksQueryInput {
	actorId?: string | null;
	actorIds?: readonly string[] | null;
}

export interface ActiveBackgroundTaskSummary {
	taskId: string;
	actorId: string;
	actorKind: string | null;
	parentId: string | null;
	projectId: string | null;
	status: BackgroundTaskStatus;
	pid: number | null;
	commandPreview: string;
	cwd: string;
	startedAt: number;
	elapsedMs: number;
	notifyAfterMs: number;
	notifyAt: number;
	renewalCount: number;
}

export interface ActiveBackgroundTasksQueryResult {
	activeCount: number;
	hasActive: boolean;
	activeByActor: Record<string, number>;
	tasks: ActiveBackgroundTaskSummary[];
}

export interface BackgroundTaskKernelActorInfo {
	id: string;
	kind?: string | null;
	status: string;
	parentId?: string | null;
	projectId?: string | null;
}

export interface BackgroundTaskInboxMessage {
	targetActorId: string;
	senderId: string;
	kind: "bg_task.exit" | "bg_task.overdue";
	refId?: string | null;
	readUrgency: "now";
	dedupKey?: string | null;
	payload: Record<string, unknown>;
}

export interface BackgroundTaskNotifier {
	getActor?(
		actorId: string,
		kernelSockPath?: string | null,
		fallbackProxySockPath?: string | null,
	): Promise<BackgroundTaskKernelActorInfo | null>;
	postInbox(
		msg: BackgroundTaskInboxMessage,
		kernelSockPath?: string | null,
		fallbackProxySockPath?: string | null,
	): Promise<boolean>;
}

export function formatDurationHuman(ms: number): string {
	const safe = Math.max(0, Math.round(ms));
	if (safe < 1_000) return `${safe}ms`;
	if (safe < 60_000) return `${(safe / 1_000).toFixed(safe % 1_000 === 0 ? 0 : 1)}s`;
	if (safe < 3_600_000) {
		const mins = Math.floor(safe / 60_000);
		const secs = Math.round((safe % 60_000) / 1_000);
		return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
	}
	const hrs = Math.floor(safe / 3_600_000);
	const mins = Math.round((safe % 3_600_000) / 60_000);
	return mins > 0 ? `${hrs}h${mins}m` : `${hrs}h`;
}

export function summarizeCommand(command: string, maxChars = 120): string {
	const oneLine = command.replace(/\s+/g, " ").trim();
	return oneLine.length <= maxChars ? oneLine : `${oneLine.slice(0, maxChars - 3)}...`;
}

/**
 * Parses a relative duration (`"15m"`, `"30s"`, `"1h"`, `"5000ms"`, or positive ms number)
 * into milliseconds in `[1, MAX_EXTEND_DURATION_MS]`.
 */
export function parseExtendDurationMs(raw: unknown, nowMs: number = Date.now()): number {
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw <= 0) {
			throw new BackgroundTaskError("INVALID_PARAMS", `Invalid duration ms: ${String(raw)} (expected positive number)`);
		}
		return Math.min(MAX_EXTEND_DURATION_MS, Math.max(1, Math.round(raw)));
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) {
			throw new BackgroundTaskError("INVALID_PARAMS", "Duration string must not be empty (e.g. '15m', '30m', '1h')");
		}
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
			const ms = Math.round(Number(trimmed));
			if (!Number.isFinite(ms) || ms <= 0) {
				throw new BackgroundTaskError("INVALID_PARAMS", `Invalid duration: ${JSON.stringify(raw)}`);
			}
			return Math.min(MAX_EXTEND_DURATION_MS, ms);
		}
		const deliverAt = parseWhenToDeliverAt(trimmed, nowMs);
		if (deliverAt !== undefined && deliverAt > nowMs) {
			return Math.min(MAX_EXTEND_DURATION_MS, Math.max(1, deliverAt - nowMs));
		}
	}
	throw new BackgroundTaskError(
		"INVALID_PARAMS",
		`Invalid duration ${JSON.stringify(raw)} (expected e.g. "15m", "30m", "1h", "30s", or positive ms)`,
	);
}

export function sendUnixKernelRpc(
	socketPath: string,
	payload: Record<string, unknown>,
	timeoutMs = KERNEL_RPC_TIMEOUT_MS,
	authToken?: string | null,
): Promise<{ ok: boolean; data?: unknown; error?: { code?: string; message?: string } }> {
	return new Promise((resolve, reject) => {
		const expectedId = String(payload.id ?? "");
		const normalizedAuthToken = authToken?.trim() || undefined;
		const wirePayload = normalizedAuthToken ? { ...payload, authToken: normalizedAuthToken } : payload;
		const role = payload.op === "bg.notify" ? "ctx-proxy" : "kernel";
		const sock = net.createConnection(resolveIpcClientAddress(socketPath, role));
		sock.setEncoding("utf8");
		let settled = false;
		let buf = "";

		const finish = (
			err: Error | null,
			resp?: { ok: boolean; data?: unknown; error?: { code?: string; message?: string } },
		) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { sock.destroy(); } catch { /* ignore */ }
			if (err) reject(err);
			else resolve(resp ?? { ok: false });
		};

		const timer = setTimeout(() => {
			finish(new Error(`Kernel socket RPC timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref();

		sock.once("error", (err) => finish(err));
		sock.once("close", () => {
			if (!settled) finish(new Error("Kernel socket closed before response"));
		});
		sock.once("connect", () => {
			sock.write(`${JSON.stringify(wirePayload)}\n`);
		});
		sock.on("data", (chunk: string) => {
			buf += chunk;
			let idx = buf.indexOf("\n");
			while (idx !== -1) {
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (line.length > 0) {
					try {
						const msg = JSON.parse(line) as Record<string, unknown>;
						if (msg.type === "notify" || msg.push === "live") {
							idx = buf.indexOf("\n");
							continue;
						}
						if (!expectedId || msg.id === expectedId) {
							finish(null, {
								ok: msg.ok === true,
								data: msg.data,
								error: msg.error as { code?: string; message?: string } | undefined,
							});
							return;
						}
					} catch { /* ignore malformed push line */ }
				}
				idx = buf.indexOf("\n");
			}
		});
	});
}

export function createKernelSocketNotifier(
	defaultKernelSock?: string | null,
	authToken?: string | null,
): BackgroundTaskNotifier {
	const resolvedAuthToken =
		authToken !== undefined
			? authToken?.trim() || undefined
			: process.env.LEAF_KERNEL_AUTH_TOKEN?.trim() || undefined;
	return {
		async getActor(
			actorId: string,
			kernelSockPath?: string | null,
		): Promise<BackgroundTaskKernelActorInfo | null> {
			const sock = kernelSockPath?.trim() || defaultKernelSock?.trim() || "";
			if (!sock) throw new Error("No LEAF_KERNEL_SOCK configured");
			const id = `bg-aget-${crypto.randomBytes(6).toString("hex")}`;
			const resp = await sendUnixKernelRpc(sock, { id, op: "actor.get", actorId }, undefined, resolvedAuthToken);
			if (!resp.ok) {
				if (resp.error?.code === "NOT_FOUND" || resp.error?.code === "ACTOR_NOT_FOUND") return null;
				throw new Error(resp.error?.message || resp.error?.code || "actor.get RPC failed");
			}
			if (!resp.data || typeof resp.data !== "object") return null;
			const row = resp.data as Record<string, unknown>;
			return {
				id: typeof row.id === "string" ? row.id : actorId,
				kind: typeof row.kind === "string" ? row.kind : null,
				status: typeof row.status === "string" ? row.status : "unknown",
				parentId: typeof row.parentId === "string" ? row.parentId : null,
				projectId: typeof row.projectId === "string" ? row.projectId : null,
			};
		},
		async postInbox(
			msg: BackgroundTaskInboxMessage,
			kernelSockPath?: string | null,
		): Promise<boolean> {
			const primarySock = kernelSockPath?.trim() || defaultKernelSock?.trim() || "";
			if (!primarySock) return false;
			try {
				const id = `bg-post-${crypto.randomBytes(6).toString("hex")}`;
				const resp = await sendUnixKernelRpc(
					primarySock,
					{ id, op: "inbox.post", message: msg },
					undefined,
					resolvedAuthToken,
				);
				return resp.ok;
			} catch {
				return false;
			}
		},
	};
}

function capInitialPreview(text: string, taskId: string, maxChars = 6_000): string {
	if (text.length <= maxChars) return text;
	const half = Math.floor(maxChars / 2);
	const omitted = text.length - half * 2;
	return `${text.slice(0, half)}\n...[omitted ${omitted} chars of initial output; run \`ctx show ${taskId}\` for rolling tail]...\n${text.slice(-half)}`;
}

export function formatBackgroundedBashResult(input: {
	taskId: string;
	pid: number | null;
	elapsedMs: number;
	notifyAfterMs: number;
	initialStdout: string;
	initialStderr: string;
}): string {
	const sections: string[] = [];
	const stdout = capInitialPreview(input.initialStdout.replace(/\n$/, ""), input.taskId);
	const stderr = capInitialPreview(input.initialStderr.replace(/\n$/, ""), input.taskId);
	if (stdout.length > 0) sections.push(stdout);
	if (stderr.length > 0) {
		sections.push(stdout.length > 0 ? `[stderr]\n${stderr}` : `[stderr] ${stderr}`);
	}
	sections.push(
		`[backgrounded: command is STILL RUNNING in background after ${input.elapsedMs}ms — NOT finished yet]`,
		`taskId: ${input.taskId} (pid=${input.pid ?? "unknown"}, soft overdue reminder in ${formatDurationHuman(input.notifyAfterMs)})`,
		"Next actions:",
		`  - Check status/logs:    ctx show ${input.taskId}`,
		`  - Extend soft deadline: ctx wait extend ${input.taskId} --by 15m`,
		`  - Stop command:         ctx cancel ${input.taskId}`,
		'  - Completion will automatically post a "bg_task.exit" inbox notification to wake you.',
	);
	return sections.join("\n");
}

export function buildOverdueInboxMessage(input: {
	targetActorId: string;
	taskId: string;
	actorId: string;
	ownerStatus: string;
	command: string;
	cwd: string;
	pid: number | null;
	status: BackgroundTaskStatus;
	startedAt: number;
	elapsedMs: number;
	notifyAfterMs: number;
	renewalCount: number;
	stdoutTail: string;
	stderrTail: string;
	escalated: boolean;
	escalationReason?: string;
}): BackgroundTaskInboxMessage {
	const cmdPreview = summarizeCommand(input.command);
	const header = input.escalated
		? `[bg_task.overdue] Background task ${input.taskId} owned by ${input.actorId} (status=${input.ownerStatus}) is OVERDUE after ${formatDurationHuman(input.elapsedMs)} — still running (NOT killed).`
		: `[bg_task.overdue] Background task ${input.taskId} is OVERDUE after ${formatDurationHuman(input.elapsedMs)} — still running (NOT killed).`;
	const lines = [
		header,
		`Command: ${cmdPreview}`,
		`Cwd: ${input.cwd} (pid=${input.pid ?? "unknown"}, renewals=${input.renewalCount})`,
	];
	if (input.stdoutTail.trim()) lines.push(`Latest stdout tail:\n${input.stdoutTail.trimEnd()}`);
	if (input.stderrTail.trim()) lines.push(`Latest stderr tail:\n${input.stderrTail.trimEnd()}`);
	lines.push(
		`To extend deadline: ctx wait extend ${input.taskId} --by 30m`,
		`To terminate task:  ctx cancel ${input.taskId}`,
	);
	return {
		targetActorId: input.targetActorId,
		senderId: input.actorId,
		kind: "bg_task.overdue",
		refId: input.taskId,
		readUrgency: "now",
		dedupKey: `bg_overdue:${input.taskId}:${input.renewalCount}`,
		payload: {
			taskId: input.taskId,
			actorId: input.actorId,
			ownerStatus: input.ownerStatus,
			command: input.command,
			commandPreview: cmdPreview,
			cwd: input.cwd,
			pid: input.pid,
			status: input.status,
			startedAt: input.startedAt,
			elapsedMs: input.elapsedMs,
			notifyAfterMs: input.notifyAfterMs,
			renewalCount: input.renewalCount,
			stdoutTail: input.stdoutTail,
			stderrTail: input.stderrTail,
			escalated: input.escalated,
			...(input.escalated
				? { escalatedFrom: input.actorId, escalationReason: input.escalationReason ?? `owner_${input.ownerStatus}` }
				: {}),
			text: lines.join("\n"),
		},
	};
}

export function buildExitInboxMessage(input: {
	targetActorId: string;
	taskId: string;
	actorId: string;
	ownerStatus: string;
	status: BackgroundTaskStatus;
	command: string;
	cwd: string;
	exitCode: number | null;
	signal: string | null;
	durationMs: number;
	stdoutTail: string;
	stderrTail: string;
	escalated: boolean;
	killedBy?: string | null;
	killReason?: string | null;
}): BackgroundTaskInboxMessage {
	const cmdPreview = summarizeCommand(input.command);
	const cleanKilledBy = input.status === "killed" ? (input.killedBy?.trim() || null) : null;
	const cleanKillReason = input.status === "killed" ? (input.killReason?.trim() || null) : null;
	const interruptedByDaemon = input.status === "killed" && cleanKilledBy === "daemon";
	const exitedBeforeDaemonRestart =
		input.status === "exited" && input.exitCode === null && !input.signal && !interruptedByDaemon;
	const outcomeLabel =
		input.status === "killed"
			? `killed${input.signal ? ` (${input.signal})` : ""}${cleanKillReason ? `; reason=${cleanKillReason}` : ""}`
			: exitedBeforeDaemonRestart
				? "exited; exitCode=null (finished before execd restart)"
				: `exitCode=${input.exitCode ?? "null"}${input.signal ? ` signal=${input.signal}` : ""}`;
	const lines = [
		input.escalated
			? `[bg_task.exit] Background task ${input.taskId} (from ${input.actorId}, status=${input.ownerStatus}) finished in ${formatDurationHuman(input.durationMs)} (${outcomeLabel}).`
			: `[bg_task.exit] Background task ${input.taskId} finished in ${formatDurationHuman(input.durationMs)} (${outcomeLabel}).`,
		`Command: ${cmdPreview}`,
	];
	if (interruptedByDaemon) {
		lines.push(
			`Interrupted: execd shut down (${cleanKillReason ?? "daemon.close"}); the background command was terminated before completion.`,
		);
	} else if (exitedBeforeDaemonRestart) {
		lines.push(
			"Note: the background command exited on its own before execd restarted (not killed by execd); final exit code and trailing output were not captured — verify workspace effects before re-running.",
		);
	}
	if (input.stdoutTail.trim()) lines.push(`Stdout tail:\n${input.stdoutTail.trimEnd()}`);
	if (input.stderrTail.trim()) lines.push(`Stderr tail:\n${input.stderrTail.trimEnd()}`);
	return {
		targetActorId: input.targetActorId,
		senderId: input.actorId,
		kind: "bg_task.exit",
		refId: input.taskId,
		readUrgency: "now",
		dedupKey: `bg_exit:${input.taskId}`,
		payload: {
			taskId: input.taskId,
			actorId: input.actorId,
			status: input.status,
			command: input.command,
			commandPreview: cmdPreview,
			cwd: input.cwd,
			exitCode: input.exitCode,
			signal: input.signal,
			durationMs: input.durationMs,
			stdoutTail: input.stdoutTail,
			stderrTail: input.stderrTail,
			escalated: input.escalated,
			...(cleanKilledBy ? { killedBy: cleanKilledBy } : {}),
			...(cleanKillReason ? { killReason: cleanKillReason } : {}),
			interrupted: interruptedByDaemon,
			...(input.escalated ? { escalatedFrom: input.actorId, ownerStatus: input.ownerStatus } : {}),
			text: lines.join("\n"),
		},
	};
}

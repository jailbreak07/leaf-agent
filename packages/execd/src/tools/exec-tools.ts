// Shared process/IPC tool execution logic (bash, post) and when/waits parsers
// used by both @leaf/execd (ExecdDaemon) and @leaf/runner (builtin-tools).

import { CTX_BODY_EXPANSION_REASON, unsafeCtxBody } from "../../../harness/src/index.ts";
import { parseWhenSchedule } from "../../../kernel/src/scheduler/time-parser.ts";
import { isReservedOwnerInboxKind } from "../../../platform/src/index.ts";
import type { WorkerCapabilityProxy } from "../capability/ctx-proxy.ts";
import { deriveKernelAndDbPaths, prepareWorkerProxySandboxPolicy } from "../capability/worker-proxy-policy.ts";
import { BoundedOutputBuffer, DEFAULT_BG_MAX_STREAM_BYTES, parseBoundedTimeoutMs } from "../sandbox/background-process.ts";
import { estimateStringJsonEscapedBytes } from "../sandbox/binary-sniff.ts";
import { SandboxUnavailableError, type SandboxExecResult, type SandboxPolicy } from "../sandbox/driver.ts";
import { WriteScopeViolationError } from "../worktree/driver.ts";
import {
	BackgroundTaskError,
	formatBackgroundedBashResult,
	parseExtendDurationMs,
	parseWhenToDeliverAt,
} from "./background-notifier.ts";
import {
	findDenyReadMatch,
	resolveToolPath,
	runEdit,
	runRead,
	runWrite,
	type SharedInboxPost,
	type SharedToolResult,
	type SharedToolRuntimeContext,
	type SharedWaitRegister,
} from "./file-tools.ts";

export { parseWhenToDeliverAt };

/**
 * Parse a `waits` specification ('owner', 'issue:I42', 'agent:agent5', 'until:30m')
 * into kernel waits. Return an empty list if any nonempty entry is invalid.
 */
export function parseWaitsInput(
	rawWaits: unknown,
	actorId: string,
	nextHint: string | undefined,
	nowMs: number = Date.now(),
): SharedWaitRegister[] {
	if (typeof rawWaits !== "string") return [];
	const entries = rawWaits
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);

	const waits: SharedWaitRegister[] = [];
	for (const entry of entries) {
		if (entry === "owner") {
			waits.push({ actorId, waitKind: "owner", ...(nextHint ? { nextHint } : {}) });
		} else if (entry.startsWith("issue:")) {
			const targetId = entry.slice("issue:".length).trim();
			if (!targetId) return [];
			waits.push({ actorId, waitKind: "issue", targetId, ...(nextHint ? { nextHint } : {}) });
		} else if (entry.startsWith("agent:")) {
			const targetId = entry.slice("agent:".length).trim();
			if (!targetId) return [];
			waits.push({ actorId, waitKind: "agent", targetId, ...(nextHint ? { nextHint } : {}) });
		} else if (entry.startsWith("until:")) {
			const expr = entry.slice("until:".length).trim();
			const untilAt = parseWhenToDeliverAt(expr, nowMs);
			if (untilAt === undefined) return [];
			waits.push({ actorId, waitKind: "until", untilAt, ...(nextHint ? { nextHint } : {}) });
		} else {
			return [];
		}
	}
	return waits;
}

const CANONICAL_POST_READ_URGENCIES = new Set(["interrupt", "now", "normal", "soon", "next"]);
const POST_BODY_ALIAS_FIELDS = ["text", "message", "content"] as const;

export function runPost(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
): SharedToolResult {
	const endTurn = args.end === true;
	if (args.to !== undefined && args.to !== null && typeof args.to !== "string") {
		return {
			text: `post: invalid "to" recipient (expected string, got ${typeof args.to})`,
			isError: true,
		};
	}
	const rawTo = typeof args.to === "string" ? args.to.trim() : "";
	if (args.body !== undefined && args.body !== null && typeof args.body !== "string") {
		return {
			text: `post: invalid "body" (expected non-empty string, got ${typeof args.body})`,
			isError: true,
		};
	}
	const body = typeof args.body === "string" ? args.body : "";
	const trimmedBody = body.trim();
	const bodyAliasField = POST_BODY_ALIAS_FIELDS.find(
		(field) => typeof args[field] === "string" && (args[field] as string).trim().length > 0,
	);
	const kind = typeof args.kind === "string" && args.kind.trim() ? args.kind.trim() : "message";
	if (isReservedOwnerInboxKind(kind) || kind.toLowerCase().startsWith("bg_task.")) {
		return {
			text: `post: reserved inbox kind "${kind}" is not allowed from agent post tool`,
			isError: true,
			outboundInbox: [],
		};
	}
	const refId = typeof args.refId === "string" ? args.refId.trim() : "";
	const issueId = typeof args.issueId === "string" ? args.issueId.trim() : "";
	const reference = refId || issueId;
	if ((kind === "issue_say" && !/^I\d+$/i.test(reference)) ||
		(issueId && (!/^I\d+$/i.test(issueId) || issueId.toUpperCase() !== reference.toUpperCase()))) {
		return { text: "post: supply a single issue ID (e.g. I123) via refId or issueId", isError: true };
	}
	let readUrgency: string | undefined;
	if (args.read !== undefined && args.read !== null) {
		if (typeof args.read !== "string") {
			return {
				text: `post: invalid "read" urgency (expected string, got ${typeof args.read})`,
				isError: true,
			};
		}
		const rawRead = args.read.trim().toLowerCase();
		if (rawRead) {
			if (CANONICAL_POST_READ_URGENCIES.has(rawRead)) {
				readUrgency = rawRead;
			} else {
				return {
					text: `post: invalid "read" urgency "${String(args.read)}" (expected interrupt|now|normal|soon|next)`,
					isError: true,
				};
			}
		}
	}
	const dedupKey = typeof args.key === "string" && args.key.trim() ? args.key.trim() : null;
	const replyTo =
		typeof args.replyTo === "string" && args.replyTo.trim() ? args.replyTo.trim() : undefined;
	const nextHint =
		typeof args.next === "string" && args.next.trim() ? args.next.trim() : undefined;
	const nowMs = Date.now();
	const rawWhen = typeof args.when === "string" ? args.when.trim() : "";
	const isKernelScheduleWhen =
		rawWhen.length > 0 &&
		(/(?:^|\s)every\s+/i.test(rawWhen) || /^if\s+/i.test(rawWhen));
	if (isKernelScheduleWhen) {
		try {
			parseWhenSchedule(rawWhen, nowMs, { minPeriodMs: 0 });
		} catch (error) {
			return { text: `post: invalid "when" expression: ${String(error)}`, isError: true };
		}
	}
	const deliverAt =
		args.when !== undefined && !isKernelScheduleWhen
			? parseWhenToDeliverAt(args.when, nowMs)
			: undefined;
	if (args.when !== undefined && !isKernelScheduleWhen && deliverAt === undefined) {
		return { text: `post: invalid "when" expression: ${String(args.when)}`, isError: true };
	}

	const waits = parseWaitsInput(args.waits, ctx.actorId, nextHint, nowMs);
	if (typeof args.waits === "string" && args.waits.trim() && waits.length === 0) {
		return { text: `post: invalid "waits" specification: ${args.waits}`, isError: true };
	}

	if (!rawTo && !endTurn && waits.length === 0) {
		return { text: 'post: provide "to" and "body", or "end": true', isError: true };
	}

	const targets = rawTo
		? rawTo
				.split(",")
				.map((s) => s.trim())
				.filter((s) => s.length > 0)
				.map((t) => (t === "parent" ? (ctx.parentId ?? "root") : t))
		: [];
	if (rawTo && targets.length === 0) {
		return {
			text: 'post: invalid "to" recipient (provide a non-empty recipient such as "user" or "parent")',
			isError: true,
		};
	}
	if (targets.length > 0 && trimmedBody.length === 0) {
		const hint = bodyAliasField
			? `post: missing required non-empty "body" string (found "${bodyAliasField}" instead — pass the message text in "body")`
			: 'post: missing required non-empty "body" string when "to" is set (omit "to" to end the turn silently with "end": true)';
		return { text: hint, isError: true };
	}
	if (targets.length === 0 && (trimmedBody.length > 0 || bodyAliasField)) {
		const hint = bodyAliasField
			? `post: missing required "to" recipient (and pass message text in "body", not "${bodyAliasField}")`
			: 'post: missing required "to" recipient when "body" is provided';
		return { text: hint, isError: true };
	}

	const outboundInbox: SharedInboxPost[] = [];
	if (targets.length > 0) {
		for (const targetActorId of targets) {
			outboundInbox.push({
				targetActorId,
				senderId: ctx.actorId,
				kind,
				...(reference ? { refId: /^I\d+$/i.test(reference) ? reference.toUpperCase() : reference } : {}),
				payload: {
					text: body,
					...(endTurn ? { end: true } : {}),
					...(replyTo ? { replyTo } : {}),
					...(isKernelScheduleWhen ? { when: rawWhen } : {}),
				},
				...(readUrgency !== undefined ? { readUrgency } : {}),
				...(deliverAt !== undefined ? { deliverAt } : {}),
				dedupKey,
			});
		}
	}

	const targetSummary = outboundInbox.map((m) => m.targetActorId).join(",");
	const summary =
		outboundInbox.length > 0
			? `Posted to ${targetSummary}${deliverAt !== undefined ? ` (scheduled @ ${deliverAt})` : ""}${endTurn ? " (turn ended)" : ""}`
			: "Turn ended silently";

	return {
		text: summary,
		isError: false,
		outboundInbox,
		...(waits.length > 0 ? { waits } : {}),
		...(nextHint !== undefined ? { next: nextHint } : {}),
		endTurn,
	};
}

const MAX_BASH_RESULT_JSON_BYTES = 14 * 1024 * 1024;

function boundCombinedBashText(text: string): string {
	// Quick lower-bound check: even if every UTF-16 code unit expanded 6x, skip scanning short outputs.
	if (text.length * 6 <= MAX_BASH_RESULT_JSON_BYTES) return text;
	if (estimateStringJsonEscapedBytes(text) <= MAX_BASH_RESULT_JSON_BYTES) return text;
	const rolling = new BoundedOutputBuffer(DEFAULT_BG_MAX_STREAM_BYTES);
	rolling.append(Buffer.from(text, "utf8"));
	return rolling.readSnapshot();
}

function formatCompletedBashResult(res: SandboxExecResult, timeoutMs: number): SharedToolResult {
	const parts: string[] = [];
	if (res.stdout.length > 0) parts.push(res.stdout.replace(/\n$/, ""));
	if (res.stderr.length > 0) {
		parts.push(
			res.stdout.length > 0
				? `[stderr]\n${res.stderr.replace(/\n$/, "")}`
				: res.stderr.replace(/\n$/, ""),
		);
	}
	if (res.timedOut) parts.push(`[timed out after ${timeoutMs}ms]`);
	if (res.aborted) parts.push("[aborted]");

	const exitCode = res.exitCode ?? (res.aborted || res.timedOut ? 130 : 1);
	const isError = exitCode !== 0 || res.timedOut || res.aborted;
	if (parts.length === 0) {
		parts.push(isError ? `[exit code ${exitCode}]` : "");
	}

	return {
		text: boundCombinedBashText(parts.join("\n")),
		isError,
		exitCode,
		...(res.aborted ? { interrupted: true, interruptReason: "aborted" } : {}),
	};
}

export async function runBash(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
	signal?: AbortSignal,
): Promise<SharedToolResult> {
	const command = typeof args.command === "string" ? args.command : "";
	if (!command.trim()) {
		return { text: 'bash: missing required "command" string', isError: true, exitCode: 2 };
	}

	if (unsafeCtxBody(command)) {
		return { text: `bash: ${CTX_BODY_EXPANSION_REASON}`, isError: true, exitCode: 2 };
	}

	let validatedNotifyAfterMs: number | undefined;
	if (args.notifyAfterMs !== undefined && args.notifyAfterMs !== null && args.notifyAfterMs !== "") {
		try {
			validatedNotifyAfterMs = parseExtendDurationMs(args.notifyAfterMs);
		} catch (err) {
			const msg = err instanceof BackgroundTaskError ? err.message : String(err);
			return { text: `bash: invalid "notifyAfterMs": ${msg}`, isError: true, exitCode: 2 };
		}
	}

	let timeoutMs: number;
	try {
		const validatedWaitMs =
			args.waitMs !== undefined && args.waitMs !== null
				? parseBoundedTimeoutMs(args.waitMs, "waitMs")
				: undefined;
		const validatedTimeoutMs =
			args.timeoutMs !== undefined && args.timeoutMs !== null
				? parseBoundedTimeoutMs(args.timeoutMs, "timeoutMs")
				: undefined;
		const validatedDefaultTimeoutMs =
			validatedWaitMs === undefined && validatedTimeoutMs === undefined && ctx.defaultTimeoutMs !== undefined
				? parseBoundedTimeoutMs(ctx.defaultTimeoutMs, "defaultTimeoutMs")
				: undefined;
		timeoutMs = validatedWaitMs ?? validatedTimeoutMs ?? validatedDefaultTimeoutMs ?? 30_000;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { text: `bash: ${msg}`, isError: true, exitCode: 2 };
	}

	const cwd =
		typeof args.cwd === "string" && args.cwd.trim().length > 0
			? resolveToolPath(ctx, args.cwd)
			: ctx.cwd;
	if (ctx.sandboxPolicy?.readOnlyProjects?.includes(cwd) && findDenyReadMatch(cwd, ctx)) {
		return { text: "bash: project cwd blocked by denyRead", isError: true, exitCode: 1 };
	}
	const killOnTimeout = args.killOnTimeout === true;

	let ctxProxy: WorkerCapabilityProxy | null = null;

	try {
		let policy: SandboxPolicy;
		let childEnv: NodeJS.ProcessEnv | undefined = ctx.env;
		let upstreamKernelSock: string | null = null;

		if (ctx.useWorkerCapabilityProxy !== false) {
			const prepared = await prepareWorkerProxySandboxPolicy(ctx, cwd);
			policy = prepared.policy;
			childEnv = prepared.childEnv;
			ctxProxy = prepared.ctxProxy;
			upstreamKernelSock = prepared.upstreamKernelSock;
		} else {
			policy = {
				worktreeRoot: ctx.worktreeRoot,
				writeScope: ctx.writeScope,
				...(ctx.sandboxPolicy ?? {}),
			};
			upstreamKernelSock = deriveKernelAndDbPaths(ctx.pathEnv ?? ctx.env, cwd).upstreamKernelSock;
		}

		const canBackground =
			!killOnTimeout &&
			Boolean(ctx.backgroundTasks) &&
			typeof ctx.sandbox.spawnBackgroundable === "function";

		const execReq = {
			command,
			cwd,
			policy,
			...(childEnv ? { env: childEnv } : {}),
			timeoutMs,
			signal,
			...(ctx.onSpawn ? { onSpawn: ctx.onSpawn } : {}),
		};
		if (!canBackground) {
			return formatCompletedBashResult(await ctx.sandbox.exec(execReq), timeoutMs);
		}

		const waitOutcome = await ctx.sandbox.spawnBackgroundable!(execReq);

		if (waitOutcome.kind === "exited") {
			return formatCompletedBashResult(waitOutcome.result, timeoutMs);
		}
		if (signal?.aborted) {
			waitOutcome.handle.kill(300);
			const abortedRes = await waitOutcome.handle.exitPromise;
			return formatCompletedBashResult({ ...abortedRes, aborted: true }, timeoutMs);
		}

		// Foreground wait expired while child is still alive -> attempt atomic promotion to BackgroundTaskRegistry!
		let releaseWorkDirs: (() => void) | null = null;
		let promotedTaskId: string | null = null;
		let slotDetachSettled = false;
		try {
			releaseWorkDirs = ctx.retainWorkDirs ? ctx.retainWorkDirs() : null;
			const preconfiguredProxySock =
				!ctxProxy && childEnv?.LEAF_CTX_PROXY_SOCK ? childEnv.LEAF_CTX_PROXY_SOCK : null;
			const hasDetachSlot = Boolean(ctx.detachAdmissionSlot);
			const promoted = ctx.backgroundTasks!.promoteProcess({
				handle: waitOutcome.handle,
				command,
				cwd,
				actorId: ctx.actorId,
				actorKind: ctx.actorKind,
				parentId: ctx.parentId,
				projectId: ctx.projectId ?? ctx.env?.LEAF_PROJECT_ID ?? null,
				originCallId: ctx.callId ?? null,
				...(validatedNotifyAfterMs !== undefined ? { notifyAfterMs: validatedNotifyAfterMs } : {}),
				kernelSockPath: upstreamKernelSock,
				fallbackProxySockPath: preconfiguredProxySock,
				bgNotifyToken: ctx.bgNotifyToken ?? null,
				ctxProxy,
				releaseWorkDirs,
				awaitSlotDetach: hasDetachSlot,
			});

			if (!promoted.ok) {
				releaseWorkDirs?.();
				releaseWorkDirs = null;
				waitOutcome.handle.kill(300);
				const killedRes = await waitOutcome.handle.exitPromise;
				const parts: string[] = [];
				if (killedRes.stdout.length > 0) parts.push(killedRes.stdout.replace(/\n$/, ""));
				if (killedRes.stderr.length > 0) {
					parts.push(
						killedRes.stdout.length > 0
							? `[stderr]\n${killedRes.stderr.replace(/\n$/, "")}`
							: killedRes.stderr.replace(/\n$/, ""),
					);
				}
				parts.push(`[timed out after ${timeoutMs}ms — terminated because ${promoted.message}]`);
				return { text: parts.join("\n"), isError: true, exitCode: 130 };
			}

			// Ownership of ctxProxy and releaseWorkDirs transferred to BackgroundTaskRegistry!
			promotedTaskId = promoted.snapshot.taskId;
			ctxProxy = null;
			releaseWorkDirs = null;

			if (ctx.detachAdmissionSlot) {
				try {
					const cleanupCgroup = await ctx.detachAdmissionSlot();
					ctx.backgroundTasks!.completeSlotDetach(promotedTaskId, cleanupCgroup);
					slotDetachSettled = true;
				} catch (detachErr) {
					ctx.backgroundTasks!.completeSlotDetach(promotedTaskId, null);
					slotDetachSettled = true;
					throw detachErr;
				}
			} else {
				slotDetachSettled = true;
			}

			const originCancelled =
				Boolean(signal?.aborted) ||
				Boolean(ctx.callId && ctx.backgroundTasks!.wasOriginCallCancelled(ctx.callId));
			if (originCancelled) {
				if (ctx.callId) {
					await ctx.backgroundTasks!.killByOriginCallId(ctx.callId, "aborted_during_promotion");
				} else {
					await ctx.backgroundTasks!.killSystemTask(promotedTaskId, "aborted_during_promotion");
				}
				const abortedRes = await waitOutcome.handle.exitPromise;
				return formatCompletedBashResult({ ...abortedRes, aborted: true }, timeoutMs);
			}

			await ctx.backgroundTasks!.flushState?.();

			const isExplicitBackground =
				args.run_in_background === true || args.background === true;
			const cancelledAfterFlush =
				!isExplicitBackground &&
				(Boolean(signal?.aborted) ||
					Boolean(ctx.callId && ctx.backgroundTasks!.wasOriginCallCancelled(ctx.callId)));
			if (cancelledAfterFlush) {
				if (ctx.callId) {
					await ctx.backgroundTasks!.killByOriginCallId(ctx.callId, "aborted_during_promotion");
				} else {
					await ctx.backgroundTasks!.killSystemTask(promotedTaskId, "aborted_during_promotion");
				}
				await ctx.backgroundTasks!.flushState?.();
				const abortedRes = await waitOutcome.handle.exitPromise;
				return formatCompletedBashResult({ ...abortedRes, aborted: true }, timeoutMs);
			}

			return {
				text: formatBackgroundedBashResult({
					taskId: promotedTaskId,
					pid: promoted.snapshot.pid,
					elapsedMs: Math.max(Math.round(timeoutMs), promoted.snapshot.elapsedMs),
					notifyAfterMs: promoted.snapshot.notifyAfterMs,
					initialStdout: promoted.initialStdout,
					initialStderr: promoted.initialStderr,
				}),
				isError: false,
				backgrounded: true,
				taskId: promotedTaskId,
			};
		} catch (promoErr) {
			if (promotedTaskId) {
				if (!slotDetachSettled) {
					ctx.backgroundTasks!.completeSlotDetach(promotedTaskId, null);
				}
				await ctx.backgroundTasks!.killSystemTask(promotedTaskId, "promotion_failed").catch(() => {});
			} else {
				try {
					releaseWorkDirs?.();
				} catch {
					// Ignore ref cleanup error
				}
				waitOutcome.handle.kill(300);
				await waitOutcome.handle.exitPromise.catch(() => {});
			}
			throw promoErr;
		}
	} catch (err) {
		if (err instanceof SandboxUnavailableError) {
			throw err;
		}
		if (err instanceof WriteScopeViolationError) {
			return { text: err.message, isError: true, exitCode: 1 };
		}
		return {
			text: `bash failed: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
			exitCode: 1,
		};
	} finally {
		if (ctxProxy) {
			await ctxProxy.close();
		}
	}
}

/**
 * Execute one of the 5 built-in tools (bash, read, edit, write, post).
 */
export async function executeSharedTool(
	tool: string,
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
	signal?: AbortSignal,
): Promise<SharedToolResult> {
	switch (tool) {
		case "bash":
			return runBash(args, ctx, signal);
		case "read":
			return runRead(args, ctx);
		case "edit":
			return runEdit(args, ctx);
		case "write":
			return runWrite(args, ctx);
		case "post":
			return runPost(args, ctx);
		default:
			return { text: `Unknown tool: ${tool}`, isError: true };
	}
}

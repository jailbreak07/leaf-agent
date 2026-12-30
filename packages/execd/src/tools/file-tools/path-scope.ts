// Shared tool runtime types, path resolution, writable bind validation, and read/write scope assertions
// for @leaf/execd and @leaf/runner file tools.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	ensureIssueDeliverablesDirSync,
	hasPathTraversalSegment,
	parseIssueDeliverablesDirPath,
	validateExistingWritableMountDirSync,
} from "../../../../platform/src/index.ts";
import type { WorkerProxyBgHandler } from "../../capability/ctx-proxy.ts";
import type { SandboxDriver, SandboxPolicy } from "../../sandbox/driver.ts";
import {
	assertWithinWorktreeRoot,
	assertWithinWriteScope,
	resolveRealPathWithMissingLeaf,
} from "../../worktree/driver.ts";
import { hasWritableScope, isContainedRelativePath } from "../../worktree/scope.ts";
import type { BackgroundTaskRegistry } from "../background-tasks.ts";
import { IS_CASE_INSENSITIVE_FS } from "../safe-file-open.ts";

export interface SharedInboxPost {
	targetActorId: string;
	senderId: string;
	kind: string;
	refId?: string;
	payload: Record<string, unknown>;
	readUrgency?: string;
	deliverAt?: number;
	dedupKey: string | null;
}

export interface SharedWaitRegister {
	actorId: string;
	waitKind: "owner" | "issue" | "agent" | "until";
	targetId?: string;
	untilAt?: number;
	nextHint?: string;
}

export interface SharedToolResult {
	text: string;
	isError: boolean;
	exitCode?: number;
	backgrounded?: boolean;
	taskId?: string;
	interrupted?: boolean;
	interruptReason?: string;
	outboundInbox?: SharedInboxPost[];
	waits?: SharedWaitRegister[];
	next?: string;
	endTurn?: boolean;
}

export interface SharedToolRuntimeContext {
	/** Root directory of the actor worktree. */
	worktreeRoot: string;
	/** Current working directory for relative paths. */
	cwd: string;
	/** Paths allowed for write/edit/bash execution (relative to worktreeRoot or absolute inside it). */
	writeScope: readonly string[];
	/** SandboxDriver used for bash execution. */
	sandbox: SandboxDriver;
	/** Optional extra lightweight SandboxPolicy fields (denyRead, denyWrite, upstreamProxyUrl, etc.). */
	sandboxPolicy?: Partial<Omit<SandboxPolicy, "worktreeRoot" | "writeScope">>;
	/** Actor ID executing these tools (used as senderId for post). */
	actorId: string;
	/** Actor kind (`root` | `project` | `worker`); drives the capability-proxy allowlist. */
	actorKind?: string | null;
	/** Parent actor ID (target when post uses to: "parent"). */
	parentId?: string | null;
	/** Optional project ID associated with the executing actor. */
	projectId?: string | null;
	/** Optional originating tool call ID (tracked for `originCallId` abort reconciliation). */
	callId?: string;
	/** Optional privileged `bg.notify` secret token for `RunnerCtxProxy` (NEVER exposed to childEnv). */
	bgNotifyToken?: string | null;
	/** Optional environment variables for lightweight-contained executions. */
	env?: NodeJS.ProcessEnv;
	/** Optional host/daemon env used only for deriving kernel.sock / state.db paths (never forwarded to child env). */
	pathEnv?: NodeJS.ProcessEnv;
	/** Default timeout in ms for bash (default: 30_000). */
	defaultTimeoutMs?: number;
	/** Include LEAF_SANDBOX_DENY_READ from process.env in denyRead checks (default: false). */
	includeEnvDenyRead?: boolean;
	/** Route bash kernel.sock access through WorkerCapabilityProxy and strip raw state.db (default: false). */
	useWorkerCapabilityProxy?: boolean;
	/** Optional child PID callback for bash executions (used to attach PID to admission cgroup). */
	onSpawn?: (pid: number) => void | Promise<void>;
	/** Optional daemon BackgroundTaskRegistry for decoupling foreground bash wait-timeout from process termination. */
	backgroundTasks?: BackgroundTaskRegistry;
	/** Optional capability-proxy handler for `ctx bg` commands executed inside sandboxed bash. */
	bgProxyHandler?: WorkerProxyBgHandler;
	/** Optional callback releasing the foreground bashAdmission concurrency slot while retaining any cgroup. */
	detachAdmissionSlot?: () => Promise<() => Promise<void>>;
	/** Optional callback retaining worktree GC ref-counts until a backgrounded command exits. */
	retainWorkDirs?: () => () => void;
}

export interface AnchoredTarget {
	targetPath: string;
	anchorRoot: string;
}

export function expandTilde(rawPath: string): string {
	if (rawPath === "~") return os.homedir();
	if (rawPath.startsWith("~/") || rawPath.startsWith(`~${path.sep}`)) {
		return path.join(os.homedir(), rawPath.slice(2));
	}
	return rawPath;
}

export function isSubpath(
	parentPath: string,
	childPath: string,
	options?: { caseInsensitive?: boolean },
): boolean {
	const ci = options?.caseInsensitive ?? IS_CASE_INSENSITIVE_FS;
	const normParent = ci ? path.resolve(parentPath).toLowerCase() : path.resolve(parentPath);
	const normChild = ci ? path.resolve(childPath).toLowerCase() : path.resolve(childPath);
	const rel = path.relative(normParent, normChild);
	return isContainedRelativePath(rel);
}

export function resolveToolPath(
	ctx: Pick<SharedToolRuntimeContext, "cwd" | "worktreeRoot">,
	rawPath: string,
): string {
	const base = ctx.cwd || ctx.worktreeRoot;
	return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(base, rawPath);
}

export function resolveCanonicalWorktree(worktreeRoot: string): string {
	try {
		return fs.realpathSync(path.resolve(worktreeRoot));
	} catch {
		return path.resolve(worktreeRoot);
	}
}

export function collectTargetCandidates(targetAbs: string): Set<string> {
	const targetCandidates = new Set<string>([path.resolve(targetAbs)]);
	try {
		targetCandidates.add(fs.realpathSync(targetAbs));
	} catch {
		// Fallback to ancestor/dangling-symlink canonicalization when target does not exist yet.
		try {
			targetCandidates.add(resolveRealPathWithMissingLeaf(targetAbs));
		} catch {
			// Ignore ELOOP / permission errors; raw targetAbs is still checked.
		}
	}
	return targetCandidates;
}

export function collectValidatedRwBindRoots(ctx: SharedToolRuntimeContext): string[] {
	const rwBinds = ctx.sandboxPolicy?.rwBinds;
	if (!rwBinds?.length) return [];
	const roots: string[] = [];
	for (const raw of rwBinds) {
		const valid = validateExistingWritableMountDirSync(raw);
		if (valid && !roots.includes(valid)) roots.push(valid);
	}
	return roots;
}

function normalizeDarwinRootAlias(absPath: string, platform: NodeJS.Platform = process.platform): string {
	if (platform !== "darwin") return absPath;
	if (absPath === "/tmp" || absPath.startsWith("/tmp/")) return `/private${absPath}`;
	if (absPath === "/var" || absPath.startsWith("/var/")) return `/private${absPath}`;
	return absPath;
}

function resolveCanonicalFileReadRoot(
	root: string,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (!path.isAbsolute(root) || root === path.parse(root).root) return null;
	const normalized = normalizeDarwinRootAlias(path.resolve(root), platform);
	let real: string;
	try {
		real = fs.realpathSync(normalized);
	} catch {
		return null;
	}
	const caseInsensitive = platform === "darwin" || platform === "win32";
	const samePath = caseInsensitive
		? real.toLowerCase() === normalized.toLowerCase()
		: real === normalized;
	return samePath ? real : null;
}

export function collectFileReadRootCandidates(root: string): string[] {
	const resolved = path.resolve(root);
	const out = [resolved];
	try {
		const real = fs.realpathSync(resolved);
		if (real !== resolved) out.push(real);
	} catch {
		try {
			const fallback = resolveRealPathWithMissingLeaf(resolved);
			if (fallback !== resolved) out.push(fallback);
		} catch {
			// Keep resolved root
		}
	}
	return out;
}

/**
 * Normalizes and validates caller-supplied `sandboxPolicy.rwBinds` at the execd boundary.
 * Strips all binds when `isReadOnly` is true, rejects `..` traversal segments and intermediate
 * symlinks, enforces system/Leaf-state prefix containment via the single platform SSoT validator,
 * and auto-provisions valid issue-scoped `<existingBaseDir>/deliverables/<issueId>` directories.
 */
export function prepareAllowedRwBinds(
	rwBinds: readonly string[] | undefined,
	isReadOnly: boolean,
	opts?: { hostHomeDir?: string },
): string[] | undefined {
	if (isReadOnly || !rwBinds?.length) return undefined;
	const out: string[] = [];
	for (const raw of rwBinds) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
		if (parseIssueDeliverablesDirPath(trimmed, opts)) {
			const ensured = ensureIssueDeliverablesDirSync(trimmed, opts);
			if (ensured && !out.includes(ensured)) out.push(ensured);
			continue;
		}
		const validated = validateExistingWritableMountDirSync(trimmed, opts);
		if (validated && !out.includes(validated)) out.push(validated);
	}
	return out.length > 0 ? out : undefined;
}

export function resolveAllowedRwBindTarget(
	rwBinds: readonly string[] | undefined,
	targetAbs: string,
): AnchoredTarget | null {
	if (!rwBinds?.length || targetAbs.includes("\0")) return null;
	let realTarget: string;
	try {
		realTarget = resolveRealPathWithMissingLeaf(path.resolve(targetAbs));
	} catch {
		return null;
	}
	for (const rawBind of rwBinds) {
		if (typeof rawBind !== "string") continue;
		const realBind = validateExistingWritableMountDirSync(rawBind);
		if (!realBind) continue;
		if (isSubpath(realBind, realTarget)) return { targetPath: realTarget, anchorRoot: realBind };
	}
	return null;
}

export function assertTargetReadable(ctx: SharedToolRuntimeContext, target: string): AnchoredTarget {
	try {
		const targetPath = assertWithinWorktreeRoot(ctx.worktreeRoot, target);
		return { targetPath, anchorRoot: resolveCanonicalWorktree(ctx.worktreeRoot) };
	} catch (err) {
		if (hasWritableScope(ctx.writeScope)) {
			const rwTarget = resolveAllowedRwBindTarget(ctx.sandboxPolicy?.rwBinds, target);
			if (rwTarget !== null) return rwTarget;
		}
		const readRoots = ctx.sandboxPolicy?.fileReadRoots;
		if (readRoots?.length) {
			let targetPath: string;
			try {
				targetPath = fs.realpathSync(target);
			} catch {
				// Preserve the same scope error for missing and inaccessible external paths.
				throw err;
			}
			for (const root of readRoots) {
				// Never turn a redirected root (including a workspace skill link) into a grant,
				// while still allowing macOS `/tmp` -> `/private/tmp` and `/var` -> `/private/var` OS aliases.
				const canonicalRoot = resolveCanonicalFileReadRoot(root);
				if (canonicalRoot && isSubpath(canonicalRoot, targetPath, { caseInsensitive: false })) {
					return { targetPath, anchorRoot: canonicalRoot };
				}
			}
		}
		throw err;
	}
}

export function assertTargetWritable(ctx: SharedToolRuntimeContext, target: string): AnchoredTarget {
	try {
		const targetPath = assertWithinWriteScope(ctx.worktreeRoot, target, ctx.writeScope);
		return { targetPath, anchorRoot: resolveCanonicalWorktree(ctx.worktreeRoot) };
	} catch (err) {
		if (hasWritableScope(ctx.writeScope)) {
			const rwTarget = resolveAllowedRwBindTarget(ctx.sandboxPolicy?.rwBinds, target);
			if (rwTarget !== null) return rwTarget;
		}
		throw err;
	}
}

export function isDirWithinWriteScope(
	worktreeRoot: string,
	dirPath: string,
	writeScope: readonly string[],
	rwBinds?: readonly string[],
): boolean {
	try {
		assertWithinWriteScope(worktreeRoot, dirPath, writeScope);
		return true;
	} catch {
		return hasWritableScope(writeScope) && resolveAllowedRwBindTarget(rwBinds, dirPath) !== null;
	}
}

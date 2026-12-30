// Shared file-tool execution logic (read, write, edit) and path/denyRead guards
// used by both @leaf/execd (ExecdDaemon) and @leaf/runner (builtin-tools).

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	applySharedGroupModeToDirHandle,
	applySharedGroupModeToFileHandle,
	ensureIssueDeliverablesDirSync,
	hasPathTraversalSegment,
	isDeliverablesDirOrDescendant,
	isDeliverablesPath,
	isSensitiveFilePath,
	parseIssueDeliverablesDirPath,
	validateExistingWritableMountDirSync,
} from "../../../platform/src/index.ts";
import type { WorkerProxyBgHandler } from "../capability/ctx-proxy.ts";
import { appendStateDbDenyWrite, deriveKernelAndDbPaths } from "../capability/worker-proxy-policy.ts";
import { hasWritableScope, isContainedRelativePath } from "../worktree/scope.ts";
import {
	BINARY_SNIFF_BYTES,
	detectBinaryMime,
	estimateJsonEscapedBytes,
	inspectBinarySample,
	trimIncompleteUtf8Tail,
} from "../sandbox/binary-sniff.ts";
import type { BackgroundTaskRegistry } from "./background-tasks.ts";
import { IS_CASE_INSENSITIVE_FS, openContainedRegularFile, type SafeFileDenial } from "./safe-file-open.ts";
import {
	containsGlobChars,
	DEFAULT_DENY_READ,
	DEFAULT_DENY_WRITE,
	globPatternToRegex,
	LINUX_SENSITIVE_REL_PATHS,
	parseSandboxDenyReadEnv,
	type SandboxDriver,
	type SandboxPolicy,
} from "../sandbox/driver.ts";
import {
	assertWithinWorktreeRoot,
	assertWithinWriteScope,
	resolveRealPathWithMissingLeaf,
} from "../worktree/driver.ts";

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

function resolveCanonicalWorktree(worktreeRoot: string): string {
	try {
		return fs.realpathSync(path.resolve(worktreeRoot));
	} catch {
		return path.resolve(worktreeRoot);
	}
}

function collectTargetCandidates(targetAbs: string): Set<string> {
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

function collectValidatedRwBindRoots(ctx: SharedToolRuntimeContext): string[] {
	const rwBinds = ctx.sandboxPolicy?.rwBinds;
	if (!rwBinds?.length) return [];
	const roots: string[] = [];
	for (const raw of rwBinds) {
		const valid = validateExistingWritableMountDirSync(raw);
		if (valid && !roots.includes(valid)) roots.push(valid);
	}
	return roots;
}

function matchDenyEntries(
	denyEntries: readonly string[],
	targetCandidates: ReadonlySet<string>,
	roots: readonly string[],
): string | null {
	for (const rawEntry of denyEntries) {
		const trimmed = rawEntry.trim();
		if (!trimmed) continue;

		if (containsGlobChars(trimmed)) {
			const expanded = expandTilde(trimmed);
			const normalized = expanded.replace(/^\.\//, "").replace(/\\/g, "/");
			const isAbsGlob = path.isAbsolute(expanded);
			const hasSlash = normalized.includes("/");
			const regex = globPatternToRegex(normalized, { caseInsensitive: true });
			for (const candidate of targetCandidates) {
				if (isAbsGlob) {
					if (regex.test(candidate.replace(/\\/g, "/"))) {
						return rawEntry;
					}
				} else if (hasSlash) {
					const lowerCandidate = candidate.toLowerCase();
					for (const root of roots) {
						const relLower = path.relative(root.toLowerCase(), lowerCandidate);
						if (!isContainedRelativePath(relLower)) continue;
						if (regex.test(relLower.replace(/\\/g, "/"))) {
							return rawEntry;
						}
					}
				} else {
					const base = path.basename(candidate);
					if (regex.test(base)) {
						return rawEntry;
					}
				}
			}
			continue;
		}

		const expanded = expandTilde(trimmed);
		const denyCandidates = new Set<string>();
		if (path.isAbsolute(expanded)) {
			const denyAbs = path.resolve(expanded);
			denyCandidates.add(denyAbs);
			try {
				denyCandidates.add(resolveRealPathWithMissingLeaf(denyAbs));
			} catch {
				// Keep denyAbs if canonicalization fails.
			}
		} else {
			for (const root of roots) {
				const denyAbs = path.resolve(root, expanded);
				denyCandidates.add(denyAbs);
				try {
					denyCandidates.add(resolveRealPathWithMissingLeaf(denyAbs));
				} catch {
					// Keep denyAbs if canonicalization fails.
				}
			}
		}
		for (const candidate of targetCandidates) {
			for (const denyPath of denyCandidates) {
				// Always match deny rules case-insensitively to defend APFS/NTFS & casefolded mounts cross-platform.
				if (isSubpath(denyPath, candidate, { caseInsensitive: true })) {
					return rawEntry;
				}
			}
		}
	}
	return null;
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

function collectFileReadRootCandidates(root: string): string[] {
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

export function findDenyReadMatch(
	targetAbs: string,
	ctx: SharedToolRuntimeContext,
): string | null {
	const denyEntries = [
		...DEFAULT_DENY_READ,
		...(ctx.includeEnvDenyRead ? parseSandboxDenyReadEnv(process.env) : []),
		...(ctx.sandboxPolicy?.denyRead ?? []),
	];
	const canonicalWorktree = resolveCanonicalWorktree(ctx.worktreeRoot);
	const roots = [canonicalWorktree, ...collectValidatedRwBindRoots(ctx)];
	const targetCandidates = collectTargetCandidates(targetAbs);
	for (const root of ctx.sandboxPolicy?.fileReadRoots ?? []) {
		const rootCandidates = collectFileReadRootCandidates(root);
		for (const rootCandidate of rootCandidates) {
			for (const candidate of targetCandidates) {
				if (!isSubpath(rootCandidate, candidate)) continue;
				const sensitive = isSensitiveFilePath(candidate, { workFileRoots: [rootCandidate] });
				if (sensitive.blocked) return sensitive.reason ?? "sensitive file";
				roots.push(rootCandidate);
			}
		}
	}
	return matchDenyEntries(denyEntries, targetCandidates, roots);
}

function isForbiddenVirtualFsPath(targetAbs: string): boolean {
	const resolved = path.resolve(targetAbs);
	return isSubpath("/proc", resolved, { caseInsensitive: true }) || isSubpath("/sys", resolved, { caseInsensitive: true });
}

function findDenyWriteMatch(
	targetAbs: string,
	ctx: SharedToolRuntimeContext,
): string | null {
	const dbEnv = ctx.pathEnv && ctx.env
		? { ...ctx.pathEnv, ...ctx.env }
		: (ctx.pathEnv ?? ctx.env);
	const cwdBase = ctx.cwd || ctx.worktreeRoot;
	const allStateDbPaths = new Set(deriveKernelAndDbPaths(dbEnv, cwdBase).allStateDbPaths);
	if (ctx.worktreeRoot && path.resolve(ctx.worktreeRoot) !== path.resolve(cwdBase)) {
		for (const p of deriveKernelAndDbPaths(dbEnv, ctx.worktreeRoot).allStateDbPaths) {
			allStateDbPaths.add(p);
		}
	}
	const stateDbDenyWrite = appendStateDbDenyWrite(undefined, allStateDbPaths);

	const denyEntries = [
		...DEFAULT_DENY_WRITE,
		...LINUX_SENSITIVE_REL_PATHS,
		...(ctx.sandboxPolicy?.allowGitConfig ? [] : [".git/config"]),
		...(ctx.sandboxPolicy?.denyWrite ?? []),
		...stateDbDenyWrite,
		...(ctx.sandboxPolicy?.roBinds ?? []),
	];

	const canonicalWorktree = resolveCanonicalWorktree(ctx.worktreeRoot);
	const roots = [canonicalWorktree, ...collectValidatedRwBindRoots(ctx)];
	const targetCandidates = collectTargetCandidates(targetAbs);

	// These paths are literal even when a directory name contains glob characters.
	for (const root of ctx.sandboxPolicy?.fileReadRoots ?? []) {
		for (const rootCandidate of collectFileReadRootCandidates(root)) {
			for (const candidate of targetCandidates) {
				if (isSubpath(rootCandidate, candidate, { caseInsensitive: true })) return root;
			}
		}
	}

	// Block any `.git` component case-insensitively across all platforms (defends APFS/NTFS & casefolded mounts).
	for (const candidate of targetCandidates) {
		const lowerCandidate = candidate.toLowerCase();
		for (const root of roots) {
			const rel = path.relative(root.toLowerCase(), lowerCandidate);
			if (isContainedRelativePath(rel)) {
				const segments = rel.split(/[\\/]/);
				if (segments.some((seg) => seg === ".git")) {
					return ".git";
				}
			}
		}
	}

	return matchDenyEntries(denyEntries, targetCandidates, roots);
}

/**
 * Normalizes and validates caller-supplied `sandboxPolicy.rwBinds` at the execd boundary.
 * Strips all binds when `isReadOnly` is true, rejects `..` traversal segments and intermediate
 * symlinks, enforces system/Leaf-state prefix containment via the single platform SSoT validator,
 * and auto-provisions valid issue-scoped `<existingBaseDir>/deliverables/<Ixxxx>` directories.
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

interface AnchoredTarget {
	targetPath: string;
	anchorRoot: string;
}

function resolveAllowedRwBindTarget(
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

function assertTargetReadable(ctx: SharedToolRuntimeContext, target: string): AnchoredTarget {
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

function assertTargetWritable(ctx: SharedToolRuntimeContext, target: string): AnchoredTarget {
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

async function writeFileHandleAll(fh: fsp.FileHandle, outBuf: Buffer): Promise<void> {
	await fh.truncate(0);
	let offset = 0;
	while (offset < outBuf.length) {
		const { bytesWritten } = await fh.write(outBuf, offset, outBuf.length - offset, offset);
		offset += bytesWritten;
	}
}

function inspectBinaryImage(header: Buffer): { mime: string; width?: number; height?: number } | null {
	if (header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return { mime: "image/png", ...(header.length >= 24 ? { width: header.readUInt32BE(16), height: header.readUInt32BE(20) } : {}) };
	}
	if (header.subarray(0, 6).toString("ascii") === "GIF87a" || header.subarray(0, 6).toString("ascii") === "GIF89a") {
		return { mime: "image/gif", ...(header.length >= 10 ? { width: header.readUInt16LE(6), height: header.readUInt16LE(8) } : {}) };
	}
	if (header.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
		for (let offset = 2; offset + 9 < header.length;) {
			if (header[offset] !== 0xff) { offset += 1; continue; }
			const marker = header[offset + 1]!;
			if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) { offset += 2; continue; }
			const length = header.readUInt16BE(offset + 2);
			if (length < 2 || offset + 2 + length > header.length) break;
			if (marker >= 0xc0 && marker <= 0xc3 || marker >= 0xc5 && marker <= 0xc7 || marker >= 0xc9 && marker <= 0xcb || marker >= 0xcd && marker <= 0xcf) {
				return { mime: "image/jpeg", height: header.readUInt16BE(offset + 5), width: header.readUInt16BE(offset + 7) };
			}
			offset += 2 + length;
		}
		return { mime: "image/jpeg" };
	}
	if (header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") {
		let width: number | undefined, height: number | undefined;
		if (header.subarray(12, 16).toString("ascii") === "VP8X" && header.length >= 30) {
			width = 1 + header[24]! + (header[25]! << 8) + (header[26]! << 16);
			height = 1 + header[27]! + (header[28]! << 8) + (header[29]! << 16);
		}
		return { mime: "image/webp", ...(width !== undefined && height !== undefined ? { width, height } : {}) };
	}
	return null;
}

function verifyFileAccessPolicy(
	op: "read" | "write" | "edit",
	candidatePath: string,
	rawPath: string,
	ctx: SharedToolRuntimeContext,
	anchorRoot?: string,
): SafeFileDenial | null {
	const deny = (reason: string): SafeFileDenial => ({
		text: `${op} denied for "${rawPath}": ${reason}`,
		isError: true,
	});
	const checks: ReadonlyArray<["denyRead" | "denyWrite", () => string | null]> =
		op === "read"
			? [["denyRead", () => findDenyReadMatch(candidatePath, ctx)]]
			: op === "edit"
				? [
						["denyRead", () => findDenyReadMatch(candidatePath, ctx)],
						["denyWrite", () => findDenyWriteMatch(candidatePath, ctx)],
					]
				: [
						["denyWrite", () => findDenyWriteMatch(candidatePath, ctx)],
						["denyRead", () => findDenyReadMatch(candidatePath, ctx)],
					];
	for (const [policyName, check] of checks) {
		const matched = check();
		if (matched !== null) {
			return deny(`path is blocked by ${policyName} policy ("${matched}")`);
		}
	}
	if (isForbiddenVirtualFsPath(candidatePath)) {
		return deny(`${op === "read" ? "reading" : "accessing"} /proc or /sys is forbidden`);
	}
	if (anchorRoot !== undefined) {
		if (!isSubpath(anchorRoot, candidatePath)) {
			return deny("resolved path escaped allowed root");
		}
		try {
			if (op === "read") {
				assertTargetReadable(ctx, candidatePath);
			} else {
				assertTargetWritable(ctx, candidatePath);
			}
		} catch (err) {
			return deny(err instanceof Error ? err.message : String(err));
		}
	}
	return null;
}

const MAX_READ_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_READ_JSON_BYTES = 8 * 1024 * 1024;
const READ_STREAM_CHUNK_BYTES = 64 * 1024;

function slicePrefixWithinJsonBudget(buf: Buffer, maxJsonBytes: number): Buffer {
	if (maxJsonBytes <= 0 || buf.byteLength === 0) return buf.subarray(0, 0);
	let jsonBytes = 0;
	let end = 0;
	while (end < buf.byteLength) {
		const b = buf[end]!;
		let stepRaw = 1;
		let stepJson = 1;
		if (b >= 0x20 && b <= 0x7f) {
			stepJson = b === 0x22 || b === 0x5c ? 2 : 1;
		} else if (b < 0x20) {
			stepJson = b === 0x08 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d ? 2 : 6;
		} else if (b >= 0xc2 && b <= 0xdf && end + 1 < buf.byteLength && (buf[end + 1]! & 0xc0) === 0x80) {
			stepRaw = 2;
			stepJson = 2;
		} else if (
			b >= 0xe0 &&
			b <= 0xef &&
			end + 2 < buf.byteLength &&
			(buf[end + 1]! & 0xc0) === 0x80 &&
			(buf[end + 2]! & 0xc0) === 0x80 &&
			!(b === 0xe0 && buf[end + 1]! < 0xa0) &&
			!(b === 0xed && buf[end + 1]! >= 0xa0)
		) {
			stepRaw = 3;
			stepJson = 3;
		} else if (
			b >= 0xf0 &&
			b <= 0xf4 &&
			end + 3 < buf.byteLength &&
			(buf[end + 1]! & 0xc0) === 0x80 &&
			(buf[end + 2]! & 0xc0) === 0x80 &&
			(buf[end + 3]! & 0xc0) === 0x80 &&
			!(b === 0xf0 && buf[end + 1]! < 0x90) &&
			!(b === 0xf4 && buf[end + 1]! > 0x8f)
		) {
			stepRaw = 4;
			stepJson = 4;
		} else {
			stepJson = 3;
		}
		if (jsonBytes + stepJson > maxJsonBytes) break;
		jsonBytes += stepJson;
		end += stepRaw;
	}
	return buf.subarray(0, end);
}

export async function runRead(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
): Promise<SharedToolResult> {
	const rawPath = typeof args.path === "string" ? args.path : "";
	if (!rawPath.trim()) {
		return { text: 'read: missing required "path" string', isError: true };
	}

	const target = resolveToolPath(ctx, expandTilde(rawPath));
	const preDenied = verifyFileAccessPolicy("read", target, rawPath, ctx);
	if (preDenied) return preDenied;

	try {
		const anchored = assertTargetReadable(ctx, target);
		const realTarget = fs.realpathSync(anchored.targetPath);
		const realDenied = verifyFileAccessPolicy("read", realTarget, rawPath, ctx, anchored.anchorRoot);
		if (realDenied) return realDenied;

		const openRes = await openContainedRegularFile({
			op: "read",
			rawPath,
			anchorRoot: anchored.anchorRoot,
			canonicalTarget: realTarget,
			openFlags: fs.constants.O_RDONLY,
			createMissingDirs: false,
			verifyCanonicalPolicy: (resolvedPath) =>
				verifyFileAccessPolicy("read", resolvedPath, rawPath, ctx, anchored.anchorRoot),
		});
		if (!openRes.ok) return openRes.denial;

		const startLine =
			typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset >= 1
				? Math.floor(args.offset)
				: 1;
		const hasLimit =
			typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0;
		const endLineExclusive = hasLimit ? startLine + Math.floor(args.limit as number) : Number.POSITIVE_INFINITY;

		try {
			const fh = openRes.opened.fh;
			const fileSize = (await fh.stat()).size;
			const sniffLen = Math.min(fileSize, BINARY_SNIFF_BYTES);
			const sniffBuf = Buffer.allocUnsafe(sniffLen);
			let sniffRead = 0;
			while (sniffRead < sniffLen) {
				const { bytesRead } = await fh.read(sniffBuf, sniffRead, sniffLen - sniffRead, sniffRead);
				if (bytesRead === 0) break;
				sniffRead += bytesRead;
			}
			const sample = sniffBuf.subarray(0, sniffRead);

			const image = inspectBinaryImage(sample);
			if (image) {
				const dimensions =
					image.width !== undefined && image.height !== undefined
						? `, ${image.width}x${image.height}`
						: "";
				return { text: `[Binary image: ${image.mime}, ${fileSize} bytes${dimensions}]`, isError: false };
			}

			const binary = inspectBinarySample(sample);
			if (binary) {
				return {
					text: `[Binary file: ${binary.mime}, ${fileSize} bytes (${binary.reason})] — cannot read binary file as UTF-8 text`,
					isError: true,
				};
			}

			if (sniffRead === 0) {
				return { text: "", isError: false };
			}

			const outChunks: Buffer[] = [];
			let outBytes = 0;
			let outJsonBytes = 0;
			let currentLine = 1;
			let lastEmittedLine = startLine - 1;
			let done = false;
			let truncated = false;

			const appendSlice = (slice: Buffer): boolean => {
				if (slice.byteLength === 0) return true;
				const remainingRaw = MAX_READ_TEXT_BYTES - outBytes;
				const remainingJson = MAX_READ_JSON_BYTES - outJsonBytes;
				if (remainingRaw <= 0 || remainingJson <= 0) {
					truncated = true;
					return false;
				}
				const rawBounded = slice.byteLength <= remainingRaw ? slice : slice.subarray(0, remainingRaw);
				const candJson = estimateJsonEscapedBytes(rawBounded);
				if (candJson <= remainingJson) {
					outChunks.push(Buffer.from(rawBounded));
					outBytes += rawBounded.byteLength;
					outJsonBytes += candJson;
					if (rawBounded.byteLength < slice.byteLength) {
						truncated = true;
						return false;
					}
					return true;
				}
				const jsonBounded = slicePrefixWithinJsonBudget(rawBounded, remainingJson);
				if (jsonBounded.byteLength > 0) {
					outChunks.push(Buffer.from(jsonBounded));
					outBytes += jsonBounded.byteLength;
					outJsonBytes += estimateJsonEscapedBytes(jsonBounded);
				}
				truncated = true;
				return false;
			};

			const processChunk = (chunk: Buffer): void => {
				let pos = 0;
				while (pos < chunk.byteLength && !done && !truncated) {
					const nl = chunk.indexOf(0x0a, pos);
					if (currentLine < startLine) {
						if (nl === -1) return;
						currentLine += 1;
						pos = nl + 1;
						continue;
					}
					lastEmittedLine = currentLine;
					if (nl === -1) {
						appendSlice(chunk.subarray(pos));
						return;
					}
					const includeNewline = currentLine + 1 < endLineExclusive;
					const sliceEnd = includeNewline ? nl + 1 : nl;
					if (!appendSlice(chunk.subarray(pos, sliceEnd))) return;
					currentLine += 1;
					pos = nl + 1;
					if (currentLine >= endLineExclusive) {
						done = true;
						return;
					}
				}
			};

			processChunk(sample);

			if (!done && !truncated && sniffRead < fileSize) {
				const chunkBuf = Buffer.allocUnsafe(READ_STREAM_CHUNK_BYTES);
				let filePos = sniffRead;
				while (!done && !truncated) {
					const { bytesRead } = await fh.read(chunkBuf, 0, READ_STREAM_CHUNK_BYTES, filePos);
					if (bytesRead === 0) break;
					filePos += bytesRead;
					const chunk = chunkBuf.subarray(0, bytesRead);
					if (chunk.includes(0x00)) {
						return {
							text: `[Binary file: ${detectBinaryMime(sample)}, ${fileSize} bytes (contains NUL bytes)] — cannot read binary file as UTF-8 text`,
							isError: true,
						};
					}
					processChunk(chunk);
				}
			}

			const combined = outChunks.length > 0 ? Buffer.concat(outChunks, outBytes) : Buffer.alloc(0);
			const text = (truncated ? trimIncompleteUtf8Tail(combined) : combined).toString("utf8");
			if (truncated) {
				const endLineShown = Math.max(startLine, lastEmittedLine);
				return {
					text: `${text}\n...[truncated: output capped at ${outBytes} bytes of ${fileSize}-byte file (lines ${startLine}-${endLineShown}); pass offset/limit to read further]...`,
					isError: false,
				};
			}
			return { text, isError: false };
		} finally {
			await openRes.opened.close();
		}
	} catch (err) {
		return {
			text: `read failed for "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}

export { isDeliverablesPath };

function isDirWithinWriteScope(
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

export async function runWrite(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
): Promise<SharedToolResult> {
	const rawPath = typeof args.path === "string" ? args.path : "";
	if (!rawPath.trim()) {
		return { text: 'write: missing required "path" string', isError: true };
	}
	if (typeof args.content !== "string") {
		return { text: 'write: missing required "content" string', isError: true };
	}

	const target = resolveToolPath(ctx, expandTilde(rawPath));
	const preDenied = verifyFileAccessPolicy("write", target, rawPath, ctx);
	if (preDenied) return preDenied;

	try {
		const anchored = assertTargetWritable(ctx, target);
		const safePath = anchored.targetPath;
		const safeDenied = verifyFileAccessPolicy("write", safePath, rawPath, ctx, anchored.anchorRoot);
		if (safeDenied) return safeDenied;

		const triggeredByDeliverables = isDeliverablesPath(safePath);

		const openRes = await openContainedRegularFile({
			op: "write",
			rawPath,
			anchorRoot: anchored.anchorRoot,
			canonicalTarget: safePath,
			openFlags: fs.constants.O_WRONLY,
			createMissingDirs: true,
			createFileIfMissing: true,
			createFileMode: 0o666,
			onCreatedDir: async (dirFh, dirPath, existingAncestorStat) => {
				if (process.platform === "win32") return;
				const triggeredBySetgidAncestor = Boolean(
					existingAncestorStat?.isDirectory() && (existingAncestorStat.mode & 0o2000n) !== 0n,
				);
				if (!triggeredBySetgidAncestor && !triggeredByDeliverables) return;
				if (!triggeredBySetgidAncestor && !isDeliverablesDirOrDescendant(dirPath)) return;
				if (!isDirWithinWriteScope(ctx.worktreeRoot, dirPath, ctx.writeScope, ctx.sandboxPolicy?.rwBinds)) {
					return;
				}
				const sharedTargetGid = existingAncestorStat?.isDirectory()
					? Number(existingAncestorStat.gid)
					: undefined;
				await applySharedGroupModeToDirHandle(dirFh, sharedTargetGid);
			},
			verifyCanonicalPolicy: (resolvedPath) =>
				verifyFileAccessPolicy("write", resolvedPath, rawPath, ctx, anchored.anchorRoot),
		});
		if (!openRes.ok) return openRes.denial;

		const { opened } = openRes;
		const triggeredBySetgidAncestor = Boolean(
			opened.existingAncestorStat?.isDirectory() && (opened.existingAncestorStat.mode & 0o2000n) !== 0n,
		);
		const enforceSharedGroup =
			process.platform !== "win32" && (triggeredBySetgidAncestor || triggeredByDeliverables);
		const sharedTargetGid =
			enforceSharedGroup && opened.existingAncestorStat?.isDirectory()
				? Number(opened.existingAncestorStat.gid)
				: undefined;

		const outBuf = Buffer.from(args.content, "utf8");
		try {
			await writeFileHandleAll(opened.fh, outBuf);
			if (enforceSharedGroup) {
				await applySharedGroupModeToFileHandle(opened.fh, sharedTargetGid);
			}
		} finally {
			await opened.close();
		}
		return { text: `Wrote ${outBuf.length} bytes to ${rawPath}`, isError: false };
	} catch (err) {
		return {
			text: `write failed for "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}

interface EditSpec {
	oldText: string;
	newText: string;
}

export async function runEdit(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
): Promise<SharedToolResult> {
	const rawPath = typeof args.path === "string" ? args.path : "";
	if (!rawPath.trim()) {
		return { text: 'edit: missing required "path" string', isError: true };
	}

	const edits: EditSpec[] = [];
	if (Array.isArray(args.edits)) {
		for (const item of args.edits) {
			if (
				item &&
				typeof item === "object" &&
				typeof (item as { oldText?: unknown }).oldText === "string" &&
				typeof (item as { newText?: unknown }).newText === "string"
			) {
				edits.push({
					oldText: (item as { oldText: string }).oldText,
					newText: (item as { newText: string }).newText,
				});
			}
		}
	} else if (typeof args.oldText === "string" && typeof args.newText === "string") {
		edits.push({ oldText: args.oldText, newText: args.newText });
	}

	if (edits.length === 0) {
		return { text: 'edit: provide non-empty "edits" array or "oldText"+"newText"', isError: true };
	}

	const target = resolveToolPath(ctx, expandTilde(rawPath));
	const preDenied = verifyFileAccessPolicy("edit", target, rawPath, ctx);
	if (preDenied) return preDenied;

	try {
		const anchored = assertTargetWritable(ctx, target);
		const safePath = anchored.targetPath;
		const safeDenied = verifyFileAccessPolicy("edit", safePath, rawPath, ctx, anchored.anchorRoot);
		if (safeDenied) return safeDenied;

		const openRes = await openContainedRegularFile({
			op: "edit",
			rawPath,
			anchorRoot: anchored.anchorRoot,
			canonicalTarget: safePath,
			openFlags: fs.constants.O_RDWR,
			createMissingDirs: false,
			verifyCanonicalPolicy: (resolvedPath) =>
				verifyFileAccessPolicy("edit", resolvedPath, rawPath, ctx, anchored.anchorRoot),
		});
		if (!openRes.ok) return openRes.denial;

		const { opened } = openRes;
		try {
			const original = await opened.fh.readFile("utf8");

			// Locate each edit uniquely against the original content and check for overlaps.
			const located: Array<{ start: number; end: number; newText: string }> = [];
			for (let i = 0; i < edits.length; i += 1) {
				const { oldText, newText } = edits[i];
				if (oldText.length === 0) {
					return { text: `edit: edits[${i}].oldText must not be empty`, isError: true };
				}
				const firstIdx = original.indexOf(oldText);
				if (firstIdx === -1) {
					return { text: `edit: edits[${i}].oldText not found in "${rawPath}"`, isError: true };
				}
				const secondIdx = original.indexOf(oldText, firstIdx + 1);
				if (secondIdx !== -1) {
					return {
						text: `edit: edits[${i}].oldText matched multiple locations in "${rawPath}"`,
						isError: true,
					};
				}
				located.push({ start: firstIdx, end: firstIdx + oldText.length, newText });
			}

			located.sort((a, b) => a.start - b.start);
			for (let i = 1; i < located.length; i += 1) {
				if (located[i].start < located[i - 1].end) {
					return { text: `edit: overlapping edits detected in "${rawPath}"`, isError: true };
				}
			}

			let updated = original;
			for (let i = located.length - 1; i >= 0; i -= 1) {
				const { start, end, newText } = located[i];
				updated = `${updated.slice(0, start)}${newText}${updated.slice(end)}`;
			}

			const preWriteVerifyErr = await opened.verifyBeforeWrite();
			if (preWriteVerifyErr) return preWriteVerifyErr;

			const outBuf = Buffer.from(updated, "utf8");
			await writeFileHandleAll(opened.fh, outBuf);
			return {
				text: `Applied ${located.length} edit(s) to ${rawPath}`,
				isError: false,
			};
		} finally {
			await opened.close();
		}
	} catch (err) {
		return {
			text: `edit failed for "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}

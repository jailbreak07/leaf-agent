import crypto from "node:crypto";
import type { HarnessSessionKernel, SeededHomeHandle } from "../../../../harness/src/index.ts";
import type { WorkerCapabilityProxy } from "../../capability/ctx-proxy.ts";
import type { PersistentCtxProxyForwarder } from "../ctx-proxy-forwarder.ts";

export interface RetainedDelegateSession {
	readonly key: string;
	readonly actorId: string;
	readonly provider: string;
	readonly worktreeRoot?: string;
	readonly cwd?: string;
	readonly session: HarnessSessionKernel;
	readonly seededHome: SeededHomeHandle | null;
	/** Spawned child PID (from `onChildSpawn`) retained across warm turns for fallback teardown if seal stalls. */
	childPid?: number | null;
	ctxProxyForwarder?: PersistentCtxProxyForwarder | null;
	/** Daemon-owned capability proxy retained with this persistent session; rebound & cleared per turn (R6-P0-1). */
	retainedDaemonCtxProxy?: WorkerCapabilityProxy | null;
	/** Persisted SQLite session watermark last confirmed committed for this pooled process (R81 P0). */
	persistedSessionWatermark?: string | null;
	/** Run ID of the turn that last retained this pooled entry (guards stale post-commit watermark updates). */
	lastRetainedRunId?: string | null;
	lastUsedAt: number;
	inUse?: boolean;
	evictOnRelease?: boolean;
	onDispose?: Array<() => Promise<void> | void>;
}

interface PersistentDelegateKeyParams {
	readonly actorId: string;
	readonly provider: string;
	readonly runtimeId?: string;
	readonly worktreeRoot: string;
	readonly cwd?: string;
	readonly sandboxMode: string;
	readonly sandboxDriverMode?: string;
	readonly permissionMode?: string;
	readonly interactionMode: string;
	readonly bin: string;
	readonly model?: string;
	readonly effort?: string;
	readonly subagents?: boolean;
	/** Logical capability-proxy scope identity (stable across turns; never an ephemeral per-turn socket path). */
	readonly ctxProxyKey?: string;
	/** Ephemeral per-turn proxy socket path; normalized to presence-only when `ctxProxyKey` is omitted. */
	readonly ctxProxySock?: string;
	readonly extraArgs?: readonly string[];
	readonly seedHomeDir?: string;
	readonly credentialHash?: string | null;
	readonly reauthEpoch?: number | null;
	readonly writeScope?: readonly string[];
	readonly rwBinds?: readonly string[];
	readonly roBinds?: readonly string[];
	readonly denyRead?: readonly string[];
	readonly denyWrite?: readonly string[];
	readonly allowGitConfig?: boolean;
	readonly allowNetwork?: boolean;
	readonly upstreamProxyUrl?: string;
	readonly noProxy?: string;
	readonly port?: string;
	readonly delegateAuthEnv?: Readonly<Record<string, string>>;
}

function normalizePersistentProxyKey(ctxProxyKey?: string, ctxProxySock?: string): string {
	const explicit = ctxProxyKey?.trim();
	if (explicit) return explicit;
	return ctxProxySock?.trim() ? "forwarded-ctx-proxy" : "";
}

function normalizeSortedPolicyPaths(paths?: readonly string[]): string[] {
	if (!paths || paths.length === 0) return [];
	return [...new Set(paths.map((entry) => entry.trim()).filter((entry) => entry.length > 0))].sort();
}

function digestDelegateAuthEnv(authEnv?: Readonly<Record<string, string>>): string {
	if (!authEnv) return "";
	const entries = Object.entries(authEnv)
		.filter(([, v]) => typeof v === "string" && v.length > 0)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (entries.length === 0) return "";
	return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function buildPersistentDelegateKey(p: PersistentDelegateKeyParams): string {
	return JSON.stringify([
		p.actorId.trim(),
		p.provider.trim().toLowerCase(),
		p.runtimeId?.trim() ?? "",
		p.worktreeRoot,
		p.cwd ?? p.worktreeRoot,
		p.sandboxMode,
		p.sandboxDriverMode?.trim().toLowerCase() ?? "",
		p.permissionMode ?? "",
		p.interactionMode,
		p.bin,
		p.model?.trim() ?? "",
		p.effort?.trim() ?? "",
		p.subagents === true ? "subagents:1" : p.subagents === false ? "subagents:0" : "",
		normalizePersistentProxyKey(p.ctxProxyKey, p.ctxProxySock),
		p.extraArgs ? [...p.extraArgs] : [],
		p.seedHomeDir?.trim() ?? "",
		p.writeScope !== undefined ? [...p.writeScope] : null,
		normalizeSortedPolicyPaths(p.rwBinds),
		normalizeSortedPolicyPaths(p.roBinds),
		normalizeSortedPolicyPaths(p.denyRead),
		normalizeSortedPolicyPaths(p.denyWrite),
		p.allowGitConfig === true,
		p.allowNetwork === true ? "net:1" : p.allowNetwork === false ? "net:0" : "",
		p.upstreamProxyUrl?.trim() ?? "",
		p.noProxy !== undefined ? p.noProxy.trim() : null,
		digestDelegateAuthEnv(p.delegateAuthEnv),
		p.credentialHash ?? null, p.reauthEpoch ?? null,
		...(p.port !== undefined ? [p.port] : []),
	]);
}

export interface CheckoutReusableOptions {
	readonly conversationId?: string | null;
	readonly forceFreshSession?: boolean;
	readonly persistedSessionWatermark?: string | null;
}

export function normPoolWatermark(v: string | null | undefined): string | null {
	if (typeof v !== "string") return null;
	const t = v.trim();
	return t.length > 0 ? t : null;
}

export const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
export const DEFAULT_MAX_SESSIONS = 8;

export interface PersistentDelegateSessionPoolOptions {
	readonly idleTtlMs?: number;
	readonly maxSessions?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	/** Invoked after disposing a pooled session whose previously-existing worktree/cwd disappeared on disk. */
	readonly onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void;
}

export function resolvePersistentPoolIdleTtlMs(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: number,
): number {
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
		return Math.max(1_000, Math.floor(explicit));
	}
	const raw = env.LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS?.trim();
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			return Math.max(1_000, parsed);
		}
	}
	return DEFAULT_IDLE_TTL_MS;
}

export function resolvePersistentPoolMaxSessions(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: number,
): number {
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
		return Math.max(1, Math.floor(explicit));
	}
	const raw = env.LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS?.trim();
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			return Math.max(1, parsed);
		}
	}
	return DEFAULT_MAX_SESSIONS;
}

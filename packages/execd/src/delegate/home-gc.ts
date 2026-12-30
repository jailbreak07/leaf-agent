// Execd delegate persistent-home slot resolution, single-file Devin credential seeding,
// active-delegate home tracking, and thin GC wrappers over @leaf/harness spawner primitives.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	evictActorPersistentHomes,
	isStrictlyInsideRoot,
	localAgyHomeIsolation,
	resolveEphemeralHomeRoot,
	resolvePersistentDelegateHomeRoot,
	resolvePersistentDelegateHomeMaxBytes,
	resolvePersistentDelegateHomeTtlMs,
	resolvePersistentHomePath,
	sweepStaleEphemeralHomes,
	sweepStalePersistentHomes,
	type EvictActorPersistentHomesReport,
} from "../../../harness/src/index.ts";
import { providerEnvPrefix, type ActiveDelegateEntry, type DelegateProvider } from "./provider-registry.ts";

const DEFAULT_DELEGATE_HOME_GC_INTERVAL_MS = 5 * 60 * 1000;
export interface DelegateHomeGcLoopHandle { stop(): void; }
export interface PersistentHomeWorkDirRecord {
	readonly actorId: string;
	readonly workDir: string;
}

export function resolveDelegateHomeGcIntervalMs(explicit?: number, env: NodeJS.ProcessEnv = process.env): number {
	if (typeof explicit === "number" && Number.isFinite(explicit)) return Math.max(0, Math.floor(explicit));
	const raw = env.LEAF_DELEGATE_HOME_GC_INTERVAL_MS?.trim();
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DELEGATE_HOME_GC_INTERVAL_MS;
}

export function isEphemeralHomeForcedByEnv(env: NodeJS.ProcessEnv): boolean {
	const raw = env.LEAF_DELEGATE_EPHEMERAL_HOME?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

export function resolveDelegatePersistentSlotId(
	provider: DelegateProvider,
	runtimeId: string | undefined,
	seedHomeDir: string | undefined,
): string {
	const rt = runtimeId?.trim();
	if (rt) return `${provider}-${rt}`;
	const seed = seedHomeDir?.trim();
	if (seed) return `${provider}-seed-${crypto.createHash("sha256").update(path.resolve(seed), "utf8").digest("hex").slice(0, 12)}`;
	return String(provider);
}

/** Pre-registers deterministic persistent home path BEFORE async startup so concurrent GC sweeps see it. */
export function resolvePreRegisteredPersistentHomeDir(params: {
	env: NodeJS.ProcessEnv;
	provider: DelegateProvider;
	rawActorId?: string;
	runtimeId?: string;
	seedHomeDir?: string;
	ephemeralHome?: boolean;
	explicitCallerHome?: string;
	sandboxed?: boolean;
}): string | undefined {
	const trimmedActorId = params.rawActorId?.trim() || "";
	if (!trimmedActorId) return undefined;
	if (params.ephemeralHome === true || (params.ephemeralHome === undefined && isEphemeralHomeForcedByEnv(params.env))) return undefined;
	const effectiveSeed = params.seedHomeDir?.trim() || params.env[`${providerEnvPrefix(params.provider)}_SEED_HOME`]?.trim();
	if (params.provider === "agy" && !effectiveSeed && (params.env.LEAF_MODE === "local" || params.env.LEAF_MODE === "desktop")) {
		const local = localAgyHomeIsolation({ env: params.env, actorId: trimmedActorId, runtimeId: params.runtimeId });
		return resolvePersistentHomePath(local).homeDir;
	}
	if (params.explicitCallerHome?.trim()) return undefined;
	if (params.provider === "devin" && !effectiveSeed && params.sandboxed === false) return undefined;
	return resolvePersistentHomePath({
		persistentRootDir: resolvePersistentDelegateHomeRoot(params.env),
		slotId: resolveDelegatePersistentSlotId(params.provider, params.runtimeId, effectiveSeed),
		actorId: trimmedActorId,
	}).homeDir;
}

const MAX_DEVIN_CREDENTIALS_BYTES = 256 * 1024;
const DEVIN_HOME_SEGMENTS = [".local", "share", "devin", "credentials.toml"] as const;

function resolveHostDevinCredentialsSpec(baseEnv: NodeJS.ProcessEnv): { rootDir: string; relSegments: readonly string[]; fullPath: string } {
	const leafDevinHome = baseEnv.LEAF_DEVIN_HOME?.trim();
	if (leafDevinHome) {
		const rootDir = path.resolve(leafDevinHome);
		return { rootDir, relSegments: DEVIN_HOME_SEGMENTS, fullPath: path.join(rootDir, ...DEVIN_HOME_SEGMENTS) };
	}
	const xdgDataHome = baseEnv.XDG_DATA_HOME?.trim();
	if (xdgDataHome) {
		const rootDir = path.resolve(xdgDataHome);
		const relSegments = ["devin", "credentials.toml"] as const;
		return { rootDir, relSegments, fullPath: path.join(rootDir, ...relSegments) };
	}
	const hostHome = path.resolve(baseEnv.HOME?.trim() || os.homedir());
	return { rootDir: hostHome, relSegments: DEVIN_HOME_SEGMENTS, fullPath: path.join(hostHome, ...DEVIN_HOME_SEGMENTS) };
}

/** Resolves execd's host Devin credentials file path (LEAF_DEVIN_HOME -> XDG_DATA_HOME -> HOME -> os.homedir()). */
export function resolveHostDevinCredentialsFile(baseEnv: NodeJS.ProcessEnv): string {
	return resolveHostDevinCredentialsSpec(baseEnv).fullPath;
}

async function walkValidatedSubdirs(realRoot: string, segments: readonly string[], createMissing: boolean): Promise<string> {
	let curDir = realRoot;
	for (const seg of segments) {
		const nextDir = path.join(curDir, seg);
		let exists = false;
		try {
			const st = await fsp.lstat(nextDir);
			if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Refusing to seed Devin credentials through symlink or non-directory: ${nextDir}`);
			exists = true;
		} catch (err) {
			if (!createMissing || (err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
		}
		if (!exists) {
			await fsp.mkdir(nextDir, { mode: 0o700 });
			const st = await fsp.lstat(nextDir);
			if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Refusing to seed Devin credentials through symlink or non-directory: ${nextDir}`);
		}
		const realNext = await fsp.realpath(nextDir);
		if (!isStrictlyInsideRoot(realNext, realRoot) || path.dirname(realNext) !== curDir) {
			throw new Error(`Refusing to seed Devin credentials escaping actor home: ${nextDir}`);
		}
		curDir = realNext;
	}
	return curDir;
}

/** Reads execd's host Devin `credentials.toml` (regular non-empty file <= 256 KiB, O_NOFOLLOW + realpath boundary checks). */
export async function readHostDevinCredentialsFile(
	baseEnv: NodeJS.ProcessEnv,
): Promise<{ sourcePath: string; content: Buffer } | null> {
	const spec = resolveHostDevinCredentialsSpec(baseEnv);
	let curDir: string;
	try {
		const realRoot = await fsp.realpath(spec.rootDir);
		const rootSt = await fsp.lstat(realRoot);
		if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return null;
		curDir = await walkValidatedSubdirs(realRoot, spec.relSegments.slice(0, -1), false);
	} catch {
		return null;
	}
	const filePath = path.join(curDir, spec.relSegments[spec.relSegments.length - 1]!);
	let fh: fsp.FileHandle;
	try { fh = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); } catch { return null; }
	try {
		const st = await fh.stat();
		if (!st.isFile() || st.size === 0 || st.size > MAX_DEVIN_CREDENTIALS_BYTES) return null;
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 4096), 64 * 1024));
		for (;;) {
			const { bytesRead } = await fh.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			if ((totalBytes += bytesRead) > MAX_DEVIN_CREDENTIALS_BYTES) return null;
			chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
		}
		if (totalBytes === 0) return null;
		const content = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
		return content.toString("utf8").trim().length > 0 ? { sourcePath: filePath, content } : null;
	} catch {
		return null;
	} finally {
		await fh.close().catch(() => {});
	}
}

/** Atomically writes ONLY `<actorHome>/.local/share/devin/credentials.toml` with mode 0600 (refusing symlinks/escapes). */
export async function seedSingleDevinCredentialsFile(actorHomeDir: string, content: Buffer): Promise<void> {
	const realHome = await fsp.realpath(path.resolve(actorHomeDir));
	const homeSt = await fsp.lstat(realHome);
	if (homeSt.isSymbolicLink() || !homeSt.isDirectory()) {
		throw new Error(`Refusing to seed Devin credentials into non-directory actor home: ${actorHomeDir}`);
	}
	const curDir = await walkValidatedSubdirs(realHome, [".local", "share", "devin"], true);
	const targetPath = path.join(curDir, "credentials.toml");
	const assertTargetNotSymlink = async (): Promise<void> => {
		try {
			const st = await fsp.lstat(targetPath);
			if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing to overwrite symlink or non-regular Devin credentials file: ${targetPath}`);
		} catch (err) {
			if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
		}
	};
	await assertTargetNotSymlink();

	const tmpPath = path.join(curDir, `.credentials.toml.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
	const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
	let createdTmp = false;
	try {
		const fh = await fsp.open(tmpPath, flags, 0o600);
		createdTmp = true;
		try {
			await fh.writeFile(content);
			await fh.chmod(0o600).catch(() => {});
		} finally {
			await fh.close();
		}
		const realDirCheck = await fsp.realpath(curDir);
		if (realDirCheck !== curDir || !isStrictlyInsideRoot(realDirCheck, realHome)) {
			throw new Error(`Refusing to seed Devin credentials escaping actor home: ${curDir}`);
		}
		await assertTargetNotSymlink();
		await fsp.rename(tmpPath, targetPath);
		createdTmp = false;
	} catch (err) {
		if (createdTmp) await fsp.unlink(tmpPath).catch(() => {});
		throw err;
	}
}

interface RetainedPersistentHomeSource {
	getRetainedPersistentHomeDirs(): readonly string[];
	sweepIdle?: (nowMs?: number) => Promise<number>;
}

const MAX_TRACKED_PERSISTENT_HOME_WORK_DIRS = 1024;

export function recordPersistentHomeWorkDir(
	map: Map<string, PersistentHomeWorkDirRecord>,
	homeDir: string,
	actorId: string,
	workDir: string,
): void {
	const trimmedHome = homeDir.trim();
	const trimmedActor = actorId.trim();
	const trimmedWorkDir = workDir.trim();
	if (!trimmedHome || !trimmedActor || !trimmedWorkDir) return;
	map.delete(trimmedHome);
	map.set(trimmedHome, { actorId: trimmedActor, workDir: trimmedWorkDir });
	if (map.size > MAX_TRACKED_PERSISTENT_HOME_WORK_DIRS) {
		const oldestKey = map.keys().next().value;
		if (oldestKey !== undefined) map.delete(oldestKey);
	}
}

export function collectActivePersistentHomeDirs(
	activeDelegates: ReadonlyMap<string, ActiveDelegateEntry>,
	persistentPool?: RetainedPersistentHomeSource,
): string[] {
	const activeHomeDirs = new Set<string>();
	for (const entry of activeDelegates.values()) if (entry.persistentHomeDir) activeHomeDirs.add(entry.persistentHomeDir);
	for (const dir of persistentPool?.getRetainedPersistentHomeDirs() ?? []) if (dir) activeHomeDirs.add(dir);
	return [...activeHomeDirs];
}

export async function sweepExecdDelegateHomes(
	env: NodeJS.ProcessEnv,
	activeDelegates: ReadonlyMap<string, ActiveDelegateEntry>,
	log?: (entry: Record<string, unknown>) => void,
	persistentPool?: RetainedPersistentHomeSource,
	persistentHomeWorkDirs?: Map<string, PersistentHomeWorkDirRecord>,
): Promise<{
	ephemeral: { removed: number; errors: number };
	persistent: { scanned: number; removed: number; skippedActive: number; skippedRecent: number; errors: number };
}> {
	if (persistentPool?.sweepIdle) {
		await persistentPool.sweepIdle().catch(() => 0);
	}
	let orphanWorkDirRemoved = 0;
	let orphanWorkDirErrors = 0;
	if (persistentHomeWorkDirs && persistentHomeWorkDirs.size > 0) {
		const activeSet = new Set(collectActivePersistentHomeDirs(activeDelegates, persistentPool));
		for (const [homeDir, meta] of [...persistentHomeWorkDirs.entries()]) {
			if (!fs.existsSync(homeDir)) {
				persistentHomeWorkDirs.delete(homeDir);
				continue;
			}
			if (activeSet.has(homeDir)) continue;
			if (!fs.existsSync(meta.workDir)) {
				const report = await evictExecdActorPersistentHomes(
					env,
					meta.actorId,
					activeDelegates,
					persistentPool,
					log,
				).catch(() => ({ matched: 0, removed: 0, skippedActive: 0, errors: 1, reclaimedPaths: [] }));
				orphanWorkDirRemoved += report.removed;
				orphanWorkDirErrors += report.errors;
				if (!fs.existsSync(homeDir)) {
					persistentHomeWorkDirs.delete(homeDir);
				}
			}
		}
	}
	const getActive = () => collectActivePersistentHomeDirs(activeDelegates, persistentPool);
	const ephemeral = await sweepStaleEphemeralHomes({
		roots: [resolveEphemeralHomeRoot(env), resolveEphemeralHomeRoot(env, { avoidDevShm: true }), os.tmpdir()],
	}).catch(() => ({ removed: 0, errors: 0 }));
	if (log && (ephemeral.removed > 0 || ephemeral.errors > 0)) log({ event: "execd.ephemeral_homes_swept", ts: Date.now(), ...ephemeral });
	const rawPersistent = await sweepStalePersistentHomes({
		roots: [resolvePersistentDelegateHomeRoot(env)],
		ttlMs: resolvePersistentDelegateHomeTtlMs(env),
		maxBytes: resolvePersistentDelegateHomeMaxBytes(env),
		activeHomeDirs: getActive(),
		getActiveHomeDirs: getActive,
		...(log ? { log } : {}),
	}).catch(() => ({ scanned: 0, removed: 0, skippedActive: 0, skippedRecent: 0, errors: 0, reclaimedPaths: [] }));
	const persistent = {
		scanned: rawPersistent.scanned,
		removed: rawPersistent.removed + orphanWorkDirRemoved,
		skippedActive: rawPersistent.skippedActive,
		skippedRecent: rawPersistent.skippedRecent,
		errors: rawPersistent.errors + orphanWorkDirErrors,
	};
	if (log && (persistent.removed > 0 || persistent.errors > 0)) {
		log({ event: "execd.persistent_homes_swept", ts: Date.now(), scanned: persistent.scanned, removed: persistent.removed, skippedActive: persistent.skippedActive, skippedRecent: persistent.skippedRecent, errors: persistent.errors });
	}
	return { ephemeral, persistent };
}

/** Immediately evicts persistent delegate home directory(s) for a terminated (`killed` / `closed`) actor. */
export async function evictExecdActorPersistentHomes(
	env: NodeJS.ProcessEnv,
	actorId: string,
	activeDelegates: ReadonlyMap<string, ActiveDelegateEntry>,
	persistentPool?: RetainedPersistentHomeSource,
	log?: (entry: Record<string, unknown>) => void,
): Promise<EvictActorPersistentHomesReport> {
	const getActive = () => collectActivePersistentHomeDirs(activeDelegates, persistentPool);
	const report = await evictActorPersistentHomes({
		actorId, roots: [resolvePersistentDelegateHomeRoot(env)], activeHomeDirs: getActive(), getActiveHomeDirs: getActive, ...(log ? { log } : {}),
	}).catch(() => ({ matched: 0, removed: 0, skippedActive: 0, errors: 1, reclaimedPaths: [] }));
	if (log && (report.removed > 0 || report.errors > 0)) {
		log({ event: "execd.persistent_home_evicted", ts: Date.now(), actorId, matched: report.matched, removed: report.removed, skippedActive: report.skippedActive, errors: report.errors });
	}
	return report;
}

/** Runs periodic persistent/ephemeral delegate home GC on an unref'd timer decoupled from `worktreeGc`. */
export function startDelegateHomeGcLoop(params: {
	env: NodeJS.ProcessEnv;
	activeDelegates: ReadonlyMap<string, ActiveDelegateEntry>;
	persistentPool?: RetainedPersistentHomeSource;
	persistentHomeWorkDirs?: Map<string, PersistentHomeWorkDirRecord>;
	intervalMs: number;
	log?: (entry: Record<string, unknown>) => void;
}): DelegateHomeGcLoopHandle {
	if (params.intervalMs <= 0) return { stop() {} };
	let running = false;
	let stopped = false;
	const timer = setInterval(() => {
		if (stopped || running) return;
		running = true;
		void sweepExecdDelegateHomes(
			params.env,
			params.activeDelegates,
			params.log,
			params.persistentPool,
			params.persistentHomeWorkDirs,
		).finally(() => { running = false; });
	}, params.intervalMs);
	timer.unref?.();
	return { stop() { stopped = true; clearInterval(timer); } };
}

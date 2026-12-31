// Fail-closed strict OS sandbox launch preparation (`bwrap` on Linux, `seatbelt` on macOS).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	collectHostRuntimeDenyReadMasks,
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	lookPath,
	normalizeDarwinAliasPath,
	SEATBELT_PROFILE_DIR_PREFIX,
} from "../../../../platform/src/index.ts";
import { hasWritableScope } from "../../worktree/scope.ts";
import {
	buildBwrapArgs,
	probeBwrapAvailable,
	resolveBwrapBin,
	SandboxUnavailableError,
} from "../bwrap.ts";
import { isPosixSubpath, safeRealpath } from "../bwrap-masks.ts";
import { resolveStrictAllowNetwork } from "../env-sanitize.ts";
import {
	buildSeatbeltExecArgs,
	DEFAULT_SEATBELT_TEMP_DIR,
	generateSeatbeltProfile,
	SEATBELT_SANDBOX_EXEC_BIN,
	writeSeatbeltProfileFile,
} from "../seatbelt.ts";
import { collectDarwinSeatbeltPaths } from "./seatbelt-policy-paths.ts";
import type { PreparedStrictLaunch, PrepareStrictSandboxLaunchInput } from "./types.ts";

function resolveSeatbeltHostTmpBase(): string {
	for (const candidate of ["/private/tmp", "/tmp"]) {
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			// Try next candidate
		}
	}
	return os.tmpdir();
}

function prepareDarwinSeatbeltLaunch(
	input: PrepareStrictSandboxLaunchInput,
	platform: NodeJS.Platform,
	allowNetwork: boolean,
): PreparedStrictLaunch {
	const sbBin = input.seatbeltBin?.trim() || SEATBELT_SANDBOX_EXEC_BIN;
	try {
		fs.accessSync(sbBin, fs.constants.X_OK);
	} catch (err) {
		throw new SandboxUnavailableError(
			`Strict macOS Seatbelt sandbox unavailable: "${sbBin}" is missing or not executable`,
			{ cause: err },
		);
	}

	let ownedSbTempDir: string | null = null;
	let ownedProfileDir: string | null = null;
	const cleanupAllocatedDirs = (): void => {
		if (ownedProfileDir) {
			try {
				fs.rmSync(ownedProfileDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		}
		if (ownedSbTempDir) {
			try {
				fs.rmSync(ownedSbTempDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		}
	};

	try {
		const uid = typeof process.getuid === "function" ? process.getuid() : 0;
		const hostTmpBase = resolveSeatbeltHostTmpBase();

		let sbTempDir: string;
		if (input.seatbeltTempDir?.trim()) {
			sbTempDir = path.resolve(input.seatbeltTempDir.trim());
			fs.mkdirSync(sbTempDir, { recursive: true, mode: 0o700 });
		} else {
			// Allocate a per-launch isolated 0700 temp dir per worker instead of sharing
			// a single world/sibling-writable DEFAULT_SEATBELT_TEMP_DIR across concurrent workers.
			const perUidRoot =
				hostTmpBase === "/private/tmp"
					? path.posix.join(DEFAULT_SEATBELT_TEMP_DIR, `u-${uid}`)
					: path.join(hostTmpBase, `leaf-sandbox-u-${uid}`);
			fs.mkdirSync(perUidRoot, { recursive: true, mode: 0o700 });
			const rootLstat = fs.lstatSync(perUidRoot);
			if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
				throw new SandboxUnavailableError(
					`Strict macOS Seatbelt sandbox refused symlinked temp root: ${perUidRoot}`,
				);
			}
			ownedSbTempDir = fs.mkdtempSync(path.join(perUidRoot, "run-"));
			fs.chmodSync(ownedSbTempDir, 0o700);
			sbTempDir = ownedSbTempDir;
		}
		const realSbTempDir = fs.realpathSync(sbTempDir);

		// Write .sb policy files in an atomic per-launch 0700 host-only directory
		// COMPLETELY OUTSIDE sbTempDir and DEFAULT_SEATBELT_TEMP_DIR so no sandboxed worker
		// (nor any sibling worker) can observe or tamper with .sb files via TOCTOU.
		ownedProfileDir = fs.mkdtempSync(path.join(hostTmpBase, `${SEATBELT_PROFILE_DIR_PREFIX}${uid}-`));
		fs.chmodSync(ownedProfileDir, 0o700);
		const realProfileDir = fs.realpathSync(ownedProfileDir);
		const normSbTemp = normalizeDarwinAliasPath(realSbTempDir);
		const normProfileDir = normalizeDarwinAliasPath(realProfileDir);
		if (
			isPosixSubpath(normSbTemp, normProfileDir) ||
			isPosixSubpath(normProfileDir, normSbTemp) ||
			isPosixSubpath(DEFAULT_SEATBELT_TEMP_DIR, normProfileDir)
		) {
			throw new SandboxUnavailableError(
				`Strict macOS Seatbelt sandbox refused overlapping profileDir (${realProfileDir}) and tempDir (${realSbTempDir})`,
			);
		}

		const rawHomeDir = path.resolve(os.homedir());
		const homeDir = safeRealpath(rawHomeDir) ?? rawHomeDir;
		const realWorktree = fs.realpathSync(path.resolve(input.policy.worktreeRoot));
		if (hasWritableScope(input.policy.writeScope)) {
			try {
				if (fs.lstatSync(path.join(realWorktree, ".git")).isSymbolicLink()) {
					throw new SandboxUnavailableError(`Strict macOS Seatbelt sandbox refuses symlinked .git in writable worktree: ${realWorktree}`);
				}
			} catch (err) {
				if (err instanceof SandboxUnavailableError) throw err;
			}
		}

		const hostEnv = input.hostEnv ?? input.env;
		const collected = collectDarwinSeatbeltPaths({
			input,
			hostEnv,
			homeDir,
			realWorktree,
			realSbTempDir,
		});

		const hostRuntimeMasks = collectHostRuntimeDenyReadMasks({
			hostEnv,
			childEnv: collected.effectivePreBindChildEnv,
			hostHomeDir: homeDir,
			realWorktreeRoot: realWorktree,
			protectAncestorsOf: [realWorktree, realSbTempDir, ...collected.extraWritables, ...collected.policyRwBinds],
			grantedStateDbReal: collected.grantedStateDbReal,
			grantedTracesDirReal: collected.grantedTracesDirReal,
			skipDevShmHomes: false,
		});
		const seatbeltPolicy = {
			allowedWorktreeRoots: [realWorktree],
			allowNetwork,
			denyReadPaths: [
				...HOST_HOME_CLI_CREDENTIAL_PATHS,
				...hostRuntimeMasks,
				...collected.envDenyRead,
				...(input.policy.denyRead ?? []),
				realProfileDir,
			],
		};
		const extraDenyWrites = [
			"**/.git",
			".git/hooks",
			".git/hooks/**",
			".git/info",
			".git/objects/info",
			".git/leaf-pinned-head",
			".git/gitdir",
			".git/commondir",
			...(input.policy.allowGitConfig ? [] : [".git/config", ".git/config.worktree", "**/.git/config*"]),
			...(input.policy.denyWrite ?? []),
			...collected.roDenyWritePaths,
			...collected.oarRoDenyWrites,
			realProfileDir,
		];
		const resolvedDarwinCommand =
			!path.posix.isAbsolute(input.command) &&
			!input.command.includes("/") &&
			!input.command.includes("\\")
				? (lookPath(input.command, { platform, env: input.env }) ?? input.command)
				: input.command;
		const profileText = generateSeatbeltProfile({
			homeDir,
			worktreePath: realWorktree,
			policy: seatbeltPolicy,
			allowNetwork,
			tempDir: realSbTempDir,
			writeScope: input.policy.writeScope,
			extraReadPaths: collected.extraReads,
			extraReadLiterals: collected.extraReadLiterals,
			extraSocketPaths: collected.extraSocketPaths,
			extraWritablePaths: collected.extraWritables,
			seededHomeDir: input.seededHomeDir,
			rwBindPaths: collected.policyRwBinds,
			extraDenyWritePaths: extraDenyWrites,
			env: input.env,
			hostEnv,
			targetBin: resolvedDarwinCommand,
			explicitDenyReadPaths: [...collected.envDenyRead, ...(input.policy.denyRead ?? [])],
		});
		const profilePath = path.posix.join(realProfileDir, "profile.sb");
		const writtenPath = writeSeatbeltProfileFile(profilePath, profileText);
		const execSpec = buildSeatbeltExecArgs({
			profilePath: writtenPath,
			command: resolvedDarwinCommand,
			args: input.args,
			requireDarwin: true,
			platform,
		});
		const darwinEnv: NodeJS.ProcessEnv = {
			...input.env,
			TMPDIR: realSbTempDir,
			TEMP: realSbTempDir,
			TMP: realSbTempDir,
		};
		if (collected.stateDbDenied) {
			delete darwinEnv.LEAF_STATE_DB;
		}
		if (collected.tracesDirDenied || !collected.allowDirectTracesDirMount) {
			delete darwinEnv.LEAF_TRACES_DIR;
		}
		if (collected.ctxProxyDenied) {
			delete darwinEnv.LEAF_CTX_PROXY_SOCK;
		}
		if (collected.bgProxyDenied) {
			delete darwinEnv.LEAF_BG_PROXY_SOCK;
		}
		return {
			bin: sbBin,
			args: execSpec.args,
			env: darwinEnv,
			backend: "seatbelt",
			cleanup: cleanupAllocatedDirs,
		};
	} catch (err) {
		cleanupAllocatedDirs();
		if (err instanceof SandboxUnavailableError) throw err;
		throw new SandboxUnavailableError(
			`Strict macOS Seatbelt sandbox setup failed: ${err instanceof Error ? err.message : String(err)}`,
			{ cause: err },
		);
	}
}

/**
 * Prepares a strict OS-sandboxed command launch (`bwrap` on Linux, `seatbelt` on macOS).
 * Strictly fail-closed: throws `SandboxUnavailableError` whenever the native OS sandbox is
 * unavailable, misconfigured, or unsupported on the current platform.
 */
export function prepareStrictSandboxLaunch(input: PrepareStrictSandboxLaunchInput): PreparedStrictLaunch {
	const platform = input.platform ?? process.platform;
	const allowNetwork = resolveStrictAllowNetwork({
		allowNetwork: input.allowNetwork,
		policyAllowNetwork: input.policy.allowNetwork,
		hostEnv: input.hostEnv,
	});
	if (platform === "linux") {
		const resolvedBin = resolveBwrapBin(input.bwrapBin, input.hostEnv ?? input.env);
		probeBwrapAvailable(resolvedBin, platform, { allowNetwork });
		const spec = buildBwrapArgs({
			bwrapBin: resolvedBin,
			command: input.command,
			args: input.args,
			cwd: input.cwd,
			policy: input.policy,
			env: input.env,
			hostEnv: input.hostEnv,
			allowNetwork,
			extraWritablePaths: input.extraWritablePaths,
			seededHomeDir: input.seededHomeDir,
			extraReadOnlyPaths: input.extraReadOnlyPaths,
			providerSocket: input.providerSocket,
		});
		return { bin: spec.bin, args: spec.args, env: spec.env, backend: "bwrap" };
	}

	if (platform === "darwin") {
		return prepareDarwinSeatbeltLaunch(input, platform, allowNetwork);
	}

	throw new SandboxUnavailableError(
		`Strict OS sandbox is unavailable on platform "${platform}" (supported: linux/bwrap, darwin/seatbelt)`,
	);
}

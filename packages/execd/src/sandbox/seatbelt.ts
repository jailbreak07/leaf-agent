// Pure deterministic macOS Seatbelt (.sb / SBPL version 1) profile generator and
// `/usr/bin/sandbox-exec` command builder for `@leaf/execd`.
// Enforces default-deny posture, worktree+temp-only writes, explicit proxy socket literal writes,
// network policy gating, Scheme string injection rejection, and last-match-wins hard denies
// on all macOS protected paths and `@leaf/platform` canonical sensitive read/write patterns.

import { PrivateFileError, writeAtomicPrivateFileSync } from "../../../platform/src/index.ts";
import { resolveSeatbeltPaths } from "./seatbelt/paths.ts";
import type { GenerateSeatbeltProfileInput } from "./seatbelt/policy.ts";
import {
	assertSafeAbsolutePosixPath,
	DEFAULT_MAC_DENY_READ_PATHS,
	escapeSeatbeltString,
	extractOarTempFilePaths,
	formatDenyFilterLines,
	hasTraversalSegment,
	injectReadOnlyPathsIntoSeatbeltProfile,
	injectRoPathsIntoExistingSeatbelt,
	MACOS_PROTECTED_USER_PATHS,
	resolveSeatbeltOutboundTcpTargets,
	SCHEME_FORBIDDEN_PATH_RE,
	SEATBELT_ALLOWED_MACH_SERVICES,
	SeatbeltProfileError,
	type SeatbeltProfileErrorCode,
} from "./seatbelt-rules.ts";

export {
	DEFAULT_MAC_DENY_READ_PATHS,
	escapeSeatbeltString,
	extractOarTempFilePaths,
	injectReadOnlyPathsIntoSeatbeltProfile,
	injectRoPathsIntoExistingSeatbelt,
	MACOS_PROTECTED_USER_PATHS,
	SEATBELT_ALLOWED_MACH_SERVICES,
	SeatbeltProfileError,
	type SeatbeltProfileErrorCode,
};

export {
	DEFAULT_SEATBELT_TEMP_DIR,
	type GenerateSeatbeltProfileInput,
	type SeatbeltPolicyConfig,
} from "./seatbelt/policy.ts";

export const SEATBELT_SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec" as const;
export const SEATBELT_PROFILE_FILE_MODE = 0o600;

export interface BuildSeatbeltExecArgsInput {
	readonly profilePath: string;
	readonly command: string;
	readonly args?: readonly string[];
	/**
	 * When `true`, enforces `platform === "darwin"` before returning exec args.
	 * Defaults to `false` so deterministic arg construction works on Linux in tests.
	 */
	readonly requireDarwin?: boolean;
	/** Optional platform override (defaults to `process.platform`). */
	readonly platform?: NodeJS.Platform;
}

export interface SeatbeltExecSpec {
	readonly bin: typeof SEATBELT_SANDBOX_EXEC_BIN;
	readonly args: readonly string[];
}

/**
 * Generates a deterministic macOS Seatbelt (SBPL `(version 1)`) sandbox profile.
 *
 * Security invariants:
 * - Starts with `(version 1)` and `(deny default)`.
 * - Validates `worktreePath` is inside `policy.allowedWorktreeRoots` (when configured) and never equals `homeDir`.
 * - Constrains `tempDir` under `/private/tmp/` or `/private/var/folders/` after Darwin alias normalization.
 * - Allows `file-write*` ONLY inside canonical `worktreePath`, designated `tempDir`, validated extra/rw dirs,
 *   explicit Unix proxy socket literals (`extraSocketPaths`), and `/dev/null`.
 * - Gates `network-outbound` by `policy.allowNetwork` and `policy.allowedHosts` (per-call `allowNetwork`
 *   may tighten to `false`, never escalate past `policy.allowNetwork = false`).
 * - Places hard `(deny file-read* ...)` and `(deny file-write* ...)` rules LAST (SBPL last-match-wins)
 *   for Keychains, Chrome, Safari, Messages, `.ssh`, `.aws`, `.gnupg`, `~/.leaf` (writes), and all `policy.denyReadPaths`.
 */
export function generateSeatbeltProfile(input: GenerateSeatbeltProfileInput): string {
	const {
		policy,
		readSubpaths,
		readLiterals,
		writeSubpaths,
		writeLiterals,
		sortedSocketLiterals,
		readDeny,
		writeDeny,
		writeDenySubpathExemptions,
		readDenySubpathExemptions,
	} = resolveSeatbeltPaths(input);

	const effectiveAllowNetwork = policy.allowNetwork && (input.allowNetwork ?? true);
	const hasUnrestrictedOutboundNetwork = effectiveAllowNetwork && policy.allowedHosts.length === 0;

	const lines: string[] = [
		"(version 1)",
		"(deny default)",
		";; Auto-generated deterministic macOS Seatbelt profile (@leaf/execd)",
		"",
		";; Process and runtime metadata baseline",
		"(allow process-exec)",
		"(allow process-fork)",
		"(allow signal (target self))",
		"(allow sysctl-read)",
		"(allow mach-lookup",
		...SEATBELT_ALLOWED_MACH_SERVICES.map((svc) => `  (global-name "${escapeSeatbeltString(svc)}")`),
		")",
		"(allow file-read-metadata)",
		"",
		";; Least-privilege file-read* allowances (system roots, worktree, tempDir, extraReadPaths)",
		"(allow file-read*",
		...readSubpaths.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
		...readLiterals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
		")",
		"",
		";; Strict worktree-only + designated tempDir file-write* confinement",
		'(deny file-write* (subpath "/"))',
		"(allow file-write*",
		...writeSubpaths.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
		...writeLiterals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
		")",
		"",
		";; Network egress policy",
		"(deny network*)",
		"(deny network-outbound)",
	];

	if (effectiveAllowNetwork) {
		if (policy.allowedHosts.length === 0) {
			lines.push("(allow network-outbound)");
		} else {
			const outbound = resolveSeatbeltOutboundTcpTargets(policy.allowedHosts, input.egressProxyPort);
			if (outbound.allowed) {
				lines.push("(allow network-outbound");
				for (const target of outbound.targets) {
					lines.push(`  (remote tcp "${escapeSeatbeltString(target)}")`);
				}
				lines.push(")");
			} else {
				lines.push(";; Outbound network denied (fail-closed): non-loopback allowedHosts require egressProxyPort");
			}
		}
	}

	if (!hasUnrestrictedOutboundNetwork && sortedSocketLiterals.length > 0) {
		lines.push("(allow network-outbound");
		for (const sock of sortedSocketLiterals) {
			lines.push(`  (literal "${escapeSeatbeltString(sock)}")`);
		}
		lines.push(")");
	}

	const readDenyFilters = formatDenyFilterLines(readDeny, {
		subpathExemptions: readDenySubpathExemptions,
	});
	const writeDenyFilters = formatDenyFilterLines(writeDeny, {
		subpathExemptions: writeDenySubpathExemptions,
	});

	lines.push(
		"",
		";; Hard-deny protected macOS user data and canonical sensitive paths (last-match-wins)",
		"(deny file-read*",
		...readDenyFilters,
		")",
		"(deny file-write*",
		...writeDenyFilters,
		")",
		"",
	);

	return lines.join("\n");
}

/** Guard enforcing that actual `/usr/bin/sandbox-exec` execution only runs on macOS (`darwin`). */
export function assertSeatbeltExecutionSupported(platform: NodeJS.Platform = process.platform): void {
	if (platform !== "darwin") {
		throw new SeatbeltProfileError(
			"UNSUPPORTED_PLATFORM",
			`macOS Seatbelt (/usr/bin/sandbox-exec) execution requires darwin (current platform: ${platform})`,
		);
	}
}

/**
 * Deterministically builds `/usr/bin/sandbox-exec` argv (`['-f', profilePath, '--', command, ...args]`).
 * Rejects path traversal, NUL bytes, and Scheme/control characters in `profilePath` and `command`.
 */
export function buildSeatbeltExecArgs(input: BuildSeatbeltExecArgsInput): SeatbeltExecSpec {
	if (input.requireDarwin === true) {
		assertSeatbeltExecutionSupported(input.platform);
	}

	const safeProfilePath = assertSafeAbsolutePosixPath(input.profilePath, "profilePath");

	if (typeof input.command !== "string" || input.command.trim().length === 0) {
		throw new SeatbeltProfileError("INVALID_COMMAND", "Seatbelt command must be a non-empty string");
	}
	if (SCHEME_FORBIDDEN_PATH_RE.test(input.command) || hasTraversalSegment(input.command)) {
		throw new SeatbeltProfileError(
			"INVALID_COMMAND",
			`Seatbelt command contains forbidden control/Scheme characters or '..' traversal: ${JSON.stringify(input.command)}`,
		);
	}

	const args: string[] = [];
	for (const arg of input.args ?? []) {
		if (typeof arg !== "string" || arg.includes("\0")) {
			throw new SeatbeltProfileError("INVALID_COMMAND", "Seatbelt command args must be strings without NUL bytes");
		}
		args.push(arg);
	}

	return {
		bin: SEATBELT_SANDBOX_EXEC_BIN,
		args: ["-f", safeProfilePath, "--", input.command, ...args],
	};
}

/** Atomically writes a generated `.sb` profile file with `0600` permissions (refusing symlinks and traversal). */
export function writeSeatbeltProfileFile(profilePath: string, profileContent: string): string {
	const safeProfilePath = assertSafeAbsolutePosixPath(profilePath, "profilePath");
	if (typeof profileContent !== "string" || !profileContent.includes("(version 1)")) {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt profile content must include (version 1)");
	}
	try {
		writeAtomicPrivateFileSync(safeProfilePath, profileContent, {
			mode: SEATBELT_PROFILE_FILE_MODE,
			dirMode: 0o700,
			ensureDir: true,
			fsyncParentDir: true,
		});
	} catch (err: unknown) {
		if (err instanceof PrivateFileError && (err.code === "SYMLINK" || err.code === "NON_REGULAR")) {
			throw new SeatbeltProfileError("INVALID_PATH", `Refusing to overwrite symlinked Seatbelt profile: ${safeProfilePath}`);
		}
		const msg = err instanceof Error ? err.message : String(err);
		throw new SeatbeltProfileError("IO_ERROR", `Failed to write Seatbelt profile atomically: ${msg}`);
	}

	return safeProfilePath;
}

import fs from "node:fs";
import path from "node:path";
import {
	collapseTruncatedDirs,
	collectResolvedMasks,
	getEmptyReadOnlyMaskFile,
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	isPosixSubpath,
	safeLstat,
	safeRealpath,
	safeStat,
	scanWorktreeEntries,
	SYSTEM_PROTECTED_ROOTS,
	type WorktreeScanItem,
} from "../bwrap-masks.ts";
import { SandboxUnavailableError } from "../bwrap-probe.ts";
import { DEFAULT_DENY_READ } from "../env-sanitize.ts";
import type { ExtraBinds } from "./extra-binds.ts";
import type { BuildBwrapArgsInput, WorktreeMounts } from "./worktree.ts";

/** Apply restrictive mounts in order and return the synthetic parent to lock, if any. */
export function applyBwrapMasks(input: BuildBwrapArgsInput, mounts: WorktreeMounts, binds: ExtraBinds): string | null {
	const { args, realWorktreeRoot, hostHomeDir, tools, writableRoots, pushRoBind, gitPlan } = mounts;
	const {
		hostEnv, protectAncestorsOf, boundPolicyRwBinds, boundProjects,
		denyWriteEntries, envDenyReadEntries, extraDenyReadMasks, isExplicitlyDeniedRead,
	} = binds;
	const gitProtectedRo = gitPlan.protectedRo;
	const gitProtectedMaskDirs = gitPlan.protectedMaskDirs;
	const gitProtectedMaskFiles = gitPlan.protectedMaskFiles;

	const envMaxScanRaw = hostEnv.LEAF_BWRAP_MAX_SCAN_ENTRIES?.trim();
	const envMaxScan = envMaxScanRaw && /^\d+$/.test(envMaxScanRaw) ? Number.parseInt(envMaxScanRaw, 10) : undefined;
	const scanOptions = {
		...(input.maxScanEntries !== undefined
			? { maxEntries: input.maxScanEntries }
			: envMaxScan !== undefined
				? { maxEntries: envMaxScan }
				: {}),
		...(input.maxScanDepth !== undefined ? { maxDepth: input.maxScanDepth } : {}),
	};
	const scanResult = scanWorktreeEntries(realWorktreeRoot, scanOptions);
	const worktreeItems: WorktreeScanItem[] = [...scanResult.items];

	// Fail-closed on truncated worktree scans so secrets beyond entry/depth limits can never leak unmasked:
	// - If worktreeRoot itself or any ancestor of cwd/protected roots was truncated, refuse launch.
	// - Otherwise collapse excessive deep truncated subdirs and mask every unscanned subtree with
	//   `--perms 0000 --tmpfs`, emitting a structured diagnostic warning instead of masking silently.
	const emitScanTruncatedWarn =
		input.onScanTruncated ?? ((msg: string) => { process.stderr.write(`${msg}\n`); });
	const enforceScanTruncation = (scan: ReturnType<typeof scanWorktreeEntries>, rootLabel: string): void => {
		if (!scan.truncated) return;
		if (scan.truncatedRoot) {
			throw new SandboxUnavailableError(
				`Strict Linux sandbox fail-closed: scan exceeded limit (${scan.totalEntries} entries) at root ${rootLabel}; cannot guarantee denyRead/denyWrite masking`,
			);
		}
		const truncRealDirs: string[] = [];
		for (const truncDir of scan.truncatedDirs) {
			const realTrunc = safeRealpath(truncDir) ?? path.resolve(truncDir);
			if (protectAncestorsOf.some((keep) => isPosixSubpath(realTrunc, keep))) {
				throw new SandboxUnavailableError(
					`Strict Linux sandbox fail-closed: scan truncated on required directory ${realTrunc}; cannot guarantee denyRead/denyWrite masking`,
				);
			}
			truncRealDirs.push(realTrunc);
		}
		const collapsed = collapseTruncatedDirs(truncRealDirs, rootLabel, protectAncestorsOf);
		for (const dir of collapsed) {
			extraDenyReadMasks.push(dir);
		}
		if (collapsed.length > 0) {
			emitScanTruncatedWarn(
				JSON.stringify({
					event: "execd.bwrap_scan_truncated",
					ts: Date.now(),
					root: rootLabel,
					totalEntries: scan.totalEntries,
					rawTruncatedDirs: truncRealDirs.length,
					maskedDirs: collapsed.length,
					sampleMaskedDirs: collapsed.slice(0, 8),
				}),
			);
		}
	};
	enforceScanTruncation(scanResult, realWorktreeRoot);

	// Apply the same sensitive file masks to approved projects and extra writable roots.
	const maskRoots = [...boundPolicyRwBinds, ...boundProjects];
	for (const root of maskRoots) {
		if (isPosixSubpath(realWorktreeRoot, root)) continue;
		const scan = scanWorktreeEntries(root, scanOptions);
		enforceScanTruncation(scan, root);
		for (const item of scan.items) {
			worktreeItems.push(item);
		}
	}

	// 5. denyWrite mounts (applied AFTER writable binds, BEFORE denyRead)
	const denyWriteTargets = collectResolvedMasks(
		denyWriteEntries,
		realWorktreeRoot,
		hostHomeDir,
		worktreeItems,
		protectAncestorsOf,
		boundPolicyRwBinds,
	);
	const appliedRoWrite = new Set<string>();
	for (const target of denyWriteTargets) {
		// Only need to re-mount RO when the target lies inside one of the writable mounts.
		if (writableRoots.some((root) => isPosixSubpath(root, target.realPath)) && !appliedRoWrite.has(target.realPath)) {
			appliedRoWrite.add(target.realPath);
			pushRoBind(target.realPath);
		}
	}
	for (const roPath of gitProtectedRo) {
		const st = safeStat(roPath);
		if (!st) continue;
		const realRo = safeRealpath(roPath);
		if (!realRo || SYSTEM_PROTECTED_ROOTS.has(realRo)) continue;
		if (st.isDirectory() && protectAncestorsOf.some((k) => isPosixSubpath(realRo, k) && realRo !== k)) continue;
		if (writableRoots.some((root) => isPosixSubpath(root, realRo)) && !appliedRoWrite.has(realRo)) {
			appliedRoWrite.add(realRo);
			pushRoBind(realRo);
		}
	}
	const canMountGitMaskTarget = (target: string): boolean => {
		if (safeLstat(target)) return true;
		const parentDir = path.dirname(target);
		if (!safeStat(parentDir)?.isDirectory()) return false;
		try {
			fs.accessSync(parentDir, fs.constants.W_OK | fs.constants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	for (const maskDir of gitProtectedMaskDirs) {
		if (writableRoots.some((root) => isPosixSubpath(root, maskDir)) && canMountGitMaskTarget(maskDir)) {
			args.push("--perms", "0000", "--tmpfs", maskDir);
		}
	}
	const writableGitMaskFiles = gitProtectedMaskFiles.filter(
		(maskFile) =>
			writableRoots.some((root) => isPosixSubpath(root, maskFile)) &&
			canMountGitMaskTarget(maskFile),
	);
	if (writableGitMaskFiles.length > 0) {
		const emptyRoFile = getEmptyReadOnlyMaskFile();
		for (const maskFile of writableGitMaskFiles) {
			args.push("--ro-bind", emptyRoFile, maskFile);
		}
	}

	// ~/.local can also contain CLI credentials. Replace it with a private tree
	// containing only runtime subdirectories, even under a broader read grant.
	// Do this BEFORE resolving denies so an explicit child mask always wins.
	const local = path.join(hostHomeDir, ".local");
	// A worktree under ~/.local/share already has private synthetic parents.
	// Mounting a new tmpfs over those parents would hide the worktree.
	const overlayLocal = tools.local.length > 0 &&
		!protectAncestorsOf.some((root) => isPosixSubpath(local, root));
	if (overlayLocal) args.push("--tmpfs", local);
	for (const dir of tools.local) pushRoBind(dir);

	// 6. denyRead masks (applied LAST: last-mount-wins guarantees unreadable & unwritable)
	const hostGitconfigAbs = path.join(hostHomeDir, ".gitconfig");
	const hostGitconfigReal = safeRealpath(hostGitconfigAbs);
	const denyReadEntries: string[] = [
		...DEFAULT_DENY_READ,
		...HOST_HOME_CLI_CREDENTIAL_PATHS.filter((entry) => !overlayLocal || entry !== "~/.local"),
		...extraDenyReadMasks,
		...envDenyReadEntries,
		...(input.policy.denyRead ?? []),
	];
	const denyReadTargets = collectResolvedMasks(
		denyReadEntries,
		realWorktreeRoot,
		hostHomeDir,
		worktreeItems,
		protectAncestorsOf,
		maskRoots,
	);
	for (const target of denyReadTargets) {
		if (target.isDirectory) {
			args.push("--perms", "0000", "--tmpfs", target.realPath);
		} else if (hostGitconfigReal && target.realPath === hostGitconfigReal && !isExplicitlyDeniedRead(hostGitconfigAbs)) {
			// Use a 0-byte 0o444 regular file instead of `/dev/null` so `git` inside unprivileged userns
			// reads EOF without EACCES while host `~/.gitconfig` contents remain completely hidden.
			args.push("--ro-bind", getEmptyReadOnlyMaskFile(), target.realPath);
		} else {
			args.push("--ro-bind", "/dev/null", target.realPath);
		}
	}

	return overlayLocal ? local : null;
}

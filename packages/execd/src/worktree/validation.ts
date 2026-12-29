// Worktree containment validation (`validateWorktreeAndWorkDir`) and active workDir
// reference-count tracking extracted from `daemon.ts`.

import fs from "node:fs";
import path from "node:path";
import type { ActiveDelegateEntry } from "../delegate/provider-registry.ts";
import { isSubpath } from "../tools/file-tools.ts";
import { assertWithinWorktreeRoot } from "./driver.ts";
import { assertWorkDirWithinWriteScope, hasWritableScope } from "./scope.ts";

export class RpcValidationError extends Error {
	readonly code: string;
	readonly data?: unknown;

	constructor(code: string, message: string, data?: unknown) {
		super(message);
		this.name = "RpcValidationError";
		this.code = code;
		this.data = data;
	}
}

export function validateWorktreeAndWorkDir(opts: {
	worktreeRoot: string;
	workDir: string;
	writeScope: readonly string[];
	tool: string;
	forbiddenWorktreeRoots: readonly string[];
}): { realWorktreeRoot: string; realWorkDir: string } {
	const { worktreeRoot, workDir, writeScope, tool, forbiddenWorktreeRoots } = opts;
	if (!worktreeRoot || worktreeRoot.includes("\0")) {
		throw new RpcValidationError("INVALID_PARAMS", "worktreeRoot must be a non-empty valid path");
	}
	if (!workDir || workDir.includes("\0")) {
		throw new RpcValidationError("INVALID_PARAMS", "workDir must be a non-empty valid path");
	}

	const resolvedRoot = path.resolve(worktreeRoot);
	for (const forbidden of forbiddenWorktreeRoots) {
		const absForbidden = path.resolve(forbidden);
		if (isSubpath(absForbidden, resolvedRoot, { caseInsensitive: true })) {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`Refusing read-only deployment path as worktreeRoot: "${worktreeRoot}"`,
			);
		}
	}

	let realWorktreeRoot: string;
	try {
		realWorktreeRoot = fs.realpathSync(resolvedRoot);
	} catch (err) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`worktreeRoot does not exist or is inaccessible: "${worktreeRoot}" (${err instanceof Error ? err.message : String(err)})`,
		);
	}

	const stat = fs.statSync(realWorktreeRoot);
	if (!stat.isDirectory()) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`worktreeRoot is not a directory: "${worktreeRoot}"`,
		);
	}

	for (const forbidden of forbiddenWorktreeRoots) {
		const absForbidden = path.resolve(forbidden);
		let realForbidden = absForbidden;
		try {
			realForbidden = fs.realpathSync(absForbidden);
		} catch {
			// Forbidden root may not exist on test machine; compare against absForbidden.
		}
		if (
			isSubpath(absForbidden, realWorktreeRoot, { caseInsensitive: true }) ||
			isSubpath(realForbidden, realWorktreeRoot, { caseInsensitive: true })
		) {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`Refusing read-only deployment path as worktreeRoot: "${worktreeRoot}" (resolved "${realWorktreeRoot}")`,
			);
		}
	}

	const isReadOnly = !hasWritableScope(writeScope);
	if (!isReadOnly) {
		try {
			fs.accessSync(realWorktreeRoot, fs.constants.W_OK);
		} catch {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`worktreeRoot is read-only and not writable: "${worktreeRoot}"`,
			);
		}
	} else if (tool === "write" || tool === "edit") {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Tool "${tool}" is forbidden when writeScope is empty (read-only)`,
		);
	}

	let realWorkDir: string;
	try {
		if (tool === "read" || isReadOnly) {
			realWorkDir = assertWithinWorktreeRoot(realWorktreeRoot, workDir);
		} else {
			realWorkDir = assertWorkDirWithinWriteScope(realWorktreeRoot, workDir, writeScope);
		}
	} catch (err) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			err instanceof Error ? err.message : String(err),
		);
	}

	return { realWorktreeRoot, realWorkDir };
}

export class WorkDirRefTracker {
	private readonly counts = new Map<string, number>();

	track(dirs: readonly string[], delta: 1 | -1): void {
		for (const dir of dirs) {
			const next = (this.counts.get(dir) ?? 0) + delta;
			if (next > 0) this.counts.set(dir, next);
			else this.counts.delete(dir);
		}
	}

	retain(dirs: readonly string[]): () => void {
		this.track(dirs, 1);
		let released = false;
		return () => {
			if (!released) {
				released = true;
				this.track(dirs, -1);
			}
		};
	}

	listActive(activeDelegates: ReadonlyMap<string, ActiveDelegateEntry>): string[] {
		const dirs = new Set<string>(this.counts.keys());
		for (const d of activeDelegates.values()) {
			if (d.worktreeRoot) dirs.add(d.worktreeRoot);
			if (d.workDir) dirs.add(d.workDir);
		}
		return [...dirs];
	}
}

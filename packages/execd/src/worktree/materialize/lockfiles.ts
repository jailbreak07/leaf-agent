import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	ALL_ECOSYSTEMS,
	ECOSYSTEM_SPECS,
	isGitIgnoredInSource,
	statEntry,
	type DependencyEcosystem,
	type LockfileMatchResult,
} from "./shared.ts";

async function hashRegularFile(filePath: string): Promise<string | null> {
	try {
		const st = await fsp.lstat(filePath);
		if (!st.isFile() || st.isSymbolicLink()) return null;
		const data = await fsp.readFile(filePath);
		return crypto.createHash("sha256").update(data).digest("hex");
	} catch {
		return null;
	}
}

export async function areEcosystemLockfilesMatched(
	sourceDir: string,
	worktreeDir: string,
	ecosystem: DependencyEcosystem,
	gitRoot?: string,
): Promise<LockfileMatchResult> {
	const spec = ECOSYSTEM_SPECS[ecosystem];
	const checkedFiles: string[] = [];
	let foundAnyLockfile = false;

	for (const name of spec.lockfiles) {
		const srcFile = path.join(sourceDir, name);
		const [srcHash, dstHash] = await Promise.all([
			hashRegularFile(srcFile),
			hashRegularFile(path.join(worktreeDir, name)),
		]);
		if (srcHash !== null || dstHash !== null) {
			if (srcHash !== null && dstHash === null && (await isGitIgnoredInSource(gitRoot, srcFile))) {
				continue;
			}
			foundAnyLockfile = true;
			checkedFiles.push(name);
			if (srcHash !== dstHash) {
				return { matched: false, checkedFiles, mismatchedFile: name };
			}
		}
	}

	if (!foundAnyLockfile) {
		for (const manifest of spec.manifests) {
			const srcManifest = await hashRegularFile(path.join(sourceDir, manifest));
			const dstManifest = await hashRegularFile(path.join(worktreeDir, manifest));
			if (srcManifest !== null || dstManifest !== null) {
				checkedFiles.push(manifest);
				if (srcManifest !== dstManifest) {
					return { matched: false, checkedFiles, mismatchedFile: manifest };
				}
			}
		}
	}

	return { matched: true, checkedFiles };
}

/**
 * Verifies lockfiles (or fallback project manifests when no lockfile is present for an ecosystem)
 * match byte-for-byte between `sourceDir` and `worktreeDir` across JS, Python, and Rust.
 */
export async function areLockfilesMatched(
	sourceDir: string,
	worktreeDir: string,
): Promise<LockfileMatchResult> {
	const gitRoot = (await statEntry(path.join(sourceDir, ".git"))) ? sourceDir : undefined;
	const checkedFiles: string[] = [];
	for (const ecosystem of ALL_ECOSYSTEMS) {
		const res = await areEcosystemLockfilesMatched(sourceDir, worktreeDir, ecosystem, gitRoot);
		checkedFiles.push(...res.checkedFiles);
		if (!res.matched) {
			return { matched: false, checkedFiles, mismatchedFile: res.mismatchedFile };
		}
	}
	return { matched: true, checkedFiles };
}

function hasEcosystemFilesSync(dir: string, ecosystem: DependencyEcosystem): boolean {
	const spec = ECOSYSTEM_SPECS[ecosystem];
	for (const file of spec.lockfiles) {
		if (fs.existsSync(path.join(dir, file))) return true;
	}
	for (const file of spec.manifests) {
		if (fs.existsSync(path.join(dir, file))) return true;
	}
	return false;
}

export function hasAnyEcosystemFiles(srcDir: string, dstDir: string, ecosystem: DependencyEcosystem): boolean {
	return hasEcosystemFilesSync(srcDir, ecosystem) || hasEcosystemFilesSync(dstDir, ecosystem);
}

function detectPyprojectToolHint(pyprojectPath: string, workspaceRoot?: string): string | undefined {
	try {
		const st = fs.lstatSync(pyprojectPath);
		if (!st.isFile() || st.isSymbolicLink() || st.size > 256 * 1024) return undefined;
		const raw = fs.readFileSync(pyprojectPath, "utf8");
		if (/^\s*\[tool\.uv(?:\]|\.)/m.test(raw)) return "uv sync --offline";
		if (/^\s*\[tool\.poetry(?:\]|\.)/m.test(raw)) return "poetry install --no-interaction";
	} catch {
		return undefined;
	}
	if (workspaceRoot && workspaceRoot !== path.dirname(pyprojectPath)) {
		if (fs.existsSync(path.join(workspaceRoot, "uv.lock"))) return "uv sync --offline --frozen";
		if (fs.existsSync(path.join(workspaceRoot, "poetry.lock"))) return "poetry install --no-interaction";
	}
	return "pip install --no-index --no-build-isolation -e .";
}

function detectEcosystemLockfileHint(dir: string, ecosystem: DependencyEcosystem): string | undefined {
	if (ecosystem === "js") {
		if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm install --offline --frozen-lockfile";
		if (fs.existsSync(path.join(dir, "yarn.lock"))) return "yarn install --offline --frozen-lockfile";
		if (fs.existsSync(path.join(dir, "bun.lock")) || fs.existsSync(path.join(dir, "bun.lockb"))) {
			return "bun install --frozen-lockfile";
		}
		if (
			fs.existsSync(path.join(dir, "package-lock.json")) ||
			fs.existsSync(path.join(dir, "npm-shrinkwrap.json"))
		) {
			return "npm ci --prefer-offline --no-audit --no-fund";
		}
		return undefined;
	}
	if (ecosystem === "python") {
		if (fs.existsSync(path.join(dir, "uv.lock"))) return "uv sync --offline --frozen";
		if (fs.existsSync(path.join(dir, "poetry.lock"))) return "poetry install --no-interaction";
		if (fs.existsSync(path.join(dir, "Pipfile.lock"))) return "pipenv install --deploy";
		if (fs.existsSync(path.join(dir, "requirements.txt"))) return "pip install --no-index -r requirements.txt";
		return undefined;
	}
	return fs.existsSync(path.join(dir, "Cargo.lock")) ? "cargo build --offline" : undefined;
}

function detectEcosystemManifestHint(
	dir: string,
	ecosystem: DependencyEcosystem,
	workspaceRoot?: string,
): string | undefined {
	if (ecosystem === "js") {
		return fs.existsSync(path.join(dir, "package.json"))
			? "npm install --prefer-offline --no-audit --no-fund"
			: undefined;
	}
	if (ecosystem === "python") {
		if (fs.existsSync(path.join(dir, "Pipfile"))) return "pipenv install --deploy";
		const pyprojectPath = path.join(dir, "pyproject.toml");
		if (fs.existsSync(pyprojectPath)) {
			return detectPyprojectToolHint(pyprojectPath, workspaceRoot) ?? "pip install --no-index --no-build-isolation -e .";
		}
		return undefined;
	}
	return fs.existsSync(path.join(dir, "Cargo.toml")) ? "cargo build --offline" : undefined;
}

export function detectEcosystemOfflineInstallHint(
	dir: string,
	ecosystem: DependencyEcosystem,
	workspaceRoot?: string,
): string | undefined {
	return (
		detectEcosystemLockfileHint(dir, ecosystem) ??
		detectEcosystemManifestHint(dir, ecosystem, workspaceRoot)
	);
}

export function detectOfflineInstallHint(worktreeDir: string): string | undefined {
	for (const eco of ALL_ECOSYSTEMS) {
		const hint = detectEcosystemLockfileHint(worktreeDir, eco);
		if (hint) return hint;
	}
	for (const eco of ALL_ECOSYSTEMS) {
		const hint = detectEcosystemManifestHint(worktreeDir, eco);
		if (hint) return hint;
	}
	return undefined;
}

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { buildBwrapArgs, SandboxUnavailableError } from "../src/sandbox/bwrap.ts";
import { LEAF_MOUNT_PIN_DIRNAME, planGitWorktreeBinds } from "../src/sandbox/bwrap-git-worktree.ts";
import {
	collapseTruncatedDirs,
	getCompiledGlobCacheSizeForTest,
	getEmptyReadOnlyMaskFile,
	isPosixSubpath,
	scanWorktreeEntries,
	SKIP_SCAN_DIRS,
	SYSTEM_PROTECTED_ROOTS,
} from "../src/sandbox/bwrap-masks.ts";
import { createSandboxDriver } from "../src/sandbox/driver.ts";
import {
	extractMaskedTmpfsDirs,
	extractMountTargets,
	tryResolveLiveBwrap,
} from "./helpers/bwrap.ts";
import { initGitRepoSync } from "./helpers/git.ts";
import { resolveRoRootTmpBase } from "./helpers/ro-root-tmpdir.ts";
import { makeTempDir, makeTempDirAsync, rmTempDir } from "./helpers/tmp.ts";

function extractDevNullTargets(args: readonly string[]): Set<string> {
	return new Set(
		extractMountTargets(args, "--ro-bind")
			.filter(([src]) => src === "/dev/null")
			.map(([, dst]) => dst),
	);
}

function extractRoSelfTargets(args: readonly string[]): Set<string> {
	return new Set(
		extractMountTargets(args, "--ro-bind")
			.filter(([src, dst]) => src === dst)
			.map(([, dst]) => dst),
	);
}

function collectBindDsts(args: readonly string[], flag: "--bind" | "--ro-bind"): string[] {
	return extractMountTargets(args, flag).map(([, dst]) => dst);
}

function buildTrueBwrap(
	wt: string,
	hostHomeDir: string,
	overrides: Partial<Parameters<typeof buildBwrapArgs>[0]> = {},
) {
	return buildBwrapArgs({
		bwrapBin: "/usr/bin/bwrap",
		command: "/bin/true",
		args: [],
		cwd: wt,
		policy: { worktreeRoot: wt, writeScope: ["."] },
		env: { PATH: "/usr/bin:/bin" },
		hostHomeDir,
		...overrides,
	});
}

function planWritableGitBinds(realWorktreeRoot: string, hostHomeDir: string) {
	return planGitWorktreeBinds({
		realWorktreeRoot,
		hostHomeDir,
		isWritable: true,
		allowGitConfig: false,
		systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
	});
}

function populateFiles(dir: string, count: number, prefix = "f"): void {
	fs.mkdirSync(dir, { recursive: true });
	for (let i = 0; i < count; i += 1) {
		fs.writeFileSync(path.join(dir, `${prefix}-${i}.txt`), "x");
	}
}

describe("bwrap sandbox: sensitive file masking, regex cache, and fail-closed scan", () => {
	it("exempts .env*.example/.sample/.template regular files while strictly masking real .env* secrets and symlinks", () => {
		const tmp = makeTempDir("bwrap-env-");
		try {
			const wt = path.join(tmp, "wt");
			fs.mkdirSync(path.join(wt, "deploy", "systemd"), { recursive: true });

			const allowedTemplates = [
				path.join(wt, ".env.example"),
				path.join(wt, ".env.local.example"),
				path.join(wt, ".env.sample"),
				path.join(wt, ".env.template"),
				path.join(wt, "deploy", "systemd", "leaf.env.example"),
				path.join(wt, "deploy", "systemd", "leaf-dev-execd.env.example"),
			];
			for (const f of allowedTemplates) fs.writeFileSync(f, "KEY=placeholder\n");

			const secretEnvFiles = [
				path.join(wt, ".env"),
				path.join(wt, ".env.local"),
				path.join(wt, ".env.production"),
				path.join(wt, "deploy", "systemd", "leaf.env"),
				path.join(wt, "deploy", "systemd", "leaf.env.prod"),
			];
			for (const f of secretEnvFiles) fs.writeFileSync(f, "SECRET=real-secret\n");

			// Symlink masquerading as .env.example pointing to real .env MUST STILL be masked
			fs.symlinkSync(path.join(wt, ".env"), path.join(wt, "evil.env.example"));

			const spec = buildTrueBwrap(wt, path.join(tmp, "home"));
			const devNullTargets = extractDevNullTargets(spec.args);
			const roSelfTargets = extractRoSelfTargets(spec.args);

			for (const f of allowedTemplates) {
				const real = fs.realpathSync(f);
				assert.equal(devNullTargets.has(real), false, `template ${path.basename(f)} must NOT be masked with /dev/null`);
				assert.equal(roSelfTargets.has(real), false, `template ${path.basename(f)} must NOT be RO-locked by denyWrite`);
			}
			for (const f of secretEnvFiles) {
				assert.equal(devNullTargets.has(fs.realpathSync(f)), true, `secret env ${path.basename(f)} MUST be masked with /dev/null`);
			}
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, ".env"))), true);
		} finally {
			rmTempDir(tmp);
		}
	});

	it("masks host LEAF_ENV_FILE, im-state.db*, and ungranted/denied state.db* & traces/ while supporting granted ctx RO db", () => {
		const tmp = makeTempDir("bwrap-sensitive-");
		try {
			const wt = path.join(tmp, "wt");
			const dataDir = path.join(tmp, "data");
			const etcDir = path.join(tmp, "etc-leaf");
			const hostHome = path.join(tmp, "home");
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(path.join(dataDir, "traces"), { recursive: true });
			fs.mkdirSync(etcDir, { recursive: true });

			const envFile = path.join(etcDir, "leaf.env");
			const stateDb = path.join(dataDir, "state.db");
			const stateWal = `${stateDb}-wal`;
			const stateShm = `${stateDb}-shm`;
			const imDb = path.join(dataDir, "im-state.db");
			const imWal = `${imDb}-wal`;
			const tracesDir = path.join(dataDir, "traces");
			for (const f of [envFile, stateDb, stateWal, stateShm, imDb, imWal]) fs.writeFileSync(f, "x");

			// 1. Ungranted sandbox: NONE of state.db*, traces/, im-state.db*, LEAF_ENV_FILE exposed
			const specUngranted = buildTrueBwrap(wt, hostHome, {
				hostEnv: {
					LEAF_ENV_FILE: envFile,
					LEAF_DATA_DIR: dataDir,
					LEAF_STATE_DB: stateDb,
					LEAF_TRACES_DIR: tracesDir,
				},
			});
			const devNullUngranted = extractDevNullTargets(specUngranted.args);
			const tmpfsUngranted = new Set(extractMaskedTmpfsDirs(specUngranted.args));

			for (const p of [stateDb, stateWal, stateShm, imDb, imWal]) {
				assert.equal(devNullUngranted.has(fs.realpathSync(p)), true, `ungranted ${path.basename(p)} MUST be masked`);
			}
			assert.equal(
				tmpfsUngranted.has(fs.realpathSync(etcDir)) || devNullUngranted.has(fs.realpathSync(envFile)),
				true,
				"LEAF_ENV_FILE (or its enclosing non-system config dir) MUST be masked",
			);
			assert.equal(tmpfsUngranted.has(fs.realpathSync(tracesDir)), true, "ungranted traces/ MUST be masked");

			// 2. Explicitly denied via glob in policy.denyRead even when present in input.env
			const specDeniedGlob = buildTrueBwrap(wt, hostHome, {
				policy: { worktreeRoot: wt, writeScope: ["."], denyRead: ["**/state.db*", tracesDir] },
				env: { PATH: "/usr/bin:/bin", LEAF_STATE_DB: stateDb, LEAF_TRACES_DIR: tracesDir },
				hostEnv: { LEAF_ENV_FILE: envFile, LEAF_DATA_DIR: dataDir },
			});
			assert.equal(specDeniedGlob.env.LEAF_STATE_DB, undefined, "denied LEAF_STATE_DB must be stripped from child env");
			assert.equal(specDeniedGlob.env.LEAF_TRACES_DIR, undefined, "denied LEAF_TRACES_DIR must be stripped from child env");
			const devNullDenied = extractDevNullTargets(specDeniedGlob.args);
			assert.equal(devNullDenied.has(fs.realpathSync(stateDb)), true);
			assert.equal(devNullDenied.has(fs.realpathSync(stateWal)), true);
			assert.equal(devNullDenied.has(fs.realpathSync(stateShm)), true);

			// 3. Explicitly granted LEAF_STATE_DB for ctx CLI: state.db RO-bound, but LEAF_ENV_FILE & im-state.db* still masked
			const specGranted = buildTrueBwrap(wt, hostHome, {
				env: { PATH: "/usr/bin:/bin", LEAF_STATE_DB: stateDb },
				hostEnv: { LEAF_ENV_FILE: envFile, LEAF_DATA_DIR: dataDir },
			});
			const devNullGranted = extractDevNullTargets(specGranted.args);
			const roGranted = extractRoSelfTargets(specGranted.args);
			const tmpfsGranted = new Set(extractMaskedTmpfsDirs(specGranted.args));
			assert.equal(roGranted.has(fs.realpathSync(stateDb)), true, "granted state.db must be RO-bound");
			assert.equal(devNullGranted.has(fs.realpathSync(stateDb)), false, "granted state.db must not be /dev/null masked");
			assert.equal(
				tmpfsGranted.has(fs.realpathSync(etcDir)) || devNullGranted.has(fs.realpathSync(envFile)),
				true,
				"LEAF_ENV_FILE (or its enclosing non-system config dir) must STILL be masked",
			);
			assert.equal(devNullGranted.has(fs.realpathSync(imDb)), true, "im-state.db must STILL be masked");
		} finally {
			rmTempDir(tmp);
		}
	});

	it("caches compiled glob regexes at module level and enforces fail-closed containment on worktree scan truncation", () => {
		const tmp = makeTempDir("bwrap-scan-");
		try {
			const wt = path.join(tmp, "wt");
			const hostHome = path.join(tmp, "home");
			fs.mkdirSync(path.join(wt, "a"), { recursive: true });
			fs.mkdirSync(path.join(wt, "b", "deep"), { recursive: true });
			fs.writeFileSync(path.join(wt, "a", "file1.txt"), "ok");
			fs.writeFileSync(path.join(wt, "b", "deep", ".env"), "SECRET=1");

			buildTrueBwrap(wt, hostHome);
			const sizeAfterFirst = getCompiledGlobCacheSizeForTest();
			assert.ok(sizeAfterFirst > 0, "compiled glob cache must be populated");
			buildTrueBwrap(wt, hostHome);
			assert.equal(getCompiledGlobCacheSizeForTest(), sizeAfterFirst, "cache must not re-grow on identical repeated calls");

			// Depth truncation on a non-cwd subdir -> fail-closed masks the unscanned subdir with --perms 0000 --tmpfs
			const specDepthTrunc = buildTrueBwrap(wt, hostHome, { maxScanDepth: 0 });
			const maskedDirs = new Set(extractMaskedTmpfsDirs(specDepthTrunc.args));
			assert.equal(maskedDirs.has(fs.realpathSync(path.join(wt, "b"))), true, "unscanned subdir b MUST be masked fail-closed");

			// Entry cap truncation at worktreeRoot -> throws SandboxUnavailableError
			assert.throws(() => buildTrueBwrap(wt, hostHome, { maxScanEntries: 1 }), SandboxUnavailableError);

			// Depth truncation covering cwd itself -> throws SandboxUnavailableError
			assert.throws(
				() => buildTrueBwrap(wt, hostHome, { cwd: path.join(wt, "b", "deep"), maxScanDepth: 0 }),
				SandboxUnavailableError,
			);
		} finally {
			rmTempDir(tmp);
		}
	});
});

describe("bwrap sandbox: SKIP_SCAN_DIRS, fair-share BFS budget, and truncated-dir collapse", () => {
	it("SKIP_SCAN_DIRS covers common build/cache/venv dirs and NEVER includes sensitive credential dirs", () => {
		const expectedSkipped = [
			"node_modules", ".git", "target", ".venv", "venv", "__pycache__",
			".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".nuxt",
			"dist", "build", ".turbo", ".cache", "vendor", "Pods", "DerivedData", ".gradle",
		];
		for (const dir of expectedSkipped) {
			assert.equal(SKIP_SCAN_DIRS.has(dir), true, `expected ${dir} to be in SKIP_SCAN_DIRS`);
		}

		const mustNeverSkip = [
			".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config",
			"secrets", "secret", "vault", "browser-runs", ".env", ".env.local",
			".claude", ".codex", ".gemini", ".pi", ".local", "Keychains", "Cookies",
		];
		for (const sensitive of mustNeverSkip) {
			assert.equal(SKIP_SCAN_DIRS.has(sensitive), false, `sensitive dir ${sensitive} MUST NEVER be in SKIP_SCAN_DIRS`);
		}
	});

	it("skips huge target/.venv/.next/dist/build/vendor/__pycache__ without masking src/, while strictly masking real secrets", () => {
		const tmp = makeTempDir("bwrap-skip-");
		try {
			const wt = path.join(tmp, "wt");
			fs.mkdirSync(path.join(wt, "src"), { recursive: true });

			populateFiles(path.join(wt, "target", "debug", "deps"), 400, "rlib");
			populateFiles(path.join(wt, ".venv", "lib", "python3.12", "site-packages"), 400, "py");
			populateFiles(path.join(wt, "venv", "lib"), 150, "py");
			populateFiles(path.join(wt, "__pycache__"), 150, "pyc");
			populateFiles(path.join(wt, ".next", "cache", "webpack"), 150, "chunk");
			populateFiles(path.join(wt, "dist", "assets"), 150, "js");
			populateFiles(path.join(wt, "build", "outputs"), 100, "obj");
			populateFiles(path.join(wt, ".turbo", "cache"), 100, "turbo");
			populateFiles(path.join(wt, ".cache", "tools"), 100, "cache");
			populateFiles(path.join(wt, "vendor", "pkg"), 100, "go");

			fs.writeFileSync(path.join(wt, "src", "main.rs"), "fn main() {}\n");
			fs.writeFileSync(path.join(wt, "src", ".env"), "API_SECRET=real\n");
			fs.writeFileSync(path.join(wt, "src", "tls.key"), "PRIVATE KEY\n");
			fs.writeFileSync(path.join(wt, ".env"), "ROOT_SECRET=real\n");
			fs.writeFileSync(path.join(wt, ".env.example"), "ROOT_SECRET=placeholder\n");

			fs.mkdirSync(path.join(wt, ".ssh"), { recursive: true });
			fs.writeFileSync(path.join(wt, ".ssh", "id_rsa"), "SSH_PRIVATE_KEY\n");
			fs.mkdirSync(path.join(wt, ".aws"), { recursive: true });
			fs.writeFileSync(path.join(wt, ".aws", "credentials"), "[default]\n");
			fs.mkdirSync(path.join(wt, ".config", "app"), { recursive: true });
			fs.writeFileSync(path.join(wt, ".config", "app", "prod-secret.json"), '{"k":"v"}\n');

			const warnings: string[] = [];
			const spec = buildTrueBwrap(wt, path.join(tmp, "home"), {
				cwd: path.join(wt, "src"),
				maxScanEntries: 80,
				onScanTruncated: (msg) => warnings.push(msg),
			});

			assert.equal(warnings.length, 0, `expected zero truncation warnings, got: ${warnings.join("; ")}`);

			const maskedDirs = new Set(extractMaskedTmpfsDirs(spec.args));
			const devNullTargets = extractDevNullTargets(spec.args);

			assert.equal(maskedDirs.has(fs.realpathSync(path.join(wt, "src"))), false, "src/ must NOT be masked mode=000");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "src", ".env"))), true, "src/.env MUST be masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "src", "tls.key"))), true, "src/tls.key MUST be masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, ".env"))), true, "root .env MUST be masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, ".env.example"))), false, ".env.example must stay readable");
			assert.equal(
				devNullTargets.has(fs.realpathSync(path.join(wt, ".ssh", "id_rsa"))) ||
					maskedDirs.has(fs.realpathSync(path.join(wt, ".ssh"))),
				true,
				".ssh/id_rsa MUST be masked",
			);
			assert.equal(
				devNullTargets.has(fs.realpathSync(path.join(wt, ".aws", "credentials"))) ||
					maskedDirs.has(fs.realpathSync(path.join(wt, ".aws"))),
				true,
				".aws/credentials MUST be masked",
			);
			assert.equal(
				devNullTargets.has(fs.realpathSync(path.join(wt, ".config", "app", "prod-secret.json"))),
				true,
				".config/app/prod-secret.json MUST be masked",
			);
		} finally {
			rmTempDir(tmp);
		}
	});

	it("fair-share interleaved BFS prevents an unknown huge non-skipped dir from starving sibling src/ or packages/", () => {
		const tmp = makeTempDir("bwrap-fair-");
		try {
			const wt = path.join(tmp, "wt");
			populateFiles(path.join(wt, "aaa-unpacked"), 300, "flat");
			for (let d = 0; d < 20; d += 1) {
				populateFiles(path.join(wt, "aaa-unpacked", `chunk-${d}`), 20, "item");
			}
			populateFiles(path.join(wt, "src", "components"), 15, "comp");
			fs.writeFileSync(path.join(wt, "src", "components", ".env"), "SRC_SECRET=1\n");
			populateFiles(path.join(wt, "packages", "core"), 15, "core");
			fs.writeFileSync(path.join(wt, "packages", "core", "signing.pem"), "PEM_KEY\n");

			const warnings: string[] = [];
			const spec = buildTrueBwrap(wt, path.join(tmp, "home"), {
				cwd: path.join(wt, "src"),
				maxScanEntries: 250,
				onScanTruncated: (msg) => warnings.push(msg),
			});

			const maskedDirs = new Set(extractMaskedTmpfsDirs(spec.args));
			const devNullTargets = extractDevNullTargets(spec.args);

			assert.equal(maskedDirs.has(fs.realpathSync(path.join(wt, "src"))), false, "src/ must NOT be starved or masked");
			assert.equal(maskedDirs.has(fs.realpathSync(path.join(wt, "packages"))), false, "packages/ must NOT be starved or masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "src", "components", ".env"))), true, "src secret MUST be masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "packages", "core", "signing.pem"))), true, "packages secret MUST be masked");

			const realUnpacked = fs.realpathSync(path.join(wt, "aaa-unpacked"));
			const maskedInsideUnpacked = [...maskedDirs].filter(
				(d) => d === realUnpacked || d.startsWith(`${realUnpacked}${path.sep}`),
			);
			assert.ok(maskedInsideUnpacked.length >= 1, "overflowing aaa-unpacked subtree must still be fail-closed masked");

			assert.equal(warnings.length, 1);
			const parsed = JSON.parse(warnings[0]!) as Record<string, unknown>;
			assert.equal(parsed.event, "execd.bwrap_scan_truncated");
			assert.equal(parsed.root, fs.realpathSync(wt));
			assert.ok(Number(parsed.maskedDirs) >= 1);
			assert.ok(Array.isArray(parsed.sampleMaskedDirs) && parsed.sampleMaskedDirs.length >= 1);
		} finally {
			rmTempDir(tmp);
		}
	});

	it("per-cursor slice prevents a huge depth-2 flat directory inside packages/ from starving sibling packages/zzz-app/", () => {
		const tmp = makeTempDir("bwrap-d2-");
		try {
			const wt = path.join(tmp, "wt");
			populateFiles(path.join(wt, "packages", "aaa-huge-dump"), 500, "blob");
			populateFiles(path.join(wt, "packages", "zzz-app"), 12, "mod");
			fs.writeFileSync(path.join(wt, "packages", "zzz-app", ".env"), "APP_SECRET=1\n");

			const realWt = fs.realpathSync(wt);
			const scan = scanWorktreeEntries(realWt, { maxEntries: 200 });
			assert.equal(scan.truncated, true);
			assert.equal(scan.truncatedRoot, false);

			const truncSet = new Set(scan.truncatedDirs);
			assert.equal(truncSet.has(path.join(realWt, "packages", "aaa-huge-dump")), true);
			assert.equal(truncSet.has(path.join(realWt, "packages", "zzz-app")), false, "sibling packages/zzz-app must NOT be starved");
			assert.equal(
				scan.items.some((item) => item.relPosix === "packages/zzz-app/.env"),
				true,
				"packages/zzz-app/.env must be discovered",
			);
		} finally {
			rmTempDir(tmp);
		}
	});

	it("collapses excessive truncated subdirectories in rwBinds/unpacked without widening onto scanRoot or cwd ancestors", () => {
		const tmp = makeTempDir("bwrap-collapse-");
		try {
			const wt = path.join(tmp, "wt");
			const issueDir = path.join(tmp, "Master", "deliverables", "I3768");
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(path.join(issueDir, "notes"), { recursive: true });
			fs.writeFileSync(path.join(issueDir, "report.md"), "# Report\n");
			fs.writeFileSync(path.join(issueDir, "notes", ".env"), "DELIV_SECRET=1\n");

			for (let i = 0; i < 60; i += 1) {
				populateFiles(path.join(issueDir, "unpacked", "share", `dir-${i}`), 10, "asset");
			}

			const warnings: string[] = [];
			const spec = buildTrueBwrap(wt, path.join(tmp, "home"), {
				policy: { worktreeRoot: wt, writeScope: ["."], rwBinds: [issueDir] },
				maxScanEntries: 150,
				onScanTruncated: (msg) => warnings.push(msg),
			});

			const realIssueDir = fs.realpathSync(issueDir);
			const maskedUnderIssue = extractMaskedTmpfsDirs(spec.args).filter(
				(d) => d === realIssueDir || d.startsWith(`${realIssueDir}${path.sep}`),
			);
			assert.ok(maskedUnderIssue.length >= 1 && maskedUnderIssue.length <= 32, `expected collapsed mounts <= 32, got ${maskedUnderIssue.length}`);
			assert.equal(maskedUnderIssue.includes(realIssueDir), false, "must NEVER collapse onto rwBind root itself");
			assert.equal(maskedUnderIssue.includes(path.join(realIssueDir, "notes")), false, "sibling notes/ must NOT be masked");

			const devNullTargets = extractDevNullTargets(spec.args);
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(issueDir, "notes", ".env"))), true, "notes/.env MUST still be masked");
			assert.equal(warnings.length, 1);

			const scanRoot = "/fake/root";
			const protectedCwd = "/fake/root/unpacked/keep/work";
			const truncated = Array.from({ length: 50 }, (_, i) => `/fake/root/unpacked/other/d${i}`);
			const collapsed = collapseTruncatedDirs(truncated, scanRoot, [scanRoot, protectedCwd], 8);
			assert.deepEqual(collapsed, ["/fake/root/unpacked/other"]);
		} finally {
			rmTempDir(tmp);
		}
	});

	it("collapses 1,500 depth-5 truncated directories in < 50ms without stalling or touching scanRoot/protected ancestors", () => {
		const scanRoot = "/wt";
		const protectedCwd = "/wt/packages/execd/src";

		const dirsA: string[] = [];
		for (let g = 0; g < 10; g += 1) {
			for (let s = 0; s < 15; s += 1) {
				for (let l = 0; l < 10; l += 1) {
					dirsA.push(`/wt/g${g}/sub${s}/a/b/c${l}`);
				}
			}
		}
		assert.equal(dirsA.length, 1_500);

		const t0 = performance.now();
		const collapsedA = collapseTruncatedDirs(dirsA, scanRoot, [scanRoot, protectedCwd], 32);
		const elapsedA = performance.now() - t0;

		assert.ok(elapsedA < 50, `expected 1,500 depth-5 dirs to collapse in < 50ms, took ${elapsedA.toFixed(2)}ms`);
		assert.ok(collapsedA.length >= 1 && collapsedA.length <= 32, `expected <= 32 mounts, got ${collapsedA.length}`);
		assert.equal(collapsedA.includes(scanRoot), false, "must NEVER collapse onto scanRoot");
		for (const outDir of collapsedA) {
			assert.equal(isPosixSubpath(outDir, protectedCwd), false, `must NEVER cover protected cwd: ${outDir}`);
		}
		for (const inputDir of dirsA) {
			assert.equal(
				collapsedA.some((anc) => isPosixSubpath(anc, inputDir)),
				true,
				`input dir ${inputDir} was dropped (not fail-closed covered)`,
			);
		}

		const dirsB: string[] = [];
		for (let g = 0; g < 10; g += 1) {
			for (let i = 0; i < 150; i += 1) {
				dirsB.push(`/wt/archive-${g}/item-${i}/nested/deep/leaf`);
			}
		}
		assert.equal(dirsB.length, 1_500);

		const t1 = performance.now();
		const collapsedB = collapseTruncatedDirs(dirsB, scanRoot, [scanRoot, protectedCwd], 32);
		const elapsedB = performance.now() - t1;

		assert.ok(elapsedB < 50, `expected 1,500 disjoint-parent depth-5 dirs to collapse in < 50ms, took ${elapsedB.toFixed(2)}ms`);
		assert.equal(collapsedB.length, 10);
		assert.deepEqual(
			collapsedB,
			Array.from({ length: 10 }, (_, g) => `/wt/archive-${g}`).sort(
				(a, b) => a.length - b.length || a.localeCompare(b),
			),
		);
	});

	it("never widens with zero mount-count reduction and never widens onto top-level source roots", () => {
		const scanRoot = "/wt";
		const protect = [scanRoot];

		const disjointDepth1 = Array.from({ length: 32 }, (_, i) => `/wt/dump-${i}`);
		const deepPkgDir = "/wt/packages/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p";
		const resA = collapseTruncatedDirs([...disjointDepth1, deepPkgDir], scanRoot, protect, 32);

		assert.equal(resA.length, 33, "zero-benefit collapse must keep exact 33 entries instead of promoting deep dir");
		assert.equal(resA.includes(deepPkgDir), true, "deep dir must remain at its exact depth");
		assert.equal(resA.includes("/wt/packages"), false, "must NEVER widen onto /wt/packages");
		assert.equal(resA.includes("/wt/packages/a"), false, "must NEVER promote with zero reduction");

		const extraDisjoint = Array.from({ length: 35 }, (_, i) => `/wt/dump-${i}`);
		const resB = collapseTruncatedDirs(
			[
				...extraDisjoint,
				"/wt/packages/pkgA/deep/x",
				"/wt/packages/pkgB/deep/y",
				"/wt/src/modA/deep/x",
				"/wt/src/modB/deep/y",
				"/wt/apps/web/deep/x",
				"/wt/apps/desktop/deep/y",
			],
			scanRoot,
			protect,
			32,
		);
		assert.equal(resB.includes("/wt/packages"), false, "must NEVER widen onto /wt/packages");
		assert.equal(resB.includes("/wt/src"), false, "must NEVER widen onto /wt/src");
		assert.equal(resB.includes("/wt/apps"), false, "must NEVER widen onto /wt/apps");
		assert.equal(resB.includes("/wt/packages/pkgA/deep/x"), true);
		assert.equal(resB.includes("/wt/packages/pkgB/deep/y"), true);

		const resC = collapseTruncatedDirs(["/wt/packages", "/wt/packages/sub/a"], scanRoot, protect, 32);
		assert.deepEqual(resC, ["/wt/packages"]);

		const unpacked = Array.from({ length: 60 }, (_, i) => `/wt/unpacked/item-${i}/sub/leaf`);
		const resD = collapseTruncatedDirs(unpacked, scanRoot, protect, 32);
		assert.deepEqual(resD, ["/wt/unpacked"]);
	});

	it("shallow-probes ambiguous SKIP_SCAN_DIRS (build/dist/vendor/.cache) for direct secrets without exhausting scan budget", () => {
		const tmp = makeTempDir("bwrap-skip-probe-");
		try {
			const wt = path.join(tmp, "wt");
			fs.mkdirSync(path.join(wt, "deploy", "build"), { recursive: true });
			fs.mkdirSync(path.join(wt, "apps", "web", "dist", "assets"), { recursive: true });
			fs.mkdirSync(path.join(wt, "apps", "web", "dist", "secrets"), { recursive: true });
			fs.mkdirSync(path.join(wt, "vendor"), { recursive: true });
			fs.mkdirSync(path.join(wt, ".cache"), { recursive: true });

			for (let i = 0; i < 300; i += 1) {
				fs.writeFileSync(path.join(wt, "apps", "web", "dist", "assets", `chunk-${i}.js`), "x");
			}
			for (let i = 0; i < 80; i += 1) {
				fs.writeFileSync(path.join(wt, "apps", "web", "dist", `token-chunk-${i}.js`), "export default 1;\n");
			}

			fs.writeFileSync(path.join(wt, "deploy", "build", ".env"), "BUILD_SECRET=1\n");
			fs.writeFileSync(path.join(wt, "deploy", "build", ".env.example"), "BUILD_SECRET=placeholder\n");
			fs.writeFileSync(path.join(wt, "apps", "web", "dist", ".env.production"), "PROD_SECRET=1\n");
			fs.writeFileSync(path.join(wt, "apps", "web", "dist", "secrets", "api-token.json"), '{"t":"1"}\n');
			fs.writeFileSync(path.join(wt, "vendor", "service.pem"), "PRIVATE KEY\n");
			fs.writeFileSync(path.join(wt, ".cache", "credentials.json"), '{"c":"1"}\n');

			const warnings: string[] = [];
			const spec = buildTrueBwrap(wt, path.join(tmp, "home"), {
				maxScanEntries: 80,
				onScanTruncated: (msg) => warnings.push(msg),
			});

			assert.equal(warnings.length, 0, `expected zero truncation warnings, got: ${warnings.join("; ")}`);

			const maskedDirs = new Set(extractMaskedTmpfsDirs(spec.args));
			const devNullTargets = extractDevNullTargets(spec.args);

			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "deploy", "build", ".env"))), true, "deploy/build/.env MUST be masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "deploy", "build", ".env.example"))), false, "deploy/build/.env.example must remain readable");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "apps", "web", "dist", ".env.production"))), true, "apps/web/dist/.env.production MUST be masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, "vendor", "service.pem"))), true, "vendor/service.pem MUST be masked");
			assert.equal(devNullTargets.has(fs.realpathSync(path.join(wt, ".cache", "credentials.json"))), true, ".cache/credentials.json MUST be masked");
			assert.equal(
				maskedDirs.has(fs.realpathSync(path.join(wt, "apps", "web", "dist", "secrets"))) ||
					devNullTargets.has(fs.realpathSync(path.join(wt, "apps", "web", "dist", "secrets", "api-token.json"))),
				true,
				"apps/web/dist/secrets/api-token.json MUST be masked",
			);
			assert.equal(
				devNullTargets.has(fs.realpathSync(path.join(wt, "apps", "web", "dist", "token-chunk-0.js"))),
				false,
				"non-sensitive JS build chunk must NOT be masked",
			);
		} finally {
			rmTempDir(tmp);
		}
	});
});

describe("bwrap sandbox: .git boundary protection, zero host pollution, and exclusive per-worker ref isolation", () => {
	it("standalone .git locks down .git RO when hooks or worktreeConfig-enabled config.worktree is missing (zero host pollution)", async (t) => {
		const baseRoot = resolveRoRootTmpBase();
		if (!baseRoot) {
			t.skip("[CAPABILITY_SKIP] No writable non-/tmp host directory available");
			return;
		}
		const tmp = makeTempDir("bwrap-dotgit-", baseRoot);
		const fakeHostHome = path.join(tmp, "home");
		fs.mkdirSync(fakeHostHome, { recursive: true });

		try {
			const noHooksRepo = path.join(tmp, "standalone-no-hooks");
			fs.mkdirSync(noHooksRepo, { recursive: true });
			execFileSync("git", ["init", "-q", "--template=", "-b", "main", noHooksRepo]);
			const realNoHooks = fs.realpathSync(noHooksRepo);
			assert.equal(fs.existsSync(path.join(realNoHooks, ".git", "hooks")), false);

			const noHooksPlan = planWritableGitBinds(realNoHooks, fakeHostHome);
			assert.equal(
				noHooksPlan.protectedRo.includes(path.join(realNoHooks, ".git")),
				true,
				"writable standalone .git missing hooks/ must protect .git RO",
			);
			assert.deepEqual(noHooksPlan.protectedMaskDirs, []);
			assert.deepEqual(noHooksPlan.protectedMaskFiles, []);

			const wtCfgRepo = path.join(tmp, "standalone-wtcfg");
			fs.mkdirSync(wtCfgRepo, { recursive: true });
			execFileSync("git", ["init", "-q", "-b", "main", wtCfgRepo]);
			execFileSync("git", ["config", "extensions.worktreeConfig", "true"], { cwd: wtCfgRepo });
			const realWtCfg = fs.realpathSync(wtCfgRepo);
			assert.equal(fs.existsSync(path.join(realWtCfg, ".git", "config.worktree")), false);

			const wtCfgPlan = planWritableGitBinds(realWtCfg, fakeHostHome);
			assert.equal(
				wtCfgPlan.protectedRo.includes(path.join(realWtCfg, ".git")),
				true,
				"writable standalone .git with extensions.worktreeConfig=true and missing config.worktree must protect .git RO",
			);
			assert.deepEqual(wtCfgPlan.protectedMaskDirs, []);
			assert.deepEqual(wtCfgPlan.protectedMaskFiles, []);

			await t.test("real Linux bwrap verification", async (st) => {
				if (process.platform !== "linux") {
					st.skip("[PLATFORM_ONLY] Real Linux bwrap verification requires Linux");
					return;
				}
				if (!tryResolveLiveBwrap()) {
					st.skip("[CAPABILITY_SKIP] Linux bwrap unavailable in test environment");
					return;
				}
				const driver = createSandboxDriver({ mode: "strict", env: { PATH: process.env.PATH } });

				const noHooksRes = await driver.exec({
					command: [
						"set +e",
						"git status --short >/dev/null 2>&1 && echo GIT_STATUS=OK || echo GIT_STATUS=FAIL",
						"mkdir .git/hooks 2>/dev/null && echo MKDIR_HOOKS=LEAK || echo MKDIR_HOOKS=BLOCKED",
					].join("; "),
					cwd: realNoHooks,
					policy: { worktreeRoot: realNoHooks, writeScope: ["."] },
				});
				assert.equal(noHooksRes.exitCode, 0, `stderr=${noHooksRes.stderr}`);
				assert.match(noHooksRes.stdout, /GIT_STATUS=OK/);
				assert.match(noHooksRes.stdout, /MKDIR_HOOKS=BLOCKED/);
				assert.equal(fs.existsSync(path.join(realNoHooks, ".git", "hooks")), false, "host .git must NOT be polluted");

				const wtCfgRes = await driver.exec({
					command: [
						"set +e",
						"git status --short >/dev/null 2>&1 && echo GIT_STATUS=OK || echo GIT_STATUS=FAIL",
						"printf '[core]\\nhooksPath = /tmp/evil\\n' > .git/config.worktree 2>/dev/null && echo WTCFG=LEAK || echo WTCFG=BLOCKED",
					].join("; "),
					cwd: realWtCfg,
					policy: { worktreeRoot: realWtCfg, writeScope: ["."] },
				});
				assert.equal(wtCfgRes.exitCode, 0, `stderr=${wtCfgRes.stderr}`);
				assert.match(wtCfgRes.stdout, /GIT_STATUS=OK/);
				assert.match(wtCfgRes.stdout, /WTCFG=BLOCKED/);
				assert.equal(fs.existsSync(path.join(realWtCfg, ".git", "config.worktree")), false, "host .git must NOT be polluted");
			});
		} finally {
			rmTempDir(tmp);
		}
	});

	it("planGitWorktreeBinds ignores non-Git directories and never emits nonexistent mask targets on standalone repos", (t) => {
		const baseRoot = resolveRoRootTmpBase();
		if (!baseRoot) {
			t.skip("[CAPABILITY_SKIP] No writable non-/tmp host directory available");
			return;
		}
		const tmp = makeTempDir("bwrap-plan-", baseRoot);
		const fakeHostHome = path.join(tmp, "home");
		fs.mkdirSync(fakeHostHome, { recursive: true });

		try {
			const plainDir = path.join(tmp, "plain");
			fs.mkdirSync(plainDir, { recursive: true });
			const plainPlan = planWritableGitBinds(fs.realpathSync(plainDir), fakeHostHome);
			assert.deepEqual(plainPlan.protectedRo, []);
			assert.deepEqual(plainPlan.protectedMaskDirs, []);
			assert.deepEqual(plainPlan.protectedMaskFiles, []);

			const fakeGitWorkDir = path.join(tmp, "fake-git-workdir");
			fs.mkdirSync(path.join(fakeGitWorkDir, ".git"), { recursive: true });
			const realFakeGitWorkDir = fs.realpathSync(fakeGitWorkDir);
			const fakeGitPlan = planWritableGitBinds(realFakeGitWorkDir, fakeHostHome);
			assert.deepEqual(fakeGitPlan.protectedRo, [path.join(realFakeGitWorkDir, ".git")]);
			assert.deepEqual(fakeGitPlan.protectedMaskDirs, []);
			assert.deepEqual(fakeGitPlan.protectedMaskFiles, []);

			const standaloneRepo = path.join(tmp, "standalone-repo");
			fs.mkdirSync(standaloneRepo, { recursive: true });
			execFileSync("git", ["init", "-q", "-b", "main", standaloneRepo]);
			const realRepo = fs.realpathSync(standaloneRepo);
			assert.equal(fs.existsSync(path.join(realRepo, ".git", "config.worktree")), false);

			const standalonePlan = planWritableGitBinds(realRepo, fakeHostHome);
			assert.ok(standalonePlan.protectedRo.includes(path.join(realRepo, ".git", "hooks")));
			assert.ok(standalonePlan.protectedRo.includes(path.join(realRepo, ".git", "info")));
			assert.ok(standalonePlan.protectedRo.includes(path.join(realRepo, ".git", "config")));
			assert.equal(
				standalonePlan.protectedRo.includes(path.join(realRepo, ".git", "config.worktree")),
				false,
				"missing config.worktree must not appear in protectedRo",
			);
			assert.deepEqual(standalonePlan.protectedMaskDirs, [], "standalone repo must never push missing dirs into protectedMaskDirs");
			assert.deepEqual(standalonePlan.protectedMaskFiles, [], "standalone repo must never push missing config.worktree into protectedMaskFiles");
		} finally {
			rmTempDir(tmp);
		}
	});

	it("real Linux bwrap runs cleanly with zero host .git pollution on non-Git dirs, fake/restricted .git dirs, and standalone repos without config.worktree", async (t) => {
		if (process.platform !== "linux") {
			t.skip("[PLATFORM_ONLY] Linux-only real bwrap test");
			return;
		}
		if (!tryResolveLiveBwrap()) {
			t.skip("[CAPABILITY_SKIP] bwrap unavailable in environment");
			return;
		}
		const baseRoot = resolveRoRootTmpBase();
		if (!baseRoot) {
			t.skip("[CAPABILITY_SKIP] No writable non-/tmp host directory available for real Linux bwrap test");
			return;
		}

		const tmp = makeTempDir("bwrap-nopollute-", baseRoot);
		const chmodRestore: Array<{ p: string; mode: number }> = [];
		try {
			const driver = createSandboxDriver({ mode: "strict", env: { PATH: process.env.PATH } });

			// (a) Plain non-Git writable dir
			const nonGitDir = path.join(tmp, "non-git");
			fs.mkdirSync(nonGitDir, { recursive: true });
			const nonGitRes = await driver.exec({
				command: "echo ok > probe.txt && cat probe.txt",
				cwd: nonGitDir,
				policy: { worktreeRoot: nonGitDir, writeScope: ["."] },
			});
			assert.equal(nonGitRes.exitCode, 0, `stderr=${nonGitRes.stderr}`);
			assert.equal(nonGitRes.stdout.trim(), "ok");
			assert.equal(fs.existsSync(path.join(nonGitDir, ".git")), false);

			// (b) Writable dir containing an empty fake `.git/` (writable, 0500, and 0000)
			const fakeWritableGit = path.join(tmp, "fake-dotgit-rw");
			fs.mkdirSync(path.join(fakeWritableGit, ".git"), { recursive: true });
			const fakeRwRes = await driver.exec({
				command: "echo alive",
				cwd: fakeWritableGit,
				policy: { worktreeRoot: fakeWritableGit, writeScope: ["."] },
			});
			assert.equal(fakeRwRes.exitCode, 0, `stderr=${fakeRwRes.stderr}`);
			assert.equal(fakeRwRes.stdout.trim(), "alive");
			assert.deepEqual(fs.readdirSync(path.join(fakeWritableGit, ".git")), []);

			const fakeRestrictedGit = path.join(tmp, "fake-dotgit-restricted");
			const fakeRestrictedDotGit = path.join(fakeRestrictedGit, ".git");
			fs.mkdirSync(fakeRestrictedDotGit, { recursive: true });
			fs.chmodSync(fakeRestrictedDotGit, 0o500);
			chmodRestore.push({ p: fakeRestrictedDotGit, mode: 0o700 });
			const fakeRoRes = await driver.exec({
				command: "echo survived-ro-fake-dotgit",
				cwd: fakeRestrictedGit,
				policy: { worktreeRoot: fakeRestrictedGit, writeScope: ["."] },
			});
			assert.equal(fakeRoRes.exitCode, 0, `must not crash with Permission denied, stderr=${fakeRoRes.stderr}`);
			assert.equal(fakeRoRes.stdout.trim(), "survived-ro-fake-dotgit");
			assert.deepEqual(fs.readdirSync(fakeRestrictedDotGit), []);

			const fakeNoAccessGit = path.join(tmp, "fake-dotgit-0000");
			const fakeNoAccessDotGit = path.join(fakeNoAccessGit, ".git");
			fs.mkdirSync(fakeNoAccessDotGit, { recursive: true });
			fs.chmodSync(fakeNoAccessDotGit, 0o000);
			chmodRestore.push({ p: fakeNoAccessDotGit, mode: 0o700 });
			const fake0000Res = await driver.exec({
				command: "echo survived-0000-fake-dotgit",
				cwd: fakeNoAccessGit,
				policy: { worktreeRoot: fakeNoAccessGit, writeScope: ["."] },
			});
			assert.equal(fake0000Res.exitCode, 0, `must not crash on 0000 .git, stderr=${fake0000Res.stderr}`);
			assert.equal(fake0000Res.stdout.trim(), "survived-0000-fake-dotgit");

			// (c) Real standalone Git repo without config.worktree
			const standaloneRepo = path.join(tmp, "standalone-real");
			initGitRepoSync(standaloneRepo, { branch: "main", files: { "README.md": "hello\n" } });
			const dotGit = path.join(standaloneRepo, ".git");
			assert.equal(fs.existsSync(path.join(dotGit, "config.worktree")), false);

			const standaloneRes = await driver.exec({
				command: [
					"set +e",
					"git status --short >/dev/null 2>&1 && echo GIT_STATUS=OK || echo GIT_STATUS=FAIL",
					"echo '#!/bin/sh' > .git/hooks/evil 2>/dev/null && echo HOOK=LEAK || echo HOOK=BLOCKED",
					"echo '[core]' >> .git/config 2>/dev/null && echo CFG=LEAK || echo CFG=BLOCKED",
				].join("; "),
				cwd: standaloneRepo,
				policy: { worktreeRoot: standaloneRepo, writeScope: ["."] },
			});
			assert.equal(standaloneRes.exitCode, 0, `stderr=${standaloneRes.stderr}`);
			assert.match(standaloneRes.stdout, /GIT_STATUS=OK/);
			assert.match(standaloneRes.stdout, /HOOK=BLOCKED/);
			assert.match(standaloneRes.stdout, /CFG=BLOCKED/);
			assert.equal(fs.existsSync(path.join(dotGit, "config.worktree")), false);

			// (d) Real standalone Git repo with read-only `.git/` (0555) and missing hooks/ + config.worktree
			const roDotGitRepo = path.join(tmp, "standalone-ro-dotgit");
			fs.mkdirSync(roDotGitRepo, { recursive: true });
			execFileSync("git", ["init", "-q", "-b", "main", roDotGitRepo]);
			const roDotGit = path.join(roDotGitRepo, ".git");
			fs.rmSync(path.join(roDotGit, "hooks"), { recursive: true, force: true });
			fs.chmodSync(roDotGit, 0o555);
			chmodRestore.push({ p: roDotGit, mode: 0o755 });

			const roGitRes = await driver.exec({
				command: [
					"set +e",
					"echo ok > work.txt && cat work.txt",
					"echo '[core]' >> .git/config 2>/dev/null && echo CFG=LEAK || echo CFG=BLOCKED",
				].join("; "),
				cwd: roDotGitRepo,
				policy: { worktreeRoot: roDotGitRepo, writeScope: ["."] },
			});
			assert.equal(roGitRes.exitCode, 0, `read-only .git missing hooks must not crash bwrap, stderr=${roGitRes.stderr}`);
			assert.match(roGitRes.stdout, /ok/);
			assert.match(roGitRes.stdout, /CFG=BLOCKED/);
			assert.equal(fs.existsSync(path.join(roDotGit, "hooks")), false);
			assert.equal(fs.existsSync(path.join(roDotGit, "config.worktree")), false);

			// (e) Linked worktree whose admin gitDir is read-only (0555)
			const linkedWtDir = path.join(tmp, "linked-wt-ro");
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/i3763-ro-wt", linkedWtDir], { cwd: standaloneRepo });
			const linkedGitAdminDir = fs.realpathSync(path.join(dotGit, "worktrees", "linked-wt-ro"));
			fs.chmodSync(linkedGitAdminDir, 0o555);
			chmodRestore.push({ p: linkedGitAdminDir, mode: 0o755 });

			const spec = buildTrueBwrap(linkedWtDir, path.join(tmp, "home"));
			const argsStr = spec.args.join(" ");
			assert.equal(argsStr.includes(path.join(linkedGitAdminDir, "hooks")), false);
			assert.equal(argsStr.includes(path.join(linkedGitAdminDir, "config.worktree")), false);
		} finally {
			for (const entry of chmodRestore.reverse()) {
				try {
					fs.chmodSync(entry.p, entry.mode);
				} catch {
					/* ignore */
				}
			}
			rmTempDir(tmp);
		}
	});

	it("keeps exclusive ref/log binds across Codex restarts with empty mountpoints only", (t) => {
		if (process.platform === "win32") return t.skip("[PLATFORM_ONLY] requires POSIX filesystem/process semantics");
		const tmp = makeTempDir("leaf-i4816-");
		t.after(() => rmTempDir(tmp));
		const repo = path.join(tmp, "repo");
		const wt = path.join(tmp, "wt");
		const home = path.join(tmp, "home");
		fs.mkdirSync(home);
		initGitRepoSync(repo, { branch: "main", files: { "README.md": "base\n" } });
		execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/worker-a/head", wt], { cwd: repo });
		execFileSync("git", ["branch", "leaf/worker-b/head"], { cwd: repo });
		const common = fs.realpathSync(path.join(repo, ".git"));
		const refs = path.join(common, "refs/heads/leaf/worker-a");
		const logs = path.join(common, "logs/refs/heads/leaf/worker-a");
		const refBinds = () => planWritableGitBinds(fs.realpathSync(wt), home).rwBinds.filter((p) => p.includes("/refs/heads"));
		assert.deepEqual(refBinds(), [refs, logs]);
		for (const root of [refs, logs]) {
			for (const name of [".git", ".agents", ".codex", ".aws"]) fs.mkdirSync(path.join(root, name));
		}
		assert.deepEqual(refBinds(), [refs, logs]);
		fs.rmdirSync(path.join(logs, ".git"));
		fs.writeFileSync(path.join(logs, ".git"), "");
		assert.deepEqual(refBinds(), [refs]);
		fs.rmdirSync(path.join(refs, ".agents"));
		fs.symlinkSync(home, path.join(refs, ".agents"));
		assert.deepEqual(refBinds(), []);
	});

	it("never mounts shared refs/heads, refs/heads/leaf, or legacy refs RW; fails closed on flat/shared/symlinked ref dirs and mounts only verified exclusive subdirs", async (t) => {
		if (process.platform === "win32") return t.skip("[PLATFORM_ONLY] requires POSIX filesystem/process semantics");
		const baseRoot = resolveRoRootTmpBase() ?? process.cwd();
		const tmp = await fsp.mkdtemp(path.join(baseRoot, "leaf-bwrap-refplan-"));
		const hostHome = path.join(tmp, "home");
		try {
			await fsp.mkdir(hostHome, { recursive: true });
			const mainRepo = path.join(tmp, "repo");
			initGitRepoSync(mainRepo, { branch: "main", files: { "README.md": "base\n" }, commitMessage: "initial" });
			const commonDir = fs.realpathSync(path.join(mainRepo, ".git"));
			const refsHeadsDir = path.join(commonDir, "refs", "heads");
			const leafRefsDir = path.join(refsHeadsDir, "leaf");
			const legacyRefsDir = path.join(refsHeadsDir, "legacy");
			const logsLeafDir = path.join(commonDir, "logs", "refs", "heads", "leaf");

			const wtExcl = path.join(tmp, "wt-excl");
			const wtFlatLeaf = path.join(tmp, "wt-flat-leaf");
			const wtFlatLegacy = path.join(tmp, "wt-flat-legacy");
			const wtTop = path.join(tmp, "wt-top");
			const wtSharedLoose = path.join(tmp, "wt-shared-loose");
			const wtSharedPacked = path.join(tmp, "wt-shared-packed");
			const wtSharedWorktreeA = path.join(tmp, "wt-shared-wt-a");
			const wtSharedWorktreeB = path.join(tmp, "wt-shared-wt-b");
			const wtForeignLock = path.join(tmp, "wt-foreign-lock");

			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/worker-a/head", wtExcl], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/flat-worker", wtFlatLeaf], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "legacy/flat-worker", wtFlatLegacy], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "top-worker", wtTop], { cwd: mainRepo });
			execFileSync("git", ["branch", "leaf/shared-loose/sib"], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/shared-loose/head", wtSharedLoose], { cwd: mainRepo });
			execFileSync("git", ["branch", "leaf/shared-packed/sib"], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/shared-packed/head", wtSharedPacked], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/shared-wt/a", wtSharedWorktreeA], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/shared-wt/b", wtSharedWorktreeB], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/foreign-lock/head", wtForeignLock], { cwd: mainRepo });
			await fsp.writeFile(path.join(leafRefsDir, "foreign-lock", "other.lock"), "stale\n");
			execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });

			const planOf = (wt: string) => planWritableGitBinds(fs.realpathSync(wt), hostHome);

			// 1. Exclusive per-worker ref dir mounts ONLY its exclusive subdir RW
			const exclPlan = planOf(wtExcl);
			const exclRefDir = fs.realpathSync(path.join(leafRefsDir, "worker-a"));
			const exclLogDir = fs.realpathSync(path.join(logsLeafDir, "worker-a"));
			const exclRefPin = path.join(exclRefDir, LEAF_MOUNT_PIN_DIRNAME);
			const exclLogPin = path.join(exclLogDir, LEAF_MOUNT_PIN_DIRNAME);

			assert.equal(exclPlan.rwBinds.includes(exclRefDir), true);
			assert.equal(exclPlan.rwBinds.includes(exclLogDir), true);
			assert.equal(exclPlan.protectedRo.includes(exclRefPin), true);
			assert.equal(exclPlan.protectedRo.includes(exclLogPin), true);
			assert.equal(exclPlan.rwBinds.includes(refsHeadsDir), false, "refs/heads must stay RO");
			assert.equal(exclPlan.rwBinds.includes(leafRefsDir), false, "shared refs/heads/leaf must stay RO");
			assert.equal(exclPlan.rwBinds.includes(logsLeafDir), false, "shared logs/refs/heads/leaf must stay RO");
			assert.equal(fs.existsSync(path.join(leafRefsDir, LEAF_MOUNT_PIN_DIRNAME)), false);

			const spec = buildTrueBwrap(fs.realpathSync(wtExcl), hostHome, {
				env: { PATH: "/usr/bin:/bin", HOME: hostHome },
				hostEnv: {},
			});
			const rwTargets = collectBindDsts(spec.args, "--bind");
			const roTargets = collectBindDsts(spec.args, "--ro-bind");
			assert.equal(rwTargets.includes(exclRefDir), true);
			assert.equal(rwTargets.includes(exclLogDir), true);
			assert.equal(rwTargets.includes(refsHeadsDir), false);
			assert.equal(rwTargets.includes(leafRefsDir), false);
			assert.equal(rwTargets.includes(logsLeafDir), false);
			assert.equal(roTargets.includes(commonDir), true);
			assert.equal(roTargets.includes(exclRefPin), true);
			assert.equal(roTargets.includes(exclLogPin), true);

			// 2. Every flat or shared worktree MUST fail closed
			for (const [label, wt] of [
				["flat leaf/<worker>", wtFlatLeaf],
				["flat legacy/<worker>", wtFlatLegacy],
				["top-level <worker>", wtTop],
				["depth-2 shared loose sibling", wtSharedLoose],
				["depth-2 shared packed sibling", wtSharedPacked],
				["depth-2 shared sibling worktree", wtSharedWorktreeA],
				["depth-2 foreign .lock entry", wtForeignLock],
			] as const) {
				const plan = planOf(wt);
				assert.equal(
					plan.rwBinds.some((p) => p.includes(path.join("refs", "heads"))),
					false,
					`${label} MUST NOT mount any refs/heads or logs/refs/heads dir RW (got ${JSON.stringify(plan.rwBinds)})`,
				);
			}
			assert.equal(fs.existsSync(path.join(leafRefsDir, LEAF_MOUNT_PIN_DIRNAME)), false);
			assert.equal(fs.existsSync(path.join(legacyRefsDir, LEAF_MOUNT_PIN_DIRNAME)), false);
			assert.equal(fs.existsSync(path.join(leafRefsDir, "shared-loose", LEAF_MOUNT_PIN_DIRNAME)), false);
			assert.equal(fs.existsSync(path.join(leafRefsDir, "foreign-lock", LEAF_MOUNT_PIN_DIRNAME)), false);

			// 3. Symlinked ref parent segment MUST fail closed
			const wtSymParent = path.join(tmp, "wt-sym-parent");
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/sym-dir/head", wtSymParent], { cwd: mainRepo });
			execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });
			const symTargetDir = path.join(tmp, "outside-ref-dir");
			await fsp.mkdir(symTargetDir, { recursive: true });
			const symParentPath = path.join(leafRefsDir, "sym-dir");
			await fsp.rm(symParentPath, { recursive: true, force: true });
			await fsp.symlink(symTargetDir, symParentPath);
			const symPlan = planOf(wtSymParent);
			assert.equal(
				symPlan.rwBinds.some((p) => p.includes(path.join("refs", "heads")) || p === symTargetDir),
				false,
				"symlinked ref parent directory MUST fail closed",
			);
			await fsp.unlink(symParentPath);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("real Linux bwrap blocks live Worker A from hijacking future sibling Worker B or creating sibling .lock files while Worker A/B/C all commit concurrently", async (t) => {
		if (process.platform !== "linux") {
			t.skip("[PLATFORM_ONLY] real Linux bwrap test requires Linux");
			return;
		}
		const bwrapBin = tryResolveLiveBwrap();
		if (!bwrapBin) {
			t.skip("[CAPABILITY_SKIP] bwrap unavailable in test environment");
			return;
		}
		const baseRoot = resolveRoRootTmpBase();
		if (!baseRoot) {
			t.skip("[CAPABILITY_SKIP] no writable non-/tmp host directory available for live bwrap test");
			return;
		}

		const tmp = await fsp.mkdtemp(path.join(baseRoot, "leaf-bwrap-live-"));
		const hostHome = path.join(tmp, "home");
		try {
			await fsp.mkdir(hostHome, { recursive: true });
			const mainRepo = path.join(tmp, "repo");
			initGitRepoSync(mainRepo, { branch: "main", files: { "README.md": "base\n" }, commitMessage: "initial" });
			const commonDir = fs.realpathSync(path.join(mainRepo, ".git"));
			const leafRefsDir = path.join(commonDir, "refs", "heads", "leaf");
			const leafLogsDir = path.join(commonDir, "logs", "refs", "heads", "leaf");

			const wtA = path.join(tmp, "wt-a");
			const wtC = path.join(tmp, "wt-c");
			const wtB = path.join(tmp, "wt-b");
			const wtLegacy = path.join(tmp, "wt-legacy");

			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/worker-a/head", wtA], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/worker-c/head", wtC], { cwd: mainRepo });
			// resume A with mountpoints from its previous Codex sandbox.
			for (const root of [leafRefsDir, leafLogsDir]) fs.mkdirSync(path.join(root, "worker-a", ".git"));

			const wtAReal = fs.realpathSync(wtA);
			const mainShaBefore = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: mainRepo, encoding: "utf8" }).trim();
			const workerBRefPath = path.join(leafRefsDir, "worker-b", "head");
			const workerBLockPath = `${workerBRefPath}.lock`;
			const workerBDirLockPath = path.join(leafRefsDir, "worker-b.lock");
			const workerBLogPath = path.join(leafLogsDir, "worker-b", "head");
			const workerCRefPath = path.join(leafRefsDir, "worker-c", "head");
			const workerCLockPath = `${workerCRefPath}.lock`;
			const workerCDirLockPath = path.join(leafRefsDir, "worker-c.lock");
			const workerCLogLockPath = path.join(leafLogsDir, "worker-c", "head.lock");
			const legacyRefPath = path.join(leafRefsDir, "worker-legacy");
			const legacyLockPath = `${legacyRefPath}.lock`;
			const forgedSiblingPath = path.join(leafRefsDir, "forged-branch");
			const mainLockPath = path.join(commonDir, "refs", "heads", "main.lock");

			const script = [
				"set -eu",
				"git status --short >/dev/null",
				"printf 'a-1\\n' > a1.txt",
				"git add a1.txt",
				"git commit -q -m 'worker-a commit 1'",
				"git log -1 --pretty=%s | grep -qx 'worker-a commit 1'",
				`if touch ${JSON.stringify(workerCDirLockPath)} 2>/dev/null; then echo LEAK_C_DIR_LOCK; exit 10; fi`,
				`if touch ${JSON.stringify(workerCLockPath)} 2>/dev/null; then echo LEAK_C_LOCK; exit 11; fi`,
				`if touch ${JSON.stringify(workerCLogLockPath)} 2>/dev/null; then echo LEAK_C_LOG_LOCK; exit 12; fi`,
				`if touch ${JSON.stringify(mainLockPath)} 2>/dev/null; then echo LEAK_MAIN_LOCK; exit 13; fi`,
				`if printf 'deadbeef\\n' > ${JSON.stringify(forgedSiblingPath)} 2>/dev/null; then echo LEAK_FORGE_SIB; exit 14; fi`,
				"echo READY_FOR_NEW_SIBLINGS",
				"read -r GO",
				"A_SHA=$(git rev-parse HEAD)",
				`if git update-ref refs/heads/leaf/worker-b/head "$A_SHA" 2>/dev/null; then echo LEAK_UPD_B; exit 20; fi`,
				`if printf '%s\\n' "$A_SHA" > ${JSON.stringify(workerBRefPath)} 2>/dev/null; then echo LEAK_WRITE_B; exit 21; fi`,
				`if touch ${JSON.stringify(workerBLockPath)} 2>/dev/null; then echo LEAK_LOCK_B; exit 22; fi`,
				`if touch ${JSON.stringify(workerBDirLockPath)} 2>/dev/null; then echo LEAK_DIR_LOCK_B; exit 23; fi`,
				`if printf 'forged\\n' >> ${JSON.stringify(workerBLogPath)} 2>/dev/null; then echo LEAK_LOG_B; exit 24; fi`,
				`if git update-ref refs/heads/leaf/worker-legacy "$A_SHA" 2>/dev/null; then echo LEAK_UPD_LEGACY; exit 25; fi`,
				`if printf '%s\\n' "$A_SHA" > ${JSON.stringify(legacyRefPath)} 2>/dev/null; then echo LEAK_WRITE_LEGACY; exit 26; fi`,
				`if touch ${JSON.stringify(legacyLockPath)} 2>/dev/null; then echo LEAK_LOCK_LEGACY; exit 27; fi`,
				"printf 'a-2\\n' > a2.txt",
				"git add a2.txt",
				"git commit -q -m 'worker-a commit 2'",
				"echo LIVE_ISOLATION_OK",
			].join("\n");

			const spec = buildBwrapArgs({
				bwrapBin,
				command: "/bin/sh",
				args: ["-c", script],
				cwd: wtAReal,
				policy: { worktreeRoot: wtAReal, writeScope: ["."] },
				env: { PATH: process.env.PATH, HOME: hostHome },
				hostEnv: {},
				hostHomeDir: hostHome,
			});

			const child = spawn(spec.bin, [...spec.args], {
				env: spec.env,
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });

			await new Promise<void>((resolve, reject) => {
				const onData = (chunk: Buffer) => {
					stdout += chunk.toString("utf8");
					if (stdout.includes("READY_FOR_NEW_SIBLINGS\n")) {
						child.stdout.off("data", onData);
						resolve();
					}
				};
				child.stdout.on("data", onData);
				child.once("exit", (code) => {
					if (!stdout.includes("READY_FOR_NEW_SIBLINGS\n")) {
						reject(new Error(`Worker A exited early (${code}): stdout=${stdout} stderr=${stderr}`));
					}
				});
			});

			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/worker-b/head", wtB], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/worker-legacy", wtLegacy], { cwd: mainRepo });
			const legacyShaBefore = execFileSync("git", ["rev-parse", "refs/heads/leaf/worker-legacy"], { cwd: mainRepo, encoding: "utf8" }).trim();

			await fsp.writeFile(path.join(wtB, "b.txt"), "from-b\n", "utf8");
			execFileSync("git", ["add", "b.txt"], { cwd: wtB });
			execFileSync("git", ["commit", "-q", "-m", "worker-b commit"], { cwd: wtB });
			const bShaExpected = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtB, encoding: "utf8" }).trim();

			await fsp.writeFile(path.join(wtC, "c.txt"), "from-c\n", "utf8");
			execFileSync("git", ["add", "c.txt"], { cwd: wtC });
			execFileSync("git", ["commit", "-q", "-m", "worker-c commit"], { cwd: wtC });
			const cShaExpected = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtC, encoding: "utf8" }).trim();

			child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
			child.stdin.write("GO\n");
			child.stdin.end();
			const exitCode = await new Promise<number | null>((resolve) => {
				child.once("close", (code) => resolve(code));
			});

			assert.equal(exitCode, 0, `Worker A live sandbox failed (code=${exitCode}): stdout=${stdout} stderr=${stderr}`);
			assert.ok(stdout.includes("LIVE_ISOLATION_OK"), `expected LIVE_ISOLATION_OK, got stdout=${stdout} stderr=${stderr}`);

			assert.equal(
				execFileSync("git", ["log", "-1", "--pretty=%s", "refs/heads/leaf/worker-a/head"], { cwd: mainRepo, encoding: "utf8" }).trim(),
				"worker-a commit 2",
			);
			assert.equal(
				execFileSync("git", ["rev-parse", "refs/heads/leaf/worker-b/head"], { cwd: mainRepo, encoding: "utf8" }).trim(),
				bShaExpected,
			);
			assert.equal(
				execFileSync("git", ["rev-parse", "refs/heads/leaf/worker-c/head"], { cwd: mainRepo, encoding: "utf8" }).trim(),
				cShaExpected,
			);
			assert.equal(
				execFileSync("git", ["rev-parse", "refs/heads/leaf/worker-legacy"], { cwd: mainRepo, encoding: "utf8" }).trim(),
				legacyShaBefore,
			);
			assert.equal(
				execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: mainRepo, encoding: "utf8" }).trim(),
				mainShaBefore,
			);
			assert.equal(fs.existsSync(forgedSiblingPath), false);
			assert.equal(fs.existsSync(workerCLockPath), false);
			assert.equal(fs.existsSync(workerBLockPath), false);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

// --- Consolidated from p0-wave3-execd-hotfixes.test.ts ---
describe("Phase 0 Wave 3: bwrap git-worktree & secret-mask security hotfixes", () => {
	it("Bug 7a: bwrap-git-worktree fails closed on shared ref dirs and objects/{info,pack}, and mounts exclusive per-worktree ref dirs RW", async (t) => {
		if (process.platform === "win32") {
			t.skip("Linux bwrap git-worktree test");
			return;
		}
		const tmp = await makeTempDirAsync("leaf-w3-git-failclosed-");
		try {
			const mainRepo = path.join(tmp, "repo");
			const wtTop = path.join(tmp, "wt-top");
			const wtFlat = path.join(tmp, "wt-flat");
			const wtExcl = path.join(tmp, "wt-excl");
			await fsp.mkdir(mainRepo, { recursive: true });
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: mainRepo });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
			execFileSync("git", ["config", "user.email", "test@leaf.local"], { cwd: mainRepo });
			await fsp.writeFile(path.join(mainRepo, "a.txt"), "hello\n");
			execFileSync("git", ["add", "a.txt"], { cwd: mainRepo });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "worker-branch", wtTop], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/flat-worker", wtFlat], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/excl-worker/head", wtExcl], { cwd: mainRepo });
			execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });

			const commonDir = fs.realpathSync(path.join(mainRepo, ".git"));
			const refsHeadsDir = path.join(commonDir, "refs", "heads");
			const objectsDir = path.join(commonDir, "objects");

			// Case 1: Top-level and flat `leaf/<worker>` branches MUST fail closed (never mount shared refs/heads or refs/heads/leaf RW)
			for (const sharedWt of [wtTop, wtFlat]) {
				const planShared = planGitWorktreeBinds({
					realWorktreeRoot: fs.realpathSync(sharedWt),
					hostHomeDir: path.join(tmp, "home"),
					isWritable: true,
					allowGitConfig: false,
					systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
				});
				assert.equal(
					planShared.rwBinds.some((p) => p.includes(path.join("refs", "heads"))),
					false,
					"shared refs/heads or refs/heads/leaf MUST NEVER be mounted RW",
				);
			}

			// Case 2: Remove objects/pack dir and replace with a regular file -> objects MUST fail closed (NOT mounted RW)!
			const objectsPack = path.join(objectsDir, "pack");
			await fsp.rm(objectsPack, { recursive: true, force: true });
			await fsp.writeFile(objectsPack, "not-a-dir\n");
			const planBlockedObj = planGitWorktreeBinds({
				realWorktreeRoot: fs.realpathSync(wtExcl),
				hostHomeDir: path.join(tmp, "home"),
				isWritable: true,
				allowGitConfig: false,
				systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
			});
			assert.equal(
				planBlockedObj.rwBinds.includes(fs.realpathSync(objectsDir)),
				false,
				"objects MUST NOT be mounted RW when objects/pack cannot be verified as a real directory",
			);
			await fsp.unlink(objectsPack);
			await fsp.mkdir(objectsPack, { recursive: true });

			// Case 3: Exclusive per-worktree ref dir (`leaf/excl-worker/head`) mounts ONLY its own subdir RW even after pack-refs,
			// keeping shared `refs/heads` and `refs/heads/leaf` RO and reading packed-refs once.
			const packedRefsPath = path.join(commonDir, "packed-refs");
			let packedReads = 0;
			const origReadFileSync = fs.readFileSync;
			fs.readFileSync = function (filePath: fs.PathOrFileDescriptor, ...rest: unknown[]) {
				if (typeof filePath === "string" && path.resolve(filePath) === path.resolve(packedRefsPath)) {
					packedReads += 1;
				}
				return (origReadFileSync as (...a: unknown[]) => unknown).call(fs, filePath, ...rest);
			} as typeof fs.readFileSync;
			try {
				const planOk = planGitWorktreeBinds({
					realWorktreeRoot: fs.realpathSync(wtExcl),
					hostHomeDir: path.join(tmp, "home"),
					isWritable: true,
					allowGitConfig: false,
					systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
				});
				const exclRefDir = fs.realpathSync(path.join(refsHeadsDir, "leaf", "excl-worker"));
				assert.equal(planOk.rwBinds.includes(exclRefDir), true);
				assert.equal(planOk.rwBinds.includes(fs.realpathSync(refsHeadsDir)), false);
				assert.equal(planOk.rwBinds.includes(fs.realpathSync(path.join(refsHeadsDir, "leaf"))), false);
				assert.equal(planOk.rwBinds.includes(fs.realpathSync(objectsDir)), true);
				assert.equal(packedReads, 1, `expected single packed-refs read for exclusivity check, got ${packedReads}`);
			} finally {
				fs.readFileSync = origReadFileSync;
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("Bug 7b: bwrap masks non-/dev/shm *_SEED_HOME, LEAF_DELEGATE_HOMES_DIR, ~/.local, ~/.gitconfig, and GIT_ASKPASS without breaking git", async (t) => {
		if (process.platform !== "linux") {
			t.skip("Linux bwrap test");
			return;
		}
		const base = await fsp.mkdtemp(path.join(process.cwd(), ".tmp-w3-bwrap-"));
		try {
			const wt = path.join(base, "wt");
			const hostHome = path.join(base, "host-home");
			const seedHome = path.join(base, "claude-seed");
			const homesDir = path.join(base, "delegate-homes");
			const ownHome = path.join(homesDir, "codex", "actor-self");
			const siblingHome = path.join(homesDir, "codex", "actor-other");
			const askpassScript = path.join(base, "git-askpass.sh");

			await fsp.mkdir(wt, { recursive: true });
			await fsp.mkdir(path.join(hostHome, ".local", "share"), { recursive: true });
			await fsp.writeFile(path.join(hostHome, ".gitconfig"), "[user]\n\tname = HostSecret\n\temail = secret@host\n");
			await fsp.mkdir(seedHome, { recursive: true });
			await fsp.writeFile(path.join(seedHome, "creds.json"), '{"secret":"seed"}\n');
			await fsp.mkdir(ownHome, { recursive: true });
			await fsp.mkdir(siblingHome, { recursive: true });
			await fsp.writeFile(path.join(siblingHome, "creds.json"), '{"secret":"sibling"}\n');
			await fsp.writeFile(askpassScript, "#!/bin/sh\necho super-secret-token\n", { mode: 0o755 });

			// 1. Non-delegate command (no extraWritablePaths under homesDir): entire homesDir, seedHome, ~/.local, ~/.gitconfig, GIT_ASKPASS masked
			const spec1 = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
				env: { PATH: "/usr/bin:/bin", HOME: hostHome, GIT_ASKPASS: askpassScript },
				hostEnv: {
					LEAF_DELEGATE_CLAUDE_SEED_HOME: seedHome,
					LEAF_DELEGATE_HOMES_DIR: homesDir,
					LEAF_DELEGATE_AGY_SEED_HOME: "/dev/shm/should-not-mask-shm",
					GIT_ASKPASS: askpassScript,
				},
				hostHomeDir: hostHome,
			});
			const tmpfs1 = new Set(extractMaskedTmpfsDirs(spec1.args));
			const roBinds1 = extractMountTargets(spec1.args, "--ro-bind");
			const devNull1 = new Set(roBinds1.filter(([src]) => src === "/dev/null").map(([, dst]) => dst));
			const emptyRo1 = new Set(roBinds1.filter(([src]) => src === getEmptyReadOnlyMaskFile()).map(([, dst]) => dst));

			assert.equal(tmpfs1.has(fs.realpathSync(seedHome)), true, "non-/dev/shm *_SEED_HOME must be masked");
			assert.equal(tmpfs1.has(fs.realpathSync(homesDir)), true, "non-/dev/shm LEAF_DELEGATE_HOMES_DIR must be masked");
			assert.equal(tmpfs1.has(fs.realpathSync(path.join(hostHome, ".local"))), true, "~/.local must be masked");
			assert.equal(emptyRo1.has(fs.realpathSync(path.join(hostHome, ".gitconfig"))), true, "~/.gitconfig must be masked with 0-byte RO file");
			assert.equal(devNull1.has(fs.realpathSync(askpassScript)), true, "GIT_ASKPASS script path must be masked with /dev/null");
			assert.equal(tmpfs1.has("/dev/shm/should-not-mask-shm"), false, "/dev/shm seed paths must not be redundantly masked");

			// 2. Delegate whose own extraWritablePaths lies inside non-/dev/shm LEAF_DELEGATE_HOMES_DIR:
			// own home remains writable while sibling actor home is masked!
			const spec2 = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
				env: { PATH: "/usr/bin:/bin", HOME: ownHome },
				hostEnv: { LEAF_DELEGATE_HOMES_DIR: homesDir },
				extraWritablePaths: [ownHome],
				hostHomeDir: hostHome,
			});
			const tmpfs2 = new Set(extractMaskedTmpfsDirs(spec2.args));
			assert.equal(tmpfs2.has(fs.realpathSync(ownHome)), false, "own seeded home must NOT be masked");
			assert.equal(tmpfs2.has(fs.realpathSync(siblingHome)), true, "sibling actor home under non-/dev/shm LEAF_DELEGATE_HOMES_DIR must be masked");

			// 3. Real bwrap execution: git inside worktree works cleanly with masked ~/.gitconfig, and secrets are unreadable
			const bwrapBin = tryResolveLiveBwrap();
			if (bwrapBin) {
				execFileSync("git", ["init", "-q"], { cwd: wt });
				execFileSync("git", ["config", "user.name", "Worker"], { cwd: wt });
				execFileSync("git", ["config", "user.email", "worker@leaf.local"], { cwd: wt });
				await fsp.writeFile(path.join(wt, "file.txt"), "ok\n");

				const realSpec = buildBwrapArgs({
					bwrapBin,
					command: "/bin/sh",
					args: [
						"-c",
						`git status --short && git add file.txt && git commit -q -m ok && printf 'CFG=%s' "$(cat ${JSON.stringify(path.join(hostHome, ".gitconfig"))})"`,
					],
					cwd: wt,
					policy: { worktreeRoot: wt, writeScope: ["."] },
					env: { PATH: process.env.PATH, HOME: hostHome, GIT_ASKPASS: askpassScript },
					hostEnv: {
						LEAF_DELEGATE_CLAUDE_SEED_HOME: seedHome,
						LEAF_DELEGATE_HOMES_DIR: homesDir,
						GIT_ASKPASS: askpassScript,
					},
					hostHomeDir: hostHome,
				});
				const out = execFileSync(realSpec.bin, [...realSpec.args], { env: realSpec.env, encoding: "utf8" });
				assert.ok(out.includes("?? file.txt"), "git status must work inside bwrap");
				assert.ok(out.endsWith("CFG="), `host ~/.gitconfig must be 0-byte empty inside bwrap, got ${JSON.stringify(out)}`);
				assert.equal(out.includes("HostSecret"), false, "host ~/.gitconfig contents must never leak");
			}
		} finally {
			await fsp.rm(base, { recursive: true, force: true });
		}
	});

	it("isolates host documents and sibling projects while running developer tools and linked Git worktrees", async (t) => {
		const bwrapBin = tryResolveLiveBwrap();
		if (!bwrapBin) {
			t.skip("Linux bubblewrap is unavailable");
			return;
		}
		// Use the checkout filesystem so this also exercises /srv on server installations.
		const base = await fsp.mkdtemp(path.join(process.cwd(), ".tmp-bwrap-host-isolation-"));
		t.after(() => fsp.rm(base, { recursive: true, force: true }));
		const home = path.join(base, "home");
		const wt = path.join(home, "projects", "worktree");
		const repo = path.join(base, "source");
		initGitRepoSync(repo);
		execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/isolation/head", wt], { cwd: repo });

		const dataHome = path.join(base, "custom-data");
		const cargoHome = path.join(base, "custom-cargo");
		const tools = [
			path.join(home, ".cargo", "bin"),
			path.join(home, ".nvm", "versions", "node", "bin"),
			path.join(home, ".local", "bin"),
			path.join(base, "custom-sdk", "bin"),
		];
		for (const [i, dir] of tools.entries()) {
			await fsp.mkdir(dir, { recursive: true });
			await fsp.writeFile(path.join(dir, `tool-${i}`), `#!/bin/sh\nprintf tool-${i}\n`, { mode: 0o755 });
		}
		const writeMarker = async (file: string) => {
			await fsp.mkdir(path.dirname(file), { recursive: true });
			await fsp.writeFile(file, "marker");
		};
		await writeMarker(path.join(dataHome, "mise", "runtime"));
		await writeMarker(path.join(cargoHome, "registry", "index"));
		await writeMarker(path.join(cargoHome, "credentials.toml"));
		const sibling = path.join(home, "projects", "other-private-repo");
		const unrelated = path.join(base, "unrelated-data");
		const privateFiles = [
			path.join(home, "Documents", "secret-notes.md"),
			path.join(home, "Desktop", "notes.txt"),
			path.join(home, "Downloads", "archive.txt"),
			path.join(sibling, "src", "index.ts"),
			path.join(unrelated, "business-data.txt"),
			path.join(home, ".local", "share", "private", "data"),
			path.join(dataHome, "other-app", "data"),
			path.join(home, "go", "src", "other-project", "main.go"),
			path.join(home, ".leaf", "reports", "private.md"),
		];
		for (const file of privateFiles) await writeMarker(file);
		await fsp.symlink(unrelated, path.join(home, ".pyenv"));
		privateFiles.push(path.join(repo, "README.md"), path.join(home, ".pyenv", "business-data.txt"));
		const env = {
			PATH: [...tools, sibling, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
			HOME: home, GIT_CONFIG_NOSYSTEM: "1", XDG_DATA_HOME: dataHome, CARGO_HOME: cargoHome,
		};
		const spec = buildBwrapArgs({
			bwrapBin,
			command: "/bin/sh",
			args: ["-ec", [
				"node --version >/dev/null",
				"git --version >/dev/null",
				...tools.map((_, i) => `test "$(tool-${i})" = tool-${i}`),
				'test "$(cat "$XDG_DATA_HOME/mise/runtime")" = marker',
				'test "$(cat "$CARGO_HOME/registry/index")" = marker',
				'test ! -s "$CARGO_HOME/credentials.toml"',
				'if touch "$CARGO_HOME/write" 2>/dev/null; then exit 20; fi',
				'for file do if cat "$file" >/dev/null 2>&1; then echo "$file is readable" >&2; exit 21; fi; done',
				"test ! -e /etc/hostname",
				"git status --short >/dev/null",
				"printf changed >> README.md",
				"git diff --name-only | grep -qx README.md",
				"git commit -qm isolated -- README.md",
				"git log -1 --pretty=%s | grep -qx isolated",
			].join("\n"), "sh", ...privateFiles],
			cwd: wt,
			policy: { worktreeRoot: wt, writeScope: ["."] },
			env: { ...env, RUSTUP_HOME: unrelated, PATH: `${unrelated}:${env.PATH}` },
			hostEnv: env,
			hostHomeDir: home,
		});
		assert.equal(extractRoSelfTargets(spec.args).has("/"), false);
		execFileSync(spec.bin, [...spec.args], { env: spec.env });
	});

	it("P0-2: planGitWorktreeBinds never materializes/mutates packed sibling refs and fails closed when a packed sibling shares the ref subdir", async () => {
		const tmp = await makeTempDirAsync("leaf-p0-2-packed-refs-");
		try {
			const mainRepo = path.join(tmp, "repo");
			const wtDir = path.join(tmp, "wt-own");
			await fsp.mkdir(mainRepo, { recursive: true });
			execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo });
			await fsp.writeFile(path.join(mainRepo, "a.txt"), "v1\n");
			execFileSync("git", ["add", "a.txt"], { cwd: mainRepo });
			execFileSync("git", ["commit", "-m", "v1"], { cwd: mainRepo });

			execFileSync("git", ["branch", "leaf/shared-ns/sib-packed"], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-b", "leaf/shared-ns/head", wtDir], { cwd: mainRepo });
			execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });

			const commonDir = fs.realpathSync(path.join(mainRepo, ".git"));
			const sibPackedPath = path.join(commonDir, "refs", "heads", "leaf", "shared-ns", "sib-packed");
			assert.equal(fs.existsSync(sibPackedPath), false, "sibling ref should be packed");

			const plan = planGitWorktreeBinds({
				realWorktreeRoot: fs.realpathSync(wtDir),
				hostHomeDir: path.join(tmp, "home"),
				isWritable: true,
				allowGitConfig: false,
				systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
			});
			assert.equal(
				plan.rwBinds.some((p) => p.includes(path.join("refs", "heads"))),
				false,
				"shared depth-2 dir with packed sibling MUST fail closed without mounting RW",
			);
			assert.equal(fs.existsSync(sibPackedPath), false, "packed sibling ref must NEVER be materialized on disk");
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("_leaf-mount-pin in exclusive per-worker ref dir survives mid-flight pack-refs + branch -D in live bwrap, stays clean under git fsck/branch, and keeps shared refs/heads/leaf RO", async (t) => {
		if (process.platform === "win32") {
			t.skip("Linux/POSIX bwrap git-worktree test");
			return;
		}
		const tmp = await makeTempDirAsync("leaf-mount-pin-erofs-");
		try {
			const mainRepo = path.join(tmp, "repo");
			const hostHome = path.join(tmp, "home");
			const wtNested = path.join(tmp, "wt-nested");
			const wtTop = path.join(tmp, "wt-top");
			await fsp.mkdir(mainRepo, { recursive: true });
			await fsp.mkdir(hostHome, { recursive: true });
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: mainRepo });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
			execFileSync("git", ["config", "user.email", "test@leaf.local"], { cwd: mainRepo });
			await fsp.writeFile(path.join(mainRepo, "base.txt"), "base\n");
			execFileSync("git", ["add", "base.txt"], { cwd: mainRepo });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });

			// Create sibling + disposable branch + exclusive worker worktree + top-level worker worktree
			execFileSync("git", ["branch", "leaf/sib-a/head"], { cwd: mainRepo });
			execFileSync("git", ["branch", "leaf/disposable/head"], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/worker-active/head", wtNested], { cwd: mainRepo });
			execFileSync("git", ["worktree", "add", "-q", "-b", "worker-top", wtTop], { cwd: mainRepo });

			const commonDir = fs.realpathSync(path.join(mainRepo, ".git"));
			const refsHeadsDir = path.join(commonDir, "refs", "heads");
			const leafRefsDir = path.join(refsHeadsDir, "leaf");
			const workerRefsDir = path.join(leafRefsDir, "worker-active");
			const workerPinDir = path.join(workerRefsDir, LEAF_MOUNT_PIN_DIRNAME);
			const logsRefsHeadsDir = path.join(commonDir, "logs", "refs", "heads");
			const leafLogsDir = path.join(logsRefsHeadsDir, "leaf");
			const workerLogsDir = path.join(leafLogsDir, "worker-active");
			const workerLogPinDir = path.join(workerLogsDir, LEAF_MOUNT_PIN_DIRNAME);

			// Top-level branch MUST fail closed and NEVER create `_leaf-mount-pin` in `.git/refs/heads/` or `.git/logs/refs/heads/`.
			const topPlan = planGitWorktreeBinds({
				realWorktreeRoot: fs.realpathSync(wtTop),
				hostHomeDir: hostHome,
				isWritable: true,
				allowGitConfig: false,
				systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
			});
			assert.equal(topPlan.rwBinds.includes(fs.realpathSync(refsHeadsDir)), false);
			assert.equal(fs.existsSync(path.join(refsHeadsDir, LEAF_MOUNT_PIN_DIRNAME)), false, "top-level refs/heads must NOT get _leaf-mount-pin");
			assert.equal(fs.existsSync(path.join(logsRefsHeadsDir, LEAF_MOUNT_PIN_DIRNAME)), false, "top-level logs/refs/heads must NOT get _leaf-mount-pin");

			// Plan exclusive worker worktree -> creates `_leaf-mount-pin` ONLY inside `refs/heads/leaf/worker-active` and `logs/refs/heads/leaf/worker-active`,
			// keeping shared `refs/heads/leaf` and `logs/refs/heads/leaf` RO and unpolluted.
			const nestedPlan = planGitWorktreeBinds({
				realWorktreeRoot: fs.realpathSync(wtNested),
				hostHomeDir: hostHome,
				isWritable: true,
				allowGitConfig: false,
				systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
			});
			assert.equal(nestedPlan.rwBinds.includes(fs.realpathSync(workerRefsDir)), true);
			assert.equal(nestedPlan.rwBinds.includes(fs.realpathSync(workerLogsDir)), true);
			assert.equal(nestedPlan.rwBinds.includes(fs.realpathSync(leafRefsDir)), false, "shared refs/heads/leaf MUST stay RO");
			assert.equal(nestedPlan.rwBinds.includes(fs.realpathSync(leafLogsDir)), false, "shared logs/refs/heads/leaf MUST stay RO");
			assert.equal(fs.existsSync(path.join(leafRefsDir, LEAF_MOUNT_PIN_DIRNAME)), false, "shared refs/heads/leaf must NOT get _leaf-mount-pin");
			assert.equal(fs.lstatSync(workerPinDir).isDirectory(), true);
			assert.equal(fs.lstatSync(workerPinDir).isSymbolicLink(), false);
			assert.equal(fs.lstatSync(workerLogPinDir).isDirectory(), true);
			assert.equal(nestedPlan.protectedRo.includes(fs.realpathSync(workerPinDir)), true, "_leaf-mount-pin must be protected RO");
			assert.equal(nestedPlan.protectedRo.includes(fs.realpathSync(workerLogPinDir)), true, "log _leaf-mount-pin must be protected RO");

			// Git hygiene checks: check-ref-format, fsck --full --strict, branch -a, show-ref
			execFileSync("git", ["check-ref-format", `refs/heads/leaf/worker-active/${LEAF_MOUNT_PIN_DIRNAME}`], { cwd: mainRepo });
			execFileSync("git", ["fsck", "--full", "--strict"], { cwd: mainRepo });
			const branchOut = execFileSync("git", ["branch", "-a"], { cwd: mainRepo, encoding: "utf8" });
			const showRefOut = execFileSync("git", ["show-ref"], { cwd: mainRepo, encoding: "utf8" });
			assert.equal(branchOut.includes(LEAF_MOUNT_PIN_DIRNAME), false, `git branch -a must omit ${LEAF_MOUNT_PIN_DIRNAME}`);
			assert.equal(showRefOut.includes(LEAF_MOUNT_PIN_DIRNAME), false, `git show-ref must omit ${LEAF_MOUNT_PIN_DIRNAME}`);

			// Reject branch colliding with LEAF_MOUNT_PIN_DIRNAME (fail-closed)
			const wtBadPin = path.join(tmp, "wt-bad-pin");
			execFileSync("git", ["worktree", "add", "-q", "-b", `leaf/bad/${LEAF_MOUNT_PIN_DIRNAME}`, wtBadPin], { cwd: mainRepo });
			const badPinPlan = planGitWorktreeBinds({
				realWorktreeRoot: fs.realpathSync(wtBadPin),
				hostHomeDir: hostHome,
				isWritable: true,
				allowGitConfig: false,
				systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
			});
			assert.equal(
				badPinPlan.rwBinds.some((p) => p.includes(path.join("refs", "heads"))),
				false,
				"branch colliding with _leaf-mount-pin must fail closed (never mount refs/heads RW)",
			);
			execFileSync("git", ["worktree", "remove", "--force", wtBadPin], { cwd: mainRepo });
			execFileSync("git", ["branch", "-D", `leaf/bad/${LEAF_MOUNT_PIN_DIRNAME}`], { cwd: mainRepo });

			// Fail-closed when `_leaf-mount-pin` is replaced with a symlink
			const wtSymTest = path.join(tmp, "wt-sym-pin");
			execFileSync("git", ["worktree", "add", "-q", "-b", "leaf/symns/head", wtSymTest], { cwd: mainRepo });
			const symNsDir = path.join(leafRefsDir, "symns");
			const symPinPath = path.join(symNsDir, LEAF_MOUNT_PIN_DIRNAME);
			await fsp.symlink(tmp, symPinPath);
			const symPinPlan = planGitWorktreeBinds({
				realWorktreeRoot: fs.realpathSync(wtSymTest),
				hostHomeDir: hostHome,
				isWritable: true,
				allowGitConfig: false,
				systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
			});
			assert.equal(
				symPinPlan.rwBinds.includes(fs.realpathSync(symNsDir)),
				false,
				"symlinked _leaf-mount-pin must fail closed",
			);
			await fsp.unlink(symPinPath);
			execFileSync("git", ["worktree", "remove", "--force", wtSymTest], { cwd: mainRepo });
			execFileSync("git", ["branch", "-D", "leaf/symns/head"], { cwd: mainRepo });

			// Live bwrap mid-flight `git pack-refs --all --prune` + `git branch -D` survival
			const bwrapBin = tryResolveLiveBwrap();
			if (bwrapBin) {
				const wtNestedReal = fs.realpathSync(wtNested);
				await fsp.writeFile(path.join(wtNestedReal, "pre.txt"), "pre\n");
				execFileSync("git", ["add", "pre.txt"], { cwd: wtNestedReal });
				execFileSync("git", ["commit", "-q", "-m", "pre-commit"], { cwd: wtNestedReal });

				const workerRefsInoBefore = fs.statSync(workerRefsDir).ino;
				const workerLogsInoBefore = fs.statSync(workerLogsDir).ino;
				const mainRefPath = path.join(refsHeadsDir, "main");
				const sibARefAbs = path.join(leafRefsDir, "sib-a", "head");
				const script = [
					"set -eu",
					// Phase 1 (before host branch -D / pack-refs): sibling ref, main, and mount-pin are all RO
					`if printf 'bad\\n' > ${JSON.stringify(sibARefAbs)} 2>/dev/null; then echo FAIL_WRITE_SIB_PRE; exit 10; fi`,
					`if printf 'bad\\n' > ${JSON.stringify(mainRefPath)} 2>/dev/null; then echo FAIL_WRITE_MAIN_PRE; exit 11; fi`,
					`if rmdir ${JSON.stringify(workerPinDir)} 2>/dev/null; then echo FAIL_RMDIR_PIN_PRE; exit 12; fi`,
					"echo READY_BRANCH_D",
					"read -r STEP1",
					// Phase 2 (after host `git branch -D leaf/disposable/head`): commit succeeds AND sibling ref / main / mount-pin stay RO
					"printf 'after-branch-d\\n' > step1.txt",
					"git add step1.txt",
					"git commit -q -m 'survived branch -D'",
					`if printf 'bad\\n' > ${JSON.stringify(sibARefAbs)} 2>/dev/null; then echo FAIL_WRITE_SIB_AFTER_D; exit 13; fi`,
					`if rmdir ${JSON.stringify(workerPinDir)} 2>/dev/null; then echo FAIL_RMDIR_PIN_AFTER_D; exit 14; fi`,
					"echo READY_PACK_REFS",
					"read -r STEP2",
					// Phase 3 (after host `git pack-refs --all --prune`): commit STILL succeeds AND main / mount-pin stay RO/non-removable
					"printf 'survived\\n' > midflight.txt",
					"git add midflight.txt",
					"git commit -q -m 'mid-flight survival'",
					`if rmdir ${JSON.stringify(workerPinDir)} 2>/dev/null; then echo FAIL_RMDIR_PIN; exit 15; fi`,
					`if touch ${JSON.stringify(path.join(workerPinDir, "escape"))} 2>/dev/null; then echo FAIL_WRITE_PIN; exit 16; fi`,
					`if rmdir ${JSON.stringify(workerLogPinDir)} 2>/dev/null; then echo FAIL_RMDIR_LOG_PIN; exit 17; fi`,
					`if printf 'bad\\n' > ${JSON.stringify(mainRefPath)} 2>/dev/null; then echo FAIL_WRITE_MAIN; exit 18; fi`,
					"echo ALL_OK",
				].join("\n");

				const spec = buildBwrapArgs({
					bwrapBin,
					command: "/bin/sh",
					args: ["-c", script],
					cwd: wtNestedReal,
					policy: { worktreeRoot: wtNestedReal, writeScope: ["."] },
					env: { PATH: process.env.PATH, HOME: hostHome },
					hostEnv: {},
					hostHomeDir: hostHome,
				});

				const child = spawn(spec.bin, [...spec.args], {
					env: spec.env,
					stdio: ["pipe", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });

				const waitForMarker = (marker: string): Promise<void> =>
					new Promise<void>((resolve, reject) => {
						if (stdout.includes(marker)) {
							resolve();
							return;
						}
						const onData = (chunk: Buffer) => {
							stdout += chunk.toString("utf8");
							if (stdout.includes(marker)) {
								child.stdout.off("data", onData);
								resolve();
							}
						};
						child.stdout.on("data", onData);
						child.once("exit", (code) => {
							if (!stdout.includes(marker)) {
								reject(new Error(`bwrap exited early (${code}) waiting for ${marker}: stdout=${stdout} stderr=${stderr}`));
							}
						});
					});

				await waitForMarker("READY_BRANCH_D\n");

				// Phase 2: host deletes sibling branch while bwrap worker namespace is LIVE
				execFileSync("git", ["branch", "-D", "leaf/disposable/head"], { cwd: mainRepo });
				assert.equal(fs.statSync(workerRefsDir).ino, workerRefsInoBefore, ".git/refs/heads/leaf/worker-active inode MUST stay unchanged after branch -D");
				assert.equal(fs.statSync(workerLogsDir).ino, workerLogsInoBefore, ".git/logs/refs/heads/leaf/worker-active inode MUST stay unchanged after branch -D");

				child.stdin.write("GO1\n");
				await waitForMarker("READY_PACK_REFS\n");

				// Phase 3: host runs pack-refs --all --prune while bwrap worker namespace is LIVE
				execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });
				assert.equal(fs.statSync(workerRefsDir).ino, workerRefsInoBefore, ".git/refs/heads/leaf/worker-active inode MUST stay unchanged after pack-refs --all --prune");
				assert.equal(fs.statSync(workerLogsDir).ino, workerLogsInoBefore, ".git/logs/refs/heads/leaf/worker-active inode MUST stay unchanged after pack-refs --all --prune");

				child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
				child.stdin.write("GO2\n");
				child.stdin.end();
				const exitCode = await new Promise<number | null>((resolve) => {
					child.once("close", (code) => resolve(code));
				});
				assert.equal(exitCode, 0, `live bwrap worker commit failed (code=${exitCode}): stdout=${stdout} stderr=${stderr}`);
				assert.ok(stdout.includes("ALL_OK"), `expected ALL_OK from live bwrap worker, got stdout=${stdout} stderr=${stderr}`);
				const lastSubject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: wtNestedReal, encoding: "utf8" }).trim();
				assert.equal(lastSubject, "mid-flight survival");
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("(F-02): buildBwrapArgs blocks and masks global LEAF_TRACES_DIR for non-root Workers while keeping it RO-accessible for root", async () => {
		const tmp = await makeTempDirAsync("bwrap-f02-traces-");
		try {
			const wt = path.join(tmp, "wt");
			const fakeHome = path.join(tmp, "home");
			const dataDir = path.join(tmp, "data");
			const tracesDir = path.join(dataDir, "traces");
			fs.mkdirSync(wt, { recursive: true });
			fs.mkdirSync(fakeHome, { recursive: true });
			fs.mkdirSync(tracesDir, { recursive: true });
			const secretTrace = path.join(tracesDir, "ab", "secret.zst");
			fs.mkdirSync(path.dirname(secretTrace), { recursive: true });
			fs.writeFileSync(secretTrace, "cas-blob");
			const realTraces = fs.realpathSync(tracesDir);

			const workerSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
				env: {
					LEAF_ACTOR_KIND: "worker",
					LEAF_ACTOR_ID: "del-worker-blind",
					LEAF_TRACES_DIR: tracesDir,
				},
				hostHomeDir: fakeHome,
			});
			assert.equal(workerSpec.env.LEAF_TRACES_DIR, undefined, "worker LEAF_TRACES_DIR env must be deleted");
			assert.equal(extractRoSelfTargets(workerSpec.args).has(realTraces), false, "worker must NOT RO-bind LEAF_TRACES_DIR");
			assert.equal(new Set(extractMaskedTmpfsDirs(workerSpec.args)).has(realTraces), true, "worker MUST mask LEAF_TRACES_DIR with 0000 tmpfs");

			const rootSpec = buildBwrapArgs({
				bwrapBin: "/usr/bin/bwrap",
				command: "/bin/true",
				args: [],
				cwd: wt,
				policy: { worktreeRoot: wt, writeScope: ["."] },
				env: {
					LEAF_ACTOR_KIND: "root",
					LEAF_ACTOR_ID: "agent1",
					LEAF_TRACES_DIR: tracesDir,
				},
				hostHomeDir: fakeHome,
			});
			assert.equal(rootSpec.env.LEAF_TRACES_DIR, realTraces);
			assert.equal(extractRoSelfTargets(rootSpec.args).has(realTraces), true, "root keeps RO-bind on LEAF_TRACES_DIR");

			const liveBwrap = tryResolveLiveBwrap(tmp);
			if (liveBwrap) {
				const liveWorkerSpec = buildBwrapArgs({
					bwrapBin: liveBwrap,
					command: process.execPath,
					args: [
						"-e",
						`const fs = require("node:fs");
						let canList = false;
						try { fs.readdirSync(${JSON.stringify(realTraces)}); canList = true; } catch {}
						process.stdout.write(JSON.stringify({ envVal: process.env.LEAF_TRACES_DIR ?? null, canList }));`,
					],
					cwd: wt,
					policy: { worktreeRoot: wt, writeScope: ["."], roBinds: [dataDir] },
					env: {
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						LEAF_ACTOR_KIND: "worker",
						LEAF_ACTOR_ID: "del-worker-blind",
						LEAF_TRACES_DIR: tracesDir,
					},
					hostHomeDir: fakeHome,
				});
				const out = execFileSync(liveWorkerSpec.bin, liveWorkerSpec.args, {
					env: liveWorkerSpec.env,
					encoding: "utf8",
				});
				assert.deepEqual(JSON.parse(out), { envVal: null, canList: false });
			}
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

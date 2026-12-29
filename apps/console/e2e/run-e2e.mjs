#!/usr/bin/env node
/**
 * Console vNext — Full Real-Browser E2E Runner (L3 + Red Team + L4 Golden Pixelmatch)
 *
 * Usage:
 *   node e2e/run-e2e.mjs                  # Run L3 UX/geometry + Red-Team
 *   node e2e/run-e2e.mjs --legacy-golden  # Also verify all 8 v4 visual baselines
 *   node e2e/run-e2e.mjs --update-golden  # Refresh 8 golden PNG baselines under e2e/golden/
 *
 * Env:
 *   E2E_SKIP_BUILD=1         Skip `npm run build` if dist/ was just built
 *   E2E_FORCE_BUILD=1        Always run `npm run build` even when dist/index.html is newer than sources
 *   PLAYWRIGHT_MODULE        Optional path to playwright / playwright-core ESM entry
 *   PLAYWRIGHT_BROWSERS_PATH Optional path to Playwright browser binaries
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	closeBrowserWithTimeout,
	launchLocalChromium,
	resolveConsoleDistDir,
} from "../../../scripts/lib/playwright-resolver.ts";
import { createFixtureServer } from "./fixture-server.mjs";
import { runL3UxGeometrySuite } from "./l3-ux-geometry.mjs";
import { runL4GoldenSuite } from "./l4-golden.mjs";
import { runRedTeamSecuritySuite } from "./redteam-security.mjs";

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const CONSOLE_ROOT = path.resolve(import.meta.dirname, "..");
const WORKSPACE_ROOT = path.resolve(CONSOLE_ROOT, "..", "..");
const REPORT_PATH =
	process.env.E2E_REPORT_PATH?.trim() || path.join(os.tmpdir(), "leaf-console-e2e-verify-report.json");
function getLatestFileMtimeMs(targetPath) {
	let st;
	try {
		st = fs.statSync(targetPath);
	} catch {
		return 0;
	}
	if (st.isFile()) return st.mtimeMs;
	if (!st.isDirectory()) return 0;
	let latest = 0;
	const walk = (dir) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory() && (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git")) {
				continue;
			}
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				try {
					const mtime = fs.statSync(full).mtimeMs;
					if (mtime > latest) latest = mtime;
				} catch {
					// Ignore concurrently removed source files
				}
			}
		}
	};
	walk(targetPath);
	return latest;
}

export function isConsoleDistFresh({ consoleRoot = CONSOLE_ROOT, workspaceRoot = WORKSPACE_ROOT } = {}) {
	const distIndex = path.join(consoleRoot, "dist", "index.html");
	let distStat;
	try {
		distStat = fs.statSync(distIndex);
	} catch {
		return false;
	}
	if (!distStat.isFile() || distStat.size <= 0) return false;
	const latestSourceMtimeMs = Math.max(
		getLatestFileMtimeMs(path.join(consoleRoot, "src")),
		getLatestFileMtimeMs(path.join(consoleRoot, "index.html")),
		getLatestFileMtimeMs(path.join(workspaceRoot, "packages", "platform", "src")),
	);
	return distStat.mtimeMs > latestSourceMtimeMs;
}

export function ensureFreshBuild({
	consoleRoot = CONSOLE_ROOT,
	workspaceRoot = WORKSPACE_ROOT,
	env = process.env,
	buildFn = () => execFileSync("npm", ["run", "build"], { cwd: consoleRoot, stdio: "inherit" }),
} = {}) {
	const forceBuild = env.E2E_FORCE_BUILD === "1";
	const distDir = path.join(consoleRoot, "dist");
	const distIndex = path.join(distDir, "index.html");

	if (!forceBuild) {
		const resolvedDist = resolveConsoleDistDir(workspaceRoot);
		if (env.E2E_SKIP_BUILD === "1") {
			if (resolvedDist) {
				console.log(`[e2e] Using existing built Console dist: ${resolvedDist}`);
				return resolvedDist;
			}
			if (fs.existsSync(distIndex)) {
				console.log("[e2e] Using existing dist/ (E2E_SKIP_BUILD=1)");
				return distDir;
			}
		}
		if (isConsoleDistFresh({ consoleRoot, workspaceRoot })) {
			console.log("[e2e] Using fresh dist/ (index.html newer than console/platform sources; set E2E_FORCE_BUILD=1 to rebuild)");
			return distDir;
		}
		if (
			resolvedDist &&
			!fs.existsSync(path.join(consoleRoot, "node_modules")) &&
			!fs.existsSync(path.join(workspaceRoot, "node_modules"))
		) {
			console.log(`[e2e] Using existing built Console dist: ${resolvedDist}`);
			return resolvedDist;
		}
	}

	console.log("[e2e] Building latest dist/ via npm run build...");
	buildFn();
	return distDir;
}

async function main() {
	const args = new Set(process.argv.slice(2));
	const updateGolden = args.has("--update-golden");
	const runGolden = args.has("--legacy-golden") || updateGolden;
	const startedAt = Date.now();
	const distDir = ensureFreshBuild();

	const fixture = createFixtureServer({ distDir });
	const baseUrl = await fixture.start();
	console.log(`[e2e] Fixture server listening at ${baseUrl}`);

	let browser = null;
	let cleanupPromise = null;
	const cleanup = () => {
		if (cleanupPromise) return cleanupPromise;
		cleanupPromise = (async () => {
			if (browser) {
				const b = browser;
				browser = null;
				await closeBrowserWithTimeout(b, 4_000);
			}
			try {
				await fixture.stop();
			} catch {
				// ignore server close errors on shutdown
			}
		})();
		return cleanupPromise;
	};

	let signalHandled = false;
	const onSignal = (sig) => {
		if (signalHandled) return;
		signalHandled = true;
		console.error(`\n[e2e] Received ${sig}, shutting down browser & fixture server...`);
		const code = sig === "SIGINT" ? 130 : 143;
		void cleanup().finally(() => process.exit(code));
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	const report = {
		generatedAt: new Date().toISOString(),
		baseUrl,
		mode: updateGolden ? "update-golden" : "verify",
		status: "FAIL",
		totalMs: 0,
		summary: {
			totalCases: 0,
			passed: 0,
			failed: 0,
			consoleErrors: 0,
			pageErrors: 0,
			goldenScreenshots: 0,
		},
		geometry: {},
		suites: {
			l3: [],
			redteam: [],
			l4: [],
		},
		screenshots: [],
		errors: [],
	};

	try {
		const launched = await launchLocalChromium({ headless: true, repoRoot: WORKSPACE_ROOT });
		browser = launched.browser;
		console.log(`[e2e] Chromium ${browser.version()} (${launched.chromium.executablePath ?? "default"})`);

		if (!updateGolden) {
			console.log("\n[1/2] Running L3 UX & Geometry Suite...");
			fixture.resetState();
			const l3Out = await runL3UxGeometrySuite(browser, baseUrl);
			report.suites.l3 = Array.isArray(l3Out) ? l3Out : l3Out.results;
			if (!Array.isArray(l3Out)) {
				report.geometry = l3Out.geometry ?? {};
				report.summary.consoleErrors += (l3Out.consoleErrors ?? []).length;
				report.summary.pageErrors += (l3Out.pageErrors ?? []).length;
			}

			console.log("\n[2/2] Running Red-Team Security Suite (RT-G14..G18 + RT-XSS + FrameHost)...");
			fixture.resetState();
			const rtOut = await runRedTeamSecuritySuite(browser, baseUrl);
			const rtResults = Array.isArray(rtOut) ? rtOut : rtOut.results;
			report.suites.redteam = rtResults;
			if (!Array.isArray(rtOut)) {
				report.summary.consoleErrors += (rtOut.consoleErrors ?? []).length;
				report.summary.pageErrors += (rtOut.pageErrors ?? []).length;
			}
		}

		if (runGolden) {
			console.log(
				updateGolden
					? "\n[L4] Updating 8 Golden Visual Baselines under e2e/golden/..."
					: "\n[L4] Verifying Console v4 visual baselines via pixelmatch...",
			);
			fixture.resetState();
			const l4Out = await runL4GoldenSuite(browser, baseUrl, { updateGolden });
			report.suites.l4 = l4Out.results;
			report.screenshots.push(...l4Out.screenshots);
			report.summary.consoleErrors += (l4Out.consoleErrors ?? []).length;
			report.summary.pageErrors += (l4Out.pageErrors ?? []).length;
		}

		const allCases = [...report.suites.l3, ...report.suites.redteam, ...report.suites.l4];
		report.summary.totalCases = allCases.length;
		report.summary.passed = allCases.filter((c) => c.status === "PASS").length;
		report.summary.failed = allCases.filter((c) => c.status !== "PASS").length;
		report.summary.goldenScreenshots = report.screenshots.length;
		const expectedShots = runGolden ? 8 : 0;
		report.status =
			report.summary.failed === 0 &&
			report.summary.consoleErrors === 0 &&
			report.summary.pageErrors === 0 &&
			(!runGolden || report.suites.l4.length === 8) &&
			report.summary.goldenScreenshots >= expectedShots
				? "PASS"
				: "FAIL";
	} catch (err) {
		report.errors.push(String(err?.stack ?? err).replaceAll(WORKSPACE_ROOT, "<repo>"));
		report.status = "FAIL";
		throw err;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		report.totalMs = Date.now() - startedAt;
		fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
		fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
		await cleanup();
	}

	console.log(
		`\n[e2e] ${report.status} — ${report.summary.passed}/${report.summary.totalCases} cases passed, ` +
			`${report.summary.goldenScreenshots} screenshots, ` +
			`${report.summary.consoleErrors} console errors, ${report.summary.pageErrors} page errors (${report.totalMs}ms)`,
	);
	console.log(`[e2e] Report written to ${path.relative(CONSOLE_ROOT, REPORT_PATH)}`);

	if (report.status !== "PASS") {
		process.exit(1);
	}
}

function isDirectEntry() {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF_SCRIPT_PATH);
	} catch {
		return false;
	}
}

if (isDirectEntry()) {
	main().catch((err) => {
		console.error("\n[e2e] FAILED:", err);
		process.exit(1);
	});
}

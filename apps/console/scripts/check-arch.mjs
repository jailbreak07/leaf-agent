#!/usr/bin/env node
/**
 * Console vNext — 6 Mechanical Architecture Guardrails (scripts/check-arch.mjs)
 *
 * Usage: node scripts/check-arch.mjs [rootDir]
 * Exit 0 on pass, 1 on any guardrail violation.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = path.resolve(process.argv[2] || process.cwd());

const BLACKLISTED_EXACT = new Set([
	"@tanstack/react-query",
	"zustand",
	"redux",
	"@reduxjs/toolkit",
	"mobx",
	"jotai",
	"dexie",
	"idb",
	"sql.js",
	"@sqlite.org/sqlite-wasm",
	"cmdk",
	"styled-components",
	"lodash",
]);
const BLACKLISTED_PREFIXES = ["@radix-ui/", "@emotion/"];
const FORBIDDEN_FEATURE_FILES = new Set(["deps.ts", "deps.tsx", "adapters.ts", "adapters.tsx", "slot.ts", "slot.tsx"]);

// Total LOC is an informational cohesion signal. It must not encourage manual
// minification, so this generous reference is deliberately not a hard gate.
const MAX_TOTAL_SRC_LOC = 41_000;
const MAX_FILE_LOC = 400;
const SOFT_WATERMARK_FILE_LOC = 800;
const MAX_LINE_LENGTH = 360;
const MAX_APP_LOC = 250;
const MAX_BASE_CSS_LOC = 300;
const MAX_CSS_RAW_BYTES = 35 * 1024;
const MAX_CSS_GZIP_BYTES = 10 * 1024;
const MAX_DIST_BYTES = 700 * 1024;

const errors = [];
const infos = [];

function walk(dir, acc = []) {
	if (!fs.existsSync(dir)) return acc;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			walk(full, acc);
		} else {
			acc.push(full);
		}
	}
	return acc;
}

function rel(file) {
	return path.relative(ROOT, file).split(path.sep).join("/");
}

function countLines(text) {
	if (!text) return 0;
	return text.split("\n").length;
}

function layerOf(relPath) {
	if (relPath.startsWith("src/core/")) return { layer: "core", feature: null };
	if (relPath.startsWith("src/data/")) return { layer: "data", feature: null };
	if (relPath.startsWith("src/ui/")) return { layer: "ui", feature: null };
	if (relPath.startsWith("src/app/")) return { layer: "app", feature: null };
	const m = /^src\/features\/([^/]+)\//.exec(relPath);
	if (m) return { layer: "feature", feature: m[1] };
	return null;
}

function resolveImportTarget(fromRel, specifier) {
	if (specifier.startsWith("@/")) {
		return `src/${specifier.slice(2)}`;
	}
	if (specifier.startsWith(".")) {
		const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
		return joined;
	}
	return null;
}

const ALLOWED_LAYERS = {
	core: new Set(["core"]),
	data: new Set(["core", "data"]),
	ui: new Set(["core", "ui"]),
	feature: new Set(["core", "data", "ui", "feature"]),
	app: new Set(["core", "data", "ui", "feature", "app"]),
};

// Known Tailwind v4 utility / variant token heuristic for static className checks.
const TW_TOKEN =
	/^(?:[a-z0-9-]+:)*(?:!)?(?:-)?(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|hidden|contents|flow-root|static|fixed|absolute|relative|sticky|visible|invisible|collapse|isolate|container|prose|sr-only|not-sr-only|truncate|antialiased|subpixel-antialiased|italic|not-italic|underline|overline|line-through|no-underline|uppercase|lowercase|capitalize|normal-case|tabular-nums|oldstyle-nums|lining-nums|proportional-nums|diagonal-fractions|stacked-fractions|break-normal|break-words|break-all|break-keep|whitespace-[a-z-]+|text-|font-|leading-|tracking-|align-|bg-|from-|via-|to-|border|rounded|ring|outline|shadow|opacity-|mix-blend-|blur|brightness-|contrast-|grayscale|hue-rotate-|invert|saturate-|sepia|backdrop-|transition|duration-|ease-|delay-|animate-|scale-|rotate-|translate-|skew-|origin-|accent-|appearance-|cursor-|caret-|pointer-events-|resize|scroll-|snap-|touch-|select-|will-change-|fill-|stroke-|w-|min-w-|max-w-|h-|min-h-|max-h-|size-|p-|px-|py-|pt-|pr-|pb-|pl-|ps-|pe-|m-|mx-|my-|mt-|mr-|mb-|ml-|ms-|me-|space-|gap-|inset|top-|right-|bottom-|left-|start-|end-|z-|order-|col-|row-|grid-|auto-cols-|auto-rows-|justify-|content-|items-|self-|place-|flex-|grow|shrink|basis-|float-|clear-|object-|overflow-|overscroll-|box-|aspect-|columns-|break-|divide-|list-|decoration-|underline-offset-|indent-|hyphens-|line-clamp-|aspect-|group|peer|\[.+\])/;

function checkPackageAndVite() {
	const pkgPath = path.join(ROOT, "package.json");
	if (!fs.existsSync(pkgPath)) {
		errors.push("[gate-5] package.json is missing.");
		return;
	}
	const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
	const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
	for (const dep of Object.keys(allDeps)) {
		if (BLACKLISTED_EXACT.has(dep) || BLACKLISTED_PREFIXES.some((p) => dep.startsWith(p))) {
			errors.push(`[gate-5] Blacklisted dependency detected in package.json: ${dep}`);
		}
	}
	const vitePath = path.join(ROOT, "vite.config.ts");
	if (fs.existsSync(vitePath)) {
		const viteSrc = fs.readFileSync(vitePath, "utf8");
		if (!viteSrc.includes("babel-plugin-react-compiler")) {
			errors.push("[gate-5] vite.config.ts must enable babel-plugin-react-compiler.");
		}
	}
}

function checkSourceFiles() {
	const srcDir = path.join(ROOT, "src");
	if (!fs.existsSync(srcDir)) {
		errors.push("[gate-1] src/ directory is missing.");
		return { declaredCssClasses: new Set(), tsxFiles: [] };
	}

	const allFiles = walk(srcDir);
	let totalSrcLoc = 0;
	let appLoc = 0;
	const cssFiles = [];
	const tsxFiles = [];

	const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
	const hexColorRe = /#[0-9a-fA-F]{3,8}\b/g;

	for (const file of allFiles) {
		const r = rel(file);
		const ext = path.extname(file);
		if (![".ts", ".tsx", ".css"].includes(ext)) continue;

		const content = fs.readFileSync(file, "utf8");
		const lines = countLines(content);
		totalSrcLoc += lines;

		if (ext === ".css") {
			cssFiles.push({ file, rel: r, content, lines });
			continue;
		}
		if (ext === ".tsx") {
			tsxFiles.push({ file, rel: r, content });
		}
		const longestLine = Math.max(...content.split("\n").map((line) => line.length));
		if (longestLine > MAX_LINE_LENGTH) {
			errors.push(
				`[gate-6] Line exceeds ${MAX_LINE_LENGTH} characters: ${r} (${longestLine} chars) — format the source instead of hand-minifying it`,
			);
		}

		// Gate 6: Non-blocking cohesion watermark aligned with root scripts/run-ratchets.mjs
		if (lines > SOFT_WATERMARK_FILE_LOC) {
			infos.push(
				`[ARCH-COHESION-HINT] ${r} (${lines} LOC > ${SOFT_WATERMARK_FILE_LOC} soft watermark): evaluate single-responsibility cohesion vs multi-responsibility bloat`,
			);
		} else if (lines > MAX_FILE_LOC) {
			// Soft metric: single file LOC observation (never hard-fails)
			infos.push(`[metrics] File exceeds soft ${MAX_FILE_LOC} LOC guideline: ${r} (${lines} LOC)`);
		}

		const meta = layerOf(r);
		if (meta?.layer === "app") {
			appLoc += lines;
		}

		// Gate 2: Anti-passthrough glue files in src/features/*/
		if (meta?.layer === "feature" && FORBIDDEN_FEATURE_FILES.has(path.basename(file))) {
			errors.push(`[gate-2] Forbidden passthrough glue file in feature: ${r}`);
		}

		// Gate 1: No bare <iframe> outside src/ui/frame/FrameHost.tsx
		if (ext === ".tsx" && r !== "src/ui/frame/FrameHost.tsx" && /<iframe\b/.test(content)) {
			errors.push(`[gate-1] Bare <iframe> is forbidden outside src/ui/frame/FrameHost.tsx: ${r}`);
		}

		// Gate 1: No setInterval in src/features/
		if (meta?.layer === "feature" && /\bsetInterval\s*\(/.test(content)) {
			errors.push(`[gate-1] setInterval is forbidden in src/features/: ${r}`);
		}

		// Gate 5: No hardcoded #hex color literals in TS/TSX (strip line comments)
		const codeNoComments = content.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
		for (const m of codeNoComments.matchAll(hexColorRe)) {
			// Ignore URL fragments like #L10 or #pi-ref or hex escapes inside regex
			const idx = m.index ?? 0;
			const before = codeNoComments.slice(Math.max(0, idx - 12), idx);
			if (before.endsWith("#") || /\/[^/\n]*$/.test(before)) continue;
			const token = m[0];
			if (token.length === 4 || token.length === 7 || token.length === 9) {
				errors.push(`[gate-5] Hardcoded hex color literal ${token} in ${r}`);
				break;
			}
		}

		// Gate 1: Unidirectional layer boundaries + no cross-feature imports + no React in core
		if (meta) {
			importRe.lastIndex = 0;
			for (let m = importRe.exec(content); m; m = importRe.exec(content)) {
				const spec = m[1] || m[2];
				if (!spec) continue;
				if (meta.layer === "core" && (spec === "react" || spec === "react-dom" || spec.startsWith("react/"))) {
					errors.push(`[gate-1] Layer 0 (src/core) cannot import ${spec}: ${r}`);
					continue;
				}
				const targetRel = resolveImportTarget(r, spec);
				if (!targetRel) continue;
				const targetMeta = layerOf(targetRel);
				if (!targetMeta) continue;
				if (!ALLOWED_LAYERS[meta.layer].has(targetMeta.layer)) {
					errors.push(`[gate-1] Forbidden layer import (${meta.layer} -> ${targetMeta.layer}): ${r} imports ${spec}`);
				} else if (meta.layer === "feature" && targetMeta.layer === "feature" && meta.feature !== targetMeta.feature) {
					errors.push(
						`[gate-1] Cross-feature import forbidden (${meta.feature} -> ${targetMeta.feature}): ${r} imports ${spec}`,
					);
				}
			}
		}
	}

	if (totalSrcLoc > MAX_TOTAL_SRC_LOC) {
		infos.push(`[metrics] Total src/ LOC exceeds soft cohesion reference ${MAX_TOTAL_SRC_LOC}: ${totalSrcLoc} LOC`);
	}
	if (appLoc > MAX_APP_LOC) {
		infos.push(`[metrics] src/app/ LOC exceeds soft ${MAX_APP_LOC} guideline: ${appLoc} LOC`);
	}

	// Gate 3 & 5: CSS files
	const stylesDir = path.join(ROOT, "src/styles");
	const declaredCssClasses = new Set();
	if (cssFiles.length > 3) {
		errors.push(`[gate-5] At most 3 CSS files allowed in src/, found ${cssFiles.length}`);
	}
	if (!fs.existsSync(stylesDir)) {
		infos.push("[info] src/styles/ not present yet (W2 pending) — skipping CSS & dead-class checks.");
	} else {
		if (!["base.css", "skin-theme.css"].every(name => cssFiles.some(c => c.rel === `src/styles/${name}`)) ||
			cssFiles.some(c => !/^src\/styles\/(base|skin-theme|components)\.css$/.test(c.rel))) {
			errors.push(`[gate-5] src/styles/ present: expected base.css + skin-theme.css with optional components.css, found ${cssFiles.length}`);
		}
		for (const c of cssFiles) {
			if (c.rel === "src/styles/base.css" && c.lines > MAX_BASE_CSS_LOC) {
				infos.push(`[metrics] src/styles/base.css exceeds soft ${MAX_BASE_CSS_LOC} LOC guideline (${c.lines} LOC)`);
			}
			if (c.rel !== "src/styles/skin-theme.css") {
				const noComments = c.content.replace(/\/\*[\s\S]*?\*\//g, "");
				const hexMatch = /#[0-9a-fA-F]{3,8}\b/.exec(noComments);
				if (hexMatch) {
					errors.push(`[gate-5] Hardcoded hex color ${hexMatch[0]} in ${c.rel} (only skin-theme.css may define hex)`);
				}
			}
			for (const m of c.content.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
				declaredCssClasses.add(m[1]);
			}
		}

		// Gate 3: Zero dead static class names in TSX
		const classAttrRe = /className\s*=\s*"([^"]+)"/g;
		for (const t of tsxFiles) {
			for (const m of t.content.matchAll(classAttrRe)) {
				for (const tok of m[1].trim().split(/\s+/)) {
					if (!tok) continue;
					if (declaredCssClasses.has(tok) || TW_TOKEN.test(tok.replace(/^@(?:max-)?\[\d+px\]:/, ""))) continue;
					errors.push(`[gate-3] Dead/undeclared className "${tok}" in ${t.rel}`);
				}
			}
		}
	}

	infos.push(
		`[metrics] src/ total LOC: ${totalSrcLoc} (soft cohesion ref ${MAX_TOTAL_SRC_LOC}), src/app/ LOC: ${appLoc} (soft ref ${MAX_APP_LOC}), files: ${allFiles.length}`,
	);
	return { declaredCssClasses, tsxFiles };
}

function checkDistBudget() {
	const distDir = path.join(ROOT, "dist");
	if (!fs.existsSync(distDir)) {
		infos.push("[info] dist/ not present yet — skipping built CSS & bundle size checks.");
		return;
	}
	const distFiles = walk(distDir);
	let totalBytes = 0;
	let cssRawBytes = 0;
	let cssGzipBytes = 0;
	let cssCount = 0;

	for (const f of distFiles) {
		const buf = fs.readFileSync(f);
		totalBytes += buf.length;
		if (f.endsWith(".css")) {
			cssCount++;
			cssRawBytes += buf.length;
			cssGzipBytes += zlib.gzipSync(buf).length;
		}
	}

	if (cssCount === 0 || cssRawBytes === 0) {
		errors.push("[gate-3] dist/ contains no non-empty CSS assets.");
	}
	infos.push(
		`[metrics] dist/ total: ${(totalBytes / 1024).toFixed(2)} KB (soft ref ${MAX_DIST_BYTES / 1024} KB), CSS raw: ${(cssRawBytes / 1024).toFixed(2)} KB (soft ref ${MAX_CSS_RAW_BYTES / 1024} KB), CSS gzip: ${(cssGzipBytes / 1024).toFixed(2)} KB (soft ref ${MAX_CSS_GZIP_BYTES / 1024} KB)`,
	);
}

function checkKnip() {
	const knipConfig = path.join(ROOT, "knip.json");
	if (!fs.existsSync(knipConfig)) {
		errors.push("[gate-4] knip.json is missing.");
		return;
	}
	try {
		JSON.parse(fs.readFileSync(knipConfig, "utf8"));
	} catch (e) {
		errors.push(`[gate-4] knip.json is invalid JSON: ${e.message}`);
		return;
	}

	const appMain = path.join(ROOT, "src/app/main.tsx");
	if (!fs.existsSync(appMain)) {
		infos.push("[info] src/app/main.tsx not present yet (W2 pending) — skipping knip dead-export scan.");
		return;
	}

	const workspace = path.resolve(ROOT, "../..");
	const knipBin = path.join(workspace, "node_modules/knip/bin/knip.js");
	try {
		execFileSync(process.execPath, [knipBin, "--config", knipConfig, "--workspace", "apps/console", "--no-progress"], {
			cwd: workspace, stdio: "pipe",
		});
	} catch (e) {
		const out = (e.stdout?.toString() || "") + (e.stderr?.toString() || "");
		errors.push(`[gate-4] knip detected dead code/exports:\n${out.trim()}`);
	}
}

checkPackageAndVite();
checkSourceFiles();
checkDistBudget();
checkKnip();

for (const line of infos) {
	console.log(line);
}

if (errors.length > 0) {
	console.error(`\ncheck:arch FAILED (${errors.length} violation${errors.length === 1 ? "" : "s"}):`);
	for (const err of errors) {
		console.error(`  - ${err}`);
	}
	process.exit(1);
}

console.log("check:arch PASSED (0 violations).");

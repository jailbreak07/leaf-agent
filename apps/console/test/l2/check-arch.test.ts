import { execFileSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

interface BuildConsoleVerifierModule {
	MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES: number;
	verifyConsoleFirstScreenBuild: (consoleDir?: string) => {
		entryFile: string;
		entryRawBytes: number;
		entryBrotliBytes: number;
		initialPreloadBrotliBytes: number;
		preloadedJs: string[];
		firstScreenClosureJs: string[];
	};
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CHECK_SCRIPT = path.join(REPO_ROOT, "scripts/check-arch.mjs");
const RUN_REAL_CHECK_ARCH = ["1", "true"].includes(
	process.env.LEAF_RUN_CHECK_ARCH_IN_VITEST?.trim().toLowerCase() ?? "",
);

const tempDirs: string[] = [];

function makeSandboxRepo(files: Record<string, string>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cvn-arch-test-"));
	tempDirs.push(dir);

	const defaults: Record<string, string> = {
		"package.json": JSON.stringify(
			{
				name: "sandbox",
				dependencies: { react: "^19.1.0" },
				devDependencies: { vite: "^6.3.5" },
			},
			null,
			2,
		),
		"vite.config.ts": 'export default { plugins: ["babel-plugin-react-compiler"] };\n',
		"knip.json": JSON.stringify({ entry: ["src/app/main.tsx"] }),
		"src/core/ok.ts": "export const ok = 1;\n",
	};

	for (const [relPath, content] of Object.entries({ ...defaults, ...files })) {
		const full = path.join(dir, relPath);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
	return dir;
}

function runCheckArch(targetDir: string): { ok: boolean; output: string } {
	try {
		const stdout = execFileSync(process.execPath, [CHECK_SCRIPT, targetDir], {
			encoding: "utf8",
			stdio: "pipe",
		});
		return { ok: true, output: stdout };
	} catch (err) {
		const e = err as { stdout?: string; stderr?: string };
		return { ok: false, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}` };
	}
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop()!;
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("L2 architecture guardrail self-tests (scripts/check-arch.mjs)", () => {
	it("passes on the real console-vnext W1 workspace when explicitly enabled", { timeout: 60_000 }, () => {
		// CI runs `npm --prefix apps/console run check:arch` as its own gate. Keep
		// normal Vitest runs focused on the pure sandbox rule checks and make the
		// full-repository ESLint + Knip scan opt-in for local investigations.
		if (!RUN_REAL_CHECK_ARCH) return;
		const res = runCheckArch(REPO_ROOT);
		expect(res.ok).toBe(true);
		expect(res.output).toContain("check:arch PASSED");
	});

	it("blocks blacklisted dependencies in package.json", () => {
		const dir = makeSandboxRepo({
			"package.json": JSON.stringify({
				name: "bad-deps",
				dependencies: {
					react: "^19.1.0",
					zustand: "^5.0.0",
					"@tanstack/react-query": "^5.0.0",
					"@radix-ui/react-dialog": "^1.0.0",
				},
			}),
		});
		const res = runCheckArch(dir);
		expect(res.ok).toBe(false);
		expect(res.output).toContain("Blacklisted dependency detected in package.json: zustand");
		expect(res.output).toContain("@tanstack/react-query");
		expect(res.output).toContain("@radix-ui/react-dialog");
	});

	it("reports files exceeding 400 LOC as soft [metrics] without failing", () => {
		const oversized = Array.from({ length: 405 }, (_, i) => `export const v${i} = ${i};`).join("\n");
		const dir = makeSandboxRepo({
			"src/core/huge.ts": oversized,
		});
		const res = runCheckArch(dir);
		expect(res.ok).toBe(true);
		expect(res.output).toContain("[metrics] File exceeds soft 400 LOC guideline: src/core/huge.ts");
	});

	it("reports files exceeding the 800 LOC cohesion watermark as [ARCH-COHESION-HINT] without failing", () => {
		const cohesive = Array.from({ length: 805 }, (_, i) => `export const v${i} = ${i};`).join("\n");
		const dir = makeSandboxRepo({
			"src/core/cohesive-store.ts": cohesive,
		});
		const res = runCheckArch(dir);
		expect(res.ok).toBe(true);
		expect(res.output).toContain("[ARCH-COHESION-HINT] src/core/cohesive-store.ts (805 LOC > 800 soft watermark)");
	});

	it("blocks all lines exceeding 360 characters while keeping total src/ LOC as a soft cohesion reference", () => {
		const minifiedLine = `export const cramped = "${"x".repeat(380)}";\n`;
		const badDir = makeSandboxRepo({
			"src/core/minified.ts": minifiedLine,
		});
		const badRes = runCheckArch(badDir);
		expect(badRes.ok).toBe(false);
		expect(badRes.output).toContain("Line exceeds 360 characters: src/core/minified.ts");

		const chunk = Array.from({ length: 750 }, (_, i) => `export const v${i} = ${i};`).join("\n");
		const files: Record<string, string> = {};
		for (let i = 0; i < 55; i += 1) {
			files[`src/core/chunk-${i}.ts`] = chunk;
		}
		const softDir = makeSandboxRepo(files);
		const softRes = runCheckArch(softDir);
		expect(softRes.ok).toBe(true);
		expect(softRes.output).toContain("[metrics] Total src/ LOC exceeds soft cohesion reference 41000:");
	});

	it("blocks cross-feature imports", () => {
		const dir = makeSandboxRepo({
			"src/features/workbench/index.ts": "export const w = 1;\n",
			"src/features/issue/view.ts": 'import { w } from "../workbench/index.ts";\nexport const x = w;\n',
		});
		const res = runCheckArch(dir);
		expect(res.ok).toBe(false);
		expect(res.output).toContain("Cross-feature import forbidden (issue -> workbench)");
	});

	it("blocks shadow passthrough glue files (deps.ts, adapters.ts, slot.tsx) in src/features/*/", () => {
		const dir = makeSandboxRepo({
			"src/features/issue/deps.ts": "export const d = 1;\n",
			"src/features/chat/adapters.ts": "export const a = 1;\n",
			"src/features/workbench/slot.tsx": "export const S = () => null;\n",
		});
		const res = runCheckArch(dir);
		expect(res.ok).toBe(false);
		expect(res.output).toContain("Forbidden passthrough glue file in feature: src/features/issue/deps.ts");
		expect(res.output).toContain("Forbidden passthrough glue file in feature: src/features/chat/adapters.ts");
		expect(res.output).toContain("Forbidden passthrough glue file in feature: src/features/workbench/slot.tsx");
	});

	it("blocks bare <iframe> outside FrameHost.tsx, setInterval in features, and dead CSS class names", () => {
		const dir = makeSandboxRepo({
			"src/styles/skin-theme.css": ".skin-leaf { color: #111111; }\n",
			"src/styles/base.css": ".known-class { display: block; }\n",
			"src/features/issue/bad.tsx": [
				"export function Bad() {",
				"  setInterval(() => {}, 1000);",
				'  return <iframe className="known-class ghost-dead-class" src="about:blank" />;',
				"}",
			].join("\n"),
		});
		const res = runCheckArch(dir);
		expect(res.ok).toBe(false);
		expect(res.output).toContain("Bare <iframe> is forbidden");
		expect(res.output).toContain("setInterval is forbidden in src/features/");
		expect(res.output).toContain('Dead/undeclared className "ghost-dead-class"');
	});

	it("verifies built dist/index.html preloads only first-screen roots within the total initial-load budget", async () => {
		const buildScriptUrl = pathToFileURL(path.resolve(REPO_ROOT, "../../scripts/build-console.mjs")).href;
		const { MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES, verifyConsoleFirstScreenBuild } = (await import(
			buildScriptUrl
		)) as BuildConsoleVerifierModule;
		const distIndex = path.join(REPO_ROOT, "dist/index.html");
		if (fs.existsSync(distIndex)) {
			const summary = verifyConsoleFirstScreenBuild(REPO_ROOT);
			expect(summary.initialPreloadBrotliBytes).toBeLessThan(MAX_CONSOLE_INITIAL_LOAD_BROTLI_Q4_BYTES);
			expect(summary.preloadedJs.some((f: string) => f.startsWith("ChatPane-"))).toBe(true);
			expect(summary.preloadedJs.some((f: string) => f.startsWith("TopBar-"))).toBe(true);
			// The resolver is now a tiny synchronous registration in the app entry.
			// Keep the assertion about route roots, without freezing shared chunk count.
			expect(summary.preloadedJs.length).toBeGreaterThanOrEqual(2);
			expect(summary.firstScreenClosureJs).toEqual(expect.arrayContaining(summary.preloadedJs));
			// Check transitive imports too. An eager dependency can pull a lazy
			// chunk into chat even without a modulepreload tag.
			for (const name of ["MarkdownView", "markdown-vendor", "RuntimeOptions", "FrameHost", "artifact-host-inject", "NodePairingSection", "LocalToolsImportWizard", "desktop-contracts"]) {
				expect(summary.firstScreenClosureJs.some(file => file.startsWith(name + "-")), name).toBe(false);
			}
			// RUM contains route templates for redaction. Check actual command and
			// request targets instead of treating telemetry labels as dependencies.
			for (const file of summary.firstScreenClosureJs) {
				const js = fs.readFileSync(path.join(REPO_ROOT, "dist/assets", file), "utf8");
				for (const target of ["leaf_desktop_scan_local_tools", "/api/nodes/pair/start", "/api/onboarding/local-tools"]) {
					expect(js.includes(target), `${file} contains ${target}`).toBe(false);
				}
			}
		}

		const makeFakeConsoleBuild = (opts: {
			htmlLinks: string[];
			entryCode?: string;
			chatCode?: string;
			extraAssets?: Record<string, string>;
		}) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cvn-preload-test-"));
			tempDirs.push(dir);
			const assetsDir = path.join(dir, "dist/assets");
			fs.mkdirSync(assetsDir, { recursive: true });
			const files: Record<string, string> = {
				"index-entry1.js": opts.entryCode ?? 'import "./react-vendor-1.js";\nimport "./ref-resolvers-1.js";\nconsole.log("boot");\n',
				"react-vendor-1.js": "export const r = 1;\n",
				"ChatPane-1.js": opts.chatCode ?? 'import "./MarkdownView-1.js";\nexport const ChatPane = 1;\n',
				"MarkdownView-1.js": 'import "./markdown-vendor-1.js";\nexport const M = 1;\n',
				"markdown-vendor-1.js": "export const mv = 1;\n",
				"TopBar-1.js": 'import "./react-vendor-1.js";\nexport const TopBar = 1;\n',
				"ref-resolvers-1.js": 'import "./markdown-vendor-1.js";\nexport const rr = 1;\n',
				...(opts.extraAssets ?? {}),
			};
			for (const [name, src] of Object.entries(files)) {
				fs.writeFileSync(path.join(assetsDir, name), src, "utf8");
			}
			const paneRole = (file: string) => file.startsWith("ChatPane-") ? "chat" : file.startsWith("TopBar-") ? "mobile-header" : undefined;
			const tags = [
				'<script type="module" crossorigin src="/assets/index-entry1.js"></script>',
				...opts.htmlLinks.map((f) => `<link rel="modulepreload" crossorigin href="/assets/${f}"${paneRole(f) ? ` data-leaf-pane="${paneRole(f)}"` : ""}>`),
			].join("\n  ");
			fs.writeFileSync(path.join(dir, "dist/index.html"), `<!doctype html><html><head>\n  ${tags}\n</head><body></body></html>`, "utf8");
			return dir;
		};

		// The HTML must carry the exact static closure, so the browser can request
		// the first-screen graph without a module waterfall.
		const validDir = makeFakeConsoleBuild({
			htmlLinks: [
				"ChatPane-1.js",
				"TopBar-1.js",
				"ref-resolvers-1.js",
				"react-vendor-1.js",
				"MarkdownView-1.js",
				"markdown-vendor-1.js",
			],
		});
		const summary = verifyConsoleFirstScreenBuild(validDir);
		expect(summary.preloadedJs).toHaveLength(6);
		expect(summary.firstScreenClosureJs).toHaveLength(7);
		const expectedSize = (files: string[]) => files.reduce((sum, name) => sum + zlib.brotliCompressSync(
			fs.readFileSync(path.join(validDir, "dist/assets", name)), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } },
		).byteLength, 0);
		expect(summary.initialPreloadBrotliBytes).toBe(expectedSize(summary.firstScreenClosureJs));
		const nested = makeFakeConsoleBuild({
			htmlLinks: [...summary.preloadedJs, "shared.js"],
			extraAssets: {
				"react-vendor-1.js": 'export * from "./shared.js"; import("./later.js");',
				"shared.js": 'import "./react-vendor-1.js";',
			},
		});
		expect(verifyConsoleFirstScreenBuild(nested).firstScreenClosureJs.sort()).toEqual([...summary.firstScreenClosureJs, "shared.js"].sort());
		fs.unlinkSync(path.join(nested, "dist/assets/shared.js"));
		expect(() => verifyConsoleFirstScreenBuild(nested)).toThrow(/missing.*shared.js/);

		// Missing any first-screen closure asset fails closed
		const waterfallDir = makeFakeConsoleBuild({
			htmlLinks: ["ChatPane-1.js", "TopBar-1.js"],
		});
		expect(() => verifyConsoleFirstScreenBuild(waterfallDir)).toThrow(/missing modulepreload/);

		// Non-first-screen heavy chunk (`CodeDiffView-1.js` or `dist-mermaid.js`) in index.html fails closed
		const bloatedPreloadDir = makeFakeConsoleBuild({
			htmlLinks: [
				...summary.preloadedJs,
				"CodeDiffView-1.js",
			],
			extraAssets: { "CodeDiffView-1.js": "export const diff = 1;\n" },
		});
		expect(() => verifyConsoleFirstScreenBuild(bloatedPreloadDir)).toThrow(/unexpected modulepreload.*CodeDiffView-1\.js/);

		// Direct static import of ChatPane into entry chunk fails closed
		const staticLeakDir = makeFakeConsoleBuild({
			entryCode: 'import "./react-vendor-1.js";\nimport "./ChatPane-1.js";\n',
			htmlLinks: [
				"ChatPane-1.js",
				"TopBar-1.js",
				"ref-resolvers-1.js",
			],
		});
		expect(() => verifyConsoleFirstScreenBuild(staticLeakDir)).toThrow(/must not statically import ChatPane-1\.js/);
	});
});

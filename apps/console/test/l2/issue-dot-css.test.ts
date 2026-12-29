import { createRequire } from "node:module";
import path from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";
import { ISSUE_COLUMN_META } from "@/core/state/issue-classify";

interface JsdomModule {
	JSDOM: new (html: string) => { window: Window & typeof globalThis };
}

const { JSDOM } = createRequire(import.meta.url)("jsdom") as JsdomModule;

async function compileProductionThemeCss(): Promise<string> {
	const consoleRoot = path.resolve(import.meta.dirname, "../..");
	const result = await build({
		root: consoleRoot,
		logLevel: "silent",
		build: {
			write: false,
			cssMinify: false,
			rollupOptions: {
				input: path.join(consoleRoot, "src/styles/skin-theme.css"),
			},
		},
	});
	if (Array.isArray(result) || !("output" in result)) {
		throw new Error("Expected one theme build");
	}
	const css = result.output.find((asset) => asset.fileName.endsWith(".css"));
	if (css?.type !== "asset") throw new Error("Missing theme CSS");
	return String(css.source);
}

it("emits every issue column dot utility and dark Estuary/Iris signal tokens in the production theme", async () => {
	const compiledCss = await compileProductionThemeCss();
	const selectors = compiledCss.replaceAll("\\", "").split(/[\s,{]+/);
	for (const { dotClass } of Object.values(ISSUE_COLUMN_META)) {
		for (const name of dotClass.split(/\s+/)) {
			expect(selectors.includes(`.${name}`), name).toBe(true);
		}
	}

	const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>");
	const doc = dom.window.document;
	const style = doc.createElement("style");
	let unwrapped = compiledCss;
	const layerRe = /@layer\s+[^{;]+\{/g;
	let m: RegExpExecArray | null;
	while ((m = layerRe.exec(unwrapped)) !== null) {
		const start = m.index;
		const bodyStart = start + m[0].length;
		let depth = 1;
		let i = bodyStart;
		while (i < unwrapped.length && depth > 0) {
			if (unwrapped[i] === "{") depth += 1;
			else if (unwrapped[i] === "}") depth -= 1;
			i += 1;
		}
		if (depth === 0) {
			unwrapped =
				unwrapped.slice(0, start) +
				unwrapped.slice(bodyStart, i - 1) +
				unwrapped.slice(i);
			layerRe.lastIndex = start;
		}
	}
	style.textContent = unwrapped;
	doc.head.appendChild(style);

	doc.documentElement.dataset.skin = "iris";
	doc.documentElement.dataset.theme = "dark";
	expect(
		dom.window
			.getComputedStyle(doc.documentElement)
			.getPropertyValue("--live")
			.trim()
			.toUpperCase(),
	).toBe("#A3B6D7");

	doc.documentElement.dataset.skin = "estuary";
	doc.documentElement.dataset.theme = "dark";
	const estuary = dom.window.getComputedStyle(doc.documentElement);
	expect(estuary.getPropertyValue("--sig").trim().toUpperCase()).toBe("#80C6AF");
	expect(estuary.getPropertyValue("--sig-ink").trim().toUpperCase()).toBe("#152820");
});

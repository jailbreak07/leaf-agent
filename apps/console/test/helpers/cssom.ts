import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * CSSOM helpers for asserting stylesheet and HTML boot contracts via parsed
 * CSSRule / DOM objects instead of brittle raw-text regexes on source files.
 */

function transformBlockRules(
	css: string,
	headerRe: RegExp,
	mode: "unwrap" | "remove",
): string {
	let out = css;
	let match: RegExpExecArray | null;
	while ((match = headerRe.exec(out)) !== null) {
		const start = match.index;
		const bodyStart = start + match[0].length;
		let depth = 1;
		let i = bodyStart;
		while (i < out.length && depth > 0) {
			if (out[i] === "{") depth += 1;
			else if (out[i] === "}") depth -= 1;
			i += 1;
		}
		if (depth === 0) {
			const inner = mode === "unwrap" ? out.slice(bodyStart, i - 1) : "";
			out = out.slice(0, start) + inner + out.slice(i);
			headerRe.lastIndex = start;
		}
	}
	return out;
}

function prepareCssForJsdom(
	css: string,
	options?: { prefersDark?: boolean },
): string {
	let out = css.replace(/^@(?:import|source|layer)\s+[^;\n{]+;\s*$/gm, "");
	out = transformBlockRules(out, /@(?:custom-variant|theme)\b[^{;]*\{/g, "remove");
	out = transformBlockRules(out, /@(?:layer|supports)\s+[^{;]+\{/g, "unwrap");
	if (options?.prefersDark) {
		out = transformBlockRules(
			out,
			/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/g,
			"unwrap",
		);
	}
	return out;
}

export function loadConsoleCss(filename = "base.css"): string {
	return readFileSync(
		path.resolve(import.meta.dirname, "../../src/styles", filename),
		"utf8",
	);
}

export function loadConsoleIndexBootScript(): string {
	const html = readFileSync(
		path.resolve(import.meta.dirname, "../../index.html"),
		"utf8",
	);
	const doc = new DOMParser().parseFromString(html, "text/html");
	const script = doc.querySelector("head script")?.textContent?.trim();
	if (!script) {
		throw new Error("Missing inline boot <script> in apps/console/index.html");
	}
	return script;
}

export function loadDesktopBootHtml(): string {
	return readFileSync(
		path.resolve(import.meta.dirname, "../../../desktop/boot/index.html"),
		"utf8",
	);
}

export function loadDesktopBootStylesheet(): string {
	const html = loadDesktopBootHtml();
	const doc = new DOMParser().parseFromString(html, "text/html");
	return Array.from(doc.querySelectorAll("style"))
		.map((el) => el.textContent ?? "")
		.join("\n");
}

export function mountStylesheet(
	css: string,
	options?: { prefersDark?: boolean },
): HTMLStyleElement {
	const style = document.createElement("style");
	style.textContent = prepareCssForJsdom(css, options);
	document.head.appendChild(style);
	return style;
}

export function allStyleRules(style: HTMLStyleElement): CSSStyleRule[] {
	const out: CSSStyleRule[] = [];
	const visit = (list: CSSRuleList | undefined) => {
		if (!list) return;
		for (const rule of Array.from(list)) {
			if ("selectorText" in rule && "style" in rule) {
				out.push(rule as CSSStyleRule);
			} else if ("cssRules" in rule) {
				visit((rule as CSSGroupingRule).cssRules);
			}
		}
	};
	visit(style.sheet?.cssRules);
	return out;
}

export function topLevelStyleRules(style: HTMLStyleElement): CSSStyleRule[] {
	const out: CSSStyleRule[] = [];
	for (const rule of Array.from(style.sheet?.cssRules ?? [])) {
		if ("selectorText" in rule && "style" in rule) {
			out.push(rule as CSSStyleRule);
		}
	}
	return out;
}

export function mediaStyleRules(
	style: HTMLStyleElement,
	querySubstring: string,
): CSSStyleRule[] {
	const needle = querySubstring.replace(/\s+/g, "").toLowerCase();
	const out: CSSStyleRule[] = [];
	const visit = (list: CSSRuleList | undefined, insideMatch: boolean) => {
		if (!list) return;
		for (const rule of Array.from(list)) {
			if ("media" in rule && "cssRules" in rule) {
				const mediaRule = rule as CSSMediaRule;
				const cond = (
					mediaRule.conditionText ||
					mediaRule.media.mediaText ||
					""
				)
					.replace(/\s+/g, "")
					.toLowerCase();
				visit(mediaRule.cssRules, insideMatch || cond.includes(needle));
			} else {
				if (insideMatch && "selectorText" in rule && "style" in rule) {
					out.push(rule as CSSStyleRule);
				}
				if ("cssRules" in rule) {
					visit((rule as CSSGroupingRule).cssRules, insideMatch);
				}
			}
		}
	};
	visit(style.sheet?.cssRules, false);
	return out;
}

export function normalizeSelector(selector: string): string {
	return selector.replace(/\s+/g, " ").trim();
}

export function findStyleRule(
	rules: readonly CSSStyleRule[],
	selector: string,
): CSSStyleRule | undefined {
	const target = normalizeSelector(selector);
	return rules.find((r) => normalizeSelector(r.selectorText) === target);
}

export function findStyleRuleWithPart(
	rules: readonly CSSStyleRule[],
	selectorPart: string,
): CSSStyleRule | undefined {
	const target = normalizeSelector(selectorPart);
	return rules.find((r) =>
		r.selectorText
			.split(",")
			.some((part) => normalizeSelector(part) === target),
	);
}

export function collectMatchedCustomProperties(
	rules: readonly CSSStyleRule[],
	el: Element,
): Record<string, string> {
	const vars: Record<string, string> = {};
	for (const rule of rules) {
		try {
			if (!el.matches(rule.selectorText)) continue;
		} catch {
			continue;
		}
		for (let i = 0; i < rule.style.length; i += 1) {
			const prop = rule.style.item(i);
			if (!prop.startsWith("--")) continue;
			const val = rule.style.getPropertyValue(prop).trim();
			if (val) vars[prop] = val;
		}
	}
	return vars;
}

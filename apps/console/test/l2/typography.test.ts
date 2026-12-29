// @vitest-environment jsdom
import { DELIVERABLE_FALLBACK_TOKENS } from "@leaf/platform/artifact-base-css";
import { expect, it } from "vitest";
import { allStyleRules, loadConsoleCss, loadDesktopBootStylesheet, mountStylesheet } from "../helpers/cssom.ts";

function readFontStackFromCssom(css: string, token: "ui" | "mono"): string[] {
	const style = mountStylesheet(css);
	try {
		let value = "";
		for (const rule of allStyleRules(style)) {
			const candidate = rule.style.getPropertyValue(`--font-${token}`).trim();
			if (candidate) {
				value = candidate;
				break;
			}
		}
		if (!value) throw new Error(`Missing --font-${token}`);
		return value.split(",").map((name) => name.trim().replaceAll('"', ""));
	} finally {
		style.remove();
	}
}

it("keeps system fonts consistent before the desktop shell loads and before the HTML theme bridge connects", () => {
	const themeCss = loadConsoleCss("skin-theme.css");
	const bootCss = loadDesktopBootStylesheet();
	const ui = readFontStackFromCssom(themeCss, "ui");
	const mono = readFontStackFromCssom(themeCss, "mono");
	expect(ui[0]).toBe("-apple-system");
	expect(ui).toEqual(
		expect.arrayContaining(["PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC"]),
	);
	expect(mono[0]).toBe("ui-monospace");
	for (const fallbackCss of [bootCss, DELIVERABLE_FALLBACK_TOKENS]) {
		expect(readFontStackFromCssom(fallbackCss, "ui")).toEqual(ui);
		expect(readFontStackFromCssom(fallbackCss, "mono")).toEqual(mono);
	}
});

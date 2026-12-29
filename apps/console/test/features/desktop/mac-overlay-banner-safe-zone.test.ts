// @vitest-environment jsdom
import "./setup.ts";
import { describe, expect, it } from "vitest";
import { loadConsoleCss, mediaStyleRules, mountStylesheet, normalizeSelector } from "../../helpers/cssom.ts";

describe("macOS overlay banner safe-zone CSS", () => {
	it("keeps the first top banner behind the traffic-light safe zone and resets later banners", () => {
		const style = mountStylesheet(loadConsoleCss("base.css"));
		try {
			const rules = mediaStyleRules(style, "min-width: 768px");
			const macRoot = rules.find((rule) => normalizeSelector(rule.selectorText) === ':root[data-leaf-platform="macos-desktop"]');
			expect(macRoot).toBeDefined();
			expect(macRoot?.style.getPropertyValue("--traffic-safe")).toBe("92px");

			const nestedRules = Array.from((macRoot as (CSSStyleRule & CSSGroupingRule) | undefined)?.cssRules ?? [])
				.filter((rule): rule is CSSStyleRule => "selectorText" in rule && "style" in rule);
			const firstBanner = nestedRules.find((rule) => rule.selectorText === "& .window-banner");
			expect(firstBanner?.style.getPropertyValue("padding-left")).toBe("var(--traffic-safe)");

			const followUpBanners = nestedRules.find((rule) =>
				rule.selectorText.includes(".window-banner ~ .window-banner") &&
					rule.selectorText.includes(":has(.window-banner) ~ .window-banner") &&
					rule.selectorText.includes(":has(.window-banner) ~ * .window-banner"),
			);
			expect(followUpBanners?.style.getPropertyValue("padding-left")).toBe("16px");
		} finally {
			style.remove();
		}
	});
});

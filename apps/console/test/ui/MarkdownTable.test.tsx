// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { loadConsoleCss, mountStylesheet } from "../helpers/cssom.ts";

const table =
	"| 日期 | 项目 | 比例 | 状态 | 说明 |\n" +
	"| --- | --- | ---: | --- | --- |\n" +
	"| 12-18 | A | 90% | 完成 | 说明文字 |";

it.each([false, true])(
	"wraps each Markdown table independently (streaming=%s)",
	(streaming) => {
		const pane = document.createElement("div");
		pane.innerHTML = renderToStaticMarkup(
			<MarkdownView source={`${table}\n\n${table}`} streaming={streaming} />,
		);
		expect(pane.querySelectorAll(".markdown-table-scroll > table:only-child")).toHaveLength(2);
		expect(pane.querySelector("td")?.textContent).toBe("12-18");
		expect(pane.querySelector("td:nth-child(3)")?.getAttribute("style")).toContain(
			"text-align:right",
		);
	},
);

it("allows four compact columns within 307px and scrolls wide tables locally", () => {
	const style = mountStylesheet(loadConsoleCss("base.css"));
	const pane = document.createElement("div");
	pane.innerHTML = renderToStaticMarkup(<MarkdownView source={table} />);
	document.body.append(pane);
	try {
		const scroll = getComputedStyle(pane.querySelector("table")!.parentElement!);
		expect(pane.querySelector("table.table-fixed")).toBeNull();
		expect(scroll.maxWidth).toBe("100%");
		expect(scroll.overflowX).toBe("auto");
		for (const cell of pane.querySelectorAll("th, td")) {
			const rules = getComputedStyle(cell);
			expect(parseFloat(rules.minWidth)).toBeGreaterThanOrEqual(48);
			expect(4 * parseFloat(rules.minWidth)).toBeLessThanOrEqual(307);
			expect(rules.wordBreak).toBe("normal");
			expect(rules.overflowWrap).toBe("break-word");
			if (cell.matches("th")) expect(rules.whiteSpace).toBe("nowrap");
			else expect(parseFloat(rules.maxWidth)).toBeLessThanOrEqual(600);
		}
	} finally {
		style.remove();
		pane.remove();
	}
});

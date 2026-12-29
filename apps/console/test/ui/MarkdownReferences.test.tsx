import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { expect, it, vi } from "vitest";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";

// Measure actual parser inputs instead of asserting wall time on a shared runner.
vi.mock("react-markdown", { spy: true });

function render(source: string, streaming = false) {
	vi.mocked(ReactMarkdown).mockClear();
	const html = renderToStaticMarkup(<MarkdownView source={source} streaming={streaming} />);
	const chunks = vi.mocked(ReactMarkdown).mock.calls.map(([props]) => props.children ?? "");
	return { html, chunks };
}

it("passes only the first definition once per referring block, including the active tail", () => {
	const paragraph = "[other][ref] [ref][] [REF]";
	const fence = "~~~md\n[ref]: /fake\n[other]\n~~~";
	const literal = "`[ref]` [other](/inline)";
	const definitions = "[ref]: /first\n[REF]: /second\n[other]: /unused";
	const tail = "![picture][ref]";
	const { chunks } = render([paragraph, fence, literal, definitions, tail].join("\n\n"), true);
	expect(chunks).toEqual(["[ref]: /first\n\n" + paragraph, fence, literal, definitions, "[ref]: /first\n\n" + tail]);
});

it("renders 180 distinct references with parser input proportional to the report size", () => {
	const ids = Array.from({ length: 180 }, (_, i) => i + 1);
	const urls = ids.map(id => `https://example.org/${id}`);
	const paragraphs = ids.map(id => `Section ${id} [source ${id}][r${id}]`);
	const definitions = ids.map((id, i) => `[r${id}]: ${urls[i]}`).join("\n");
	const source = [...paragraphs, definitions].join("\n\n");

	const { html, chunks } = render(source);
	expect([...html.matchAll(/<a href="([^"]+)"/g)].map(match => match[1])).toEqual(urls);
	expect(chunks.reduce((total, chunk) => total + chunk.length, 0)).toBeLessThan(2 * source.length);
});

it("keeps fenced footnote examples on the normal block path", () => {
	const fence = "~~~md\n[^foo]: sample text\n~~~";
	const { html, chunks } = render("Unresolved[^foo]\n\n" + fence + "\n\n![[deliver/a.html]]");
	expect(chunks).toEqual(["Unresolved[^foo]", fence]);
	expect(html).toContain("data-ref-embed-card");
	expect(html).not.toContain("data-footnotes");
});

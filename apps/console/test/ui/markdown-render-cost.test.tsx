// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { afterEach, expect, it, vi } from "vitest";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { remarkBlockCache } from "@/ui/markdown/remark-block-cache.ts";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";

vi.mock("react-markdown", { spy: true });
afterEach(cleanup);

it("reuses short blocks across mounts without sharing transformed trees or surviving a workspace reset", () => {
	const parse = vi.fn((text: string) => ({ children: [{ text }] }));
	const first = { parser: parse }, next = { parser: parse };
	remarkBlockCache.call(first);
	remarkBlockCache.call(next);
	first.parser("paragraph").children[0]!.text = "changed";
	expect(next.parser("paragraph").children[0]!.text).toBe("paragraph");
	expect(parse).toHaveBeenCalledTimes(1);
	resetReadingMemory(false);
	next.parser("paragraph");
	expect(parse).toHaveBeenCalledTimes(2);
	const large = "x".repeat(4096);
	next.parser(large);
	next.parser(large);
	expect(parse).toHaveBeenCalledTimes(4);
});

it("assigns heading IDs and footnote targets per document when the same blocks recur", () => {
	const block = "## Identical\n\nReading[^1]\n\n[^1]: Source";
	const { container } = render(<><MarkdownView source={"## Identical\n\n" + block} /><MarkdownView source={block} /></>);
	const headings = Array.from(container.querySelectorAll("h2"), el => el.id).filter(id => id.startsWith("identical"));
	expect(headings).toEqual(["identical", "identical-1", "identical"]);
	const targets = Array.from(container.querySelectorAll("a[data-footnote-ref]"), el => el.getAttribute("href")!);
	expect(new Set(targets).size).toBe(2);
	for (const href of targets) expect(document.getElementById(href.slice(1))?.textContent).toContain("Source");
});

it("switches previews without reparsing the issue or retaining old link actions", () => {
	const source = "## Heading\n\nSee [[docs/a.md]]\n\n## Heading\n\n![[docs/a.md]]";
	const first = vi.fn(), next = vi.fn();
	const { container, rerender } = render(<MarkdownView source={source} onRefClick={first} />);
	expect(ReactMarkdown).toHaveBeenCalled();
	vi.mocked(ReactMarkdown).mockClear();
	rerender(<MarkdownView source={source} activeArtifactTarget="docs/a.md" onRefClick={next} />);
	expect(ReactMarkdown).not.toHaveBeenCalled();
	expect(container.querySelector('[data-ref-open-state="open"]')).toBeTruthy();
	fireEvent.click(container.querySelector('p [data-ref="docs/a.md"]')!);
	expect(next).toHaveBeenCalledWith("docs/a.md");
	expect(first).not.toHaveBeenCalled();
	rerender(<MarkdownView source={source + "\n\nMore text"} />);
	expect(ReactMarkdown).toHaveBeenCalled();
	expect(container.textContent).toContain("More text");
});

it("repositions virtual rows without rebuilding unchanged cards", () => {
	const items = Array.from({ length: 60 }, (_, i) => "row-" + i);
	const renderItem = vi.fn((label: string) => <span>{label}</span>);
	const { container } = render(<VirtualList items={items} estimateSize={100} overscan={2}
		getKey={item => item} renderItem={renderItem} />);
	const scroller = container.querySelector(".overflow-y-auto")!;
	expect(container.querySelector('[data-row-key="row-3"]')).toBeTruthy();
	renderItem.mockClear();
	fireEvent.scroll(scroller, { target: { scrollTop: 400 } });
	expect(container.querySelector('[data-row-key="row-3"]')).toBeTruthy();
	expect(renderItem).toHaveBeenCalled();
	expect(renderItem.mock.calls.map(([label]) => label)).not.toContain("row-3");
});

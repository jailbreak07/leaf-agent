// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";

vi.mock("react-markdown", { spy: true });
afterEach(cleanup);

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

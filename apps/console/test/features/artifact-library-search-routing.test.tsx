// @vitest-environment jsdom
import { parseAppLocation } from "@/core/state/app-route.ts";
import { handleCmdKKeyDown, listenWindow } from "@/core/state/utils.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import type { ArtifactViewerProps } from "@/features/artifacts/ArtifactViewer.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { flushUntil, setInputValue } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

const viewer = vi.hoisted(() => vi.fn((_props: ArtifactViewerProps) => null));
vi.mock("@/features/artifacts/ArtifactViewer.tsx", () => ({ ArtifactViewer: viewer }));

const path = (id: string) => `deliverables/${id}/report.html`;
const items = ["I1", "I2"].map(id => ({
	id, path: path(id), label: id, name: "report.html", kind: "html", issueId: id,
	issueTitle: id, issueStatus: id === "I1" ? "doing" : "done", updatedAt: 1,
}));
const draft = vi.fn(), openIssue = vi.fn();

function Library({ initial = "/artifacts" }) {
	const [open, setOpen] = useState(false);
	const [url, navigate] = useState(initial);
	const { artifactPath, artifactRef, artifactIssueId } = parseAppLocation(url).location;
	useEffect(() => listenWindow("keydown", (e) => { handleCmdKKeyDown(e, open, () => setOpen((v) => !v)); }), [open]);
	return <>
		<CommandPalette open={open} onClose={() => setOpen(false)} onNavigate={navigate} />
		<ArtifactsLibraryPage selectedPath={artifactPath} selectedIssueId={artifactIssueId} selectedRef={artifactRef}
			onOpenIssue={openIssue} onHtmlDraft={draft} />
	</>;
}

const container = document.createElement("div");
const find = (selector: string) => container.querySelector<HTMLElement>(selector);
async function mount(initial?: string) {
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/api/search?")) return jsonRes({ hits: [{ kind: "deliverable", file_path: path(
			"I3"), title: "needle" }] });
		if (url.includes("/api/artifacts?q=")) return jsonRes({ items: items.slice(0, 1) });
		if (url.includes("/api/artifacts?")) return jsonRes({ items });
		return new Response("", { status: 404 });
	});
	document.body.append(container);
	const root = createRoot(container);
	afterUnmount = () => act(() => root.unmount());
	act(() => root.render(<Library initial={initial} />));
	await flushUntil(() => !!find("[data-artifact-library-item]"));
}
let afterUnmount: () => void;
afterEach(() => {
	afterUnmount();
	container.remove();
	coldCache.clear();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

function checkPreview(id: string, issueId?: string) {
	const props = viewer.mock.lastCall![0];
	expect(props.tab?.path).toBe(path(id));
	expect(props.issueId).toBe(issueId);
	const button = find("[data-artifact-open-issue]");
	expect(button?.dataset.artifactOpenIssue).toBe(issueId);
	expect(find("textarea")).toBeNull();
	if (issueId) {
		act(() => button!.click());
		expect(openIssue).toHaveBeenCalledWith(issueId);
		props.onHtmlDraft!({ frameId: "frame", draftId: "draft", mode: "append", text: "quote", createdAt: 1 });
		expect(draft).toHaveBeenCalledWith(expect.anything(), issueId);
	} else expect(props.onHtmlDraft).toBeUndefined();
}

async function openFromPalette(id: string) {
	act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })); });
	act(() => setInputValue(container.querySelector('[role="combobox"]')!, id === "I3" ? "needle" : id));
	const result = `[data-command-item="artifact:${id === "I3" ? path(id) : id}"]`;
	await flushUntil(() => !!find(result));
	act(() => find(result)!.click());
}

it("keeps the palette target when library search has replaced the catalog", async () => {
	await mount();
	act(() => setInputValue(container.querySelector("[data-artifacts-search]")!, "I1"));
	await flushUntil(() => !!coldCache.peek("artifacts:human-embedded:q=I1&limit=200"));
	expect(coldCache.peek("artifacts:human-embedded:q=I1&limit=200")).toBeDefined();
	await openFromPalette("I2");
	checkPreview("I2", "I2");
});

for (const scope of ["open", "all"]) {
	it.each(["I2", "I3"])(`Ctrl+K under ${scope} opens %s without borrowing the first issue`, async id => {
		await mount();
		act(() => find(`[data-artifacts-scope="${scope}"]`)!.click());
		await openFromPalette(id);
		checkPreview(id, id === "I2" ? id : undefined);
	});
}

it("uses ref for the issue and keeps path only for returning", async () => {
	await mount(`/artifacts?path=${path("I1")}&ref=${path("I2")}`);
	checkPreview("I2", "I2");
});

it("previews a direct path missing from the catalog without binding an unrelated issue", async () => {
	const absent = "I" + (items.length + 1);
	await mount(`/artifacts?path=${encodeURIComponent(path(absent))}`);
	checkPreview(absent);
});

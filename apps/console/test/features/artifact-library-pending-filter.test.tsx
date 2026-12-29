// @vitest-environment jsdom
import { coldCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import type { ArtifactViewerProps } from "@/features/artifacts/ArtifactViewer.tsx";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

vi.mock("@/features/artifacts/ArtifactViewer.tsx", () => ({
	ArtifactViewer: vi.fn((_props: ArtifactViewerProps) => null),
}));

interface MockArtifact {
	id: string;
	path: string;
	name: string;
	label: string;
	kind: "md";
	issueId: string;
	issueTitle: string;
	issueStatus: string;
	projectId: null;
	updatedAt: number;
	openRequestCount?: number;
}

const container = document.createElement("div");
let cleanup = () => {};

afterEach(() => {
	cleanup();
	container.remove();
	coldCache.clear();
	vi.clearAllMocks();
});

it("fetches server-filtered pending_reply artifacts so 200+ newer closed reports never hide 20 pending reports",
	async () => {
	const store = new SyncStore();
	const pendingItems: MockArtifact[] = Array.from({ length: 20 }, (_, i) => {
		const n = i + 1;
		return {
			id: `I${n}:deliverables/I${n}/work-${n}.md`,
			path: `deliverables/I${n}/work-${n}.md`,
			name: `work-${n}.md`,
			label: `work-${n}.md`,
			kind: "md",
			issueId: `I${n}`,
			issueTitle: `Pending ${n}`,
			issueStatus: "doing",
			projectId: null,
			updatedAt: 1000 + n,
			openRequestCount: 1,
		};
	});
	const closedItems: MockArtifact[] = Array.from({ length: 220 }, (_, i) => {
		const n = 21 + i;
		return {
			id: `I${n}:deliverables/I${n}/closed-${n}.md`,
			path: `deliverables/I${n}/closed-${n}.md`,
			name: `closed-${n}.md`,
			label: `closed-${n}.md`,
			kind: "md",
			issueId: `I${n}`,
			issueTitle: `Closed ${n}`,
			issueStatus: "done",
			projectId: null,
			updatedAt: 2000 + n,
		};
	});
	const allNewestFirst = [...closedItems, ...pendingItems].sort((a, b) => b.updatedAt - a.updatedAt);

	const requestedUrls: string[] = [];
	const fetchImpl: typeof fetch = async (input) => {
		const rawUrl = String(input);
		requestedUrls.push(rawUrl);
		const url = new URL(rawUrl, "http://localhost");
		const limit = Number(url.searchParams.get("limit") ?? "200");
		const status = url.searchParams.get("status");
		const pool =
			status === "pending_reply" || status === "pending"
				? pendingItems
				: status === "closed"
					? closedItems
					: status === "open"
						? []
						: allNewestFirst;
		return jsonRes({ ok: true, items: pool.slice(0, limit) });
	};

	document.body.append(container);
	const root = createRoot(container);
	cleanup = () => act(() => root.unmount());
	act(() => root.render(<ArtifactsLibraryPage store={store} fetchImpl={fetchImpl} />));

	await flushUntil(() => container.querySelector("[data-artifacts-count]")?.textContent === "200");
	expect(requestedUrls.some((u) => u === "/api/artifacts?limit=200")).toBe(true);

	act(() => {
		container.querySelector<HTMLButtonElement>('[data-artifacts-scope="pending"]')!.click();
	});

	await flushUntil(() => container.querySelector("[data-artifacts-count]")?.textContent === "20");
	expect(requestedUrls.some((u) => u.includes("status=pending_reply"))).toBe(true);
	expect(container.querySelectorAll("[data-artifact-library-item]").length).toBe(20);
	expect(container.textContent).toContain("work-1.md");
	expect(container.textContent).toContain("待拍板");
});

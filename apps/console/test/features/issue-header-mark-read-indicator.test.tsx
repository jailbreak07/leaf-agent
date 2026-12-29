// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WireIssueSummary } from "@/core/protocol/types.ts";
import { hasIssueRedDot } from "@/core/state/issue-classify.ts";
import { markIssueRead } from "@/data/issue-approval.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { makeBootstrap, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = 1_770_000_000_000;

function makeIssue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
	return makeIssueBase({
		title: overrides.id,
		status: "doing",
		state: "doing",
		priority: 1,
		projectId: null,
		assigneeId: "agent1",
		parentId: null,
		updatedAt: NOW - 10_000,
		bodyPreview: "",
		latestUnreadSeq: 0,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		...overrides,
	});
}

function makeStore(issues: WireIssueSummary[]): SyncStore {
	const store = new SyncStore();
	store.hydrate(makeBootstrap({
		epoch: "ep-i3750",
		seq: 100,
		serverTime: NOW,
		openIssues: issues,
		actors: [],
	}));
	return store;
}

describe("Console IssueHeaderBar mark-as-read clears unread dot", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it(
		"keeps hasIssueRedDot and IssueHeaderBar menu consistent for read and unread needs_decision " +
			"issues (including openRequestCount > 0)",
		async () => {
		// 1. Read needs_decision issue with openRequestCount > 0: NO unread dot and menu offers 「标为未读」 (no contradiction)
		const readNeedsDecision = makeIssue({
			id: "I3753",
			title: "Read needs decision with open request",
			ownerSignal: "needs_decision",
			openRequestCount: 1,
			notifyAt: NOW - 5_000,
			latestUnreadSeq: 12,
			lastReadSeq: 12,
			lastReadAt: NOW - 1_000,
			manualUnread: false,
		});
		const store = makeStore([readNeedsDecision]);
		expect(hasIssueRedDot(store.getIssueById("I3753"))).toBe(false);

		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : String(input);
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, body });
			if (url.endsWith("/unread")) {
				return new Response(
					JSON.stringify({ ok: true, issueId: "I3753", lastReadSeq: 12, lastReadAt: NOW, manualUnread: true,
						ownerSignal: "needs_decision", latestUnreadSeq: 12, hasUnseenDelayed: false }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({ ok: true, issueId: "I3753", lastReadSeq: 12, lastReadAt: NOW, manualUnread: false,
					ownerSignal: "needs_decision", latestUnreadSeq: 12, hasUnseenDelayed: false }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		act(() => {
			root.render(
				<IssueHeaderBar
					issueId="I3753"
					isModal={false}
					backLabel="收件箱"
					stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }}
					effectiveIssue={store.getIssueById("I3753")}
					store={store}
					fetchImpl={fetchImpl}
				/>,
			);
		});

		act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click());
		const markUnreadBtn = container.querySelector<HTMLButtonElement>("[data-action-mark-unread]");
		expect(markUnreadBtn).not.toBeNull();
		expect(markUnreadBtn!.textContent).toContain("标为未读");

		// 2. Marking unread lights dot and flips menu to 「标为已读」
		await act(async () => {
			markUnreadBtn!.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(calls[0]).toEqual({ url: "/api/issues/I3753/unread", body: {} });
		expect(hasIssueRedDot(store.getIssueById("I3753"))).toBe(true);

		act(() => {
			root.render(
				<IssueHeaderBar
					issueId="I3753"
					isModal={false}
					backLabel="收件箱"
					stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }}
					effectiveIssue={store.getIssueById("I3753")}
					store={store}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click());
		const clearBtn = container.querySelector<HTMLButtonElement>("[data-action-clear-unread]");
		expect(clearBtn).not.toBeNull();
		expect(clearBtn!.textContent).toContain("标为已读");

		// 3. Marking read clears dot even though openRequestCount > 0 keeps 「待拍板」 status
		await act(async () => {
			clearBtn!.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(calls[1]).toEqual({ url: "/api/issues/I3753/read", body: { clearManualUnread: true, lastReadSeq: 12 } });
		expect(store.getIssueById("I3753")?.manualUnread).toBe(false);
		expect(hasIssueRedDot(store.getIssueById("I3753"))).toBe(false);
	});

	it("preserves 「标为未读」 toggle and clears unread replies with or without manualUnread", async () => {
		const issue = makeIssue({
			id: "I3755",
			title: "Unread reply without manualUnread",
			ownerSignal: "notify",
			notifyAt: NOW - 5_000,
			latestUnreadSeq: 30,
			lastReadSeq: 12,
			manualUnread: false,
		});
		const store = makeStore([issue]);
		expect(hasIssueRedDot(store.getIssueById("I3755"))).toBe(true);

		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : String(input);
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, body });
			if (url.endsWith("/read")) {
				return new Response(
					JSON.stringify({ ok: true, issueId: "I3755", lastReadSeq: 30, lastReadAt: NOW, manualUnread: false }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({ ok: true, issueId: "I3755", lastReadSeq: 30, lastReadAt: NOW, manualUnread: true }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		act(() => {
			root.render(
				<IssueHeaderBar
					issueId="I3755"
					isModal={false}
					backLabel="收件箱"
					stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }}
					effectiveIssue={store.getIssueById("I3755")}
					store={store}
					fetchImpl={fetchImpl}
				/>,
			);
		});

		act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click());
		const clearBtn = container.querySelector<HTMLButtonElement>("[data-action-clear-unread]");
		expect(clearBtn).not.toBeNull();
		await act(async () => {
			clearBtn!.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(calls[0]).toEqual({ url: "/api/issues/I3755/read", body: { clearManualUnread: true, lastReadSeq: 30 } });
		expect(hasIssueRedDot(store.getIssueById("I3755"))).toBe(false);

		// Re-render with updated issue -> menu now offers 「标为未读」
		act(() => {
			root.render(
				<IssueHeaderBar
					issueId="I3755"
					isModal={false}
					backLabel="收件箱"
					stateMeta={{ column: "doing", label: "进行中", tone: "live", blockers: [] }}
					effectiveIssue={store.getIssueById("I3755")}
					store={store}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click());
		const markUnreadBtn = container.querySelector<HTMLButtonElement>("[data-action-mark-unread]");
		expect(markUnreadBtn).not.toBeNull();
		await act(async () => {
			markUnreadBtn!.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(calls[1]).toEqual({ url: "/api/issues/I3755/unread", body: {} });
		expect(store.getIssueById("I3755")?.manualUnread).toBe(true);
		expect(hasIssueRedDot(store.getIssueById("I3755"))).toBe(true);
	});

	it(
		"P1 race: stale in-flight /read response and tabSeen-only /read MUST NOT overwrite newer SSE " +
			"ownerSignal, latestUnreadSeq, or hasUnseenDelayed",
		async () => {
		const issue = makeIssue({
			id: "I3756",
			title: "Stale /read vs SSE race",
			ownerSignal: "notify",
			notifyAt: NOW - 5_000,
			latestUnreadSeq: 20,
			lastReadSeq: 10,
			lastReadAt: NOW - 10_000,
			manualUnread: false,
			hasUnseenDelayed: false,
		});
		const store = makeStore([issue]);

		// Start an in-flight /read for seq=20
		let resolveReadFetch!: (res: Response) => void;
		const readFetchPromise = new Promise<Response>((resolve) => {
			resolveReadFetch = resolve;
		});
		const fetchImpl: typeof fetch = () => readFetchPromise;
		const inFlightRead = markIssueRead("I3756", { clearManualUnread: true, lastReadSeq: 20 }, { store, fetchImpl });

		// Before /read returns, SSE delivers newer issue state (latestUnreadSeq=35, ownerSignal=needs_decision,
		// hasUnseenDelayed=true)
		store.applyAction({
			seq: 101,
			entityType: "issue",
			entityId: "I3756",
			op: "upsert",
			payload: {
				...issue,
				ownerSignal: "needs_decision",
				notifyAt: NOW + 500,
				latestUnreadSeq: 35,
				lastReadSeq: 20,
				lastReadAt: NOW,
				hasUnseenDelayed: true,
			},
		});

		// Now the stale /read response arrives carrying pre-SSE quiet/0/false fields
		resolveReadFetch(
			new Response(
				JSON.stringify({
					ok: true,
					issueId: "I3756",
					lastReadSeq: 20,
					lastReadAt: NOW,
					manualUnread: false,
					ownerSignal: "quiet",
					latestUnreadSeq: 0,
					hasUnseenDelayed: false,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		await inFlightRead;

		const afterStaleRead = store.getIssueById("I3756");
		expect(afterStaleRead?.ownerSignal).toBe("needs_decision");
		expect(afterStaleRead?.latestUnreadSeq).toBe(35);
		expect(afterStaleRead?.hasUnseenDelayed).toBe(true);
		expect(hasIssueRedDot(afterStaleRead)).toBe(true);

		// A tabSeen-only /read response must also skip overwriting ownerSignal/latestUnreadSeq/hasUnseenDelayed
		const tabSeenFetch: typeof fetch = async () =>
			new Response(
				JSON.stringify({
					ok: true,
					issueId: "I3756",
					lastReadSeq: 35,
					lastReadAt: NOW + 2_000,
					manualUnread: false,
					ownerSignal: "quiet",
					latestUnreadSeq: 0,
					hasUnseenDelayed: false,
					tabSeenAt: { deliverables: NOW + 1_000 },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		await markIssueRead("I3756", { tabSeen: { deliverables: NOW + 1_000 } }, { store, fetchImpl: tabSeenFetch });

		const afterTabSeen = store.getIssueById("I3756");
		expect(afterTabSeen?.tabSeenAt?.deliverables).toBe(NOW + 1_000);
		expect(afterTabSeen?.ownerSignal).toBe("needs_decision");
		expect(afterTabSeen?.latestUnreadSeq).toBe(35);
		expect(afterTabSeen?.hasUnseenDelayed).toBe(true);
		expect(hasIssueRedDot(afterTabSeen)).toBe(true);
	});
});

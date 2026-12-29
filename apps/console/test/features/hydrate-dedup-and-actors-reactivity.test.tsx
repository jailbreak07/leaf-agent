// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { readHostThemeSnapshot } from "@/core/security/frame-bridge.ts";
import { handleCmdKKeyDown, listenWindow } from "@/core/state/utils.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { useIssueStepShortcuts } from "@/features/issue/IssueNavigator.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { type WorkbenchPaneContext, WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { FootnoteRef } from "@/ui/markdown/FootnoteRef.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	const now = Date.UTC(2026, 11, 15, 1, 0, 0);
	return makeBootstrapBase({
		epoch: "ep-i3695",
		serverTime: now,
		build: "vnext-test",
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
		...overrides,
	});
}

describe("Console regressions: B1 hydrate, actorsMap reactivity, FootnoteRef portal, SpendConfirm shortcut trap, tabs",
	() => {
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
		vi.restoreAllMocks();
	});

	it(
		"B1(a): never merges a second identical Owner message ('好') within 120s into an older " +
			"unattributed message across repeated hydrates",
		() => {
		const store = new SyncStore();
		const baseTs = 1_700_000_000_000;

		// First "好" already hydrated without clientMutationId
		store.hydrate(
			makeBootstrap({
				seq: 10,
				recentMessages: [
					{
						id: "inbox:10",
						seq: 1_000_000_010,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "好",
						createdAt: baseTs,
					},
				],
			}),
		);

		// Owner sends a second independent "好" 5 seconds later (< 120s)
		store.addOptimisticMessage("cmid-second-ok", {
			id: "opt:cmid-second-ok",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "好",
			createdAt: baseTs + 5_000,
		});

		// Resync hydrate arrives BEFORE the second "好" is persisted/included in recentMessages
		store.hydrate(
			makeBootstrap({
				seq: 11,
				recentMessages: [
					{
						id: "inbox:10",
						seq: 1_000_000_010,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "好",
						createdAt: baseTs,
					},
				],
			}),
		);

		// Second "好" MUST survive (not swallowed into )
		expect(store.messages.has("inbox:10")).toBe(true);
		expect(store.messages.has("opt:cmid-second-ok")).toBe(true);
		expect(store.getRecentMessages().filter((m) => m.text === "好")).toHaveLength(2);

		// Once server bootstrap finally includes BOTH "好" messages (still missing clientMutationId),
		// opt:cmid-second-ok reconciles against without duplicating or swallowing.
		store.hydrate(
			makeBootstrap({
				seq: 12,
				recentMessages: [
					{
						id: "inbox:10",
						seq: 1_000_000_010,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "好",
						createdAt: baseTs,
					},
					{
						id: "inbox:11",
						seq: 1_000_000_011,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "好",
						createdAt: baseTs + 5_100,
					},
				],
			}),
		);

		expect(store.messages.has("opt:cmid-second-ok")).toBe(false);
		expect(store.getRecentMessages().filter((m) => m.text === "好")).toHaveLength(2);
	});

	it("B1(a2): two identical pending messages stay distinct across consecutive hydrates when only the first lands",
		() => {
		const store = new SyncStore();
		const baseTs = 1_700_000_100_000;
		store.hydrate(makeBootstrap({ seq: 10 }));

		store.addOptimisticMessage("m1", {
			id: "opt:m1",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "好",
			createdAt: baseTs,
		});
		store.addOptimisticMessage("m2", {
			id: "opt:m2",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "好",
			createdAt: baseTs + 1_000,
		});

		const firstOnly = makeBootstrap({
			seq: 11,
			recentMessages: [
				{
					id: "inbox:20",
					seq: 1_000_000_020,
					threadId: "main",
					issueId: null,
					role: "user",
					senderId: "user",
					senderName: "Owner",
					text: "好",
					createdAt: baseTs + 100,
				},
			],
		});

		// 1st hydrate matches m1 -> and keeps m2
		store.hydrate(firstOnly);
		expect(store.messages.has("opt:m1")).toBe(false);
		expect(store.messages.has("opt:m2")).toBe(true);
		expect(store.getRecentMessages().filter((m) => m.text === "好")).toHaveLength(2);

		// 2nd hydrate with the same single server message MUST STILL preserve m2
		store.hydrate(firstOnly);
		expect(store.messages.has("opt:m2")).toBe(true);
		expect(store.getRecentMessages().filter((m) => m.text === "好")).toHaveLength(2);
	});

	it(
		"B1(b): checks confirmedSeq > bootstrap.seq BEFORE fallback matching so a stale bootstrap " +
			"cannot eat a newer confirmed message",
		() => {
		const store = new SyncStore();
		const baseTs = 1_700_000_200_000;
		store.hydrate(makeBootstrap({ seq: 10 }));

		// Owner sends "好" and receives confirmedSeq = 25
		store.addOptimisticMessage("m-newer", {
			id: "opt:m-newer",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "好",
			createdAt: baseTs + 5_000,
		});
		store.confirmOptimistic("m-newer", 25);

		// Stale bootstrap (seq 20 < confirmedSeq 25) arrives containing an older unattributed "好" within 120s
		store.hydrate(
			makeBootstrap({
				seq: 20,
				recentMessages: [
					{
						id: "inbox:5",
						seq: 1_000_000_005,
						threadId: "main",
						issueId: null,
						role: "user",
						senderId: "user",
						senderName: "Owner",
						text: "好",
						createdAt: baseTs,
					},
				],
			}),
		);

		// Newer confirmed message MUST be preserved (not matched & dropped against older )
		expect(store.messages.has("inbox:5")).toBe(true);
		expect(store.messages.has("opt:m-newer")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(1);
		expect(store.getRecentMessages().filter((m) => m.text === "好")).toHaveLength(2);
	});

	it(
		"re-renders KanbanBoard & SpendQuotaView when actors mutate in SyncStore (fixes useSyncSlice(s " +
			"=> s.actors, Object.is))",
		async () => {
		const now = Date.UTC(2026, 11, 15, 1, 0, 0);
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				seq: 1,
				actors: [
					{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now },
					{ id: "agent2", name: "旧名字", kind: "project", status: "idle", updatedAt: now },
				],
				openIssues: [
					{
						id: "I3695",
						title: "演员映射响应式更新",
						status: "todo",
						state: "open",
						priority: 1,
						assigneeId: "agent2",
						updatedAt: now,
						hasArtifacts: false,
						artifactCount: 0,
						sources: [],
					},
				],
			}),
		);

		act(() => {
			root.render(<KanbanBoard store={store} />);
		});
		expect(container.querySelector('[data-kanban-assignee="agent2"]')?.textContent).toContain("旧名字");

		// Upsert actor with new name -> actorsMap reference must change and trigger re-render
		act(() => {
			store.applyAction({
				seq: 2,
				op: "upsert",
				entityType: "actor",
				entityId: "agent2",
				payload: { id: "agent2", name: "新工作线名", kind: "project", status: "idle", updatedAt: now + 1000 },
			});
		});
		expect(container.querySelector('[data-kanban-assignee="agent2"]')?.textContent).toContain("新工作线名");

		// SpendQuotaView also reacts to actor updates
		const fetchImpl = vi.fn(async () =>
			new Response(
				JSON.stringify({
					window: "24h",
					totalUsd: 1.25,
					pools: [],
					breakdown: [{ id: "agent2", label: "", amountUsd: 1.25 }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		) as unknown as typeof fetch;

		act(() => {
			root.render(<SpendQuotaView timeWindow="24h" store={store} fetchImpl={fetchImpl} />);
		});
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.textContent).toContain("新工作线名");

		act(() => {
			store.applyAction({
				seq: 3,
				op: "upsert",
				entityType: "actor",
				entityId: "agent2",
				payload: { id: "agent2", name: "二次改名", kind: "project", status: "idle", updatedAt: now + 2000 },
			});
		});
		expect(container.textContent).toContain("二次改名");
	});

	it("FootnoteRef portals tooltip to document.body so ancestor CSS transform never offsets fixed positioning", () => {
		act(() => {
			root.render(
				<div data-transform-host="" style={{ transform: "translate3d(0, 240px, 0)" }}>
					<FootnoteRef target="note999" href="#leaf-ref:note999" kind="record" ordinal={1} />
				</div>,
			);
		});

		const host = container.querySelector<HTMLElement>("[data-transform-host]")!;
		const anchor = host.querySelector<HTMLAnchorElement>('[data-ref="note999"]')!;
		act(() => {
			anchor.focus();
		});

		// Tooltip must be mounted directly in document.body, NOT inside the transformed ancestor
		const popoverInHost = host.querySelector('[data-footnote-popover="note999"]');
		const popoverInBody = document.body.querySelector('[data-footnote-popover="note999"]');
		expect(popoverInHost).toBeNull();
		expect(popoverInBody).not.toBeNull();
		expect(popoverInBody?.parentElement).toBe(document.body);
	});

	it("blocks global shortcuts ([, ], Alt+Arrow, Cmd/Ctrl+K) while a native Dialog is open", () => {
		const onSelectIssue = vi.fn();
		const onTogglePalette = vi.fn();

		function Harness({ dialogOpen }: { dialogOpen: boolean }) {
			useIssueStepShortcuts({ prevId: "I1", nextId: "I3", position: 2, total: 3 }, onSelectIssue);
			useEffect(() => listenWindow("keydown", (e) => { handleCmdKKeyDown(e, false, onTogglePalette); }), []);
			return (
				<>
					<CommandPalette open={false} onClose={() => {}} />
					<Dialog open={dialogOpen} onClose={() => {}} dialogRoleAttr="confirm-dialog" title="确认操作">
						<p>确认提示</p>
					</Dialog>
				</>
			);
		}

		act(() => {
			root.render(<Harness dialogOpen={true} />);
		});
		expect(document.querySelector('dialog[open][data-dialog-kind="confirm-dialog"]')).not.toBeNull();

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }));
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
		});
		expect(onSelectIssue).not.toHaveBeenCalled();
		expect(onTogglePalette).not.toHaveBeenCalled();

		// Closing Dialog restores global shortcuts
		act(() => {
			root.render(<Harness dialogOpen={false} />);
		});
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
		});
		expect(onSelectIssue).toHaveBeenCalledWith("I3");
		expect(onTogglePalette).toHaveBeenCalledTimes(1);
	});

	it("WorkbenchShell switches deliverables on explicit open and deduplicates canonical paths", () => {
		const now = Date.UTC(2026, 11, 15, 1, 0, 0);
		const store = new SyncStore();
		const issueV1: WireIssueSummary = {
			id: "I3685",
			title: "替换交付物回归",
			status: "doing",
			state: "in_progress",
			priority: 1,
			assigneeId: "user",
			updatedAt: now,
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [
				{ id: "path:mac:~/LeafAgent/deliver/v1.html", kind: "html", label: "v1.html",
					path: "mac:~/LeafAgent/deliver/v1.html" },
			],
			sources: [],
		};
		store.hydrate(makeBootstrap({ seq: 1, openIssues: [issueV1] }));

		let latestCtx: WorkbenchPaneContext | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					viewportWidth={1440}
					defaultSelectedIssueId="I3685"
					issueDetailPanel={(ctx) => {
						latestCtx = ctx;
						return <div data-issue={ctx.selectedIssueId ?? ""} />;
					}}
					artifactsPanel={(ctx) => (
						<div
							data-active-id={ctx.activeArtifactTab?.id ?? ""}
							data-active-path={ctx.activeArtifactTab?.path ?? ""}
							data-active-label={ctx.activeArtifactTab?.label ?? ""}
						/>
					)}
					chatPanel={<div />}
				/>,
			);
		});

		const panel = () => container.querySelector("[data-workspace-body]:not([hidden]) [data-active-id]")!;
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("false");

		act(() => {
			latestCtx?.openArtifacts(issueV1.artifactTabs ?? []);
		});
		expect(panel().getAttribute("data-active-path")).toBe("local:~/LeafAgent/deliver/v1.html");
		expect(container.querySelectorAll("[data-workspace-header] [data-artifact-tab]")).toHaveLength(1);

		// Opening v2.html switches active tab cleanly
		act(() => {
			latestCtx?.openArtifactTab({
				id: "path:local:~/LeafAgent/deliver/v2.html",
				kind: "html",
				label: "v2.html",
				path: "mac:~/LeafAgent/deliver/v2.html",
			});
		});
		expect(panel().getAttribute("data-active-id")).toBe("path:local:~/LeafAgent/deliver/v2.html");
		expect(panel().getAttribute("data-active-path")).toBe("local:~/LeafAgent/deliver/v2.html");
		expect(panel().getAttribute("data-active-label")).toBe("v2.html");
		expect(container.querySelectorAll("[data-workspace-header] [data-artifact-tab]")).toHaveLength(2);

		// Manually opening v2.html again via raw absolute path deduplicates against existing canonical tab (still 2 tabs)
		act(() => {
			latestCtx?.openArtifactTab({
				id: "manual:raw-v2",
				kind: "html",
				label: "v2.html",
				path: "/Users/example-user/LeafAgent/deliver/v2.html",
			});
		});
		expect(container.querySelectorAll("[data-workspace-header] [data-artifact-tab]")).toHaveLength(2);
		expect(panel().getAttribute("data-active-id")).toBe("path:local:~/LeafAgent/deliver/v2.html");
	});

	it("frame-bridge mirrors --*-surface and --*-edge semantic tokens for dark/light artifact parity", () => {
		const rootEl = document.createElement("div");
		rootEl.setAttribute("data-theme", "dark");
		rootEl.setAttribute("data-skin", "estuary");
		rootEl.style.setProperty("--ok-surface", "rgb(76 192 140 / 0.16)");
		rootEl.style.setProperty("--warn-edge", "rgb(229 168 78 / 0.38)");
		rootEl.style.setProperty("--danger-surface", "rgb(240 125 103 / 0.16)");
		rootEl.style.setProperty("--info-edge", "rgb(141 178 242 / 0.38)");

		const snap = readHostThemeSnapshot(rootEl);
		expect(snap.theme).toBe("dark");
		expect(snap.tokens["--ok-surface"]).toBe("rgb(76 192 140 / 0.16)");
		expect(snap.tokens["--warn-edge"]).toBe("rgb(229 168 78 / 0.38)");
		expect(snap.tokens["--danger-surface"]).toBe("rgb(240 125 103 / 0.16)");
		expect(snap.tokens["--info-edge"]).toBe("rgb(141 178 242 / 0.38)");
	});

	it("ChatPane renders no dead approval bar and never dispatches retired /api/approvals/:id/decide", async () => {
		const store = new SyncStore();
		const now = Date.UTC(2026, 11, 15, 2, 0, 0);
		const issue: WireIssueSummary = {
			id: "I3699",
			num: 3699,
			title: "Machine approval decide",
			status: "doing",
			state: "open",
			priority: 2,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
			createdAt: now,
			updatedAt: now,
		};
		store.hydrate(
			makeBootstrap({
				seq: 40,
				openIssues: [issue],
			}),
		);
		const seenCalls: Array<{ url: string; method?: string }> = [];

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if ((init?.method ?? "GET").toUpperCase() === "GET" && /^\/api\/issues\/[^/]+$/.test(url)) {
				return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: {
					"content-type": "application/json" } });
			}
			seenCalls.push({ url, method: init?.method });
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
		});

		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issue} issueId="I3699" />);
		});

		expect(container.querySelector("[data-approval-bar]")).toBeNull();
		expect(container.querySelector("[data-action-approve]")).toBeNull();
		expect(container.querySelector("[data-action-reject]")).toBeNull();
		expect(seenCalls.some((c) => c.url.includes("/api/approvals/"))).toBe(false);
	});
});

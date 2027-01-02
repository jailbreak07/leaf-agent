// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireActor, WireIssueDep } from "@/core/protocol/types.ts";
import { actorMatchesIssue, resolveActorScopedIssueIds, selectStageCollaborators } from "@/core/state/actor-label.ts";
import { collectIssueScopeIds, collectParentLinkPairs, expandIssuesWithAncestors } from "@/core/state/issue-classify.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchCollaborationTrigger } from "@/features/workbench/WorkbenchChrome.tsx";
import { WorkbenchCollaborationDrawer } from "@/features/workbench/WorkbenchCollaborationDrawer.tsx";
import { flushLazy } from "../helpers/dom.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";

const NOW = 1_765_000_000_000;
const MINUTE = 60_000;

describe("parent issue child-worker rollup", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.spyOn(Date, "now").mockReturnValue(NOW);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("collects descendant scope IDs and ancestor running propagation safely across parentId, parent deps, and cycles", () => {
		const issues = new Map([
			["I10", makeIssue({ id: "I10", state: "doing" })],
			["I11", makeIssue({ id: "I11", parentId: "I10", state: "doing" })],
			["I12", makeIssue({ id: "I12", state: "doing" })],
			["I13", makeIssue({ id: "I13", parentId: "I11", state: "doing" })],
			["I14", makeIssue({ id: "I14", parentId: "I15", state: "doing" })],
			["I15", makeIssue({ id: "I15", parentId: "I14", state: "doing" })],
		]);
		const deps: WireIssueDep[] = [
			{ id: "d-parent", kind: "parent", blockedId: "I10", blockerId: "I12" },
			{ id: "d-block", kind: "blocks", blockedId: "I10", blockerId: "I99" },
		];

		expect(collectIssueScopeIds("I10", issues, deps, ["I16"])).toEqual(["I10", "I12", "I11", "I16", "I13"]);
		expect(collectIssueScopeIds("I14", issues, deps)).toEqual(["I14", "I15"]);

		const links = collectParentLinkPairs(issues, deps);
		const expanded = expandIssuesWithAncestors(["I13"], links);
		expect([...expanded].sort()).toEqual(["I10", "I11", "I13"]);
		expect(expandIssuesWithAncestors(["I14"], links)).toEqual(new Set(["I14", "I15"]));

		const multiWorker: WireActor = {
			id: "w-mn",
			name: "w-mn",
			kind: "worker",
			status: "running",
			issueId: "I99",
			issueIds: ["I99", "I11", "I12"],
			updatedAt: NOW,
		};
		expect(actorMatchesIssue(multiWorker, ["I10", "I11", "I12"])).toBe(true);
		expect(resolveActorScopedIssueIds(multiWorker, ["I10", "I11", "I12"])).toEqual(["I11", "I12"]);
		expect(selectStageCollaborators([multiWorker], ["I10", "I11", "I12"]).map((a) => a.id)).toEqual(["w-mn"]);
	});

	it("aggregates active and historical child workers onto parent IssueDetailPane, live trigger, and drawer with M:N deduplication", async () => {
		const store = makeStore({
			serverTime: NOW,
			openIssues: [
				makeIssue({ id: "I10", title: "父工单总控", state: "doing", updatedAt: NOW }),
				makeIssue({ id: "I11", title: "子任务一", parentId: "I10", state: "doing", updatedAt: NOW }),
				makeIssue({ id: "I12", title: "子任务二", state: "doing", updatedAt: NOW }),
				makeIssue({ id: "I13", title: "子任务三", parentId: "I10", state: "doing", updatedAt: NOW }),
				makeIssue({ id: "I99", title: "无关工单", state: "doing", updatedAt: NOW }),
			],
			issueDeps: [
				{ id: "parent-I12-I10", kind: "parent", blockedId: "I10", blockerId: "I12" },
			],
			actors: [
				{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
				{
					id: "w-c1", name: "子单执行一", kind: "worker", status: "running",
					issueId: "I11", delegatedAt: NOW - 20 * MINUTE, activeTurnStartedAt: NOW - 12 * MINUTE, updatedAt: NOW - MINUTE,
				},
				{
					id: "w-c2", name: "子单执行二", kind: "worker", status: "running",
					issueId: "I12", delegatedAt: NOW - 10 * MINUTE, activeTurnStartedAt: NOW - 5 * MINUTE, updatedAt: NOW - 2 * MINUTE,
				},
				{
					id: "w-shared-children", name: "跨子单核验", kind: "worker", status: "waiting",
					issueId: "I11", issueIds: ["I11", "I12"], delegatedAt: NOW - 3 * MINUTE, updatedAt: NOW - 30_000,
				},
				{
					id: "w-parent-and-child", name: "父子联动助手", kind: "worker", status: "running",
					issueId: "I10", issueIds: ["I10", "I13"], delegatedAt: NOW - 8 * MINUTE, activeTurnStartedAt: NOW - 6 * MINUTE, updatedAt: NOW - 45_000,
				},
				{
					id: "w-unrelated", name: "其他单助手", kind: "worker", status: "running",
					issueId: "I99", delegatedAt: NOW - 30 * MINUTE, activeTurnStartedAt: NOW - 25 * MINUTE, updatedAt: NOW,
				},
			],
		});

		const remoteByIssue: Record<string, unknown[]> = {
			I10: [
				{ id: "w-parent-and-child", name: "父子联动助手", kind: "worker", status: "running", issueId: "I10,I13", delegatedAt: NOW - 8 * MINUTE, updatedAt: NOW - 45_000 },
				{ id: "w-unrelated", name: "其他单助手", kind: "worker", status: "running", issueId: "I99", updatedAt: NOW },
			],
			I11: [
				{ id: "w-c1", name: "子单执行一", kind: "worker", status: "running", issueId: "I11", delegatedAt: NOW - 20 * MINUTE, updatedAt: NOW - MINUTE },
				{ id: "w-shared-children", name: "跨子单核验", kind: "worker", status: "waiting", issueId: "I11,I12", delegatedAt: NOW - 3 * MINUTE, updatedAt: NOW - 30_000 },
			],
			I12: [
				{ id: "w-c2", name: "子单执行二", kind: "worker", status: "running", issueId: "I12", delegatedAt: NOW - 10 * MINUTE, updatedAt: NOW - 2 * MINUTE },
				{ id: "w-shared-children", name: "跨子单核验", kind: "worker", status: "waiting", issueId: "I11,I12", delegatedAt: NOW - 3 * MINUTE, updatedAt: NOW - 30_000 },
			],
			I13: [
				{ id: "w-parent-and-child", name: "父子联动助手", kind: "worker", status: "running", issueId: "I10,I13", delegatedAt: NOW - 8 * MINUTE, updatedAt: NOW - 45_000 },
				{ id: "w-hist-c3", name: "子单历史调研", kind: "worker", status: "closed", issueId: "I13", delegatedAt: NOW - 40 * MINUTE, updatedAt: NOW - 35 * MINUTE },
			],
		};

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const rawUrl = String(input);
			if (rawUrl.startsWith("/api/issues/I10")) {
				return jsonRes({ id: "I10", title: "父工单总控", status: "doing", state: "doing", body: "拆分子单并行推进", children: ["I11", "I12", "I13"], replies: [], history: [], updatedAt: NOW });
			}
			if (rawUrl.startsWith("/api/agents")) {
				const u = new URL(rawUrl, "http://localhost");
				const target = u.searchParams.get("issueId") ?? "";
				return jsonRes({ agents: remoteByIssue[target] ?? [], more: false });
			}
			return jsonRes({});
		}) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchImpl);

		const cache = new ColdCache();
		const onSelectIssue = vi.fn();

		act(() => {
			root.render(
				<div>
					<WorkbenchCollaborationTrigger selectedIssueId="I10" open onClick={() => {}} store={store} />
					<IssueDetailPane issueId="I10" store={store} cache={cache} fetchImpl={fetchImpl} onOpenCollaboration={() => {}} onSelectIssue={onSelectIssue} />
					<WorkbenchCollaborationDrawer modal={false} selectedIssueId="I10" onClose={() => {}} onSelectIssue={onSelectIssue} store={store} />
				</div>,
			);
		});

		await flushLazy(() => container.querySelector("[data-issue-workers-summary]")?.textContent === "4 个后台任务运行中 · 已耗时 12 分钟（共派 5 个）");

		expect(container.querySelector("[data-issue-status-badge]")?.textContent).toContain("推进中");
		expect(container.querySelector("[data-issue-workers-summary]")?.textContent).toBe("4 个后台任务运行中 · 已耗时 12 分钟（共派 5 个）");

		const trigger = container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!;
		expect(trigger.getAttribute("data-presence")).toBe("waiting");
		expect(trigger.querySelector("[data-collaboration-count]")?.textContent).toBe("3 路并行中 · 1 待确认 · 12 分钟");

		const drawer = container.querySelector<HTMLElement>("[data-collaboration-drawer]")!;
		expect(drawer.querySelector("[data-collaboration-total]")?.textContent).toBe("本单共派发 5 个任务（含子单 4 个）");
		const rowIds = [...drawer.querySelectorAll<HTMLElement>("[data-collaborator-row]")].map((el) => el.dataset.collaboratorRow);
		expect(rowIds.sort()).toEqual(["w-c1", "w-c2", "w-hist-c3", "w-parent-and-child", "w-shared-children"]);
		expect(drawer.querySelector('[data-collaborator-row="w-unrelated"]')).toBeNull();

		const c1Row = drawer.querySelector<HTMLElement>('[data-collaborator-row="w-c1"]')!;
		expect(c1Row.textContent).toContain("子任务一");
		expect(c1Row.querySelector("[data-collaborator-child-badge]")?.textContent).toBe("子单");
		const c1Pill = c1Row.querySelector<HTMLButtonElement>('[data-collaborator-issue="I11"]')!;
		expect(c1Pill.dataset.collaboratorChildIssue).toBe("true");
		expect(c1Pill.textContent).toBe("I11");

		const sharedRow = drawer.querySelector<HTMLElement>('[data-collaborator-row="w-shared-children"]')!;
		expect([...sharedRow.querySelectorAll("[data-collaborator-issue]")].map((el) => el.textContent)).toEqual(["I11", "I12"]);

		const parentChildRow = drawer.querySelector<HTMLElement>('[data-collaborator-row="w-parent-and-child"]')!;
		expect([...parentChildRow.querySelectorAll("[data-collaborator-issue]")].map((el) => el.textContent)).toEqual(["I10", "I13"]);
		expect(parentChildRow.querySelector<HTMLElement>('[data-collaborator-issue="I10"]')?.dataset.collaboratorChildIssue).toBeUndefined();
		expect(parentChildRow.querySelector<HTMLElement>('[data-collaborator-issue="I13"]')?.dataset.collaboratorChildIssue).toBe("true");

		const histRow = drawer.querySelector<HTMLElement>('[data-collaborator-row="w-hist-c3"]')!;
		expect(histRow.querySelector('[data-collaborator-issue="I13"]')?.textContent).toBe("I13");
		expect(histRow.querySelector("[data-collaborator-runtime]")?.textContent).toBe("耗时 5 分钟");

		act(() => c1Pill.click());
		expect(onSelectIssue).toHaveBeenCalledWith("I11");
	});

	it("picks up historical workers for closed children listed in detail.children and live children arriving via SSE", async () => {
		const store = makeStore({
			serverTime: NOW,
			openIssues: [
				makeIssue({ id: "I20", title: "动态拆单父工单", state: "doing", updatedAt: NOW }),
			],
		});

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const rawUrl = String(input);
			if (rawUrl.startsWith("/api/issues/I20")) {
				return jsonRes({ id: "I20", title: "动态拆单父工单", status: "doing", state: "doing", body: "正文", children: ["I21"], replies: [], history: [], updatedAt: NOW });
			}
			if (rawUrl.startsWith("/api/agents")) {
				const u = new URL(rawUrl, "http://localhost");
				if (u.searchParams.get("issueId") === "I21") {
					return jsonRes({
						agents: [{ id: "w-closed-child", name: "已结子单任务", kind: "worker", status: "closed", issueId: "I21", delegatedAt: NOW - 15 * MINUTE, updatedAt: NOW - 10 * MINUTE }],
						more: false,
					});
				}
				return jsonRes({ agents: [], more: false });
			}
			return jsonRes({});
		}) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchImpl);

		const cache = new ColdCache();
		act(() => {
			root.render(
				<div>
					<WorkbenchCollaborationTrigger selectedIssueId="I20" open={false} onClick={() => {}} store={store} />
					<IssueDetailPane issueId="I20" store={store} cache={cache} fetchImpl={fetchImpl} onOpenCollaboration={() => {}} />
				</div>,
			);
		});

		await flushLazy(() => container.querySelector("[data-issue-workers-summary]")?.textContent === "已派过 1 个后台任务");
		expect(container.querySelector("[data-issue-status-badge]")?.textContent).toContain("待继续");
		expect(container.querySelector("[data-issue-workers-summary]")?.textContent).toBe("已派过 1 个后台任务");

		// Live child sub-issue + running worker arrive over SSE
		act(() => {
			store.applyBatch([
				{
					seq: store.appliedSeq + 1,
					op: "upsert",
					entityType: "issue",
					entityId: "I22",
					payload: makeIssue({ id: "I22", title: "新拆子单", parentId: "I20", state: "doing", updatedAt: NOW }),
				},
				{
					seq: store.appliedSeq + 2,
					op: "upsert",
					entityType: "actor",
					entityId: "w-live-child",
					payload: {
						id: "w-live-child",
						name: "实时子单助手",
						kind: "worker",
						status: "running",
						issueId: "I22",
						delegatedAt: NOW - 4 * MINUTE,
						activeTurnStartedAt: NOW - 4 * MINUTE,
						updatedAt: NOW,
					},
				},
			]);
		});

		await flushLazy(() => container.querySelector("[data-issue-workers-summary]")?.textContent?.includes("1 个后台任务运行中") === true);
		expect(container.querySelector("[data-issue-status-badge]")?.textContent).toContain("推进中");
		expect(container.querySelector("[data-issue-workers-summary]")?.textContent).toBe("1 个后台任务运行中 · 已耗时 4 分钟（共派 2 个）");
		expect(container.querySelector("[data-collaboration-count]")?.textContent).toBe("1 路并行中 · 4 分钟");
	});
});

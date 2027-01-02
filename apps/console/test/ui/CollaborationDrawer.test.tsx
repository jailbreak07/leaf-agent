// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireActor } from "@/core/protocol/types.ts";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";

const NOW = 1_760_000_000_000;
type RuntimeWireActor = WireActor & { workspaceState?: string };

describe("CollaborationDrawer truthful workspace isolation copy", () => {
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

	it("excludes inactive, failed, held and just-stopped workers from shared directory warnings", async () => {
		const worker: WireActor = { id: "running", name: "测试", kind: "worker", status: "running", workDir: "/demo", issue_id: "I4807", updatedAt: NOW };
		const held = { kind: "held", updatedAt: NOW } as const;
		const actors: WireActor[] = [
			worker,
			{ ...worker, id: "unrelated", issue_id: "I1" },
			{ ...worker, id: "waiting", status: "waiting" },
			{ ...worker, id: "idle", status: "idle" },
			{ ...worker, id: "error", status: "idle", statusLine: "[turn_failed] timeout" },
			{ ...worker, id: "held", status: "idle", runtimeState: held },
			{ ...worker, id: "closed", status: "closed", runtimeState: held },
		];
		act(() => root.render(<CollaborationDrawer open selectedIssueId="I4807" actors={actors} onClose={() => {}} onStopActor={async () => {}} />));
		expect(container.querySelector('input[type="checkbox"]')).toBeNull();
		expect(container.querySelector('[data-collaborator-row="unrelated"]')).toBeNull();
		expect(container.querySelector('[data-collaborator-row="idle"]')?.textContent).toContain("空闲");
		expect(container.querySelector('[data-collaborator-row="closed"]')?.textContent).toContain("已结束");
		expect(container.querySelector('[data-collaborator-row="error"]')?.textContent).toContain("失败");
		expect(container.querySelector('[data-collaborator-row="held"]')?.textContent).toContain("已搁置");
		expect(container.querySelector('[data-collaboration-basis-kind="shared-dir"]')).not.toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>('[data-stop-actor="waiting"]')!.click());
		expect(container.querySelector('[data-collaboration-basis-kind="shared-dir"]')).toBeNull();
		expect(container.textContent).not.toContain("共享目录");
		expect(container.querySelector("header")?.textContent).toContain("1 路并行中");
		expect(container.querySelector("header")?.textContent).not.toContain("待确认");
	});

	it("shows isolated-branch guarantee only when all collaborators run in distinct Git worktrees", () => {
		const actors: WireActor[] = [
			{
				id: "del-sim-1111aaaa",
				name: "成员一",
				kind: "worker",
				status: "running",
				issueId: "I4645",
				workDir: "/workspace/xwt/repo/w1",
				updatedAt: NOW,
				meta: { branch: "leaf/w1/head", baseCommit: "deadbeef1234" },
			},
			{
				id: "del-model-2222bbbb",
				name: "成员二",
				kind: "worker",
				status: "running",
				issueId: "I4645",
				workDir: "/workspace/xwt/repo/w2",
				updatedAt: NOW - 1000,
				meta: { worktreeBranch: "leaf/w2/head", baseBranch: "main", baseCommit: "deadbeef1234" },
			},
		];

		act(() => {
			root.render(<CollaborationDrawer open actors={actors} onClose={() => {}} />);
		});

		const note = container.querySelector("[data-collaboration-basis-note]");
		expect(note?.getAttribute("data-collaboration-basis-kind")).toBe("isolated");
		expect(note?.textContent).toContain("并行协作者均基于派发时已提交版本拉出独立分支");
		expect(note?.textContent).toContain("不受你后续本地保存影响");
		expect(container.querySelector('[data-collaborator-row="del-sim-1111aaaa"] [data-collaborator-branch]')?.textContent).toContain("leaf/w1/head");
	});

	it("warns truthfully when two collaborators share the same non-Git directory", () => {
		const sharedDir = "/workspace/leaf/Master";
		const actors: RuntimeWireActor[] = [
			{
				id: "del-model-aaaa1111",
				name: "discovery-r114-a",
				kind: "worker",
				status: "running",
				issueId: "I4644",
				workDir: sharedDir,
				workspaceState: "dir",
				updatedAt: NOW,
			},
			{
				id: "del-model-bbbb2222",
				name: "discovery-r114-b",
				kind: "worker",
				status: "running",
				issueId: "I4644",
				workDir: `${sharedDir}/`,
				workspaceState: "dir",
				updatedAt: NOW - 1000,
			},
		];

		act(() => {
			root.render(<CollaborationDrawer open actors={actors} onClose={() => {}} />);
		});

		const note = container.querySelector("[data-collaboration-basis-note]");
		expect(note?.getAttribute("data-collaboration-basis-kind")).toBe("shared-dir");
		expect(note?.textContent).toContain("共用同一工作目录");
		expect(note?.textContent).toContain("未拉出独立 Git 分支");
		expect(note?.textContent).not.toContain("拉出独立分支");
		expect(note?.textContent).not.toContain("不受你后续本地保存影响");

		const pills = [...container.querySelectorAll("[data-collaborator-branch]")].map((el) => el.textContent);
		expect(pills).toEqual(["共享目录 · Master", "共享目录 · Master"]);
	});

	it("does not promise isolation when two collaborators share the same Git workDir", () => {
		const actors: WireActor[] = [
			{
				id: "w1",
				name: "核对一",
				kind: "worker",
				status: "running",
				workDir: "/workspace/demo-repo",
				updatedAt: NOW,
				meta: { branch: "main", headSha: "a1b2c3d4e5f6" },
			},
			{
				id: "w2",
				name: "核对二",
				kind: "worker",
				status: "running",
				workDir: "/workspace/demo-repo",
				updatedAt: NOW - 1000,
				meta: { branch: "main", headSha: "a1b2c3d4e5f6" },
			},
		];

		act(() => {
			root.render(<CollaborationDrawer open actors={actors} onClose={() => {}} />);
		});

		const note = container.querySelector("[data-collaboration-basis-note]");
		expect(note?.getAttribute("data-collaboration-basis-kind")).toBe("shared-dir");
		expect(note?.textContent).toContain("共用同一工作目录");
		expect(note?.textContent).not.toContain("不受你后续本地保存影响");
	});

	it("explains non-Git plain directory honestly for a single non-Git collaborator", () => {
		const actors: RuntimeWireActor[] = [
			{
				id: "w-plain",
				name: "文档整理",
				kind: "worker",
				status: "running",
				workDir: "/tmp/notes-folder",
				workspaceState: "dir",
				updatedAt: NOW,
			},
		];

		act(() => {
			root.render(<CollaborationDrawer open actors={actors} onClose={() => {}} />);
		});

		const note = container.querySelector("[data-collaboration-basis-note]");
		expect(note?.getAttribute("data-collaboration-basis-kind")).toBe("plain-dir");
		expect(note?.textContent).toContain("普通目录");
		expect(note?.textContent).toContain("互相可见");
		expect(note?.textContent).not.toContain("不受你后续本地保存影响");
		expect(container.querySelector("[data-collaborator-branch]")?.textContent).toBe("普通目录 · notes-folder");
	});

	it("does not claim isolated worktree branch for root or dir-bound Git directory actor", () => {
		const actors: WireActor[] = [
			{
				id: "agent1",
				name: "Leaf Agent",
				kind: "root",
				status: "running",
				workDir: "/workspace/repo",
				updatedAt: NOW,
				meta: { branch: "main", headSha: "1234567890ab" },
			},
		];

		act(() => {
			root.render(<CollaborationDrawer open actors={actors} onClose={() => {}} />);
		});

		const note = container.querySelector("[data-collaboration-basis-note]");
		expect(note?.getAttribute("data-collaboration-basis-kind")).toBe("plain-dir");
		expect(note?.textContent).toContain("直接在当前目录执行（未单独隔离分支）");
		expect(note?.textContent).not.toContain("工作树");
		expect(note?.textContent).not.toContain("不受你后续本地保存影响");
	});

	it("handles mixed isolated-branch and shared-directory collaborators without blanket isolation claims", () => {
		const actors: WireActor[] = [
			{
				id: "w-iso",
				name: "分支开发",
				kind: "worker",
				status: "running",
				workDir: "/workspace/xwt/repo/w-iso",
				updatedAt: NOW,
				meta: { worktreeBranch: "leaf/w-iso/head", baseCommit: "deadbeef1234" },
			},
			{
				id: "w-shared-1",
				name: "共享核对一",
				kind: "worker",
				status: "running",
				workDir: "/workspace/leaf/Master",
				updatedAt: NOW - 1000,
			},
			{
				id: "w-shared-2",
				name: "共享核对二",
				kind: "worker",
				status: "running",
				workDir: "/workspace/leaf/Master",
				updatedAt: NOW - 2000,
			},
		];

		act(() => {
			root.render(<CollaborationDrawer open actors={actors} onClose={() => {}} />);
		});

		const note = container.querySelector("[data-collaboration-basis-note]");
		expect(note?.getAttribute("data-collaboration-basis-kind")).toBe("mixed");
		expect(note?.textContent).toContain("仅处于独立分支的协作者");
		expect(note?.textContent).toContain("其余成员共用同一目录");
		expect(note?.textContent).not.toContain("并行协作者均基于");
		expect(container.querySelector('[data-collaborator-row="w-iso"] [data-collaborator-branch]')?.textContent).toContain("leaf/w-iso/head");
		expect(container.querySelector('[data-collaborator-row="w-shared-1"] [data-collaborator-branch]')?.textContent).toBe("共享目录 · Master");
	});

	it("omits basis banner when collaborators carry no workspace or Git metadata", () => {
		const actors: WireActor[] = [
			{
				id: "w-unknown",
				name: "未知目录任务",
				kind: "worker",
				status: "running",
				updatedAt: NOW,
			},
		];

		act(() => {
			root.render(<CollaborationDrawer open actors={actors} onClose={() => {}} />);
		});

		expect(container.querySelector("[data-collaboration-basis-note]")).toBeNull();
	});

	it("does not close modal drawer when dragging text selection out onto backdrop, and closes on genuine backdrop click", () => {
		const fire = (el: Element, type: "pointerdown" | "pointerup" | "pointercancel" | "mousedown" | "mouseup" | "click", init: MouseEventInit = {}) => {
			const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
			el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0, ...init }));
		};
		const onClose = vi.fn();
		const actors: WireActor[] = [
			{ id: "w-drag", name: "后台分析助手", kind: "worker", status: "running", updatedAt: NOW },
		];
		act(() => root.render(<CollaborationDrawer open modal actors={actors} onClose={onClose} />));

		const backdrop = container.querySelector<HTMLElement>("[data-collaboration-drawer-backdrop]")!;
		const drawer = container.querySelector<HTMLElement>("[data-collaboration-drawer]")!;
		const row = container.querySelector<HTMLElement>('[data-collaborator-row="w-drag"]')!;

		// Drag text selection from inside drawer row out onto backdrop (mouse & pointer)
		act(() => {
			fire(row, "mousedown");
			fire(backdrop, "mouseup");
			fire(backdrop, "click");
			fire(row, "pointerdown");
			fire(backdrop, "pointerup");
			fire(backdrop, "click");
		});
		expect(onClose).not.toHaveBeenCalled();

		// Press on backdrop, release inside drawer -> browser fires click on common ancestor (backdrop)
		act(() => {
			fire(backdrop, "pointerdown");
			fire(backdrop, "mousedown");
			fire(drawer, "pointerup");
			fire(drawer, "mouseup");
			fire(backdrop, "click");
		});
		expect(onClose).not.toHaveBeenCalled();

		// Bare click, right-click, and pointercancel must NOT close
		act(() => {
			fire(backdrop, "click");
			fire(backdrop, "pointerdown", { button: 2 });
			fire(backdrop, "mousedown", { button: 2 });
			fire(backdrop, "click", { button: 2 });
			fire(backdrop, "pointerdown");
			fire(backdrop, "pointercancel");
			fire(backdrop, "click");
		});
		expect(onClose).not.toHaveBeenCalled();

		// Genuine backdrop click (pointer and mouse sequences) closes modal drawer
		act(() => {
			fire(backdrop, "pointerdown");
			fire(backdrop, "pointerup");
			fire(backdrop, "click");
		});
		expect(onClose).toHaveBeenCalledTimes(1);

		act(() => {
			fire(backdrop, "mousedown");
			fire(backdrop, "mouseup");
			fire(backdrop, "click");
		});
		expect(onClose).toHaveBeenCalledTimes(2);

		// Toggling modal off disarms any pending press and does not close when modal=false
		act(() => {
			fire(backdrop, "pointerdown");
			fire(backdrop, "mousedown");
		});
		act(() => root.render(<CollaborationDrawer open modal={false} actors={actors} onClose={onClose} />));
		act(() => root.render(<CollaborationDrawer open modal actors={actors} onClose={onClose} />));
		act(() => {
			fire(backdrop, "click");
		});
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it("renders child-issue workers in parent scope with child badges, titles, and M:N deduplication", () => {
		const onSelectIssue = vi.fn();
		const onClose = vi.fn();
		const sharedWorker: WireActor = {
			id: "w-mn",
			name: "跨子单任务",
			kind: "worker",
			status: "running",
			issueId: "I11",
			issueIds: ["I11", "I12"],
			updatedAt: NOW,
		};
		const actors: WireActor[] = [
			{ id: "w-parent", name: "父单任务", kind: "worker", status: "running", issueId: "I10", updatedAt: NOW - 1000 },
			sharedWorker,
			{ ...sharedWorker },
			{ id: "w-unrelated", name: "无关任务", kind: "worker", status: "running", issueId: "I99", updatedAt: NOW },
		];
		const issueTitles = new Map([
			["I10", "父工单"],
			["I11", "子工单一"],
			["I12", "子工单二"],
		]);
		act(() => {
			root.render(
				<CollaborationDrawer
					open
					selectedIssueId="I10"
					scopeIssueIds={["I10", "I11", "I12"]}
					actors={actors}
					issueTitles={issueTitles}
					onClose={onClose}
					onSelectIssue={onSelectIssue}
				/>,
			);
		});

		expect(container.querySelector("[data-collaboration-total]")?.textContent).toBe("本单共派发 2 个任务（含子单 1 个）");
		expect(container.querySelectorAll("[data-collaborator-row]").length).toBe(2);
		expect(container.querySelector('[data-collaborator-row="w-unrelated"]')).toBeNull();
		const mnRow = container.querySelector<HTMLElement>('[data-collaborator-row="w-mn"]')!;
		expect(mnRow.textContent).toContain("子工单一");
		expect(mnRow.querySelectorAll("[data-collaborator-child-badge]").length).toBe(2);
		const childBtn = mnRow.querySelector<HTMLButtonElement>('[data-collaborator-issue="I12"]')!;
		expect(childBtn.dataset.collaboratorChildIssue).toBe("true");
		act(() => childBtn.click());
		expect(onSelectIssue).toHaveBeenCalledWith("I12");
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

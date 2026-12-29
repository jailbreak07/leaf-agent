// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireIssueDetail, WireIssueSummary } from "@/core/protocol/types.ts";
import { draftKeyForIssue, readDraft } from "@/core/state/drafts.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { CLOSE_UNDO_WINDOW_MS } from "@/core/state/issue-classify.ts";
import { normalizeIssueDetail } from "@/features/issue/issue-detail-normalizer.ts";
import { ToastHost } from "@/ui/index.ts";

function makeIssue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
  return {
    title: `工单 ${overrides.id}`,
    state: "open",
    priority: 1,
    assigneeId: "agent1",
    projectId: "proj1",
    updatedAt: Date.UTC(2026, 11, 6, 4, 0, 0),
    bodyPreview: "预览内容",
    hasArtifacts: false,
    artifactCount: 0,
    sources: [],
    ...overrides,
  };
}

function makeBootstrap(issues: WireIssueSummary[]): BootstrapResponse {
  const now = Date.UTC(2026, 11, 6, 4, 0, 0);
  return {
    epoch: "e1",
    minSeq: 1,
    seq: 1,
    serverTime: now,
    build: "test",
    actors: [
      { id: "agent1", name: "凭据与接入", kind: "worker", status: "running", updatedAt: now },
      { id: "proj1", name: "控制台重构", kind: "project", status: "idle", updatedAt: now },
    ],
    openIssues: issues,
    issueDeps: [
      { id: "dep1", blockedId: "I3501", blockerId: "I3400", kind: "waits" },
      { id: "dep2", blockedId: "I3599", blockerId: "I3501", kind: "blocks" },
    ],
    recentMessages: [],
    unreadRepliesCount: 0,
  };
}

// The diff panel shares fetchImpl and can request its summary during any assertion.
function mockIssueDetailFetch(issueId: string, getDetail: () => Promise<Response>): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
    if (path === `/api/issues/${issueId}`) return getDetail();
    if (path === `/api/issues/${issueId}/diff`) return Response.json({ reviews: [] });
    return new Response(null, { status: 404 });
  });
}

describe("Issue detail actions, relation folding, and history entries", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: SyncStore;
  let cache: ColdCache;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    store = new SyncStore();
    cache = new ColdCache();
    store.hydrate(
      makeBootstrap([
        makeIssue({
          id: "I3501",
          title: "带回执的主工单",
          bodyPreview: "摘要内容。\n\n![[deliverables/I3501/spec.md]]",
          hasArtifacts: true,
          artifactCount: 1,
          artifactTabs: [{ id: "tab1", kind: "md", label: "spec.md", path: "deliverables/I3501/spec.md" }],
          latestReceipt: {
            replyId: "r1",
            deliveredAt: new Date(2026, 11, 6, 3, 21, 0).getTime(),
            wokenAt: new Date(2026, 11, 6, 3, 22, 0).getTime(),
            readAt: new Date(2026, 11, 6, 3, 23, 0).getTime(),
            readerName: "凭据与接入",
          },
        }),
        makeIssue({ id: "I3502", title: "快速切换目标单", parentId: "I3501" }),
        makeIssue({
          id: "I3503",
          title: "采购测试域名",
          spendAmount: 199,
          approvalVersion: 3,
        }),
      ]),
    );
  });

  afterEach(() => {
    for (const item of undoScheduler.getPending()) {
      undoScheduler.cancel(item.id);
    }
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps the left pane free of any competing textarea / bottom dock and opens record/file refs in artifacts",
  	async () => {
    const detailWithRefs: WireIssueDetail = {
      ...store.getIssueById("I3501")!,
      body: "详见 [[note3081775]]、[[I3502]] 与 [[/tmp/example-workspace/docs/spec.md]]。",
    };
    const fetchImpl: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify(detailWithRefs), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const onSelectIssue = vi.fn();
    const onOpenArtifacts = vi.fn();

    await act(async () => {
      root.render(
        <IssueDetailPane
          issueId="I3501"
          store={store}
          cache={cache}
          fetchImpl={fetchImpl}
          onSelectIssue={onSelectIssue}
          onOpenArtifacts={onOpenArtifacts}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // No bottom dock and no competing textarea; open issues show 关闭 (top status area), never a bogus 退回.
    expect(container.querySelectorAll("textarea")).toHaveLength(0);
    // the redundant 「回复」 focus button is gone (the right-hand composer is the single reply box).
    expect(container.querySelector("[data-action-reply-focus]")).toBeNull();
    expect(container.querySelector("[data-action-return]")).toBeNull();
    expect(container.querySelector("[data-action-reopen]")).toBeNull();
    act(() => {
      container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")?.click();
    });
    expect(container.querySelector("[data-action-close]")).not.toBeNull();

    // Zero raw literal double-bracket syntax or raw internal IDs in rendered body.
    const bodyText = container.querySelector("[data-issue-body]")?.textContent ?? "";
    expect(bodyText).not.toContain("[[");
    expect(bodyText).not.toContain("]]");
    expect(bodyText).not.toContain("note3081775");
    expect(bodyText).toContain("¹");
    expect(bodyText).toContain("I3502");
    expect(bodyText).toContain("spec.md");

    // Clicking note ref opens record tab in artifacts; clicking issue ref navigates to issue.
    act(() => {
      container.querySelector<HTMLElement>('[data-ref="note3081775"]')?.click();
    });
    expect(onOpenArtifacts).toHaveBeenCalledWith([
      expect.objectContaining({ kind: "record", recordId: "note3081775" }),
    ]);

    act(() => {
      container.querySelector<HTMLElement>('[data-ref="I3502"]')?.click();
    });
    expect(onSelectIssue).toHaveBeenCalledWith("I3502");
  });

  it("deduplicates raw and canonical deliverable paths so IssueDetail button count matches canonical tabs",
  	async () => {
    store.hydrate(
      makeBootstrap([
        makeIssue({
          id: "I9",
          title: "对齐报告",
          hasArtifacts: true,
          artifactCount: 4,
          artifactTabs: [
            { id: "I9:f1", kind: "html", label: "report.html",
              path: "/workspace/LeafAgent/projects/a/report.html" },
            { id: "I9:f2", kind: "md", label: "brief.md", path: "/workspace/LeafAgent/projects/a/brief.md" },
            { id: "I9:f3", kind: "md", label: "track-a.md", path: "/workspace/LeafAgent/projects/a/track-a.md" },
            { id: "I9:f4", kind: "md", label: "track-b.md", path: "/workspace/LeafAgent/projects/a/track-b.md" },
          ],
        }),
      ]),
    );

    const detailPayload = {
      id: "I9",
      title: "对齐报告",
      status: "open",
      body: "![[/workspace/LeafAgent/projects/a/report.html]]\n[[/workspace/LeafAgent/projects/a/brief.md]]",
      files: [
        { n: 1, name: "report.html", format: "html", path: "/workspace/LeafAgent/projects/a/report.html",
          target: "mac:~/LeafAgent/projects/a/report.html", deliverable: {
            path: "mac:~/LeafAgent/projects/a/report.html", v: 1 } },
        { n: 2, name: "brief.md", format: "md", path: "/workspace/LeafAgent/projects/a/brief.md",
          target: "mac:~/LeafAgent/projects/a/brief.md", deliverable: {
            path: "mac:~/LeafAgent/projects/a/brief.md", v: 1 } },
        { n: 3, name: "track-a.md", format: "md", path: "/workspace/LeafAgent/projects/a/track-a.md",
          target: "mac:~/LeafAgent/projects/a/track-a.md", deliverable: {
            path: "mac:~/LeafAgent/projects/a/track-a.md", v: 1 } },
        { n: 4, name: "track-b.md", format: "md", path: "/workspace/LeafAgent/projects/a/track-b.md",
          target: "mac:~/LeafAgent/projects/a/track-b.md", deliverable: {
            path: "mac:~/LeafAgent/projects/a/track-b.md", v: 1 } },
      ],
    };

    const fetchImpl: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify(detailPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const onOpenArtifacts = vi.fn();

    await act(async () => {
      root.render(
        <IssueDetailPane
          issueId="I9"
          store={store}
          cache={cache}
          fetchImpl={fetchImpl}
          onOpenArtifacts={onOpenArtifacts}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("[data-issue-artifacts-summary]")).toBeNull();
    const embedCard = container.querySelector(
      '[data-ref-embed-card="/workspace/LeafAgent/projects/a/report.html"]');
    expect(embedCard).not.toBeNull();
    expect(embedCard?.textContent).toContain("report.html");
    const openBtn = embedCard!.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!;

    act(() => {
      openBtn.click();
    });
    expect(onOpenArtifacts).toHaveBeenCalledTimes(1);
    const openedTabs = onOpenArtifacts.mock.calls[0]?.[0] as Array<{ path?: string }>;
    expect(openedTabs).toHaveLength(4);
    expect(new Set(openedTabs.map((t) => t.path)).size).toBe(4);
  });

  it("places relation metadata below body/result and collapses large child lists by default", async () => {
    const manyChildren = Array.from({ length: 22 }, (_, i) => `I27${String(i).padStart(2, "0")}`);
    const detailPayload = {
      id: "I2616",
      title: "包含大量子工单的主工单",
      status: "in_progress",
      priority: 1,
      body: "首屏必须立即可见的工单正文内容。",
      result: "阶段性执行结果。",
      blockedBy: ["I2600"],
      blocks: ["I2699"],
      children: manyChildren,
    };

    const fetchImpl: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify(detailPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await act(async () => {
      root.render(
        <IssueDetailPane issueId="I2616" store={store} cache={cache} fetchImpl={fetchImpl} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const bodyEl = container.querySelector("[data-issue-body]")!;
    const relationsEl = container.querySelector("[data-issue-relations]")!;
    expect(bodyEl).not.toBeNull();
    expect(relationsEl).not.toBeNull();

    // Relations section must come AFTER the issue body in DOM order.
    const pos = bodyEl.compareDocumentPosition(relationsEl);
    expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // With 24 total relations (> 6), collapsible <details> defaults to collapsed with counts.
    const details = relationsEl.querySelector("details")!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(relationsEl.textContent).toContain("子工单 22");

    // Clicking the summary toggle expands the relations section.
    const toggle = relationsEl.querySelector<HTMLElement>("[data-issue-relations-toggle]")!;
    act(() => {
      toggle.click();
    });
    expect(details.open).toBe(true);
    expect(relationsEl.querySelector("[data-relation-id='I2700']")).not.toBeNull();
  });

  it(
  	"closing via IssueHeaderBar overflow menu uses a cancelable 5s Undo toast, reopening stays " +
  		"1-click, and ChatPane draft is never stolen",
  	async () => {
    vi.useFakeTimers();
    const submitter = vi.fn().mockResolvedValue(undefined);
    const issue = store.getIssueById("I3501")!;
    localStorage.setItem(draftKeyForIssue("I3501"), "右侧对话草稿不应被偷走");
    expect(CLOSE_UNDO_WINDOW_MS).toBe(5_000);
    const stateMeta = { column: "doing" as const, label: "进行中", tone: "live" as const, blockers: [] };
    const undoToastButton = () =>
      [...document.querySelectorAll<HTMLButtonElement>("[role='status'] button")].find((b) =>
      	b.textContent?.includes("撤回"));
    const openMenu = () => act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")?.click());

    act(() => {
      root.render(
        <>
          <IssueHeaderBar issueId={issue.id} isModal={false} backLabel="收件箱" stateMeta={stateMeta}
          	effectiveIssue={issue} onSubmitAction={submitter} store={store} />
          <ToastHost />
        </>,
      );
    });
    openMenu();
    expect(container.querySelector("[data-action-reopen]")).toBeNull();
    const closeBtn = container.querySelector<HTMLButtonElement>("[data-action-close]")!;
		expect(closeBtn.textContent).toContain("标记完成");
    expect(closeBtn.querySelector('[data-issue-glyph="done"]')).not.toBeNull();
    act(() => {
      closeBtn.click();
    });
    expect(submitter).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("即将标记完成");
    expect(undoToastButton()).toBeTruthy();
    expect(readDraft(draftKeyForIssue("I3501"))).toBe("右侧对话草稿不应被偷走");

    await act(async () => {
      vi.advanceTimersByTime(4_000);
      await Promise.resolve();
    });
    expect(submitter).not.toHaveBeenCalled();
    act(() => {
      undoToastButton()?.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(submitter).not.toHaveBeenCalled();
    expect(readDraft(draftKeyForIssue("I3501"))).toBe("右侧对话草稿不应被偷走");

    openMenu();
    act(() => {
      container.querySelector<HTMLButtonElement>("[data-action-close]")?.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(CLOSE_UNDO_WINDOW_MS);
      await Promise.resolve();
    });
    expect(submitter).toHaveBeenCalledTimes(1);
    expect(submitter).toHaveBeenCalledWith({ kind: "close", issueId: "I3501", body: "" });

    act(() => {
      root.render(
        <IssueHeaderBar issueId={issue.id} isModal={false} backLabel="收件箱" stateMeta={{ ...stateMeta,
        	column: "closed", label: "已关闭" }} effectiveIssue={{ ...issue, state: "closed" }}
        		onSubmitAction={submitter} store={store} />,
      );
    });
    openMenu();
    expect(container.querySelector("[data-action-reopen]")).not.toBeNull();
    expect(container.querySelector("[data-action-close]")).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-action-reopen]")?.click();
      await Promise.resolve();
    });
    expect(submitter).toHaveBeenCalledWith({ kind: "return", issueId: "I3501", body: "" });
  });

  it("close undo survives issue switches (global toast) and never renders approve/reject in IssueHeaderBar",
  	async () => {
    vi.useFakeTimers();
    const submitter = vi.fn().mockResolvedValue(undefined);
    const issueA = store.getIssueById("I3501")!;
    const issueB = { ...issueA, id: "I3509", title: "另一张工单" };
    const stateMeta = { column: "doing" as const, label: "进行中", tone: "live" as const, blockers: [] };
    const undoToastButton = () =>
      [...document.querySelectorAll<HTMLButtonElement>("[role='status'] button")].find((b) =>
      	b.textContent?.includes("撤回"));
    const renderHeader = (issue: typeof issueA) =>
      act(() => {
        root.render(
          <>
            <IssueHeaderBar key={issue.id} issueId={issue.id} isModal={false} backLabel="收件箱"
            	stateMeta={stateMeta} effectiveIssue={issue} onSubmitAction={submitter} store={store} />
            <ToastHost />
          </>,
        );
      });

    renderHeader(issueA);
    act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")?.click());
    expect(container.querySelector("[data-action-approve]")).toBeNull();
    expect(container.querySelector("[data-action-reject]")).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>("[data-action-close]")?.click());
    renderHeader(issueB);
    act(() => undoToastButton()?.click());
    await act(async () => {
      vi.advanceTimersByTime(CLOSE_UNDO_WINDOW_MS * 2);
      await Promise.resolve();
    });
    expect(submitter).not.toHaveBeenCalled();
  });

  it("middle-pane dedup: variant='pane' hides duplicate bottom replies while variant='modal' shows them", async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ...store.getIssueById("I3501")!,
          body: "工单正文",
          replies: [
            {
              id: "msg-dedup-1",
              threadId: "issue:I3501",
              issueId: "I3501",
              senderId: "agent1",
              senderName: "凭据与接入",
              role: "agent",
              text: "右侧线程已展示的回复",
              createdAt: Date.UTC(2026, 11, 9, 4, 35, 0),
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await act(async () => {
      root.render(<IssueDetailPane issueId="I3501" variant="pane" store={store} cache={cache} fetchImpl={fetchImpl} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector("[data-issue-replies]")).toBeNull();

    await act(async () => {
      root.render(<IssueDetailPane issueId="I3501" variant="modal" store={store} cache={cache}
      	fetchImpl={fetchImpl} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector("[data-issue-replies]")?.textContent).toContain("右侧线程已展示的回复");
  });

  it("neither new discussions nor aligning state add a header banner", async () => {
    const bodyAt = Date.UTC(2026, 11, 9, 4, 0, 0);
    const reply = (id: string, minute: number) => ({ id, threadId: "issue:I3501", issueId: "I3501",
    	senderId: "agent1", role: "agent", text: id, createdAt: Date.UTC(2026, 11, 9, 4, minute, 0) });
    const fullPayloads: Record<string, Record<string, unknown> & { replies: Array<{ id: string;
    	createdAt: number; role: string }>; bodyUpdatedAt: number }> = {
      I3501: { ...store.getIssueById("I3501")!, body: "正文", bodyUpdatedAt: bodyAt, replies: [
      	reply("old", 0), reply("n1", 5), reply("n2", 9)] },
      I3502: { ...store.getIssueById("I3502")!, body: "正文", bodyUpdatedAt: bodyAt + 3_600_000,
      	meta: { specState: "aligning" }, replies: [reply("n3", 5)] },
    };
    const fetchImpl: typeof fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      const id = s.split("?")[0]!.split("/").pop()!;
      const p = fullPayloads[id]!;
      if (s.includes("replies=none")) {
        const replyMeta = p.replies.filter((r) => r.role !== "system" && r.createdAt > p.bodyUpdatedAt)
        	.map((r) => ({ id: r.id, createdAt: r.createdAt }));
        return new Response(JSON.stringify({ ...p, replies: [], ...(replyMeta.length ? { replyMeta }
        	: {}) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(p), { status: 200, headers: { "content-type": "application/json" } });
    });
    const renderIssue = async (issueId: string) => {
      await act(async () => {
        root.render(<IssueDetailPane issueId={issueId} store={store} cache={cache} fetchImpl={fetchImpl} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      return container.querySelector("[data-issue-body] [data-issue-spec-drift]");
    };
    expect(await renderIssue("I3501")).toBeNull();
    expect(await renderIssue("I3502")).toBeNull();
  });

  it(
  	"immediately renders fresher summary title/status/bodyPreview while GET /api/issues/:id is in " +
  		"flight and invalidates stale versionless prefetch",
  	async () => {
    const baseTs = store.getIssueById("I3501")!.updatedAt;
    // Simulate a versionless hover/overview prefetch that cached old v1 detail
    cache.set("issue:I3501:noreplies", {
      ...store.getIssueById("I3501")!,
      title: "旧标题 v1",
      body: "旧工单正文内容 v1",
      updatedAt: baseTs,
    });

    // SSE advances summary with new title, review status, new bodyPreview, and newer updatedAt
    const newerTs = baseTs + 5_000;
    act(() => {
      store.applyBatch([
        {
          seq: 10,
          op: "upsert",
          entityType: "issue",
          entityId: "I3501",
          payload: {
            ...store.getIssueById("I3501")!,
            title: "新标题：升级保护就绪",
            status: "doing",
            state: "doing",
            bodyPreview: "最新验收正文预览 v2",
            updatedAt: newerTs,
          },
        },
      ]);
    });

    let resolveFresh!: (res: Response) => void;
    const fetchImpl: typeof fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFresh = resolve;
        }),
    );

    act(() => {
      root.render(<IssueDetailPane issueId="I3501" store={store} cache={cache} fetchImpl={fetchImpl} />);
    });

    // Must NOT stay stuck on stale versionless prefetch — must have fired a fresh fetch AND already display new
    // title & preview
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-issue-title]")?.textContent).toBe("新标题：升级保护就绪");
    expect(container.querySelector("[data-issue-body]")?.textContent).toContain("最新验收正文预览 v2");
    expect(container.querySelector("[data-issue-body]")?.textContent).not.toContain("旧工单正文内容 v1");
    expect(container.querySelector("[data-issue-body-syncing]")).not.toBeNull();

    // Once the compressed detail arrives, full new body replaces the preview and syncing notice clears
    await act(async () => {
      resolveFresh(
        new Response(
          JSON.stringify({
            ...store.getIssueById("I3501")!,
            title: "新标题：升级保护就绪",
            body: "最新验收正文预览 v2\n\n完整验证报告已归档。",
            updatedAt: newerTs,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("[data-issue-body-syncing]")).toBeNull();
    expect(container.querySelector("[data-issue-body]")?.textContent).toContain("完整验证报告已归档");
  });

  it("renders user close/reopen history entries as 你 · 已完成 / 你 · 重新打开 while keeping assistant actors distinct",
  	async () => {
    const baseTs = Date.UTC(2026, 11, 22, 7, 30, 0);
    const localStore = new SyncStore();
    localStore.hydrate({
      ...makeBootstrap([
        makeIssue({ id: "I5103", title: "手动关闭再重开工单", assigneeId: null, updatedAt: baseTs + 4_000 }),
      ]),
      actors: [
        { id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: baseTs },
        { id: "worker-5103", name: "测试助手", kind: "worker", status: "idle", updatedAt: baseTs },
      ],
    });
    const detailPayload = {
      ...localStore.getIssueById("I5103")!,
      body: "先记下来",
      history: [
        { type: "created", by: "user", stage: "todo", at: baseTs },
        { type: "closed", by: "user", stage: "done", at: baseTs + 1_000 },
        { type: "reopened", by: "user", stage: "todo", at: baseTs + 2_000 },
        { type: "updated", by: "worker-5103", stage: "doing", at: baseTs + 3_000 },
        { type: "closed", by: "agent1", stage: "done", at: baseTs + 4_000 },
      ],
    };

    const normalized = normalizeIssueDetail(detailPayload, "I5103", localStore.getIssueById("I5103"));
    expect(normalized.history?.map((item) => ({ kind: item.kind, actorId: item.actorId,
    	summary: item.summary }))).toEqual([
      { kind: "created", actorId: "user", summary: "创建" },
      { kind: "closed", actorId: "user", summary: "已完成" },
      { kind: "reopened", actorId: "user", summary: "重新打开 · 待办" },
      { kind: "updated", actorId: "worker-5103", summary: "转为进行中" },
      { kind: "closed", actorId: "agent1", summary: "已完成" },
    ]);

    const fetchImpl = mockIssueDetailFetch("I5103", async () => Response.json(detailPayload));
    await act(async () => {
      root.render(<IssueDetailPane issueId="I5103" store={localStore} cache={new ColdCache()} fetchImpl={fetchImpl} />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const rows = Array.from(container.querySelectorAll("[data-issue-history-item]")).map((el) => ({
      kind: el.getAttribute("data-issue-history-item"),
      text: el.querySelector("span.truncate")?.textContent,
    }));
    expect(rows).toEqual([
      { kind: "created", text: "你 · 创建" },
      { kind: "closed", text: "你 · 已完成" },
      { kind: "reopened", text: "你 · 重新打开 · 待办" },
      { kind: "updated", text: "测试助手 · 转为进行中" },
      { kind: "closed", text: "Leaf · 已完成" },
    ]);
  });

});

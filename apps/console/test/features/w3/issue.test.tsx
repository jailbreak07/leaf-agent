// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireIssueDetail, WireIssueSummary } from "@/core/protocol/types.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { CLOSE_UNDO_WINDOW_MS } from "@/core/state/issue-classify.ts";
import { normalizeIssueDetail } from "@/features/issue/issue-detail-normalizer.ts";
import { loadConsoleCss, mountStylesheet } from "../../helpers/cssom.ts";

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

describe("W3 Issue features", () => {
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

  it("cancels stale issue fetch on rapid switch and renders relations without a receipt card", async () => {
    let resolveSlow!: (res: Response) => void;
    let slowAborted = false;

    const fetchImpl: typeof fetch = vi.fn((input, init) => {
      const url = String(input);
      if (url.includes("I3501")) {
        init?.signal?.addEventListener("abort", () => {
          slowAborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        });
      }
      const detail2: WireIssueDetail = {
        ...store.getIssueById("I3502")!,
        body: "这是 I3502 的最新完整正文",
      };
      return Promise.resolve(
        new Response(JSON.stringify(detail2), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    const onOpenArtifacts = vi.fn();
    const onSelectIssue = vi.fn();

    act(() => {
      root.render(
        <IssueDetailPane
          issueId="I3501"
          store={store}
          cache={cache}
          fetchImpl={fetchImpl}
          onOpenArtifacts={onOpenArtifacts}
          onSelectIssue={onSelectIssue}
        />,
      );
    });

    expect(container.querySelector("[data-receipt-card]")).toBeNull();
    // Below-body relations defer until detail body finishes loading to prevent layout jump.
    expect(container.querySelector("[data-issue-relations]")).toBeNull();

    expect(container.querySelector("[data-issue-artifacts-summary]")).toBeNull();
    act(() => {
      container.querySelector<HTMLButtonElement>(
      	'[data-ref-embed-card="deliverables/I3501/spec.md"] [data-ref-action="open-pane"]')?.click();
    });
    expect(onOpenArtifacts).toHaveBeenCalledTimes(1);

    // Switch rapidly to before finishes.
    await act(async () => {
      root.render(
        <IssueDetailPane
          issueId="I3502"
          store={store}
          cache={cache}
          fetchImpl={fetchImpl}
          onOpenArtifacts={onOpenArtifacts}
          onSelectIssue={onSelectIssue}
        />,
      );
      await Promise.resolve();
    });

    expect(slowAborted).toBe(true);
    expect(container.querySelector("[data-issue-body]")?.textContent).toContain("这是 I3502 的最新完整正文");

    // Late resolution of must never overwrite .
    await act(async () => {
      const detail1: WireIssueDetail = {
        ...store.getIssueById("I3501")!,
        body: "延迟到达的旧单正文",
      };
      resolveSlow(
        new Response(JSON.stringify(detail1), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await Promise.resolve();
    });

    expect(container.querySelector("[data-issue-body]")?.textContent).toContain("这是 I3502 的最新完整正文");
    expect(container.querySelector("[data-issue-body]")?.textContent).not.toContain("延迟到达的旧单正文");

    // Once I3501 finishes loading its detail, relations render without a receipt card.
    const resolvedFetch = mockIssueDetailFetch("I3501", async () =>
      new Response(JSON.stringify({ ...store.getIssueById("I3501")!, body: "I3501 完整正文" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await act(async () => {
      root.render(
        <IssueDetailPane
          issueId="I3501"
          store={store}
          cache={cache}
          fetchImpl={resolvedFetch}
          onOpenArtifacts={onOpenArtifacts}
          onSelectIssue={onSelectIssue}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("[data-receipt-card]")).toBeNull();
    expect(container.querySelector("[data-relation-id='I3400']")).not.toBeNull();
    expect(container.querySelector("[data-relation-id='I3599']")).not.toBeNull();
    expect(container.querySelector("[data-relation-id='I3502']")).not.toBeNull();
  });

  it("invalidates stale ColdCache detail when summary.updatedAt advances in SyncStore", async () => {
    let fetchCount = 0;
    const fetchImpl = mockIssueDetailFetch("I3501", async () => {
      fetchCount += 1;
      const body =
        fetchCount === 1 ? "旧版本工单正文 v1" : "最新更新工单正文 v2";
      const detail: WireIssueDetail = {
        ...store.getIssueById("I3501")!,
        body,
      };
      return new Response(JSON.stringify(detail), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await act(async () => {
      root.render(
        <IssueDetailPane issueId="I3501" variant="modal" store={store} cache={cache} fetchImpl={fetchImpl} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchCount).toBe(1);
    expect(container.querySelector("[data-issue-body]")?.textContent).toContain("旧版本工单正文 v1");

    // Advance updatedAt in SyncStore -> must invalidate stale ColdCache and refetch v2
    await act(async () => {
      store.applyBatch([
        {
          seq: 2,
          op: "upsert",
          entityType: "issue",
          entityId: "I3501",
          payload: {
            ...store.getIssueById("I3501")!,
            updatedAt: store.getIssueById("I3501")!.updatedAt + 60_000,
          },
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchCount).toBe(2);
    expect(container.querySelector("[data-issue-body]")?.textContent).toContain("最新更新工单正文 v2");
  });

  it(
  	"normalizes and renders real leaf-vnext GET /api/issues/:id payload (snake_case, P0, progress," +
  		" replies, history, files, deps)",
  	async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 10, 12));
    const realGatewayDetail = {
      id: "I3600",
      num: 3600,
      handle: "I3600",
      no: 3600,
      title: "真实网关工单详情对齐",
      body: "## 背景\n\n核对网关返回字段。\n\n![[deliver/report.html]]",
      status: "in_progress",
      state: "open",
      column: "doing",
      priority: 0,
      assignee_id: "agent1",
      assignee: "agent1",
      project_id: "proj1",
      project: "proj1",
      parent_id: null,
      created_at: Date.UTC(2026, 11, 8, 2, 0, 0),
      updated_at: Date.UTC(2026, 11, 8, 5, 30, 0),
      createdAt: Date.UTC(2026, 11, 8, 2, 0, 0),
      updatedAt: Date.UTC(2026, 11, 8, 5, 30, 0),
      meta: { stage: "implement", progress: { text: "已完成 80% 路由对齐", percent: 80, by: "agent1", sources: [] } },
      progress: { at: Date.UTC(2026, 11, 8, 4), text: "已完成 80% 路由对齐", percent: 80, by: "agent1", sources: [] },
      files: [
        {
          n: 1,
          ref: "deliver/report.html",
          kind: "embed",
          role: "result",
          path: "deliver/report.html",
          name: "report.html",
          format: "html",
          mime: "text/html",
          target: "deliver/report.html",
          size: 4096,
          deliverable: { path: "deliver/report.html", v: 1 },
        },
      ],
      blockedBy: ["I3500"],
      blocks: ["I3601"],
      children: ["I3602"],
      replies: [
        {
          id: "42",
          seq: 42,
          target_actor_id: "agent1",
          sender_id: "user",
          kind: "user",
          ref_id: "I3600",
          payload: { text: "请优先覆盖回归测试" },
          read_urgency: "now",
          drained_at: null,
          created_at: Date.UTC(2026, 11, 8, 5, 10, 0),
          at: Date.UTC(2026, 11, 8, 5, 10, 0),
          text: "请优先覆盖回归测试",
          ref: "inbox:42",
          from: "user",
          to: "agent1",
        },
      ],
      history: [
        {
          type: "created",
          at: Date.UTC(2026, 11, 8, 2, 0, 0),
          by: "proj1",
          stage: "todo",
          sources: [],
        },
        {
          type: "updated",
          at: Date.UTC(2026, 11, 8, 5, 30, 0),
          by: "agent1",
          stage: "implement",
          why: "开始联调",
          sources: [],
        },
      ],
      sources: [],
      result: "已通过全部本地验证",
    };

    const fetchImpl: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify(realGatewayDetail), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const onOpenArtifacts = vi.fn();

    await act(async () => {
      root.render(
        <IssueDetailPane
          issueId="I3600"
          showReplies
          store={store}
          cache={cache}
          fetchImpl={fetchImpl}
          onOpenArtifacts={onOpenArtifacts}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const normalized = normalizeIssueDetail(realGatewayDetail, "I3600");
    expect(container.querySelector("[data-issue-title]")?.textContent).toContain("真实网关工单详情对齐");
    expect(normalized.state).toBe("in_progress");
    expect(normalized.assigneeId).toBe("agent1");
    expect(normalized.projectId).toBe("proj1");
    expect(container.textContent).toContain("P0");
    const progress = container.querySelector<HTMLDetailsElement>("details[data-issue-progress]")!;
    expect(progress.open).toBe(false);
    expect(progress.querySelector("summary")?.textContent).toContain("历史进度 · 12-08");
    expect(container.textContent).not.toContain("当前进度");
    expect(container.querySelector("[data-issue-body]")!.compareDocumentPosition(progress) &
    	Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector("[data-issue-progress]")?.textContent).toContain("已完成 80% 路由对齐");
    expect(container.querySelector("[data-issue-progress]")?.textContent).toContain("80%");
    expect(container.querySelector("[data-relation-id='I3500']")).not.toBeNull();
    expect(container.querySelector("[data-relation-id='I3601']")).not.toBeNull();
    expect(container.querySelector("[data-relation-id='I3602']")).not.toBeNull();
    expect(container.querySelector("[data-issue-replies]")?.textContent).toContain("请优先覆盖回归测试");
    expect(container.querySelector("[data-issue-history]")?.textContent).toContain("创建");
    expect(container.querySelector("[data-issue-history]")?.textContent).toContain("开始联调");
    // Bug 5: active in_progress issue must NOT display a stale past-closure 结果说明 banner, while
    // normalizeIssueDetail preserves result for terminal states
    expect(normalizeIssueDetail(realGatewayDetail, "I3600").result).toBe("已通过全部本地验证");
    expect(container.textContent).not.toContain("已通过全部本地验证");

    // Deliverables render inline where embedded (no duplicate bottom summary section)
    expect(container.querySelector("[data-issue-artifacts-summary]")).toBeNull();
    const artifactsBtn = container.querySelector<HTMLButtonElement>(
    	'[data-ref-embed-card="deliver/report.html"] [data-ref-action="open-pane"]');
    expect(artifactsBtn).not.toBeNull();
    act(() => {
      artifactsBtn?.click();
    });
    expect(onOpenArtifacts).toHaveBeenCalledWith([
      expect.objectContaining({
        kind: "html",
        label: "report.html",
        path: "deliver/report.html",
      }),
    ]);
  });

  it("allows an unbroken checksum to wrap in the full issue heading", async () => {
    const title = `核对安装包 ${"abcdef0123456789".repeat(4)} 的签名`;
    const issue = makeIssue({ id: "I4668", title });
    const fetchImpl = mockIssueDetailFetch(issue.id, async () => Response.json({ ...issue, body: "详情" }));
    const style = mountStylesheet(loadConsoleCss("base.css"));
    try {
      await act(async () => root.render(<IssueDetailPane issueId={issue.id} store={store}
      	cache={cache} fetchImpl={fetchImpl} />));
      const heading = container.querySelector("h1[data-issue-title]")!;
      expect(heading.textContent).toBe(title);
      expect(getComputedStyle(heading).overflowWrap).toBe("anywhere");
    } finally {
      style.remove();
    }
  });

  it("handles unknown status/state and non-string result without crashing", async () => {
    const weirdPayload = {
      id: "I3609",
      title: "异常状态容错单",
      status: "custom_weird_state",
      state: "mystery",
      priority: 2,
      body: "正文正常",
      result: { ok: true, count: 3 },
    };
    const fetchImpl: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify(weirdPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await act(async () => {
      root.render(
        <IssueDetailPane issueId="I3609" store={store} cache={cache} fetchImpl={fetchImpl} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("[data-issue-title]")?.textContent).toContain("异常状态容错单");
    expect(normalizeIssueDetail(weirdPayload, "I3609").state).toBe("todo");
    expect(container.querySelector("[data-issue-body]")?.textContent).toContain("正文正常");
    expect(normalizeIssueDetail(weirdPayload, "I3609").result).toContain('"count": 3');
    expect(container.textContent).not.toContain('"count": 3');

    const doneWeirdFetch: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ...weirdPayload, id: "I3610", status: "done" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await act(async () => {
      root.render(
        <IssueDetailPane issueId="I3610" store={store} cache={cache} fetchImpl={doneWeirdFetch} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('"count": 3');
  });

  it("invalidates cache and re-fetches issue detail after a top status action (close) commits", async () => {
    vi.useFakeTimers();
    let fetchCount = 0;
    const fetchImpl = mockIssueDetailFetch("I3501", async () => {
      fetchCount += 1;
      const detail: WireIssueDetail = { ...store.getIssueById("I3501")!, body: "工单正文" };
      return new Response(JSON.stringify(detail), { status: 200, headers: { "content-type": "application/json" } });
    });
    const onSubmitAction = vi.fn().mockResolvedValue(undefined);
    const onActionCommitted = vi.fn();

    await act(async () => {
      root.render(
        <IssueDetailPane
          issueId="I3501"
          store={store}
          cache={cache}
          fetchImpl={fetchImpl}
          onSubmitAction={onSubmitAction}
          onActionCommitted={onActionCommitted}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchCount).toBe(1);
    // v4: no bottom dock anywhere; 「已完成」 lives in the sticky header overflow menu (···).
    expect(container.querySelector("[data-issue-action-dock]")).toBeNull();
    const moreBtn = container.querySelector<HTMLButtonElement>("[data-issue-sticky-header] [data-issue-more-trigger]");
    expect(moreBtn).not.toBeNull();
    act(() => {
      moreBtn!.click();
    });
    const closeBtn = container.querySelector<HTMLButtonElement>("[data-action-close]");
    expect(closeBtn).not.toBeNull();
    act(() => {
      closeBtn!.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(CLOSE_UNDO_WINDOW_MS);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSubmitAction).toHaveBeenCalledTimes(1);
    expect(onActionCommitted).toHaveBeenCalledWith({ kind: "close", issueId: "I3501", body: "" });
    expect(fetchCount).toBe(2);
  });

  it("refreshes issue detail when a new SSE message referencing the issue arrives in SyncStore", async () => {
    let fetchCount = 0;
    const fetchImpl = mockIssueDetailFetch("I3501", async () => {
      fetchCount += 1;
      const detail: WireIssueDetail = {
        ...store.getIssueById("I3501")!,
        body: "工单正文",
        replies:
          fetchCount >= 2
            ? [
                {
                  id: "msg-sse-1",
                  threadId: "issue:I3501",
                  issueId: "I3501",
                  senderId: "agent1",
                  senderName: "凭据与接入",
                  role: "agent",
                  text: "来自 SSE 的新回复",
                  createdAt: Date.UTC(2026, 11, 9, 4, 35, 0),
                },
              ]
            : [],
      };
      return new Response(JSON.stringify(detail), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await act(async () => {
      root.render(
        <IssueDetailPane issueId="I3501" variant="modal" store={store} cache={cache} fetchImpl={fetchImpl} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchCount).toBe(1);
    expect(container.querySelector("[data-issue-replies]")).toBeNull();

    // Unrelated SSE message for another issue should not trigger a refetch.
    await act(async () => {
      store.applyBatch([
        {
          seq: 2,
          op: "upsert",
          entityType: "message",
          entityId: "msg-other",
          payload: {
            id: "msg-other",
            threadId: "issue:I3502",
            issueId: "I3502",
            senderId: "agent1",
            role: "agent",
            text: "其他工单的消息",
            createdAt: Date.UTC(2026, 11, 9, 4, 34, 0),
          },
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchCount).toBe(1);

    // SSE message referencing arrives without changing summary.updatedAt.
    await act(async () => {
      store.applyBatch([
        {
          seq: 3,
          op: "upsert",
          entityType: "message",
          entityId: "msg-sse-1",
          payload: {
            id: "msg-sse-1",
            threadId: "issue:I3501",
            issueId: "I3501",
            senderId: "agent1",
            senderName: "凭据与接入",
            role: "agent",
            text: "来自 SSE 的新回复",
            createdAt: Date.UTC(2026, 11, 9, 4, 35, 0),
          },
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchCount).toBe(2);
    expect(container.querySelector("[data-issue-replies]")?.textContent).toContain("来自 SSE 的新回复");
  });

});

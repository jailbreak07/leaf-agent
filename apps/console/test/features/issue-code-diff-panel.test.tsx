// @vitest-environment jsdom
import type { WireActor } from "@/core/protocol/types.ts";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { fireEvent, screen, within } from "@testing-library/react";
import { clearDraft, draftKeyForIssue, flushDraftPersistence, readDraft, readDraftState, writeDraft } from "@/core/state/drafts.ts";
import type { IssueDiffFileEntry, IssueDiffPatchResult, IssueDiffReviewSummary } from "@/data/issue-diff.ts";
import { IssueCodeDiffPanel } from "@/features/issue/IssueCodeDiffPanel.tsx";
import { ToastHost } from "@/ui/index.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function flush(times = 5): Promise<void> {
	for (let i = 0; i < times; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
	}
}

function makeReview(overrides: Partial<IssueDiffReviewSummary> = {}): IssueDiffReviewSummary {
	return {
		id: "rev-w1",
		actorId: "worker-1",
		branch: "leaf/worker-1",
		base: "1111111aaaaaaa",
		head: "abcdef12345678",
		target: "main",
		commits: 2,
		dirty: false,
		conflict: { state: "unknown", target: "main", targetHead: "9999999", head: "abcdef12345678" },
		tests: { state: "unconfigured", head: "abcdef12345678", checks: [] },
		totals: { files: 2, added: 42, deleted: 8 },
		partial: false,
		...overrides,
	};
}

const ACTORS: ReadonlyMap<string, WireActor> = new Map([
	["worker-1", { id: "worker-1", name: "前端工程师", kind: "worker", status: "idle", updatedAt: 1 }],
	["worker-2", { id: "worker-2", name: "后端工程师", kind: "worker", status: "idle", updatedAt: 1 }],
]);

describe("IssueCodeDiffPanel code diff acceptance panel", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.localStorage.clear();
		resetWorkspaceDrafts(false);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("restores each file's virtual window across file switches and remounts, isolated by issue and revision", async () => {
		const files = ["one", "two"].map(id => ({ id, path: `${id}.ts`, oldPath: null, status: "added", added: 874, deleted: 0, binary: false }));
		const patch = Array.from({ length: 874 }, (_, i) => `+line ${i}`).join("\n");
		let review = makeReview();
		const fetchImpl: typeof fetch = async url => jsonResponse(String(url).includes("&file=")
			? { head: review.head, patch, truncated: false, reason: null }
			: String(url).includes("?review=") ? { ...review, files } : { reviews: [review] });
		const render = async (issueId: string) => {
			act(() => root.render(<IssueCodeDiffPanel issueId={issueId} actorsMap={ACTORS} fetchImpl={fetchImpl} />));
			await flush();
		};
		const click = async (selector: string) => {
			fireEvent.click(container.querySelector(selector)!);
			await flush();
		};
		const code = () => container.querySelector<HTMLElement>("[data-artifact-code]")!;
		await render("first");
		await click("[data-code-diff-toggle]");
		await click('[data-diff-file="one"]');
		fireEvent.scroll(code(), { target: { scrollTop: 4200 } });
		await click('[data-diff-file="two"]');
		expect(code().scrollTop).toBe(0);
		fireEvent.scroll(code(), { target: { scrollTop: 860 } });
		await click('[data-diff-file="one"]');
		expect(code().scrollTop).toBe(4200);
		act(() => root.render(null));
		await render("first");
		expect(code().scrollTop).toBe(4200);
		expect(code().querySelector('[data-line-index="211"]')).not.toBeNull();
		await click('[data-diff-file="two"]');
		expect(code().scrollTop).toBe(860);
		await render("other");
		await click("[data-code-diff-toggle]");
		await click('[data-diff-file="two"]');
		expect(code().scrollTop).toBe(0);
		review = makeReview({ head: "123456789abc" });
		await render("first");
		expect(code().scrollTop).toBe(0);
	});

	it("reserves the last collapsed height on return and refreshes only on newer activity or worker completion", async () => {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 74));
		const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
			jsonResponse({ reviews: String(url).includes("empty") ? [] : [makeReview()] }));
		const render = (id: string, updatedAt = 1, workerStatus: WireActor["status"] = "running") =>
			act(() => root.render(<IssueCodeDiffPanel issueId={id} actorsMap={ACTORS} fetchImpl={fetchImpl}
				updatedAt={updatedAt} workerStatus={workerStatus} />));
		const placeholder = () => container.querySelector<HTMLElement>("[data-issue-code-diff-placeholder]");
		render("with-review");
		expect(placeholder()?.style.minHeight).toBe("60px");
		await flush();
		render("empty");
		await flush();
		render("with-review");
		expect(placeholder()?.style.minHeight).toBe("74px");
		await flush();
		render("with-review", 2);
		expect(placeholder()).toBeNull();
		await flush();
		render("with-review", 2, "idle");
		await flush();
		render("with-review", 2, "idle");
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
		expect(fetchImpl).toHaveBeenCalledTimes(4);
		render("empty");
		expect(placeholder()).toBeNull();
	});

	it("keeps dirty patch selection through a burst, refreshes content in place and restores the branch and file on return", async () => {
		const review = { ...makeReview({ id: "dirty", branch: "feature", dirty: true, commits: 0, totals: { files: 0, added: 0, deleted: 0 } }),
			workspaceTotals: { files: 1, added: 3, deleted: 2 }, sensitiveHiddenCount: 1 };
		let summaries = 0, patch = "+original";
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("&file=")) return jsonResponse({ patch, head: review.head });
			if (url.includes("?review=")) return jsonResponse({ workspaceFiles: [{ id: "local", stage: "unstaged", path: "src/item", status: "M" }] });
			summaries++;
			return jsonResponse({ reviews: [makeReview({ id: `sibling-${summaries}` }), review] });
		});
		const render = (id: string, updatedAt = 1) => act(() => root.render(<IssueCodeDiffPanel issueId={id} actorsMap={ACTORS} fetchImpl={fetchImpl} updatedAt={updatedAt} />));
		const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
		const row = () => container.querySelector("[data-diff-line]");
		render("dirty");
		await flush();
		click('[data-code-diff-review="dirty"]');
		click("[data-code-diff-toggle]");
		await flush();
		expect(container.querySelector("[data-code-diff-toggle]")?.textContent).toContain("1 文件 +3 -2");
		expect(container.querySelector('[data-code-diff-review="dirty"]')?.textContent).toContain("1 文件 +3/-2");
		expect(container.textContent).toContain("含 1 个已隐藏的本地敏感文件");
		click("[data-diff-file]");
		await flush();
		const original = row()!;
		const range = document.createRange();
		range.selectNodeContents(original.lastChild!);
		window.getSelection()!.addRange(range);
		for (const at of [2, 3, 4]) render("dirty", at);
		expect(summaries).toBe(1);
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
		expect(summaries).toBe(2);
		expect(row()).toBe(original);
		expect(window.getSelection()?.toString()).toBe("+original");
		window.getSelection()!.removeAllRanges();
		patch = "+modified";
		render("dirty", 5);
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
		expect(summaries).toBe(3);
		await flush();
		expect(row()?.textContent).toContain(patch);
		render("other");
		await flush();
		expect(row()).toBeNull();
		render("dirty", 5);
		await flush();
		expect(container.querySelector('[data-code-diff-review="dirty"]')?.getAttribute("aria-selected")).toBe("true");
		expect(row()?.textContent).toContain(patch);
	});

	it("renders collapsed summary with unconfigured test badge (never green), dirty warning, lazy files and patch diff",
		async () => {
		const review = makeReview({
			dirty: true,
			tests: { state: "unconfigured", head: "abcdef12345678", checks: [] },
			conflict: { state: "unknown", target: "main", targetHead: "9999999", head: "abcdef12345678" },
		});
		const files: IssueDiffFileEntry[] = [
			{ id: "f-rename", path: "src/new-name.ts", oldPath: "src/old-name.ts", status: "R", added: 30,
				deleted: 5, binary: false },
			{ id: "f-bin", path: "assets/logo.png", oldPath: null, status: "A", added: 0, deleted: 0, binary: true },
		];
		const patch: IssueDiffPatchResult = {
			head: "abcdef12345678",
			patch: "@@ -1,2 +1,3 @@\n-old line\n+new line\n+added line",
			truncated: false,
			reason: null,
		};

		const requestedUrls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url === "/api/issues/I38/diff") return jsonResponse({ reviews: [review] });
			if (url === "/api/issues/I38/diff?review=rev-w1") return jsonResponse({ ...review, files,
				workspaceFiles: [{ ...files[0], id: "wip", stage: "staged" }] });
			if (url === "/api/issues/I38/diff?review=rev-w1&file=f-rename") return jsonResponse(patch);
			return jsonResponse({ error: "unexpected" }, 404);
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I38" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();

		// Initial mount ONLY fetches summary list (lazy file & patch loading)
		expect(requestedUrls).toEqual(["/api/issues/I38/diff"]);

		const panel = container.querySelector('[data-issue-code-diff="rev-w1"]');
		expect(panel).not.toBeNull();
		expect(panel?.textContent).toContain("leaf/worker-1");
		expect(panel?.textContent).toContain("2 提交");
		expect(panel?.textContent).toContain("+42");
		expect(panel?.textContent).toContain("-8");

		// Unconfigured test & unknown conflict placeholders stay quiet in collapsed header (never ok/green)
		expect(panel?.querySelector('[data-diff-tests-state]')).toBeNull();
		expect(panel?.querySelector('[data-diff-conflict-state]')).toBeNull();
		expect(panel?.querySelector("[data-diff-dirty]")?.textContent).toContain("含未提交改动");
		expect(panel?.querySelector("[data-code-diff-body]")).toBeNull();

		// Expand to lazily fetch file list and inspect muted unconfigured/unknown notes
		const toggle = panel?.querySelector("[data-code-diff-toggle]") as HTMLButtonElement;
		act(() => toggle.click());
		await flush();

		const testNote = container.querySelector('[data-diff-tests-state="unconfigured"]');
		expect(testNote?.textContent).toBe("尚未运行测试验证");
		expect(testNote?.className).not.toContain("bg-ok");
		expect(container.querySelector('[data-diff-conflict-state="unknown"]')?.textContent).toBe("冲突未预检");

		expect(requestedUrls).toEqual([
			"/api/issues/I38/diff",
			"/api/issues/I38/diff?review=rev-w1",
		]);
		expect(container.querySelector("[data-code-diff-dirty-notice]")?.textContent).toContain("未提交改动仅供预览");
		expect(container.querySelector('[data-diff-file="f-rename"]')?.textContent).toContain(
			"src/old-name.ts → src/new-name.ts");
		expect(container.querySelector('[data-diff-file="f-bin"]')?.textContent).toContain("二进制");

		expect(container.querySelector('[data-diff-file="wip"]')?.textContent).toContain("已暂存");
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="discard"]')?.disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="merge"]')?.disabled).toBe(true);

		// Click renamed file to lazily fetch single-file patch
		const fileBtn = container.querySelector('[data-diff-file="f-rename"]') as HTMLButtonElement;
		act(() => fileBtn.click());
		await flush();

		expect(requestedUrls).toContain("/api/issues/I38/diff?review=rev-w1&file=f-rename");
		const patchBox = container.querySelector('[data-code-diff-patch="f-rename"]');
		expect(patchBox?.querySelector("[data-artifact-code]")?.textContent).toContain("@@ -1,2 +1,3 @@");
		expect(patchBox?.textContent).toContain("+new line");
		expect(patchBox?.textContent).toContain("-old line");
	});

	it("shows merged changes read-only and restores workspace actions when returning to a live review", async () => {
		const live = makeReview(), merged = makeReview({ id: "past", state: "merged", head: "964abcd123",
			actorId: "", branch: "", target: "" });
		const fetchImpl: typeof fetch = async (url, init) => {
			expect(init?.method).not.toBe("POST");
			if (String(url).endsWith("&file=landed")) return jsonResponse({ head: merged.head,
				patch: "+landed change", truncated: false, reason: null });
			if (String(url).endsWith("?review=past")) return jsonResponse({ files: [{ id: "landed",
				path: "landed.ts", status: "added", added: 1, deleted: 0 }] });
			if (String(url).endsWith("?review=rev-w1")) return jsonResponse({ files: [] });
			return jsonResponse({ reviews: [live, merged] });
		};
		act(() => root.render(<IssueCodeDiffPanel issueId="I4692" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		const click = async (selector: string) => {
			act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
			await flush();
		};
		expect(container.querySelector('[data-code-diff-review="past"]')?.textContent).toContain("已合入 964abcd");
		await click('[data-code-diff-review="past"]');
		expect(container.querySelector("[data-diff-merged]")?.textContent).toContain("已合入主干");
		await click("[data-code-diff-toggle]");
		expect(container.textContent).toContain("1111111..964abcd");
		expect(container.querySelector("[data-code-diff-toggle] code")?.textContent).toBe("964abcd");
		expect(container.textContent).not.toMatch(/协作者：|目标分支：/);
		const key = draftKeyForIssue("I4692");
		clearDraft(key);
		await click("[data-code-diff-quote]");
		expect(readDraft(key)).toContain("关于代码变更（已合入提交 `964abcd`）");
		clearDraft(key);
		expect(container.querySelector("[data-review-action], [data-diff-conflict-state], [data-diff-tests-state]"))
			.toBeNull();
		expect(container.textContent).not.toContain("分支和已提交改动仍保留");
		await click('[data-diff-file="landed"]');
		expect(container.querySelector("[data-code-diff-patch]")?.textContent).toContain("+landed change");
		await click('[data-code-diff-review="rev-w1"]');
		expect(container.querySelector("[data-diff-merged], [data-code-diff-patch]")).toBeNull();
		expect(container.querySelector('[data-review-action="preflight"]')).not.toBeNull();
		expect(container.querySelector('[data-review-action="discard"]')).not.toBeNull();
	});

	it("copies the verified path, simulates merge and only removes after confirmation", async () => {
		const review = makeReview(), posts: unknown[] = [];
		const writeText = vi.fn();
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "POST") {
				expect(String(url)).toBe("/api/issues/I4405/diff?review=rev-w1");
				const body = JSON.parse(String(init.body));
				posts.push(body);
				return jsonResponse(body.action === "path" ? { path: "/work/verified" } : { ok: true });
			}
			return jsonResponse(String(url).includes("?") ? { files: [] } : { reviews: posts.length === 3 ? [] : [review] });
		};
		act(() => root.render(<IssueCodeDiffPanel issueId="I4405" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		const click = async (selector: string) => {
			act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
			await flush();
		};
		await click("[data-code-diff-toggle]");
		await click('[data-review-action="path"]');
		expect(writeText).toHaveBeenCalledWith("/work/verified");
		await click('[data-review-action="branch"]');
		expect(writeText).toHaveBeenCalledWith(review.branch);
		await click('[data-review-action="preflight"]');
		await click('[data-review-action="discard"]');
		act(() => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button")!.click());
		expect(posts).toEqual([{ action: "path" }, { action: "preflight" }]);
		await click('[data-review-action="discard"]');
		act(() => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button:last-child")!.click());
		await flush();
		expect(posts[2]).toEqual({ action: "discard", confirm: review.branch });
		expect(container.querySelector("[data-issue-code-diff]")).toBeNull();
	});

	it.each(["passed", "unconfigured", "failed", "incomplete", "stale"] as const)(
		"requires explicit merge confirmation for %s tests and sends nothing on cancel", async state => {
			const review = makeReview();
			review.tests.state = state;
			if (state === "passed" || state === "failed") {
				review.tests.checks.push({ label: "vitest", exitCode: state === "passed" ? 0 : 1, finishedAt: 1 });
			}
			const posts: unknown[] = [];
			const fetchImpl: typeof fetch = async (url, init) => {
				if (init?.method === "POST") {
					posts.push(JSON.parse(String(init.body)));
					return jsonResponse({ ok: true });
				}
				return jsonResponse(String(url).includes("?") ? { files: [] } : { reviews: [review] });
			};
			await act(async () => root.render(<IssueCodeDiffPanel issueId="review-confirm" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
			await act(async () => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
			const merge = screen.getByRole("button", { name: "合并改动" });
			fireEvent.click(merge);
			const passed = state === "passed";
			const dialog = screen.getByRole("dialog", { name: passed ? "确认合并代码改动？" : "尚未通过测试验证，确认仍要合并？" });
			expect(dialog.textContent).toContain(passed ? "将把当前工单分支的提交合并入目标主分支。" : "当前分支测试尚未运行或未通过，合并后可能影响目标主分支。");
			expect(dialog.textContent).toContain(`${review.branch} → ${review.target}`);
			expect(posts).toHaveLength(0);
			fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(posts).toHaveLength(0);
			fireEvent.click(merge);
			const confirm = screen.getByRole("button", { name: passed ? "确认合并" : "仍要合并" });
			await act(async () => confirm.click());
			expect(posts).toEqual([{ action: "merge" }]);
			expect(screen.queryByRole("dialog")).toBeNull();
		});

	it("opens locally, copies only on fallback and refreshes a confirmed merge into a read-only review", async () => {
		const review = makeReview({ tests: { state: "stale", head: "older", checks: [] } });
		const posts: unknown[] = [], writeText = vi.fn();
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		let finish!: () => void, landed = false;
		const pending = new Promise<void>(resolve => { finish = resolve; });
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body));
				posts.push(body);
				if (body.action === "open-in-editor") return jsonResponse(posts.length === 1 ? { opened: true } : { path: "/work/verified" });
				await pending;
				landed = true;
				return jsonResponse({ ok: true, removed: true });
			}
			if (String(url).includes("?")) return jsonResponse({ files: [] });
			return jsonResponse({ reviews: [landed ? { ...review, id: "past", state: "merged" } : review] });
		};
		act(() => root.render(<><IssueCodeDiffPanel issueId="review" actorsMap={ACTORS} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();
		const button = (name: string) => container.querySelector<HTMLButtonElement>(`[data-review-action="${name}"]`)!;
		expect(container.textContent).toContain("测试验证已过期");
		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await flush();
		expect(button("open-in-editor").textContent).toBe("在编辑器中打开");
		act(() => button("open-in-editor").click());
		await flush();
		expect(writeText).not.toHaveBeenCalled();
		act(() => button("open-in-editor").click());
		await flush();
		expect(writeText).toHaveBeenCalledWith("/work/verified");
		expect(container.textContent).toContain("已复制工作树路径");
		expect(button("prepare_pr")).toBeNull();
		expect(button("merge").textContent).toBe("合并改动");
		act(() => container.querySelector<HTMLInputElement>('[data-code-diff-body] input[type="checkbox"]')!.click());
		expect(button("merge").textContent).toBe("合并并清理");
		act(() => button("merge").click());
		const dialog = screen.getByRole("dialog");
		expect(dialog.textContent).toContain("尚未通过测试验证，确认仍要合并？");
		expect(dialog.textContent).toContain(`${review.branch} → ${review.target} · 合并后清理工作区`);
		fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
		expect(posts).toHaveLength(2);
		act(() => button("merge").click());
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "合并并清理" }));
		expect(posts[2]).toEqual({ action: "merge", cleanup: true, confirm: review.branch });
		expect(button("merge").textContent).toBe("正在合并…");
		expect(button("merge").disabled).toBe(true);
		await act(async () => finish());
		await flush();
		expect(container.textContent).toContain("代码已合并到目标分支");
		expect(container.querySelector("[data-diff-merged]")?.textContent).toBe("已合入主干");
		expect(container.querySelector("[data-review-action]")).toBeNull();
	});

	it("supports squash commit text, local apply, and GitHub PR preparation actions", async () => {
		const review = makeReview({ githubCompareUrl: "https://github.com/acme/project/compare/main...leaf/worker-1?expand=1" });
		const posts: Record<string, unknown>[] = [];
		const open = vi.spyOn(window, "open").mockImplementation(() => null);
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
				const action = posts.at(-1)?.action;
				return jsonResponse(action === "prepare_pr" ? { ok: true, githubCompareUrl: review.githubCompareUrl } : { ok: true });
			}
			return jsonResponse(String(url).includes("?") ? { files: [] } : { reviews: [review] });
		};
		act(() => root.render(<><IssueCodeDiffPanel issueId="review-actions" actorsMap={ACTORS} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();
		const mode = container.querySelector<HTMLSelectElement>("[data-review-merge-mode]")!;
		expect(mode.value).toBe("merge");
		expect(posts).toHaveLength(0);
		fireEvent.change(mode, { target: { value: "squash" } });
		fireEvent.change(container.querySelector("[data-review-commit-message]")!, { target: { value: "Ship cleanly" } });
		act(() => (container.querySelector('[data-review-action="apply_local"]') as HTMLButtonElement).click());
		await flush();
		act(() => (container.querySelector('[data-review-action="prepare_pr"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector<HTMLAnchorElement>('a[target="_blank"]')?.href).toBe(review.githubCompareUrl);
		act(() => (container.querySelector('[data-review-action="merge"]') as HTMLButtonElement).click());
		expect(posts).toHaveLength(2);
		fireEvent.click(screen.getByRole("button", { name: "仍要合并" }));
		await flush();
		expect(posts).toEqual([
			{ action: "apply_local" },
			{ action: "prepare_pr" },
			{ action: "merge", mode: "squash", message: "Ship cleanly" },
		]);
		expect(open).toHaveBeenCalledWith(review.githubCompareUrl, "_blank", "noopener,noreferrer");
		expect(container.textContent).toContain("已将改动应用到本地工作区（未自动提交）");
	});

	it.each([
		["apply_local", 409, "APPLY_LOCAL_CONFLICT", "本地工作区存在冲突改动，未能自动应用，请先处理冲突文件"],
		["prepare_pr", 502, "GITHUB_PUSH_FAILED", "推送远端分支失败，请检查本机 Git 远端权限"],
	] as const)("reports %s failures without opening a page or invalidating the review", async (action, status, code, message) => {
		const open = vi.spyOn(window, "open").mockImplementation(() => null);
		const review = makeReview({ githubCompareUrl: "https://github.com/acme/project/compare/main...leaf/worker-1?expand=1" });
		const fetchImpl: typeof fetch = async (url, init) => init?.method === "POST"
			? jsonResponse({ ok: false, code, error: "failed" }, status)
			: jsonResponse(String(url).includes("?") ? { files: [] } : { reviews: [review] });
		act(() => root.render(<><IssueCodeDiffPanel issueId={`failed-review-${action}`} actorsMap={ACTORS} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await flush();
		const button = container.querySelector<HTMLButtonElement>(`[data-review-action="${action}"]`)!;
		act(() => button.click());
		await flush();
		expect(container.textContent).toContain(message);
		expect(button.disabled).toBe(false);
		expect(open).not.toHaveBeenCalled();
	});

	it.each([
		[undefined, "目标分支存在冲突或未提交改动，请先在工作树中处理后再合并"],
		["signing", "合并失败：当前仓库开启了 Git 提交签名，但后台无法完成免交互签名。请先在终端解锁签名密钥，或在终端手动合并。"],
		["identity", "合并失败：检测到不完整的 Git 身份配置（需同时配置 user.name 与 user.email）。请在终端补齐后再试。"],
	] as const)("reports a blocked merge (%s) without confusing it with a stale review or requesting cleanup", async (reason, message) => {
		const posts: unknown[] = [];
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "POST") {
				posts.push(JSON.parse(String(init.body)));
				return jsonResponse({ code: "MERGE_FAILED", reason, error: reason && message }, 409);
			}
			return jsonResponse(String(url).includes("?") ? { files: [] } : { reviews: [makeReview()] });
		};
		act(() => root.render(<><IssueCodeDiffPanel issueId="review" actorsMap={ACTORS} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await flush();
		const merge = container.querySelector<HTMLButtonElement>('[data-review-action="merge"]')!;
		act(() => merge.click());
		fireEvent.click(screen.getByRole("button", { name: "仍要合并" }));
		await flush();
		expect(posts).toEqual([{ action: "merge" }]);
		expect(container.textContent).toContain(message);
		expect(container.querySelector("[data-code-diff-stale]")).toBeNull();
		expect(merge.disabled).toBe(false);
	});

	it("supports multi-worktree branch switching without merging stats or colliding on identical file paths", async () => {
		const rev1 = makeReview({
			id: "rev-w1", actorId: "worker-1", branch: "leaf/w1",
			tests: { state: "passed", head: "aaa1111", checks: [{ label: "vitest", exitCode: 0, finishedAt: 1 }] },
			conflict: { state: "clean", target: "main", targetHead: "000", head: "aaa1111" },
			totals: { files: 1, added: 10, deleted: 2 },
		});
		const rev2 = makeReview({
			id: "rev-w2", actorId: "worker-2", branch: "leaf/w2", head: "bbb2222",
			tests: { state: "failed", head: "bbb2222", checks: [{ label: "typecheck", exitCode: 1, finishedAt: 2 }] },
			conflict: { state: "conflicted", target: "main", targetHead: "000", head: "bbb2222" },
			totals: { files: 3, added: 99, deleted: 44 },
		});

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I38/diff") return jsonResponse({ reviews: [rev1, rev2] });
			if (url === "/api/issues/I38/diff?review=rev-w1") {
				return jsonResponse({ ...rev1, files: [{ id: "file-a", path: "src/index.ts", oldPath: null,
					status: "M", added: 10, deleted: 2, binary: false }] });
			}
			if (url === "/api/issues/I38/diff?review=rev-w2") {
				return jsonResponse({ ...rev2, files: [{ id: "file-b", path: "src/index.ts", oldPath: null,
					status: "M", added: 99, deleted: 44, binary: false }] });
			}
			if (url === "/api/issues/I38/diff?review=rev-w1&file=file-a") return jsonResponse({
				head: "aaa1111", patch: "+from worker 1", truncated: false, reason: null });
			if (url === "/api/issues/I38/diff?review=rev-w2&file=file-b") return jsonResponse({
				head: "bbb2222", patch: "+from worker 2", truncated: false, reason: null });
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I38" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();

		const tabs = container.querySelectorAll('[role="tab"]');
		expect(tabs.length).toBe(2);
		expect(tabs[0]?.textContent).toContain("前端工程师");
		expect(tabs[0]?.textContent).toContain("1 文件 +10/-2");
		expect(tabs[1]?.textContent).toContain("后端工程师");
		expect(tabs[1]?.textContent).toContain("3 文件 +99/-44");

		// Expand and view worker-1's src/index.ts
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-code-diff-checks]")?.textContent).toContain("vitest (exit 0)");
		act(() => (container.querySelector('[data-diff-file="file-a"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch="file-a"]')?.textContent).toContain("+from worker 1");

		// Switch to worker-2 branch: shows distinct stats, failed test badge, conflicted badge, and worker-2's src/index.ts
		act(() => (container.querySelector('[data-code-diff-review="rev-w2"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-diff-tests-state="failed"]')?.textContent).toBe("测试失败");
		expect(container.querySelector('[data-diff-conflict-state="conflicted"]')?.textContent).toBe("存在冲突");
		act(() => (container.querySelector('[data-diff-file="file-b"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch="file-b"]')?.textContent).toContain("+from worker 2");
	});

	it("handles special patch reasons and 409 STALE_SNAPSHOT with inline refresh recovery", async () => {
		let staleOnce = true;
		const review = makeReview();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I38/diff") return jsonResponse({ reviews: [review] });
			if (url === "/api/issues/I38/diff?review=rev-w1") {
				if (staleOnce) {
					staleOnce = false;
					return jsonResponse({ error: "STALE_SNAPSHOT", message: "stale" }, 409);
				}
				return jsonResponse({
					...review,
					files: [{ id: "f-lim", path: "big.json", oldPath: null, status: "M", added: 500, deleted: 0, binary: false }],
				});
			}
			if (url === "/api/issues/I38/diff?review=rev-w1&file=f-lim") {
				return jsonResponse({ head: review.head, patch: "+line1", truncated: true, reason: "size_limit" });
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I38" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();

		const staleBanner = container.querySelector("[data-code-diff-stale]");
		expect(staleBanner).not.toBeNull();
		expect(staleBanner?.textContent).toContain("代码快照已过期");

		// Click refresh CTA to recover cleanly
		const refreshBtn = staleBanner?.querySelector("button") as HTMLButtonElement;
		act(() => refreshBtn.click());
		await flush();

		expect(container.querySelector("[data-code-diff-stale]")).toBeNull();
		act(() => (container.querySelector('[data-diff-file="f-lim"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch-reason="size_limit"]')?.textContent).toContain("补丁体积超出上限");
	});

	it("marks the selected review stale when preflight returns 409 and hides the clean badge", async () => {
		const review = makeReview({ conflict: { state: "clean", target: "main", targetHead: "9999999",
			head: "abcdef12345678" } });
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "POST") return jsonResponse({ error: "STALE_SNAPSHOT", message: "stale" }, 409);
			if (String(url).endsWith("?review=rev-w1")) return jsonResponse({ ...review, files: [] });
			return jsonResponse({ reviews: [review] });
		};

		act(() => root.render(<IssueCodeDiffPanel issueId="I5275" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-diff-conflict-state="clean"]')?.textContent).toBe("无冲突");
		act(() => (container.querySelector('[data-review-action="preflight"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-code-diff-stale]")?.textContent).toContain("代码快照已过期");
		expect(container.querySelector('[data-diff-conflict-state="clean"]')).toBeNull();
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="preflight"]')?.disabled).toBe(true);
	});

	it("keeps the selected branch when refresh changes its content-addressed review id and scrolls its tab into view",
		async () => {
		const alpha = makeReview({ id: "rev-alpha", actorId: "worker-1", branch: "leaf/alpha" });
		const beta = makeReview({ id: "rev-beta", actorId: "worker-2", branch: "leaf/beta" });
		const betaAfterRefresh = { ...beta, id: "rev-beta-new" };
		let refreshed = false;
		const scrollIntoView = vi.fn();
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
		const fetchImpl: typeof fetch = async (url) => {
			if (String(url) === "/api/issues/I5275/diff") return jsonResponse({ reviews: refreshed ? [
				alpha, betaAfterRefresh] : [alpha, beta] });
			return jsonResponse({ files: [] });
		};

		act(() => root.render(<IssueCodeDiffPanel issueId="I5275" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		act(() => (container.querySelector('[data-code-diff-review="rev-beta"]') as HTMLButtonElement).click());
		await flush();
		scrollIntoView.mockClear();
		refreshed = true;
		act(() => (container.querySelector("[data-code-diff-refresh]") as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-review="rev-beta-new"]')?.getAttribute("aria-selected")).toBe("true");
		expect(container.querySelector("[data-code-diff-toggle] code")?.textContent).toBe("leaf/beta");
		expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
	});

	it("saves the selected patch line to the issue draft and highlights it while editing the reply", async () => {
		const issueId = "patch-review", key = draftKeyForIssue(issueId);
		const highlights = new Map<string, Set<Range>>();
		vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
		vi.stubGlobal("Highlight", Set);
		const review = makeReview();
		const fetchImpl: typeof fetch = async url => {
			if (String(url).endsWith("&file=patch")) return jsonResponse({ head: review.head, patch: "-old\n+new", truncated: false, reason: null });
			if (String(url).includes("?review=")) return jsonResponse({ files: [{ id: "patch", path: "src/app.ts", status: "M", added: 1, deleted: 1 }] });
			return jsonResponse({ reviews: [review] });
		};
		await act(async () => root.render(<IssueCodeDiffPanel issueId={issueId} actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await act(async () => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await act(async () => container.querySelector<HTMLButtonElement>("[data-diff-file]")!.click());
		expect(container.querySelector("[data-code-diff-annotation]")).toBeNull();
		const selection = window.getSelection()!, range = document.createRange();
		range.selectNodeContents(container.querySelector('[data-line-index="2"] span:last-child')!);
		selection.removeAllRanges();
		selection.addRange(range);
		act(() => { document.dispatchEvent(new Event("selectionchange")); });
		const patch = container.querySelector('[data-code-diff-patch="patch"]')!;
		const quote = patch.querySelector<HTMLButtonElement>("[data-code-diff-quote-selection]")!;
		const annotate = screen.getByRole("button", { name: "+ 批注" });
		expect(quote.nextElementSibling).toBe(annotate);
		expect(annotate.tabIndex).toBe(0);
		expect(fireEvent.mouseDown(annotate)).toBe(false);
		await act(async () => annotate.click());
		await act(async () => { await vi.dynamicImportSettled(); });
		const input = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		fireEvent.change(input, { target: { value: "Check this line" } });
		fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
		act(() => { writeDraft(key, "Review notes"); });
		expect(flushDraftPersistence(key)).toBe(true);
		expect(readDraftState(key).annotations).toMatchObject([{
			kind: "diff", sourceId: "src/app.ts", lineStart: 2, lineEnd: 2, quote: "+new", comment: "Check this line",
		}]);
		expect(Array.from(highlights.get("leaf-annotation") ?? [], String)).toEqual(["+new"]);
		expect(container.querySelector("[data-artifact-annotation-rail]")).not.toBeNull();
		// Collapsing the diff section hides the annotation rail cleanly instead of leaving it floating beside the header bar.
		await act(async () => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		expect(container.querySelector("[data-artifact-annotation-rail]")).toBeNull();
		expect(container.querySelector("[data-annotation-capsule]")).toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await act(async () => { await vi.dynamicImportSettled(); });
		expect(container.querySelector("[data-artifact-annotation-rail]")).not.toBeNull();
		selection.removeAllRanges();
		fireEvent(document, new Event("selectionchange"));
		expect(container.querySelector("[data-code-diff-annotation]")).toBeNull();
		act(() => { clearDraft(key); });
		expect(highlights.size).toBe(0);
	});

	it("disambiguates worktree cleanup checkbox from standalone discard action and separates review vs selection quote handlers", async () => {
		const issueId = "diff-labels", key = draftKeyForIssue(issueId);
		clearDraft(key);
		const review = makeReview();
		const fetchImpl: typeof fetch = async url => {
			if (String(url).endsWith("&file=f1")) return jsonResponse({ head: review.head, patch: "+const kept = 1;", truncated: false, reason: null });
			if (String(url).includes("?review=")) return jsonResponse({ files: [{ id: "f1", path: "src/feature.ts", status: "M", added: 1, deleted: 0 }] });
			return jsonResponse({ reviews: [review] });
		};
		await act(async () => root.render(<IssueCodeDiffPanel issueId={issueId} actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await flush();
		const cleanupLabel = container.querySelector('[data-code-diff-body] input[type="checkbox"]')?.closest("label");
		const discardBtn = container.querySelector<HTMLButtonElement>('[data-review-action="discard"]');
		expect(cleanupLabel?.textContent?.trim()).toBe("合并后清理工作区");
		expect(discardBtn?.textContent?.trim()).toBe("仅移除工作区");
		act(() => container.querySelector<HTMLButtonElement>('[data-diff-file="f1"]')!.click());
		await flush();
		const range = document.createRange();
		range.selectNodeContents(container.querySelector('[data-line-index="1"] span:last-child')!);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(range);
		act(() => { document.dispatchEvent(new Event("selectionchange")); });
		const topQuoteBtn = container.querySelector<HTMLButtonElement>("[data-code-diff-quote]")!;
		const selQuoteBtn = container.querySelector<HTMLButtonElement>("[data-code-diff-quote-selection]")!;
		expect(topQuoteBtn.textContent).toBe("引用验收");
		expect(topQuoteBtn.title).toBe("将提交验收上下文加入工单草稿（不自动发送）");
		expect(selQuoteBtn.textContent).toBe("引用选中代码");
		// Clicking the top button quotes review acceptance context even while diff lines are selected.
		act(() => topQuoteBtn.click());
		expect(readDraft(key)).toContain("关于代码变更");
		expect(readDraft(key)).not.toContain("```diff");
		clearDraft(key);
		act(() => selQuoteBtn.click());
		expect(readDraft(key)).toContain("```diff\n+const kept = 1;\n```");
		clearDraft(key);
	});

	it("anchors an added diff annotation to its new-file line", async () => {
		const issueId = "diff-line-mapping", key = draftKeyForIssue(issueId);
		const highlights = new Map<string, Set<Range>>();
		vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
		vi.stubGlobal("Highlight", Set);
		const review = makeReview();
		const fetchImpl: typeof fetch = async url => {
			if (String(url).endsWith("&file=patch")) return jsonResponse({ head: review.head, patch: "@@ -2,1 +3,1 @@\n-return items.length\n+return rows.reduce((sum, row) => sum + row.cost, 0)", truncated: false, reason: null });
			if (String(url).includes("?review=")) return jsonResponse({ files: [{ id: "patch", path: "src/total.ts", status: "M", added: 1, deleted: 1 }] });
			return jsonResponse({ reviews: [review] });
		};
		await act(async () => root.render(<IssueCodeDiffPanel issueId={issueId} actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await act(async () => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await act(async () => container.querySelector<HTMLButtonElement>("[data-diff-file]")!.click());
		const selection = window.getSelection()!, range = document.createRange();
		range.selectNodeContents(container.querySelector('[data-new-line="3"] span:last-child')!);
		selection.removeAllRanges(); selection.addRange(range);
		act(() => document.dispatchEvent(new Event("selectionchange")));
		await act(async () => screen.getByRole("button", { name: "+ 批注" }).click());
		await act(async () => { await vi.dynamicImportSettled(); });
		const input = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		fireEvent.change(input, { target: { value: "检查新行" } });
		fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
		expect(readDraftState(key).annotations).toMatchObject([{ lineStart: 3, lineEnd: 3, quote: "+return rows.reduce((sum, row) => sum + row.cost, 0)" }]);
		expect(Array.from(highlights.get("leaf-annotation") ?? [], String)).toEqual(["+return rows.reduce((sum, row) => sum + row.cost, 0)"]);
	});

	it("appends read-only acceptance context to issue draft without overwriting or auto-sending", async () => {
		const key = draftKeyForIssue("I38");
		clearDraft(key);
		writeDraft(key, "已有验收备注");

		const review = makeReview();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(init?.method ?? "GET").toBe("GET"); // strictly read-only
			const url = String(input);
			if (url === "/api/issues/I38/diff") return jsonResponse({ reviews: [review] });
			if (url === "/api/issues/I38/diff?review=rev-w1") {
				return jsonResponse({ ...review, files: [{ id: "f1", path: "apps/console/a.ts", oldPath: null,
					status: "M", added: 5, deleted: 1, binary: false }] });
			}
			if (url === "/api/issues/I38/diff?review=rev-w1&file=f1") return jsonResponse({ head: review.head,
				patch: "+ok", truncated: false, reason: null });
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I38" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();
		act(() => (container.querySelector('[data-diff-file="f1"]') as HTMLButtonElement).click());
		await flush();

		const quoteBtn = container.querySelector("[data-code-diff-quote]") as HTMLButtonElement;
		act(() => quoteBtn.click());
		await flush();

		const draft = readDraft(key);
		expect(draft).toContain("已有验收备注");
		expect(draft).toContain("leaf/worker-1");
		expect(draft).toContain("abcdef1");
		expect(draft).toContain("apps/console/a.ts");
	});

	it("silently hides on empty reviews or 403/404 and aborts in-flight fetch on issue switch", async () => {
		let resolveSlow!: (res: Response) => void;
		let slowSignal: AbortSignal | undefined;
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/issues/I-SLOW/diff") {
				slowSignal = init?.signal ?? undefined;
				return new Promise<Response>((resolve) => { resolveSlow = resolve; });
			}
			if (url === "/api/issues/I-EMPTY/diff") return Promise.resolve(jsonResponse({ reviews: [] }));
			return Promise.resolve(jsonResponse({ error: "not_found" }, 404));
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I-SLOW" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush(2);
		expect(slowSignal?.aborted).toBe(false);

		// Switch issue before slow request resolves -> previous request aborted
		act(() => root.render(<IssueCodeDiffPanel issueId="I-EMPTY" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		expect(slowSignal?.aborted).toBe(true);
		resolveSlow(jsonResponse({ reviews: [makeReview()] }));
		await flush();
		expect(container.querySelector("[data-issue-code-diff]")).toBeNull();

		// 404 also hides silently without error banner
		act(() => root.render(<IssueCodeDiffPanel issueId="I-404" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();
		expect(container.querySelector("[data-issue-code-diff]")).toBeNull();
	});

	it("keeps committed diff visible with worktreeRemoved badge and disables path/discard after worktree discard",
		async () => {
		const retainedReview = makeReview({
			id: "rev-w1-retained",
			worktreeRemoved: true,
			dirty: false,
		});
		const files: IssueDiffFileEntry[] = [
			{ id: "f-committed", path: "src/feature.ts", oldPath: null, status: "added", added: 12, deleted: 0, binary: false },
		];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I4349/diff") return jsonResponse({ reviews: [retainedReview] });
			if (url === "/api/issues/I4349/diff?review=rev-w1-retained") return jsonResponse({ ...retainedReview, files });
			if (url === "/api/issues/I4349/diff?review=rev-w1-retained&file=f-committed") {
				return jsonResponse({ head: retainedReview.head, patch: "+export const kept = true;",
					truncated: false, reason: null });
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		act(() => root.render(<IssueCodeDiffPanel issueId="I4349" actorsMap={ACTORS} fetchImpl={fetchImpl} />));
		await flush();

		expect(container.querySelector("[data-diff-worktree-removed]")?.textContent).toBe("工作区已移除");
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();

		expect(container.querySelector("[data-code-diff-worktree-removed-notice]")?.textContent).toContain("分支和已提交改动仍保留");
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="branch"]')?.disabled).toBe(false);
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="preflight"]')?.disabled).toBe(false);
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="path"]')?.disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="discard"]')?.disabled).toBe(true);

		fireEvent.click(screen.getByRole("button", { name: "合并改动" }));
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
		act(() => (container.querySelector('[data-diff-file="f-committed"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-code-diff-patch="f-committed"]')?.textContent).toContain(
			"+export const kept = true;");
	});

	it("surfaces blocked target-branch status, disables merge while keeping apply_local enabled, and reports preflight 409 without false stale state", async () => {
		const blockedReview = makeReview({
			id: "rev-detached",
			conflict: { state: "blocked", reason: "target-branch", target: "main", targetHead: "9999999", head: "abcdef12345678" },
		});
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { action: string };
				if (body.action === "preflight") {
					return jsonResponse({ ok: false, code: "MERGE_CHECK_FAILED", reason: "target-branch", error: "detached" }, 409);
				}
				return jsonResponse({ ok: true });
			}
			if (String(url).endsWith("?review=rev-detached")) return jsonResponse({ ...blockedReview, files: [] });
			return jsonResponse({ reviews: [blockedReview] });
		};

		act(() => root.render(<><IssueCodeDiffPanel issueId="I705" actorsMap={ACTORS} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();

		expect(container.querySelector('[data-diff-conflict-state="blocked"]')?.textContent).toBe("未在目标分支");
		act(() => (container.querySelector("[data-code-diff-toggle]") as HTMLButtonElement).click());
		await flush();

		expect(container.querySelector("[data-code-diff-target-blocked-notice]")?.textContent).toContain("主代码仓当前不在目标分支");
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="merge"]')?.disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>('[data-review-action="apply_local"]')?.disabled).toBe(false);

		act(() => (container.querySelector('[data-review-action="preflight"]') as HTMLButtonElement).click());
		await flush();
		expect(container.textContent).toContain("主代码仓当前不在目标分支，请先切回目标分支后再合并");
		expect(container.querySelector("[data-code-diff-stale]")).toBeNull();
	});

	it("shows a factual header badge for committed sensitive files and surfaces SENSITIVE_FILES_PRESENT without marking the review stale", async () => {
		const review = makeReview({
			id: "rev-sensitive",
			commits: 1,
			dirty: false,
			totals: { files: 0, added: 0, deleted: 0 },
			sensitiveHiddenCount: 1,
			committedSensitiveHiddenCount: 1,
		});
		const blockedMsg = "含 1 个已隐藏的本地敏感文件，已阻止合入。请先从提交中移除敏感文件，或确认后再继续。";
		const merges: unknown[] = [];
		const fetchImpl: typeof fetch = async (url, init) => {
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { action?: string };
				if (body.action === "preflight") {
					return jsonResponse({ state: "clean", sensitiveHiddenCount: 1, committedSensitiveHiddenCount: 1 });
				}
				merges.push(body);
				return jsonResponse({ ok: false, code: "SENSITIVE_FILES_PRESENT", reason: "sensitive", error: blockedMsg }, 409);
			}
			return jsonResponse(String(url).includes("?") ? { ...review, files: [] } : { reviews: [review] });
		};

		act(() => root.render(<><IssueCodeDiffPanel issueId="I-SENSITIVE" actorsMap={ACTORS} fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush();

		expect(container.querySelector("[data-diff-sensitive-hidden]")?.textContent).toBe("含 1 个已隐藏的本地敏感文件");

		act(() => container.querySelector<HTMLButtonElement>("[data-code-diff-toggle]")!.click());
		await flush();

		act(() => container.querySelector<HTMLButtonElement>('[data-review-action="preflight"]')!.click());
		await flush();
		expect(container.textContent).toContain("leaf/worker-1 → main 含 1 个已隐藏的本地敏感文件");

		const mergeBtn = container.querySelector<HTMLButtonElement>('[data-review-action="merge"]')!;
		act(() => mergeBtn.click());
		expect(merges).toHaveLength(0);
		fireEvent.click(screen.getByRole("button", { name: "仍要合并" }));
		await flush();
		expect(merges).toEqual([{ action: "merge" }]);
		expect(container.textContent).toContain(blockedMsg);
		expect(container.querySelector("[data-code-diff-stale]")).toBeNull();
		expect(mergeBtn.disabled).toBe(false);
	});
});

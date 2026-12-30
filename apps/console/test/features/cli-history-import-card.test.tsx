// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "@/data/api.ts";
import { CliHistoryImportCard } from "@/features/settings/onboarding/CliHistoryImportCard.tsx";

vi.mock("@/data/api.ts", () => ({ apiFetch: vi.fn() }));

const mockedApiFetch = vi.mocked(apiFetch);
const preview = { projects: [{ projectPath: "/work/demo", projectName: "demo", sources: ["claude"], segmentCount: 1, lastActiveAt: null }] };

describe("CLI history import card", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		mockedApiFetch.mockClear();
		mockedApiFetch.mockImplementation(async (path) => path === "/api/onboarding/cli-history" ? preview : { imported: 1 });
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it("preselects only the visible project that matches the selected workspace", async () => {
		const demo = preview.projects[0]!;
		mockedApiFetch.mockResolvedValueOnce({ projects: [
			{ ...demo, projectPath: "/work/empty", segmentCount: 0 }, demo,
			{ ...demo, projectPath: "/work/other", projectName: "other" },
		] });
		await act(async () => { root.render(<CliHistoryImportCard onboarding workspaceDir="/work/demo" />); });
		expect(container.textContent).toContain("顺手导入本机 Claude / Codex 历史会话");
		expect(container.textContent).not.toContain("/work");
		expect([...container.querySelectorAll("input")].map(i => i.checked)).toEqual([true, false]);
		expect(mockedApiFetch).toHaveBeenCalledTimes(1);
		const submit = container.querySelector("button")!;
		expect(submit.textContent).toBe("一键导入");
		await act(async () => submit.click());
		expect(mockedApiFetch).toHaveBeenLastCalledWith("/api/onboarding/cli-history/import", {
			method: "POST", body: { projects: ["/work/demo"] },
		});
		expect(container.querySelector("button")).toBeNull();
		expect(container.querySelector('[role="status"]')?.textContent).toContain("已导入");
	});

	it("leaves unrelated discovered projects unchecked by default", async () => {
		mockedApiFetch.mockResolvedValueOnce({ projects: [
			{ ...preview.projects[0]!, projectPath: "/work/unrelated" },
		] });
		await act(async () => { root.render(<CliHistoryImportCard onboarding workspaceDir="/work/selected" />); });
		expect(container.querySelector<HTMLInputElement>("input[type=checkbox]")?.checked).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("button")?.disabled).toBe(true);
	});

	it("matches normalized Windows paths and an enclosing discovered project", async () => {
		mockedApiFetch.mockResolvedValueOnce({ projects: [
			{ ...preview.projects[0]!, projectPath: "C:\\Users\\Ada\\LeafAgent" },
		] });
		await act(async () => { root.render(<CliHistoryImportCard onboarding workspaceDir="c:/users/ada/leafagent/app" />); });
		expect(container.querySelector<HTMLInputElement>("input[type=checkbox]")?.checked).toBe(true);
	});

	it("honors deselection and skips without writes", async () => {
		await act(async () => { root.render(<CliHistoryImportCard onboarding workspaceDir="/work/demo" />); });
		act(() => container.querySelector("input")!.click());
		expect(container.querySelector("button")!.disabled).toBe(true);
		const skip = container.querySelectorAll("button")[1]!;
		expect(skip.textContent).toBe("暂不导入");
		act(() => skip.click());
		expect(container.textContent).toBe("");
		expect(mockedApiFetch).toHaveBeenCalledTimes(1);
	});

	it("keeps onboarding clear when no history exists", async () => {
		mockedApiFetch.mockResolvedValueOnce({ projects: [] });
		await act(async () => { root.render(<CliHistoryImportCard onboarding workspaceDir="/work/demo" />); });
		expect(container.textContent).toBe("");
	});

	it("shows scan, import, clear success, and failure feedback", async () => {
		await act(async () => { root.render(<CliHistoryImportCard />); });
		expect(container.querySelector('[role="status"]')?.textContent).toBeUndefined();

		await act(async () => {
			(container.querySelector('input[type="checkbox"]') as HTMLInputElement).click();
			(container.querySelectorAll("button")[1] as HTMLButtonElement).click();
		});
		expect(container.querySelector('[role="status"]')?.textContent).toBe("已导入所选项目会话，现在可以直接接着聊");
		expect(mockedApiFetch).toHaveBeenCalledWith("/api/onboarding/cli-history/import", {
			method: "POST", body: { projects: ["/work/demo"] },
		});

		await act(async () => { (container.querySelectorAll("button")[2] as HTMLButtonElement).click(); });
		expect(container.querySelector('[role="status"]')?.textContent).toBe("已从当前工作区清除导入的历史会话");

		mockedApiFetch.mockRejectedValueOnce(new Error("offline"));
		await act(async () => { (container.querySelectorAll("button")[2] as HTMLButtonElement).click(); });
		expect(container.querySelector('[role="status"]')?.textContent).toBe("清除未完成，请稍后重试");
	});

	it("reports honest status when import returns zero imported items and preserves selection on empty match", async () => {
		mockedApiFetch.mockImplementation(async (path) => {
			if (path === "/api/onboarding/cli-history") return preview;
			return { ok: true, imported: 0, skipped: 0 };
		});
		await act(async () => { root.render(<CliHistoryImportCard onboarding workspaceDir="/work/demo" />); });
		const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
		const importBtn = () => container.querySelectorAll<HTMLButtonElement>("button")[0]!;
		expect(checkbox().checked).toBe(true);

		await act(async () => importBtn().click());
		expect(container.querySelector('[role="status"]')?.textContent).toContain("未找到可导入");
		expect(container.querySelector('[role="status"]')?.textContent).not.toContain("已导入所选项目会话");
		expect(checkbox().checked).toBe(true);
		expect(container.querySelector("button")).not.toBeNull();

		mockedApiFetch.mockImplementation(async (path) => {
			if (path === "/api/onboarding/cli-history") return preview;
			return { ok: true, imported: 0, skipped: 3 };
		});
		await act(async () => importBtn().click());
		expect(container.querySelector('[role="status"]')?.textContent).toContain("此前已导入过");
		expect(container.querySelector('[role="status"]')?.textContent).not.toContain("已导入所选项目会话");
		expect(checkbox().checked).toBe(true);
		expect(container.querySelector("button")).not.toBeNull();
	});

	it("disambiguates duplicate project basenames inline with compact parent path suffixes", async () => {
		const duplicatePreview = {
			projects: [
				{ projectPath: "/repos/team-00/web", projectName: "web", sources: ["claude"], segmentCount: 2, lastActiveAt: null },
				{ projectPath: "/repos/team-01/web", projectName: "web", sources: ["codex"], segmentCount: 1, lastActiveAt: null },
				{ projectPath: "/repos/org-a/apps/api", projectName: "api", sources: ["claude"], segmentCount: 1, lastActiveAt: null },
				{ projectPath: "/repos/org-b/apps/api", projectName: "api", sources: ["codex"], segmentCount: 1, lastActiveAt: null },
				{ projectPath: "/repos/solo/docs", projectName: "docs", sources: ["claude"], segmentCount: 1, lastActiveAt: null },
			],
		};
		mockedApiFetch.mockResolvedValueOnce(duplicatePreview);
		await act(async () => { root.render(<CliHistoryImportCard onboarding />); });

		const labels = [...container.querySelectorAll("label span.font-medium")].map(el => el.textContent);
		expect(labels).toEqual([
			"team-00/web",
			"team-01/web",
			"org-a/apps/api",
			"org-b/apps/api",
			"docs",
		]);
		expect(container.textContent).not.toContain("/repos");
	});
});

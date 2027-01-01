// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent, WireActor, WireMessage } from "@/core/protocol/types.ts";
import { actorReasonLabel, describeActorContext } from "@/core/state/actor-label.ts";
import * as presentation from "@/core/state/turn-presentation.ts";
import { buildTurnPresentation, computeToolExecMs, formatTurnHeader, sanitizeLiveTurnStatusLine } from "@/core/state/turn-presentation.ts";
import {
	attachHistoricalTurnTraces,
	extractMessageTurnTrace,
	parseLiveTurns,
	type TurnTrace,
	type TurnTraceStep,
} from "@/core/state/turn-trace.ts";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { act } from "react";
import { createRoot } from "react-dom/client";

describe("TurnTraceBlock settled headers and output filtering", () => {
	const T0 = 1_760_000_000_000;

	it("skips settled tool rows when the live tail changes and retains the latest toggle handler", () => {
		const host = document.createElement("div"), root = createRoot(host);
		const duration = vi.spyOn(presentation, "formatProcessDuration");
		const steps: TurnTraceStep[] = Array.from({ length: 55 }, (_, i) => ({
			id: String(i), kind: "tool", toolName: "bash", text: "echo", detail: "echo", ts: T0 + i * 1000,
			endTs: T0 + i * 1000 + 750, status: i === 54 ? "running" : "done",
		}));
		const render = (output: string, onToggleStep: () => void) => {
			const trace: TurnTrace = {
				id: "trace", issueId: null, live: true, status: "running", startedAt: T0, updatedAt: Date.now(),
				steps: steps.map((step, i) => ({ ...step, output: i === 54 ? output : "" })), latestSummary: null, streamedTokens: "",
			};
			act(() => root.render(<TurnTraceBlock trace={trace} live open onToggleStep={onToggleStep} />));
		};
		try {
			render("start", vi.fn());
			expect(host.querySelectorAll("[data-turn-trace-step-toggle]")).toHaveLength(55);
			expect(duration.mock.calls.filter(([ms]) => ms === 750)).toHaveLength(55);
			duration.mockClear();
			const toggle = vi.fn();
			render("next", toggle);
			expect(duration.mock.calls.filter(([ms]) => ms === 750)).toHaveLength(1);
			act(() => host.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]")!.click());
			expect(toggle).toHaveBeenCalledWith("0");
		} finally { act(() => root.unmount()); duration.mockRestore(); }
	});

	it("keeps collapsed summaries small and fetches omitted step details on expansion", async () => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		const host = document.createElement("div"), root = createRoot(host);
		const fullSteps: TurnTraceStep[] = [{ id: "full:0", kind: "tool", toolName: "bash", text: "bash: ls", detail: "ls", output: "file.txt", status: "done", ts: T0, endTs: T0 + 250 }];
		const loadSteps = vi.fn(async () => fullSteps);
		const trace: TurnTrace = {
			id: "turn:lazy", turnId: "lazy", issueId: null, live: false, status: "completed", startedAt: T0,
			updatedAt: T0 + 250, steps: [], stepSummary: { ref: "inbox:42", count: 1, failedCount: 0, firstTs: T0, lastTs: T0 + 250 },
			turnDurationMs: 250, latestSummary: null, streamedTokens: "",
		};
		try {
			act(() => root.render(<TurnTraceBlock trace={trace} actorId="agent-lazy" loadSteps={loadSteps} hasAnswer />));
			const block = host.querySelector<HTMLElement>("[data-turn-trace]")!;
			expect(block.getAttribute("data-turn-trace-steps-count")).toBe("1");
			expect(block.querySelector("[data-turn-trace-steps]")).toBeNull();
			expect(host.querySelector("a[href*='/traces?']")).not.toBeNull();
			act(() => block.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
			expect(loadSteps).toHaveBeenCalledTimes(1);
			await act(async () => {});
			expect(host.querySelector("[data-turn-trace-tool-name]")?.textContent).toContain("运行命令");
			act(() => host.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]")!.click());
			expect(host.querySelector("[data-turn-trace-output]")?.textContent).toContain("file.txt");
		} finally { act(() => root.unmount()); host.remove(); }
	});

	function makeWinPsUserPost(bodyChars: number, cmdLine = 'ctx post --to user --file "$PWD\\body.txt"'): string {
		return [
			"$utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
			"$msg = @'",
			"刚跑完第 4 轮独立盲审交叉验收，给您同步实时进展：",
			"x".repeat(bodyChars),
			"'@",
			'[System.IO.File]::WriteAllText("$PWD\\body.txt", $msg, $utf8NoBom)',
			cmdLine,
			'Remove-Item "$PWD\\body.txt" -Force',
		].join("\n");
	}

	describe("turn trace stopped header, Windows PowerShell ctx post leak, and thinking-interrupted read folding", () => {
		it("1. settles trace header instead of showing 已停止 when a formal reply was already delivered", () => {
			const steps: TurnTraceStep[] = [
				{ id: "s1", kind: "tool", toolName: "run_command", text: "run_command: ctx status",
					detail: "ctx status", status: "done", ts: T0, endTs: T0 + 500 },
				{ id: "s2", kind: "tool", toolName: "run_command", text: "run_command: ctx delegate --help",
					detail: "ctx delegate --help", status: "done", ts: T0 + 600, endTs: T0 + 1_600 },
			];
			for (const status of ["interrupted", "stopped", "aborted", "cancelled", "canceled"] as const) {
				const trace: TurnTrace = {
					id: `turn:${status}`, turnId: `t-${status}`, issueId: null, live: false, status,
					startedAt: T0, updatedAt: T0 + 1_600, steps, latestSummary: null, streamedTokens: "",
				};
				const withAnswer = buildTurnPresentation({ rowKey: trace.id, scopeKey: "main", trace,
					live: false, hasAnswer: true });
				expect(withAnswer.phase, `status=${status} with delivered answer must settle`).toBe("settled");
				const settledHeader = formatTurnHeader(withAnswer, T0 + 5_000);
				expect(settledHeader.text).not.toContain("已停止");
				expect(settledHeader.text).toContain("2 步");

				const withoutAnswer = buildTurnPresentation({ rowKey: trace.id, scopeKey: "main", trace,
					live: false, hasAnswer: false });
				expect(withoutAnswer.phase, `status=${status} without answer stays cancelled`).toBe("cancelled");
				expect(formatTurnHeader(withoutAnswer, T0 + 5_000).text).toBe("已停止 · 2 步");
			}

			(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			const el = document.createElement("div");
			document.body.appendChild(el);
			const root = createRoot(el);
			try {
				const deliveredInterrupted: TurnTrace = {
					id: "turn:dom-interrupted", turnId: "t-dom-int", issueId: null, live: false, status: "interrupted",
					startedAt: T0, updatedAt: T0 + 2_000, steps, latestSummary: null, streamedTokens: "",
				};
				act(() => root.render(<TurnTraceBlock trace={deliveredInterrupted} hasAnswer actorId="agent1" />));
				expect(el.querySelector("[data-turn-phase]")?.getAttribute("data-turn-phase")).toBe("settled");
				expect(el.querySelector("[data-turn-trace-summary]")?.textContent).not.toContain("已停止");
			} finally {
				act(() => root.unmount());
				el.remove();
			}
		});

		it("2. recognizes Windows PowerShell $utf8NoBom ctx post --to user before detail/summary truncation", () => {
			const hugePsCmd = makeWinPsUserPost(34_000);
			const truncated160Summary = `${hugePsCmd.replace(/\s+/g, " ").slice(0, 159)}…`;
			expect(truncated160Summary).not.toContain("ctx post");

			// Live stream path: >32KB command exceeds MAX_DETAIL_CHARS; must detect ctx post --to user BEFORE capBlock
			const liveEvents: LiveEvent[] = [
				{ actorId: "agent1", turnId: "t-win-live", kind: "tool_start", toolName: "run_command",
					text: hugePsCmd, meta: { callId: "c-win-1", summary: truncated160Summary }, ts: T0 },
				{ actorId: "agent1", turnId: "t-win-live", kind: "tool_stdout", toolName: "run_command",
					text: "posted inbox:99", meta: { callId: "c-win-1" }, ts: T0 + 200 },
				{ actorId: "agent1", turnId: "t-win-live", kind: "tool_end", toolName: "run_command",
					text: "posted inbox:99", exitCode: 0, meta: { callId: "c-win-1" }, ts: T0 + 400 },
			];
			const running = parseLiveTurns(liveEvents.slice(0, 1)).liveTurn!;
			expect(running.latestSummary).toBe("发送回复");
			const runningPres = buildTurnPresentation({ rowKey: running.id, scopeKey: "main", trace: running, live: true });
			expect(runningPres.activeVerb).toBe("正在发送回复");
			expect(JSON.stringify(runningPres)).not.toMatch(/utf8NoBom|UTF8Encoding|WriteAllText|ctx post/);

			const doneLive = parseLiveTurns(liveEvents).liveTurn!;
			const donePres = buildTurnPresentation({ rowKey: doneLive.id, scopeKey: "main", trace: doneLive,
				live: false, hasAnswer: true });
			expect(donePres.middle).toMatchObject([{ kind: "step", label: "发送回复", target: "" }]);
			expect(JSON.stringify(donePres)).not.toMatch(/utf8NoBom|UTF8Encoding|WriteAllText|posted inbox/);

			// Persisted meta.steps path: >32KB command with ctx.exe / backtick continuation and 160-char summary
			const backtickCmd = makeWinPsUserPost(34_000, 'ctx.exe post `\n  --to "user" `\n  --file "$PWD\\body.txt"');
			const msg: WireMessage = {
				id: "m-win-ps1", threadId: "main", role: "assistant", senderId: "agent1", text: "正式回复", createdAt: T0 + 1_000,
				meta: {
					steps: [
						{ kind: "tool", toolName: "bash", summary: truncated160Summary, detail: backtickCmd,
							output: "ok", ts: T0, endTs: T0 + 500 },
						{ kind: "tool", toolName: "bash", summary: truncated160Summary, detail: makeWinPsUserPost(
							300, 'ctx post --to parent --file "$PWD\\body.txt"'), output: "ok", ts: T0 + 600, endTs: T0 + 900 },
						{ kind: "tool", toolName: "read_file", detail: "docs/guide.md\nctx post --to user", ts: T0 +
							1_000, endTs: T0 + 1_100 },
					],
				},
			};
			const persistedTrace = extractMessageTurnTrace(msg)!;
			const persistedPres = buildTurnPresentation({ rowKey: persistedTrace.id, scopeKey: "main",
				trace: persistedTrace, live: false, hasAnswer: true });
			expect(persistedPres.middle[0]).toMatchObject({ kind: "step", label: "发送回复", target: "" });
			expect(JSON.stringify(persistedPres.middle[0])).not.toMatch(/utf8NoBom|UTF8Encoding|WriteAllText/);
			// Negative controls: ctx post --to parent and read_file must NOT be misclassified as 发送回复
			expect(persistedPres.middle[1]).toMatchObject({ kind: "step", label: "运行命令" });
			expect(persistedPres.middle[2]).toMatchObject({ kind: "step", label: "读取文件" });
		});

		it(
			"3. does not let hidden or intervening thinking nodes split adjacent same-file read folding " +
				"while preserving narrations and trailing thinking",
			() => {
			const readVerify = (id: string, ts: number): TurnTraceStep => ({
				id, kind: "tool", toolName: "read_file", text: "read_file: db_migration/05_verify_all.py",
				detail: "db_migration/05_verify_all.py", status: "done", ts, endTs: ts + 100,
			});

			// Case A: empty/hidden thinking nodes between repeated reads of the same file
			const hiddenThinkingTrace: TurnTrace = {
				id: "t-fold-hidden", issueId: null, live: false, status: "completed",
				startedAt: T0, updatedAt: T0 + 1_000, latestSummary: null, streamedTokens: "",
				steps: [
					readVerify("r1", T0),
					{ id: "th-empty-1", kind: "thinking", text: "", status: "done", ts: T0 + 120 },
					readVerify("r2", T0 + 200),
					{ id: "th-space-2", kind: "thinking", text: "   \n  ", status: "done", ts: T0 + 320 },
					readVerify("r3", T0 + 400),
				],
			};
			const hiddenPres = buildTurnPresentation({ rowKey: hiddenThinkingTrace.id, scopeKey: "main",
				trace: hiddenThinkingTrace, hasAnswer: true });
			expect(hiddenPres.middle).toHaveLength(1);
			expect(hiddenPres.middle[0]).toMatchObject({ kind: "group", category: "read", label: "读取 1 个文件 · 3 次" });

			// Case B: non-empty thinking between repeated reads + trailing thinking before an edit
			const interleavedTrace: TurnTrace = {
				id: "t-fold-interleaved", issueId: null, live: false, status: "completed",
				startedAt: T0, updatedAt: T0 + 1_200, latestSummary: null, streamedTokens: "",
				steps: [
					readVerify("r1", T0),
					{ id: "th1", kind: "thinking", text: "继续查看后半段校验逻辑", status: "done", ts: T0 + 120, endTs: T0 + 180 },
					readVerify("r2", T0 + 200),
					{ id: "th2", kind: "thinking", text: "定位到问题，准备修改文件", status: "done", ts: T0 + 320, endTs: T0 + 380 },
					{ id: "e1", kind: "tool", toolName: "edit_file", text: "edit_file: db_migration/05_verify_all.py",
						detail: "db_migration/05_verify_all.py", status: "done", ts: T0 + 400, endTs: T0 + 600 },
				],
			};
			const interleavedPres = buildTurnPresentation({ rowKey: interleavedTrace.id, scopeKey: "main",
				trace: interleavedTrace, hasAnswer: true });
			expect(interleavedPres.middle.map((m) => m.kind)).toEqual(["group", "thinking", "thinking", "step"]);
			expect(interleavedPres.middle[0]).toMatchObject({ kind: "group", category: "read", label: "读取 1 个文件 · 2 次" });
			expect(interleavedPres.middle[2]).toMatchObject({ kind: "thinking", id: "th2" });
			expect(interleavedPres.middle[3]).toMatchObject({ kind: "step", label: "更新 05_verify_all.py" });

			// Case C: explicit narration still breaks coalescing (Astra §4.4)
			const narratedPres = buildTurnPresentation({
				rowKey: "t-narrated", scopeKey: "main", hasAnswer: true,
				trace: {
					id: "t-narrated", issueId: null, live: false, status: "completed",
					startedAt: T0, updatedAt: T0 + 600, latestSummary: null, streamedTokens: "",
					steps: [readVerify("r1", T0), readVerify("r2", T0 + 400)],
				},
				narrations: [{ id: "n1", text: "已定位异常行", ts: T0 + 200 }],
			});
			expect(narratedPres.middle.map((m) => m.kind)).toEqual(["step", "narration", "step"]);
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("TurnTraceBlock duration formatting", () => {
	const T0 = 1_760_000_000_000;

	const OWNER_82433 = [[0, 2_335, "ctx status"], [9_362, 1_752, "ctx note list"], [9_891, 1_683,
		"ctx sql 1"], [11_176, 1_140, "ctx sql 2"], [29_289, 1_967, "ctx sql 3"], [88_304, 26,
			"ls -la && head -n 45"]] as const;

	const ownerSteps = (): TurnTraceStep[] => { let c = T0; return OWNER_82433.map(([gap, dur, cmd],
		i) => { const ts = c + gap, endTs = ts + dur; c = endTs; return { id: `step:${144 + i * 2}`,
			callId: `step:${144 + i * 2}`, kind: "tool", toolName: "run_command", text: `run_command: ${cmd}`,
				detail: cmd, status: "done", ts, endTs }; }); };

	afterEach(() => { vi.useRealTimers(); });

	describe("Slice A: tool interval-union, turnDurationMs & live thinking attribution", () => {
		it("starts clean and replaces delivery command, heredoc and output in live and expanded steps", () => {
			const options = { rowKey: "new", scopeKey: "main", live: true };
			const stale = "[turn_failed_exhausted x2] agy_cli_exit_code:1";
			expect(buildTurnPresentation({ ...options, statusLine: stale }).activeVerb).toBe("正在思考…");
			for (const internalLine of [
				"[retrying until=1798700000000] agy_cli_exit_code:1",
				"[cooldown until=1798700000000] agy_cli_exit_code:1",
				"[at_capacity until=1798700000000] all_at_capacity",
				"agy_cli_exit_code:1",
				"HTTP 502 Bad Gateway",
				"socket hang up",
			]) {
				expect(sanitizeLiveTurnStatusLine(internalLine)).toBeUndefined();
				const pres = buildTurnPresentation({ ...options, statusLine: internalLine });
				expect(pres.activeVerb).toBe("正在思考…");
				expect(formatTurnHeader(pres, T0 + 2_000).text).toBe("正在思考…");
			}
			expect(buildTurnPresentation({ ...options, statusLine: "整理中" }).activeVerb).toBe("整理中");
			expect(actorReasonLabel("[retrying until=1798700000000] HTTP 502 Bad Gateway")).toBe("");
			expect(actorReasonLabel("[cooldown until=1798700000000] All API key slots exhausted; next slot ready in 12s")).toBe("");
			expect(actorReasonLabel("[retrying until=1798700000000] socket hang up")).toBe("");
			expect(actorReasonLabel("[retrying until=1798700000000] agy_cli_exit_code:1")).toBe("");
			expect(actorReasonLabel("[cooldown until=1798700000000] 429 rate_limit")).toBe("当前工具触发限流冷却");
			const retryingActor: WireActor = {
				id: "w-bg-1",
				kind: "worker",
				name: "Worker",
				status: "idle",
				updatedAt: T0,
				statusLine: "[retrying until=1798700000000] HTTP 502 Bad Gateway",
				runtimeState: { kind: "retrying", reason: "socket hang up", retryAt: T0 + 5_000, updatedAt: T0 },
				meta: { goal: "核验后台构建产物" },
			};
			expect(describeActorContext(retryingActor).summary).toBe("核验后台构建产物");
			const detail = "ctx post --to user --file - <<'EOF'\nhello\nEOF";
			const step: TurnTraceStep = { ...ownerSteps()[0]!, status: "running", text: detail, detail, output: "posted" };
			const trace: TurnTrace = { id: "new", issueId: null, live: true, status: "running", startedAt: T0,
				updatedAt: T0, steps: [step], latestSummary: detail, streamedTokens: "" };
			const view = buildTurnPresentation({ ...options, trace });
			expect(view.activeVerb).toBe("正在发送回复");
			expect(view.middle).toMatchObject([{ label: "发送回复", target: "" }]);
			expect(JSON.stringify(view)).not.toMatch(/ctx post|EOF|posted/);
			expect(step.detail).toBe(detail);
		});

		it("computes interval-union tool exec ms excluding LLM gaps, overlap & untimed legacy steps", () => {
			expect(computeToolExecMs(ownerSteps())).toBe(8_903);
			expect(computeToolExecMs([{ id: "th", kind: "thinking", text: "p", status: "done", ts: T0,
				endTs: T0 + 10_000 }, { id: "p1", kind: "tool", text: "a", status: "done", ts: T0 + 1_000,
					endTs: T0 + 4_000 }, { id: "p2", kind: "tool", text: "b", status: "done", ts: T0 + 2_000,
						endTs: T0 + 5_000 }, { id: "p3", kind: "tool", text: "c", status: "done", ts: T0 + 25_000,
							endTs: T0 + 26_500 }, { id: "old", kind: "tool", text: "x", status: "done", ts: T0 +
								27_000 }], T0 + 99_000)).toBe(5_500);
			expect(computeToolExecMs([{ id: "r1", kind: "tool", text: "a", status: "done", ts: T0,
				endTs: T0 + 2_000 }, { id: "r2", kind: "tool", text: "b", status: "running", ts: T0 + 10_000 }],
					T0 + 11_500)).toBe(3_500);
		});
		it("preserves meta.durationMs and decomposes Owner 82433 history & live headings", () => {
			const steps = ownerSteps(), msg: WireMessage = { id: "msg:s106:a1", threadId: "main",
				role: "assistant", senderId: "agent1", text: "ok", createdAt: T0 + 156_925, meta: {
					turnId: "s106:a1", durationMs: 187_279, steps: steps.map(({ id, callId, toolName, detail, ts, endTs }) =>
						({ id, callId, kind: "tool", toolName, detail, ts, endTs })) } }, trace = extractMessageTurnTrace(msg)!;
			const headWithDur = formatTurnHeader(buildTurnPresentation({ rowKey: trace.id, scopeKey: "main",
				trace, hasAnswer: true }), T0 + 200_000).text;
			const headSpan = formatTurnHeader(buildTurnPresentation({ rowKey: trace.id, scopeKey: "main",
				trace: { ...trace, turnDurationMs: undefined }, hasAnswer: true }), T0 + 200_000).text;
			expect([trace.turnDurationMs, headWithDur, headSpan]).toEqual([187_279, "已工作 3m 07s · 6 步", "已工作 2m 37s · 6 步"]);
			expect([
				extractMessageTurnTrace({ ...msg, meta: { ...msg.meta, durationMs: -5 } })?.turnDurationMs,
				attachHistoricalTurnTraces([msg], [{ ...trace, turnDurationMs: undefined, steps: [...steps,
					{ id: "th", kind: "thinking", text: "x", status: "done", ts: T0 + 160_000 }] }]).byMessageId
						.get(msg.id)?.turnDurationMs,
			]).toEqual([undefined, 187_279]);
			(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			vi.useFakeTimers(); vi.setSystemTime(T0 + 172_000);
			const el = document.createElement("div"); document.body.appendChild(el); const root = createRoot(el);
			const liveTrace: TurnTrace = { ...trace, live: true, status: "running",
				latestSummary: "运行命令 · ls -la && head -n 45" };
			act(() => root.render(<TurnTraceBlock trace={liveTrace} live actorId="agent1" />));
			expect([el.querySelector("[data-turn-trace-summary]")?.textContent, el.querySelector(
				"[data-turn-trace-time]")?.textContent]).toEqual(["正在思考…", "2m 52s"]);
			act(() => root.render(<TurnTraceBlock trace={{ ...liveTrace, steps: [...steps, { id: "step:156",
				kind: "tool", toolName: "run_command", text: "run_command: npm test", detail: "npm test",
					status: "running", ts: T0 + 170_900 }] }} live actorId="agent1" />));
			expect([el.querySelector("[data-turn-trace-summary]")?.textContent, el.querySelector(
				"[data-turn-trace-time]")?.textContent]).toEqual(["运行命令 · npm test", "2m 52s"]);
			act(() => root.unmount()); el.remove();
		});

		it("anchors live elapsed time to server activeTurnStartedAt fallbackTs and shows 10m silence copy only when quiet >= 10m", () => {
			(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			vi.useFakeTimers();
			const now = T0 + 12 * 60_000;
			vi.setSystemTime(now);
			const el = document.createElement("div");
			document.body.appendChild(el);
			const root = createRoot(el);
			try {
				// Positive: empty steps (e.g. after tab switch/reload) anchored to server fallbackTs 12m ago -> shows 12m 00s & exact 10m silence copy
				const silentTrace: TurnTrace = {
					id: "turn:silent-12m", turnId: "t-silent-12m", issueId: null, live: true, status: "running",
					startedAt: 0, updatedAt: 0, steps: [], latestSummary: null, streamedTokens: "",
				};
				act(() => root.render(<TurnTraceBlock trace={silentTrace} live actorId="agent1" fallbackTs={T0} />));
				expect(el.querySelector("[data-turn-trace-time]")?.textContent).toBe("12m 00s");
				expect(el.querySelector("[data-turn-trace-summary]")?.textContent).toBe("长时间无新输出，正在等待模型或工具响应…");

				// Negative: quiet < 10m (4m ago) anchors to 4m 00s and does NOT show the 10m silence copy
				const recentStart = now - 4 * 60_000;
				act(() => root.render(<TurnTraceBlock trace={{ ...silentTrace, id: "turn:recent-4m", turnId: "t-recent-4m" }} live actorId="agent1" fallbackTs={recentStart} />));
				expect(el.querySelector("[data-turn-trace-time]")?.textContent).toBe("4m 00s");
				expect(el.querySelector("[data-turn-trace-summary]")?.textContent).not.toBe("长时间无新输出，正在等待模型或工具响应…");
			} finally {
				act(() => root.unmount());
				el.remove();
				vi.useRealTimers();
			}
		});

		it("resolves /traces links through resolveApiUrl and extracts messageId from synthetic msg-trace: IDs", () => {
			(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			const meta = document.createElement("meta");
			meta.name = "leaf-api-base";
			meta.content = "http://127.0.0.1:3140";
			document.head.appendChild(meta);
			const el = document.createElement("div");
			document.body.appendChild(el);
			const root = createRoot(el);
			try {
				const steps: TurnTraceStep[] = [
					{ id: "s1", kind: "tool", toolName: "bash", text: "bash: ls", detail: "ls", status: "done", ts: T0, endTs: T0 + 200 },
				];
				const syntheticTrace: TurnTrace = {
					id: "msg-trace:msg-real-77",
					turnId: undefined,
					issueId: null,
					live: false,
					status: "completed",
					startedAt: T0,
					updatedAt: T0 + 200,
					steps,
					latestSummary: null,
					streamedTokens: "",
				};
				act(() => root.render(<TurnTraceBlock trace={syntheticTrace} hasAnswer actorId="agent1" />));
				const link1 = el.querySelector<HTMLAnchorElement>('a[href*="/traces?"]');
				expect(link1?.getAttribute("href")).toBe("http://127.0.0.1:3140/traces?actor=agent1&messageId=msg-real-77");

				const realTurnTrace: TurnTrace = {
					...syntheticTrace,
					id: "turn:turn-real-88",
					turnId: "turn-real-88",
				};
				act(() => root.render(<TurnTraceBlock trace={realTurnTrace} hasAnswer actorId="agent1" />));
				const link2 = el.querySelector<HTMLAnchorElement>('a[href*="/traces?"]');
				expect(link2?.getAttribute("href")).toBe("http://127.0.0.1:3140/traces?actor=agent1&turn=turn-real-88");

				const prefixedBackendTurnTrace: TurnTrace = {
					...syntheticTrace,
					id: "turn:turn:runner-2:1537133-7d85c549:s254:1798682402457",
					turnId: "turn:turn:runner-2:1537133-7d85c549:s254:1798682402457",
				};
				act(() => root.render(<TurnTraceBlock trace={prefixedBackendTurnTrace} hasAnswer actorId="agent1" />));
				const link3 = el.querySelector<HTMLAnchorElement>('a[href*="/traces?"]');
				expect(link3?.getAttribute("href")).toBe(
					"http://127.0.0.1:3140/traces?actor=agent1&turn=turn%3Arunner-2%3A1537133-7d85c549%3As254%3A1798682402457",
				);

				const fallbackDoublePrefixTrace: TurnTrace = {
					...syntheticTrace,
					id: "turn:turn:runner-2:1537133-7d85c549:s254:1798682402457",
					turnId: undefined,
				};
				act(() => root.render(<TurnTraceBlock trace={fallbackDoublePrefixTrace} hasAnswer actorId="agent1" />));
				const link4 = el.querySelector<HTMLAnchorElement>('a[href*="/traces?"]');
				expect(link4?.getAttribute("href")).toBe(
					"http://127.0.0.1:3140/traces?actor=agent1&turn=turn%3Arunner-2%3A1537133-7d85c549%3As254%3A1798682402457",
				);

				const syntheticLiveTrace: TurnTrace = {
					...syntheticTrace,
					id: "live:1:1798682402457",
					turnId: undefined,
					live: true,
					status: "running",
				};
				act(() => root.render(<TurnTraceBlock trace={syntheticLiveTrace} live actorId="agent1" />));
				const link5 = el.querySelector<HTMLAnchorElement>('a[href*="/traces?"]');
				expect(link5?.getAttribute("href")).toBe("http://127.0.0.1:3140/traces?actor=agent1");
			} finally {
				act(() => root.unmount());
				el.remove();
				meta.remove();
			}
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

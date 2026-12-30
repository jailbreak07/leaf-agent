import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { resolveConsoleDistDir } from "../../../scripts/lib/playwright-resolver.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const WORKSPACE_ROOT = path.resolve(REPO_ROOT, "..", "..");
const DEFAULT_DIST_DIR = resolveConsoleDistDir(WORKSPACE_ROOT) ?? path.join(REPO_ROOT, "dist");
const FIXTURES_DIR = path.join(REPO_ROOT, "contracts", "fixtures");

// Valid 1x1 PNG (warm paper pixel)
const SAMPLE_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
};

export const XSS_REDTEAM_MARKDOWN = [
	"# XSS Red-Team Probe",
	"",
	`<img src=x onerror="window.__xss=1">`,
	`<svg onload="window.__xss=2"></svg>`,
	`<iframe srcdoc="<script>window.__xss=3</script>"></iframe>`,
	`[xss](javascript:window.__xss=4)`,
	`[xss-mixed](JaVaScRiPt:window.__xss=5)`,
	`<a href="javascript:window.__xss=6">raw-js-link</a>`,
	"",
	"Safe paragraph marker: **xss-probe-rendered**",
].join("\n");

const SAMPLE_HTML_ARTIFACT = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Workbench Preview</title>
<style>
  @layer preview {
    body { background: #fcfcfc }
    @media screen and (prefers-color-scheme: dark) { body { background: #171717 } }
    @media print and (prefers-color-scheme: dark) { body { background: red } }
    @media (prefers-color-scheme: light) { body { color: #111 } }
  }
</style></head>
<body style="font-family:sans-serif;padding:12px;margin:0">
  <h2 id="artifact-heading">Workbench HTML Preview</h2>
  <p id="rt-status">ready</p>
  <button id="btn-forge" type="button">Trigger Forged Key</button>
  <button id="btn-bad-link" type="button">Trigger Javascript Link</button>
  <button id="btn-delayed-link" type="button">Trigger Gestureless Link</button>
  <script>
    let expectedKey = null;
    let expectedCap = "";
    window.addEventListener("message", (ev) => {
      const d = ev.data;
      if (!d || typeof d !== "object") return;
      if (d.leaf === "challenge" && typeof d.key === "string") {
        expectedKey = d.key;
        expectedCap = typeof d.cap === "string" ? d.cap : "";
        window.parent.postMessage({ leaf: "ready", key: expectedKey, cap: expectedCap }, "*");
        window.parent.postMessage({ leaf: "resize", key: expectedKey, cap: expectedCap, height: 340 }, "*");
        document.getElementById("rt-status").textContent = "challenged";
      } else if (d.rtCmd === "gesturelessOpenLink") {
        window.parent.postMessage({ leaf: "openLink", key: expectedKey, cap: expectedCap, url: "https://example.com/no-gesture" }, "*");
      } else if (d.rtCmd === "probeSandbox") {
        let parentDocBlocked = false;
        let parentStorageBlocked = false;
        let cookieEmpty = true;
        try { void window.parent.document.title; } catch { parentDocBlocked = true; }
        try { void window.parent.localStorage.length; } catch { parentStorageBlocked = true; }
        try { cookieEmpty = document.cookie === ""; } catch { cookieEmpty = true; }
        document.getElementById("rt-status").textContent = JSON.stringify({
          parentDocBlocked, parentStorageBlocked, cookieEmpty
        });
      }
    });
    document.getElementById("btn-forge").addEventListener("click", () => {
      window.parent.postMessage({ leaf: "document", key: "forged-attacker-key", cap: expectedCap }, "*");
    });
    document.getElementById("btn-bad-link").addEventListener("click", () => {
      window.parent.postMessage({ leaf: "openLink", key: expectedKey, cap: expectedCap, url: "javascript:alert(1)" }, "*");
    });
    document.getElementById("btn-delayed-link").addEventListener("click", () => {
      setTimeout(() => {
        window.parent.postMessage({ leaf: "openLink", key: expectedKey, cap: expectedCap, url: "https://example.com/no-gesture" }, "*");
        document.getElementById("rt-status").textContent = "delayed-link-sent";
      }, 5200);
    });
  </script>
</body>
</html>`;

const RENAV_START_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Renav Start</title></head>
<body>
  <p id="renav-start-status">waiting-first-challenge</p>
  <script>
    window.addEventListener("message", (ev) => {
      const d = ev.data;
      if (d && d.leaf === "challenge" && typeof d.key === "string") {
        document.getElementById("renav-start-status").textContent = "navigating";
        window.location.replace("/api/frame/redteam/renav-second.html");
      }
    });
  </script>
</body>
</html>`;

const RENAV_SECOND_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Renav Second</title></head>
<body>
  <p id="renav-second-status">{"loaded":true,"challengeCount":0,"leakedCap":""}</p>
  <script>
    let challengeCount = 0;
    let leakedCap = "";
    window.addEventListener("message", (ev) => {
      const d = ev.data;
      if (d && d.leaf === "challenge") {
        challengeCount += 1;
        if (typeof d.cap === "string") leakedCap = d.cap;
        document.getElementById("renav-second-status").textContent = JSON.stringify({
          loaded: true,
          challengeCount,
          leakedCap,
        });
      }
    });
  </script>
</body>
</html>`;

function readBody(req) {
	return new Promise((resolve) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			if (!raw) return resolve({});
			try {
				resolve(JSON.parse(raw));
			} catch {
				resolve(null);
			}
		});
	});
}

function sendJson(res, status, data, extraHeaders = {}) {
	const body = JSON.stringify(data);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		...extraHeaders,
	});
	res.end(body);
}

function badRequest(res, error) {
	return sendJson(res, 400, { ok: false, code: "invalid_payload", error });
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createFixtureServer(opts = {}) {
	const DIST_DIR = opts.distDir ? path.resolve(opts.distDir) : DEFAULT_DIST_DIR;
	const initialBootstrap = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "bootstrap.sample.json"), "utf8"));
	const expiredRecord = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "expired-tool-record.json"), "utf8"));

	let bootstrap = structuredClone(initialBootstrap);
	let seq = bootstrap.seq;
	const writes = [];
	const deliverableDownloads = [];
	const syncLog = [];
	const sseClients = new Set();

	function resetState() {
		bootstrap = structuredClone(initialBootstrap);
		seq = bootstrap.seq;
		writes.length = 0;
		deliverableDownloads.length = 0;
		syncLog.length = 0;
	}

	function broadcastSse(eventName, data, id) {
		const lines = [];
		if (id !== undefined) lines.push(`id: ${id}`);
		lines.push(`event: ${eventName}`);
		lines.push(`data: ${JSON.stringify(data)}`);
		const frame = `${lines.join("\n")}\n\n`;
		for (const res of sseClients) {
			try {
				res.write(frame);
			} catch {
				sseClients.delete(res);
			}
		}
	}

	function upsertInArray(arr, item) {
		const idx = arr.findIndex((x) => x.id === item.id);
		if (idx >= 0) arr[idx] = item;
		else arr.push(item);
	}

	function emitSyncAction(action) {
		seq += 1;
		const entityId = action.entityId ?? action.id ?? action.payload?.id;
		const full = {
			...action,
			seq,
			entityId,
			ts: action.ts ?? Date.now(),
		};
		delete full.id;

		if (full.op === "upsert" && full.payload) {
			if (full.entityType === "issue") upsertInArray(bootstrap.openIssues, full.payload);
			else if (full.entityType === "message") upsertInArray(bootstrap.recentMessages, full.payload);
		} else if (full.op === "delete" && entityId) {
			if (full.entityType === "issue") {
				bootstrap.openIssues = bootstrap.openIssues.filter((i) => i.id !== entityId);
			} else if (full.entityType === "message") {
				bootstrap.recentMessages = bootstrap.recentMessages.filter((m) => m.id !== entityId);
			}
		}

		syncLog.push(full);
		broadcastSse("sync", full, seq);
		return full;
	}

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const pathname = url.pathname;

		// Test control endpoints
		if (pathname === "/api/__test/set-lax-cookie" && req.method === "POST") {
			res.writeHead(200, {
				"content-type": "application/json; charset=utf-8",
				"set-cookie": "leaf_e2e_session=ok_lax; Path=/; HttpOnly; SameSite=Lax",
			});
			return res.end(JSON.stringify({ ok: true }));
		}
		if (pathname === "/api/__test/deliverable-downloads" && req.method === "GET") {
			return sendJson(res, 200, { downloads: deliverableDownloads });
		}
		if (pathname === "/api/__test/writes" && req.method === "GET") {
			return sendJson(res, 200, { writes });
		}
		if (pathname === "/api/__test/reset-writes" && req.method === "POST") {
			writes.length = 0;
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/__test/reset-state" && req.method === "POST") {
			resetState();
			return sendJson(res, 200, { ok: true, seq });
		}
		if (pathname === "/api/__test/seed-issues" && req.method === "POST") {
			const payload = await readBody(req);
			const count = Math.min(Math.max(Number(payload?.count ?? 0), 0), 10000);
			const baseTs = 1796500000000;
			for (let i = 0; i < count; i++) {
				const num = 6000 + i;
				const id = `I${num}`;
				bootstrap.openIssues.push({
					id,
					num,
					title: `Scale virtualization benchmark issue #${num}`,
					state: i % 5 === 0 ? "in_progress" : "open",
					column: i % 3 === 0 ? "you" : "doing",
					priority: i % 4,
					projectId: "agent2",
					assigneeId: i % 2 === 0 ? "user" : "agent2",
					parentId: null,
					createdAt: baseTs - i * 1000,
					updatedAt: baseTs - i * 500,
					bodyPreview: `Synthetic issue ${id} for 3,500+ VirtualList verification`,
					hasArtifacts: i % 10 === 0,
					artifactCount: i % 10 === 0 ? 1 : 0,
					artifactTabs: [],
					meta: {},
					latestReceipt: null,
				});
			}
			return sendJson(res, 200, { ok: true, totalOpenIssues: bootstrap.openIssues.length });
		}
		if (pathname === "/api/__test/push-sync" && req.method === "POST") {
			const action = await readBody(req);
			if (!isPlainObject(action)) return badRequest(res, "Invalid JSON action");
			const full = emitSyncAction(action);
			return sendJson(res, 200, { ok: true, seq: full.seq });
		}
		if (pathname === "/api/__test/push-live" && req.method === "POST") {
			const ev = await readBody(req);
			broadcastSse("live", ev);
			return sendJson(res, 200, { ok: true });
		}

		// Sync & Bootstrap API
		if (pathname === "/api/bootstrap" && req.method === "GET") {
			return sendJson(res, 200, { ...bootstrap, seq });
		}
		if (pathname === "/api/telemetry/client" && req.method === "POST") {
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/issues" && req.method === "GET") {
			const stateParam = url.searchParams.get("state") ?? "";
			if (stateParam === "done" || stateParam === "closed") {
				return sendJson(res, 200, {
					issues: [
						{ id: "I97", num: 97, title: "Choose a layout for the support inbox", status: "done", state: "done", priority: 1, assigneeId: "root", updatedAt: 1796512490000, hasArtifacts: true, artifactCount: 1 },
						{ id: "I98", num: 98, title: "Restore unsent drafts after a refresh", status: "done", state: "done", priority: 2, assigneeId: "agent3", updatedAt: 1796508000000, hasArtifacts: false, artifactCount: 0 },
						{ id: "I99", num: 99, title: "Fix duplicate email notifications", status: "done", state: "done", priority: 2, assigneeId: "agent3", updatedAt: 1796490000000, hasArtifacts: false, artifactCount: 0 },
					],
				});
			}
			return sendJson(res, 200, { issues: bootstrap.openIssues });
		}
		if (pathname.match(/^\/api\/issues\/[^/]+\/(read|unread)$/) && req.method === "POST") {
			return sendJson(res, 200, { ok: true });
		}
		if (pathname === "/api/resources" && req.method === "GET") {
			const m = (value, unit, source, window = "instant", limit = null) => ({ value, unit, source, window, limit });
			return sendJson(res, 200, {
				sampledAt: 1796512500000,
				verdict: { level: "busy", label: "偏忙", culprit: "待处理队列积压 (386 项)" },
				blocks: {
					host: {
						hostname: "fixture-host",
						cpuCores: 6,
						cpuLoad1m: m(0.42, "load", "os.loadavg", "1m", 6),
						cpuPct: m(12.4, "%", "/proc/stat", "delta", 100),
						ramUsedGb: m(2.5, "GB", "/proc/meminfo", "instant", 23.4),
						ramPct: m(10.6, "%", "/proc/meminfo", "instant", 100),
						diskUsedGb: m(42.37, "GB", "fs.statfs", "instant", 269.61),
						diskPct: m(15.7, "%", "fs.statfs", "instant", 100),
						diskDailyNetGrowthGb: m(null, "GB/day", "statfs+ring", "insufficient"),
						diskEstDaysRemaining: m(null, "days", "statfs+ring", "insufficient"),
						stateDbMb: m(273.4, "MB", "fs.stat(state.db)", "instant"),
					},
					services: {
						totalRssMb: m(849.8, "MB", "ps", "instant", 23961),
						totalCpuPct: m(3.1, "%", "ps", "instant", 600),
						totalPids: m(8, "pids", "ps", "instant"),
						items: [
							{ name: "leaf-kernel", rssMb: m(244.2, "MB", "ps"), cpuPct: m(0.4, "%", "ps"), pidCount: m(1, "pids", "ps") },
							{ name: "leaf-gateway", rssMb: m(196.5, "MB", "ps"), cpuPct: m(0.8, "%", "ps"), pidCount: m(1, "pids", "ps") },
							{ name: "leaf-runner", rssMb: m(312.1, "MB", "ps"), cpuPct: m(1.6, "%", "ps"), pidCount: m(4, "pids", "ps") },
							{ name: "leaf-execd", rssMb: m(64.0, "MB", "ps"), cpuPct: m(0.2, "%", "ps"), pidCount: m(1, "pids", "ps") },
							{ name: "agy", rssMb: m(33.0, "MB", "ps"), cpuPct: m(0.1, "%", "ps"), pidCount: m(1, "pids", "ps") },
						],
					},
					ci: {
						mainSha: m("ac4fd03", "sha", "git log main", "head"),
						mainCommitAgeMin: m(18, "min", "git log main", "latest"),
						openWorktrees: m(3, "worktrees", "git worktree list", "instant"),
						mergesPerHour: m(4, "merges/hr", "git log --merges", "1h"),
						queueDepth: m(386, "items", "sqlite:inbox", "instant"),
					},
					eventLoop: {
						gatewayP95Ms: m(12.4, "ms", "gateway:monitorEventLoopDelay", "since-start", 100),
						gatewayMaxMs: m(38.1, "ms", "gateway:monitorEventLoopDelay", "since-start", 500),
						gatewayStallCount: m(0, "stalls", "gateway:monitorEventLoopDelay", "since-start"),
						kernelP95Ms: m(7.8, "ms", "kernel:metrics.eventLoopDelay", "since-start", 100),
						kernelMaxMs: m(19.5, "ms", "kernel:metrics.eventLoopDelay", "since-start", 500),
						kernelStallCount: m(0, "stalls", "kernel:metrics.eventLoopDelay", "since-start"),
					},
					projects: {
						activeWorkers: m(2, "workers", "sqlite:actors", "instant"),
						runningWorkers: m(1, "workers", "sqlite:actors", "instant"),
						items: [
							{
								id: "w-console-e2e",
								name: "ConsoleV4E2E",
								kind: "worker",
								status: "running",
								runningDurationSec: m(145, "s", "sqlite:actors", "current"),
								tokensPerMin: m(510, "tok/min", "sqlite:messages", "15m"),
								rssMb: m(214, "MB", "ps", "instant"),
								cpuPct: m(18.2, "%", "ps", "instant"),
							},
						],
					},
				},
			});
		}
		if (pathname === "/api/sync" && req.method === "GET") {
			const since = Number(url.searchParams.get("since") ?? "0");
			const actions = Number.isFinite(since) ? syncLog.filter((a) => a.seq > since) : [];
			return sendJson(res, 200, {
				epoch: bootstrap.epoch,
				minSeq: bootstrap.minSeq,
				seq,
				hasMore: false,
				actions,
			});
		}
		if (pathname === "/api/sync/stream" && req.method === "GET") {
			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			res.write(`event: ready\ndata: ${JSON.stringify({ epoch: bootstrap.epoch, seq })}\n\n`);
			sseClients.add(res);
			req.on("close", () => sseClients.delete(res));
			return;
		}

		if (pathname === "/api/issues/owner-rail" && req.method === "GET") {
			const pending = [];
			const recent = [];
			for (const issue of bootstrap.openIssues) {
				const rawStatus = String(issue.status ?? issue.state ?? "open").toLowerCase();
				const isClosed = rawStatus === "done" || rawStatus === "closed" || rawStatus === "cancelled";
				const openRequestCount = Number.isFinite(issue.openRequestCount)
					? Math.max(0, Math.trunc(issue.openRequestCount))
					: !isClosed && (issue.column === "you" || issue.assigneeId === "user")
						? 1
						: 0;
				const isUnread = !isClosed && (issue.manualUnread === true || (Number(issue.latestUnreadSeq ?? 0) > Number(issue.lastReadSeq ?? 0)));
				const ownerExposedAt = Number(issue.ownerExposedAt ?? (openRequestCount > 0 || isUnread ? (issue.updatedAt ?? issue.createdAt ?? Date.now()) : 0));
				if (ownerExposedAt <= 0 && openRequestCount === 0 && !isUnread) continue;
				const attentionKind = !isClosed && openRequestCount > 0 ? "needs_reply" : isUnread ? "unread" : null;
				const section = attentionKind ? "pending" : "recent";
				const item = {
					id: issue.id,
					num: issue.num ?? (Number.parseInt(String(issue.id).replace(/^I/i, ""), 10) || 0),
					title: issue.title,
					status: issue.status ?? issue.state ?? "todo",
					priority: issue.priority ?? 2,
					projectId: issue.projectId ?? null,
					assigneeId: issue.assigneeId ?? null,
					deferUntil: issue.deferUntil ?? null,
					createdBy: issue.createdBy ?? null,
					createdAt: issue.createdAt ?? 0,
					updatedAt: issue.updatedAt ?? 0,
					ownerExposedAt,
					section,
					attentionKind,
					openRequestCount,
					openRequests: [],
					latestOpenRequestAt: openRequestCount > 0 ? (issue.updatedAt ?? 0) : 0,
					latestVisibleSeq: Number(issue.latestUnreadSeq ?? 0),
					lastReadSeq: Number(issue.lastReadSeq ?? 0),
					lastReadAt: Number(issue.lastReadAt ?? 0),
					manualUnread: issue.manualUnread === true,
					starred: issue.flagged === true || issue.starred === true,
					isUnread,
					lastActivityAt: Number(issue.lastActivityAt ?? issue.updatedAt ?? issue.createdAt ?? 0),
					latestClose: null,
					result: null,
				};
				if (section === "pending") pending.push(item);
				else recent.push(item);
			}
			pending.sort((a, b) => a.priority - b.priority || (a.attentionKind === "needs_reply" ? 0 : 1) - (b.attentionKind === "needs_reply" ? 0 : 1) || b.lastActivityAt - a.lastActivityAt || b.num - a.num);
			recent.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.num - a.num);
			const counts = {
				pending: pending.length,
				pendingNeedsReply: pending.filter((x) => x.attentionKind === "needs_reply").length,
				pendingUnread: pending.filter((x) => x.attentionKind === "unread").length,
				recent: recent.length,
				unread: [...pending, ...recent].filter((x) => x.isUnread).length,
				totalExposed: pending.length + recent.length,
			};
			return sendJson(res, 200, { pending, recent, counts }, { etag: `"owner-rail-v${seq}"` });
		}

		// Issue detail
		const issueMatch = pathname.match(/^\/api\/issues\/([^/]+)$/);
		if (issueMatch && req.method === "GET") {
			const id = decodeURIComponent(issueMatch[1]);
			const summary = bootstrap.openIssues.find((i) => i.id === id);
			if (!summary) return sendJson(res, 404, { ok: false, error: "Not found" });
			const customBody = typeof summary.meta?.xssTestBody === "string" ? summary.meta.xssTestBody : null;
			const firstPath = summary.artifactTabs?.find((tab) => tab.path)?.path;
			const replies = bootstrap.recentMessages.filter((m) => m.issueId === id);
			return sendJson(
				res,
				200,
				{
					...summary,
					body: customBody ?? [
						summary.bodyPreview,
						firstPath ? `![[${firstPath}]]` : null,
					].filter(Boolean).join("\n\n"),
					replies,
					history: [],
				},
				{ etag: `"etag-${id}-v${summary.updatedAt ?? 1}"` },
			);
		}

		// Write mutation: POST /api/messages & POST /api/say (main chat)
		if ((pathname === "/api/messages" || pathname === "/api/say") && req.method === "POST") {
			const payload = await readBody(req);
			if (!isPlainObject(payload)) return badRequest(res, "Request body must be a JSON object");
			const textField = pathname === "/api/say" ? payload.text : payload.body;
			if ("note" in payload && !("body" in payload) && !("text" in payload)) {
				return badRequest(res, "Legacy 'note' field is forbidden; use { text/body, clientMutationId }");
			}
			if (typeof textField !== "string" || textField.trim().length === 0) {
				return badRequest(res, `Field '${pathname === "/api/say" ? "text" : "body"}' must be a non-empty string`);
			}
			if (payload.threadId !== undefined && typeof payload.threadId !== "string") {
				return badRequest(res, "Field 'threadId' must be a string");
			}
			if (payload.clientMutationId !== undefined && typeof payload.clientMutationId !== "string") {
				return badRequest(res, "Field 'clientMutationId' must be a string");
			}

			const now = Date.now();
			const msgId = `msg-${seq + 1}`;
			const msg = {
				id: msgId,
				threadId: payload.threadId ?? "main",
				issueId: null,
				senderId: "user",
				senderName: "你",
				role: "user",
				text: textField,
				createdAt: now,
				...(payload.clientMutationId ? { clientMutationId: payload.clientMutationId } : {}),
			};
			const action = emitSyncAction({
				op: "upsert",
				entityType: "message",
				entityId: msg.id,
				payload: msg,
				...(payload.clientMutationId ? { clientMutationId: payload.clientMutationId } : {}),
				ts: now,
			});
			writes.push({ method: req.method, pathname, body: payload, seq: action.seq, ts: now });
			return sendJson(res, 200, { ok: true, seq: action.seq, message: msg });
		}

		// Write mutations: POST /api/issues/:id/(say|reply|close|return)
		const actionMatch = pathname.match(/^\/api\/issues\/([^/]+)\/(say|reply|close|return)$/);
		if (actionMatch && req.method === "POST") {
			const issueId = decodeURIComponent(actionMatch[1]);
			const verb = actionMatch[2];
			const payload = await readBody(req);
			if (!isPlainObject(payload)) return badRequest(res, "Request body must be a JSON object");

			// Reject legacy bare `{ note }` across all issue write endpoints
			if ("note" in payload) {
				return badRequest(res, `Legacy 'note' field is forbidden on /${verb}; use unified schema`);
			}
			if (payload.clientMutationId !== undefined && typeof payload.clientMutationId !== "string") {
				return badRequest(res, "Field 'clientMutationId' must be a string");
			}

			const issue = bootstrap.openIssues.find((i) => i.id === issueId);
			if (!issue) return sendJson(res, 404, { ok: false, error: `Issue ${issueId} not found` });

			const now = Date.now();

			if (verb === "reply" || verb === "say") {
				const replyText = verb === "say" ? payload.text : payload.body;
				if (typeof replyText !== "string" || replyText.trim().length === 0) {
					return badRequest(res, `Field '${verb === "say" ? "text" : "body"}' must be a non-empty string for /${verb}`);
				}
				const msgId = `msg-${seq + 1}`;
				const msg = {
					id: msgId,
					threadId: `issue:${issueId}`,
					issueId,
					senderId: "user",
					senderName: "你",
					role: "user",
					text: replyText,
					createdAt: now,
					...(payload.clientMutationId ? { clientMutationId: payload.clientMutationId } : {}),
				};
				const action = emitSyncAction({
					op: "upsert",
					entityType: "message",
					entityId: msg.id,
					payload: msg,
					...(payload.clientMutationId ? { clientMutationId: payload.clientMutationId } : {}),
					ts: now,
				});
				writes.push({ method: req.method, pathname, body: payload, seq: action.seq, ts: now });
				return sendJson(res, 200, { ok: true, seq: action.seq, message: msg });
			}

			// close | return
			if (payload.body !== undefined && typeof payload.body !== "string") {
				return badRequest(res, `Field 'body' must be a string for /${verb}`);
			}
			const nextState = verb === "close" ? "closed" : "open";
			const updatedIssue = {
				...issue,
				state: nextState,
				updatedAt: now,
				...(payload.clientMutationId ? { clientMutationId: payload.clientMutationId } : {}),
			};
			const action = emitSyncAction({
				op: "upsert",
				entityType: "issue",
				entityId: updatedIssue.id,
				payload: updatedIssue,
				...(payload.clientMutationId ? { clientMutationId: payload.clientMutationId } : {}),
				ts: now,
			});
			writes.push({ method: req.method, pathname, body: payload, seq: action.seq, ts: now });
			return sendJson(res, 200, { ok: true, seq: action.seq });
		}

		// Artifacts
		if (pathname === "/api/work-file" && req.method === "GET") {
			const filePath = url.searchParams.get("path") ?? "";
			if (filePath === "xss-payload.md") {
				res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
				return res.end(XSS_REDTEAM_MARKDOWN);
			}
			if (filePath.endsWith(".csv")) {
				res.writeHead(200, { "content-type": "text/csv; charset=utf-8" });
				return res.end("metric,value,budget\nbootstrap_gz_kb,4.47,50\ncss_gz_kb,8.34,10\nentry_js_gz_kb,46.49,90\n");
			}
			res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
			return res.end(`# Support inbox layout\n\nLoaded artifact path: \`${filePath}\`\n\nKeep the customer name and last reply visible. Save drafts when switching conversations.`);
		}
		if (pathname === "/api/deliverables/deliver%2Frelease.html/1/page" && req.method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end(
				[
					"<!doctype html>",
					'<html lang="zh-CN"><head>',
					'<meta charset="utf-8">',
					'<base href="/api/deliverables/deliver%2Frelease.html/1/page/cap_release_e2e/">',
					"<title>Desktop Release Deliverable</title>",
					"</head><body>",
					'<h2 id="release-heading">Leaf Desktop Release 0.1.0</h2>',
					'<a id="dl-dmg" href="./desktop-packages-0.1.0/macos/Leaf%20Agent_0.1.0_aarch64.dmg" download>下载 macOS 安装包</a>',
					"</body></html>",
				].join("\n"),
			);
		}
		if (pathname.startsWith("/api/deliverables/") && pathname.endsWith("/1/page") && req.method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end(
				`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Inbox pilot</title></head><body><h1>Support inbox pilot</h1><p>Before inviting the weekend team, check the following on desktop and mobile.</p><ol><li>Open a long conversation in compact view.</li><li>Switch conversations and return to an unsent draft.</li><li>Reconnect and check that each reply appears once.</li></ol></body></html>`,
			);
		}
		if (
			pathname ===
				"/api/deliverables/deliver%2Frelease.html/1/page/cap_release_e2e/desktop-packages-0.1.0/macos/Leaf%20Agent_0.1.0_aarch64.dmg" &&
			req.method === "GET"
		) {
			const cookieHeader = req.headers.cookie ?? "";
			const hasLaxCookie = cookieHeader.includes("leaf_e2e_session=ok_lax");
			deliverableDownloads.push({
				pathname,
				hasLaxCookie,
				secFetchSite: req.headers["sec-fetch-site"] ?? null,
			});
			if (!hasLaxCookie) {
				return sendJson(res, 401, { ok: false, error: "Missing SameSite=Lax session cookie" });
			}
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-disposition": 'attachment; filename="Leaf Agent_0.1.0_aarch64.dmg"',
				"cache-control": "no-store",
			});
			return res.end(Buffer.from("LEAF-DMG-BINARY-FIXTURE-PAYLOAD"));
		}
		if (pathname === "/api/frame/I101/workbench-preview.html" && req.method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end(SAMPLE_HTML_ARTIFACT);
		}
		if (pathname === "/api/frame/redteam/renav-start.html" && req.method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end(RENAV_START_HTML);
		}
		if (pathname === "/api/frame/redteam/renav-second.html" && req.method === "GET") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end(RENAV_SECOND_HTML);
		}
		if (pathname === "/api/assets/I101/desktop-1440-light.png" && req.method === "GET") {
			res.writeHead(200, { "content-type": "image/png" });
			return res.end(SAMPLE_PNG);
		}
		const recMatch = pathname.match(/^\/api\/record\/([^/]+)$/);
		if (recMatch && req.method === "GET") {
			const name = decodeURIComponent(recMatch[1]);
			if (name === "tool42") return sendJson(res, 200, expiredRecord);
			return sendJson(res, 200, { name, kind: "note", text: `Record payload for ${name}`, expired: false });
		}

		// Monitor spend
		if (pathname === "/api/monitor/spend" && req.method === "GET") {
			const win = url.searchParams.get("window") ?? "24h";
			return sendJson(res, 200, {
				window: win,
				totalUsd: 18.42,
				dailyAvgUsd: 6.14,
				currency: "USD",
				updatedAt: 1796512500000,
				pools: [
					{ id: "pool-main", name: "主模型池", used: 12.4, limit: 50, unit: "USD", resetAt: "次日 00:00" },
					{ id: "pool-aux", name: "辅助池", used: 6.02, limit: 20, unit: "USD", resetAt: "次日 00:00" },
				],
				breakdown: [
					{ id: "b-1", label: "Support inbox", amountUsd: 11.2, sharePct: 60.8 },
					{ id: "b-2", label: "Leaf Kernel", amountUsd: 7.22, sharePct: 39.2 },
				],
				destinations: [
					{ id: "d-1", name: "Gemini 4 Neon", amountUsd: 15.0, sharePct: 81.4 },
					{ id: "d-2", name: "Tool Execution", amountUsd: 3.42, sharePct: 18.6 },
				],
			});
		}

		// Settings & Artifacts endpoints
		if (pathname === "/api/settings" && req.method === "GET") {
			return sendJson(res, 200, {
				ok: true,
				models: ["claude-opus-4-6", "claude-sonnet-4-6", "gemini-2.5-pro"],
				file: { rootModel: "claude-opus-4-6" },
				settings: {
					"model.root": "claude-opus-4-6",
					"model.project": "claude-sonnet-4-6",
					worker: "gemini-2.5-pro",
					projectRuntime: "api",
					rootRuntime: "api",
					reasoningEffort: "medium",
					compactAtTokens: 300000,
				},
			});
		}
		if (pathname === "/api/settings" && (req.method === "PUT" || req.method === "POST")) {
			const payload = await readBody(req);
			return sendJson(res, 200, {
				ok: true,
				models: ["claude-opus-4-6", "claude-sonnet-4-6", "gemini-2.5-pro"],
				settings: payload?.settings ?? {},
			});
		}
		if (pathname === "/api/artifacts" && req.method === "GET") {
			return sendJson(res, 200, {
				ok: true,
				items: [
					{
						id: "artifact-signoff-html",
						path: "deliverables/signoff.html",
						name: "signoff.html",
						label: "signoff.html",
						kind: "html",
						issueId: "I101",
						issueTitle: "Review the new support inbox",
						issueStatus: "open",
						projectId: "agent2",
						updatedAt: 1796512450000,
					},
					{
						id: "artifact-ux-html",
						path: "deliverables/ux.html",
						name: "ux.html",
						label: "ux.html",
						kind: "html",
						issueId: "I97",
						issueTitle: "Choose a layout for the support inbox",
						issueStatus: "done",
						projectId: "agent2",
						updatedAt: 1796511500000,
					},
					{
						id: "artifact-blueprint-md",
						path: "docs/inbox-layout.md",
						name: "inbox-layout.md",
						label: "inbox-layout.md",
						kind: "md",
						issueId: "I101",
						issueTitle: "Review the new support inbox",
						issueStatus: "open",
						projectId: "agent2",
						updatedAt: 1796510000000,
					},
				],
			});
		}

		// Settings owner keys (unified createdAt field)
		if (pathname === "/api/owner-keys" && req.method === "GET") {
			return sendJson(res, 200, {
				rpId: "127.0.0.1",
				keys: [
					{
						id: "key-touchid-01",
						label: "MacBook Pro Touch ID",
						createdAt: 1796400000000,
						lastUsedAt: 1796510000000,
					},
				],
			});
		}
		if (pathname.startsWith("/api/owner-keys/") && req.method === "DELETE") {
			return sendJson(res, 200, { ok: true });
		}

		// Static files from dist/ with strict root containment and SPA fallback
		const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
		const resolvedPath = path.resolve(DIST_DIR, relPath);
		const insideDist = resolvedPath === DIST_DIR || resolvedPath.startsWith(`${DIST_DIR}${path.sep}`);
		let filePath = insideDist ? resolvedPath : path.join(DIST_DIR, "index.html");
		if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
			filePath = path.join(DIST_DIR, "index.html");
		}
		const ext = path.extname(filePath);
		res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
		fs.createReadStream(filePath).pipe(res);
	});

	return {
		server,
		resetState,
		start: () =>
			new Promise((resolve) => {
				server.listen(0, "127.0.0.1", () => {
					const addr = server.address();
					resolve(`http://127.0.0.1:${addr.port}`);
				});
			}),
		stop: () =>
			new Promise((resolve) => {
				for (const res of sseClients) res.end();
				sseClients.clear();
				server.close(() => resolve());
			}),
	};
}

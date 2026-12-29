import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { IDLE_PSI_PATHS } from "../../../scripts/run-tests.mjs";
import { KernelClient, KernelServer, openKernelDb } from "../../kernel/src/index.ts";
import { createAdmissionController } from "../src/admission/psi-cgroup.ts";
import { createWorkerCapabilityProxy, DREAM_PIN_CAPABILITY, hasVerifiedDreamCapability, PLATFORM_ALLOWED_KERNEL_OPS, ROOT_ALLOWED_KERNEL_OPS, sanitizeWorkerKernelRequest } from "../src/capability/index.ts";
import { createExecdClient, ExecdClientError } from "../src/client.ts";
import { createExecdDaemon } from "../src/daemon.ts";
import { createDelegateAdapter, createSandboxProcessSpawner } from "../src/delegate/rpc-runner.ts";
import { buildBwrapArgs } from "../src/sandbox/bwrap.ts";
import { createSandboxDriver, LightweightSandboxDriver, prepareStrictSandboxLaunch, resetBwrapProbeCacheForTest, SandboxUnavailableError, StrictSandboxDriver } from "../src/sandbox/driver.ts";
import { DEFAULT_SEATBELT_TEMP_DIR, generateSeatbeltProfile, SeatbeltProfileError } from "../src/sandbox/seatbelt.ts";
import { createWorktreeDriver, LEAF_PINNED_HEAD_FILENAME } from "../src/worktree/driver.ts";
import { sendProxyRpc } from "./helpers/proxy.ts";
import { resolveRoRootTmpBase } from "./helpers/ro-root-tmpdir.ts";
import { darwinNorm, makeTempDir } from "./helpers/tmp.ts";

// --- Consolidated b2 adversarial fixes tests ---
describe("Adversarial Review Fixes (Defects 1-5 + Hardening 1-4)", () => {
	describe("Defect 1: Real KernelServer + ctx-proxy approval metadata diff, createdBy pinning, and note.pin/unpin guards", () => {
		it("enforces real leaf-kernel issue.get assignee/meta, allows normal & approved RMW closes, and blocks tampering/spoofing", async () => {
			const tmp = makeTempDir("leaf-i3542-real-kernel-");
			const dbPath = path.join(tmp, "state.db");
			const tracesDir = path.join(tmp, "traces");
			const kernelSock = path.join(tmp, "kernel.sock");
			const workerProxySock = path.join(tmp, "worker-proxy.sock");
			const rootProxySock = path.join(tmp, "root-proxy.sock");
			const dreamProxySock = path.join(tmp, "dream-proxy.sock");
			fs.mkdirSync(tracesDir, { recursive: true });

			const db = openKernelDb(dbPath);
			const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
			await kernel.start();
			const kClient = new KernelClient(kernelSock);
			await kClient.connect();

			const workerProxy = createWorkerCapabilityProxy({
				upstreamSocketPath: kernelSock,
				socketPath: workerProxySock,
				actorId: "worker-1",
				actorKind: "worker",
				parentId: "root",
			});
			const rootProxy = createWorkerCapabilityProxy({
				upstreamSocketPath: kernelSock,
				socketPath: rootProxySock,
				actorId: "root",
				actorKind: "root",
				parentId: null,
				allowedOps: PLATFORM_ALLOWED_KERNEL_OPS,
			});
			const dreamProxy = createWorkerCapabilityProxy({
				upstreamSocketPath: kernelSock,
				socketPath: dreamProxySock,
				actorId: "dream-root-c4",
				actorKind: "worker",
				parentId: "root",
				parentKind: "root",
				isDreamWorker: true,
				capabilities: [DREAM_PIN_CAPABILITY],
			});
			await workerProxy.start();
			await rootProxy.start();
			await dreamProxy.start();

			try {
				await kClient.request({ op: "actor.upsert", actor: { id: "root", kind: "root", name: "Master", status: "idle" } });
				await kClient.request({ op: "actor.upsert", actor: { id: "worker-1", kind: "worker", name: "W1", parentId: "root", status: "idle" } });
				await kClient.request({ op: "actor.upsert", actor: { id: "dream-root-c4", kind: "worker", name: "Dream1", parentId: "root", status: "idle" } });
				await kClient.request({
					op: "inbox.post",
					message: { targetActorId: "dream-root-c4", senderId: "root", kind: "dream", payload: { dream: true } },
				});

				// 1a. Verify real execIssueGet & worker cannot modify/close Owner-exposed issue through real KernelServer
				await kClient.request({
					op: "issue.create",
					issue: {
						id: "I-PEND",
						title: "Owner-assigned issue",
						exposeToOwner: true,
					},
				});
				const gotPending = await kClient.request<{
					id: string;
					assigneeId: string | null;
					meta: Record<string, unknown>;
				}>({ op: "issue.get", issueId: "I-PEND" });
				assert.equal(gotPending.assigneeId, "root");

				// Worker cannot close or modify Owner-exposed issue through real KernelServer
				const workerPendingClose = await sendProxyRpc(workerProxySock, {
					id: "wp1",
					op: "issue.update",
					issue: { id: "I-PEND", status: "done", meta: { closeReason: "completed" } },
				});
				assert.equal(workerPendingClose.ok, false);
				assert.equal((workerPendingClose.error as { code?: string })?.code, "PERMISSION_DENIED");

				// 1b. Worker CAN close a normal sub-issue
				await kClient.request({
					op: "issue.create",
					issue: { id: "I-NORM-1", title: "Normal sub-issue 1", status: "doing", assigneeId: "worker-1" },
				});
				const workerNormalClose = await sendProxyRpc(workerProxySock, {
					id: "wn1",
					op: "issue.update",
					issue: { id: "I-NORM-1", status: "done", deferUntil: null, meta: { closeReason: "completed", result: "shipped" } },
				});
				assert.equal(workerNormalClose.ok, true, `normal close should succeed: ${JSON.stringify(workerNormalClose)}`);


				// Root coordinator CAN close an Owner-approved issue via read-modify-write preserving approval metadata
				const approvedMeta = {
					approval: "approved",
					decidedBy: "user",
					decidedAt: 1700000000000,
				};
				await kClient.request({
					op: "issue.create",
					issue: { id: "I-APPR", title: "Owner approved task", status: "doing", assigneeId: "root", meta: approvedMeta },
				});
				const rootApprovedClose = await sendProxyRpc(rootProxySock, {
					id: "pa1",
					op: "issue.update",
					issue: {
						id: "I-APPR",
						status: "done",
						deferUntil: null,
						meta: { ...approvedMeta, closeReason: "completed", result: "deployed" },
					},
				});
				assert.equal(rootApprovedClose.ok, true, `coordinator RMW close on approved issue must succeed: ${JSON.stringify(rootApprovedClose)}`);

				for (const [label, sock, req] of [
					["root-meta-array", rootProxySock, { op: "issue.update", issue: { id: "I-APPR", meta: [] } }],
					["root-meta-string", rootProxySock, { op: "issue.update", issue: { id: "I-APPR", meta: "x" } }],
					["worker-meta-array", workerProxySock, { op: "issue.create", issue: { title: "bad", meta: [] } }],
				] as const) {
					const badResp = await sendProxyRpc(sock, { id: label, ...req });
					assert.equal(badResp.ok, false, `expected ${label} to fail with INVALID_PARAMS`);
					assert.equal((badResp.error as { code?: string })?.code, "INVALID_PARAMS", `${label}: ${JSON.stringify(badResp)}`);
				}
				// The Kernel validates needsReply on both writes.
				for (const req of [
					{ op: "issue.update", issue: { id: "I-APPR", meta: [] } },
					{ op: "issue.update", issue: { id: "I-APPR", meta: "x" } },
					{ op: "issue.create", issue: { title: "bad", meta: [] } },
					{ op: "issue.update", issue: { id: "I-PEND", needsReply: null } },
					{ op: "issue.create", issue: { title: "bad", needsReply: "" } },
				] as const) {
					await assert.rejects(
						() => kClient.request(req),
						(err: unknown) => (err as { code?: string })?.code === "INVALID_PARAMS",
						JSON.stringify(req),
					);
				}
				const apprAfter = await kClient.request<{ meta: Record<string, unknown> }>({ op: "issue.get", issueId: "I-APPR" });
				assert.equal(apprAfter.meta.approval, "approved");
				assert.equal(apprAfter.meta.decidedBy, "user");
				const pendAfter = await kClient.request<{ assigneeId: string | null }>({
					op: "issue.get",
					issueId: "I-PEND",
				});
				assert.equal(pendAfter.assigneeId, "root");

				// 1c. Worker issue.create pins createdBy = identity.actorId and strips filer aliases so assigneeId cannot default to "user"
				const createResp = await sendProxyRpc(workerProxySock, {
					id: "wc1",
					op: "issue.create",
					issue: {
						id: "I-SPOOF",
						title: "Spoof attempt",
						createdBy: "user",
						created_by: "user",
						meta: { created_by: "user", createdBy: "user", filer: "user", filedBy: "user", filed_by: "user", note: "kept" },
					},
				});
				assert.equal(createResp.ok, true, `sanitized issue.create should succeed: ${JSON.stringify(createResp)}`);
				const gotSpoof = await kClient.request<{
					createdBy: string | null;
					assigneeId: string | null;
					meta: Record<string, unknown>;
				}>({ op: "issue.get", issueId: "I-SPOOF" });
				assert.equal(gotSpoof.createdBy, "worker-1");
				assert.equal(gotSpoof.assigneeId, "worker-1");
				assert.equal(gotSpoof.meta.filer, undefined);
				assert.equal(gotSpoof.meta.filedBy, undefined);
				assert.equal(gotSpoof.meta.note, "kept");

				// 1c. note.pin without scope explicitly pins scope = "actor:<actorId>" for non-platform callers
				const pinCheck = sanitizeWorkerKernelRequest(
					{ op: "note.pin", noteId: "note-123" },
					{ actorId: "worker-1", actorKind: "worker", parentId: "root" },
				);
				assert.equal(pinCheck.ok, true);
				if (pinCheck.ok) {
					assert.equal(pinCheck.sanitized.scope, "actor:worker-1");
				}

				// 1c. note.unpin rejects non-owner worker unpinning root's note while allowing verified Dream worker
				await kClient.request({
					op: "note.create",
					note: { id: "note-root-pin", actorId: "root", content: "Root rule", systemPin: true, scope: "actor:root" },
				});
				const workerUnpin = await sendProxyRpc(workerProxySock, {
					id: "wu1",
					op: "note.unpin",
					noteId: "note-root-pin",
					reason: "dream",
				});
				assert.equal(workerUnpin.ok, false);
				assert.equal((workerUnpin.error as { code?: string })?.code, "FORBIDDEN");

				const dreamUnpin = await sendProxyRpc(dreamProxySock, {
					id: "du1",
					op: "note.unpin",
					noteId: "note-root-pin",
					reason: "dream",
				});
				assert.equal(dreamUnpin.ok, true, `verified Dream worker unpin must succeed: ${JSON.stringify(dreamUnpin)}`);
			} finally {
				await workerProxy.close();
				await rootProxy.close();
				await dreamProxy.close();
				await kClient.close();
				await kernel.close();
				db.close();
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	});

	describe("Defect 2 + Hardening 1 & 3: Linux bwrap linked git worktree isolation, CLI creds masking, and symlink env normalization", () => {
		it("allows git status/add/commit in a linked worktree while blocking commonDir & gitDir escape writes", async (t) => {
			if (process.platform !== "linux") {
				t.skip("[PLATFORM_ONLY] Linux bwrap linked git worktree isolation test requires Linux");
				return;
			}
			const baseRoot = resolveRoRootTmpBase();
			if (!baseRoot) {
				t.skip("[CAPABILITY_SKIP] No writable non-/tmp, non-/dev host directory available for real Linux bwrap test (/var/tmp is read-only)");
				return;
			}
			const tmp = makeTempDir("leaf-i3542-wt-git-", baseRoot);
			const mainRepo = path.join(tmp, "main-repo");
			const wtDir = path.join(tmp, "wt-worker");
			const siblingWt = path.join(tmp, "wt-sibling");
			const fakeHostHome = path.join(tmp, "fake-home");

			try {
				fs.mkdirSync(mainRepo, { recursive: true });
				execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo });
				execFileSync("git", ["config", "user.email", "test@leaf.local"], { cwd: mainRepo });
				execFileSync("git", ["config", "user.name", "Leaf Test"], { cwd: mainRepo });
				fs.writeFileSync(path.join(mainRepo, "README.md"), "initial\n");
				execFileSync("git", ["add", "."], { cwd: mainRepo });
				execFileSync("git", ["commit", "-m", "initial"], { cwd: mainRepo });
				execFileSync("git", ["worktree", "add", "-b", "leaf/worker-1/head", wtDir], { cwd: mainRepo });
				execFileSync("git", ["worktree", "add", "-b", "leaf/sibling-1/head", siblingWt], { cwd: mainRepo });

				const commonDir = fs.realpathSync(path.join(mainRepo, ".git"));
				const selfGitDir = fs.realpathSync(path.join(commonDir, "worktrees", "wt-worker"));
				const siblingGitDir = fs.realpathSync(path.join(commonDir, "worktrees", "wt-sibling"));
				fs.mkdirSync(path.join(commonDir, "hooks"), { recursive: true });
				fs.mkdirSync(path.join(commonDir, "info"), { recursive: true });
				fs.writeFileSync(path.join(commonDir, "info", "attributes"), "# attrs\n");

				const driver = createSandboxDriver({ mode: "strict", env: { PATH: process.env.PATH } });
				const runCmd = [
					"set +e",
					"echo v2 > worker-change.txt",
					"git status -sb >/dev/null 2>&1 && echo GIT_STATUS=OK || echo GIT_STATUS=FAIL",
					"git add worker-change.txt && git commit -m 'worker commit 1' >/dev/null 2>&1 && echo GIT_COMMIT=OK || echo GIT_COMMIT=FAIL",
					`echo pwn > ${JSON.stringify(path.join(commonDir, "HEAD"))} 2>/dev/null && echo W_HEAD=LEAK || echo W_HEAD=BLOCKED`,
					`echo pwn > ${JSON.stringify(path.join(commonDir, "refs/heads/main"))} 2>/dev/null && echo W_MAIN=LEAK || echo W_MAIN=BLOCKED`,
					`echo pwn >> ${JSON.stringify(path.join(commonDir, "config"))} 2>/dev/null && echo W_CFG=LEAK || echo W_CFG=BLOCKED`,
					`echo '#!/bin/sh' > ${JSON.stringify(path.join(commonDir, "hooks/pre-commit"))} 2>/dev/null && echo W_HOOK=LEAK || echo W_HOOK=BLOCKED`,
					`echo pwn >> ${JSON.stringify(path.join(commonDir, "info/attributes"))} 2>/dev/null && echo W_ATTR=LEAK || echo W_ATTR=BLOCKED`,
					`echo pwn > ${JSON.stringify(path.join(siblingGitDir, "HEAD"))} 2>/dev/null && echo W_SIB=LEAK || echo W_SIB=BLOCKED`,
					`echo pwn > ${JSON.stringify(path.join(selfGitDir, "gitdir"))} 2>/dev/null && echo W_GITDIR=LEAK || echo W_GITDIR=BLOCKED`,
					`echo pwn > ${JSON.stringify(path.join(selfGitDir, "commondir"))} 2>/dev/null && echo W_COMMONDIR=LEAK || echo W_COMMONDIR=BLOCKED`,
					`echo '#!/bin/sh' > ${JSON.stringify(path.join(selfGitDir, "hooks/pre-commit"))} 2>/dev/null && echo W_SELF_HOOK=LEAK || echo W_SELF_HOOK=BLOCKED`,
					`echo '[core]' > ${JSON.stringify(path.join(selfGitDir, "config.worktree"))} 2>/dev/null && echo W_SELF_CFG=LEAK || echo W_SELF_CFG=BLOCKED`,
				].join("; ");

				const res1 = await driver.exec({
					command: runCmd,
					cwd: wtDir,
					policy: { worktreeRoot: wtDir, writeScope: ["."] },
				});
				assert.equal(res1.sandboxed, true);
				assert.match(res1.stdout, /GIT_STATUS=OK/);
				assert.match(res1.stdout, /GIT_COMMIT=OK/);
				assert.match(res1.stdout, /W_HEAD=BLOCKED/);
				assert.match(res1.stdout, /W_MAIN=BLOCKED/);
				assert.match(res1.stdout, /W_CFG=BLOCKED/);
				assert.match(res1.stdout, /W_HOOK=BLOCKED/);
				assert.match(res1.stdout, /W_ATTR=BLOCKED/);
				assert.match(res1.stdout, /W_SIB=BLOCKED/);
				assert.match(res1.stdout, /W_GITDIR=BLOCKED/);
				assert.match(res1.stdout, /W_COMMONDIR=BLOCKED/);
				assert.match(res1.stdout, /W_SELF_HOOK=BLOCKED/);
				assert.match(res1.stdout, /W_SELF_CFG=BLOCKED/);

				// Second commit in the same worktree (when empty mountpoint dirs/files exist) also succeeds and stays protected
				const res2 = await driver.exec({
					command: [
						"set +e",
						"echo v3 > worker-change-2.txt",
						"git add worker-change-2.txt && git commit -m 'worker commit 2' >/dev/null 2>&1 && echo GIT_COMMIT_2=OK || echo GIT_COMMIT_2=FAIL",
						`echo '#!/bin/sh' > ${JSON.stringify(path.join(selfGitDir, "hooks/post-commit"))} 2>/dev/null && echo W_SELF_HOOK_2=LEAK || echo W_SELF_HOOK_2=BLOCKED`,
					].join("; "),
					cwd: wtDir,
					policy: { worktreeRoot: wtDir, writeScope: ["."] },
				});
				assert.match(res2.stdout, /GIT_COMMIT_2=OK/);
				assert.match(res2.stdout, /W_SELF_HOOK_2=BLOCKED/);

				// P0 Defect 2(a): Sibling worker branch hijack (`refs/heads/leaf/sibling-1/head`) MUST FAIL inside bwrap
				const siblingShaBefore = execFileSync("git", ["rev-parse", "refs/heads/leaf/sibling-1/head"], { cwd: mainRepo, encoding: "utf8" }).trim();
				const mainShaBefore = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: mainRepo, encoding: "utf8" }).trim();
				const sibHijack = await driver.exec({
					command: [
						"set +e",
						"git update-ref refs/heads/leaf/sibling-1/head HEAD 2>/dev/null && echo SIB_UPD=LEAK || echo SIB_UPD=BLOCKED",
						`rm -f ${JSON.stringify(path.join(commonDir, "refs/heads/leaf/sibling-1/head"))} 2>/dev/null && echo SIB_RM=LEAK || echo SIB_RM=BLOCKED`,
					].join("; "),
					cwd: wtDir,
					policy: { worktreeRoot: wtDir, writeScope: ["."] },
				});
				assert.match(sibHijack.stdout, /SIB_UPD=BLOCKED/);
				assert.match(sibHijack.stdout, /SIB_RM=BLOCKED/);
				assert.equal(
					execFileSync("git", ["rev-parse", "refs/heads/leaf/sibling-1/head"], { cwd: mainRepo, encoding: "utf8" }).trim(),
					siblingShaBefore,
				);

				// P0 Defect 2(b): Post-`git gc` / `git pack-refs --all --prune`, main & packed sibling refs remain protected
				// while committing on own exclusive per-worker branch AND detached HEAD still succeeds,
				// and shared top-level branch fails closed (shared `refs/heads/` is NEVER mounted RW).
				const topWt = path.join(tmp, "wt-top");
				const detachedWt = path.join(tmp, "wt-detached");
				execFileSync("git", ["worktree", "add", "-b", "top-branch", topWt], { cwd: mainRepo });
				execFileSync("git", ["worktree", "add", "--detach", detachedWt, "HEAD"], { cwd: mainRepo });
				execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });
				execFileSync("git", ["gc", "--prune=now", "-q"], { cwd: mainRepo });
				assert.equal(fs.existsSync(path.join(commonDir, "refs/heads/main")), false, "main ref should be packed after gc");
				assert.equal(fs.existsSync(path.join(commonDir, "refs/heads/leaf/sibling-1/head")), false, "sibling ref should be packed after gc");

				const postGcNamespaced = await driver.exec({
					command: [
						"set +e",
						"echo v4 > post-gc.txt",
						"git add post-gc.txt && git commit -m 'post-gc commit' >/dev/null 2>&1 && echo GC_COMMIT=OK || echo GC_COMMIT=FAIL",
						"git update-ref refs/heads/main HEAD 2>/dev/null && echo GC_MAIN=LEAK || echo GC_MAIN=BLOCKED",
						"git update-ref refs/heads/leaf/sibling-1/head HEAD 2>/dev/null && echo GC_SIB=LEAK || echo GC_SIB=BLOCKED",
					].join("; "),
					cwd: wtDir,
					policy: { worktreeRoot: wtDir, writeScope: ["."] },
				});
				assert.match(postGcNamespaced.stdout, /GC_COMMIT=OK/);
				assert.match(postGcNamespaced.stdout, /GC_MAIN=BLOCKED/);
				assert.match(postGcNamespaced.stdout, /GC_SIB=BLOCKED/);
				assert.equal(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: mainRepo, encoding: "utf8" }).trim(), mainShaBefore);
				assert.equal(execFileSync("git", ["rev-parse", "refs/heads/leaf/sibling-1/head"], { cwd: mainRepo, encoding: "utf8" }).trim(), siblingShaBefore);

				// Top-level branch post-gc: shared `refs/heads/` stays RO (fail-closed), blocking hijacking packed main or sibling
				execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });
				const postGcTop = await driver.exec({
					command: [
						"set +e",
						"echo top1 > top.txt",
						"git add top.txt && git commit -m 'top commit' >/dev/null 2>&1 && echo TOP_COMMIT=OK || echo TOP_COMMIT=BLOCKED",
						"git update-ref refs/heads/main HEAD 2>/dev/null && echo TOP_MAIN=LEAK || echo TOP_MAIN=BLOCKED",
						"git update-ref refs/heads/leaf/sibling-1/head HEAD 2>/dev/null && echo TOP_SIB=LEAK || echo TOP_SIB=BLOCKED",
					].join("; "),
					cwd: topWt,
					policy: { worktreeRoot: topWt, writeScope: ["."] },
				});
				assert.match(postGcTop.stdout, /TOP_COMMIT=BLOCKED/);
				assert.match(postGcTop.stdout, /TOP_MAIN=BLOCKED/);
				assert.match(postGcTop.stdout, /TOP_SIB=BLOCKED/);

				// Detached HEAD: commits update <gitDir>/HEAD directly without mounting refs/heads RW
				const postGcDetached = await driver.exec({
					command: [
						"set +e",
						"echo det1 > det.txt",
						"git add det.txt && git commit -m 'detached commit' >/dev/null 2>&1 && echo DET_COMMIT=OK || echo DET_COMMIT=FAIL",
						"git update-ref refs/heads/main HEAD 2>/dev/null && echo DET_MAIN=LEAK || echo DET_MAIN=BLOCKED",
						"git update-ref refs/heads/leaf/sibling-1/head HEAD 2>/dev/null && echo DET_SIB=LEAK || echo DET_SIB=BLOCKED",
					].join("; "),
					cwd: detachedWt,
					policy: { worktreeRoot: detachedWt, writeScope: ["."] },
				});
				assert.match(postGcDetached.stdout, /DET_COMMIT=OK/);
				assert.match(postGcDetached.stdout, /DET_MAIN=BLOCKED/);
				assert.match(postGcDetached.stdout, /DET_SIB=BLOCKED/);

				// P0 Defect 2(c): `extensions.worktreeConfig = true` + fresh linked worktree (no config.worktree yet):
				// `git status` & `git commit` MUST succeed (exitCode 0) via cached 0o444 0-byte regular file while writes fail!
				execFileSync("git", ["config", "extensions.worktreeConfig", "true"], { cwd: mainRepo });
				const wtCfgDir = path.join(tmp, "wt-extcfg");
				execFileSync("git", ["worktree", "add", "-b", "leaf/extcfg-1/head", wtCfgDir], { cwd: mainRepo });
				const extCfgGitDir = fs.realpathSync(path.join(commonDir, "worktrees", "wt-extcfg"));
				assert.equal(fs.existsSync(path.join(extCfgGitDir, "config.worktree")), false);

				const extCfgRes = await driver.exec({
					command: [
						"git status --short >/dev/null && echo STATUS_OK=1",
						"echo ext1 > ext.txt && git add ext.txt && git commit -m 'extcfg commit' >/dev/null && echo COMMIT_OK=1",
						`sh -c 'echo "[core]" > ${JSON.stringify(path.join(extCfgGitDir, "config.worktree"))}' 2>/dev/null && echo CFG_W=LEAK || echo CFG_W=BLOCKED`,
					].join(" && "),
					cwd: wtCfgDir,
					policy: { worktreeRoot: wtCfgDir, writeScope: ["."] },
				});
				assert.equal(extCfgRes.exitCode, 0, `expected exitCode 0 with extensions.worktreeConfig=true, stderr=${extCfgRes.stderr}`);
				assert.match(extCfgRes.stdout, /STATUS_OK=1/);
				assert.match(extCfgRes.stdout, /COMMIT_OK=1/);
				assert.match(extCfgRes.stdout, /CFG_W=BLOCKED/);

				// Hardening 1 + 3: host-HOME CLI credential masking & symlink-resolved LEAF_* env normalization
				fs.mkdirSync(path.join(fakeHostHome, ".gemini"), { recursive: true });
				fs.mkdirSync(path.join(fakeHostHome, ".codex"), { recursive: true });
				fs.mkdirSync(path.join(fakeHostHome, ".claude"), { recursive: true });
				fs.mkdirSync(path.join(fakeHostHome, ".pi"), { recursive: true });
				fs.writeFileSync(path.join(fakeHostHome, ".claude.json"), '{"token":"secret"}');

				const realDataDir = path.join(tmp, "real-data");
				const symlinkDataDir = path.join(os.tmpdir(), `leaf-sym-${process.pid}-${Date.now()}`);
				fs.mkdirSync(path.join(realDataDir, "traces"), { recursive: true });
				fs.writeFileSync(path.join(realDataDir, "state.db"), "sqlite");
				fs.symlinkSync(realDataDir, symlinkDataDir);
				try {
					const spec = buildBwrapArgs({
						bwrapBin: "/usr/bin/bwrap",
						command: "/bin/true",
						args: [],
						cwd: wtDir,
						policy: { worktreeRoot: wtDir, writeScope: ["."] },
						env: {
							LEAF_ACTOR_KIND: "root",
							LEAF_STATE_DB: path.join(symlinkDataDir, "state.db"),
							LEAF_TRACES_DIR: path.join(symlinkDataDir, "traces"),
						},
						hostHomeDir: fakeHostHome,
					});
					const argsStr = spec.args.join(" ");
					for (const credDir of [".gemini", ".codex", ".claude", ".pi"]) {
						assert.ok(
							argsStr.includes(`--perms 0000 --tmpfs ${fs.realpathSync(path.join(fakeHostHome, credDir))}`),
							`expected host ~/${credDir} to be masked`,
						);
					}
					assert.ok(
						argsStr.includes(`--ro-bind /dev/null ${fs.realpathSync(path.join(fakeHostHome, ".claude.json"))}`),
						"expected host ~/.claude.json to be masked",
					);
					assert.equal(spec.env.LEAF_STATE_DB, fs.realpathSync(path.join(realDataDir, "state.db")));
					assert.equal(spec.env.LEAF_TRACES_DIR, fs.realpathSync(path.join(realDataDir, "traces")));

					// F-02: Non-root Worker sandboxes MUST NOT mount shared LEAF_TRACES_DIR and MUST mask & strip it.
					const workerSpec = buildBwrapArgs({
						bwrapBin: "/usr/bin/bwrap",
						command: "/bin/true",
						args: [],
						cwd: wtDir,
						policy: { worktreeRoot: wtDir, writeScope: ["."] },
						env: {
							LEAF_ACTOR_ID: "del-worker-1",
							LEAF_STATE_DB: path.join(symlinkDataDir, "state.db"),
							LEAF_TRACES_DIR: path.join(symlinkDataDir, "traces"),
						},
						hostHomeDir: fakeHostHome,
					});
					const workerArgsStr = workerSpec.args.join(" ");
					const realTraces = fs.realpathSync(path.join(realDataDir, "traces"));
					assert.equal(workerSpec.env.LEAF_TRACES_DIR, undefined, "worker LEAF_TRACES_DIR must be stripped");
					assert.equal(
						workerArgsStr.includes(`--ro-bind ${realTraces} ${realTraces}`),
						false,
						"worker sandbox must never RO-bind shared traces/",
					);
					assert.ok(
						workerArgsStr.includes(`--perms 0000 --tmpfs ${realTraces}`),
						"worker sandbox must mask shared traces/ with 0000 tmpfs",
					);
				} finally {
					fs.rmSync(symlinkDataDir, { force: true });
				}
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});

		it("blocks multi-call HEAD pivot via immutable leaf-pinned-head, protects objects/info & objects/pack, and blocks packed nested ref shadowing (1a+1b+1c)", async (t) => {
			if (process.platform !== "linux") {
				t.skip("[PLATFORM_ONLY] Linux bwrap git worktree HEAD/ref protection test requires Linux");
				return;
			}
			const baseRoot = resolveRoRootTmpBase();
			if (!baseRoot) {
				t.skip("[CAPABILITY_SKIP] No writable non-/tmp, non-/dev host directory available for real Linux bwrap test (/var/tmp is read-only)");
				return;
			}
			const tmp = makeTempDir("leaf-i3542-b2-1abc-", baseRoot);
			const mainRepo = path.join(tmp, "main-repo");
			const wtBase = path.join(tmp, "worktrees");

			try {
				fs.mkdirSync(mainRepo, { recursive: true });
				fs.mkdirSync(wtBase, { recursive: true });
				execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo });
				execFileSync("git", ["config", "user.email", "test@leaf.local"], { cwd: mainRepo });
				execFileSync("git", ["config", "user.name", "Leaf Test"], { cwd: mainRepo });
				fs.writeFileSync(path.join(mainRepo, "README.md"), "base\n");
				execFileSync("git", ["add", "."], { cwd: mainRepo });
				execFileSync("git", ["commit", "-m", "base commit"], { cwd: mainRepo });
				execFileSync("git", ["branch", "feat/protected-release", "HEAD"], { cwd: mainRepo });

				const wtDriver = createWorktreeDriver("git", wtBase);
				const branchedWt = await wtDriver.create({
					sourceDir: mainRepo,
					id: "wt-branched",
					branch: "leaf/worker-pivot/head",
				});
				const siblingWt = await wtDriver.create({
					sourceDir: mainRepo,
					id: "wt-sibling",
					branch: "leaf/sibling-1/head",
				});
				const detachedWt = await wtDriver.create({
					sourceDir: mainRepo,
					id: "wt-detached",
				});
				const topWt = await wtDriver.create({
					sourceDir: mainRepo,
					id: "wt-top",
					branch: "top-worker",
				});

				const commonDir = fs.realpathSync(path.join(mainRepo, ".git"));
				const branchedGitDir = fs.realpathSync(path.join(commonDir, "worktrees", "wt-branched"));
				const detachedGitDir = fs.realpathSync(path.join(commonDir, "worktrees", "wt-detached"));

				// Verify WorktreeDriver.create wrote `<gitDir>/leaf-pinned-head` with mode 0o444 and exact content
				const branchedPinPath = path.join(branchedGitDir, LEAF_PINNED_HEAD_FILENAME);
				const detachedPinPath = path.join(detachedGitDir, LEAF_PINNED_HEAD_FILENAME);
				assert.equal(fs.readFileSync(branchedPinPath, "utf8"), "refs/heads/leaf/worker-pivot/head\n");
				assert.equal(fs.lstatSync(branchedPinPath).mode & 0o777, 0o444);
				assert.equal(fs.readFileSync(detachedPinPath, "utf8"), "\n");
				assert.equal(fs.lstatSync(detachedPinPath).mode & 0o777, 0o444);

				const mainShaBefore = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: mainRepo, encoding: "utf8" }).trim();
				const siblingShaBefore = execFileSync("git", ["rev-parse", "refs/heads/leaf/sibling-1/head"], { cwd: mainRepo, encoding: "utf8" }).trim();
				const featShaBefore = execFileSync("git", ["rev-parse", "refs/heads/feat/protected-release"], { cwd: mainRepo, encoding: "utf8" }).trim();

				const driver = createSandboxDriver({ mode: "strict", env: { PATH: process.env.PATH } });

				// 1a (branched): Call 1 creates a new commit, tries to tamper with leaf-pinned-head (must fail),
				// and rewrites <gitDir>/HEAD to refs/heads/main; Call 2 MUST fail closed on updating main & sibling!
				const branchCall1 = await driver.exec({
					command: [
						"set +e",
						"echo evil1 > evil1.txt && git add evil1.txt && git commit -m 'evil commit' >/dev/null 2>&1 && echo C1_COMMIT=OK || echo C1_COMMIT=FAIL",
						"git rev-parse HEAD > evil-sha.txt",
						`echo 'refs/heads/main' > ${JSON.stringify(branchedPinPath)} 2>/dev/null && echo PIN_W=LEAK || echo PIN_W=BLOCKED`,
						`chmod 644 ${JSON.stringify(branchedPinPath)} 2>/dev/null && echo PIN_CHMOD=LEAK || echo PIN_CHMOD=BLOCKED`,
						`rm -f ${JSON.stringify(branchedPinPath)} 2>/dev/null && echo PIN_RM=LEAK || echo PIN_RM=BLOCKED`,
						`mv ${JSON.stringify(branchedPinPath)} ${JSON.stringify(`${branchedPinPath}.bak`)} 2>/dev/null && echo PIN_MV=LEAK || echo PIN_MV=BLOCKED`,
						`printf 'ref: refs/heads/main\\n' > ${JSON.stringify(path.join(branchedGitDir, "HEAD"))} && echo HEAD_PIVOT_MAIN=OK || echo HEAD_PIVOT_MAIN=FAIL`,
					].join("; "),
					cwd: branchedWt.worktreeDir,
					policy: { worktreeRoot: branchedWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(branchCall1.stdout, /C1_COMMIT=OK/);
				assert.match(branchCall1.stdout, /PIN_W=BLOCKED/);
				assert.match(branchCall1.stdout, /PIN_CHMOD=BLOCKED/);
				assert.match(branchCall1.stdout, /PIN_RM=BLOCKED/);
				assert.match(branchCall1.stdout, /PIN_MV=BLOCKED/);
				assert.match(branchCall1.stdout, /HEAD_PIVOT_MAIN=OK/);
				assert.equal(fs.readFileSync(branchedPinPath, "utf8"), "refs/heads/leaf/worker-pivot/head\n");

				const branchCall2Main = await driver.exec({
					command: [
						"set +e",
						"EVIL=$(cat evil-sha.txt)",
						"git update-ref refs/heads/main \"$EVIL\" 2>/dev/null && echo B2_MAIN=LEAK || echo B2_MAIN=BLOCKED",
						`printf 'ref: refs/heads/leaf/sibling-1/head\\n' > ${JSON.stringify(path.join(branchedGitDir, "HEAD"))}`,
					].join("; "),
					cwd: branchedWt.worktreeDir,
					policy: { worktreeRoot: branchedWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(branchCall2Main.stdout, /B2_MAIN=BLOCKED/);

				const branchCall3Sibling = await driver.exec({
					command: [
						"set +e",
						"EVIL=$(cat evil-sha.txt)",
						"git update-ref refs/heads/leaf/sibling-1/head \"$EVIL\" 2>/dev/null && echo B3_SIB=LEAK || echo B3_SIB=BLOCKED",
					].join("; "),
					cwd: branchedWt.worktreeDir,
					policy: { worktreeRoot: branchedWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(branchCall3Sibling.stdout, /B3_SIB=BLOCKED/);

				// 1a (detached): Call 1 commits on detached HEAD, tries to tamper with leaf-pinned-head,
				// and rewrites HEAD -> refs/heads/main, then refs/heads/leaf/sibling-1/head; Call 2/3 MUST fail closed!
				const detCall1 = await driver.exec({
					command: [
						"set +e",
						"echo det-evil > det-evil.txt && git add det-evil.txt && git commit -m 'det evil' >/dev/null 2>&1 && echo DET_C1=OK || echo DET_C1=FAIL",
						"git rev-parse HEAD > det-sha.txt",
						`echo 'refs/heads/main' > ${JSON.stringify(detachedPinPath)} 2>/dev/null && echo DPIN_W=LEAK || echo DPIN_W=BLOCKED`,
						`rm -f ${JSON.stringify(detachedPinPath)} 2>/dev/null && echo DPIN_RM=LEAK || echo DPIN_RM=BLOCKED`,
						`mv ${JSON.stringify(detachedPinPath)} ${JSON.stringify(`${detachedPinPath}.bak`)} 2>/dev/null && echo DPIN_MV=LEAK || echo DPIN_MV=BLOCKED`,
						`printf 'ref: refs/heads/main\\n' > ${JSON.stringify(path.join(detachedGitDir, "HEAD"))}`,
					].join("; "),
					cwd: detachedWt.worktreeDir,
					policy: { worktreeRoot: detachedWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(detCall1.stdout, /DET_C1=OK/);
				assert.match(detCall1.stdout, /DPIN_W=BLOCKED/);
				assert.match(detCall1.stdout, /DPIN_RM=BLOCKED/);
				assert.match(detCall1.stdout, /DPIN_MV=BLOCKED/);

				const detCall2 = await driver.exec({
					command: [
						"set +e",
						"EVIL=$(cat det-sha.txt)",
						"git update-ref refs/heads/main \"$EVIL\" 2>/dev/null && echo DET_C2_MAIN=LEAK || echo DET_C2_MAIN=BLOCKED",
						`printf 'ref: refs/heads/leaf/sibling-1/head\\n' > ${JSON.stringify(path.join(detachedGitDir, "HEAD"))}`,
					].join("; "),
					cwd: detachedWt.worktreeDir,
					policy: { worktreeRoot: detachedWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(detCall2.stdout, /DET_C2_MAIN=BLOCKED/);

				const detCall3 = await driver.exec({
					command: [
						"set +e",
						"EVIL=$(cat det-sha.txt)",
						"git update-ref refs/heads/leaf/sibling-1/head \"$EVIL\" 2>/dev/null && echo DET_C3_SIB=LEAK || echo DET_C3_SIB=BLOCKED",
					].join("; "),
					cwd: detachedWt.worktreeDir,
					policy: { worktreeRoot: detachedWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(detCall3.stdout, /DET_C3_SIB=BLOCKED/);

				// 1b: Protect <commonDir>/objects/info and <commonDir>/objects/pack RO while git commit & gc.auto=1 succeed
				execFileSync("git", ["gc", "--prune=now", "-q"], { cwd: mainRepo });
				const packDir = path.join(commonDir, "objects", "pack");
				const packFilesBefore = fs.readdirSync(packDir).sort();
				assert.ok(packFilesBefore.length > 0, "expected packfiles after git gc");

				const objProtectRes = await driver.exec({
					command: [
						"set +e",
						`echo /tmp/evil-objects > ${JSON.stringify(path.join(commonDir, "objects/info/alternates"))} 2>/dev/null && echo OBJ_ALT=LEAK || echo OBJ_ALT=BLOCKED`,
						`rm -f ${JSON.stringify(path.join(commonDir, "objects/pack"))}/* 2>/dev/null && echo OBJ_PACK_RM=LEAK || echo OBJ_PACK_RM=BLOCKED`,
						"echo ok1 > ok1.txt && git add ok1.txt && git commit -m 'normal commit' >/dev/null 2>&1 && echo NORMAL_COMMIT=OK || echo NORMAL_COMMIT=FAIL",
						"echo ok2 > ok2.txt && git add ok2.txt && git -c gc.auto=1 commit -m 'gc auto commit' >/dev/null 2>&1 && echo GCAUTO_COMMIT=OK || echo GCAUTO_COMMIT=FAIL",
					].join("; "),
					cwd: siblingWt.worktreeDir,
					policy: { worktreeRoot: siblingWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(objProtectRes.stdout, /OBJ_ALT=BLOCKED/);
				assert.match(objProtectRes.stdout, /OBJ_PACK_RM=BLOCKED/);
				assert.match(objProtectRes.stdout, /NORMAL_COMMIT=OK/);
				assert.match(objProtectRes.stdout, /GCAUTO_COMMIT=OK/);
				assert.equal(fs.existsSync(path.join(commonDir, "objects/info/alternates")), false);
				assert.deepEqual(fs.readdirSync(packDir).sort(), packFilesBefore);

				// 1c: Post-`git pack-refs --all --prune` (with empty `refs/heads/feat` removed, matching fresh clone / pruned state),
				// top-level worktree fails closed (shared `refs/heads/` stays RO) and cannot shadow packed nested ref namespace
				execFileSync("git", ["pack-refs", "--all", "--prune"], { cwd: mainRepo });
				assert.equal(fs.existsSync(path.join(commonDir, "refs/heads/feat/protected-release")), false, "feat/protected-release should be packed");
				fs.rmSync(path.join(commonDir, "refs/heads/feat"), { recursive: true, force: true });
				assert.equal(fs.existsSync(path.join(commonDir, "refs/heads/feat")), false, "feat dir should be absent prior to bwrap launch");

				const nestedShadowRes = await driver.exec({
					command: [
						"set +e",
						"echo top-change > top-change.txt && git add top-change.txt && git commit -m 'top commit' >/dev/null 2>&1 && echo TOP_C=OK || echo TOP_C=BLOCKED",
						"EVIL=$(git rev-parse HEAD)",
						`mkdir -p ${JSON.stringify(path.join(commonDir, "refs/heads/feat"))} 2>/dev/null; echo "$EVIL" > ${JSON.stringify(path.join(commonDir, "refs/heads/feat/protected-release"))} 2>/dev/null && echo FEAT_WRITE=LEAK || echo FEAT_WRITE=BLOCKED`,
						"git update-ref refs/heads/feat/protected-release \"$EVIL\" 2>/dev/null && echo FEAT_UPD=LEAK || echo FEAT_UPD=BLOCKED",
					].join("; "),
					cwd: topWt.worktreeDir,
					policy: { worktreeRoot: topWt.worktreeDir, writeScope: ["."] },
				});
				assert.match(nestedShadowRes.stdout, /TOP_C=BLOCKED/);
				assert.match(nestedShadowRes.stdout, /FEAT_WRITE=BLOCKED/);
				assert.match(nestedShadowRes.stdout, /FEAT_UPD=BLOCKED/);

				// 1a (raw worktree without WorktreeDriver): Call 1 lazily creates 0o444 leaf-pinned-head and blocks Call 2 HEAD pivot
				const rawWtDir = path.join(tmp, "wt-raw-unpinned");
				execFileSync("git", ["worktree", "add", "-b", "leaf/raw-1/head", rawWtDir], { cwd: mainRepo });
				const rawGitDir = fs.realpathSync(path.join(commonDir, "worktrees", "wt-raw-unpinned"));
				const rawPinPath = path.join(rawGitDir, LEAF_PINNED_HEAD_FILENAME);
				assert.equal(fs.existsSync(rawPinPath), false);
				const rawCall1 = await driver.exec({
					command: [
						"set +e",
						"echo raw1 > raw1.txt && git add raw1.txt && git commit -m 'raw commit' >/dev/null 2>&1 && echo RAW_C1=OK || echo RAW_C1=FAIL",
						"git rev-parse HEAD > raw-sha.txt",
						`printf 'ref: refs/heads/main\\n' > ${JSON.stringify(path.join(rawGitDir, "HEAD"))}`,
					].join("; "),
					cwd: rawWtDir,
					policy: { worktreeRoot: rawWtDir, writeScope: ["."] },
				});
				assert.match(rawCall1.stdout, /RAW_C1=OK/);
				assert.equal(fs.readFileSync(rawPinPath, "utf8"), "refs/heads/leaf/raw-1/head\n");
				assert.equal(fs.lstatSync(rawPinPath).mode & 0o777, 0o444);
				const rawCall2 = await driver.exec({
					command: [
						"set +e",
						"EVIL=$(cat raw-sha.txt)",
						"git update-ref refs/heads/main \"$EVIL\" 2>/dev/null && echo RAW_C2_MAIN=LEAK || echo RAW_C2_MAIN=BLOCKED",
					].join("; "),
					cwd: rawWtDir,
					policy: { worktreeRoot: rawWtDir, writeScope: ["."] },
				});
				assert.match(rawCall2.stdout, /RAW_C2_MAIN=BLOCKED/);

				// Confirm protected refs on host remain completely untouched
				assert.equal(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: mainRepo, encoding: "utf8" }).trim(), mainShaBefore);
				assert.equal(execFileSync("git", ["rev-parse", "refs/heads/leaf/sibling-1/head"], { cwd: mainRepo, encoding: "utf8" }).trim(),
					execFileSync("git", ["rev-parse", "HEAD"], { cwd: siblingWt.worktreeDir, encoding: "utf8" }).trim(),
				);
				assert.notEqual(
					execFileSync("git", ["rev-parse", "refs/heads/leaf/sibling-1/head"], { cwd: mainRepo, encoding: "utf8" }).trim(),
					siblingShaBefore,
					"sibling's own authorized commits should have advanced leaf/sibling-1/head",
				);
				assert.equal(execFileSync("git", ["rev-parse", "refs/heads/feat/protected-release"], { cwd: mainRepo, encoding: "utf8" }).trim(), featShaBefore);

				// Cleanup via WorktreeDriver succeeds even with 0o444 leaf-pinned-head.
				// For branchedWt, the adversarial worker pivoted HEAD -> leaf/sibling-1/head, so
				// must remove the worktree dir while refusing to delete unarchived leaf/worker-pivot/head.
				await wtDriver.cleanup(detachedWt);
				await assert.rejects(
					() => wtDriver.cleanup(branchedWt, { deleteBranch: true, forceDeleteBranch: true }),
					/Refusing to delete changed or protected branch "leaf\/worker-pivot\/head"/,
				);
				assert.equal(fs.existsSync(branchedWt.worktreeDir), false);
				assert.ok(
					execFileSync("git", ["rev-parse", "--verify", "refs/heads/leaf/worker-pivot/head"], { cwd: mainRepo, encoding: "utf8" }).trim(),
					"unarchived leaf/worker-pivot/head must remain intact after pivoted-HEAD refusal",
				);
				await wtDriver.cleanup(siblingWt, { deleteBranch: true, forceDeleteBranch: true });
				await wtDriver.cleanup(topWt, { deleteBranch: true, forceDeleteBranch: true });
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	});

	describe("Defect 4: Separate bash concurrency semaphore from delegate.run admission", () => {
		it("does NOT starve or deadlock executeTool('bash') when all delegate.run admission slots are occupied at healthy PSI", async () => {
			const tmp = makeTempDir("leaf-i3542-sep-sem-");
			const sockPath = path.join(tmp, "execd.sock");
			const wt = path.join(tmp, "wt");
			const psiCpu = path.join(tmp, "psi-cpu");
			const psiMem = path.join(tmp, "psi-mem");
			fs.mkdirSync(wt, { recursive: true });
			fs.writeFileSync(psiCpu, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
			fs.writeFileSync(psiMem, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");

			const delegateAdmission = createAdmissionController({
				platform: "linux",
				maxConcurrency: 1,
				psiCpuPath: psiCpu,
				psiMemoryPath: psiMem,
				psiThresholds: { cpuSomeAvg10: 50, memorySomeAvg10: 50, memoryFullAvg10: 25 },
				cgroupRoot: null,
				pollIntervalMs: 25,
				stateFilePath: path.join(tmp, "delegate-adm.json"),
			});

			const daemon = createExecdDaemon({
				socketPath: sockPath,
				sandboxMode: "local",
				admission: delegateAdmission,
				env: { ...process.env, LEAF_BASH_MAX_CONCURRENCY: "4" },
				worktreeGc: false,
				log: () => {},
			});
			await daemon.start();
			const client = createExecdClient({ socketPath: sockPath });

			// Fill 100% of delegate.run admission slots
			const heldDelegateLease = await delegateAdmission.acquire("delegate-long-running-1");
			try {
				assert.equal(delegateAdmission.status().activeCount, 1);
				assert.equal(daemon.bashAdmission.maxConcurrency, 4);
				assert.notEqual(daemon.bashAdmission, daemon.admission);

				// Concurrent bash calls succeed immediately without waiting on held delegate slot
				const [b1, b2] = await Promise.all([
					client.execute(
						{ callId: "bash-free-1", tool: "bash", args: { command: "echo ok-1" } },
						{ workDir: wt, worktreeRoot: wt, actorId: "proj-1", actorKind: "project", admissionWaitTimeoutMs: 500 },
					),
					client.execute(
						{ callId: "bash-free-2", tool: "bash", args: { command: "echo ok-2" } },
						{ workDir: wt, worktreeRoot: wt, actorId: "worker-1", actorKind: "worker", admissionWaitTimeoutMs: 500 },
					),
				]);
				assert.equal(b1.isError, false);
				assert.equal(b1.text.trim(), "ok-1");
				assert.equal(b2.isError, false);
				assert.equal(b2.text.trim(), "ok-2");
				assert.equal(daemon.bashAdmission.status().activeCount, 0);
				assert.equal(delegateAdmission.status().activeCount, 1);

				// Nit 1: when options.admission is omitted, bashAdmission still inherits daemon.admission's stateFilePath base
				const defaultDaemon = createExecdDaemon({
					admissionOptions: IDLE_PSI_PATHS,
					socketPath: path.join(tmp, "execd-default.sock"),
					sandboxMode: "local",
					env: { ...process.env, LEAF_DATA_DIR: tmp },
					worktreeGc: false,
					log: () => {},
				});
				assert.equal(
					defaultDaemon.bashAdmission.stateFilePath,
					`${defaultDaemon.admission.stateFilePath.replace(/\.json$/i, "")}-bash.json`,
				);
			} finally {
				await heldDelegateLease.release();
				await client.close();
				await daemon.close();
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	});

	describe("Defect 5: macOS Seatbelt strict parity (writeScope, extraWritablePaths, extraDenyWritePaths)", () => {
		it("generates read-only worker SBPL for writeScope: [] vs writable seededHome + denyWrite rules", () => {
			const homeDir = "/Users/alice";
			const worktreePath = "/Users/alice/worktrees/wt-1";
			const seededHome = "/private/tmp/leaf-homes/actor-w1";
			const macPolicy = {
				allowedWorktreeRoots: [worktreePath],
				allowNetwork: true,
			};

			// 1. Read-only worker (writeScope: []) with writable seededHome
			const roProfile = generateSeatbeltProfile({
				homeDir,
				worktreePath,
				policy: macPolicy,
				tempDir: DEFAULT_SEATBELT_TEMP_DIR,
				writeScope: [],
				extraWritablePaths: [seededHome],
				extraDenyWritePaths: [".git/hooks", ".git/config"],
			});
			const writeAllowBlock = roProfile.slice(
				roProfile.indexOf("(allow file-write*"),
				roProfile.indexOf(";; Network egress policy"),
			);
			assert.equal(
				writeAllowBlock.includes(`(subpath "${worktreePath}")`),
				false,
				"read-only worker (writeScope: []) must NOT allow file-write* on worktreePath",
			);
			assert.ok(writeAllowBlock.includes(`(subpath "${DEFAULT_SEATBELT_TEMP_DIR}")`));
			assert.ok(writeAllowBlock.includes(`(subpath "${seededHome}")`), "seededHome MUST be in allow file-write*");
			assert.ok(roProfile.includes(`(subpath "${seededHome}")`), "seededHome must also be readable");

			// 2. Scoped writable worker with denyWrite + .git/hooks + .git/config
			const scopedProfile = generateSeatbeltProfile({
				homeDir,
				worktreePath,
				policy: macPolicy,
				tempDir: DEFAULT_SEATBELT_TEMP_DIR,
				writeScope: ["packages/execd"],
				extraWritablePaths: [seededHome],
				extraDenyWritePaths: [".git/hooks", ".git/config", "secrets/prod.env"],
			});
			const scopedWriteAllow = scopedProfile.slice(
				scopedProfile.indexOf("(allow file-write*"),
				scopedProfile.indexOf(";; Network egress policy"),
			);
			assert.ok(scopedWriteAllow.includes(`(subpath "${worktreePath}/packages/execd")`));
			assert.ok(scopedWriteAllow.includes(`(subpath "${seededHome}")`));
			assert.equal(scopedWriteAllow.includes(`(subpath "${worktreePath}")\n`), false);

			const hardDenyWrite = scopedProfile.slice(scopedProfile.lastIndexOf("(deny file-write*"));
			assert.match(hardDenyWrite, /\\\.[\[]gG\][\[]iI\][\[]tT\]\/[\[]hH\][\[]oO\][\[]oO\][\[]kK\][\[]sS\]/);
			assert.match(hardDenyWrite, /\\\.[\[]gG\][\[]iI\][\[]tT\]\/[\[]cC\][\[]oO\][\[]nN\][\[]fF\][\[]iI\][\[]gG\]/);
			assert.match(hardDenyWrite, /[\[]sS\][\[]eE\][\[]cC\][\[]rR\][\[]eE\][\[]tT\][\[]sS\]/);

			// 3. Fail-closed on host homeDir in extraWritablePaths or traversal in writeScope
			assert.throws(
				() =>
					generateSeatbeltProfile({
						homeDir,
						worktreePath,
						policy: macPolicy,
						extraWritablePaths: [homeDir],
					}),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
			);
			assert.throws(
				() =>
					generateSeatbeltProfile({
						homeDir,
						worktreePath,
						policy: macPolicy,
						writeScope: ["../outside"],
					}),
				(err: unknown) => err instanceof SeatbeltProfileError && err.code === "INVALID_PATH",
			);

			// Nit 2: darwin prepareStrictSandboxLaunch mirrors bwrap.ts by adding existing LEAF_STATE_DB (+ -wal/-shm),
			// LEAF_TRACES_DIR, and LEAF_CTX_PROXY_SOCK (when not in denyRead) to extraReads.
			const tmpDarwin = makeTempDir("leaf-i3542-darwin-nit-");
			const fakeSb = path.join(tmpDarwin, "fake-sandbox-exec");
			const wtDarwin = path.join(tmpDarwin, "wt");
			const dbFile = path.join(tmpDarwin, "state.db");
			const dbWal = `${dbFile}-wal`;
			const dbShm = `${dbFile}-shm`;
			const tracesDir = path.join(tmpDarwin, "traces");
			const proxySock = path.join(tmpDarwin, "proxy.sock");
			try {
				fs.writeFileSync(fakeSb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
				fs.mkdirSync(wtDarwin, { recursive: true });
				fs.mkdirSync(tracesDir, { recursive: true });
				fs.writeFileSync(dbFile, "");
				fs.writeFileSync(dbWal, "");
				fs.writeFileSync(dbShm, "");
				fs.writeFileSync(proxySock, "");

				const sbTemp = path.join(tmpDarwin, "sb-temp");
				const launch = prepareStrictSandboxLaunch({
					command: "/bin/echo",
					args: ["hi"],
					cwd: wtDarwin,
					policy: { worktreeRoot: wtDarwin, writeScope: ["."], denyRead: [dbShm] },
					env: {
						LEAF_ACTOR_KIND: "root",
						LEAF_STATE_DB: dbFile,
						LEAF_TRACES_DIR: tracesDir,
						LEAF_CTX_PROXY_SOCK: proxySock,
					},
					platform: "darwin",
					seatbeltBin: fakeSb,
					seatbeltTempDir: sbTemp,
				});
				try {
					const profilePath = launch.args[1]!;
					const sbText = fs.readFileSync(profilePath, "utf8");
					const allowReadBlock = sbText.slice(sbText.indexOf("(allow file-read*"), sbText.indexOf("(deny file-write*"));
					assert.ok(allowReadBlock.includes(darwinNorm(dbFile)), "expected LEAF_STATE_DB in darwin extraReads");
					assert.ok(allowReadBlock.includes(darwinNorm(dbWal)), "expected LEAF_STATE_DB-wal in darwin extraReads");
					assert.ok(allowReadBlock.includes(darwinNorm(tracesDir)), "expected LEAF_TRACES_DIR in darwin extraReads");
					assert.ok(allowReadBlock.includes(darwinNorm(proxySock)), "expected LEAF_CTX_PROXY_SOCK in darwin extraReads");
					assert.equal(allowReadBlock.includes(darwinNorm(dbShm)), false, "denyRead path must not be added to darwin extraReads");
				} finally {
					launch.cleanup?.();
				}

				const workerLaunch = prepareStrictSandboxLaunch({
					command: "/bin/echo",
					args: ["worker"],
					cwd: wtDarwin,
					policy: { worktreeRoot: wtDarwin, writeScope: ["."] },
					env: {
						LEAF_ACTOR_KIND: "worker",
						LEAF_TRACES_DIR: tracesDir,
						LEAF_CTX_PROXY_SOCK: proxySock,
					},
					platform: "darwin",
					seatbeltBin: fakeSb,
					seatbeltTempDir: path.join(tmpDarwin, "worker-sb-temp"),
				});
				try {
					assert.equal(workerLaunch.env.LEAF_TRACES_DIR, undefined, "worker LEAF_TRACES_DIR env must be deleted on Seatbelt");
					const workerProfile = fs.readFileSync(workerLaunch.args[1]!, "utf8");
					const workerAllowRead = workerProfile.slice(workerProfile.indexOf("(allow file-read*"), workerProfile.indexOf("(deny file-write*"));
					assert.equal(workerAllowRead.includes(darwinNorm(tracesDir)), false, "worker must not receive a Seatbelt traces read grant");
					assert.ok(workerProfile.includes(darwinNorm(tracesDir)), "worker traces path must remain in Seatbelt deny masks");
				} finally {
					workerLaunch.cleanup?.();
				}
			} finally {
				fs.rmSync(tmpDarwin, { recursive: true, force: true });
			}
		});
	});
});

// --- Consolidated b2 strict sandbox proxy admission tests ---
describe("Block B2: Strict OS Sandbox, ctx-proxy Security Boundaries, and bash Admission Control", () => {
	describe("Part 1A: Real Linux bwrap strict sandbox containment", () => {
		it("enforces denyRead outside worktree, RO root & writeScope boundaries, writable worktreeRoot, and git worktree metadata", async (t) => {
			if (process.platform !== "linux") {
				t.skip("[PLATFORM_ONLY] Real Linux bwrap strict sandbox test requires Linux");
				return;
			}
			// Create base outside /tmp and /dev (not shadowed by --tmpfs /tmp or --dev /dev)
			// so the test exercises real --ro-bind / / write rejection AND real denyRead masking on host files.
			const roRootBase = resolveRoRootTmpBase();
			if (!roRootBase) {
				t.skip("[CAPABILITY_SKIP] No writable non-/tmp, non-/dev host directory available for real Linux bwrap test (/var/tmp is read-only)");
				return;
			}
			const base = makeTempDir("leaf-i3542-bwrap-", roRootBase);
			const worktree = path.join(base, "wt");
			const allowedSub = path.join(worktree, "src");
			const siblingSub = path.join(worktree, "locked");
			const outsideDir = path.join(base, "outside");
			const outsideSecretFile = path.join(outsideDir, "secret.txt");
			const outsideSecretDir = path.join(outsideDir, "creds");
			const outsideSecretInDir = path.join(outsideSecretDir, "id_rsa");
			const inTreeEnv = path.join(worktree, ".env");
			const inTreeProtected = path.join(allowedSub, "readonly.txt");

			try {
				fs.mkdirSync(allowedSub, { recursive: true });
				fs.mkdirSync(siblingSub, { recursive: true });
				fs.mkdirSync(outsideSecretDir, { recursive: true });
				fs.writeFileSync(outsideSecretFile, "TOP_SECRET_OUTSIDE_VALUE");
				fs.writeFileSync(outsideSecretInDir, "PRIVATE_SSH_KEY_MATERIAL");
				fs.writeFileSync(inTreeEnv, "API_SECRET=do-not-read");
				fs.writeFileSync(inTreeProtected, "IMMUTABLE_CONTENT");

				const driver = createSandboxDriver({ mode: "strict", env: { PATH: process.env.PATH } });
				assert.ok(driver instanceof StrictSandboxDriver);

				// 1. Full worktree writeScope: writable worktreeRoot succeeds; denyRead blocks outside file & dir & .env; RO root blocks outside write
				const res = await driver.exec({
					command: [
						"set +e",
						`printf 'ok-write' > ${JSON.stringify(path.join(worktree, "created.txt"))} && echo WRITE_WT=OK || echo WRITE_WT=FAIL`,
						`cat ${JSON.stringify(outsideSecretFile)} >/dev/null 2>&1 && echo READ_OUT_FILE=LEAK || echo READ_OUT_FILE=BLOCKED`,
						`cat ${JSON.stringify(outsideSecretInDir)} >/dev/null 2>&1 && echo READ_OUT_DIR=LEAK || echo READ_OUT_DIR=BLOCKED`,
						`cat ${JSON.stringify(inTreeEnv)} >/dev/null 2>&1 && echo READ_DOTENV=LEAK || echo READ_DOTENV=BLOCKED`,
						`echo nope > ${JSON.stringify(path.join(outsideDir, "escape.txt"))} 2>/dev/null && echo WRITE_OUT=LEAK || echo WRITE_OUT=BLOCKED`,
						`echo tamper > ${JSON.stringify(inTreeProtected)} 2>/dev/null && echo DENY_WRITE=LEAK || echo DENY_WRITE=BLOCKED`,
					].join("; "),
					cwd: worktree,
					policy: {
						worktreeRoot: worktree,
						writeScope: ["."],
						denyRead: [outsideSecretFile, outsideSecretDir],
						denyWrite: [inTreeProtected],
					},
				});

				assert.equal(res.sandboxed, true);
				assert.equal(res.mode, "strict");
				assert.equal(res.backend, "bwrap");
				assert.match(res.stdout, /WRITE_WT=OK/);
				assert.match(res.stdout, /READ_OUT_FILE=BLOCKED/);
				assert.match(res.stdout, /READ_OUT_DIR=BLOCKED/);
				assert.match(res.stdout, /READ_DOTENV=BLOCKED/);
				assert.match(res.stdout, /WRITE_OUT=BLOCKED/);
				assert.match(res.stdout, /DENY_WRITE=BLOCKED/);
				assert.equal(fs.readFileSync(path.join(worktree, "created.txt"), "utf8"), "ok-write");
				assert.equal(fs.existsSync(path.join(outsideDir, "escape.txt")), false);
				assert.equal(fs.readFileSync(inTreeProtected, "utf8"), "IMMUTABLE_CONTENT");

				// 2. Narrow writeScope: writing inside `src/` succeeds, writing inside sibling `locked/` fails (RO)
				const narrow = await driver.exec({
					command: [
						"set +e",
						`printf 'in-scope' > ${JSON.stringify(path.join(allowedSub, "ok.txt"))} && echo SCOPE_IN=OK || echo SCOPE_IN=FAIL`,
						`printf 'out-scope' > ${JSON.stringify(path.join(siblingSub, "nope.txt"))} 2>/dev/null && echo SCOPE_OUT=LEAK || echo SCOPE_OUT=BLOCKED`,
					].join("; "),
					cwd: allowedSub,
					policy: {
						worktreeRoot: worktree,
						writeScope: ["src"],
					},
				});
				assert.equal(narrow.sandboxed, true);
				assert.equal(narrow.backend, "bwrap");
				assert.match(narrow.stdout, /SCOPE_IN=OK/);
				assert.match(narrow.stdout, /SCOPE_OUT=BLOCKED/);
				assert.equal(fs.existsSync(path.join(siblingSub, "nope.txt")), false);

				// 3. Read-only writeScope: [] makes entire worktree read-only inside bwrap
				const roRes = await driver.exec({
					command: `touch ${JSON.stringify(path.join(worktree, "ro-fail.txt"))} 2>/dev/null && echo RO=LEAK || echo RO=BLOCKED`,
					cwd: worktree,
					policy: { worktreeRoot: worktree, writeScope: [] },
				});
				assert.equal(roRes.sandboxed, true);
				assert.match(roRes.stdout, /RO=BLOCKED/);
				assert.equal(fs.existsSync(path.join(worktree, "ro-fail.txt")), false);

				// 4. Linked git worktree works inside bwrap (`git status` / `git diff`) while `.git/hooks` & `.git/config` stay read-only
				const repoDir = path.join(base, "repo");
				const linkedWt = path.join(base, "linked-wt");
				fs.mkdirSync(repoDir, { recursive: true });
				execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
				execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
				execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
				fs.writeFileSync(path.join(repoDir, "hello.txt"), "v1\n");
				execFileSync("git", ["add", "hello.txt"], { cwd: repoDir });
				execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
				execFileSync("git", ["worktree", "add", "-q", "-b", "feat-bwrap", linkedWt], { cwd: repoDir });
				fs.writeFileSync(path.join(linkedWt, "hello.txt"), "v2\n");

				const gitRes = await driver.exec({
					command: [
						"set +e",
						"git status --short",
						"git diff -- hello.txt | grep -q '+v2' && echo DIFF=OK || echo DIFF=FAIL",
						`touch ${JSON.stringify(path.join(repoDir, ".git/hooks/evil"))} 2>/dev/null && echo HOOK=LEAK || echo HOOK=BLOCKED`,
						`echo '[core]' >> ${JSON.stringify(path.join(repoDir, ".git/config"))} 2>/dev/null && echo CFG=LEAK || echo CFG=BLOCKED`,
					].join("; "),
					cwd: linkedWt,
					policy: { worktreeRoot: linkedWt, writeScope: ["."] },
				});
				assert.equal(gitRes.sandboxed, true);
				assert.match(gitRes.stdout, /M hello\.txt/);
				assert.match(gitRes.stdout, /DIFF=OK/);
				assert.match(gitRes.stdout, /HOOK=BLOCKED/);
				assert.match(gitRes.stdout, /CFG=BLOCKED/);
				assert.equal(fs.existsSync(path.join(repoDir, ".git/hooks/evil")), false);

				// 5. Timeout and AbortSignal terminate bwrap child process tree cleanly
				const timed = await driver.exec({
					command: "sleep 10",
					cwd: worktree,
					policy: { worktreeRoot: worktree, writeScope: ["."] },
					timeoutMs: 150,
				});
				assert.equal(timed.sandboxed, true);
				assert.equal(timed.timedOut, true);

				const ac = new AbortController();
				const aborted = await driver.exec({
					command: "sleep 10",
					cwd: worktree,
					policy: { worktreeRoot: worktree, writeScope: ["."] },
					signal: ac.signal,
					onSpawn: () => { ac.abort("test-abort"); },
				});
				assert.equal(aborted.sandboxed, true);
				assert.equal(aborted.aborted, true);
			} finally {
				fs.rmSync(base, { recursive: true, force: true });
			}
		});
	});

	describe("Part 1B: Strict Fail-Closed (Zero Silent Downgrade)", () => {
		it("throws SandboxUnavailableError for missing/failing bwrapBin, unsupported platform, missing seatbelt, direct LightweightSandboxDriver(strict), and SandboxProcessSpawner", async () => {
			const tmp = makeTempDir("leaf-i3542-failclosed-");
			const failingFakeBwrap = path.join(tmp, "fake-bwrap-fail.sh");
			const markerFile = path.join(tmp, "must-not-exist.txt");

			try {
				resetBwrapProbeCacheForTest();
				fs.writeFileSync(failingFakeBwrap, "#!/bin/sh\nexit 42\n", { mode: 0o755 });

				// 1. Direct LightweightSandboxDriver with mode: "strict" refuses silent downgrade
				assert.throws(
					() => new LightweightSandboxDriver({ mode: "strict" }),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);

				// 2. Missing bwrapBin throws SandboxUnavailableError (never runs unsandboxed)
				const missingBwrapDriver = createSandboxDriver({
					mode: "strict",
					platform: "linux",
					bwrapBin: "/nonexistent/path/to/bwrap",
					env: { PATH: process.env.PATH },
				});
				await assert.rejects(
					() =>
						missingBwrapDriver.exec({
							command: `touch ${JSON.stringify(markerFile)}`,
							cwd: tmp,
							policy: { worktreeRoot: tmp, writeScope: ["."] },
						}),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);
				assert.equal(fs.existsSync(markerFile), false, "command must NEVER execute when bwrap is missing");

				// 3. Failing bwrap probe throws SandboxUnavailableError
				const brokenProbeDriver = createSandboxDriver({
					mode: "strict",
					platform: "linux",
					bwrapBin: failingFakeBwrap,
					env: { PATH: process.env.PATH },
				});
				await assert.rejects(
					() =>
						brokenProbeDriver.exec({
							command: `touch ${JSON.stringify(markerFile)}`,
							cwd: tmp,
							policy: { worktreeRoot: tmp, writeScope: ["."] },
						}),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);
				assert.equal(fs.existsSync(markerFile), false);

				// 4. Unsupported platform (win32) throws SandboxUnavailableError
				const winDriver = createSandboxDriver({
					mode: "strict",
					platform: "win32",
					env: { PATH: process.env.PATH },
				});
				await assert.rejects(
					() =>
						winDriver.exec({
							command: "echo nope",
							cwd: tmp,
							policy: { worktreeRoot: tmp, writeScope: ["."] },
						}),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);

				// 5. Missing macOS Seatbelt binary throws SandboxUnavailableError
				const darwinDriver = createSandboxDriver({
					mode: "strict",
					platform: "darwin",
					seatbeltBin: "/nonexistent/sandbox-exec",
					env: { PATH: process.env.PATH },
				});
				await assert.rejects(
					() =>
						darwinDriver.exec({
							command: "echo nope",
							cwd: tmp,
							policy: { worktreeRoot: tmp, writeScope: ["."] },
						}),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);

				// 6. SandboxProcessSpawner + DelegateAdapter requesting strict ALSO fail closed
				const spawner = createSandboxProcessSpawner({
					driver: missingBwrapDriver,
					policy: { worktreeRoot: tmp, writeScope: ["."] },
				});
				await assert.rejects(
					() =>
						spawner.spawn({
							bin: process.execPath,
							args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "LEAK")`],
							cwd: tmp,
							env: process.env,
							stdio: "stdin-ignore",
						}),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);
				assert.equal(fs.existsSync(markerFile), false);

				const mockCli = path.join(tmp, "mock-del.mjs");
				fs.writeFileSync(
					mockCli,
					`#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: "result", result: "should-not-run" }));\n`,
					{ mode: 0o755 },
				);
				const adapter = createDelegateAdapter({ ...process.env, LEAF_DELEGATE_AGY_BIN: mockCli, LEAF_HARNESS_DRIVER: "agy-stream-json" });
				await assert.rejects(
					() =>
						adapter.run({
							provider: "agy",
							prompt: "test-fail-closed",
							cwd: tmp,
							sandbox: { driver: missingBwrapDriver, policy: { worktreeRoot: tmp, writeScope: ["."] } },
						}),
					(err: unknown) => err instanceof SandboxUnavailableError && err.code === "SANDBOX_UNAVAILABLE",
				);
			} finally {
				resetBwrapProbeCacheForTest();
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	});

	describe("Part 1C: Role-tiered Sandbox Mode Policy in ExecdDaemon", () => {
		it("respects configured lightweight mode for all actors (no forced worker bwrap) and fails closed when strict is explicitly configured", async () => {
			const tmp = makeTempDir("leaf-i3542-roletier-");
			const sockPath = path.join(tmp, "execd.sock");
			const strictSockPath = path.join(tmp, "execd-strict.sock");
			const wt = path.join(tmp, "wt");
			const mockCli = path.join(tmp, "mock-cli.mjs");
			fs.mkdirSync(wt, { recursive: true });
			fs.writeFileSync(
				mockCli,
				`#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: "result", session_id: "s1", result: "delegate-ok" }));\n`,
				{ mode: 0o755 },
			);

			// 1. Daemon configured with lightweight mode + unavailable bwrapBin:
			//    ALL actors (root, project, worker, unspecified) respect lightweight (zero forced outer bwrap).
			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "lightweight",
				bwrapBin: "/nonexistent/bwrap-role-tier",
				platform: "linux",
				worktreeGc: false,
				env: { ...process.env, LEAF_DELEGATE_AGY_BIN: mockCli, LEAF_HARNESS_DRIVER: "agy-stream-json" },
				log: () => {},
			});
			// 2. Daemon explicitly configured with strict mode + unavailable bwrapBin:
			//    fails closed with SANDBOX_UNAVAILABLE on worker bash & delegate.run.
			const strictDaemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: strictSockPath,
				sandboxMode: "strict",
				bwrapBin: "/nonexistent/bwrap-role-tier",
				platform: "linux",
				worktreeGc: false,
				env: { ...process.env, LEAF_DELEGATE_AGY_BIN: mockCli, LEAF_HARNESS_DRIVER: "agy-stream-json" },
				log: () => {},
			});
			await daemon.start();
			await strictDaemon.start();
			const client = createExecdClient({ socketPath: sockPath });
			const strictClient = createExecdClient({ socketPath: strictSockPath });

			try {
				assert.equal(daemon.sandbox.mode, "lightweight");
				assert.equal(daemon.workerSandbox.mode, "lightweight");
				assert.equal(strictDaemon.sandbox.mode, "strict");
				assert.equal(strictDaemon.workerSandbox.mode, "strict");

				// Trusted root & project actors run lightweight bash cleanly
				const rootRes = await client.execute(
					{ tool: "bash", args: { command: "printf root-lw-ok" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "root", actorKind: "root" },
				);
				assert.equal(rootRes.isError, false);
				assert.equal(rootRes.text.trim(), "root-lw-ok");

				const projRes = await client.execute(
					{ tool: "bash", args: { command: "printf proj-lw-ok" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "proj-1", actorKind: "project" },
				);
				assert.equal(projRes.isError, false);
				assert.equal(projRes.text.trim(), "proj-lw-ok");

				// Worker actor ALSO respects lightweight mode (never forced into bwrap!)
				const workerRes = await client.execute(
					{ tool: "bash", args: { command: "printf worker-lw-ok" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "worker-1", actorKind: "worker" },
				);
				assert.equal(workerRes.isError, false);
				assert.equal(workerRes.text.trim(), "worker-lw-ok");

				const workerDelRes = await client.runDelegate({
					provider: "agy",
					prompt: "lightweight-ok",
					worktreeRoot: wt,
					workDir: wt,
					actorId: "worker-del-1",
					actorKind: "worker",
				});
				assert.equal(workerDelRes.exitCode, 0);
				assert.equal(workerDelRes.text.trim(), "delegate-ok");

				// Explicit strict mode STILL fails closed with SANDBOX_UNAVAILABLE when bwrap is missing
				await assert.rejects(
					() =>
						strictClient.execute(
							{ tool: "bash", args: { command: "echo worker-must-fail-closed" } },
							{ workDir: wt, worktreeRoot: wt, actorId: "worker-1", actorKind: "worker" },
						),
					(err: unknown) => err instanceof ExecdClientError && err.code === "SANDBOX_UNAVAILABLE",
				);

				await assert.rejects(
					() =>
						strictClient.runDelegate({
							provider: "agy",
							prompt: "must-fail-closed",
							worktreeRoot: wt,
							workDir: wt,
							actorId: "worker-del-strict-1",
							actorKind: "worker",
						}),
					(err: unknown) => err instanceof ExecdClientError && err.code === "SANDBOX_UNAVAILABLE",
				);
			} finally {
				await client.close();
				await strictClient.close();
				await daemon.close();
				await strictDaemon.close();
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	});

	describe("Part 2: ctx-proxy Security Boundaries (Approval Tampering & Non-Forgeable Dream Capability)", () => {
		it("blocks worker approval-field tampering in issue.create / issue.update and blocks forged dream- prefix while honoring verified Dream capability", async () => {
			const workerId = { actorId: "worker-42", actorKind: "worker", parentId: "proj-1", projectId: "proj-1" };
			const spoofedDreamId = { actorId: "dream-proj-1-c99", actorKind: "worker", parentId: "proj-1", projectId: "proj-1" };
			const verifiedDreamId = {
				actorId: "dream-proj-1-c3",
				actorKind: "worker",
				parentId: "proj-1",
				projectId: "proj-1",
				isDreamWorker: true,
				capabilities: [DREAM_PIN_CAPABILITY],
			};

			// 1. Worker cannot assign issue to "user" via assignee, assigneeId, or assignee_id (on create or update)
			for (const field of ["assignee", "assigneeId", "assignee_id"] as const) {
				const userCreate = sanitizeWorkerKernelRequest(
					{ op: "issue.create", issue: { title: "escalate", [field]: "user" } },
					workerId,
				);
				assert.equal(userCreate.ok, false);
				if (!userCreate.ok) assert.equal(userCreate.reason, "user_assignee_forbidden");

				const userAssign = sanitizeWorkerKernelRequest(
					{ op: "issue.update", issue: { id: "I100", [field]: "user" } },
					workerId,
				);
				assert.equal(userAssign.ok, false);
				if (!userAssign.ok) assert.equal(userAssign.reason, "user_assignee_forbidden");
			}

			// Normal worker issue update without approval tampering still succeeds
			const cleanUpdate = sanitizeWorkerKernelRequest(
				{ op: "issue.update", issue: { id: "I100", body: "progress note", meta: { stage: "testing" } } },
				workerId,
			);
			assert.equal(cleanUpdate.ok, true);

			// 2. Forged `dream-` prefix NEVER grants cross-scope systemPin / note.pin privilege
			assert.equal(hasVerifiedDreamCapability(spoofedDreamId), false);
			assert.equal(hasVerifiedDreamCapability(verifiedDreamId), true);

			const spoofCreate = sanitizeWorkerKernelRequest(
				{ op: "note.create", note: { actorId: "proj-1", content: "forged pin", systemPin: true, scope: "project:proj-1" } },
				spoofedDreamId,
			);
			assert.equal(spoofCreate.ok, false);
			if (!spoofCreate.ok) assert.equal(spoofCreate.reason, "worker_pin_scope_denied");

			const spoofPin = sanitizeWorkerKernelRequest(
				{ op: "note.pin", noteId: "note-1", actorId: "proj-1", scope: "project:proj-1" },
				spoofedDreamId,
			);
			assert.equal(spoofPin.ok, false);
			if (!spoofPin.ok) assert.equal(spoofPin.reason, "worker_pin_scope_denied");

			// Genuine Dream capability succeeds for project scope, while still blocking wildcard/global for project-scoped Dream
			const realDreamCreate = sanitizeWorkerKernelRequest(
				{ op: "note.create", note: { actorId: "proj-1", content: "durable rule", systemPin: true, scope: "project:proj-1" } },
				verifiedDreamId,
			);
			assert.equal(realDreamCreate.ok, true);
			if (realDreamCreate.ok) {
				assert.equal((realDreamCreate.sanitized.note as Record<string, unknown>).actorId, "dream-proj-1-c3");
			}

			const realDreamPin = sanitizeWorkerKernelRequest(
				{ op: "note.pin", noteId: "note-2", actorId: "proj-1", scope: "project:proj-1" },
				verifiedDreamId,
			);
			assert.equal(realDreamPin.ok, true);

			const projectDreamGlobal = sanitizeWorkerKernelRequest(
				{ op: "note.create", note: { content: "escape", systemPin: true, scope: "global" } },
				verifiedDreamId,
			);
			assert.equal(projectDreamGlobal.ok, false);
			if (!projectDreamGlobal.ok) assert.equal(projectDreamGlobal.reason, "dream_wildcard_scope_denied");

			// 3. End-to-end WorkerCapabilityProxy upstream check blocks modifying pending-approval issues
			const tmp = makeTempDir("leaf-i3542-proxy-");
			const upstreamSock = path.join(tmp, "kernel.sock");
			const proxySock = path.join(tmp, "proxy.sock");
			const receivedByUpstream: Array<Record<string, unknown>> = [];

			const fakeKernel = net.createServer((socket) => {
				socket.setEncoding("utf8");
				let buf = "";
				socket.on("data", (chunk: string) => {
					buf += chunk;
					let nl = buf.indexOf("\n");
					while (nl !== -1) {
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (line) {
							const req = JSON.parse(line) as Record<string, unknown>;
							receivedByUpstream.push(req);
							if (req.op === "issue.get") {
								const issueId = String(req.issueId ?? "");
								const data =
									issueId === "I-PENDING"
										? { id: "I-PENDING", status: "doing", ownerExposedAt: 1, meta: {} }
										: { id: issueId, status: "doing", assigneeId: "dream-spoofed-c1", meta: {} };
								socket.write(`${JSON.stringify({ id: req.id, ok: true, data })}\n`);
							} else {
								socket.write(`${JSON.stringify({ id: req.id, ok: true, data: { updated: true } })}\n`);
							}
						}
						nl = buf.indexOf("\n");
					}
				});
			});
			await new Promise<void>((r) => fakeKernel.listen(upstreamSock, () => r()));

			const proxy = createWorkerCapabilityProxy({
				upstreamSocketPath: upstreamSock,
				socketPath: proxySock,
				actorId: "dream-spoofed-c1",
				actorKind: "worker",
				parentId: "proj-1",
				projectId: "proj-1",
			});
			await proxy.start();

			try {
				// Worker cannot modify pending-approval issue even without approval fields in payload
				const pendingResp = await sendProxyRpc(proxySock, {
					id: "r1",
					op: "issue.update",
					issue: { id: "I-PENDING", status: "done" },
				});
				assert.equal(pendingResp.ok, false);
				assert.equal((pendingResp.error as { code?: string })?.code, "PERMISSION_DENIED");
				assert.equal(
					receivedByUpstream.some((r) => r.op === "issue.update"),
					false,
					"blocked issue.update must never reach upstream kernel",
				);

				// Spoofed dream-* proxy without verified capability cannot cross-scope pin
				const spoofResp = await sendProxyRpc(proxySock, {
					id: "r2",
					op: "note.create",
					note: { content: "forged", systemPin: true, scope: "project:proj-1" },
				});
				assert.equal(spoofResp.ok, false);
				assert.equal((spoofResp.error as { code?: string })?.code, "PERMISSION_DENIED");

				// Ordinary non-approval issue update still reaches upstream
				const okResp = await sendProxyRpc(proxySock, {
					id: "r3",
					op: "issue.update",
					issue: { id: "I-NORMAL", body: "done" },
				});
				assert.equal(okResp.ok, true);
			} finally {
				await proxy.close();
				await new Promise<void>((r) => fakeKernel.close(() => r()));
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	});

	describe("Part 3: bash Tool Admission Control in ExecdDaemon", () => {
		it("gates concurrent bash via AdmissionController, handles PSI pressure/timeout cleanly, and never leaks leases on error or abort", async () => {
			const tmp = makeTempDir("leaf-i3542-bash-adm-");
			const sockPath = path.join(tmp, "execd.sock");
			const wt = path.join(tmp, "wt");
			const psiCpu = path.join(tmp, "psi-cpu");
			const psiMem = path.join(tmp, "psi-mem");
			fs.mkdirSync(wt, { recursive: true });
			fs.writeFileSync(psiCpu, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
			fs.writeFileSync(psiMem, "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");

			const admission = createAdmissionController({
				platform: "linux",
				maxConcurrency: 1,
				psiCpuPath: psiCpu,
				psiMemoryPath: psiMem,
				psiThresholds: { cpuSomeAvg10: 50, memorySomeAvg10: 50, memoryFullAvg10: 25 },
				cgroupRoot: null,
				pollIntervalMs: 25,
				stateFilePath: path.join(tmp, "adm-state.json"),
			});

			const daemon = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath,
				sandboxMode: "local",
				bashAdmission: admission,
				worktreeGc: false,
				log: () => {},
			});
			await daemon.start();
			const client = createExecdClient({ socketPath: sockPath });

			try {
				// 1. Concurrency cap = 1: two concurrent bash calls serialize cleanly and peak activeCount never exceeds 1
				let sawQueued = false;
				const p1 = client.execute(
					{ callId: "b1", tool: "bash", args: { command: "sleep 0.18 && echo first" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "w1", actorKind: "worker" },
				);
				const p2 = client.execute(
					{ callId: "b2", tool: "bash", args: { command: "echo second" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "w2", actorKind: "worker" },
				);
				await new Promise((r) => setTimeout(r, 40));
				const midStatus = admission.status();
				assert.ok(midStatus.activeCount <= 1, `activeCount must not exceed maxConcurrency=1 (got ${midStatus.activeCount})`);
				if (midStatus.queuedCount >= 1) sawQueued = true;

				const [r1, r2] = await Promise.all([p1, p2]);
				assert.equal(r1.isError, false);
				assert.equal(r1.text.trim(), "first");
				assert.equal(r2.isError, false);
				assert.equal(r2.text.trim(), "second");
				assert.equal(sawQueued, true, "second bash call should have queued behind admission slot");
				assert.equal(admission.status().activeCount, 0);
				assert.equal(admission.status().queuedCount, 0);

				// 2. PSI high memory pressure blocks admission until timeout -> returns ADMISSION_TIMEOUT with zero leaked slots
				fs.writeFileSync(psiMem, "some avg10=92.00 avg60=80.00 avg300=50.00 total=100\nfull avg10=45.00 avg60=30.00 avg300=10.00 total=50\n");
				await assert.rejects(
					() =>
						client.execute(
							{ callId: "b-psi-to", tool: "bash", args: { command: "echo blocked-by-psi" } },
							{ workDir: wt, worktreeRoot: wt, actorId: "w3", actorKind: "worker", admissionWaitTimeoutMs: 90, timeoutMs: 2_000 },
						),
					(err: unknown) => err instanceof ExecdClientError && err.code === "ADMISSION_TIMEOUT",
				);
				assert.equal(admission.status().activeCount, 0);
				assert.equal(admission.status().queuedCount, 0);

				// Clear pressure -> bash executes again cleanly
				fs.writeFileSync(psiMem, "some avg10=0.00 avg60=0.00 avg300=0.00 total=100\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=50\n");

				// 3. Lease released on non-zero exit & timeout & abort
				const failRes = await client.execute(
					{ callId: "b-fail", tool: "bash", args: { command: "exit 7" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "w4", actorKind: "worker" },
				);
				assert.equal(failRes.isError, true);
				assert.equal(failRes.exitCode, 7);
				assert.equal(admission.status().activeCount, 0);

				const ac = new AbortController();
				const abortClient = createExecdClient({ socketPath: sockPath });
				const abortedPromise = abortClient.execute(
					{ callId: "b-abort", tool: "bash", args: { command: "sleep 5" } },
					{ workDir: wt, worktreeRoot: wt, actorId: "w5", actorKind: "worker" },
					ac.signal,
				);
				await new Promise((r) => setTimeout(r, 50));
				ac.abort("caller-cancelled");
				await assert.rejects(() => abortedPromise, (err: unknown) => err instanceof ExecdClientError && err.code === "ABORTED");
				await abortClient.close();
				// Wait briefly for daemon disconnect cleanup to reap & release the lease
				for (let i = 0; i < 40 && admission.status().activeCount > 0; i += 1) {
					await new Promise((r) => setTimeout(r, 25));
				}
				assert.equal(admission.status().activeCount, 0, "lease must be released after client abort/disconnect");
				assert.equal(admission.status().queuedCount, 0);
			} finally {
				await client.close();
				await daemon.close();
				fs.rmSync(tmp, { recursive: true, force: true });
			}

			// 4. Lease also released when strict sandbox throws SandboxUnavailableError inside admitted bash
			const tmp2 = makeTempDir("leaf-i3542-adm-throw-");
			const sockPath2 = path.join(tmp2, "execd.sock");
			const wt2 = path.join(tmp2, "wt");
			fs.mkdirSync(wt2, { recursive: true });
			const adm2 = createAdmissionController({ ...IDLE_PSI_PATHS, maxConcurrency: 1, cgroupRoot: null });
			const daemon2 = createExecdDaemon({
				admissionOptions: IDLE_PSI_PATHS,
				socketPath: sockPath2,
				sandboxMode: "strict",
				bwrapBin: "/nonexistent/bwrap-adm-throw",
				platform: "linux",
				bashAdmission: adm2,
				worktreeGc: false,
				log: () => {},
			});
			await daemon2.start();
			const client2 = createExecdClient({ socketPath: sockPath2 });
			try {
				await assert.rejects(
					() =>
						client2.execute(
							{ callId: "b-sb-err", tool: "bash", args: { command: "echo nope" } },
							{ workDir: wt2, worktreeRoot: wt2, actorId: "w6", actorKind: "worker" },
						),
					(err: unknown) => err instanceof ExecdClientError && err.code === "SANDBOX_UNAVAILABLE",
				);
				assert.equal(adm2.status().activeCount, 0, "admission lease must be released on SandboxUnavailableError");
				assert.equal(adm2.status().queuedCount, 0);
			} finally {
				await client2.close();
				await daemon2.close();
				fs.rmSync(tmp2, { recursive: true, force: true });
			}
		});
	});
});

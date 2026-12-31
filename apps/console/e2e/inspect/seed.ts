import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startGateway } from '../../../../packages/gateway/src/index.ts';
import { KernelClient, openKernelDb, startKernel } from '../../../../packages/kernel/src/index.ts';
import {
  assertRuntimeResource,
  isProductionResourcePath,
  scrubLiveLeafEnv,
  upsertProviderKeyInFile,
} from '../../../../packages/platform/src/index.ts';
import { REPO_ROOT, resolveConsoleDistDirDetailed } from '../../../../scripts/lib/playwright-resolver.ts';
import type { EphemeralKernelMutator, EphemeralStack } from './types.ts';

export const SEEDED_HTML_ISSUE_ID = 'I101';
export const SEEDED_DOING_ISSUE_ID = 'I102';
export const SEEDED_PLAIN_ISSUE_ID = 'I103';
export const SEEDED_TRACE_MSG_ID = 'msg-seed-trace-01';
export const SEEDED_HTML_CANONICAL_PATH = 'mac:~/LeafAgent/deliver/decision-review.html';

const SEEDED_INTERACTIVE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>全栈无头自检方案对比</title>
  <style>
    .option-card { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px 14px; margin:10px 0; border:1px solid var(--edge); border-radius:8px; background:var(--well); }
    .status-line { font-family:var(--font-mono); font-size:12px; color:var(--muted); margin-top:8px; }
  </style>
</head>
<body>
  <main>
    <h1 id="deliverable-title">本地无头浏览器自检引擎方案对比</h1>
    <div class="option-card">
      <div><strong>方案 A（推荐）</strong><div>本地 Chromium + 真实 Kernel/Gateway 全栈自检</div></div>
      <button id="opt-plan-a" type="button">选择方案 A</button>
    </div>
    <div class="option-card">
      <div><strong>沙箱安全探针</strong><div>验证 <code>connect-src 'none'</code> 拦截可达 Gateway <code>/healthz</code> 请求</div></div>
      <button id="btn-csp-fetch" type="button">测试 CSP 外联拦截</button>
    </div>
    <p id="bridge-status" class="status-line">idle</p>
    <p id="csp-status" class="status-line">csp-idle</p>
    <p id="theme-status" class="status-line">theme-init</p>
  </main>
  <script>
    (function () {
      var bridgeEl = document.getElementById("bridge-status");
      var cspEl = document.getElementById("csp-status");
      var themeEl = document.getElementById("theme-status");
      var lastViolation = null;
      function syncThemeProbe() {
        var root = document.documentElement;
        themeEl.textContent = JSON.stringify({
          theme: root.getAttribute("data-theme") || "",
          skin: root.getAttribute("data-skin") || "",
          sheet: getComputedStyle(root).getPropertyValue("--sheet").trim(),
          bg: getComputedStyle(document.body).backgroundColor,
        });
      }
      document.addEventListener("securitypolicyviolation", function (ev) {
        lastViolation = {
          effectiveDirective: ev.effectiveDirective || "",
          violatedDirective: ev.violatedDirective || "",
          blockedURI: ev.blockedURI || "",
        };
      });
      new MutationObserver(syncThemeProbe).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-skin", "style"],
      });
      syncThemeProbe();
      document.getElementById("opt-plan-a").addEventListener("click", function () {
        if (!window.leafBridge || typeof window.leafBridge.toggleDraftItem !== "function") {
          bridgeEl.textContent = "missing-bridge";
          return;
        }
        window.leafBridge
          .toggleDraftItem("plan-a", "采用方案 A：启用本地全栈无头浏览器巡检", { group: "decision" })
          .then(function (res) { bridgeEl.textContent = JSON.stringify(res); })
          .catch(function (err) { bridgeEl.textContent = "err:" + String(err); });
      });
      document.getElementById("btn-csp-fetch").addEventListener("click", function () {
        lastViolation = null;
        var targetUrl = new URL("/healthz", document.baseURI).href;
        fetch(targetUrl)
          .then(function (res) {
            cspEl.textContent = JSON.stringify({ targetUrl: targetUrl, fetchRejected: false, httpStatus: res.status, cspViolation: Boolean(lastViolation) });
          })
          .catch(function (err) {
            setTimeout(function () {
              var v = lastViolation;
              cspEl.textContent = JSON.stringify({
                targetUrl: targetUrl,
                fetchRejected: true,
                errorName: (err && err.name) || "Error",
                cspViolation: Boolean(v),
                directive: (v && (v.effectiveDirective || v.violatedDirective)) || "",
                violatedDirective: (v && v.violatedDirective) || "",
                blockedURI: (v && v.blockedURI) || "",
              });
            }, 60);
          });
      });
    })();
  </script>
</body>
</html>
`;

const FORBIDDEN_PROD_PORTS = new Set([8787, 3000]);
const ISOLATED_INSPECT_EXTRA_STRIP_RE =
  /^(?:HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_.*)$|_(?:API_KEY|BASE_URL)$/i;

export function buildIsolatedInspectEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  settingsPath?: string,
): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv(baseEnv);
  for (const key of Object.keys(clean)) {
    if (ISOLATED_INSPECT_EXTRA_STRIP_RE.test(key)) delete clean[key];
  }
  clean.LEAF_SANDBOX_MODE = 'strict';
  if (settingsPath) {
    clean.LEAF_SETTINGS_PATH = settingsPath;
  }
  return clean;
}

export function assertNotProdResource(target: {
  tmpDir?: string;
  outDir?: string;
  deliverDir?: string;
  settingsPath?: string;
  providerKeysPath?: string;
  stateDbPath?: string;
  kernelSockPath?: string;
  mutate?: { readonly kernelSockPath?: string };
  baseUrl?: string;
}): void {
  const pathChecks: Array<[string, string | undefined, 'data_dir' | 'db' | 'socket']> = [
    ['tmpDir', target.tmpDir, 'data_dir'],
    ['outDir', target.outDir, 'data_dir'],
    ['deliverDir', target.deliverDir, 'data_dir'],
    ['settingsPath', target.settingsPath, 'data_dir'],
    ['providerKeysPath', target.providerKeysPath, 'data_dir'],
    ['stateDbPath', target.stateDbPath, 'db'],
    ['kernelSockPath', target.kernelSockPath, 'socket'],
    ['mutate.kernelSockPath', target.mutate?.kernelSockPath, 'socket'],
  ];
  for (const [label, raw, kind] of pathChecks) {
    if (!raw) continue;
    if (isProductionResourcePath(raw, kind)) {
      throw new Error(
        `[TEST_PROD_GUARD_BLOCKED] Refusing to touch production path for ${label}: ${path.resolve(raw)}`,
      );
    }
  }
  if (target.baseUrl) {
    const parsed = new URL(target.baseUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
      throw new Error(`Refusing non-loopback inspection baseUrl: ${target.baseUrl}`);
    }
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (FORBIDDEN_PROD_PORTS.has(port)) {
      throw new Error(`Refusing production port in inspection baseUrl: ${target.baseUrl}`);
    }
  }
}

function seedDeterministicDb(dbPath: string, deliverDir: string, env: NodeJS.ProcessEnv): void {
  fs.mkdirSync(deliverDir, { recursive: true });
  fs.writeFileSync(path.join(deliverDir, 'decision-review.html'), SEEDED_INTERACTIVE_HTML, 'utf8');

  const kdb = openKernelDb(dbPath, { env });
  const now = Date.now();
  try {
    kdb.raw.exec('BEGIN IMMEDIATE');
    try {
      const insertActor = kdb.raw.prepare(`
        INSERT OR REPLACE INTO actors (
          id, kind, name, parent_id, status, model, work_dir,
          budget_cents, spent_cents, description, status_line, read_only, issue_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertActor.run('root', 'root', 'Leaf Agent', null, 'idle', 'gemini-2.5-pro', null, -1, 120, '主控协调 Agent', null, 0, null, now - 5_000);
      insertActor.run('proj-console', 'worker', 'Console 控制台', 'root', 'idle', 'gemini-2.5-pro', null, 5000, 340, '控制台 UI/UX 与工程质量', null, 0, null, now - 4_000);
      insertActor.run('worker-e2e', 'worker', '自检引擎 Worker', 'proj-console', 'running', 'gemini-2.5-flash', null, 2000, 85, '执行多视口布局与对比度核验', '正在巡检多视口布局与 WCAG 对比度', 0, SEEDED_DOING_ISSUE_ID, now - 1_500);

      const insertIssue = kdb.raw.prepare(`
        INSERT OR REPLACE INTO issues (
          id, num, title, body, status, priority, assignee_id, parent_id,
          created_by, participants, defer_until, created_at, updated_at, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const htmlIssueBody = [
        '## 方案评审说明',
        '',
        '请在交付物面板查看交互式方案对比，并点击推荐项同步草稿后提交回复。',
        '',
        `![[${SEEDED_HTML_CANONICAL_PATH}|方案对比确认]]`,
      ].join('\n');
      const htmlIssueMeta = JSON.stringify({
        files: [{ path: SEEDED_HTML_CANONICAL_PATH, name: '方案对比确认.html', format: 'html' }],
      });

      insertIssue.run(
        SEEDED_HTML_ISSUE_ID, 101, '全栈无头自检引擎方案评审', htmlIssueBody,
        'doing', 1, 'proj-console', null,
        'proj-console', JSON.stringify(['user', 'proj-console']), null,
        now - 3600_000, now - 10_000, htmlIssueMeta,
      );
      insertIssue.run(
        SEEDED_DOING_ISSUE_ID, 102, '多视口几何溢出与主题对比度巡检',
        '持续核验 `360px` / `768px` / `1440px` 视口与皮肤对比度。',
        'doing', 2, 'worker-e2e', null,
        'proj-console', JSON.stringify(['proj-console', 'worker-e2e']), null,
        now - 2400_000, now - 8_000, '{}',
      );
      insertIssue.run(
        SEEDED_PLAIN_ISSUE_ID, 103, '预发门禁静态资源与 SSE 握手核验',
        '确保 `verify-dev-release.ts` 传入真实 `consoleDistDir` 并验证静态资源与实时流。',
        'todo', 2, 'root', null,
        'root', JSON.stringify(['user', 'root']), null,
        now - 1800_000, now - 6_000, '{}',
      );
      kdb.raw.prepare('UPDATE issues SET owner_exposed_at = updated_at WHERE id IN (?, ?)').run(SEEDED_HTML_ISSUE_ID, SEEDED_PLAIN_ISSUE_ID);

      const insertMsg = kdb.raw.prepare(`
        INSERT OR REPLACE INTO messages_meta (
          id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertMsg.run(
        'msg-seed-user-01', 'root', null, 'user', 'say',
        '请执行本地 Console 静态资源与对比度巡检', null, 48, 0, now - 12_000,
        JSON.stringify({ to: 'root', content: '请执行本地 Console 静态资源与对比度巡检' }),
      );
      const traceSteps = [
        {
          id: 'seed-step-think',
          kind: 'thinking',
          text: '依次核验 Console 打包产物、皮肤语义色值对比度以及多视口布局边界。',
          status: 'done',
          ts: now - 9_500,
          endTs: now - 8_600,
        },
        {
          id: 'seed-step-tool-1',
          kind: 'tool',
          toolName: 'read_file',
          detail: 'apps/console/src/styles/skin-theme.css',
          output: 'Verified 2 skins (estuary/iris) in light & dark mode.',
          status: 'done',
          ts: now - 8_600,
          endTs: now - 7_200,
        },
        {
          id: 'seed-step-tool-2',
          kind: 'tool',
          toolName: 'run_command',
          detail: 'node scripts/e2e-console-inspect.ts --json',
          output: 'All probes ready for headless Chromium inspection.',
          status: 'done',
          ts: now - 7_200,
          endTs: now - 5_850,
        },
      ];
      insertMsg.run(
        SEEDED_TRACE_MSG_ID, 'root', 'turn-seed-01', 'assistant', 'message',
        '已完成 Console 构建产物、皮肤对比度与多视口布局基线检查。', null, 320, 4, now - 5_500,
        JSON.stringify({
          to: 'user',
          kind: 'report',
          content: '已完成 Console 构建产物、皮肤对比度与多视口布局基线检查。',
          turnId: 'turn-seed-01',
          steps: traceSteps,
        }),
      );

      kdb.raw.exec('COMMIT');
    } catch (err) {
      kdb.raw.exec('ROLLBACK');
      throw err;
    }
  } finally {
    kdb.close();
  }
}

export async function cloneStateDbSafely(
  sourceDbPath: string,
  destDbPath: string,
  stageParentDir: string,
): Promise<void> {
  assertNotProdResource({ tmpDir: stageParentDir, stateDbPath: destDbPath });
  const resolvedSrc = path.resolve(sourceDbPath);
  assertRuntimeResource(resolvedSrc, 'db', 'client');
  assertRuntimeResource(`${resolvedSrc}-wal`, 'path', 'client');
  if (!fs.existsSync(resolvedSrc)) {
    throw new Error(`--from-state-db source does not exist: ${resolvedSrc}`);
  }
  const maxAttempts = 3;
  let lastErr: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const stageDir = fs.mkdtempSync(path.join(stageParentDir, `db-stage-${attempt}-`));
    const stagedDb = path.join(stageDir, 'staged.db');
    const stagedWal = `${stagedDb}-wal`;
    let db: DatabaseSync | null = null;
    try {
      fs.copyFileSync(resolvedSrc, stagedDb);
      try { fs.chmodSync(stagedDb, 0o600); } catch { /* ignore */ }
      const srcWal = `${resolvedSrc}-wal`;
      if (fs.existsSync(srcWal)) {
        fs.copyFileSync(srcWal, stagedWal);
        try { fs.chmodSync(stagedWal, 0o600); } catch { /* ignore */ }
      }

      db = new DatabaseSync(stagedDb, { timeout: 5_000 });
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Non-WAL source DBs ignore checkpoint
      }
      const qc = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
      if (qc.length !== 1 || qc[0]?.quick_check !== 'ok') {
        throw new Error(`Staged DB quick_check failed: ${qc.map((r) => r.quick_check).join('; ')}`);
      }
      if (fs.existsSync(destDbPath)) {
        fs.rmSync(destDbPath, { force: true });
      }
      db.prepare('VACUUM INTO ?').run(destDbPath);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 60 * attempt));
      }
    } finally {
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  throw new Error(
    `Failed to safely stage-clone ${resolvedSrc} after ${maxAttempts} attempts: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
}

export async function startEphemeralFullStack(opts: {
  mode: 'seed' | 'clone';
  fromStateDb?: string;
  consoleDistDir?: string;
  repoRoot?: string;
  onRegisterCleanup?: (fn: () => Promise<void>) => void;
}): Promise<EphemeralStack> {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const scrubbedEnv = buildIsolatedInspectEnv(process.env);
  const distRes = resolveConsoleDistDirDetailed(repoRoot, opts.consoleDistDir, scrubbedEnv);
  if (!distRes.dir) {
    throw new Error(
      `Built Console dist/index.html not found under ${path.resolve(repoRoot, 'apps/console/dist')}. Run \`npm run build:console\` first.`,
    );
  }

  assertNotProdResource({ tmpDir: os.tmpdir() });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-e2e-inspect-'));
  const dataDir = path.join(tmpDir, 'data');
  const home = path.join(tmpDir, 'home');
  const workspaceDir = path.join(home, 'LeafAgent');
  const availableModels = ['gemini-2.5-pro', 'gemini-2.5-flash'];
  const defaultModel = availableModels[0]!;
  const stateDbPath = path.join(dataDir, 'state.db');
  const tracesDir = path.join(dataDir, 'traces');
  const attachmentsDir = path.join(dataDir, 'attachments');
  const uploadsDir = path.join(dataDir, 'uploads');
  const deliverDir = path.join(workspaceDir, 'deliver');
  const settingsPath = path.join(dataDir, 'gw-settings.json');
  const providerKeysPath = path.join(dataDir, 'provider-keys.json');
  const kernelSock = path.join(tmpDir, 'kernel.sock');

  assertNotProdResource({ tmpDir, stateDbPath, deliverDir, settingsPath, providerKeysPath, kernelSockPath: kernelSock });

  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(deliverDir, { recursive: true });
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify({ rootModel: defaultModel, workspaceDir, onboardingCompleted: true }, null, 2)}\n`,
    'utf8',
  );
  if (opts.mode === 'seed') {
    upsertProviderKeyInFile(
      providerKeysPath,
      { provider: 'gemini', apiKey: ['test', 'seed', 'gemini', 'key', '0001'].join('-') },
      { setActive: true },
    );
  }

  const isolatedEnv: NodeJS.ProcessEnv = {
    ...scrubbedEnv,
    HOME: home,
    USERPROFILE: home,
    LEAF_DATA_DIR: dataDir,
    LEAF_SETTINGS_PATH: settingsPath,
  };

  let kernel: Awaited<ReturnType<typeof startKernel>> | null = null;
  let gateway: Awaited<ReturnType<typeof startGateway>> | null = null;
  let cleanupPromise: Promise<void> | null = null;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (gateway) {
        const g = gateway;
        gateway = null;
        try { await g.close(); } catch { /* ignore */ }
      }
      if (kernel) {
        const k = kernel;
        kernel = null;
        try { await k.stop(); } catch { /* ignore */ }
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup error */
      }
    })();
    return cleanupPromise;
  };
  opts.onRegisterCleanup?.(cleanup);

  try {
    if (opts.mode === 'clone') {
      if (!opts.fromStateDb) {
        throw new Error('--from-state-db requires a SQLite path');
      }
      await cloneStateDbSafely(opts.fromStateDb, stateDbPath, tmpDir);
      const cloned = openKernelDb(stateDbPath, { env: isolatedEnv });
      try {
        try {
          cloned.raw.prepare(`UPDATE periodic_commands SET status = 'stopped' WHERE status = 'active'`).run();
        } catch {
          // ignore if table absent
        }
      } finally {
        cloned.close();
      }
    } else {
      seedDeterministicDb(stateDbPath, deliverDir, isolatedEnv);
    }

    kernel = await startKernel(
      {
        stateDbPath,
        tracesDir,
        socketPath: kernelSock,
        execdSockPath: null,
        rootExecSock: '',
        rootTokenSecret: null,
        disableTimers: true,
        idleSweepIntervalMs: 0,
        casGcIntervalMs: 0,
      },
      isolatedEnv,
    );

    gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      availableModels,
      defaultModel,
      stateDbPath,
      tracesDir,
      attachmentsDir,
      uploadsDir,
      settingsPath,
      providerKeysPath,
      socketPath: kernelSock,
      consoleDistDir: distRes.dir,
      workFileRoots: [deliverDir],
      workPathAliases: { '~/LeafAgent/deliver': deliverDir },
      autoDiscoverPlugins: false,
      pluginsConfigPath: null,
      consoleBaseUrl: null,
      requireAuth: false,
      authPassphrase: null,
      editorToken: null,
      ssePollMs: 40,
      env: isolatedEnv,
    });

    const addr = gateway.address();
    assertNotProdResource({ baseUrl: addr.url });

    const callEphemeralRpc = async <T>(
      payload: Record<string, unknown> & { op: 'issue.create' | 'inbox.post' | 'actor.upsert' | 'actor.patch' },
    ): Promise<T> => {
      assertNotProdResource({ tmpDir, stateDbPath, deliverDir, settingsPath, providerKeysPath, kernelSockPath: kernelSock, baseUrl: addr.url });
      const client = new KernelClient(kernelSock);
      await client.connect();
      try {
        return await client.request<T>(payload);
      } finally {
        await client.close();
      }
    };
    const mutate: EphemeralKernelMutator = {
      kernelSockPath: kernelSock,
      createIssue: (issue) => callEphemeralRpc({ op: 'issue.create', issue }),
      postIssueSay: ({ issueId, text, senderId = 'root', targetActorId = 'user' }) =>
        callEphemeralRpc({
          op: 'inbox.post',
          message: { targetActorId, senderId, kind: 'issue_say', refId: issueId, readUrgency: 'now', payload: { issueId, text, from: senderId } },
        }),
      postInbox: (message) =>
        callEphemeralRpc({
          op: 'inbox.post',
          message: {
            targetActorId: message.targetActorId,
            senderId: message.senderId,
            kind: message.kind,
            ...(message.refId !== undefined ? { refId: message.refId } : {}),
            readUrgency: message.readUrgency ?? 'now',
            payload: message.payload,
          },
        }),
      upsertActor: (actor) => callEphemeralRpc({ op: 'actor.upsert', actor }),
      patchActor: (actorId, patch) => callEphemeralRpc({ op: 'actor.patch', actorId, patch }),
    };

    return {
      baseUrl: addr.url,
      tmpDir,
      stateDbPath,
      kernelSockPath: kernelSock,
      deliverDir,
      settingsPath,
      providerKeysPath,
      consoleDistDir: distRes.dir,
      consoleDistFallback: distRes.fallbackUsed,
      seededIssueWithHtml: SEEDED_HTML_ISSUE_ID,
      seededPlainIssue: SEEDED_PLAIN_ISSUE_ID,
      seededTurnTraceMessageId: SEEDED_TRACE_MSG_ID,
      mutate,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

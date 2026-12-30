/** Native preferences and execution holds shared with the supervised runtime. */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  findSecretViolation,
  isWindowsNamedPipe,
  normalizeGatewayConnectUrl,
  writeAtomicPrivateFileSync,
} from '../../../packages/platform/src/index.ts';
import {
  HostBridgeError,
  type DesktopControlPolicy,
  type PanicSource,
  type ThemeMode,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import { sanitizeFreeText } from './redact.ts';

export interface PersistedWindowCraftPreference {
  fullscreen?: boolean;
  focused?: boolean;
  appearance?: ThemeMode;
  prefersReducedTransparency?: boolean;
  prefersReducedMotion?: boolean;
  hideOnClose?: boolean;
}

export interface PersistedDesktopSidecarState {
  schemaVersion: 1;
  paused?: boolean;
  panicEngaged?: boolean;
  panicEngagedAt?: string | null;
  panicSource?: PanicSource | null;
  quickDispatchHotkeyEnabled?: boolean;
  windowCraft?: PersistedWindowCraftPreference;
  updatedAt: string;
}

const VALID_PERSISTED_PANIC_SOURCES = new Set<PanicSource>([
  'hotkey',
  'menubar',
  'panel',
  'remote',
]);

export interface LocalGatewayExecutionState {
  readonly paused: boolean | null;
  readonly panicEngaged: boolean | null;
  readonly panicEngagedAt: string | null;
}

const PANIC_GATEWAY_TOTAL_BUDGET_MS = 2_250;
const PANIC_GATEWAY_STEP_MAX_MS = 1_650;
const PANIC_GATEWAY_STEP_MIN_MS = 250;

function computePanicStepTimeoutMs(deadlinePerfMs?: number): number {
  if (deadlinePerfMs === undefined) return PANIC_GATEWAY_STEP_MAX_MS;
  return Math.max(
    PANIC_GATEWAY_STEP_MIN_MS,
    Math.min(PANIC_GATEWAY_STEP_MAX_MS, Math.floor(deadlinePerfMs - performance.now())),
  );
}

const ACTIVE_GATEWAY_ACTOR_STATUSES = new Set([
  'running',
  'busy',
  'working',
  'thinking',
  'in_progress',
  'starting',
  'restarting',
  'draining',
  'compacting',
]);

const TERMINAL_GATEWAY_ACTOR_STATUSES = new Set([
  'idle',
  'exited',
  'killed',
  'closed',
  'stopped',
  'done',
  'failed',
  'cancelled',
  'canceled',
]);

function isProcessAlivePid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

export interface LocalGatewayAbortResult {
  readonly status: 'ok' | 'unbound' | 'unreachable' | 'incomplete';
  readonly listError?: string;
  readonly attempted: number;
  readonly aborted: number;
  readonly failed: number;
  readonly cancelledQueued?: number;
  readonly interruptedCoordinatorIds: readonly string[];
  readonly stoppedWorkerIds: readonly string[];
}

export interface DesktopExtendedControllerOptions {
  readonly statePath: string;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly fetchImpl?: typeof fetch;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const IPV4_LOOPBACK_RE = /^127(?:\.\d{1,3}){3}$/;

// The Rust host binds one managed Gateway per sidecar process. Keep the credential
// separate from process.env so CLI probes and paired WSS dispatch never inherit it.
let localSession: { base: string; token: () => Promise<string> } | undefined;

export function bindLocalGatewaySession(
  base: string | null,
  passphrase?: string,
  opts?: {
    readonly networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<void> | undefined {
  if (!passphrase) {
    localSession = undefined;
    return;
  }
  if (!base || !isLocalGatewayUrl(base, opts?.networkInterfaces) || new URL(base).origin !== base) {
    throw new HostBridgeError('fail_closed', '本机 Gateway 鉴权仅支持回环或本机网卡地址');
  }
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const login = async () => {
    // JSON also supports passphrases that cannot be encoded as HTTP header values.
    const response = await fetchImpl(`${base}/api/session`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(2_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase }),
    });
    const result = await response.json() as { token?: unknown; session?: { role?: string } };
    if (!response.ok || result.session?.role !== 'owner' || typeof result.token !== 'string' || !result.token) {
      throw new Error();
    }
    return result.token;
  };
  let pending: Promise<string> | undefined;
  let renewAt = 0;
  localSession = {
    base,
    token() {
      if (!pending || Date.now() >= renewAt) {
        // Share concurrent logins and renew before Gateway's 30-day session expires.
        renewAt = Date.now() + 29 * 86_400_000;
        pending = login().catch(() => {
          pending = undefined;
          throw new HostBridgeError('fail_closed', '本机 Gateway 鉴权失败');
        });
      }
      return pending;
    },
  };
  // Install synchronously so queued panic requests wait on this same login.
  return localSession.token().then(() => undefined);
}

export async function buildLocalGatewayHeaders(
  env: NodeJS.ProcessEnv,
  gatewayBase: string,
  opts?: { readonly jsonBody?: boolean },
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  if (opts?.jsonBody) {
    headers['content-type'] = 'application/json';
  }
  const token = env === process.env && localSession?.base === gatewayBase
    ? await localSession.token()
    : env.LEAF_GATEWAY_TOKEN?.trim();
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

function normalizeIpLiteral(raw: string): string | null {
  const stripped = raw.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (!stripped) return null;
  const family = net.isIP(stripped);
  if (family === 4) {
    try {
      const host = new URL(`http://${stripped}/`).hostname.toLowerCase();
      return host === '0.0.0.0' ? null : host;
    } catch {
      return null;
    }
  }
  if (family === 6) {
    try {
      const host = new URL(`http://[${stripped}]/`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      return host === '::' ? null : host;
    } catch {
      return null;
    }
  }
  return null;
}

function isLoopbackGatewayUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || IPV4_LOOPBACK_RE.test(host);
  } catch {
    return false;
  }
}

/**
 * Returns true when `raw` targets a literal IPv4/IPv6 address assigned to one of this host's
 * own network interfaces (e.g. an explicit LAN or Tailscale NIC IP bound via `LEAF_GATEWAY_HOST`).
 * Rejects hostnames (preventing DNS rebinding), unspecified wildcards (`0.0.0.0`/`::`), and remote IPs.
 */
function isLocalInterfaceGatewayUrl(
  raw: string,
  networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const candidateIp = normalizeIpLiteral(parsed.hostname);
    if (!candidateIp) return false;
    const interfaces = networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (!entry?.address) continue;
        if (normalizeIpLiteral(entry.address) === candidateIp) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function isLocalGatewayUrl(
  raw: string,
  networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): boolean {
  return isLoopbackGatewayUrl(raw) || isLocalInterfaceGatewayUrl(raw, networkInterfaces);
}

export function validateCapabilityPatch(
  patch: unknown,
  currentDesktopControl: DesktopControlPolicy,
): {
  readonly desktopControl?: DesktopControlPolicy;
} {
  if (!isObj(patch) || patch.imports !== undefined || patch.switchToPrimaryCli !== undefined) throw new HostBridgeError('fail_closed', '能力设置更新参数格式无效');

  let desktopControl: DesktopControlPolicy | undefined;
  if (patch.desktopControl !== undefined) {
    if (!isObj(patch.desktopControl)) throw new HostBridgeError('fail_closed', '桌面控制策略格式无效');
    let next = { ...currentDesktopControl };
    const { panicHotkey, quickDispatchHotkeyEnabled } = patch.desktopControl;
    if (panicHotkey !== undefined) {
      if (typeof panicHotkey !== 'string' || !panicHotkey.trim()) {
        throw new HostBridgeError('fail_closed', '急停快捷键不能为空');
      }
      next = { ...next, panicHotkey: sanitizeFreeText(panicHotkey.trim()) };
    }
    if (quickDispatchHotkeyEnabled !== undefined) {
      if (typeof quickDispatchHotkeyEnabled !== 'boolean') {
        throw new HostBridgeError('fail_closed', '全局快速派发热键参数无效');
      }
      next = { ...next, quickDispatchHotkeyEnabled };
    }
    desktopControl = next;
  }

  return { desktopControl };
}

function defaultSidecarState(nowIso: string): PersistedDesktopSidecarState {
  return {
    schemaVersion: 1,
    paused: false,
    updatedAt: nowIso,
  };
}

export function backupCorruptJsonFile(
  filePath: string,
  nowMs: number,
  platform: NodeJS.Platform,
  maxBackups = 3,
): { backupPath: string; rawText: string } | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;

  let rawText = '';
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const cap = Math.min(st.size, 512 * 1024);
      if (cap > 0) {
        const buf = Buffer.alloc(cap);
        const bytesRead = fs.readSync(fd, buf, 0, cap, 0);
        rawText = buf.subarray(0, bytesRead).toString('utf8');
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Best-effort inspect before moving corrupt file aside
  }

  const ts = Math.max(0, Math.trunc(Number.isFinite(nowMs) ? nowMs : Date.now()));
  let backupPath = `${filePath}.corrupt.${ts}.bak`;
  let suffix = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = `${filePath}.corrupt.${ts}-${suffix}.bak`;
    suffix += 1;
  }

  try {
    fs.renameSync(filePath, backupPath);
  } catch {
    try {
      fs.copyFileSync(filePath, backupPath);
      fs.unlinkSync(filePath);
    } catch {
      return null;
    }
  }

  if (platform !== 'win32') {
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch {
      // Ignore chmod errors on restricted filesystems
    }
  }

  try {
    const dir = path.dirname(filePath);
    const prefix = `${path.basename(filePath)}.corrupt.`;
    const backups = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.startsWith(prefix) && ent.name.endsWith('.bak'))
      .map((ent) => {
        const full = path.join(dir, ent.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { name: ent.name, full, mtimeMs };
      })
      .sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.name.localeCompare(b.name)));
    const keep = Math.max(1, Math.trunc(maxBackups));
    while (backups.length > keep) {
      const oldest = backups.shift();
      if (oldest) {
        try {
          fs.unlinkSync(oldest.full);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Ignore backup pruning errors
  }

  return { backupPath, rawText };
}

function atomicWritePrivateJson(filePath: string, payload: unknown, platform: NodeJS.Platform): void {
  const violation = findSecretViolation(payload, 'desktopSidecarState');
  if (violation !== null) {
    throw new HostBridgeError('fail_closed', `拒绝向磁盘写入疑似密钥内容：${violation}`);
  }
  writeAtomicPrivateFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { platform });
}

export class DesktopExtendedController {
  readonly statePath: string;
  readonly #opts: DesktopExtendedControllerOptions;
  #gatewayUrlOverride: string | null | undefined = undefined;
  #corruptedStateBackupPath: string | null = null;
  #state: PersistedDesktopSidecarState;
  #bgTaskFileCache: { path: string; mtimeMs: number; size: number; count: number } | null = null;

  constructor(opts: DesktopExtendedControllerOptions) {
    this.#opts = opts;
    this.statePath = opts.statePath;
    this.#state = this.#hydrateState();
  }

  get paused(): boolean {
    return this.#state.paused === true;
  }

  get panicEngaged(): boolean {
    return this.#state.panicEngaged === true;
  }

  get panicEngagedAt(): string | null {
    return typeof this.#state.panicEngagedAt === 'string' ? this.#state.panicEngagedAt : null;
  }

  get panicSource(): PanicSource | null {
    return this.#state.panicSource && VALID_PERSISTED_PANIC_SOURCES.has(this.#state.panicSource)
      ? this.#state.panicSource
      : null;
  }

  get corruptedStateBackupPath(): string | null {
    return this.#corruptedStateBackupPath;
  }

  get windowCraft(): PersistedWindowCraftPreference | undefined {
    return this.#state.windowCraft ? { ...this.#state.windowCraft } : undefined;
  }

  setWindowCraft(patch: PersistedWindowCraftPreference): void {
    const prev = this.#state.windowCraft ?? {};
    const next: PersistedWindowCraftPreference = {
      ...prev,
      ...(typeof patch.fullscreen === 'boolean' ? { fullscreen: patch.fullscreen } : {}),
      ...(typeof patch.focused === 'boolean' ? { focused: patch.focused } : {}),
      ...(patch.appearance === 'light' || patch.appearance === 'dark' ? { appearance: patch.appearance } : {}),
      ...(typeof patch.prefersReducedTransparency === 'boolean'
        ? { prefersReducedTransparency: patch.prefersReducedTransparency }
        : {}),
      ...(typeof patch.prefersReducedMotion === 'boolean'
        ? { prefersReducedMotion: patch.prefersReducedMotion }
        : {}),
      ...(typeof patch.hideOnClose === 'boolean' ? { hideOnClose: patch.hideOnClose } : {}),
    };
    if (
      prev.fullscreen === next.fullscreen &&
      prev.focused === next.focused &&
      prev.appearance === next.appearance &&
      prev.prefersReducedTransparency === next.prefersReducedTransparency &&
      prev.prefersReducedMotion === next.prefersReducedMotion &&
      prev.hideOnClose === next.hideOnClose
    ) {
      return;
    }
    this.#state.windowCraft = next;
    this.#persistState();
  }

  get quickDispatchHotkeyEnabled(): boolean {
    return this.#state.quickDispatchHotkeyEnabled === true;
  }

  setQuickDispatchHotkeyEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if ((this.#state.quickDispatchHotkeyEnabled === true) === next) return;
    this.#state.quickDispatchHotkeyEnabled = next;
    this.#persistState();
  }

  setPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (this.#state.paused === next) return;
    this.#state.paused = next;
    this.#persistState();
  }

  setPanicState(next: { engaged: boolean; engagedAt: string | null; source: PanicSource | null }): void {
    const engaged = Boolean(next.engaged);
    const engagedAt = engaged && typeof next.engagedAt === 'string' ? next.engagedAt : null;
    const source = engaged && next.source && VALID_PERSISTED_PANIC_SOURCES.has(next.source) ? next.source : null;
    if (
      (this.#state.panicEngaged === true) === engaged &&
      (this.#state.panicEngagedAt ?? null) === engagedAt &&
      (this.#state.panicSource ?? null) === source
    ) {
      return;
    }
    this.#state.panicEngaged = engaged;
    this.#state.panicEngagedAt = engagedAt;
    this.#state.panicSource = source;
    this.#persistState();
  }

  setExecutionHold(next: {
    paused: boolean;
    panicEngaged?: boolean;
    panicEngagedAt?: string | null;
    panicSource?: PanicSource | null;
  }): void {
    const nextPaused = Boolean(next.paused);
    let dirty = this.#state.paused !== nextPaused;
    this.#state.paused = nextPaused;
    if (next.panicEngaged !== undefined) {
      const engaged = Boolean(next.panicEngaged);
      const engagedAt = engaged && typeof next.panicEngagedAt === 'string' ? next.panicEngagedAt : null;
      const source =
        engaged && next.panicSource && VALID_PERSISTED_PANIC_SOURCES.has(next.panicSource)
          ? next.panicSource
          : null;
      if (
        (this.#state.panicEngaged === true) !== engaged ||
        (this.#state.panicEngagedAt ?? null) !== engagedAt ||
        (this.#state.panicSource ?? null) !== source
      ) {
        this.#state.panicEngaged = engaged;
        this.#state.panicEngagedAt = engagedAt;
        this.#state.panicSource = source;
        dirty = true;
      }
    }
    if (dirty) {
      this.#persistState();
    }
  }

  setGatewayUrl(url: string | null): void {
    const trimmed = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    this.#gatewayUrlOverride = trimmed ? normalizeGatewayConnectUrl(trimmed) : null;
  }

  getGatewayUrl(): string | null {
    // Once explicitly set (including revoked/unbound via empty/null), never fall back to stale env.
    if (this.#gatewayUrlOverride !== undefined) return this.#gatewayUrlOverride;
    // Only the authenticated Rust handoff owns an isolated binding, including revocation.
    if (this.#opts.env.LEAF_ISOLATED_INSTANCE === '1') return null;
    const base = this.#opts.env.LEAF_GATEWAY_URL?.trim().replace(/\/+$/, '');
    return base ? normalizeGatewayConnectUrl(base) : null;
  }

  async #listActiveActors(gatewayBase: string, timeoutMs = PANIC_GATEWAY_STEP_MAX_MS) {
    const fetchImpl = this.#opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(PANIC_GATEWAY_STEP_MIN_MS, timeoutMs));
    timer.unref?.();
    const agents = new Map<string, { busy: boolean; action: 'interrupt' | 'stop' | null }>();
    const cursors = new Set<string>();
    const url = new URL(`${gatewayBase}/api/agents?activeOnly=1&view=activity`);
    let headers: Record<string, string> = {};
    let error: string | undefined;
    try {
      headers = await buildLocalGatewayHeaders(this.#opts.env, gatewayBase);
      while (true) {
        controller.signal.throwIfAborted();
        const res = await fetchImpl(url.href, { method: 'GET', headers, redirect: 'manual', signal: controller.signal });
        if (!res.ok) {
          error = `http_${res.status}`;
          break;
        }
        const body: unknown = await res.json();
        const rows = Array.isArray(body) ? body : isObj(body) ? body.agents : null;
        if (!Array.isArray(rows)) {
          error = 'invalid_json';
          break;
        }
        for (const row of rows) {
          if (!isObj(row) || typeof row.id !== 'string' || !row.id.trim() || typeof row.status !== 'string') {
            error = 'invalid_actor';
            continue;
          }
          const id = row.id.trim();
          const status = row.status.trim().toLowerCase();
          const kind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
          const isBgTaskActor = kind === 'command' || id.startsWith('bg-') || id.startsWith('bg_');
          const runningBusy =
            ACTIVE_GATEWAY_ACTOR_STATUSES.has(status) ||
            (isBgTaskActor && !TERMINAL_GATEWAY_ACTOR_STATUSES.has(status));
          const waiting = status === 'waiting';
          const busy = runningBusy || waiting;
          const queued = row.hasQueuedInput === 1 || row.hasQueuedInput === true;
          if (!busy && !(status === 'idle' && queued)) continue;
          const coordinator = kind === 'root' || kind === 'project' || id === 'root';
          // Waiting coordinators keep sleep-inhibition & QuitGuard active without issuing
          // a failing /interrupt on panic stop; idle actors with queued input use /interrupt.
          const action: 'interrupt' | 'stop' | null = coordinator
            ? (runningBusy || queued ? 'interrupt' : null)
            : (status === 'idle' ? 'interrupt' : 'stop');
          const prev = agents.get(id);
          if (!prev || (busy && !prev.busy) || (action && !prev.action)) {
            agents.set(id, { busy: busy || Boolean(prev?.busy), action: action ?? prev?.action ?? null });
          }
        }
        if (!isObj(body) || body.more !== true) break;
        const cursor = body.nextCursor;
        if (typeof cursor !== 'string' || !cursor.trim() || cursors.has(cursor)) {
          error = 'invalid_cursor';
          break;
        }
        cursors.add(cursor);
        url.searchParams.set('cursor', cursor);
      }
    } catch (err) {
      error = controller.signal.aborted ? 'timeout' : err instanceof SyntaxError ? 'invalid_json' : 'network_error';
    } finally {
      clearTimeout(timer);
    }
    // Keep already discovered targets for best-effort stop if a later page fails.
    return { agents, headers, error };
  }

  async #countLocalActiveBgTasks(alreadyCountedIds: ReadonlySet<string>): Promise<number> {
    const candidates: string[] = [];
    const pushCandidate = (candidate: string | undefined) => {
      const trimmed = candidate?.trim();
      if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
    };
    pushCandidate(this.#opts.env.LEAF_BG_TASKS_STATE_FILE);
    const execdSock = this.#opts.env.LEAF_EXECD_SOCK?.trim();
    if (execdSock && !isWindowsNamedPipe(execdSock)) {
      pushCandidate(`${execdSock}.bg-tasks.json`);
    }
    const envDataDir = this.#opts.env.LEAF_DATA_DIR?.trim();
    if (envDataDir) {
      pushCandidate(path.join(envDataDir, 'execd.sock.bg-tasks.json'));
    }
    pushCandidate(path.join(path.dirname(this.statePath), 'execd.sock.bg-tasks.json'));

    for (const filePath of candidates) {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch {
        continue;
      }
      const cached = this.#bgTaskFileCache;
      if (cached && cached.path === filePath && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.count;
      }
      let raw: string;
      try { raw = await fs.promises.readFile(filePath, 'utf8'); } catch { continue; }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isObj(parsed) || parsed.version !== 1 || !Array.isArray(parsed.tasks)) continue;
        if (typeof parsed.daemonPid === 'number' && parsed.daemonPid > 1 && !isProcessAlivePid(parsed.daemonPid)) {
          continue;
        }
        const seen = new Set<string>();
        for (const item of parsed.tasks) {
          if (!isObj(item) || item.state !== 'active' || typeof item.taskId !== 'string') continue;
          const taskId = item.taskId.trim();
          if (!taskId || alreadyCountedIds.has(taskId) || seen.has(taskId)) continue;
          seen.add(taskId);
        }
        const count = seen.size;
        this.#bgTaskFileCache = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, count };
        return count;
      } catch {
        continue;
      }
    }
    return 0;
  }

  /**
   * Queries live local Gateway actors (including `waiting` actors and active `bg-*`
   * background tasks) to count busy turns & background jobs while explicitly distinguishing
   * unknown/unreachable states from a verified 0.
   */
  async probeGatewayBusyActors(): Promise<
    { status: 'ok'; busy: number } | { status: 'unknown'; reason: string } | { status: 'unbound' }
  > {
    const gatewayBase = this.getGatewayUrl();
    if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return { status: 'unbound' };
    const { agents, error } = await this.#listActiveActors(gatewayBase);
    if (error) return { status: 'unknown', reason: error };
    const countedIds = new Set<string>();
    for (const [id, actor] of agents) {
      if (actor.busy) countedIds.add(id);
    }
    const localBgCount = await this.#countLocalActiveBgTasks(countedIds);
    return { status: 'ok', busy: countedIds.size + localBgCount };
  }

  /**
   * Aborts active turns and background workers/commands on the bound local loopback Gateway:
   * - Idle actors with queued input and active persistent coordinators (`root` / `project`) receive `POST /api/agents/:id/interrupt`
   *   so their active LLM/CLI turn & tool calls abort without marking the actor permanently `killed`.
   * - Active or waiting workers & background commands (`worker` / `command`) receive
   *   `POST /api/agents/:id/stop` so both active turns and child commands terminate immediately.
   * Always bounded inside `PANIC_RPC_TIMEOUT_MS` and never throws.
   */
  async abortLocalGatewayActiveTurns(
    reason: string,
    requestedAt?: number,
    reconcile = false,
    deadlinePerfMs?: number,
  ): Promise<LocalGatewayAbortResult> {
    const gatewayBase = this.getGatewayUrl();
    if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) {
      return {
        status: 'unbound',
        attempted: 0,
        aborted: 0,
        failed: 0,
        interruptedCoordinatorIds: [],
        stoppedWorkerIds: [],
      };
    }
    const fetchImpl = this.#opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const { agents, headers: listHeaders, error } = await this.#listActiveActors(
      gatewayBase,
      computePanicStepTimeoutMs(deadlinePerfMs),
    );
    const targets = Array.from(agents)
      .filter((entry): entry is [string, { busy: boolean; action: 'interrupt' | 'stop' }] => entry[1].action !== null)
      .map(([id, { action }]) => ({ id, action: reconcile ? 'interrupt' : action }));

    if (targets.length === 0) {
      return {
        status: error ? 'unreachable' : 'ok',
        listError: error,
        attempted: 0,
        aborted: 0,
        failed: 0,
        interruptedCoordinatorIds: [],
        stoppedWorkerIds: [],
      };
    }

    const cleanReason = reason.trim() || 'panic_stop';
    const stopController = new AbortController();
    const stopTimer = setTimeout(() => stopController.abort(), computePanicStepTimeoutMs(deadlinePerfMs));
    stopTimer.unref?.();
    const bodyJson = JSON.stringify({ reason: cleanReason, requestedAt });
    const interruptedCoordinatorIds: string[] = [];
    const stoppedWorkerIds: string[] = [];
    let aborted = 0;
    let cancelledQueued = 0;
    let failed = 0;
    try {
      // Use the same session for the entire panic operation, even if the runtime restarts.
      const headers = { ...listHeaders, 'content-type': 'application/json' };
      await Promise.all(
        targets.map(async (target) => {
          try {
            const res = await fetchImpl(
              `${gatewayBase}/api/agents/${encodeURIComponent(target.id)}/${target.action}`,
              {
                method: 'POST',
                headers,
                body: bodyJson,
                redirect: 'manual',
                signal: stopController.signal,
              },
            );
            if (target.action === 'interrupt' && res.ok) {
              const result: unknown = await res.json();
              if (!isObj(result) || result.ok !== true) {
                failed += 1;
                return;
              }
              const data = isObj(result.data) ? result.data : null;
              if (data?.interrupted === false && result.nodeCancelled !== true) {
                if (data.reason !== 'cancelled' || !(Number(data.cancelled) > 0)) {
                  failed += 1;
                  return;
                }
                cancelledQueued += 1;
              }
              interruptedCoordinatorIds.push(target.id);
            } else if (target.action === 'stop' && (res.ok || res.status === 404)) {
              stoppedWorkerIds.push(target.id);
            } else {
              failed += 1;
              return;
            }
            aborted += 1;
          } catch {
            failed += 1;
          }
        }),
      );
    } finally {
      clearTimeout(stopTimer);
    }

    return {
      status: error ? 'incomplete' : 'ok',
      listError: error,
      attempted: targets.length,
      aborted,
      cancelledQueued,
      failed,
      interruptedCoordinatorIds,
      stoppedWorkerIds,
    };
  }

  /**
   * Engages the local Gateway execution hold (`desktop.panicEngaged = true`), aborts active
   * turns once, then persists the Kernel drain gate as a local execution hold. The settings
   * latch blocks new local dispatch while the bounded actor abort completes, and the final
   * gate write avoids a duplicate synthetic interrupt for turns already being stopped.
   */
  async engagePanicAndAbortLocalGateway(
    reason: string,
    engagedAt: string | null,
    requestedAt?: number,
    reconcile = false,
  ): Promise<LocalGatewayAbortResult> {
    const gatewayBase = this.getGatewayUrl();
    if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) {
      return {
        status: 'unbound',
        attempted: 0,
        aborted: 0,
        failed: 0,
        interruptedCoordinatorIds: [],
        stoppedWorkerIds: [],
      };
    }
    const deadlinePerfMs = performance.now() + PANIC_GATEWAY_TOTAL_BUDGET_MS;
    const fetchImpl = this.#opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const gateController = new AbortController();
    const gateTimer = setTimeout(() => gateController.abort(), computePanicStepTimeoutMs(deadlinePerfMs));
    gateTimer.unref?.();
    let headers: Record<string, string>;
    let gateError: string | undefined;
    try {
      headers = await buildLocalGatewayHeaders(this.#opts.env, gatewayBase, { jsonBody: true });
      const settingsRes = await fetchImpl(`${gatewayBase}/api/settings`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          settings: {
            'desktop.panicEngaged': true,
            'desktop.panicEngagedAt': engagedAt ?? new Date(this.#opts.now()).toISOString(),
          },
        }),
        redirect: 'manual',
        signal: gateController.signal,
      });
      if (!settingsRes.ok && settingsRes.status !== 404) {
        gateError = `http_${settingsRes.status}`;
      }
    } catch {
      return {
        status: 'unreachable',
        listError: gateController.signal.aborted ? 'timeout' : 'network_error',
        attempted: 0,
        aborted: 0,
        failed: 0,
        interruptedCoordinatorIds: [],
        stoppedWorkerIds: [],
      };
    } finally {
      clearTimeout(gateTimer);
    }

    const abortRes = await this.abortLocalGatewayActiveTurns(reason, requestedAt, reconcile, deadlinePerfMs);
    // Abort the actors first so the durable execution gate below does not emit a second
    // synthetic interrupt for the same active turns. The settings latch was written above,
    // so new local turns remain blocked while this bounded transition completes.
    const drainController = new AbortController();
    const drainTimer = setTimeout(() => drainController.abort(), computePanicStepTimeoutMs(deadlinePerfMs));
    drainTimer.unref?.();
    try {
      const drainRes = await fetchImpl(`${gatewayBase}/api/desktop/update-drain`, {
        method: 'PUT',
        headers,
        // Keep this as an execution hold instead of a second panic transition. The durable
        // settings latch above records the panic, while this route blocks new claims without
        // emitting another actor interrupt for the same turn.
        body: JSON.stringify({ draining: true, reason: 'node_paused' }),
        redirect: 'manual',
        signal: drainController.signal,
      });
      if (!drainRes.ok && drainRes.status !== 404 && !gateError) {
        gateError = `http_${drainRes.status}`;
      }
    } catch {
      if (!gateError) {
        gateError = drainController.signal.aborted ? 'timeout' : 'network_error';
      }
    } finally {
      clearTimeout(drainTimer);
    }
    if (gateError && abortRes.status === 'ok') {
      return {
        ...abortRes,
        status: abortRes.attempted > 0 ? 'incomplete' : 'unreachable',
        listError: gateError,
      };
    }
    return abortRes;
  }

  /**
   * Best-effort read of `desktop.paused` and `desktop.panicEngaged` from the bound local
   * loopback Gateway `/api/settings` so sidecar crash/restart restores the authoritative hold state.
   */
  async readLocalGatewayExecutionState(): Promise<LocalGatewayExecutionState | null> {
    const gatewayBase = this.getGatewayUrl();
    if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return null;
    const fetchImpl = this.#opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 500);
    timer.unref?.();
    try {
      const res = await fetchImpl(`${gatewayBase}/api/settings`, {
        method: 'GET',
        headers: await buildLocalGatewayHeaders(this.#opts.env, gatewayBase),
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const payload = (await res.json().catch(() => null)) as unknown;
      if (!isObj(payload) || payload.ok === false || !isObj(payload.settings)) return null;
      const rawPaused = payload.settings['desktop.paused'];
      const rawPanic = payload.settings['desktop.panicEngaged'];
      const rawPanicAt = payload.settings['desktop.panicEngagedAt'];
      return {
        paused: typeof rawPaused === 'boolean' ? rawPaused : null,
        panicEngaged: typeof rawPanic === 'boolean' ? rawPanic : null,
        panicEngagedAt: typeof rawPanicAt === 'string' && rawPanicAt.trim() ? rawPanicAt : null,
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** With no change, read the software update gate without touching pause or panic. */
  async requestLocalGatewayDrain(
    change?: { draining: boolean; reason: string },
    signal?: AbortSignal,
  ): Promise<{ draining: boolean; activeTurnCount?: number } | null> {
    const gatewayBase = this.getGatewayUrl();
    if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return null;
    const fetchImpl = this.#opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    // Leave room for a second cancel attempt inside the shell's 1s drain RPC.
    const cancel = change?.reason === 'update_drain' && !change.draining;
    const timeout = AbortSignal.timeout(cancel ? 350 : 1_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const headers = await buildLocalGatewayHeaders(this.#opts.env, gatewayBase, { jsonBody: !!change });
      if (requestSignal.aborted || this.getGatewayUrl() !== gatewayBase) return null;
      const res = await fetchImpl(`${gatewayBase}/api/desktop/update-drain`, {
        method: change ? 'PUT' : 'GET',
        headers,
        body: change ? JSON.stringify(change) : undefined,
        redirect: 'manual',
        signal: requestSignal,
      });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const payload = (await res.json().catch(() => null)) as unknown;
      if (!isObj(payload) || payload.ok !== true || typeof payload.draining !== 'boolean') return null;
      const activeTurnCount =
        typeof payload.activeTurnCount === 'number' && Number.isFinite(payload.activeTurnCount)
          ? Math.max(0, Math.floor(payload.activeTurnCount))
          : undefined;
      return {
        draining: payload.draining,
        ...(activeTurnCount !== undefined ? { activeTurnCount } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Best-effort sync of `desktop.paused` (and optional panic clear/latch) to `/api/settings`
   * followed by live `runner-inline-1` execution pause gate sync on `/api/desktop/update-drain`.
   */
  async syncExecutionHoldToLocalGateway(opts: {
    paused?: boolean;
    panicEngaged?: boolean;
    panicEngagedAt?: string | null;
    effectiveHoldReason?: 'panic_stop' | 'node_paused';
  }): Promise<boolean> {
    const gatewayBase = this.getGatewayUrl();
    if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return false;
    const settingsPatch: Record<string, unknown> = {};
    if (opts.paused !== undefined) settingsPatch['desktop.paused'] = opts.paused;
    if (opts.panicEngaged !== undefined) {
      settingsPatch['desktop.panicEngaged'] = opts.panicEngaged;
      settingsPatch['desktop.panicEngagedAt'] = opts.panicEngaged ? (opts.panicEngagedAt ?? null) : null;
    }
    const fetchImpl = this.#opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    let settingsReachable = true;
    let settingsOk = true;
    if (Object.keys(settingsPatch).length > 0) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_000);
      timer.unref?.();
      try {
        const res = await fetchImpl(`${gatewayBase}/api/settings`, {
          method: 'PUT',
          headers: await buildLocalGatewayHeaders(this.#opts.env, gatewayBase, { jsonBody: true }),
          body: JSON.stringify({ settings: settingsPatch }),
          redirect: 'manual',
          signal: controller.signal,
        });
        settingsOk = res.ok;
      } catch {
        settingsReachable = false;
        settingsOk = false;
      } finally {
        clearTimeout(timer);
      }
    }
    if (!settingsReachable) return false;
    await this.requestLocalGatewayDrain({
      draining: opts.effectiveHoldReason !== undefined,
      reason: opts.effectiveHoldReason ?? 'desktop_execution_gate',
    });
    return settingsOk;
  }

  #hydrateState(): PersistedDesktopSidecarState {
    const fallback = defaultSidecarState(new Date(this.#opts.now()).toISOString());
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.statePath);
    } catch {
      return fallback;
    }
    if (st.isSymbolicLink() || !st.isFile()) return fallback;

    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as unknown;
      if (!isObj(raw) || raw.schemaVersion !== 1) {
        throw new Error('Invalid desktop-sidecar-state.json schema');
      }
      let windowCraft: PersistedWindowCraftPreference | undefined;
      if (isObj(raw.windowCraft)) {
        const wc: PersistedWindowCraftPreference = {
          ...(typeof raw.windowCraft.fullscreen === 'boolean' ? { fullscreen: raw.windowCraft.fullscreen } : {}),
          ...(typeof raw.windowCraft.focused === 'boolean' ? { focused: raw.windowCraft.focused } : {}),
          ...(raw.windowCraft.appearance === 'light' || raw.windowCraft.appearance === 'dark'
            ? { appearance: raw.windowCraft.appearance }
            : {}),
          ...(typeof raw.windowCraft.prefersReducedTransparency === 'boolean'
            ? { prefersReducedTransparency: raw.windowCraft.prefersReducedTransparency }
            : {}),
          ...(typeof raw.windowCraft.prefersReducedMotion === 'boolean'
            ? { prefersReducedMotion: raw.windowCraft.prefersReducedMotion }
            : {}),
          ...(typeof raw.windowCraft.hideOnClose === 'boolean' ? { hideOnClose: raw.windowCraft.hideOnClose } : {}),
        };
        if (Object.keys(wc).length > 0) windowCraft = wc;
      }
      const panicEngaged = raw.panicEngaged === true;
      const panicEngagedAt =
        panicEngaged && typeof raw.panicEngagedAt === 'string' && raw.panicEngagedAt.trim()
          ? raw.panicEngagedAt.trim()
          : null;
      const panicSource =
        panicEngaged && typeof raw.panicSource === 'string' && VALID_PERSISTED_PANIC_SOURCES.has(raw.panicSource as PanicSource)
          ? (raw.panicSource as PanicSource)
          : null;
      return {
        schemaVersion: 1,
        paused: raw.paused === true,
        ...(panicEngaged
          ? { panicEngaged: true, panicEngagedAt, panicSource }
          : raw.panicEngaged === false
            ? { panicEngaged: false, panicEngagedAt: null, panicSource: null }
            : {}),
        quickDispatchHotkeyEnabled: raw.quickDispatchHotkeyEnabled === true,
        ...(windowCraft !== undefined ? { windowCraft } : {}),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : fallback.updatedAt,
      };
    } catch {
      const backed = backupCorruptJsonFile(this.statePath, this.#opts.now(), this.#opts.platform);
      this.#corruptedStateBackupPath = backed?.backupPath ?? null;
      return fallback;
    }
  }

  #persistState(): void {
    this.#state.updatedAt = new Date(this.#opts.now()).toISOString();
    atomicWritePrivateJson(this.statePath, this.#state, this.#opts.platform);
  }
}

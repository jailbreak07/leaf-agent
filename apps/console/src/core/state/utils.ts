/** Shared Layer-0 pure helpers (record/value narrowing, errors, abort checks, DOM/set/URL guards). */
export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Optional wire fields can be absent. Preserve explicit nulls, false and zero. */
export function definedFields<T extends object>(fields: T): Partial<T> {
  const result: Partial<T> = {};
  for (const key in fields)
    if (Object.hasOwn(fields, key) && fields[key] !== undefined)
      result[key] = fields[key];
  return result;
}

export function pickString(...values: unknown[]): string | undefined {
  for (const v of values)
    if (typeof v === "string") {
      const t = v.trim();
      if (t) return t;
    }
  return undefined;
}
export function pickNullableString(
  ...values: unknown[]
): string | null | undefined {
  for (const v of values) {
    if (v === null) return null;
    if (typeof v === "string") {
      const t = v.trim();
      if (t) return t;
    }
  }
  return undefined;
}
export function pickNumber(...values: unknown[]): number | undefined {
  for (const v of values)
    if (typeof v === "number" && Number.isFinite(v)) return v;
  return undefined;
}

const CJK_RE = /[\u4e00-\u9fff]/,
  ZH_ERR = {
    FORBIDDEN: "权限不足，当前会话无法执行该操作",
    PERMISSION_DENIED: "权限不足，当前会话无法执行该操作",
    PASSPHRASE_REQUIRED: "开启局域网配对前，请先设置访问口令",
    INVALID_PASSPHRASE: "访问口令格式不符合要求，请检查长度与字符",
    INVALID_PAIRING_CODE: "配对码无效或已过期，请重新生成后再试",
    NODE_ID_CONFLICT: "该节点 ID 已被注册，请更换名称后重试",
    NODE_ACTIVE: "节点当前仍在线，请先断开或吊销凭证后再移除",
    CREDENTIAL_ACTIVE: "请先吊销该节点的有效凭证，再执行移除操作",
    ACTIVE_LEASES: "节点仍有执行中的任务，暂无法移除",
    PAYLOAD_TOO_LARGE: "提交的内容或文件过大，请缩小后重试",
    NOT_FOUND: "请求的资源不存在或已被移除",
    CONFLICT: "数据状态冲突，请刷新后重试",
    SERVICE_UNAVAILABLE: "服务暂时不可用，请稍后重试",
    KERNEL_ERROR: "服务处理失败，请稍后重试",
    INTERNAL_ERROR: "服务内部错误，请稍后重试",
  } as const;
export function errorMessage(err: unknown, fallback: string): string {
  // Desktop commands may reject with a string or a plain object.
  const data = asRecord(err);
  const msg = pickString(data?.message, err) ?? "";
  if (CJK_RE.test(msg)) return msg;
  const code = pickString(data?.code) ?? "";
  const status = pickNumber(data?.status) ?? Number(/^http_([45]\d\d)$/.exec(code)?.[1]);
  if (code === "RATE_LIMITED" || status === 429 || /too many failed/i.test(msg)) {
    const delay = pickNumber(data?.retryAfterMs);
    return delay && delay > 0
      ? `尝试次数过多，请 ${Math.max(1, Math.ceil(delay / 1000))} 秒后再试`
      : "尝试次数过多，请稍后再试";
  }
  if (asRecord(data?.details)?.kind === "no_passphrase")
    return "服务端尚未配置访问口令，请先配置口令后重试";
  if (Object.hasOwn(ZH_ERR, code)) return ZH_ERR[code as keyof typeof ZH_ERR];
  if (/missing credentials/i.test(msg)) return "请输入访问口令";
  if (/sign in required/i.test(msg)) return "请先登录后继续";
  if (code === "signin" || /invalid credentials/i.test(msg))
    return "访问口令错误，请检查是否包含多余空格或已更新口令";
  if (code === "UNAUTHORIZED" || status === 401)
    return CJK_RE.test(fallback) ? fallback : "登录状态已失效，请重新登录";
  if (status === 403) return ZH_ERR.FORBIDDEN;
  if (status === 404) return ZH_ERR.NOT_FOUND;
  if (status === 409) return ZH_ERR.CONFLICT;
  if (status === 413) return ZH_ERR.PAYLOAD_TOO_LARGE;
  if (!code || code.startsWith("http_")) {
    if (status >= 500 && status < 600) return "服务暂时无响应，请稍后重试";
    if (status >= 400 && status < 500) return "请求未能完成，请刷新后重试";
  }
  if (/^(?:failed to fetch|load failed|networkerror|network request failed)\b/i.test(msg))
    return "网络连接中断，请稍后重试";
  return fallback;
}
export function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}
export const isAbortError = (err: unknown): boolean =>
  err instanceof Error && err.name === "AbortError";

/** Bound even requests that ignore AbortSignal. Promise.race also observes late rejections. */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  cancel?: () => void,
): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal.reason ?? createAbortError());
      cancel?.();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([promise, aborted]);
    if (signal.aborted) throw signal.reason ?? createAbortError();
    return result;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).closest !== "function")
    return false;
  const el = target as HTMLElement;
  return Boolean(
    el.isContentEditable ||
      el.closest(
        "input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']",
      ),
  );
}
export const isImeComposing = (e: {
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { key?: string; isComposing?: boolean; keyCode?: number };
}): boolean =>
  Boolean(
    e.isComposing ||
      e.nativeEvent?.isComposing ||
      e.keyCode === 229 ||
      e.nativeEvent?.keyCode === 229 ||
      e.key === "Process" ||
      e.nativeEvent?.key === "Process",
  );

const OPEN_MODAL_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';
const CMD_K_PASSTHROUGH =
  '[data-collaboration-drawer], [data-chat-overlay="true"]';
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), iframe, object[data], summary';

export function listenWindow<K extends keyof WindowEventMap>(
  type: K,
  handler: (event: WindowEventMap[K]) => void,
  capture = false,
): () => void {
  window.addEventListener(type, handler, capture);
  return () => window.removeEventListener(type, handler, capture);
}
export function hasOpenNativeDialog(
  exclude?: string | Element | null,
): boolean {
  if (typeof document === "undefined") return false;
  if (!exclude) return !!document.querySelector(OPEN_MODAL_SELECTOR);
  return [...document.querySelectorAll(OPEN_MODAL_SELECTOR)].some((el) =>
    typeof exclude === "string" ? !el.matches(exclude) : !el.contains(exclude),
  );
}
export const hasModalBlockingCmdK = (allowPaletteOrQuick = false): boolean =>
  hasOpenNativeDialog(
    allowPaletteOrQuick
      ? `[data-dialog-kind="command-palette"], [data-dialog-kind="quick-dispatch"], ${CMD_K_PASSTHROUGH}`
      : CMD_K_PASSTHROUGH,
  );
export function handleCmdKKeyDown(
  e: globalThis.KeyboardEvent,
  paletteOpen: boolean,
  onToggle: () => void,
  enabled = true,
): boolean {
  if (
    !enabled ||
    !(e.metaKey || e.ctrlKey) ||
    e.key.toLowerCase() !== "k" ||
    e.shiftKey ||
    e.altKey ||
    hasModalBlockingCmdK(paletteOpen)
  )
    return false;
  e.preventDefault();
  onToggle();
  return true;
}
export function nextFocusIndex(
  e: KeyboardEvent,
  index: number,
  count: number,
  axis: "vertical" | "horizontal" | "both" = "vertical",
): number {
  if (
    !count ||
    e.defaultPrevented ||
    e.isComposing ||
    e.altKey ||
    e.ctrlKey ||
    e.metaKey
  )
    return -1;
  const step =
    (axis !== "horizontal" && e.key === "ArrowDown") ||
    (axis !== "vertical" && e.key === "ArrowRight")
      ? 1
      : (axis !== "horizontal" && e.key === "ArrowUp") ||
          (axis !== "vertical" && e.key === "ArrowLeft")
        ? -1
        : 0;
  if (!step && e.key !== "Home" && e.key !== "End") return -1;
  e.preventDefault();
  return step
    ? (index + step + count) % count
    : e.key === "Home"
      ? 0
      : count - 1;
}
export function rovingTabKey(
  e: { nativeEvent: KeyboardEvent; currentTarget: HTMLElement },
  index: number,
  count: number,
  pick: (next: number) => void,
  role = "tab",
): void {
  const next = nextFocusIndex(e.nativeEvent, index, count, "horizontal");
  if (next >= 0) {
    pick(next);
    e.currentTarget
      .querySelectorAll<HTMLElement>(`[role="${role}"]`)
      [next]?.focus();
  }
}
export function focusableItems(container: HTMLElement) {
  return [
    ...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ].filter((el) => {
    if (el.tabIndex < 0 || el.matches(":disabled")) return false;
    for (
      let cur: HTMLElement | null = el;
      cur && cur !== container;
      cur = cur.parentElement
    ) {
      if (
        cur.hidden ||
        cur.getAttribute("aria-hidden") === "true" ||
        cur.hasAttribute("inert")
      )
        return false;
      if (typeof getComputedStyle === "function") {
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
      }
    }
    return true;
  });
}
export function trapTabFocus(
  container: HTMLElement | null,
  event: KeyboardEvent,
): void {
  if (event.key !== "Tab" || !container) return;
  const items = focusableItems(container);
  if (items.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }
  const first = items[0]!,
    last = items[items.length - 1]!,
    active = document.activeElement as HTMLElement | null;
  if (!active || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && (active === first || active === container)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}
export function toggleSetItem<T>(prev: ReadonlySet<T>, key: T): Set<T> {
  const next = new Set(prev);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

const isSafeRelativePath = (t: string) =>
  t.startsWith("/") && !t.startsWith("//") && !t.startsWith("/\\");
export function isSafeOpenUrl(
  url: string | null | undefined,
  allowSameOriginBlob = false,
): url is string {
  const t = url?.trim() ?? "";
  if (!t) return false;
  return t.startsWith("/")
    ? isSafeRelativePath(t)
    : /^https?:\/\//i.test(t) ||
        (allowSameOriginBlob &&
          /^blob:https?:\/\//i.test(t) &&
          isSameOriginUrl(t.slice(5)));
}
export function isSameOriginUrl(url: string, origin?: string): boolean {
  const t = typeof url === "string" ? url.trim() : "";
  if (!t) return false;
  if (t.startsWith("/")) return isSafeRelativePath(t);
  const hostOrigin =
    origin ?? (typeof location !== "undefined" ? location.origin : "");
  if (!hostOrigin || hostOrigin === "null") return false;
  try {
    const p = new URL(t);
    return (
      (p.protocol === "http:" || p.protocol === "https:") &&
      p.origin === hostOrigin
    );
  } catch {
    return false;
  }
}
function normalizeApiBase(raw: string | undefined): string {
  const cleaned = (raw ?? "").trim().replace(/\/+$/, "");
  if (!cleaned) return "";
  if (cleaned.startsWith("/"))
    return isSafeRelativePath(cleaned) ? cleaned : "";
  try {
    const p = new URL(cleaned);
    return (p.protocol === "http:" || p.protocol === "https:") &&
      !p.search &&
      !p.hash
      ? cleaned
      : "";
  } catch {
    return "";
  }
}
export function getApiBase(): string {
  const fromMeta =
    typeof document !== "undefined"
      ? document
          .querySelector<HTMLMetaElement>('meta[name="leaf-api-base"]')
          ?.content?.trim()
      : "";
  if (fromMeta) return normalizeApiBase(fromMeta);
  const rawEnv: unknown =
    typeof import.meta.env === "object" && import.meta.env
      ? import.meta.env.VITE_API_BASE
      : "";
  return typeof rawEnv === "string" && rawEnv.trim()
    ? normalizeApiBase(rawEnv)
    : "";
}
export const resolveApiUrl = (path: string): string =>
  /^https?:\/\//i.test(path)
    ? path
    : `${getApiBase()}${path.startsWith("/") ? path : `/${path}`}`;
export const LOOPBACK_HOST_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;

export function createListeners<T extends unknown[] = []>() {
  const set = new Set<(...args: T) => void>();
  return {
    subscribe: (fn: (...args: T) => void): (() => void) => {
      set.add(fn);
      return () => {
        set.delete(fn);
      };
    },
    emit: (...args: T): void => {
      for (const fn of set) fn(...args);
    },
  };
}
export function isLoopbackApiTarget(path = "/api/sync/stream"): boolean {
  try {
    const base =
      typeof window !== "undefined" &&
      window.location?.href &&
      /^https?:$/i.test(window.location.protocol)
        ? window.location.href
        : undefined;
    const p = base
      ? new URL(resolveApiUrl(path), base)
      : new URL(resolveApiUrl(path));
    return (
      (p.protocol === "http:" || p.protocol === "https:") &&
      LOOPBACK_HOST_RE.test(p.hostname)
    );
  } catch {
    return false;
  }
}
export function resolveApiPathUrl(url: string): string {
  const t = url.trim();
  if (!t.startsWith("/api/")) return url;
  try {
    return new URL(t, "http://leaf.invalid").pathname.startsWith("/api/")
      ? resolveApiUrl(t)
      : url;
  } catch {
    return url;
  }
}
export function parseConfiguredApiBase(): {
  origin: string;
  basePath: string;
} | null {
  const base = getApiBase();
  if (!base) return null;
  try {
    const hostHref =
      typeof location !== "undefined" &&
      (location.protocol === "http:" || location.protocol === "https:")
        ? location.href
        : undefined;
    const parsed = base.startsWith("/")
      ? new URL(base, hostHref ?? "http://leaf.invalid")
      : new URL(base);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
    return {
      origin: base.startsWith("/") && !hostHref ? "" : parsed.origin,
      basePath: parsed.pathname.replace(/\/+$/, ""),
    };
  } catch {
    return null;
  }
}
export function isTrustedApiUrl(url: string, origin?: string): boolean {
  if (isSameOriginUrl(url, origin)) return true;
  const t = typeof url === "string" ? url.trim() : "",
    api = t && !t.startsWith("/") ? parseConfiguredApiBase() : null;
  if (!api?.origin) return false;
  try {
    const p = new URL(t),
      pathOk =
        !api.basePath ||
        p.pathname === api.basePath ||
        p.pathname.startsWith(`${api.basePath}/`);
    return (
      (p.protocol === "http:" || p.protocol === "https:") &&
      p.origin === api.origin &&
      pathOk
    );
  } catch {
    return false;
  }
}
export function isTrustedDeliverableUrl(
  url: string | null | undefined,
  origin?: string,
): boolean {
  const t = typeof url === "string" ? url.trim() : "";
  if (!t || t.startsWith("//") || t.startsWith("/\\")) return false;
  const basePath = parseConfiguredApiBase()?.basePath ?? "",
    prefixed = `${basePath}/api/deliverables/`;
  const ok = (pathname: string) =>
    pathname.startsWith("/api/deliverables/") ||
    (Boolean(basePath) && pathname.startsWith(prefixed));
  try {
    return t.startsWith("/")
      ? ok(new URL(t, "http://leaf.invalid").pathname)
      : isTrustedApiUrl(t, origin) && ok(new URL(t).pathname);
  } catch {
    return false;
  }
}

/** Only the standalone host receives the source issue. Keep preview and download URLs file-scoped. */
export const standaloneDeliverableUrl = (
  url: string,
  issueId?: string | null,
): string =>
  url.replace(
    /^([^?#]*\/api\/deliverables\/[^/?#]+\/\d+\/page)(?:\?([^#]*))?(?=#|$)/,
    (_, page, query) => {
      const params = new URLSearchParams(query);
      params.set("standalone", "1");
      if (issueId) params.set("issueId", issueId);
      else params.delete("issueId");
      const skin = typeof document !== "undefined" ? document.documentElement.dataset.skin : null;
      if (skin === "linen" || skin === "slate" || skin === "iris") params.set("skin", skin);
      else params.delete("skin");
      return `${page}?${params}`;
    },
  );

export const resolveApiFetchCredentials = (
  url: string,
  origin?: string,
): RequestCredentials =>
  isSameOriginUrl(url, origin)
    ? "same-origin"
    : isTrustedApiUrl(url, origin)
      ? "include"
      : "omit";

export function readRawUpdatedAt(raw: unknown): number {
  const rec = asRecord(raw),
    nested = asRecord(rec?.issue);
  return rec
    ? (pickNumber(
        rec.updatedAt,
        rec.updated_at,
        nested?.updatedAt,
        nested?.updated_at,
      ) ?? 0)
    : 0;
}
export function isRawIssueFreshForSummary(
  raw: unknown,
  summary:
    | { updatedAt?: number; title?: string; status?: string; state?: string }
    | undefined,
): boolean {
  const ts = readRawUpdatedAt(raw);
  if (!summary?.updatedAt || ts <= 0 || ts < summary.updatedAt) return false;
  const rec = asRecord(raw),
    src = asRecord(rec?.issue) ?? rec,
    rawTitle = pickString(src?.title);
  if (summary.title && rawTitle && rawTitle !== summary.title) return false;
  const rawStatus = pickString(src?.status, src?.state),
    sumStatus = pickString(summary.status, summary.state);
  return !sumStatus || !rawStatus || rawStatus === sumStatus;
}
export const actorStatusLine = (
  actor: { statusLine?: unknown } | null | undefined,
): string =>
  typeof actor?.statusLine === "string" ? actor.statusLine.trim() : "";

export function extractStringList(...lists: unknown[]): string[] {
  const out: string[] = [],
    seen = new Set<string>();
  for (const list of lists)
    if (Array.isArray(list)) {
      for (const item of list)
        if (typeof item === "string") {
          const t = item.trim();
          if (t && !seen.has(t)) {
            seen.add(t);
            out.push(t);
          }
        }
    }
  return out;
}
export function subscribeByKey<T>(
  groups: Map<string, Set<T>>,
  key: string,
  listener: T,
): () => void {
  let group = groups.get(key);
  if (!group) groups.set(key, (group = new Set()));
  group.add(listener);
  return () => {
    group.delete(listener);
    if (group.size === 0) groups.delete(key);
  };
}
export const cx = (
  ...parts: Array<string | false | null | undefined>
): string => parts.filter(Boolean).join(" ");
export const positiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;

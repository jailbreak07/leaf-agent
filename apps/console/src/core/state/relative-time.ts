const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const pad2 = (n: number) => String(n).padStart(2, "0");
const validTimestamp = (ts: number | null | undefined): ts is number =>
  typeof ts === "number" && ts > 0 && ts <= 8.64e15; // JavaScript Date range

export const localDayStart = (ts: number) => new Date(ts).setHours(0, 0, 0, 0);

function shortDate(d: Date, today: Date): string {
  const year = d.getFullYear() === today.getFullYear() ? "" : `${d.getFullYear()}-`;
  return `${year}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Compact Chinese relative time: 刚刚 / 5 分钟前 / 3 小时前 / 2 天前 / 12-06. */
export function formatRelativeTime(ts: number | null | undefined, now: number = Date.now()): string {
  if (!validTimestamp(ts)) return "";
  const diff = Math.max(0, now - ts);
  if (diff < MINUTE) return "刚刚";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} 天前`;
  return shortDate(new Date(ts), new Date(now));
}

/** Label the first timeline item of each local day. */
export function formatDayLabel(ts: number, now: number = Date.now(), previousTs?: number): string {
  if (!validTimestamp(ts)) return "";
  if (validTimestamp(previousTs) && localDayStart(previousTs) === localDayStart(ts)) return "";
  const d = new Date(ts), today = new Date(now);
  const sameYear = d.getFullYear() === today.getFullYear();
  if (sameYear) {
    if (d.toDateString() === today.toDateString()) return "今天";
    today.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return "昨天";
  }
  const week = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()];
  return `${sameYear ? "" : `${d.getFullYear()}年`}${d.getMonth() + 1}月${pad2(d.getDate())}日 ${week}`;
}

/** Show the local date outside today and the year outside this year. */
export function formatLocalTime(ts: number | null | undefined, now: number = Date.now(), options?: { alwaysDate?: boolean; seconds?: boolean }): string {
  if (!validTimestamp(ts)) return "";
  const d = new Date(ts), today = new Date(now);
  const date = options?.alwaysDate || d.toDateString() !== today.toDateString() ? `${shortDate(d, today)} ` : "";
  const seconds = options?.seconds ? `:${pad2(d.getSeconds())}` : "";
  return `${date}${pad2(d.getHours())}:${pad2(d.getMinutes())}${seconds}`;
}

/** History lists and preview tooltips always include the date. */
export function formatShortMonthDayTime(ts: number, now: number = Date.now()): string {
  return formatLocalTime(ts, now, { alwaysDate: true });
}

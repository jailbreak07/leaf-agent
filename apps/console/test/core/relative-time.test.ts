import { describe, expect, it } from "vitest";
import { formatClock } from "@/core/desktop-format.ts";
import { formatDayLabel, formatLocalTime, formatRelativeTime, formatShortMonthDayTime } from "@/core/state/relative-time.ts";

describe("local calendar timestamps", () => {
	const now = new Date(2026, 11, 28, 0, 1).getTime();
	const yesterday = new Date(2026, 11, 27, 23, 59).getTime();
	const lastYear = new Date(2025, 11, 27, 16, 57).getTime();

	it("uses the local calendar date even two minutes apart", () => {
		expect(formatLocalTime(now, now)).toBe("00:01");
		expect(formatLocalTime(yesterday, now)).toBe("12-27 23:59");
		expect(formatLocalTime(yesterday + 42_000, now, { seconds: true })).toBe("12-27 23:59:42");
		expect(formatLocalTime(new Date(2026, 1, 3, 4, 5).getTime(), now)).toBe("02-03 04:05");
		expect(formatLocalTime(lastYear, now)).toBe("2025-12-27 16:57");
		expect(formatLocalTime(now, yesterday)).toBe("12-28 00:01");
		expect(formatShortMonthDayTime(now, now)).toBe("12-28 00:01");
		expect(formatShortMonthDayTime(lastYear, now)).toBe("2025-12-27 16:57");
		expect(formatRelativeTime(lastYear, now)).toBe("2025-12-27");
	});

	it("keeps familiar dividers within the year and dates December 31 on January 1", () => {
		expect(formatDayLabel(now, now)).toBe("今天");
		expect(formatDayLabel(yesterday, now)).toBe("昨天");
		expect(formatDayLabel(new Date(2026, 11, 6).getTime(), now)).toBe("12月06日 周日");
		expect(formatDayLabel(lastYear, now)).toBe("2025年12月27日 周六");
		expect(formatDayLabel(new Date(2025, 11, 31, 23, 59).getTime(), new Date(2026, 0, 1).getTime())).toBe("2025年12月31日 周三");
	});

	it("uses the selected time zone for both sides of a heartbeat comparison", () => {
		const read = "2025-12-31T15:59:00Z", current = Date.parse("2025-12-31T16:01:00Z");
		expect(formatClock(read, "UTC", current)).toBe("15:59");
		expect(formatClock(read, "Asia/Shanghai", current)).toBe("2025-12-31 23:59");
		expect(formatClock(NaN, "UTC", current)).toBe("--:--");
	});

	it("leaves optional labels empty for missing and invalid times", () => {
		for (const ts of [null, undefined, 0, -1, NaN, Infinity, Number.MAX_VALUE]) {
			expect(formatLocalTime(ts, now)).toBe("");
			if (typeof ts === "number") {
				expect(formatDayLabel(ts, now)).toBe("");
				expect(formatShortMonthDayTime(ts, now)).toBe("");
			}
		}
	});
});

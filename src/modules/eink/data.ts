/** Gathers everything the e-ink screen shows; each block fails independently. */

import { toKstCalendarDate } from "@/lib/date-key";
import { logger } from "@/lib/logger";
import { calendarRange } from "./html";
import { type CalendarEvent, parseIcal } from "./ical";
import { type DueIssue, fetchDueIssues } from "./linear";

export type Block<T> = { state: "ok"; value: T } | { state: "unconfigured" } | { state: "error" };

export interface DashboardData {
  now: Date;
  today: string;
  calendar: Block<CalendarEvent[]>;
  issues: Block<DueIssue[]>;
}

async function settle<T>(label: string, run: () => Promise<T>): Promise<Block<T>> {
  try {
    return { state: "ok", value: await run() };
  } catch (error) {
    logger.warn(`[Eink] ${label} failed`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return { state: "error" };
  }
}

export async function loadDashboardData(_userId: string, now = new Date()): Promise<DashboardData> {
  const today = toKstCalendarDate(now);
  const range = calendarRange(today);
  const icalUrl = process.env.EINK_ICAL_URL;
  const linearKey = process.env.EINK_LINEAR_API_KEY;

  const [calendar, issues] = await Promise.all([
    icalUrl
      ? settle("calendar", async () => {
          const res = await fetch(icalUrl, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error(`ical ${res.status}`);
          return parseIcal(
            await res.text(),
            new Date(`${range.from}T00:00:00+09:00`),
            new Date(`${range.toExclusive}T00:00:00+09:00`)
          );
        })
      : Promise.resolve<Block<CalendarEvent[]>>({ state: "unconfigured" }),
    linearKey
      ? settle("linear", () => fetchDueIssues(linearKey, today))
      : Promise.resolve<Block<DueIssue[]>>({ state: "unconfigured" }),
  ]);
  return { now, today, calendar, issues };
}

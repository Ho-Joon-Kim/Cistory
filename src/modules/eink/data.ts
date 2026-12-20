/** Gathers everything the e-ink screen shows; each block fails independently. */

import { toKstCalendarDate } from "@/lib/date-key";
import { logger } from "@/lib/logger";
import { type Condition, loadCondition } from "./condition";
import { type CalendarEvent, parseIcal } from "./ical";
import { type DueIssue, fetchDueIssues } from "./linear";

export type Block<T> = { state: "ok"; value: T } | { state: "unconfigured" } | { state: "error" };

export interface DashboardData {
  now: Date;
  today: string;
  calendar: Block<CalendarEvent[]>;
  issues: Block<DueIssue[]>;
  condition: Block<Condition>;
}

const DAY_MS = 86_400_000;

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

export async function loadDashboardData(userId: string, now = new Date()): Promise<DashboardData> {
  const today = toKstCalendarDate(now);
  const dayStart = new Date(`${today}T00:00:00+09:00`);
  const icalUrl = process.env.EINK_ICAL_URL;
  const linearKey = process.env.EINK_LINEAR_API_KEY;

  const [calendar, issues, condition] = await Promise.all([
    icalUrl
      ? settle("calendar", async () => {
          const res = await fetch(icalUrl, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error(`ical ${res.status}`);
          return parseIcal(await res.text(), dayStart, new Date(dayStart.getTime() + 2 * DAY_MS));
        })
      : Promise.resolve<Block<CalendarEvent[]>>({ state: "unconfigured" }),
    linearKey
      ? settle("linear", () => fetchDueIssues(linearKey, today))
      : Promise.resolve<Block<DueIssue[]>>({ state: "unconfigured" }),
    settle("condition", () => loadCondition(userId)),
  ]);
  return { now, today, calendar, issues, condition };
}

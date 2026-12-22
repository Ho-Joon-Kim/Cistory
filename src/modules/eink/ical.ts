/**
 * Minimal iCalendar (RFC 5545) reader for the e-ink dashboard.
 *
 * Handles what a private Google/Apple calendar feed actually contains:
 * folded lines, all-day and timed events, UTC / floating / TZID times and the
 * common RRULEs (DAILY, WEEKLY with BYDAY, MONTHLY, YEARLY; INTERVAL, COUNT,
 * UNTIL, EXDATE). Anything fancier is ignored rather than guessed.
 */

export interface CalendarEvent {
  title: string;
  /** Start instant (all-day events: KST midnight of the first day). */
  start: Date;
  /** Exclusive end instant. */
  end: Date;
  allDay: boolean;
}

const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 3_600_000;
const MAX_OCCURRENCES = 2000;

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

function unfold(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n");
}

function parseLine(line: string): Prop | null {
  const colon = line.indexOf(":");
  if (colon < 1) return null;
  const [name, ...rawParams] = line.slice(0, colon).split(";");
  const params: Record<string, string> = {};
  for (const p of rawParams) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

function unescapeText(v: string): string {
  return v
    .replace(/\\n/gi, " ")
    .replace(/\\([,;\\])/g, "$1")
    .trim();
}

/** Offset (ms) of `timeZone` at the given UTC instant. */
function zoneOffsetMs(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return (
    Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) -
    at.getTime()
  );
}

function localToUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  tz: string | undefined
): Date {
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  const zone = tz ?? "Asia/Seoul";
  try {
    // Two passes cover DST edges well enough for a wall display.
    const first = naive - zoneOffsetMs(zone, new Date(naive));
    return new Date(naive - zoneOffsetMs(zone, new Date(first)));
  } catch {
    return new Date(naive - KST_OFFSET_MS);
  }
}

function parseDate(prop: Prop): { date: Date; allDay: boolean } | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(prop.value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (m[4] === undefined) {
    return { date: localToUtc(y, mo, d, 0, 0, 0, "Asia/Seoul"), allDay: true };
  }
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (m[7]) return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
  return { date: localToUtc(y, mo, d, h, mi, s, prop.params.TZID), allDay: false };
}

const BYDAY: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function parseRule(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
  }
  return out;
}

/** KST wall-clock fields of an instant, as a UTC-based Date (for calendar math). */
function kstWall(d: Date): Date {
  return new Date(d.getTime() + KST_OFFSET_MS);
}

function expand(
  start: Date,
  rule: Record<string, string>,
  windowEnd: Date,
  exdates: Set<number>
): Date[] {
  const freq = rule.FREQ;
  const interval = Math.max(1, Number(rule.INTERVAL ?? 1));
  const count = rule.COUNT ? Number(rule.COUNT) : Number.POSITIVE_INFINITY;
  const until = rule.UNTIL
    ? parseDate({ name: "UNTIL", params: {}, value: rule.UNTIL })?.date
    : undefined;
  const limit = until && until < windowEnd ? until : windowEnd;
  const startWall = kstWall(start);
  const days = rule.BYDAY
    ? rule.BYDAY.split(",")
        .map((d) => BYDAY[d.slice(-2)])
        .filter((d) => d !== undefined)
    : [startWall.getUTCDay()];

  const result: Date[] = [];
  let produced = 0;
  const push = (wall: Date): boolean => {
    const at = new Date(wall.getTime() - KST_OFFSET_MS);
    if (at < start) return true;
    if (at > limit || produced >= count || result.length >= MAX_OCCURRENCES) return false;
    produced += 1;
    if (!exdates.has(at.getTime())) result.push(at);
    return true;
  };

  if (freq === "DAILY") {
    for (let i = 0; ; i += interval) {
      if (!push(new Date(startWall.getTime() + i * DAY_MS))) break;
    }
  } else if (freq === "WEEKLY") {
    const weekStart = startWall.getTime() - startWall.getUTCDay() * DAY_MS;
    outer: for (let w = 0; ; w += interval) {
      for (const dow of [...days].sort((a, b) => a - b)) {
        if (!push(new Date(weekStart + (w * 7 + dow) * DAY_MS))) break outer;
      }
    }
  } else if (freq === "MONTHLY" || freq === "YEARLY") {
    const step = freq === "YEARLY" ? 12 * interval : interval;
    for (let i = 0; ; i += step) {
      const wall = new Date(startWall.getTime());
      wall.setUTCMonth(startWall.getUTCMonth() + i);
      // Skip months that lack the day (31st on a 30-day month).
      if (wall.getUTCDate() === startWall.getUTCDate() && !push(wall)) break;
      if (i > 12 * 50) break;
    }
  } else {
    push(startWall);
  }
  return result;
}

/** Events overlapping [from, to), recurrences expanded, sorted by start. */
export function parseIcal(text: string, from: Date, to: Date): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  let current: Prop[] | null = null;
  for (const line of unfold(text)) {
    if (line === "BEGIN:VEVENT") current = [];
    else if (line === "END:VEVENT" && current) {
      events.push(...eventsFrom(current, from, to));
      current = null;
    } else if (current) {
      const prop = parseLine(line);
      if (prop) current.push(prop);
    }
  }
  return events.sort((a, b) => a.start.getTime() - b.start.getTime());
}

function eventsFrom(props: Prop[], from: Date, to: Date): CalendarEvent[] {
  const find = (n: string) => props.find((p) => p.name === n);
  const status = find("STATUS")?.value.toUpperCase();
  if (status === "CANCELLED" || find("RECURRENCE-ID")) return [];
  const dtstart = find("DTSTART");
  const parsedStart = dtstart && parseDate(dtstart);
  if (!parsedStart) return [];
  const { date: start, allDay } = parsedStart;
  const dtend = find("DTEND");
  const parsedEnd = dtend && parseDate(dtend);
  const end = parsedEnd ? parsedEnd.date : new Date(start.getTime() + (allDay ? DAY_MS : 0));
  const duration = Math.max(0, end.getTime() - start.getTime());
  const title = unescapeText(find("SUMMARY")?.value ?? "") || "(제목 없음)";

  const exdates = new Set<number>();
  for (const p of props.filter((x) => x.name === "EXDATE")) {
    for (const v of p.value.split(",")) {
      const d = parseDate({ ...p, value: v });
      if (d) exdates.add(d.date.getTime());
    }
  }
  const rrule = find("RRULE");
  const starts = rrule ? expand(start, parseRule(rrule.value), to, exdates) : [start];
  const out: CalendarEvent[] = [];
  for (const s of starts) {
    const e = new Date(s.getTime() + duration);
    const overlaps = duration === 0 ? s >= from && s < to : s < to && e > from;
    if (overlaps) out.push({ title, start: s, end: e, allDay });
  }
  return out;
}

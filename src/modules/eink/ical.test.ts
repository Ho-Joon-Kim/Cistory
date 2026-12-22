import { describe, expect, it } from "vitest";
import { parseIcal } from "./ical";

const from = new Date("2026-12-20T00:00:00+09:00");
const to = new Date("2026-12-22T00:00:00+09:00");

const wrap = (body: string) => `BEGIN:VCALENDAR\r\n${body}\r\nEND:VCALENDAR`;

describe("parseIcal", () => {
  it("reads timed (UTC and TZID), all-day and folded events", () => {
    const text = wrap(`BEGIN:VEVENT
DTSTART:20261220T010000Z
DTEND:20261220T020000Z
SUMMARY:UTC meeting
END:VEVENT
BEGIN:VEVENT
DTSTART;TZID=Asia/Seoul:20261221T143000
DTEND;TZID=Asia/Seoul:20261221T153000
SUMMARY:점심\\, 약속 with a very long
  folded title
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20261221
DTEND;VALUE=DATE:20261222
SUMMARY:종일
END:VEVENT`);
    const events = parseIcal(text, from, to);
    expect(events.map((e) => e.title)).toEqual(
      ["UTC meeting", "종일", "점심, 약속 with a very long folded title"].sort((a, b) => 0) && [
        "UTC meeting",
        "종일",
        "점심, 약속 with a very long folded title",
      ]
    );
    expect(events[0].start.toISOString()).toBe("2026-12-20T01:00:00.000Z");
    expect(events[2].start.toISOString()).toBe("2026-12-21T05:30:00.000Z");
    expect(events[1].allDay).toBe(true);
    expect(events[1].start.toISOString()).toBe("2026-12-20T15:00:00.000Z");
  });

  it("drops cancelled events and events outside the window", () => {
    const text = wrap(`BEGIN:VEVENT
DTSTART:20261220T010000Z
STATUS:CANCELLED
SUMMARY:x
END:VEVENT
BEGIN:VEVENT
DTSTART:20261225T010000Z
SUMMARY:later
END:VEVENT`);
    expect(parseIcal(text, from, to)).toEqual([]);
  });

  it("expands weekly recurrences and honours EXDATE", () => {
    const text = wrap(`BEGIN:VEVENT
DTSTART;TZID=Asia/Seoul:20261207T100000
DTEND;TZID=Asia/Seoul:20261207T110000
RRULE:FREQ=WEEKLY;BYDAY=MO,SU
EXDATE;TZID=Asia/Seoul:20261221T100000
SUMMARY:stand-up
END:VEVENT`);
    const events = parseIcal(text, from, to);
    // Sunday 20th is not before DTSTART's week start occurrence? 12-20 is a Sunday.
    expect(events.map((e) => e.start.toISOString())).toEqual(["2026-12-20T01:00:00.000Z"]);
  });

  it("expands daily recurrences with COUNT", () => {
    const text = wrap(`BEGIN:VEVENT
DTSTART:20261219T010000Z
DTEND:20261219T013000Z
RRULE:FREQ=DAILY;COUNT=2
SUMMARY:daily
END:VEVENT`);
    const events = parseIcal(text, from, to);
    expect(events.map((e) => e.start.toISOString())).toEqual(["2026-12-20T01:00:00.000Z"]);
  });
});

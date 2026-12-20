import { describe, expect, it } from "vitest";
import type { DashboardData } from "./data";
import { calendarRange, EINK_VIEWPORT, renderDashboardHtml, weekStart } from "./html";

const base: DashboardData = {
  now: new Date("2026-12-20T01:05:00Z"),
  today: "2026-12-20",
  calendar: { state: "unconfigured" },
  issues: { state: "error" },
};

const withData: DashboardData = {
  ...base,
  calendar: {
    state: "ok",
    value: [
      {
        title: "<b>x</b>",
        start: new Date("2026-12-20T05:00:00Z"),
        end: new Date("2026-12-20T06:00:00Z"),
        allDay: false,
      },
    ],
  },
  issues: {
    state: "ok",
    value: [{ identifier: "A-1", title: "t", dueDate: "2026-12-18", state: "Todo", overdue: true }],
  },
};

describe("renderDashboardHtml", () => {
  it("is always landscape 1872×1404", () => {
    expect(EINK_VIEWPORT).toEqual({ width: 1872, height: 1404 });
  });

  it("computes week start (Sunday) and a 6-week month grid range", () => {
    expect(weekStart("2026-12-20")).toBe("2026-12-20");
    expect(calendarRange("2026-12-20")).toEqual({ from: "2026-11-29", toExclusive: "2027-01-10" });
  });

  it("says 연결 안 됨 for unconfigured blocks and has no condition block", () => {
    for (const layout of ["month", "week"] as const) {
      const html = renderDashboardHtml(base, layout);
      expect(html).toContain("일정: 연결 안 됨");
      expect(html).toContain("불러오지 못함");
      expect(html).not.toContain("컨디션");
      expect(html).toContain("12월 20일 (일)");
      expect(html).not.toContain("기준");
    }
  });

  it("escapes event titles and marks overdue to-dos in both layouts", () => {
    for (const layout of ["month", "week"] as const) {
      const html = renderDashboardHtml(withData, layout);
      expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
      expect(html).toContain("14:00");
      expect(html).toContain("지연 12/18");
      expect(html).toContain("오늘의 할 일");
    }
  });
});

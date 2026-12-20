import { describe, expect, it } from "vitest";
import type { DashboardData } from "./data";
import { einkViewport, renderDashboardHtml } from "./html";

const base: DashboardData = {
  now: new Date("2026-12-20T01:05:00Z"),
  today: "2026-12-20",
  calendar: { state: "unconfigured" },
  issues: { state: "error" },
  condition: {
    state: "ok",
    value: {
      sleepMinutes: 420,
      steps: 8123,
      stepsDay: "2026-12-19",
      restingHr: 58,
      weightKg: 70.2,
    },
  },
};

describe("renderDashboardHtml", () => {
  it("is landscape 1872×1404 by default and portrait 1404×1872", () => {
    expect(einkViewport("landscape")).toEqual({ width: 1872, height: 1404 });
    expect(einkViewport("portrait")).toEqual({ width: 1404, height: 1872 });
  });

  it("says 연결 안 됨 for unconfigured blocks and shows condition values", () => {
    const html = renderDashboardHtml(base, "landscape");
    expect(html).toContain("연결 안 됨");
    expect(html).toContain("불러오지 못함");
    expect(html).toContain("7시간 0분");
    expect(html).toContain("8,123");
    expect(html).toContain("10:05");
    expect(html).toContain("12월 20일 (일)");
  });

  it("escapes event titles and marks overdue issues", () => {
    const html = renderDashboardHtml(
      {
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
          value: [
            { identifier: "A-1", title: "t", dueDate: "2026-12-18", state: "Todo", overdue: true },
          ],
        },
      },
      "portrait"
    );
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("14:00");
    expect(html).toContain("지연 12/18");
  });
});

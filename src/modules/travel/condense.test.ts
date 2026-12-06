import { describe, expect, it } from "vitest";
import {
  buildItinerary,
  condenseShortStops,
  type ItineraryItem,
  SHORT_STOP_MINUTES,
} from "./detail-model";
import { japanTrip } from "./testing/japan-trip.fixture";

let n = 0;
function stop(minutes: number, name?: string, note?: string): ItineraryItem {
  n += 1;
  const at = new Date(Date.UTC(2026, 10, 27, 3, n * 10)).toISOString();
  return { kind: "stop", key: `s${n}`, at, endAt: at, name: name ?? `곳${n}`, minutes, note };
}
function anchor(label: string): ItineraryItem {
  n += 1;
  return {
    kind: "anchor",
    key: `a${n}`,
    at: new Date(Date.UTC(2026, 10, 27, 0, n)).toISOString(),
    label,
  };
}

const kinds = (items: ItineraryItem[]) => condenseShortStops(items).map((r) => r.kind);

describe("condenseShortStops", () => {
  it("folds a run of short stops into one row, keeping every stop and its key", () => {
    const items = [
      anchor("숙소에서 출발"),
      stop(4),
      stop(3),
      stop(6),
      stop(40),
      anchor("숙소 도착"),
    ];
    const rows = condenseShortStops(items);
    expect(rows.map((r) => r.kind)).toEqual(["anchor", "brief", "stop", "anchor"]);
    const brief = rows[1];
    expect(brief.kind === "brief" && brief.stops.map((s) => s.key)).toEqual(
      items.slice(1, 4).map((i) => i.key)
    );
    expect(brief.key).toBe(`brief-${items[1].key}`);
    expect(brief.at).toBe(items[1].at);
  });

  it("leaves a lone short stop as its own row", () => {
    expect(kinds([anchor("출발"), stop(4), stop(30), stop(5), anchor("도착")])).toEqual([
      "anchor",
      "stop",
      "stop",
      "stop",
      "anchor",
    ]);
  });

  it("keeps stops with spending, airports, and the day's first and last rows", () => {
    expect(
      kinds([
        stop(3, "첫 곳"),
        stop(4),
        stop(5, "편의점", "10:02 세븐일레븐 3,000원"),
        stop(4),
        stop(6, "인천국제공항 제2여객터미널"),
        stop(3),
        stop(3, "Narita Airport Terminal 2"),
        stop(4),
        stop(5, "마지막 곳"),
      ])
    ).toEqual(["stop", "stop", "stop", "stop", "stop", "stop", "stop", "stop", "stop"]);
  });

  it(`treats ${SHORT_STOP_MINUTES} minutes as long enough to keep`, () => {
    expect(kinds([anchor("a"), stop(9), stop(SHORT_STOP_MINUTES), stop(9), anchor("b")])).toEqual([
      "anchor",
      "stop",
      "stop",
      "stop",
      "anchor",
    ]);
  });

  it("shortens the overseas fixture's busy days", () => {
    const { detail } = japanTrip();
    const days = buildItinerary(detail).days;
    const before = days.reduce((sum, d) => sum + d.items.length, 0);
    const after = days.reduce((sum, d) => sum + condenseShortStops(d.items).length, 0);
    expect(after).toBeLessThan(before);
    // Nothing is lost: every stop is still in a row or a folded row.
    const stops = days.flatMap((d) =>
      condenseShortStops(d.items).flatMap((r) => (r.kind === "brief" ? r.stops : [r]))
    );
    expect(stops.map((s) => s.key)).toEqual(days.flatMap((d) => d.items.map((i) => i.key)));
  });
});

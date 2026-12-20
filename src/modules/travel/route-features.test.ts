import { describe, expect, it } from "vitest";
import type { RouteDay } from "./detail-model";
import { flightId, markerPoints, routeLines, skippedFlights, unwrapped } from "./route-features";

const pt = (lat: number, lon: number) => ({
  lat,
  lon,
  accuracy: null,
  timestamp: "2026-03-26T01:00:00.000Z",
});

describe("routeLines", () => {
  // Incheon → (flight) → Hong Kong airport → two short ground hops.
  const out: RouteDay = {
    day: "2026-03-26",
    role: "out",
    points: [
      pt(37.46, 126.44),
      pt(37.45, 126.45),
      pt(22.31, 113.92),
      pt(22.3, 114.0),
      pt(22.3, 114.17),
    ],
  };

  it("splits each day into ground runs and one line per flight, along its great circle", () => {
    const { features } = routeLines([out]);
    expect(features.map((f) => f.properties)).toEqual([
      { day: "2026-03-26", role: "out", flight: "" },
      { day: "2026-03-26", role: "out", flight: flightId("2026-03-26", 1) },
      { day: "2026-03-26", role: "out", flight: "" },
    ]);
    const flight = features[1].geometry.coordinates;
    expect(flight[0]).toEqual([126.45, 37.45]);
    expect(flight.at(-1)).toEqual([113.92, 22.31]);
    // Densified: a ~2,000 km flight is sampled about every 50 km.
    expect(flight.length).toBeGreaterThan(20);
    expect(features[2].geometry.coordinates).toEqual([
      [113.92, 22.31],
      [114.0, 22.3],
      [114.17, 22.3],
    ]);
  });

  it("leaves out a run of a single point (nothing to draw)", () => {
    const lone: RouteDay = { day: "2026-03-27", role: "middle", points: [pt(22.3, 114.1)] };
    expect(routeLines([lone]).features).toEqual([]);
  });

  it("builds once per route: the same days give equal features", () => {
    expect(routeLines([out])).toEqual(routeLines([out]));
  });
});

describe("unwrapped", () => {
  it("runs a line over the antimeridian the short way", () => {
    expect(
      unwrapped([
        { lat: 0, lon: 179 },
        { lat: 0, lon: -179 },
        { lat: 0, lon: -178 },
      ])
    ).toEqual([
      [179, 0],
      [181, 0],
      [182, 0],
    ]);
  });
});

describe("markerPoints", () => {
  it("keys each place by its label and defaults the kind to anchor", () => {
    const fc = markerPoints([
      { key: "home", lat: 37.5, lon: 127 },
      { key: "st-1", lat: 37.6, lon: 127.1, kind: "station" },
    ]);
    expect(fc.features.map((f) => [f.properties, f.geometry.coordinates])).toEqual([
      [{ key: "home", kind: "anchor" }, [127, 37.5]],
      [{ key: "st-1", kind: "station" }, [127.1, 37.6]],
    ]);
  });
});

describe("skippedFlights", () => {
  it("names the hops a view leaves undrawn as flight ids", () => {
    expect(
      skippedFlights(
        new Map([
          ["2026-03-26", new Set([1, 4])],
          ["2026-03-30", new Set<number>()],
        ])
      )
    ).toEqual(["2026-03-26:1", "2026-03-26:4"]);
  });
});

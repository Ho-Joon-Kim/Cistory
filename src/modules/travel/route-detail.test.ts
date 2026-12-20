import { describe, expect, it } from "vitest";
import { kstDay, type RouteDay } from "./detail-model";
import {
  DETAIL_MAX_SPAN_DEG,
  DETAIL_MAX_ZOOM,
  DETAIL_MIN_ZOOM,
  detailRequest,
  detailToleranceM,
  expandBbox,
  mergeRouteDetail,
  metersPerPixel,
  parseBbox,
  parseDetailZoom,
  parseRouteDetail,
  type RouteDetail,
} from "./route-detail";

describe("parseBbox", () => {
  it("reads minLon,minLat,maxLon,maxLat", () => {
    expect(parseBbox("114.1,22.2,114.3,22.4")).toEqual({
      west: 114.1,
      south: 22.2,
      east: 114.3,
      north: 22.4,
    });
  });

  it.each([
    null,
    "",
    "114.1,22.2,114.3",
    "114.1,22.2,114.3,22.4,1",
    "a,22.2,114.3,22.4",
    "114.1,,114.3,22.4",
    "114.1,22.2,Infinity,22.4",
    // out of range
    "-181,22,114,23",
    "114,-91,115,23",
    // empty or inverted (antimeridian boxes are never asked for)
    "114.3,22.2,114.1,22.4",
    "114.1,22.4,114.3,22.4",
    // too big
    `100,20,${100 + DETAIL_MAX_SPAN_DEG + 0.01},21`,
    `100,20,101,${20 + DETAIL_MAX_SPAN_DEG + 0.01}`,
  ])("rejects %s", (value) => {
    expect(parseBbox(value)).toBeNull();
  });
});

describe("parseDetailZoom", () => {
  it("accepts integers from the detail threshold and clamps past street level", () => {
    expect(parseDetailZoom(String(DETAIL_MIN_ZOOM))).toBe(DETAIL_MIN_ZOOM);
    expect(parseDetailZoom("15")).toBe(15);
    expect(parseDetailZoom("22")).toBe(DETAIL_MAX_ZOOM);
  });

  it.each([null, "", " ", "10", "11.5", "abc", "-3"])("rejects %s", (value) => {
    expect(parseDetailZoom(value)).toBeNull();
  });
});

describe("tolerance by zoom", () => {
  it("is about one screen pixel, halving with every zoom step", () => {
    // Mapbox GL (512 px tiles): ~35 m per pixel at zoom 11 in Hong Kong.
    expect(metersPerPixel(11, 22.3)).toBeCloseTo(35.4, 0);
    expect(detailToleranceM(12, 22.3)).toBeCloseTo(detailToleranceM(11, 22.3) / 2, 6);
  });

  it("never goes under a metre", () => {
    expect(detailToleranceM(18, 22.3)).toBe(1);
  });
});

describe("expandBbox", () => {
  it("grows each side by a share of the size, clamped to the world", () => {
    expect(expandBbox({ west: 10, south: 20, east: 12, north: 21 }, 0.25)).toEqual({
      west: 9.5,
      south: 19.75,
      east: 12.5,
      north: 21.25,
    });
    expect(expandBbox({ west: -180, south: 89, east: -179, north: 90 }, 0.5).west).toBe(-180);
    expect(expandBbox({ west: -180, south: 89, east: -179, north: 90 }, 0.5).north).toBe(90);
  });
});

describe("detailRequest", () => {
  const view = { west: 114.15, south: 22.28, east: 114.19, north: 22.31 };

  it("asks nothing below the detail zoom", () => {
    expect(detailRequest(view, DETAIL_MIN_ZOOM - 0.01)).toBeNull();
  });

  it("snaps the view outward to the tile grid of the integer zoom", () => {
    const req = detailRequest(view, 13.6);
    expect(req).not.toBeNull();
    if (!req) return;
    expect(req.zoom).toBe(13);
    expect(req.bbox.west).toBeLessThanOrEqual(view.west);
    expect(req.bbox.east).toBeGreaterThanOrEqual(view.east);
    expect(req.bbox.south).toBeLessThanOrEqual(view.south);
    expect(req.bbox.north).toBeGreaterThanOrEqual(view.north);
    // The snapped box is a valid request.
    expect(
      parseBbox(`${req.bbox.west},${req.bbox.south},${req.bbox.east},${req.bbox.north}`)
    ).not.toBeNull();
  });

  it("gives a small pan inside the same tiles the same key", () => {
    const a = detailRequest(view, 13.2);
    const b = detailRequest(
      { west: view.west + 0.001, south: view.south, east: view.east + 0.001, north: view.north },
      13.7
    );
    expect(a?.key).toBe(b?.key);
    expect(detailRequest(view, 14.1)?.key).not.toBe(a?.key);
  });

  it("asks nothing across the antimeridian", () => {
    expect(detailRequest({ west: 179.9, south: -17, east: -179.9, north: -16 }, 12)).toBeNull();
  });
});

describe("mergeRouteDetail", () => {
  const p = (lat: number, lon: number, timestamp: string) => ({
    lat,
    lon,
    accuracy: null,
    timestamp,
  });
  const days: RouteDay[] = [
    {
      day: "2026-03-26",
      role: "out",
      points: [
        p(22.0, 114.0, "2026-03-26T01:00:00.000Z"),
        p(22.3, 114.2, "2026-03-26T02:00:00.000Z"),
        p(22.6, 114.5, "2026-03-26T03:00:00.000Z"),
      ],
    },
    {
      day: "2026-03-27",
      role: "back",
      points: [
        p(23.0, 115.0, "2026-03-27T01:00:00.000Z"),
        p(23.1, 115.1, "2026-03-27T02:00:00.000Z"),
      ],
    },
  ];
  const detail: RouteDetail = {
    bbox: { west: 114.1, south: 22.2, east: 114.3, north: 22.4 },
    zoom: 14,
    points: [
      p(22.25, 114.15, "2026-03-26T01:50:00.000Z"),
      p(22.3, 114.21, "2026-03-26T02:00:00.000Z"),
      p(22.35, 114.25, "2026-03-26T02:10:00.000Z"),
    ],
  };

  it("swaps the overview inside the detail's area for the detail, in time order", () => {
    const merged = mergeRouteDetail(days, detail, kstDay);
    expect(merged[0].points.map((q) => q.timestamp)).toEqual([
      "2026-03-26T01:00:00.000Z",
      "2026-03-26T01:50:00.000Z",
      "2026-03-26T02:00:00.000Z",
      "2026-03-26T02:10:00.000Z",
      "2026-03-26T03:00:00.000Z",
    ]);
    // The overview's own point inside the area gave way to the detail's.
    expect(merged[0].points.find((q) => q.timestamp === "2026-03-26T02:00:00.000Z")?.lon).toBe(
      114.21
    );
    expect(merged[0].role).toBe("out");
  });

  it("keeps a day the detail doesn't touch as it was (same object)", () => {
    const merged = mergeRouteDetail(days, detail, kstDay);
    expect(merged[1]).toBe(days[1]);
  });

  it("assigns detail points to their KST day", () => {
    // 2026-03-26T16:00Z is 2026-03-27 01:00 KST.
    const late: RouteDetail = {
      ...detail,
      bbox: { west: 114.9, south: 22.9, east: 115.2, north: 23.2 },
      points: [p(23.05, 115.05, "2026-03-26T16:00:00.000Z")],
    };
    const merged = mergeRouteDetail(days, late, kstDay);
    expect(merged[0].points).toEqual(days[0].points);
    expect(merged[1].points.map((q) => q.timestamp)).toEqual(["2026-03-26T16:00:00.000Z"]);
  });
});

describe("parseRouteDetail", () => {
  it("accepts the route's detail response", () => {
    const value = {
      bbox: { west: 1, south: 2, east: 3, north: 4 },
      zoom: 12,
      toleranceM: 9.5,
      points: [{ lat: 2.5, lon: 1.5, accuracy: null, timestamp: "2026-03-26T01:00:00.000Z" }],
      count: 1,
      truncated: false,
      maxPoints: 5000,
    };
    expect(parseRouteDetail(value).points).toHaveLength(1);
  });

  it.each([
    null,
    {},
    { bbox: { west: 1, south: 2, east: 3 }, zoom: 12, points: [] },
    { bbox: { west: 1, south: 2, east: 3, north: 4 }, zoom: "12", points: [] },
    {
      bbox: { west: 1, south: 2, east: 3, north: 4 },
      zoom: 12,
      points: [{ lat: "2", lon: 1, accuracy: null, timestamp: "2026-03-26T01:00:00.000Z" }],
    },
    {
      bbox: { west: 1, south: 2, east: 3, north: 4 },
      zoom: 12,
      points: [{ lat: 2, lon: 1, accuracy: null, timestamp: "not a time" }],
    },
  ])("rejects a malformed response (%#)", (value) => {
    expect(() => parseRouteDetail(value)).toThrow();
  });
});

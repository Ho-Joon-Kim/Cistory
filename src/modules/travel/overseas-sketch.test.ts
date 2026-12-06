import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  edgeCue,
  fitProjection,
  legCrossing,
  passOvers,
  primaryReference,
  sketchHeight,
  TripRouteSketch,
} from "./components/TripRouteSketch";
import { type MapLabel, mapLabels, type RouteDay, routeByDay } from "./detail-model";
import type { TravelRoutePoint, TravelTripVisit } from "./hooks";
import { REFERENCE_CITIES } from "./reference-cities";
import { type GeoPoint, sketchFocus, walkFrame } from "./sketch-focus";
import { japanTrip } from "./testing/japan-trip.fixture";

/** A point at a KST wall time ("2026-03-26 08:00"). */
function pt(kst: string, lat: number, lon: number): TravelRoutePoint {
  const utc = new Date(`${kst.replace(" ", "T")}:00+09:00`).toISOString();
  return { lat, lon, accuracy: null, timestamp: utc };
}

function visit(id: string, kst: string, hours: number, lat: number, lon: number): TravelTripVisit {
  const start = new Date(`${kst.replace(" ", "T")}:00+09:00`);
  return {
    id,
    centerLat: lat,
    centerLon: lon,
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + hours * 3_600_000).toISOString(),
    durationSeconds: hours * 3600,
    placeName: id,
    address: null,
    category: null,
    city: null,
    countryName: null,
    savedPlaceName: null,
    savedPlaceCategory: null,
  };
}

function wander(day: string, lat: number, lon: number, km: number): TravelRoutePoint[] {
  return Array.from({ length: 12 }, (_, i) => {
    const a = (i / 12) * Math.PI * 2;
    const r = km / 111.32;
    return pt(
      `${day} ${String(9 + i).padStart(2, "0")}:00`,
      lat + Math.sin(a) * r,
      lon + Math.cos(a) * r
    );
  });
}

function render(days: RouteDay[], labels: MapLabel[], focus: GeoPoint[] | null) {
  return renderToStaticMarkup(
    createElement(TripRouteSketch, {
      days,
      labels,
      references: REFERENCE_CITIES,
      highlight: null,
      focus,
      ariaLabel: "경로",
    })
  );
}

/** The sketch's projection at its server-render width (506). */
function frame(focus: GeoPoint[]) {
  const height = sketchHeight(focus, 506, 360, 680);
  return { height, project: fitProjection(focus, 506, height, 40) };
}

/** x of each edge-cue arrow in rendered markup. */
function cueXs(html: string): number[] {
  return [...html.matchAll(/data-cue="\w+"[^>]*><path[^>]*translate\(([\d.]+)/g)].map((m) =>
    Number(m[1])
  );
}

describe("overseas sketch (Japan)", () => {
  const { detail, route } = japanTrip();
  const days = routeByDay(route.points, detail.trip.startDate, detail.trip.endDate);
  const labels = mapLabels(detail);
  const focus = sketchFocus(days, detail.visits, labels) ?? [];

  it("frames Tokyo and Yokohama, not the flights", () => {
    expect(focus.length).toBeGreaterThan(0);
    expect(focus.every((p) => p.lon > 139 && p.lon < 140.5 && p.lat > 35 && p.lat < 36)).toBe(true);
  });

  it("leaves the flight that passes over the frame undrawn", () => {
    const { height, project } = frame(focus);
    const back = days.find((d) => d.role === "back")?.points ?? [];
    const skip = passOvers(back, project, 506, height);
    // Narita → the fix over Shizuoka: a straight line across Tokyo.
    expect(skip.size).toBe(1);
    const [i] = [...skip];
    expect(back[i].lon).toBeCloseTo(140.3858, 3);
    expect(back[i + 1].lon).toBeCloseTo(138.7, 3);
    // The way out never crosses the frame in the air, so nothing is cut there.
    const out = days.find((d) => d.role === "out")?.points ?? [];
    expect(passOvers(out, project, 506, height).size).toBe(0);
  });

  it("cues the legs where their drawn part crosses the frame, with the distance", () => {
    const html = render(days, labels, focus);
    expect(html).toContain("집에서 · 1,150km");
    expect(html).toContain("집으로 · 1,150km");
    // Narita is east of Tokyo: both cues sit on the east side even though
    // Korea lies west (a cue toward the far end would point west).
    const xs = cueXs(html);
    expect(xs).toHaveLength(2);
    expect(xs.every((x) => x > 506 / 2)).toBe(true);
  });

  it("names the destination with Japanese reference cities", () => {
    expect(primaryReference(REFERENCE_CITIES, focus)?.name).toBe("도쿄");
    const html = render(days, labels, focus);
    expect(html).toContain('data-ref="도쿄"');
    // A city-scale frame (< 60 km) also shows districts.
    expect(html).toContain('data-ref="신주쿠"');
  });
});

describe("domestic flight sketch (Jeju) is unchanged", () => {
  const points: TravelRoutePoint[] = [
    pt("2026-10-02 08:00", 37.51, 127.03),
    pt("2026-10-02 09:00", 37.5586, 126.7944),
    pt("2026-10-02 11:00", 33.5104, 126.4914),
    ...wander("2026-10-02", 33.45, 126.56, 8).slice(4),
    ...wander("2026-10-03", 33.3, 126.5, 10),
    pt("2026-10-04 15:00", 33.5104, 126.4914),
    pt("2026-10-04 17:00", 37.5586, 126.7944),
    pt("2026-10-04 18:00", 37.51, 127.03),
  ];
  const visits = [
    visit("김포공항", "2026-10-02 09:00", 1, 37.5586, 126.7944),
    visit("숙소", "2026-10-02 18:00", 14, 33.25, 126.56),
    visit("성산", "2026-10-03 10:00", 3, 33.46, 126.94),
    visit("애월", "2026-10-03 15:00", 3, 33.46, 126.31),
  ];
  const home: MapLabel = { key: "home", lat: 37.51, lon: 127.03, text: "집", kind: "anchor" };
  const days = routeByDay(points, "2026-10-02", "2026-10-04");
  const focus = sketchFocus(days, visits, [home]) ?? [];

  it("cuts nothing, adds no distance, and cues toward the far end as before", () => {
    expect(focus.length).toBeGreaterThan(0);
    const { height, project } = frame(focus);
    for (const day of days) expect(passOvers(day.points, project, 506, height).size).toBe(0);
    const html = render(days, [home], focus);
    expect(html).toContain("집에서");
    expect(html).not.toMatch(/\dkm/);
    const cue = edgeCue(project(home), "out", 506, height, 14);
    expect(html).toContain(`translate(${cue?.x.toFixed(1)} ${cue?.y.toFixed(1)})`);
  });
});

describe("legCrossing", () => {
  const pts = [
    { x: 900, y: 100 },
    { x: 600, y: 100 },
    { x: 400, y: 100 },
    { x: 300, y: 120 },
    { x: 200, y: 140 },
  ];

  it("finds where the way out enters the frame and heads along the path", () => {
    const out = legCrossing(pts, new Set([0]), "out", 500, 300, 14);
    expect(out?.x).toBeCloseTo(486);
    expect(out?.y).toBeCloseTo(100);
    expect(Math.abs(Math.abs(out?.angle ?? 0) - 180)).toBeLessThan(15);
  });

  it("finds where the way back leaves it", () => {
    const back = legCrossing([...pts].reverse(), new Set(), "back", 500, 300, 14);
    expect(back?.x).toBeCloseTo(486);
    expect(Math.abs(back?.angle ?? 99)).toBeLessThan(15);
  });

  it("is null for a leg that never crosses the frame", () => {
    expect(legCrossing(pts.slice(2), new Set(), "out", 500, 300, 14)).toBeNull();
  });
});

describe("walkFrame", () => {
  // The hero walk at Narita: four stops around the satellite and one fix
  // ~900 m north that pushed the walk sketch into a corner.
  const stops = [
    { lat: 35.7649, lon: 140.3821 },
    { lat: 35.7644, lon: 140.3837 },
    { lat: 35.7654, lon: 140.3849 },
    { lat: 35.7651, lon: 140.3859 },
    { lat: 35.7731, lon: 140.3871 },
  ];

  it("drops a stop far beyond the walk's typical spread, and route points with it", () => {
    const walk = walkFrame(stops, [
      { lat: 35.7649, lon: 140.3825 },
      { lat: 35.7729, lon: 140.387 },
    ]);
    expect(walk.stops).toHaveLength(4);
    expect(walk.stops.some((s) => s.lat > 35.77)).toBe(false);
    expect(walk.points).toHaveLength(1);
    expect(walk.center?.lat).toBeLessThan(35.766);
  });

  it("keeps a walk that is genuinely spread out", () => {
    const line = Array.from({ length: 6 }, (_, i) => ({ lat: 37.5 + i * 0.0036, lon: 127 }));
    expect(walkFrame(line, []).stops).toHaveLength(6);
  });

  it("keeps fewer than four stops as they are", () => {
    expect(walkFrame(stops.slice(2), []).stops).toHaveLength(3);
  });
});

/** In-frame length (px) of each drawn (not skipped) hop of at least 50 km. */
function drawnLongHops(
  points: GeoPoint[],
  project: (p: GeoPoint) => { x: number; y: number },
  skip: ReadonlySet<number>,
  width: number,
  height: number
): number[] {
  const lengths: number[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    if (skip.has(i)) continue;
    const a = project(points[i]);
    const b = project(points[i + 1]);
    const km = Math.hypot(
      (points[i].lon - points[i + 1].lon) * Math.cos((points[i].lat * Math.PI) / 180),
      points[i].lat - points[i + 1].lat
    );
    if (km * 111.32 < 50) continue;
    // Sample the hop and measure how much of it lies inside the frame.
    let inside = 0;
    const steps = 200;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    for (let s = 0; s < steps; s++) {
      const x = a.x + ((b.x - a.x) * (s + 0.5)) / steps;
      const y = a.y + ((b.y - a.y) * (s + 0.5)) / steps;
      if (x >= 0 && x <= width && y >= 0 && y <= height) inside += len / steps;
    }
    if (inside > 0) lengths.push(inside);
  }
  return lengths;
}

describe("flights over a focused frame at every width", () => {
  // The real trip's way back: Shinjuku → Narita by rail, then a flight with a
  // mid-air fix over Nagano and on to Korea. The frame spans Hakushu to Narita,
  // so on a 358 px phone sketch Narita lands just inside it — "both ends off
  // the frame" alone let the flight slash across the whole sketch there.
  const focus: GeoPoint[] = [
    { lat: 35.79, lon: 138.27 },
    { lat: 35.45, lon: 139.64 },
    { lat: 35.69, lon: 139.7 },
    { lat: 35.78, lon: 140.39 },
  ];
  const back: GeoPoint[] = [
    { lat: 35.6896, lon: 139.7006 },
    { lat: 35.72, lon: 139.95 },
    { lat: 35.75, lon: 140.2 },
    { lat: 35.7646, lon: 140.3828 },
    { lat: 36.0112, lon: 138.0369 },
    { lat: 37.6339, lon: 126.616 },
    { lat: 37.464, lon: 126.4337 },
  ];

  for (const width of [358, 390, 506, 640]) {
    it(`draws no flight across the frame at ${width}px`, () => {
      const height = sketchHeight(focus, width, 360, 680);
      const project = fitProjection(focus, width, height, 40);
      const skip = passOvers(back, project, width, height);
      // Narita → the fix over Nagano is cut…
      expect(skip.has(3)).toBe(true);
      // …and no flight hop is drawn anywhere inside the frame, not even a
      // stub from the mid-air fix onward.
      expect(drawnLongHops(back, project, skip, width, height)).toEqual([]);
    });
  }

  it("cues a flight that took off inside the frame where it would have left", () => {
    const width = 358;
    const height = sketchHeight(focus, width, 360, 680);
    const project = fitProjection(focus, width, height, 40);
    const pts = back.map(project);
    const skip = passOvers(back, project, width, height);
    const cue = legCrossing(pts, skip, "back", width, height, 14);
    expect(cue).not.toBeNull();
  });
});

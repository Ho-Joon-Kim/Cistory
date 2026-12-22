import { describe, expect, it } from "vitest";
import { fitMercator, mercX, mercY } from "./basemap";
import {
  controlsRect,
  crosses,
  layoutRouteSketch,
  sketchHeight,
} from "./components/TripRouteSketch";
import { mapLabels, routeByDay } from "./detail-model";
import { REFERENCE_CITIES } from "./reference-cities";
import { kmBetween, LONG_HOP_KM, sketchFocus } from "./sketch-focus";
import { japanTrip } from "./testing/japan-trip.fixture";

const WIDTH = 506;

/**
 * A live map's camera with no rotation or pitch: Web Mercator at a centre and
 * zoom (512 px tiles), as mapbox-gl's `map.project` gives it.
 */
function camera(center: { lat: number; lon: number }, zoom: number, height: number) {
  const world = 512 * 2 ** zoom;
  const cx = mercX(center.lon);
  const cy = mercY(center.lat);
  return (p: { lat: number; lon: number }) => ({
    x: WIDTH / 2 + (mercX(p.lon) - cx) * world,
    y: height / 2 + (mercY(p.lat) - cy) * world,
  });
}

describe("the route sketch laid out for a live map's camera", () => {
  const { detail, route } = japanTrip();
  const days = routeByDay(route.points, detail.trip.startDate, detail.trip.endDate);
  const labels = mapLabels(detail);
  const focus = sketchFocus(days, detail.visits, labels) ?? [];
  const height = sketchHeight(focus, WIDTH, 360, 680);
  const initial = fitMercator(focus, WIDTH, height, 40);
  const base = {
    days,
    labels,
    references: REFERENCE_CITIES,
    highlight: null,
    fit: focus,
    focused: true,
    width: WIDTH,
    height,
    showRefs: false,
    reserveCredit: true,
    reserveMapChrome: true,
    clip: true,
  };

  it("opens on exactly the static frame", () => {
    const live = camera(initial.center, initial.zoom, height);
    for (const p of focus) {
      expect(live(p).x).toBeCloseTo(initial.project(p).x, 6);
      expect(live(p).y).toBeCloseTo(initial.project(p).y, 6);
    }
    const a = layoutRouteSketch({ ...base, project: initial.project });
    const b = layoutRouteSketch({ ...base, project: live });
    expect(b.cues.map((c) => c.text?.value)).toEqual(a.cues.map((c) => c.text?.value));
    expect(b.markerText.map((m) => m.label.key)).toEqual(a.markerText.map((m) => m.label.key));
  });

  it("zoomed three levels into Tokyo, never draws a flight across the view and still cues both legs", () => {
    const tokyo = { lat: 35.6812, lon: 139.7671 };
    const project = camera(tokyo, initial.zoom + 3, height);
    const layout = layoutRouteSketch({ ...base, project });
    for (const day of days) {
      const skip = layout.skips.get(day.day) ?? new Set<number>();
      day.points.slice(1).forEach((b, i) => {
        const a = day.points[i];
        if (kmBetween(a, b) < LONG_HOP_KM || skip.has(i)) return;
        // A long hop left drawn never passes across the view: if it shows at
        // all, one of its ends is inside and it runs off past a nearby edge.
        const pa = project(a);
        const pb = project(b);
        const outside = (p: { x: number; y: number }) =>
          p.x < 0 || p.x > WIDTH || p.y < 0 || p.y > height;
        const shows = crosses([pa, pb], { x: 0, y: 0, w: WIDTH, h: height });
        expect(shows && outside(pa) && outside(pb)).toBe(false);
      });
    }
    const roles = layout.cues.map((c) => c.role).sort();
    expect(roles).toEqual(["back", "out"]);
    for (const { cue } of layout.cues) {
      expect(cue.x).toBeGreaterThanOrEqual(13);
      expect(cue.x).toBeLessThanOrEqual(WIDTH - 13);
      expect(cue.y).toBeGreaterThanOrEqual(13);
      expect(cue.y).toBeLessThanOrEqual(height - 13);
    }
    // Every marker left is inside the view.
    for (const m of layout.markers) {
      expect(m.x).toBeGreaterThanOrEqual(8);
      expect(m.x).toBeLessThanOrEqual(WIDTH - 8);
    }
  });

  it("drops the markers a pan moved out of view", () => {
    const far = camera({ lat: 35.0, lon: 138.0 }, initial.zoom + 2, height);
    const layout = layoutRouteSketch({ ...base, project: far });
    const inView = labels.filter((l) => {
      const p = far(l);
      return p.x >= 8 && p.x <= WIDTH - 8 && p.y >= 8 && p.y <= height - 8;
    });
    expect(layout.markers.length).toBeLessThanOrEqual(inView.length);
  });

  it("keeps labels and edge cues off the map's controls", () => {
    const layout = layoutRouteSketch({ ...base, project: initial.project });
    const c = controlsRect(WIDTH);
    const inside = (x: number, y: number) => x > c.x && x < c.x + c.w && y > c.y && y < c.y + c.h;
    for (const m of layout.markerText) expect(inside(m.tx, m.ty)).toBe(false);
    // Both legs leave Tokyo eastward, toward the controls' corner: the
    // arrows step down the edge past them, and keep their names.
    expect(layout.cues).toHaveLength(2);
    for (const { cue, text } of layout.cues) {
      expect(inside(cue.x, cue.y)).toBe(false);
      expect(text?.value).toMatch(/km$/);
    }
  });
});

/**
 * A globe camera seen from far away: an orthographic view of the sphere at a
 * centre, `radius` px across, and which points face it.
 */
function globe(center: { lat: number; lon: number }, radius: number, height: number) {
  const rad = Math.PI / 180;
  const f0 = center.lat * rad;
  const project = (p: { lat: number; lon: number }) => {
    const f = p.lat * rad;
    const dl = (p.lon - center.lon) * rad;
    return {
      x: WIDTH / 2 + radius * Math.cos(f) * Math.sin(dl),
      y:
        height / 2 -
        radius * (Math.cos(f0) * Math.sin(f) - Math.sin(f0) * Math.cos(f) * Math.cos(dl)),
    };
  };
  const visible = (p: { lat: number; lon: number }) => {
    const f = p.lat * rad;
    const dl = (p.lon - center.lon) * rad;
    return Math.sin(f0) * Math.sin(f) + Math.cos(f0) * Math.cos(f) * Math.cos(dl) > 0;
  };
  return { project, live: { visible, center } };
}

/** Screen points of an SVG path's commands. */
function pathPoints(d: string | undefined) {
  return [...(d ?? "").matchAll(/([ML])([\d.-]+) ([\d.-]+)/g)].map((m) => ({
    pen: m[1],
    x: Number(m[2]),
    y: Number(m[3]),
  }));
}

describe("the route sketch on a live globe, from world view to the street", () => {
  const { detail, route } = japanTrip();
  const days = routeByDay(route.points, detail.trip.startDate, detail.trip.endDate);
  const labels = mapLabels(detail);
  const focus = sketchFocus(days, detail.visits, labels) ?? [];
  const height = 400;
  const base = {
    days,
    labels,
    references: REFERENCE_CITIES,
    highlight: null,
    fit: focus,
    focused: true,
    width: WIDTH,
    height,
    showRefs: false,
    reserveCredit: true,
    reserveMapChrome: true,
    clip: true,
  };
  const legs = days.filter((d) => d.role !== "middle");
  const outside = (p: { x: number; y: number }) =>
    p.x < 0 || p.x > WIDTH || p.y < 0 || p.y > height;

  it("draws both flights whole, curved along their great circles, at world view", () => {
    const { project, live } = globe({ lat: 36, lon: 133 }, 150, height);
    const layout = layoutRouteSketch({ ...base, project, live });
    expect(legs).toHaveLength(2);
    for (const day of legs) {
      expect(layout.skips.get(day.day)?.size).toBe(0);
      const pts = pathPoints(layout.paths.get(day.day));
      // One unbroken line, with more points than the day has (the curves).
      expect(pts.filter((p) => p.pen === "M")).toHaveLength(1);
      expect(pts.length).toBeGreaterThan(day.points.length);
    }
    expect(layout.cues).toEqual([]);
  });

  it("drops points and markers on the far side of the globe", () => {
    // Centred over the Horn of Africa: Korea, at the limb, still faces the
    // camera, Tokyo is round the back.
    const { project, live } = globe({ lat: 10, lon: 35 }, 150, height);
    const layout = layoutRouteSketch({ ...base, project, live });
    let drawn = 0;
    for (const day of days) {
      for (const p of pathPoints(layout.paths.get(day.day))) {
        drawn++;
        // Every drawn point lies on the visible disc's near side.
        expect(Math.hypot(p.x - WIDTH / 2, p.y - height / 2)).toBeLessThanOrEqual(150.1);
      }
    }
    expect(drawn).toBeGreaterThan(0);
    // Some of the trip's points are round the back; none of them is drawn.
    const hidden = days.flatMap((d) => d.points).filter((p) => !live.visible(p));
    expect(hidden.length).toBeGreaterThan(0);
    expect(layout.markers.every((m) => live.visible(m.label))).toBe(true);
    for (const { cue } of layout.cues) {
      expect(Number.isFinite(cue.x) && Number.isFinite(cue.y)).toBe(true);
    }
  });

  it("at a regional zoom with Korea off-view cues both legs, with the distance", () => {
    const center = { lat: 35.6, lon: 139.6 };
    const project = camera(center, 6, height);
    const layout = layoutRouteSketch({
      ...base,
      project,
      live: { visible: () => true, center },
    });
    expect(layout.cues.map((c) => c.role).sort()).toEqual(["back", "out"]);
    for (const { text } of layout.cues) expect(text?.value).toMatch(/km$/);
  });

  it("never draws a flight across the view with both ends outside it, at any zoom", () => {
    const center = { lat: 35.68, lon: 139.77 };
    for (const zoom of [1, 3, 5, 7, 9, 12, 15]) {
      const project = camera(center, zoom, height);
      const layout = layoutRouteSketch({
        ...base,
        project,
        live: { visible: () => true, center },
      });
      for (const day of days) {
        const pts = pathPoints(layout.paths.get(day.day));
        for (let i = 1; i < pts.length; i++) {
          if (pts[i].pen !== "L") continue;
          const a = pts[i - 1];
          const b = pts[i];
          // A drawn piece through the view has an end in it: a flight is
          // drawn in ≤50 km steps, and a cut one is not drawn at all.
          const through = crosses([a, b], { x: 0, y: 0, w: WIDTH, h: height });
          const span = Math.hypot(b.x - a.x, b.y - a.y);
          expect(through && outside(a) && outside(b) && span > Math.max(WIDTH, height)).toBe(false);
        }
      }
    }
  });
});

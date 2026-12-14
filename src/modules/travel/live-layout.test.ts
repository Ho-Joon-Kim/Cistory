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

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitMercator, mercX, mercY, staticMapUrl } from "./basemap";
import { mapLabels, routeByDay } from "./detail-model";
import { REFERENCE_CITIES } from "./reference-cities";
import { sketchFocus } from "./sketch-focus";
import { japanTrip } from "./testing/japan-trip.fixture";

// Hong Kong: the airport at Chek Lap Kok and Tsim Sha Tsui (Kowloon).
const HK = [
  { lat: 22.308, lon: 113.9185 },
  { lat: 22.2976, lon: 114.1722 },
];

describe("fitMercator", () => {
  it("fits the points inside the padded frame", () => {
    const frame = fitMercator(HK, 506, 360, 40);
    for (const p of HK.map(frame.project)) {
      expect(p.x).toBeGreaterThanOrEqual(40 - 2);
      expect(p.x).toBeLessThanOrEqual(506 - 40 + 2);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(360);
    }
    // The wide side spans the frame (to within the zoom's 2-decimal rounding).
    const [a, b] = HK.map(frame.project);
    expect(Math.abs(b.x - a.x)).toBeCloseTo(506 - 80, -1);
  });

  it("projects with the centre and zoom it hands the Static Images API", () => {
    const frame = fitMercator(HK, 506, 360, 40);
    expect(frame.zoom).toBe(Math.round(frame.zoom * 100) / 100);
    expect(frame.center.lon).toBe(Math.round(frame.center.lon * 1e6) / 1e6);
    // The centre lands in the middle of the frame…
    const c = frame.project(frame.center);
    expect(c.x).toBeCloseTo(253, 6);
    expect(c.y).toBeCloseTo(180, 6);
    // …and one CSS px is 1 / (512 · 2^zoom) of the world, as in Mapbox's
    // 512-px tile pyramid.
    const world = 512 * 2 ** frame.zoom;
    const east = frame.project({ lat: frame.center.lat, lon: frame.center.lon + 360 / world });
    expect(east.x - c.x).toBeCloseTo(1, 6);
    const p = HK[0];
    const q = frame.project(p);
    expect(q.y - c.y).toBeCloseTo((mercY(p.lat) - mercY(frame.center.lat)) * world, 6);
    expect(q.x - c.x).toBeCloseTo((mercX(p.lon) - mercX(frame.center.lon)) * world, 6);
  });

  it("keeps the zoom inside the API's range for a single spot", () => {
    const frame = fitMercator([HK[0], HK[0]], 200, 232, 18);
    expect(frame.zoom).toBeLessThanOrEqual(22);
    expect(Number.isFinite(frame.project(HK[0]).x)).toBe(true);
  });
});

describe("staticMapUrl", () => {
  const frame = fitMercator(HK, 506, 360, 40);

  it("asks for the frame's centre, zoom and size at 2x, themed, without logo", () => {
    const url = new URL(staticMapUrl(frame, "dark", "pk.test") ?? "");
    expect(url.origin).toBe("https://api.mapbox.com");
    expect(url.pathname).toBe(
      `/styles/v1/mapbox/dark-v11/static/${frame.center.lon},${frame.center.lat},${frame.zoom},0/506x360@2x`
    );
    expect(url.searchParams.get("access_token")).toBe("pk.test");
    expect(url.searchParams.get("logo")).toBe("false");
    expect(url.searchParams.get("attribution")).toBe("false");
    expect(staticMapUrl(frame, "light", "pk.test")).toContain("/light-v11/");
  });

  it("sends nothing about the route itself", () => {
    const url = staticMapUrl(frame, "light", "pk.test") ?? "";
    for (const p of HK) expect(url).not.toContain(String(p.lon));
    expect(url).not.toMatch(/path|geojson|pin-/);
  });

  it("is null without a token", () => {
    expect(staticMapUrl(frame, "light", "")).toBeNull();
  });

  it("asks for the same area smaller past the API's 1280 px limit", () => {
    const wide = fitMercator(HK, 2560, 600, 40);
    const url = staticMapUrl(wide, "light", "pk.test") ?? "";
    expect(url).toContain(`,${Math.round((wide.zoom - 1) * 100) / 100},0/1280x300@2x`);
  });
});

describe("TripRouteSketch basemap", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const { detail, route } = japanTrip();
  const days = routeByDay(route.points, detail.trip.startDate, detail.trip.endDate);
  const labels = mapLabels(detail);
  const focus = sketchFocus(days, detail.visits, labels);

  async function render() {
    const { TripRouteSketch } = await import("./components/TripRouteSketch");
    return renderToStaticMarkup(
      createElement(TripRouteSketch, {
        days,
        labels,
        references: REFERENCE_CITIES,
        focus,
        ariaLabel: "경로",
      })
    );
  }

  it("without a token draws today's sketch: grid and reference cities", async () => {
    vi.stubEnv("NEXT_PUBLIC_MAPBOX_TOKEN", "");
    vi.resetModules();
    const html = await render();
    expect(html).toContain('data-basemap="off"');
    expect(html).toContain('data-ref="도쿄"');
    expect(html).not.toContain("<img");
  });

  it("with a token leaves place names to the map and keeps the route's own labels", async () => {
    vi.stubEnv("NEXT_PUBLIC_MAPBOX_TOKEN", "pk.test");
    vi.resetModules();
    const html = await render();
    expect(html).toContain('data-basemap="pending"');
    expect(html).not.toContain("data-ref=");
    // The edge cues still say where the legs lead.
    expect(html).toContain("집에서 · 1,150km");
    // The image is requested only once mounted (the theme is client-side).
    expect(html).not.toContain("api.mapbox.com");
  });
});

import { describe, expect, it } from "vitest";
import { centralAngle, EARTH_KM, greatCircleBetween, greatCirclePoint } from "./great-circle";
import { kmBetween } from "./sketch-focus";

const incheon = { lat: 37.46, lon: 126.44 };
const narita = { lat: 35.77, lon: 140.39 };

describe("great circles", () => {
  it("measures the central angle like the haversine distance", () => {
    const km = kmBetween(incheon, narita);
    expect(Math.abs(centralAngle(incheon, narita) * EARTH_KM - km) / km).toBeLessThan(0.005);
  });

  it("interpolates the ends and stays on the arc", () => {
    expect(greatCirclePoint(incheon, narita, 0).lat).toBeCloseTo(incheon.lat, 6);
    expect(greatCirclePoint(incheon, narita, 1).lon).toBeCloseTo(narita.lon, 6);
    const mid = greatCirclePoint(incheon, narita, 0.5);
    expect(kmBetween(incheon, mid)).toBeCloseTo(kmBetween(mid, narita), 0);
  });

  it("samples a long hop about every 50 km, interior points only", () => {
    const pts = greatCircleBetween(incheon, narita);
    expect(pts.length).toBeGreaterThan(20);
    expect(kmBetween(incheon, pts[0])).toBeLessThanOrEqual(51);
    expect(kmBetween(pts[pts.length - 1], narita)).toBeLessThanOrEqual(51);
    for (let i = 1; i < pts.length; i++)
      expect(kmBetween(pts[i - 1], pts[i])).toBeLessThanOrEqual(51);
  });

  it("bows toward the pole on an east-west flight, continuous across the antimeridian", () => {
    const seoul = { lat: 37.5, lon: 127 };
    const sf = { lat: 37.6, lon: -122.4 };
    const pts = greatCircleBetween(seoul, sf);
    expect(Math.max(...pts.map((p) => p.lat))).toBeGreaterThan(50);
    for (let i = 1; i < pts.length; i++)
      expect(Math.abs(pts[i].lon - pts[i - 1].lon)).toBeLessThan(10);
  });
});

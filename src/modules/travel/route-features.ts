/**
 * The trip route as GeoJSON for the live map's own line layers (TripLiveMap):
 * built once per route, not per camera frame. Each day's ground runs are one
 * line; each long hop (a flight, ≥ LONG_HOP_KM) is its own line along its
 * great circle, with an id the view can hide when the flight passes over it
 * (see passOvers). The map draws, projects and hides the far side of the
 * globe itself.
 */
import type { Feature, FeatureCollection, Point as GeoPoint, LineString } from "geojson";
import type { RouteDay } from "./detail-model";
import { greatCircleBetween } from "./great-circle";
import { kmBetween, LONG_HOP_KM } from "./sketch-focus";

interface Point {
  lat: number;
  lon: number;
}

export interface RouteLineProps {
  day: string;
  role: RouteDay["role"];
  /** `${day}:${hop}` for a flight (hop i → i + 1 of the day's points), "" for a ground run. */
  flight: string;
}

export interface MarkerProps {
  key: string;
  kind: "anchor" | "station";
}

export function flightId(day: string, hop: number): string {
  return `${day}:${hop}`;
}

/**
 * Coordinates with longitudes unwrapped so no step jumps more than 180°: a
 * line over the antimeridian (a flight across the Pacific) then runs the
 * short way instead of around the world.
 */
export function unwrapped(points: readonly Point[]): [number, number][] {
  const out: [number, number][] = [];
  let prev: number | null = null;
  for (const p of points) {
    let lon = p.lon;
    if (prev !== null) {
      while (lon - prev > 180) lon -= 360;
      while (lon - prev < -180) lon += 360;
    }
    out.push([lon, p.lat]);
    prev = lon;
  }
  return out;
}

function line(
  points: readonly Point[],
  props: RouteLineProps
): Feature<LineString, RouteLineProps> {
  return {
    type: "Feature",
    properties: props,
    geometry: { type: "LineString", coordinates: unwrapped(points) },
  };
}

/** Each day's ground runs and flights as lines (a single-point run draws nothing and is left out). */
export function routeLines(
  days: readonly RouteDay[]
): FeatureCollection<LineString, RouteLineProps> {
  const features: Feature<LineString, RouteLineProps>[] = [];
  for (const day of days) {
    const pts = day.points;
    let run: Point[] = pts.length > 0 ? [pts[0]] : [];
    const flush = () => {
      if (run.length >= 2) features.push(line(run, { day: day.day, role: day.role, flight: "" }));
    };
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (kmBetween(a, b) >= LONG_HOP_KM) {
        flush();
        features.push(
          line([a, ...greatCircleBetween(a, b), b], {
            day: day.day,
            role: day.role,
            flight: flightId(day.day, i),
          })
        );
        run = [b];
      } else {
        run.push(b);
      }
    }
    flush();
  }
  return { type: "FeatureCollection", features };
}

/** Saved places and stations as points, keyed like their labels. */
export function markerPoints(
  labels: readonly { key: string; lat: number; lon: number; kind?: "anchor" | "station" }[]
): FeatureCollection<GeoPoint, MarkerProps> {
  return {
    type: "FeatureCollection",
    features: labels.map((l) => ({
      type: "Feature",
      properties: { key: l.key, kind: l.kind ?? "anchor" },
      geometry: { type: "Point", coordinates: [l.lon, l.lat] },
    })),
  };
}

/** The flight ids of hops a view leaves undrawn (layoutRouteSketch's `skips`). */
export function skippedFlights(skips: ReadonlyMap<string, ReadonlySet<number>>): string[] {
  return [...skips].flatMap(([day, hops]) => [...hops].map((hop) => flightId(day, hop)));
}

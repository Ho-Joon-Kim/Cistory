/**
 * Zoom-dependent route detail for the live trip map. The whole-trip route
 * (`/api/trips/:id/route-points`) is capped at MAX_ROUTE_POINTS for the whole
 * trip, which is a few hundred metres between points: fine for the trip's
 * frame, a straight chord through the streets once the map is zoomed in. Past
 * DETAIL_MIN_ZOOM the map asks for the area in view (`?bbox=&zoom=`) at a
 * tolerance of about one screen pixel, and that detail replaces the overview
 * inside the area it covers. Pure: shared by the route and the client.
 */
import type { RouteDay } from "./detail-model";

export interface Bbox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * The map asks for detail from this zoom in. At Mapbox zoom 11 one screen
 * pixel is ~35 m at Hong Kong's latitude: the first zoom where the overview's
 * spacing (~50 m simplification, then stride-sampled down to 1,000 points for
 * a whole trip) shows as straight chords across blocks.
 */
export const DETAIL_MIN_ZOOM = 11;
/** Past street level detail stops getting finer (the map's max zoom is 17). */
export const DETAIL_MAX_ZOOM = 18;
/**
 * Points one detail response carries at most. At one pixel of tolerance this
 * is several screen-widths of dense street wiggle — the requested area is
 * about two viewports square — while staying ~350 KB of JSON (much less
 * gzipped) and trivial for a GL line layer. Measured on the densest trip (Hong
 * Kong, 102k raw points): central Kowloon at zoom 11 → 1.8k points, zoom 13 →
 * 4.2k, zoom 17 → 3.0k; only around zoom 15 does the cap bind.
 */
export const DETAIL_MAX_POINTS = 5000;
/**
 * Raw GPS rows (and road-matched shape points) the database hands over before
 * simplification, stride-sampled in SQL like the overview. Generous against
 * DETAIL_MAX_POINTS because simplification drops most of a dense street-level
 * trace (a stop's points collapse to one).
 */
export const DETAIL_SQL_CAP = 20_000;
/**
 * Largest bbox side accepted, degrees. A viewport at DETAIL_MIN_ZOOM spans
 * well under a degree; this only bounds abuse.
 */
export const DETAIL_MAX_SPAN_DEG = 4;
/** The server reads this share of the bbox's size past each side. */
export const DETAIL_MARGIN_SHARE = 0.25;
/** Mapbox GL's ground resolution at zoom 0 on the equator (512 px tiles), metres per pixel. */
const METERS_PER_PIXEL_Z0 = 78_271.517;

const MAX_LAT = 85.0511;

/** `minLon,minLat,maxLon,maxLat` → a bbox; null when malformed, out of range, empty or too big. */
export function parseBbox(value: string | null): Bbox | null {
  if (!value) return null;
  const parts = value.split(",");
  if (parts.length !== 4 || parts.some((p) => p.trim() === "")) return null;
  const [west, south, east, north] = parts.map(Number);
  if (![west, south, east, north].every(Number.isFinite)) return null;
  if (west < -180 || east > 180 || south < -90 || north > 90) return null;
  // No antimeridian-crossing boxes: the client never asks for one.
  if (west >= east || south >= north) return null;
  if (east - west > DETAIL_MAX_SPAN_DEG || north - south > DETAIL_MAX_SPAN_DEG) return null;
  return { west, south, east, north };
}

/** An integer zoom in [DETAIL_MIN_ZOOM, DETAIL_MAX_ZOOM] (higher clamps), else null. */
export function parseDetailZoom(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const zoom = Number(value);
  if (!Number.isInteger(zoom) || zoom < DETAIL_MIN_ZOOM) return null;
  return Math.min(zoom, DETAIL_MAX_ZOOM);
}

/** The bbox grown by `share` of its size past each side, clamped to the world. */
export function expandBbox(b: Bbox, share: number): Bbox {
  const dx = (b.east - b.west) * share;
  const dy = (b.north - b.south) * share;
  return {
    west: Math.max(-180, b.west - dx),
    south: Math.max(-90, b.south - dy),
    east: Math.min(180, b.east + dx),
    north: Math.min(90, b.north + dy),
  };
}

export function metersPerPixel(zoom: number, lat: number): number {
  return (METERS_PER_PIXEL_Z0 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

/**
 * The simplification distance for a zoom: one screen pixel at the bbox's
 * latitude (a point closer than that to the last kept one can't change the
 * drawn line), never under a metre (GPS noise is several).
 */
export function detailToleranceM(zoom: number, lat: number): number {
  return Math.max(1, metersPerPixel(zoom, lat));
}

const tileX = (lon: number, z: number) => ((lon + 180) / 360) * 2 ** z;
const tileY = (lat: number, z: number) => {
  const phi = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2) * 2 ** z;
};
const tileLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const tileLat = (y: number, z: number) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
};

export interface DetailRequest {
  /** Cache key: the zoom and the tile range. */
  key: string;
  bbox: Bbox;
  zoom: number;
}

/**
 * What to ask for a view: null below DETAIL_MIN_ZOOM. The view's bounds are
 * snapped outward to the map's own tile grid at the (integer) zoom, so small
 * pans inside the same tiles reuse one response and the cache key is stable.
 */
export function detailRequest(bounds: Bbox, zoom: number): DetailRequest | null {
  if (!Number.isFinite(zoom) || zoom < DETAIL_MIN_ZOOM) return null;
  if (bounds.west >= bounds.east) return null;
  const z = Math.min(Math.floor(zoom), DETAIL_MAX_ZOOM);
  const x0 = Math.floor(tileX(Math.max(-180, bounds.west), z));
  const x1 = Math.ceil(tileX(Math.min(180, bounds.east), z));
  const y0 = Math.floor(tileY(bounds.north, z));
  const y1 = Math.ceil(tileY(bounds.south, z));
  const bbox = {
    west: tileLon(x0, z),
    south: tileLat(y1, z),
    east: tileLon(x1, z),
    north: tileLat(y0, z),
  };
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  const rounded = {
    west: round(bbox.west),
    south: round(bbox.south),
    east: round(bbox.east),
    north: round(bbox.north),
  };
  if (
    rounded.east - rounded.west > DETAIL_MAX_SPAN_DEG ||
    rounded.north - rounded.south > DETAIL_MAX_SPAN_DEG
  )
    return null;
  return { key: `${z}/${x0}-${x1}/${y0}-${y1}`, bbox: rounded, zoom: z };
}

export function bboxParam(b: Bbox): string {
  return `${b.west},${b.south},${b.east},${b.north}`;
}

export interface RouteDetailPoint {
  lat: number;
  lon: number;
  accuracy: number | null;
  timestamp: string;
}

export interface RouteDetail {
  /** The area the points cover completely (the request's bbox plus the server's margin). */
  bbox: Bbox;
  zoom: number;
  points: RouteDetailPoint[];
}

const inBbox = (p: { lat: number; lon: number }, b: Bbox) =>
  p.lat >= b.south && p.lat <= b.north && p.lon >= b.west && p.lon <= b.east;

/**
 * The route with the detail swapped in where it applies: inside the detail's
 * bbox a day's overview points give way to the detail's points of that day
 * (the detail holds every point there, so an overview point inside is a
 * coarser copy); outside it the overview stays. Points stay in time order.
 * A day the detail doesn't touch keeps its identity (and its cached curve).
 */
export function mergeRouteDetail(
  days: RouteDay[],
  detail: RouteDetail,
  dayOf: (timestamp: string) => string
): RouteDay[] {
  const byDay = new Map<string, RouteDetailPoint[]>();
  for (const p of detail.points) {
    const day = dayOf(p.timestamp);
    const list = byDay.get(day);
    if (list) list.push(p);
    else byDay.set(day, [p]);
  }
  return days.map((day) => {
    const extra = byDay.get(day.day) ?? [];
    const kept = day.points.filter((p) => !inBbox(p, detail.bbox));
    if (extra.length === 0 && kept.length === day.points.length) return day;
    const points = [...kept, ...extra].sort((a, b) =>
      a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0
    );
    return { ...day, points };
  });
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** The detail response, checked; throws on anything else. */
export function parseRouteDetail(value: unknown): RouteDetail {
  const v = value as Record<string, unknown> | null;
  const bbox = v?.bbox as Record<string, unknown> | undefined;
  if (
    !v ||
    typeof v !== "object" ||
    !bbox ||
    !["west", "south", "east", "north"].every((k) => isFiniteNumber(bbox[k])) ||
    !isFiniteNumber(v.zoom) ||
    !Array.isArray(v.points) ||
    !v.points.every(
      (p) =>
        p &&
        typeof p === "object" &&
        isFiniteNumber(p.lat) &&
        isFiniteNumber(p.lon) &&
        (p.accuracy === null || isFiniteNumber(p.accuracy)) &&
        typeof p.timestamp === "string" &&
        !Number.isNaN(Date.parse(p.timestamp))
    )
  ) {
    throw new Error("여행 경로 상세 응답 형식이 올바르지 않아요");
  }
  return value as RouteDetail;
}

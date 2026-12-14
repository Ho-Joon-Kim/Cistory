/**
 * Web Mercator framing shared by the trip sketches and the Mapbox Static
 * Images basemap drawn under them. The sketch projects with exactly the centre
 * and zoom the image is requested at, so the routes sit on the image's streets.
 *
 * Mapbox GL styles (and the Static Images API that renders them) use 512 px
 * tiles: at zoom z the world is 512 · 2^z px wide.
 */

interface Point {
  lat: number;
  lon: number;
}

const TILE = 512;
/** Web Mercator's latitude limit; the Static Images API rejects centres past it. */
const MAX_LAT = 85.0511;
/** Static Images API bounds: zoom 0–22, each side at most 1280 px. */
const MIN_ZOOM = 0;
const MAX_ZOOM = 22;
const MAX_SIDE = 1280;

/** Normalized Web Mercator x (0 at 180°W, 1 at 180°E). */
export function mercX(lon: number): number {
  return (lon + 180) / 360;
}

/** Normalized Web Mercator y (0 at the top, 1 at the bottom). */
export function mercY(lat: number): number {
  const s = Math.sin((Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

function lonOf(x: number): number {
  return x * 360 - 180;
}

function latOf(y: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/** Normalized Mercator spans of the points (each at least a hair, never zero). */
export function mercatorSpans(points: readonly Point[]): { x: number; y: number } {
  const xs = points.map((p) => mercX(p.lon));
  const ys = points.map((p) => mercY(p.lat));
  return {
    x: Math.max(Math.max(...xs) - Math.min(...xs), 1e-9),
    y: Math.max(Math.max(...ys) - Math.min(...ys), 1e-9),
  };
}

export interface MercatorFrame {
  /** Map centre as sent to the Static Images API (rounded to 6 decimals). */
  center: Point;
  /** Fractional zoom as sent to the Static Images API (2 decimals). */
  zoom: number;
  width: number;
  height: number;
  project: (p: Point) => { x: number; y: number };
}

/**
 * Fit the points into width × height minus `pad` on each side. The centre and
 * zoom are rounded the way the Static Images API reads them (6 and 2 decimals;
 * a zoom rounded up reaches into the padding by under 0.4%), and the
 * projection is built from the rounded values so the image and the drawing
 * coincide.
 */
export function fitMercator(
  points: readonly Point[],
  width: number,
  height: number,
  pad: number
): MercatorFrame {
  const xs = points.map((p) => mercX(p.lon));
  const ys = points.map((p) => mercY(p.lat));
  const span = mercatorSpans(points);
  const scale = Math.min(
    Math.max(width - pad * 2, 1) / span.x,
    Math.max(height - pad * 2, 1) / span.y
  );
  const rawZoom = Math.log2(scale / TILE);
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(rawZoom * 100) / 100));
  const center = {
    lat: round6(latOf((Math.min(...ys) + Math.max(...ys)) / 2)),
    lon: round6(lonOf((Math.min(...xs) + Math.max(...xs)) / 2)),
  };
  const world = TILE * 2 ** zoom;
  const cx = mercX(center.lon);
  const cy = mercY(center.lat);
  return {
    center,
    zoom,
    width,
    height,
    project: (p) => ({
      x: width / 2 + (mercX(p.lon) - cx) * world,
      y: height / 2 + (mercY(p.lat) - cy) * world,
    }),
  };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export type BasemapTheme = "light" | "dark";

/**
 * Mapbox Static Images URL for a frame, or null when it can't be drawn (no
 * token, a degenerate size). Only the centre and zoom leave the app — never
 * the route. A frame wider or taller than the API's 1280 px limit is requested
 * smaller at a proportionally lower zoom: the same area, scaled up on screen.
 * The logo and attribution are off in the image; the sketch sets its own
 * attribution line.
 */
export function staticMapUrl(
  frame: Pick<MercatorFrame, "center" | "zoom" | "width" | "height">,
  theme: BasemapTheme,
  token: string
): string | null {
  if (!token || frame.width < 1 || frame.height < 1) return null;
  const f = Math.min(1, MAX_SIDE / frame.width, MAX_SIDE / frame.height);
  const w = Math.max(1, Math.round(frame.width * f));
  const h = Math.max(1, Math.round(frame.height * f));
  const zoom = Math.max(MIN_ZOOM, Math.round((frame.zoom + Math.log2(f)) * 100) / 100);
  const style = theme === "dark" ? "dark-v11" : "light-v11";
  const at = `${frame.center.lon},${frame.center.lat},${zoom},0`;
  const query = new URLSearchParams({
    access_token: token,
    attribution: "false",
    logo: "false",
  });
  return `https://api.mapbox.com/styles/v1/mapbox/${style}/static/${at}/${w}x${h}@2x?${query}`;
}

/**
 * Great-circle sampling for drawing long hops (flights) on a live map: a
 * straight screen line between two airports is right on neither the globe nor
 * Web Mercator, so a long hop is drawn through points along its great circle.
 */

interface Point {
  lat: number;
  lon: number;
}

const RAD = Math.PI / 180;

function toVec({ lat, lon }: Point): [number, number, number] {
  const phi = lat * RAD;
  const lam = lon * RAD;
  return [Math.cos(phi) * Math.cos(lam), Math.cos(phi) * Math.sin(lam), Math.sin(phi)];
}

/** Central angle between two points, radians. */
export function centralAngle(a: Point, b: Point): number {
  const [ax, ay, az] = toVec(a);
  const [bx, by, bz] = toVec(b);
  const dot = Math.max(-1, Math.min(1, ax * bx + ay * by + az * bz));
  return Math.acos(dot);
}

/** The point a fraction `f` of the way from `a` to `b` along their great circle. */
export function greatCirclePoint(a: Point, b: Point, f: number): Point {
  const d = centralAngle(a, b);
  if (d < 1e-12) return { lat: a.lat, lon: a.lon };
  const s = Math.sin(d);
  const ka = Math.sin((1 - f) * d) / s;
  const kb = Math.sin(f * d) / s;
  const [ax, ay, az] = toVec(a);
  const [bx, by, bz] = toVec(b);
  const x = ka * ax + kb * bx;
  const y = ka * ay + kb * by;
  const z = ka * az + kb * bz;
  return {
    lat: Math.atan2(z, Math.hypot(x, y)) / RAD,
    lon: Math.atan2(y, x) / RAD,
  };
}

export const EARTH_KM = 6371;

/**
 * The points strictly between `a` and `b` along their great circle, about
 * `stepKm` apart (none when the hop is shorter than a step). Longitudes are
 * unwrapped to run on from `a` without a 360° jump, so a hop over the
 * antimeridian stays one continuous line in Web Mercator too.
 */
export function greatCircleBetween(a: Point, b: Point, stepKm = 50): Point[] {
  const km = centralAngle(a, b) * EARTH_KM;
  const n = Math.floor(km / stepKm);
  const out: Point[] = [];
  let prevLon = a.lon;
  for (let i = 1; i <= n; i++) {
    const f = i / (n + 1);
    const p = greatCirclePoint(a, b, f);
    let lon = p.lon;
    while (lon - prevLon > 180) lon -= 360;
    while (lon - prevLon < -180) lon += 360;
    prevLon = lon;
    out.push({ lat: p.lat, lon });
  }
  return out;
}

/**
 * The trip route's database reads behind `/api/trips/:id/route-points`:
 * the whole-trip overview (capped at MAX_ROUTE_POINTS) and the zoom-dependent
 * detail for one area (see route-detail.ts). Owner-scoped: every query filters
 * by the user, and a trip that isn't theirs reads as missing.
 */
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import {
  type getDb,
  locationPoints,
  segmentRouteMatches,
  transportationSegments,
  trips,
} from "@/db";
import { timestampFromDriver, timestampParam } from "@/db/sql";
import { getKstDateWindow } from "@/lib/date-key";
import { assembleTrackShape } from "@/modules/location/services/route-match/track-shape";
import {
  type Bbox,
  DETAIL_MARGIN_SHARE,
  DETAIL_MAX_POINTS,
  DETAIL_SQL_CAP,
  detailToleranceM,
  expandBbox,
} from "./route-detail";
import {
  getSampledRowNumbers,
  MAX_ROUTE_POINTS,
  type RoutePointRow,
  simplifyRoutePoints,
} from "./route-points";

type Db = ReturnType<typeof getDb>;

const MIN_ROUTE_DISTANCE_M = 50;
const MAX_ACCURACY_M = 200;

async function ownedTripWindow(db: Db, userId: string, tripId: string) {
  const [trip] = await db
    .select({ id: trips.id, startDate: trips.startDate, endDate: trips.endDate })
    .from(trips)
    .where(and(eq(trips.id, tripId), eq(trips.userId, userId)))
    .limit(1);
  return trip ? getKstDateWindow(trip.startDate, trip.endDate) : null;
}

/**
 * Keep at most `cap` of `rows` (first and last always), as the SQL stride
 * does; `rows` already within the cap are returned as they are.
 */
function capRows<T>(rows: T[], cap: number): T[] {
  return rows.length <= cap
    ? rows
    : getSampledRowNumbers(rows.length, cap).map((rowNumber) => rows[rowNumber - 1]);
}

/**
 * Stride predicate over `row_number`/`total_count` (see getSampledRowNumbers):
 * every row when the total fits the cap, else the first, the last, and every
 * k-th between.
 */
function strideSql(cap: number) {
  return sql`
    total_count <= ${cap}
    OR row_number = 1
    OR row_number = total_count
    OR (
      row_number > 1
      AND row_number < total_count
      AND mod(
        row_number - 2,
        greatest(1, ceil((total_count - 2)::numeric / ${cap - 2})::bigint)
      ) = 0
    )`;
}

function toResponsePoints(rows: RoutePointRow[]) {
  return rows.map((row) => ({
    lat: Number(row.lat),
    lon: Number(row.lon),
    accuracy: row.accuracy == null ? null : Number(row.accuracy),
    timestamp: new Date(row.timestamp).toISOString(),
  }));
}

function rawRowsOf(rows: Record<string, unknown>[]): RoutePointRow[] {
  return rows.map((row) => ({
    lat: Number(row.lat),
    lon: Number(row.lon),
    accuracy: row.accuracy == null ? null : Number(row.accuracy),
    timestamp: timestampFromDriver(locationPoints.timestamp, row.timestamp),
  }));
}

/** The whole trip's route, or null when the trip is missing or not the user's. */
export async function loadTripRoute(db: Db, userId: string, tripId: string) {
  const window = await ownedTripWindow(db, userId, tripId);
  if (!window) return null;

  const segmentRowsPromise = db
    .select({
      startTime: transportationSegments.startTime,
      shape: segmentRouteMatches.shape,
    })
    .from(transportationSegments)
    .leftJoin(segmentRouteMatches, eq(segmentRouteMatches.segmentId, transportationSegments.id))
    .where(
      and(
        eq(transportationSegments.userId, userId),
        gte(transportationSegments.startTime, window.start),
        lt(transportationSegments.startTime, window.end)
      )
    )
    .orderBy(asc(transportationSegments.startTime));

  // Raw-point sampling happens inside PostgreSQL, so only a bounded set of raw rows is
  // decoded in JS below (first/last rows are explicit exceptions; the stride allows at
  // most cap-2 middles). Segment shapes are not sampled in SQL, though: every
  // segmentRouteMatches.shape row in the trip window is decoded and merged whole by
  // assembleTrackShape — the largest trip today holds roughly 35,000 road-mode points.
  // The response is still capped at MAX_ROUTE_POINTS, just later, after
  // simplifyRoutePoints/getSampledRowNumbers downsample the assembled result.
  const rawPointsPromise = db.execute(sql`
    WITH filtered AS (
      SELECT
        lat,
        lon,
        accuracy,
        timestamp,
        row_number() OVER (ORDER BY timestamp, id) AS row_number,
        count(*) OVER () AS total_count
      FROM location_points
      WHERE user_id = ${userId}
        AND timestamp >= ${timestampParam(locationPoints.timestamp, window.start)}
        AND timestamp < ${timestampParam(locationPoints.timestamp, window.end)}
        AND (anomaly IS NULL OR anomaly = false)
        AND (accuracy IS NULL OR accuracy <= ${MAX_ACCURACY_M})
    ), sampled AS (
      SELECT lat, lon, accuracy, timestamp
      FROM filtered
      WHERE ${strideSql(MAX_ROUTE_POINTS)}
    )
    SELECT lat, lon, accuracy, timestamp
    FROM sampled
    ORDER BY timestamp
  `);
  const [segmentRows, result] = await Promise.all([segmentRowsPromise, rawPointsPromise]);
  const sampledRows = rawRowsOf(result.rows);
  const assembledRows = assembleTrackShape(segmentRows, sampledRows);
  const simplifiedRows = simplifyRoutePoints(assembledRows, MIN_ROUTE_DISTANCE_M);
  const points = toResponsePoints(capRows(simplifiedRows, MAX_ROUTE_POINTS));

  return {
    points,
    count: points.length,
    rawSampledCount: sampledRows.length,
    maxPoints: MAX_ROUTE_POINTS,
  };
}

/**
 * The trip's route inside one area at one zoom, or null when the trip is
 * missing or not the user's. Road-matched shapes are preferred where they
 * exist (assembleTrackShape), raw GPS fills the rest; both are filtered to the
 * bbox grown by DETAIL_MARGIN_SHARE and stride-capped at DETAIL_SQL_CAP in
 * SQL, then simplified at about one screen pixel for `zoom` and capped at
 * DETAIL_MAX_POINTS. The response's bbox is the grown one: the area the points
 * cover completely.
 */
export async function loadTripRouteDetail(
  db: Db,
  userId: string,
  tripId: string,
  bbox: Bbox,
  zoom: number
) {
  const window = await ownedTripWindow(db, userId, tripId);
  if (!window) return null;
  const area = expandBbox(bbox, DETAIL_MARGIN_SHARE);

  // Every matched segment's shape, unnested and cut to the area, sampled in SQL.
  const shapePromise = db.execute(sql`
    WITH filtered AS (
      SELECT
        s.id AS segment_id,
        s.start_time,
        (e.value->>0)::float8 AS lat,
        (e.value->>1)::float8 AS lon,
        (e.value->>2)::float8 AS epoch_ms,
        row_number() OVER (ORDER BY s.start_time, s.id, e.ordinality) AS row_number,
        count(*) OVER () AS total_count
      FROM transportation_segments s
      JOIN segment_route_matches m ON m.segment_id = s.id AND m.user_id = s.user_id
      CROSS JOIN LATERAL jsonb_array_elements(m.shape) WITH ORDINALITY AS e(value, ordinality)
      WHERE s.user_id = ${userId}
        AND s.start_time >= ${timestampParam(transportationSegments.startTime, window.start)}
        AND s.start_time < ${timestampParam(transportationSegments.startTime, window.end)}
        AND m.shape IS NOT NULL
        AND jsonb_typeof(m.shape) = 'array'
        AND (e.value->>0)::float8 BETWEEN ${area.south} AND ${area.north}
        AND (e.value->>1)::float8 BETWEEN ${area.west} AND ${area.east}
    )
    SELECT segment_id, start_time, lat, lon, epoch_ms
    FROM filtered
    WHERE ${strideSql(DETAIL_SQL_CAP)}
    ORDER BY row_number
  `);

  const rawPromise = db.execute(sql`
    WITH filtered AS (
      SELECT
        lat,
        lon,
        accuracy,
        timestamp,
        row_number() OVER (ORDER BY timestamp, id) AS row_number,
        count(*) OVER () AS total_count
      FROM location_points
      WHERE user_id = ${userId}
        AND timestamp >= ${timestampParam(locationPoints.timestamp, window.start)}
        AND timestamp < ${timestampParam(locationPoints.timestamp, window.end)}
        AND (anomaly IS NULL OR anomaly = false)
        AND (accuracy IS NULL OR accuracy <= ${MAX_ACCURACY_M})
        AND lat BETWEEN ${area.south} AND ${area.north}
        AND lon BETWEEN ${area.west} AND ${area.east}
    )
    SELECT lat, lon, accuracy, timestamp
    FROM filtered
    WHERE ${strideSql(DETAIL_SQL_CAP)}
    ORDER BY timestamp
  `);

  const [shapeResult, rawResult] = await Promise.all([shapePromise, rawPromise]);
  const segments = new Map<string, { startTime: Date; shape: [number, number, number][] }>();
  for (const row of shapeResult.rows) {
    const startTime = timestampFromDriver(transportationSegments.startTime, row.start_time);
    const key = String(row.segment_id);
    const point: [number, number, number] = [
      Number(row.lat),
      Number(row.lon),
      Number(row.epoch_ms),
    ];
    const segment = segments.get(key);
    if (segment) segment.shape.push(point);
    else segments.set(key, { startTime, shape: [point] });
  }
  const rawRows = rawRowsOf(rawResult.rows);
  const assembled = assembleTrackShape([...segments.values()], rawRows);
  const tolerance = detailToleranceM(zoom, (area.south + area.north) / 2);
  const simplified = simplifyRoutePoints(assembled, tolerance);
  const points = toResponsePoints(capRows(simplified, DETAIL_MAX_POINTS));

  return {
    bbox: area,
    zoom,
    toleranceM: Math.round(tolerance * 10) / 10,
    points,
    count: points.length,
    truncated: simplified.length > points.length,
    maxPoints: DETAIL_MAX_POINTS,
  };
}

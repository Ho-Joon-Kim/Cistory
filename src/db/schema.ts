import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export type PeriodType = "recent" | "week" | "month" | "year";
export type PeriodSnapshotStatus = "pending" | "computing" | "ready" | "failed";
export type PeriodDomainStatus = "pending" | "ready" | "failed";
export type PeriodNarrativeStatus = "pending" | "generating" | "ready" | "failed";
export type LocationProcessingDayStatus = "processing" | "completed" | "failed";

export interface PeriodDomainEnvelope<T = unknown> {
  data: T | null;
  status: PeriodDomainStatus;
  computedAt: string | null;
  computeVersion: number;
  errorCode: string | null;
}

// ============ App Users (Extended) ============
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(), // References Better Auth user.id
    githubId: integer("github_id").notNull().unique(),
    githubLogin: text("github_login").notNull(),
    githubAvatarUrl: text("github_avatar_url"),
    ownTracksApiKey: text("own_tracks_api_key"),
    tossNotificationApiKey: text("toss_notification_api_key"),
    tossMyName: text("toss_my_name"),
    // Push key for the on-device Health Connect importer (MacroDroid/Tasker →
    // POST /api/health-import), used to backfill sleep/exercise that Google's
    // cloud sync doesn't carry.
    healthImportApiKey: text("health_import_api_key"),
    einkApiKey: text("eink_api_key"),
    // DEPRECATED: WakaTime now rejects API keys for reads ("API Keys are only for
    // plugins, use your personal oauth token"). Kept only so the settings card can
    // prompt the user to reconnect via OAuth (wakatime_connections); never used
    // for API calls.
    wakatimeApiKey: text("wakatime_api_key"),
    wakatimeLastSyncedAt: timestamp("wakatime_last_synced_at"),
    lastLat: doublePrecision("last_lat"),
    lastLon: doublePrecision("last_lon"),
    theme: text("theme").default("system"), // 'light' | 'dark' | 'system'
    syncIntervalHours: integer("sync_interval_hours").default(1),
    lastSyncedAt: timestamp("last_synced_at"),
    initialSyncCompleted: boolean("initial_sync_completed").default(false),
    tripDetectionLastThrough: text("trip_detection_last_through"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (table) => [index("idx_user_github_id").on(table.githubId)]
);

// ============ Commits ============
export const commits = pgTable(
  "commits",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sha: text("sha").notNull(), // 40-char hex
    message: text("message").notNull(),
    authorName: text("author_name").notNull(),
    authorEmail: text("author_email"),
    authorAvatarUrl: text("author_avatar_url"),
    committedAt: timestamp("committed_at").notNull(),
    additions: integer("additions").default(0),
    deletions: integer("deletions").default(0),
    changedFilesCount: integer("changed_files_count").default(0),
    isMergeCommit: boolean("is_merge_commit").default(false),
    parentShas: text("parent_shas"), // JSON array
    repoFullName: text("repo_full_name").notNull(), // 'owner/repo'
    repoId: integer("repo_id"), // GitHub repo ID (optional)
    repoIsPrivate: boolean("repo_is_private").default(false),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("idx_commit_user_id").on(table.userId),
    index("idx_commit_committed_at").on(table.committedAt),
    index("idx_commit_repo_full_name").on(table.repoFullName),
    uniqueIndex("idx_commit_user_sha").on(table.userId, table.sha),
  ]
);

// ============ Commit Summaries ============
export const commitSummaries = pgTable(
  "commit_summaries",
  {
    id: text("id").primaryKey(),
    commitId: text("commit_id")
      .notNull()
      .unique()
      .references(() => commits.id, { onDelete: "cascade" }),
    summary: text("summary"),
    status: text("status").default("pending"), // 'pending' | 'processing' | 'completed' | 'failed'
    retryCount: integer("retry_count").default(0),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (table) => [
    index("idx_summary_commit_id").on(table.commitId),
    index("idx_summary_status").on(table.status),
  ]
);

// ============ Sync Jobs ============
export const syncJobs = pgTable(
  "sync_jobs",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    syncType: text("sync_type").notNull(), // 'events' | 'search' | 'initial'
    status: text("status").default("fetching"), // 'fetching' | 'summarizing' | 'completed' | 'failed'
    triggerType: text("trigger_type").notNull(), // 'manual' | 'scheduled' | 'login'
    totalCommits: integer("total_commits").default(0),
    processedCommits: integer("processed_commits").default(0),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("idx_sync_user_id").on(table.userId),
    index("idx_sync_status").on(table.status),
    index("idx_sync_created_at").on(table.createdAt),
    index("idx_sync_user_status_created").on(table.userId, table.status, table.createdAt),
    index("idx_sync_user_status_completed").on(table.userId, table.status, table.completedAt),
  ]
);

// ============ Location Points (OwnTracks) ============
// Note: `lonlat` geography(Point, 4326) column is managed via PostGIS migration + trigger (not in Drizzle schema)
export const locationPoints = pgTable(
  "location_points",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lat: doublePrecision("lat").notNull(),
    lon: doublePrecision("lon").notNull(),
    accuracy: integer("accuracy"),
    altitude: integer("altitude"),
    velocity: integer("velocity"), // km/h
    battery: integer("battery"),
    trackerId: text("tracker_id"),
    anomaly: boolean("anomaly"),
    city: text("city"),
    countryName: text("country_name"),
    timestamp: timestamp("timestamp").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("idx_location_user_timestamp").on(table.userId, table.timestamp),
    uniqueIndex("idx_location_unique").on(table.userId, table.timestamp, table.lat, table.lon),
    // ~1.5% of points are anomalies; settings counts them per user on every load,
    // which was a full parallel seq scan of the table (~260 ms at 4M rows).
    index("idx_location_points_anomaly").on(table.userId).where(sql`${table.anomaly} = true`),
  ]
);

// ============ Place Cache (Geocoding) ============
export const placeCache = pgTable(
  "place_cache",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    latKey: doublePrecision("lat_key").notNull(),
    lonKey: doublePrecision("lon_key").notNull(),
    placeName: text("place_name").notNull(),
    address: text("address").notNull(),
    category: text("category"),
    provider: text("provider").notNull(), // 'kakao' | 'mapbox' | 'google'
    /** 시/도 또는 administrative_area_level_1. visits.city로 복사된다. */
    region: text("region"),
    /** 국가명. visits.country_name으로 복사된다. */
    country: text("country"),
    resolvedAt: timestamp("resolved_at").notNull(),
  },
  (table) => [uniqueIndex("idx_place_cache_lat_lon").on(table.latKey, table.lonKey)]
);

// ============ Daily Distances (Cache) ============
export const dailyDistances = pgTable(
  "daily_distances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: text("date").notNull(), // "YYYY-MM-DD"
    distanceMeters: doublePrecision("distance_meters").notNull(),
    calculatedAt: timestamp("calculated_at").notNull(),
  },
  (table) => [uniqueIndex("idx_daily_distance_user_date").on(table.userId, table.date)]
);

// ============ Daily Location Heatmap Rollups ============
export const locationHeatmapDaily = pgTable(
  "location_heatmap_daily",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: text("date").notNull(), // KST calendar day, "YYYY-MM-DD"
    lat: doublePrecision("lat").notNull(), // Rounded to 3 decimal places
    lon: doublePrecision("lon").notNull(), // Rounded to 3 decimal places
    count: integer("count").notNull(),
    calculatedAt: timestamp("calculated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_location_heatmap_daily_grid").on(
      table.userId,
      table.date,
      table.lat,
      table.lon
    ),
    index("idx_location_heatmap_daily_user_date").on(table.userId, table.date),
  ]
);

// Durable core-pipeline marker. Unlike heatmap rows, this records successful
// empty days and survives a process restart after a post-anomaly stage fails.
export const locationProcessingDays = pgTable(
  "location_processing_days",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    status: text("status").$type<LocationProcessingDayStatus>().notNull(),
    processingStartedAt: timestamp("processing_started_at"),
    completedAt: timestamp("completed_at"),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    // How many location_points the day held when it completed. This is what makes a
    // day "settled": if the day's current count differs, points arrived after the
    // pipeline ran (OwnTracks flushing a buffer after being offline) and the day is a
    // candidate again. Deliberately a count and not a timestamp comparison —
    // `location_points.created_at` is UTC wall time while `completed_at` is KST wall
    // time, so comparing them would be silently 9h wrong (see the `now()` note in
    // CLAUDE.md). A count carries no timezone at all.
    pointCount: integer("point_count"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("idx_location_processing_day_user_date").on(table.userId, table.date),
    index("idx_location_processing_day_status_started").on(table.status, table.processingStartedAt),
  ]
);

// ============ Coding Sessions (WakaTime) ============
export const codingSessions = pgTable(
  "coding_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    project: text("project"),
    startedAt: timestamp("started_at").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    humanAdditions: integer("human_additions"),
    humanDeletions: integer("human_deletions"),
    aiAdditions: integer("ai_additions"),
    aiDeletions: integer("ai_deletions"),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("idx_coding_session_user_started").on(table.userId, table.startedAt),
    uniqueIndex("idx_coding_session_unique").on(table.userId, table.startedAt, table.project),
  ]
);

// ============ WakaTime OAuth connection ============
// One connection row per user. Access + refresh tokens are AES-256-GCM encrypted
// via src/lib/crypto.ts (same key as KIS/Withings/Google Health). WakaTime's docs
// don't say whether a refresh rotates the refresh token, so a returned one
// replaces the stored token and an omitted one preserves it. `status` flips to
// needs_reauth only on a CONFIRMED auth failure (invalid_grant on refresh, or a
// 401 from a freshly refreshed token) so a transient error never forces
// re-linking. The sync watermark stays on users.wakatimeLastSyncedAt.
export const wakatimeConnections = pgTable(
  "wakatime_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // WakaTime account id (`uid` on the token response), for reference only.
    wakatimeUserId: text("wakatime_user_id"),
    accessTokenEnc: text("access_token_enc").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    scope: text("scope"),
    status: text("status").notNull().default("active"), // "active" | "needs_reauth"
    lastSyncError: text("last_sync_error"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("idx_wakatime_conn_user").on(t.userId)]
);

export type WakaTimeConnection = typeof wakatimeConnections.$inferSelect;

// ============ Proton Drive Photos ============
export const protonConnections = pgTable(
  "proton_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Encrypted (AES-256-GCM); nullable while the connection is still pending.
    uidEnc: text("uid_enc"),
    accessTokenEnc: text("access_token_enc"),
    refreshTokenEnc: text("refresh_token_enc"),
    keyPasswordEnc: text("key_password_enc"),
    status: text("status").notNull().$type<"pending" | "active" | "needs_reauth">(),
    pendingForkSelector: text("pending_fork_selector"),
    pendingForkKeyEnc: text("pending_fork_key_enc"),
    pendingForkExpiresAt: timestamp("pending_fork_expires_at"),
    volumeId: text("volume_id"),
    eventCursor: text("event_cursor"),
    timelineListedAt: timestamp("timeline_listed_at"),
    backfillCompletedAt: timestamp("backfill_completed_at"),
    lastSyncedAt: timestamp("last_synced_at"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at")
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp("updated_at")
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex("idx_proton_conn_user").on(t.userId)]
);

export type ProtonConnection = typeof protonConnections.$inferSelect;

export const photos = pgTable(
  "photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    nodeUid: text("node_uid").notNull(),
    mainPhotoNodeUid: text("main_photo_node_uid"),
    contentHash: text("content_hash"),
    // True UTC from Proton, stored UTC wall time.
    capturedAt: timestamp("captured_at").notNull(),
    mediaType: text("media_type"),
    width: integer("width"),
    height: integer("height"),
    durationSec: doublePrecision("duration_sec"),
    lat: doublePrecision("lat"),
    lon: doublePrecision("lon"),
    // `exif`: Proton's extended-attribute GPS; `exif_original`: GPS read from the
    // original file's own EXIF (beats `exif`); `owntracks`: an estimate, never GPS.
    locationSource: text("location_source").$type<"exif" | "exif_original" | "owntracks">(),
    locationGapSec: integer("location_gap_sec"),
    device: text("device"),
    tags: integer("tags").array(),
    claimedMetadata: jsonb("claimed_metadata"),
    trashedAt: timestamp("trashed_at"),
    deletedAt: timestamp("deleted_at"),
    detailsSyncedAt: timestamp("details_synced_at"),
    locationCheckedAt: timestamp("location_checked_at"),
    detailsAttempts: integer("details_attempts").notNull().default(0),
    detailsError: text("details_error"),
    thumbnailAttempts: integer("thumbnail_attempts").notNull().default(0),
    // Original-file EXIF, read once per revision by the cron originals stage.
    // Null `originalCheckedAt` means not read yet (or reset by a re-ingest).
    originalCheckedAt: timestamp("original_checked_at"),
    originalAttempts: integer("original_attempts").notNull().default(0),
    originalError: text("original_error"),
    // GPSImgDirection in degrees [0, 360) and its reference ('T' true / 'M' magnetic north).
    imageDirection: doublePrecision("image_direction"),
    imageDirectionRef: text("image_direction_ref").$type<"T" | "M">(),
    // OffsetTimeOriginal as minutes east of UTC (e.g. +09:00 = 540).
    captureUtcOffsetMin: integer("capture_utc_offset_min"),
    createdAt: timestamp("created_at")
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp("updated_at")
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex("idx_photos_user_node").on(t.userId, t.nodeUid),
    index("idx_photos_user_captured").on(t.userId, t.capturedAt),
    index("idx_photos_user_main").on(t.userId, t.mainPhotoNodeUid),
  ]
);

export type Photo = typeof photos.$inferSelect;

export const photoBlocks = pgTable(
  "photo_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    nodeUid: text("node_uid").notNull(),
    blockedAt: timestamp("blocked_at").notNull(),
    modelVersion: text("model_version").notNull(),
  },
  (t) => [uniqueIndex("idx_photo_blocks_user_node").on(t.userId, t.nodeUid)]
);

export type PhotoBlock = typeof photoBlocks.$inferSelect;

export const photoThumbnails = pgTable("photo_thumbnails", {
  photoId: uuid("photo_id")
    .primaryKey()
    .references(() => photos.id, { onDelete: "cascade" }),
  bytes: bytea("bytes").notNull(),
  fetchedAt: timestamp("fetched_at").notNull(),
});

// ============ Coding Daily Stats (WakaTime) ============
export const codingDailyStats = pgTable(
  "coding_daily_stats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    totalSeconds: integer("total_seconds").notNull().default(0),
    projects: text("projects"), // JSON [{name, totalSeconds}]
    languages: text("languages"), // JSON [{name, totalSeconds}]
    editors: text("editors"), // JSON [{name, totalSeconds}]
    categories: text("categories"), // JSON [{name, totalSeconds}]
    calculatedAt: timestamp("calculated_at").notNull(),
  },
  (table) => [uniqueIndex("idx_coding_daily_stats_user_date").on(table.userId, table.date)]
);

// ============ Saved Places ============
export const savedPlaces = pgTable(
  "saved_places",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    lat: doublePrecision("lat").notNull(),
    lon: doublePrecision("lon").notNull(),
    radiusM: integer("radius_m").notNull().default(100),
    category: text("category"),
    address: text("address"),
    excludeFromTrips: boolean("exclude_from_trips").notNull().default(false),
    tripExclusionRadiusM: integer("trip_exclusion_radius_m"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (table) => [index("idx_saved_place_user").on(table.userId)]
);

// ============ Visits (Detected Stay Points) ============
export const visits = pgTable(
  "visits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    centerLat: doublePrecision("center_lat").notNull(),
    centerLon: doublePrecision("center_lon").notNull(),
    radiusM: doublePrecision("radius_m").notNull(),
    startTime: timestamp("start_time").notNull(),
    endTime: timestamp("end_time").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    placeName: text("place_name"),
    address: text("address"),
    category: text("category"),
    city: text("city"),
    countryName: text("country_name"),
    savedPlaceId: uuid("saved_place_id").references(() => savedPlaces.id, { onDelete: "set null" }),
    calculatedAt: timestamp("calculated_at").notNull(),
  },
  (table) => [
    index("idx_visit_user_start").on(table.userId, table.startTime),
    index("idx_visit_user_city").on(table.userId, table.city),
  ]
);

// ============ Tracks (Movement Journeys) ============
export const tracks = pgTable(
  "tracks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    startTime: timestamp("start_time").notNull(),
    endTime: timestamp("end_time").notNull(),
    distanceMeters: doublePrecision("distance_meters").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    pointCount: integer("point_count").notNull(),
    startPlaceName: text("start_place_name"),
    endPlaceName: text("end_place_name"),
    dominantMode: text("dominant_mode"), // walking/driving/train etc
    elevationGain: doublePrecision("elevation_gain"), // meters
    elevationLoss: doublePrecision("elevation_loss"), // meters
    calculatedAt: timestamp("calculated_at").notNull(),
  },
  (table) => [index("idx_track_user_start").on(table.userId, table.startTime)]
);

// ============ Transportation Segments ============
export const transportationSegments = pgTable(
  "transportation_segments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    trackId: uuid("track_id").references(() => tracks.id, { onDelete: "set null" }),
    date: text("date").notNull(), // "YYYY-MM-DD"
    mode: text("mode").notNull(), // stationary/walking/running/cycling/driving/train/flying/unknown
    confidence: text("confidence").notNull(), // high/medium/low
    startTime: timestamp("start_time").notNull(),
    endTime: timestamp("end_time").notNull(),
    distanceMeters: doublePrecision("distance_meters").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    avgSpeedKmh: doublePrecision("avg_speed_kmh"),
    maxSpeedKmh: doublePrecision("max_speed_kmh"),
    avgAcceleration: doublePrecision("avg_acceleration"),
    calculatedAt: timestamp("calculated_at").notNull(),
  },
  (table) => [
    index("idx_transport_user_date").on(table.userId, table.date),
    index("idx_transport_user_start").on(table.userId, table.startTime),
    index("idx_transport_track").on(table.trackId),
  ]
);

/**
 * 세그먼트별 도로망 매칭 결과. `transportation_segments`에 컬럼을 붙이지 않는
 * 이유는 그 테이블을 insights·리포트가 자주 읽고, 매칭 결과는 통째로 지우고
 * 다시 만드는 대상이기 때문이다 (지하철 매칭과 같은 재생성 방식).
 *
 * **행이 없다 = 아직 처리하지 않았다.** 그래서 지하철·기차·비행처럼 애초에
 * 도로가 아닌 세그먼트도 `not_applicable` 행을 남긴다 — "처리했는데 대상이
 * 아니었다"와 "아직 안 했다"가 구분되어야 재실행 대상을 고를 수 있다.
 * 반대로 `stationary`/`unknown`은 행을 만들지 않는다: 이동이 아니거나 모드를
 * 몰라 costing을 고를 수 없어, 판단 자체가 성립하지 않는다.
 */
export const segmentRouteMatches = pgTable(
  "segment_route_matches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    segmentId: uuid("segment_id")
      .notNull()
      .references(() => transportationSegments.id, { onDelete: "cascade" }),
    /** matched | low_confidence | no_road_match | too_short | failed | not_applicable */
    matchStatus: text("match_status").notNull(),
    /** [[lat, lon, epochMillis], …] — matched/low_confidence일 때만 채워진다. */
    shape: jsonb("shape").$type<Array<[number, number, number]>>(),
    roadNames: jsonb("road_names").$type<string[]>(),
    roadClasses: jsonb("road_classes").$type<string[]>(),
    confidence: doublePrecision("confidence"),
    /** 실제로 보낸 costing. auto 폴백이 일어났는지가 여기 드러난다. */
    costing: text("costing"),
    /** "<빌드날짜>-<추출본 fingerprint>". 추출본을 넓힌 뒤 재실행 대상을 고르는 키. */
    tileVersion: text("tile_version").notNull(),
    matchedAt: timestamp("matched_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_srm_segment").on(table.segmentId),
    index("idx_srm_user_status").on(table.userId, table.matchStatus),
  ]
);

export type MatchStatus =
  | "matched"
  | "low_confidence"
  | "no_road_match"
  | "too_short"
  /** Attempted and errored (engine/request failure) — never "too few points to try". */
  | "failed"
  | "not_applicable";

// ============ Trips (Travel Detection) ============
export const trips = pgTable(
  "trips",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    startDate: text("start_date").notNull(), // "YYYY-MM-DD"
    endDate: text("end_date").notNull(), // "YYYY-MM-DD"
    totalDistanceMeters: doublePrecision("total_distance_meters"),
    visitedCities: text("visited_cities"), // JSON array
    visitedCountries: text("visited_countries"), // JSON array
    isOverseas: boolean("is_overseas").notNull().default(false),
    autoDetected: boolean("auto_detected").notNull().default(false),
    notes: text("notes"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (table) => [index("idx_trip_user_start").on(table.userId, table.startDate)]
);

// ============ Notification Logs (Toss / MacroDroid) ============
export const notificationLogs = pgTable(
  "notification_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").notNull().default("toss"), // 'toss' | future sources
    rawPayload: text("raw_payload").notNull(), // JSON stringified raw body
    headers: text("headers"), // JSON stringified selected headers
    receivedAt: timestamp("received_at").notNull(),
  },
  (table) => [
    index("idx_notification_log_user_received").on(table.userId, table.receivedAt),
    index("idx_notification_log_source").on(table.source),
  ]
);

// ============ Transactions (Toss Parsed) ============
export const transactions = pgTable(
  "transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    notificationLogId: uuid("notification_log_id")
      .notNull()
      .references(() => notificationLogs.id, { onDelete: "cascade" }),
    type: text("type").notNull(), // 'withdrawal' | 'deposit'
    amount: integer("amount").notNull(), // 원 단위
    merchant: text("merchant").notNull(), // 가맹점/출처명
    accountName: text("account_name").notNull(), // 계좌명
    isSelfTransfer: boolean("is_self_transfer").notNull().default(false),
    spendingOverride: text("spending_override"), // 'include' | 'exclude' | null
    overrideNote: text("override_note"),
    category: text("category"),
    categorySource: text("category_source"), // 'ai' | 'manual' | null
    categoryConfidence: integer("category_confidence"), // 0..100
    categoryModel: text("category_model"),
    categoryAttempts: integer("category_attempts").notNull().default(0),
    categoryError: text("category_error"),
    categorizedAt: timestamp("categorized_at"),
    rawTitle: text("raw_title").notNull(),
    rawText: text("raw_text").notNull(),
    // Foreign-currency payments (외화통장 / 해외 결제). All NULL on KRW rows;
    // `amount` above is then the KRW conversion (rounded) at `fxRate`, the
    // KRW-per-unit rate of `fxRateDate` (the rate's actual KST day, which can
    // precede the payment day when the provider had no quote that day).
    originalCurrency: text("original_currency"), // ISO 4217, e.g. 'JPY'
    originalAmount: numeric("original_amount"),
    fxRate: numeric("fx_rate"),
    fxRateDate: text("fx_rate_date"), // YYYY-MM-DD
    fxRateSource: text("fx_rate_source"), // 'frankfurter'
    transactedAt: timestamp("transacted_at").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    index("idx_transaction_user_transacted").on(table.userId, table.transactedAt),
    uniqueIndex("idx_transaction_user_log").on(table.userId, table.notificationLogId),
  ]
);

// ============ FX Rates (foreign-currency → KRW cache) ============
// Shared, not per user: a daily rate is public data. `date` is the KST day
// that was asked for, `rateDate` the day the provider actually quoted (a
// weekend or holiday can resolve to an earlier day). Only final quotes are
// stored, so a row is never refetched.
export const fxRates = pgTable(
  "fx_rates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    currency: text("currency").notNull(), // ISO 4217 base, quoted in KRW
    date: text("date").notNull(), // requested KST day, YYYY-MM-DD
    rateDate: text("rate_date").notNull(), // provider's quote day, YYYY-MM-DD
    rate: numeric("rate").notNull(), // KRW per 1 unit of `currency`
    source: text("source").notNull(),
    fetchedAt: timestamp("fetched_at").notNull(),
  },
  (table) => [uniqueIndex("idx_fx_rates_currency_date").on(table.currency, table.date)]
);

// ============ AI Model State ============
// 워크로드별로 일일 점검이 시험 호출까지 통과시킨 Claude 모델(modules/ai-models).
// 사용자별 데이터가 아니다. 행이 없으면 코드의 CLAUDE_MODELS 기본값을 쓴다.
export const aiModelState = pgTable("ai_model_state", {
  workload: text("workload").primaryKey(), // ClaudeWorkload
  model: text("model").notNull(),
  thinkingOff: text("thinking_off"), // 'disabled' | 'between_tools' | null (끌 수 없음)
  previousModel: text("previous_model"),
  switchedAt: timestamp("switched_at"),
  checkedAt: timestamp("checked_at").notNull(),
  rejectedModel: text("rejected_model"), // 시험 호출에 실패한 후보 (알림 중복 방지)
  lastError: text("last_error"),
});

// ============ Account Roles (Spending Classification) ============
export const accountRoles = pgTable(
  "account_roles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountName: text("account_name").notNull(),
    role: text("role").notNull(), // 'spending' | 'default' | 'ignore'
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [uniqueIndex("idx_account_role_user_name").on(table.userId, table.accountName)]
);

// ============ Data Usage Cache ============
export const dataUsageCache = pgTable(
  "data_usage_cache",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    category: text("category").notNull(), // 'commits' | 'location' | 'coding' | 'spending' | 'system'
    tableName: text("table_name").notNull(),
    rowCount: integer("row_count").notNull().default(0),
    // bigint, not integer: a single table's footprint outgrows int4's 2 GB ceiling.
    // location_points alone was already at 1.6 GB when this was widened.
    estimatedBytes: bigint("estimated_bytes", { mode: "number" }).notNull().default(0),
    calculatedAt: timestamp("calculated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_data_usage_user_table").on(table.userId, table.tableName),
    index("idx_data_usage_user").on(table.userId),
  ]
);

// ============ Overview Period Snapshots ============
export const periodSnapshots = pgTable(
  "period_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    periodType: text("period_type").$type<PeriodType>().notNull(),
    periodKey: text("period_key").notNull(),
    status: text("status").$type<PeriodSnapshotStatus>().notNull().default("pending"),
    computeStartedAt: timestamp("compute_started_at"),
    leaseExpiresAt: timestamp("lease_expires_at"),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    finalizedAt: timestamp("finalized_at"),
    computeVersion: integer("compute_version").notNull().default(1),
    coding: jsonb("coding").$type<PeriodDomainEnvelope>(),
    location: jsonb("location").$type<PeriodDomainEnvelope>(),
    health: jsonb("health").$type<PeriodDomainEnvelope>(),
    spending: jsonb("spending").$type<PeriodDomainEnvelope>(),
    assets: jsonb("assets").$type<PeriodDomainEnvelope>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("idx_period_snapshot_user_period").on(
      table.userId,
      table.periodType,
      table.periodKey
    ),
  ]
);

export const periodNarratives = pgTable(
  "period_narratives",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    periodType: text("period_type").$type<Exclude<PeriodType, "recent">>().notNull(),
    periodKey: text("period_key").notNull(),
    status: text("status").$type<PeriodNarrativeStatus>().notNull().default("pending"),
    content: text("content"),
    generationStartedAt: timestamp("generation_started_at"),
    leaseExpiresAt: timestamp("lease_expires_at"),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    generatedAt: timestamp("generated_at"),
    model: text("model"),
    // md5 of the snapshot input (domain envelopes minus their per-recompute
    // computedAt/computeVersion stamps) the latest generation attempt was
    // claimed against. A finalized snapshot whose input no longer matches is
    // re-queued, so a compute-version bump that changes the numbers also
    // regenerates the narrative describing them. NULL = generated before
    // this column existed, i.e. input unknown → re-queued once.
    inputHash: text("input_hash"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("idx_period_narrative_user_period").on(
      table.userId,
      table.periodType,
      table.periodKey
    ),
    index("idx_period_narrative_queue").on(table.status, table.leaseExpiresAt),
  ]
);

// ============ Subway Systems (OSM) ============
// NOTE: `bbox geometry(Polygon, 4326)` column is managed via raw SQL in migration 0019
// (not in Drizzle schema) — same pattern as location_points.lonlat.
export const subwaySystems = pgTable(
  "subway_systems",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cityKey: text("city_key").notNull().unique(),
    cityName: text("city_name").notNull(),
    countryCode: text("country_code").notNull(),
    source: text("source").notNull().default("seed"), // 'seed' | 'discovered'
    lastRefreshedAt: timestamp("last_refreshed_at"),
    lineCount: integer("line_count").notNull().default(0),
    stationCount: integer("station_count").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("idx_subway_systems_city_key").on(table.cityKey)]
);

// ============ Subway Lines (OSM relations) ============
// NOTE: `geometry geometry(MultiLineString, 4326)` managed via raw SQL.
export const subwayLines = pgTable(
  "subway_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    systemId: uuid("system_id")
      .notNull()
      .references(() => subwaySystems.id, { onDelete: "cascade" }),
    osmRelationId: bigint("osm_relation_id", { mode: "number" }).notNull(),
    name: text("name"),
    nameEn: text("name_en"),
    ref: text("ref"),
    colour: text("colour"), // normalized "#RRGGBB" or null
    operator: text("operator"),
    network: text("network"),
  },
  (table) => [
    uniqueIndex("idx_subway_lines_system_relation").on(table.systemId, table.osmRelationId),
    index("idx_subway_lines_system").on(table.systemId),
  ]
);

// ============ Subway Stations (OSM nodes) ============
// NOTE: `location geometry(Point, 4326)` managed via raw SQL.
export const subwayStations = pgTable(
  "subway_stations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    systemId: uuid("system_id")
      .notNull()
      .references(() => subwaySystems.id, { onDelete: "cascade" }),
    osmNodeId: bigint("osm_node_id", { mode: "number" }).notNull(),
    name: text("name"),
    nameEn: text("name_en"),
    lineRefs: jsonb("line_refs"), // e.g. ["2","3"] — transfers have multiple
  },
  (table) => [
    uniqueIndex("idx_subway_stations_system_node").on(table.systemId, table.osmNodeId),
    index("idx_subway_stations_system").on(table.systemId),
  ]
);

// ============ Subway Trip Matches (Phase 2) ============
// Links user's transportation segments to subway lines, with transfer-aware session grouping.
export const subwayTripMatches = pgTable(
  "subway_trip_matches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    transportationSegmentId: uuid("transportation_segment_id")
      .notNull()
      .references(() => transportationSegments.id, { onDelete: "cascade" }),
    lineId: uuid("line_id")
      .notNull()
      .references(() => subwayLines.id),
    sessionId: uuid("session_id"),
    legOrder: integer("leg_order").notNull().default(0),
    subStartTime: timestamp("sub_start_time").notNull(),
    subEndTime: timestamp("sub_end_time").notNull(),
    startStationId: uuid("start_station_id").references(() => subwayStations.id),
    endStationId: uuid("end_station_id").references(() => subwayStations.id),
    coverageRatio: doublePrecision("coverage_ratio").notNull(),
    speedProfileScore: doublePrecision("speed_profile_score").notNull(),
    gapScore: doublePrecision("gap_score").notNull(),
    stationScore: doublePrecision("station_score").notNull(),
    totalConfidence: doublePrecision("total_confidence").notNull(),
    matchedAt: timestamp("matched_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("idx_stm_segment_leg").on(table.transportationSegmentId, table.legOrder),
    index("idx_stm_user").on(table.userId),
    index("idx_stm_line").on(table.lineId),
    index("idx_stm_session").on(table.sessionId),
  ]
);

// ============ Type Exports ============
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Commit = typeof commits.$inferSelect;
export type NewCommit = typeof commits.$inferInsert;

export type CommitSummary = typeof commitSummaries.$inferSelect;
export type NewCommitSummary = typeof commitSummaries.$inferInsert;

export type SyncJob = typeof syncJobs.$inferSelect;
export type NewSyncJob = typeof syncJobs.$inferInsert;

export type LocationPoint = typeof locationPoints.$inferSelect;
export type NewLocationPoint = typeof locationPoints.$inferInsert;

export type PlaceCache = typeof placeCache.$inferSelect;
export type NewPlaceCache = typeof placeCache.$inferInsert;

export type DailyDistance = typeof dailyDistances.$inferSelect;
export type NewDailyDistance = typeof dailyDistances.$inferInsert;

export type CodingSession = typeof codingSessions.$inferSelect;
export type NewCodingSession = typeof codingSessions.$inferInsert;

export type CodingDailyStat = typeof codingDailyStats.$inferSelect;
export type NewCodingDailyStat = typeof codingDailyStats.$inferInsert;

export type SavedPlace = typeof savedPlaces.$inferSelect;
export type NewSavedPlace = typeof savedPlaces.$inferInsert;

export type NotificationLog = typeof notificationLogs.$inferSelect;
export type NewNotificationLog = typeof notificationLogs.$inferInsert;

export type Transaction = typeof transactions.$inferSelect;
export type NewTransaction = typeof transactions.$inferInsert;

export type DataUsageCache = typeof dataUsageCache.$inferSelect;
export type NewDataUsageCache = typeof dataUsageCache.$inferInsert;

export type PeriodSnapshot = typeof periodSnapshots.$inferSelect;
export type NewPeriodSnapshot = typeof periodSnapshots.$inferInsert;

export type Visit = typeof visits.$inferSelect;
export type NewVisit = typeof visits.$inferInsert;

export type Track = typeof tracks.$inferSelect;
export type NewTrack = typeof tracks.$inferInsert;

export type TransportationSegment = typeof transportationSegments.$inferSelect;
export type NewTransportationSegment = typeof transportationSegments.$inferInsert;

export type Trip = typeof trips.$inferSelect;
export type NewTrip = typeof trips.$inferInsert;

export type SubwaySystem = typeof subwaySystems.$inferSelect;
export type NewSubwaySystem = typeof subwaySystems.$inferInsert;

export type SubwayLine = typeof subwayLines.$inferSelect;
export type NewSubwayLine = typeof subwayLines.$inferInsert;

export type SubwayStation = typeof subwayStations.$inferSelect;
export type NewSubwayStation = typeof subwayStations.$inferInsert;

export type SubwayTripMatch = typeof subwayTripMatches.$inferSelect;
export type NewSubwayTripMatch = typeof subwayTripMatches.$inferInsert;

// ============ Brokerage / Portfolio ============
export const brokerageAccounts = pgTable(
  "brokerage_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    broker: text("broker").notNull().default("kis"),
    cano: text("cano").notNull(),
    acntPrdtCd: text("acnt_prdt_cd").notNull(),
    accountType: text("account_type").notNull(),
    appKeyEnc: text("app_key_enc").notNull(),
    appSecretEnc: text("app_secret_enc").notNull(),
    accessToken: text("access_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    isActive: boolean("is_active").notNull().default(true),
    lastSyncedAt: timestamp("last_synced_at"),
    lastSyncError: text("last_sync_error"),
    // Account open date (YYYY-MM-DD). When set, the backfill job walks
    // from `openedAt` forward to today filling any gap in executions /
    // daily-pnl that hasn't been pulled yet.
    openedAt: text("opened_at"),
    // Earliest date we've already pulled executions for. Used as the
    // backfill watermark so we only fetch the un-pulled prefix.
    // Null = backfill never run.
    executionsBackfilledFrom: text("executions_backfilled_from"),
    pnlBackfilledFrom: text("pnl_backfilled_from"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("idx_brokerage_user").on(t.userId),
    uniqueIndex("idx_brokerage_user_cano").on(t.userId, t.cano, t.acntPrdtCd),
  ]
);

export const holdingSnapshots = pgTable(
  "holding_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => brokerageAccounts.id, { onDelete: "cascade" }),
    takenAt: timestamp("taken_at").notNull(),
    asOfDate: text("as_of_date").notNull(),
    totalEvalAmount: numeric("total_eval_amount").notNull(),
    securitiesEvalAmount: numeric("securities_eval_amount").notNull(),
    deposit: numeric("deposit").notNull(),
    totalPurchaseAmount: numeric("total_purchase_amount").notNull(),
    totalPnl: numeric("total_pnl").notNull(),
    totalPnlRate: numeric("total_pnl_rate"),
    realizedPnl: numeric("realized_pnl"),
    prevDayTotalAsset: numeric("prev_day_total_asset"),
    assetIcdcAmt: numeric("asset_icdc_amt"),
    rawOutput2: text("raw_output2").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("idx_snapshot_account_date").on(t.accountId, t.asOfDate),
    uniqueIndex("idx_snapshot_unique").on(t.accountId, t.asOfDate),
  ]
);

export const holdingPositions = pgTable(
  "holding_positions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => holdingSnapshots.id, { onDelete: "cascade" }),
    ticker: text("ticker").notNull(),
    name: text("name").notNull(),
    quantity: numeric("quantity").notNull(),
    avgPrice: numeric("avg_price").notNull(),
    currentPrice: numeric("current_price").notNull(),
    evalAmount: numeric("eval_amount").notNull(),
    pnl: numeric("pnl").notNull(),
    pnlRate: numeric("pnl_rate"),
    weight: numeric("weight").notNull(),
    market: text("market"),
    rawData: text("raw_data").notNull(),
  },
  (t) => [
    index("idx_position_snapshot").on(t.snapshotId),
    index("idx_position_ticker").on(t.ticker, t.snapshotId),
  ]
);

export const brokerageExecutions = pgTable(
  "brokerage_executions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => brokerageAccounts.id, { onDelete: "cascade" }),
    odno: text("odno").notNull(),
    ordDt: text("ord_dt").notNull(),
    ordTime: text("ord_time"),
    side: text("side").notNull(),
    ticker: text("ticker").notNull(),
    name: text("name").notNull(),
    orderQty: numeric("order_qty").notNull(),
    filledQty: numeric("filled_qty").notNull(),
    filledAmount: numeric("filled_amount").notNull(),
    avgPrice: numeric("avg_price").notNull(),
    cancelled: boolean("cancelled").notNull().default(false),
    rawData: text("raw_data").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("idx_exec_account_date").on(t.accountId, t.ordDt),
    uniqueIndex("idx_exec_unique").on(t.accountId, t.odno, t.ordDt),
  ]
);

export const brokerageDailyPnl = pgTable(
  "brokerage_daily_pnl",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => brokerageAccounts.id, { onDelete: "cascade" }),
    tradeDate: text("trade_date").notNull(),
    buyAmount: numeric("buy_amount").notNull(),
    sellAmount: numeric("sell_amount").notNull(),
    realizedPnl: numeric("realized_pnl").notNull(),
    fee: numeric("fee").notNull(),
    tax: numeric("tax").notNull(),
  },
  (t) => [uniqueIndex("idx_daily_pnl_unique").on(t.accountId, t.tradeDate)]
);

export const brokerageTargetAllocations = pgTable(
  "brokerage_target_allocations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => brokerageAccounts.id, { onDelete: "cascade" }),
    ticker: text("ticker").notNull(),
    name: text("name").notNull(),
    targetWeight: numeric("target_weight").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("idx_target_alloc_account").on(t.accountId),
    uniqueIndex("idx_target_alloc_unique").on(t.accountId, t.ticker),
  ]
);

export type BrokerageAccount = typeof brokerageAccounts.$inferSelect;
export type NewBrokerageAccount = typeof brokerageAccounts.$inferInsert;
export type HoldingSnapshot = typeof holdingSnapshots.$inferSelect;
export type NewHoldingSnapshot = typeof holdingSnapshots.$inferInsert;
export type HoldingPosition = typeof holdingPositions.$inferSelect;
export type NewHoldingPosition = typeof holdingPositions.$inferInsert;
export type BrokerageExecution = typeof brokerageExecutions.$inferSelect;
export type NewBrokerageExecution = typeof brokerageExecutions.$inferInsert;
export type BrokerageDailyPnl = typeof brokerageDailyPnl.$inferSelect;
export type NewBrokerageDailyPnl = typeof brokerageDailyPnl.$inferInsert;
export type BrokerageTargetAllocation = typeof brokerageTargetAllocations.$inferSelect;
export type NewBrokerageTargetAllocation = typeof brokerageTargetAllocations.$inferInsert;

// ============ Withings (Body Smart scale) ============
// One connection row per user (single Withings account linking). Access +
// refresh tokens are AES-256-GCM encrypted via src/lib/crypto.ts (same key as
// KIS). Withings refresh tokens rotate on every refresh, so both the access and
// the new refresh token are persisted together inside the advisory-locked
// refresh transaction (see WithingsSyncService.getValidToken).
export const withingsConnections = pgTable(
  "withings_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    withingsUserId: text("withings_user_id"),
    accessTokenEnc: text("access_token_enc").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    scope: text("scope"),
    // "active" | "needs_reauth" — flipped to needs_reauth only on a confirmed
    // refresh-token-invalid signal so a transient error doesn't force re-linking.
    status: text("status").notNull().default("active"),
    // getmeas `body.updatetime` (unix seconds) — incremental sync watermark.
    // Null = backfill has not completed; syncUser treats null as a full fetch.
    lastMeasureUpdate: bigint("last_measure_update", { mode: "number" }),
    lastSyncedAt: timestamp("last_synced_at"),
    lastSyncError: text("last_sync_error"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("idx_withings_conn_user").on(t.userId)]
);

// One row per Withings measurement group (grpid). Typed columns cover the
// Body Smart metrics we chart; anything else (incl. higher-tier codes) is kept
// losslessly in rawMeasures JSON. Upsert-in-place on (userId, withingsGroupId).
export const bodyMeasurements = pgTable(
  "body_measurements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    withingsGroupId: bigint("withings_group_id", { mode: "number" }).notNull(),
    measuredAt: timestamp("measured_at").notNull(),
    category: integer("category"),
    weightKg: numeric("weight_kg"),
    fatMassKg: numeric("fat_mass_kg"),
    fatFreeMassKg: numeric("fat_free_mass_kg"),
    muscleMassKg: numeric("muscle_mass_kg"),
    boneMassKg: numeric("bone_mass_kg"),
    hydrationKg: numeric("hydration_kg"),
    fatRatioPct: numeric("fat_ratio_pct"),
    heartRateBpm: integer("heart_rate_bpm"),
    visceralFat: numeric("visceral_fat"),
    bmrKcal: numeric("bmr_kcal"),
    metabolicAge: integer("metabolic_age"),
    rawMeasures: text("raw_measures").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_body_measurement_unique").on(t.userId, t.withingsGroupId),
    index("idx_body_measurement_user_time").on(t.userId, t.measuredAt),
  ]
);

export type WithingsConnection = typeof withingsConnections.$inferSelect;
export type NewWithingsConnection = typeof withingsConnections.$inferInsert;
export type BodyMeasurement = typeof bodyMeasurements.$inferSelect;
export type NewBodyMeasurement = typeof bodyMeasurements.$inferInsert;

// ============ Health (Fitbit Air via Google Health API) ============
// One connection row per user (single Google Health account linking). Access +
// refresh tokens are AES-256-GCM encrypted via src/lib/crypto.ts (same key as
// KIS/Withings). Unlike Withings, Google refresh tokens do NOT rotate — the
// stored refresh token is preserved when a refresh response omits one (see
// HealthSyncService.getValidToken). `status` flips to needs_reauth only on a
// CONFIRMED auth failure so a transient error doesn't force re-linking.
export const healthConnections = pgTable(
  "health_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Google account subject (sub claim) — stable per-user id, for reference only.
    googleSub: text("google_sub"),
    // Google Health's own user id (`GET /v4/users/me/identity` → healthUserId). A
    // different value from googleSub; it is what webhook notifications carry, so it
    // maps a notification back to this row. Stored at OAuth callback time and
    // lazily backfilled by the cron sync for connections made before 0045.
    // `legacyUserId` is deliberately NOT stored (Google policy limits it to
    // migration mapping).
    healthUserId: text("health_user_id"),
    accessTokenEnc: text("access_token_enc").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    scope: text("scope"),
    status: text("status").notNull().default("active"), // "active" | "needs_reauth"
    lastSyncedAt: timestamp("last_synced_at"),
    lastSyncError: text("last_sync_error"),
    // Earliest instant historical backfill targets (the KIS `openedAt` analog).
    // Seeded from the U1-discovered intraday-retention limit / connection date so
    // backfill has a defined stop and can't walk forever.
    backfillFloor: timestamp("backfill_floor"),
    // Null until every metric's backfilledFrom reaches backfillFloor. Lets the UI
    // distinguish "still backfilling" from "connected, no data" (R12).
    backfillCompletedAt: timestamp("backfill_completed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_health_conn_user").on(t.userId),
    uniqueIndex("idx_health_conn_health_user_id")
      .on(t.healthUserId)
      .where(sql`${t.healthUserId} IS NOT NULL`),
  ]
);

// Per-metric sync watermarks (KIS-watermark analog). `syncedThrough` is the
// forward incremental cursor; `backfilledFrom` walks history backward toward
// health_connections.backfillFloor. Null on either = that direction never ran.
export const healthSyncState = pgTable(
  "health_sync_state",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    metric: text("metric").notNull(),
    syncedThrough: timestamp("synced_through"),
    backfilledFrom: timestamp("backfilled_from"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("idx_health_sync_state_unique").on(t.userId, t.metric)]
);

// Long/narrow intraday time series. `userId` is denormalized (not via a snapshot
// FK) so data-usage can filter per-user. Scalar metrics populate `value`;
// structured metrics that don't reduce to one float (sleep-stage segments, HRV
// interval payloads, SpO2-with-confidence) populate `valueJson` — the U1 spike's
// per-metric shape enumeration decides which.
//
// `source` is the Health Connect writing app's package name (e.g.
// "com.sec.android.app.shealth", "android", or a Fitbit package). The U1 spike
// confirmed real multi-source data: the same metric (steps, heart rate) can be
// written by several apps at once, so `source` is part of the unique key —
// overlapping sources coexist row-by-row instead of colliding under
// ON CONFLICT DO NOTHING (which would silently drop one source's value). The
// index doubles as the (userId, metric, time-range) read path.
export const healthSamples = pgTable(
  "health_samples",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    metric: text("metric").notNull(),
    sampleAt: timestamp("sample_at").notNull(),
    // Who wrote the sample: the Health Connect app package ("com.sec.android.app.shealth"),
    // else the measuring platform ("FITBIT" — Fitbit-native points carry no package),
    // else "unknown". Resolved by `sampleSource()` in modules/health/service.ts, and part
    // of the unique key below, so multiple sources for one metric coexist. Note that some
    // sources are re-publishing aggregators rather than sensors: com.withings.wiscale2
    // rewrites sessions it read from Health Connect, so read paths must dedup by session
    // identity and prefer the measuring platform.
    source: text("source").notNull().default("unknown"),
    value: doublePrecision("value"),
    valueJson: jsonb("value_json"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("idx_health_sample_unique").on(t.userId, t.metric, t.sampleAt, t.source)]
);

// Per-KST-day rollup. `day` is a 'YYYY-MM-DD' KST local day derived by bucketing
// health_samples via localDaySql (NOT copied from dailyRollUp, whose buckets are
// Google-server-TZ). `valueSum` is null for average-shaped metrics (resting HR)
// and populated for total-shaped ones (steps, sleep-minutes). Raw payloads live
// once in health_raw_pages — never duplicated here.
export const healthDailySummaries = pgTable(
  "health_daily_summaries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    day: text("day").notNull(), // 'YYYY-MM-DD' KST
    metric: text("metric").notNull(),
    valueAvg: doublePrecision("value_avg"),
    valueMin: doublePrecision("value_min"),
    valueMax: doublePrecision("value_max"),
    valueSum: doublePrecision("value_sum"),
    count: integer("count"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("idx_health_daily_unique").on(t.userId, t.metric, t.day)]
);

// Verbatim API responses kept for lossless re-normalization if the parser or
// schema changes (Google Health API is still moving). Append-only and retained
// INDEFINITELY (no pruning) — likely the larger storage consumer, so its size is
// surfaced per-user in the settings data-usage card (data-usage.ts "health").
export const healthRawPages = pgTable(
  "health_raw_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    dataType: text("data_type").notNull(),
    method: text("method").notNull(), // 'list' | 'dailyRollUp'
    windowStart: timestamp("window_start"),
    windowEnd: timestamp("window_end"),
    rawJson: jsonb("raw_json").notNull(),
    fetchedAt: timestamp("fetched_at").notNull().defaultNow(),
  },
  (t) => [index("idx_health_raw_pages_user_time").on(t.userId, t.fetchedAt)]
);

export type HealthConnection = typeof healthConnections.$inferSelect;
export type NewHealthConnection = typeof healthConnections.$inferInsert;
export type HealthSyncState = typeof healthSyncState.$inferSelect;
export type NewHealthSyncState = typeof healthSyncState.$inferInsert;
export type HealthSample = typeof healthSamples.$inferSelect;
export type NewHealthSample = typeof healthSamples.$inferInsert;
export type HealthDailySummary = typeof healthDailySummaries.$inferSelect;
export type NewHealthDailySummary = typeof healthDailySummaries.$inferInsert;
export type HealthRawPage = typeof healthRawPages.$inferSelect;
export type NewHealthRawPage = typeof healthRawPages.$inferInsert;

// Google Health webhook queue (0046). The web container's /api/fitbit/webhook
// only verifies a notification and enqueues one row per (user, dataType,
// operation, interval); the cron container claims rows with SKIP LOCKED + a
// lease token and re-reads just that window from the API. Notifications carry
// IDs and time ranges only — never health values.
//
// The unique key absorbs Google's re-deliveries (at-least-once, up to 7 days).
// A repeat of an already-processed interval is NOT dropped: the enqueue's
// ON CONFLICT re-arms a done/failed row to `pending`, because a daily interval
// (steps for "today") is re-notified as the day's data grows. A repeat that
// lands while the row is `processing` bumps `receivedAt` past `claimedAt`, and
// the consumer re-queues instead of completing. `recordId` is '' (not NULL)
// when absent so it can sit in a plain unique index.
//
// Every timestamp is UTC wall time written through the query builder (no raw
// `now()` — see src/db/sql.ts).
export const healthWebhookEvents = pgTable(
  "health_webhook_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    dataType: text("data_type").notNull(), // Google kebab-case, e.g. "heart-rate"
    operation: text("operation").notNull(), // "UPSERT" (DELETE is logged, never queued)
    rangeStart: timestamp("range_start").notNull(),
    rangeEnd: timestamp("range_end").notNull(),
    recordId: text("record_id").notNull().default(""),
    receivedAt: timestamp("received_at").notNull(),
    status: text("status").notNull().default("pending"), // pending|processing|done|failed
    attempts: integer("attempts").notNull().default(0),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at"),
    claimedAt: timestamp("claimed_at"),
    processedAt: timestamp("processed_at"),
    lastError: text("last_error"),
  },
  (t) => [
    uniqueIndex("idx_health_webhook_events_unique").on(
      t.userId,
      t.dataType,
      t.operation,
      t.rangeStart,
      t.rangeEnd,
      t.recordId
    ),
    index("idx_health_webhook_events_queue").on(t.status, t.receivedAt),
  ]
);

export type HealthWebhookEvent = typeof healthWebhookEvents.$inferSelect;
export type NewHealthWebhookEvent = typeof healthWebhookEvents.$inferInsert;

// Recovery requests are durable and processed one KST day at a time by cron.
export const dataRecoveryJobs = pgTable(
  "data_recovery_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    fromDate: text("from_date").notNull(),
    toDate: text("to_date").notNull(),
    nextDate: text("next_date").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at"),
    error: text("error"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
    completedAt: timestamp("completed_at"),
  },
  (t) => [
    index("idx_data_recovery_user_source").on(t.userId, t.source),
    index("idx_data_recovery_queue").on(t.status, t.leaseExpiresAt),
  ]
);

export const sourceSyncStates = pgTable(
  "source_sync_states",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    lastAttemptAt: timestamp("last_attempt_at").notNull(),
    lastSuccessAt: timestamp("last_success_at"),
    error: text("error"),
  },
  (t) => [uniqueIndex("idx_source_sync_user_source").on(t.userId, t.source)]
);

// ============ MCP server (0050) ============
// Hash-stored access tokens for the owner's own agents (`/api/mcp`). The raw
// token (`cmcp_<lookupId>_<secret>`) is shown once at issue time and never
// stored: `lookupId` finds the row, `secretHash` (SHA-256 hex of the secret) is
// compared with timingSafeEqual. Every timestamp below is UTC wall time written
// through the query builder — no `DEFAULT now()` (it would land as KST wall
// time, see src/db/sql.ts).
export type McpScope = "read" | "sensitive-read" | "write";

export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    lookupId: text("lookup_id").notNull(),
    secretHash: text("secret_hash").notNull(),
    scopes: text("scopes").array().$type<McpScope[]>().notNull(),
    // Normalized CIDRs (IPv4-mapped IPv6 folded to IPv4). Empty = no IP lock.
    allowedCidrs: text("allowed_cidrs").array().notNull().default(sql`'{}'::text[]`),
    // ISO 3166-1 alpha-2, upper case. Empty = no country lock.
    allowedCountries: text("allowed_countries").array().notNull().default(sql`'{}'::text[]`),
    expiresAt: timestamp("expires_at"),
    revokedAt: timestamp("revoked_at"),
    lastUsedAt: timestamp("last_used_at"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_mcp_tokens_lookup_id").on(t.lookupId),
    index("idx_mcp_tokens_user").on(t.userId),
  ]
);

// One row per MCP call or denial. `userId` is nullable only for unrecognized-
// token denials (attributed to the sole owner when there is exactly one user,
// else NULL — account deletion removes the NULL rows too). Those denials are
// aggregated: one row per (ip, denyReason, 15-minute `windowStart`) whose
// `hitCount` increments, so a token-guessing flood can't grow the table per
// request. Every other row has `windowStart` NULL and `hitCount` 1.
// `argsSummary` is a normalized summary (dates/ids/counts; free text only as
// {len, sha256 prefix}) — never raw arguments, never returned data.
export const mcpAuditLog = pgTable(
  "mcp_audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    tokenId: uuid("token_id").references(() => mcpTokens.id, { onDelete: "set null" }),
    at: timestamp("at").notNull(),
    tool: text("tool"),
    // ok | error | denied
    outcome: text("outcome").$type<"ok" | "error" | "denied">().notNull(),
    denyReason: text("deny_reason"),
    errorCode: text("error_code"),
    argsSummary: jsonb("args_summary"),
    resultCount: integer("result_count"),
    ip: text("ip"),
    country: text("country"),
    writeBefore: jsonb("write_before"),
    writeAfter: jsonb("write_after"),
    hitCount: integer("hit_count").notNull().default(1),
    windowStart: timestamp("window_start"),
  },
  (t) => [
    index("idx_mcp_audit_user_at").on(t.userId, t.at),
    index("idx_mcp_audit_user_token_at").on(t.userId, t.tokenId, t.at),
    uniqueIndex("idx_mcp_audit_unauth_window")
      .on(t.ip, t.denyReason, t.windowStart)
      .where(sql`${t.windowStart} IS NOT NULL`),
  ]
);

// Write idempotency: a retried create with the same (token, key) returns the
// first result. Rows older than 24h are ignored by reads and pruned by cron.
export const mcpIdempotency = pgTable(
  "mcp_idempotency",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenId: uuid("token_id")
      .notNull()
      .references(() => mcpTokens.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    tool: text("tool").notNull(),
    argsHash: text("args_hash").notNull(),
    result: jsonb("result").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_mcp_idempotency_token_key").on(t.tokenId, t.key),
    index("idx_mcp_idempotency_created").on(t.createdAt),
  ]
);

// Owner-alert debounce: one row per (user, token, reason, ip, 15-minute window).
// Only the request that inserts the row sends the alert; later hits in the
// window just increment `hitCount`. `tokenKey` is the token id or '' so the key
// fits a plain unique index (token_id itself is nullable/set-null).
export const mcpAlertState = pgTable(
  "mcp_alert_state",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenId: uuid("token_id").references(() => mcpTokens.id, { onDelete: "set null" }),
    tokenKey: text("token_key").notNull().default(""),
    reason: text("reason").notNull(),
    ip: text("ip").notNull(),
    windowStart: timestamp("window_start").notNull(),
    hitCount: integer("hit_count").notNull().default(1),
    sentAt: timestamp("sent_at"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("idx_mcp_alert_state_window").on(
      t.userId,
      t.tokenKey,
      t.reason,
      t.ip,
      t.windowStart
    ),
    index("idx_mcp_alert_state_user_sent").on(t.userId, t.sentAt),
  ]
);

export type McpToken = typeof mcpTokens.$inferSelect;
export type NewMcpToken = typeof mcpTokens.$inferInsert;
export type McpAuditLogRow = typeof mcpAuditLog.$inferSelect;
export type NewMcpAuditLogRow = typeof mcpAuditLog.$inferInsert;
export type McpIdempotencyRow = typeof mcpIdempotency.$inferSelect;
export type McpAlertStateRow = typeof mcpAlertState.$inferSelect;

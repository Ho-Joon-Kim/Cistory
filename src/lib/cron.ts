import { registerDataRecoveryTask } from "@/modules/data-status/cron";
/**
 * Cistory Cron Service
 *
 * Automatically syncs GitHub commits for all users based on their sync interval settings
 * Runs independently of user sessions - works even if users haven't logged in for months
 */

import { lt, sql } from "drizzle-orm";
import * as cron from "node-cron";
import { getDb, syncJobs, users } from "@/db";
import { maybeRefreshDataUsage } from "@/lib/data-usage";
import { logger } from "@/lib/logger";
import { type BootCatchUpJobs, runBootCatchUp, runTripDetection } from "@/lib/trip-detection-cron";
import { registerClaudeModelRefreshTask } from "@/modules/ai-models/cron";
import { compactPendingSamples } from "@/modules/health/compaction";
import { createHealthSyncService } from "@/modules/health/service";
import { registerHealthWebhookTask } from "@/modules/health/webhook-cron";
import { processYesterdayLocations } from "@/modules/location/cron-processing";
import { pruneExpiredIdempotencyKeys } from "@/modules/mcp/idempotency";
import {
  precomputeOverviewSnapshots,
  registerOverviewPrecomputeTask,
} from "@/modules/overview/cron";
import { createPortfolioSyncService } from "@/modules/portfolio/service";
import { registerProtonPhotosTask } from "@/modules/proton/cron";
import { createExpenseCategoryService } from "@/modules/spending/category-classifier";
import { refreshAllSubwaySystems, seedSubwaySystemsIfEmpty } from "@/modules/subway/service";
import { createSummaryService, SummaryService } from "@/modules/summary/service";
import { createSyncService } from "@/modules/sync/service";
import { createWakaTimeSyncServiceForUser } from "@/modules/wakatime/service";
import { createWithingsSyncService } from "@/modules/withings/service";

let isInitialized = false;
let cronTask: cron.ScheduledTask | null = null;
let dailyReparseTask: cron.ScheduledTask | null = null;
let spendingCategoryTask: cron.ScheduledTask | null = null;
let locationProcessingTask: cron.ScheduledTask | null = null;
let locationCatchUpTask: cron.ScheduledTask | null = null;
let overviewPrecomputeTask: cron.ScheduledTask | null = null;
let subwayRefreshTask: cron.ScheduledTask | null = null;
let tripDetectionTask: cron.ScheduledTask | null = null;
let healthCompactionTask: cron.ScheduledTask | null = null;
let isHealthCompactionRunning = false;
let isSubwayRefreshRunning = false;
let isSyncAllRunning = false;
let isSpendingCategoryRunning = false;

export { generateOverviewNarratives } from "@/modules/overview/cron";
export { precomputeOverviewSnapshots };
export async function categorizePendingSpending(): Promise<void> {
  if (isSpendingCategoryRunning || !process.env.ANTHROPIC_API_KEY) return;
  isSpendingCategoryRunning = true;
  try {
    const db = getDb();
    const allUsers = await db.select({ id: users.id }).from(users);
    const service = createExpenseCategoryService(db, process.env.ANTHROPIC_API_KEY);
    for (const user of allUsers) {
      try {
        const processed = await service.processPendingForUser(user.id, 100);
        if (processed > 0) {
          logger.info("[Cron] Categorized pending spending", { userId: user.id, processed });
        }
      } catch (error) {
        logger.error("[Cron] Spending categorization failed", {
          userId: user.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } finally {
    isSpendingCategoryRunning = false;
  }
}

/**
 * Compact settled high-frequency health samples into per-minute buckets.
 *
 * The Fitbit's ~2.3s heart-rate cadence was 98.7% of health_samples and projected to
 * ~3.2 GB/yr; bucketing cuts that ~26x with no loss to any aggregate the app computes
 * (bounds and sample counts ride along — see modules/health/compaction.ts). Verbatim
 * payloads stay in health_raw_pages regardless.
 *
 * Daily rather than in the 10-minute loop: it only ever touches ranges older than the
 * raw-retention window, so there is nothing new to do between days.
 */
export async function compactHealthSamples(): Promise<void> {
  if (isHealthCompactionRunning) return;
  isHealthCompactionRunning = true;
  try {
    const db = getDb();
    const allUsers = await db.select({ id: users.id }).from(users);
    for (const user of allUsers) {
      try {
        await compactPendingSamples(db, user.id);
      } catch (error) {
        logger.error("[Cron] Health sample compaction failed", {
          userId: user.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } finally {
    isHealthCompactionRunning = false;
  }
}

/**
 * Wraps refreshAllSubwaySystems with a single-flight guard. Yearly cron + boot
 * catch-up could otherwise stack up if a refresh hangs (Overpass slow path).
 */
async function runSubwayRefresh(reason: string): Promise<void> {
  if (isSubwayRefreshRunning) {
    logger.info("[Cron] subway refresh already running, skipping", { reason });
    return;
  }
  isSubwayRefreshRunning = true;
  try {
    logger.info("[Cron] subway refresh starting", { reason });
    await refreshAllSubwaySystems();
    logger.info("[Cron] subway refresh complete", { reason });
  } finally {
    isSubwayRefreshRunning = false;
  }
}

/**
 * Seed (idempotent) and check if any subway_system has never been fetched or is
 * older than 350 days. If so, kick off refreshAllSubwaySystems in the background.
 */
async function maybeRunSubwayBootCatchUp(): Promise<void> {
  try {
    await seedSubwaySystemsIfEmpty();
    const db = getDb();
    const res = await db.execute(sql`
      SELECT COUNT(*)::int AS c FROM subway_systems
      WHERE last_refreshed_at IS NULL OR last_refreshed_at < now() - interval '350 days'
    `);
    const overdue = Number((res.rows[0] as { c?: number } | undefined)?.c ?? 0);
    if (overdue === 0) {
      logger.info("[Cron] subway data fresh, skipping boot refresh");
      return;
    }
    logger.info("[Cron] subway systems overdue, queueing background refresh", {
      overdue,
    });
    runSubwayRefresh("boot-catch-up").catch((error) => {
      logger.error("[Cron] subway boot refresh failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  } catch (error) {
    logger.error("[Cron] subway boot seed/check failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// Exported (with the two job bodies below) so the cron smoke test can call the
// job logic directly and assert call-shape — the cron.schedule registrations
// themselves are out of test scope.
export async function syncAllUsers() {
  // Single-flight, like the other cron jobs. Overlapping runs (boot-time
  // catch-up + scheduled tick, or a slow initial sync outliving the 10-min
  // interval) would double-charge the Claude API for the same pending
  // summaries and race the commit dedup window.
  if (isSyncAllRunning) {
    logger.info("[Cron] syncAllUsers already running. Skipping this tick.");
    return;
  }
  isSyncAllRunning = true;
  try {
    await _syncAllUsersInner();
  } finally {
    isSyncAllRunning = false;
  }
}

async function _syncAllUsersInner() {
  const startTime = Date.now();
  const timestamp = new Date().toISOString();

  logger.info(`[Cron] Starting sync job`, { timestamp });

  const db = getDb();

  // Revive `processing` rows abandoned by a crashed worker. Without this a
  // SIGTERM mid-call leaves the row stuck out of every queue forever.
  try {
    await SummaryService.reviveStaleProcessing(db);
  } catch (reviveError) {
    logger.error("[Cron] reviveStaleProcessing failed", {
      error: reviveError instanceof Error ? reviveError.message : String(reviveError),
    });
  }

  try {
    // Find all users who have a GitHub OAuth token stored in Better Auth's
    // account table. Phase 9.2 removed the duplicate users.github_access_token
    // column; existence is now determined via EXISTS() against `account`.
    const usersToSync = await db
      .select({
        id: users.id,
        githubLogin: users.githubLogin,
        syncIntervalHours: users.syncIntervalHours,
        lastSyncedAt: users.lastSyncedAt,
        initialSyncCompleted: users.initialSyncCompleted,
        wakatimeLastSyncedAt: users.wakatimeLastSyncedAt,
      })
      .from(users)
      .where(
        sql`EXISTS (SELECT 1 FROM "account" WHERE "account"."userId" = ${users.id} AND "account"."providerId" = 'github' AND "account"."accessToken" IS NOT NULL)`
      );

    logger.info(`[Cron] Found ${usersToSync.length} user(s) requiring sync`);

    if (usersToSync.length === 0) {
      logger.info("[Cron] No users to sync. Exiting.");
      return;
    }

    let successCount = 0;
    let failCount = 0;
    const results: Array<{ user: string; status: string; error?: string }> = [];

    // Sync each user sequentially to avoid rate limits
    for (const user of usersToSync) {
      const userStartTime = Date.now();

      try {
        logger.info(`[Cron] Syncing: ${user.githubLogin}`, {
          userId: user.id,
          githubLogin: user.githubLogin,
          lastSyncedAt: user.lastSyncedAt?.toISOString() ?? null,
          syncIntervalHours: user.syncIntervalHours,
          initialSyncCompleted: user.initialSyncCompleted,
        });

        const { getGitHubToken } = await import("@/lib/auth-helpers");
        const accessToken = await getGitHubToken(user.id);
        if (!accessToken) {
          throw new Error("GitHub access token not found");
        }

        const syncService = createSyncService(db, accessToken);

        // Sync commits (uses Search API for initial and regular)
        if (!user.initialSyncCompleted) {
          await syncService.initialSync(user.id, user.githubLogin);
        } else {
          const intervalHours = user.syncIntervalHours ?? 1;
          const intervalMs = intervalHours * 60 * 60 * 1000;
          const sinceLastSync = user.lastSyncedAt
            ? Date.now() - user.lastSyncedAt.getTime()
            : Number.POSITIVE_INFINITY;

          if (sinceLastSync < intervalMs) {
            const remainingMin = Math.ceil((intervalMs - sinceLastSync) / 60000);
            logger.info(`[Cron] Skipping commit sync: interval not reached`, {
              userId: user.id,
              githubLogin: user.githubLogin,
              syncIntervalHours: intervalHours,
              remainingMinutes: remainingMin,
            });
          } else {
            await syncService.syncUserCommits(user.id, user.githubLogin, "scheduled");
          }
        }

        // Process queued summaries. The previous "last 7 days" filter meant
        // any commit older than a week (e.g. backfilled via Search API) could
        // never reach the AI, even though it was sitting in `pending`. We now
        // hand off to processPendingSummaries which scopes by user, orders by
        // commit date (oldest first so the backlog drains), and respects
        // MAX_RETRY_COUNT so a poison commit stops re-trying forever.
        if (process.env.ANTHROPIC_API_KEY) {
          try {
            const summaryService = createSummaryService(
              db,
              process.env.ANTHROPIC_API_KEY,
              accessToken,
              user.id
            );
            const processed = await summaryService.processPendingSummaries(20);
            if (processed > 0) {
              logger.info(`[Cron] Processed ${processed} summaries`, {
                userId: user.id,
                githubLogin: user.githubLogin,
              });
            }
          } catch (summaryError) {
            logger.error(`[Cron] Summary processing error`, {
              userId: user.id,
              githubLogin: user.githubLogin,
              error: summaryError instanceof Error ? summaryError.message : String(summaryError),
            });
          }
        }

        // WakaTime sync (24h-gated) over the user's ACTIVE OAuth connection. The
        // deprecated users.wakatime_api_key is never used: WakaTime rejects API
        // keys for reads. No connection / needs_reauth → factory returns null.
        const wakatimeDue =
          !user.wakatimeLastSyncedAt ||
          Date.now() - user.wakatimeLastSyncedAt.getTime() > 24 * 60 * 60 * 1000;
        if (wakatimeDue) {
          try {
            const wakatimeService = await createWakaTimeSyncServiceForUser(db, user.id);
            await wakatimeService?.syncUser(user.id);
          } catch (wakatimeError) {
            logger.error("[Cron] WakaTime sync error", {
              userId: user.id,
              githubLogin: user.githubLogin,
              error: wakatimeError instanceof Error ? wakatimeError.message : String(wakatimeError),
            });
          }
        }

        // KIS Portfolio sync (24h interval, gated per-account by lastSyncedAt)
        try {
          const portfolio = createPortfolioSyncService(db);
          if (await portfolio.hasActiveAccounts(user.id)) {
            const portfolioResults = await portfolio.syncUserAccounts(user.id, {
              skipIfSyncedWithinMs: 24 * 60 * 60 * 1000,
            });
            const failed = portfolioResults.filter((r) => r.error).length;
            if (portfolioResults.length > 0) {
              logger.info("[Cron] Portfolio sync done", {
                userId: user.id,
                githubLogin: user.githubLogin,
                total: portfolioResults.length,
                failed,
              });
            }

            // After the regular incremental sync, pick up any historical
            // gap implied by `openedAt`. Idempotent — does nothing if the
            // backfill watermark already covers the opened-at date.
            const backfillResults = await portfolio.backfillPendingAccounts(user.id);
            if (backfillResults.length > 0) {
              logger.info("[Cron] Portfolio backfill done", {
                userId: user.id,
                githubLogin: user.githubLogin,
                accounts: backfillResults.length,
                executionsInserted: backfillResults.reduce((s, r) => s + r.executionsInserted, 0),
                pnlUpserted: backfillResults.reduce((s, r) => s + r.pnlUpserted, 0),
                failed: backfillResults.filter((r) => r.error).length,
              });
            }
          }
        } catch (portfolioError) {
          logger.error("[Cron] Portfolio sync error", {
            userId: user.id,
            githubLogin: user.githubLogin,
            error:
              portfolioError instanceof Error ? portfolioError.message : String(portfolioError),
          });
        }

        // Withings body-scale sync (24h interval, gated by lastSyncedAt).
        // syncUser self-selects: it no-ops (skipped) when there's no active
        // connection or the 24h gate hasn't elapsed, so no pre-check is needed.
        // Self-heal: if the OAuth-callback backfill never completed
        // (lastMeasureUpdate still null), syncUser runs a full startdate=0 fetch,
        // so a failed initial backfill converges on the next run.
        try {
          const result = await createWithingsSyncService(db).syncUser(user.id, {
            skipIfSyncedWithinMs: 24 * 60 * 60 * 1000,
          });
          if (!result.skipped) {
            logger.info("[Cron] Withings sync done", {
              userId: user.id,
              githubLogin: user.githubLogin,
              measurements: result.measurementsUpserted,
            });
          }
        } catch (withingsError) {
          logger.error("[Cron] Withings sync error", {
            userId: user.id,
            githubLogin: user.githubLogin,
            error: withingsError instanceof Error ? withingsError.message : String(withingsError),
          });
        }

        // Google Health (Fitbit) sync. Forward sync is 24h-gated (syncUser
        // self-skips when synced <24h ago or there's no active connection).
        // Backfill runs EVERY tick, independent of that gate, so a fresh
        // connection's all-time history import advances every ~10 min (not once
        // per day) and finishes in minutes/hours instead of days;
        // backfillPendingConnections self-skips once complete or when idle.
        try {
          const health = createHealthSyncService(db);
          const result = await health.syncUser(user.id, {
            skipIfSyncedWithinMs: 24 * 60 * 60 * 1000,
          });
          if (!result.skipped) {
            logger.info("[Cron] Health sync done", {
              userId: user.id,
              githubLogin: user.githubLogin,
              samples: result.samplesUpserted,
            });
          }
          const backfill = await health.backfillPendingConnections(user.id);
          if (!backfill.skipped) {
            logger.info("[Cron] Health backfill progressed", {
              userId: user.id,
              githubLogin: user.githubLogin,
              samples: backfill.samplesUpserted,
            });
          }
        } catch (healthError) {
          logger.error("[Cron] Health sync error", {
            userId: user.id,
            githubLogin: user.githubLogin,
            error: healthError instanceof Error ? healthError.message : String(healthError),
          });
        }

        // Data usage cache refresh (once per 24h)
        try {
          await maybeRefreshDataUsage(db, user.id);
        } catch (usageError) {
          logger.error("[Cron] Data usage refresh error", {
            userId: user.id,
            githubLogin: user.githubLogin,
            error: usageError instanceof Error ? usageError.message : String(usageError),
          });
        }

        const duration = Date.now() - userStartTime;
        successCount++;

        logger.info(`[Cron] Sync success: ${user.githubLogin}`, {
          userId: user.id,
          githubLogin: user.githubLogin,
          duration,
          status: "success",
        });

        results.push({
          user: user.githubLogin,
          status: "success",
        });
      } catch (error) {
        const duration = Date.now() - userStartTime;
        failCount++;

        const errorMessage = error instanceof Error ? error.message : String(error);

        logger.error(`[Cron] Sync failed: ${user.githubLogin}`, {
          userId: user.id,
          githubLogin: user.githubLogin,
          duration,
          status: "failed",
          error: errorMessage,
        });

        results.push({
          user: user.githubLogin,
          status: "failed",
          error: errorMessage,
        });
      }
    }

    // Print summary
    const totalDuration = Date.now() - startTime;

    logger.info("[Cron] Sync job completed", {
      totalUsers: usersToSync.length,
      successCount,
      failCount,
      duration: totalDuration,
      failedUsers: results
        .filter((r) => r.status === "failed")
        .map((r) => ({ user: r.user, error: r.error })),
    });

    // Cleanup old sync jobs (older than 7 days)
    try {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const deleted = await db
        .delete(syncJobs)
        .where(lt(syncJobs.createdAt, sevenDaysAgo))
        .returning({ id: syncJobs.id });

      if (deleted.length > 0) {
        logger.info(`[Cron] Cleaned up ${deleted.length} old sync job(s)`);
      }
    } catch (error) {
      logger.error("[Cron] Failed to cleanup old sync jobs", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Expired MCP write idempotency keys (24h). Reads already ignore them;
    // this only bounds the table.
    try {
      const pruned = await pruneExpiredIdempotencyKeys(db);
      if (pruned > 0) logger.info(`[Cron] Pruned ${pruned} expired MCP idempotency key(s)`);
    } catch (error) {
      logger.error("[Cron] Failed to prune MCP idempotency keys", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } catch (error) {
    logger.error("[Cron] Fatal error during sync job", {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  }
}

export { processYesterdayLocations };

export function createBootCatchUpJobs(): BootCatchUpJobs {
  return {
    overview: async () => {
      await precomputeOverviewSnapshots();
    },
    sync: syncAllUsers,
    spending: categorizePendingSpending,
    location: async () => {
      await processYesterdayLocations("boot-catchup");
    },
    trips: () => runTripDetection("boot-catchup"),
    subway: maybeRunSubwayBootCatchUp,
  };
}

export { runBootCatchUp, runTripDetection };

/**
 * Reparse today's Toss notifications for all users
 * Runs daily — picks up notifications that failed to parse with older parser versions
 */
/** How far back the nightly reparse retries unconverted foreign-currency notifications. */
const FX_RETRY_DAYS = 14;

export async function reparseTodayNotifications() {
  const db = getDb();

  try {
    const tossUsers = await db
      .select({ id: users.id, githubLogin: users.githubLogin, tossMyName: users.tossMyName })
      .from(users)
      .where(sql`${users.tossNotificationApiKey} IS NOT NULL`);

    if (tossUsers.length === 0) return;

    const today = new Date();
    const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    let totalCreated = 0;
    let totalUpdated = 0;
    let totalSkipped = 0;

    const { reparseNotifications } = await import("@/modules/transaction/reparse-service");
    const { createFxConverter } = await import("@/modules/transaction/fx");
    const { invalidateOverviewDays } = await import("@/modules/overview/write-invalidation");
    // Foreign-currency notifications whose exchange rate couldn't be fetched
    // at ingestion are retried here for this many days (fx.ts).
    const fxRetryFrom = new Date(dayStart.getTime() - FX_RETRY_DAYS * 24 * 60 * 60 * 1000);
    let totalFxPending = 0;

    for (const user of tossUsers) {
      try {
        const fx = createFxConverter(db);
        const totals = await reparseNotifications(db, user.id, {
          dryRun: false,
          from: dayStart,
          to: dayEnd,
          tossMyName: user.tossMyName,
          fx,
        });
        const fxRetry = await reparseNotifications(db, user.id, {
          dryRun: false,
          from: fxRetryFrom,
          to: dayStart,
          tossMyName: user.tossMyName,
          foreignOnly: true,
          fx,
        });
        const changedDays = [...totals.changedDays, ...fxRetry.changedDays];
        if (changedDays.length > 0) {
          // Rows landing on past days must re-open their ended periods.
          await invalidateOverviewDays(
            db,
            user.id,
            changedDays.map((day) => ({ from: day, to: day }))
          );
        }
        totalCreated += totals.created + fxRetry.created;
        totalUpdated += totals.updated + fxRetry.updated;
        totalSkipped += totals.skipped;
        totalFxPending += totals.fxPending + fxRetry.fxPending;
      } catch (error) {
        logger.error("[Cron] Toss reparse error for user", {
          userId: user.id,
          githubLogin: user.githubLogin,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (totalCreated > 0 || totalUpdated > 0 || totalFxPending > 0) {
      logger.info("[Cron] Daily Toss reparse completed", {
        created: totalCreated,
        updated: totalUpdated,
        skipped: totalSkipped,
        fxPending: totalFxPending,
      });
    }
  } catch (error) {
    logger.error("[Cron] Fatal error during Toss reparse", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Initialize cron service
 * Should be called once when the server starts
 */
let dataRecoveryTask: ReturnType<typeof registerDataRecoveryTask> | null = null;
let healthWebhookTask: ReturnType<typeof registerHealthWebhookTask> = null;
let protonPhotosTask: ReturnType<typeof registerProtonPhotosTask> | null = null;
let claudeModelRefreshTask: ReturnType<typeof registerClaudeModelRefreshTask> | null = null;

export function initializeCron() {
  if (isInitialized) {
    logger.info("[Cron] Already initialized. Skipping.");
    return;
  }

  const CRON_SCHEDULE = "*/10 * * * *";
  const DAILY_REPARSE_SCHEDULE = "0 23 * * *"; // 매일 23시 (당일 알림 재파싱)

  logger.info("[Cron] Service starting", {
    schedule: CRON_SCHEDULE,
    dailyReparseSchedule: DAILY_REPARSE_SCHEDULE,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  // node-cron v4 options: pass timezone explicitly. Relying on the process-
  // level TZ env is risky because node-cron falls back to Intl lookup which
  // depends on the container having tzdata — alpine images often lack it,
  // which would silently resolve to UTC and make "0 1 * * *" fire at 10:00 KST
  // (during business hours / deploy windows, easy to miss).
  const TZ = "Asia/Seoul";

  overviewPrecomputeTask = registerOverviewPrecomputeTask(cron.schedule, TZ);
  dataRecoveryTask = registerDataRecoveryTask(cron.schedule, TZ);
  // Google Health webhook consumer — gated by GOOGLE_HEALTH_WEBHOOKS_ENABLED.
  healthWebhookTask = registerHealthWebhookTask(cron.schedule, TZ);
  // Proton Drive Photos sync; also warms up the crypto runtime + NSFW model once.
  protonPhotosTask = registerProtonPhotosTask(cron.schedule, TZ);
  // Moves each AI workload to the newest Claude model of its line once a probe passes.
  claudeModelRefreshTask = registerClaudeModelRefreshTask(cron.schedule, TZ);

  cronTask = cron.schedule(
    CRON_SCHEDULE,
    () => {
      syncAllUsers().catch((error) => {
        logger.error("[Cron] Unhandled error in sync job", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "sync-users" }
  );

  spendingCategoryTask = cron.schedule(
    CRON_SCHEDULE,
    () => {
      categorizePendingSpending().catch((error) => {
        logger.error("[Cron] Unhandled error in spending categorization", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "spending-categorization" }
  );

  dailyReparseTask = cron.schedule(
    DAILY_REPARSE_SCHEDULE,
    () => {
      reparseTodayNotifications().catch((error) => {
        logger.error("[Cron] Unhandled error in daily reparse", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "toss-reparse" }
  );

  // 04:00 KST — after the 01:00 location pipeline and 03:00 subway window, so the
  // heavy DELETE/INSERT doesn't contend with them for the same DB.
  const HEALTH_COMPACTION_SCHEDULE = "0 4 * * *";
  healthCompactionTask = cron.schedule(
    HEALTH_COMPACTION_SCHEDULE,
    () => {
      compactHealthSamples().catch((error) => {
        logger.error("[Cron] Unhandled error in health sample compaction", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "health-compaction" }
  );

  const LOCATION_PROCESSING_SCHEDULE = "0 1 * * *";
  locationProcessingTask = cron.schedule(
    LOCATION_PROCESSING_SCHEDULE,
    () => {
      processYesterdayLocations("daily-01:00").catch((error) => {
        logger.error("[Cron] Unhandled error in location processing", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "location-processing" }
  );

  // Hourly safety net. The daily 01:00 schedule only fires if the container is
  // alive at exactly that minute and the run completes. A single missed tick
  // (crash, deploy, DB blip) used to mean 24h of unprocessed location data.
  // The hourly tick re-uses the same anomaly-IS-NULL date scan, so when there
  // is no backlog it is essentially a single empty-set query per OwnTracks
  // user. Single-flight guard prevents overlap with the daily run.
  const LOCATION_CATCHUP_SCHEDULE = "15 * * * *";
  locationCatchUpTask = cron.schedule(
    LOCATION_CATCHUP_SCHEDULE,
    () => {
      processYesterdayLocations("hourly-catchup").catch((error) => {
        logger.error("[Cron] Unhandled error in location catch-up", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "location-catchup" }
  );

  // Yearly subway data refresh — Jan 1, 03:00 KST. OSM subway data is near-static
  // (new lines/stations open occasionally; line colors and geometry rarely
  // change). The boot catch-up below also re-fetches anything older than 350
  // days so a container that's been down on Jan 1 still gets the update.
  const SUBWAY_REFRESH_SCHEDULE = "0 3 1 1 *";
  subwayRefreshTask = cron.schedule(
    SUBWAY_REFRESH_SCHEDULE,
    () => {
      runSubwayRefresh("yearly-cron").catch((error) => {
        logger.error("[Cron] Unhandled error in yearly subway refresh", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "subway-refresh" }
  );

  // Weekly trip detection — Sunday 02:00 KST, after the 01:00 location pipeline
  // has persisted the latest visits. Trip detection is a date-range operation
  // (it spans multiple days), so it can't live in the per-day location loop;
  // a weekly cadence is enough since a new trip only needs to surface within a
  // few days. The rolling-window + overlap-skip make every run idempotent.
  const TRIP_DETECTION_SCHEDULE = "0 2 * * 0";
  tripDetectionTask = cron.schedule(
    TRIP_DETECTION_SCHEDULE,
    () => {
      runTripDetection("weekly-cron").catch((error) => {
        logger.error("[Cron] Unhandled error in trip detection", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    { timezone: TZ, name: "trip-detection" }
  );

  isInitialized = true;

  // Boot-time catch-up. Cron schedules only fire while the process is alive —
  // if the container restarted past 01:00 KST, yesterday's location processing
  // silently skipped. If it was down longer than syncIntervalHours, commit sync
  // is overdue. Run both on boot so a long outage auto-heals.
  //
  // RUN_ON_START=true remains a manual override that forces syncAllUsers
  // regardless of interval.
  if (process.env.RUN_ON_START === "true") {
    logger.info("[Cron] RUN_ON_START=true detected. Running sync immediately...");
    runBootCatchUp(createBootCatchUpJobs()).catch((error) => {
      logger.error("[Cron] RUN_ON_START catch-up failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  } else {
    // Short delay so the HTTP listener binds first (health checks shouldn't
    // compete with DB-heavy startup work).
    setTimeout(() => {
      // Run boot-time catch-up jobs SEQUENTIALLY, not concurrently. Firing them
      // all at once saturated the shared DB pool for ~25s on every boot (= every
      // deploy), stalling foreground requests like Better Auth session reads
      // ("get-session" infinite loading). Sequencing spreads the burst out; each
      // job's failure stays non-fatal so the chain still continues.
      void (async () => {
        logger.info("[Cron] Running boot-time catch-up");
        await runBootCatchUp(createBootCatchUpJobs());
      })();
    }, 10_000);
  }

  logger.info("[Cron] Service initialized successfully.");
}

/**
 * Stop cron service
 * Used for graceful shutdown
 */
export async function stopCron() {
  dataRecoveryTask?.stop();
  dataRecoveryTask = null;
  healthWebhookTask?.stop();
  healthWebhookTask = null;
  protonPhotosTask?.stop();
  protonPhotosTask = null;
  claudeModelRefreshTask?.stop();
  claudeModelRefreshTask = null;
  if (cronTask) {
    cronTask.stop();
    cronTask = null;
  }
  if (dailyReparseTask) {
    dailyReparseTask.stop();
    dailyReparseTask = null;
  }
  if (spendingCategoryTask) {
    spendingCategoryTask.stop();
    spendingCategoryTask = null;
  }
  if (locationProcessingTask) {
    locationProcessingTask.stop();
    locationProcessingTask = null;
  }
  if (locationCatchUpTask) {
    locationCatchUpTask.stop();
    locationCatchUpTask = null;
  }
  if (overviewPrecomputeTask) {
    overviewPrecomputeTask.stop();
    overviewPrecomputeTask = null;
  }
  if (subwayRefreshTask) {
    subwayRefreshTask.stop();
    subwayRefreshTask = null;
  }
  if (tripDetectionTask) {
    tripDetectionTask.stop();
    tripDetectionTask = null;
  }
  if (healthCompactionTask) {
    healthCompactionTask.stop();
    healthCompactionTask = null;
  }
  if (isInitialized) {
    // Log before flushing — anything logged after the flush never reaches Better Stack.
    logger.info("[Cron] Service stopped.");
    await logger.flush();
    isInitialized = false;
  }
}

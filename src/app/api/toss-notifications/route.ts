/**
 * Toss Notification Log API (MacroDroid integration)
 *
 * POST /api/toss-notifications?apikey={key}
 * Receives raw notification data from MacroDroid.
 * Stores everything as-is for later inspection and parsing development.
 *
 * GET /api/toss-notifications?apikey={key}&limit=50&offset=0
 * Returns stored notification logs for inspection.
 */

import { and, desc, eq, gte, isNull, lte } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db";
import { notificationLogs, transactions } from "@/db/schema";
import {
  bodyExceedsLimit,
  checkBodySize,
  enforceRateLimit,
  logIngestionFailure,
  verifyApiKey,
} from "@/lib/api-auth";
import { toKstCalendarDate } from "@/lib/date-key";
import { logger } from "@/lib/logger";
import { recordSourceSuccess } from "@/modules/data-status/telemetry";
import {
  createFxConverter,
  originalAmountText,
  resolveTransactionColumns,
  ruleCategory,
} from "@/modules/transaction/fx";
import { type ParsedNotification, parseAnyTossNotification } from "@/modules/transaction/parser";
import { decodeNotificationPayload } from "@/modules/transaction/payload";

export async function POST(request: NextRequest) {
  try {
    const body = checkBodySize(request);
    if (!body.ok) {
      logIngestionFailure("toss-notifications", "body_too_large", request);
      return NextResponse.json({ error: "요청이 너무 큽니다" }, { status: 413 });
    }

    const rate = enforceRateLimit(request, "toss-notifications");
    if (!rate.allowed) {
      logIngestionFailure("toss-notifications", "rate_limited", request);
      return NextResponse.json(
        { error: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." },
        { status: 429, headers: { "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)) } }
      );
    }

    const apikey = request.nextUrl.searchParams.get("apikey");
    const authed = await verifyApiKey(apikey, "tossNotificationApiKey");
    if (!authed) {
      logIngestionFailure("toss-notifications", "auth_failed", request);
      return NextResponse.json(
        { error: "API 키가 유효하지 않습니다. 설정에서 키를 확인해 주세요." },
        { status: 401 }
      );
    }

    const { id: userId, tossMyName } = authed;

    // Always read as text first — MacroDroid may send malformed JSON
    // with control characters (newlines, tabs in notification text)
    const rawPayload = await request.text();

    // Content-Length can be omitted or understated — re-check the actual body.
    if (bodyExceedsLimit(rawPayload)) {
      logIngestionFailure("toss-notifications", "body_too_large", request);
      return NextResponse.json({ error: "요청이 너무 큽니다" }, { status: 413 });
    }

    // Capture useful headers for debugging
    const headerEntries: Record<string, string> = {};
    for (const key of ["content-type", "user-agent", "x-forwarded-for", "x-real-ip"]) {
      const value = request.headers.get(key);
      if (value) headerEntries[key] = value;
    }

    const db = getDb();
    const now = new Date();
    const [inserted] = await db
      .insert(notificationLogs)
      .values({
        userId,
        source: "toss",
        rawPayload,
        headers: JSON.stringify(headerEntries),
        receivedAt: now,
      })
      .returning({ id: notificationLogs.id });

    // Try parsing as a transaction (출금/입금/결제/송금수신, KRW or foreign currency)
    let parsed: ParsedNotification | null = null;
    let parseSkipReason: string | null = null;
    let parseTitleLen = 0;
    let parseTextLen = 0;
    let parseError: string | null = null;
    let fxContext: { currency: string; date: string } | null = null;
    try {
      const { title, text } = decodeNotificationPayload(rawPayload);
      parseTitleLen = title.length;
      parseTextLen = text.length;

      // Title-only patterns (e.g. "OOO님이 N원을 보냈어요") are valid even when
      // notification text is empty — gating on `title && text` was silently
      // dropping every transfer-received notification, which is what broke
      // transactions parsing after 4/20 when Toss started shipping a few of
      // those without text bodies.
      if (!title) {
        parseSkipReason = "no_title";
      } else {
        parsed = parseAnyTossNotification(title, text, { myName: tossMyName });
        if (!parsed) {
          parseSkipReason = "no_pattern_match";
        } else {
          // ±2min duplicate guard (same rule as the reparse pipeline).
          // MacroDroid retries re-deliver the same notification as a *new*
          // log row, so the (userId, notificationLogId) unique constraint
          // can't catch them — without this, every retry double-counts the
          // spend. The body must match too: retries repeat it exactly, while
          // real back-to-back purchases differ in the trailing card balance.
          // A foreign row's identity is its original currency + amount (the
          // KRW amount isn't known before conversion).
          const DUP_WINDOW_MS = 2 * 60 * 1000;
          const amountMatch =
            parsed.kind === "krw"
              ? and(
                  eq(transactions.amount, parsed.tx.amount),
                  isNull(transactions.originalCurrency)
                )
              : and(
                  eq(transactions.originalCurrency, parsed.tx.currency),
                  eq(transactions.originalAmount, originalAmountText(parsed.tx.originalAmount))
                );
          const dup = await db
            .select({ id: transactions.id })
            .from(transactions)
            .where(
              and(
                eq(transactions.userId, userId),
                eq(transactions.type, parsed.tx.type),
                amountMatch,
                eq(transactions.merchant, parsed.tx.merchant),
                eq(transactions.rawText, text),
                gte(transactions.transactedAt, new Date(now.getTime() - DUP_WINDOW_MS)),
                lte(transactions.transactedAt, new Date(now.getTime() + DUP_WINDOW_MS))
              )
            )
            .limit(1);

          if (dup.length > 0) {
            parseSkipReason = "duplicate_within_2min";
            parsed = null;
          } else {
            if (parsed.kind === "foreign") {
              fxContext = { currency: parsed.tx.currency, date: toKstCalendarDate(now) };
            }
            // Cache first, then one provider request with a 5 s timeout. On
            // failure the raw log stays stored and the nightly reparse (or the
            // backfill script) converts it later — no placeholder row.
            const resolved = await resolveTransactionColumns(parsed, now, createFxConverter(db));
            if (!resolved.ok) {
              parseSkipReason = resolved.reason;
              parsed = null;
            } else {
              const category = ruleCategory(parsed);
              await db.insert(transactions).values({
                userId,
                notificationLogId: inserted.id,
                ...resolved.columns,
                ...(category ? { category, categorySource: "rule", categorizedAt: now } : {}),
                rawTitle: title,
                rawText: text,
                transactedAt: now,
                createdAt: now,
              });
            }
          }
        }
      }
    } catch (err) {
      // Raw log is already saved; surface the failure reason to logging so
      // the parser regression that caused the 4/20 outage is visible next
      // time instead of dying silently.
      parseError = err instanceof Error ? err.message : String(err);
      parseSkipReason = "exception";
    }

    if (parsed) {
      logger.info("Toss notification parsed", {
        userId,
        type: parsed.tx.type,
        ...(fxContext ? { currency: fxContext.currency } : {}),
      });
    } else {
      logger.warn("Toss notification parse skipped", {
        userId,
        reason: parseSkipReason,
        titleLen: parseTitleLen,
        textLen: parseTextLen,
        error: parseError,
        ...(fxContext ?? {}),
      });
    }

    await recordSourceSuccess(db, userId, "toss", new Date());

    return NextResponse.json({ success: true, transactionParsed: parsed !== null });
  } catch (error) {
    logger.error("Toss notification ingestion error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: "알림을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요." },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  try {
    const rate = enforceRateLimit(request, "toss-notifications-get");
    if (!rate.allowed) {
      logIngestionFailure("toss-notifications", "rate_limited", request);
      return NextResponse.json(
        { error: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." },
        { status: 429, headers: { "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)) } }
      );
    }

    const apikey = request.nextUrl.searchParams.get("apikey");
    const authed = await verifyApiKey(apikey, "tossNotificationApiKey");
    if (!authed) {
      logIngestionFailure("toss-notifications", "auth_failed", request);
      return NextResponse.json(
        { error: "API 키가 유효하지 않습니다. 설정에서 키를 확인해 주세요." },
        { status: 401 }
      );
    }

    const userId = authed.id;

    const limit = Math.min(Number(request.nextUrl.searchParams.get("limit")) || 50, 200);
    const offset = Number(request.nextUrl.searchParams.get("offset")) || 0;

    const db = getDb();
    const logs = await db
      .select({
        id: notificationLogs.id,
        source: notificationLogs.source,
        rawPayload: notificationLogs.rawPayload,
        headers: notificationLogs.headers,
        receivedAt: notificationLogs.receivedAt,
      })
      .from(notificationLogs)
      .where(eq(notificationLogs.userId, userId))
      .orderBy(desc(notificationLogs.receivedAt))
      .limit(limit)
      .offset(offset);

    // Parse JSON fields for readability
    const parsed = logs.map((log) => ({
      ...log,
      rawPayload: tryParseJson(log.rawPayload),
      headers: log.headers ? tryParseJson(log.headers) : null,
    }));

    return NextResponse.json({ logs: parsed, count: parsed.length, limit, offset });
  } catch (error) {
    logger.error("Toss notification fetch error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: "수집된 알림을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요." },
      { status: 500 }
    );
  }
}

function tryParseJson(str: string): unknown {
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
}

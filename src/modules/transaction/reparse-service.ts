/**
 * Shared Toss notification reparse pipeline.
 *
 * Single source of truth for:
 *   - /api/spending/reparse         (session-triggered, user-visible)
 *   - /api/spending/notifications/cleanup (phase 1 reparse before deletion)
 *   - Daily cron reparseTodayNotifications
 *
 * The three callers previously each implemented nearly identical N+1 DB loops
 * (existingForLog + duplicate-window query per log). This service instead
 * indexes the user's transactions once at the start and does all dedupe / diff
 * checks in-memory.
 */

import { and, desc, eq, gte, lte } from "drizzle-orm";
import type { Database } from "@/db";
import { notificationLogs, transactions } from "@/db/schema";
import { toKstCalendarDate } from "@/lib/date-key";
import { toLocalDateString } from "@/lib/utils";
import {
  amountIdentity,
  createFxConverter,
  type FxConverter,
  parsedAmountIdentity,
  resolveTransactionColumns,
  ruleCategory,
} from "@/modules/transaction/fx";
import {
  matchForeignTitle,
  type ParsedNotification,
  parseAnyTossNotification,
} from "@/modules/transaction/parser";
import { decodeNotificationPayload } from "@/modules/transaction/payload";

export type ReparseAction = "create" | "update" | "skip";
export type ReparseSkipCode =
  | "unreadable"
  | "no_title"
  | "no_pattern"
  | "duplicate"
  | "unchanged"
  | "fx_pending";

export interface ReparseItem {
  logId: string;
  title: string;
  text: string;
  receivedAt: string;
  action: ReparseAction;
  reason?: string;
  /** Machine-readable form of `reason` for skips. */
  skipCode?: ReparseSkipCode;
  parsed?: {
    type: string;
    /** KRW; for a foreign row the conversion (absent until converted). */
    amount?: number;
    merchant: string;
    accountName: string;
    isSelfTransfer: boolean;
    /** Foreign rows only. */
    originalCurrency?: string;
    originalAmount?: number;
  };
}

export interface ReparseTotals {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  /** Foreign-currency logs left unconverted (no rate yet); counted in skipped. */
  fxPending: number;
  /** KST days of rows created/updated by a non-dry run (for overview invalidation). */
  changedDays: string[];
}

export interface ReparseProgress extends ReparseTotals {
  processed: number;
}

export interface ReparseOptions {
  dryRun: boolean;
  /** Restrict to logs with receivedAt within [from, to); defaults to all. */
  from?: Date;
  to?: Date;
  /** User's Toss account owner name; used to flag self-transfers. */
  tossMyName: string | null;
  /** Emitted after each log is handled; caller can throttle if it wants. */
  onProgress?: (p: ReparseProgress) => void;
  /** Emitted once per create/update so callers can stream items. */
  onItem?: (item: ReparseItem) => void;
  /** Only consider foreign-currency notifications ("1,428 JPY 결제" …). */
  foreignOnly?: boolean;
  /** Foreign → KRW conversion; defaults to fx_rates cache + Frankfurter. */
  fx?: FxConverter;
}

interface TxKey {
  ymd: string;
  /** `amountIdentity`: KRW amount, or original currency + amount. */
  amount: string;
  merchant: string;
  type: string;
  /**
   * Full notification body. A MacroDroid retry repeats it byte for byte, while
   * two real same-amount purchases differ in the trailing card balance — once
   * the parser strips that balance from `merchant`, this is what keeps
   * back-to-back purchases (vending machines) from being dropped as dups.
   */
  rawText: string;
}

function txWindowKey(k: TxKey): string {
  return `${k.ymd}:${k.type}:${k.amount}:${k.merchant}:${k.rawText}`;
}

function dateToYmd(d: Date): string {
  // Minute granularity is coarse enough to collapse the ±2min dup window;
  // exact ±2min check is still done on the row itself after Map lookup
  // via transactedAt comparison when needed. For now, ymd keys group
  // same-day entries and let us do O(1) candidate lookup.
  // Local (KST) day, NOT the UTC day: two rows minutes apart straddling
  // 09:00 KST would otherwise land in different buckets and dodge the check.
  return toLocalDateString(d);
}

/**
 * Reparse a user's Toss notification logs against the current parser + stored
 * transactions. All heavy DB work runs inside a single pass:
 *
 *   1. One SELECT for all logs in range.
 *   2. One SELECT for all transactions linked to those logs (keyed by logId)
 *      + all transactions in a slightly-wider time window (for the ±2min
 *      duplicate check).
 *   3. Per-log: pure in-memory parse/compare, plus a single upsert on
 *      create/update when !dryRun.
 */
export async function reparseNotifications(
  db: Database,
  userId: string,
  options: ReparseOptions
): Promise<ReparseTotals> {
  const { dryRun, from, to, tossMyName, onProgress, onItem, foreignOnly } = options;
  const fx = options.fx ?? createFxConverter(db);

  // ── Load logs ──
  const logWhere = [eq(notificationLogs.userId, userId)];
  if (from) logWhere.push(gte(notificationLogs.receivedAt, from));
  if (to) logWhere.push(lte(notificationLogs.receivedAt, to));

  const allLogs = await db
    .select({
      id: notificationLogs.id,
      rawPayload: notificationLogs.rawPayload,
      receivedAt: notificationLogs.receivedAt,
    })
    .from(notificationLogs)
    .where(and(...logWhere))
    .orderBy(desc(notificationLogs.receivedAt));
  const logs = foreignOnly ? allLogs.filter(isForeignLog) : allLogs;

  // ── Index existing transactions (P5 fix: batched instead of per-log) ──
  const existingTxByLogId = new Map<
    string,
    {
      id: string;
      type: string;
      amount: number;
      merchant: string;
      accountName: string;
      originalCurrency: string | null;
      originalAmount: string | null;
      transactedAt: Date;
    }
  >();
  const txByWindowKey = new Map<string, { notificationLogId: string; transactedAt: Date }[]>();

  // Load the user's transactions in the widest range we'll inspect. If the log
  // window is bounded, add ±1 day buffer so ±2min dup checks across boundary
  // still see candidates.
  const txWhere = [eq(transactions.userId, userId)];
  if (from) txWhere.push(gte(transactions.transactedAt, new Date(from.getTime() - 86_400_000)));
  if (to) txWhere.push(lte(transactions.transactedAt, new Date(to.getTime() + 86_400_000)));

  const existingTxs = await db
    .select({
      id: transactions.id,
      notificationLogId: transactions.notificationLogId,
      type: transactions.type,
      amount: transactions.amount,
      merchant: transactions.merchant,
      accountName: transactions.accountName,
      originalCurrency: transactions.originalCurrency,
      originalAmount: transactions.originalAmount,
      rawText: transactions.rawText,
      transactedAt: transactions.transactedAt,
    })
    .from(transactions)
    .where(and(...txWhere));

  for (const tx of existingTxs) {
    existingTxByLogId.set(tx.notificationLogId, tx);
    const key = txWindowKey({
      ymd: dateToYmd(tx.transactedAt),
      amount: amountIdentity(tx),
      merchant: tx.merchant,
      type: tx.type,
      rawText: tx.rawText,
    });
    const arr = txByWindowKey.get(key);
    if (arr) arr.push({ notificationLogId: tx.notificationLogId, transactedAt: tx.transactedAt });
    else
      txByWindowKey.set(key, [
        { notificationLogId: tx.notificationLogId, transactedAt: tx.transactedAt },
      ]);
  }

  // ── Pipeline ──
  const totals: ReparseTotals = {
    total: logs.length,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    fxPending: 0,
    changedDays: [],
  };
  const changedDays = new Set<string>();

  const DUP_WINDOW_MS = 2 * 60 * 1000;

  for (let i = 0; i < logs.length; i++) {
    const log = logs[i];
    let title = "";
    let text = "";

    try {
      ({ title, text } = decodeNotificationPayload(log.rawPayload));
    } catch {
      totals.skipped++;
      onItem?.({
        logId: log.id,
        title: "",
        text: "",
        receivedAt: log.receivedAt.toISOString(),
        action: "skip",
        reason: "알림 형식을 읽을 수 없음",
        skipCode: "unreadable",
      });
      onProgress?.({ ...totals, processed: i + 1 });
      continue;
    }

    // Title-only patterns (e.g. "OOO님이 N원을 보냈어요") are valid — the
    // ingestion route accepts them, so gating on text here would mean those
    // transactions could be created live but never recovered by a reparse.
    if (!title) {
      totals.skipped++;
      onItem?.({
        logId: log.id,
        title,
        text,
        receivedAt: log.receivedAt.toISOString(),
        action: "skip",
        reason: "제목 없음",
        skipCode: "no_title",
      });
      onProgress?.({ ...totals, processed: i + 1 });
      continue;
    }

    const parsedNotification = parseAnyTossNotification(title, text, { myName: tossMyName });
    if (!parsedNotification) {
      totals.skipped++;
      onItem?.({
        logId: log.id,
        title,
        text,
        receivedAt: log.receivedAt.toISOString(),
        action: "skip",
        reason: "분석 불가 (인식할 수 없는 알림 형식)",
        skipCode: "no_pattern",
      });
      onProgress?.({ ...totals, processed: i + 1 });
      continue;
    }
    const parsed = itemParsed(parsedNotification);
    const identity = parsedAmountIdentity(parsedNotification);

    // Duplicate check: same-amount same-merchant same-type same-body, received within
    // ±2min, and linked to a *different* log. Day buckets are a lookup
    // optimization only, so a window straddling local midnight must consult
    // both adjacent day buckets or 23:59/00:01 pairs dodge the check.
    const bucketDays = new Set<string>([
      dateToYmd(new Date(log.receivedAt.getTime() - DUP_WINDOW_MS)),
      dateToYmd(log.receivedAt),
      dateToYmd(new Date(log.receivedAt.getTime() + DUP_WINDOW_MS)),
    ]);
    const candidates = Array.from(bucketDays).flatMap(
      (ymd) =>
        txByWindowKey.get(
          txWindowKey({
            ymd,
            amount: identity,
            merchant: parsed.merchant,
            type: parsed.type,
            rawText: text,
          })
        ) ?? []
    );
    const dup = candidates.find(
      (c) =>
        c.notificationLogId !== log.id &&
        Math.abs(c.transactedAt.getTime() - log.receivedAt.getTime()) <= DUP_WINDOW_MS
    );
    if (dup) {
      totals.skipped++;
      onItem?.({
        logId: log.id,
        title,
        text,
        receivedAt: log.receivedAt.toISOString(),
        action: "skip",
        reason: "중복 거래 (±2분 내 동일 금액/가맹점)",
        skipCode: "duplicate",
        parsed,
      });
      onProgress?.({ ...totals, processed: i + 1 });
      continue;
    }

    const existing = existingTxByLogId.get(log.id) ?? null;

    let action: ReparseAction;
    if (!existing) {
      action = "create";
    } else if (
      existing.type === parsed.type &&
      amountIdentity(existing) === identity &&
      existing.merchant === parsed.merchant &&
      existing.accountName === parsed.accountName
    ) {
      action = "skip";
    } else {
      action = "update";
    }

    if (action === "skip") {
      totals.skipped++;
      onItem?.({
        logId: log.id,
        title,
        text,
        receivedAt: log.receivedAt.toISOString(),
        action: "skip",
        reason: "변경 없음",
        skipCode: "unchanged",
        parsed,
      });
      onProgress?.({ ...totals, processed: i + 1 });
      continue;
    }

    // Foreign rows are converted only when written: an unchanged existing row
    // keeps the rate it was stored with.
    const resolved = await resolveTransactionColumns(parsedNotification, log.receivedAt, fx);
    if (!resolved.ok) {
      totals.skipped++;
      totals.fxPending++;
      onItem?.({
        logId: log.id,
        title,
        text,
        receivedAt: log.receivedAt.toISOString(),
        action: "skip",
        reason: "환율을 가져오지 못함 (다음 재분석 때 다시 시도)",
        skipCode: "fx_pending",
        parsed,
      });
      onProgress?.({ ...totals, processed: i + 1 });
      continue;
    }
    const columns = resolved.columns;
    parsed.amount = columns.amount;

    if (action === "create") totals.created++;
    else totals.updated++;

    // Register the (about-to-be-)written transaction in the dup index so a
    // second log for the same real event later in THIS run is caught too —
    // without this, retried notifications ingested as separate logs would
    // each pass the check and both create a transaction.
    const selfKey = txWindowKey({
      ymd: dateToYmd(log.receivedAt),
      amount: identity,
      merchant: parsed.merchant,
      type: parsed.type,
      rawText: text,
    });
    const selfArr = txByWindowKey.get(selfKey);
    const selfEntry = { notificationLogId: log.id, transactedAt: log.receivedAt };
    if (selfArr) selfArr.push(selfEntry);
    else txByWindowKey.set(selfKey, [selfEntry]);

    onItem?.({
      logId: log.id,
      title,
      text,
      receivedAt: log.receivedAt.toISOString(),
      action,
      parsed,
    });

    if (!dryRun) {
      const createdAt = new Date();
      const category = ruleCategory(parsedNotification);
      try {
        await db
          .insert(transactions)
          .values({
            userId,
            notificationLogId: log.id,
            ...columns,
            ...(category ? { category, categorySource: "rule", categorizedAt: createdAt } : {}),
            rawTitle: title,
            rawText: text,
            transactedAt: log.receivedAt,
            createdAt,
          })
          .onConflictDoUpdate({
            target: [transactions.userId, transactions.notificationLogId],
            set: {
              ...columns,
              rawTitle: title,
              rawText: text,
            },
          });
        changedDays.add(toKstCalendarDate(log.receivedAt));
      } catch {
        totals.failed++;
      }
    }

    onProgress?.({ ...totals, processed: i + 1 });
  }

  totals.changedDays = [...changedDays].sort();
  return totals;
}

function isForeignLog(log: { rawPayload: string }): boolean {
  try {
    return matchForeignTitle(decodeNotificationPayload(log.rawPayload).title) !== null;
  } catch {
    return false;
  }
}

function itemParsed(parsed: ParsedNotification): NonNullable<ReparseItem["parsed"]> {
  const tx = parsed.tx;
  const common = {
    type: tx.type,
    merchant: tx.merchant,
    accountName: tx.accountName,
    isSelfTransfer: tx.isSelfTransfer,
  };
  return parsed.kind === "krw"
    ? { ...common, amount: parsed.tx.amount }
    : { ...common, originalCurrency: parsed.tx.currency, originalAmount: parsed.tx.originalAmount };
}

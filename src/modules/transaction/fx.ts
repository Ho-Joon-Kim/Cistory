/**
 * Foreign-currency → KRW conversion for parsed Toss notifications.
 *
 * A foreign payment is converted at the exchange rate of its KST payment day
 * and stored with the original currency, original amount, the rate and the
 * rate's actual day. Rates come from `fx_rates` first and from the provider
 * (Frankfurter, see `lib/adapters/fx`) on a miss.
 *
 * Failure path: when no rate can be had (provider down, timeout, unsupported
 * currency), the caller does NOT create the transaction. `amount` is a NOT
 * NULL KRW integer every aggregate sums, so a placeholder (0, or the foreign
 * number) would silently corrupt totals. The raw notification is already in
 * `notification_logs`, so the 23:00 reparse (which re-tries foreign
 * notifications of the last FX_RETRY_DAYS days) or
 * `scripts/backfill-foreign-currency-transactions.ts` converts it later.
 */

import { and, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { fxRates } from "@/db/schema";
import {
  createFrankfurterAdapter,
  type FxRateAdapter,
  type FxRateResult,
} from "@/lib/adapters/fx/frankfurter";
import { shiftDateKey, toKstCalendarDate } from "@/lib/date-key";
import type { ParsedForeignTransaction, ParsedNotification } from "./parser";

/** A quote older than this is final even when it fell back to an earlier day. */
const FALLBACK_SETTLED_DAYS = 7;

export type FxConversion =
  | {
      ok: true;
      /** Rounded KRW amount. */
      amount: number;
      rate: number;
      rateDate: string;
      source: string;
    }
  | { ok: false; reason: "unsupported" | "unavailable" };

export interface FxConverter {
  convert(currency: string, originalAmount: number, transactedAt: Date): Promise<FxConversion>;
}

/**
 * Whether a quote may be cached for good. A rate for a day that isn't over
 * yet can still move, and a fallback to an earlier day (no quote published
 * yet) can be replaced by the day's own quote — so only cache once the asked
 * day has passed and either the provider quoted that very day or a week has
 * gone by (a weekend/holiday fallback is then permanent).
 */
export function isFinalQuote(date: string, rateDate: string, today: string): boolean {
  if (date >= today) return false;
  return rateDate === date || shiftDateKey(date, FALLBACK_SETTLED_DAYS) <= today;
}

export function convertWithRate(originalAmount: number, rate: number): number {
  return Math.round(originalAmount * rate);
}

export function createFxConverter(
  db: Pick<Database, "select" | "insert">,
  options: { adapter?: FxRateAdapter; now?: () => Date } = {}
): FxConverter {
  const adapter = options.adapter ?? createFrankfurterAdapter();
  const now = options.now ?? (() => new Date());
  // Per-converter memo so one reparse run asks for each (currency, day) once,
  // failures included (no hammering a provider that is down).
  const memo = new Map<string, Promise<FxRateResult>>();

  async function lookup(currency: string, date: string): Promise<FxRateResult> {
    const [cached] = await db
      .select({ rate: fxRates.rate, rateDate: fxRates.rateDate, source: fxRates.source })
      .from(fxRates)
      .where(and(eq(fxRates.currency, currency), eq(fxRates.date, date)))
      .limit(1);
    if (cached) {
      return {
        ok: true,
        rate: Number(cached.rate),
        rateDate: cached.rateDate,
        source: cached.source,
      };
    }

    const fetched = await adapter.getRate(currency, date);
    if (!fetched.ok) return fetched;

    const fetchedAt = now();
    if (isFinalQuote(date, fetched.rateDate, toKstCalendarDate(fetchedAt))) {
      await db
        .insert(fxRates)
        .values({
          currency,
          date,
          rateDate: fetched.rateDate,
          rate: String(fetched.rate),
          source: fetched.source,
          fetchedAt,
        })
        .onConflictDoNothing({ target: [fxRates.currency, fxRates.date] });
    }
    return fetched;
  }

  return {
    async convert(currency, originalAmount, transactedAt) {
      const date = toKstCalendarDate(transactedAt);
      const key = `${currency}:${date}`;
      let pending = memo.get(key);
      if (!pending) {
        pending = lookup(currency, date);
        memo.set(key, pending);
      }
      const result = await pending;
      if (!result.ok) return result;
      return {
        ok: true,
        amount: convertWithRate(originalAmount, result.rate),
        rate: result.rate,
        rateDate: result.rateDate,
        source: result.source,
      };
    },
  };
}

// ── Parsed notification → transaction columns ───────────────────────────────

/** Category an overseas ATM withdrawal gets without an AI call. */
export const ATM_CATEGORY = "travel";

export interface TransactionColumns {
  type: "withdrawal" | "deposit" | "cancel";
  amount: number;
  merchant: string;
  accountName: string;
  isSelfTransfer: boolean;
  originalCurrency: string | null;
  originalAmount: string | null;
  fxRate: string | null;
  fxRateDate: string | null;
  fxRateSource: string | null;
}

/** Rule-assigned category for a new row (overseas ATM cash), or null for AI. */
export function ruleCategory(parsed: ParsedNotification): string | null {
  return parsed.kind === "foreign" && parsed.tx.isAtmWithdrawal ? ATM_CATEGORY : null;
}

/** Numeric column text for an original amount: `2562.5`, `1428`. */
export function originalAmountText(value: number): string {
  return String(value);
}

/** Dedupe identity of an amount: KRW integer, or `<CCY>:<original amount>`. */
export function amountIdentity(row: {
  amount: number;
  originalCurrency?: string | null;
  originalAmount?: string | number | null;
}): string {
  if (row.originalCurrency && row.originalAmount != null) {
    return `${row.originalCurrency}:${Number(row.originalAmount)}`;
  }
  return `KRW:${row.amount}`;
}

export function parsedAmountIdentity(parsed: ParsedNotification): string {
  return parsed.kind === "krw"
    ? `KRW:${parsed.tx.amount}`
    : `${parsed.tx.currency}:${parsed.tx.originalAmount}`;
}

/**
 * Resolves a parsed notification into the transaction's columns, converting a
 * foreign amount at the payment day's rate. `{ ok: false }` means "leave it
 * for a later reparse" (see the module comment).
 */
export async function resolveTransactionColumns(
  parsed: ParsedNotification,
  transactedAt: Date,
  converter: FxConverter
): Promise<{ ok: true; columns: TransactionColumns } | { ok: false; reason: string }> {
  if (parsed.kind === "krw") {
    const tx = parsed.tx;
    return {
      ok: true,
      columns: {
        type: tx.type,
        amount: tx.amount,
        merchant: tx.merchant,
        accountName: tx.accountName,
        isSelfTransfer: tx.isSelfTransfer,
        originalCurrency: null,
        originalAmount: null,
        fxRate: null,
        fxRateDate: null,
        fxRateSource: null,
      },
    };
  }
  const tx: ParsedForeignTransaction = parsed.tx;
  const conversion = await converter.convert(tx.currency, tx.originalAmount, transactedAt);
  if (!conversion.ok) return { ok: false, reason: `fx_${conversion.reason}` };
  return {
    ok: true,
    columns: {
      type: tx.type,
      amount: conversion.amount,
      merchant: tx.merchant,
      accountName: tx.accountName,
      isSelfTransfer: tx.isSelfTransfer,
      originalCurrency: tx.currency,
      originalAmount: originalAmountText(tx.originalAmount),
      fxRate: String(conversion.rate),
      fxRateDate: conversion.rateDate,
      fxRateSource: conversion.source,
    },
  };
}

/**
 * Historical daily exchange rates (currency → KRW) from Frankfurter v2
 * (https://frankfurter.dev): free, no API key, KRW quotes, historical dates,
 * and — unlike v1's ECB-only set of ~30 currencies — a blend of central-bank
 * sources covering practically every ISO 4217 currency (TWD, VND, …).
 *
 *   GET https://api.frankfurter.dev/v2/rates?date=2026-11-14&base=JPY&quotes=KRW
 *   → [{"date":"2026-11-14","base":"JPY","quote":"KRW","rate":8.3506}]
 *
 * Verified 2026-12-06 against the live API:
 *  - a date without a quote resolves to the nearest earlier one, and the
 *    response's `date` says which (a future date returns the latest quote);
 *  - an unknown code is 422 `invalid currency`;
 *  - a date before the currency's history is `[]`.
 *
 * Only a currency code and a date ever go over the wire, and logs carry only
 * those two values.
 */

import { logger } from "@/lib/logger";

export const FRANKFURTER_BASE_URL = "https://api.frankfurter.dev/v2";
export const FX_SOURCE_FRANKFURTER = "frankfurter";
const DEFAULT_TIMEOUT_MS = 5_000;

export type FxRateResult =
  | {
      ok: true;
      /** KRW per 1 unit of the currency. */
      rate: number;
      /** The day the provider quoted (YYYY-MM-DD); ≤ the requested day. */
      rateDate: string;
      source: string;
    }
  | {
      ok: false;
      /** `unsupported`: the provider has no KRW rate for this currency/date —
       * retrying won't help soon. `unavailable`: network, timeout, 5xx or a
       * malformed body — retry later. */
      reason: "unsupported" | "unavailable";
    };

export interface FxRateAdapter {
  getRate(currency: string, date: string): Promise<FxRateResult>;
}

export interface FrankfurterOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

export function createFrankfurterAdapter(options: FrankfurterOptions = {}): FxRateAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = options.baseUrl ?? FRANKFURTER_BASE_URL;

  return {
    async getRate(currency, date) {
      if (!CURRENCY.test(currency) || !DATE_KEY.test(date)) {
        return { ok: false, reason: "unsupported" };
      }
      const url = new URL(`${baseUrl}/rates`);
      url.searchParams.set("date", date);
      url.searchParams.set("base", currency);
      url.searchParams.set("quotes", "KRW");

      let response: Response;
      try {
        response = await fetchImpl(url, {
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Accept: "application/json" },
        });
      } catch (error) {
        logger.warn("[FX] rate request failed", {
          currency,
          date,
          error: error instanceof Error ? error.name : "unknown",
        });
        return { ok: false, reason: "unavailable" };
      }

      if (response.status === 404 || response.status === 422) {
        logger.warn("[FX] currency not supported", { currency, date, status: response.status });
        return { ok: false, reason: "unsupported" };
      }
      if (!response.ok) {
        logger.warn("[FX] rate request rejected", { currency, date, status: response.status });
        return { ok: false, reason: "unavailable" };
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return { ok: false, reason: "unavailable" };
      }
      return parseRatesBody(body, currency, date);
    },
  };
}

/** Picks the currency→KRW row out of a v2 `/rates` body. Exported for tests. */
export function parseRatesBody(body: unknown, currency: string, date: string): FxRateResult {
  if (!Array.isArray(body)) return { ok: false, reason: "unavailable" };
  if (body.length === 0) {
    logger.warn("[FX] no rate for date", { currency, date });
    return { ok: false, reason: "unsupported" };
  }
  for (const row of body) {
    const quote = readQuote(row, currency, date);
    if (quote) return { ok: true, ...quote, source: FX_SOURCE_FRANKFURTER };
  }
  return { ok: false, reason: "unavailable" };
}

function readQuote(
  row: unknown,
  currency: string,
  date: string
): { rate: number; rateDate: string } | null {
  if (!row || typeof row !== "object") return null;
  const { base, quote, rate, date: rateDate } = row as Record<string, unknown>;
  if (base !== currency || quote !== "KRW") return null;
  const numericRate = typeof rate === "number" ? rate : Number(rate);
  if (!Number.isFinite(numericRate) || numericRate <= 0) return null;
  // A quote dated after the asked day would not be "that day's rate".
  if (typeof rateDate !== "string" || !DATE_KEY.test(rateDate) || rateDate > date) return null;
  return { rate: numericRate, rateDate };
}

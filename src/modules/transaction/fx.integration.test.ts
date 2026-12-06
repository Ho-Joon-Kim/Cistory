import { and, asc, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { fxRates, notificationLogs, transactions } from "@/db/schema";
import { insertTestUser } from "@/db/testing/fixtures";
import { useTransactionalDb } from "@/db/testing/transactional-db";
import type { FxRateAdapter, FxRateResult } from "@/lib/adapters/fx/frankfurter";
import { createFxConverter } from "./fx";
import { reparseNotifications } from "./reparse-service";

// fx_rates is shared across users, so this file uses its own made-up codes
// (other files' open transactions never touch these unique-index keys).
const NOW = new Date("2026-12-06T03:00:00Z"); // 12:00 KST

function adapter(result: FxRateResult | ((currency: string, date: string) => FxRateResult)) {
  return {
    getRate: vi.fn(async (currency: string, date: string) =>
      typeof result === "function" ? result(currency, date) : result
    ),
  } satisfies FxRateAdapter;
}

describe("FX converter cache against PostgreSQL", () => {
  const ctx = useTransactionalDb();

  it("caches a settled past quote once and serves it without the provider", async () => {
    const db = ctx.db();
    const provider = adapter({
      ok: true,
      rate: 9.27,
      rateDate: "2026-11-13",
      source: "frankfurter",
    });
    const first = createFxConverter(db, { adapter: provider, now: () => NOW });

    // 2026-11-13 12:00 KST
    const paidAt = new Date("2026-11-13T03:00:00Z");
    await expect(first.convert("QQA", 1428, paidAt)).resolves.toEqual({
      ok: true,
      amount: 13238,
      rate: 9.27,
      rateDate: "2026-11-13",
      source: "frankfurter",
    });
    expect(provider.getRate).toHaveBeenCalledWith("QQA", "2026-11-13");

    const [row] = await db.select().from(fxRates).where(eq(fxRates.currency, "QQA"));
    expect(row).toMatchObject({
      date: "2026-11-13",
      rateDate: "2026-11-13",
      source: "frankfurter",
    });
    expect(Number(row.rate)).toBe(9.27);

    const offline = adapter({ ok: false, reason: "unavailable" });
    const second = createFxConverter(db, { adapter: offline, now: () => NOW });
    await expect(second.convert("QQA", 100, paidAt)).resolves.toMatchObject({
      ok: true,
      amount: 927,
      rateDate: "2026-11-13",
    });
    expect(offline.getRate).not.toHaveBeenCalled();
  });

  it("uses the KST payment day (00:30 KST is still the next calendar day)", async () => {
    const db = ctx.db();
    const provider = adapter({ ok: true, rate: 2, rateDate: "2026-11-14", source: "frankfurter" });
    const converter = createFxConverter(db, { adapter: provider, now: () => NOW });
    await converter.convert("QQB", 10, new Date("2026-11-13T15:30:00Z"));
    expect(provider.getRate).toHaveBeenCalledWith("QQB", "2026-11-14");
  });

  it("does not cache today's quote or a recent fallback to an earlier day", async () => {
    const db = ctx.db();
    const today = createFxConverter(db, {
      adapter: adapter({ ok: true, rate: 8.2, rateDate: "2026-12-06", source: "frankfurter" }),
      now: () => NOW,
    });
    await today.convert("QQC", 1, NOW);
    const fallback = createFxConverter(db, {
      adapter: adapter({ ok: true, rate: 8.2, rateDate: "2026-12-04", source: "frankfurter" }),
      now: () => NOW,
    });
    await fallback.convert("QQC", 1, new Date("2026-12-05T03:00:00Z"));

    const rows = await db.select().from(fxRates).where(eq(fxRates.currency, "QQC"));
    expect(rows).toEqual([]);
  });
});

const raw = (title: string, text: string) => JSON.stringify({ title, text });

describe("reparseNotifications with foreign currency against PostgreSQL", () => {
  const ctx = useTransactionalDb();

  it("converts foreign logs, skips pending/failed/retries and leaves rate-less ones for later", async () => {
    const db = ctx.db();
    const userId = await insertTestUser(db);
    const card = "토스뱅크 체크카드";
    await db.insert(notificationLogs).values([
      {
        userId,
        rawPayload: raw("1,428 QQD 결제", `${card} | YOKOHAMAAKARENGA 잔액 42,436 QQD`),
        receivedAt: new Date("2026-11-13T03:00:00Z"),
      },
      // MacroDroid retry of the same notification 30 s later.
      {
        userId,
        rawPayload: raw("1,428 QQD 결제", `${card} | YOKOHAMAAKARENGA 잔액 42,436 QQD`),
        receivedAt: new Date("2026-11-13T03:00:30Z"),
      },
      {
        userId,
        rawPayload: raw("10,000 QQD 출금", `${card} 해외 ATM | 계좌 잔액 48,264 QQD`),
        receivedAt: new Date("2026-11-13T05:00:00Z"),
      },
      {
        userId,
        rawPayload: raw(
          "13,700 QQD 결제 예약",
          "토스뱅크 체크카드로 BAR LIVET에서 쓴 돈은 나중에 출금될 거예요."
        ),
        receivedAt: new Date("2026-11-13T12:00:00Z"),
      },
      {
        userId,
        rawPayload: raw(
          "18,940 QQD 결제 실패",
          `${card} | NARITAKUUKOU 외화통장의 잔액이 부족해요.`
        ),
        receivedAt: new Date("2026-11-13T13:00:00Z"),
      },
      // A currency the provider has no rate for (yet).
      {
        userId,
        rawPayload: raw("2,000.00 QQE 입금", "김철수 → 내 외화통장"),
        receivedAt: new Date("2026-11-14T03:00:00Z"),
      },
      // A KRW notification: untouched by a foreignOnly run.
      {
        userId,
        rawPayload: raw("6,900원 출금", "내 토스뱅크 통장 → 쿠팡"),
        receivedAt: new Date("2026-11-14T04:00:00Z"),
      },
    ]);

    const provider = adapter((currency) =>
      currency === "QQD"
        ? { ok: true, rate: 9.27, rateDate: "2026-11-13", source: "frankfurter" }
        : { ok: false, reason: "unsupported" }
    );
    const totals = await reparseNotifications(db, userId, {
      dryRun: false,
      tossMyName: null,
      foreignOnly: true,
      fx: createFxConverter(db, { adapter: provider, now: () => NOW }),
    });

    expect(totals).toMatchObject({
      total: 6,
      created: 2,
      skipped: 4,
      fxPending: 1,
      failed: 0,
      changedDays: ["2026-11-13"],
    });
    const rows = await db
      .select()
      .from(transactions)
      .where(eq(transactions.userId, userId))
      .orderBy(asc(transactions.transactedAt));
    expect(
      rows.map((r) => ({
        type: r.type,
        amount: r.amount,
        merchant: r.merchant,
        currency: r.originalCurrency,
        original: Number(r.originalAmount),
        rate: Number(r.fxRate),
        rateDate: r.fxRateDate,
        category: r.category,
        categorySource: r.categorySource,
      }))
    ).toEqual([
      {
        type: "withdrawal",
        amount: 13238,
        merchant: "YOKOHAMAAKARENGA",
        currency: "QQD",
        original: 1428,
        rate: 9.27,
        rateDate: "2026-11-13",
        category: null,
        categorySource: null,
      },
      {
        type: "withdrawal",
        amount: 92700,
        merchant: "해외 ATM",
        currency: "QQD",
        original: 10000,
        rate: 9.27,
        rateDate: "2026-11-13",
        category: "travel",
        categorySource: "rule",
      },
    ]);

    // The provider learns the missing currency: the next run converts only that one.
    const later = adapter({ ok: true, rate: 170.5, rateDate: "2026-11-14", source: "frankfurter" });
    const retry = await reparseNotifications(db, userId, {
      dryRun: false,
      tossMyName: null,
      foreignOnly: true,
      fx: createFxConverter(db, { adapter: later, now: () => NOW }),
    });
    expect(retry).toMatchObject({ created: 1, fxPending: 0, changedDays: ["2026-11-14"] });
    // Unchanged rows were not re-converted.
    expect(later.getRate).toHaveBeenCalledTimes(1);
    const [deposit] = await db
      .select()
      .from(transactions)
      .where(and(eq(transactions.userId, userId), eq(transactions.originalCurrency, "QQE")));
    expect(deposit).toMatchObject({
      type: "deposit",
      amount: 341000,
      merchant: "김철수",
      accountName: "내 외화통장",
    });
    expect(Number(deposit.originalAmount)).toBe(2000);
  });
});

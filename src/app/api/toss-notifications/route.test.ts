import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Records every db.insert(...).values(...) so we can assert what was persisted.
// vi.hoisted is required: vi.mock factories are hoisted above imports, so the
// closure can't reference a plain `const` (TDZ).
const { insertCalls, selectState, fxState } = vi.hoisted(() => ({
  insertCalls: [] as Array<{ table: unknown; values: unknown }>,
  // Rows returned by db.select() chains (the ±2min duplicate lookup and the
  // fx_rates cache lookup).
  selectState: { rows: [] as unknown[] },
  fxState: {
    calls: [] as Array<{ currency: string; date: string }>,
    result: { ok: true, rate: 9.27, rateDate: "2026-11-13", source: "frankfurter" } as unknown,
  },
}));

vi.mock("@/lib/adapters/fx/frankfurter", () => ({
  createFrankfurterAdapter: () => ({
    getRate: async (currency: string, date: string) => {
      fxState.calls.push({ currency, date });
      return fxState.result;
    },
  }),
}));

vi.mock("@/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db")>();
  return {
    ...actual, // preserve re-exported schema tables/types
    getDb: () => ({
      insert: (table: unknown) => ({
        values: (vals: unknown) => {
          insertCalls.push({ table, values: vals });
          const rows = [{ id: 1 }];
          return Object.assign(Promise.resolve(rows), {
            returning: () => Promise.resolve(rows),
            onConflictDoNothing: () => Promise.resolve([]),
          });
        },
      }),
      select: () => ({
        from: () => ({
          where: () => ({ limit: () => Promise.resolve(selectState.rows) }),
        }),
      }),
    }),
  };
});

vi.mock("@/lib/api-auth", () => ({
  checkBodySize: () => ({ ok: true }),
  bodyExceedsLimit: () => false,
  enforceRateLimit: () => ({ allowed: true, retryAfterMs: 0 }),
  verifyApiKey: vi.fn().mockResolvedValue({ id: "u1", tossMyName: "홍길동" }),
  logIngestionFailure: () => {},
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/modules/data-status/telemetry", () => ({
  recordSourceSuccess: vi.fn().mockResolvedValue(undefined),
}));

import { transactions } from "@/db/schema";
import { verifyApiKey } from "@/lib/api-auth";
import { recordSourceSuccess } from "@/modules/data-status/telemetry";
import { POST } from "./route";

function postRequest(body: string): NextRequest {
  return new NextRequest("http://localhost/api/toss-notifications?apikey=test-key", {
    method: "POST",
    body,
  });
}

describe("POST /api/toss-notifications", () => {
  beforeEach(() => {
    vi.mocked(recordSourceSuccess).mockClear();
    vi.mocked(verifyApiKey).mockResolvedValue({ id: "u1", tossMyName: "홍길동" });
    insertCalls.length = 0;
    selectState.rows = [];
    fxState.calls.length = 0;
    fxState.result = { ok: true, rate: 9.27, rateDate: "2026-11-13", source: "frankfurter" };
  });

  it("persists a parsed transaction from a recognized notification", async () => {
    const res = await POST(
      postRequest(JSON.stringify({ title: "6,900원 출금", text: "내 토스뱅크 통장 → 쿠팡" }))
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ success: true, transactionParsed: true });

    expect(recordSourceSuccess).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      "toss",
      expect.any(Date)
    );
    const txInsert = insertCalls.find((c) => c.table === transactions);
    expect(txInsert).toBeTruthy();
    expect(txInsert?.values).toMatchObject({
      userId: "u1",
      type: "withdrawal",
      amount: 6900,
      merchant: "쿠팡",
      accountName: "내 토스뱅크 통장",
    });
  });

  it("skips the transaction insert when an identical one exists within ±2min (MacroDroid retry)", async () => {
    selectState.rows = [{ id: "existing-tx" }];

    const res = await POST(
      postRequest(JSON.stringify({ title: "6,900원 출금", text: "내 토스뱅크 통장 → 쿠팡" }))
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ success: true, transactionParsed: false });
    expect(insertCalls.some((c) => c.table === transactions)).toBe(false);
  });

  it("logs but skips parsing for an unrecognized notification (no 500, no tx insert)", async () => {
    const res = await POST(postRequest(JSON.stringify({ title: "광고 알림", text: "이벤트" })));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ transactionParsed: false });
    expect(insertCalls.some((c) => c.table === transactions)).toBe(false);
  });

  it("does not record rejected authentication as a source attempt", async () => {
    vi.mocked(verifyApiKey).mockResolvedValueOnce(null);
    const res = await POST(postRequest("{}"));
    expect(res.status).toBe(401);
    expect(recordSourceSuccess).not.toHaveBeenCalled();
    expect(insertCalls).toHaveLength(0);
  });

  it("handles a malformed (non-JSON) payload without a 500", async () => {
    // The 4/20 outage path: control chars / invalid JSON. Raw log still saves;
    // parse fails gracefully and the request returns 200.
    const res = await POST(postRequest("{not valid json"));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ transactionParsed: false });
    expect(insertCalls.some((c) => c.table === transactions)).toBe(false);
  });

  it("converts a foreign-currency card payment to KRW and keeps the original amount", async () => {
    const res = await POST(
      postRequest(
        JSON.stringify({
          title: "1,428 JPY 결제",
          text: "토스뱅크 체크카드 | YOKOHAMAAKARENGA 잔액 42,436 JPY",
        })
      )
    );

    await expect(res.json()).resolves.toMatchObject({ transactionParsed: true });
    expect(fxState.calls).toEqual([{ currency: "JPY", date: expect.any(String) }]);
    const txInsert = insertCalls.find((c) => c.table === transactions);
    expect(txInsert?.values).toMatchObject({
      type: "withdrawal",
      amount: 13238, // round(1428 × 9.27)
      merchant: "YOKOHAMAAKARENGA",
      accountName: "토스뱅크 체크카드",
      originalCurrency: "JPY",
      originalAmount: "1428",
      fxRate: "9.27",
      fxRateDate: "2026-11-13",
      fxRateSource: "frankfurter",
    });
    expect(txInsert?.values).not.toHaveProperty("category");
  });

  it("files an overseas ATM withdrawal as travel spending by rule", async () => {
    await POST(
      postRequest(
        JSON.stringify({
          title: "10,000 JPY 출금",
          text: "토스뱅크 체크카드 해외 ATM | 계좌 잔액 48,264 JPY",
        })
      )
    );
    const txInsert = insertCalls.find((c) => c.table === transactions);
    expect(txInsert?.values).toMatchObject({
      type: "withdrawal",
      amount: 92700,
      merchant: "해외 ATM",
      category: "travel",
      categorySource: "rule",
    });
  });

  it("leaves the notification for a later reparse when no rate is available", async () => {
    fxState.result = { ok: false, reason: "unavailable" };
    const res = await POST(
      postRequest(
        JSON.stringify({ title: "13,700 JPY 결제", text: "토스뱅크 체크카드 | BAR LIVET" })
      )
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ transactionParsed: false });
    expect(insertCalls.some((c) => c.table === transactions)).toBe(false);
    // The raw log itself is still stored.
    expect(insertCalls).toHaveLength(1);
  });

  it("does not convert a duplicate foreign notification", async () => {
    selectState.rows = [{ id: "existing-tx" }];
    await POST(
      postRequest(
        JSON.stringify({ title: "13,700 JPY 결제", text: "토스뱅크 체크카드 | BAR LIVET" })
      )
    );
    expect(fxState.calls).toHaveLength(0);
    expect(insertCalls.some((c) => c.table === transactions)).toBe(false);
  });

  it("ignores a pending (결제 예약) foreign payment", async () => {
    await POST(
      postRequest(
        JSON.stringify({
          title: "13,700 JPY 결제 예약",
          text: "토스뱅크 체크카드로 BAR LIVET에서 쓴 돈은 나중에 출금될 거예요.",
        })
      )
    );
    expect(fxState.calls).toHaveLength(0);
    expect(insertCalls.some((c) => c.table === transactions)).toBe(false);
  });
});

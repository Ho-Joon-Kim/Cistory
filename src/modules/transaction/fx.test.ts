import { describe, expect, it, vi } from "vitest";
import {
  amountIdentity,
  convertWithRate,
  type FxConverter,
  isFinalQuote,
  parsedAmountIdentity,
  resolveTransactionColumns,
  ruleCategory,
} from "./fx";
import { parseAnyTossNotification } from "./parser";

const card = "토스뱅크 체크카드";
const at = new Date("2026-11-13T03:00:00Z");

describe("isFinalQuote", () => {
  it("never caches a day that isn't over", () => {
    expect(isFinalQuote("2026-12-06", "2026-12-06", "2026-12-06")).toBe(false);
    expect(isFinalQuote("2026-12-07", "2026-12-06", "2026-12-06")).toBe(false);
  });

  it("caches a past day's own quote at once and a fallback only after a week", () => {
    expect(isFinalQuote("2026-12-05", "2026-12-05", "2026-12-06")).toBe(true);
    expect(isFinalQuote("2026-12-05", "2026-12-04", "2026-12-06")).toBe(false);
    expect(isFinalQuote("2026-11-28", "2026-11-27", "2026-12-05")).toBe(true);
  });
});

describe("convertWithRate", () => {
  it("rounds to whole won", () => {
    expect(convertWithRate(1428, 9.27)).toBe(13238);
    expect(convertWithRate(2562.5, 168.48)).toBe(431730);
  });
});

describe("resolveTransactionColumns", () => {
  const converter = (result: Awaited<ReturnType<FxConverter["convert"]>>) => ({
    convert: vi.fn(async () => result),
  });

  it("passes KRW rows through without asking for a rate", async () => {
    const parsed = parseAnyTossNotification("6,900원 출금", "내 토스뱅크 통장 → 쿠팡");
    const fx = converter({ ok: false, reason: "unavailable" });
    const resolved = await resolveTransactionColumns(parsed!, at, fx);
    expect(resolved).toEqual({
      ok: true,
      columns: {
        type: "withdrawal",
        amount: 6900,
        merchant: "쿠팡",
        accountName: "내 토스뱅크 통장",
        isSelfTransfer: false,
        originalCurrency: null,
        originalAmount: null,
        fxRate: null,
        fxRateDate: null,
        fxRateSource: null,
      },
    });
    expect(fx.convert).not.toHaveBeenCalled();
  });

  it("converts a foreign row and keeps the original amount and the rate used", async () => {
    const parsed = parseAnyTossNotification("2,562.50 HKD 결제", `${card} | EFTPAY*HAKDEI`);
    const fx = converter({
      ok: true,
      amount: 431730,
      rate: 168.48,
      rateDate: "2026-11-13",
      source: "frankfurter",
    });
    const resolved = await resolveTransactionColumns(parsed!, at, fx);
    expect(fx.convert).toHaveBeenCalledWith("HKD", 2562.5, at);
    expect(resolved).toMatchObject({
      ok: true,
      columns: {
        amount: 431730,
        originalCurrency: "HKD",
        originalAmount: "2562.5",
        fxRate: "168.48",
        fxRateDate: "2026-11-13",
        fxRateSource: "frankfurter",
      },
    });
  });

  it("reports a missing rate instead of inventing an amount", async () => {
    const parsed = parseAnyTossNotification("1,428 JPY 결제", `${card} | SHOP`);
    await expect(
      resolveTransactionColumns(parsed!, at, converter({ ok: false, reason: "unsupported" }))
    ).resolves.toEqual({ ok: false, reason: "fx_unsupported" });
  });
});

describe("dedupe identity", () => {
  it("keys KRW rows by won and foreign rows by currency + original amount", () => {
    expect(amountIdentity({ amount: 6900 })).toBe("KRW:6900");
    expect(amountIdentity({ amount: 13238, originalCurrency: "JPY", originalAmount: "1428" })).toBe(
      "JPY:1428"
    );
    // Postgres may hand numeric back with trailing zeros.
    expect(amountIdentity({ amount: 1, originalCurrency: "HKD", originalAmount: "2562.50" })).toBe(
      parsedAmountIdentity(parseAnyTossNotification("2,562.50 HKD 결제", `${card} | SHOP`)!)
    );
  });
});

describe("ruleCategory", () => {
  it("files overseas ATM cash under travel and leaves the rest to AI", () => {
    expect(
      ruleCategory(
        parseAnyTossNotification("10,000 JPY 출금", `${card} 해외 ATM | 계좌 잔액 48,264 JPY`)!
      )
    ).toBe("travel");
    expect(ruleCategory(parseAnyTossNotification("1,428 JPY 결제", `${card} | SHOP`)!)).toBeNull();
    expect(ruleCategory(parseAnyTossNotification("6,900원 출금", "내 통장 → 쿠팡")!)).toBeNull();
  });
});

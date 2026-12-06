import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from "@/lib/logger";
import { createFrankfurterAdapter, parseRatesBody } from "./frankfurter";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("Frankfurter FX adapter", () => {
  it("asks for one currency→KRW quote on the requested day", async () => {
    const fetchImpl = vi.fn(async () =>
      json([{ date: "2026-11-14", base: "JPY", quote: "KRW", rate: 8.3506 }])
    );
    const adapter = createFrankfurterAdapter({ fetchImpl });

    await expect(adapter.getRate("JPY", "2026-11-14")).resolves.toEqual({
      ok: true,
      rate: 8.3506,
      rateDate: "2026-11-14",
      source: "frankfurter",
    });
    const url = new URL(String(fetchImpl.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe("https://api.frankfurter.dev/v2/rates");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      date: "2026-11-14",
      base: "JPY",
      quotes: "KRW",
    });
  });

  it("records the provider's earlier quote day for a weekend/holiday", async () => {
    const adapter = createFrankfurterAdapter({
      fetchImpl: async () =>
        json([{ date: "2026-11-13", base: "JPY", quote: "KRW", rate: 8.3572 }]),
    });
    await expect(adapter.getRate("JPY", "2026-11-15")).resolves.toMatchObject({
      ok: true,
      rateDate: "2026-11-13",
    });
  });

  it("treats 422 (invalid currency) and an empty history as unsupported", async () => {
    const invalid = createFrankfurterAdapter({
      fetchImpl: async () => json({ status: 422, message: "invalid currency: XYZ" }, 422),
    });
    await expect(invalid.getRate("XYZ", "2026-11-14")).resolves.toEqual({
      ok: false,
      reason: "unsupported",
    });
    const empty = createFrankfurterAdapter({ fetchImpl: async () => json([]) });
    await expect(empty.getRate("JPY", "1950-01-03")).resolves.toEqual({
      ok: false,
      reason: "unsupported",
    });
  });

  it("never sends a malformed code or date", async () => {
    const fetchImpl = vi.fn();
    const adapter = createFrankfurterAdapter({ fetchImpl });
    await expect(adapter.getRate("jpy", "2026-11-14")).resolves.toMatchObject({ ok: false });
    await expect(adapter.getRate("JPY", "2026/11/14")).resolves.toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a timeout as unavailable and logs only currency + date", async () => {
    const fetchImpl = vi.fn(
      (_url: URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation timed out.", "TimeoutError"))
          );
        })
    );
    const adapter = createFrankfurterAdapter({ fetchImpl, timeoutMs: 10 });

    await expect(adapter.getRate("JPY", "2026-11-14")).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(logger.warn).toHaveBeenCalledWith("[FX] rate request failed", {
      currency: "JPY",
      date: "2026-11-14",
      error: "TimeoutError",
    });
  });

  it("reports 5xx and a malformed body as unavailable", async () => {
    const down = createFrankfurterAdapter({ fetchImpl: async () => json({}, 503) });
    await expect(down.getRate("JPY", "2026-11-14")).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    const garbled = createFrankfurterAdapter({
      fetchImpl: async () => new Response("<html>", { status: 200 }),
    });
    await expect(garbled.getRate("JPY", "2026-11-14")).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
  });
});

describe("parseRatesBody", () => {
  it("ignores rows for another pair, a non-positive rate or a quote after the asked day", () => {
    expect(
      parseRatesBody(
        [
          { date: "2026-11-14", base: "USD", quote: "KRW", rate: 1400 },
          { date: "2026-11-14", base: "JPY", quote: "KRW", rate: 0 },
          { date: "2026-11-15", base: "JPY", quote: "KRW", rate: 8.4 },
        ],
        "JPY",
        "2026-11-14"
      )
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(
      parseRatesBody(
        [{ date: "2026-11-14", base: "JPY", quote: "KRW", rate: "8.35" }],
        "JPY",
        "2026-11-14"
      )
    ).toMatchObject({ ok: true, rate: 8.35 });
  });
});

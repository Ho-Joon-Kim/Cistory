import { describe, expect, it, vi } from "vitest";
import type { ReparseItem, ReparseTotals } from "../src/modules/transaction/reparse-service";
import {
  parseForeignBackfillArgs,
  runForeignBackfill,
  summarizeForeignItems,
} from "./backfill-foreign-currency-transactions";

const item = (title: string, extra: Partial<ReparseItem>): ReparseItem => ({
  logId: Math.random().toString(36),
  title,
  text: "",
  receivedAt: "2026-11-13T03:00:00.000Z",
  action: "skip",
  ...extra,
});

const totals = (extra: Partial<ReparseTotals> = {}): ReparseTotals => ({
  total: 0,
  created: 0,
  updated: 0,
  skipped: 0,
  failed: 0,
  fxPending: 0,
  changedDays: [],
  ...extra,
});

describe("parseForeignBackfillArgs", () => {
  it("defaults to a dry run over all history", () => {
    expect(parseForeignBackfillArgs(["u1"])).toEqual({ userId: "u1", from: null, apply: false });
    expect(parseForeignBackfillArgs(["u1", "--from", "2026-11-01", "--apply"])).toEqual({
      userId: "u1",
      from: "2026-11-01",
      apply: true,
    });
  });

  it.each([
    [[]],
    [["u1", "--dry"]],
    [["u1", "--from"]],
    [["u1", "--from", "11/01"]],
    [["u1", "u2"]],
  ])("rejects %j", (args) => {
    expect(parseForeignBackfillArgs(args)).toHaveProperty("error");
  });
});

describe("summarizeForeignItems", () => {
  it("groups by currency, title kind and outcome with the KRW it would write", () => {
    const rows = summarizeForeignItems([
      item("1,428 JPY 결제", { action: "create", parsed: p(13238) }),
      item("500 JPY 결제", { action: "create", parsed: p(4635) }),
      item("10,000 JPY 출금", { action: "create", parsed: p(92700) }),
      item("13,700 JPY 결제 예약", { skipCode: "no_pattern" }),
      item("18,940 JPY 결제 실패", { skipCode: "no_pattern" }),
      item("2,000.00 HKD 입금", { skipCode: "fx_pending", parsed: p(undefined) }),
      item("1,000 JPY 결제", { skipCode: "unchanged", parsed: p(9270) }),
      item("6,900원 출금", { action: "create", parsed: p(6900) }),
    ]);
    expect(rows).toEqual([
      { currency: "HKD", kind: "입금", outcome: "fx_pending", count: 1, krwTotal: 0 },
      { currency: "JPY", kind: "결제", outcome: "create", count: 2, krwTotal: 17873 },
      { currency: "JPY", kind: "결제", outcome: "unchanged", count: 1, krwTotal: 0 },
      { currency: "JPY", kind: "결제 실패", outcome: "ignored", count: 1, krwTotal: 0 },
      { currency: "JPY", kind: "결제 예약", outcome: "ignored", count: 1, krwTotal: 0 },
      { currency: "JPY", kind: "출금", outcome: "create", count: 1, krwTotal: 92700 },
    ]);
  });
});

function p(amount: number | undefined): ReparseItem["parsed"] {
  return { type: "withdrawal", amount, merchant: "m", accountName: "a", isSelfTransfer: false };
}

describe("runForeignBackfill", () => {
  it("dry run: reparses foreign logs without writing and never invalidates", async () => {
    const reparse = vi.fn(async () => totals({ total: 3, created: 2 }));
    const invalidateDays = vi.fn();
    const lines: string[] = [];

    await runForeignBackfill(
      { userId: "u1", from: "2026-11-01", apply: false },
      { reparse, invalidateDays, loadTossMyName: async () => "홍길동", log: (l) => lines.push(l) }
    );

    expect(reparse).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ dryRun: true, foreignOnly: true, tossMyName: "홍길동" })
    );
    const options = reparse.mock.calls[0][1] as { from: Date };
    expect(options.from.toISOString()).toBe("2026-10-31T15:00:00.000Z");
    expect(invalidateDays).not.toHaveBeenCalled();
    expect(lines.at(-1)).toMatch(/DRY RUN/);
  });

  it("apply: writes, then re-queues the overview for every touched KST day", async () => {
    const reparse = vi.fn(async () =>
      totals({ total: 2, created: 2, changedDays: ["2026-11-13", "2026-11-14"] })
    );
    const invalidateDays = vi.fn(async () => {});

    const result = await runForeignBackfill(
      { userId: "u1", from: null, apply: true },
      { reparse, invalidateDays, loadTossMyName: async () => null, log: () => {} }
    );

    expect(reparse).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ dryRun: false, foreignOnly: true, from: undefined })
    );
    expect(invalidateDays).toHaveBeenCalledWith("u1", ["2026-11-13", "2026-11-14"]);
    expect(result.invalidatedDays).toEqual(["2026-11-13", "2026-11-14"]);
  });
});

/**
 * Backfill foreign-currency Toss transactions ("1,428 JPY 결제", "10,000 JPY 출금",
 * "2,000.00 HKD 입금" …) that were stored in notification_logs before the parser
 * understood them, converting each at its KST payment day's exchange rate.
 *
 * Usage:
 *   npx tsx scripts/backfill-foreign-currency-transactions.ts <userId> [--from YYYY-MM-DD] [--apply]
 *
 * Dry run (default) parses and converts (rates are fetched and cached in fx_rates,
 * which is shared public data) and prints per currency × kind how many rows it
 * would create/update and their KRW totals. No transaction is written.
 * --apply writes the rows through the shared reparse pipeline (same ±2 min dedupe
 * as ingestion), then re-queues the overview snapshots covering every KST day it
 * touched (narratives untouched).
 *
 * Rows whose rate can't be fetched are left alone and reported as `fxPending`;
 * re-run later (the nightly reparse also retries the last 14 days).
 */

import { argv, exit } from "node:process";
import { config as loadEnv } from "dotenv";
import { eq } from "drizzle-orm";

loadEnv({ path: ".env.local" });

import { getDb, getPool, users } from "../src/db";
import { invalidateOverviewDays } from "../src/modules/overview/write-invalidation";
import { matchForeignTitle } from "../src/modules/transaction/parser";
import {
  type ReparseItem,
  type ReparseOptions,
  type ReparseTotals,
  reparseNotifications,
} from "../src/modules/transaction/reparse-service";

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export interface ForeignBackfillArgs {
  userId: string;
  from: string | null;
  apply: boolean;
}

const USAGE =
  "Usage: npx tsx scripts/backfill-foreign-currency-transactions.ts <userId> [--from YYYY-MM-DD] [--apply]";

export function parseForeignBackfillArgs(args: string[]): ForeignBackfillArgs | { error: string } {
  let userId: string | null = null;
  let from: string | null = null;
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--apply") apply = true;
    else if (arg === "--from") {
      const value = args[++i];
      if (!value || !DATE_KEY.test(value)) return { error: "--from needs a YYYY-MM-DD date" };
      from = value;
    } else if (arg.startsWith("-")) return { error: `Unknown flag: ${arg}` };
    else if (userId === null) userId = arg;
    else return { error: `Unexpected argument: ${arg}` };
  }
  if (!userId) return { error: "userId is required" };
  return { userId, from, apply };
}

/** One summary line per (currency, title action, outcome). */
export interface ForeignBackfillRow {
  currency: string;
  kind: string;
  outcome: "create" | "update" | "unchanged" | "duplicate" | "fx_pending" | "ignored";
  count: number;
  krwTotal: number;
}

export function summarizeForeignItems(items: readonly ReparseItem[]): ForeignBackfillRow[] {
  const rows = new Map<string, ForeignBackfillRow>();
  for (const item of items) {
    const head = matchForeignTitle(item.title);
    if (!head) continue;
    const outcome: ForeignBackfillRow["outcome"] =
      item.action !== "skip"
        ? item.action
        : item.skipCode === "unchanged" ||
            item.skipCode === "duplicate" ||
            item.skipCode === "fx_pending"
          ? item.skipCode
          : "ignored";
    const key = `${head.currency}\u0000${head.action}\u0000${outcome}`;
    const row = rows.get(key) ?? {
      currency: head.currency,
      kind: head.action,
      outcome,
      count: 0,
      krwTotal: 0,
    };
    row.count++;
    if (outcome === "create" || outcome === "update") row.krwTotal += item.parsed?.amount ?? 0;
    rows.set(key, row);
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.currency.localeCompare(b.currency) ||
      a.kind.localeCompare(b.kind) ||
      a.outcome.localeCompare(b.outcome)
  );
}

export interface ForeignBackfillDependencies {
  reparse?: (userId: string, options: ReparseOptions) => Promise<ReparseTotals>;
  loadTossMyName?: (userId: string) => Promise<string | null>;
  invalidateDays?: (userId: string, days: string[]) => Promise<void>;
  log?: (message: string) => void;
}

export interface ForeignBackfillResult {
  totals: ReparseTotals;
  rows: ForeignBackfillRow[];
  invalidatedDays: string[];
}

export async function runForeignBackfill(
  args: ForeignBackfillArgs,
  dependencies: ForeignBackfillDependencies = {}
): Promise<ForeignBackfillResult> {
  const reparse =
    dependencies.reparse ??
    ((userId: string, options: ReparseOptions) => reparseNotifications(getDb(), userId, options));
  const loadTossMyName = dependencies.loadTossMyName ?? defaultLoadTossMyName;
  const invalidateDays = dependencies.invalidateDays ?? defaultInvalidateDays;
  const log = dependencies.log ?? console.log;

  const items: ReparseItem[] = [];
  const totals = await reparse(args.userId, {
    dryRun: !args.apply,
    foreignOnly: true,
    // KST midnight of --from; the reparse window is on notification receipt time.
    from: args.from ? new Date(`${args.from}T00:00:00+09:00`) : undefined,
    tossMyName: await loadTossMyName(args.userId),
    onItem: (item) => items.push(item),
  });
  const rows = summarizeForeignItems(items);

  log("currency\tkind\toutcome\tcount\tkrw");
  for (const row of rows) {
    log(`${row.currency}\t${row.kind}\t${row.outcome}\t${row.count}\t${row.krwTotal}`);
  }
  log(
    `foreign logs=${totals.total} create=${totals.created} update=${totals.updated} ` +
      `skipped=${totals.skipped} fxPending=${totals.fxPending} failed=${totals.failed}`
  );

  let invalidatedDays: string[] = [];
  if (args.apply) {
    invalidatedDays = totals.changedDays;
    if (invalidatedDays.length > 0) await invalidateDays(args.userId, invalidatedDays);
    log(`overview periods re-queued for ${invalidatedDays.length} KST day(s)`);
  } else {
    log("DRY RUN: no transaction was written. Re-run with --apply to insert.");
  }
  return { totals, rows, invalidatedDays };
}

async function defaultLoadTossMyName(userId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ tossMyName: users.tossMyName })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new Error(`No user ${userId}`);
  return row.tossMyName;
}

async function defaultInvalidateDays(userId: string, days: string[]): Promise<void> {
  await invalidateOverviewDays(
    getDb(),
    userId,
    days.map((day) => ({ from: day, to: day }))
  );
}

async function main(): Promise<void> {
  const parsed = parseForeignBackfillArgs(argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    console.error(USAGE);
    exit(1);
  }
  console.log(
    `${parsed.apply ? "APPLY" : "DRY RUN"}: foreign-currency transactions for ${parsed.userId}` +
      `${parsed.from ? ` from ${parsed.from}` : " (all history)"}\n`
  );
  const result = await runForeignBackfill(parsed);
  await getPool().end();
  if (result.totals.failed > 0) exit(1);
}

const isMainModule = import.meta.url === `file://${argv[1]}`;
if (isMainModule) {
  main().catch(async (error) => {
    console.error(error);
    try {
      await getPool().end();
    } catch {}
    exit(1);
  });
}

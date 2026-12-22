import Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/db";
import { aiModelState } from "@/db/schema";
import { useTransactionalDb } from "@/db/testing/transactional-db";
import { CLAUDE_MODELS, type ClaudeModelListing } from "@/lib/adapters/ai/claude";
import { type ModelRefreshDeps, pickLatestModel, refreshClaudeModels } from "./refresh";
import { resolveClaudeModel } from "./resolve";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// biome-ignore lint/correctness/useHookAtTopLevel: not a React hook — a vitest setup helper
const ctx = useTransactionalDb();
const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2027-03-01T00:00:00Z");

function model(
  id: string,
  line: string,
  released: string,
  over: Partial<ClaudeModelListing> = {}
): ClaudeModelListing {
  return { id, line, active: true, releasedAt: new Date(released), thinkingOff: null, ...over };
}

const CURRENT = [
  model(CLAUDE_MODELS.COMMIT_SUMMARY, "sonnet", "2026-12-01"),
  model(CLAUDE_MODELS.NARRATIVE, "opus", "2026-12-01"),
  model(CLAUDE_MODELS.EXPENSE_CLASSIFIER, "haiku", "2026-10-01", { thinkingOff: "disabled" }),
];
const OPUS_6 = model("claude-opus-6", "opus", "2027-02-28");

describe("refreshClaudeModels", () => {
  let db: Database;
  let deps: ModelRefreshDeps & { [K in keyof ModelRefreshDeps]: ReturnType<typeof vi.fn> };

  const at = (ms: number) => deps.now.mockReturnValue(new Date(T0.getTime() + ms));
  const stateOf = async (workload: string) =>
    (await db.select().from(aiModelState).where(eq(aiModelState.workload, workload)))[0];

  beforeEach(() => {
    db = ctx.db() as unknown as Database;
    deps = {
      listModels: vi.fn().mockResolvedValue([...CURRENT, OPUS_6]),
      probe: vi.fn().mockResolvedValue(undefined),
      notify: vi.fn().mockResolvedValue(undefined),
      now: vi.fn(() => T0),
    };
  });

  it("moves only the workload whose line has a newer model, and callers see it", async () => {
    const outcomes = await refreshClaudeModels(db, deps);

    expect(outcomes).toEqual({
      COMMIT_SUMMARY: "current",
      NARRATIVE: "switched",
      EXPENSE_CLASSIFIER: "current",
    });
    expect(deps.probe).toHaveBeenCalledTimes(1);
    expect(await resolveClaudeModel(db, "NARRATIVE")).toEqual({
      id: "claude-opus-6",
      thinkingOff: null,
    });
    expect(await resolveClaudeModel(db, "EXPENSE_CLASSIFIER")).toEqual({
      id: CLAUDE_MODELS.EXPENSE_CLASSIFIER,
      thinkingOff: "disabled",
    });
    expect((await stateOf("NARRATIVE")).previousModel).toBe(CLAUDE_MODELS.NARRATIVE);
    expect(deps.notify).toHaveBeenCalledTimes(1);
    expect(deps.notify.mock.calls[0][0]).toContain(
      `CLAUDE_MODEL_NARRATIVE=${CLAUDE_MODELS.NARRATIVE}`
    );
  });

  it("asks the API at most once a day", async () => {
    await refreshClaudeModels(db, deps);
    at(DAY - 1);
    await refreshClaudeModels(db, deps);
    expect(deps.listModels).toHaveBeenCalledTimes(1);
    at(DAY);
    await refreshClaudeModels(db, deps);
    expect(deps.listModels).toHaveBeenCalledTimes(2);
  });

  it("keeps the current model on a failed probe, alerts once, and retries daily", async () => {
    deps.probe.mockRejectedValue(new Error("thinking.type not supported"));
    expect((await refreshClaudeModels(db, deps)).NARRATIVE).toBe("rejected");
    at(DAY);
    expect((await refreshClaudeModels(db, deps)).NARRATIVE).toBe("rejected");

    expect((await resolveClaudeModel(db, "NARRATIVE")).id).toBe(CLAUDE_MODELS.NARRATIVE);
    expect(deps.notify).toHaveBeenCalledTimes(1);

    at(2 * DAY);
    deps.probe.mockResolvedValue(undefined);
    expect((await refreshClaudeModels(db, deps)).NARRATIVE).toBe("switched");
    expect((await stateOf("NARRATIVE")).rejectedModel).toBeNull();
  });

  it("records nothing on a transient probe error, so the next tick retries", async () => {
    deps.probe.mockRejectedValueOnce(
      Anthropic.APIError.generate(529, undefined, "overloaded", new Headers())
    );
    expect((await refreshClaudeModels(db, deps)).NARRATIVE).toBe("deferred");
    expect(await stateOf("NARRATIVE")).toBeUndefined();
    expect(deps.notify).not.toHaveBeenCalled();

    at(60 * 60 * 1000);
    expect((await refreshClaudeModels(db, deps)).NARRATIVE).toBe("switched");
  });

  it("leaves everything in place when the model list cannot be read", async () => {
    deps.listModels.mockRejectedValue(new Error("down"));
    expect(new Set(Object.values(await refreshClaudeModels(db, deps)))).toEqual(
      new Set(["deferred"])
    );
    expect(await db.select().from(aiModelState)).toEqual([]);
  });

  it("does not touch a pinned workload", async () => {
    vi.stubEnv("CLAUDE_MODEL_NARRATIVE", "claude-opus-5-5");
    expect((await refreshClaudeModels(db, deps)).NARRATIVE).toBe("pinned");
    expect(deps.probe).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});

describe("pickLatestModel", () => {
  const old = model("old", "opus", "2026-01-01");
  const mid = model("mid", "opus", "2026-06-01");

  it("never moves to an older model while the current one is active", () => {
    expect(pickLatestModel([old, mid], "opus", "mid")?.id).toBe("mid");
  });

  it("leaves a deprecated current model for the newest active one", () => {
    expect(pickLatestModel([old, { ...mid, active: false }], "opus", "mid")?.id).toBe("old");
  });

  it("ignores other lines and inactive newer models", () => {
    const next = model("next", "opus", "2027-01-01", { active: false });
    const fable = model("fable", "fable", "2027-01-01");
    expect(pickLatestModel([mid, next, fable], "opus", "mid")?.id).toBe("mid");
    expect(pickLatestModel([fable], "opus", "mid")).toBeNull();
  });
});

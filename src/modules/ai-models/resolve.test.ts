import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/db";
import { CLAUDE_MODELS } from "@/lib/adapters/ai/claude";
import { logger } from "@/lib/logger";
import { resolveClaudeModel } from "./resolve";

function dbReturning(rows: unknown[] | Error): Database {
  return {
    select: () => ({
      from: () => ({
        where: async () => {
          if (rows instanceof Error) throw rows;
          return rows;
        },
      }),
    }),
  } as unknown as Database;
}

afterEach(() => vi.unstubAllEnvs());

describe("resolveClaudeModel", () => {
  it("uses the verified model, with the thinking value stored beside it", async () => {
    const db = dbReturning([{ model: "claude-opus-6", thinkingOff: "disabled" }]);
    expect(await resolveClaudeModel(db, "NARRATIVE")).toEqual({
      id: "claude-opus-6",
      thinkingOff: "disabled",
    });
  });

  it("lets an environment pin win over the stored model", async () => {
    vi.stubEnv("CLAUDE_MODEL_COMMIT_SUMMARY", " claude-sonnet-5-5 ");
    const db = dbReturning([{ model: "claude-sonnet-6", thinkingOff: null }]);
    expect(await resolveClaudeModel(db, "COMMIT_SUMMARY")).toEqual({
      id: "claude-sonnet-5-5",
      thinkingOff: "between_tools",
    });
  });

  it("ignores a blank pin, as .env.example ships them empty", async () => {
    vi.stubEnv("CLAUDE_MODEL_NARRATIVE", "");
    expect((await resolveClaudeModel(dbReturning([]), "NARRATIVE")).id).toBe(
      CLAUDE_MODELS.NARRATIVE
    );
  });

  it("falls back to the default instead of failing the AI feature when the DB read fails", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const db = dbReturning(new Error("relation does not exist"));
    expect((await resolveClaudeModel(db, "EXPENSE_CLASSIFIER")).id).toBe(
      CLAUDE_MODELS.EXPENSE_CLASSIFIER
    );
  });
});

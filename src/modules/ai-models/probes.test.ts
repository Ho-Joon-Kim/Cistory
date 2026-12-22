import { describe, expect, it, vi } from "vitest";
import type { ClaudeWorkload } from "@/lib/adapters/ai/claude";
import { MODEL_PROBES } from "./probes";

function ai(content: string, stopReason = "end_turn") {
  return {
    generateText: vi
      .fn()
      .mockResolvedValue({ content, stopReason, usage: { inputTokens: 1, outputTokens: 1 } }),
    countTokens: vi.fn().mockResolvedValue(100),
  };
}

const CLASSIFIED = JSON.stringify({
  classifications: [
    { id: "probe-1", category: "cafe", confidence: 90 },
    { id: "probe-2", category: "transport", confidence: 90 },
  ],
});
const GOOD: Record<ClaudeWorkload, string> = {
  COMMIT_SUMMARY: "요약",
  NARRATIVE: "회고",
  EXPENSE_CLASSIFIER: CLASSIFIED,
};
const WORKLOADS = Object.keys(GOOD) as ClaudeWorkload[];

describe("MODEL_PROBES", () => {
  it.each(WORKLOADS)("%s passes on a normal response", async (workload) => {
    await expect(MODEL_PROBES[workload](ai(GOOD[workload]))).resolves.toBeUndefined();
  });

  it.each(WORKLOADS)("%s fails on an empty, cut-off or refused response", async (workload) => {
    await expect(MODEL_PROBES[workload](ai(""))).rejects.toThrow();
    for (const stop of ["max_tokens", "refusal", "schema_enforcement_failed"]) {
      await expect(MODEL_PROBES[workload](ai(GOOD[workload], stop))).rejects.toThrow();
    }
  });

  it("sends the same parameters as the real commit summary", async () => {
    const mock = ai("요약");
    await MODEL_PROBES.COMMIT_SUMMARY(mock);
    expect(mock.generateText).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: 300, thinking: "off", effort: "low" })
    );
  });

  it("fails when the classifier drops an item", async () => {
    const partial = JSON.stringify({
      classifications: [{ id: "probe-1", category: "cafe", confidence: 90 }],
    });
    await expect(MODEL_PROBES.EXPENSE_CLASSIFIER(ai(partial))).rejects.toThrow("1/2");
  });
});

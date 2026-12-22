/**
 * 새 모델을 쓰기 전의 시험 호출. 실제 기능과 같은 프롬프트 빌더와 생성 설정을
 * 쓰는 것이 핵심이다 — 모델 버전이 바뀌며 깨지는 것은 주로 파라미터 조합
 * (thinking 끄기, effort, 스키마, max_tokens)이기 때문이다. 입력은 고정된 가짜
 * 데이터이며 사용자 데이터를 쓰지 않는다. 통과하지 못하면 던진다.
 */
import type { AIGenerateResult, ClaudeAdapter, ClaudeWorkload } from "@/lib/adapters/ai/claude";
import { buildNarrativePrompt, NARRATIVE_GENERATE_OPTIONS } from "@/modules/overview/narrative";
import { classifyExpenses } from "@/modules/spending/category-classifier";
import {
  buildSummaryPrompt,
  COMMIT_SUMMARY_OPTIONS,
  SIMPLE_SYSTEM_PROMPT,
} from "@/modules/summary/prompts";

export type ProbeAI = Pick<ClaudeAdapter, "generateText" | "countTokens">;

function assertComplete(result: AIGenerateResult): void {
  if (result.stopReason !== "end_turn") {
    throw new Error(`시험 호출이 정상 종료되지 않음 (stop_reason: ${result.stopReason})`);
  }
  if (!result.content.trim()) throw new Error("시험 호출의 응답이 비어 있음");
}

export const MODEL_PROBES: Record<ClaudeWorkload, (ai: ProbeAI) => Promise<void>> = {
  async COMMIT_SUMMARY(ai) {
    const prompt = buildSummaryPrompt(
      {
        message: "fix: 로그인 만료 시 재시도",
        changedFiles: ["src/lib/session.ts"],
        additions: 2,
        deletions: 1,
        diff: "-  return null;\n+  await refreshSession();\n+  return getSession();",
      },
      ""
    );
    assertComplete(
      await ai.generateText({ system: SIMPLE_SYSTEM_PROMPT, prompt, ...COMMIT_SUMMARY_OPTIONS })
    );
  },

  async NARRATIVE(ai) {
    const prompt = await buildNarrativePrompt(
      "week",
      "2026-W01",
      {
        coding: {
          status: "ready",
          computedAt: "2026-01-05T00:00:00.000Z",
          computeVersion: 1,
          errorCode: null,
          data: { totalCommits: 12, activeDays: 4 },
        },
        location: null,
        health: null,
        spending: null,
        assets: null,
      },
      ai
    );
    assertComplete(await ai.generateText({ ...prompt, ...NARRATIVE_GENERATE_OPTIONS }));
  },

  async EXPENSE_CLASSIFIER(ai) {
    const items = [
      { id: "probe-1", merchant: "스타벅스", amount: 5500 },
      { id: "probe-2", merchant: "코레일", amount: 59800 },
    ].map((item) => ({ ...item, rawTitle: `${item.amount}원 결제`, rawText: item.merchant }));
    const classified = await classifyExpenses(ai, items);
    if (classified.length !== items.length) {
      throw new Error(`시험 분류 결과 누락 (${classified.length}/${items.length})`);
    }
  },
};

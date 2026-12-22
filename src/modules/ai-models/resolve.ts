/**
 * 지금 이 워크로드가 쓸 Claude 모델을 고른다.
 *
 * 순서: 환경변수 고정 > 일일 점검(refresh.ts)이 검증해 저장한 모델 > 코드 기본값.
 * 웹과 cron은 다른 컨테이너라 상태를 DB로 공유한다. 조회가 실패해도 AI 기능이
 * 멈추지 않도록 절대 던지지 않고 기본값으로 돌아간다.
 */
import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { aiModelState } from "@/db/schema";
import {
  CLAUDE_MODELS,
  type ClaudeModelSpec,
  type ClaudeWorkload,
  claudeModelSpec,
  type ThinkingOffValue,
} from "@/lib/adapters/ai/claude";
import { logger } from "@/lib/logger";

/** 환경변수로 고정한 모델 ID. 예: CLAUDE_MODEL_NARRATIVE=claude-opus-5-5 */
export function pinnedClaudeModel(
  workload: ClaudeWorkload,
  env: Record<string, string | undefined> = process.env
): string | null {
  return env[`CLAUDE_MODEL_${workload}`]?.trim() || null;
}

/** DB의 text 값을 좁힌다. 모르는 값은 옵션을 빼는 쪽(null)이 안전하다. */
export function parseThinkingOff(value: string | null): ThinkingOffValue {
  return value === "disabled" || value === "between_tools" ? value : null;
}

export async function resolveClaudeModel(
  db: Database,
  workload: ClaudeWorkload
): Promise<ClaudeModelSpec> {
  const pinned = pinnedClaudeModel(workload);
  if (pinned) return claudeModelSpec(pinned);
  try {
    const [row] = await db
      .select({ model: aiModelState.model, thinkingOff: aiModelState.thinkingOff })
      .from(aiModelState)
      .where(eq(aiModelState.workload, workload));
    if (row?.model) return { id: row.model, thinkingOff: parseThinkingOff(row.thinkingOff) };
  } catch (error) {
    logger.warn("[AIModel] state lookup failed; using the default model", {
      workload,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return claudeModelSpec(CLAUDE_MODELS[workload]);
}

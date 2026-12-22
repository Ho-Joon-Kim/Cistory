import type { ScheduledTask } from "node-cron";
import { getDb } from "@/db";
import { logger } from "@/lib/logger";

/**
 * 매시간 깨지만 워크로드당 실제 점검은 하루 한 번이다(refresh.ts의 checkedAt).
 * 일일 스케줄로 두면 그 시각에 컨테이너가 꺼져 있거나 API가 잠깐 불안정할 때
 * 하루를 통째로 건너뛴다.
 */
export const CLAUDE_MODEL_REFRESH_SCHEDULE = "25 * * * *";

export function registerClaudeModelRefreshTask(
  schedule: (
    expression: string,
    callback: () => void,
    options: { timezone: string; name: string }
  ) => ScheduledTask,
  timezone: string
): ScheduledTask {
  let running = false;
  return schedule(
    CLAUDE_MODEL_REFRESH_SCHEDULE,
    () => {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (running || !apiKey) return;
      running = true;
      // 지연 로드: 스케줄 등록이 프로브가 쓰는 기능 모듈들을 끌어오지 않게 한다.
      import("./refresh")
        .then(({ createModelRefreshDeps, refreshClaudeModels }) =>
          refreshClaudeModels(getDb(), createModelRefreshDeps(apiKey))
        )
        .catch((error) => {
          logger.error("[AIModel] refresh failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          running = false;
        });
    },
    { timezone, name: "claude-model-refresh" }
  );
}

/**
 * 워크로드별 모델을 같은 계열(opus/sonnet/haiku)의 최신 버전으로 옮긴다.
 *
 * Claude 모델 ID는 전부 고정 스냅샷이고 "최신"을 가리키는 별칭이 없어서, Models
 * API에서 최신 모델을 찾아 시험 호출(probes.ts)을 통과한 것만 채택한다.
 *   - 통과: 상태를 바꾸고 텔레그램으로 알린다.
 *   - 모델이 거부(400, 빈 응답, 형식 오류): 기존 모델 유지, 후보당 한 번만 알림,
 *     다음 날 다시 시도.
 *   - 일시 장애(네트워크, 5xx, 429, 인증): 아무것도 기록하지 않아 다음 시간에 재시도.
 * Models API에는 가격이 없으므로 알림이 단가 확인을 요청한다.
 */
import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { aiModelState } from "@/db/schema";
import {
  CLAUDE_MODELS,
  type ClaudeModelListing,
  type ClaudeModelSpec,
  type ClaudeWorkload,
  createClaudeAdapter,
  isTransientClaudeError,
  listClaudeModels,
} from "@/lib/adapters/ai/claude";
import { logger } from "@/lib/logger";
import { readTelegramConfig, sendTelegramMessage } from "@/modules/mcp/alerts";
import { MODEL_PROBES } from "./probes";
import { pinnedClaudeModel } from "./resolve";

/** 매시간 도는 작업이 이보다 최근에 점검한 워크로드는 건너뛴다. */
export const MODEL_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const WORKLOADS: Record<ClaudeWorkload, { line: string; label: string }> = {
  COMMIT_SUMMARY: { line: "sonnet", label: "커밋 요약" },
  NARRATIVE: { line: "opus", label: "기간 회고문" },
  EXPENSE_CLASSIFIER: { line: "haiku", label: "지출 분류" },
};

/**
 * 계열의 최신 active 모델. 현재 모델보다 오래된 것으로는 옮기지 않되, 현재 모델이
 * 더 이상 active가 아니면(지원 종료 예정/종료) 남은 것 중 최신을 고른다.
 */
export function pickLatestModel(
  models: ClaudeModelListing[],
  line: string,
  currentId: string
): ClaudeModelListing | null {
  const active = models.filter((model) => model.line === line && model.active);
  const current = active.find((model) => model.id === currentId);
  return active.reduce<ClaudeModelListing | null>(
    (best, model) => (!best || model.releasedAt > best.releasedAt ? model : best),
    current ?? null
  );
}

export interface ModelRefreshDeps {
  listModels: () => Promise<ClaudeModelListing[]>;
  probe: (workload: ClaudeWorkload, spec: ClaudeModelSpec) => Promise<void>;
  notify: (text: string) => Promise<void>;
  now: () => Date;
}

export function createModelRefreshDeps(apiKey: string): ModelRefreshDeps {
  return {
    listModels: () => listClaudeModels(apiKey),
    probe: (workload, spec) => MODEL_PROBES[workload](createClaudeAdapter(apiKey, spec, 120_000)),
    async notify(text) {
      const config = readTelegramConfig();
      if (config) await sendTelegramMessage(config, text);
    },
    now: () => new Date(),
  };
}

export type ModelRefreshOutcome =
  | "pinned"
  | "fresh"
  | "current"
  | "switched"
  | "rejected"
  | "deferred";

async function refreshWorkload(
  db: Database,
  workload: ClaudeWorkload,
  models: () => Promise<ClaudeModelListing[]>,
  deps: ModelRefreshDeps
): Promise<ModelRefreshOutcome> {
  if (pinnedClaudeModel(workload)) return "pinned";

  const now = deps.now();
  const [state] = await db.select().from(aiModelState).where(eq(aiModelState.workload, workload));
  if (state && now.getTime() - state.checkedAt.getTime() < MODEL_CHECK_INTERVAL_MS) return "fresh";

  const { line, label } = WORKLOADS[workload];
  const currentId = state?.model ?? CLAUDE_MODELS[workload];
  const candidate = pickLatestModel(await models(), line, currentId);
  if (!candidate) {
    logger.warn("[AIModel] no active model found for line", { workload, line, model: currentId });
    return "deferred";
  }

  const save = (values: Partial<typeof aiModelState.$inferInsert>) => {
    const row = { model: currentId, ...values, checkedAt: now };
    return db
      .insert(aiModelState)
      .values({ workload, ...row })
      .onConflictDoUpdate({ target: aiModelState.workload, set: row });
  };

  if (candidate.id === currentId) {
    await save({ thinkingOff: candidate.thinkingOff, rejectedModel: null, lastError: null });
    return "current";
  }

  try {
    await deps.probe(workload, { id: candidate.id, thinkingOff: candidate.thinkingOff });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isTransientClaudeError(error)) {
      logger.warn("[AIModel] probe hit a transient error; retrying next tick", {
        workload,
        candidate: candidate.id,
        error: message,
      });
      return "deferred";
    }
    logger.error("[AIModel] candidate failed its probe; keeping the current model", {
      workload,
      model: currentId,
      candidate: candidate.id,
      error: message,
    });
    await save({ rejectedModel: candidate.id, lastError: message.slice(0, 1000) });
    if (state?.rejectedModel !== candidate.id) {
      await deps.notify(
        [
          "[Cistory AI] 새 모델 전환 보류",
          `기능: ${label}`,
          `새 모델: ${candidate.id} (시험 호출 실패)`,
          `계속 사용: ${currentId}`,
          `오류: ${message.slice(0, 200)}`,
          "매일 다시 시도합니다. 계속 실패하면 코드 수정이 필요합니다.",
        ].join("\n")
      );
    }
    return "rejected";
  }

  await save({
    model: candidate.id,
    thinkingOff: candidate.thinkingOff,
    previousModel: currentId,
    switchedAt: now,
    rejectedModel: null,
    lastError: null,
  });
  logger.info("[AIModel] switched model", { workload, from: currentId, to: candidate.id });
  await deps.notify(
    [
      "[Cistory AI] 모델 자동 전환",
      `기능: ${label}`,
      `${currentId} → ${candidate.id}`,
      "단가는 자동으로 확인되지 않으니 가격표를 확인하세요.",
      `되돌리기: CLAUDE_MODEL_${workload}=${currentId} 설정 후 재배포`,
    ].join("\n")
  );
  return "switched";
}

/** 워크로드마다 독립적으로 처리한다. 하나의 실패가 나머지를 막지 않는다. */
export async function refreshClaudeModels(
  db: Database,
  deps: ModelRefreshDeps
): Promise<Record<ClaudeWorkload, ModelRefreshOutcome>> {
  // 점검할 워크로드가 있을 때만, 한 번만 조회한다.
  let listing: Promise<ClaudeModelListing[]> | null = null;
  const models = () => {
    listing ??= deps.listModels();
    return listing;
  };
  const outcomes = {} as Record<ClaudeWorkload, ModelRefreshOutcome>;
  for (const workload of Object.keys(WORKLOADS) as ClaudeWorkload[]) {
    try {
      outcomes[workload] = await refreshWorkload(db, workload, models, deps);
    } catch (error) {
      outcomes[workload] = "deferred";
      logger.warn("[AIModel] model check failed; retrying next tick", {
        workload,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcomes;
}

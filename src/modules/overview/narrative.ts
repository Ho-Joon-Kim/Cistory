import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@/db";
import {
  type PeriodDomainEnvelope,
  type PeriodNarrativeStatus,
  type PeriodType,
  periodNarratives,
} from "@/db/schema";
import type { ClaudeAdapter } from "@/lib/adapters/ai/claude";
import { DEFAULT_CLAUDE_MODEL } from "@/lib/adapters/ai/claude";
import { ApiError } from "@/lib/api-handler";
import { logger } from "@/lib/logger";
import { isCanonicalPeriodKey } from "./period";

export type NarrativePeriodType = Exclude<PeriodType, "recent">;

/**
 * 절단이 문자 수가 아니라 실제 토큰 수를 기준으로 동작하려면 어댑터의
 * `countTokens`가 필요하다. 프롬프트를 만드는 쪽은 계수만 있으면 되고,
 * 서비스는 생성까지 하므로 둘 다 받는다.
 */
export type NarrativeTokenCounter = Pick<ClaudeAdapter, "countTokens">;
export type NarrativeAI = Pick<ClaudeAdapter, "generateText" | "countTokens">;

export const NARRATIVE_BATCH_SIZE = 5;
export const NARRATIVE_MAX_ATTEMPTS = 3;
export const NARRATIVE_LEASE_MS = 8 * 60 * 1000;
export const NARRATIVE_MANUAL_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * 절단 기준. **문자 수가 아니라 토큰 수다** — 비용도 컨텍스트도 토큰으로
 * 계산되므로 문자 수는 대리 지표일 뿐이다.
 *
 * 값의 근거는 실측이다. dev DB의 확정 스냅샷 전량(주 3 / 월 2 / 연 1)을
 * 실제 프롬프트 형태 그대로 `count_tokens`에 넣어 재면 4,312 / 5,947 /
 * 6,912 / 8,850 / 11,550 / 58,815 토큰이 나온다. 크기는 사실상 기간의
 * 길이로 결정된다(고정분 약 8,000자 + 하루당 약 446자, 연 스냅샷은
 * yearlyReport 약 9,500자가 더 붙는다). 이 분포의 P95는 연 스냅샷의
 * 58,815 토큰이고, 60,000은 그것을 덮는 가장 작은 자리수 값이다.
 *
 * 상향분의 실제 비용은 크지 않다: 정상 상태의 생성량은 유저당 연
 * 52(주) + 12(월) + 1(연) = 65건이고, 늘어나는 입력은 연 스냅샷 1건의
 * 약 47,000 토큰 = Opus 5.5 입력가($4/MTok)로 연 약 $0.19 수준이다
 * (Opus 5와 토크나이저가 같아 위 토큰 측정값은 그대로 유효하다). 반대로 종전
 * 24,000자(약 12,000토큰) 기준에서는 118,240자짜리 연 스냅샷이 12,165자
 * (원본의 10%)로 잘려 나갔다 — 한 해에 한 번뿐인, 가장 값비싼 회고문이
 * 가장 심하게 잘렸다.
 *
 * n=6이므로 이 P95는 사실상 최댓값이다. 표본이 커지면 재측정할 것.
 */
export const NARRATIVE_MAX_INPUT_TOKENS = 60_000;

/**
 * 토큰당 문자 수 프록시. 위 6건에서 실측한 비율은 0.4974~0.5186 토큰/자로
 * 좁게 모여 있어(=1.93~2.01 자/토큰) 2를 쓴다. 이 값은 두 곳에서 쓰인다:
 * 축약 루프가 네트워크 호출 없이 후보를 좁힐 때, 그리고 `countTokens`가
 * 없거나 실패했을 때의 폴백 기준으로.
 */
export const NARRATIVE_CHARS_PER_TOKEN = 2;

/** 프록시가 만드는 문자 수 한도. countTokens 없이 동작할 때의 유일한 기준. */
export const NARRATIVE_MAX_INPUT_CHARS = NARRATIVE_MAX_INPUT_TOKENS * NARRATIVE_CHARS_PER_TOKEN;

/**
 * 축약 한 번이 쓸 수 있는 `countTokens` 왕복 횟수의 상한. 축약 루프 안에서
 * 매 후보마다 세면 왕복이 수십 번 난다 — 문자 수로 후보를 좁힌 뒤 한 번만
 * 검증하고, 실측 비율이 프록시와 크게 어긋났을 때만 보정해서 한 번 더 센다.
 */
export const NARRATIVE_MAX_TOKEN_PROBES = 2;

/**
 * 깨끗하게 끝난 응답만 회고문으로 게시한다. `max_tokens`(적응형 사고가 같은
 * 예산에서 빠져나간다)·`refusal`·그 밖의 낯선 종료는 문장 중간에서 잘렸거나
 * 회고문이 아닌 응답이므로 재시도 가능한 실패로 처리한다 — 종전에는 그대로
 * `ready`로 저장돼 dev DB의 2026-07, 2026-W31 회고문이 문장 중간에서 끝났다.
 */
/** 새 모델의 시험 호출(modules/ai-models)도 이 값을 쓴다. */
export const NARRATIVE_GENERATE_OPTIONS = {
  maxTokens: 8000,
  thinking: "adaptive",
  effort: "medium",
} as const;

const NARRATIVE_COMPLETE_STOP_REASONS = new Set(["end_turn", "stop_sequence"]);

/**
 * 회고문 입력의 지문. 다섯 도메인 envelope에서 재계산마다 바뀌는
 * `computedAt`/`computeVersion`만 빼고 md5를 낸다 — 그래서 버전 상승이
 * 이 기간의 숫자를 실제로 바꿨을 때만 지문이 달라지고, 숫자가 같으면
 * 유료 재생성을 하지 않는다. jsonb의 텍스트 표현은 키 순서가 정규화되어
 * 있어 같은 데이터는 항상 같은 지문을 낸다. NULL 도메인은
 * `jsonb_build_array`가 JSON null로 남겨 자리가 밀리지 않는다.
 */
const narrativeInputHashSql = sql.raw(
  `md5(jsonb_build_array(${["coding", "location", "health", "spending", "assets"]
    .map((domain) => `s.${domain} - 'computedAt' - 'computeVersion'`)
    .join(", ")})::text)`
);

/** 도메인별 미리보기를 0까지 줄여도 한도를 넘을 때 내는 최소 형태. */
const NARRATIVE_MINIMAL_INPUT = JSON.stringify({ truncated: true });

export interface NarrativeSnapshotInput {
  coding: PeriodDomainEnvelope | null;
  location: PeriodDomainEnvelope | null;
  health: PeriodDomainEnvelope | null;
  spending: PeriodDomainEnvelope | null;
  assets: PeriodDomainEnvelope | null;
}

export interface StoredNarrative {
  status: PeriodNarrativeStatus;
  content: string | null;
  generatedAt: Date | null;
  model: string | null;
  lastError: string | null;
}

export interface NarrativeClaim {
  userId: string;
  periodType: NarrativePeriodType;
  periodKey: string;
  generationStartedAt: Date;
  snapshot: NarrativeSnapshotInput;
}

export type ManualClaimOutcome =
  | { status: "acquired"; claim: NarrativeClaim }
  | { status: "not_ready" }
  | { status: "concurrent" }
  | { status: "too_frequent" };

export interface NarrativeStore {
  find(
    userId: string,
    periodType: NarrativePeriodType,
    periodKey: string
  ): Promise<StoredNarrative | null>;
  acquireManual(input: {
    userId: string;
    periodType: NarrativePeriodType;
    periodKey: string;
    now: Date;
  }): Promise<ManualClaimOutcome>;
  claimAutoBatch(now: Date, limit: number): Promise<NarrativeClaim[]>;
  /**
   * Extends a claimed row's lease without touching generationStartedAt (the
   * identity `complete`/`fail` match on). Returns whether it actually
   * updated the row — false means another worker already reclaimed it (its
   * lease expired and a later `claimAutoBatch` reset + re-claimed it out
   * from under this run), and the caller must not proceed to `generate()`
   * for it: that would run a second paid call on a row it no longer owns.
   */
  renewLease(claim: NarrativeClaim, now: Date): Promise<boolean>;
  complete(claim: NarrativeClaim, content: string, model: string, now: Date): Promise<boolean>;
  fail(claim: NarrativeClaim, error: string, now: Date): Promise<void>;
}

function parseNarrativePeriod(periodType: string, periodKey: string): NarrativePeriodType {
  if (periodType !== "week" && periodType !== "month" && periodType !== "year") {
    throw new ApiError(400, "회고문을 지원하지 않는 기간입니다", "INVALID_PERIOD");
  }

  if (!isCanonicalPeriodKey(periodType, periodKey)) {
    throw new ApiError(400, "유효하지 않은 기간입니다", "INVALID_PERIOD");
  }
  return periodType;
}

const promptFiles: Record<NarrativePeriodType, string> = {
  week: "overview-narrative-week.txt",
  month: "overview-narrative-month.txt",
  year: "overview-narrative-year.txt",
};

export async function buildNarrativePrompt(
  periodType: NarrativePeriodType,
  periodKey: string,
  snapshot: NarrativeSnapshotInput,
  counter?: NarrativeTokenCounter | null
) {
  const system = readFileSync(
    join(process.cwd(), "prompts", promptFiles[periodType]),
    "utf8"
  ).trim();
  const input = await serializeNarrativeInput(snapshot, counter);
  return {
    system,
    prompt: `기간: ${periodType} ${periodKey}\n\n확정된 대시보드 데이터:\n${input}`,
  };
}

/**
 * 스냅샷을 문자 수 한도(`maxChars`) 안에 들어가는 JSON으로 줄인다. 순수
 * 로컬 연산이라 몇 번을 돌려도 공짜이며, 토큰 검증의 후보를 만드는 것이
 * 이 함수의 역할이다.
 *
 * 미리보기 길이는 **남은 예산에서 역산한다.** 고정 시작값에서 계단식으로
 * 내려가면 절단이 불연속이 된다 — 한도를 1자 넘겼을 뿐인데 결과가 도메인
 * 5개 × 고정값, 즉 약 12,000자로 한 번에 떨어졌다. 실제로 연 스냅샷은
 * 118,240자에서 12,165자(원본의 10%)로 잘렸고, 한도를 60,000토큰으로 올린
 * 뒤에도 그 스냅샷은 한도의 1.3% 아래에 있을 뿐이며 하루 약 446자씩 자란다.
 * 즉 며칠 뒤면 같은 절벽으로 되돌아간다. 결과 길이는 미리보기 길이에 대해
 * 단조증가하므로, 이분 탐색으로 한도에 들어가는 **최대** 미리보기를 찾으면
 * 한도를 1자 넘길 때 1자만 잃는다. 한도 상수가 몇이든 이 성질이 유지되는
 * 것이 핵심이다 — 한도를 더 키워 절벽을 미루는 것은 내년에 다시 만료된다.
 */
function reduceToCharBudget(snapshot: NarrativeSnapshotInput, maxChars: number): string {
  const original = JSON.stringify(snapshot);
  if (original.length <= maxChars) return original;

  // 도메인별 데이터는 한 번만 직렬화해 두고 이분 탐색은 slice만 반복한다.
  const domains = Object.entries(snapshot).map(
    ([domain, envelope]) =>
      [domain, envelope, envelope ? JSON.stringify(envelope.data) : ""] as const
  );
  const project = (previewLength: number): string =>
    JSON.stringify(
      Object.fromEntries(
        domains.map(([domain, envelope, data]) => [
          domain,
          envelope
            ? {
                status: envelope.status,
                computedAt: envelope.computedAt,
                computeVersion: envelope.computeVersion,
                errorCode: envelope.errorCode,
                dataPreview: data.slice(0, previewLength),
                truncated: true,
              }
            : null,
        ])
      )
    );

  const floor = project(0);
  if (floor.length > maxChars) return NARRATIVE_MINIMAL_INPUT;

  let best = floor;
  let lo = 1;
  // 미리보기 하나가 예산 전체를 넘길 이유는 없다 — 원본이 이미 한도 초과다.
  let hi = maxChars;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const serialized = project(mid);
    if (serialized.length <= maxChars) {
      best = serialized;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * 기간 스냅샷을 `NARRATIVE_MAX_INPUT_TOKENS` 안에 들어가는 문자열로
 * 직렬화한다.
 *
 * 토큰 계수는 네트워크 왕복이므로 축약 루프 안에서 매 후보마다 부르지
 * 않는다. 문자 수 프록시로 후보를 한 번 좁히고, 그 후보 **하나만** 실제로
 * 센다. 잰 값이 한도를 넘으면 그때 재본 실제 비율로 프록시를 보정해 다시
 * 좁히고 한 번 더 센다 — 축약 한 번에 최대 `NARRATIVE_MAX_TOKEN_PROBES`회.
 *
 * `counter`가 없거나 계수가 실패하면 문자 수 기준 결과를 그대로 쓴다.
 * 절단은 회고문 생성의 전제 조건이지 목적이 아니므로, 계수를 못 했다고
 * 회고문 생성 전체가 실패해서는 안 된다.
 */
export async function serializeNarrativeInput(
  snapshot: NarrativeSnapshotInput,
  counter?: NarrativeTokenCounter | null
): Promise<string> {
  let charsPerToken = NARRATIVE_CHARS_PER_TOKEN;
  let candidate = reduceToCharBudget(snapshot, NARRATIVE_MAX_INPUT_TOKENS * charsPerToken);
  if (!counter) return candidate;

  // 문자 수가 토큰 한도 이하이면 세지 않는다. 토크나이저가 한 글자를 여러
  // 토큰으로 쪼개지 않는 한 토큰 수는 문자 수를 넘지 못하는데, 스냅샷의
  // 비ASCII 비중은 실측 2.0~2.9%이고 최악의 비율도 1.93자/토큰이라 이 가정은
  // 큰 여유를 두고 성립한다(한글이 지배적인 입력이라면 깨질 수 있는 가정이니,
  // 도메인 데이터에 한국어 산문이 들어오기 시작하면 재검토할 것). 실측 27건
  // 중 26건이 여기서 끝나 왕복이 사라지고, 리스 안에서 도는 왕복 수가 줄어
  // 느린 계수 하나가 배치를 통째로 지연시키는 창도 함께 좁아진다.
  if (candidate.length <= NARRATIVE_MAX_INPUT_TOKENS) return candidate;

  for (let probe = 0; probe < NARRATIVE_MAX_TOKEN_PROBES; probe++) {
    let tokens: number;
    try {
      tokens = await counter.countTokens({ prompt: candidate });
    } catch (error) {
      logger.warn("Narrative token count failed — falling back to the character budget", {
        error: error instanceof Error ? error.message : String(error),
        chars: candidate.length,
      });
      return candidate;
    }
    if (tokens <= NARRATIVE_MAX_INPUT_TOKENS) return candidate;
    if (candidate === NARRATIVE_MINIMAL_INPUT) return candidate;

    // 프록시가 낙관적이었다. 방금 잰 실제 비율로 갈아끼우고 다시 좁힌다.
    // Math.min으로 눌러 두지 않으면 잘못 잰 값 하나가 한도를 넓힐 수 있다.
    charsPerToken = Math.min(charsPerToken, candidate.length / tokens);
    const next = reduceToCharBudget(
      snapshot,
      Math.floor(NARRATIVE_MAX_INPUT_TOKENS * charsPerToken)
    );
    // 더 줄지 않으면 한 번 더 세도 같은 답이 나온다 — 왕복만 낭비한다.
    if (next === candidate) return candidate;
    candidate = next;
  }
  return candidate;
}

export function createNarrativeService(
  store: NarrativeStore,
  ai: NarrativeAI | null,
  model = DEFAULT_CLAUDE_MODEL
) {
  async function get(userId: string, rawPeriodType: string, periodKey: string) {
    const periodType = parseNarrativePeriod(rawPeriodType, periodKey);
    const narrative = await store.find(userId, periodType, periodKey);
    return narrative
      ? {
          status: narrative.status,
          periodType,
          periodKey,
          content: narrative.content,
          generatedAt: narrative.generatedAt?.toISOString() ?? null,
          model: narrative.model,
          error: narrative.lastError,
        }
      : { status: "missing" as const, periodType, periodKey };
  }

  async function generate(claim: NarrativeClaim, now: Date): Promise<boolean> {
    try {
      if (!ai) throw new Error("Narrative AI is not configured");
      const prompt = await buildNarrativePrompt(
        claim.periodType,
        claim.periodKey,
        claim.snapshot,
        ai
      );
      const result = await ai.generateText({
        ...prompt,
        ...NARRATIVE_GENERATE_OPTIONS,
      });
      if (!NARRATIVE_COMPLETE_STOP_REASONS.has(result.stopReason)) {
        throw new Error(`AI narrative did not finish cleanly (stop_reason: ${result.stopReason})`);
      }
      const content = result.content.trim();
      if (!content) throw new Error("AI returned an empty narrative");
      return store.complete(claim, content, model, now);
    } catch (error) {
      await store.fail(claim, error instanceof Error ? error.message : String(error), now);
      return false;
    }
  }

  /**
   * Renews a single claim's lease, the same way `generate()` handles an AI
   * failure: a thrown DB error is caught, recorded via `store.fail`, and
   * reported as "not renewed" rather than propagating — so one row's DB
   * problem can't abort the rest of a batch.
   */
  async function renewOrFail(claim: NarrativeClaim): Promise<boolean> {
    const renewNow = new Date();
    try {
      return await store.renewLease(claim, renewNow);
    } catch (error) {
      await store.fail(claim, error instanceof Error ? error.message : String(error), renewNow);
      return false;
    }
  }

  /**
   * Renews the lease for `claims[i]` and every claim after it that hasn't
   * been processed yet — not just `claims[i]`. claimAutoBatch stamps one
   * lease_expires_at across the whole batch, but rows generate
   * sequentially, so refreshing only the current row still lets a slow
   * earlier row push a later, still-waiting row's lease past
   * NARRATIVE_LEASE_MS before its own turn arrives. Renewing the whole
   * remaining tail on every iteration keeps every not-yet-started row
   * fresh the entire time it's waiting, not just at the instant its turn
   * begins. Batches are capped at NARRATIVE_BATCH_SIZE (5), so the extra
   * calls this costs are trivial.
   *
   * Returns whether `claims[i]` — the row about to be generated — is still
   * ours. The caller must skip `generate()` for it when this is false:
   * calling it anyway would run a second paid AI call on a row another
   * worker now owns (the write would ultimately be refused by `complete`'s
   * guard, but the spend already happened).
   */
  async function renewPendingLeases(claims: NarrativeClaim[], i: number): Promise<boolean> {
    let currentIsRenewed = false;
    for (let j = i; j < claims.length; j++) {
      const renewed = await renewOrFail(claims[j]);
      if (j === i) currentIsRenewed = renewed;
    }
    return currentIsRenewed;
  }

  return {
    get,

    async regenerate(
      userId: string,
      rawPeriodType: string,
      periodKey: string,
      now: Date = new Date()
    ) {
      const periodType = parseNarrativePeriod(rawPeriodType, periodKey);
      const outcome = await store.acquireManual({ userId, periodType, periodKey, now });
      if (outcome.status === "not_ready") {
        throw new ApiError(409, "확정된 스냅샷이 필요합니다", "SNAPSHOT_NOT_READY");
      }
      if (outcome.status === "concurrent") {
        throw new ApiError(409, "이미 회고문을 생성 중입니다", "NARRATIVE_GENERATING");
      }
      if (outcome.status === "too_frequent") {
        throw new ApiError(429, "회고문 재생성 요청이 너무 잦습니다", "NARRATIVE_RATE_LIMIT");
      }

      if (!(await generate(outcome.claim, new Date()))) {
        throw new ApiError(502, "회고문 생성에 실패했습니다", "NARRATIVE_GENERATION_FAILED");
      }
      return get(userId, periodType, periodKey);
    },

    async processAutoBatch(now: Date = new Date(), limit = NARRATIVE_BATCH_SIZE) {
      const claims = await store.claimAutoBatch(now, limit);
      let generated = 0;
      for (let i = 0; i < claims.length; i++) {
        // See renewPendingLeases: refreshes this row's lease and every
        // not-yet-processed row's lease, and reports whether this row is
        // still ours. Skip generating it if not — another worker already
        // owns it.
        if (!(await renewPendingLeases(claims, i))) continue;
        if (await generate(claims[i], new Date())) generated++;
      }
      return { claimed: claims.length, generated, failed: claims.length - generated };
    },
  };
}

function snapshotFromRow(row: Record<string, unknown>): NarrativeSnapshotInput {
  return {
    coding: (row.coding as PeriodDomainEnvelope | null) ?? null,
    location: (row.location as PeriodDomainEnvelope | null) ?? null,
    health: (row.health as PeriodDomainEnvelope | null) ?? null,
    spending: (row.spending as PeriodDomainEnvelope | null) ?? null,
    assets: (row.assets as PeriodDomainEnvelope | null) ?? null,
  };
}

function claimFromRow(row: Record<string, unknown>): NarrativeClaim {
  return {
    userId: String(row.userId),
    periodType: row.periodType as NarrativePeriodType,
    periodKey: String(row.periodKey),
    generationStartedAt: row.generationStartedAt as Date,
    snapshot: snapshotFromRow(row),
  };
}

export function createDatabaseNarrativeStore(db: Database): NarrativeStore {
  return {
    async find(userId, periodType, periodKey) {
      const [row] = await db
        .select({
          status: periodNarratives.status,
          content: periodNarratives.content,
          generatedAt: periodNarratives.generatedAt,
          model: periodNarratives.model,
          lastError: periodNarratives.lastError,
        })
        .from(periodNarratives)
        .where(
          and(
            eq(periodNarratives.userId, userId),
            eq(periodNarratives.periodType, periodType),
            eq(periodNarratives.periodKey, periodKey)
          )
        )
        .limit(1);
      return row ?? null;
    },

    async acquireManual({ userId, periodType, periodKey, now }) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 1))`);
        const snapshot = await tx.execute<Record<string, unknown>>(sql`
          SELECT s.coding, s.location, s.health, s.spending, s.assets,
            ${narrativeInputHashSql} AS "inputHash"
          FROM period_snapshots s
          WHERE s.user_id = ${userId} AND s.period_type = ${periodType}
            AND s.period_key = ${periodKey}
            AND s.status = 'ready' AND s.finalized_at IS NOT NULL
          FOR SHARE
        `);
        const snapshotRow = snapshot.rows[0];
        if (!snapshotRow) return { status: "not_ready" } as const;

        const existing = await tx.execute<{
          status: PeriodNarrativeStatus;
          leaseExpiresAt: Date | null;
          generatedAt: Date | null;
        }>(sql`
          SELECT status, lease_expires_at AS "leaseExpiresAt", generated_at AS "generatedAt"
          FROM period_narratives
          WHERE user_id = ${userId} AND period_type = ${periodType} AND period_key = ${periodKey}
          FOR UPDATE
        `);
        const row = existing.rows[0];
        if (row?.status === "generating" && row.leaseExpiresAt && row.leaseExpiresAt > now) {
          return { status: "concurrent" } as const;
        }
        const latestForUser = await tx.execute<{ generatedAt: Date | null }>(sql`
          SELECT max(COALESCE(generated_at, generation_started_at)) AS "generatedAt"
          FROM period_narratives
          WHERE user_id = ${userId}
        `);
        const latestGeneratedAt = latestForUser.rows[0]?.generatedAt;
        if (
          latestGeneratedAt &&
          latestGeneratedAt > new Date(now.getTime() - NARRATIVE_MANUAL_COOLDOWN_MS)
        ) {
          return { status: "too_frequent" } as const;
        }

        const leaseExpiresAt = new Date(now.getTime() + NARRATIVE_LEASE_MS);
        const inputHash = (snapshotRow.inputHash as string | null | undefined) ?? null;
        await tx.execute(sql`
          INSERT INTO period_narratives (
            user_id, period_type, period_key, status, generation_started_at,
            lease_expires_at, attempt_count, input_hash, updated_at
          ) VALUES (
            ${userId}, ${periodType}, ${periodKey}, 'generating', ${now},
            ${leaseExpiresAt}, 1, ${inputHash}, ${now}
          )
          ON CONFLICT (user_id, period_type, period_key) DO UPDATE SET
            status = 'generating', generation_started_at = EXCLUDED.generation_started_at,
            lease_expires_at = EXCLUDED.lease_expires_at,
            attempt_count = period_narratives.attempt_count + 1,
            input_hash = EXCLUDED.input_hash,
            last_error = NULL, updated_at = EXCLUDED.updated_at
        `);
        return {
          status: "acquired",
          claim: {
            userId,
            periodType,
            periodKey,
            generationStartedAt: now,
            snapshot: snapshotFromRow(snapshotRow),
          },
        } as const;
      });
    },

    async claimAutoBatch(now, limit) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(1784707207)`);
        await tx.execute(sql`
          UPDATE period_narratives SET status = 'pending', generation_started_at = NULL,
            lease_expires_at = NULL, updated_at = ${now}
          WHERE status = 'generating' AND lease_expires_at <= ${now}
        `);
        await tx.execute(sql`
          INSERT INTO period_narratives (user_id, period_type, period_key, status)
          SELECT s.user_id, s.period_type, s.period_key, 'pending'
          FROM period_snapshots s
          LEFT JOIN period_narratives n ON n.user_id = s.user_id
            AND n.period_type = s.period_type AND n.period_key = s.period_key
          WHERE s.status = 'ready' AND s.finalized_at IS NOT NULL
            AND s.period_type IN ('week', 'month', 'year') AND n.id IS NULL
          ORDER BY s.finalized_at, s.period_key
          LIMIT ${limit}
          ON CONFLICT (user_id, period_type, period_key) DO NOTHING
        `);
        // Settled narratives whose finalized snapshot input changed since
        // they were last claimed (a compute-version bump that moved the
        // numbers, or a pre-0043 row with no recorded input) go back to the
        // queue with a fresh attempt budget. Content is kept so the old
        // narrative stays visible until the new one lands. `generating` rows
        // are left alone; once claimed, input_hash matches and the row is
        // not re-queued again for the same input.
        await tx.execute(sql`
          UPDATE period_narratives n SET status = 'pending', attempt_count = 0,
            last_error = NULL, updated_at = ${now}
          FROM period_snapshots s
          WHERE s.user_id = n.user_id AND s.period_type = n.period_type
            AND s.period_key = n.period_key
            AND n.status IN ('ready', 'failed')
            AND s.status = 'ready' AND s.finalized_at IS NOT NULL
            AND s.period_type IN ('week', 'month', 'year')
            AND n.input_hash IS DISTINCT FROM ${narrativeInputHashSql}
        `);

        const leaseExpiresAt = new Date(now.getTime() + NARRATIVE_LEASE_MS);
        const claimed = await tx.execute<Record<string, unknown>>(sql`
          WITH candidates AS (
            SELECT n.id
            FROM period_narratives n
            JOIN period_snapshots s ON s.user_id = n.user_id
              AND s.period_type = n.period_type AND s.period_key = n.period_key
            WHERE n.status IN ('pending', 'failed')
              AND n.attempt_count < ${NARRATIVE_MAX_ATTEMPTS}
              AND s.status = 'ready' AND s.finalized_at IS NOT NULL
              AND s.period_type IN ('week', 'month', 'year')
            ORDER BY s.finalized_at, s.period_key
            FOR UPDATE OF n SKIP LOCKED
            LIMIT ${limit}
          )
          UPDATE period_narratives n SET status = 'generating', generation_started_at = ${now},
            lease_expires_at = ${leaseExpiresAt}, attempt_count = n.attempt_count + 1,
            input_hash = ${narrativeInputHashSql}, last_error = NULL, updated_at = ${now}
          FROM candidates c, period_snapshots s
          WHERE n.id = c.id AND s.user_id = n.user_id
            AND s.period_type = n.period_type AND s.period_key = n.period_key
          RETURNING n.user_id AS "userId", n.period_type AS "periodType",
            n.period_key AS "periodKey", n.generation_started_at AS "generationStartedAt",
            s.coding, s.location, s.health, s.spending, s.assets
        `);
        return claimed.rows.map(claimFromRow);
      });
    },

    async renewLease(claim, now) {
      // Same UTC-wall-time pattern as claimAutoBatch's leaseExpiresAt: bind a
      // JS Date, never a bare `now()` — a raw SQL now() resolves against the
      // session timezone (KST here), a 9h gap from every Drizzle-written
      // timestamp column.
      const leaseExpiresAt = new Date(now.getTime() + NARRATIVE_LEASE_MS);
      const result = await db.execute(sql`
        UPDATE period_narratives SET lease_expires_at = ${leaseExpiresAt}, updated_at = ${now}
        WHERE user_id = ${claim.userId} AND period_type = ${claim.periodType}
          AND period_key = ${claim.periodKey} AND status = 'generating'
          AND generation_started_at = ${claim.generationStartedAt}
        RETURNING id
      `);
      return result.rows.length === 1;
    },

    async complete(claim, content, model, now) {
      const result = await db.execute(sql`
        UPDATE period_narratives SET status = 'ready', content = ${content}, model = ${model},
          generated_at = ${now}, generation_started_at = NULL, lease_expires_at = NULL,
          last_error = NULL, updated_at = ${now}
        WHERE user_id = ${claim.userId} AND period_type = ${claim.periodType}
          AND period_key = ${claim.periodKey} AND status = 'generating'
          AND generation_started_at = ${claim.generationStartedAt}
        RETURNING id
      `);
      return result.rows.length === 1;
    },

    async fail(claim, error, now) {
      await db.execute(sql`
        UPDATE period_narratives
        SET status = CASE WHEN content IS NULL THEN 'failed'
            WHEN attempt_count < ${NARRATIVE_MAX_ATTEMPTS} THEN 'pending' ELSE 'ready' END,
          lease_expires_at = NULL, last_error = ${error.slice(0, 2000)}, updated_at = ${now}
        WHERE user_id = ${claim.userId} AND period_type = ${claim.periodType}
          AND period_key = ${claim.periodKey} AND status = 'generating'
          AND generation_started_at = ${claim.generationStartedAt}
      `);
    },
  };
}

import Anthropic from "@anthropic-ai/sdk";
import { logger } from "@/lib/logger";

/**
 * 워크로드별 **기본** 모델. 실제 호출은 `modules/ai-models/resolve.ts`가 고른
 * 모델을 쓴다(환경변수 고정 > 일일 점검이 검증한 최신 모델 > 이 기본값).
 * 문자열에 날짜 접미사를 붙이지 않는다.
 */
export const CLAUDE_MODELS = {
  COMMIT_SUMMARY: "claude-sonnet-5-6",
  NARRATIVE: "claude-opus-5-6",
  EXPENSE_CLASSIFIER: "claude-haiku-5-5",
} as const;

export type ClaudeWorkload = keyof typeof CLAUDE_MODELS;

/** 새 모델이 코드 수정 없이 들어오므로 ID는 닫힌 유니온이 아니다. */
export type ClaudeModel = string;

export const DEFAULT_CLAUDE_MODEL: ClaudeModel = CLAUDE_MODELS.COMMIT_SUMMARY;

/**
 * 호출부가 고르는 thinking 모드. "off"는 모델마다 철자가 달라 어댑터가
 * `ClaudeModelSpec.thinkingOff`로 번역한다 — 호출부는 와이어 값을 몰라도 된다.
 */
export type ThinkingMode = "adaptive" | "off";

/**
 * thinking을 끄는 와이어 값. null이면 끌 수 없는 모델(또는 모르는 모델)이라
 * 옵션을 빼고 모델 기본값(adaptive)으로 돈다. 두 값 모두 effort high 이하에서만
 * 허용되는데, AIGenerateOptions.effort가 low|medium|high뿐이라 타입이 보장한다.
 */
export type ThinkingOffValue = "disabled" | "between_tools" | null;

export interface ClaudeModelSpec {
  id: ClaudeModel;
  thinkingOff: ThinkingOffValue;
}

// 일일 점검이 저장한 spec이 없을 때(기본값, 환경변수 고정)만 보는 표. 최신
// 모델의 값은 Models API의 capabilities에서 오므로 여기에 추가할 필요가 없다.
// 표에 없는 모델은 null — 옵션을 빼는 쪽은 어느 모델에서도 400이 아니다.
const KNOWN_THINKING_OFF: Record<string, ThinkingOffValue> = {
  "claude-sonnet-5-5": "between_tools",
  "claude-haiku-5-5": "disabled",
};

export function claudeModelSpec(id: ClaudeModel): ClaudeModelSpec {
  return { id, thinkingOff: KNOWN_THINKING_OFF[id] ?? null };
}

/**
 * thinking을 끄려던 호출이 끌 수 없는 모델로 가면 thinking이 max_tokens를 함께
 * 쓴다. 호출부의 maxTokens는 응답 몫으로 보고 이만큼을 더한다 — 그러지 않으면
 * 커밋 요약(300)처럼 작은 한도는 thinking만으로 소진돼 빈 응답이 된다.
 */
export const THINKING_HEADROOM_TOKENS = 2048;

export interface AIGenerateOptions {
  /** System prompt to set context */
  system?: string;
  /** User prompt */
  prompt: string;
  /** Maximum tokens to generate */
  maxTokens?: number;
  /** Stop sequences */
  stopSequences?: string[];
  thinking?: ThinkingMode;
  effort?: "low" | "medium" | "high";
  /** JSON Schema. 지정하면 응답이 그 스키마를 따르도록 API가 강제한다. */
  outputSchema?: Record<string, unknown>;
}

export interface AICountTokensOptions {
  /** System prompt to set context */
  system?: string;
  /** User prompt */
  prompt: string;
  /**
   * generateText와 같은 thinking 번역을 통과한다 — 계수 요청이 실제 생성
   * 요청과 다른 파라미터 조합으로 나가면 세는 값이 실제와 어긋난다.
   */
  thinking?: ThinkingMode;
}

export interface AIGenerateResult {
  content: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  // 알려진 네 값 외에는 원문 문자열을 그대로 통과시킨다(예: pause_turn,
  // model_context_window_exceeded, API가 나중에 추가할 값). `string & {}`는
  // 리터럴 자동완성을 유지하면서도 임의 문자열을 허용하는 TS 관용구다.
  stopReason: "end_turn" | "max_tokens" | "stop_sequence" | "refusal" | (string & {});
}

export class ClaudeAdapter {
  private client: Anthropic;
  private model: ClaudeModel;
  private thinkingOff: ThinkingOffValue;

  constructor(
    apiKey: string,
    model: ClaudeModel | ClaudeModelSpec = DEFAULT_CLAUDE_MODEL,
    timeoutMs = 60_000
  ) {
    // 기본 60s는 요청 한 건이 걸릴 수 있는 시간의 상한일 뿐이다 — 배치 전체
    // 소요를 보장하지 않는다. processPendingSummaries는 유저당 커밋 20건을
    // 요청 사이 sleep과 함께 순차 처리하므로, 10분 동기화 틱을 지키는 것은
    // 이 값의 역할이 아니다. thinking을 켜는 워크로드는 호출부가 더 큰 값을
    // 넘긴다.
    this.client = new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 2 });
    const spec = typeof model === "string" ? claudeModelSpec(model) : model;
    this.model = spec.id;
    this.thinkingOff = spec.thinkingOff;
  }

  /** ThinkingMode를 이 모델의 와이어 값으로 바꾼다. 끌 수 없으면 undefined(= adaptive). */
  private thinkingParam(mode: ThinkingMode | undefined): Anthropic.ThinkingConfigParam | undefined {
    if (mode === undefined) return undefined;
    if (mode === "adaptive") return { type: "adaptive" };
    return this.thinkingOff === null ? undefined : { type: this.thinkingOff };
  }

  async generateText(options: AIGenerateOptions): Promise<AIGenerateResult> {
    const { system, prompt, maxTokens = 1024, stopSequences } = options;

    const thinkingCannotBeOff = options.thinking === "off" && this.thinkingOff === null;

    const body: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: thinkingCannotBeOff ? maxTokens + THINKING_HEADROOM_TOKENS : maxTokens,
      system: system ?? undefined,
      messages: [{ role: "user", content: prompt }],
    };
    if (stopSequences?.length) body.stop_sequences = stopSequences;

    const thinking = this.thinkingParam(options.thinking);
    if (thinking) body.thinking = thinking;
    // effort와 outputSchema는 둘 다 output_config 아래 들어간다. 따로
    // `body.output_config = {...}`로 대입하면 서로를 덮어쓰므로 하나의
    // 객체에 모아 한 번만 대입한다.
    const outputConfig: Anthropic.OutputConfig = {};
    if (options.effort !== undefined) outputConfig.effort = options.effort;
    if (options.outputSchema !== undefined) {
      outputConfig.format = { type: "json_schema", schema: options.outputSchema };
    }
    if (Object.keys(outputConfig).length > 0) body.output_config = outputConfig;

    try {
      const response = await this.client.messages.create(body);

      // content[0]이 아니라 text 블록을 찾는다 — adaptive thinking이 켜진
      // 모델은 첫 블록이 thinking이라 content[0]만 읽으면 빈 문자열이 된다.
      const text =
        response.content.find(
          (block): block is Extract<typeof block, { type: "text" }> => block.type === "text"
        )?.text ?? "";

      return {
        content: text,
        usage: {
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        },
        stopReason: mapStopReason(response.stop_reason),
      };
    } catch (error) {
      logger.error("Claude API error", {
        model: this.model,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * 생성하지 않고 입력 토큰 수만 센다(`POST /v1/messages/count_tokens`).
   * generateText와 같은 thinking 번역을 통과하므로 모델이 거부하는
   * 파라미터는 여기서도 똑같이 빠진다.
   *
   * **네트워크 왕복이다.** 호출부가 호출 횟수를 직접 관리해야 하며,
   * 실패는 그대로 던진다 — 이 값 없이도 동작할 수 있는지(문자 수 폴백)는
   * 호출부가 결정할 문제이지 어댑터가 삼킬 문제가 아니다.
   */
  async countTokens(options: AICountTokensOptions): Promise<number> {
    const { system, prompt } = options;

    const body: Anthropic.MessageCountTokensParams = {
      model: this.model,
      system: system ?? undefined,
      messages: [{ role: "user", content: prompt }],
    };
    const thinking = this.thinkingParam(options.thinking);
    if (thinking) body.thinking = thinking;

    try {
      const response = await this.client.messages.countTokens(body);
      return response.input_tokens;
    } catch (error) {
      logger.error("Claude token counting error", {
        model: this.model,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}

function mapStopReason(reason: string | null): AIGenerateResult["stopReason"] {
  switch (reason) {
    case "end_turn":
      return "end_turn";
    case "max_tokens":
      return "max_tokens";
    case "stop_sequence":
      return "stop_sequence";
    case "refusal":
      return "refusal";
    default:
      // Surface the unrecognized reason instead of laundering it into
      // "end_turn" — pause_turn, model_context_window_exceeded, or anything
      // the API adds later must stay distinguishable from a clean finish.
      return reason ?? "end_turn";
  }
}

export function createClaudeAdapter(
  apiKey: string,
  model?: ClaudeModel | ClaudeModelSpec,
  timeoutMs?: number
): ClaudeAdapter {
  return new ClaudeAdapter(apiKey, model, timeoutMs);
}

/** Models API 응답 중 모델 선택에 쓰는 부분만 추린 것. */
export interface ClaudeModelListing extends ClaudeModelSpec {
  line: string | null;
  active: boolean;
  releasedAt: Date;
}

/** 이 API 키가 쓸 수 있는 모델 전체. 실패는 그대로 던진다. */
export async function listClaudeModels(apiKey: string): Promise<ClaudeModelListing[]> {
  const client = new Anthropic({ apiKey, timeout: 30_000, maxRetries: 2 });
  const models: ClaudeModelListing[] = [];
  for await (const model of client.models.list()) {
    const types = model.capabilities?.thinking.types;
    models.push({
      id: model.id,
      line: model.line,
      active: model.lifecycle === "active",
      releasedAt: new Date(model.created_at),
      thinkingOff: types?.between_tools.supported
        ? "between_tools"
        : types?.disabled.supported
          ? "disabled"
          : null,
    });
  }
  return models;
}

/** 모델 탓이 아닌 실패(네트워크, 과부하, 한도, 인증)인지. 나중에 다시 해 볼 가치가 있다. */
export function isTransientClaudeError(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionError) return true;
  if (!(error instanceof Anthropic.APIError)) return false;
  const status = error.status as number | undefined;
  return status === undefined || status >= 500 || [401, 408, 409, 429].includes(status);
}

// TZ pinned to match production containers (TZ=Asia/Seoul).
process.env.TZ = "Asia/Seoul";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createMock, countTokensMock, listMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  listMock: vi.fn(),
  countTokensMock: vi.fn(),
}));

vi.mock("@anthropic-ai/sdk", async (importOriginal) => ({
  // Extends the real client so the static error classes stay available.
  default: class extends (await importOriginal<typeof import("@anthropic-ai/sdk")>()).default {
    // biome-ignore lint/suspicious/noExplicitAny: test double for the SDK resource
    models = { list: listMock } as any;
    // biome-ignore lint/suspicious/noExplicitAny: test double for the SDK resource
    messages = { create: createMock, countTokens: countTokensMock } as any;
  },
}));

import Anthropic from "@anthropic-ai/sdk";
import { logger } from "@/lib/logger";
import {
  CLAUDE_MODELS,
  createClaudeAdapter,
  isTransientClaudeError,
  listClaudeModels,
  THINKING_HEADROOM_TOKENS,
} from "./claude";

function reply(content: unknown[], stopReason = "end_turn") {
  return {
    content,
    stop_reason: stopReason,
    usage: { input_tokens: 10, output_tokens: 20 },
  };
}

/** The request body the adapter passed to messages.create on its last call. */
function lastRequest(): Record<string, unknown> {
  return createMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

/** The request body the adapter passed to messages.countTokens on its last call. */
function lastCountRequest(): Record<string, unknown> {
  return countTokensMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

beforeEach(() => {
  createMock.mockReset();
  countTokensMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ClaudeAdapter response parsing", () => {
  it("finds the text block even when a thinking block comes first", async () => {
    // Every 5.5 model runs adaptive thinking by default, so content[0] is a
    // thinking block. Reading only content[0] yields an empty summary with no
    // error — the exact silent failure this change exists to prevent.
    createMock.mockResolvedValueOnce(
      reply([
        { type: "thinking", thinking: "internal reasoning" },
        { type: "text", text: "실제 요약" },
      ])
    );

    const result = await createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).generateText({
      prompt: "p",
    });

    expect(result.content).toBe("실제 요약");
  });

  it("returns an empty string without throwing when there is no text block", async () => {
    createMock.mockResolvedValueOnce(reply([{ type: "thinking", thinking: "only thinking" }]));

    const result = await createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).generateText({
      prompt: "p",
    });

    expect(result.content).toBe("");
  });

  it("surfaces a refusal instead of reporting it as a normal completion", async () => {
    createMock.mockResolvedValueOnce(reply([{ type: "text", text: "" }], "refusal"));

    const result = await createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).generateText({
      prompt: "p",
    });

    expect(result.stopReason).toBe("refusal");
  });

  it("surfaces an unrecognized stop reason instead of laundering it into end_turn", async () => {
    // pause_turn, model_context_window_exceeded, or any value the API adds
    // later must stay distinguishable from a clean finish — the old default
    // branch collapsed all of these into "end_turn".
    createMock.mockResolvedValueOnce(
      reply([{ type: "text", text: "ok" }], "model_context_window_exceeded")
    );

    const result = await createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).generateText({
      prompt: "p",
    });

    expect(result.stopReason).toBe("model_context_window_exceeded");
  });
});

describe("ClaudeAdapter model capabilities", () => {
  it("never sends sampling params — API 2026-10-21 rejects them on every model", async () => {
    createMock.mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));

    await createClaudeAdapter("k", CLAUDE_MODELS.EXPENSE_CLASSIFIER).generateText({
      prompt: "p",
      outputSchema: { type: "object" },
    });

    for (const key of ["temperature", "top_p", "top_k"]) {
      expect(lastRequest()).not.toHaveProperty(key);
    }
  });

  it("translates thinking 'off' to between_tools on Sonnet 5.5 — it rejects disabled with a 400", async () => {
    createMock.mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));

    await createClaudeAdapter("k", "claude-sonnet-5-5").generateText({
      prompt: "p",
      maxTokens: 300,
      thinking: "off",
      effort: "low",
    });

    // between_tools accepts no other field (display, budget_tokens, …).
    expect(lastRequest().thinking).toEqual({ type: "between_tools" });
    expect(lastRequest().output_config).toEqual({ effort: "low" });
    // Thinking really is off, so the caller's limit needs no headroom.
    expect(lastRequest().max_tokens).toBe(300);
  });

  it("translates thinking 'off' to disabled on Haiku 5.5", async () => {
    createMock.mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));

    await createClaudeAdapter("k", CLAUDE_MODELS.EXPENSE_CLASSIFIER).generateText({
      prompt: "p",
      thinking: "off",
    });

    expect(lastRequest().thinking).toEqual({ type: "disabled" });
  });

  it.each(["claude-sonnet-5-6", "claude-opus-5-6", "claude-opus-6"])(
    "omits thinking 'off' on %s and adds room for the thinking it cannot stop",
    async (model) => {
      // These models (and any model this code has never heard of) 400 on both
      // off-values. With thinking on, a 300-token limit could be spent before
      // the first word of the answer.
      createMock.mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));

      await createClaudeAdapter("k", model).generateText({
        prompt: "p",
        maxTokens: 300,
        thinking: "off",
      });

      expect(lastRequest()).not.toHaveProperty("thinking");
      expect(lastRequest().max_tokens).toBe(300 + THINKING_HEADROOM_TOKENS);
    }
  );

  it("uses the thinking value of a spec over the built-in table", async () => {
    createMock.mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));

    await createClaudeAdapter("k", {
      id: "claude-haiku-6",
      thinkingOff: "between_tools",
    }).generateText({ prompt: "p", thinking: "off" });

    expect(lastRequest().model).toBe("claude-haiku-6");
    expect(lastRequest().thinking).toEqual({ type: "between_tools" });
  });

  it("sends adaptive thinking and effort on every model", async () => {
    for (const model of Object.values(CLAUDE_MODELS)) {
      createMock.mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));

      await createClaudeAdapter("k", model).generateText({
        prompt: "p",
        thinking: "adaptive",
        effort: "medium",
      });

      expect(lastRequest().thinking).toEqual({ type: "adaptive" });
      expect(lastRequest().output_config).toEqual({ effort: "medium" });
    }
  });

  it("merges effort and outputSchema into the same output_config instead of one overwriting the other", async () => {
    // The classifier's actual path: Haiku 5.5 with effort low + structured output.
    createMock.mockResolvedValueOnce(reply([{ type: "text", text: "ok" }]));

    await createClaudeAdapter("k", CLAUDE_MODELS.EXPENSE_CLASSIFIER).generateText({
      prompt: "p",
      effort: "low",
      outputSchema: { type: "object" },
    });

    expect(lastRequest().output_config).toEqual({
      effort: "low",
      format: { type: "json_schema", schema: { type: "object" } },
    });
  });

  it("routes countTokens through the same thinking translation as generateText", async () => {
    // countTokens must not become a parallel code path with its own rules: a
    // count taken with a different parameter combination than the request it
    // is sizing is a count of something the API will never be sent.
    countTokensMock.mockResolvedValueOnce({ input_tokens: 4242 });

    const tokens = await createClaudeAdapter("k", "claude-sonnet-5-5").countTokens({
      prompt: "p",
      thinking: "off",
    });
    expect(tokens).toBe(4242);
    expect(lastCountRequest().thinking).toEqual({ type: "between_tools" });

    countTokensMock.mockResolvedValueOnce({ input_tokens: 1 });
    await createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).countTokens({
      prompt: "p",
      thinking: "off",
    });
    expect(lastCountRequest()).not.toHaveProperty("thinking");
  });
});

describe("ClaudeAdapter countTokens", () => {
  it("counts the prompt without generating, and never touches messages.create", async () => {
    countTokensMock.mockResolvedValueOnce({ input_tokens: 1234 });

    const tokens = await createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).countTokens({
      system: "sys",
      prompt: "p",
      thinking: "adaptive",
    });

    expect(tokens).toBe(1234);
    expect(createMock).not.toHaveBeenCalled();
    expect(lastCountRequest()).toEqual({
      model: CLAUDE_MODELS.NARRATIVE,
      system: "sys",
      messages: [{ role: "user", content: "p" }],
      thinking: { type: "adaptive" },
    });
  });

  it("omits system when the caller gives none", async () => {
    countTokensMock.mockResolvedValueOnce({ input_tokens: 7 });

    await createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).countTokens({ prompt: "p" });

    expect(lastCountRequest().system).toBeUndefined();
    expect(lastCountRequest()).not.toHaveProperty("thinking");
  });

  it("logs and rethrows instead of returning a fabricated count", async () => {
    // A silently-zero count would read as "this input is tiny" to every
    // caller — the opposite of the truth when the API is unreachable.
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    countTokensMock.mockRejectedValueOnce(new Error("network down"));

    await expect(
      createClaudeAdapter("k", CLAUDE_MODELS.NARRATIVE).countTokens({ prompt: "p" })
    ).rejects.toThrow("network down");
    expect(errorSpy).toHaveBeenCalledWith(
      "Claude token counting error",
      expect.objectContaining({ model: CLAUDE_MODELS.NARRATIVE, error: "network down" })
    );
  });
});

describe("listClaudeModels", () => {
  it("reads line, lifecycle, release date and the accepted thinking-off value", async () => {
    const model = (id: string, disabled: boolean, betweenTools: boolean) => ({
      id,
      line: "sonnet",
      lifecycle: "active",
      created_at: "2026-12-01T00:00:00Z",
      capabilities: {
        thinking: {
          types: {
            disabled: { supported: disabled },
            between_tools: { supported: betweenTools },
          },
        },
      },
    });
    listMock.mockReturnValueOnce(
      (async function* () {
        yield model("a", false, true);
        yield model("b", true, false);
        yield model("c", false, false);
        yield { ...model("d", true, false), lifecycle: "deprecated", capabilities: null };
      })()
    );

    const models = await listClaudeModels("k");

    expect(models.map((m) => [m.id, m.thinkingOff, m.active])).toEqual([
      ["a", "between_tools", true],
      ["b", "disabled", true],
      ["c", null, true],
      ["d", null, false],
    ]);
    expect(models[0]).toMatchObject({
      line: "sonnet",
      releasedAt: new Date("2026-12-01T00:00:00Z"),
    });
  });
});

describe("isTransientClaudeError", () => {
  const apiError = (status: number) =>
    Anthropic.APIError.generate(status, undefined, "x", new Headers());

  it.each([401, 429, 500, 529])("treats HTTP %i as unrelated to the model", (status) => {
    expect(isTransientClaudeError(apiError(status))).toBe(true);
  });

  it.each([400, 403, 404])("treats HTTP %i as the model rejecting the request", (status) => {
    expect(isTransientClaudeError(apiError(status))).toBe(false);
  });

  it("separates connection failures from bad output", () => {
    expect(isTransientClaudeError(new Anthropic.APIConnectionError({ message: "x" }))).toBe(true);
    expect(isTransientClaudeError(new Error("empty response"))).toBe(false);
  });
});

/**
 * Runs the model probes (src/modules/ai-models/probes.ts) against the live API.
 *
 *   npx tsx scripts/probe-claude-models.ts                 # newest model of each line
 *   npx tsx scripts/probe-claude-models.ts claude-opus-5-5 # one model, every workload of its line
 *
 * Sends only fixed sample data and never touches the database. Costs a few cents.
 */
import { config } from "dotenv";
import {
  CLAUDE_MODELS,
  type ClaudeWorkload,
  createClaudeAdapter,
  listClaudeModels,
} from "../src/lib/adapters/ai/claude";
import { MODEL_PROBES } from "../src/modules/ai-models/probes";
import { pickLatestModel, WORKLOADS } from "../src/modules/ai-models/refresh";

config({ path: ".env.local", quiet: true });
config({ path: ".env", quiet: true });

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required");
  const requested = process.argv[2];
  const models = await listClaudeModels(apiKey);

  for (const workload of Object.keys(WORKLOADS) as ClaudeWorkload[]) {
    const { line } = WORKLOADS[workload];
    const model = requested
      ? models.find((item) => item.id === requested && item.line === line)
      : pickLatestModel(models, line, CLAUDE_MODELS[workload]);
    if (!model) continue;
    const label = `${workload} ${model.id} (thinkingOff=${model.thinkingOff})`;
    const startedAt = Date.now();
    try {
      await MODEL_PROBES[workload](createClaudeAdapter(apiKey, model, 120_000));
      console.log(`PASS ${label} ${Date.now() - startedAt}ms`);
    } catch (error) {
      process.exitCode = 1;
      console.error(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

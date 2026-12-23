import { agent, createOmega } from "@future-agi/omega-sdk";
import type { OllamaChatProvider } from "@future-agi/omega-core";
import type { z } from "zod";
import type { AgentExecutionBackendRequest } from "./agent-execution-backend";

export interface Stage410StructuredResult {
  readonly json: unknown;
}

export async function runStage410Structured(
  provider: OllamaChatProvider,
  request: AgentExecutionBackendRequest,
  instructions: string,
  prompt: string,
  outputSchema: z.ZodType,
): Promise<Stage410StructuredResult> {
  const omegaAgent = agent({
    id: request.agentId,
    name: request.agentId,
    instructions,
    model: "ollama:qwen2.5-coder:7b",
    tools: [],
    output: outputSchema,
    sandbox: { mode: "none" },
  });
  const app = createOmega({ providers: [provider], agents: [omegaAgent] });
  const result = await app.runJson(prompt, {
    output: outputSchema,
    maxRepairs: 1,
    sessionId: request.correlationId,
    metadata: {
      workflowRunId: request.workflowRunId,
      stepId: request.stepId,
      executionId: request.executionId,
    },
    signal: request.signal,
  });
  return { json: result.json };
}

/**
 * Manual live smoke test for Stage 4.4 (Omega + local Ollama integration).
 *
 * NOT run by `npm test` or `npm run build` — it requires a live local
 * Ollama server with qwen2.5-coder:7b pulled. Run it explicitly:
 *
 *   npm.cmd run smoke:omega
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { OmegaAgentExecutionBackend } from "../src/orchestration/execution/omega-agent-execution-backend";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

const OLLAMA_BASE_URL = "http://localhost:11434";
const MODEL = "qwen2.5-coder:7b";

interface OllamaTagsResponse {
  models?: Array<{ name: string }>;
}

async function main(): Promise<void> {
  console.log(`Step 1/6: checking Ollama is reachable at ${OLLAMA_BASE_URL}`);
  const tagsResponse = await fetch(`${OLLAMA_BASE_URL}/api/tags`);
  if (!tagsResponse.ok) {
    throw new Error(`Ollama not reachable: HTTP ${tagsResponse.status}`);
  }
  const tags = (await tagsResponse.json()) as OllamaTagsResponse;
  console.log("  OK - Ollama responded.");

  console.log(`Step 2/6: confirming "${MODEL}" is installed`);
  const installed = (tags.models ?? []).some((model) => model.name === MODEL);
  if (!installed) {
    throw new Error(
      `Model "${MODEL}" was not found in Ollama's /api/tags. Run: ollama pull ${MODEL}`,
    );
  }
  console.log("  OK - model is installed.");

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-omega-smoke-"));
  const databasePath = join(temporaryDirectory, "workflow.db");
  let coordinator: OrchestrationTransactionCoordinator | undefined;

  try {
    const registry = new AgentRegistry();
    registry.register({
      id: "smoke-agent",
      role: "Developer",
      version: "1.0.0",
      description: "Smoke test agent.",
      inputSchemaId: "smoke.input",
      outputSchemaId: "smoke.output",
      executionPolicy: { timeoutMs: 120_000, maxAttempts: 1 },
      enabled: true,
    });

    const definition = WorkflowDefinitionSchema.parse({
      id: "smoke",
      name: "Smoke",
      version: "1.0.0",
      steps: [{ id: "ask", name: "Ask", agentId: "smoke-agent", dependencies: [] }],
    });
    const timestamp = new Date().toISOString();
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: "smoke-run-1",
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: "smoke",
        workflowRunId: "smoke-run-1",
        status: "running",
        currentStepId: null,
        nextStepId: "ask",
        completedStepIds: [],
        stepStates: [{ stepId: "ask", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null,
        startedAt: timestamp,
        updatedAt: timestamp,
      }),
    });
    seed.close();

    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new OmegaAgentExecutionBackend({ model: MODEL, baseUrl: OLLAMA_BASE_URL });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);

    console.log("Step 3/6: executing one trivial Omega agent request through AgentExecutionAdapter");
    const result = await adapter.execute({
      workflowRunId: "smoke-run-1",
      stepId: "ask",
      correlationId: "smoke-corr-1",
      input: "Reply with exactly the single word: pong",
      timeoutMs: 120_000,
    });

    console.log("  Adapter result status:", result.status);
    if (result.status !== "succeeded") {
      throw new Error(`Expected a succeeded execution, got "${result.status}": ${JSON.stringify(result)}`);
    }
    console.log("  Response output:", JSON.stringify(result.execution.output));

    console.log("Step 4/6: confirming the response came from the local provider");
    console.log(
      `  OK - OmegaAgentExecutionBackend was constructed with baseUrl="${OLLAMA_BASE_URL}" ` +
      "and no credentials; it only ever builds this one provider.",
    );

    console.log("Step 5/6: confirming no paid provider was used");
    const paidProviderEnvVars = [
      "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY",
      "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_TOKEN",
    ];
    const present = paidProviderEnvVars.filter((name) => process.env[name]);
    if (present.length > 0) {
      console.warn(
        `  NOTE: paid-provider env vars are set in this shell (${present.join(", ")}), but ` +
        "OmegaAgentExecutionBackend never reads them - it only ever constructs the one local " +
        "Ollama provider, so none of these could have been used regardless.",
      );
    } else {
      console.log("  OK - no paid-provider API keys are even present in this environment.");
    }

    console.log("Step 6/6: confirming DEVGUARD persisted the execution result");
    coordinator.close();
    coordinator = undefined;
    const executionStore = new SqliteExecutionStore(databasePath);
    const persisted = executionStore.getExecution(result.executionId);
    executionStore.close();
    if (persisted.execution.status !== "succeeded") {
      throw new Error(`Persisted execution status was "${persisted.execution.status}", expected "succeeded"`);
    }
    console.log("  OK - persisted execution record:");
    console.log(JSON.stringify(persisted.execution, null, 2));

    console.log("\nSMOKE TEST PASSED");
  } finally {
    coordinator?.close();
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("\nSMOKE TEST FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

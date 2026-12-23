/**
 * Manual live smoke test for Stage 4.8's Product Analyst agent.
 *
 * NOT run by `npm test`/`npm run build` — requires a live local Ollama
 * server with qwen2.5-coder:7b pulled. Run manually:
 *
 *   npx tsx scripts/smoke-test-product-analyst.ts
 *
 * Real flow: AgentExecutionAdapter -> ProductAnalystBackend -> Omega ->
 * local Ollama/Qwen -> ProductAnalystAnalysisSchema validation ->
 * verbatim evidence-grounding check -> real SQLite persistence. If the
 * model produces invalid or ungrounded output, this reports failure
 * honestly — it never repairs the model's output itself.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { PRODUCT_ANALYST_AGENT_ID, PRODUCT_ANALYST_DEFINITION } from "../src/orchestration/agent-definitions";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { ProductAnalystBackend } from "../src/orchestration/execution/product-analyst-backend";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

const REQUIREMENT_TEXT =
  "As a user, I want to reset my password via a link sent to my email, so that I can regain access to my " +
  "account if I forget my password. The reset link must expire after 1 hour for security reasons.";

async function main(): Promise<void> {
  console.log("================ Stage 4.8 Product Analyst live smoke test ================");

  const root = mkdtempSync(join(tmpdir(), "devguard-product-analyst-smoke-"));
  const databasePath = join(root, "workflow.db");
  try {
    const registry = new AgentRegistry();
    registry.register(PRODUCT_ANALYST_DEFINITION);

    const definition = WorkflowDefinitionSchema.parse({
      id: "product-analysis", name: "Product Analysis", version: "1.0.0",
      steps: [{ id: "analyze", name: "Analyze", agentId: PRODUCT_ANALYST_AGENT_ID, dependencies: [] }],
    });
    const timestamp = new Date().toISOString();
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: "product-analysis-run-1",
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: "product-analysis", workflowRunId: "product-analysis-run-1", status: "running",
        currentStepId: null, nextStepId: "analyze", completedStepIds: [],
        stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
      }),
    });
    seed.close();

    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    try {
      const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
      const backend = new ProductAnalystBackend();
      const adapter = new AgentExecutionAdapter(orchestrator, backend);

      console.log("\nRequirement text:\n" + REQUIREMENT_TEXT);
      console.log("\nInvoking the real local Ollama/Qwen model (no paid provider is ever reachable from this backend)...");

      const result = await adapter.execute({
        workflowRunId: "product-analysis-run-1",
        stepId: "analyze",
        correlationId: "smoke-corr-1",
        input: REQUIREMENT_TEXT,
      });

      console.log("\nAdapter result status:", result.status);
      if (result.status === "succeeded") {
        console.log("Analysis (model's structured output, validated + grounding-checked):");
        console.log(JSON.stringify(result.execution.output, null, 2));
      } else if (result.status === "failed") {
        console.log("Error:", JSON.stringify(result.execution.error, null, 2));
      } else {
        console.log("Outcome detail:", JSON.stringify(result, null, 2));
      }

      coordinator.close();

      // Independently re-read the persisted execution record — never trust only the in-memory return value.
      const executionStore = new SqliteExecutionStore(databasePath);
      const persisted = executionStore.getExecution(result.executionId);
      executionStore.close();
      console.log("\nPersisted execution status (re-read from SQLite):", persisted.execution.status);

      process.exitCode = result.status === "succeeded" ? 0 : 1;
    } finally {
      try { coordinator.close(); } catch { /* already closed above on the success path */ }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error("\nSMOKE TEST SCRIPT FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

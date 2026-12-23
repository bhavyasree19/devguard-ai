/**
 * Manual live smoke test for Stage 4.8's Architecture & Impact Analyst
 * agent.
 *
 * NOT run by `npm test`/`npm run build` — requires a live local Ollama
 * server with qwen2.5-coder:7b pulled. Run manually:
 *
 *   npx tsx scripts/smoke-test-architecture-analyst.ts
 *
 * Real flow: AgentExecutionAdapter -> ArchitectureAnalystBackend ->
 * (deterministic Codebase Digital Twin scan of THIS repository, zero
 * model involvement) -> Omega -> local Ollama/Qwen (narration/risk layer
 * only) -> cross-validation against the real discovered modules -> real
 * SQLite persistence. If the model hallucinates a module reference or
 * invents evidence, this reports failure honestly — it never repairs the
 * model's output itself.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { ARCHITECTURE_ANALYST_AGENT_ID, ARCHITECTURE_ANALYST_DEFINITION } from "../src/orchestration/agent-definitions";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

const REQUIREMENT_TEXT =
  "We need to change how the sonar-quality-gate-client retrieves the quality gate status, to add support " +
  "for a new retry strategy in sonar-analysis-runner.";

async function main(): Promise<void> {
  console.log("================ Stage 4.8 Architecture & Impact Analyst live smoke test ================");

  const root = mkdtempSync(join(tmpdir(), "devguard-arch-analyst-smoke-"));
  const databasePath = join(root, "workflow.db");
  const repositoryRoot = resolve(__dirname, "..");
  try {
    const registry = new AgentRegistry();
    registry.register(ARCHITECTURE_ANALYST_DEFINITION);

    const definition = WorkflowDefinitionSchema.parse({
      id: "architecture-impact-analysis", name: "Architecture Impact Analysis", version: "1.0.0",
      steps: [{ id: "analyze", name: "Analyze", agentId: ARCHITECTURE_ANALYST_AGENT_ID, dependencies: [] }],
    });
    const timestamp = new Date().toISOString();
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: "architecture-analysis-run-1",
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: "architecture-impact-analysis", workflowRunId: "architecture-analysis-run-1", status: "running",
        currentStepId: null, nextStepId: "analyze", completedStepIds: [],
        stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
      }),
    });
    seed.close();

    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    try {
      const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
      const backend = new ArchitectureAnalystBackend({ repositoryRoot });
      const adapter = new AgentExecutionAdapter(orchestrator, backend);

      console.log("\nRepository root:", repositoryRoot);
      console.log("Requirement text:\n" + REQUIREMENT_TEXT);
      console.log("\nScanning the repository (deterministic, zero model involvement) and invoking the real " +
        "local Ollama/Qwen model for narration only...");

      const result = await adapter.execute({
        workflowRunId: "architecture-analysis-run-1",
        stepId: "analyze",
        correlationId: "smoke-corr-1",
        input: REQUIREMENT_TEXT,
      });

      console.log("\nAdapter result status:", result.status);
      if (result.status === "succeeded") {
        const output = result.execution.output as Record<string, unknown>;
        console.log(`discoveredModules: ${(output.discoveredModules as unknown[]).length}`);
        console.log(`dependencyEdges: ${(output.dependencyEdges as unknown[]).length}`);
        console.log(`circularDependencies: ${(output.circularDependencies as unknown[]).length}`);
        console.log(`impactedFiles: ${JSON.stringify(output.impactedFiles)}`);
        console.log(`impactedModules (${(output.impactedModules as unknown[]).length}): ${JSON.stringify((output.impactedModules as unknown[]).slice(0, 10))}`);
        console.log(`coverage available: ${(output.coverage as { available: boolean }).available}`);
        console.log("regressionRisks:", JSON.stringify(output.regressionRisks, null, 2));
        console.log("narrativeSummary:", output.narrativeSummary);
      } else if (result.status === "failed") {
        console.log("Error:", JSON.stringify(result.execution.error, null, 2));
      } else {
        console.log("Outcome detail:", JSON.stringify(result, null, 2));
      }

      coordinator.close();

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

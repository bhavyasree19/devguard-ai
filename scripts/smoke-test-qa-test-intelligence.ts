import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { QA_TEST_INTELLIGENCE_AGENT_ID, QA_TEST_INTELLIGENCE_DEFINITION } from "../src/orchestration/agent-definitions";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { QaTestIntelligenceBackend } from "../src/orchestration/execution/qa-test-intelligence-backend";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

async function main(): Promise<void> {
  const repositoryRoot = resolve(".");
  const root = mkdtempSync(join(tmpdir(), "devguard-qa-smoke-"));
  const databasePath = join(root, "workflow.db");
  try {
    const registry = new AgentRegistry();
    registry.register(QA_TEST_INTELLIGENCE_DEFINITION);
    const definition = WorkflowDefinitionSchema.parse({
      id: "qa-smoke", name: "QA Smoke", version: "1.0.0",
      steps: [{ id: "qa", name: "QA", agentId: QA_TEST_INTELLIGENCE_AGENT_ID, dependencies: [] }],
    });
    const timestamp = new Date().toISOString();
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: "qa-smoke-run-1",
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: "qa-smoke", workflowRunId: "qa-smoke-run-1", status: "running",
        currentStepId: null, nextStepId: "qa", completedStepIds: [],
        stepStates: [{ stepId: "qa", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
      }),
    });
    seed.close();

    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new QaTestIntelligenceBackend({
      repositoryRoot,
      approvedTestIds: ["tests/unit/tools/test-runner/qa-test-runner.test.ts"],
    });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const result = await adapter.execute({
      workflowRunId: "qa-smoke-run-1",
      stepId: "qa",
      correlationId: "qa-smoke-corr-1",
      input: {
        requirementReferences: ["REQ-QA-1: controlled test execution must report actual Vitest outcomes"],
        changedFiles: ["src/tools/test-runner/qa-test-runner.ts"],
        context: "QA smoke test for the restricted process runner.",
      },
    });
    coordinator.close();

    const store = new SqliteExecutionStore(databasePath);
    const persisted = store.getExecution(result.executionId);
    store.close();
    console.log(JSON.stringify({ adapterStatus: result.status, persistedStatus: persisted.execution.status, output: result.status === "succeeded" ? result.execution.output : result.status === "failed" ? result.execution.error : null }, null, 2));
    process.exitCode = result.status === "succeeded" ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

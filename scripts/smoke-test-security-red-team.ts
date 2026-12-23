import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { SECURITY_RED_TEAM_AGENT_ID, SECURITY_RED_TEAM_DEFINITION } from "../src/orchestration/agent-definitions";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { SecurityAnalystBackend } from "../src/orchestration/execution/security-analyst-backend";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";

async function main(): Promise<void> {
  const repositoryRoot = resolve(".");
  const root = mkdtempSync(join(tmpdir(), "devguard-security-smoke-"));
  const databasePath = join(root, "workflow.db");
  try {
    const registry = new AgentRegistry();
    registry.register(SECURITY_RED_TEAM_DEFINITION);
    const definition = WorkflowDefinitionSchema.parse({
      id: "security-smoke", name: "Security Smoke", version: "1.0.0",
      steps: [{ id: "security", name: "Security", agentId: SECURITY_RED_TEAM_AGENT_ID, dependencies: [] }],
    });
    const timestamp = new Date().toISOString();
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: "security-smoke-run-1",
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: "security-smoke", workflowRunId: "security-smoke-run-1", status: "running",
        currentStepId: null, nextStepId: "security", completedStepIds: [],
        stepStates: [{ stepId: "security", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
      }),
    });
    seed.close();

    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const backend = new SecurityAnalystBackend({ repositoryRoot });
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const result = await adapter.execute({
      workflowRunId: "security-smoke-run-1",
      stepId: "security",
      correlationId: "security-smoke-corr-1",
      input: {
        scannedFilePaths: ["src/tools/test-runner/qa-test-runner.ts"],
        context: "Static read-only smoke scan of a controlled subprocess runner.",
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

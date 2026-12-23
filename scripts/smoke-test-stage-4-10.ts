import "dotenv/config";
import { mkdtempSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { registerStage410Agents } from "../src/orchestration/agent-definitions";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../src/orchestration/contracts/workflow";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { PerformanceResilienceBackend } from "../src/orchestration/execution/performance-resilience-backend";
import { CodeReviewDebateBackend } from "../src/orchestration/execution/code-review-debate-backend";
import { CicdReleaseBackend } from "../src/orchestration/execution/cicd-release-backend";
import { RecoveryDocumentationBackend } from "../src/orchestration/execution/recovery-documentation-backend";
import { EngineeringManagerBackend } from "../src/orchestration/execution/engineering-manager-backend";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";

const root = resolve(".");

async function runOne(name: string, agentId: string, input: unknown, backend: import("../src/orchestration/execution/agent-execution-backend").AgentExecutionBackend): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), `devguard-${name}-`));
  const databasePath = join(temp, "workflow.db");
  let primaryError: unknown;
  let coordinator: OrchestrationTransactionCoordinator | undefined;
  let workflowStore: SqliteWorkflowStore | undefined;
  let executionStore: SqliteExecutionStore | undefined;
  let persistedStore: SqliteExecutionStore | undefined;
  try {
    const registry = new AgentRegistry();
    registerStage410Agents(registry);
    const definition = WorkflowDefinitionSchema.parse({
      id: `${name}-smoke`, name: `${name} smoke`, version: "1.0.0",
      steps: [{ id: "smoke", name: "Smoke", agentId, dependencies: [] }],
    });
    const timestamp = new Date().toISOString();
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({
      workflowRunId: `${name}-run`,
      definition,
      state: WorkflowStateSchema.parse({
        workflowId: `${name}-smoke`, workflowRunId: `${name}-run`, status: "running",
        currentStepId: null, nextStepId: "smoke", completedStepIds: [],
        stepStates: [{ stepId: "smoke", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null, startedAt: timestamp, updatedAt: timestamp,
      }),
    });
    seed.close();
    coordinator = new OrchestrationTransactionCoordinator(databasePath);
    let adapterBackend = backend;
    if (name === "recovery" || name === "manager") {
      workflowStore = new SqliteWorkflowStore(databasePath);
      executionStore = new SqliteExecutionStore(databasePath);
      if (name === "recovery") {
        adapterBackend = new RecoveryDocumentationBackend({
          workflowStore,
          executionStore,
          recoveryReconciler: new RecoveryReconciler(coordinator, workflowStore, executionStore),
        });
      } else {
        adapterBackend = new EngineeringManagerBackend({ executionStore });
      }
    }
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const adapter = new AgentExecutionAdapter(orchestrator, adapterBackend);
    const result = await adapter.execute({
      workflowRunId: `${name}-run`, stepId: "smoke", correlationId: `${name}-corr`,
      input: input as never,
    });
    coordinator.close();
    coordinator = undefined;
    workflowStore?.close();
    workflowStore = undefined;
    executionStore?.close();
    executionStore = undefined;
    persistedStore = new SqliteExecutionStore(databasePath);
    const persisted = persistedStore.getExecution(result.executionId);
    persistedStore.close();
    persistedStore = undefined;
    console.log(JSON.stringify({
      agentId,
      adapterStatus: result.status,
      persistedStatus: persisted.execution.status,
      ...(result.status === "failed" ? { error: result.execution.error } : {}),
    }));
    if (result.status !== "succeeded" || persisted.execution.status !== "succeeded") {
      throw new Error(`${agentId} smoke did not succeed and persist`);
    }
  } catch (error) {
    primaryError = error;
  } finally {
    try { coordinator?.close(); } catch (error) { primaryError ??= error; }
    try { workflowStore?.close(); } catch (error) { primaryError ??= error; }
    try { executionStore?.close(); } catch (error) { primaryError ??= error; }
    try { persistedStore?.close(); } catch (error) { primaryError ??= error; }
    let cleanupError: unknown;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        rmSync(temp, { recursive: true, force: true });
        cleanupError = undefined;
        break;
      } catch (error) {
        cleanupError = error;
        if (attempt < 9) await delay(100 * (attempt + 1));
      }
    }
    if (cleanupError) {
      throw primaryError
        ? new AggregateError([primaryError, cleanupError], "Smoke execution and cleanup failed")
        : cleanupError;
    }
  }
  if (primaryError) throw primaryError;
}

async function main(): Promise<void> {
  const requested = process.argv[2];
  if (requested) {
    const runners: Record<string, () => Promise<void>> = {
      performance: () => runOne("performance", "performance-resilience", { scannedFiles: ["src/orchestration/execution/local-ollama.ts"] }, new PerformanceResilienceBackend({ repositoryRoot: root })),
      review: () => runOne("review", "code-review-debate", { commitOrDiffReference: "working-tree", diff: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-export const x=0;\n+export const x=1;\n" }, new CodeReviewDebateBackend({ repositoryRoot: root })),
      release: () => runOne("release", "cicd-release", { repository: "bhavyasree19", branch: "feature/devguard-ai", commitSha: "local-smoke" }, new CicdReleaseBackend({ repositoryRoot: root })),
      recovery: () => runOne("recovery", "recovery-documentation", { workflowRunId: "recovery-run" }, new RecoveryDocumentationBackend({})),
      manager: () => runOne("manager", "engineering-manager", { workflowRunId: "manager-run", agentResults: [] }, new EngineeringManagerBackend({})),
    };
    const runner = runners[requested];
    if (!runner) throw new Error(`Unknown Stage 4.10 smoke: ${requested}`);
    await runner();
    return;
  }
  await runOne("performance", "performance-resilience", {
    scannedFiles: ["src/orchestration/execution/local-ollama.ts"],
  }, new PerformanceResilienceBackend({ repositoryRoot: root }));
  await runOne("review", "code-review-debate", {
    commitOrDiffReference: "working-tree", diff: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-export const x=0;\n+export const x=1;\n",
  }, new CodeReviewDebateBackend({ repositoryRoot: root }));
  await runOne("release", "cicd-release", {
    repository: "bhavyasree19", branch: "feature/devguard-ai", commitSha: "local-smoke",
  }, new CicdReleaseBackend({ repositoryRoot: root }));
  await runOne("recovery", "recovery-documentation", {
    workflowRunId: "recovery-run",
  }, new RecoveryDocumentationBackend({}));
  await runOne("manager", "engineering-manager", {
    workflowRunId: "manager-run",
    agentResults: [{ agentId: "performance-resilience", executionId: null, status: "not_attempted", evidenceReferences: [] }],
  }, new EngineeringManagerBackend({}));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

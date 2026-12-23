/**
 * Stage 4.11.5 real process-kill demonstration.
 *
 * A parent process spawns a child that starts an agent execution through the real
 * AgentExecutionAdapter/orchestrator/SQLite stack against a FRESH database. The
 * backend is a clearly labeled deterministic test backend that never returns. Once
 * the child has persisted the running execution, the parent terminates it from the
 * outside (child.kill(), TerminateProcess on Windows: no exit handlers run), then
 * reopens the database and runs the real RecoveryReconciler.
 *
 * It touches no acceptance workflow, no retained database, and uses no model.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z, type ZodType } from "zod";
import {
  PRODUCT_ANALYST_AGENT_ID,
  registerAllDevguardAgents,
} from "../src/orchestration/agent-definitions";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
} from "../src/orchestration/contracts/workflow";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "../src/orchestration/execution/agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";

const WORKFLOW_RUN_ID = "stage-4-11-5-kill-demo";
const DEFINITION = WorkflowDefinitionSchema.parse({
  id: "stage-4-11-5-kill-demo",
  name: "Stage 4.11.5 process-kill demo",
  version: "1.0.0",
  description: "Single-step workflow for an external process-kill demonstration.",
  steps: [{ id: "killed-step", name: "Step killed mid-execution", agentId: PRODUCT_ANALYST_AGENT_ID, dependencies: [] }],
});

function build(databasePath: string) {
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  const workflowStore = new SqliteWorkflowStore(databasePath);
  const executionStore = new SqliteExecutionStore(databasePath);
  const registry = new AgentRegistry();
  registerAllDevguardAgents(registry);
  const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
  const never: AgentExecutionBackend = { execute: () => Promise.reject(new Error("unused")) };
  const adapter = new AgentExecutionAdapter(orchestrator, never);
  const recovery = new RecoveryReconciler(coordinator, workflowStore, executionStore);
  const close = () => { workflowStore.close(); executionStore.close(); coordinator.close(); };
  return { coordinator, workflowStore, executionStore, adapter, recovery, close };
}

function snapshot(databasePath: string) {
  const rt = build(databasePath);
  try {
    const wf = rt.coordinator.runInTransaction((c) => c.workflow.getWorkflowState(WORKFLOW_RUN_ID));
    const executions = rt.executionStore.listExecutionsByWorkflow(WORKFLOW_RUN_ID)
      .map(({ execution }) => ({
        executionId: execution.executionId, status: execution.status,
        attempt: execution.attempt, completedAt: execution.completedAt ?? null,
      }));
    return {
      status: wf.state.status, revision: wf.revision,
      completedStepIds: wf.state.completedStepIds, stepStates: wf.state.stepStates, executions,
    };
  } finally { rt.close(); }
}

async function runChild(databasePath: string, markerPath: string): Promise<void> {
  const rt = build(databasePath);
  // DETERMINISTIC TEST BACKEND (not a model): announces it was invoked, then never returns.
  const backend: AgentExecutionBackend = {
    execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
      writeFileSync(markerPath, JSON.stringify({ executionId: request.executionId, pid: process.pid }));
      setInterval(() => undefined, 1000);
      return new Promise<AgentExecutionBackendResult>(() => { /* never resolves */ });
    },
  };
  await rt.adapter.execute({
    workflowRunId: WORKFLOW_RUN_ID, stepId: "killed-step",
    correlationId: `${WORKFLOW_RUN_ID}:killed-step`, input: "kill demo",
  }, { backend, outputSchema: z.unknown() as ZodType });
}

async function main(): Promise<void> {
  if (process.argv[2] === "--child") {
    await runChild(process.argv[3]!, process.argv[4]!);
    return;
  }
  const root = resolve(process.cwd());
  const dir = join(root, "artifacts", "stage-4.11.5", "kill-demo");
  mkdirSync(dir, { recursive: true });
  const databasePath = join(dir, "kill-demo.sqlite");
  const markerPath = join(dir, "child-marker.json");
  if (existsSync(databasePath)) throw new Error("Refusing to overwrite an existing kill-demo database");

  const seed = build(databasePath);
  const startedAt = new Date().toISOString();
  seed.coordinator.runInTransaction((c) => {
    c.workflow.createWorkflowRun({
      workflowRunId: WORKFLOW_RUN_ID, definition: DEFINITION,
      state: WorkflowStateSchema.parse({
        workflowId: DEFINITION.id, workflowRunId: WORKFLOW_RUN_ID, status: "running",
        currentStepId: null, nextStepId: "killed-step", completedStepIds: [],
        stepStates: [{ stepId: "killed-step", status: "pending", attemptCount: 0 }],
        pendingApprovalId: null, startedAt, updatedAt: startedAt,
      }),
    });
  });
  seed.close();

  const child = spawn(process.execPath, ["--import", "tsx", resolve(root, "scripts", "run-stage-4-11-5-kill-demo.ts"), "--child", databasePath, markerPath],
    { cwd: root, windowsHide: true, stdio: "ignore" });
  const exited = new Promise<{ code: number | null; signal: string | null }>((res) => {
    child.on("exit", (code, signal) => { res({ code, signal }); });
  });

  const deadline = Date.now() + 90_000;
  while (!existsSync(markerPath)) {
    if (Date.now() > deadline) { child.kill(); throw new Error("Child never reached the backend boundary"); }
    await new Promise<void>((r) => { setTimeout(r, 200); });
  }
  const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { executionId: string; pid: number };
  const beforeKill = snapshot(databasePath);
  const killedAt = new Date().toISOString();
  const killSent = child.kill();
  const exit = await exited;

  const afterKill = snapshot(databasePath);
  const rt = build(databasePath);
  const inspection = rt.recovery.inspectRecoverableRuns().find((r) => r.workflowRunId === WORKFLOW_RUN_ID);
  const reconciliation = rt.recovery.reconcileWorkflow(WORKFLOW_RUN_ID);
  rt.close();
  const afterRecovery = snapshot(databasePath);

  const exec = afterRecovery.executions;
  const checks = {
    childReachedBackendWithRunningExecutionPersisted:
      beforeKill.executions.length === 1 && beforeKill.executions[0]!.status === "running" &&
      beforeKill.executions[0]!.executionId === marker.executionId,
    childTerminatedExternally: killSent && (exit.signal !== null || exit.code !== 0),
    executionStillRunningAfterKill: afterKill.executions[0]?.status === "running",
    noSuccessInferred: exec.every((e) => e.status === "running") && afterRecovery.completedStepIds.length === 0,
    exactlyOneExecutionNoAutomaticRetry: exec.length === 1 && exec[0]!.attempt === 1,
    reconcilerClassifiedAndLeftUnchanged: reconciliation.outcome === "unchanged",
  };
  const report = {
    stage: "4.11.5-kill-demo",
    note: "Deterministic test backend (no model). Real process, real SQLite, real orchestrator and RecoveryReconciler.",
    databasePath, workflowRunId: WORKFLOW_RUN_ID, childPid: marker.pid, killedAt,
    killMethod: "child.kill() from parent (forceful termination on Windows)",
    childExit: exit, beforeKill, afterKill,
    recovery: {
      classification: inspection?.classification ?? "missing",
      findingReasons: inspection?.findings.map((f) => f.reason) ?? [],
      outcome: reconciliation.outcome, detail: reconciliation.detail,
    },
    afterRecovery, checks, allChecksPassed: Object.values(checks).every(Boolean),
  };
  writeFileSync(join(dir, "kill-demo-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ checks, childExit: exit, classification: report.recovery.classification, outcome: report.recovery.outcome }, null, 2));
  if (!report.allChecksPassed) process.exit(1);
}

main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });

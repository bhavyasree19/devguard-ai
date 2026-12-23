import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registerAllDevguardAgents } from "../../../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";
import type { AgentExecutionBackend } from "../../../src/orchestration/execution/agent-execution-backend";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteExecutionStore } from "../../../src/orchestration/persistence/sqlite-execution-store";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import { RecoveryReconciler } from "../../../src/orchestration/recovery-reconciler";
import { WorkflowExecutionOrchestrator } from "../../../src/orchestration/workflow-execution-orchestrator";
import { FIXTURE_OVERRIDE_ID, FIXTURE_RETRY_ID, FIXTURE_RUN_ID, seedStage4114Workflow } from "./helpers/stage-4-11-4-fixture";

/**
 * Deterministic fault-injection tests over an isolated temporary SQLite
 * database seeded with the Stage 4.11.4 shape (Architecture retry completed,
 * override consumed, `interrupted-analysis` pending) through supported
 * application APIs. They simulate interruption by closing every SQLite handle
 * and rebuilding the runtime; they do NOT prove real process termination (see
 * scripts/smoke-test-pull-the-plug.ts for that). No retained artifact is needed.
 */
const RUN = FIXTURE_RUN_ID;
const OVERRIDE_ID = FIXTURE_OVERRIDE_ID;
const RETRY_ID = FIXTURE_RETRY_ID;
const STEP = "interrupted-analysis";

interface Runtime {
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly workflowStore: SqliteWorkflowStore;
  readonly executionStore: SqliteExecutionStore;
  readonly orchestrator: WorkflowExecutionOrchestrator;
  readonly adapter: AgentExecutionAdapter;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly recovery: RecoveryReconciler;
}

describe("Stage 4.11.4.4 crash boundaries over an isolated Stage 4.11.4-shaped database", () => {
  let directory: string;
  let dbPath: string;
  let runtimes: Runtime[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "devguard-4-11-4-4-"));
    dbPath = join(directory, "fixture.sqlite");
    seedStage4114Workflow(dbPath);
    runtimes = [];
  });
  afterEach(() => {
    for (const runtime of runtimes) close(runtime);
    rmSync(directory, { recursive: true, force: true });
  });

  function open(backend?: AgentExecutionBackend): Runtime {
    const coordinator = new OrchestrationTransactionCoordinator(dbPath);
    const workflowStore = new SqliteWorkflowStore(dbPath);
    const executionStore = new SqliteExecutionStore(dbPath);
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
    const fake: AgentExecutionBackend = backend ?? {
      async execute() { return { outcome: "succeeded", output: { simulated: true } }; },
    };
    const adapter = new AgentExecutionAdapter(orchestrator, fake);
    const recovery = new RecoveryReconciler(coordinator, workflowStore, executionStore);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator, adapter, coordinator,
      backends: new Map([["product-analyst", fake]]),
      recoveryReconciler: recovery,
    });
    const runtime = { coordinator, workflowStore, executionStore, orchestrator, adapter, engineering, recovery };
    runtimes.push(runtime);
    return runtime;
  }
  function close(runtime: Runtime): void {
    for (const handle of [runtime.workflowStore, runtime.executionStore, runtime.coordinator]) {
      try { handle.close(); } catch { /* already closed to simulate a restart */ }
    }
    runtimes = runtimes.filter((candidate) => candidate !== runtime);
  }
  function readDb<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  }
  const overrideRow = (): unknown => readDb((db) =>
    db.prepare("SELECT consumed, consumed_at FROM retry_override_details WHERE override_id = ?").get(OVERRIDE_ID));
  const executionCount = (): number => readDb((db) =>
    Number(db.prepare("SELECT COUNT(*) AS c FROM agent_executions WHERE workflow_run_id = ?").get(RUN)?.c));
  const priorRecords = (): unknown => readDb((db) =>
    db.prepare("SELECT execution_id, status, execution_json FROM agent_executions WHERE step_id != ? ORDER BY execution_id").all(STEP));
  const startArgs = { workflowRunId: RUN, stepId: STEP, correlationId: `${RUN}:${STEP}`, input: "requirement" };

  it("fixture: next step is interrupted-analysis, override consumed once, 3 prior executions", () => {
    const runtime = open();
    expect(runtime.engineering.inspectNextStep(RUN)).toBe(STEP);
    expect(overrideRow()).toMatchObject({ consumed: 1 });
    expect(executionCount()).toBe(3);
  });

  it("scenario 1: interruption before execution creation leaves no phantom execution and stays recoverable", () => {
    let runtime = open();
    const prior = priorRecords();
    close(runtime);
    runtime = open();
    expect(runtime.engineering.reconstruct(RUN)).toMatchObject({ status: "running", nextStepId: STEP });
    expect(runtime.recovery.reconcileWorkflow(RUN).outcome).toBe("unchanged");
    expect(executionCount()).toBe(3);
    expect(priorRecords()).toEqual(prior);
  });

  it("scenario 2: after execution creation, before backend call, the execution is recoverable and never duplicated", () => {
    let runtime = open();
    const started = runtime.orchestrator.startStepExecution(startArgs);
    close(runtime);
    runtime = open();
    const inspection = runtime.recovery.inspectRecoverableRuns().find((r) => r.workflowRunId === RUN);
    expect(inspection?.classification).toBe("resumable");
    expect(runtime.recovery.reconcileWorkflow(RUN).outcome).toBe("unchanged");
    expect(runtime.executionStore.getExecution(started.execution.executionId).execution.status).toBe("running");
    expect(executionCount()).toBe(4);
    expect(runtime.engineering.inspectNextStep(RUN)).toBeNull();
    expect(() => runtime.orchestrator.startStepExecution(startArgs)).toThrow();
    expect(executionCount()).toBe(4);
  });

  it("scenario 3: interruption during the backend call fabricates no completion", async () => {
    let invoked = false;
    let runtime = open({ execute() { invoked = true; return new Promise(() => {}); } });
    const operation = runtime.adapter.execute({ ...startArgs }, {});
    void operation.catch(() => undefined);
    expect(invoked).toBe(true);
    close(runtime);
    runtime = open();
    expect(runtime.recovery.reconcileWorkflow(RUN).outcome).toBe("unchanged");
    const row = readDb((db) => db.prepare(
      "SELECT status, execution_json FROM agent_executions WHERE step_id = ?").get(STEP));
    expect(row?.status).toBe("running");
    expect(String(row?.execution_json)).not.toContain("\"output\"");
    expect(executionCount()).toBe(4);
  });

  it("scenario 4: a backend result that was never persisted is not treated as completed", async () => {
    let runtime = open();
    const started = runtime.orchestrator.startStepExecution(startArgs);
    const controller = new AbortController();
    const returned = await ({
      async execute() { return { outcome: "succeeded" as const, output: { simulated: true } }; },
    } satisfies AgentExecutionBackend).execute({
      workflowRunId: RUN, stepId: STEP, executionId: started.execution.executionId,
      agentId: "product-analyst", correlationId: startArgs.correlationId, input: "requirement",
      signal: controller.signal,
    });
    expect(returned.outcome).toBe("succeeded");
    close(runtime);
    runtime = open();
    expect(runtime.recovery.reconcileWorkflow(RUN).outcome).toBe("unchanged");
    const persisted = runtime.executionStore.getExecution(started.execution.executionId).execution;
    expect(persisted.status).toBe("running");
    expect("output" in persisted).toBe(false);
    expect(runtime.engineering.reconstruct(RUN).completedStepIds).toEqual(["requirements", "architecture-impact"]);
  });

  it("scenario 5: after completion is persisted, reopening shows it done and it is not run again", async () => {
    let runtime = open();
    const prior = priorRecords();
    const result = await runtime.adapter.execute({ ...startArgs }, {});
    expect(result.status).toBe("succeeded");
    close(runtime);
    runtime = open();
    expect(runtime.recovery.reconcileWorkflow(RUN).outcome).toBe("unchanged");
    expect(runtime.executionStore.getExecution(result.executionId).execution.status).toBe("succeeded");
    expect(runtime.engineering.reconstruct(RUN).completedStepIds).toEqual(
      expect.arrayContaining(["requirements", "architecture-impact", STEP]));
    expect(runtime.engineering.inspectNextStep(RUN)).toBeNull();
    expect(() => runtime.orchestrator.startStepExecution(startArgs)).toThrow();
    expect(executionCount()).toBe(4);
    expect(priorRecords()).toEqual(prior);
  });

  it("scenario 6: full restart reconstructs state from SQLite and consumes no retry authorization", () => {
    let runtime = open();
    runtime.orchestrator.startStepExecution(startArgs);
    const override = overrideRow();
    close(runtime);
    runtime = open();
    close(runtime);
    runtime = open();
    expect(runtime.engineering.reconstruct(RUN).completedStepIds).toEqual(["requirements", "architecture-impact"]);
    expect(runtime.executionStore.getExecution(RETRY_ID).execution).toMatchObject({
      attempt: 2, parentExecutionId: "99eae1ef-8744-4063-b0fa-f0094097b20e", retryOverrideId: OVERRIDE_ID,
    });
    expect(overrideRow()).toEqual(override);
    expect(executionCount()).toBe(4);
  });

  it("an interrupted execution does not trigger a retry, and the consumed override cannot authorize another", () => {
    const runtime = open();
    runtime.orchestrator.startStepExecution(startArgs);
    const before = priorRecords();
    const retryWithOverride = (stepId: string): unknown => runtime.orchestrator.retryStepExecution({
      workflowRunId: RUN, stepId, correlationId: "x", remediationReason: "reuse consumed override",
      retryOverrideId: OVERRIDE_ID, input: "requirement",
    });
    expect(() => retryWithOverride("architecture-impact")).toThrow();
    expect(() => retryWithOverride(STEP)).toThrow();
    expect(() => runtime.orchestrator.retryStepExecution({
      workflowRunId: RUN, stepId: "architecture-impact", correlationId: "x",
      remediationReason: "no override", input: "requirement",
    })).toThrow();
    expect(overrideRow()).toMatchObject({ consumed: 1 });
    expect(executionCount()).toBe(4);
    expect(priorRecords()).toEqual(before);
  });

  it("a failed interrupted-analysis stays within maxAttempts 1 and cannot borrow the Architecture override", () => {
    const runtime = open();
    const started = runtime.orchestrator.startStepExecution(startArgs);
    runtime.orchestrator.failStepExecution({
      workflowRunId: RUN, stepId: STEP, executionId: started.execution.executionId,
      error: { code: "SIMULATED", message: "simulated failure for limit test" },
    });
    expect(() => runtime.orchestrator.retryStepExecution({
      workflowRunId: RUN, stepId: STEP, correlationId: "x", remediationReason: "plain retry", input: "requirement",
    })).toThrow(/retry|attempt|limit/i);
    expect(() => runtime.orchestrator.retryStepExecution({
      workflowRunId: RUN, stepId: STEP, correlationId: "x", remediationReason: "borrow override",
      retryOverrideId: OVERRIDE_ID, input: "requirement",
    })).toThrow();
    expect(overrideRow()).toMatchObject({ consumed: 1 });
    expect(executionCount()).toBe(4);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
  type WorkflowDefinition,
  type WorkflowRunId,
  type WorkflowState,
  type WorkflowStatus,
} from "../../../src/orchestration/contracts/workflow";
import {
  CorruptWorkflowStoreDataError,
  SqliteWorkflowStore,
} from "../../../src/orchestration/persistence/sqlite-store";
import {
  CorruptExecutionStoreDataError,
  SqliteExecutionStore,
} from "../../../src/orchestration/persistence/sqlite-execution-store";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { RecoveryReconciler } from "../../../src/orchestration/recovery-reconciler";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:01:00.000Z";
const T2 = "2026-01-01T00:02:00.000Z";

const definition: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  id: "delivery",
  name: "Delivery",
  version: "1.0.0",
  steps: [
    { id: "analyze", name: "Analyze", agentId: "analyst", dependencies: [] },
    { id: "verify", name: "Verify", agentId: "reviewer", dependencies: ["analyze"] },
  ],
});

function makeState(
  workflowRunId: WorkflowRunId,
  overrides: {
    status?: WorkflowStatus;
    pendingApprovalId?: string | null;
    completedAt?: string;
    stepStates: ReadonlyArray<Record<string, unknown>>;
  },
): WorkflowState {
  return WorkflowStateSchema.parse({
    workflowId: "delivery",
    workflowRunId,
    status: overrides.status ?? "running",
    currentStepId: null,
    nextStepId: null,
    completedStepIds: [],
    pendingApprovalId: overrides.pendingApprovalId ?? null,
    startedAt: T0,
    updatedAt: T0,
    ...(overrides.completedAt ? { completedAt: overrides.completedAt } : {}),
    stepStates: overrides.stepStates,
  });
}

type RawExecutionStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

interface RawExecutionRow {
  executionId: string;
  workflowRunId: string;
  stepId: string;
  agentId: string;
  parentExecutionId: string | null;
  correlationId: string;
  attempt: number;
  isRetry: 0 | 1;
  status: RawExecutionStatus;
  startedAt: string | null;
  completedAt: string | null;
  output?: unknown;
  error?: { code: string; message: string };
  cancellationReason?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

function insertExecutionRow(databasePath: string, row: RawExecutionRow): void {
  const json = JSON.stringify({
    executionId: row.executionId,
    workflowRunId: row.workflowRunId,
    stepId: row.stepId,
    agentId: row.agentId,
    ...(row.parentExecutionId ? { parentExecutionId: row.parentExecutionId } : {}),
    correlationId: row.correlationId,
    attempt: row.attempt,
    isRetry: row.isRetry === 1,
    status: row.status,
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.completedAt ? { completedAt: row.completedAt } : {}),
    input: {},
    ...(row.output !== undefined ? { output: row.output } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.cancellationReason ? { cancellationReason: row.cancellationReason } : {}),
  });

  const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
  db.prepare(`
    INSERT INTO agent_executions (
      execution_id, workflow_run_id, step_id, agent_id, parent_execution_id,
      correlation_id, attempt, is_retry, status, started_at, completed_at,
      execution_json, revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.executionId,
    row.workflowRunId,
    row.stepId,
    row.agentId,
    row.parentExecutionId,
    row.correlationId,
    row.attempt,
    row.isRetry,
    row.status,
    row.startedAt,
    row.completedAt,
    json,
    row.revision,
    row.createdAt,
    row.updatedAt,
  );
  db.close();
}

function dbSnapshot(databasePath: string) {
  const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
  const snapshot = {
    workflowRuns: db.prepare("SELECT * FROM workflow_runs ORDER BY workflow_run_id").all(),
    workflowEvents: db.prepare(
      "SELECT * FROM workflow_events ORDER BY workflow_run_id, sequence",
    ).all(),
    workflowCheckpoints: db.prepare(
      "SELECT * FROM workflow_checkpoints ORDER BY workflow_run_id, version",
    ).all(),
    agentExecutions: db.prepare("SELECT * FROM agent_executions ORDER BY execution_id").all(),
  };
  db.close();
  return snapshot;
}

describe("RecoveryReconciler.inspectRecoverableRuns", () => {
  let temporaryDirectory: string;
  let databasePath: string;
  let openHandles: Array<{ close(): void }>;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-recovery-"));
    databasePath = join(temporaryDirectory, "nested", "workflow.db");
    openHandles = [];
  });

  afterEach(() => {
    for (const handle of openHandles) {
      try {
        handle.close();
      } catch {
        // best-effort cleanup only
      }
    }
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  function seedWorkflowRun(workflowRunId: WorkflowRunId, state: WorkflowState): void {
    const seed = new SqliteWorkflowStore(databasePath);
    seed.createWorkflowRun({ workflowRunId, definition, state });
    seed.close();
  }

  function createReconciler(): RecoveryReconciler {
    const workflowStore = new SqliteWorkflowStore(databasePath);
    const executionStore = new SqliteExecutionStore(databasePath);
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    openHandles.push(workflowStore, executionStore, coordinator);
    return new RecoveryReconciler(coordinator, workflowStore, executionStore);
  }

  it("scenario 1: step running + execution running -> resumable, low severity, nothing to fix", () => {
    const runId = "run-1";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "exec-1",
        executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "running", startedAt: T0, completedAt: null,
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("resumable");
    expect(inspection.findings).toHaveLength(1);
    expect(inspection.findings[0]).toMatchObject({
      workflowRunId: runId, stepId: "analyze", executionId: "exec-1", severity: "low",
    });
  });

  it("scenario 2: step running + execution pending -> requires-manual-intervention, high severity", () => {
    const runId = "run-2";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "exec-1",
        executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "pending", startedAt: null, completedAt: null,
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("requires-manual-intervention");
    expect(inspection.findings).toContainEqual(expect.objectContaining({
      workflowRunId: runId, stepId: "analyze", executionId: "exec-1", severity: "high",
    }));
  });

  it("scenario 3: step running + execution failed -> safely-reconcilable, no writes", () => {
    const runId = "run-3";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "exec-1",
        executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "failed", startedAt: T0, completedAt: T1,
      error: { code: "BOOM", message: "it broke" },
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const before = dbSnapshot(databasePath);
    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("safely-reconcilable");
    expect(inspection.findings[0]?.severity).toBe("medium");
    expect(dbSnapshot(databasePath)).toEqual(before);
  });

  it("scenario 4a: step running + execution succeeded with matching identity/completion -> safely-reconcilable", () => {
    const runId = "run-4a";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "exec-1",
        executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "succeeded", startedAt: T0, completedAt: T1, output: { done: true },
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("safely-reconcilable");
  });

  it("scenario 4b: step running + execution succeeded but stepId mismatches -> requires-manual-intervention", () => {
    const runId = "run-4b";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "exec-1",
        executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "verify", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "succeeded", startedAt: T0, completedAt: T1, output: { done: true },
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("requires-manual-intervention");
    expect(inspection.findings.some((f) => f.severity === "high")).toBe(true);
  });

  it("scenario 5: step references a missing execution -> requires-manual-intervention, high severity", () => {
    const runId = "run-5";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "ghost-exec",
        executionHistory: [{ executionId: "ghost-exec", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("requires-manual-intervention");
    expect(inspection.findings[0]).toMatchObject({
      workflowRunId: runId, stepId: "analyze", executionId: "ghost-exec", severity: "high",
    });
  });

  it("scenario 6: orphan executions get severity by status (pending=low, others=high)", () => {
    const runId = "run-6";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0, executionHistory: [] }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "orphan-pending", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "pending", startedAt: null, completedAt: null,
      revision: 1, createdAt: T0, updatedAt: T0,
    });
    insertExecutionRow(databasePath, {
      executionId: "orphan-failed", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: "orphan-pending", correlationId: "corr-2", attempt: 2, isRetry: 1,
      status: "failed", startedAt: T0, completedAt: T1, error: { code: "X", message: "y" },
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("requires-manual-intervention");
    const pendingFinding = inspection.findings.find((f) => f.executionId === "orphan-pending");
    const failedFinding = inspection.findings.find((f) => f.executionId === "orphan-failed");
    expect(pendingFinding?.severity).toBe("low");
    expect(failedFinding?.severity).toBe("high");
  });

  it("scenario 7: step failed + latest execution failed -> resumable, never auto-retried", () => {
    const runId = "run-7";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "failed", startedAt: T0, completedAt: T1,
        errorSummary: "boom", attemptCount: 1, executionId: "exec-1",
        executionHistory: [{
          executionId: "exec-1", attempt: 1, startedAt: T0, completedAt: T1, outcome: "failed",
        }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const before = dbSnapshot(databasePath);
    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("resumable");
    expect(inspection.findings.every((f) => f.severity !== "high")).toBe(true);
    expect(dbSnapshot(databasePath)).toEqual(before);
  });

  it("scenario 8: retry lineage disagreement between executionHistory and agent_executions -> requires-manual-intervention, high", () => {
    const runId = "run-8";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T1, attemptCount: 2, executionId: "exec-2",
        executionHistory: [
          { executionId: "exec-1", attempt: 1, startedAt: T0, completedAt: T1, outcome: "failed" },
          {
            executionId: "exec-2", attempt: 9, startedAt: T1, outcome: "running",
            parentExecutionId: "exec-1",
          },
        ],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
      revision: 1, createdAt: T0, updatedAt: T0,
    });
    insertExecutionRow(databasePath, {
      executionId: "exec-2", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: "exec-1", correlationId: "corr-1", attempt: 2, isRetry: 1,
      status: "running", startedAt: T1, completedAt: null,
      revision: 1, createdAt: T1, updatedAt: T1,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("requires-manual-intervention");
    expect(inspection.findings).toContainEqual(expect.objectContaining({
      workflowRunId: runId,
      executionId: "exec-2",
      severity: "high",
      reason: expect.stringContaining("Retry lineage disagreement"),
    }));
  });

  it("scenario 9: workflow awaiting approval -> awaiting-approval, no findings, never inspected further", () => {
    const runId = "run-9";
    seedWorkflowRun(runId, makeState(runId, {
      pendingApprovalId: "approval-1",
      stepStates: [{
        // Deliberately inconsistent, to prove it is never actually inspected.
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "ghost-exec",
        executionHistory: [{ executionId: "ghost-exec", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));

    const before = dbSnapshot(databasePath);
    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("awaiting-approval");
    expect(inspection.findings).toEqual([]);
    expect(dbSnapshot(databasePath)).toEqual(before);
  });

  // Not scenario 10 from the architecture review (a revision/lifecycle
  // conflict encountered while attempting a reconciliation write — that
  // can only be observed at write time and is out of scope for this
  // read-only phase). This is a separate, purely read-only step-history
  // integrity check: a step's own status disagreeing with its own latest
  // execution-history outcome.
  it("step-history integrity mismatch: step status disagrees with its own latest execution-history outcome -> requires-manual-intervention", () => {
    const runId = "run-step-history-mismatch";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "completed", startedAt: T0, completedAt: T1, attemptCount: 1,
        executionId: "exec-1",
        executionHistory: [{
          executionId: "exec-1", attempt: 1, startedAt: T0, completedAt: T1, outcome: "failed",
        }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "succeeded", startedAt: T0, completedAt: T1, output: {},
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("requires-manual-intervention");
    expect(inspection.findings).toContainEqual(expect.objectContaining({
      severity: "medium",
      reason: expect.stringContaining("disagrees with its own latest execution-history outcome"),
    }));
  });

  it("does not flag a historical (superseded) retry execution as orphaned", () => {
    const runId = "run-retry-history";
    seedWorkflowRun(runId, makeState(runId, {
      stepStates: [{
        stepId: "analyze", status: "completed", startedAt: T0, completedAt: T2, attemptCount: 2,
        executionId: "exec-2",
        executionHistory: [
          { executionId: "exec-1", attempt: 1, startedAt: T0, completedAt: T1, outcome: "failed" },
          {
            executionId: "exec-2", attempt: 2, startedAt: T1, completedAt: T2, outcome: "succeeded",
            parentExecutionId: "exec-1",
          },
        ],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
      revision: 1, createdAt: T0, updatedAt: T0,
    });
    insertExecutionRow(databasePath, {
      executionId: "exec-2", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: "exec-1", correlationId: "corr-1", attempt: 2, isRetry: 1,
      status: "succeeded", startedAt: T1, completedAt: T2, output: { done: true },
      revision: 1, createdAt: T1, updatedAt: T1,
    });

    const [inspection] = createReconciler().inspectRecoverableRuns();
    expect(inspection.classification).toBe("consistent");
    expect(inspection.findings).toEqual([]);
  });

  it("reports a run whose execution data cannot be read, without crashing inspection of other runs", () => {
    const healthyRunId = "run-healthy";
    seedWorkflowRun(healthyRunId, makeState(healthyRunId, {
      stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0, executionHistory: [] }],
    }));

    const corruptRunId = "run-corrupt";
    seedWorkflowRun(corruptRunId, makeState(corruptRunId, {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
        executionId: "exec-corrupt",
        executionHistory: [{ executionId: "exec-corrupt", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-corrupt", workflowRunId: corruptRunId, stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "running", startedAt: T0, completedAt: null,
      revision: 1, createdAt: T0, updatedAt: T0,
    });
    const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    db.prepare(
      "UPDATE agent_executions SET correlation_id = 'tampered' WHERE execution_id = 'exec-corrupt'",
    ).run();
    db.close();

    const inspections = createReconciler().inspectRecoverableRuns();
    const healthy = inspections.find((i) => i.workflowRunId === healthyRunId);
    const corrupt = inspections.find((i) => i.workflowRunId === corruptRunId);

    expect(healthy?.classification).toBe("consistent");
    expect(corrupt?.classification).toBe("requires-manual-intervention");
    expect(corrupt?.findings[0]?.severity).toBe("high");
    expect(corrupt?.findings[0]?.reason).toContain("Could not read executions");
  });

  it("never modifies any database record during inspection (full before/after snapshot)", () => {
    seedWorkflowRun("snap-1", makeState("snap-1", {
      stepStates: [{
        stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1, executionId: "exec-1",
        executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
      }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "exec-1", workflowRunId: "snap-1", stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
      status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
      revision: 1, createdAt: T0, updatedAt: T0,
    });
    seedWorkflowRun("snap-2", makeState("snap-2", {
      pendingApprovalId: "approval-1",
      stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0, executionHistory: [] }],
    }));
    seedWorkflowRun("snap-3", makeState("snap-3", {
      stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0, executionHistory: [] }],
    }));
    insertExecutionRow(databasePath, {
      executionId: "orphan-1", workflowRunId: "snap-3", stepId: "analyze", agentId: "analyst",
      parentExecutionId: null, correlationId: "corr-2", attempt: 1, isRetry: 0,
      status: "pending", startedAt: null, completedAt: null,
      revision: 1, createdAt: T0, updatedAt: T0,
    });

    const before = dbSnapshot(databasePath);
    const inspections = createReconciler().inspectRecoverableRuns();
    expect(inspections.length).toBeGreaterThanOrEqual(3);

    expect(dbSnapshot(databasePath)).toEqual(before);
  });

  describe("reconcileWorkflow", () => {
    it("reconciles a running step whose current execution validly failed", () => {
      const runId = "run-rec-failed";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1,
        error: { code: "BOOM", message: "it broke" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });
      const executionBefore = dbSnapshot(databasePath).agentExecutions;

      const reconciler = createReconciler();
      const result = reconciler.reconcileWorkflow(runId);

      expect(result).toMatchObject({
        workflowRunId: runId, stepId: "analyze", executionId: "exec-1", outcome: "recovered",
      });

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState(runId);
      expect(record.revision).toBe(2);
      const stepState = record.state.stepStates.find((s) => s.stepId === "analyze")!;
      expect(stepState.status).toBe("failed");
      expect(stepState.errorSummary).toContain("it broke");

      const events = workflowStore.getLifecycleEvents(runId, 0);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "step.failed",
        payload: { stepId: "analyze", errorCode: "BOOM", message: "it broke" },
      });
      workflowStore.close();

      // Execution records are never modified by reconciliation.
      expect(dbSnapshot(databasePath).agentExecutions).toEqual(executionBefore);
    });

    it("reconciles a running step whose current execution validly succeeded", () => {
      const runId = "run-rec-succeeded";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "succeeded", startedAt: T0, completedAt: T1, output: { result: "done" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });
      const executionBefore = dbSnapshot(databasePath).agentExecutions;

      const reconciler = createReconciler();
      const result = reconciler.reconcileWorkflow(runId);

      expect(result).toMatchObject({
        workflowRunId: runId, stepId: "analyze", executionId: "exec-1", outcome: "recovered",
      });

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState(runId);
      expect(record.revision).toBe(2);
      const stepState = record.state.stepStates.find((s) => s.stepId === "analyze")!;
      expect(stepState.status).toBe("completed");

      const events = workflowStore.getLifecycleEvents(runId, 0);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "step.completed", payload: { stepId: "analyze" } });
      workflowStore.close();

      expect(dbSnapshot(databasePath).agentExecutions).toEqual(executionBefore);
    });

    it("does not reconcile when the execution's workflow/step association is invalid", () => {
      const runId = "run-rec-mismatch";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "verify", // wrong step
        agentId: "analyst", parentExecutionId: null, correlationId: "corr-1",
        attempt: 1, isRetry: 0, status: "succeeded", startedAt: T0, completedAt: T1,
        output: { done: true }, revision: 1, createdAt: T0, updatedAt: T0,
      });
      const before = dbSnapshot(databasePath);

      const result = createReconciler().reconcileWorkflow(runId);

      expect(result.outcome).toBe("unchanged");
      expect(dbSnapshot(databasePath)).toEqual(before);
    });

    it("only acts on the step's current execution pointer, not a historical execution for the same step", () => {
      const runId = "run-rec-pointer";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T1, attemptCount: 2,
          executionId: "exec-2", // current pointer is the retry, which is still running
          executionHistory: [
            { executionId: "exec-1", attempt: 1, startedAt: T0, completedAt: T1, outcome: "failed" },
            { executionId: "exec-2", attempt: 2, startedAt: T1, outcome: "running", parentExecutionId: "exec-1" },
          ],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });
      insertExecutionRow(databasePath, {
        executionId: "exec-2", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: "exec-1", correlationId: "corr-1", attempt: 2, isRetry: 1,
        status: "running", startedAt: T1, completedAt: null,
        revision: 1, createdAt: T1, updatedAt: T1,
      });
      const before = dbSnapshot(databasePath);

      // exec-1 (historical) is failed, but the step's current pointer is
      // exec-2, which is still running: nothing should be reconciled.
      const result = createReconciler().reconcileWorkflow(runId);

      expect(result.outcome).toBe("unchanged");
      expect(dbSnapshot(databasePath)).toEqual(before);
    });

    it("propagates a corrupted execution record instead of silently reporting unchanged", () => {
      const runId = "run-rec-corrupt";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-corrupt",
          executionHistory: [{ executionId: "exec-corrupt", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-corrupt", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });
      const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      db.prepare(
        "UPDATE agent_executions SET correlation_id = 'tampered' WHERE execution_id = 'exec-corrupt'",
      ).run();
      db.close();
      const before = dbSnapshot(databasePath);

      expect(() => createReconciler().reconcileWorkflow(runId))
        .toThrow(CorruptExecutionStoreDataError);
      expect(dbSnapshot(databasePath)).toEqual(before);
    });

    it("leaves an approval-pending workflow completely untouched", () => {
      const runId = "run-rec-approval";
      seedWorkflowRun(runId, makeState(runId, {
        pendingApprovalId: "approval-1",
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });
      const before = dbSnapshot(databasePath);

      const result = createReconciler().reconcileWorkflow(runId);

      expect(result.outcome).toBe("unchanged");
      expect(dbSnapshot(databasePath)).toEqual(before);
    });

    it("leaves a running execution untouched", () => {
      const runId = "run-rec-running";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "running", startedAt: T0, completedAt: null,
        revision: 1, createdAt: T0, updatedAt: T0,
      });
      const before = dbSnapshot(databasePath);

      const result = createReconciler().reconcileWorkflow(runId);

      expect(result.outcome).toBe("unchanged");
      expect(dbSnapshot(databasePath)).toEqual(before);
    });

    it("is idempotent: a second call does not duplicate events or change state again", () => {
      const runId = "run-rec-idempotent";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });

      const reconciler = createReconciler();
      const first = reconciler.reconcileWorkflow(runId);
      expect(first.outcome).toBe("recovered");
      const afterFirst = dbSnapshot(databasePath);

      const second = reconciler.reconcileWorkflow(runId);
      expect(second.outcome).toBe("unchanged");
      expect(dbSnapshot(databasePath)).toEqual(afterFirst);

      const workflowStore = new SqliteWorkflowStore(databasePath);
      expect(workflowStore.getLifecycleEvents(runId, 0)).toHaveLength(1);
      workflowStore.close();
    });

    it("reports a lifecycle conflict and leaves every table unchanged when the workflow moved to a terminal status concurrently", () => {
      const runId = "run-rec-lifecycle-conflict";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });

      // Simulate a concurrent cancellation: the workflow moves to a
      // terminal status without touching the (now stale) step state.
      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState(runId);
      workflowStore.updateWorkflowState({
        workflowRunId: runId,
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({
          ...record.state, status: "cancelled", currentStepId: null, nextStepId: null,
          completedAt: T2,
        }),
      });
      workflowStore.close();
      const before = dbSnapshot(databasePath);

      const result = createReconciler().reconcileWorkflow(runId);

      expect(result.outcome).toBe("conflict");
      expect(result.detail.length).toBeGreaterThan(0);
      expect(dbSnapshot(databasePath)).toEqual(before);
    });

    it("reports a conflict via a chronological-timestamp rejection without writing anything", () => {
      const runId = "run-rec-timestamp-conflict";
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1, error: { code: "BOOM", message: "boom" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });

      // Bump the workflow's own updatedAt past the execution's completedAt
      // (T1) without touching step state, so the reconciler's attempted
      // repair timestamp (T1) is now chronologically stale.
      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState(runId);
      workflowStore.updateWorkflowState({
        workflowRunId: runId,
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({ ...record.state, updatedAt: T2 }),
      });
      workflowStore.close();
      const before = dbSnapshot(databasePath);

      const result = createReconciler().reconcileWorkflow(runId);

      expect(result.outcome).toBe("conflict");
      expect(dbSnapshot(databasePath)).toEqual(before);
    });
  });

  describe("reconcileAll", () => {
    function seedRecoverableFailedStep(runId: WorkflowRunId, executionId: string): void {
      seedWorkflowRun(runId, makeState(runId, {
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId,
          executionHistory: [{ executionId, attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId, workflowRunId: runId, stepId: "analyze", agentId: "analyst",
        parentExecutionId: null, correlationId: "corr-1", attempt: 1, isRetry: 0,
        status: "failed", startedAt: T0, completedAt: T1,
        error: { code: "BOOM", message: "it broke" },
        revision: 1, createdAt: T0, updatedAt: T0,
      });
    }

    function assertCountersMatch(report: ReturnType<RecoveryReconciler["reconcileAll"]>): void {
      expect(report.total).toBe(report.results.length);
      expect(report.total).toBe(report.recovered + report.unchanged + report.conflicts + report.failed);
      expect(report.recovered).toBe(report.results.filter((r) => r.outcome === "recovered").length);
      expect(report.unchanged).toBe(report.results.filter((r) => r.outcome === "unchanged").length);
      expect(report.conflicts).toBe(report.results.filter((r) => r.outcome === "conflict").length);
      expect(report.failed).toBe(report.results.filter((r) => r.outcome === "failed").length);
    }

    it("recovers multiple workflows successfully in one batch", () => {
      seedRecoverableFailedStep("run-batch-1", "exec-1");
      seedRecoverableFailedStep("run-batch-2", "exec-2");

      const report = createReconciler().reconcileAll();

      assertCountersMatch(report);
      expect(report.total).toBe(2);
      expect(report.recovered).toBe(2);
      expect(report.unchanged).toBe(0);
      expect(report.conflicts).toBe(0);
      expect(report.failed).toBe(0);
      expect(report.results.map((r) => r.workflowRunId).sort()).toEqual(["run-batch-1", "run-batch-2"]);

      const workflowStore = new SqliteWorkflowStore(databasePath);
      expect(workflowStore.getWorkflowState("run-batch-1").state.stepStates[0].status).toBe("failed");
      expect(workflowStore.getWorkflowState("run-batch-2").state.stepStates[0].status).toBe("failed");
      workflowStore.close();
    });

    it("reports a mix of recovered and unchanged workflows in one batch", () => {
      seedRecoverableFailedStep("run-mix-recovered", "exec-1");
      seedWorkflowRun("run-mix-unchanged", makeState("run-mix-unchanged", {
        stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0, executionHistory: [] }],
      }));

      const report = createReconciler().reconcileAll();

      assertCountersMatch(report);
      expect(report.total).toBe(2);
      expect(report.recovered).toBe(1);
      expect(report.unchanged).toBe(1);
      const recoveredResult = report.results.find((r) => r.workflowRunId === "run-mix-recovered");
      const unchangedResult = report.results.find((r) => r.workflowRunId === "run-mix-unchanged");
      expect(recoveredResult?.outcome).toBe("recovered");
      expect(unchangedResult?.outcome).toBe("unchanged");
    });

    it("reports one workflow's conflict while continuing to recover the others", () => {
      seedRecoverableFailedStep("run-conflict-victim", "exec-conflict");
      seedRecoverableFailedStep("run-conflict-other", "exec-other");

      // Force a chronological-timestamp conflict for run-conflict-victim by
      // bumping its updatedAt past the execution's completedAt (T1),
      // without touching step state or workflow status — the run must stay
      // "running" so it remains part of the recoverable set reconcileAll()
      // discovers (cancelling it, by contrast, would remove it from
      // listRecoverableWorkflows() entirely and never reach reconcileWorkflow).
      const workflowStore = new SqliteWorkflowStore(databasePath);
      const record = workflowStore.getWorkflowState("run-conflict-victim");
      workflowStore.updateWorkflowState({
        workflowRunId: "run-conflict-victim",
        expectedRevision: record.revision,
        state: WorkflowStateSchema.parse({ ...record.state, updatedAt: T2 }),
      });
      workflowStore.close();

      const report = createReconciler().reconcileAll();

      assertCountersMatch(report);
      expect(report.total).toBe(2);
      expect(report.conflicts).toBe(1);
      expect(report.recovered).toBe(1);
      const victim = report.results.find((r) => r.workflowRunId === "run-conflict-victim");
      const other = report.results.find((r) => r.workflowRunId === "run-conflict-other");
      expect(victim?.outcome).toBe("conflict");
      expect(other?.outcome).toBe("recovered");

      const verifyStore = new SqliteWorkflowStore(databasePath);
      expect(verifyStore.getWorkflowState("run-conflict-other").state.stepStates[0].status)
        .toBe("failed");
      verifyStore.close();
    });

    it("reports one workflow's unexpected error as failed while continuing to recover the others", () => {
      seedRecoverableFailedStep("run-error-victim", "exec-corrupt");
      seedRecoverableFailedStep("run-error-other", "exec-other");

      const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      db.prepare(
        "UPDATE agent_executions SET correlation_id = 'tampered' WHERE execution_id = 'exec-corrupt'",
      ).run();
      db.close();

      const report = createReconciler().reconcileAll();

      assertCountersMatch(report);
      expect(report.total).toBe(2);
      expect(report.failed).toBe(1);
      expect(report.recovered).toBe(1);
      const victim = report.results.find((r) => r.workflowRunId === "run-error-victim");
      const other = report.results.find((r) => r.workflowRunId === "run-error-other");
      expect(victim?.outcome).toBe("failed");
      expect(victim?.detail.length).toBeGreaterThan(0);
      expect(other?.outcome).toBe("recovered");

      const verifyStore = new SqliteWorkflowStore(databasePath);
      expect(verifyStore.getWorkflowState("run-error-other").state.stepStates[0].status)
        .toBe("failed");
      verifyStore.close();
    });

    it("returns an empty report when there are no recoverable workflows", () => {
      seedWorkflowRun("run-not-recoverable", makeState("run-not-recoverable", {
        status: "completed",
        completedAt: T1,
        stepStates: [{
          stepId: "analyze", status: "completed", startedAt: T0, completedAt: T1, attemptCount: 1,
          executionHistory: [],
        }],
      }));

      const report = createReconciler().reconcileAll();

      expect(report).toEqual({
        total: 0, recovered: 0, unchanged: 0, conflicts: 0, failed: 0, results: [],
      });
    });

    it("propagates an error when discovering the recoverable set itself fails", () => {
      seedRecoverableFailedStep("run-discovery-broken", "exec-1");

      const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      db.prepare(
        "UPDATE workflow_runs SET state_json = '{not valid json' WHERE workflow_run_id = 'run-discovery-broken'",
      ).run();
      db.close();

      expect(() => createReconciler().reconcileAll()).toThrow(CorruptWorkflowStoreDataError);
    });

    it("is idempotent across repeated batch calls: no duplicated lifecycle events", () => {
      seedRecoverableFailedStep("run-repeat-1", "exec-1");
      seedRecoverableFailedStep("run-repeat-2", "exec-2");

      const reconciler = createReconciler();
      const first = reconciler.reconcileAll();
      expect(first.recovered).toBe(2);

      const afterFirst = dbSnapshot(databasePath);
      const second = reconciler.reconcileAll();
      expect(second.recovered).toBe(0);
      expect(second.unchanged).toBe(2);
      expect(dbSnapshot(databasePath)).toEqual(afterFirst);

      const workflowStore = new SqliteWorkflowStore(databasePath);
      expect(workflowStore.getLifecycleEvents("run-repeat-1", 0)).toHaveLength(1);
      expect(workflowStore.getLifecycleEvents("run-repeat-2", 0)).toHaveLength(1);
      workflowStore.close();
    });

    it("leaves approval-pending workflows untouched within a batch", () => {
      seedWorkflowRun("run-batch-approval", makeState("run-batch-approval", {
        pendingApprovalId: "approval-1",
        stepStates: [{
          stepId: "analyze", status: "running", startedAt: T0, attemptCount: 1,
          executionId: "exec-1",
          executionHistory: [{ executionId: "exec-1", attempt: 1, startedAt: T0, outcome: "running" }],
        }],
      }));
      insertExecutionRow(databasePath, {
        executionId: "exec-1", workflowRunId: "run-batch-approval", stepId: "analyze",
        agentId: "analyst", parentExecutionId: null, correlationId: "corr-1",
        attempt: 1, isRetry: 0, status: "failed", startedAt: T0, completedAt: T1,
        error: { code: "BOOM", message: "boom" }, revision: 1, createdAt: T0, updatedAt: T0,
      });
      seedRecoverableFailedStep("run-batch-normal", "exec-2");
      const before = dbSnapshot(databasePath);

      const report = createReconciler().reconcileAll();

      const approvalResult = report.results.find((r) => r.workflowRunId === "run-batch-approval");
      expect(approvalResult?.outcome).toBe("unchanged");

      const verify = dbSnapshot(databasePath);
      const approvalRunBefore = before.workflowRuns.find((r) => r.workflow_run_id === "run-batch-approval");
      const approvalRunAfter = verify.workflowRuns.find((r) => r.workflow_run_id === "run-batch-approval");
      expect(approvalRunAfter).toEqual(approvalRunBefore);
    });

    it("does not roll back an already-recovered workflow when a later workflow in the batch fails", () => {
      // listRecoverableWorkflows orders by updated_at then workflow_run_id,
      // so "run-aaa-first" is processed before the corrupted victim.
      seedRecoverableFailedStep("run-aaa-first", "exec-first");
      seedRecoverableFailedStep("run-zzz-corrupt", "exec-corrupt-2");

      const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      db.prepare(
        "UPDATE agent_executions SET correlation_id = 'tampered' WHERE execution_id = 'exec-corrupt-2'",
      ).run();
      db.close();

      const report = createReconciler().reconcileAll();

      const first = report.results.find((r) => r.workflowRunId === "run-aaa-first");
      const corrupt = report.results.find((r) => r.workflowRunId === "run-zzz-corrupt");
      expect(first?.outcome).toBe("recovered");
      expect(corrupt?.outcome).toBe("failed");

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const persisted = workflowStore.getWorkflowState("run-aaa-first");
      expect(persisted.revision).toBe(2);
      expect(persisted.state.stepStates[0].status).toBe("failed");
      workflowStore.close();
    });

    it("always reports counters that match the individual results, across a fully mixed batch", () => {
      seedRecoverableFailedStep("run-mixed-recovered", "exec-r");
      seedWorkflowRun("run-mixed-unchanged", makeState("run-mixed-unchanged", {
        stepStates: [{ stepId: "analyze", status: "pending", attemptCount: 0, executionHistory: [] }],
      }));
      seedRecoverableFailedStep("run-mixed-conflict", "exec-c");
      seedRecoverableFailedStep("run-mixed-failed", "exec-corrupt-3");

      const workflowStore = new SqliteWorkflowStore(databasePath);
      const conflictRecord = workflowStore.getWorkflowState("run-mixed-conflict");
      workflowStore.updateWorkflowState({
        workflowRunId: "run-mixed-conflict",
        expectedRevision: conflictRecord.revision,
        // Keep status "running" (so it stays in the recoverable set), but
        // bump updatedAt past the execution's completedAt to force a
        // chronological-timestamp conflict during the repair attempt.
        state: WorkflowStateSchema.parse({ ...conflictRecord.state, updatedAt: T2 }),
      });
      workflowStore.close();

      const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
      db.prepare(
        "UPDATE agent_executions SET correlation_id = 'tampered' WHERE execution_id = 'exec-corrupt-3'",
      ).run();
      db.close();

      const report = createReconciler().reconcileAll();

      assertCountersMatch(report);
      expect(report.total).toBe(4);
      expect(report.recovered).toBe(1);
      expect(report.unchanged).toBe(1);
      expect(report.conflicts).toBe(1);
      expect(report.failed).toBe(1);
    });
  });
});

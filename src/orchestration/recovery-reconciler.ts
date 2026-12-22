import type {
  WorkflowRunId,
  WorkflowState,
  WorkflowStepState,
  WorkflowStepStatus,
} from "./contracts/workflow";
import type { WorkflowEvent } from "./contracts/events";
import type { AgentExecution } from "./execution/execution-contracts";
import {
  InvalidStepTransition,
  InvalidTimestamp,
  InvalidWorkflowLifecycle,
  transitionStep,
} from "./workflow-state-machine";
import type {
  OrchestrationTransactionContext,
  OrchestrationTransactionCoordinator,
} from "./persistence/orchestration-transaction-coordinator";
import {
  DuplicateEventError,
  DuplicateLifecycleEventError,
  InvalidEventSequenceError,
  WorkflowRevisionConflictError,
  WorkflowRunNotFoundError,
  type WorkflowRunRecord,
  type WorkflowStore,
} from "./persistence/workflow-store";
import {
  ExecutionNotFoundError,
  type ExecutionStore,
  type StoredExecution,
} from "./persistence/execution-store";

export type RecoveryClassification =
  | "consistent"
  | "safely-reconcilable"
  | "resumable"
  | "awaiting-approval"
  | "requires-manual-intervention";

export type RecoverySeverity = "low" | "medium" | "high";

export interface RecoveryFinding {
  workflowRunId: WorkflowRunId;
  stepId?: string;
  executionId?: string;
  reason: string;
  severity: RecoverySeverity;
}

export interface WorkflowRunRecoveryInspection {
  workflowRunId: WorkflowRunId;
  classification: RecoveryClassification;
  findings: readonly RecoveryFinding[];
}

/**
 * - "recovered": a safe repair was verified and persisted.
 * - "unchanged": nothing needed repair, or a previously-safe anomaly no
 *   longer exists on a fresh read (idempotent no-op; also used for
 *   awaiting-approval runs, which are never touched).
 * - "conflict": the repair could not be verified or persisted because the
 *   workflow's revision or lifecycle state no longer matched what a fresh
 *   read expected — typically because something else changed it
 *   concurrently. Nothing was written.
 * - "failed": reconcileWorkflow() itself never returns this — it throws on
 *   anything unexpected, per "do not hide unexpected programming or
 *   database errors." Only reconcileAll() produces it, by catching that
 *   throw at the per-workflow boundary so one workflow's unexpected error
 *   cannot stop the rest of the batch from being processed.
 */
export type ReconciliationOutcome = "recovered" | "unchanged" | "conflict" | "failed";

export interface WorkflowRunReconciliationResult {
  workflowRunId: WorkflowRunId;
  outcome: ReconciliationOutcome;
  stepId?: string;
  executionId?: string;
  detail: string;
}

/**
 * Aggregate result of reconcileAll(). `total` always equals
 * `recovered + unchanged + conflicts + failed`, and `results.length`
 * always equals `total` — one entry per workflow run that was discovered
 * and processed, in the same order `listRecoverableWorkflows()` returned
 * them.
 */
export interface RecoveryReport {
  total: number;
  recovered: number;
  unchanged: number;
  conflicts: number;
  failed: number;
  results: readonly WorkflowRunReconciliationResult[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Ranks classifications by urgency so a run's overall result is the worst one found. */
const CLASSIFICATION_PRIORITY: Record<RecoveryClassification, number> = {
  consistent: 0,
  resumable: 1,
  "safely-reconcilable": 2,
  "requires-manual-intervention": 3,
  "awaiting-approval": 4,
};

function worseClassification(
  left: RecoveryClassification,
  right: RecoveryClassification,
): RecoveryClassification {
  return CLASSIFICATION_PRIORITY[right] > CLASSIFICATION_PRIORITY[left] ? right : left;
}

function orphanSeverity(status: AgentExecution["status"]): RecoverySeverity {
  return status === "pending" ? "low" : "high";
}

/**
 * Errors that represent "the expected revision or lifecycle state no
 * longer matches reality" — i.e. something else changed the workflow
 * concurrently, or a fresh re-check inside the repair transaction found
 * the state no longer supports the attempted transition. These are
 * reported as a typed "conflict" outcome rather than thrown. Anything else
 * (a bug, a corrupt read, an unrelated error) is deliberately NOT matched
 * here and must propagate unmodified, per "do not hide unexpected
 * programming or database errors."
 */
function isExpectedReconciliationConflict(error: unknown): boolean {
  return error instanceof WorkflowRevisionConflictError ||
    error instanceof WorkflowRunNotFoundError ||
    error instanceof InvalidEventSequenceError ||
    error instanceof DuplicateEventError ||
    error instanceof DuplicateLifecycleEventError ||
    error instanceof InvalidWorkflowLifecycle ||
    error instanceof InvalidStepTransition ||
    error instanceof InvalidTimestamp;
}

function nextEventSequence(
  ctx: OrchestrationTransactionContext,
  workflowRunId: WorkflowRunId,
): number {
  const events = ctx.workflow.getLifecycleEvents(workflowRunId, 0);
  return events.reduce((max, event) => Math.max(max, event.sequence), 0) + 1;
}

/**
 * `inspectRecoverableRuns()` is a pure, read-only cross-reference of
 * persisted workflow and execution state for every run SqliteWorkflowStore
 * already considers recoverable (running | failed | awaiting_approval). It
 * never writes anything and never calls
 * OrchestrationTransactionCoordinator.runInTransaction (a write-intent
 * BEGIN IMMEDIATE would needlessly block concurrent orchestrator writes for
 * a feature that only needs to look).
 *
 * `reconcileWorkflow(workflowRunId)` is the write path: it repairs exactly
 * two safe, narrowly-scoped anomalies (a running step whose current
 * execution already validly failed or succeeded) inside one
 * `coordinator.runInTransaction` call, re-reading and re-verifying
 * everything fresh inside that transaction — it never reuses or trusts
 * `inspectRecoverableRuns`' earlier snapshot for the repair decision.
 *
 * Note on the architecture review's scenario 10 ("revision/lifecycle
 * conflicts"): that scenario describes a CAS/transition conflict
 * encountered while attempting a reconciliation *write* — e.g. another
 * process changes a run's revision or lifecycle state between a fresh read
 * and the repair's own persist attempt. `reconcileWorkflow` handles this by
 * catching the resulting typed conflict error (see
 * `isExpectedReconciliationConflict`) and reporting a `"conflict"` outcome
 * for that run rather than treating it as a data inconsistency or letting
 * it crash the caller. It cannot be detected by the read-only inspection
 * phase at all, since it is only ever observable at write time.
 *
 * Separately, `inspectRecoverableRuns()` detects a step-history integrity
 * mismatch: a step's own `status` disagreeing with its own latest
 * `executionHistory` entry's `outcome` (see `inspectStep`). That is a
 * distinct, purely read-only self-consistency check of the WorkflowState
 * JSON and is unrelated to the scenario above — it is never referred to as
 * "scenario 10" to avoid conflating the two.
 */
export class RecoveryReconciler {
  constructor(
    private readonly coordinator: OrchestrationTransactionCoordinator,
    private readonly workflowStore: WorkflowStore,
    private readonly executionStore: ExecutionStore,
  ) {}

  inspectRecoverableRuns(): readonly WorkflowRunRecoveryInspection[] {
    return this.workflowStore.listRecoverableWorkflows().map((run) => this.inspectRun(run));
  }

  /**
   * Repairs at most one safe anomaly for the given workflow run: a running
   * step whose current execution has already validly failed or succeeded.
   * Runs entirely inside one coordinator transaction; re-reads and
   * re-verifies everything fresh before writing; never retries or
   * restarts an agent; never touches execution records; never reconciles
   * running/pending/missing/orphan executions, lineage disagreements, or
   * approval-pending workflows (those remain `"unchanged"`, to be reported
   * by `inspectRecoverableRuns()` instead). Idempotent: a second call after
   * a successful repair finds nothing left to fix and returns
   * `"unchanged"` without writing anything.
   */
  reconcileWorkflow(workflowRunId: WorkflowRunId): WorkflowRunReconciliationResult {
    try {
      return this.coordinator.runInTransaction((ctx) =>
        this.reconcileWorkflowInTransaction(workflowRunId, ctx));
    } catch (error) {
      if (isExpectedReconciliationConflict(error)) {
        return {
          workflowRunId,
          outcome: "conflict",
          detail: `Reconciliation could not be verified or persisted because the workflow's revision or lifecycle state no longer matched what a fresh read expected: ${errorMessage(error)}`,
        };
      }
      throw error;
    }
  }

  /**
   * Discovers every recoverable workflow run and calls reconcileWorkflow()
   * on each, independently, in the order listRecoverableWorkflows()
   * returns them (that order is already deterministic — updated_at then
   * workflow_run_id). Each workflow run gets exactly one coordinator
   * transaction (via reconcileWorkflow(); reconcileAll() itself never opens
   * a transaction of its own). A workflow run that throws an error
   * reconcileWorkflow() does not already turn into a `"conflict"` is
   * caught at this per-workflow boundary and recorded as `"failed"` with a
   * message-only (never a stack trace or raw error object) diagnostic, so
   * one run's unexpected failure can never stop — or roll back — any other
   * run's processing. If discovering the recoverable set itself fails,
   * that error propagates unmodified: there is no reliable list of
   * workflows to report on at all in that case.
   */
  reconcileAll(): RecoveryReport {
    const runs = this.workflowStore.listRecoverableWorkflows();

    const results: WorkflowRunReconciliationResult[] = [];
    let recovered = 0;
    let unchanged = 0;
    let conflicts = 0;
    let failed = 0;

    for (const run of runs) {
      const workflowRunId = run.state.workflowRunId;
      let result: WorkflowRunReconciliationResult;
      try {
        result = this.reconcileWorkflow(workflowRunId);
      } catch (error) {
        result = {
          workflowRunId,
          outcome: "failed",
          detail: `Unexpected error while reconciling this workflow run: ${errorMessage(error)}`,
        };
      }

      results.push(result);
      switch (result.outcome) {
        case "recovered":
          recovered += 1;
          break;
        case "unchanged":
          unchanged += 1;
          break;
        case "conflict":
          conflicts += 1;
          break;
        case "failed":
          failed += 1;
          break;
      }
    }

    return { total: results.length, recovered, unchanged, conflicts, failed, results };
  }

  private reconcileWorkflowInTransaction(
    workflowRunId: WorkflowRunId,
    ctx: OrchestrationTransactionContext,
  ): WorkflowRunReconciliationResult {
    const record = ctx.workflow.getWorkflowState(workflowRunId);

    // Never bypass human approval: never even look at this run's steps.
    if (record.state.pendingApprovalId !== null) {
      return {
        workflowRunId,
        outcome: "unchanged",
        detail: "Workflow is awaiting approval; never reconciled automatically.",
      };
    }

    for (const stepState of record.state.stepStates) {
      if (stepState.status !== "running" || !stepState.executionId) continue;

      let stored: StoredExecution;
      try {
        stored = ctx.execution.getExecution(stepState.executionId);
      } catch (error) {
        if (error instanceof ExecutionNotFoundError) continue; // not safely reconcilable; skip
        throw error;
      }

      const execution = stored.execution;
      const identityMatches = execution.workflowRunId === workflowRunId &&
        execution.stepId === stepState.stepId &&
        execution.executionId === stepState.executionId;
      if (!identityMatches) continue; // not safely reconcilable; skip

      if (execution.status === "failed") {
        return this.reconcileFailedExecution(ctx, record, stepState, execution);
      }

      if (execution.status === "succeeded") {
        const hasValidCompletion = typeof execution.completedAt === "string" &&
          execution.completedAt.trim().length > 0;
        if (!hasValidCompletion) continue; // not safely reconcilable; skip
        return this.reconcileSucceededExecution(ctx, record, stepState, execution);
      }

      // running / pending / cancelled executions are never auto-reconciled.
    }

    return { workflowRunId, outcome: "unchanged", detail: "No safely-reconcilable step found." };
  }

  private reconcileFailedExecution(
    ctx: OrchestrationTransactionContext,
    record: WorkflowRunRecord,
    stepState: WorkflowStepState,
    execution: AgentExecution,
  ): WorkflowRunReconciliationResult {
    const workflowRunId = record.state.workflowRunId;
    const completedAt = execution.completedAt;
    if (!completedAt) {
      return {
        workflowRunId,
        stepId: stepState.stepId,
        executionId: execution.executionId,
        outcome: "unchanged",
        detail: "Execution is failed but has no completedAt; cannot be safely reconciled.",
      };
    }

    const error = execution.error ??
      { code: "UNKNOWN", message: "Execution failed with no recorded error details" };

    const newState = transitionStep(
      record.definition,
      record.state,
      stepState.stepId,
      "failed",
      completedAt,
      { errorSummary: `${error.code}: ${error.message}` },
    );

    const sequence = nextEventSequence(ctx, workflowRunId);
    const event: WorkflowEvent = {
      type: "step.failed",
      eventId: `${execution.executionId}-reconciled-failed`,
      workflowId: record.definition.id,
      workflowRunId,
      sequence,
      timestamp: completedAt,
      payload: { stepId: stepState.stepId, errorCode: error.code, message: error.message },
    };

    const persisted = ctx.workflow.executeTransaction({
      workflowRunId,
      expectedRevision: record.revision,
      expectedNextSequence: sequence,
      state: newState,
      events: [event],
    });

    return {
      workflowRunId,
      stepId: stepState.stepId,
      executionId: execution.executionId,
      outcome: "recovered",
      detail: `Step "${stepState.stepId}" reconciled to failed to match execution "${execution.executionId}" (new revision ${persisted.state.revision}).`,
    };
  }

  private reconcileSucceededExecution(
    ctx: OrchestrationTransactionContext,
    record: WorkflowRunRecord,
    stepState: WorkflowStepState,
    execution: AgentExecution,
  ): WorkflowRunReconciliationResult {
    const workflowRunId = record.state.workflowRunId;
    const completedAt = execution.completedAt as string;

    const newState = transitionStep(
      record.definition,
      record.state,
      stepState.stepId,
      "completed",
      completedAt,
    );

    const sequence = nextEventSequence(ctx, workflowRunId);
    const event: WorkflowEvent = {
      type: "step.completed",
      eventId: `${execution.executionId}-reconciled-completed`,
      workflowId: record.definition.id,
      workflowRunId,
      sequence,
      timestamp: completedAt,
      payload: { stepId: stepState.stepId },
    };

    const persisted = ctx.workflow.executeTransaction({
      workflowRunId,
      expectedRevision: record.revision,
      expectedNextSequence: sequence,
      state: newState,
      events: [event],
    });

    return {
      workflowRunId,
      stepId: stepState.stepId,
      executionId: execution.executionId,
      outcome: "recovered",
      detail: `Step "${stepState.stepId}" reconciled to completed to match execution "${execution.executionId}" (new revision ${persisted.state.revision}).`,
    };
  }

  private inspectRun(run: WorkflowRunRecord): WorkflowRunRecoveryInspection {
    const workflowRunId = run.state.workflowRunId;

    // Rule: never inspect an awaiting-approval run for automatic recovery,
    // and never bypass human approval — short-circuit before touching any
    // step or execution data for this run.
    if (run.state.pendingApprovalId !== null) {
      return { workflowRunId, classification: "awaiting-approval", findings: [] };
    }

    let executions: readonly StoredExecution[];
    try {
      executions = this.executionStore.listExecutionsByWorkflow(workflowRunId);
    } catch (error) {
      // A single corrupted/unreadable execution row must not crash
      // inspection of every other recoverable run.
      return {
        workflowRunId,
        classification: "requires-manual-intervention",
        findings: [{
          workflowRunId,
          reason: `Could not read executions for this workflow run: ${errorMessage(error)}`,
          severity: "high",
        }],
      };
    }

    const executionsById = new Map(
      executions.map((stored) => [stored.execution.executionId, stored] as const),
    );

    const findings: RecoveryFinding[] = [];
    let classification: RecoveryClassification = "consistent";
    const record = (finding: RecoveryFinding, stepClassification: RecoveryClassification): void => {
      findings.push(finding);
      classification = worseClassification(classification, stepClassification);
    };

    for (const stepState of run.state.stepStates) {
      this.inspectStep(workflowRunId, stepState, executionsById, record);
    }

    this.inspectOrphanExecutions(workflowRunId, run.state, executions, record);
    this.inspectRetryLineage(workflowRunId, run.state, executionsById, record);

    return { workflowRunId, classification, findings };
  }

  /** Scenarios 1–5 and 7, plus the step-history integrity check below. */
  private inspectStep(
    workflowRunId: WorkflowRunId,
    stepState: WorkflowStepState,
    executionsById: ReadonlyMap<string, StoredExecution>,
    record: (finding: RecoveryFinding, classification: RecoveryClassification) => void,
  ): void {
    const latestEntry = stepState.executionHistory.at(-1);

    // Step-history integrity check (not one of the ten architecture-review
    // scenarios): the step's own status must agree with its own latest
    // execution-history outcome — a self-consistency check of the
    // WorkflowState JSON alone, independent of the execution store.
    if (latestEntry) {
      const expectedOutcomeForStatus: Partial<Record<WorkflowStepStatus, typeof latestEntry.outcome>> = {
        running: "running",
        completed: "succeeded",
        failed: "failed",
        cancelled: "cancelled",
      };
      const expected = expectedOutcomeForStatus[stepState.status];
      if (expected && latestEntry.outcome !== expected) {
        record({
          workflowRunId,
          stepId: stepState.stepId,
          executionId: latestEntry.executionId,
          reason: `Step status "${stepState.status}" disagrees with its own latest execution-history outcome "${latestEntry.outcome}"`,
          severity: stepState.status === "running" ? "high" : "medium",
        }, "requires-manual-intervention");
      }
    }

    if (stepState.status === "running") {
      this.inspectRunningStep(workflowRunId, stepState, executionsById, record);
      return;
    }

    if (stepState.status === "failed") {
      this.inspectFailedStep(workflowRunId, stepState, executionsById, record);
    }
  }

  private inspectRunningStep(
    workflowRunId: WorkflowRunId,
    stepState: WorkflowStepState,
    executionsById: ReadonlyMap<string, StoredExecution>,
    record: (finding: RecoveryFinding, classification: RecoveryClassification) => void,
  ): void {
    if (!stepState.executionId) {
      record({
        workflowRunId,
        stepId: stepState.stepId,
        reason: 'Step is "running" but has no executionId recorded',
        severity: "high",
      }, "requires-manual-intervention");
      return;
    }

    const stored = executionsById.get(stepState.executionId);
    if (!stored) {
      // Scenario 5: workflow step references a missing execution.
      record({
        workflowRunId,
        stepId: stepState.stepId,
        executionId: stepState.executionId,
        reason: `Step references execution "${stepState.executionId}", which does not exist`,
        severity: "high",
      }, "requires-manual-intervention");
      return;
    }

    const execution = stored.execution;
    switch (execution.status) {
      case "running":
        // Scenario 1: both running. Liveness cannot be known from
        // persisted state alone — never guess, never change anything.
        record({
          workflowRunId,
          stepId: stepState.stepId,
          executionId: execution.executionId,
          reason: "Step and execution are both running; liveness cannot be determined from persisted state alone",
          severity: "low",
        }, "resumable");
        return;

      case "pending":
        // Scenario 2: violates the orchestrator's own invariant
        // (create+start always happen in one transaction) — no safe
        // direction to reconcile.
        record({
          workflowRunId,
          stepId: stepState.stepId,
          executionId: execution.executionId,
          reason: "Step is running but its execution is still pending (never started)",
          severity: "high",
        }, "requires-manual-intervention");
        return;

      case "failed":
        // Scenario 3: safe to reconcile later — the failure is already
        // real, persisted evidence.
        record({
          workflowRunId,
          stepId: stepState.stepId,
          executionId: execution.executionId,
          reason: "Step is running but its execution already failed; the step can be safely reconciled to failed",
          severity: "medium",
        }, "safely-reconcilable");
        return;

      case "succeeded": {
        // Scenario 4, gated by the extra identity/completion checks.
        const identityMatches = execution.workflowRunId === workflowRunId &&
          execution.stepId === stepState.stepId &&
          execution.executionId === stepState.executionId;
        const hasValidCompletion = typeof execution.completedAt === "string" &&
          execution.completedAt.trim().length > 0;

        if (identityMatches && hasValidCompletion) {
          record({
            workflowRunId,
            stepId: stepState.stepId,
            executionId: execution.executionId,
            reason: "Step is running but its execution already succeeded; the step can be safely reconciled to completed",
            severity: "medium",
          }, "safely-reconcilable");
        } else {
          record({
            workflowRunId,
            stepId: stepState.stepId,
            executionId: execution.executionId,
            reason: "Step is running and its execution succeeded, but identity or completion data is inconsistent; this cannot be safely reconciled automatically",
            severity: "high",
          }, "requires-manual-intervention");
        }
        return;
      }

      case "cancelled":
        // Not one of the ten listed scenarios; treated conservatively as
        // requiring a human decision rather than guessed at.
        record({
          workflowRunId,
          stepId: stepState.stepId,
          executionId: execution.executionId,
          reason: "Step is running but its execution was cancelled",
          severity: "high",
        }, "requires-manual-intervention");
    }
  }

  private inspectFailedStep(
    workflowRunId: WorkflowRunId,
    stepState: WorkflowStepState,
    executionsById: ReadonlyMap<string, StoredExecution>,
    record: (finding: RecoveryFinding, classification: RecoveryClassification) => void,
  ): void {
    if (!stepState.executionId) return;

    const stored = executionsById.get(stepState.executionId);
    if (!stored) {
      record({
        workflowRunId,
        stepId: stepState.stepId,
        executionId: stepState.executionId,
        reason: `Step is failed and references execution "${stepState.executionId}", which does not exist`,
        severity: "high",
      }, "requires-manual-intervention");
      return;
    }

    if (stored.execution.status === "failed") {
      // Scenario 7: consistent, expected post-failure state. Never
      // auto-retried here — resumption is a deliberate decision outside
      // this reconciler.
      record({
        workflowRunId,
        stepId: stepState.stepId,
        executionId: stepState.executionId,
        reason: "Step and its latest execution are both failed; the step is in a consistent, resumable-by-retry state",
        severity: "low",
      }, "resumable");
    }
    // If the execution exists but isn't failed, the step/history
    // self-consistency check above already reports the disagreement.
  }

  /** Scenario 6: executions that exist but are referenced by no step, past or present. */
  private inspectOrphanExecutions(
    workflowRunId: WorkflowRunId,
    state: WorkflowState,
    executions: readonly StoredExecution[],
    record: (finding: RecoveryFinding, classification: RecoveryClassification) => void,
  ): void {
    const referencedExecutionIds = new Set<string>();
    for (const stepState of state.stepStates) {
      if (stepState.executionId) referencedExecutionIds.add(stepState.executionId);
      for (const entry of stepState.executionHistory) {
        referencedExecutionIds.add(entry.executionId);
      }
    }

    for (const stored of executions) {
      const execution = stored.execution;
      if (referencedExecutionIds.has(execution.executionId)) continue;

      record({
        workflowRunId,
        stepId: execution.stepId,
        executionId: execution.executionId,
        reason: `Execution "${execution.executionId}" (status "${execution.status}") is not referenced by any step's current pointer or history`,
        severity: orphanSeverity(execution.status),
      }, "requires-manual-intervention");
    }
  }

  /** Scenario 8: executionHistory's lineage disagrees with the execution store's own lineage. */
  private inspectRetryLineage(
    workflowRunId: WorkflowRunId,
    state: WorkflowState,
    executionsById: ReadonlyMap<string, StoredExecution>,
    record: (finding: RecoveryFinding, classification: RecoveryClassification) => void,
  ): void {
    for (const stepState of state.stepStates) {
      for (const entry of stepState.executionHistory) {
        const stored = executionsById.get(entry.executionId);
        if (!stored) continue; // already reported by orphan/missing-execution checks

        const execution = stored.execution;
        const attemptAgrees = execution.attempt === entry.attempt;
        const parentAgrees = (execution.parentExecutionId ?? null) === (entry.parentExecutionId ?? null);
        if (attemptAgrees && parentAgrees) continue;

        record({
          workflowRunId,
          stepId: stepState.stepId,
          executionId: entry.executionId,
          reason: `Retry lineage disagreement: workflow history records attempt ${entry.attempt} with parent "${entry.parentExecutionId ?? "none"}", but the execution record has attempt ${execution.attempt} with parent "${execution.parentExecutionId ?? "none"}"`,
          severity: "high",
        }, "requires-manual-intervention");
      }
    }
  }
}

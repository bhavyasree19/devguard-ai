import type { ZodType } from "zod";
import type { AgentExecutionBackend } from "./execution/agent-execution-backend";
import type {
  AgentExecutionAdapter,
  AgentExecutionAdapterResult,
} from "./agent-execution-adapter";
import type {
  OrchestrationTransactionContext,
  OrchestrationTransactionCoordinator,
} from "./persistence/orchestration-transaction-coordinator";
import type { WorkflowRunId, WorkflowState } from "./contracts/workflow";
import { ENGINEERING_WORKFLOW_DEFINITION } from "./engineering-workflow";
import type { SqliteApprovalStore } from "./persistence/sqlite-approval-store";
import type { WorkflowExecutionOrchestrator } from "./workflow-execution-orchestrator";
import type { CreateWorkflowRunInput } from "./persistence/workflow-store";
import type { ExecutionJsonValue } from "./execution/execution-contracts";
import type { StoredExecution } from "./persistence/execution-store";
import type { RecoveryReconciler } from "./recovery-reconciler";
import { getReadySteps, transitionWorkflow } from "./workflow-state-machine";
import type { WorkflowEvent } from "./contracts/events";

export interface EngineeringCoordinatorOptions {
  readonly orchestrator: WorkflowExecutionOrchestrator;
  readonly adapter: AgentExecutionAdapter;
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly backends: ReadonlyMap<string, AgentExecutionBackend>;
  readonly approvalStepId?: string;
  readonly approvalRequiredStepId?: string;
  readonly approvalFactory?: (workflowRunId: WorkflowRunId, stepId: string) => string;
  readonly approvalStore?: SqliteApprovalStore;
  readonly clock?: () => string;
  readonly outputSchemas?: ReadonlyMap<string, ZodType>;
  readonly recoveryReconciler?: RecoveryReconciler;
}

export interface EngineeringCoordinatorRunInput {
  readonly workflowRunId: WorkflowRunId;
  readonly correlationId: string;
  readonly stepInputs: ReadonlyMap<string, unknown>;
  readonly approvalRequiredStepId?: string;
}

export type EngineeringCoordinatorStepResult =
  | { readonly status: "succeeded"; readonly stepId: string; readonly executionId: string }
  | { readonly status: "failed"; readonly stepId: string; readonly executionId: string }
  | { readonly status: "approval_required"; readonly stepId: string; readonly approvalId: string };

export interface EngineeringCoordinatorContinuationInput {
  readonly workflowRunId: WorkflowRunId;
  readonly correlationId: string;
  readonly inputForStep: (
    stepId: string,
    persistedExecutions: readonly StoredExecution[],
  ) => ExecutionJsonValue;
  readonly maxSteps?: number;
}

export interface EngineeringCoordinatorRetryInput {
  readonly workflowRunId: WorkflowRunId;
  readonly stepId: string;
  readonly correlationId: string;
  readonly remediationReason: string;
  readonly retryOverrideId: string;
  readonly input: ExecutionJsonValue;
  readonly timeoutMs?: number;
}

export type EngineeringCoordinatorFinalizationResult =
  | { readonly status: "finalized"; readonly completedAt: string; readonly completedStepIds: readonly string[] }
  | { readonly status: "already_completed"; readonly completedAt: string; readonly completedStepIds: readonly string[] };

export class WorkflowFinalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowFinalizationError";
  }
}

export interface EngineeringCoordinatorContinuationResult {
  readonly status: "completed" | "failed" | "blocked" | "paused";
  readonly completedStepIds: readonly string[];
  readonly nextStepId: string | null;
  readonly steps: readonly EngineeringCoordinatorStepResult[];
  readonly detail?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Thin persistent coordinator over the existing WorkflowExecutionOrchestrator
 * and AgentExecutionAdapter. It owns sequencing only; DEVGUARD's workflow
 * state machine and SQLite stores remain authoritative.
 */
export class EngineeringWorkflowCoordinator {
  constructor(private readonly options: EngineeringCoordinatorOptions) {}

  createWorkflow(input: CreateWorkflowRunInput): void {
    this.options.coordinator.runInTransaction((context) => {
      context.workflow.createWorkflowRun(input);
    });
  }

  reconstruct(workflowRunId: WorkflowRunId): {
    readonly status: string;
    readonly nextStepId: string | null;
    readonly completedStepIds: readonly string[];
  } {
    const record = this.options.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    if (record.state.status === "awaiting_approval") {
      return {
        status: "awaiting_approval",
        nextStepId: record.state.nextStepId,
        completedStepIds: record.state.completedStepIds,
      };
    }
    return {
      status: record.state.status,
      nextStepId: record.state.nextStepId,
      completedStepIds: record.state.completedStepIds,
    };
  }

  pauseForApproval(
    workflowRunId: WorkflowRunId,
    approvalId: string,
  ): void {
    this.options.coordinator.runInTransaction((context) => {
      const record = context.workflow.getWorkflowState(workflowRunId);
      context.workflow.updateWorkflowState({
        workflowRunId,
        expectedRevision: record.revision,
        state: {
          ...record.state,
          status: "awaiting_approval",
          pendingApprovalId: approvalId,
          updatedAt: this.options.clock?.() ?? new Date().toISOString(),
        },
      });
    });
  }

  requestPlanningApproval(
    workflowRunId: WorkflowRunId,
    stepId = "manager-plan",
    options: { reason?: string; requestedBy?: string; expiresAt: string },
  ): string {
    if (!this.options.approvalStore) throw new Error("Approval store is required");
    const existing = this.options.approvalStore.findByWorkflowStep(workflowRunId, stepId);
    if (existing) {
      if (existing.outcome === "pending") return existing.approvalId;
      throw new Error(`Approval already exists for "${workflowRunId}" step "${stepId}"`);
    }
    const approvalId = this.options.approvalFactory?.(workflowRunId, stepId)
      ?? `${workflowRunId}:${stepId}:approval`;
    this.options.approvalStore.request({
      approvalId,
      workflowRunId,
      stepId,
      reason: options.reason ?? "Engineering plan requires human approval",
      requestedBy: options.requestedBy ?? "engineering-manager",
      requestedAt: this.options.clock?.() ?? new Date().toISOString(),
      expiresAt: options.expiresAt,
    });
    this.pauseForApproval(workflowRunId, approvalId);
    return approvalId;
  }

  resumeAfterApproval(workflowRunId: WorkflowRunId, approvalId: string): void {
    const approval = this.options.approvalStore?.get(approvalId);
    if (!approval || approval.workflowRunId !== workflowRunId) {
      throw new Error(`Approval "${approvalId}" is not valid for workflow "${workflowRunId}"`);
    }
    if (approval.outcome !== "approved") {
      throw new Error(`Approval "${approvalId}" is ${approval.outcome}, not approved`);
    }
    this.options.coordinator.runInTransaction((context) => {
      const record = context.workflow.getWorkflowState(workflowRunId);
      if (record.state.pendingApprovalId !== approvalId) {
        throw new Error(`Workflow "${workflowRunId}" is not paused by approval "${approvalId}"`);
      }
      context.workflow.updateWorkflowState({
        workflowRunId,
        expectedRevision: record.revision,
        state: {
          ...record.state,
          status: "running",
          pendingApprovalId: null,
          updatedAt: this.options.clock?.() ?? new Date().toISOString(),
        },
      });
    });
  }

  inspectNextStep(workflowRunId: WorkflowRunId): string | null {
    const record = this.options.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
    return getReadySteps(record.definition, record.state)[0] ?? null;
  }

  async executeStep(input: {
    readonly workflowRunId: WorkflowRunId;
    readonly stepId: string;
    readonly correlationId: string;
    readonly stepInput?: unknown;
  }): Promise<EngineeringCoordinatorStepResult> {
    const record = this.options.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(input.workflowRunId));
    const step = ENGINEERING_WORKFLOW_DEFINITION.steps.find((candidate) =>
      candidate.id === input.stepId);
    if (!step) throw new Error(`Unknown engineering workflow step "${input.stepId}"`);
    if (!step.dependencies.every((dependency) =>
      record.state.completedStepIds.includes(dependency))) {
      throw new Error(`Dependencies not satisfied for step "${input.stepId}"`);
    }

    const backend = this.options.backends.get(step.agentId);
    if (!backend) throw new Error(`No backend registered for agent "${step.agentId}"`);

    if ((this.options.approvalRequiredStepId ?? this.options.approvalStepId) === input.stepId) {
      const approvalId = this.options.approvalFactory?.(input.workflowRunId, input.stepId)
        ?? `${input.workflowRunId}:${input.stepId}:approval`;
      const existing = this.options.approvalStore?.findPendingByWorkflowStep(
        input.workflowRunId,
        input.stepId,
      );
      if (existing) {
        return { status: "approval_required", stepId: input.stepId, approvalId: existing.approvalId };
      }
      return { status: "approval_required", stepId: input.stepId, approvalId };
    }

    if (record.state.status === "awaiting_approval") {
      throw new Error(`Workflow "${input.workflowRunId}" is awaiting approval`);
    }

    const result = await this.options.adapter.execute({
      workflowRunId: input.workflowRunId,
      stepId: input.stepId,
      correlationId: input.correlationId,
      input: input.stepInput as never,
    }, {
      backend,
      outputSchema: this.options.outputSchemas?.get(step.agentId),
    });
    if (result.status === "succeeded") {
      return { status: "succeeded", stepId: input.stepId, executionId: result.executionId };
    }
    if (result.status === "failed") {
      return { status: "failed", stepId: input.stepId, executionId: result.executionId };
    }
    throw new Error("Engineering workflow coordinator cannot safely classify unsupported cancellation");
  }

  async retryStep(input: EngineeringCoordinatorRetryInput): Promise<AgentExecutionAdapterResult> {
    const record = this.options.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(input.workflowRunId));
    const step = record.definition.steps.find((candidate) => candidate.id === input.stepId);
    if (!step) throw new Error(`Unknown engineering workflow step "${input.stepId}"`);
    if (record.state.status !== "running" || record.state.pendingApprovalId !== null) {
      throw new Error(`Workflow "${input.workflowRunId}" is not available for retry`);
    }
    if (!step.dependencies.every((dependency) =>
      record.state.completedStepIds.includes(dependency))) {
      throw new Error(`Dependencies not satisfied for step "${input.stepId}"`);
    }
    const stepState = record.state.stepStates.find((candidate) =>
      candidate.stepId === input.stepId);
    if (stepState?.status !== "failed") {
      throw new Error(`Step "${input.stepId}" has no failed execution to retry`);
    }

    const backend = this.options.backends.get(step.agentId);
    if (!backend) throw new Error(`No backend registered for agent "${step.agentId}"`);
    return this.options.adapter.executeRetry({
      workflowRunId: input.workflowRunId,
      stepId: input.stepId,
      correlationId: input.correlationId,
      remediationReason: input.remediationReason,
      retryOverrideId: input.retryOverrideId,
      input: input.input,
      timeoutMs: input.timeoutMs,
    }, {
      backend,
      outputSchema: this.options.outputSchemas?.get(step.agentId),
    });
  }

  async continueFromDeveloperSuccess(
    input: EngineeringCoordinatorContinuationInput,
  ): Promise<EngineeringCoordinatorContinuationResult> {
    if (input.maxSteps !== undefined &&
      (!Number.isInteger(input.maxSteps) || input.maxSteps < 1)) {
      throw new Error("maxSteps must be a positive integer");
    }

    const results: EngineeringCoordinatorStepResult[] = [];
    const maxSteps = input.maxSteps ?? Number.POSITIVE_INFINITY;
    let executedSteps = 0;

    while (true) {
      let record = this.readWorkflow(input.workflowRunId);
      if (record.state.pendingApprovalId !== null || record.state.status === "awaiting_approval") {
        return this.continuationResult("blocked", record.state, results, "Workflow is awaiting approval");
      }
      if (record.state.status === "failed" || record.state.status === "cancelled") {
        return this.continuationResult("failed", record.state, results, `Workflow is ${record.state.status}`);
      }
      if (record.state.status === "completed") {
        return this.continuationResult("completed", record.state, results);
      }
      if (record.state.status !== "running") {
        return this.continuationResult("blocked", record.state, results, `Workflow is ${record.state.status}`);
      }

      const recovery = this.reconcileInterruptedStep(input.workflowRunId, record.state);
      if (recovery) {
        if (recovery.status !== "recovered") {
          record = this.readWorkflow(input.workflowRunId);
          return this.continuationResult("blocked", record.state, results, recovery.detail);
        }
        record = this.readWorkflow(input.workflowRunId);
      }

      const failedStep = record.state.stepStates.find((stepState) => stepState.status === "failed");
      if (failedStep) {
        return this.continuationResult(
          "failed",
          record.state,
          results,
          `Step "${failedStep.stepId}" is failed and requires an explicit retry decision`,
        );
      }

      const developerState = record.state.stepStates.find((stepState) => stepState.stepId === "development");
      if (!developerState ||
        developerState.status !== "completed" ||
        !record.state.completedStepIds.includes("development") ||
        !developerState.executionId) {
        return this.continuationResult(
          "blocked",
          record.state,
          results,
          "Continuation requires a completed Developer step with a persisted execution ID",
        );
      }

      const developerExecution = this.readExecution(developerState.executionId);
      if (developerExecution.execution.status !== "succeeded" ||
        developerExecution.execution.workflowRunId !== input.workflowRunId ||
        developerExecution.execution.stepId !== "development") {
        return this.continuationResult(
          "blocked",
          record.state,
          results,
          "Persisted Developer execution does not match the completed workflow step",
        );
      }

      const nextStepId = getReadySteps(record.definition, record.state)[0] ?? null;
      if (!nextStepId) {
        const allCompleted = record.definition.steps.every((step) =>
          record.state.completedStepIds.includes(step.id));
        if (!allCompleted) {
          return this.continuationResult("blocked", record.state, results, "No eligible next step exists");
        }
        this.completeWorkflow(input.workflowRunId);
        record = this.readWorkflow(input.workflowRunId);
        return this.continuationResult("completed", record.state, results);
      }

      if (nextStepId === "qa-validation" && executedSteps === 0 &&
        !record.state.completedStepIds.includes("qa-validation")) {
        const expectedCompleted = ["requirements", "architecture-impact", "manager-plan", "development"];
        if (!expectedCompleted.every((id) => record.state.completedStepIds.includes(id))) {
          return this.continuationResult(
            "blocked",
            record.state,
            results,
            "QA continuation requires Product, Architecture, planning and Developer steps to be completed",
          );
        }
      }

      if (nextStepId === "release-validation" ||
        nextStepId === "recovery-documentation" ||
        nextStepId === "manager-final") {
        const reviewGate = this.inspectCodeReviewPrerequisite(input.workflowRunId);
        if (reviewGate) return this.continuationResult("blocked", record.state, results, reviewGate);
      }
      if (nextStepId === "release-validation") {
        const securityGate = this.inspectReleasePrerequisites(input.workflowRunId);
        if (securityGate) return this.continuationResult("blocked", record.state, results, securityGate);
      }

      const executions = this.readExecutions(input.workflowRunId);
      const stepInput = input.inputForStep(nextStepId, executions);
      const result = await this.executeStep({
        workflowRunId: input.workflowRunId,
        stepId: nextStepId,
        correlationId: `${input.correlationId}:${nextStepId}`,
        stepInput,
      });
      results.push(result);
      executedSteps += 1;

      if (result.status === "failed") {
        const failed = this.readExecution(result.executionId);
        return this.continuationResult(
          "failed",
          this.readWorkflow(input.workflowRunId).state,
          results,
          failed.execution.error
            ? `${failed.execution.error.code}: ${failed.execution.error.message}`
            : `Step "${result.stepId}" failed`,
        );
      }
      if (result.status === "approval_required") {
        return this.continuationResult(
          "blocked",
          this.readWorkflow(input.workflowRunId).state,
          results,
          `Step "${result.stepId}" requires approval "${result.approvalId}"`,
        );
      }

      if (executedSteps >= maxSteps) {
        record = this.readWorkflow(input.workflowRunId);
        const followingStep = getReadySteps(record.definition, record.state)[0] ?? null;
        if (!followingStep) continue;
        return this.continuationResult("paused", record.state, results, `Paused before "${followingStep}"`);
      }
    }
  }

  private readWorkflow(workflowRunId: WorkflowRunId) {
    return this.options.coordinator.runInTransaction((context) =>
      context.workflow.getWorkflowState(workflowRunId));
  }

  private readExecution(executionId: string): StoredExecution {
    return this.options.coordinator.runInTransaction((context) =>
      context.execution.getExecution(executionId));
  }

  private readExecutions(workflowRunId: WorkflowRunId): readonly StoredExecution[] {
    return this.options.coordinator.runInTransaction((context) =>
      context.execution.listExecutionsByWorkflow(workflowRunId));
  }

  private reconcileInterruptedStep(
    workflowRunId: WorkflowRunId,
    state: WorkflowState,
  ): { readonly status: "recovered" | "blocked"; readonly detail: string } | null {
    const runningSteps = state.stepStates.filter((stepState) => stepState.status === "running");
    if (runningSteps.length === 0) return null;
    if (runningSteps.length > 1) {
      return { status: "blocked", detail: "Multiple workflow steps are running; manual recovery is required" };
    }
    const reconciler = this.options.recoveryReconciler;
    if (!reconciler) {
      return { status: "blocked", detail: "A running step exists but no RecoveryReconciler is configured" };
    }
    const inspection = reconciler.inspectRecoverableRuns()
      .find((candidate) => candidate.workflowRunId === workflowRunId);
    if (!inspection || inspection.classification !== "safely-reconcilable") {
      return {
        status: "blocked",
        detail: inspection?.findings.map((finding) => finding.reason).join("; ") ??
          "RecoveryReconciler could not classify the running step",
      };
    }
    const outcome = reconciler.reconcileWorkflow(workflowRunId);
    if (outcome.outcome !== "recovered") {
      return { status: "blocked", detail: outcome.detail };
    }
    return { status: "recovered", detail: outcome.detail };
  }

  private inspectReleasePrerequisites(workflowRunId: WorkflowRunId): string | null {
    const executions = this.readExecutions(workflowRunId);
    const securityExecution = [...executions].reverse().find((stored) =>
      stored.execution.stepId === "security-validation");
    if (!securityExecution || securityExecution.execution.status !== "succeeded") {
      return "Release is blocked because persisted Security execution evidence is unavailable or unsuccessful";
    }
    const output = securityExecution.execution.output;
    if (!isRecord(output) || !Array.isArray(output.findings)) {
      return "Release is blocked because Security output does not contain validated findings";
    }
    const criticalConfirmed = output.findings.some((finding) =>
      isRecord(finding) &&
      finding.severity === "Critical" &&
      finding.confirmationStatus === "confirmed");
    return criticalConfirmed
      ? "Release is blocked by a confirmed Critical security finding"
      : null;
  }

  private inspectCodeReviewPrerequisite(workflowRunId: WorkflowRunId): string | null {
    const reviewExecution = [...this.readExecutions(workflowRunId)].reverse().find((stored) =>
      stored.execution.stepId === "code-review");
    if (!reviewExecution || reviewExecution.execution.status !== "succeeded") {
      return "Continuation is blocked because persisted Code Review evidence is unavailable or unsuccessful";
    }
    const output = reviewExecution.execution.output;
    if (!isRecord(output) || output.verdict !== "APPROVE") {
      return "Continuation is blocked because Code Review did not approve the current diff";
    }
    return null;
  }

  /**
   * Finalizes a workflow whose every step is already completed. It never
   * executes an agent, never touches execution or override records, and is
   * idempotent: a workflow that is already completed is reported unchanged and
   * no second workflow.completed event is written. Validation and the terminal
   * transition happen in one SQLite transaction, and the state machine
   * (transitionWorkflow) remains the only authority on the transition itself.
   */
  finalizeWorkflow(workflowRunId: WorkflowRunId): EngineeringCoordinatorFinalizationResult {
    return this.options.coordinator.runInTransaction((context) => {
      const record = context.workflow.getWorkflowState(workflowRunId);
      if (record.state.status === "completed") {
        const events = context.workflow.getLifecycleEvents(workflowRunId, 0)
          .filter((event) => event.type === "workflow.completed");
        if (events.length !== 1 || !record.state.completedAt) {
          throw new WorkflowFinalizationError(
            `Workflow "${workflowRunId}" is completed but has ${events.length} workflow.completed events`,
          );
        }
        return {
          status: "already_completed" as const,
          completedAt: record.state.completedAt,
          completedStepIds: [...record.state.completedStepIds],
        };
      }
      if (record.state.status !== "running" || record.state.pendingApprovalId !== null) {
        throw new WorkflowFinalizationError(
          `Workflow "${workflowRunId}" is ${record.state.status} and cannot be finalized`,
        );
      }
      const executions = context.execution.listExecutionsByWorkflow(workflowRunId);
      const unsettled = executions.filter(({ execution }) =>
        execution.status === "running" || execution.status === "pending");
      if (unsettled.length > 0) {
        throw new WorkflowFinalizationError(
          `Workflow "${workflowRunId}" has unsettled executions: ${unsettled.map(({ execution }) => execution.executionId).join(", ")}`,
        );
      }
      for (const step of record.definition.steps) {
        const stepState = record.state.stepStates.find((candidate) => candidate.stepId === step.id);
        if (stepState?.status !== "completed" || !stepState.executionId) {
          throw new WorkflowFinalizationError(`Required step "${step.id}" is not completed`);
        }
        const stored = executions.find(({ execution }) => execution.executionId === stepState.executionId);
        if (!stored ||
          stored.execution.status !== "succeeded" ||
          stored.execution.workflowRunId !== workflowRunId ||
          stored.execution.stepId !== step.id) {
          throw new WorkflowFinalizationError(
            `Required step "${step.id}" has no persisted successful execution`,
          );
        }
      }
      return this.completeWorkflowInContext(context, workflowRunId);
    });
  }

  private completeWorkflow(workflowRunId: WorkflowRunId): void {
    this.options.coordinator.runInTransaction((context) => {
      this.completeWorkflowInContext(context, workflowRunId);
    });
  }

  private completeWorkflowInContext(
    context: OrchestrationTransactionContext,
    workflowRunId: WorkflowRunId,
  ): { readonly status: "finalized"; readonly completedAt: string; readonly completedStepIds: readonly string[] } {
    const record = context.workflow.getWorkflowState(workflowRunId);
    const completedAt = this.options.clock?.() ?? new Date().toISOString();
    const state = transitionWorkflow(record.definition, record.state, "completed", completedAt);
    const events = context.workflow.getLifecycleEvents(workflowRunId, 0);
    const sequence = events.reduce((max, event) => Math.max(max, event.sequence), 0) + 1;
    const event: WorkflowEvent = {
      type: "workflow.completed",
      eventId: `${workflowRunId}-completed`,
      workflowId: record.definition.id,
      workflowRunId,
      sequence,
      timestamp: completedAt,
      payload: { message: "All engineering workflow steps completed" },
    };
    context.workflow.executeTransaction({
      workflowRunId,
      expectedRevision: record.revision,
      expectedNextSequence: sequence,
      state,
      events: [event],
    });
    return { status: "finalized", completedAt, completedStepIds: [...state.completedStepIds] };
  }

  private continuationResult(
    status: EngineeringCoordinatorContinuationResult["status"],
    state: WorkflowState,
    steps: readonly EngineeringCoordinatorStepResult[],
    detail?: string,
  ): EngineeringCoordinatorContinuationResult {
    return {
      status,
      completedStepIds: [...state.completedStepIds],
      nextStepId: state.nextStepId,
      steps,
      ...(detail ? { detail } : {}),
    };
  }
}

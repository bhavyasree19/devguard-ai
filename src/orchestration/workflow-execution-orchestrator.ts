import { randomUUID } from "node:crypto";
import { ARCHITECTURE_ANALYST_AGENT_ID } from "./agent-definitions";
import { AgentNotFoundError, AgentRegistry } from "./agent-registry";
import { AgentExecutionManager } from "./agent-execution-manager";
import { transitionStep, UnknownStep } from "./workflow-state-machine";
import type {
  StepExecutionHistoryEntry,
  WorkflowRunId,
  WorkflowState,
} from "./contracts/workflow";
import type { WorkflowEvent } from "./contracts/events";
import type {
  AgentExecution,
  AgentExecutionError,
  ExecutionJsonValue,
} from "./execution/execution-contracts";
import {
  OrchestrationTransactionCoordinator,
  type OrchestrationTransactionContext,
} from "./persistence/orchestration-transaction-coordinator";
import type { PersistedWorkflowState } from "./persistence/workflow-store";

/** Base class for orchestrator-level cross-domain validation failures. */
export class WorkflowExecutionOrchestratorError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkflowExecutionOrchestratorError";
    this.code = code;
  }
}

export class ApprovalPendingError extends WorkflowExecutionOrchestratorError {
  readonly workflowRunId: string;
  readonly pendingApprovalId: string;

  constructor(workflowRunId: string, pendingApprovalId: string) {
    super(
      "APPROVAL_PENDING",
      `Workflow run "${workflowRunId}" has a pending approval "${pendingApprovalId}"; step execution is blocked until it is resolved`,
    );
    this.name = "ApprovalPendingError";
    this.workflowRunId = workflowRunId;
    this.pendingApprovalId = pendingApprovalId;
  }
}

export class RetryLimitExceededError extends WorkflowExecutionOrchestratorError {
  readonly workflowRunId: WorkflowRunId;
  readonly stepId: string;
  readonly attemptCount: number;
  readonly maxAttempts: number;

  constructor(
    workflowRunId: WorkflowRunId,
    stepId: string,
    attemptCount: number,
    maxAttempts: number,
  ) {
    super(
      "RETRY_LIMIT_EXCEEDED",
      `Step "${stepId}" in workflow run "${workflowRunId}" has used ${attemptCount} of ${maxAttempts} allowed attempts`,
    );
    this.name = "RetryLimitExceededError";
    this.workflowRunId = workflowRunId;
    this.stepId = stepId;
    this.attemptCount = attemptCount;
    this.maxAttempts = maxAttempts;
  }
}

export class InvalidRemediationReasonError extends WorkflowExecutionOrchestratorError {
  constructor() {
    super("INVALID_REMEDIATION_REASON", "A non-empty remediationReason is required for every retry");
    this.name = "InvalidRemediationReasonError";
  }
}

export class UnexpectedRetryOverrideError extends WorkflowExecutionOrchestratorError {
  constructor() {
    super(
      "UNEXPECTED_RETRY_OVERRIDE",
      "A retry override may be used only after the configured attempt limit is exhausted",
    );
    this.name = "UnexpectedRetryOverrideError";
  }
}

export class ExecutionWorkflowStepMismatchError extends WorkflowExecutionOrchestratorError {
  readonly executionId: string;
  readonly workflowRunId: string;
  readonly stepId: string;

  constructor(executionId: string, workflowRunId: string, stepId: string, reason: string) {
    super(
      "EXECUTION_WORKFLOW_STEP_MISMATCH",
      `Execution "${executionId}" does not match workflow run "${workflowRunId}" step "${stepId}": ${reason}`,
    );
    this.name = "ExecutionWorkflowStepMismatchError";
    this.executionId = executionId;
    this.workflowRunId = workflowRunId;
    this.stepId = stepId;
  }
}

export interface StartStepExecutionInput {
  workflowRunId: WorkflowRunId;
  stepId: string;
  correlationId: string;
  input: ExecutionJsonValue;
  executionId?: string;
  startedAt?: string;
}

export interface CompleteStepExecutionInput {
  workflowRunId: WorkflowRunId;
  stepId: string;
  executionId: string;
  output: ExecutionJsonValue;
  completedAt?: string;
}

export interface FailStepExecutionInput {
  workflowRunId: WorkflowRunId;
  stepId: string;
  executionId: string;
  error: AgentExecutionError;
  failedAt?: string;
}

export interface RetryStepExecutionInput {
  workflowRunId: WorkflowRunId;
  stepId: string;
  correlationId: string;
  remediationReason: string;
  retryOverrideId?: string;
  input: ExecutionJsonValue;
  executionId?: string;
  retriedAt?: string;
}

/** Common result shape: every compound operation touches both domains. */
export interface StepExecutionResult {
  workflowState: PersistedWorkflowState;
  execution: AgentExecution;
}

function latestHistoryEntry(
  state: WorkflowState,
  stepId: string,
): StepExecutionHistoryEntry {
  const stepState = state.stepStates.find((candidate) => candidate.stepId === stepId);
  const entry = stepState?.executionHistory.at(-1);
  if (!stepState || !entry) {
    throw new WorkflowExecutionOrchestratorError(
      "MISSING_EXECUTION_HISTORY_ENTRY",
      `Step "${stepId}" has no execution history entry after transitioning to running`,
    );
  }
  return entry;
}

function nextEventSequence(
  ctx: OrchestrationTransactionContext,
  workflowRunId: WorkflowRunId,
): number {
  const events = ctx.workflow.getLifecycleEvents(workflowRunId, 0);
  return events.reduce((max, event) => Math.max(max, event.sequence), 0) + 1;
}

/**
 * Coordinates workflow-step transitions and agent-execution lifecycle
 * changes atomically. Every public method runs entirely inside one
 * OrchestrationTransactionCoordinator.runInTransaction callback — no raw
 * SQL, no DatabaseSync, and no store is ever touched outside that
 * transaction. All three operations are fully synchronous: no async/await,
 * no Promises, no external (agent/LLM) work happens inside the callback.
 */
export class WorkflowExecutionOrchestrator {
  constructor(
    private readonly registry: AgentRegistry,
    private readonly coordinator: OrchestrationTransactionCoordinator,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly generateExecutionId: () => string = () => randomUUID(),
  ) {}

  startStepExecution(input: StartStepExecutionInput): StepExecutionResult {
    return this.coordinator.runInTransaction((ctx) => {
      const record = ctx.workflow.getWorkflowState(input.workflowRunId);
      const step = record.definition.steps.find((candidate) => candidate.id === input.stepId);
      if (!step) throw new UnknownStep(input.stepId);

      if (!this.registry.has(step.agentId)) {
        throw new AgentNotFoundError(step.agentId);
      }
      if (record.state.pendingApprovalId !== null) {
        throw new ApprovalPendingError(input.workflowRunId, record.state.pendingApprovalId);
      }

      const executionId = input.executionId ?? this.generateExecutionId();
      const startedAt = input.startedAt ?? this.clock();

      const newState = transitionStep(
        record.definition,
        record.state,
        input.stepId,
        "running",
        startedAt,
        { executionId },
      );
      const entry = latestHistoryEntry(newState, input.stepId);

      const manager = new AgentExecutionManager(this.registry, ctx.execution);
      manager.createExecution({
        executionId,
        workflowRunId: input.workflowRunId,
        stepId: input.stepId,
        agentId: step.agentId,
        correlationId: input.correlationId,
        attempt: entry.attempt,
        isRetry: false,
        input: input.input,
      });
      const started = manager.startExecution(executionId, startedAt);

      const sequence = nextEventSequence(ctx, input.workflowRunId);
      const event: WorkflowEvent = {
        type: "step.started",
        eventId: `${executionId}-started`,
        workflowId: record.definition.id,
        workflowRunId: input.workflowRunId,
        sequence,
        timestamp: startedAt,
        payload: { stepId: input.stepId },
      };

      const persisted = ctx.workflow.executeTransaction({
        workflowRunId: input.workflowRunId,
        expectedRevision: record.revision,
        expectedNextSequence: sequence,
        state: newState,
        events: [event],
      });

      return { workflowState: persisted.state, execution: started };
    });
  }

  completeStepExecution(input: CompleteStepExecutionInput): StepExecutionResult {
    return this.coordinator.runInTransaction((ctx) => {
      const record = ctx.workflow.getWorkflowState(input.workflowRunId);
      const step = record.definition.steps.find((candidate) => candidate.id === input.stepId);
      if (!step) throw new UnknownStep(input.stepId);

      const stored = ctx.execution.getExecution(input.executionId);
      const execution = stored.execution;
      if (execution.workflowRunId !== input.workflowRunId) {
        throw new ExecutionWorkflowStepMismatchError(
          input.executionId,
          input.workflowRunId,
          input.stepId,
          `execution belongs to workflow run "${execution.workflowRunId}"`,
        );
      }
      if (execution.stepId !== input.stepId) {
        throw new ExecutionWorkflowStepMismatchError(
          input.executionId,
          input.workflowRunId,
          input.stepId,
          `execution belongs to step "${execution.stepId}"`,
        );
      }
      const stepState = record.state.stepStates.find(
        (candidate) => candidate.stepId === input.stepId,
      );
      if (!stepState || stepState.executionId !== input.executionId) {
        throw new ExecutionWorkflowStepMismatchError(
          input.executionId,
          input.workflowRunId,
          input.stepId,
          `step's current execution is "${stepState?.executionId ?? "none"}"`,
        );
      }

      const manager = new AgentExecutionManager(this.registry, ctx.execution);
      const completedAt = input.completedAt ?? this.clock();
      const completed = manager.completeExecution(input.executionId, input.output, completedAt);

      const newState = transitionStep(
        record.definition,
        record.state,
        input.stepId,
        "completed",
        completedAt,
      );

      const sequence = nextEventSequence(ctx, input.workflowRunId);
      const event: WorkflowEvent = {
        type: "step.completed",
        eventId: `${input.executionId}-completed`,
        workflowId: record.definition.id,
        workflowRunId: input.workflowRunId,
        sequence,
        timestamp: completedAt,
        payload: { stepId: input.stepId },
      };

      const persisted = ctx.workflow.executeTransaction({
        workflowRunId: input.workflowRunId,
        expectedRevision: record.revision,
        expectedNextSequence: sequence,
        state: newState,
        events: [event],
      });

      return { workflowState: persisted.state, execution: completed };
    });
  }

  failStepExecution(input: FailStepExecutionInput): StepExecutionResult {
    return this.coordinator.runInTransaction((ctx) => {
      const record = ctx.workflow.getWorkflowState(input.workflowRunId);
      const step = record.definition.steps.find((candidate) => candidate.id === input.stepId);
      if (!step) throw new UnknownStep(input.stepId);

      const stored = ctx.execution.getExecution(input.executionId);
      const execution = stored.execution;
      if (execution.workflowRunId !== input.workflowRunId) {
        throw new ExecutionWorkflowStepMismatchError(
          input.executionId,
          input.workflowRunId,
          input.stepId,
          `execution belongs to workflow run "${execution.workflowRunId}"`,
        );
      }
      if (execution.stepId !== input.stepId) {
        throw new ExecutionWorkflowStepMismatchError(
          input.executionId,
          input.workflowRunId,
          input.stepId,
          `execution belongs to step "${execution.stepId}"`,
        );
      }
      const stepState = record.state.stepStates.find(
        (candidate) => candidate.stepId === input.stepId,
      );
      if (!stepState || stepState.executionId !== input.executionId) {
        throw new ExecutionWorkflowStepMismatchError(
          input.executionId,
          input.workflowRunId,
          input.stepId,
          `step's current execution is "${stepState?.executionId ?? "none"}"`,
        );
      }

      const manager = new AgentExecutionManager(this.registry, ctx.execution);
      const failedAt = input.failedAt ?? this.clock();
      // AgentExecutionManager.failExecution requires the execution to currently be
      // "running"; a terminal execution (succeeded/failed/cancelled) throws
      // InvalidExecutionTransitionError here, before any state is mutated.
      const failed = manager.failExecution(input.executionId, input.error, failedAt);

      const newState = transitionStep(
        record.definition,
        record.state,
        input.stepId,
        "failed",
        failedAt,
        { errorSummary: input.error.message },
      );

      const sequence = nextEventSequence(ctx, input.workflowRunId);
      const event: WorkflowEvent = {
        type: "step.failed",
        eventId: `${input.executionId}-failed`,
        workflowId: record.definition.id,
        workflowRunId: input.workflowRunId,
        sequence,
        timestamp: failedAt,
        payload: {
          stepId: input.stepId,
          errorCode: input.error.code,
          message: input.error.message,
        },
      };

      const persisted = ctx.workflow.executeTransaction({
        workflowRunId: input.workflowRunId,
        expectedRevision: record.revision,
        expectedNextSequence: sequence,
        state: newState,
        events: [event],
      });

      return { workflowState: persisted.state, execution: failed };
    });
  }

  retryStepExecution(input: RetryStepExecutionInput): StepExecutionResult {
    return this.coordinator.runInTransaction((ctx) => {
      const record = ctx.workflow.getWorkflowState(input.workflowRunId);
      const step = record.definition.steps.find((candidate) => candidate.id === input.stepId);
      if (!step) throw new UnknownStep(input.stepId);

      const agentDefinition = this.registry.get(step.agentId);
      if (record.state.pendingApprovalId !== null) {
        throw new ApprovalPendingError(input.workflowRunId, record.state.pendingApprovalId);
      }
      const remediationReason = typeof input.remediationReason === "string"
        ? input.remediationReason.trim()
        : "";
      if (!remediationReason) throw new InvalidRemediationReasonError();

      const stepState = record.state.stepStates.find((candidate) => candidate.stepId === input.stepId);
      let retryOverrideId: string | undefined;
      let retryStartedAt: string | undefined;
      if (stepState?.status === "failed") {
        const latestPersistedAttempt = ctx.execution.listExecutionsByWorkflow(input.workflowRunId)
          .filter(({ execution }) => execution.stepId === input.stepId)
          .reduce((latest, { execution }) => Math.max(latest, execution.attempt), 0);
        if (latestPersistedAttempt >= agentDefinition.executionPolicy.maxAttempts) {
          if (!input.retryOverrideId) {
            throw new RetryLimitExceededError(
              input.workflowRunId,
              input.stepId,
              latestPersistedAttempt,
              agentDefinition.executionPolicy.maxAttempts,
            );
          }
          const failedExecutionId = stepState.executionId;
          if (!failedExecutionId) {
            throw new RetryLimitExceededError(
              input.workflowRunId,
              input.stepId,
              latestPersistedAttempt,
              agentDefinition.executionPolicy.maxAttempts,
            );
          }
          if (step.agentId !== ARCHITECTURE_ANALYST_AGENT_ID ||
            agentDefinition.executionPolicy.maxAttempts !== 1) {
            throw new WorkflowExecutionOrchestratorError(
              "RETRY_OVERRIDE_SCOPE_MISMATCH",
              "The one-time override is restricted to the Architecture Analyst with maxAttempts 1",
            );
          }
          retryStartedAt = input.retriedAt ?? this.clock();
          ctx.retryOverrides.consumeRetryOverride({
            overrideId: input.retryOverrideId,
            workflowRunId: input.workflowRunId,
            failedExecutionId,
            agentId: ARCHITECTURE_ANALYST_AGENT_ID,
            originalConfiguredMaximumAttempts: 1,
            remediationReason,
            consumedAt: retryStartedAt,
          });
          retryOverrideId = input.retryOverrideId;
        } else if (input.retryOverrideId) {
          throw new UnexpectedRetryOverrideError();
        }
      } else if (input.retryOverrideId) {
        throw new UnexpectedRetryOverrideError();
      }

      const executionId = input.executionId ?? this.generateExecutionId();
      const retriedAt = retryStartedAt ?? input.retriedAt ?? this.clock();

      const newState = transitionStep(
        record.definition,
        record.state,
        input.stepId,
        "running",
        retriedAt,
        { operation: "retry", executionId },
      );
      // Lineage is derived exactly once, from the state machine's own
      // output — never independently recalculated here. SqliteExecutionStore
      // re-validates the same lineage from agent_executions as an
      // independent second check when createExecution runs below.
      const entry = latestHistoryEntry(newState, input.stepId);

      const manager = new AgentExecutionManager(this.registry, ctx.execution);
      manager.createExecution({
        executionId,
        workflowRunId: input.workflowRunId,
        stepId: input.stepId,
        agentId: step.agentId,
        correlationId: input.correlationId,
        attempt: entry.attempt,
        isRetry: true,
        parentExecutionId: entry.parentExecutionId,
        remediationReason,
        retryOverrideId,
        input: input.input,
      });
      const started = manager.startExecution(executionId, retriedAt);

      const sequence = nextEventSequence(ctx, input.workflowRunId);
      const event: WorkflowEvent = {
        type: "step.started",
        eventId: `${executionId}-started`,
        workflowId: record.definition.id,
        workflowRunId: input.workflowRunId,
        sequence,
        timestamp: retriedAt,
        payload: { stepId: input.stepId },
      };

      const persisted = ctx.workflow.executeTransaction({
        workflowRunId: input.workflowRunId,
        expectedRevision: record.revision,
        expectedNextSequence: sequence,
        state: newState,
        events: [event],
      });

      return { workflowState: persisted.state, execution: started };
    });
  }
}

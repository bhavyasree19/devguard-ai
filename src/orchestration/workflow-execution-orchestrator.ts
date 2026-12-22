import { randomUUID } from "node:crypto";
import { AgentNotFoundError, AgentRegistry } from "./agent-registry";
import { AgentExecutionManager } from "./agent-execution-manager";
import { transitionStep, UnknownStep } from "./workflow-state-machine";
import type {
  StepExecutionHistoryEntry,
  WorkflowRunId,
  WorkflowState,
} from "./contracts/workflow";
import type { WorkflowEvent } from "./contracts/events";
import type { AgentExecution, ExecutionJsonValue } from "./execution/execution-contracts";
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

export interface RetryStepExecutionInput {
  workflowRunId: WorkflowRunId;
  stepId: string;
  correlationId: string;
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

  retryStepExecution(input: RetryStepExecutionInput): StepExecutionResult {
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
      const retriedAt = input.retriedAt ?? this.clock();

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

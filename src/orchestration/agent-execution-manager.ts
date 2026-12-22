import { AgentNotFoundError, AgentRegistry } from "./agent-registry";
import {
  ExecutionStoreError,
  type ExecutionStore,
  type StoredExecution,
} from "./persistence/execution-store";
import { InMemoryExecutionStore } from "./persistence/in-memory-execution-store";
import type {
  AgentExecution,
  AgentExecutionError,
  CreateAgentExecutionInput,
  ExecutionJsonValue,
} from "./execution/execution-contracts";

export {
  DuplicateExecutionError,
  DuplicateStepAttemptError,
  ExecutionAlreadyExistsError,
  ExecutionNotFoundError,
  ExecutionParentNotFoundError,
  ExecutionRevisionConflictError,
  ExecutionStoreIntegrityError,
  InvalidExecutionLineageError,
  InvalidExecutionRecordError,
  InvalidExecutionRetryError,
  ExecutionStoreError as AgentExecutionManagerError,
} from "./persistence/execution-store";

/** Rejected lifecycle transition; transition rules remain manager-owned. */
export class InvalidExecutionTransitionError extends ExecutionStoreError {
  readonly executionId: string;
  readonly fromStatus: AgentExecution["status"];
  readonly toStatus: AgentExecution["status"];

  constructor(
    executionId: string,
    fromStatus: AgentExecution["status"],
    toStatus: AgentExecution["status"],
  ) {
    super(
      "INVALID_EXECUTION_TRANSITION",
      `Invalid execution transition for "${executionId}" from "${fromStatus}" to "${toStatus}"`,
    );
    this.name = "InvalidExecutionTransitionError";
    this.executionId = executionId;
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
  }
}

/** Manages execution lifecycle transitions over an injectable synchronous store. */
export class AgentExecutionManager {
  constructor(
    private readonly registry: AgentRegistry,
    private readonly store: ExecutionStore = new InMemoryExecutionStore(),
  ) {}

  createExecution(input: CreateAgentExecutionInput): AgentExecution {
    if (!this.registry.has(input.agentId)) {
      throw new AgentNotFoundError(input.agentId);
    }

    const execution: AgentExecution = {
      ...input,
      isRetry: input.isRetry ?? false,
      status: "pending",
    };
    return this.store.createExecution(execution).execution;
  }

  getExecution(executionId: string): AgentExecution {
    return this.store.getExecution(executionId).execution;
  }

  getExecutionsByWorkflow(workflowRunId: string): readonly AgentExecution[] {
    return this.store.listExecutionsByWorkflow(workflowRunId)
      .map(({ execution }) => execution);
  }

  getExecutionsByAgent(agentId: string): readonly AgentExecution[] {
    return this.store.listExecutionsByAgent(agentId)
      .map(({ execution }) => execution);
  }

  startExecution(executionId: string, startedAt: string): AgentExecution {
    const stored = this.requireTransition(executionId, "pending", "running");
    return this.update(stored, {
      ...stored.execution,
      status: "running",
      startedAt,
    });
  }

  completeExecution(
    executionId: string,
    output: ExecutionJsonValue,
    completedAt: string,
  ): AgentExecution {
    const stored = this.requireTransition(executionId, "running", "succeeded");
    return this.update(stored, {
      ...stored.execution,
      status: "succeeded",
      output,
      completedAt,
    });
  }

  failExecution(
    executionId: string,
    error: AgentExecutionError,
    completedAt: string,
  ): AgentExecution {
    const stored = this.requireTransition(executionId, "running", "failed");
    return this.update(stored, {
      ...stored.execution,
      status: "failed",
      error,
      completedAt,
    });
  }

  cancelExecution(
    executionId: string,
    cancellationReason: string,
    completedAt: string,
  ): AgentExecution {
    const stored = this.store.getExecution(executionId);
    if (stored.execution.status !== "pending" && stored.execution.status !== "running") {
      throw new InvalidExecutionTransitionError(
        executionId,
        stored.execution.status,
        "cancelled",
      );
    }
    return this.update(stored, {
      ...stored.execution,
      status: "cancelled",
      cancellationReason,
      completedAt,
    });
  }

  private requireTransition(
    executionId: string,
    fromStatus: AgentExecution["status"],
    toStatus: AgentExecution["status"],
  ): StoredExecution {
    const stored = this.store.getExecution(executionId);
    if (stored.execution.status !== fromStatus) {
      throw new InvalidExecutionTransitionError(
        executionId,
        stored.execution.status,
        toStatus,
      );
    }
    return stored;
  }

  private update(
    stored: StoredExecution,
    execution: AgentExecution,
  ): AgentExecution {
    return this.store.updateExecution({
      executionId: execution.executionId,
      expectedRevision: stored.revision,
      execution,
    }).execution;
  }
}

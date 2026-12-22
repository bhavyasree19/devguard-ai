import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  AgentExecutionSchema,
  type AgentExecution,
} from "../execution/execution-contracts";
import {
  DuplicateExecutionError,
  DuplicateStepAttemptError,
  ExecutionNotFoundError,
  ExecutionParentNotFoundError,
  ExecutionRevisionConflictError,
  InvalidExecutionLineageError,
  InvalidExecutionRecordError,
  InvalidExecutionRetryError,
  type ExecutionStore,
  type StoredExecution,
  type UpdateExecutionInput,
} from "./execution-store";

function assertSerializable(value: unknown): void {
  try {
    if (JSON.stringify(value) === undefined) {
      throw new Error("Value has no JSON representation");
    }
  } catch (error) {
    throw new InvalidExecutionRecordError(
      `Execution record is not JSON-serializable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** In-memory ExecutionStore with the same integrity and revision rules as persistence. */
export class InMemoryExecutionStore implements ExecutionStore {
  private readonly records = new Map<string, StoredExecution>();

  createExecution(execution: AgentExecution): StoredExecution {
    const record = this.parseRecord(execution);
    if (this.records.has(record.executionId)) {
      throw new DuplicateExecutionError(record.executionId);
    }
    if (record.status !== "pending") {
      throw new InvalidExecutionRecordError(
        "New executions must be created with pending status",
      );
    }

    this.validateParentLineage(record);
    this.validateStepAttempt(record);
    const stored = { execution: record, revision: 1 };
    this.records.set(record.executionId, stored);
    return this.copyStored(stored);
  }

  getExecution(executionId: string): StoredExecution {
    const stored = this.records.get(executionId);
    if (!stored) throw new ExecutionNotFoundError(executionId);
    return this.copyStored(stored);
  }

  listExecutionsByWorkflow(workflowRunId: string): readonly StoredExecution[] {
    return Array.from(this.records.values())
      .filter((stored) => stored.execution.workflowRunId === workflowRunId)
      .map((stored) => this.copyStored(stored));
  }

  listExecutionsByAgent(agentId: string): readonly StoredExecution[] {
    return Array.from(this.records.values())
      .filter((stored) => stored.execution.agentId === agentId)
      .map((stored) => this.copyStored(stored));
  }

  updateExecution(input: UpdateExecutionInput): StoredExecution {
    const current = this.records.get(input.executionId);
    if (!current) throw new ExecutionNotFoundError(input.executionId);
    if (current.revision !== input.expectedRevision) {
      throw new ExecutionRevisionConflictError(
        input.executionId,
        input.expectedRevision,
        current.revision,
      );
    }

    const updated = this.parseRecord(input.execution);
    if (updated.executionId !== input.executionId) {
      throw new InvalidExecutionRecordError(
        "Updated execution ID must match the requested execution ID",
      );
    }
    this.assertImmutableFields(current.execution, updated);

    const stored = {
      execution: updated,
      revision: current.revision + 1,
    };
    this.records.set(input.executionId, stored);
    return this.copyStored(stored);
  }

  listRecoverableExecutions(): readonly StoredExecution[] {
    return Array.from(this.records.values())
      .filter(({ execution }) =>
        execution.status === "pending" ||
        execution.status === "running" ||
        execution.status === "failed")
      .map((stored) => this.copyStored(stored));
  }

  private validateParentLineage(execution: AgentExecution): void {
    const parentExecutionId = execution.parentExecutionId;
    if (!parentExecutionId) return;
    if (parentExecutionId === execution.executionId) {
      throw new InvalidExecutionLineageError(
        execution.executionId,
        parentExecutionId,
        "an execution cannot be its own parent",
      );
    }

    const seen = new Set<string>([execution.executionId]);
    let currentId: string | undefined = parentExecutionId;
    while (currentId) {
      if (seen.has(currentId)) {
        throw new InvalidExecutionLineageError(
          execution.executionId,
          parentExecutionId,
          `circular ancestry includes execution "${currentId}"`,
        );
      }
      seen.add(currentId);

      const current: AgentExecution | undefined =
        this.records.get(currentId)?.execution;
      if (!current) {
        if (currentId === parentExecutionId) {
          throw new ExecutionParentNotFoundError(
            execution.executionId,
            parentExecutionId,
          );
        }
        throw new InvalidExecutionLineageError(
          execution.executionId,
          parentExecutionId,
          `ancestry references missing execution "${currentId}"`,
        );
      }
      if (current.workflowRunId !== execution.workflowRunId) {
        throw new InvalidExecutionLineageError(
          execution.executionId,
          parentExecutionId,
          `parent "${currentId}" belongs to workflow run "${current.workflowRunId}"`,
        );
      }
      currentId = current.parentExecutionId;
    }
  }

  private validateStepAttempt(execution: AgentExecution): void {
    const sameStep = Array.from(this.records.values())
      .map(({ execution: existing }) => existing)
      .filter((existing) =>
        existing.workflowRunId === execution.workflowRunId &&
        existing.stepId === execution.stepId);
    if (sameStep.some((existing) => existing.attempt === execution.attempt)) {
      throw new DuplicateStepAttemptError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
      );
    }

    if (!execution.isRetry) {
      if (sameStep.length > 0) {
        throw new InvalidExecutionRetryError(
          execution.workflowRunId,
          execution.stepId,
          execution.attempt,
          "subsequent executions for the same step must be marked as retries",
        );
      }
      if (execution.attempt !== 1) {
        throw new InvalidExecutionRetryError(
          execution.workflowRunId,
          execution.stepId,
          execution.attempt,
          "the first execution for a step must be attempt 1",
        );
      }
      return;
    }

    const parent = execution.parentExecutionId
      ? this.records.get(execution.parentExecutionId)?.execution
      : undefined;
    if (!parent || parent.status !== "failed") {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        "the retry parent must be an existing failed execution",
      );
    }
    if (parent.workflowRunId !== execution.workflowRunId ||
      parent.stepId !== execution.stepId) {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        "the retry parent must belong to the same workflow run and step",
      );
    }

    const latestAttempt = sameStep.reduce<AgentExecution | undefined>(
      (latest, existing) =>
        !latest || existing.attempt > latest.attempt ? existing : latest,
      undefined,
    );
    if (latestAttempt?.executionId !== parent.executionId) {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        "the retry must reference the latest attempt for the step",
      );
    }
    if (execution.attempt !== parent.attempt + 1) {
      throw new InvalidExecutionRetryError(
        execution.workflowRunId,
        execution.stepId,
        execution.attempt,
        `the retry must use attempt ${parent.attempt + 1}`,
      );
    }
  }

  private assertImmutableFields(
    current: AgentExecution,
    updated: AgentExecution,
  ): void {
    const fields: readonly (keyof AgentExecution)[] = [
      "workflowRunId",
      "stepId",
      "agentId",
      "parentExecutionId",
      "correlationId",
      "attempt",
      "isRetry",
      "input",
    ];
    for (const field of fields) {
      if (!isDeepStrictEqual(current[field], updated[field])) {
        throw new InvalidExecutionRecordError(
          `Execution field "${field}" cannot be changed after creation`,
        );
      }
    }
  }

  private parseRecord(value: unknown): AgentExecution {
    assertSerializable(value);
    const result = AgentExecutionSchema.safeParse(value);
    if (!result.success) {
      throw new InvalidExecutionRecordError(
        `Invalid execution record: ${result.error.issues
          .map((issue) => issue.message)
          .join("; ")}`,
        result.error.issues,
      );
    }
    return result.data;
  }

  private copyStored(stored: StoredExecution): StoredExecution {
    return {
      execution: this.parseRecord(stored.execution),
      revision: stored.revision,
    };
  }
}

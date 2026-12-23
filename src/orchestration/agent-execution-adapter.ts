import type { ZodType } from "zod";
import type { WorkflowRunId } from "./contracts/workflow";
import {
  ExecutionJsonValueSchema,
  type AgentExecution,
  type ExecutionJsonValue as ExecutionJsonOutput,
} from "./execution/execution-contracts";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendResult,
} from "./execution/agent-execution-backend";
import type { PersistedWorkflowState } from "./persistence/workflow-store";
import type { ExecutionJsonValue } from "./execution/execution-contracts";
import type { WorkflowExecutionOrchestrator } from "./workflow-execution-orchestrator";

export interface AgentExecutionAdapterRequest {
  readonly workflowRunId: WorkflowRunId;
  readonly stepId: string;
  readonly correlationId: string;
  readonly input: ExecutionJsonValue;
  /** External cancellation request. Forwarded to the backend; never trusted alone to mean the execution actually stopped. */
  readonly signal?: AbortSignal;
  /** Wall-clock budget for the backend call. Enforced by aborting the backend's signal, nothing else. */
  readonly timeoutMs?: number;
}

export interface AgentExecutionAdapterRetryRequest extends AgentExecutionAdapterRequest {
  readonly remediationReason: string;
  readonly retryOverrideId: string;
}

export interface AgentExecutionAdapterExecutionOptions {
  readonly backend?: AgentExecutionBackend;
  readonly outputSchema?: ZodType;
}

interface AdapterOutcomeIdentity {
  readonly workflowRunId: WorkflowRunId;
  readonly stepId: string;
  readonly executionId: string;
}

export type AgentExecutionAdapterResult =
  | (AdapterOutcomeIdentity & {
    readonly status: "succeeded";
    readonly workflowState: PersistedWorkflowState;
    readonly execution: AgentExecution;
  })
  | (AdapterOutcomeIdentity & {
    readonly status: "failed";
    readonly workflowState: PersistedWorkflowState;
    readonly execution: AgentExecution;
  })
  | (AdapterOutcomeIdentity & {
    /**
     * The backend could not confirm the execution actually stopped. Nothing
     * was persisted: the execution remains exactly as the start/retry operation
     * left it (status "running"). This is NOT a successful cancellation and
     * must never be treated as one; recovery of this run is left entirely
     * to RecoveryReconciler, unchanged by this adapter.
     */
    readonly status: "unsupported-cancellation";
    readonly reason: string;
  });

/**
 * Thin, stateless-per-call bridge between WorkflowExecutionOrchestrator and
 * a pluggable AgentExecutionBackend. Owns no workflow state, no execution
 * records, and no retries — every persisted mutation goes through the
 * orchestrator's existing start/complete/fail methods, never around them.
 *
 * Execution boundary: startStepExecution()'s transaction commits and
 * returns before the backend is ever invoked. The backend call itself runs
 * with no SQLite transaction open (OrchestrationTransactionCoordinator only
 * holds its BEGIN IMMEDIATE for the synchronous duration of that one
 * method call). completeStepExecution()/failStepExecution() then open and
 * commit a second, independent transaction once the backend settles.
 */
export class AgentExecutionAdapter {
  constructor(
    private readonly orchestrator: WorkflowExecutionOrchestrator,
    private readonly backend: AgentExecutionBackend,
  ) {}

  async execute(
    request: AgentExecutionAdapterRequest,
    options: AgentExecutionAdapterExecutionOptions = {},
  ): Promise<AgentExecutionAdapterResult> {
    // Commits (or throws) synchronously; the backend is never reached if
    // this throws — ApprovalPendingError, AgentNotFoundError, UnknownStep,
    // ConcurrentStepExecution, etc. all propagate unmodified here.
    const started = this.orchestrator.startStepExecution({
      workflowRunId: request.workflowRunId,
      stepId: request.stepId,
      correlationId: request.correlationId,
      input: request.input,
    });
    return this.executeStartedExecution(started.execution, request, options);
  }

  async executeRetry(
    request: AgentExecutionAdapterRetryRequest,
    options: AgentExecutionAdapterExecutionOptions = {},
  ): Promise<AgentExecutionAdapterResult> {
    const started = this.orchestrator.retryStepExecution({
      workflowRunId: request.workflowRunId,
      stepId: request.stepId,
      correlationId: request.correlationId,
      remediationReason: request.remediationReason,
      retryOverrideId: request.retryOverrideId,
      input: request.input,
    });
    return this.executeStartedExecution(started.execution, request, options);
  }

  private async executeStartedExecution(
    startedExecution: AgentExecution,
    request: AgentExecutionAdapterRequest,
    options: AgentExecutionAdapterExecutionOptions,
  ): Promise<AgentExecutionAdapterResult> {
    const executionId = startedExecution.executionId;
    const agentId = startedExecution.agentId;

    const internalController = new AbortController();
    const forwardAbort = (): void => internalController.abort(request.signal?.reason);
    if (request.signal) {
      if (request.signal.aborted) internalController.abort(request.signal.reason);
      else request.signal.addEventListener("abort", forwardAbort, { once: true });
    }
    const timer = request.timeoutMs !== undefined
      ? setTimeout(
        () => internalController.abort(
          new Error(`Agent execution timed out after ${request.timeoutMs}ms`),
        ),
        request.timeoutMs,
      )
      : undefined;

    let result: AgentExecutionBackendResult;
    try {
      // No SQLite transaction is open for the duration of this call.
      result = await (options.backend ?? this.backend).execute({
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId,
        agentId,
        correlationId: request.correlationId,
        input: request.input,
        signal: internalController.signal,
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (request.signal) request.signal.removeEventListener("abort", forwardAbort);
    }
    // A thrown/rejected backend call (as opposed to a resolved typed
    // result) is deliberately NOT caught above: we have no trustworthy
    // information about what the backend actually did, so nothing is
    // persisted and the original error propagates unmodified — never
    // hidden, never disguised as a normal failed/succeeded execution.
    // The execution is left "running" for RecoveryReconciler.

    if (result.outcome === "succeeded") {
      let output: ExecutionJsonOutput = result.output;
      if (options.outputSchema) {
        const validated = options.outputSchema.safeParse(result.output);
        if (!validated.success) {
          const failed = this.orchestrator.failStepExecution({
            workflowRunId: request.workflowRunId,
            stepId: request.stepId,
            executionId,
            error: {
              code: "INVALID_AGENT_OUTPUT",
              message: `Agent output failed its registered schema: ${validated.error.issues
                .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
                .join("; ")}`,
            },
          });
          return {
            status: "failed",
            workflowRunId: request.workflowRunId,
            stepId: request.stepId,
            executionId,
            workflowState: failed.workflowState,
            execution: failed.execution,
          };
        }
        const jsonOutput = ExecutionJsonValueSchema.safeParse(validated.data);
        if (!jsonOutput.success) {
          const failed = this.orchestrator.failStepExecution({
            workflowRunId: request.workflowRunId,
            stepId: request.stepId,
            executionId,
            error: {
              code: "INVALID_AGENT_OUTPUT",
              message: "Validated agent output is not a JSON value",
            },
          });
          return {
            status: "failed",
            workflowRunId: request.workflowRunId,
            stepId: request.stepId,
            executionId,
            workflowState: failed.workflowState,
            execution: failed.execution,
          };
        }
        output = jsonOutput.data;
      }
      const completed = this.orchestrator.completeStepExecution({
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId,
        output,
      });
      return {
        status: "succeeded",
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId,
        workflowState: completed.workflowState,
        execution: completed.execution,
      };
    }

    if (result.outcome === "failed") {
      const failed = this.orchestrator.failStepExecution({
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId,
        error: result.error,
      });
      return {
        status: "failed",
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId,
        workflowState: failed.workflowState,
        execution: failed.execution,
      };
    }

    // result.outcome === "aborted"
    if (result.confirmed) {
      // Safe to use the existing failure-reporting path: the backend
      // positively confirmed it stopped and will never produce output, so
      // recording this execution as "failed" is truthful, not a guess, and
      // does not claim a "cancelled" outcome that no contract defines yet.
      const failed = this.orchestrator.failStepExecution({
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId,
        error: { code: "EXECUTION_ABORTED", message: result.reason },
      });
      return {
        status: "failed",
        workflowRunId: request.workflowRunId,
        stepId: request.stepId,
        executionId,
        workflowState: failed.workflowState,
        execution: failed.execution,
      };
    }

    return {
      status: "unsupported-cancellation",
      workflowRunId: request.workflowRunId,
      stepId: request.stepId,
      executionId,
      reason: result.reason,
    };
  }
}

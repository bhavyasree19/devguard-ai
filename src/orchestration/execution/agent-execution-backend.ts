import type { AgentExecutionError, ExecutionJsonValue } from "./execution-contracts";

/**
 * Everything a backend needs to run one agent task. The backend owns none
 * of this identity data — it only carries it through to whatever external
 * system actually executes the agent, for correlation/logging there.
 */
export interface AgentExecutionBackendRequest {
  readonly workflowRunId: string;
  readonly stepId: string;
  readonly executionId: string;
  readonly agentId: string;
  readonly correlationId: string;
  readonly input: ExecutionJsonValue;
  /**
   * Aborts when the caller's signal or adapter's timeout fires. A backend
   * that cannot confirm it stopped after this fires must resolve
   * `{ outcome: "aborted", confirmed: false, ... }`, never guess.
   */
  readonly signal: AbortSignal;
}

/**
 * The backend's three possible outcomes. There is deliberately no fourth
 * "cancelled" outcome: AgentExecutionManager/WorkflowExecutionOrchestrator
 * have no persisted "cancelled" lifecycle event yet (see Stage 4.2), so a
 * backend must never claim one. An aborted run that the backend can
 * positively confirm stopped is reported as `confirmed: true` and the
 * adapter records it as a failure (truthful: no output was produced); one
 * the backend cannot confirm is `confirmed: false` and the adapter leaves
 * persisted state untouched for recovery to handle later.
 */
export type AgentExecutionBackendResult =
  | { readonly outcome: "succeeded"; readonly output: ExecutionJsonValue }
  | { readonly outcome: "failed"; readonly error: AgentExecutionError }
  | { readonly outcome: "aborted"; readonly confirmed: boolean; readonly reason: string };

/**
 * Pluggable agent execution backend. A backend executes one agent task and
 * reports a typed outcome; it must never read or write workflow/execution
 * persistence, never retry, and never hold any transaction open — those
 * remain exclusively AgentExecutionAdapter/WorkflowExecutionOrchestrator
 * responsibilities. An unexpected thrown/rejected error (as opposed to a
 * resolved typed outcome) is treated by the adapter as "unknown outcome,
 * never recorded" and propagates unmodified; it is not this interface's
 * job to prevent that, only to prefer a typed outcome whenever the backend
 * actually knows what happened.
 */
export interface AgentExecutionBackend {
  execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult>;
}

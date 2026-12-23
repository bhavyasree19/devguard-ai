import { z } from "zod";
import { AgentIdSchema } from "../contracts/agent";

/** JSON-compatible data accepted as generic agent input and output. */
export const ExecutionJsonValueSchema = z.json();
export type ExecutionJsonValue = z.infer<typeof ExecutionJsonValueSchema>;

export const AgentExecutionStatusSchema = z.enum([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type AgentExecutionStatus = z.infer<typeof AgentExecutionStatusSchema>;

export const AgentExecutionErrorSchema = z.object({
  code: z.string().trim().min(1),
  message: z.string().trim().min(1),
}).strict();
export type AgentExecutionError = z.infer<typeof AgentExecutionErrorSchema>;

/** Normalized record for one individual agent execution attempt. */
export const AgentExecutionSchema = z.object({
  executionId: z.string().trim().min(1),
  workflowRunId: z.string().trim().min(1),
  stepId: z.string().trim().min(1),
  agentId: AgentIdSchema,
  parentExecutionId: z.string().trim().min(1).optional(),
  correlationId: z.string().trim().min(1),
  attempt: z.number().int().positive(),
  isRetry: z.boolean().default(false),
  remediationReason: z.string().trim().min(1).max(4000).optional(),
  retryOverrideId: z.string().trim().min(1).optional(),
  status: AgentExecutionStatusSchema,
  startedAt: z.string().datetime({ offset: true }).optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
  input: ExecutionJsonValueSchema,
  output: ExecutionJsonValueSchema.optional(),
  error: AgentExecutionErrorSchema.optional(),
  cancellationReason: z.string().trim().min(1).optional(),
}).strict().superRefine((execution, ctx) => {
  const addIssue = (path: string, message: string): void => {
    ctx.addIssue({ code: "custom", path: [path], message });
  };
  const has = (key: "startedAt" | "completedAt" | "output" | "error" | "cancellationReason") =>
    execution[key] !== undefined;

  if (execution.startedAt && execution.completedAt &&
    new Date(execution.completedAt).getTime() < new Date(execution.startedAt).getTime()) {
    addIssue("completedAt", "completedAt must not precede startedAt");
  }

  if (execution.isRetry && !execution.parentExecutionId) {
    addIssue("parentExecutionId", "Retry executions require a parent execution");
  }
  if (execution.retryOverrideId && !execution.isRetry) {
    addIssue("retryOverrideId", "Retry override IDs are valid only for retry executions");
  }

  if (execution.status === "pending") {
    for (const key of ["startedAt", "completedAt", "output", "error", "cancellationReason"] as const) {
      if (has(key)) addIssue(key, `Pending executions must not include ${key}`);
    }
  }

  if (execution.status === "running") {
    if (!has("startedAt")) addIssue("startedAt", "Running executions require startedAt");
    for (const key of ["completedAt", "output", "error", "cancellationReason"] as const) {
      if (has(key)) addIssue(key, `Running executions must not include ${key}`);
    }
  }

  if (execution.status === "succeeded") {
    if (!has("startedAt")) addIssue("startedAt", "Succeeded executions require startedAt");
    if (!has("completedAt")) addIssue("completedAt", "Succeeded executions require completedAt");
    if (!has("output")) addIssue("output", "Succeeded executions require output");
    if (has("error")) addIssue("error", "Succeeded executions must not include error");
    if (has("cancellationReason")) {
      addIssue("cancellationReason", "Succeeded executions must not include cancellationReason");
    }
  }

  if (execution.status === "failed") {
    if (!has("startedAt")) addIssue("startedAt", "Failed executions require startedAt");
    if (!has("completedAt")) addIssue("completedAt", "Failed executions require completedAt");
    if (!has("error")) addIssue("error", "Failed executions require error information");
    if (has("output")) addIssue("output", "Failed executions must not include output");
    if (has("cancellationReason")) {
      addIssue("cancellationReason", "Failed executions must not include cancellationReason");
    }
  }

  if (execution.status === "cancelled") {
    if (!has("completedAt")) addIssue("completedAt", "Cancelled executions require completedAt");
    if (!has("cancellationReason")) {
      addIssue("cancellationReason", "Cancelled executions require cancellation information");
    }
    if (has("output")) addIssue("output", "Cancelled executions must not include output");
    if (has("error")) addIssue("error", "Cancelled executions must not include error");
  }
});
export type AgentExecution = z.infer<typeof AgentExecutionSchema>;

/** Caller-provided identity and payload for a new pending execution. */
export const CreateAgentExecutionInputSchema = z.object({
  executionId: z.string().trim().min(1),
  workflowRunId: z.string().trim().min(1),
  stepId: z.string().trim().min(1),
  agentId: AgentIdSchema,
  parentExecutionId: z.string().trim().min(1).optional(),
  correlationId: z.string().trim().min(1),
  attempt: z.number().int().positive(),
  isRetry: z.boolean().default(false),
  remediationReason: z.string().trim().min(1).max(4000).optional(),
  retryOverrideId: z.string().trim().min(1).optional(),
  input: ExecutionJsonValueSchema,
}).strict();
export type CreateAgentExecutionInput = z.input<typeof CreateAgentExecutionInputSchema>;

import { z } from "zod";

/** Stable identifier for an agent definition or registration. */
export const AgentIdSchema = z.string().trim().min(1);
export type AgentId = z.infer<typeof AgentIdSchema>;

/** The ten DEVGUARD AI engineering roles. */
export const AgentRoleSchema = z.enum([
  "Product Analyst",
  "Architecture & Impact Analyst",
  "Developer",
  "QA & Test Intelligence",
  "Security & Red-Team",
  "Performance & Resilience",
  "Code Review & Debate",
  "CI/CD & Release",
  "Recovery & Documentation",
  "Engineering Manager",
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentStatusSchema = z.enum([
  "idle",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

/** Serializable execution limits; this contract has no Omega or function dependencies. */
export const AgentExecutionPolicySchema = z
  .object({
    timeoutMs: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
  })
  .strict();
export type AgentExecutionPolicy = z.infer<typeof AgentExecutionPolicySchema>;

/** Persisted agent metadata. Schema and executable implementation references are identifiers only. */
export const AgentDefinitionSchema = z
  .object({
    id: AgentIdSchema,
    role: AgentRoleSchema,
    version: z.string().trim().min(1),
    description: z.string().trim().min(1),
    inputSchemaId: z.string().trim().min(1),
    outputSchemaId: z.string().trim().min(1),
    executionPolicy: AgentExecutionPolicySchema,
    enabled: z.boolean(),
    capabilities: z.array(z.string().trim().min(1)).default([]),
  })
  .strict();
export type AgentDefinition = z.output<typeof AgentDefinitionSchema>;
export type AgentDefinitionInput = z.input<typeof AgentDefinitionSchema>;

/** Runtime input envelope passed to an agent implementation. */
export const AgentInputSchema = z
  .object({
    correlationId: z.string().trim().min(1),
    payload: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type AgentInput = z.infer<typeof AgentInputSchema>;

/** Runtime output envelope produced by an agent implementation. */
export const AgentOutputSchema = z
  .object({
    success: z.boolean(),
    data: z.unknown().optional(),
    error: z
      .object({
        code: z.string().trim().min(1),
        message: z.string().trim().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AgentOutput = z.infer<typeof AgentOutputSchema>;

/** Durable record of one agent execution attempt. */
export const AgentExecutionRecordSchema = z
  .object({
    id: z.string().trim().min(1),
    agentId: AgentIdSchema,
    workflowRunId: z.string().trim().min(1),
    stepId: z.string().trim().min(1),
    executionId: z.string().trim().min(1),
    parentExecutionId: z.string().trim().min(1).optional(),
    role: AgentRoleSchema,
    status: AgentStatusSchema,
    attempt: z.number().int().positive(),
    correlationId: z.string().trim().min(1),
    input: AgentInputSchema,
    output: AgentOutputSchema.optional(),
    startedAt: z.string().datetime({ offset: true }),
    completedAt: z.string().datetime({ offset: true }).optional(),
    errorMessage: z.string().trim().min(1).optional(),
    cancellationReason: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.completedAt) {
      if (new Date(record.completedAt).getTime() < new Date(record.startedAt).getTime()) {
        ctx.addIssue({
          code: "custom",
          message: "completedAt must not precede startedAt",
          path: ["completedAt"],
        });
      }
    }

    if (record.status === "succeeded") {
      if (!record.output) {
        ctx.addIssue({
          code: "custom",
          message: "Succeeded executions require output",
          path: ["output"],
        });
      }
      if (!record.completedAt) {
        ctx.addIssue({
          code: "custom",
          message: "Succeeded executions require completedAt",
          path: ["completedAt"],
        });
      }
    }

    if (record.status === "failed") {
      if (!record.errorMessage) {
        ctx.addIssue({
          code: "custom",
          message: "Failed executions require error information",
          path: ["errorMessage"],
        });
      }
      if (!record.completedAt) {
        ctx.addIssue({
          code: "custom",
          message: "Failed executions require completedAt",
          path: ["completedAt"],
        });
      }
    }

    if (record.status === "running" && record.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Running executions must not include completedAt",
        path: ["completedAt"],
      });
    }

    if (record.status === "idle" && record.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Idle executions must not include completedAt",
        path: ["completedAt"],
      });
    }

    if (record.status === "cancelled") {
      if (!record.completedAt) {
        ctx.addIssue({
          code: "custom",
          message: "Cancelled executions require completedAt",
          path: ["completedAt"],
        });
      }
      if (!record.cancellationReason && !record.errorMessage) {
        ctx.addIssue({
          code: "custom",
          message: "Cancelled executions require cancellation information",
          path: ["cancellationReason"],
        });
      }
    }
  });
export type AgentExecutionRecord = z.infer<typeof AgentExecutionRecordSchema>;

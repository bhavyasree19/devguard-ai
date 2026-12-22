import { z } from "zod";

/** Stable identifier for a workflow definition. */
export const WorkflowIdSchema = z.string().trim().min(1);
export type WorkflowId = z.infer<typeof WorkflowIdSchema>;

/** Stable identifier for one workflow run. */
export const WorkflowRunIdSchema = z.string().trim().min(1);
export type WorkflowRunId = z.infer<typeof WorkflowRunIdSchema>;

export const WorkflowStatusSchema = z.enum([
  "pending",
  "running",
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
]);
export type WorkflowStatus = z.infer<typeof WorkflowStatusSchema>;

export const WorkflowStepStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "skipped",
]);
export type WorkflowStepStatus = z.infer<typeof WorkflowStepStatusSchema>;

/** A workflow node and the step IDs that must complete before it starts. */
export const WorkflowStepSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    description: z.string().trim().optional(),
    agentId: z.string().trim().min(1),
    dependencies: z.array(z.string().trim().min(1)).default([]),
  })
  .strict();
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

/** One persisted execution attempt for a workflow step. */
export const StepExecutionHistoryEntrySchema = z
  .object({
    executionId: z.string().trim().min(1),
    attempt: z.number().int().positive(),
    startedAt: z.string().datetime({ offset: true }),
    completedAt: z.string().datetime({ offset: true }).optional(),
    outcome: z.enum(["running", "succeeded", "failed", "cancelled"]),
    parentExecutionId: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.completedAt &&
      new Date(entry.completedAt).getTime() < new Date(entry.startedAt).getTime()) {
      ctx.addIssue({
        code: "custom",
        message: "completedAt must not precede startedAt",
        path: ["completedAt"],
      });
    }

    if (entry.outcome === "running" && entry.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Running execution history entries must not include completedAt",
        path: ["completedAt"],
      });
    }

    if (entry.outcome !== "running" && !entry.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: `${entry.outcome} execution history entries require completedAt`,
        path: ["completedAt"],
      });
    }
  });
export type StepExecutionHistoryEntry = z.infer<typeof StepExecutionHistoryEntrySchema>;

/** Persisted state for one workflow step, authoritative for recovery decisions. */
export const WorkflowStepStateSchema = z
  .object({
    stepId: z.string().trim().min(1),
    status: WorkflowStepStatusSchema,
    startedAt: z.string().datetime({ offset: true }).optional(),
    completedAt: z.string().datetime({ offset: true }).optional(),
    executionId: z.string().trim().min(1).optional(),
    attemptCount: z.number().int().nonnegative(),
    errorSummary: z.string().trim().min(1).optional(),
    executionHistory: z.array(StepExecutionHistoryEntrySchema).default([]),
  })
  .strict()
  .superRefine((step, ctx) => {
    if (step.startedAt && step.completedAt &&
      new Date(step.completedAt).getTime() < new Date(step.startedAt).getTime()) {
      ctx.addIssue({
        code: "custom",
        message: "completedAt must not precede startedAt",
        path: ["completedAt"],
      });
    }

    if ((step.status === "completed" || step.status === "failed" || step.status === "cancelled") &&
      !step.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: `${step.status} steps require completedAt`,
        path: ["completedAt"],
      });
    }

    if (step.status === "running" && step.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Running steps must not include completedAt",
        path: ["completedAt"],
      });
    }

    if (step.status === "pending" && step.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Pending steps must not include completedAt",
        path: ["completedAt"],
      });
    }

    if (step.status === "running" && !step.startedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Running steps require startedAt",
        path: ["startedAt"],
      });
    }

    if (step.status === "failed" && !step.errorSummary) {
      ctx.addIssue({
        code: "custom",
        message: "Failed steps require an error summary",
        path: ["errorSummary"],
      });
    }
  });
export type WorkflowStepState = z.infer<typeof WorkflowStepStateSchema>;

function validateWorkflowSteps(
  steps: WorkflowStep[],
  ctx: z.RefinementCtx,
): void {
  const stepIds = new Set<string>();
  const duplicateIds = new Set<string>();

  for (const step of steps) {
    if (stepIds.has(step.id)) duplicateIds.add(step.id);
    stepIds.add(step.id);
  }

  for (const duplicateId of duplicateIds) {
    ctx.addIssue({
      code: "custom",
      message: `Duplicate workflow step ID: ${duplicateId}`,
      path: ["steps"],
    });
  }

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    for (const dependency of step.dependencies) {
      if (dependency === step.id) {
        ctx.addIssue({
          code: "custom",
          message: `Step "${step.id}" cannot depend on itself`,
          path: ["steps", index, "dependencies"],
        });
      } else if (!stepIds.has(dependency)) {
        ctx.addIssue({
          code: "custom",
          message: `Unknown dependency "${dependency}" for step "${step.id}"`,
          path: ["steps", index, "dependencies"],
        });
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const dependenciesById = new Map(steps.map((step) => [step.id, step.dependencies]));

  function visit(stepId: string): boolean {
    if (visiting.has(stepId)) return false;
    if (visited.has(stepId)) return true;
    visiting.add(stepId);
    for (const dependency of dependenciesById.get(stepId) ?? []) {
      if (stepIds.has(dependency) && !visit(dependency)) {
        return false;
      }
    }
    visiting.delete(stepId);
    visited.add(stepId);
    return true;
  }

  for (const step of steps) {
    if (!visit(step.id)) {
      ctx.addIssue({
        code: "custom",
        message: "Workflow dependencies must not contain a cycle",
        path: ["steps"],
      });
      break;
    }
  }
}

/** Immutable workflow topology and metadata. */
export const WorkflowDefinitionSchema = z
  .object({
    id: WorkflowIdSchema,
    name: z.string().trim().min(1),
    version: z.string().trim().min(1),
    description: z.string().trim().optional(),
    steps: z.array(WorkflowStepSchema).min(1),
  })
  .strict()
  .superRefine((workflow, ctx) => validateWorkflowSteps(workflow.steps, ctx));
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

/** Completed-step references are persisted by step ID, not by executable state. */
export const WorkflowStateSchema = z
  .object({
    workflowId: WorkflowIdSchema,
    workflowRunId: WorkflowRunIdSchema,
    status: WorkflowStatusSchema,
    currentStepId: z.string().trim().min(1).nullable(),
    nextStepId: z.string().trim().min(1).nullable(),
    completedStepIds: z.array(z.string().trim().min(1)).default([]),
    stepStates: z.array(WorkflowStepStateSchema).min(1),
    pendingApprovalId: z.string().trim().min(1).nullable(),
    startedAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    completedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
  .superRefine((state, ctx) => {
    if (new Date(state.updatedAt).getTime() < new Date(state.startedAt).getTime()) {
      ctx.addIssue({
        code: "custom",
        message: "updatedAt must not precede startedAt",
        path: ["updatedAt"],
      });
    }

    if (state.completedAt) {
      if (new Date(state.completedAt).getTime() < new Date(state.startedAt).getTime()) {
        ctx.addIssue({
          code: "custom",
          message: "Workflow completedAt must not precede startedAt",
          path: ["completedAt"],
        });
      }
      if (new Date(state.completedAt).getTime() < new Date(state.updatedAt).getTime()) {
        ctx.addIssue({
          code: "custom",
          message: "Workflow completedAt must not precede updatedAt",
          path: ["completedAt"],
        });
      }
    }

    if (state.status === "completed" && !state.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Completed workflows require completedAt",
        path: ["completedAt"],
      });
    }

    if ((state.status === "failed" || state.status === "cancelled") && !state.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: `${state.status} workflows require completedAt`,
        path: ["completedAt"],
      });
    }

    if ((state.status === "pending" || state.status === "running" || state.status === "awaiting_approval") &&
      state.completedAt) {
      ctx.addIssue({
        code: "custom",
        message: "Non-terminal workflows must not include completedAt",
        path: ["completedAt"],
      });
    }

    const seen = new Set<string>();
    for (let index = 0; index < state.stepStates.length; index += 1) {
      const stepState = state.stepStates[index];
      if (seen.has(stepState.stepId)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate step state for "${stepState.stepId}"`,
          path: ["stepStates", index, "stepId"],
        });
      }
      seen.add(stepState.stepId);
    }
  });
export type WorkflowState = z.infer<typeof WorkflowStateSchema>;

/** A versioned durable snapshot of workflow state. */
export const CheckpointSchema = z
  .object({
    id: z.string().trim().min(1),
    workflowId: WorkflowIdSchema,
    workflowRunId: WorkflowRunIdSchema,
    version: z.number().int().positive(),
    stateRevision: z.number().int().positive(),
    state: WorkflowStateSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((checkpoint, ctx) => {
    if (new Date(checkpoint.createdAt).getTime() <
      new Date(checkpoint.state.startedAt).getTime()) {
      ctx.addIssue({
        code: "custom",
        message: "Checkpoint creation must not precede workflow start",
        path: ["createdAt"],
      });
    }
  });
export type Checkpoint = z.infer<typeof CheckpointSchema>;

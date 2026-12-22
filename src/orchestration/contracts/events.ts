import { z } from "zod";
import { WorkflowIdSchema, WorkflowRunIdSchema } from "./workflow";

/** Shared envelope for every DEVGUARD AI lifecycle event. */
export const LifecycleEventEnvelopeSchema = z
  .object({
    eventId: z.string().trim().min(1),
    workflowId: WorkflowIdSchema,
    workflowRunId: WorkflowRunIdSchema,
    sequence: z.number().int().positive(),
    timestamp: z.string().datetime({ offset: true }),
  })
  .strict();

const WorkflowPayloadSchema = z
  .object({
    message: z.string().trim().min(1).optional(),
  })
  .strict();

const WorkflowCompletionPayloadSchema = z
  .object({
    message: z.string().trim().min(1).optional(),
  })
  .strict();

const WorkflowFailurePayloadSchema = z
  .object({
    errorCode: z.string().trim().min(1),
    message: z.string().trim().min(1),
  })
  .strict();

const StepPayloadSchema = z
  .object({
    stepId: z.string().trim().min(1),
  })
  .strict();

const StepFailurePayloadSchema = z
  .object({
    stepId: z.string().trim().min(1),
    errorCode: z.string().trim().min(1),
    message: z.string().trim().min(1),
  })
  .strict();

export const LifecycleEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("workflow.started"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: WorkflowPayloadSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("workflow.completed"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: WorkflowCompletionPayloadSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("workflow.failed"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: WorkflowFailurePayloadSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("step.started"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: StepPayloadSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("step.completed"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: StepPayloadSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("step.failed"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: StepFailurePayloadSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("retry.scheduled"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: z
        .object({
          stepId: z.string().trim().min(1),
          attempt: z.number().int().positive(),
          scheduledAt: z.string().datetime({ offset: true }),
          reason: z.string().trim().min(1),
        })
        .strict(),
    })
    .strict()
    .superRefine((event, ctx) => {
      if (new Date(event.payload.scheduledAt).getTime() <
        new Date(event.timestamp).getTime()) {
        ctx.addIssue({
          code: "custom",
          message: "scheduledAt must not precede the retry event timestamp",
          path: ["payload", "scheduledAt"],
        });
      }
    }),
  z
    .object({
      type: z.literal("approval.requested"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: z
        .object({
          approvalId: z.string().trim().min(1),
          reason: z.string().trim().min(1),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal("approval.decided"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: z
        .object({
          approvalId: z.string().trim().min(1),
          decision: z.enum(["approved", "rejected"]),
          decidedBy: z.string().trim().min(1),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal("checkpoint.saved"),
      ...LifecycleEventEnvelopeSchema.shape,
      payload: z
        .object({
          checkpointId: z.string().trim().min(1),
          checkpointVersion: z.number().int().positive(),
        })
        .strict(),
    })
    .strict(),
]);

export type LifecycleEvent = z.infer<typeof LifecycleEventSchema>;
/** Persistence-facing name for lifecycle events. */
export type WorkflowEvent = LifecycleEvent;
export const WorkflowEventSchema = LifecycleEventSchema;

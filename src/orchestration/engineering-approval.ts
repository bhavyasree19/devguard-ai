import { z } from "zod";

export const ApprovalDecisionSchema = z.enum(["approved", "rejected", "cancelled"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalRequestSchema = z.object({
  approvalId: z.string().trim().min(1),
  workflowRunId: z.string().trim().min(1),
  requestedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  reason: z.string().trim().min(1),
  requestedBy: z.string().trim().min(1),
}).strict();
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalRecordSchema = z.object({
  approvalId: z.string().trim().min(1),
  workflowRunId: z.string().trim().min(1),
  decision: ApprovalDecisionSchema,
  decidedAt: z.string().datetime({ offset: true }),
  decidedBy: z.string().trim().min(1),
  reason: z.string().trim().min(1).optional(),
}).strict();
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export class ApprovalNotFoundError extends Error {
  constructor(readonly approvalId: string) {
    super(`Approval "${approvalId}" was not found`);
  }
}

export class ApprovalAlreadyDecidedError extends Error {
  constructor(readonly approvalId: string) {
    super(`Approval "${approvalId}" was already decided`);
  }
}

/** In-memory approval-history boundary. SQLite persistence can be added later without changing workflow ownership. */
export class EngineeringApprovalCoordinator {
  private readonly requests = new Map<string, ApprovalRequest>();
  private readonly records = new Map<string, ApprovalRecord>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  request(request: ApprovalRequest): ApprovalRequest {
    const validated = ApprovalRequestSchema.parse(request);
    if (this.requests.has(validated.approvalId)) throw new Error(`Approval "${validated.approvalId}" already exists`);
    this.requests.set(validated.approvalId, validated);
    return { ...validated };
  }

  decide(record: ApprovalRecord): ApprovalRecord {
    const validated = ApprovalRecordSchema.parse(record);
    if (!this.requests.has(validated.approvalId)) throw new ApprovalNotFoundError(validated.approvalId);
    if (this.records.has(validated.approvalId)) throw new ApprovalAlreadyDecidedError(validated.approvalId);
    this.records.set(validated.approvalId, validated);
    return { ...validated };
  }

  expireApproval(approvalId: string, decidedBy = "system"): ApprovalRecord {
    const request = this.requests.get(approvalId);
    if (!request) throw new ApprovalNotFoundError(approvalId);
    if (this.records.has(approvalId)) throw new ApprovalAlreadyDecidedError(approvalId);
    const record = ApprovalRecordSchema.parse({
      approvalId,
      workflowRunId: request.workflowRunId,
      decision: "cancelled",
      decidedAt: this.now().toISOString(),
      decidedBy,
      reason: "Approval expired",
    });
    this.records.set(approvalId, record);
    return { ...record };
  }

  getHistory(approvalId: string): readonly ApprovalRecord[] {
    const record = this.records.get(approvalId);
    return record ? [{ ...record }] : [];
  }
}

import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AgentExecutionSchema } from "../execution/execution-contracts";
import {
  ARCHITECTURE_ANALYST_AGENT_ID,
  ARCHITECTURE_ANALYST_DEFINITION,
} from "../agent-definitions";
import {
  verifySignedRetryApproval,
  TrustedApproverRegistry,
  RETRY_APPROVAL_FAILURE_CODE,
  RETRY_APPROVAL_FAILURE_MESSAGE,
  type SignedRetryApproval,
  type VerifiedRetryApproval,
} from "../retry-approval-signatures";

export const ApprovalOutcomeSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "cancelled",
  "expired",
]);
export type ApprovalOutcome = z.infer<typeof ApprovalOutcomeSchema>;

export const ApprovalRequestRecordSchema = z.object({
  approvalId: z.string().trim().min(1),
  workflowRunId: z.string().trim().min(1),
  stepId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  requestedBy: z.string().trim().min(1),
  requestedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
}).strict();
export type ApprovalRequestRecord = z.infer<typeof ApprovalRequestRecordSchema>;

export const ApprovalDecisionRecordSchema = z.object({
  approvalId: z.string().trim().min(1),
  outcome: z.enum(["approved", "rejected", "cancelled"]),
  decidedBy: z.string().trim().min(1),
  decidedAt: z.string().datetime({ offset: true }),
  decisionReason: z.string().trim().min(1).optional(),
}).strict();
export type ApprovalDecisionRecord = z.infer<typeof ApprovalDecisionRecordSchema>;

export const StoredApprovalSchema = ApprovalRequestRecordSchema.extend({
  outcome: ApprovalOutcomeSchema,
  decidedBy: z.string().trim().min(1).nullable(),
  decidedAt: z.string().datetime({ offset: true }).nullable(),
  decisionReason: z.string().trim().min(1).nullable(),
}).strict();
export type StoredApproval = z.infer<typeof StoredApprovalSchema>;

const ExactScopeIdentifierSchema = z.string().trim().min(1).refine(
  (value) => !value.includes("*") && !value.includes("?") && value.toLowerCase() !== "all",
  "Wildcard and global identifiers are not allowed",
);

const ArchitectureGroundingRemediationReasonSchema = z.string().trim().min(1).max(4000)
  .superRefine((reason, ctx) => {
    const normalized = reason.toLowerCase();
    if (!normalized.includes("architecture") ||
      !normalized.includes("grounding") ||
      !/\b(fixed|corrected|remediated)\b/.test(normalized) ||
      !/after the original (?:failed )?attempt/.test(normalized)) {
      ctx.addIssue({
        code: "custom",
        message: "The reason must state that the Architecture grounding defect was fixed after the original attempt",
      });
    }
  });

export const RetryOverrideRequestSchema = z.object({
  overrideId: ExactScopeIdentifierSchema,
  workflowRunId: ExactScopeIdentifierSchema,
  failedExecutionId: ExactScopeIdentifierSchema,
  agentId: z.literal(ARCHITECTURE_ANALYST_AGENT_ID),
  agentName: z.literal("Architecture & Impact Analyst"),
  originalConfiguredMaximumAttempts: z.literal(1),
  authorizedAdditionalAttempts: z.literal(1),
  requestedBy: z.string().trim().min(1),
  requestedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  remediationReason: ArchitectureGroundingRemediationReasonSchema,
}).strict().superRefine((request, ctx) => {
  if (new Date(request.expiresAt).getTime() <= new Date(request.requestedAt).getTime()) {
    ctx.addIssue({
      code: "custom",
      path: ["expiresAt"],
      message: "The override expiry must be after its request time",
    });
  }
});
export type RetryOverrideRequest = z.infer<typeof RetryOverrideRequestSchema>;

export const RetryOverrideConsumptionStatusSchema = z.enum(["unused", "consumed"]);
export type RetryOverrideConsumptionStatus = z.infer<typeof RetryOverrideConsumptionStatusSchema>;

export const StoredRetryOverrideSchema = RetryOverrideRequestSchema.extend({
  originalFailureCode: z.string().trim().min(1),
  originalFailureMessage: z.string().trim().min(1),
  approvalStatus: ApprovalOutcomeSchema,
  approvedBy: z.string().trim().min(1).nullable(),
  approvedAt: z.string().datetime({ offset: true }).nullable(),
  consumptionStatus: RetryOverrideConsumptionStatusSchema,
  consumedAt: z.string().datetime({ offset: true }).nullable(),
}).strict().superRefine((override, ctx) => {
  if (override.consumptionStatus === "consumed" && !override.consumedAt) {
    ctx.addIssue({
      code: "custom",
      path: ["consumedAt"],
      message: "Consumed overrides require a consumption timestamp",
    });
  }
  if (override.consumptionStatus === "unused" && override.consumedAt) {
    ctx.addIssue({
      code: "custom",
      path: ["consumedAt"],
      message: "Unused overrides must not include a consumption timestamp",
    });
  }
});
export type StoredRetryOverride = z.infer<typeof StoredRetryOverrideSchema>;

export const RetryOverrideConsumptionInputSchema = z.object({
  overrideId: z.string().trim().min(1),
  workflowRunId: z.string().trim().min(1),
  failedExecutionId: z.string().trim().min(1),
  agentId: z.literal(ARCHITECTURE_ANALYST_AGENT_ID),
  originalConfiguredMaximumAttempts: z.literal(1),
  remediationReason: ArchitectureGroundingRemediationReasonSchema,
  consumedAt: z.string().datetime({ offset: true }),
}).strict();
export type RetryOverrideConsumptionInput = z.infer<typeof RetryOverrideConsumptionInputSchema>;

export class ApprovalStoreError extends Error {
  constructor(message: string) {
    super(message);
  }
}
export class ApprovalNotFoundError extends ApprovalStoreError {}
export class ApprovalAlreadyDecidedError extends ApprovalStoreError {}
export class ApprovalExpiredError extends ApprovalStoreError {}
export class RetryOverrideNotFoundError extends ApprovalStoreError {}
export class RetryOverrideNotAuthorizedError extends ApprovalStoreError {}
export class RetryOverrideAlreadyConsumedError extends ApprovalStoreError {}
export class RetryOverrideTransactionRequiredError extends ApprovalStoreError {}
export class RetryApprovalSignatureRequiredError extends ApprovalStoreError {}

export function formatRetryOverrideApprovalPrompt(override: StoredRetryOverride): string {
  return [
    "One-time retry override approval requested",
    `Override ID: ${override.overrideId}`,
    `Workflow ID: ${override.workflowRunId}`,
    `Failed execution ID: ${override.failedExecutionId}`,
    `Agent: ${override.agentName} (${override.agentId})`,
    `Original failure: ${override.originalFailureCode}: ${override.originalFailureMessage}`,
    `Original configured maximum attempts: ${override.originalConfiguredMaximumAttempts}`,
    `Reason: ${override.remediationReason}`,
    `Scope: exactly one additional attempt for this failed execution only`,
    `Expiry: ${override.expiresAt}`,
  ].join("\n");
}

export class SqliteApprovalStore {
  constructor(private readonly database: DatabaseSync) {}

  importSignedRetryOverride(
    signedApproval: SignedRetryApproval,
    registry: TrustedApproverRegistry,
    now = new Date(),
  ): { readonly override: StoredRetryOverride; readonly verified: VerifiedRetryApproval } {
    const verified = verifySignedRetryApproval(signedApproval, registry, now);
    const payload = verified.payload;
    const request = RetryOverrideRequestSchema.parse({
      overrideId: payload.retryOverrideId,
      workflowRunId: payload.workflowRunId,
      failedExecutionId: payload.failedExecutionId,
      agentId: payload.agentId,
      agentName: payload.agentName,
      originalConfiguredMaximumAttempts: payload.originalConfiguredMaximumAttempts,
      authorizedAdditionalAttempts: payload.authorizedAdditionalAttempts,
      requestedBy: verified.actorReference,
      requestedAt: payload.issuedAt,
      expiresAt: payload.expiresAt,
      remediationReason: payload.remediationReason,
    });
    if (this.database.isTransaction) {
      throw new RetryOverrideTransactionRequiredError(
        "A signed retry approval import must own its SQLite transaction",
      );
    }

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const executionRow = this.database.prepare(`
        SELECT e.execution_json, e.status, e.workflow_run_id, e.step_id, e.agent_id,
               w.workflow_id
        FROM agent_executions e
        JOIN workflow_runs w ON w.workflow_run_id = e.workflow_run_id
        WHERE e.workflow_run_id = ? AND e.execution_id = ?
      `).get(request.workflowRunId, request.failedExecutionId);
      if (!executionRow ||
        String(executionRow.status) !== "failed" ||
        String(executionRow.agent_id) !== request.agentId ||
        String(executionRow.workflow_id) !== "stage-4-11-4-pull-the-plug" ||
        ARCHITECTURE_ANALYST_DEFINITION.executionPolicy.maxAttempts !== 1) {
        throw new RetryOverrideNotAuthorizedError(
          "The signed approval must target the retained failed Architecture execution",
        );
      }
      const execution = AgentExecutionSchema.parse(
        JSON.parse(String(executionRow.execution_json)) as unknown,
      );
      if (execution.executionId !== request.failedExecutionId ||
        execution.workflowRunId !== request.workflowRunId ||
        execution.stepId !== String(executionRow.step_id) ||
        execution.agentId !== request.agentId ||
        execution.status !== "failed" ||
        execution.attempt !== 1 ||
        execution.error?.code !== RETRY_APPROVAL_FAILURE_CODE ||
        execution.error.message !== RETRY_APPROVAL_FAILURE_MESSAGE) {
        throw new RetryOverrideNotAuthorizedError(
          "The signed approval does not match the retained Architecture failure evidence",
        );
      }

      const retryAttemptCount = this.database.prepare(`
        SELECT COUNT(*) AS count FROM agent_executions
        WHERE workflow_run_id = ? AND step_id = ? AND attempt > 1
      `).get(request.workflowRunId, String(executionRow.step_id));
      if (!retryAttemptCount || Number(retryAttemptCount.count) !== 0) {
        throw new RetryOverrideNotAuthorizedError(
          "An Architecture retry already exists for the signed approval scope",
        );
      }

      const existing = this.database.prepare(`
        SELECT a.outcome, a.workflow_run_id AS approval_workflow_run_id,
               a.step_id AS approval_step_id, a.reason AS approval_reason,
               a.requested_at, a.expires_at,
               d.workflow_run_id, d.failed_execution_id, d.agent_id, d.agent_name,
               d.original_max_attempts, d.authorized_additional_attempts,
               d.original_failure_code, d.original_failure_message, d.remediation_reason
        FROM workflow_approvals a
        LEFT JOIN retry_override_details d ON d.override_id = a.approval_id
        WHERE a.approval_id = ?
      `).get(request.overrideId);
      if (existing) {
        if (String(existing.outcome) !== "pending" ||
          String(existing.approval_workflow_run_id) !== request.workflowRunId ||
          String(existing.approval_step_id) !== String(executionRow.step_id) ||
          String(existing.approval_reason) !== request.remediationReason ||
          String(existing.requested_at) !== request.requestedAt ||
          String(existing.expires_at) !== request.expiresAt ||
          String(existing.workflow_run_id) !== request.workflowRunId ||
          String(existing.failed_execution_id) !== request.failedExecutionId ||
          String(existing.agent_id) !== request.agentId ||
          String(existing.agent_name) !== request.agentName ||
          Number(existing.original_max_attempts) !== 1 ||
          Number(existing.authorized_additional_attempts) !== 1 ||
          String(existing.original_failure_code) !== RETRY_APPROVAL_FAILURE_CODE ||
          String(existing.original_failure_message) !== RETRY_APPROVAL_FAILURE_MESSAGE ||
          String(existing.remediation_reason) !== request.remediationReason) {
          throw new ApprovalAlreadyDecidedError(
            `Approval "${request.overrideId}" already exists with a different scope or decision`,
          );
        }
      } else {
        this.database.prepare(`
          INSERT INTO workflow_approvals (
            approval_id, workflow_run_id, step_id, reason, requested_by,
            requested_at, expires_at, outcome, decided_by, decided_at,
            decision_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)
        `).run(
          request.overrideId,
          request.workflowRunId,
          String(executionRow.step_id),
          request.remediationReason,
          verified.actorReference,
          request.requestedAt,
          request.expiresAt,
          verified.actorReference,
          verified.verifiedAt,
          "Verified Ed25519 retry-override approval",
        );
        this.database.prepare(`
          INSERT INTO retry_override_details (
            override_id, workflow_run_id, failed_execution_id, agent_id, agent_name,
            original_max_attempts, authorized_additional_attempts,
            original_failure_code, original_failure_message, remediation_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          request.overrideId,
          request.workflowRunId,
          request.failedExecutionId,
          request.agentId,
          request.agentName,
          request.originalConfiguredMaximumAttempts,
          request.authorizedAdditionalAttempts,
          execution.error?.code,
          execution.error?.message,
          request.remediationReason,
        );
      }

      const approvalRow = this.database.prepare(`
        SELECT outcome FROM workflow_approvals WHERE approval_id = ?
      `).get(request.overrideId);
      if (String(approvalRow?.outcome) === "pending") {
        const updated = this.database.prepare(`
          UPDATE workflow_approvals
          SET requested_by = ?, outcome = 'approved', decided_by = ?,
              decided_at = ?, decision_reason = ?
          WHERE approval_id = ? AND outcome = 'pending'
        `).run(
          verified.actorReference,
          verified.actorReference,
          verified.verifiedAt,
          "Verified Ed25519 retry-override approval",
          request.overrideId,
        );
        if (updated.changes !== 1) {
          throw new ApprovalAlreadyDecidedError(
            `Approval "${request.overrideId}" already has a decision`,
          );
        }
      }

      this.database.prepare(`
        INSERT INTO retry_override_approval_audit (
          approval_id, retry_override_id, payload_version, canonical_payload,
          signature, key_fingerprint, nonce, verified_at, audit_metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        request.overrideId,
        request.overrideId,
        payload.payloadVersion,
        verified.canonicalPayload,
        verified.signature,
        verified.keyFingerprint,
        payload.nonce,
        verified.verifiedAt,
        JSON.stringify(verified.auditMetadata),
      );
      this.database.exec("COMMIT");
      return {
        override: this.getRetryOverride(request.overrideId, verified.verifiedAt),
        verified,
      };
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      if (error instanceof ApprovalStoreError) throw error;
      throw new ApprovalStoreError(error instanceof Error ? error.message : String(error));
    }
  }

  getRetryApprovalAudit(overrideId: string): {
    readonly approvalId: string;
    readonly retryOverrideId: string;
    readonly payloadVersion: number;
    readonly canonicalPayload: string;
    readonly signature: string;
    readonly keyFingerprint: string;
    readonly nonce: string;
    readonly verifiedAt: string;
    readonly auditMetadata: string;
  } {
    const row = this.database.prepare(`
      SELECT * FROM retry_override_approval_audit WHERE retry_override_id = ?
    `).get(overrideId);
    if (!row) throw new RetryOverrideNotFoundError(
      `Verified retry approval audit for "${overrideId}" was not found`,
    );
    return {
      approvalId: String(row.approval_id),
      retryOverrideId: String(row.retry_override_id),
      payloadVersion: Number(row.payload_version),
      canonicalPayload: String(row.canonical_payload),
      signature: String(row.signature),
      keyFingerprint: String(row.key_fingerprint),
      nonce: String(row.nonce),
      verifiedAt: String(row.verified_at),
      auditMetadata: String(row.audit_metadata),
    };
  }

  requestRetryOverride(input: RetryOverrideRequest): StoredRetryOverride {
    const request = RetryOverrideRequestSchema.parse(input);
    if (this.database.isTransaction) {
      throw new RetryOverrideTransactionRequiredError(
        "A retry override request cannot start inside another transaction",
      );
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const executionRow = this.database.prepare(`
        SELECT execution_json, status, workflow_run_id, step_id, agent_id
        FROM agent_executions
        WHERE workflow_run_id = ? AND execution_id = ?
      `).get(request.workflowRunId, request.failedExecutionId);
      if (!executionRow ||
        String(executionRow.status) !== "failed" ||
        String(executionRow.agent_id) !== request.agentId) {
        throw new RetryOverrideNotAuthorizedError(
          "The override must target a failed execution for the specified workflow and agent",
        );
      }

      const execution = AgentExecutionSchema.parse(
        JSON.parse(String(executionRow.execution_json)) as unknown,
      );
      if (execution.executionId !== request.failedExecutionId ||
        execution.workflowRunId !== request.workflowRunId ||
        execution.stepId !== String(executionRow.step_id) ||
        execution.agentId !== request.agentId ||
        execution.status !== "failed" ||
        !execution.error) {
        throw new RetryOverrideNotAuthorizedError(
          "The persisted execution record does not match the failed workflow, step, agent, and failure evidence",
        );
      }
      if (execution.error.code !== "HALLUCINATED_MODULE_REFERENCE") {
        throw new RetryOverrideNotAuthorizedError(
          "This override is limited to the retained Architecture grounding failure",
        );
      }

      this.database.prepare(`
        INSERT INTO workflow_approvals (
          approval_id, workflow_run_id, step_id, reason, requested_by,
          requested_at, expires_at, outcome
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(
        request.overrideId,
        request.workflowRunId,
        String(executionRow.step_id),
        request.remediationReason,
        request.requestedBy,
        request.requestedAt,
        request.expiresAt,
      );
      this.database.prepare(`
        INSERT INTO retry_override_details (
          override_id, workflow_run_id, failed_execution_id, agent_id, agent_name,
          original_max_attempts, authorized_additional_attempts,
          original_failure_code, original_failure_message, remediation_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        request.overrideId,
        request.workflowRunId,
        request.failedExecutionId,
        request.agentId,
        request.agentName,
        request.originalConfiguredMaximumAttempts,
        request.authorizedAdditionalAttempts,
        execution.error.code,
        execution.error.message,
        request.remediationReason,
      );
      this.database.exec("COMMIT");
      return this.getRetryOverride(request.overrideId, request.requestedAt);
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      if (error instanceof ApprovalStoreError) throw error;
      throw new ApprovalStoreError(error instanceof Error ? error.message : String(error));
    }
  }

  getRetryOverride(overrideId: string, now = new Date().toISOString()): StoredRetryOverride {
    const row = this.database.prepare(`
      SELECT d.*, a.requested_by, a.requested_at, a.expires_at, a.outcome,
             a.decided_by, a.decided_at
      FROM retry_override_details d
      JOIN workflow_approvals a ON a.approval_id = d.override_id
      WHERE d.override_id = ?
    `).get(overrideId);
    if (!row) throw new RetryOverrideNotFoundError(`Retry override "${overrideId}" was not found`);
    const expiresAt = String(row.expires_at);
    const storedOutcome = ApprovalOutcomeSchema.parse(String(row.outcome));
    const approvalStatus = (storedOutcome === "pending" || storedOutcome === "approved") &&
      new Date(now).getTime() >= new Date(expiresAt).getTime()
      ? "expired"
      : storedOutcome;
    return StoredRetryOverrideSchema.parse({
      overrideId: String(row.override_id),
      workflowRunId: String(row.workflow_run_id),
      failedExecutionId: String(row.failed_execution_id),
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      originalConfiguredMaximumAttempts: Number(row.original_max_attempts),
      authorizedAdditionalAttempts: Number(row.authorized_additional_attempts),
      requestedBy: String(row.requested_by),
      requestedAt: String(row.requested_at),
      expiresAt,
      remediationReason: String(row.remediation_reason),
      originalFailureCode: String(row.original_failure_code),
      originalFailureMessage: String(row.original_failure_message),
      approvalStatus,
      approvedBy: storedOutcome === "approved" && row.decided_by != null
        ? String(row.decided_by)
        : null,
      approvedAt: storedOutcome === "approved" && row.decided_at != null
        ? String(row.decided_at)
        : null,
      consumptionStatus: Number(row.consumed) === 1 ? "consumed" : "unused",
      consumedAt: row.consumed_at == null ? null : String(row.consumed_at),
    });
  }

  consumeRetryOverride(input: RetryOverrideConsumptionInput): StoredRetryOverride {
    const consumption = RetryOverrideConsumptionInputSchema.parse(input);
    if (!this.database.isTransaction) {
      throw new RetryOverrideTransactionRequiredError(
        "Retry override consumption must share the retry-execution transaction",
      );
    }

    const existing = this.getRetryOverride(consumption.overrideId, consumption.consumedAt);
    if (existing.consumptionStatus === "consumed") {
      throw new RetryOverrideAlreadyConsumedError(
        `Retry override "${consumption.overrideId}" was already consumed`,
      );
    }

    const updated = this.database.prepare(`
      UPDATE retry_override_details
      SET consumed = 1, consumed_at = ?
      WHERE override_id = ?
        AND workflow_run_id = ?
        AND failed_execution_id = ?
        AND agent_id = ?
        AND original_max_attempts = ?
        AND authorized_additional_attempts = 1
        AND remediation_reason = ?
        AND consumed = 0
        AND EXISTS (
          SELECT 1 FROM workflow_approvals a
          WHERE a.approval_id = retry_override_details.override_id
            AND a.workflow_run_id = retry_override_details.workflow_run_id
            AND a.outcome = 'approved'
            AND julianday(a.expires_at) > julianday(?)
        )
        AND EXISTS (
          SELECT 1 FROM retry_override_approval_audit signed_approval
          WHERE signed_approval.approval_id = retry_override_details.override_id
            AND signed_approval.retry_override_id = retry_override_details.override_id
        )
    `).run(
      consumption.consumedAt,
      consumption.overrideId,
      consumption.workflowRunId,
      consumption.failedExecutionId,
      consumption.agentId,
      consumption.originalConfiguredMaximumAttempts,
      consumption.remediationReason,
      consumption.consumedAt,
    );
    if (updated.changes !== 1) {
      const latest = this.getRetryOverride(consumption.overrideId, consumption.consumedAt);
      if (latest.consumptionStatus === "consumed") {
        throw new RetryOverrideAlreadyConsumedError(
          `Retry override "${consumption.overrideId}" was already consumed`,
        );
      }
      throw new RetryOverrideNotAuthorizedError(
        `Retry override "${consumption.overrideId}" is not approved, is expired, or does not match this retry`,
      );
    }
    return this.getRetryOverride(consumption.overrideId, consumption.consumedAt);
  }

  request(input: ApprovalRequestRecord): ApprovalRequestRecord {
    const request = ApprovalRequestRecordSchema.parse(input);
    try {
      this.database.prepare(`
        INSERT INTO workflow_approvals (
          approval_id, workflow_run_id, step_id, reason, requested_by,
          requested_at, expires_at, outcome
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(
        request.approvalId,
        request.workflowRunId,
        request.stepId,
        request.reason,
        request.requestedBy,
        request.requestedAt,
        request.expiresAt,
      );
    } catch (error) {
      throw new ApprovalStoreError(error instanceof Error ? error.message : String(error));
    }
    return { ...request };
  }

  decide(input: ApprovalDecisionRecord): StoredApproval {
    const decision = ApprovalDecisionRecordSchema.parse(input);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.database.prepare(`
        SELECT * FROM workflow_approvals WHERE approval_id = ?
      `).get(decision.approvalId);
      if (!row) throw new ApprovalNotFoundError(`Approval "${decision.approvalId}" was not found`);
      const retryOverride = this.database.prepare(`
        SELECT 1 AS found FROM retry_override_details WHERE override_id = ?
      `).get(decision.approvalId);
      if (retryOverride && decision.outcome === "approved") {
        throw new RetryApprovalSignatureRequiredError(
          "Retry overrides can only be approved by importing a verified signed approval",
        );
      }
      if (String(row.outcome) !== "pending") {
        throw new ApprovalAlreadyDecidedError(`Approval "${decision.approvalId}" already has a decision`);
      }
      if (new Date(decision.decidedAt).getTime() >= new Date(String(row.expires_at)).getTime()) {
        this.database.prepare(`
          UPDATE workflow_approvals
          SET outcome = 'expired', decided_by = 'system', decided_at = ?, decision_reason = 'Expired'
          WHERE approval_id = ? AND outcome = 'pending'
        `).run(decision.decidedAt, decision.approvalId);
        this.database.exec("COMMIT");
        throw new ApprovalExpiredError(`Approval "${decision.approvalId}" has expired`);
      }
      const updated = this.database.prepare(`
        UPDATE workflow_approvals
        SET outcome = ?, decided_by = ?, decided_at = ?, decision_reason = ?
        WHERE approval_id = ? AND outcome = 'pending'
      `).run(
        decision.outcome,
        decision.decidedBy,
        decision.decidedAt,
        decision.decisionReason ?? null,
        decision.approvalId,
      );
      if (updated.changes !== 1) {
        throw new ApprovalAlreadyDecidedError(`Approval "${decision.approvalId}" already has a decision`);
      }
      this.database.exec("COMMIT");
      return this.get(decision.approvalId);
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  expire(approvalId: string, decidedAt: string): StoredApproval {
    const timestamp = z.string().datetime({ offset: true }).parse(decidedAt);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.database.prepare(`
        SELECT * FROM workflow_approvals WHERE approval_id = ?
      `).get(approvalId);
      if (!row) throw new ApprovalNotFoundError(`Approval "${approvalId}" was not found`);
      if (String(row.outcome) !== "pending") {
        throw new ApprovalAlreadyDecidedError(`Approval "${approvalId}" already has a decision`);
      }
      const updated = this.database.prepare(`
        UPDATE workflow_approvals
        SET outcome = 'expired', decided_by = 'system', decided_at = ?, decision_reason = 'Expired'
        WHERE approval_id = ? AND outcome = 'pending'
      `).run(timestamp, approvalId);
      if (updated.changes !== 1) {
        throw new ApprovalAlreadyDecidedError(`Approval "${approvalId}" already has a decision`);
      }
      this.database.exec("COMMIT");
      return this.get(approvalId);
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  get(approvalId: string): StoredApproval {
    const row = this.database.prepare(`
      SELECT * FROM workflow_approvals WHERE approval_id = ?
    `).get(approvalId);
    if (!row) throw new ApprovalNotFoundError(`Approval "${approvalId}" was not found`);
    return StoredApprovalSchema.parse({
      approvalId: String(row.approval_id),
      workflowRunId: String(row.workflow_run_id),
      stepId: String(row.step_id),
      reason: String(row.reason),
      requestedBy: String(row.requested_by),
      requestedAt: String(row.requested_at),
      expiresAt: String(row.expires_at),
      outcome: String(row.outcome),
      decidedBy: row.decided_by == null ? null : String(row.decided_by),
      decidedAt: row.decided_at == null ? null : String(row.decided_at),
      decisionReason: row.decision_reason == null ? null : String(row.decision_reason),
    });
  }

  findPendingByWorkflowStep(workflowRunId: string, stepId: string): StoredApproval | null {
    const row = this.database.prepare(`
      SELECT * FROM workflow_approvals
      WHERE workflow_run_id = ? AND step_id = ?
      ORDER BY requested_at DESC
      LIMIT 1
    `).get(workflowRunId, stepId);
    if (!row) return null;
    return StoredApprovalSchema.parse({
      approvalId: String(row.approval_id),
      workflowRunId: String(row.workflow_run_id),
      stepId: String(row.step_id),
      reason: String(row.reason),
      requestedBy: String(row.requested_by),
      requestedAt: String(row.requested_at),
      expiresAt: String(row.expires_at),
      outcome: String(row.outcome),
      decidedBy: row.decided_by == null ? null : String(row.decided_by),
      decidedAt: row.decided_at == null ? null : String(row.decided_at),
      decisionReason: row.decision_reason == null ? null : String(row.decision_reason),
    });
  }

  findByWorkflowStep(workflowRunId: string, stepId: string): StoredApproval | null {
    const row = this.database.prepare(`
      SELECT * FROM workflow_approvals
      WHERE workflow_run_id = ? AND step_id = ?
      ORDER BY requested_at DESC
      LIMIT 1
    `).get(workflowRunId, stepId);
    if (!row) return null;
    return this.parseRow(row);
  }

  private parseRow(row: Record<string, unknown>): StoredApproval {
    return StoredApprovalSchema.parse({
      approvalId: String(row.approval_id),
      workflowRunId: String(row.workflow_run_id),
      stepId: String(row.step_id),
      reason: String(row.reason),
      requestedBy: String(row.requested_by),
      requestedAt: String(row.requested_at),
      expiresAt: String(row.expires_at),
      outcome: String(row.outcome),
      decidedBy: row.decided_by == null ? null : String(row.decided_by),
      decidedAt: row.decided_at == null ? null : String(row.decided_at),
      decisionReason: row.decision_reason == null ? null : String(row.decision_reason),
    });
  }
}

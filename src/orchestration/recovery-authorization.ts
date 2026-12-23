import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AgentExecutionSchema } from "./execution/execution-contracts";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
} from "./contracts/workflow";
import {
  RECOVERY_DECISION_APPROVER_SCOPE,
  SignedCanonicalPayloadSchema,
  verifyCanonicalEd25519PayloadSignature,
  type TrustedApproverRegistry,
  type SignedCanonicalPayload,
} from "./retry-approval-signatures";

export const RECOVERY_AUTHORIZATION_SCHEMA_VERSION = 1 as const;
export const RECOVERY_WORKFLOW_ID = "devguard-engineering-workflow" as const;
export const RECOVERY_WORKFLOW_RUN_ID =
  "engineering-acceptance-4-11-7-20261223053558-857a54f0" as const;
export const RECOVERY_WORKFLOW_REVISION = 12 as const;
export const RECOVERY_QA_EXECUTION_ID =
  "8c6d4675-4968-4af2-91ae-c1b6b9020758" as const;
export const RECOVERY_QA_STEP_ID = "qa-validation" as const;
export const RECOVERY_QA_AGENT_ID = "qa-test-intelligence" as const;

export const RecoveryDecisionSchema = z.enum([
  "preserve_and_investigate",
  "mark_interrupted",
  "authorize_qa_retry",
]);
export type RecoveryDecision = z.infer<typeof RecoveryDecisionSchema>;

const RecoveryActionScopeSchema = z.enum([
  "investigation_only_no_workflow_mutation",
  "qa_execution_only_record_confirmed_interruption_via_supported_transition",
  "qa_execution_only_permission_for_one_attempt_2_via_orchestration",
]);

const BackendOutcomeSchema = z.enum([
  "unknown",
  "not_invoked",
  "interrupted",
  "completed_unpersisted",
]);

const IdentityReferenceSchema = z.string().trim().min(1).max(512)
  .refine(
    (value) => !/\s|[*?]/.test(value) && value.toLowerCase() !== "all",
    "Identity references must be exact, non-global references",
  );

export const RecoveryDecisionEvidenceSchema = z.object({
  backendOutcome: BackendOutcomeSchema,
  processStatus: z.enum(["unknown", "no_matching_process_observed"]),
  completionPersisted: z.literal(false),
  externalEvidenceReferences: z.array(z.string().trim().min(1).max(1024)).max(32),
  backendStoppedConfirmed: z.boolean(),
  completionRuledOut: z.boolean(),
  duplicateExecutionRiskAccepted: z.boolean(),
  duplicateExecutionRiskAssessment: z.string().trim().min(1).max(4000).nullable(),
}).strict();
export type RecoveryDecisionEvidence = z.infer<typeof RecoveryDecisionEvidenceSchema>;

export const RecoveryDecisionPayloadSchema = z.object({
  schemaVersion: z.literal(RECOVERY_AUTHORIZATION_SCHEMA_VERSION),
  authorizationId: z.string().uuid(),
  workflowId: z.literal(RECOVERY_WORKFLOW_ID),
  workflowRunId: z.literal(RECOVERY_WORKFLOW_RUN_ID),
  workflowRevision: z.literal(RECOVERY_WORKFLOW_REVISION),
  executionId: z.literal(RECOVERY_QA_EXECUTION_ID),
  stepId: z.literal(RECOVERY_QA_STEP_ID),
  agentId: z.literal(RECOVERY_QA_AGENT_ID),
  originalExecutionStatus: z.literal("running"),
  originalAttempt: z.literal(1),
  sourceEvidenceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  evidence: RecoveryDecisionEvidenceSchema,
  decision: RecoveryDecisionSchema,
  decisionReason: z.string().trim().min(10).max(4000),
  actionScope: RecoveryActionScopeSchema,
  issuedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  nonce: z.string().uuid(),
  approverIdentityReference: IdentityReferenceSchema,
}).strict().superRefine((payload, ctx) => {
  if (new Date(payload.expiresAt).getTime() <= new Date(payload.issuedAt).getTime()) {
    ctx.addIssue({
      code: "custom",
      path: ["expiresAt"],
      message: "Recovery authorization expiry must be after its issue time",
    });
  }

  const expectedScope = recoveryActionScope(payload.decision);
  if (payload.actionScope !== expectedScope) {
    ctx.addIssue({
      code: "custom",
      path: ["actionScope"],
      message: "The action scope does not match the selected recovery decision",
    });
  }

  if (payload.decision === "mark_interrupted" &&
    (payload.evidence.backendOutcome !== "interrupted" ||
      !payload.evidence.backendStoppedConfirmed ||
      !payload.evidence.completionRuledOut ||
      payload.evidence.externalEvidenceReferences.length === 0)) {
    ctx.addIssue({
      code: "custom",
      path: ["evidence"],
      message: "Marking interrupted requires evidence that QA stopped, did not complete, and has an external evidence reference",
    });
  }

  if (payload.decision === "authorize_qa_retry" &&
    (!payload.evidence.duplicateExecutionRiskAccepted ||
      !payload.evidence.duplicateExecutionRiskAssessment ||
      payload.evidence.externalEvidenceReferences.length === 0)) {
    ctx.addIssue({
      code: "custom",
      path: ["evidence"],
      message: "A QA retry authorization requires an explicit duplicate-execution risk assessment, acceptance, and evidence reference",
    });
  }
});
export type RecoveryDecisionPayload = z.infer<typeof RecoveryDecisionPayloadSchema>;

export const SignedRecoveryDecisionSchema = SignedCanonicalPayloadSchema;
export type SignedRecoveryDecision = SignedCanonicalPayload;

export interface StrandedQaRecoverySnapshot {
  readonly workflowId: typeof RECOVERY_WORKFLOW_ID;
  readonly workflowRunId: typeof RECOVERY_WORKFLOW_RUN_ID;
  readonly workflowRevision: typeof RECOVERY_WORKFLOW_REVISION;
  readonly executionId: typeof RECOVERY_QA_EXECUTION_ID;
  readonly stepId: typeof RECOVERY_QA_STEP_ID;
  readonly agentId: typeof RECOVERY_QA_AGENT_ID;
  readonly executionStatus: "running";
  readonly attempt: 1;
  readonly sourceEvidenceSha256: string;
}

export interface VerifiedRecoveryDecision {
  readonly payload: RecoveryDecisionPayload;
  readonly canonicalPayload: string;
  readonly signature: string;
  readonly keyFingerprint: string;
  readonly approverIdentityReference: string;
  readonly verifiedAt: string;
  readonly auditMetadata: {
    readonly algorithm: "Ed25519";
    readonly registryVersion: 2;
    readonly scope: typeof RECOVERY_DECISION_APPROVER_SCOPE;
  };
}

export class RecoveryAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoveryAuthorizationError";
  }
}

function recoveryActionScope(decision: RecoveryDecision): z.infer<typeof RecoveryActionScopeSchema> {
  switch (decision) {
    case "preserve_and_investigate":
      return "investigation_only_no_workflow_mutation";
    case "mark_interrupted":
      return "qa_execution_only_record_confirmed_interruption_via_supported_transition";
    case "authorize_qa_retry":
      return "qa_execution_only_permission_for_one_attempt_2_via_orchestration";
  }
}

function orderedPayload(payload: RecoveryDecisionPayload): RecoveryDecisionPayload {
  return {
    schemaVersion: payload.schemaVersion,
    authorizationId: payload.authorizationId,
    workflowId: payload.workflowId,
    workflowRunId: payload.workflowRunId,
    workflowRevision: payload.workflowRevision,
    executionId: payload.executionId,
    stepId: payload.stepId,
    agentId: payload.agentId,
    originalExecutionStatus: payload.originalExecutionStatus,
    originalAttempt: payload.originalAttempt,
    sourceEvidenceSha256: payload.sourceEvidenceSha256,
    evidence: {
      backendOutcome: payload.evidence.backendOutcome,
      processStatus: payload.evidence.processStatus,
      completionPersisted: payload.evidence.completionPersisted,
      externalEvidenceReferences: [...payload.evidence.externalEvidenceReferences],
      backendStoppedConfirmed: payload.evidence.backendStoppedConfirmed,
      completionRuledOut: payload.evidence.completionRuledOut,
      duplicateExecutionRiskAccepted: payload.evidence.duplicateExecutionRiskAccepted,
      duplicateExecutionRiskAssessment: payload.evidence.duplicateExecutionRiskAssessment,
    },
    decision: payload.decision,
    decisionReason: payload.decisionReason,
    actionScope: payload.actionScope,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    nonce: payload.nonce,
    approverIdentityReference: payload.approverIdentityReference,
  };
}

export function canonicalizeRecoveryDecisionPayload(input: unknown): string {
  const payload = RecoveryDecisionPayloadSchema.parse(input);
  return JSON.stringify(orderedPayload(payload));
}

export function createRecoveryDecisionPayload(input: {
  readonly snapshot: StrandedQaRecoverySnapshot;
  readonly decision: RecoveryDecision;
  readonly decisionReason: string;
  readonly approverIdentityReference: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly nonce?: string;
  readonly authorizationId?: string;
  readonly evidence?: RecoveryDecisionEvidence;
}): RecoveryDecisionPayload {
  const evidence = input.evidence ?? {
    backendOutcome: "unknown",
    processStatus: "unknown",
    completionPersisted: false,
    externalEvidenceReferences: [],
    backendStoppedConfirmed: false,
    completionRuledOut: false,
    duplicateExecutionRiskAccepted: false,
    duplicateExecutionRiskAssessment: null,
  };
  return RecoveryDecisionPayloadSchema.parse({
    schemaVersion: RECOVERY_AUTHORIZATION_SCHEMA_VERSION,
    authorizationId: input.authorizationId ?? randomUUID(),
    workflowId: input.snapshot.workflowId,
    workflowRunId: input.snapshot.workflowRunId,
    workflowRevision: input.snapshot.workflowRevision,
    executionId: input.snapshot.executionId,
    stepId: input.snapshot.stepId,
    agentId: input.snapshot.agentId,
    originalExecutionStatus: input.snapshot.executionStatus,
    originalAttempt: input.snapshot.attempt,
    sourceEvidenceSha256: input.snapshot.sourceEvidenceSha256,
    evidence,
    decision: input.decision,
    decisionReason: input.decisionReason,
    actionScope: recoveryActionScope(input.decision),
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    nonce: input.nonce ?? randomUUID(),
    approverIdentityReference: input.approverIdentityReference,
  });
}

function assertPayloadMatchesSnapshot(
  payload: RecoveryDecisionPayload,
  snapshot: StrandedQaRecoverySnapshot,
): void {
  if (payload.workflowId !== snapshot.workflowId ||
    payload.workflowRunId !== snapshot.workflowRunId ||
    payload.workflowRevision !== snapshot.workflowRevision ||
    payload.executionId !== snapshot.executionId ||
    payload.stepId !== snapshot.stepId ||
    payload.agentId !== snapshot.agentId ||
    payload.originalExecutionStatus !== snapshot.executionStatus ||
    payload.originalAttempt !== snapshot.attempt ||
    payload.sourceEvidenceSha256 !== snapshot.sourceEvidenceSha256) {
    throw new RecoveryAuthorizationError(
      "The signed decision does not match the current stranded QA evidence",
    );
  }
}

export function verifySignedRecoveryDecision(
  input: unknown,
  registry: TrustedApproverRegistry,
  snapshot: StrandedQaRecoverySnapshot,
  now = new Date(),
): VerifiedRecoveryDecision {
  const envelope = SignedRecoveryDecisionSchema.parse(input);
  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(envelope.canonicalPayload) as unknown;
  } catch {
    throw new RecoveryAuthorizationError("The signed recovery payload is not valid JSON");
  }
  const payload = RecoveryDecisionPayloadSchema.parse(parsedPayload);
  if (canonicalizeRecoveryDecisionPayload(payload) !== envelope.canonicalPayload) {
    throw new RecoveryAuthorizationError(
      "The recovery decision is not in canonical serialization",
    );
  }
  const issuedAt = new Date(payload.issuedAt).getTime();
  const expiresAt = new Date(payload.expiresAt).getTime();
  const nowMs = now.getTime();
  if (issuedAt > nowMs) {
    throw new RecoveryAuthorizationError("The recovery decision was issued in the future");
  }
  if (expiresAt <= issuedAt || expiresAt <= nowMs) {
    throw new RecoveryAuthorizationError("The recovery decision has expired or has an invalid validity interval");
  }
  assertPayloadMatchesSnapshot(payload, snapshot);

  const verified = verifyCanonicalEd25519PayloadSignature(
    envelope,
    registry,
    RECOVERY_DECISION_APPROVER_SCOPE,
    now,
  );
  if (verified.signerIdentityReference !== payload.approverIdentityReference) {
    throw new RecoveryAuthorizationError(
      "The signed approver identity reference does not match the trusted key record",
    );
  }
  return {
    payload,
    canonicalPayload: verified.canonicalPayload,
    signature: verified.signature,
    keyFingerprint: verified.keyFingerprint,
    approverIdentityReference: verified.signerIdentityReference,
    verifiedAt: verified.verifiedAt,
    auditMetadata: {
      algorithm: verified.auditMetadata.algorithm,
      registryVersion: verified.auditMetadata.registryVersion,
      scope: RECOVERY_DECISION_APPROVER_SCOPE,
    },
  };
}

function parseJson(value: unknown, label: string): unknown {
  try {
    return JSON.parse(String(value)) as unknown;
  } catch {
    throw new RecoveryAuthorizationError(`${label} contains invalid JSON`);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function requireRecord<T extends Record<string, unknown>>(
  value: T | undefined,
  message: string,
): T {
  if (!value) throw new RecoveryAuthorizationError(message);
  return value;
}

function assertExecutionColumns(
  execution: z.infer<typeof AgentExecutionSchema>,
  row: Record<string, unknown>,
): void {
  if (execution.executionId !== String(row.execution_id) ||
    execution.workflowRunId !== String(row.workflow_run_id) ||
    execution.stepId !== String(row.step_id) ||
    execution.agentId !== String(row.agent_id) ||
    execution.status !== String(row.status) ||
    execution.attempt !== Number(row.attempt) ||
    execution.isRetry !== (Number(row.is_retry) === 1) ||
    (execution.parentExecutionId ?? null) !== (row.parent_execution_id ?? null) ||
    (execution.completedAt ?? null) !== (row.completed_at ?? null)) {
    throw new RecoveryAuthorizationError(
      "The QA execution JSON disagrees with its indexed SQLite columns",
    );
  }
}

export function readStrandedQaRecoverySnapshot(
  databasePath: string,
): StrandedQaRecoverySnapshot {
  if (!existsSync(databasePath)) {
    throw new RecoveryAuthorizationError("The retained workflow database does not exist");
  }
  const database = new DatabaseSync(databasePath, {
    readOnly: true,
    enableForeignKeyConstraints: true,
  });
  try {
    const schema = database.prepare(`
      SELECT schema_version FROM schema_metadata WHERE singleton_id = 1
    `).get() as { schema_version?: unknown } | undefined;
    if (!schema || Number(schema.schema_version) !== 6) {
      throw new RecoveryAuthorizationError("The retained workflow database is not schema version 6");
    }

    const workflowRow = requireRecord(
      database.prepare(`
        SELECT workflow_run_id, workflow_id, definition_json, state_json,
               status, revision, created_at, updated_at
        FROM workflow_runs WHERE workflow_run_id = ?
      `).get(RECOVERY_WORKFLOW_RUN_ID) as Record<string, unknown> | undefined,
      "The retained Stage 4.11.7 workflow was not found",
    );
    if (String(workflowRow.workflow_id) !== RECOVERY_WORKFLOW_ID ||
      String(workflowRow.status) !== "running" ||
      Number(workflowRow.revision) !== RECOVERY_WORKFLOW_REVISION) {
      throw new RecoveryAuthorizationError(
        "The retained workflow ID, status, or revision no longer matches the expected QA recovery target",
      );
    }
    const definition = WorkflowDefinitionSchema.parse(
      parseJson(workflowRow.definition_json, "Workflow definition"),
    );
    const state = WorkflowStateSchema.parse(parseJson(workflowRow.state_json, "Workflow state"));
    if (definition.id !== RECOVERY_WORKFLOW_ID ||
      state.workflowId !== RECOVERY_WORKFLOW_ID ||
      state.workflowRunId !== RECOVERY_WORKFLOW_RUN_ID ||
      state.status !== "running") {
      throw new RecoveryAuthorizationError("The workflow definition or state identity is inconsistent");
    }
    const stepDefinition = definition.steps.find((step) => step.id === RECOVERY_QA_STEP_ID);
    const stepState = state.stepStates.find((step) => step.stepId === RECOVERY_QA_STEP_ID);
    const lastHistory = stepState?.executionHistory.at(-1);
    if (stepDefinition?.agentId !== RECOVERY_QA_AGENT_ID ||
      stepState?.status !== "running" ||
      stepState.executionId !== RECOVERY_QA_EXECUTION_ID ||
      stepState.attemptCount !== 1 ||
      lastHistory?.executionId !== RECOVERY_QA_EXECUTION_ID ||
      lastHistory.attempt !== 1 ||
      lastHistory.outcome !== "running") {
      throw new RecoveryAuthorizationError(
        "The QA step state or execution history no longer matches the stranded attempt",
      );
    }

    const executionRow = requireRecord(
      database.prepare(`
        SELECT execution_id, workflow_run_id, step_id, agent_id, parent_execution_id,
               attempt, is_retry, status, started_at, completed_at, execution_json
        FROM agent_executions WHERE workflow_run_id = ? AND execution_id = ?
      `).get(RECOVERY_WORKFLOW_RUN_ID, RECOVERY_QA_EXECUTION_ID) as
        Record<string, unknown> | undefined,
      "The stranded QA execution row was not found",
    );
    const execution = AgentExecutionSchema.parse(
      parseJson(executionRow.execution_json, "QA execution"),
    );
    assertExecutionColumns(execution, executionRow);
    if (String(executionRow.step_id) !== RECOVERY_QA_STEP_ID ||
      String(executionRow.agent_id) !== RECOVERY_QA_AGENT_ID ||
      String(executionRow.status) !== "running" ||
      Number(executionRow.attempt) !== 1 ||
      Number(executionRow.is_retry) !== 0 ||
      executionRow.parent_execution_id !== null ||
      execution.completedAt !== undefined ||
      execution.output !== undefined ||
      execution.error !== undefined) {
      throw new RecoveryAuthorizationError(
        "The QA execution is no longer an unresolved first attempt",
      );
    }

    const events = database.prepare(`
      SELECT sequence, event_id, event_type, timestamp, event_json
      FROM workflow_events
      WHERE workflow_run_id = ?
      ORDER BY sequence
    `).all(RECOVERY_WORKFLOW_RUN_ID) as Record<string, unknown>[];
    const lastEvent = events.at(-1);
    if (!lastEvent || Number(lastEvent.sequence) !== 9 ||
      String(lastEvent.event_id) !== `${RECOVERY_QA_EXECUTION_ID}-started` ||
      String(lastEvent.event_type) !== "step.started") {
      throw new RecoveryAuthorizationError(
        "The lifecycle event tail no longer matches the unresolved QA start",
      );
    }
    const lastEventPayload = parseJson(lastEvent.event_json, "QA start event") as {
      payload?: { stepId?: unknown };
    };
    if (lastEventPayload.payload?.stepId !== RECOVERY_QA_STEP_ID) {
      throw new RecoveryAuthorizationError("The final lifecycle event is not the expected QA start");
    }

    const sourceEvidence = {
      schemaVersion: Number(schema.schema_version),
      workflow: {
        workflowRunId: String(workflowRow.workflow_run_id),
        workflowId: String(workflowRow.workflow_id),
        definitionJson: String(workflowRow.definition_json),
        stateJson: String(workflowRow.state_json),
        status: String(workflowRow.status),
        revision: Number(workflowRow.revision),
        createdAt: String(workflowRow.created_at),
        updatedAt: String(workflowRow.updated_at),
      },
      execution: {
        executionId: String(executionRow.execution_id),
        workflowRunId: String(executionRow.workflow_run_id),
        stepId: String(executionRow.step_id),
        agentId: String(executionRow.agent_id),
        parentExecutionId: executionRow.parent_execution_id ?? null,
        attempt: Number(executionRow.attempt),
        isRetry: Number(executionRow.is_retry) === 1,
        status: String(executionRow.status),
        startedAt: String(executionRow.started_at),
        completedAt: executionRow.completed_at ?? null,
        executionJson: String(executionRow.execution_json),
      },
      events: events.map((event) => ({
        sequence: Number(event.sequence),
        eventId: String(event.event_id),
        type: String(event.event_type),
        timestamp: String(event.timestamp),
        eventJson: String(event.event_json),
      })),
    };
    return {
      workflowId: RECOVERY_WORKFLOW_ID,
      workflowRunId: RECOVERY_WORKFLOW_RUN_ID,
      workflowRevision: RECOVERY_WORKFLOW_REVISION,
      executionId: RECOVERY_QA_EXECUTION_ID,
      stepId: RECOVERY_QA_STEP_ID,
      agentId: RECOVERY_QA_AGENT_ID,
      executionStatus: "running",
      attempt: 1,
      sourceEvidenceSha256: sha256(JSON.stringify(sourceEvidence)),
    };
  } finally {
    database.close();
  }
}


import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  RECOVERY_DECISION_APPROVER_SCOPE,
  type TrustedApproverRegistry,
} from "../retry-approval-signatures";
import {
  RecoveryDecisionPayloadSchema,
  RecoveryAuthorizationError,
  canonicalizeRecoveryDecisionPayload,
  verifySignedRecoveryDecision,
  type SignedRecoveryDecision,
  type StrandedQaRecoverySnapshot,
  type VerifiedRecoveryDecision,
} from "../recovery-authorization";

const RECOVERY_AUTHORIZATION_SCHEMA_VERSION = 1;

export const RecoveryAuthorizationAuditEventSchema = z.object({
  eventId: z.string().uuid(),
  authorizationId: z.string().uuid(),
  eventType: z.enum(["authorized", "consumed"]),
  occurredAt: z.string().datetime({ offset: true }),
  keyFingerprint: z.string().regex(/^ed25519-sha256:[0-9a-f]{64}$/),
  approverIdentityReference: z.string().trim().min(1).max(512),
  decision: z.enum([
    "preserve_and_investigate",
    "mark_interrupted",
    "authorize_qa_retry",
  ]),
  sourceEvidenceSha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type RecoveryAuthorizationAuditEvent = z.infer<
  typeof RecoveryAuthorizationAuditEventSchema
>;

export const StoredRecoveryAuthorizationSchema = z.object({
  payload: RecoveryDecisionPayloadSchema,
  canonicalPayload: z.string().min(1),
  signature: z.string().min(1),
  keyFingerprint: z.string().regex(/^ed25519-sha256:[0-9a-f]{64}$/),
  approverIdentityReference: z.string().trim().min(1).max(512),
  verifiedAt: z.string().datetime({ offset: true }),
  auditMetadata: z.object({
    algorithm: z.literal("Ed25519"),
    registryVersion: z.literal(2),
    scope: z.literal(RECOVERY_DECISION_APPROVER_SCOPE),
  }).strict(),
  consumedAt: z.string().datetime({ offset: true }).nullable(),
}).strict();
export type StoredRecoveryAuthorization = z.infer<
  typeof StoredRecoveryAuthorizationSchema
>;

export class RecoveryAuthorizationStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoveryAuthorizationStoreError";
  }
}

export class RecoveryAuthorizationNotFoundError extends RecoveryAuthorizationStoreError {
  constructor(authorizationId: string) {
    super(`Recovery authorization "${authorizationId}" was not found`);
    this.name = "RecoveryAuthorizationNotFoundError";
  }
}

export class RecoveryAuthorizationReplayError extends RecoveryAuthorizationStoreError {
  constructor(message = "The recovery authorization nonce, signature, or ID was already used") {
    super(message);
    this.name = "RecoveryAuthorizationReplayError";
  }
}

export class RecoveryAuthorizationConflictError extends RecoveryAuthorizationStoreError {
  constructor(message = "A different decision already exists for this workflow and QA execution") {
    super(message);
    this.name = "RecoveryAuthorizationConflictError";
  }
}

export class RecoveryAuthorizationAlreadyConsumedError extends RecoveryAuthorizationStoreError {
  constructor(authorizationId: string) {
    super(`Recovery authorization "${authorizationId}" was already consumed`);
    this.name = "RecoveryAuthorizationAlreadyConsumedError";
  }
}

export class RecoveryAuthorizationExpiredError extends RecoveryAuthorizationStoreError {
  constructor(authorizationId: string) {
    super(`Recovery authorization "${authorizationId}" has expired`);
    this.name = "RecoveryAuthorizationExpiredError";
  }
}

export class RecoveryAuthorizationTransactionRequiredError extends RecoveryAuthorizationStoreError {
  constructor(message: string) {
    super(message);
    this.name = "RecoveryAuthorizationTransactionRequiredError";
  }
}

const expectedTables = [
  "recovery_authorization_audit",
  "recovery_authorization_metadata",
  "recovery_authorizations",
].sort();

export class SqliteRecoveryAuthorizationStore {
  constructor(
    private readonly database: DatabaseSync,
    options: { readonly readOnly?: boolean } = {},
  ) {
    this.initialize(options.readOnly ?? false);
  }

  importSignedDecision(
    signedDecision: SignedRecoveryDecision,
    registry: TrustedApproverRegistry,
    snapshot: StrandedQaRecoverySnapshot,
    now = new Date(),
  ): { readonly authorization: StoredRecoveryAuthorization; readonly verified: VerifiedRecoveryDecision } {
    if (this.database.isTransaction) {
      throw new RecoveryAuthorizationTransactionRequiredError(
        "Recovery decision verification and persistence must own their SQLite transaction",
      );
    }

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const verified = verifySignedRecoveryDecision(signedDecision, registry, snapshot, now);
      const payload = verified.payload;
      const replay = this.database.prepare(`
        SELECT authorization_id FROM recovery_authorizations
        WHERE authorization_id = ? OR nonce = ? OR signature = ?
      `).get(payload.authorizationId, payload.nonce, verified.signature);
      if (replay) throw new RecoveryAuthorizationReplayError();
      const conflict = this.database.prepare(`
        SELECT authorization_id FROM recovery_authorizations
        WHERE workflow_run_id = ? AND execution_id = ?
      `).get(payload.workflowRunId, payload.executionId);
      if (conflict) throw new RecoveryAuthorizationConflictError();

      this.database.prepare(`
        INSERT INTO recovery_authorizations (
          authorization_id, workflow_id, workflow_run_id, workflow_revision,
          execution_id, step_id, agent_id, original_execution_status,
          original_attempt, source_evidence_sha256, decision, action_scope,
          expires_at, nonce, approver_identity_reference, canonical_payload,
          signature, key_fingerprint, verified_at, audit_metadata_json,
          consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(
        payload.authorizationId,
        payload.workflowId,
        payload.workflowRunId,
        payload.workflowRevision,
        payload.executionId,
        payload.stepId,
        payload.agentId,
        payload.originalExecutionStatus,
        payload.originalAttempt,
        payload.sourceEvidenceSha256,
        payload.decision,
        payload.actionScope,
        payload.expiresAt,
        payload.nonce,
        verified.approverIdentityReference,
        verified.canonicalPayload,
        verified.signature,
        verified.keyFingerprint,
        verified.verifiedAt,
        JSON.stringify(verified.auditMetadata),
      );
      this.appendAuditEvent({
        eventId: randomUUID(),
        authorizationId: payload.authorizationId,
        eventType: "authorized",
        occurredAt: verified.verifiedAt,
        keyFingerprint: verified.keyFingerprint,
        approverIdentityReference: verified.approverIdentityReference,
        decision: payload.decision,
        sourceEvidenceSha256: payload.sourceEvidenceSha256,
      });
      this.database.exec("COMMIT");
      return { authorization: this.get(payload.authorizationId), verified };
    } catch (error) {
      this.rollback();
      this.translateInsertError(error);
      throw error;
    }
  }

  consumeAuthorization(
    authorizationId: string,
    registry: TrustedApproverRegistry,
    snapshot: StrandedQaRecoverySnapshot,
    now = new Date(),
  ): StoredRecoveryAuthorization {
    if (this.database.isTransaction) {
      throw new RecoveryAuthorizationTransactionRequiredError(
        "Recovery authorization consumption must own its SQLite transaction",
      );
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const authorization = this.get(authorizationId);
      if (authorization.consumedAt !== null) {
        throw new RecoveryAuthorizationAlreadyConsumedError(authorizationId);
      }
      if (new Date(authorization.payload.expiresAt).getTime() <= now.getTime()) {
        throw new RecoveryAuthorizationExpiredError(authorizationId);
      }

      const verified = verifySignedRecoveryDecision({
        canonicalPayload: authorization.canonicalPayload,
        signature: authorization.signature,
        keyFingerprint: authorization.keyFingerprint,
      }, registry, snapshot, now);
      if (verified.payload.authorizationId !== authorizationId ||
        verified.approverIdentityReference !== authorization.approverIdentityReference) {
        throw new RecoveryAuthorizationError(
          "The persisted recovery authorization does not match its signed identity or ID",
        );
      }

      const updated = this.database.prepare(`
        UPDATE recovery_authorizations
        SET consumed_at = ?
        WHERE authorization_id = ? AND consumed_at IS NULL AND expires_at > ?
      `).run(now.toISOString(), authorizationId, now.toISOString());
      if (updated.changes !== 1) {
        const fresh = this.get(authorizationId);
        if (fresh.consumedAt !== null) {
          throw new RecoveryAuthorizationAlreadyConsumedError(authorizationId);
        }
        throw new RecoveryAuthorizationExpiredError(authorizationId);
      }

      this.appendAuditEvent({
        eventId: randomUUID(),
        authorizationId,
        eventType: "consumed",
        occurredAt: now.toISOString(),
        keyFingerprint: verified.keyFingerprint,
        approverIdentityReference: verified.approverIdentityReference,
        decision: verified.payload.decision,
        sourceEvidenceSha256: verified.payload.sourceEvidenceSha256,
      });
      this.database.exec("COMMIT");
      return this.get(authorizationId);
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  get(authorizationId: string): StoredRecoveryAuthorization {
    const row = this.database.prepare(`
      SELECT * FROM recovery_authorizations WHERE authorization_id = ?
    `).get(authorizationId) as Record<string, unknown> | undefined;
    if (!row) throw new RecoveryAuthorizationNotFoundError(authorizationId);

    let parsedPayload: unknown;
    let auditMetadata: unknown;
    try {
      parsedPayload = JSON.parse(String(row.canonical_payload)) as unknown;
      auditMetadata = JSON.parse(String(row.audit_metadata_json)) as unknown;
    } catch {
      throw new RecoveryAuthorizationStoreError(
        `Recovery authorization "${authorizationId}" contains invalid JSON`,
      );
    }
    const payload = RecoveryDecisionPayloadSchema.parse(parsedPayload);
    if (canonicalizeRecoveryDecisionPayload(payload) !== String(row.canonical_payload) ||
      payload.authorizationId !== String(row.authorization_id) ||
      payload.workflowId !== String(row.workflow_id) ||
      payload.workflowRunId !== String(row.workflow_run_id) ||
      payload.workflowRevision !== Number(row.workflow_revision) ||
      payload.executionId !== String(row.execution_id) ||
      payload.stepId !== String(row.step_id) ||
      payload.agentId !== String(row.agent_id) ||
      payload.originalExecutionStatus !== String(row.original_execution_status) ||
      payload.originalAttempt !== Number(row.original_attempt) ||
      payload.sourceEvidenceSha256 !== String(row.source_evidence_sha256) ||
      payload.decision !== String(row.decision) ||
      payload.actionScope !== String(row.action_scope) ||
      payload.expiresAt !== String(row.expires_at) ||
      payload.nonce !== String(row.nonce)) {
      throw new RecoveryAuthorizationStoreError(
        `Recovery authorization "${authorizationId}" disagrees with its indexed audit columns`,
      );
    }
    return StoredRecoveryAuthorizationSchema.parse({
      payload,
      canonicalPayload: String(row.canonical_payload),
      signature: String(row.signature),
      keyFingerprint: String(row.key_fingerprint),
      approverIdentityReference: String(row.approver_identity_reference),
      verifiedAt: String(row.verified_at),
      auditMetadata,
      consumedAt: row.consumed_at == null ? null : String(row.consumed_at),
    });
  }

  listAuditEvents(authorizationId: string): readonly RecoveryAuthorizationAuditEvent[] {
    const rows = this.database.prepare(`
      SELECT event_json FROM recovery_authorization_audit
      WHERE authorization_id = ? ORDER BY sequence
    `).all(authorizationId) as Array<{ event_json: unknown }>;
    return rows.map((row) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.event_json)) as unknown;
      } catch {
        throw new RecoveryAuthorizationStoreError(
          `Recovery authorization audit for "${authorizationId}" contains invalid JSON`,
        );
      }
      return RecoveryAuthorizationAuditEventSchema.parse(parsed);
    });
  }

  private initialize(readOnly: boolean): void {
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA busy_timeout = 5000");
    const tables = (this.database.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all() as Array<{ name: string }>).map((row) => row.name);

    if (tables.length === 0 && readOnly) {
      throw new RecoveryAuthorizationStoreError(
        "The selected recovery database has not been initialized",
      );
    }
    if (tables.length > 0 && JSON.stringify(tables) !== JSON.stringify(expectedTables)) {
      throw new RecoveryAuthorizationStoreError(
        "The selected recovery database is not an empty or compatible authorization database",
      );
    }
    if (!readOnly) {
      this.database.exec("PRAGMA journal_mode = WAL");
      this.database.exec("PRAGMA synchronous = FULL");
    }
    if (tables.length === 0) {
      this.database.exec(`
        CREATE TABLE recovery_authorization_metadata (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          schema_version INTEGER NOT NULL CHECK (schema_version = ${RECOVERY_AUTHORIZATION_SCHEMA_VERSION})
        );
        INSERT INTO recovery_authorization_metadata (singleton_id, schema_version)
          VALUES (1, ${RECOVERY_AUTHORIZATION_SCHEMA_VERSION});

        CREATE TABLE recovery_authorizations (
          authorization_id TEXT PRIMARY KEY NOT NULL,
          workflow_id TEXT NOT NULL CHECK (workflow_id = 'devguard-engineering-workflow'),
          workflow_run_id TEXT NOT NULL CHECK (
            workflow_run_id = 'engineering-acceptance-4-11-7-20261223053558-857a54f0'
          ),
          workflow_revision INTEGER NOT NULL CHECK (workflow_revision = 12),
          execution_id TEXT NOT NULL CHECK (
            execution_id = '8c6d4675-4968-4af2-91ae-c1b6b9020758'
          ),
          step_id TEXT NOT NULL CHECK (step_id = 'qa-validation'),
          agent_id TEXT NOT NULL CHECK (agent_id = 'qa-test-intelligence'),
          original_execution_status TEXT NOT NULL CHECK (original_execution_status = 'running'),
          original_attempt INTEGER NOT NULL CHECK (original_attempt = 1),
          source_evidence_sha256 TEXT NOT NULL,
          decision TEXT NOT NULL CHECK (
            decision IN ('preserve_and_investigate', 'mark_interrupted', 'authorize_qa_retry')
          ),
          action_scope TEXT NOT NULL CHECK (
            action_scope IN (
              'investigation_only_no_workflow_mutation',
              'qa_execution_only_record_confirmed_interruption_via_supported_transition',
              'qa_execution_only_permission_for_one_attempt_2_via_orchestration'
            )
          ),
          expires_at TEXT NOT NULL,
          nonce TEXT NOT NULL UNIQUE,
          approver_identity_reference TEXT NOT NULL,
          canonical_payload TEXT NOT NULL CHECK (json_valid(canonical_payload)),
          signature TEXT NOT NULL UNIQUE,
          key_fingerprint TEXT NOT NULL,
          verified_at TEXT NOT NULL,
          audit_metadata_json TEXT NOT NULL CHECK (json_valid(audit_metadata_json)),
          consumed_at TEXT,
          UNIQUE (workflow_run_id, execution_id)
        );

        CREATE TABLE recovery_authorization_audit (
          authorization_id TEXT NOT NULL
            REFERENCES recovery_authorizations(authorization_id) ON DELETE RESTRICT,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          event_id TEXT NOT NULL UNIQUE,
          event_type TEXT NOT NULL CHECK (event_type IN ('authorized', 'consumed')),
          occurred_at TEXT NOT NULL,
          event_json TEXT NOT NULL CHECK (json_valid(event_json)),
          PRIMARY KEY (authorization_id, sequence),
          UNIQUE (authorization_id, event_type)
        );

        CREATE TRIGGER recovery_authorizations_immutable
        BEFORE UPDATE OF
          authorization_id, workflow_id, workflow_run_id, workflow_revision,
          execution_id, step_id, agent_id, original_execution_status,
          original_attempt, source_evidence_sha256, decision, action_scope,
          expires_at, nonce, approver_identity_reference, canonical_payload,
          signature, key_fingerprint, verified_at, audit_metadata_json
        ON recovery_authorizations
        BEGIN
          SELECT RAISE(ABORT, 'recovery authorization evidence is immutable');
        END;

        CREATE TRIGGER recovery_authorizations_no_delete
        BEFORE DELETE ON recovery_authorizations
        BEGIN
          SELECT RAISE(ABORT, 'recovery authorization evidence cannot be deleted');
        END;

        CREATE TRIGGER recovery_authorization_audit_no_update
        BEFORE UPDATE ON recovery_authorization_audit
        BEGIN
          SELECT RAISE(ABORT, 'recovery authorization audit is append-only');
        END;

        CREATE TRIGGER recovery_authorization_audit_no_delete
        BEFORE DELETE ON recovery_authorization_audit
        BEGIN
          SELECT RAISE(ABORT, 'recovery authorization audit cannot be deleted');
        END;
      `);
      return;
    }

    const metadata = this.database.prepare(`
      SELECT schema_version FROM recovery_authorization_metadata WHERE singleton_id = 1
    `).get() as { schema_version?: unknown } | undefined;
    if (Number(metadata?.schema_version) !== RECOVERY_AUTHORIZATION_SCHEMA_VERSION) {
      throw new RecoveryAuthorizationStoreError(
        "The selected recovery database has an unsupported schema version",
      );
    }
  }

  private appendAuditEvent(eventInput: RecoveryAuthorizationAuditEvent): void {
    const event = RecoveryAuthorizationAuditEventSchema.parse(eventInput);
    const sequence = event.eventType === "authorized" ? 1 : 2;
    this.database.prepare(`
      INSERT INTO recovery_authorization_audit (
        authorization_id, sequence, event_id, event_type, occurred_at, event_json
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      event.authorizationId,
      sequence,
      event.eventId,
      event.eventType,
      event.occurredAt,
      JSON.stringify(event),
    );
  }

  private rollback(): void {
    if (this.database.isTransaction) this.database.exec("ROLLBACK");
  }

  private translateInsertError(error: unknown): void {
    if (!(error instanceof Error)) return;
    const message = error.message;
    if (message.includes("UNIQUE constraint failed: recovery_authorizations.nonce") ||
      message.includes("UNIQUE constraint failed: recovery_authorizations.signature") ||
      message.includes("UNIQUE constraint failed: recovery_authorizations.authorization_id")) {
      throw new RecoveryAuthorizationReplayError();
    }
    if (message.includes(
      "UNIQUE constraint failed: recovery_authorizations.workflow_run_id, recovery_authorizations.execution_id",
    )) {
      throw new RecoveryAuthorizationConflictError();
    }
  }
}

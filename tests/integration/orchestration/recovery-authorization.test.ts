import { createHash, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../../../src/orchestration/engineering-workflow";
import { WorkflowStateSchema } from "../../../src/orchestration/contracts/workflow";
import {
  canonicalizeRecoveryDecisionPayload,
  createRecoveryDecisionPayload,
  readStrandedQaRecoverySnapshot,
  verifySignedRecoveryDecision,
  type RecoveryDecisionPayload,
} from "../../../src/orchestration/recovery-authorization";
import {
  FINGERPRINT_VERIFICATION_METHOD,
  RECOVERY_DECISION_APPROVER_SCOPE,
  TRUSTED_APPROVER_SCOPE,
  retryApproverFingerprint,
  signCanonicalEd25519Payload,
  TrustedApproverAuditEventSchema,
  TrustedApproverRegistry,
  validateTrustedApproverCandidate,
  validateTrustedApproverProvisioning,
  type TrustedApproverScope,
} from "../../../src/orchestration/retry-approval-signatures";
import {
  RecoveryAuthorizationAlreadyConsumedError,
  RecoveryAuthorizationConflictError,
  RecoveryAuthorizationExpiredError,
  RecoveryAuthorizationReplayError,
  SqliteRecoveryAuthorizationStore,
} from "../../../src/orchestration/persistence/sqlite-recovery-authorization-store";

const NOW = new Date("2026-12-23T12:00:00.000Z");
const STARTED_AT = "2026-12-23T05:51:03.742Z";

let directory: string;
let sourceDatabasePath: string;
let recoveryDatabasePath: string;
let registryPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "devguard-qa-recovery-auth-"));
  sourceDatabasePath = join(directory, "retained-copy.sqlite");
  recoveryDatabasePath = join(directory, "recovery.sqlite");
  registryPath = join(directory, "trusted-approvers.json");
  createRetainedEvidenceDatabase(sourceDatabasePath);
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function createRetainedEvidenceDatabase(databasePath: string): void {
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE schema_metadata (singleton_id INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL);
    INSERT INTO schema_metadata VALUES (1, 6);
    CREATE TABLE workflow_runs (
      workflow_run_id TEXT PRIMARY KEY, workflow_id TEXT, definition_json TEXT,
      state_json TEXT, status TEXT, revision INTEGER, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE agent_executions (
      execution_id TEXT PRIMARY KEY, workflow_run_id TEXT, step_id TEXT, agent_id TEXT,
      parent_execution_id TEXT, attempt INTEGER, is_retry INTEGER, status TEXT,
      started_at TEXT, completed_at TEXT, execution_json TEXT
    );
    CREATE TABLE workflow_events (
      workflow_run_id TEXT, sequence INTEGER, event_id TEXT, event_type TEXT,
      timestamp TEXT, event_json TEXT
    );
  `);

  const workflowRunId = "engineering-acceptance-4-11-7-20261223053558-857a54f0";
  const definition = {
    id: ENGINEERING_WORKFLOW_DEFINITION.id,
    name: ENGINEERING_WORKFLOW_DEFINITION.name,
    version: ENGINEERING_WORKFLOW_DEFINITION.version,
    description: ENGINEERING_WORKFLOW_DEFINITION.description,
    steps: [{
      id: "qa-validation",
      name: "QA Validation",
      agentId: "qa-test-intelligence",
      dependencies: [],
    }],
  };
  const state = WorkflowStateSchema.parse({
    workflowId: definition.id,
    workflowRunId,
    status: "running",
    currentStepId: "qa-validation",
    nextStepId: null,
    completedStepIds: [],
    stepStates: [{
      stepId: "qa-validation",
      status: "running",
      startedAt: STARTED_AT,
      executionId: "8c6d4675-4968-4af2-91ae-c1b6b9020758",
      attemptCount: 1,
      executionHistory: [{
        executionId: "8c6d4675-4968-4af2-91ae-c1b6b9020758",
        attempt: 1,
        startedAt: STARTED_AT,
        outcome: "running",
      }],
    }],
    pendingApprovalId: null,
    startedAt: "2026-12-23T05:36:01.069Z",
    updatedAt: STARTED_AT,
  });
  const execution = {
    executionId: "8c6d4675-4968-4af2-91ae-c1b6b9020758",
    workflowRunId,
    stepId: "qa-validation",
    agentId: "qa-test-intelligence",
    correlationId: "test-qa",
    attempt: 1,
    isRetry: false,
    status: "running",
    startedAt: STARTED_AT,
    input: {},
  };
  database.prepare(`
    INSERT INTO workflow_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    workflowRunId,
    definition.id,
    JSON.stringify(definition),
    JSON.stringify(state),
    "running",
    12,
    "2026-12-23T05:36:01.069Z",
    STARTED_AT,
  );
  database.prepare(`
    INSERT INTO agent_executions VALUES (?, ?, ?, ?, NULL, ?, 0, ?, ?, NULL, ?)
  `).run(
    "8c6d4675-4968-4af2-91ae-c1b6b9020758",
    workflowRunId,
    "qa-validation",
    "qa-test-intelligence",
    1,
    "running",
    STARTED_AT,
    JSON.stringify(execution),
  );
  for (let sequence = 1; sequence < 9; sequence += 1) {
    const event = {
      type: sequence % 2 === 1 ? "step.started" : "step.completed",
      eventId: `prior-event-${sequence}`,
      workflowId: definition.id,
      workflowRunId,
      sequence,
      timestamp: STARTED_AT,
      payload: { stepId: `prior-${sequence}` },
    };
    database.prepare(`
      INSERT INTO workflow_events VALUES (?, ?, ?, ?, ?, ?)
    `).run(workflowRunId, sequence, event.eventId, event.type, STARTED_AT, JSON.stringify(event));
  }
  const qaStartEvent = {
    type: "step.started",
    eventId: "8c6d4675-4968-4af2-91ae-c1b6b9020758-started",
    workflowId: definition.id,
    workflowRunId,
    sequence: 9,
    timestamp: STARTED_AT,
    payload: { stepId: "qa-validation" },
  };
  database.prepare(`
    INSERT INTO workflow_events VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    workflowRunId,
    9,
    qaStartEvent.eventId,
    qaStartEvent.type,
    STARTED_AT,
    JSON.stringify(qaStartEvent),
  );
  database.close();
}

function makeAuthority(
  status: "active" | "revoked" = "active",
  scope: TrustedApproverScope = RECOVERY_DECISION_APPROVER_SCOPE,
) {
  const pair = generateKeyPairSync("ed25519");
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const candidate = validateTrustedApproverCandidate(publicKeyPem);
  const provisioned = validateTrustedApproverProvisioning({
    keyId: candidate.keyId,
    verifiedFingerprint: candidate.keyId,
    publicKey: publicKeyPem,
    algorithm: "Ed25519",
    provisioningAuthorizationReference: "test:authorization-record",
    authorizedBy: "test:verified-human-authority",
    provisionedAt: "2026-01-01T00:00:00.000Z",
    fingerprintVerificationMethod: FINGERPRINT_VERIFICATION_METHOD,
    fingerprintVerificationReference: "test:independent-fingerprint-evidence",
    fingerprintVerifiedAt: "2026-01-01T00:00:00.000Z",
    scope,
    expiresAt: null,
  }, NOW);
  const key = status === "active" ? provisioned : {
    ...provisioned,
    status: "revoked" as const,
    revokedAt: "2026-12-22T00:00:00.000Z",
    revocationReason: "Test-only revocation.",
  };
  const provisionEvent = TrustedApproverAuditEventSchema.parse({
    eventId: "1f40d7dc-d9d2-485b-9f4b-5ed1a940b0a7",
    eventType: "provisioned",
    keyId: candidate.keyId,
    authorizationReference: key.provisioningAuthorizationReference,
    authorizedBy: key.authorizedBy,
    fingerprintVerificationReference: key.fingerprintVerificationReference,
    occurredAt: key.provisionedAt,
    previousStatus: "absent",
    resultingStatus: "active",
    reason: null,
  });
  const auditEvents = status === "active" ? [provisionEvent] : [
    provisionEvent,
    TrustedApproverAuditEventSchema.parse({
      eventId: "d12c15d5-0262-4c0d-aad9-aa23ca2fb981",
      eventType: "revoked",
      keyId: candidate.keyId,
      authorizationReference: "test:revocation-record",
      authorizedBy: key.authorizedBy,
      fingerprintVerificationReference: key.fingerprintVerificationReference,
      occurredAt: key.revokedAt,
      previousStatus: "active",
      resultingStatus: "revoked",
      reason: key.revocationReason,
    }),
  ];
  writeFileSync(registryPath, `${JSON.stringify({
    registryVersion: 2,
    approvers: [key],
    auditEvents,
  }, null, 2)}\n`, "utf8");
  return {
    privateKeyPem,
    publicKeyPem,
    fingerprint: retryApproverFingerprint(publicKeyPem),
    registry: TrustedApproverRegistry.fromJsonFile(registryPath, NOW),
  };
}

function makePayload(
  overrides: Partial<Parameters<typeof createRecoveryDecisionPayload>[0]> = {},
): RecoveryDecisionPayload {
  return createRecoveryDecisionPayload({
    snapshot: readStrandedQaRecoverySnapshot(sourceDatabasePath),
    decision: "preserve_and_investigate",
    decisionReason: "Preserve the unresolved execution while additional evidence is collected.",
    approverIdentityReference: "test:verified-human-authority",
    issuedAt: "2026-12-23T11:00:00.000Z",
    expiresAt: "2026-12-23T13:00:00.000Z",
    nonce: "f22bb0b0-60b0-4b54-a60a-fb2b5fe80ea0",
    authorizationId: "9d991c65-a7fc-4ed8-b86d-56e8a779327a",
    ...overrides,
  });
}

function signPayload(
  payload: RecoveryDecisionPayload,
  privateKeyPem: string,
) {
  return signCanonicalEd25519Payload(
    canonicalizeRecoveryDecisionPayload(payload),
    privateKeyPem,
  );
}

function openRecoveryStore(): {
  readonly database: DatabaseSync;
  readonly store: SqliteRecoveryAuthorizationStore;
} {
  const database = new DatabaseSync(recoveryDatabasePath);
  return {
    database,
    store: new SqliteRecoveryAuthorizationStore(database),
  };
}

describe("human-authorized QA recovery decisions", () => {
  it("verifies and persists a correctly signed decision in a separate SQLite database", () => {
    const authority = makeAuthority();
    const snapshot = readStrandedQaRecoverySnapshot(sourceDatabasePath);
    const sourceHashBefore = createHash("sha256")
      .update(readFileSync(sourceDatabasePath))
      .digest("hex");
    const payload = makePayload();
    const signed = signPayload(payload, authority.privateKeyPem);
    const reloadedRegistry = TrustedApproverRegistry.fromJsonFile(registryPath, NOW);
    const verified = verifySignedRecoveryDecision(signed, reloadedRegistry, snapshot, NOW);
    expect(verified).toMatchObject({
      keyFingerprint: authority.fingerprint,
      approverIdentityReference: "test:verified-human-authority",
      payload: {
        decision: "preserve_and_investigate",
        workflowRevision: 12,
        executionId: "8c6d4675-4968-4af2-91ae-c1b6b9020758",
      },
      auditMetadata: {
        scope: RECOVERY_DECISION_APPROVER_SCOPE,
      },
    });

    const { database, store } = openRecoveryStore();
    const saved = store.importSignedDecision(signed, authority.registry, snapshot, NOW);
    expect(saved.authorization.consumedAt).toBeNull();
    expect(saved.authorization.payload).toEqual(payload);
    expect(store.listAuditEvents(payload.authorizationId)).toHaveLength(1);
    expect(store.listAuditEvents(payload.authorizationId)[0]?.eventType).toBe("authorized");
    database.close();

    const reopened = new DatabaseSync(recoveryDatabasePath, { readOnly: true });
    const reopenedStore = new SqliteRecoveryAuthorizationStore(reopened, { readOnly: true });
    expect(reopenedStore.get(payload.authorizationId)).toMatchObject({
      canonicalPayload: signed.canonicalPayload,
      signature: signed.signature,
      keyFingerprint: authority.fingerprint,
      consumedAt: null,
    });
    reopened.close();

    expect(readStrandedQaRecoverySnapshot(sourceDatabasePath).sourceEvidenceSha256)
      .toBe(snapshot.sourceEvidenceSha256);
    expect(createHash("sha256").update(readFileSync(sourceDatabasePath)).digest("hex"))
      .toBe(sourceHashBefore);
  });

  it("rejects a wrong workflow ID, workflow revision, execution ID, agent, or step", () => {
    const authority = makeAuthority();
    const snapshot = readStrandedQaRecoverySnapshot(sourceDatabasePath);
    const payload = makePayload();
    const changes: Array<Record<string, unknown>> = [
      { workflowRunId: "another-workflow" },
      { workflowRevision: 13 },
      { executionId: "another-execution" },
      { agentId: "developer" },
      { stepId: "development" },
    ];
    for (const change of changes) {
      const tampered = { ...payload, ...change };
      const signed = signCanonicalEd25519Payload(
        JSON.stringify(tampered),
        authority.privateKeyPem,
      );
      expect(() => verifySignedRecoveryDecision(signed, authority.registry, snapshot, NOW))
        .toThrow();
    }
  });

  it("rejects a modified decision after signing", () => {
    const authority = makeAuthority();
    const payload = makePayload();
    const signed = signPayload(payload, authority.privateKeyPem);
    const modified = {
      ...signed,
      canonicalPayload: canonicalizeRecoveryDecisionPayload({
        ...payload,
        decisionReason: "A different but validly formatted human decision reason.",
      }),
    };
    expect(() => verifySignedRecoveryDecision(
      modified,
      authority.registry,
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      NOW,
    )).toThrow(/signature is invalid/);
  });

  it("rejects an expired signed decision", () => {
    const authority = makeAuthority();
    const payload = makePayload({
      issuedAt: "2026-12-23T09:00:00.000Z",
      expiresAt: "2026-12-23T10:00:00.000Z",
    });
    expect(() => verifySignedRecoveryDecision(
      signPayload(payload, authority.privateKeyPem),
      authority.registry,
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      NOW,
    )).toThrow(/expired/);
  });

  it("rejects revoked and unknown recovery signing keys", () => {
    const revokedAuthority = makeAuthority("revoked");
    const payload = makePayload();
    const revokedSigned = signPayload(payload, revokedAuthority.privateKeyPem);
    expect(() => verifySignedRecoveryDecision(
      revokedSigned,
      revokedAuthority.registry,
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      NOW,
    )).toThrow(/revoked/);

    const activeAuthority = makeAuthority();
    const activeSigned = signPayload(payload, activeAuthority.privateKeyPem);
    expect(() => verifySignedRecoveryDecision(
      activeSigned,
      new TrustedApproverRegistry({
        registryVersion: 2,
        approvers: [],
        auditEvents: [],
      }, NOW),
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      NOW,
    )).toThrow(/not in the trusted registry/);
  });

  it("rejects invalid signatures and a signer identity not bound to the registry key", () => {
    const authority = makeAuthority();
    const payload = makePayload();
    const signed = signPayload(payload, authority.privateKeyPem);
    expect(() => verifySignedRecoveryDecision({
      ...signed,
      signature: Buffer.alloc(64).toString("base64"),
    }, authority.registry, readStrandedQaRecoverySnapshot(sourceDatabasePath), NOW))
      .toThrow(/signature is invalid/);

    const mismatchedIdentity = makePayload({
      authorizationId: "1f070aea-f3f8-41bd-9092-edca53122488",
      nonce: "d920ce9e-a88f-40f3-aae7-35f087c2e9dd",
      approverIdentityReference: "caller:invented-identity",
    });
    expect(() => verifySignedRecoveryDecision(
      signPayload(mismatchedIdentity, authority.privateKeyPem),
      authority.registry,
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      NOW,
    )).toThrow(/does not match the trusted key record/);
  });

  it("rejects a signature whose fingerprint identifies a different trusted key", () => {
    const signer = makeAuthority();
    const fingerprintOwner = makeAuthority();
    const signed = signPayload(makePayload(), signer.privateKeyPem);

    expect(() => verifySignedRecoveryDecision({
      ...signed,
      keyFingerprint: fingerprintOwner.fingerprint,
    }, fingerprintOwner.registry, readStrandedQaRecoverySnapshot(sourceDatabasePath), NOW))
      .toThrow(/signature is invalid/);
  });

  it("rejects a retry-only key for a QA recovery decision", () => {
    const authority = makeAuthority("active", TRUSTED_APPROVER_SCOPE);
    const payload = makePayload();
    expect(() => verifySignedRecoveryDecision(
      signPayload(payload, authority.privateKeyPem),
      authority.registry,
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      NOW,
    )).toThrow(/scope "devguard:qa-recovery-decisions"/);
  });

  it("requires strong decision-specific evidence for interruption and retry choices", () => {
    const snapshot = readStrandedQaRecoverySnapshot(sourceDatabasePath);
    expect(() => createRecoveryDecisionPayload({
      snapshot,
      decision: "mark_interrupted",
      decisionReason: "Record the QA execution as interrupted.",
      approverIdentityReference: "test:verified-human-authority",
      issuedAt: "2026-12-23T11:00:00.000Z",
      expiresAt: "2026-12-23T13:00:00.000Z",
    })).toThrow(/Marking interrupted requires evidence/);
    expect(() => createRecoveryDecisionPayload({
      snapshot,
      decision: "authorize_qa_retry",
      decisionReason: "Authorize exactly one QA retry despite uncertainty.",
      approverIdentityReference: "test:verified-human-authority",
      issuedAt: "2026-12-23T11:00:00.000Z",
      expiresAt: "2026-12-23T13:00:00.000Z",
    })).toThrow(/duplicate-execution risk assessment/);

    const interrupted = createRecoveryDecisionPayload({
      snapshot,
      decision: "mark_interrupted",
      decisionReason: "Record a confirmed interruption after reviewing evidence.",
      approverIdentityReference: "test:verified-human-authority",
      issuedAt: "2026-12-23T11:00:00.000Z",
      expiresAt: "2026-12-23T13:00:00.000Z",
      evidence: {
        backendOutcome: "interrupted",
        processStatus: "no_matching_process_observed",
        completionPersisted: false,
        externalEvidenceReferences: ["evidence:qa-process-exit"],
        backendStoppedConfirmed: true,
        completionRuledOut: true,
        duplicateExecutionRiskAccepted: false,
        duplicateExecutionRiskAssessment: null,
      },
    });
    expect(interrupted.actionScope)
      .toBe("qa_execution_only_record_confirmed_interruption_via_supported_transition");

    const retry = createRecoveryDecisionPayload({
      snapshot,
      decision: "authorize_qa_retry",
      decisionReason: "Authorize one QA retry after explicit duplicate-risk acceptance.",
      approverIdentityReference: "test:verified-human-authority",
      issuedAt: "2026-12-23T11:00:00.000Z",
      expiresAt: "2026-12-23T13:00:00.000Z",
      evidence: {
        backendOutcome: "unknown",
        processStatus: "no_matching_process_observed",
        completionPersisted: false,
        externalEvidenceReferences: ["evidence:duplicate-execution-risk-review"],
        backendStoppedConfirmed: false,
        completionRuledOut: false,
        duplicateExecutionRiskAccepted: true,
        duplicateExecutionRiskAssessment: "A second call may duplicate backend or test-run work.",
      },
    });
    expect(retry.actionScope)
      .toBe("qa_execution_only_permission_for_one_attempt_2_via_orchestration");
  });

  it("rejects nonce replay and a conflicting second decision", () => {
    const authority = makeAuthority();
    const snapshot = readStrandedQaRecoverySnapshot(sourceDatabasePath);
    const first = makePayload();
    const { database, store } = openRecoveryStore();
    store.importSignedDecision(signPayload(first, authority.privateKeyPem), authority.registry, snapshot, NOW);

    expect(() => store.importSignedDecision(
      signPayload(first, authority.privateKeyPem),
      authority.registry,
      snapshot,
      NOW,
    )).toThrow(RecoveryAuthorizationReplayError);

    const conflicting = makePayload({
      authorizationId: "7b786490-f4e8-4690-8d16-dae6d2aa108b",
      nonce: "267772df-f95f-4efb-9d51-b84f2bb47b6f",
      decision: "authorize_qa_retry",
      decisionReason: "Authorize one QA retry after explicit duplicate-risk acceptance.",
      evidence: {
        backendOutcome: "unknown",
        processStatus: "no_matching_process_observed",
        completionPersisted: false,
        externalEvidenceReferences: ["evidence:risk-review"],
        backendStoppedConfirmed: false,
        completionRuledOut: false,
        duplicateExecutionRiskAccepted: true,
        duplicateExecutionRiskAssessment: "The operator accepts possible duplicate backend work.",
      },
    });
    expect(() => store.importSignedDecision(
      signPayload(conflicting, authority.privateKeyPem),
      authority.registry,
      snapshot,
      NOW,
    )).toThrow(RecoveryAuthorizationConflictError);
    expect(database.prepare("SELECT COUNT(*) AS count FROM recovery_authorizations").get())
      .toMatchObject({ count: 1 });
    database.close();
  });

  it("rolls back the decision record if audit persistence fails", () => {
    const authority = makeAuthority();
    const payload = makePayload();
    const signed = signPayload(payload, authority.privateKeyPem);
    const snapshot = readStrandedQaRecoverySnapshot(sourceDatabasePath);
    const { database, store } = openRecoveryStore();
    database.exec(`
      CREATE TRIGGER reject_authorized_audit
      BEFORE INSERT ON recovery_authorization_audit
      WHEN NEW.event_type = 'authorized'
      BEGIN SELECT RAISE(ABORT, 'test audit failure'); END;
    `);
    expect(() => store.importSignedDecision(signed, authority.registry, snapshot, NOW))
      .toThrow(/test audit failure/);
    expect(database.prepare("SELECT COUNT(*) AS count FROM recovery_authorizations").get())
      .toMatchObject({ count: 0 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM recovery_authorization_audit").get())
      .toMatchObject({ count: 0 });
    database.close();
  });

  it("consumes a persisted authorization once and preserves its signed audit record", () => {
    const authority = makeAuthority();
    const snapshot = readStrandedQaRecoverySnapshot(sourceDatabasePath);
    const payload = makePayload();
    const { database, store } = openRecoveryStore();
    store.importSignedDecision(signPayload(payload, authority.privateKeyPem), authority.registry, snapshot, NOW);
    const consumed = store.consumeAuthorization(payload.authorizationId, authority.registry, snapshot, NOW);
    expect(consumed.consumedAt).toBe(NOW.toISOString());
    expect(store.listAuditEvents(payload.authorizationId).map((event) => event.eventType))
      .toEqual(["authorized", "consumed"]);
    database.close();

    const reopened = new DatabaseSync(recoveryDatabasePath);
    const reopenedStore = new SqliteRecoveryAuthorizationStore(reopened, { readOnly: true });
    expect(reopenedStore.get(payload.authorizationId)?.consumedAt).toBe(NOW.toISOString());
    expect(reopenedStore.listAuditEvents(payload.authorizationId).map((event) => event.eventType))
      .toEqual(["authorized", "consumed"]);
    expect(() => reopenedStore.consumeAuthorization(payload.authorizationId, authority.registry, snapshot, NOW))
      .toThrow(RecoveryAuthorizationAlreadyConsumedError);
    reopened.close();
  });

  it("rejects consuming an expired authorization", () => {
    const authority = makeAuthority();
    const payload = makePayload({
      issuedAt: "2026-12-23T09:00:00.000Z",
      expiresAt: "2026-12-23T13:00:00.000Z",
    });
    const { database, store } = openRecoveryStore();
    store.importSignedDecision(
      signPayload(payload, authority.privateKeyPem),
      authority.registry,
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      NOW,
    );
    expect(() => store.consumeAuthorization(
      payload.authorizationId,
      authority.registry,
      readStrandedQaRecoverySnapshot(sourceDatabasePath),
      new Date("2026-12-23T13:00:00.000Z"),
    )).toThrow(RecoveryAuthorizationExpiredError);
    database.close();
  });

  it("allows only one concurrent consumption across independent SQLite connections", async () => {
    const authority = makeAuthority();
    const snapshot = readStrandedQaRecoverySnapshot(sourceDatabasePath);
    const payload = makePayload();
    const { database, store } = openRecoveryStore();
    store.importSignedDecision(signPayload(payload, authority.privateKeyPem), authority.registry, snapshot, NOW);
    database.close();

    const workerSource = `
      const { parentPort, workerData } = require("node:worker_threads");
      require(workerData.tsxRegisterPath);
      const { DatabaseSync } = require("node:sqlite");
      const { TrustedApproverRegistry } = require(workerData.signaturesPath);
      const { readStrandedQaRecoverySnapshot } = require(workerData.authorizationPath);
      const { SqliteRecoveryAuthorizationStore } = require(workerData.storePath);
      const db = new DatabaseSync(workerData.recoveryDatabasePath, { timeout: 5000 });
      try {
        const registry = TrustedApproverRegistry.fromJsonFile(workerData.registryPath, new Date(workerData.now));
        const snapshot = readStrandedQaRecoverySnapshot(workerData.sourceDatabasePath);
        new SqliteRecoveryAuthorizationStore(db).consumeAuthorization(
          workerData.authorizationId, registry, snapshot, new Date(workerData.now)
        );
        parentPort.postMessage({ result: "consumed" });
      } catch (error) {
        parentPort.postMessage({ result: error && error.name === "RecoveryAuthorizationAlreadyConsumedError" ? "already-consumed" : "error", message: String(error) });
      } finally {
        db.close();
      }
    `;
    const workerData = {
      recoveryDatabasePath,
      sourceDatabasePath,
      registryPath,
      authorizationId: payload.authorizationId,
      now: NOW.toISOString(),
      tsxRegisterPath: require.resolve("tsx/cjs"),
      signaturesPath: resolve(__dirname, "../../../src/orchestration/retry-approval-signatures.ts"),
      authorizationPath: resolve(__dirname, "../../../src/orchestration/recovery-authorization.ts"),
      storePath: resolve(__dirname, "../../../src/orchestration/persistence/sqlite-recovery-authorization-store.ts"),
    };
    const runWorker = (): Promise<{ result: string; message?: string }> => new Promise((resolvePromise, reject) => {
      const worker = new Worker(workerSource, { eval: true, workerData });
      let result: { result: string; message?: string } | undefined;
      worker.once("message", (workerResult: { result: string; message?: string }) => {
        result = workerResult;
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`Recovery consumer worker exited with code ${code}`));
        else if (!result) reject(new Error("Recovery consumer worker exited without a result"));
        else resolvePromise(result);
      });
    });

    const results = await Promise.all([runWorker(), runWorker()]);
    expect(results.filter((result) => result.result === "consumed")).toHaveLength(1);
    expect(results.filter((result) => result.result === "already-consumed")).toHaveLength(1);
    expect(results.filter((result) => result.result === "error")).toEqual([]);
  });
});

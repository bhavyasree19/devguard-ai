import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { AgentRegistry } from "../../../src/orchestration/agent-registry";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../../../src/orchestration/contracts/workflow";
import { AgentExecutionAdapter } from "../../../src/orchestration/agent-execution-adapter";
import { EngineeringWorkflowCoordinator } from "../../../src/orchestration/engineering-coordinator";
import type { AgentExecutionBackend } from "../../../src/orchestration/execution/agent-execution-backend";
import { WorkflowExecutionOrchestrator, RetryLimitExceededError } from "../../../src/orchestration/workflow-execution-orchestrator";
import { OrchestrationTransactionCoordinator } from "../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteWorkflowStore } from "../../../src/orchestration/persistence/sqlite-store";
import {
  ApprovalAlreadyDecidedError,
  RetryOverrideAlreadyConsumedError,
  RetryOverrideNotFoundError,
  RetryOverrideNotAuthorizedError,
  RetryApprovalSignatureRequiredError,
  SqliteApprovalStore,
  formatRetryOverrideApprovalPrompt,
  type StoredRetryOverride,
} from "../../../src/orchestration/persistence/sqlite-approval-store";
import type { AgentDefinitionInput } from "../../../src/orchestration/contracts/agent";
import {
  createRetryApprovalPayload,
  FINGERPRINT_VERIFICATION_METHOD,
  RETRY_APPROVAL_REMEDIATION_REASON,
  retryApproverFingerprint,
  signRetryApprovalPayload,
  type SignedRetryApproval,
  TrustedApproverAuditEventSchema,
  TrustedApproverRegistry,
  TRUSTED_APPROVER_SCOPE,
  revokeTrustedApproverKey,
  validateTrustedApproverProvisioning,
} from "../../../src/orchestration/retry-approval-signatures";

const WORKFLOW_RUN_ID = "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288";
const FAILED_EXECUTION_ID = "99eae1ef-8744-4063-b0fa-f0094097b20e";
const OVERRIDE_ID = "cbd9c91d-e229-4a7b-8ddb-36a1589ea782";
const ARCHITECTURE_AGENT_ID = "architecture-impact-analyst";
const REMEDIATION_REASON =
  RETRY_APPROVAL_REMEDIATION_REASON;
const REQUESTED_AT = "2026-12-23T00:00:10.000Z";
const EXPIRES_AT = "2026-12-24T00:00:00.000Z";
const testApproverKeys = generateKeyPairSync("ed25519");
const testApproverPublicKey = testApproverKeys.publicKey
  .export({ format: "pem", type: "spki" }).toString();
const testApproverPrivateKey = testApproverKeys.privateKey
  .export({ format: "pem", type: "pkcs8" }).toString();
const testApproverFingerprint = retryApproverFingerprint(testApproverPublicKey);
const testApproverKey = validateTrustedApproverProvisioning({
  keyId: testApproverFingerprint,
  verifiedFingerprint: testApproverFingerprint,
  publicKey: testApproverPublicKey,
  algorithm: "Ed25519",
  provisioningAuthorizationReference: "test-authorization:owner-record",
  authorizedBy: "test-authority:project-owner",
  provisionedAt: "2026-01-01T00:00:00.000Z",
  fingerprintVerificationMethod: FINGERPRINT_VERIFICATION_METHOD,
  fingerprintVerificationReference: "test-evidence:independent-fingerprint-check",
  fingerprintVerifiedAt: "2026-01-01T00:00:00.000Z",
  scope: TRUSTED_APPROVER_SCOPE,
  expiresAt: null,
}, new Date("2026-12-23T12:00:00.000Z"));
const testApproverProvisioningEvent = TrustedApproverAuditEventSchema.parse({
  eventId: "9fd2686f-6a64-4801-9cce-c7b2f6ecb95c",
  eventType: "provisioned",
  keyId: testApproverFingerprint,
  authorizationReference: testApproverKey.provisioningAuthorizationReference,
  authorizedBy: testApproverKey.authorizedBy,
  fingerprintVerificationReference: testApproverKey.fingerprintVerificationReference,
  occurredAt: testApproverKey.provisionedAt,
  previousStatus: "absent",
  resultingStatus: "active",
  reason: null,
});
const testApproverRegistry = new TrustedApproverRegistry({
  registryVersion: 2,
  approvers: [testApproverKey],
  auditEvents: [testApproverProvisioningEvent],
}, new Date("2026-12-23T12:00:00.000Z"));

const definition = WorkflowDefinitionSchema.parse({
  id: "stage-4-11-4-pull-the-plug",
  name: "Retry override test",
  version: "1.0.0",
  steps: [{
    id: "architecture-impact",
    name: "Architecture & Impact Analyst",
    agentId: ARCHITECTURE_AGENT_ID,
    dependencies: [],
  }],
});

const architectureAgent: AgentDefinitionInput = {
  id: ARCHITECTURE_AGENT_ID,
  role: "Architecture & Impact Analyst",
  version: "1.0.0",
  description: "Analyzes repository architecture.",
  inputSchemaId: "architecture.input",
  outputSchemaId: "architecture.output",
  executionPolicy: { timeoutMs: 30_000, maxAttempts: 1 },
  enabled: true,
};

function makeState(workflowRunId: string) {
  const timestamp = "2026-12-23T00:00:00.000Z";
  return WorkflowStateSchema.parse({
    workflowId: definition.id,
    workflowRunId,
    status: "running",
    currentStepId: null,
    nextStepId: "architecture-impact",
    completedStepIds: [],
    stepStates: [{ stepId: "architecture-impact", status: "pending", attemptCount: 0 }],
    pendingApprovalId: null,
    startedAt: timestamp,
    updatedAt: timestamp,
  });
}

describe("persisted one-time retry override", () => {
  let directory: string;
  let databasePath: string;
  let coordinators: OrchestrationTransactionCoordinator[];

  beforeEach(() => {
    coordinators = [];
    directory = mkdtempSync(join(tmpdir(), "devguard-retry-override-"));
    databasePath = join(directory, "workflow.db");
    const store = new SqliteWorkflowStore(databasePath);
    store.createWorkflowRun({
      workflowRunId: WORKFLOW_RUN_ID,
      definition,
      state: makeState(WORKFLOW_RUN_ID),
    });
    store.close();
  });

  afterEach(() => {
    for (const coordinator of coordinators) coordinator.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function createRuntime(idPrefix = "execution") {
    const registry = new AgentRegistry();
    registry.register(architectureAgent);
    const coordinator = new OrchestrationTransactionCoordinator(databasePath);
    coordinators.push(coordinator);
    let id = 0;
    let tick = 0;
    const orchestrator = new WorkflowExecutionOrchestrator(
      registry,
      coordinator,
      () => new Date(Date.parse("2026-12-23T00:00:00.000Z") + tick++ * 1000).toISOString(),
      () => `${idPrefix}-${++id}`,
    );
    return { coordinator, orchestrator };
  }

  function failArchitectureAttempt(
    orchestrator: WorkflowExecutionOrchestrator,
    executionId = FAILED_EXECUTION_ID,
  ): void {
    orchestrator.startStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      executionId,
      input: { task: "grounded architecture analysis" },
    });
    orchestrator.failStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      executionId,
      error: {
        code: "HALLUCINATED_MODULE_REFERENCE",
        message: 'Model referenced 3 moduleId(s) not present in the real discovered modules: ["passwordResetTokenValidator"]',
      },
    });
  }

  function requestOverride(
    coordinator: OrchestrationTransactionCoordinator,
    options: Partial<Parameters<SqliteApprovalStore["requestRetryOverride"]>[0]> = {},
  ): StoredRetryOverride {
    return new SqliteApprovalStore(coordinator.rawDatabase()).requestRetryOverride({
      overrideId: OVERRIDE_ID,
      workflowRunId: WORKFLOW_RUN_ID,
      failedExecutionId: FAILED_EXECUTION_ID,
      agentId: ARCHITECTURE_AGENT_ID,
      agentName: "Architecture & Impact Analyst",
      originalConfiguredMaximumAttempts: 1,
      authorizedAdditionalAttempts: 1,
      requestedBy: "authenticated-requester",
      requestedAt: REQUESTED_AT,
      expiresAt: EXPIRES_AT,
      remediationReason: REMEDIATION_REASON,
      ...options,
    });
  }

  function approveOverride(
    coordinator: OrchestrationTransactionCoordinator,
    outcome: "approved" | "rejected" | "cancelled" = "approved",
  ): SignedRetryApproval | undefined {
    const approvals = new SqliteApprovalStore(coordinator.rawDatabase());
    const decidedAt = "2026-12-23T00:00:20.000Z";
    if (outcome !== "approved") {
      approvals.decide({
        approvalId: OVERRIDE_ID,
        outcome,
        decidedBy: "test-rejection-actor",
        decidedAt,
      });
      return undefined;
    }
    const pending = approvals.getRetryOverride(OVERRIDE_ID, decidedAt);
    const payload = createRetryApprovalPayload({
      approvalRequestId: OVERRIDE_ID,
      retryOverrideId: OVERRIDE_ID,
      issuedAt: pending.requestedAt,
      expiresAt: pending.expiresAt,
      nonce: randomUUID(),
    });
    const signedApproval = signRetryApprovalPayload(payload, testApproverPrivateKey);
    approvals.importSignedRetryOverride(
      signedApproval,
      testApproverRegistry,
      new Date(decidedAt),
    );
    return signedApproval;
  }

  it("persists explicit approval, consumes once atomically with attempt 2, and preserves attempt 1", () => {
    const { coordinator, orchestrator } = createRuntime();
    failArchitectureAttempt(orchestrator);
    const originalFailure = coordinator.runInTransaction((context) =>
      context.execution.getExecution(FAILED_EXECUTION_ID));

    const approvals = new SqliteApprovalStore(coordinator.rawDatabase());
    const pending = requestOverride(coordinator);
    expect(pending.approvalStatus).toBe("pending");
    expect(formatRetryOverrideApprovalPrompt(pending)).toContain(
      "Scope: exactly one additional attempt for this failed execution only",
    );
    expect(formatRetryOverrideApprovalPrompt(pending)).toContain("HALLUCINATED_MODULE_REFERENCE");
    expect(() => orchestrator.retryStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      remediationReason: REMEDIATION_REASON,
      retryOverrideId: OVERRIDE_ID,
      input: {},
    })).toThrow(RetryOverrideNotAuthorizedError);

    expect(() => approvals.decide({
      approvalId: OVERRIDE_ID,
      outcome: "approved",
      decidedBy: "arbitrary-caller-string",
      decidedAt: "2026-12-23T00:00:20.000Z",
    })).toThrow(RetryApprovalSignatureRequiredError);
    const signedApproval = approveOverride(coordinator);
    expect(signedApproval).toBeDefined();
    coordinator.close();

    const reopened = createRuntime("approved-retry");
    const reopenedApprovalStore = new SqliteApprovalStore(reopened.coordinator.rawDatabase());
    const persistedApproval = reopenedApprovalStore
      .getRetryOverride(OVERRIDE_ID, "2026-12-23T00:00:21.000Z");
    expect(() => reopenedApprovalStore.importSignedRetryOverride(
      signedApproval!,
      testApproverRegistry,
      new Date("2026-12-23T00:00:21.000Z"),
    )).toThrow(ApprovalAlreadyDecidedError);
    expect(persistedApproval).toMatchObject({
      approvalStatus: "approved",
      approvedBy: testApproverFingerprint,
      approvedAt: "2026-12-23T00:00:20.000Z",
      consumptionStatus: "unused",
      originalFailureCode: "HALLUCINATED_MODULE_REFERENCE",
      originalConfiguredMaximumAttempts: 1,
      authorizedAdditionalAttempts: 1,
    });
    const approvalAudit = reopenedApprovalStore.getRetryApprovalAudit(OVERRIDE_ID);
    expect(approvalAudit).toMatchObject({
      approvalId: OVERRIDE_ID,
      retryOverrideId: OVERRIDE_ID,
      keyFingerprint: testApproverFingerprint,
      payloadVersion: 1,
    });
    expect(approvalAudit.canonicalPayload).toBe(signedApproval?.canonicalPayload);
    expect(approvalAudit.signature).toBe(signedApproval?.signature);
    const registryPath = join(directory, "test-trusted-approvers.json");
    writeFileSync(registryPath, `${JSON.stringify({
      registryVersion: 2,
      approvers: [testApproverKey],
      auditEvents: [testApproverProvisioningEvent],
    })}\n`, "utf8");
    revokeTrustedApproverKey(registryPath, {
      keyId: testApproverFingerprint,
      authorizationReference: "test-authorization:revocation",
      authorizedBy: "test-authority:project-owner",
      revokedAt: "2026-12-23T00:00:40.000Z",
      reason: "Test-only key rotation.",
    }, new Date("2026-12-23T00:00:41.000Z"));
    expect(reopenedApprovalStore.getRetryApprovalAudit(OVERRIDE_ID)).toEqual(approvalAudit);

    const retry = reopened.orchestrator.retryStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      remediationReason: REMEDIATION_REASON,
      retryOverrideId: OVERRIDE_ID,
      retriedAt: "2026-12-23T00:00:30.000Z",
      input: { grounded: true },
    });
    expect(retry.execution).toMatchObject({
      executionId: "approved-retry-1",
      parentExecutionId: FAILED_EXECUTION_ID,
      attempt: 2,
      isRetry: true,
      retryOverrideId: OVERRIDE_ID,
      remediationReason: REMEDIATION_REASON,
      status: "running",
    });
    expect(reopened.coordinator.runInTransaction((context) =>
      context.execution.getExecution(FAILED_EXECUTION_ID))).toEqual(originalFailure);
    reopened.coordinator.close();

    const verifier = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
    expect(new SqliteApprovalStore(verifier).getRetryOverride(
      OVERRIDE_ID,
      "2026-12-23T00:00:30.000Z",
    )).toMatchObject({
      approvalStatus: "approved",
      consumptionStatus: "consumed",
      consumedAt: retry.execution.startedAt,
    });
    const storedRetry = JSON.parse(String(verifier.prepare(`
      SELECT execution_json FROM agent_executions WHERE execution_id = ?
    `).get(retry.execution.executionId)?.execution_json)) as Record<string, unknown>;
    expect(storedRetry).toMatchObject({
      parentExecutionId: FAILED_EXECUTION_ID,
      attempt: 2,
      retryOverrideId: OVERRIDE_ID,
      remediationReason: REMEDIATION_REASON,
    });
    verifier.close();

    const afterRetry = createRuntime("post-retry");
    afterRetry.orchestrator.failStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      executionId: retry.execution.executionId,
      error: { code: "FAILED_AGAIN", message: "Stop after the one authorized attempt." },
      failedAt: "2026-12-23T00:00:31.000Z",
    });
    expect(() => afterRetry.orchestrator.retryStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      remediationReason: REMEDIATION_REASON,
      retryOverrideId: OVERRIDE_ID,
      retriedAt: "2026-12-23T00:00:32.000Z",
      input: {},
    })).toThrow(RetryOverrideAlreadyConsumedError);
    expect(afterRetry.coordinator.runInTransaction((context) =>
      context.execution.listExecutionsByWorkflow(WORKFLOW_RUN_ID))).toHaveLength(2);
    afterRetry.coordinator.close();
  });

  it.each(["pending", "rejected", "cancelled", "expired"] as const)(
    "does not authorize an override in %s state",
    (status) => {
      const { coordinator, orchestrator } = createRuntime();
      failArchitectureAttempt(orchestrator);
      requestOverride(coordinator);
      const approvals = new SqliteApprovalStore(coordinator.rawDatabase());
      if (status === "rejected" || status === "cancelled") {
        approveOverride(coordinator, status);
      } else if (status === "expired") {
        approvals.expire(OVERRIDE_ID, "2026-12-23T00:00:30.000Z");
      }

      expect(() => orchestrator.retryStepExecution({
        workflowRunId: WORKFLOW_RUN_ID,
        stepId: "architecture-impact",
        correlationId: "architecture-test",
        remediationReason: REMEDIATION_REASON,
        retryOverrideId: OVERRIDE_ID,
        retriedAt: "2026-12-23T00:00:40.000Z",
        input: {},
      })).toThrow(RetryOverrideNotAuthorizedError);
      coordinator.close();
    },
  );

  it("rejects an approved override after its timestamp expiry", () => {
    const { coordinator, orchestrator } = createRuntime();
    failArchitectureAttempt(orchestrator);
    requestOverride(coordinator, { expiresAt: "2026-12-23T00:00:25.000Z" });
    approveOverride(coordinator);

    expect(new SqliteApprovalStore(coordinator.rawDatabase())
      .getRetryOverride(OVERRIDE_ID, "2026-12-23T00:00:30.000Z").approvalStatus)
      .toBe("expired");
    expect(() => orchestrator.retryStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      remediationReason: REMEDIATION_REASON,
      retryOverrideId: OVERRIDE_ID,
      retriedAt: "2026-12-23T00:00:30.000Z",
      input: {},
    })).toThrow(RetryOverrideNotAuthorizedError);
    coordinator.close();
  });

  it("compares offset expiry timestamps as instants at the expiry boundary", () => {
    const { coordinator, orchestrator } = createRuntime();
    failArchitectureAttempt(orchestrator);
    requestOverride(coordinator, { expiresAt: "2026-12-24T13:00:00+05:30" });
    approveOverride(coordinator);

    expect(() => orchestrator.retryStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      remediationReason: REMEDIATION_REASON,
      retryOverrideId: OVERRIDE_ID,
      retriedAt: "2026-12-24T07:30:00.000Z",
      input: {},
    })).toThrow(RetryOverrideNotAuthorizedError);
    expect(new SqliteApprovalStore(coordinator.rawDatabase())
      .getRetryOverride(OVERRIDE_ID, "2026-12-24T07:30:00.000Z").consumptionStatus)
      .toBe("unused");
    coordinator.close();
  });

  it("rejects an exhausted normal retry without changing history", () => {
    const { coordinator, orchestrator } = createRuntime();
    failArchitectureAttempt(orchestrator);
    expect(() => orchestrator.retryStepExecution({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      remediationReason: REMEDIATION_REASON,
      input: {},
    })).toThrow(RetryLimitExceededError);
    expect(coordinator.runInTransaction((context) =>
      context.execution.listExecutionsByWorkflow(WORKFLOW_RUN_ID))).toHaveLength(1);
    coordinator.close();
  });

  it("runs a permitted retry through the existing execution adapter", async () => {
    const { coordinator, orchestrator } = createRuntime("adapter-retry");
    failArchitectureAttempt(orchestrator);
    requestOverride(coordinator);
    approveOverride(coordinator);

    const backend: AgentExecutionBackend = {
      async execute() {
        return { outcome: "succeeded", output: { grounded: true } };
      },
    };
    const adapter = new AgentExecutionAdapter(orchestrator, backend);
    const engineering = new EngineeringWorkflowCoordinator({
      orchestrator,
      adapter,
      coordinator,
      backends: new Map<string, AgentExecutionBackend>([
        [ARCHITECTURE_AGENT_ID, backend],
      ]),
    });
    const result = await engineering.retryStep({
      workflowRunId: WORKFLOW_RUN_ID,
      stepId: "architecture-impact",
      correlationId: "architecture-test",
      remediationReason: REMEDIATION_REASON,
      retryOverrideId: OVERRIDE_ID,
      input: { grounded: true },
    });
    expect(result.status).toBe("succeeded");
    expect(result.execution).toMatchObject({
      parentExecutionId: FAILED_EXECUTION_ID,
      attempt: 2,
      retryOverrideId: OVERRIDE_ID,
      remediationReason: REMEDIATION_REASON,
    });
    coordinator.close();
  });

  it("rejects wrong workflow, failed execution, and agent scopes", () => {
    const { coordinator, orchestrator } = createRuntime();
    failArchitectureAttempt(orchestrator);
    requestOverride(coordinator);
    approveOverride(coordinator);

    const invalidScopes = [
      { workflowRunId: "different-workflow" },
      { failedExecutionId: "different-execution" },
      { agentId: "product-analyst" },
    ] as const;
    for (const scope of invalidScopes) {
      const consumeWrongScope = () => coordinator.runInTransaction((context) =>
        context.retryOverrides.consumeRetryOverride({
          overrideId: OVERRIDE_ID,
          workflowRunId: WORKFLOW_RUN_ID,
          failedExecutionId: FAILED_EXECUTION_ID,
          agentId: ARCHITECTURE_AGENT_ID,
          originalConfiguredMaximumAttempts: 1,
          remediationReason: REMEDIATION_REASON,
          consumedAt: "2026-12-23T00:00:30.000Z",
          ...scope,
        }));
      if ("agentId" in scope) {
        expect(consumeWrongScope).toThrow();
      } else {
        expect(consumeWrongScope).toThrow(RetryOverrideNotAuthorizedError);
      }
    }

    expect(new SqliteApprovalStore(coordinator.rawDatabase())
      .getRetryOverride(OVERRIDE_ID, "2026-12-23T00:00:31.000Z").consumptionStatus)
      .toBe("unused");
    coordinator.close();
  });

  it("allows only one of two independent SQLite consumers to consume an approved override", async () => {
    const { coordinator, orchestrator } = createRuntime();
    failArchitectureAttempt(orchestrator);
    requestOverride(coordinator);
    approveOverride(coordinator);

    const secondCoordinator = new OrchestrationTransactionCoordinator(databasePath);
    const consume = (candidate: OrchestrationTransactionCoordinator) =>
      candidate.runInTransaction((context) => context.retryOverrides.consumeRetryOverride({
        overrideId: OVERRIDE_ID,
        workflowRunId: WORKFLOW_RUN_ID,
        failedExecutionId: FAILED_EXECUTION_ID,
        agentId: ARCHITECTURE_AGENT_ID,
        originalConfiguredMaximumAttempts: 1,
        remediationReason: REMEDIATION_REASON,
        consumedAt: "2026-12-23T00:00:30.000Z",
      }));
    const results = await Promise.allSettled([
      Promise.resolve().then(() => consume(coordinator)),
      Promise.resolve().then(() => consume(secondCoordinator)),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(new SqliteApprovalStore(coordinator.rawDatabase())
      .getRetryOverride(OVERRIDE_ID, "2026-12-23T00:00:31.000Z").consumptionStatus)
      .toBe("consumed");
    secondCoordinator.close();
    coordinator.close();
  });

  it("rejects wildcard and remediation reasons that do not identify the fixed Architecture defect", () => {
    const { coordinator, orchestrator } = createRuntime();
    failArchitectureAttempt(orchestrator);
    const approvals = new SqliteApprovalStore(coordinator.rawDatabase());
    expect(() => approvals.requestRetryOverride({
      overrideId: "*",
      workflowRunId: WORKFLOW_RUN_ID,
      failedExecutionId: FAILED_EXECUTION_ID,
      agentId: ARCHITECTURE_AGENT_ID,
      agentName: "Architecture & Impact Analyst",
      originalConfiguredMaximumAttempts: 1,
      authorizedAdditionalAttempts: 1,
      requestedBy: "authenticated-requester",
      requestedAt: REQUESTED_AT,
      expiresAt: EXPIRES_AT,
      remediationReason: REMEDIATION_REASON,
    })).toThrow();
    expect(() => approvals.requestRetryOverride({
      overrideId: OVERRIDE_ID,
      workflowRunId: WORKFLOW_RUN_ID,
      failedExecutionId: FAILED_EXECUTION_ID,
      agentId: ARCHITECTURE_AGENT_ID,
      agentName: "Architecture & Impact Analyst",
      originalConfiguredMaximumAttempts: 1,
      authorizedAdditionalAttempts: 1,
      requestedBy: "authenticated-requester",
      requestedAt: REQUESTED_AT,
      expiresAt: EXPIRES_AT,
      remediationReason: "Retry the failure.",
    })).toThrow();
    expect(() => approvals.getRetryOverride(OVERRIDE_ID))
      .toThrow(RetryOverrideNotFoundError);
    coordinator.close();
  });
});

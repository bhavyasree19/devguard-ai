import { generateKeyPairSync, randomUUID } from "node:crypto";
import { AgentRegistry } from "../../../../src/orchestration/agent-registry";
import { registerAllDevguardAgents } from "../../../../src/orchestration/agent-definitions";
import { WorkflowDefinitionSchema, WorkflowStateSchema } from "../../../../src/orchestration/contracts/workflow";
import { OrchestrationTransactionCoordinator } from "../../../../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../../../../src/orchestration/persistence/sqlite-approval-store";
import {
  createRetryApprovalPayload,
  FINGERPRINT_VERIFICATION_METHOD,
  RETRY_APPROVAL_REMEDIATION_REASON,
  retryApproverFingerprint,
  signRetryApprovalPayload,
  TrustedApproverAuditEventSchema,
  TrustedApproverRegistry,
  TRUSTED_APPROVER_SCOPE,
  validateTrustedApproverProvisioning,
} from "../../../../src/orchestration/retry-approval-signatures";
import { WorkflowExecutionOrchestrator } from "../../../../src/orchestration/workflow-execution-orchestrator";

/**
 * Deterministic, self-contained fixture that rebuilds the Stage 4.11.4 shape
 * through supported application APIs only: Product Analyst succeeded,
 * Architecture attempt 1 failed, one human-approved retry consumed and
 * succeeded as attempt 2, and `interrupted-analysis` still pending.
 *
 * It uses a throwaway in-memory Ed25519 test key generated per call. No
 * production key, signature, secret or retained artifact is read or copied.
 */
export const FIXTURE_RUN_ID = "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288";
export const FIXTURE_PRODUCT_ID = "60ba25f7-395a-4fc8-8f6c-5b6b9cf59551";
export const FIXTURE_FAILED_ID = "99eae1ef-8744-4063-b0fa-f0094097b20e";
export const FIXTURE_RETRY_ID = "7e43e3ee-7da2-4897-9caf-25532a4c48a3";
export const FIXTURE_OVERRIDE_ID = "1ee7b83c-49af-4e14-b143-87ec0a6a74b4";
const ARCH_AGENT = "architecture-impact-analyst";
const FAILURE_MESSAGE =
  'Model referenced 3 moduleId(s) not present in the real discovered modules: ["passwordResetTokenValidator"]';

export const fixtureDefinition = WorkflowDefinitionSchema.parse({
  id: "stage-4-11-4-pull-the-plug",
  name: "Stage 4.11.4 Pull-the-plug recovery",
  version: "1.0.0",
  steps: [
    { id: "requirements", name: "Product analysis", agentId: "product-analyst", dependencies: [] },
    { id: "architecture-impact", name: "Architecture analysis", agentId: ARCH_AGENT, dependencies: ["requirements"] },
    { id: "interrupted-analysis", name: "Interrupted Product analysis", agentId: "product-analyst", dependencies: ["architecture-impact"] },
  ],
});

function testRegistry(now: Date): { registry: TrustedApproverRegistry; privateKey: string } {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const fingerprint = retryApproverFingerprint(publicKey);
  const key = validateTrustedApproverProvisioning({
    keyId: fingerprint,
    verifiedFingerprint: fingerprint,
    publicKey,
    algorithm: "Ed25519",
    provisioningAuthorizationReference: "test-authorization:fixture",
    authorizedBy: "test-authority:fixture",
    provisionedAt: "2026-01-01T00:00:00.000Z",
    fingerprintVerificationMethod: FINGERPRINT_VERIFICATION_METHOD,
    fingerprintVerificationReference: "test-evidence:fixture",
    fingerprintVerifiedAt: "2026-01-01T00:00:00.000Z",
    scope: TRUSTED_APPROVER_SCOPE,
    expiresAt: null,
  }, now);
  const event = TrustedApproverAuditEventSchema.parse({
    eventId: randomUUID(),
    eventType: "provisioned",
    keyId: fingerprint,
    authorizationReference: key.provisioningAuthorizationReference,
    authorizedBy: key.authorizedBy,
    fingerprintVerificationReference: key.fingerprintVerificationReference,
    occurredAt: key.provisionedAt,
    previousStatus: "absent",
    resultingStatus: "active",
    reason: null,
  });
  const registry = new TrustedApproverRegistry({ registryVersion: 2, approvers: [key], auditEvents: [event] }, now);
  return { registry, privateKey: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

export interface FixtureOptions {
  /** Also complete the `interrupted-analysis` step (used by finalization tests). */
  readonly completeInterruptedAnalysis?: boolean;
}

export function seedStage4114Workflow(databasePath: string, options: FixtureOptions = {}): void {
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  try {
    const registry = new AgentRegistry();
    registerAllDevguardAgents(registry);
    let nowMs = Date.parse("2026-12-23T00:00:30.000Z");
    const orchestrator = new WorkflowExecutionOrchestrator(
      registry,
      coordinator,
      () => new Date((nowMs += 1000)).toISOString(),
      () => `fixture-${randomUUID()}`,
    );
    const startedAt = "2026-12-23T00:00:00.000Z";
    coordinator.runInTransaction((context) => {
      context.workflow.createWorkflowRun({
        workflowRunId: FIXTURE_RUN_ID,
        definition: fixtureDefinition,
        state: WorkflowStateSchema.parse({
          workflowId: fixtureDefinition.id,
          workflowRunId: FIXTURE_RUN_ID,
          status: "running",
          currentStepId: null,
          nextStepId: "requirements",
          completedStepIds: [],
          stepStates: fixtureDefinition.steps.map((step) => ({ stepId: step.id, status: "pending", attemptCount: 0 })),
          pendingApprovalId: null,
          startedAt,
          updatedAt: startedAt,
        }),
      });
    });
    orchestrator.startStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: "requirements", correlationId: "fixture", executionId: FIXTURE_PRODUCT_ID, input: "requirement",
    });
    orchestrator.completeStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: "requirements", executionId: FIXTURE_PRODUCT_ID, output: { fixture: true },
    });
    orchestrator.startStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: "architecture-impact", correlationId: "fixture", executionId: FIXTURE_FAILED_ID, input: "requirement",
    });
    orchestrator.failStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: "architecture-impact", executionId: FIXTURE_FAILED_ID,
      error: { code: "HALLUCINATED_MODULE_REFERENCE", message: FAILURE_MESSAGE },
    });

    const approvals = new SqliteApprovalStore(coordinator.rawDatabase());
    const requestedAt = "2026-12-23T00:05:00.000Z";
    const expiresAt = "2026-12-24T00:00:00.000Z";
    approvals.requestRetryOverride({
      overrideId: FIXTURE_OVERRIDE_ID,
      workflowRunId: FIXTURE_RUN_ID,
      failedExecutionId: FIXTURE_FAILED_ID,
      agentId: ARCH_AGENT,
      agentName: "Architecture & Impact Analyst",
      originalConfiguredMaximumAttempts: 1,
      authorizedAdditionalAttempts: 1,
      requestedBy: "fixture-requester",
      requestedAt,
      expiresAt,
      remediationReason: RETRY_APPROVAL_REMEDIATION_REASON,
    });
    const decidedAt = "2026-12-23T00:05:10.000Z";
    const { registry: trusted, privateKey } = testRegistry(new Date("2026-12-23T12:00:00.000Z"));
    const payload = createRetryApprovalPayload({
      approvalRequestId: FIXTURE_OVERRIDE_ID,
      retryOverrideId: FIXTURE_OVERRIDE_ID,
      issuedAt: requestedAt,
      expiresAt,
      nonce: randomUUID(),
    });
    const signed = signRetryApprovalPayload(payload, privateKey);
    approvals.importSignedRetryOverride(signed, trusted, new Date(decidedAt));

    nowMs = Date.parse("2026-12-23T00:06:00.000Z");
    orchestrator.retryStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: "architecture-impact", correlationId: "fixture",
      executionId: FIXTURE_RETRY_ID, remediationReason: RETRY_APPROVAL_REMEDIATION_REASON,
      retryOverrideId: FIXTURE_OVERRIDE_ID, input: "requirement",
    });
    orchestrator.completeStepExecution({
      workflowRunId: FIXTURE_RUN_ID, stepId: "architecture-impact", executionId: FIXTURE_RETRY_ID, output: { fixture: true },
    });
    if (options.completeInterruptedAnalysis) {
      const id = "21f1021b-23fc-4414-b49a-7973ff50c133";
      orchestrator.startStepExecution({
        workflowRunId: FIXTURE_RUN_ID, stepId: "interrupted-analysis", correlationId: "fixture", executionId: id, input: "requirement",
      });
      orchestrator.completeStepExecution({
        workflowRunId: FIXTURE_RUN_ID, stepId: "interrupted-analysis", executionId: id, output: { fixture: true },
      });
    }
  } finally {
    coordinator.close();
  }
}

import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRetryApprovalPayload,
  emptyTrustedApproverRegistry,
  FINGERPRINT_VERIFICATION_METHOD,
  retryApproverFingerprint,
  provisionTrustedApproverKey,
  readTrustedApproverRegistryDocument,
  RECOVERY_DECISION_APPROVER_SCOPE,
  revokeTrustedApproverKey,
  signRetryApprovalPayload,
  TrustedApproverRegistry,
  TrustedApproverAuditEventSchema,
  TRUSTED_APPROVER_SCOPE,
  validateTrustedApproverCandidate,
  validateTrustedApproverProvisioning,
  verifySignedRetryApproval,
} from "../../../src/orchestration/retry-approval-signatures";

const NOW = new Date("2026-12-23T12:00:00.000Z");
const APPROVAL_ID = "cbd9c91d-e229-4a7b-8ddb-36a1589ea782";
const PROVISIONED_AT = "2026-01-01T00:00:00.000Z";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "devguard-trusted-approvers-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function createTestAuthority(
  status: "active" | "revoked" = "active",
  scope: typeof TRUSTED_APPROVER_SCOPE | typeof RECOVERY_DECISION_APPROVER_SCOPE =
    TRUSTED_APPROVER_SCOPE,
) {
  const keys = generateKeyPairSync("ed25519");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const privateKeyPem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const candidate = validateTrustedApproverCandidate(publicKeyPem);
  const key = validateTrustedApproverProvisioning({
    keyId: candidate.keyId,
    verifiedFingerprint: candidate.keyId,
    publicKey: publicKeyPem,
    algorithm: "Ed25519",
    provisioningAuthorizationReference: "authorization:project-owner-test-record",
    authorizedBy: "authority:project-owner-test",
    provisionedAt: PROVISIONED_AT,
    fingerprintVerificationMethod: FINGERPRINT_VERIFICATION_METHOD,
    fingerprintVerificationReference: "evidence:independent-fingerprint-test",
    fingerprintVerifiedAt: PROVISIONED_AT,
    scope,
    expiresAt: null,
  }, NOW);
  const provisionEvent = TrustedApproverAuditEventSchema.parse({
    eventId: "cf18281d-6390-43f3-b3f0-187850b9e50b",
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
  const approver = status === "active" ? key : {
    ...key,
    status: "revoked" as const,
    revokedAt: "2026-12-22T00:00:00.000Z",
    revocationReason: "Test-only key revocation.",
  };
  const auditEvents = status === "active" ? [provisionEvent] : [
    provisionEvent,
    TrustedApproverAuditEventSchema.parse({
      eventId: "ced7c194-3c3a-41f0-93c0-5833cf5794bc",
      eventType: "revoked",
      keyId: candidate.keyId,
      authorizationReference: "authorization:test-revocation",
      authorizedBy: "authority:project-owner-test",
      fingerprintVerificationReference: key.fingerprintVerificationReference,
      occurredAt: "2026-12-22T00:00:00.000Z",
      previousStatus: "active",
      resultingStatus: "revoked",
      reason: "Test-only key revocation.",
    }),
  ];
  const registry = new TrustedApproverRegistry({
    registryVersion: 2,
    approvers: [approver],
    auditEvents,
  }, NOW);
  return { privateKeyPem, fingerprint: candidate.keyId, publicKeyPem, registry, key, auditEvents };
}

function provisioningInput(
  publicKey: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const keyId = retryApproverFingerprint(publicKey);
  return {
    keyId,
    verifiedFingerprint: keyId,
    publicKey,
    algorithm: "Ed25519",
    provisioningAuthorizationReference: "authorization:project-owner-record-42",
    authorizedBy: "authority:project-owner-reference",
    provisionedAt: "2026-01-01T00:00:00.000Z",
    fingerprintVerificationMethod: FINGERPRINT_VERIFICATION_METHOD,
    fingerprintVerificationReference: "evidence:independent-check-42",
    fingerprintVerifiedAt: "2026-01-01T00:00:00.000Z",
    scope: TRUSTED_APPROVER_SCOPE,
    expiresAt: null,
    ...overrides,
  };
}

function createEmptyRegistryFile(): string {
  const registryPath = join(directory, "trusted-approvers.json");
  writeFileSync(registryPath, `${JSON.stringify(emptyTrustedApproverRegistry(), null, 2)}\n`, "utf8");
  return registryPath;
}

function createSignedApproval(
  privateKeyPem: string,
  overrides: Partial<Parameters<typeof createRetryApprovalPayload>[0]> = {},
) {
  const payload = createRetryApprovalPayload({
    approvalRequestId: APPROVAL_ID,
    retryOverrideId: APPROVAL_ID,
    issuedAt: "2026-12-23T11:00:00.000Z",
    expiresAt: "2026-12-24T11:00:00.000Z",
    nonce: "56f83818-587a-4a30-91a6-f8db46705de1",
    ...overrides,
  });
  return signRetryApprovalPayload(payload, privateKeyPem);
}

describe("signed retry-approval payload verification", () => {
  it("verifies a valid Ed25519 approval and derives the trusted actor reference", () => {
    const authority = createTestAuthority();
    const approval = createSignedApproval(authority.privateKeyPem);

    expect(verifySignedRetryApproval(approval, authority.registry, NOW)).toMatchObject({
      actorReference: authority.fingerprint,
      keyFingerprint: authority.fingerprint,
      payload: {
        workflowRunId: "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288",
        failedExecutionId: "99eae1ef-8744-4063-b0fa-f0094097b20e",
        agentName: "Architecture & Impact Analyst",
        originalFailureCode: "HALLUCINATED_MODULE_REFERENCE",
        originalFailureMessage: 'Model referenced 3 moduleId(s) not present in the real discovered modules: ["passwordResetTokenValidator"]',
        authorizedAdditionalAttempts: 1,
        originalConfiguredMaximumAttempts: 1,
        decision: "approved",
      },
      auditMetadata: {
        algorithm: "Ed25519",
        scope: TRUSTED_APPROVER_SCOPE,
      },
    });
  });

  it("rejects a QA-recovery-scoped key for a Developer retry approval", () => {
    const authority = createTestAuthority("active", RECOVERY_DECISION_APPROVER_SCOPE);
    const registryPath = createEmptyRegistryFile();
    provisionTrustedApproverKey(registryPath, provisioningInput(authority.publicKeyPem, {
      scope: RECOVERY_DECISION_APPROVER_SCOPE,
    }), NOW);
    const reloadedRegistry = TrustedApproverRegistry.fromJsonFile(registryPath, NOW);

    expect(() => verifySignedRetryApproval(
      createSignedApproval(authority.privateKeyPem),
      reloadedRegistry,
      NOW,
    )).toThrow(/scope "devguard:human-retry-approvals"/);
  });

  describe("trusted approver provisioning registry", () => {
      it("calculates a stable public-key fingerprint and provisions complete audit metadata", () => {
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        const candidate = validateTrustedApproverCandidate(publicKey);
        expect(candidate).toMatchObject({
          keyId: retryApproverFingerprint(publicKey),
          algorithm: "Ed25519",
        });

        const input = provisioningInput(publicKey, {
          keyId: candidate.keyId,
          verifiedFingerprint: candidate.keyId,
        });
        const validated = validateTrustedApproverProvisioning(input, NOW);
        expect(validated).toMatchObject({
          keyId: candidate.keyId,
          publicKey: candidate.publicKey.trim(),
          algorithm: "Ed25519",
          status: "active",
          provisioningAuthorizationReference: "authorization:project-owner-record-42",
          authorizedBy: "authority:project-owner-reference",
          fingerprintVerificationMethod: FINGERPRINT_VERIFICATION_METHOD,
          fingerprintVerificationReference: "evidence:independent-check-42",
          scope: TRUSTED_APPROVER_SCOPE,
        });

        const registryPath = createEmptyRegistryFile();
        const provisioned = provisionTrustedApproverKey(registryPath, input, NOW);
        const reopened = readTrustedApproverRegistryDocument(registryPath, NOW);
        expect(reopened.approvers).toEqual([provisioned.key]);
        expect(reopened.auditEvents).toEqual([provisioned.event]);
        expect(provisioned.event).toMatchObject({
          eventType: "provisioned",
          keyId: candidate.keyId,
          authorizationReference: input.provisioningAuthorizationReference,
          authorizedBy: input.authorizedBy,
          fingerprintVerificationReference: input.fingerprintVerificationReference,
          previousStatus: "absent",
          resultingStatus: "active",
        });
      });

      it("rejects missing authorization, authority, independent evidence, or verification method", () => {
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        const invalidMetadata = [
          { provisioningAuthorizationReference: "" },
          { authorizedBy: "" },
          { fingerprintVerificationReference: "" },
          { fingerprintVerificationMethod: "" },
          { fingerprintVerified: true },
        ];
        for (const overrides of invalidMetadata) {
          expect(() => validateTrustedApproverProvisioning(
            provisioningInput(publicKey, overrides),
            NOW,
          )).toThrow();
        }
      });

      it("rejects invalid key formats, mismatched fingerprints, algorithms, scopes, and timestamps", () => {
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        const differentFingerprint = `ed25519-sha256:${"0".repeat(64)}`;
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput(publicKey, { verifiedFingerprint: differentFingerprint }),
          NOW,
        )).toThrow(/fingerprint/);
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput("not a public key"),
          NOW,
        )).toThrow(/public-key PEM/);
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput(publicKey, { algorithm: "RSA" }),
          NOW,
        )).toThrow();
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput(publicKey, { scope: "global" }),
          NOW,
        )).toThrow();
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput(publicKey, { provisionedAt: "invalid-time" }),
          NOW,
        )).toThrow();
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput(publicKey, {
            provisionedAt: "2026-01-01T00:00:00.000Z",
            fingerprintVerifiedAt: "2026-02-01T00:00:00.000Z",
          }),
          NOW,
        )).toThrow(/precede provisioning/);
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput(publicKey, { provisionedAt: "2027-01-01T00:00:00.000Z" }),
          NOW,
        )).toThrow(/future/);
        expect(() => validateTrustedApproverProvisioning(
          provisioningInput(publicKey, { expiresAt: "2026-12-22T00:00:00.000Z" }),
          NOW,
        )).toThrow(/expired validity period/);
      });

      it("requires exactly one supported purpose-specific scope", () => {
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        const recoveryKey = validateTrustedApproverProvisioning(
          provisioningInput(publicKey, { scope: RECOVERY_DECISION_APPROVER_SCOPE }),
          NOW,
        );
        expect(recoveryKey.scope).toBe(RECOVERY_DECISION_APPROVER_SCOPE);

        const missingScope = provisioningInput(publicKey);
        delete missingScope.scope;
        const invalidScopeInputs = [
          missingScope,
          provisioningInput(publicKey, { scope: "devguard:qa-recovery-approvals" }),
          provisioningInput(publicKey, {
            scope: [TRUSTED_APPROVER_SCOPE, RECOVERY_DECISION_APPROVER_SCOPE],
          }),
          provisioningInput(publicKey, {
            scopes: [TRUSTED_APPROVER_SCOPE, RECOVERY_DECISION_APPROVER_SCOPE],
          }),
        ];
        for (const input of invalidScopeInputs) {
          expect(() => validateTrustedApproverProvisioning(input, NOW)).toThrow();
        }
      });

      it("rejects duplicate fingerprints without overwriting existing metadata", () => {
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        const registryPath = createEmptyRegistryFile();
        const original = provisionTrustedApproverKey(registryPath, provisioningInput(publicKey), NOW);
        const originalContent = readFileSync(registryPath, "utf8");
        const currentDocument = readTrustedApproverRegistryDocument(registryPath, NOW);
        expect(() => new TrustedApproverRegistry({
          ...currentDocument,
          approvers: [original.key, {
            ...original.key,
            authorizedBy: "authority:conflicting-owner",
          }],
        }, NOW)).toThrow(/duplicate or conflicting key ID/);

        expect(() => provisionTrustedApproverKey(registryPath, provisioningInput(publicKey, {
          provisioningAuthorizationReference: "authorization:conflicting-record",
        }), NOW)).toThrow(/already provisioned/);
        expect(readFileSync(registryPath, "utf8")).toBe(originalContent);
        expect(readTrustedApproverRegistryDocument(registryPath, NOW).approvers).toEqual([original.key]);
      });

      it("persists revocation immediately and retains provisioning and revocation audit events", () => {
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        const privateKey = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
        const registryPath = createEmptyRegistryFile();
        const { key } = provisionTrustedApproverKey(registryPath, provisioningInput(publicKey), NOW);
        const registry = TrustedApproverRegistry.fromJsonFile(registryPath, NOW);
        const revoked = revokeTrustedApproverKey(registryPath, {
          keyId: key.keyId,
          authorizationReference: "authorization:revocation-record-9",
          authorizedBy: "authority:project-owner-reference",
          revokedAt: "2026-12-22T00:00:00.000Z",
          reason: "Test-only revocation due to key rotation.",
        }, NOW);
        const reopened = readTrustedApproverRegistryDocument(registryPath, NOW);
        expect(reopened.approvers[0]).toMatchObject({
          keyId: key.keyId,
          status: "revoked",
          revocationReason: "Test-only revocation due to key rotation.",
        });
        expect(reopened.auditEvents.map((event) => event.eventType)).toEqual(["provisioned", "revoked"]);
        expect(() => verifySignedRetryApproval(
          createSignedApproval(privateKey),
          registry,
          NOW,
        )).toThrow(/revoked/);
        expect(revoked.event).toMatchObject({
          previousStatus: "active",
          resultingStatus: "revoked",
          reason: "Test-only revocation due to key rotation.",
        });
      });

      it("fails safely on corrupt registry data and preserves bytes on rejected updates", () => {
        const registryPath = createEmptyRegistryFile();
        writeFileSync(registryPath, "{broken", "utf8");
        expect(() => readTrustedApproverRegistryDocument(registryPath, NOW)).toThrow(/could not be read or parsed/);
        const corruptBytes = readFileSync(registryPath, "utf8");
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        expect(() => provisionTrustedApproverKey(registryPath, provisioningInput(publicKey), NOW)).toThrow();
        expect(readFileSync(registryPath, "utf8")).toBe(corruptBytes);
        expect(readdirSync(directory)).toEqual(["trusted-approvers.json"]);
      });

      it("atomically persists valid changes and leaves no lock or temporary files", () => {
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
        const registryPath = createEmptyRegistryFile();
        const provisioned = provisionTrustedApproverKey(registryPath, provisioningInput(publicKey), NOW);
        expect(readTrustedApproverRegistryDocument(registryPath, NOW).approvers).toEqual([provisioned.key]);
        expect(readdirSync(directory)).toEqual(["trusted-approvers.json"]);
      });
  });

  it("rejects a modified signed field and non-canonical payload serialization", () => {
    const authority = createTestAuthority();
    const approval = createSignedApproval(authority.privateKeyPem);
    const payload = JSON.parse(approval.canonicalPayload) as Record<string, unknown>;

    expect(() => verifySignedRetryApproval({
      ...approval,
      canonicalPayload: JSON.stringify({
        ...payload,
        remediationReason: "A different remediation reason",
      }),
    }, authority.registry, NOW)).toThrow();

    expect(() => verifySignedRetryApproval({
      ...approval,
      canonicalPayload: ` ${approval.canonicalPayload}`,
    }, authority.registry, NOW)).toThrow(/canonical serialization/);

    for (const [field, value] of [
      ["workflowRunId", "another-workflow"],
      ["failedExecutionId", "another-execution"],
      ["authorizedAdditionalAttempts", 2],
    ] as const) {
      expect(() => verifySignedRetryApproval({
        ...approval,
        canonicalPayload: JSON.stringify({ ...payload, [field]: value }),
      }, authority.registry, NOW)).toThrow();
    }

    expect(() => verifySignedRetryApproval({
      ...approval,
      signature: Buffer.alloc(64).toString("base64"),
    }, authority.registry, NOW)).toThrow(/signature is invalid/);
  });

  it("rejects unknown and revoked public keys", () => {
    const authority = createTestAuthority();
    const approval = createSignedApproval(authority.privateKeyPem);

    expect(() => verifySignedRetryApproval(
      approval,
      new TrustedApproverRegistry(emptyTrustedApproverRegistry(), NOW),
      NOW,
    )).toThrow(/not in the trusted registry/);

    const revoked = createTestAuthority("revoked");
    const revokedApproval = createSignedApproval(revoked.privateKeyPem);
    expect(() => verifySignedRetryApproval(
      revokedApproval,
      revoked.registry,
      NOW,
    )).toThrow(/revoked/);
  });

  it("rejects an expired provisioned key", () => {
    const authority = createTestAuthority();
    const registry = new TrustedApproverRegistry({
      registryVersion: 2,
      approvers: [{ ...authority.key, expiresAt: "2026-12-23T11:59:59.000Z" }],
      auditEvents: authority.auditEvents,
    }, NOW);

    expect(() => verifySignedRetryApproval(
      createSignedApproval(authority.privateKeyPem),
      registry,
      NOW,
    )).toThrow(/outside its validity period/);
  });

  it("rejects expired, future-issued, and non-approved decisions", () => {
    const authority = createTestAuthority();
    expect(() => verifySignedRetryApproval(
      createSignedApproval(authority.privateKeyPem, {
        issuedAt: "2026-12-22T11:00:00.000Z",
        expiresAt: "2026-12-23T11:59:59.000Z",
      }),
      authority.registry,
      NOW,
    )).toThrow(/expired/);

    expect(() => verifySignedRetryApproval(
      createSignedApproval(authority.privateKeyPem, {
        issuedAt: "2026-12-23T12:01:00.000Z",
        expiresAt: "2026-12-24T12:01:00.000Z",
      }),
      authority.registry,
      NOW,
    )).toThrow(/future/);

    expect(() => createRetryApprovalPayload({
      approvalRequestId: APPROVAL_ID,
      retryOverrideId: APPROVAL_ID,
      issuedAt: "2026-12-23T11:00:00.000Z",
      expiresAt: "2026-12-24T11:00:00.000Z",
      nonce: "56f83818-587a-4a30-91a6-f8db46705de1",
      decision: "rejected",
    })).not.toThrow();
    expect(() => verifySignedRetryApproval(
      createSignedApproval(authority.privateKeyPem, { decision: "rejected" }),
      authority.registry,
      NOW,
    )).toThrow(/explicit approved decision/);
  });

  it("rejects payloads outside the exact workflow, execution, or one-retry scope", () => {
    expect(() => createRetryApprovalPayload({
      approvalRequestId: APPROVAL_ID,
      retryOverrideId: "c314d44a-b2e1-4ac7-94db-fd04284e6bb7",
      issuedAt: "2026-12-23T11:00:00.000Z",
      expiresAt: "2026-12-24T11:00:00.000Z",
      nonce: "56f83818-587a-4a30-91a6-f8db46705de1",
    })).toThrow(/approval request ID/);
  });

  it("rejects malformed or non-Ed25519 trusted keys", () => {
    const ed25519Keys = generateKeyPairSync("ed25519");
    const privateKeyPem = ed25519Keys.privateKey.export({
      format: "pem",
      type: "pkcs8",
    }).toString();
    expect(() => validateTrustedApproverCandidate(privateKeyPem)).toThrow(/public-key PEM/);

    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(() => validateTrustedApproverCandidate(publicKeyPem)).toThrow(/Ed25519/);
  });
});

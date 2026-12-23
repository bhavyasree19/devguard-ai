import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { ARCHITECTURE_ANALYST_AGENT_ID } from "./agent-definitions";

export const RETRY_APPROVAL_PAYLOAD_VERSION = 1 as const;
export const RETRY_APPROVAL_PERMISSION = "engineering-retry-override:approve" as const;
export const RETRY_APPROVAL_WORKFLOW_RUN_ID =
  "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288";
export const RETRY_APPROVAL_FAILED_EXECUTION_ID =
  "99eae1ef-8744-4063-b0fa-f0094097b20e";
export const RETRY_APPROVAL_AGENT_NAME = "Architecture & Impact Analyst";
export const RETRY_APPROVAL_FAILURE_CODE = "HALLUCINATED_MODULE_REFERENCE";
export const RETRY_APPROVAL_FAILURE_MESSAGE =
  'Model referenced 3 moduleId(s) not present in the real discovered modules: ["passwordResetTokenValidator"]';
export const RETRY_APPROVAL_REMEDIATION_REASON =
  "Architecture repository-grounding defect was corrected after the original failed attempt. Human authorization granted for one additional validation attempt.";
export const TRUSTED_APPROVER_SCOPE = "devguard:human-retry-approvals" as const;
export const RECOVERY_DECISION_APPROVER_SCOPE = "devguard:qa-recovery-decisions" as const;
export const TRUSTED_APPROVER_SCOPES = [
  TRUSTED_APPROVER_SCOPE,
  RECOVERY_DECISION_APPROVER_SCOPE,
] as const;
export type TrustedApproverScope = typeof TRUSTED_APPROVER_SCOPES[number];
export const FINGERPRINT_VERIFICATION_METHOD =
  "sha256-spki-cross-check-over-independent-channel" as const;

const FingerprintSchema = z.string().regex(/^ed25519-sha256:[0-9a-f]{64}$/);
const ApprovalDecisionSchema = z.enum(["approved", "rejected", "cancelled"]);
const CanonicalReferenceSchema = z.string().trim().min(1).max(512)
  .refine((value) => !/\s/.test(value), "References must not contain whitespace");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const RetryApprovalPayloadSchema = z.object({
  payloadVersion: z.literal(RETRY_APPROVAL_PAYLOAD_VERSION),
  approvalRequestId: z.string().uuid(),
  workflowRunId: z.literal(RETRY_APPROVAL_WORKFLOW_RUN_ID),
  failedExecutionId: z.literal(RETRY_APPROVAL_FAILED_EXECUTION_ID),
  agentId: z.literal(ARCHITECTURE_ANALYST_AGENT_ID),
  agentName: z.literal(RETRY_APPROVAL_AGENT_NAME),
  originalFailureCode: z.literal(RETRY_APPROVAL_FAILURE_CODE),
  originalFailureMessage: z.literal(RETRY_APPROVAL_FAILURE_MESSAGE),
  retryOverrideId: z.string().uuid(),
  authorizedAdditionalAttempts: z.literal(1),
  originalConfiguredMaximumAttempts: z.literal(1),
  remediationReason: z.literal(RETRY_APPROVAL_REMEDIATION_REASON),
  decision: ApprovalDecisionSchema,
  issuedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  nonce: z.string().uuid(),
}).strict().superRefine((payload, ctx) => {
  if (payload.approvalRequestId !== payload.retryOverrideId) {
    ctx.addIssue({
      code: "custom",
      path: ["retryOverrideId"],
      message: "The approval request ID must match its linked retry override ID",
    });
  }
  if (new Date(payload.expiresAt).getTime() <= new Date(payload.issuedAt).getTime()) {
    ctx.addIssue({
      code: "custom",
      path: ["expiresAt"],
      message: "The approval expiry must be after its issue time",
    });
  }
});
export type RetryApprovalPayload = z.infer<typeof RetryApprovalPayloadSchema>;

export const SignedRetryApprovalSchema = z.object({
  canonicalPayload: z.string().min(1),
  keyFingerprint: FingerprintSchema,
  signature: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
}).strict();
export type SignedRetryApproval = z.infer<typeof SignedRetryApprovalSchema>;
export const SignedCanonicalPayloadSchema = SignedRetryApprovalSchema;
export type SignedCanonicalPayload = SignedRetryApproval;

export const TrustedApproverKeySchema = z.object({
  keyId: FingerprintSchema,
  publicKey: z.string().trim().min(1),
  algorithm: z.literal("Ed25519"),
  status: z.enum(["active", "revoked"]),
  provisioningAuthorizationReference: CanonicalReferenceSchema,
  authorizedBy: CanonicalReferenceSchema,
  provisionedAt: z.string().datetime({ offset: true }),
  fingerprintVerificationMethod: z.literal(FINGERPRINT_VERIFICATION_METHOD),
  fingerprintVerificationReference: CanonicalReferenceSchema,
  fingerprintVerifiedAt: z.string().datetime({ offset: true }),
  scope: z.enum(TRUSTED_APPROVER_SCOPES),
  revokedAt: z.string().datetime({ offset: true }).nullable(),
  revocationReason: z.string().trim().min(1).max(2000).nullable(),
  validFrom: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }).nullable(),
}).strict().superRefine((record, ctx) => {
  const provisionedAt = new Date(record.provisionedAt).getTime();
  const verifiedAt = new Date(record.fingerprintVerifiedAt).getTime();
  const validFrom = new Date(record.validFrom).getTime();
  if (verifiedAt > provisionedAt) {
    ctx.addIssue({
      code: "custom",
      path: ["fingerprintVerifiedAt"],
      message: "Fingerprint verification must precede provisioning",
    });
  }
  if (validFrom < provisionedAt) {
    ctx.addIssue({
      code: "custom",
      path: ["validFrom"],
      message: "A key cannot become valid before it was provisioned",
    });
  }
  if (record.expiresAt &&
    new Date(record.expiresAt).getTime() <= validFrom) {
    ctx.addIssue({
      code: "custom",
      path: ["expiresAt"],
      message: "Approver key expiry must be after its valid-from time",
    });
  }
  if (record.status === "active" && (record.revokedAt !== null || record.revocationReason !== null)) {
    ctx.addIssue({
      code: "custom",
      path: ["status"],
      message: "Active keys must not include revocation metadata",
    });
  }
  if (record.status === "revoked" && (record.revokedAt === null || record.revocationReason === null)) {
    ctx.addIssue({
      code: "custom",
      path: ["revokedAt"],
      message: "Revoked keys require a timestamp and reason",
    });
  }
  if (record.revokedAt && new Date(record.revokedAt).getTime() < provisionedAt) {
    ctx.addIssue({
      code: "custom",
      path: ["revokedAt"],
      message: "A key cannot be revoked before it was provisioned",
    });
  }
});
export type TrustedApproverKey = z.infer<typeof TrustedApproverKeySchema>;

export const TrustedApproverAuditEventSchema = z.object({
  eventId: z.string().uuid(),
  eventType: z.enum(["provisioned", "revoked"]),
  keyId: FingerprintSchema,
  authorizationReference: CanonicalReferenceSchema,
  authorizedBy: CanonicalReferenceSchema,
  fingerprintVerificationReference: CanonicalReferenceSchema,
  occurredAt: z.string().datetime({ offset: true }),
  previousStatus: z.enum(["absent", "active"]),
  resultingStatus: z.enum(["active", "revoked"]),
  reason: z.string().trim().min(1).max(2000).nullable(),
}).strict();
export type TrustedApproverAuditEvent = z.infer<typeof TrustedApproverAuditEventSchema>;

export const TrustedApproverRegistryDocumentSchema = z.object({
  registryVersion: z.literal(2),
  approvers: z.array(TrustedApproverKeySchema),
  auditEvents: z.array(TrustedApproverAuditEventSchema),
}).strict();
export type TrustedApproverRegistryDocument = z.infer<typeof TrustedApproverRegistryDocumentSchema>;

export const TrustedApproverProvisioningInputSchema = z.object({
  keyId: FingerprintSchema,
  verifiedFingerprint: FingerprintSchema,
  publicKey: z.string().trim().min(1),
  algorithm: z.literal("Ed25519"),
  provisioningAuthorizationReference: CanonicalReferenceSchema,
  authorizedBy: CanonicalReferenceSchema,
  provisionedAt: z.string().datetime({ offset: true }),
  fingerprintVerificationMethod: z.literal(FINGERPRINT_VERIFICATION_METHOD),
  fingerprintVerificationReference: CanonicalReferenceSchema,
  fingerprintVerifiedAt: z.string().datetime({ offset: true }),
  scope: z.enum(TRUSTED_APPROVER_SCOPES),
  expiresAt: z.string().datetime({ offset: true }).nullable().default(null),
}).strict();
export type TrustedApproverProvisioningInput = z.input<typeof TrustedApproverProvisioningInputSchema>;

export interface TrustedApproverCandidate {
  readonly keyId: string;
  readonly publicKey: string;
  readonly algorithm: "Ed25519";
}

function parseEd25519PublicKey(publicKeyPem: string): KeyObject {
  if (!/^\s*-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(publicKeyPem)) {
    throw new RetryApprovalSignatureError("Approver input must be an Ed25519 public-key PEM, not private-key material");
  }
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    throw new RetryApprovalSignatureError("The approver public key is invalid");
  }
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw new RetryApprovalSignatureError("Approver keys must use Ed25519");
  }
  return publicKey;
}

export function validateTrustedApproverCandidate(publicKeyPem: string): TrustedApproverCandidate {
  const publicKey = parseEd25519PublicKey(publicKeyPem);
  return {
    keyId: fingerprintPublicKey(publicKey),
    publicKey: publicKey.export({ format: "pem", type: "spki" }).toString(),
    algorithm: "Ed25519",
  };
}

export function validateTrustedApproverProvisioning(
  input: unknown,
  now = new Date(),
): TrustedApproverKey {
  const parsed = TrustedApproverProvisioningInputSchema.parse(input);
  const candidate = validateTrustedApproverCandidate(parsed.publicKey);
  if (parsed.keyId !== candidate.keyId || parsed.verifiedFingerprint !== candidate.keyId) {
    throw new RetryApprovalSignatureError(
      "The supplied key ID and independently verified fingerprint must match the calculated SPKI-SHA256 fingerprint",
    );
  }
  const provisionedAt = new Date(parsed.provisionedAt).getTime();
  const verifiedAt = new Date(parsed.fingerprintVerifiedAt).getTime();
  if (provisionedAt > now.getTime() || verifiedAt > now.getTime()) {
    throw new RetryApprovalSignatureError("Provisioning and verification timestamps cannot be in the future");
  }
  if (parsed.expiresAt && new Date(parsed.expiresAt).getTime() <= now.getTime()) {
    throw new RetryApprovalSignatureError("A trusted approver key cannot be provisioned with an expired validity period");
  }
  return TrustedApproverKeySchema.parse({
    keyId: candidate.keyId,
    publicKey: candidate.publicKey,
    algorithm: parsed.algorithm,
    status: "active",
    provisioningAuthorizationReference: parsed.provisioningAuthorizationReference,
    authorizedBy: parsed.authorizedBy,
    provisionedAt: parsed.provisionedAt,
    fingerprintVerificationMethod: parsed.fingerprintVerificationMethod,
    fingerprintVerificationReference: parsed.fingerprintVerificationReference,
    fingerprintVerifiedAt: parsed.fingerprintVerifiedAt,
    scope: parsed.scope,
    revokedAt: null,
    revocationReason: null,
    validFrom: parsed.provisionedAt,
    expiresAt: parsed.expiresAt,
  });
}

export function emptyTrustedApproverRegistry(): TrustedApproverRegistryDocument {
  return { registryVersion: 2, approvers: [], auditEvents: [] };
}

function validateRegistryDocument(
  input: unknown,
  now = new Date(),
): TrustedApproverRegistryDocument {
  const document = TrustedApproverRegistryDocumentSchema.parse(input);
  const keyIds = new Set<string>();
  const eventIds = new Set<string>();
  const eventsByKey = new Map<string, TrustedApproverAuditEvent[]>();
  let lastEventAt = Number.NEGATIVE_INFINITY;

  for (const approver of document.approvers) {
    if (keyIds.has(approver.keyId)) {
      throw new RetryApprovalSignatureError("Trusted approver registry contains a duplicate or conflicting key ID");
    }
    keyIds.add(approver.keyId);
    validateTrustedApproverCandidate(approver.publicKey);
    const actualKeyId = retryApproverFingerprint(approver.publicKey);
    if (actualKeyId !== approver.keyId) {
      throw new RetryApprovalSignatureError("Trusted approver key ID does not match its public key");
    }
    if (new Date(approver.provisionedAt).getTime() > now.getTime() ||
      new Date(approver.fingerprintVerifiedAt).getTime() > now.getTime() ||
      (approver.revokedAt && new Date(approver.revokedAt).getTime() > now.getTime())) {
      throw new RetryApprovalSignatureError("Trusted approver metadata contains a future timestamp");
    }
  }

  for (const event of document.auditEvents) {
    if (eventIds.has(event.eventId)) {
      throw new RetryApprovalSignatureError("Trusted approver audit contains a duplicate event ID");
    }
    eventIds.add(event.eventId);
    const eventTime = new Date(event.occurredAt).getTime();
    if (eventTime < lastEventAt) {
      throw new RetryApprovalSignatureError("Trusted approver audit events must be chronological");
    }
    lastEventAt = eventTime;
    const events = eventsByKey.get(event.keyId) ?? [];
    events.push(event);
    eventsByKey.set(event.keyId, events);
  }

  for (const approver of document.approvers) {
    const events = eventsByKey.get(approver.keyId) ?? [];
    const provisioningEvents = events.filter((event) => event.eventType === "provisioned");
    const revocationEvents = events.filter((event) => event.eventType === "revoked");
    const provisionEvent = provisioningEvents[0];
    if (provisioningEvents.length !== 1 || !provisionEvent ||
      events[0] !== provisionEvent ||
      provisionEvent.previousStatus !== "absent" ||
      provisionEvent.resultingStatus !== "active" ||
      provisionEvent.authorizationReference !== approver.provisioningAuthorizationReference ||
      provisionEvent.authorizedBy !== approver.authorizedBy ||
      provisionEvent.fingerprintVerificationReference !== approver.fingerprintVerificationReference ||
      provisionEvent.occurredAt !== approver.provisionedAt ||
      provisionEvent.reason !== null) {
      throw new RetryApprovalSignatureError("Trusted approver provisioning audit does not match its key record");
    }
    if (approver.status === "active") {
      if (revocationEvents.length !== 0 || events.length !== 1) {
        throw new RetryApprovalSignatureError("Active key has inconsistent revocation audit events");
      }
    } else {
      const revokeEvent = revocationEvents[0];
      if (revocationEvents.length !== 1 || events.length !== 2 || !revokeEvent ||
        events[1] !== revokeEvent ||
        revokeEvent.previousStatus !== "active" ||
        revokeEvent.resultingStatus !== "revoked" ||
        revokeEvent.occurredAt !== approver.revokedAt ||
        revokeEvent.reason !== approver.revocationReason) {
        throw new RetryApprovalSignatureError("Revoked key has inconsistent revocation audit events");
      }
    }
  }

  if ([...eventsByKey.keys()].some((keyId) => !keyIds.has(keyId))) {
    throw new RetryApprovalSignatureError("Trusted approver audit references an unknown key ID");
  }
  return document;
}

export function readTrustedApproverRegistryDocument(
  path: string,
  now = new Date(),
): TrustedApproverRegistryDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new RetryApprovalSignatureError("The trusted approver registry could not be read or parsed");
  }
  return validateRegistryDocument(parsed, now);
}

function withRegistryLock<T>(registryPath: string, operation: () => T): T {
  const lockPath = `${registryPath}.lock`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (isRecord(error) && error.code === "EEXIST") {
      throw new RetryApprovalSignatureError("Trusted approver registry is locked by another update");
    }
    throw error;
  }
  try {
    writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
    fsyncSync(descriptor);
    return operation();
  } finally {
    closeSync(descriptor);
    unlinkSync(lockPath);
  }
}

function atomicWriteRegistry(
  registryPath: string,
  document: TrustedApproverRegistryDocument,
  now = new Date(),
): void {
  const validated = validateRegistryDocument(document, now);
  const temporaryPath = join(
    dirname(registryPath),
    `.${basename(registryPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    writeFileSync(descriptor, `${JSON.stringify(validated, null, 2)}\n`);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, registryPath);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if (!isRecord(cleanupError) || cleanupError.code !== "ENOENT") throw cleanupError;
    }
    throw error;
  }
}

export function provisionTrustedApproverKey(
  registryPath: string,
  provisioningInput: unknown,
  now = new Date(),
): { readonly key: TrustedApproverKey; readonly event: TrustedApproverAuditEvent } {
  const key = validateTrustedApproverProvisioning(provisioningInput, now);
  return withRegistryLock(registryPath, () => {
    const document = readTrustedApproverRegistryDocument(registryPath, now);
    if (document.approvers.some((entry) => entry.keyId === key.keyId)) {
      throw new RetryApprovalSignatureError("This fingerprint is already provisioned; existing records are never overwritten");
    }
    const latestEventAt = document.auditEvents.length > 0
      ? new Date(document.auditEvents[document.auditEvents.length - 1].occurredAt).getTime()
      : Number.NEGATIVE_INFINITY;
    if (new Date(key.provisionedAt).getTime() < latestEventAt) {
      throw new RetryApprovalSignatureError("Provisioning event timestamp cannot precede the registry audit tail");
    }
    const event = TrustedApproverAuditEventSchema.parse({
      eventId: randomUUID(),
      eventType: "provisioned",
      keyId: key.keyId,
      authorizationReference: key.provisioningAuthorizationReference,
      authorizedBy: key.authorizedBy,
      fingerprintVerificationReference: key.fingerprintVerificationReference,
      occurredAt: key.provisionedAt,
      previousStatus: "absent",
      resultingStatus: "active",
      reason: null,
    });
    const updated = validateRegistryDocument({
      ...document,
      approvers: [...document.approvers, key],
      auditEvents: [...document.auditEvents, event],
    }, now);
    atomicWriteRegistry(registryPath, updated, now);
    return { key, event };
  });
}

export function revokeTrustedApproverKey(
  registryPath: string,
  input: {
    readonly keyId: string;
    readonly authorizationReference: string;
    readonly authorizedBy: string;
    readonly revokedAt: string;
    readonly reason: string;
  },
  now = new Date(),
): { readonly key: TrustedApproverKey; readonly event: TrustedApproverAuditEvent } {
  const request = z.object({
    keyId: FingerprintSchema,
    authorizationReference: CanonicalReferenceSchema,
    authorizedBy: CanonicalReferenceSchema,
    revokedAt: z.string().datetime({ offset: true }),
    reason: z.string().trim().min(1).max(2000),
  }).strict().parse(input);
  const revokedAt = new Date(request.revokedAt).getTime();
  if (revokedAt > now.getTime()) {
    throw new RetryApprovalSignatureError("Revocation timestamp cannot be in the future");
  }
  return withRegistryLock(registryPath, () => {
    const document = readTrustedApproverRegistryDocument(registryPath, now);
    const index = document.approvers.findIndex((entry) => entry.keyId === request.keyId);
    if (index < 0) throw new RetryApprovalSignatureError("Cannot revoke an unknown key ID");
    const current = document.approvers[index];
    if (current.status !== "active") throw new RetryApprovalSignatureError("Key is already revoked");
    if (revokedAt < new Date(current.provisionedAt).getTime()) {
      throw new RetryApprovalSignatureError("Revocation timestamp cannot precede provisioning");
    }
    const latestEventAt = document.auditEvents.length > 0
      ? new Date(document.auditEvents[document.auditEvents.length - 1].occurredAt).getTime()
      : Number.NEGATIVE_INFINITY;
    if (revokedAt < latestEventAt) {
      throw new RetryApprovalSignatureError("Revocation timestamp cannot precede the registry audit tail");
    }
    const key = TrustedApproverKeySchema.parse({
      ...current,
      status: "revoked",
      revokedAt: request.revokedAt,
      revocationReason: request.reason,
    });
    const event = TrustedApproverAuditEventSchema.parse({
      eventId: randomUUID(),
      eventType: "revoked",
      keyId: key.keyId,
      authorizationReference: request.authorizationReference,
      authorizedBy: request.authorizedBy,
      fingerprintVerificationReference: key.fingerprintVerificationReference,
      occurredAt: request.revokedAt,
      previousStatus: "active",
      resultingStatus: "revoked",
      reason: request.reason,
    });
    const approvers = [...document.approvers];
    approvers[index] = key;
    const updated = validateRegistryDocument({
      ...document,
      approvers,
      auditEvents: [...document.auditEvents, event],
    }, now);
    atomicWriteRegistry(registryPath, updated, now);
    return { key, event };
  });
}

export interface VerifiedRetryApproval {
  readonly payload: RetryApprovalPayload;
  readonly canonicalPayload: string;
  readonly signature: string;
  readonly keyFingerprint: string;
  readonly actorReference: string;
  readonly verifiedAt: string;
  readonly auditMetadata: {
    readonly algorithm: "Ed25519";
    readonly registryVersion: 2;
    readonly scope: typeof TRUSTED_APPROVER_SCOPE;
  };
}

export interface VerifiedCanonicalPayloadSignature {
  readonly canonicalPayload: string;
  readonly signature: string;
  readonly keyFingerprint: string;
  readonly signerIdentityReference: string;
  readonly verifiedAt: string;
  readonly auditMetadata: {
    readonly algorithm: "Ed25519";
    readonly registryVersion: 2;
    readonly scope: TrustedApproverScope;
  };
}

export class RetryApprovalSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryApprovalSignatureError";
  }
}

function orderedPayload(payload: RetryApprovalPayload): RetryApprovalPayload {
  return {
    payloadVersion: payload.payloadVersion,
    approvalRequestId: payload.approvalRequestId,
    workflowRunId: payload.workflowRunId,
    failedExecutionId: payload.failedExecutionId,
    agentId: payload.agentId,
    agentName: payload.agentName,
    originalFailureCode: payload.originalFailureCode,
    originalFailureMessage: payload.originalFailureMessage,
    retryOverrideId: payload.retryOverrideId,
    authorizedAdditionalAttempts: payload.authorizedAdditionalAttempts,
    originalConfiguredMaximumAttempts: payload.originalConfiguredMaximumAttempts,
    remediationReason: payload.remediationReason,
    decision: payload.decision,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    nonce: payload.nonce,
  };
}

export function canonicalizeRetryApprovalPayload(input: unknown): string {
  const payload = RetryApprovalPayloadSchema.parse(input);
  return JSON.stringify(orderedPayload(payload));
}

export function createRetryApprovalPayload(input: {
  readonly approvalRequestId: string;
  readonly retryOverrideId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly nonce: string;
  readonly decision?: z.input<typeof ApprovalDecisionSchema>;
}): RetryApprovalPayload {
  return RetryApprovalPayloadSchema.parse({
    payloadVersion: RETRY_APPROVAL_PAYLOAD_VERSION,
    approvalRequestId: input.approvalRequestId,
    workflowRunId: RETRY_APPROVAL_WORKFLOW_RUN_ID,
    failedExecutionId: RETRY_APPROVAL_FAILED_EXECUTION_ID,
    agentId: ARCHITECTURE_ANALYST_AGENT_ID,
    agentName: RETRY_APPROVAL_AGENT_NAME,
    originalFailureCode: RETRY_APPROVAL_FAILURE_CODE,
    originalFailureMessage: RETRY_APPROVAL_FAILURE_MESSAGE,
    retryOverrideId: input.retryOverrideId,
    authorizedAdditionalAttempts: 1,
    originalConfiguredMaximumAttempts: 1,
    remediationReason: RETRY_APPROVAL_REMEDIATION_REASON,
    decision: input.decision ?? "approved",
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    nonce: input.nonce,
  });
}

function fingerprintPublicKey(key: KeyObject): string {
  if (key.asymmetricKeyType !== "ed25519") {
    throw new RetryApprovalSignatureError("Approver keys must use Ed25519");
  }
  const der = key.export({ format: "der", type: "spki" });
  return `ed25519-sha256:${createHash("sha256").update(der).digest("hex")}`;
}

export function retryApproverFingerprint(publicKeyPem: string): string {
  return fingerprintPublicKey(parseEd25519PublicKey(publicKeyPem));
}

export class TrustedApproverRegistry {
  private readonly records = new Map<string, {
    readonly record: TrustedApproverKey;
    readonly publicKey: KeyObject;
  }>();

  constructor(
    documentInput: TrustedApproverRegistryDocument,
    now = new Date(),
    private readonly registryPath?: string,
  ) {
    const document = validateRegistryDocument(documentInput, now);
    for (const record of document.approvers) {
      const publicKey = parseEd25519PublicKey(record.publicKey);
      this.records.set(record.keyId, { record, publicKey });
    }
  }

  static fromJsonFile(path: string, now = new Date()): TrustedApproverRegistry {
    return new TrustedApproverRegistry(readTrustedApproverRegistryDocument(path, now), now, path);
  }

  getActiveApprover(
    keyId: string,
    requiredScope: TrustedApproverScope,
    now: Date,
  ): { readonly record: TrustedApproverKey; readonly publicKey: KeyObject } {
    const currentDocument = this.registryPath
      ? readTrustedApproverRegistryDocument(this.registryPath, now)
      : undefined;
    const currentRecord = currentDocument?.approvers.find((record) => record.keyId === keyId);
    const entry = currentDocument
      ? currentRecord
        ? { record: currentRecord, publicKey: parseEd25519PublicKey(currentRecord.publicKey) }
        : undefined
      : this.records.get(keyId);
    if (!entry) throw new RetryApprovalSignatureError("The approval signer is not in the trusted registry");
    const { record, publicKey } = entry;
    if (record.status !== "active") {
      throw new RetryApprovalSignatureError("The approval signer key has been revoked");
    }
    const time = now.getTime();
    if (time < new Date(record.validFrom).getTime() ||
      (record.expiresAt && time >= new Date(record.expiresAt).getTime())) {
      throw new RetryApprovalSignatureError("The approval signer key is outside its validity period");
    }
    if (record.scope !== requiredScope || record.algorithm !== "Ed25519") {
      throw new RetryApprovalSignatureError(
        `The approval signer is not authorized for scope "${requiredScope}"`,
      );
    }
    return { record, publicKey };
  }

  getActiveKey(keyId: string, now: Date): KeyObject {
    return this.getActiveApprover(keyId, TRUSTED_APPROVER_SCOPE, now).publicKey;
  }
}

export function signCanonicalEd25519Payload(
  canonicalPayload: string,
  privateKeyPem: string | Buffer,
): SignedCanonicalPayload {
  if (!canonicalPayload.trim()) {
    throw new RetryApprovalSignatureError("The canonical payload must not be empty");
  }
  try {
    const privateKey = createPrivateKey(privateKeyPem);
    const publicKey = createPublicKey(privateKey);
    const keyFingerprint = fingerprintPublicKey(publicKey);
    const signature = sign(null, Buffer.from(canonicalPayload, "utf8"), privateKey).toString("base64");
    return SignedCanonicalPayloadSchema.parse({
      canonicalPayload,
      keyFingerprint,
      signature,
    });
  } catch (error) {
    if (error instanceof RetryApprovalSignatureError) throw error;
    throw new RetryApprovalSignatureError("Could not sign the canonical Ed25519 payload");
  }
}

export function verifyCanonicalEd25519PayloadSignature(
  input: unknown,
  registry: TrustedApproverRegistry,
  requiredScope: TrustedApproverScope,
  now = new Date(),
): VerifiedCanonicalPayloadSignature {
  const envelope = SignedCanonicalPayloadSchema.parse(input);
  const { record, publicKey } = registry.getActiveApprover(
    envelope.keyFingerprint,
    requiredScope,
    now,
  );
  const signatureBytes = Buffer.from(envelope.signature, "base64");
  if (signatureBytes.length !== 64 ||
    signatureBytes.toString("base64") !== envelope.signature ||
    !verify(
      null,
      Buffer.from(envelope.canonicalPayload, "utf8"),
      publicKey,
      signatureBytes,
    )) {
    throw new RetryApprovalSignatureError("The approval signature is invalid");
  }
  return {
    canonicalPayload: envelope.canonicalPayload,
    signature: envelope.signature,
    keyFingerprint: envelope.keyFingerprint,
    signerIdentityReference: record.authorizedBy,
    verifiedAt: now.toISOString(),
    auditMetadata: {
      algorithm: "Ed25519",
      registryVersion: 2,
      scope: requiredScope,
    },
  };
}

export function signRetryApprovalPayload(
  payloadInput: unknown,
  privateKeyPem: string | Buffer,
): SignedRetryApproval {
  const canonicalPayload = canonicalizeRetryApprovalPayload(payloadInput);
  return signCanonicalEd25519Payload(canonicalPayload, privateKeyPem);
}

export function verifySignedRetryApproval(
  input: unknown,
  registry: TrustedApproverRegistry,
  now = new Date(),
): VerifiedRetryApproval {
  const envelope = SignedRetryApprovalSchema.parse(input);
  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(envelope.canonicalPayload) as unknown;
  } catch {
    throw new RetryApprovalSignatureError("The signed approval payload is not valid JSON");
  }
  const payload = RetryApprovalPayloadSchema.parse(parsedPayload);
  if (canonicalizeRetryApprovalPayload(payload) !== envelope.canonicalPayload) {
    throw new RetryApprovalSignatureError("The approval payload is not in canonical serialization");
  }
  if (payload.decision !== "approved") {
    throw new RetryApprovalSignatureError("Only an explicit approved decision can authorize a retry override");
  }
  const nowMs = now.getTime();
  const issuedAtMs = new Date(payload.issuedAt).getTime();
  const expiresAtMs = new Date(payload.expiresAt).getTime();
  if (issuedAtMs > nowMs) throw new RetryApprovalSignatureError("The approval was issued in the future");
  if (expiresAtMs <= issuedAtMs || expiresAtMs <= nowMs) {
    throw new RetryApprovalSignatureError("The approval has expired or has an invalid validity interval");
  }

  const verifiedSignature = verifyCanonicalEd25519PayloadSignature(
    envelope,
    registry,
    TRUSTED_APPROVER_SCOPE,
    now,
  );

  return {
    payload,
    canonicalPayload: verifiedSignature.canonicalPayload,
    signature: verifiedSignature.signature,
    keyFingerprint: verifiedSignature.keyFingerprint,
    actorReference: verifiedSignature.keyFingerprint,
    verifiedAt: verifiedSignature.verifiedAt,
    auditMetadata: {
      algorithm: "Ed25519",
      registryVersion: 2,
      scope: TRUSTED_APPROVER_SCOPE,
    },
  };
}

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalizeRetryApprovalPayload,
  createRetryApprovalPayload,
  provisionTrustedApproverKey,
  readTrustedApproverRegistryDocument,
  revokeTrustedApproverKey,
  signRetryApprovalPayload,
  SignedRetryApprovalSchema,
  TrustedApproverRegistry,
  validateTrustedApproverCandidate,
  verifySignedRetryApproval,
} from "../src/orchestration/retry-approval-signatures";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import { SqliteApprovalStore } from "../src/orchestration/persistence/sqlite-approval-store";

type Options = ReadonlyMap<string, string>;

const PROJECT_ROOT = resolve(__dirname, "..");
const TRUSTED_REGISTRY_PATH = resolve(PROJECT_ROOT, "config", "trusted-approvers.json");
const PROTECTED_DATABASES = [
  resolve(PROJECT_ROOT, "artifacts", "stage-4.11.4", "engineering-recovery-20261222211312-5dbe7288.sqlite"),
  resolve(PROJECT_ROOT, "artifacts", "stage-4.11.3.6", "engineering-workflow.sqlite"),
];

function parseOptions(args: readonly string[]): Options {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (!option.startsWith("--")) throw new Error(`Unexpected argument: ${option}`);
    if (options.has(option)) throw new Error(`Option ${option} may be provided only once`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Option ${option} requires a value`);
    options.set(option, value);
    index += 1;
  }
  return options;
}

function required(options: Options, option: string): string {
  const value = options.get(option);
  if (!value) throw new Error(`Required option is missing: ${option}`);
  return value;
}

function assertOnly(options: Options, allowed: readonly string[]): void {
  for (const option of options.keys()) {
    if (!allowed.includes(option)) throw new Error(`Unknown option: ${option}`);
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), "utf8")) as unknown;
}

function writeJson(path: string, value: unknown): string {
  const outputPath = resolve(path);
  writeFileSync(outputPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
  return outputPath;
}

function loadTrustedRegistry(): TrustedApproverRegistry {
  return TrustedApproverRegistry.fromJsonFile(TRUSTED_REGISTRY_PATH);
}

function runCandidate(options: Options): void {
  assertOnly(options, ["--public-key-file"]);
  const publicKey = readFileSync(resolve(required(options, "--public-key-file")), "utf8");
  const candidate = validateTrustedApproverCandidate(publicKey);
  console.log(JSON.stringify({
    valid: true,
    keyId: candidate.keyId,
    algorithm: candidate.algorithm,
  }));
}

function runProvision(options: Options): void {
  assertOnly(options, [
    "--public-key-file",
    "--key-id",
    "--verified-fingerprint",
    "--authorization-reference",
    "--authorized-by",
    "--provisioned-at",
    "--verification-reference",
    "--verified-at",
    "--verification-method",
    "--scope",
    "--expires-at",
  ]);
  const publicKey = readFileSync(resolve(required(options, "--public-key-file")), "utf8");
  const result = provisionTrustedApproverKey(TRUSTED_REGISTRY_PATH, {
    publicKey,
    keyId: required(options, "--key-id"),
    verifiedFingerprint: required(options, "--verified-fingerprint"),
    algorithm: "Ed25519",
    provisioningAuthorizationReference: required(options, "--authorization-reference"),
    authorizedBy: required(options, "--authorized-by"),
    provisionedAt: required(options, "--provisioned-at"),
    fingerprintVerificationMethod: required(options, "--verification-method"),
    fingerprintVerificationReference: required(options, "--verification-reference"),
    fingerprintVerifiedAt: required(options, "--verified-at"),
    scope: required(options, "--scope"),
    expiresAt: options.get("--expires-at") ?? null,
  });
  console.log(JSON.stringify({
    provisioned: true,
    keyId: result.key.keyId,
    status: result.key.status,
    eventId: result.event.eventId,
  }));
}

function runInspectKey(options: Options): void {
  assertOnly(options, ["--key-id"]);
  const document = readTrustedApproverRegistryDocument(TRUSTED_REGISTRY_PATH);
  const keyId = required(options, "--key-id");
  const key = document.approvers.find((entry) => entry.keyId === keyId);
  if (!key) throw new Error("Trusted approver key was not found");
  const auditEvents = document.auditEvents.filter((event) => event.keyId === keyId);
  console.log(JSON.stringify({ key, auditEvents }, null, 2));
}

function runRevoke(options: Options): void {
  assertOnly(options, [
    "--key-id",
    "--authorization-reference",
    "--authorized-by",
    "--revoked-at",
    "--reason",
  ]);
  const result = revokeTrustedApproverKey(TRUSTED_REGISTRY_PATH, {
    keyId: required(options, "--key-id"),
    authorizationReference: required(options, "--authorization-reference"),
    authorizedBy: required(options, "--authorized-by"),
    revokedAt: required(options, "--revoked-at"),
    reason: required(options, "--reason"),
  });
  console.log(JSON.stringify({
    revoked: true,
    keyId: result.key.keyId,
    status: result.key.status,
    eventId: result.event.eventId,
  }));
}

function requireSchemaVersion6(databasePath: string): void {
  if (!existsSync(databasePath)) throw new Error("The requested SQLite database does not exist");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get();
    if (!row || row.schema_version !== 6) {
      throw new Error("Signed approval import requires an existing schema-v6 database");
    }
  } finally {
    database.close();
  }
}

function assertWritableDatabaseAllowed(databasePath: string): void {
  const normalizedPath = realpathSync(databasePath).toLowerCase();
  if (PROTECTED_DATABASES.some((protectedPath) => existsSync(protectedPath) &&
    realpathSync(protectedPath).toLowerCase() === normalizedPath)) {
    throw new Error("This stage forbids approval imports into either retained evidence database");
  }
}

function usage(): string {
  return [
    "Retry approval operations:",
    "  prepare --output <payload.json> [--expires-in-hours <1..168>]",
    "  export --payload <payload.json>",
    "  sign --payload <payload.json> --private-key-file <key.pem> --output <signed.json>",
    "  verify --signed-approval <signed.json>",
    "  import --database <schema-v6.sqlite> --signed-approval <signed.json>",
    "  candidate --public-key-file <public-key.pem>",
    "  provision --public-key-file <public-key.pem> --key-id <fingerprint> --verified-fingerprint <fingerprint> --authorization-reference <ref> --authorized-by <authority-ref> --provisioned-at <ISO timestamp> --verification-reference <ref> --verified-at <ISO timestamp> --verification-method sha256-spki-cross-check-over-independent-channel --scope <devguard:human-retry-approvals|devguard:qa-recovery-decisions> [--expires-at <ISO timestamp>]",
    "  inspect-key --key-id <fingerprint>",
    "  revoke --key-id <fingerprint> --authorization-reference <ref> --authorized-by <authority-ref> --revoked-at <ISO timestamp> --reason <text>",
  ].join("\n");
}

function runPrepare(options: Options): void {
  assertOnly(options, ["--output", "--expires-in-hours"]);
  const hoursText = options.get("--expires-in-hours") ?? "24";
  const hours = Number(hoursText);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
    throw new Error("--expires-in-hours must be an integer from 1 through 168");
  }
  const issuedAt = new Date();
  const approvalRequestId = randomUUID();
  const payload = createRetryApprovalPayload({
    approvalRequestId,
    retryOverrideId: approvalRequestId,
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + hours * 60 * 60 * 1000).toISOString(),
    nonce: randomUUID(),
  });
  const outputPath = writeJson(
    required(options, "--output"),
    JSON.parse(canonicalizeRetryApprovalPayload(payload)) as unknown,
  );
  console.log(JSON.stringify({
    prepared: true,
    outputPath,
    approvalRequestId: payload.approvalRequestId,
    expiresAt: payload.expiresAt,
  }));
}

function runExport(options: Options): void {
  assertOnly(options, ["--payload"]);
  const canonicalPayload = canonicalizeRetryApprovalPayload(readJson(required(options, "--payload")));
  process.stdout.write(`${canonicalPayload}\n`);
}

function runSign(options: Options): void {
  assertOnly(options, ["--payload", "--private-key-file", "--output"]);
  const payload = readJson(required(options, "--payload"));
  const privateKey = readFileSync(resolve(required(options, "--private-key-file")));
  const signedApproval = signRetryApprovalPayload(payload, privateKey);
  const outputPath = writeJson(required(options, "--output"), signedApproval);
  console.log(JSON.stringify({
    signed: true,
    outputPath,
    keyFingerprint: signedApproval.keyFingerprint,
  }));
}

function runVerify(options: Options): void {
  assertOnly(options, ["--signed-approval"]);
  const signedApproval = SignedRetryApprovalSchema.parse(
    readJson(required(options, "--signed-approval")),
  );
  const verified = verifySignedRetryApproval(signedApproval, loadTrustedRegistry());
  console.log(JSON.stringify({
    verified: true,
    approvalRequestId: verified.payload.approvalRequestId,
    workflowRunId: verified.payload.workflowRunId,
    failedExecutionId: verified.payload.failedExecutionId,
    decision: verified.payload.decision,
    actorReference: verified.actorReference,
    expiresAt: verified.payload.expiresAt,
  }));
}

function runImport(options: Options): void {
  assertOnly(options, ["--database", "--signed-approval"]);
  const databasePath = resolve(required(options, "--database"));
  assertWritableDatabaseAllowed(databasePath);
  requireSchemaVersion6(databasePath);
  const signedApproval = SignedRetryApprovalSchema.parse(
    readJson(required(options, "--signed-approval")),
  );
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  try {
    const result = new SqliteApprovalStore(coordinator.rawDatabase())
      .importSignedRetryOverride(signedApproval, loadTrustedRegistry());
    console.log(JSON.stringify({
      imported: true,
      approvalRequestId: result.verified.payload.approvalRequestId,
      retryOverrideId: result.verified.payload.retryOverrideId,
      actorReference: result.verified.actorReference,
      approvalStatus: result.override.approvalStatus,
      consumptionStatus: result.override.consumptionStatus,
    }));
  } finally {
    coordinator.close();
  }
}

function main(): void {
  const [operation, ...args] = process.argv.slice(2);
  if (!operation) throw new Error(usage());
  const options = parseOptions(args);
  switch (operation) {
    case "candidate":
      runCandidate(options);
      return;
    case "provision":
      runProvision(options);
      return;
    case "inspect-key":
      runInspectKey(options);
      return;
    case "revoke":
      runRevoke(options);
      return;
    case "prepare":
      runPrepare(options);
      return;
    case "export":
      runExport(options);
      return;
    case "sign":
      runSign(options);
      return;
    case "verify":
      runVerify(options);
      return;
    case "import":
      runImport(options);
      return;
    default:
      throw new Error(usage());
  }
}

main();

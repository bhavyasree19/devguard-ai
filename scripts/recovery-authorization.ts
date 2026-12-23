import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalizeRecoveryDecisionPayload,
  createRecoveryDecisionPayload,
  readStrandedQaRecoverySnapshot,
  RecoveryDecisionEvidenceSchema,
  RecoveryDecisionSchema,
  SignedRecoveryDecisionSchema,
  verifySignedRecoveryDecision,
} from "../src/orchestration/recovery-authorization";
import { SqliteRecoveryAuthorizationStore } from "../src/orchestration/persistence/sqlite-recovery-authorization-store";
import { TrustedApproverRegistry } from "../src/orchestration/retry-approval-signatures";

type Options = ReadonlyMap<string, string>;

const PROJECT_ROOT = resolve(__dirname, "..");
const TRUSTED_REGISTRY_PATH = resolve(PROJECT_ROOT, "config", "trusted-approvers.json");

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

function writeExclusive(path: string, value: string): string {
  const outputPath = resolve(path);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, value, { encoding: "utf8", flag: "wx" });
  return outputPath;
}

function loadTrustedRegistry(): TrustedApproverRegistry {
  return TrustedApproverRegistry.fromJsonFile(TRUSTED_REGISTRY_PATH);
}

function assertRecoveryDatabaseIsolated(
  retainedDatabasePath: string,
  recoveryDatabasePath: string,
): void {
  const canonicalPath = (path: string): string => {
    const absolutePath = resolve(path);
    const parent = dirname(absolutePath);
    const canonicalParent = existsSync(parent) ? realpathSync(parent) : parent;
    return resolve(canonicalParent, basename(absolutePath)).toLowerCase();
  };
  const protectedPaths = [
    retainedDatabasePath,
    `${retainedDatabasePath}-wal`,
    `${retainedDatabasePath}-shm`,
  ];
  const protectedCanonicalPaths = protectedPaths.map(canonicalPath);
  if (protectedCanonicalPaths.includes(canonicalPath(recoveryDatabasePath))) {
    throw new Error("The recovery database must be separate from the retained workflow database and its SQLite sidecars");
  }
  if (existsSync(recoveryDatabasePath)) {
    const recoveryReal = realpathSync(recoveryDatabasePath).toLowerCase();
    const protectedRealPaths = protectedPaths
      .filter(existsSync)
      .map((path) => realpathSync(path).toLowerCase());
    if (protectedRealPaths.includes(recoveryReal)) {
      throw new Error("The recovery database resolves to the retained workflow database or a SQLite sidecar");
    }
  }
}

function runPrepare(options: Options): void {
  assertOnly(options, [
    "--retained-database",
    "--decision",
    "--reason",
    "--approver-identity-reference",
    "--expires-at",
    "--evidence-file",
    "--output",
  ]);
  const snapshot = readStrandedQaRecoverySnapshot(required(options, "--retained-database"));
  const decision = RecoveryDecisionSchema.parse(required(options, "--decision"));
  const evidence = options.has("--evidence-file")
    ? RecoveryDecisionEvidenceSchema.parse(readJson(required(options, "--evidence-file")))
    : undefined;
  const payload = createRecoveryDecisionPayload({
    snapshot,
    decision,
    decisionReason: required(options, "--reason"),
    approverIdentityReference: required(options, "--approver-identity-reference"),
    issuedAt: new Date().toISOString(),
    expiresAt: required(options, "--expires-at"),
    ...(evidence ? { evidence } : {}),
  });
  const canonicalPayload = canonicalizeRecoveryDecisionPayload(payload);
  const outputPath = writeExclusive(required(options, "--output"), `${canonicalPayload}\n`);
  console.log(JSON.stringify({
    prepared: true,
    outputPath,
    authorizationId: payload.authorizationId,
    decision: payload.decision,
    workflowRunId: payload.workflowRunId,
    executionId: payload.executionId,
    workflowRevision: payload.workflowRevision,
    sourceEvidenceSha256: payload.sourceEvidenceSha256,
    expiresAt: payload.expiresAt,
  }));
}

function runExport(options: Options): void {
  assertOnly(options, ["--payload"]);
  const payload = readJson(required(options, "--payload"));
  process.stdout.write(`${canonicalizeRecoveryDecisionPayload(payload)}\n`);
}

function runVerify(options: Options): void {
  assertOnly(options, ["--retained-database", "--signed-decision"]);
  const snapshot = readStrandedQaRecoverySnapshot(required(options, "--retained-database"));
  const signedDecision = SignedRecoveryDecisionSchema.parse(
    readJson(required(options, "--signed-decision")),
  );
  const verified = verifySignedRecoveryDecision(
    signedDecision,
    loadTrustedRegistry(),
    snapshot,
  );
  console.log(JSON.stringify({
    verified: true,
    authorizationId: verified.payload.authorizationId,
    decision: verified.payload.decision,
    workflowRunId: verified.payload.workflowRunId,
    workflowRevision: verified.payload.workflowRevision,
    executionId: verified.payload.executionId,
    approverIdentityReference: verified.approverIdentityReference,
    keyFingerprint: verified.keyFingerprint,
    expiresAt: verified.payload.expiresAt,
  }));
}

function runImport(options: Options): void {
  assertOnly(options, [
    "--retained-database",
    "--recovery-database",
    "--signed-decision",
  ]);
  const retainedDatabasePath = resolve(required(options, "--retained-database"));
  const recoveryDatabasePath = resolve(required(options, "--recovery-database"));
  assertRecoveryDatabaseIsolated(retainedDatabasePath, recoveryDatabasePath);
  const snapshot = readStrandedQaRecoverySnapshot(retainedDatabasePath);
  const signedDecision = SignedRecoveryDecisionSchema.parse(
    readJson(required(options, "--signed-decision")),
  );
  mkdirSync(dirname(recoveryDatabasePath), { recursive: true });
  const database = new DatabaseSync(recoveryDatabasePath);
  try {
    const result = new SqliteRecoveryAuthorizationStore(database).importSignedDecision(
      signedDecision,
      loadTrustedRegistry(),
      snapshot,
    );
    console.log(JSON.stringify({
      persisted: true,
      recoveryActionExecuted: false,
      authorizationId: result.authorization.payload.authorizationId,
      decision: result.authorization.payload.decision,
      workflowRunId: result.authorization.payload.workflowRunId,
      executionId: result.authorization.payload.executionId,
      approverIdentityReference: result.authorization.approverIdentityReference,
      keyFingerprint: result.authorization.keyFingerprint,
      consumed: result.authorization.consumedAt !== null,
    }));
  } finally {
    database.close();
  }
}

function runInspect(options: Options): void {
  assertOnly(options, ["--recovery-database", "--authorization-id"]);
  const database = new DatabaseSync(resolve(required(options, "--recovery-database")), {
    readOnly: true,
  });
  try {
    const store = new SqliteRecoveryAuthorizationStore(database);
    console.log(JSON.stringify({
      authorization: store.get(required(options, "--authorization-id")),
      audit: store.listAuditEvents(required(options, "--authorization-id")),
    }, null, 2));
  } finally {
    database.close();
  }
}

function usage(): string {
  return [
    "QA recovery authorization (does not execute recovery actions):",
    "  prepare --retained-database <stage-4.11.7.sqlite> --decision <preserve_and_investigate|mark_interrupted|authorize_qa_retry> --reason <text> --approver-identity-reference <trusted-reference> --expires-at <ISO timestamp> --output <canonical-payload.json> [--evidence-file <evidence.json>]",
    "  export --payload <canonical-payload.json>",
    "  verify --retained-database <stage-4.11.7.sqlite> --signed-decision <signed-decision.json>",
    "  import --retained-database <stage-4.11.7.sqlite> --recovery-database <separate-recovery.sqlite> --signed-decision <signed-decision.json>",
    "  inspect --recovery-database <separate-recovery.sqlite> --authorization-id <uuid>",
    "",
    "Signing must occur outside this CLI using an independently controlled Ed25519 key. No private-key input is accepted.",
  ].join("\n");
}

function main(): void {
  const [operation, ...args] = process.argv.slice(2);
  if (!operation) throw new Error(usage());
  const options = parseOptions(args);
  switch (operation) {
    case "prepare":
      runPrepare(options);
      return;
    case "export":
      runExport(options);
      return;
    case "verify":
      runVerify(options);
      return;
    case "import":
      runImport(options);
      return;
    case "inspect":
      runInspect(options);
      return;
    default:
      throw new Error(usage());
  }
}

main();

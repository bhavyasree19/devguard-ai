import "dotenv/config";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ZodType } from "zod";
import {
  ARCHITECTURE_ANALYST_AGENT_ID,
  ARCHITECTURE_ANALYST_DEFINITION,
} from "../src/orchestration/agent-definitions";
import { AgentExecutionAdapter } from "../src/orchestration/agent-execution-adapter";
import { AgentRegistry } from "../src/orchestration/agent-registry";
import { ArchitectureImpactAnalysisSchema } from "../src/orchestration/contracts/architecture-analyst";
import {
  WorkflowDefinitionSchema,
  WorkflowStateSchema,
} from "../src/orchestration/contracts/workflow";
import { EngineeringWorkflowCoordinator } from "../src/orchestration/engineering-coordinator";
import { ArchitectureAnalystBackend } from "../src/orchestration/execution/architecture-analyst-backend";
import type { AgentExecutionBackend } from "../src/orchestration/execution/agent-execution-backend";
import { WorkflowExecutionOrchestrator } from "../src/orchestration/workflow-execution-orchestrator";
import { OrchestrationTransactionCoordinator } from "../src/orchestration/persistence/orchestration-transaction-coordinator";
import {
  SqliteApprovalStore,
  formatRetryOverrideApprovalPrompt,
  type StoredRetryOverride,
} from "../src/orchestration/persistence/sqlite-approval-store";
import { parseStage41142Arguments } from "./stage-4-11-4-2-arguments";
import type { StoredExecution } from "../src/orchestration/persistence/execution-store";
import {
  computeImpactedFiles,
  computeImpactedModules,
} from "../src/tools/repository-graph/impact-analysis";
import { buildRepositoryGraph } from "../src/tools/repository-graph/repository-graph";

const WORKFLOW_RUN_ID = "stage-4-11-4-pull-the-plug-20261222211312-5dbe7288";
const PRODUCT_EXECUTION_ID = "60ba25f7-395a-4fc8-8f6c-5b6b9cf59551";
const FAILED_ARCHITECTURE_EXECUTION_ID = "99eae1ef-8744-4063-b0fa-f0094097b20e";
const EXPECTED_FAILURE_CODE = "HALLUCINATED_MODULE_REFERENCE";
const REMEDIATION_REASON =
  "Architecture repository-grounding defect was corrected after the original failed attempt. Human authorization granted for one additional validation attempt.";
const LOCAL_OLLAMA_URL = "http://localhost:11434";
const LOCAL_OLLAMA_MODEL = "qwen2.5-coder:7b";

interface RetainedReport {
  readonly databasePath: string;
  readonly repositoryPath: string;
  readonly workflowRunId: string;
  readonly failureMessage: string;
}

interface Runtime {
  readonly coordinator: OrchestrationTransactionCoordinator;
  readonly registry: AgentRegistry;
  readonly adapter: AgentExecutionAdapter;
  readonly backend: ArchitectureAnalystBackend;
  readonly engineering: EngineeringWorkflowCoordinator;
  readonly approvalStore: SqliteApprovalStore;
}

const openedRuntimes: Runtime[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRetainedReport(projectRoot: string): RetainedReport {
  const reportPath = join(
    projectRoot,
    "artifacts",
    "stage-4.11.4",
    "pull-the-plug-failure-20261222211312-5dbe7288.json",
  );
  const parsed: unknown = JSON.parse(readFileSync(reportPath, "utf8"));
  if (!isRecord(parsed) ||
    parsed.stage !== "4.11.4" ||
    parsed.workflowRunId !== WORKFLOW_RUN_ID ||
    typeof parsed.databasePath !== "string" ||
    typeof parsed.repositoryPath !== "string" ||
    !isRecord(parsed.failure) ||
    parsed.failure.executionId !== FAILED_ARCHITECTURE_EXECUTION_ID ||
    parsed.failure.errorCode !== EXPECTED_FAILURE_CODE ||
    typeof parsed.failure.errorMessage !== "string" ||
    !Array.isArray(parsed.liveExecutions) ||
    !parsed.liveExecutions.some((execution) =>
      isRecord(execution) &&
      execution.executionId === PRODUCT_EXECUTION_ID &&
      execution.status === "succeeded")) {
    throw new Error("The retained Stage 4.11.4 recovery report does not match the approved execution scope");
  }
  return {
    databasePath: resolve(parsed.databasePath),
    repositoryPath: resolve(parsed.repositoryPath),
    workflowRunId: parsed.workflowRunId,
    failureMessage: parsed.failure.errorMessage,
  };
}

function verifyRetainedDatabaseReadOnly(
  databasePath: string,
  expectedFailureMessage: string,
): {
  readonly originalExecutionJson: string;
  readonly failureEvidenceSha256: string;
  readonly schemaVersion: number;
  readonly architectureAttemptCount: number;
  readonly retryOverrideApprovalCount: number;
  readonly retryOverrideDetailsCount: number;
} {
  if (!existsSync(databasePath)) throw new Error(`Retained SQLite database is missing: ${databasePath}`);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const schema = database.prepare(
      "SELECT schema_version FROM schema_metadata WHERE singleton_id = 1",
    ).get();
    if (!schema || (schema.schema_version !== 4 && schema.schema_version !== 5)) {
      throw new Error(`Expected retained schema v4/v5, found ${String(schema?.schema_version)}`);
    }
    if (ARCHITECTURE_ANALYST_DEFINITION.executionPolicy.maxAttempts !== 1) {
      throw new Error("Architecture Analyst maxAttempts must remain 1");
    }

    const workflowRow = database.prepare(`
      SELECT workflow_id, definition_json, state_json
      FROM workflow_runs WHERE workflow_run_id = ?
    `).get(WORKFLOW_RUN_ID);
    if (!workflowRow) throw new Error("The retained workflow run is missing");
    const definition = WorkflowDefinitionSchema.parse(
      JSON.parse(String(workflowRow.definition_json)) as unknown,
    );
    const state = WorkflowStateSchema.parse(
      JSON.parse(String(workflowRow.state_json)) as unknown,
    );
    const architectureStep = state.stepStates.find((step) =>
      step.stepId === "architecture-impact");
    if (String(workflowRow.workflow_id) !== "stage-4-11-4-pull-the-plug" ||
      definition.id !== "stage-4-11-4-pull-the-plug" ||
      state.workflowId !== definition.id ||
      state.workflowRunId !== WORKFLOW_RUN_ID ||
      state.status !== "running" ||
      !state.completedStepIds.includes("requirements") ||
      architectureStep?.status !== "failed" ||
      architectureStep.executionId !== FAILED_ARCHITECTURE_EXECUTION_ID ||
      architectureStep.attemptCount !== 1 ||
      definition.steps.find((step) => step.id === "architecture-impact")?.agentId !==
        ARCHITECTURE_ANALYST_AGENT_ID) {
      throw new Error("The retained workflow state or Architecture scope does not match the expected retry boundary");
    }

    const productRow = database.prepare(`
      SELECT execution_id, workflow_run_id, step_id, agent_id, attempt, status
      FROM agent_executions WHERE execution_id = ?
    `).get(PRODUCT_EXECUTION_ID);
    if (!productRow ||
      productRow.workflow_run_id !== WORKFLOW_RUN_ID ||
      productRow.step_id !== "requirements" ||
      productRow.agent_id !== "product-analyst" ||
      productRow.attempt !== 1 ||
      productRow.status !== "succeeded") {
      throw new Error("The retained Product Analyst execution does not match the Stage 4.11.4 evidence");
    }

    const architectureRow = database.prepare(`
      SELECT execution_id, workflow_run_id, step_id, agent_id, attempt, status,
             execution_json
      FROM agent_executions WHERE execution_id = ?
    `).get(FAILED_ARCHITECTURE_EXECUTION_ID);
    if (!architectureRow ||
      architectureRow.workflow_run_id !== WORKFLOW_RUN_ID ||
      architectureRow.step_id !== "architecture-impact" ||
      architectureRow.agent_id !== ARCHITECTURE_ANALYST_AGENT_ID ||
      architectureRow.attempt !== 1 ||
      architectureRow.status !== "failed" ||
      typeof architectureRow.execution_json !== "string") {
      throw new Error("The retained Architecture failure does not match the expected original execution");
    }
    const architectureExecution: unknown = JSON.parse(architectureRow.execution_json);
    if (!isRecord(architectureExecution) ||
      !isRecord(architectureExecution.error) ||
      architectureExecution.error.code !== EXPECTED_FAILURE_CODE ||
      architectureExecution.error.message !== expectedFailureMessage) {
      throw new Error("The original Architecture failure evidence has changed or is invalid");
    }

    const architectureAttempts = database.prepare(`
      SELECT COUNT(*) AS count FROM agent_executions
      WHERE workflow_run_id = ? AND step_id = 'architecture-impact'
    `).get(WORKFLOW_RUN_ID);
    if (!architectureAttempts || architectureAttempts.count !== 1) {
      throw new Error("A prior Architecture retry already exists; refusing to create another override");
    }
    let retryOverrideDetailsCount = 0;
    if (schema.schema_version >= 5) {
      const existingOverride = database.prepare(`
        SELECT COUNT(*) AS count FROM retry_override_details
        WHERE workflow_run_id = ? AND failed_execution_id = ?
      `).get(WORKFLOW_RUN_ID, FAILED_ARCHITECTURE_EXECUTION_ID);
      if (!existingOverride || existingOverride.count !== 0) {
        throw new Error("A retry override already exists for the retained Architecture failure");
      }
      retryOverrideDetailsCount = Number(existingOverride.count);
    }
    const retryApprovalRows = database.prepare(`
      SELECT COUNT(*) AS count FROM workflow_approvals
      WHERE workflow_run_id = ? AND step_id = ?
    `).get(WORKFLOW_RUN_ID, "architecture-impact");
    if (!retryApprovalRows || retryApprovalRows.count !== 0) {
      throw new Error("A retry override approval already exists for the retained Architecture failure");
    }

    const evidenceFile = join(
      dirname(databasePath),
      "pull-the-plug-failure-20261222211312-5dbe7288.json",
    );
    const evidenceSha256 = createHash("sha256")
      .update(readFileSync(evidenceFile))
      .digest("hex");
    return {
      originalExecutionJson: architectureRow.execution_json,
      failureEvidenceSha256: evidenceSha256,
      schemaVersion: Number(schema.schema_version),
      architectureAttemptCount: Number(architectureAttempts.count),
      retryOverrideApprovalCount: Number(retryApprovalRows.count),
      retryOverrideDetailsCount,
    };
  } finally {
    database.close();
  }
}

async function verifyLocalOllama(): Promise<void> {
  const response = await fetch(`${LOCAL_OLLAMA_URL}/api/tags`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`Local Ollama returned HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!isRecord(value) || !Array.isArray(value.models) ||
    !value.models.some((model) =>
      isRecord(model) && model.name === LOCAL_OLLAMA_MODEL)) {
    throw new Error(`Local Ollama does not have the required ${LOCAL_OLLAMA_MODEL} model`);
  }
}

function createRuntime(databasePath: string, repositoryRoot: string): Runtime {
  const coordinator = new OrchestrationTransactionCoordinator(databasePath);
  const registry = new AgentRegistry();
  registry.register(ARCHITECTURE_ANALYST_DEFINITION);
  const orchestrator = new WorkflowExecutionOrchestrator(registry, coordinator);
  const backend = new ArchitectureAnalystBackend({
    repositoryRoot,
    model: LOCAL_OLLAMA_MODEL,
    baseUrl: LOCAL_OLLAMA_URL,
  });
  const adapter = new AgentExecutionAdapter(orchestrator, backend);
  const engineering = new EngineeringWorkflowCoordinator({
    orchestrator,
    adapter,
    coordinator,
    backends: new Map<string, AgentExecutionBackend>([[ARCHITECTURE_ANALYST_AGENT_ID, backend]]),
    outputSchemas: new Map<string, ZodType>([
      [ARCHITECTURE_ANALYST_AGENT_ID, ArchitectureImpactAnalysisSchema],
    ]),
  });
  const runtime = {
    coordinator,
    registry,
    adapter,
    backend,
    engineering,
    approvalStore: new SqliteApprovalStore(coordinator.rawDatabase()),
  };
  openedRuntimes.push(runtime);
  return runtime;
}

function closeRuntime(runtime: Runtime): void {
  runtime.coordinator.close();
}

function requireExecution(
  runtime: Runtime,
  executionId: string,
): StoredExecution {
  return runtime.coordinator.runInTransaction((context) =>
    context.execution.getExecution(executionId));
}

function readExecutionJson(databasePath: string, executionId: string): string {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare(
      "SELECT execution_json FROM agent_executions WHERE execution_id = ?",
    ).get(executionId);
    if (!row || typeof row.execution_json !== "string") {
      throw new Error(`Persisted execution JSON is missing for "${executionId}"`);
    }
    return row.execution_json;
  } finally {
    database.close();
  }
}

function assertExactGrounding(
  repositoryRoot: string,
  requirementText: string,
  output: unknown,
): void {
  if (!isRecord(output) || !Array.isArray(output.discoveredModules) ||
    !Array.isArray(output.impactedFiles) || !Array.isArray(output.impactedModules) ||
    !Array.isArray(output.regressionRisks)) {
    throw new Error("Architecture output is missing deterministic repository evidence");
  }
  const graph = buildRepositoryGraph(repositoryRoot);
  const discoveredIds = output.discoveredModules
    .filter(isRecord)
    .map((module) => module.id)
    .filter((id): id is string => typeof id === "string")
    .sort();
  const expectedIds = graph.files.map((file) => file.id).sort();
  const expectedImpactedFiles = computeImpactedFiles(graph, requirementText);
  const expectedImpactedModules = computeImpactedModules(graph, expectedImpactedFiles);
  const actualImpactedFiles = output.impactedFiles
    .filter((id): id is string => typeof id === "string")
    .sort();
  const actualImpactedModules = output.impactedModules
    .filter((id): id is string => typeof id === "string")
    .sort();
  if (JSON.stringify(discoveredIds) !== JSON.stringify(expectedIds) ||
    JSON.stringify(actualImpactedFiles) !== JSON.stringify(expectedImpactedFiles) ||
    JSON.stringify(actualImpactedModules) !== JSON.stringify(expectedImpactedModules) ||
    !graph.files.some((file) => file.id === "src/password-reset.js")) {
    throw new Error("Persisted Architecture output does not match the deterministic retained-repository graph");
  }
  const knownImpactedIds = new Set(expectedImpactedModules);
  if (output.regressionRisks.some((risk) =>
    !isRecord(risk) || typeof risk.moduleId !== "string" || !knownImpactedIds.has(risk.moduleId))) {
    throw new Error("Architecture output contains a regression risk outside the exact impacted repository IDs");
  }
}

function writeStageReport(projectRoot: string, report: Record<string, unknown>): string {
  const directory = join(projectRoot, "artifacts", "stage-4.11.4.2");
  mkdirSync(directory, { recursive: true });
  const filename = `architecture-retry-${String(report.overrideId)}.json`;
  const path = join(directory, filename);
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return path;
}

async function main(): Promise<void> {
  const args = parseStage41142Arguments(process.argv.slice(2));

  const projectRoot = resolve(__dirname, "..");
  const retained = readRetainedReport(projectRoot);
  if (retained.workflowRunId !== WORKFLOW_RUN_ID) {
    throw new Error("Refusing to continue a workflow other than the retained Stage 4.11.4 run");
  }
  const originalEvidence = verifyRetainedDatabaseReadOnly(
    retained.databasePath,
    retained.failureMessage,
  );
  if (args.mode === "preflight-only") {
    console.log(JSON.stringify({
      mode: args.mode,
      databasePath: retained.databasePath,
      workflowRunId: retained.workflowRunId,
      schemaVersion: originalEvidence.schemaVersion,
      productExecution: {
        executionId: PRODUCT_EXECUTION_ID,
        status: "succeeded",
      },
      architectureExecution: {
        executionId: FAILED_ARCHITECTURE_EXECUTION_ID,
        status: "failed",
        errorCode: EXPECTED_FAILURE_CODE,
        attempt: originalEvidence.architectureAttemptCount,
        maxAttempts: ARCHITECTURE_ANALYST_DEFINITION.executionPolicy.maxAttempts,
      },
      retryOverrideApprovalCount: originalEvidence.retryOverrideApprovalCount,
      retryOverrideDetailsCount: originalEvidence.retryOverrideDetailsCount,
      failureEvidenceSha256: originalEvidence.failureEvidenceSha256,
    }, null, 2));
    return;
  }

  const { approverActorReference } = args;
  await verifyLocalOllama();

  const initialRuntime = createRuntime(retained.databasePath, retained.repositoryPath);
  const current = initialRuntime.coordinator.runInTransaction((context) =>
    context.workflow.getWorkflowState(retained.workflowRunId));
  const original = requireExecution(initialRuntime, FAILED_ARCHITECTURE_EXECUTION_ID).execution;
  const product = requireExecution(initialRuntime, PRODUCT_EXECUTION_ID).execution;
  const maxAttempts = initialRuntime.registry.get(ARCHITECTURE_ANALYST_AGENT_ID)
    .executionPolicy.maxAttempts;
  const architectureStep = current.state.stepStates.find((step) =>
    step.stepId === "architecture-impact");
  if (maxAttempts !== 1 ||
    current.definition.id !== "stage-4-11-4-pull-the-plug" ||
    current.state.status !== "running" ||
    !current.state.completedStepIds.includes("requirements") ||
    architectureStep?.status !== "failed" ||
    architectureStep.executionId !== FAILED_ARCHITECTURE_EXECUTION_ID ||
    original.status !== "failed" ||
    original.attempt !== 1 ||
    original.agentId !== ARCHITECTURE_ANALYST_AGENT_ID ||
    original.error?.code !== EXPECTED_FAILURE_CODE ||
    product.status !== "succeeded" ||
    product.executionId !== PRODUCT_EXECUTION_ID ||
    typeof original.input !== "string") {
    closeRuntime(initialRuntime);
    throw new Error("Persisted workflow state no longer matches the expected one-retry authorization boundary");
  }

  const now = new Date();
  const approvalRequest = initialRuntime.approvalStore.requestRetryOverride({
    overrideId: `stage-4.11.4.2-${randomUUID()}`,
    workflowRunId: WORKFLOW_RUN_ID,
    failedExecutionId: FAILED_ARCHITECTURE_EXECUTION_ID,
    agentId: ARCHITECTURE_ANALYST_AGENT_ID,
    agentName: "Architecture & Impact Analyst",
    originalConfiguredMaximumAttempts: 1,
    authorizedAdditionalAttempts: 1,
    requestedBy: approverActorReference,
    requestedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    remediationReason: REMEDIATION_REASON,
  });
  console.log(formatRetryOverrideApprovalPrompt(approvalRequest));
  closeRuntime(initialRuntime);

  const approvalRuntime = createRuntime(retained.databasePath, retained.repositoryPath);
  const pending = approvalRuntime.approvalStore.getRetryOverride(approvalRequest.overrideId);
  if (pending.approvalStatus !== "pending" || pending.consumptionStatus !== "unused") {
    closeRuntime(approvalRuntime);
    throw new Error("The persisted approval request could not be verified after reopening SQLite");
  }
  approvalRuntime.approvalStore.decide({
    approvalId: approvalRequest.overrideId,
    outcome: "approved",
    decidedBy: approverActorReference,
    decidedAt: new Date().toISOString(),
  });
  closeRuntime(approvalRuntime);

  const executionRuntime = createRuntime(retained.databasePath, retained.repositoryPath);
  const approvalCheckAt = new Date().toISOString();
  const approved = executionRuntime.approvalStore.getRetryOverride(
    approvalRequest.overrideId,
    approvalCheckAt,
  );
  const originalBeforeRetry = requireExecution(
    executionRuntime,
    FAILED_ARCHITECTURE_EXECUTION_ID,
  ).execution;
  const originalUnchangedBeforeRetry = isDeepStrictEqual(
    originalBeforeRetry,
    JSON.parse(originalEvidence.originalExecutionJson) as unknown,
  ) && readExecutionJson(retained.databasePath, FAILED_ARCHITECTURE_EXECUTION_ID) ===
    originalEvidence.originalExecutionJson;
  const failureEvidenceUnchangedBeforeRetry = createHash("sha256")
    .update(readFileSync(join(
      projectRoot,
      "artifacts",
      "stage-4.11.4",
      "pull-the-plug-failure-20261222211312-5dbe7288.json",
    )))
    .digest("hex") === originalEvidence.failureEvidenceSha256;
  if (approved.approvalStatus !== "approved" ||
    approved.approvedBy !== approverActorReference ||
    approved.consumptionStatus !== "unused" ||
    approved.workflowRunId !== WORKFLOW_RUN_ID ||
    approved.failedExecutionId !== FAILED_ARCHITECTURE_EXECUTION_ID ||
    approved.agentId !== ARCHITECTURE_ANALYST_AGENT_ID ||
    approved.originalConfiguredMaximumAttempts !== 1 ||
    approved.authorizedAdditionalAttempts !== 1 ||
    new Date(approved.expiresAt).getTime() <= new Date(approvalCheckAt).getTime() ||
    !originalUnchangedBeforeRetry ||
    !failureEvidenceUnchangedBeforeRetry) {
    closeRuntime(executionRuntime);
    throw new Error(
      "The persisted approval or retained failure evidence failed pre-retry verification",
    );
  }

  const retryResult = await executionRuntime.engineering.retryStep({
    workflowRunId: WORKFLOW_RUN_ID,
    stepId: "architecture-impact",
    correlationId: original.correlationId,
    remediationReason: REMEDIATION_REASON,
    retryOverrideId: approvalRequest.overrideId,
    input: original.input,
    timeoutMs: ARCHITECTURE_ANALYST_DEFINITION.executionPolicy.timeoutMs,
  });
  const retryExecution = requireExecution(executionRuntime, retryResult.executionId).execution;
  closeRuntime(executionRuntime);

  const verificationRuntime = createRuntime(retained.databasePath, retained.repositoryPath);
  const reconstruction = verificationRuntime.engineering.reconstruct(WORKFLOW_RUN_ID);
  const executions = verificationRuntime.coordinator.runInTransaction((context) =>
    context.execution.listExecutionsByWorkflow(WORKFLOW_RUN_ID).map(({ execution }) => execution));
  const persistedRetry = requireExecution(verificationRuntime, retryResult.executionId).execution;
  const persistedOriginal = requireExecution(
    verificationRuntime,
    FAILED_ARCHITECTURE_EXECUTION_ID,
  ).execution;
  const persistedProduct = requireExecution(verificationRuntime, PRODUCT_EXECUTION_ID).execution;
  const persistedOverride = verificationRuntime.approvalStore.getRetryOverride(
    approvalRequest.overrideId,
  );
  const architectureExecutions = executions.filter((execution) =>
    execution.stepId === "architecture-impact");
  const productExecutions = executions.filter((execution) =>
    execution.agentId === "product-analyst");
  const originalUnchanged = isDeepStrictEqual(
    persistedOriginal,
    JSON.parse(originalEvidence.originalExecutionJson) as unknown,
  ) && readExecutionJson(retained.databasePath, FAILED_ARCHITECTURE_EXECUTION_ID) ===
    originalEvidence.originalExecutionJson;
  const failureEvidenceUnchanged = createHash("sha256")
    .update(readFileSync(join(
      projectRoot,
      "artifacts",
      "stage-4.11.4",
      "pull-the-plug-failure-20261222211312-5dbe7288.json",
    )))
    .digest("hex") === originalEvidence.failureEvidenceSha256;

  let exactGroundingVerified = false;
  let exactGroundingError: string | null = null;
  if (retryResult.status === "succeeded") {
    try {
      assertExactGrounding(retained.repositoryPath, original.input, retryExecution.output);
      exactGroundingVerified = true;
    } catch (error) {
      exactGroundingError = error instanceof Error ? error.message : String(error);
    }
  }

  const report: Record<string, unknown> = {
    stage: "4.11.4.2",
    workflowRunId: WORKFLOW_RUN_ID,
    databasePath: retained.databasePath,
    repositoryPath: retained.repositoryPath,
    overrideId: approvalRequest.overrideId,
    approval: {
      status: persistedOverride.approvalStatus,
      approvedBy: persistedOverride.approvedBy,
      approvedAt: persistedOverride.approvedAt,
      expiresAt: persistedOverride.expiresAt,
      consumptionStatus: persistedOverride.consumptionStatus,
      consumedAt: persistedOverride.consumedAt,
    },
    originalExecutions: {
      product: { executionId: persistedProduct.executionId, status: persistedProduct.status },
      architecture: {
        executionId: persistedOriginal.executionId,
        status: persistedOriginal.status,
        errorCode: persistedOriginal.error?.code,
        attempt: persistedOriginal.attempt,
        unchanged: originalUnchanged,
      },
    },
    retryExecution: {
      executionId: persistedRetry.executionId,
      parentExecutionId: persistedRetry.parentExecutionId,
      attempt: persistedRetry.attempt,
      retryOverrideId: persistedRetry.retryOverrideId,
      remediationReason: persistedRetry.remediationReason,
      status: persistedRetry.status,
    },
    architectureResult: retryResult.status,
    exactGroundingVerified,
    exactGroundingError,
    reconstruction,
    productAnalystExecutionCount: productExecutions.length,
    productAnalystNotReexecuted: productExecutions.length === 1 &&
      productExecutions[0].executionId === PRODUCT_EXECUTION_ID,
    architectureExecutionCount: architectureExecutions.length,
    failureEvidenceUnchanged,
  };
  closeRuntime(verificationRuntime);
  const reportPath = writeStageReport(projectRoot, report);
  if (retryResult.status !== "succeeded" ||
    retryExecution.status !== "succeeded" ||
    retryExecution.attempt !== 2 ||
    retryExecution.parentExecutionId !== FAILED_ARCHITECTURE_EXECUTION_ID ||
    retryExecution.retryOverrideId !== approvalRequest.overrideId ||
    retryExecution.remediationReason !== REMEDIATION_REASON ||
    !originalUnchanged ||
    !failureEvidenceUnchanged ||
    persistedOverride.consumptionStatus !== "consumed" ||
    !exactGroundingVerified ||
    productExecutions.length !== 1 ||
    productExecutions[0].executionId !== PRODUCT_EXECUTION_ID ||
    architectureExecutions.length !== 2 ||
    !reconstruction.completedStepIds.includes("requirements") ||
    !reconstruction.completedStepIds.includes("architecture-impact")) {
    console.error(JSON.stringify(report, null, 2));
    throw new Error(`Stage 4.11.4.2 did not verify as successful; evidence written to ${reportPath}`);
  }

  console.log(JSON.stringify({ ...report, reportPath }, null, 2));
}

main().catch((error: unknown) => {
  console.error("Stage 4.11.4.2 stopped:", error instanceof Error ? error.message : String(error));
  for (const runtime of openedRuntimes) closeRuntime(runtime);
  process.exitCode = 1;
});

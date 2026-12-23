import { createOllamaChatProvider, OLLAMA_DEFAULT_BASE_URL } from "@future-agi/omega-core";
import { ExecutionJsonValueSchema } from "./execution-contracts";
import type { AgentExecutionBackend, AgentExecutionBackendRequest, AgentExecutionBackendResult } from "./agent-execution-backend";
import { EngineeringManagerInputSchema, EngineeringManagerOutputSchema } from "../contracts/stage-4-10";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
import { runStage410Structured } from "./stage-4-10-omega";
import type { ExecutionStore, StoredExecution } from "../persistence/execution-store";
import { ENGINEERING_WORKFLOW_DEFINITION } from "../engineering-workflow";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stageEvidence(stepId: string, output: unknown): Record<string, unknown> {
  if (!isRecord(output)) return { stepId, evidenceAvailable: false };
  const keysByStep: Record<string, readonly string[]> = {
    requirements: ["summary", "acceptanceCriteria", "priority", "severity", "risks"],
    "architecture-impact": ["impactedFiles", "impactedModules", "regressionRisks", "recommendedValidationSteps"],
    development: ["actualChangedFiles", "patchApplied"],
    "qa-validation": ["executionResults", "regressionRisk", "uncoveredRisks"],
    "security-validation": ["findings", "dependencyEvidenceAvailable", "dependencyEvidenceDetail"],
    "performance-validation": ["benchmarkEvidence", "performanceFindings", "resilienceFindings"],
    "code-review": ["verdict", "findings", "unresolvedDisagreements"],
    "release-validation": ["buildResult", "testResult", "qualityGateStatus", "releaseBlockers", "readinessVerdict"],
    "recovery-documentation": ["completedSteps", "failedSteps", "interruptedSteps", "reconciliationResults"],
  };
  return {
    stepId,
    ...Object.fromEntries((keysByStep[stepId] ?? []).flatMap((key) =>
      key in output ? [[key, output[key]]] : [])),
  };
}

function latestExecutionByStep(executions: readonly StoredExecution[]): Map<string, StoredExecution> {
  const latest = new Map<string, StoredExecution>();
  for (const stored of executions) {
    const stepId = stored.execution.stepId;
    if (stepId === "manager-final") continue;
    const current = latest.get(stepId);
    if (!current ||
      stored.execution.attempt > current.execution.attempt ||
      (stored.execution.attempt === current.execution.attempt &&
        (stored.execution.startedAt ?? "") > (current.execution.startedAt ?? ""))) {
      latest.set(stepId, stored);
    }
  }
  return latest;
}

export class EngineeringManagerBackend implements AgentExecutionBackend {
  private readonly provider;
  private readonly executionStore?: ExecutionStore;
  constructor(options: { model?: string; baseUrl?: string; executionStore?: ExecutionStore }) {
    this.executionStore = options.executionStore;
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    const model = options.model ?? "qwen2.5-coder:7b";
    this.provider = createOllamaChatProvider({ model, baseUrl, id: `ollama:${model}` });
  }
  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const input = EngineeringManagerInputSchema.safeParse(request.input);
    if (!input.success) return { outcome: "failed", error: { code: "INVALID_INPUT", message: "Invalid engineering manager input" } };
    if (!this.executionStore) {
      return { outcome: "failed", error: { code: "PERSISTENCE_NOT_CONFIGURED", message: "Engineering Manager requires ExecutionStore" } };
    }
    let persisted;
    try {
      persisted = this.executionStore.listExecutionsByWorkflow(input.data.workflowRunId);
    } catch (error) {
      return { outcome: "failed", error: { code: "PERSISTENCE_READ_FAILED", message: error instanceof Error ? error.message : "Could not read executions" } };
    }
    const latestByStep = latestExecutionByStep(persisted);
    const stages = ENGINEERING_WORKFLOW_DEFINITION.steps
      .filter((step) => step.id !== "manager-final")
      .map((step) => ({ step, stored: latestByStep.get(step.id) }));
    const completedAgents = stages
      .filter(({ stored }) => stored?.execution.status === "succeeded")
      .map(({ step }) => `${step.id} (${step.agentId})`);
    const failedAgents = stages
      .filter(({ stored }) => stored?.execution.status === "failed" || stored?.execution.status === "cancelled")
      .map(({ step }) => `FAILED: ${step.id} (${step.agentId})`);
    const pendingAgents = stages.flatMap(({ step, stored }) => {
      if (!stored) return [`UNEXECUTED: ${step.id} (${step.agentId})`];
      if (stored.execution.status === "running" || stored.execution.status === "pending") {
        return [`${stored.execution.status.toUpperCase()}: ${step.id} (${step.agentId})`];
      }
      return [];
    });
    const evidence = stages.map(({ step, stored }) => ({
      stepId: step.id,
      agentId: step.agentId,
      executionId: stored?.execution.executionId ?? null,
      status: stored?.execution.status ?? "not_attempted",
      attempt: stored?.execution.attempt ?? null,
      evidence: stageEvidence(step.id, stored?.execution.output),
    }));

    const securityOutput = latestByStep.get("security-validation")?.execution.output;
    const securityFindings = isRecord(securityOutput) ? records(securityOutput.findings) : [];
    const confirmedCriticalFindings = securityFindings.filter((finding) =>
      finding.severity === "Critical" && finding.confirmationStatus === "confirmed");
    const releaseOutput = latestByStep.get("release-validation")?.execution.output;
    const releaseRecord = isRecord(releaseOutput) ? releaseOutput : undefined;
    const qualityGateStatus = releaseRecord &&
      ["OK", "ERROR", "NONE"].includes(String(releaseRecord.qualityGateStatus))
      ? releaseRecord.qualityGateStatus as "OK" | "ERROR" | "NONE"
      : "UNKNOWN";
    const releaseEvidenceFailed = releaseRecord?.buildResult === "failed" ||
      releaseRecord?.testResult === "failed" ||
      qualityGateStatus === "ERROR" ||
      confirmedCriticalFindings.length > 0;
    const releaseReadiness = releaseEvidenceFailed || releaseRecord?.readinessVerdict === "BLOCKED"
      ? "BLOCKED" as const
      : !releaseRecord
        ? "UNKNOWN" as const
        : releaseRecord.readinessVerdict === "NEEDS_HUMAN_APPROVAL"
          ? "NEEDS_HUMAN_APPROVAL" as const
          : releaseRecord.readinessVerdict === "READY" &&
              releaseRecord.buildResult === "passed" &&
              releaseRecord.testResult === "passed" &&
              qualityGateStatus === "OK"
            ? "READY" as const
            : "BLOCKED" as const;
    const allPriorStagesCompleted = stages.every(({ stored }) => stored?.execution.status === "succeeded");
    const overallStatus = failedAgents.length > 0 || releaseReadiness === "BLOCKED"
      ? "blocked" as const
      : releaseReadiness === "NEEDS_HUMAN_APPROVAL"
        ? "needs_human_approval" as const
        : allPriorStagesCompleted
          ? "completed" as const
          : "in_progress" as const;

    const qaOutput = latestByStep.get("qa-validation")?.execution.output;
    const qaResults = isRecord(qaOutput) ? records(qaOutput.executionResults) : [];
    const testEvidence = [
      ...qaResults.map((result) =>
        `${stringValue(result.testId) ?? "unknown test"}: ${stringValue(result.status) ?? "unknown status"}`),
      ...(releaseRecord?.testResult
        ? [`CI/CD test command: ${String(releaseRecord.testResult)}`]
        : []),
    ];
    const performanceOutput = latestByStep.get("performance-validation")?.execution.output;
    const performanceRecord = isRecord(performanceOutput) ? performanceOutput : undefined;
    const measuredFindings = [
      ...records(performanceRecord?.performanceFindings),
      ...records(performanceRecord?.resilienceFindings),
    ].filter((finding) => finding.measured === true);
    const performanceSummary = measuredFindings.length > 0
      ? `${measuredFindings.length} performance/resilience finding(s) are marked measured; benchmark evidence is persisted separately.`
      : "No measured performance/resilience findings are persisted; do not infer benchmark results. An empty result or a confidence of 0 is not a positive performance conclusion.";
    const securitySummary = securityOutput
      ? `${securityFindings.filter((finding) => finding.confirmationStatus === "confirmed").length} confirmed and ` +
        `${securityFindings.filter((finding) => finding.confirmationStatus === "suspected").length} suspected security finding(s); ` +
        `${confirmedCriticalFindings.length} confirmed Critical finding(s). ` +
        "Absence of findings is not proof of safety, and a grounded quotation is not a semantically verified claim."
      : "Security execution evidence is unavailable.";
    const criticalRisks = confirmedCriticalFindings.slice(0, 200).map((finding) =>
      `${String(finding.affectedFile ?? "unknown file")}: confirmed Critical security finding ${String(finding.findingId ?? "")}`);
    const codeReviewOutput = latestByStep.get("code-review")?.execution.output;
    const codeReviewVerdict = isRecord(codeReviewOutput) ? codeReviewOutput.verdict : undefined;
    const humanDecisionsRequired = [
      ...(codeReviewVerdict === "NEEDS_HUMAN_REVIEW" ? ["Code Review requires human review."] : []),
      ...(releaseReadiness === "NEEDS_HUMAN_APPROVAL" ? ["CI/CD reports that human release approval is required."] : []),
    ];
    const timeline = stages.flatMap(({ step, stored }) => stored?.execution.startedAt
      ? [{
        timestamp: stored.execution.startedAt,
        event: `${step.id}: ${stored.execution.status} (execution ${stored.execution.executionId}, attempt ${stored.execution.attempt})`,
      }]
      : []);
    const evidenceReferences = persisted.slice(-500).map((stored) =>
      `execution:${stored.execution.executionId}:revision:${stored.revision}`);
    const persistedContext = JSON.stringify(evidence);
    const prompt = `Final engineering report: ${request.executionId}\nWorkflow run: ${input.data.workflowRunId}\n` +
      `Persisted stage evidence (authoritative; not all stages may have executed): ${persistedContext}\n` +
      `Caller-supplied status summary is non-authoritative and must not override persisted execution records.\n` +
      `${input.data.context ?? ""}\nNever invent completion evidence, test results, security findings, benchmark measurements, or release results. ` +
      "Distinguish successful, failed, blocked, and unexecuted stages.";
    try {
      const result = await runStage410Structured(this.provider, request,
        "You are the Engineering Manager. Aggregate only supplied persisted agent evidence; never trust narrative success without evidence.",
        prompt, EngineeringManagerOutputSchema);
      if (!isRecord(result.json)) throw new Error("Invalid model output");
      const parsed = EngineeringManagerOutputSchema.safeParse({
        ...result.json,
        reportId: request.executionId,
        workflowRunId: input.data.workflowRunId,
        completedAgents,
        failedAgents,
        pendingAgents,
        overallStatus,
        qualityGateStatus,
        testEvidence,
        securitySummary,
        performanceSummary,
        releaseReadiness,
        criticalRisks,
        humanDecisionsRequired,
        timeline,
        evidenceReferences,
      });
      if (!parsed.success) throw new Error("Invalid model output");
      const output = parsed.data;
      return { outcome: "succeeded", output: ExecutionJsonValueSchema.parse(output) };
    } catch (error) {
      if (request.signal.aborted) return { outcome: "aborted", confirmed: false, reason: error instanceof Error ? error.message : "Aborted" };
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: error instanceof Error ? error.message : "Model execution failed" } };
    }
  }
}

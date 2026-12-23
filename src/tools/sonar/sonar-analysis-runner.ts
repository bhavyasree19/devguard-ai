import type { SonarConfig } from "../../config/sonar-config";
import { SonarScannerService, type SonarScannerRunOptions } from "./sonar-scanner-service";
import { SonarQualityGateClient, type SonarQualityGateClientOptions } from "./sonar-quality-gate-client";
import {
  SonarAnalysisEvidenceSchema,
  type SonarAnalysisEvidence,
  type ScannerEvidenceStatus,
  type QualityGateEvidenceStatus,
  type QualityGateCondition,
  type SonarEvidenceError,
} from "./sonar-evidence";

/**
 * Ties SonarScannerService, SonarQualityGateClient and the evidence
 * contract together into one real, end-to-end analysis attempt: run the
 * scanner, wait for SonarQube Cloud to finish processing the submitted
 * report, then fetch the actual quality-gate result for that exact
 * analysis. Every stage that doesn't produce a real answer degrades the
 * evidence honestly (NOT_RUN/FAILED/UNKNOWN) rather than guessing.
 */

const DEFAULT_CE_POLL_INTERVAL_MS = 2_000;
const DEFAULT_CE_POLL_TIMEOUT_MS = 2 * 60 * 1000;

export interface RunSonarAnalysisOptions {
  readonly workingDirectory: string;
  readonly config: SonarConfig;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly scanner?: Omit<SonarScannerRunOptions, "workingDirectory" | "config">;
  readonly qualityGateClientOptions?: Omit<SonarQualityGateClientOptions, "config">;
  readonly cePollIntervalMs?: number;
  readonly cePollTimeoutMs?: number;
  readonly scannerService?: SonarScannerService;
  readonly qualityGateClient?: SonarQualityGateClient;
  readonly signal?: AbortSignal;
}

function toErrorDetail(stage: SonarEvidenceError["stage"], code: string, message: string): SonarEvidenceError {
  return { stage, code, message };
}

export async function runSonarAnalysis(options: RunSonarAnalysisOptions): Promise<SonarAnalysisEvidence> {
  const scannerService = options.scannerService ?? new SonarScannerService();
  const qualityGateClient = options.qualityGateClient ??
    new SonarQualityGateClient({ config: options.config, ...options.qualityGateClientOptions });

  const scanResult = await scannerService.runScan({
    workingDirectory: options.workingDirectory,
    config: options.config,
    ...options.scanner,
  });

  const base = {
    projectKey: options.config.projectKey,
    organization: options.config.organization,
    startedAt: scanResult.startedAt,
    branch: options.branch ?? null,
    commitSha: options.commitSha ?? null,
  };

  if (scanResult.outcome !== "succeeded") {
    const scannerStatus: ScannerEvidenceStatus = scanResult.outcome === "timeout"
      ? "TIMEOUT"
      : scanResult.outcome === "network_failure"
        ? "NETWORK_FAILURE"
        : "FAILED";
    return SonarAnalysisEvidenceSchema.parse({
      ...base,
      analysisId: null,
      ceTaskId: scanResult.ceTaskId,
      scannerStatus,
      qualityGateStatus: "NOT_RUN",
      conditions: [],
      completedAt: scanResult.completedAt,
      durationMs: scanResult.durationMs,
      error: toErrorDetail("scanner", scanResult.outcome.toUpperCase(), scanResult.errorDetail ?? "Scanner did not succeed"),
    });
  }

  if (scanResult.ceTaskId === null) {
    return SonarAnalysisEvidenceSchema.parse({
      ...base,
      analysisId: null,
      ceTaskId: null,
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "UNKNOWN",
      conditions: [],
      completedAt: scanResult.completedAt,
      durationMs: scanResult.durationMs,
      error: toErrorDetail("quality_gate", "MISSING_CE_TASK_ID", "Scanner succeeded but no Compute Engine task id was found in its output"),
    });
  }

  const analysisOutcome = await waitForAnalysis(qualityGateClient, scanResult.ceTaskId, {
    pollIntervalMs: options.cePollIntervalMs ?? DEFAULT_CE_POLL_INTERVAL_MS,
    timeoutMs: options.cePollTimeoutMs ?? DEFAULT_CE_POLL_TIMEOUT_MS,
    signal: options.signal,
  });

  if (!analysisOutcome.ok) {
    const qualityGateStatus: QualityGateEvidenceStatus = analysisOutcome.reason === "timed_out" ? "UNKNOWN" : "FAILED";
    return SonarAnalysisEvidenceSchema.parse({
      ...base,
      analysisId: null,
      ceTaskId: scanResult.ceTaskId,
      scannerStatus: "SUCCEEDED",
      qualityGateStatus,
      conditions: [],
      completedAt: scanResult.completedAt,
      durationMs: scanResult.durationMs,
      error: toErrorDetail("quality_gate", analysisOutcome.code, analysisOutcome.detail),
    });
  }

  const gateResult = await qualityGateClient.getProjectStatus({ analysisId: analysisOutcome.analysisId });
  if (!gateResult.ok) {
    return SonarAnalysisEvidenceSchema.parse({
      ...base,
      analysisId: analysisOutcome.analysisId,
      ceTaskId: scanResult.ceTaskId,
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "FAILED",
      conditions: [],
      completedAt: scanResult.completedAt,
      durationMs: scanResult.durationMs,
      error: toErrorDetail("quality_gate", gateResult.reason.toUpperCase(), gateResult.detail),
    });
  }

  const conditions: QualityGateCondition[] = gateResult.conditions.map((condition) => ({ ...condition }));
  return SonarAnalysisEvidenceSchema.parse({
    ...base,
    analysisId: analysisOutcome.analysisId,
    ceTaskId: scanResult.ceTaskId,
    scannerStatus: "SUCCEEDED",
    qualityGateStatus: gateResult.status,
    conditions,
    completedAt: scanResult.completedAt,
    durationMs: scanResult.durationMs,
    error: null,
  });
}

type WaitForAnalysisResult =
  | { readonly ok: true; readonly analysisId: string }
  | { readonly ok: false; readonly reason: "timed_out" | "failed"; readonly code: string; readonly detail: string };

async function waitForAnalysis(
  client: SonarQualityGateClient,
  ceTaskId: string,
  options: { readonly pollIntervalMs: number; readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<WaitForAnalysisResult> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    if (options.signal?.aborted) {
      return { ok: false, reason: "failed", code: "ABORTED", detail: "Aborted while waiting for Compute Engine task completion" };
    }

    const task = await client.getCeTaskStatus(ceTaskId);
    if (!task.ok) {
      return { ok: false, reason: "failed", code: task.reason.toUpperCase(), detail: task.detail };
    }

    if (task.status === "SUCCESS") {
      if (task.analysisId === null) {
        return { ok: false, reason: "failed", code: "MISSING_ANALYSIS_ID", detail: "Compute Engine task succeeded but reported no analysisId" };
      }
      return { ok: true, analysisId: task.analysisId };
    }
    if (task.status === "FAILED" || task.status === "CANCELED") {
      return {
        ok: false,
        reason: "failed",
        code: `CE_TASK_${task.status}`,
        detail: task.errorMessage ?? `Compute Engine task ended with status ${task.status}`,
      };
    }

    if (Date.now() >= deadline) {
      return { ok: false, reason: "timed_out", code: "CE_TASK_POLL_TIMEOUT", detail: `Compute Engine task did not finish within ${options.timeoutMs}ms (last status: ${task.status})` };
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollIntervalMs));
  }
}

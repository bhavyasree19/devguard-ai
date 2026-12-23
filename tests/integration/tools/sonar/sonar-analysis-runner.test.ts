import { describe, expect, it, vi } from "vitest";
import { runSonarAnalysis } from "../../../../src/tools/sonar/sonar-analysis-runner";
import type { SonarScannerService, SonarScannerExecutionResult } from "../../../../src/tools/sonar/sonar-scanner-service";
import type { SonarQualityGateClient, CeTaskResult, QualityGateResult } from "../../../../src/tools/sonar/sonar-quality-gate-client";
import type { SonarConfig } from "../../../../src/config/sonar-config";

const CONFIG: SonarConfig = { token: "s3cr3t-token-value", projectKey: "my-project", organization: "my-org" };

function fakeScannerService(result: SonarScannerExecutionResult): SonarScannerService {
  return { runScan: vi.fn().mockResolvedValue(result) } as unknown as SonarScannerService;
}

function fakeQualityGateClient(options: {
  ceTaskResults: readonly CeTaskResult[];
  projectStatus?: QualityGateResult;
}): SonarQualityGateClient {
  let callIndex = 0;
  return {
    getCeTaskStatus: vi.fn().mockImplementation(async () => {
      const result = options.ceTaskResults[Math.min(callIndex, options.ceTaskResults.length - 1)];
      callIndex += 1;
      return result;
    }),
    getProjectStatus: vi.fn().mockResolvedValue(
      options.projectStatus ?? { ok: true, status: "OK", conditions: [] },
    ),
  } as unknown as SonarQualityGateClient;
}

function succeededScan(overrides: Partial<SonarScannerExecutionResult> = {}): SonarScannerExecutionResult {
  return {
    outcome: "succeeded",
    exitCode: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    durationMs: 60000,
    ceTaskId: "ce-1",
    sanitizedOutput: "ANALYSIS SUCCESSFUL",
    errorDetail: null,
    ...overrides,
  };
}

describe("runSonarAnalysis — end-to-end composition (mocked scanner + API)", () => {
  it("1. produces OK evidence end-to-end for a successful scan and passing gate", async () => {
    const scannerService = fakeScannerService(succeededScan());
    const qualityGateClient = fakeQualityGateClient({
      ceTaskResults: [{ ok: true, status: "SUCCESS", analysisId: "analysis-1", errorMessage: null }],
      projectStatus: { ok: true, status: "OK", conditions: [{ metricKey: "new_bugs", status: "OK" }] },
    });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.scannerStatus).toBe("SUCCEEDED");
    expect(evidence.qualityGateStatus).toBe("OK");
    expect(evidence.analysisId).toBe("analysis-1");
    expect(evidence.ceTaskId).toBe("ce-1");
    expect(evidence.conditions).toEqual([{ metricKey: "new_bugs", status: "OK" }]);
    expect(evidence.error).toBeNull();
  });

  it("2. produces ERROR evidence end-to-end for a successful scan and a real failing gate", async () => {
    const scannerService = fakeScannerService(succeededScan());
    const qualityGateClient = fakeQualityGateClient({
      ceTaskResults: [{ ok: true, status: "SUCCESS", analysisId: "analysis-1", errorMessage: null }],
      projectStatus: { ok: true, status: "ERROR", conditions: [{ metricKey: "new_bugs", status: "ERROR" }] },
    });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.scannerStatus).toBe("SUCCEEDED");
    expect(evidence.qualityGateStatus).toBe("ERROR");
    expect(evidence.error).toBeNull(); // ERROR is a real result, not a retrieval failure
  });

  it("3. never fabricates a gate result when the scanner itself failed", async () => {
    const scannerService = fakeScannerService({
      outcome: "scanner_failure",
      exitCode: 1,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:05.000Z",
      durationMs: 5000,
      ceTaskId: null,
      sanitizedOutput: "ERROR: bad config",
      errorDetail: "Scanner exited with code 1",
    });
    const qualityGateClient = fakeQualityGateClient({ ceTaskResults: [] });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.scannerStatus).toBe("FAILED");
    expect(evidence.qualityGateStatus).toBe("NOT_RUN");
    expect(evidence.analysisId).toBeNull();
    expect(evidence.error?.stage).toBe("scanner");
    expect(qualityGateClient.getCeTaskStatus).not.toHaveBeenCalled();
  });

  it("4. distinguishes TIMEOUT scanner outcome in evidence", async () => {
    const scannerService = fakeScannerService({
      outcome: "timeout",
      exitCode: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:10:00.000Z",
      durationMs: 600000,
      ceTaskId: null,
      sanitizedOutput: "",
      errorDetail: "Scanner did not complete within 600000ms and was terminated",
    });
    const qualityGateClient = fakeQualityGateClient({ ceTaskResults: [] });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.scannerStatus).toBe("TIMEOUT");
    expect(evidence.qualityGateStatus).toBe("NOT_RUN");
  });

  it("5. distinguishes NETWORK_FAILURE scanner outcome in evidence", async () => {
    const scannerService = fakeScannerService({
      outcome: "network_failure",
      exitCode: 1,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:05.000Z",
      durationMs: 5000,
      ceTaskId: null,
      sanitizedOutput: "getaddrinfo ENOTFOUND sonarcloud.io",
      errorDetail: "Scanner exited with code 1",
    });
    const qualityGateClient = fakeQualityGateClient({ ceTaskResults: [] });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.scannerStatus).toBe("NETWORK_FAILURE");
    expect(evidence.qualityGateStatus).toBe("NOT_RUN");
  });

  it("6. reports UNKNOWN quality gate when the CE task never reaches SUCCESS within the poll budget", async () => {
    const scannerService = fakeScannerService(succeededScan());
    const qualityGateClient = fakeQualityGateClient({
      ceTaskResults: [{ ok: true, status: "IN_PROGRESS", analysisId: null, errorMessage: null }],
    });

    const evidence = await runSonarAnalysis({
      workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient,
      cePollTimeoutMs: 10, cePollIntervalMs: 5,
    });

    expect(evidence.scannerStatus).toBe("SUCCEEDED");
    expect(evidence.qualityGateStatus).toBe("UNKNOWN");
    expect(evidence.error?.code).toBe("CE_TASK_POLL_TIMEOUT");
  });

  it("7. reports FAILED quality gate when the CE task itself failed", async () => {
    const scannerService = fakeScannerService(succeededScan());
    const qualityGateClient = fakeQualityGateClient({
      ceTaskResults: [{ ok: true, status: "FAILED", analysisId: null, errorMessage: "boom" }],
    });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.qualityGateStatus).toBe("FAILED");
    expect(evidence.error?.code).toBe("CE_TASK_FAILED");
  });

  it("8. reports FAILED quality gate on an authentication error from the Web API", async () => {
    const scannerService = fakeScannerService(succeededScan());
    const qualityGateClient = fakeQualityGateClient({
      ceTaskResults: [{ ok: true, status: "SUCCESS", analysisId: "analysis-1", errorMessage: null }],
      projectStatus: { ok: false, reason: "authentication_error", detail: "HTTP 401", httpStatus: 401 },
    });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.qualityGateStatus).toBe("FAILED");
    expect(evidence.analysisId).toBe("analysis-1");
    expect(evidence.error?.code).toBe("AUTHENTICATION_ERROR");
  });

  it("9. reports UNKNOWN quality gate when the scanner succeeded but no CE task id could be parsed", async () => {
    const scannerService = fakeScannerService(succeededScan({ ceTaskId: null }));
    const qualityGateClient = fakeQualityGateClient({ ceTaskResults: [] });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(evidence.scannerStatus).toBe("SUCCEEDED");
    expect(evidence.qualityGateStatus).toBe("UNKNOWN");
    expect(qualityGateClient.getCeTaskStatus).not.toHaveBeenCalled();
  });

  it("10. the resulting evidence always validates against SonarAnalysisEvidenceSchema", async () => {
    const { SonarAnalysisEvidenceSchema } = await import("../../../../src/tools/sonar/sonar-evidence");
    const scannerService = fakeScannerService(succeededScan());
    const qualityGateClient = fakeQualityGateClient({
      ceTaskResults: [{ ok: true, status: "SUCCESS", analysisId: "analysis-1", errorMessage: null }],
      projectStatus: { ok: true, status: "NONE", conditions: [] },
    });

    const evidence = await runSonarAnalysis({ workingDirectory: "/repo", config: CONFIG, scannerService, qualityGateClient });

    expect(SonarAnalysisEvidenceSchema.safeParse(evidence).success).toBe(true);
  });
});

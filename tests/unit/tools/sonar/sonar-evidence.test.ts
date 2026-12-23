import { describe, expect, it } from "vitest";
import { SonarAnalysisEvidenceSchema } from "../../../../src/tools/sonar/sonar-evidence";

function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectKey: "my-project",
    organization: "my-org",
    analysisId: null,
    ceTaskId: null,
    scannerStatus: "NOT_RUN",
    qualityGateStatus: "NOT_RUN",
    conditions: [],
    startedAt: null,
    completedAt: null,
    durationMs: null,
    branch: null,
    commitSha: null,
    error: null,
    ...overrides,
  };
}

describe("SonarAnalysisEvidenceSchema", () => {
  it("accepts a NOT_RUN/NOT_RUN evidence record", () => {
    expect(SonarAnalysisEvidenceSchema.safeParse(base()).success).toBe(true);
  });

  it("accepts a fully successful OK evidence record", () => {
    const record = base({
      analysisId: "analysis-1",
      ceTaskId: "ce-1",
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "OK",
      conditions: [{ metricKey: "new_bugs", status: "OK" }],
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:01:00Z",
      durationMs: 60000,
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(true);
  });

  it("accepts a real ERROR (failed) quality gate as legitimate evidence, not an error condition itself", () => {
    const record = base({
      analysisId: "analysis-1",
      ceTaskId: "ce-1",
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "ERROR",
      conditions: [{ metricKey: "new_bugs", status: "ERROR", actualValue: "3", errorThreshold: "0" }],
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:01:00Z",
      durationMs: 60000,
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(true);
  });

  it("accepts a real NONE quality gate as legitimate evidence", () => {
    const record = base({
      analysisId: "analysis-1",
      ceTaskId: "ce-1",
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "NONE",
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:01:00Z",
      durationMs: 60000,
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(true);
  });

  it("rejects a NOT_RUN scanner paired with a real quality gate status", () => {
    const record = base({ qualityGateStatus: "OK" });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(false);
  });

  it("rejects a NOT_RUN scanner that nonetheless carries an analysisId", () => {
    const record = base({ analysisId: "analysis-1" });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(false);
  });

  it("rejects a FAILED scanner run without error detail", () => {
    const record = base({ scannerStatus: "FAILED", completedAt: "2026-01-01T00:01:00Z" });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(false);
  });

  it("accepts a FAILED scanner run with error detail and NOT_RUN gate", () => {
    const record = base({
      scannerStatus: "FAILED",
      completedAt: "2026-01-01T00:01:00Z",
      error: { stage: "scanner", code: "SCANNER_FAILURE", message: "exit code 1" },
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(true);
  });

  it("rejects a FAILED scanner run paired with a real quality gate status", () => {
    const record = base({
      scannerStatus: "FAILED",
      qualityGateStatus: "OK",
      completedAt: "2026-01-01T00:01:00Z",
      error: { stage: "scanner", code: "SCANNER_FAILURE", message: "exit code 1" },
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(false);
  });

  it("accepts a SUCCEEDED scanner with an UNKNOWN quality gate (e.g. CE task poll timed out)", () => {
    const record = base({
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "UNKNOWN",
      ceTaskId: "ce-1",
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:01:00Z",
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(true);
  });

  it("rejects a FAILED quality gate retrieval without error detail", () => {
    const record = base({
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "FAILED",
      ceTaskId: "ce-1",
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: "2026-01-01T00:01:00Z",
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(false);
  });

  it("rejects completedAt preceding startedAt", () => {
    const record = base({
      scannerStatus: "SUCCEEDED",
      qualityGateStatus: "OK",
      ceTaskId: "ce-1",
      analysisId: "a-1",
      startedAt: "2026-01-01T00:01:00Z",
      completedAt: "2026-01-01T00:00:00Z",
    });
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(false);
  });

  it("rejects unknown fields (.strict())", () => {
    const record = { ...base(), extraField: "not allowed" };
    expect(SonarAnalysisEvidenceSchema.safeParse(record).success).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const omegaMocks = vi.hoisted(() => ({
  runJson: vi.fn(),
}));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof import("@future-agi/omega-sdk")>("@future-agi/omega-sdk");
  return {
    ...actual,
    agent: vi.fn((options: Record<string, unknown>) => ({ spec: options })),
    createOmega: vi.fn(() => ({ runJson: omegaMocks.runJson })),
  };
});

const {
  buildGroundingSources,
  parseDiffEvidence,
  validateCodeReviewGrounding,
} = await import("../../../src/orchestration/execution/code-review-grounding");
const { CodeReviewDebateBackend } = await import("../../../src/orchestration/execution/code-review-debate-backend");
const { CodeReviewOutputSchema } = await import("../../../src/orchestration/contracts/stage-4-10");

const SAMPLE_DIFF = [
  "diff --git a/src/password-reset.js b/src/password-reset.js",
  "index 534b636..2a375f4 100644",
  "--- a/src/password-reset.js",
  "+++ b/src/password-reset.js",
  "@@ -1,7 +1,10 @@",
  ' "use strict";',
  " ",
  " function validateResetToken(token, expiresAt, now = Date.now()) {",
  "-return true;",
  "+if (!token || typeof token !== 'string' || token.trim() === '') return false;",
  "+if (isNaN(expiresAt) || !isFinite(expiresAt)) return false;",
  "+if (expiresAt <= now) return false;",
  "+return expiresAt > now;",
  " }",
  " ",
  " module.exports = { validateResetToken };",
].join("\n");

const SAMPLE_REQUIREMENTS = [
  "Return false without throwing for a missing, non-string, or blank token.",
  "Return true only when the token is valid and expiresAt is greater than now.",
  "When now is supplied, compare expiresAt against that supplied value; do not compare it against Date.now().",
];

function baseReview(overrides: Record<string, unknown> = {}) {
  return {
    reviewId: "review-1",
    commitOrDiffReference: "working-tree:uncommitted-working-tree",
    changedFiles: ["src/password-reset.js"],
    findings: [],
    debateRounds: [],
    evidenceReferences: [],
    unresolvedDisagreements: [],
    verdict: "APPROVE" as const,
    confidence: 0.9,
    ...overrides,
  };
}

function makeRequest(input: unknown) {
  return {
    workflowRunId: "wf-1",
    stepId: "code-review",
    executionId: "exec-review-1",
    agentId: "code-review-debate",
    correlationId: "corr-1",
    input,
    signal: new AbortController().signal,
  };
}

describe("Code review grounding validator", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "devguard-review-grounding-"));
    mkdirSync(join(tempDir, "src"), { recursive: true });
    writeFileSync(
      join(tempDir, "src", "password-reset.js"),
      [
        '"use strict";',
        "",
        "function validateResetToken(token, expiresAt, now = Date.now()) {",
        "if (!token || typeof token !== 'string' || token.trim() === '') return false;",
        "if (isNaN(expiresAt) || !isFinite(expiresAt)) return false;",
        "if (expiresAt <= now) return false;",
        "return expiresAt > now;",
        "}",
        "",
        "module.exports = { validateResetToken };",
      ].join("\n"),
      "utf8",
    );
    omegaMocks.runJson.mockReset();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("parses hunk line numbers for old and new sides", () => {
    const parsed = parseDiffEvidence(SAMPLE_DIFF);
    const entry = parsed.get("src/password-reset.js");
    expect(entry).toBeDefined();
    expect(entry?.newLines.get(4)).toBe("if (!token || typeof token !== 'string' || token.trim() === '') return false;");
    expect(entry?.newLines.get(7)).toBe("return expiresAt > now;");
    expect(entry?.oldLines.get(4)).toBe("return true;");
    expect(entry?.newLines.has(11)).toBe(false);
  });

  it("accepts valid references from diff lines, stripped multi-line snippets, file:line, requirements, commit ref, repo files, and test results", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
      testResults: ["tests/password-reset.test.js: passed (5/5)"],
    });

    const parsed = CodeReviewOutputSchema.parse(baseReview({
      findings: [
        {
          findingId: "f-verified",
          kind: "verified_finding",
          confirmationStatus: "confirmed",
          severity: "Medium",
          category: "correctness",
          affectedFile: "src/password-reset.js",
          lineNumber: 5,
          evidenceSource: "git_diff",
          evidenceSnippet: "if (isNaN(expiresAt) || !isFinite(expiresAt)) return false;",
          explanation: "expiresAt is checked for finiteness, but now is not validated before comparison.",
          remediation: "Validate Number.isFinite(now) alongside Number.isFinite(expiresAt).",
        },
        {
          findingId: "f-suggestion",
          kind: "suggestion",
          confirmationStatus: "suggestion",
          severity: "Low",
          category: "other",
          affectedFile: "src/password-reset.js",
          lineNumber: 6,
          evidenceSource: "git_diff",
          evidenceSnippet: "if (expiresAt <= now) return false;\nreturn expiresAt > now;",
          explanation: "Redundant branch before returning expiresAt > now.",
          remediation: "Simplify to return expiresAt > now; after checking finiteness of both inputs.",
        },
      ],
      evidenceReferences: [
        "working-tree:uncommitted-working-tree",
        "src/password-reset.js",
        "src/password-reset.js:4",
        "+if (!token || typeof token !== 'string' || token.trim() === '') return false;",
        "if (expiresAt <= now) return false;\nreturn expiresAt > now;",
        "Return false without throwing for a missing, non-string, or blank token.",
        "tests/password-reset.test.js: passed (5/5)",
        "module.exports = { validateResetToken };",
      ],
    }));

    const result = validateCodeReviewGrounding(parsed, sources);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.findings[0].confirmationStatus).toBe("confirmed");
    expect(result.output.findings[1].confirmationStatus).toBe("suggestion");
  });

  it("rejects invented requirement IDs and ungrounded references", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    });

    const parsed = CodeReviewOutputSchema.parse(baseReview({
      evidenceReferences: ["REQ-1"],
    }));
    const result = validateCodeReviewGrounding(parsed, sources);
    expect(result).toMatchObject({
      ok: false,
      code: "UNGROUNDED_REVIEW_EVIDENCE",
      rejectedReferences: ["REQ-1"],
    });
  });

  it("rejects cross-boundary references concatenating diff and requirements", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    });

    const parsed = CodeReviewOutputSchema.parse(baseReview({
      evidenceReferences: [
        "module.exports = { validateResetToken };\nReturn false without throwing for a missing, non-string, or blank token.",
      ],
    }));
    const result = validateCodeReviewGrounding(parsed, sources);
    expect(result).toMatchObject({ ok: false, code: "UNGROUNDED_REVIEW_EVIDENCE" });
  });

  it("rejects invented file paths and out-of-range references; a wrong finding line number is corrected, not trusted", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    });

    const badFileRef = validateCodeReviewGrounding(
      CodeReviewOutputSchema.parse(baseReview({
        evidenceReferences: ["src/nonexistent.js:4"],
      })),
      sources,
    );
    expect(badFileRef).toMatchObject({ ok: false, code: "UNGROUNDED_REVIEW_EVIDENCE" });

    const badLineRef = validateCodeReviewGrounding(
      CodeReviewOutputSchema.parse(baseReview({
        evidenceReferences: ["src/password-reset.js:99"],
      })),
      sources,
    );
    expect(badLineRef).toMatchObject({ ok: false, code: "UNGROUNDED_REVIEW_EVIDENCE" });

    const badFindingLine = validateCodeReviewGrounding(
      CodeReviewOutputSchema.parse(baseReview({
        findings: [{
          findingId: "f-bad-line",
          kind: "verified_finding",
          confirmationStatus: "confirmed",
          severity: "Low",
          category: "correctness",
          affectedFile: "src/password-reset.js",
          lineNumber: 42,
          evidenceSource: "git_diff",
          evidenceSnippet: "return expiresAt > now;",
          explanation: "Bad line number.",
          remediation: "Fix line number.",
        }],
      })),
      sources,
    );
    // The snippet is verbatim, so the finding is accepted, but the model's line 42 is replaced by the verified line.
    expect(badFindingLine.ok).toBe(true);
    if (badFindingLine.ok) expect(badFindingLine.output.findings[0]?.lineNumber).toBe(7);
  });

  it("rejects trivial punctuation-only or single-character references", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    });

    const result = validateCodeReviewGrounding(
      CodeReviewOutputSchema.parse(baseReview({ evidenceReferences: ["a", "---"] })),
      sources,
    );
    expect(result).toMatchObject({ ok: false, code: "UNGROUNDED_REVIEW_EVIDENCE" });
  });

  it("rejects test_result evidence when no verified test results were supplied", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    });

    const result = validateCodeReviewGrounding(
      CodeReviewOutputSchema.parse(baseReview({
        findings: [{
          findingId: "f-fake-test",
          kind: "verified_finding",
          confirmationStatus: "confirmed",
          severity: "Medium",
          category: "tests",
          affectedFile: "src/password-reset.js",
          lineNumber: null,
          evidenceSource: "test_result",
          evidenceSnippet: "All tests failed",
          explanation: "Invented test failure.",
          remediation: "Supply real test output.",
        }],
      })),
      sources,
    );
    expect(result).toMatchObject({ ok: false, code: "UNGROUNDED_REVIEW_EVIDENCE" });
  });

  it("rejects a suggestion marked as confirmed", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    });

    const result = validateCodeReviewGrounding(
      CodeReviewOutputSchema.parse(baseReview({
        findings: [{
          findingId: "f-bad-class",
          kind: "suggestion",
          confirmationStatus: "confirmed",
          severity: "High",
          category: "other",
          affectedFile: "src/password-reset.js",
          lineNumber: 6,
          evidenceSource: "git_diff",
          evidenceSnippet: "if (expiresAt <= now) return false;",
          explanation: "Style suggestion mislabeled as confirmed defect.",
          remediation: "Use confirmationStatus=suggestion.",
        }],
      })),
      sources,
    );
    expect(result).toMatchObject({ ok: false, code: "INVALID_FINDING_CLASSIFICATION" });
  });

  it("does not escalate verdict to NEEDS_HUMAN_REVIEW for an unresolved High suggestion alone", () => {
    const sources = buildGroundingSources({
      repositoryRoot: tempDir,
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    });

    const result = validateCodeReviewGrounding(
      CodeReviewOutputSchema.parse(baseReview({
        findings: [{
          findingId: "f-sugg",
          kind: "suggestion",
          confirmationStatus: "suggestion",
          severity: "High",
          category: "other",
          affectedFile: "src/password-reset.js",
          lineNumber: 6,
          evidenceSource: "git_diff",
          evidenceSnippet: "if (expiresAt <= now) return false;",
          explanation: "Optional refactor.",
          remediation: "Optional cleanup.",
        }],
        unresolvedDisagreements: ["Style preference disagreement"],
        verdict: "APPROVE",
      })),
      sources,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.verdict).toBe("APPROVE");
  });

  it("persists redacted raw model output diagnostics on grounding failure without leaking secrets", async () => {
    const diagDir = join(tempDir, "diagnostics");
    const fakeSecret = "super-secret-bearer-token-value-12345";
    omegaMocks.runJson.mockResolvedValue({
      json: {
        ...baseReview({
          reviewId: "exec-review-1",
          evidenceReferences: [`Bearer ${fakeSecret} invented-ref`],
        }),
      },
    });
    const backend = new CodeReviewDebateBackend({
      repositoryRoot: tempDir,
      diagnosticOutputDir: diagDir,
    });
    const result = await backend.execute(makeRequest({
      commitOrDiffReference: "working-tree:uncommitted-working-tree",
      diff: SAMPLE_DIFF,
      requirements: SAMPLE_REQUIREMENTS,
    }));
    expect(result.outcome).toBe("failed");
    if (result.outcome !== "failed") return;
    expect(result.error.code).toBe("UNGROUNDED_REVIEW_EVIDENCE");
    expect(result.error.message).toContain("invented-ref");
    expect(result.error.message).not.toContain(fakeSecret);
    expect(result.error.message).toContain("REDACTED");

    const diagPath = join(diagDir, "code-review-exec-review-1.json");
    expect(existsSync(diagPath)).toBe(true);
    const saved = readFileSync(diagPath, "utf8");
    expect(saved).not.toContain(fakeSecret);
    expect(saved).toContain("REDACTED");
    expect(saved).toContain("UNGROUNDED_REVIEW_EVIDENCE");
  });
});

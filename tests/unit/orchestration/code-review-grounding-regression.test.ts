import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as OmegaSdk from "@future-agi/omega-sdk";

const omegaMocks = vi.hoisted(() => ({ runJson: vi.fn() }));

vi.mock("@future-agi/omega-sdk", async () => {
  const actual = await vi.importActual<typeof OmegaSdk>("@future-agi/omega-sdk");
  return {
    ...actual,
    agent: vi.fn((options: Record<string, unknown>) => ({ spec: options })),
    createOmega: vi.fn(() => ({ runJson: omegaMocks.runJson })),
  };
});

const {
  buildGroundingSources,
  findStaleDiffLines,
  isLineNumberValidForFile,
  validateCodeReviewGrounding,
} = await import("../../../src/orchestration/execution/code-review-grounding");
const { CodeReviewDebateBackend } = await import("../../../src/orchestration/execution/code-review-debate-backend");
const { CodeReviewOutputSchema } = await import("../../../src/orchestration/contracts/stage-4-10");

/** The exact post-change file and diff produced by the Stage 4.11.5 Developer execution. */
const CURRENT_FILE = [
  '"use strict";',
  "",
  "function validateResetToken(token, expiresAt, now = Date.now()) {",
  "if (!token || typeof token !== 'string' || token.trim() === '') return false;",
  "if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;",
  "return expiresAt > now;",
  "}",
  "",
  "module.exports = { validateResetToken };",
  "",
].join("\n");

const DIFF = [
  "diff --git a/src/password-reset.js b/src/password-reset.js",
  "index 534b636..2d57ac1 100644",
  "--- a/src/password-reset.js",
  "+++ b/src/password-reset.js",
  "@@ -1,7 +1,9 @@",
  ' "use strict";',
  " ",
  " function validateResetToken(token, expiresAt, now = Date.now()) {",
  "-return true;",
  "+if (!token || typeof token !== 'string' || token.trim() === '') return false;",
  "+if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;",
  "+return expiresAt > now;",
  " }",
  " ",
  " module.exports = { validateResetToken };",
].join("\n");

const REQUIREMENTS = ["Return true only when the token is valid and expiresAt is greater than now."];
const TESTS = ["tests/password-reset.test.js: validateResetToken rejects an expired token: passed"];
const REFERENCE = "working-tree:uncommitted-working-tree";

let root: string;

function sources(overrides: { diff?: string; file?: string } = {}) {
  if (overrides.file !== undefined) writeFileSync(join(root, "src", "password-reset.js"), overrides.file, "utf8");
  return buildGroundingSources({
    repositoryRoot: root,
    commitOrDiffReference: REFERENCE,
    diff: overrides.diff ?? DIFF,
    requirements: REQUIREMENTS,
    testResults: TESTS,
  });
}

function finding(overrides: Record<string, unknown> = {}) {
  return {
    findingId: "FIND-001",
    kind: "suggestion",
    confirmationStatus: "suggestion",
    severity: "Low",
    category: "other",
    affectedFile: "src/password-reset.js",
    lineNumber: null,
    evidenceSource: "repository_file",
    evidenceSnippet: "return expiresAt > now;",
    explanation: "e",
    remediation: "r",
    ...overrides,
  };
}

function review(findings: unknown[], evidenceReferences: string[] = []) {
  return CodeReviewOutputSchema.parse({
    reviewId: "review-1",
    commitOrDiffReference: REFERENCE,
    changedFiles: ["src/password-reset.js"],
    findings,
    debateRounds: [],
    evidenceReferences,
    unresolvedDisagreements: [],
    verdict: "REQUEST_CHANGES",
    confidence: 0.7,
  });
}

function validate(findings: unknown[], evidenceReferences: string[] = [], overrides = {}) {
  return validateCodeReviewGrounding(review(findings, evidenceReferences), sources(overrides));
}

function expectRejected(result: ReturnType<typeof validate>, code: string) {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devguard-review-regression-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "password-reset.js"), CURRENT_FILE, "utf8");
  omegaMocks.runJson.mockReset();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Code review grounding regression (Stage 4.11.6)", () => {
  it("1. accepts verbatim evidence from the current file, with a matching line number", () => {
    expect(validate([finding()]).ok).toBe(true);
    expect(validate([finding({ lineNumber: 6 })]).ok).toBe(true);
  });

  it("2. accepts verbatim new-side and old-side evidence from the actual diff", () => {
    expect(validate([finding({
      evidenceSource: "git_diff", evidenceSnippet: "return expiresAt > now;", lineNumber: 6,
    })]).ok).toBe(true);
    expect(validate([finding({
      evidenceSource: "git_diff", diffSide: "old", evidenceSnippet: "return true;", lineNumber: 4,
    })]).ok).toBe(true);
  });

  it("3. validates exact quotation for requirement and test_result evidence", () => {
    expect(validate([finding({ evidenceSource: "requirement", evidenceSnippet: "expiresAt is greater than now" })]).ok).toBe(true);
    expect(validate([finding({ evidenceSource: "test_result", evidenceSnippet: "rejects an expired token: passed" })]).ok).toBe(true);
    expectRejected(validate([finding({ evidenceSource: "requirement", evidenceSnippet: "expiresAt is less than now" })]), "UNGROUNDED_REVIEW_EVIDENCE");
  });

  it("4. rejects a quotation with dropped parentheses (the Stage 4.11.5 attempt-1 class)", () => {
    expectRejected(validate([finding({ evidenceSnippet: "now = Date.now {" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    expectRejected(validate([finding({ evidenceSnippet: "Number.isFinite expiresAt" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    expectRejected(validate([finding({ evidenceSnippet: "token.trim === ''" })]), "UNGROUNDED_REVIEW_EVIDENCE");
  });

  it("5. rejects altered punctuation", () => {
    expectRejected(validate([finding({ evidenceSnippet: "return expiresAt >= now;" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    expectRejected(validate([finding({ evidenceSnippet: 'return expiresAt > now,' })]), "UNGROUNDED_REVIEW_EVIDENCE");
  });

  it("6. rejects altered whitespace and never trims the quotation before matching", () => {
    expectRejected(validate([finding({ evidenceSnippet: "return  expiresAt > now;" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    expectRejected(validate([finding({ evidenceSnippet: "return expiresAt > now; " })]), "UNGROUNDED_REVIEW_EVIDENCE");
    expectRejected(validate([finding({ evidenceSnippet: "\treturn expiresAt > now;" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    // The schema keeps the quotation byte-for-byte instead of trimming it.
    expect(review([finding({ evidenceSnippet: " return expiresAt > now; " })]).findings[0]?.evidenceSnippet)
      .toBe(" return expiresAt > now; ");
  });

  it("7. rejects fabricated snippets", () => {
    expectRejected(validate([finding({ evidenceSnippet: "throw new Error('expired');" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    expectRejected(validate([finding({ evidenceSource: "git_diff", evidenceSnippet: "eval(token);" })]), "UNGROUNDED_REVIEW_EVIDENCE");
  });

  it("8. rejects the stale original-file snippet: the original `return true;` Stage 4.11.5 failure", () => {
    // Exactly the rejected finding from execution 270a791c-5389-4243-8f37-262e773e6470.
    const original = finding({
      kind: "suggestion", confirmationStatus: "suggestion", lineNumber: null,
      evidenceSource: "repository_file", evidenceSnippet: "return true;",
    });
    const result = validate([original]);
    expectRejected(result, "UNGROUNDED_REVIEW_EVIDENCE");
    if (!result.ok) expect(result.message).toContain("return true;");
    // The stale text is visible only as a removed diff line, so it is not accepted as current git_diff evidence either.
    expectRejected(validate([finding({ evidenceSource: "git_diff", evidenceSnippet: "return true;" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    // A bare reference to it is rejected too; only the whole "-" prefixed diff line is a valid (clearly old) reference.
    expectRejected(validate([], ["return true;"]), "UNGROUNDED_REVIEW_EVIDENCE");
    expect(validate([], ["-return true;"]).ok).toBe(true);
    // The old text is available only when explicitly declared as the removed side.
    expect(validate([finding({ evidenceSource: "git_diff", diffSide: "old", evidenceSnippet: "return true;" })]).ok).toBe(true);
  });

  it("9. rejects incorrect file references", () => {
    expectRejected(validate([finding({ affectedFile: "src/other.js" })]), "HALLUCINATED_FILE_REFERENCE");
    expectRejected(validate([finding({ affectedFile: "../src/password-reset.js" })]), "HALLUCINATED_FILE_REFERENCE");
  });

  it("10. never trusts model line numbers: they cannot make a bad quote valid, and the stored line is derived from the verified snippet", () => {
    const lineOf = (result: ReturnType<typeof validate>) => (result.ok ? result.output.findings[0]?.lineNumber : "rejected");
    // Wrong or out-of-range numbers are replaced by the real line (6 in the current file) once the quote is verified.
    expect(lineOf(validate([finding({ lineNumber: 99 })]))).toBe(6);
    expect(lineOf(validate([finding({ lineNumber: 4 })]))).toBe(6);
    expect(lineOf(validate([finding({ lineNumber: null })]))).toBe(6);
    expect(lineOf(validate([finding({ evidenceSource: "git_diff", lineNumber: 1, evidenceSnippet: "return expiresAt > now;" })]))).toBe(6);
    // The exact original failure: the cited line 2 does not hold the quote; the verified line is 3.
    expect(lineOf(validate([finding({ lineNumber: 2, evidenceSnippet: "function validateResetToken(token, expiresAt, now = Date.now()) {" })]))).toBe(3);
    // A correct line number never rescues an ungrounded quote.
    expectRejected(validate([finding({ lineNumber: 6, evidenceSnippet: "return expiresAt >= now;" })]), "UNGROUNDED_REVIEW_EVIDENCE");
    // Old-side derivation uses old numbering.
    expect(lineOf(validate([finding({ evidenceSource: "git_diff", diffSide: "old", lineNumber: 1, evidenceSnippet: "return true;" })]))).toBe(4);
    // Requirement and test evidence have no file line: null.
    expect(lineOf(validate([finding({ evidenceSource: "requirement", lineNumber: 3, evidenceSnippet: "expiresAt is greater than now" })]))).toBeNull();
  });

  it("10b. keeps the model line only when the snippet really occurs there more than once, otherwise null", () => {
    const dup = "const a = 1;\nconst a = 1;\n";
    writeFileSync(join(root, "src", "password-reset.js"), dup, "utf8");
    const diff = "diff --git a/src/password-reset.js b/src/password-reset.js\n--- a/src/password-reset.js\n+++ b/src/password-reset.js\n@@ -1 +1,2 @@\n const a = 1;\n+const a = 1;";
    const s = buildGroundingSources({ repositoryRoot: root, commitOrDiffReference: REFERENCE, diff, requirements: REQUIREMENTS, testResults: TESTS });
    const run = (lineNumber: number | null) => {
      const result = validateCodeReviewGrounding(review([finding({ evidenceSnippet: "const a = 1;", lineNumber })]), s);
      return result.ok ? result.output.findings[0]?.lineNumber : "rejected";
    };
    expect(run(2)).toBe(2);
    expect(run(1)).toBe(1);
    expect(run(7)).toBeNull();
    expect(run(null)).toBeNull();
  });

  it("11. keeps old and new diff line numbers separate", () => {
    const s = sources();
    // Old line 4 is `return true;`; new line 4 is the token check.
    expect(isLineNumberValidForFile("src/password-reset.js", 4, s, "git_diff", "old", "return true;")).toBe(true);
    expect(isLineNumberValidForFile("src/password-reset.js", 4, s, "git_diff", "new", "return true;")).toBe(false);
    expect(isLineNumberValidForFile("src/password-reset.js", 6, s, "git_diff", "new", "return expiresAt > now;")).toBe(true);
    expect(isLineNumberValidForFile("src/password-reset.js", 6, s, "git_diff", "old", "return expiresAt > now;")).toBe(false);
    // An old-side-only line number cannot be used as a current file:line reference.
    expect(validate([], ["src/password-reset.js:12"]).ok).toBe(false);
  });

  it("12. rejects cross-file evidence substitution", () => {
    const twoFileDiff = `${DIFF}\ndiff --git a/src/other.js b/src/other.js\n--- a/src/other.js\n+++ b/src/other.js\n@@ -1 +1 @@\n-const a = 1;\n+const secret = 2;`;
    writeFileSync(join(root, "src", "other.js"), "const secret = 2;\n", "utf8");
    const s = buildGroundingSources({
      repositoryRoot: root, commitOrDiffReference: REFERENCE, diff: twoFileDiff, requirements: REQUIREMENTS, testResults: TESTS,
    });
    const parsed = CodeReviewOutputSchema.parse({
      reviewId: "r", commitOrDiffReference: REFERENCE, changedFiles: s.changedFiles,
      findings: [finding({ affectedFile: "src/password-reset.js", evidenceSource: "git_diff", evidenceSnippet: "const secret = 2;" })],
      debateRounds: [], evidenceReferences: [], unresolvedDisagreements: [], verdict: "REQUEST_CHANGES", confidence: 0.5,
    });
    const result = validateCodeReviewGrounding(parsed, s);
    expectRejected(result, "UNGROUNDED_REVIEW_EVIDENCE");
  });

  it("13. detects mixed source versions: the diff and the current file must agree", () => {
    expect(findStaleDiffLines(sources())).toEqual([]);
    const stale = findStaleDiffLines(sources({ file: CURRENT_FILE.replace("return expiresAt > now;", "return true;") }));
    expect(stale).toContain("src/password-reset.js:6");
  });

  it("14. fails closed on truncated or unavailable reviewer context instead of silently shortening it", async () => {
    const backend = new CodeReviewDebateBackend({ repositoryRoot: root });
    const huge = `${CURRENT_FILE}// ${"x".repeat(30_000)}\n`;
    writeFileSync(join(root, "src", "password-reset.js"), huge, "utf8");
    const tooLarge = await backend.execute(makeRequest({ commitOrDiffReference: REFERENCE, diff: DIFF, requirements: REQUIREMENTS }));
    expect(tooLarge).toMatchObject({ outcome: "failed", error: { code: "REVIEW_CONTEXT_TOO_LARGE" } });
    rmSync(join(root, "src", "password-reset.js"));
    const missing = await backend.execute(makeRequest({ commitOrDiffReference: REFERENCE, diff: DIFF, requirements: REQUIREMENTS }));
    expect(missing).toMatchObject({ outcome: "failed", error: { code: "REVIEW_CONTEXT_UNAVAILABLE" } });
    expect(omegaMocks.runJson).not.toHaveBeenCalled();
  });

  it("15. fails on malformed model JSON without producing a result", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: { findings: "not-an-array" } });
    const backend = new CodeReviewDebateBackend({ repositoryRoot: root });
    const result = await backend.execute(makeRequest({ commitOrDiffReference: REFERENCE, diff: DIFF, requirements: REQUIREMENTS }));
    expect(result.outcome).toBe("failed");
    omegaMocks.runJson.mockResolvedValue({ json: "plain text, not an object" });
    const again = await backend.execute(makeRequest({ commitOrDiffReference: REFERENCE, diff: DIFF, requirements: REQUIREMENTS }));
    expect(again.outcome).toBe("failed");
  });

  it("16. rejects the whole review when valid and invalid findings are mixed", () => {
    const result = validate([
      finding({ findingId: "GOOD" }),
      finding({ findingId: "BAD", evidenceSnippet: "return true;" }),
    ]);
    expectRejected(result, "UNGROUNDED_REVIEW_EVIDENCE");
    if (!result.ok) expect(result.message).toContain("BAD");
    expect(validate([finding({ findingId: "GOOD" }), finding({ findingId: "GOOD2", evidenceSnippet: "module.exports = { validateResetToken };" })]).ok).toBe(true);
  });

  it("supplies the reviewer with current file contents, the diff, test results and source versions as separate labeled sources", async () => {
    omegaMocks.runJson.mockResolvedValue({ json: {
      reviewId: "x", commitOrDiffReference: REFERENCE, changedFiles: [],
      findings: [finding({ lineNumber: 6 })], debateRounds: [], evidenceReferences: [], unresolvedDisagreements: [],
      verdict: "REQUEST_CHANGES", confidence: 0.6,
    } });
    const diagnostics = join(root, "diag");
    const backend = new CodeReviewDebateBackend({ repositoryRoot: root, diagnosticOutputDir: diagnostics });
    const result = await backend.execute(makeRequest({
      commitOrDiffReference: REFERENCE, diff: DIFF, requirements: REQUIREMENTS, verifiedTestResults: TESTS,
    }));
    expect(result.outcome).toBe("succeeded");
    const call = omegaMocks.runJson.mock.calls[0] as unknown[];
    const prompt = JSON.stringify(call);
    for (const marker of [
      "=== SOURCE git_diff ===",
      "=== SOURCE repository_file: src/password-reset.js (CURRENT contents after the change; 10 lines; sha256 ",
      "=== SOURCE requirement ===",
      "=== SOURCE test_result ===",
      "6| return expiresAt > now;",
      "diffSide",
    ]) expect(prompt).toContain(marker);
    expect(existsSync(diagnostics) ? readdirSync(diagnostics).length : 0).toBe(0);
    expect(readFileSync(join(root, "src", "password-reset.js"), "utf8")).toBe(CURRENT_FILE);
  });
});

function makeRequest(input: unknown) {
  return {
    workflowRunId: "wf", stepId: "code-review", executionId: "exec-1", agentId: "code-review-debate",
    correlationId: "c", input, signal: new AbortController().signal,
  };
}

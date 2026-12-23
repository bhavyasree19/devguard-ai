import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readScannedFiles, scanTextForSecurityCandidates, SecurityScanRootError } from "../../../../src/tools/security-scan/static-analyzer";

describe("scanTextForSecurityCandidates", () => {
  it("detects a hardcoded secret and redacts the evidence snippet", () => {
    const findings = scanTextForSecurityCandidates("src/a.ts", 'const apiKey = "sk_live_abcdefghij1234567890";');
    const secretFinding = findings.find((f) => f.patternId === "hardcoded-secret");
    expect(secretFinding).toBeDefined();
    expect(secretFinding!.evidenceSnippet).not.toContain("sk_live_abcdefghij1234567890");
    expect(secretFinding!.evidenceSnippet).toContain("***REDACTED***");
    expect(secretFinding!.category).toBe("Secrets");
  });

  it("detects eval() usage with the real line number", () => {
    const text = "function run(input) {\n  return eval(input);\n}\n";
    const findings = scanTextForSecurityCandidates("src/a.ts", text);
    const finding = findings.find((f) => f.patternId === "eval-usage");
    expect(finding?.lineNumber).toBe(2);
    expect(finding?.category).toBe("Injection");
  });

  it("detects SQL built via string concatenation", () => {
    const text = 'const q = "SELECT * FROM users WHERE id = " + userId;';
    const findings = scanTextForSecurityCandidates("src/a.ts", text);
    expect(findings.some((f) => f.patternId === "sql-string-concat")).toBe(true);
  });

  it("detects disabled TLS certificate verification", () => {
    const text = "https.request({ rejectUnauthorized: false });";
    const findings = scanTextForSecurityCandidates("src/a.ts", text);
    expect(findings.some((f) => f.patternId === "tls-verification-disabled")).toBe(true);
  });

  it("detects a wildcard CORS header", () => {
    const text = 'res.setHeader("Access-Control-Allow-Origin", "*");';
    const findings = scanTextForSecurityCandidates("src/a.ts", text);
    expect(findings.some((f) => f.patternId === "wildcard-cors")).toBe(true);
  });

  it("detects a weak hash algorithm", () => {
    const text = 'crypto.createHash("md5").update(password).digest("hex");';
    const findings = scanTextForSecurityCandidates("src/a.ts", text);
    expect(findings.some((f) => f.patternId === "weak-hash-algorithm")).toBe(true);
  });

  it("finds nothing in ordinary, safe code", () => {
    const text = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    expect(scanTextForSecurityCandidates("src/a.ts", text)).toEqual([]);
  });

  it("every evidenceSnippet is derived from the real line content, not invented", () => {
    const text = "function run(input) {\n  return eval(input);\n}\n";
    const findings = scanTextForSecurityCandidates("src/a.ts", text);
    for (const finding of findings) {
      expect(text).toContain(finding.evidenceSnippet.replace("***REDACTED***", ""));
    }
  });
});

describe("readScannedFiles", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-security-scan-test-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, content: string): void {
    const fullPath = join(root, ...relativePath.split("/"));
    mkdirSync(join(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }

  it("reads a real file within the repository root", () => {
    write("src/a.ts", "export const a = 1;\n");
    const result = readScannedFiles(root, ["src/a.ts"]);
    expect(result.files).toEqual([{ path: "src/a.ts", content: "export const a = 1;\n" }]);
    expect(result.skipped).toEqual([]);
  });

  it("rejects path traversal outside the repository root, never reading it", () => {
    write("src/a.ts", "export const a = 1;\n");
    const result = readScannedFiles(root, ["../outside.ts"]);
    expect(result.files).toEqual([]);
    expect(result.skipped).toEqual([{ path: "../outside.ts", reason: "path_traversal_rejected" }]);
  });

  it("reports a non-existent file as not_found, never fabricating content", () => {
    const result = readScannedFiles(root, ["src/does-not-exist.ts"]);
    expect(result.files).toEqual([]);
    expect(result.skipped).toEqual([{ path: "src/does-not-exist.ts", reason: "not_found" }]);
  });

  it("rejects a non-existent repository root", () => {
    expect(() => readScannedFiles(join(root, "does-not-exist"), ["a.ts"])).toThrow(SecurityScanRootError);
  });

  it("reports an oversized file as skipped rather than reading partial content", () => {
    write("src/big.ts", "x".repeat(2 * 1024 * 1024));
    const result = readScannedFiles(root, ["src/big.ts"]);
    expect(result.files).toEqual([]);
    expect(result.skipped).toEqual([{ path: "src/big.ts", reason: "oversized" }]);
  });
});

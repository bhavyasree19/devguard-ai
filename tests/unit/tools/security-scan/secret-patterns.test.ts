import { describe, expect, it } from "vitest";
import { containsSecretPattern, findSecretPatternMatches, redactSecretPatterns } from "../../../../src/tools/security-scan/secret-patterns";

describe("findSecretPatternMatches / redactSecretPatterns", () => {
  it("detects an AWS access key id", () => {
    const text = "const key = \"AKIAABCDEFGHIJKLMNOP\";";
    expect(containsSecretPattern(text)).toBe(true);
    expect(redactSecretPatterns(text)).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(redactSecretPatterns(text)).toContain("***REDACTED***");
  });

  it("detects a generic api key assignment", () => {
    const text = 'const apiKey = "sk_live_abcdefghij1234567890";';
    expect(containsSecretPattern(text)).toBe(true);
  });

  it("detects a generic password assignment", () => {
    const text = 'password = "SuperSecretValue123"';
    expect(containsSecretPattern(text)).toBe(true);
  });

  it("detects a PEM private key block", () => {
    const text = "-----BEGIN RSA PRIVATE KEY-----\nMIIB...\n-----END RSA PRIVATE KEY-----";
    expect(containsSecretPattern(text)).toBe(true);
  });

  it("detects a bearer token", () => {
    const text = "Authorization: Bearer abcdefghij1234567890ABCDEFG";
    expect(containsSecretPattern(text)).toBe(true);
  });

  it("does not flag ordinary code with no secret-shaped literal", () => {
    const text = "function add(a, b) { return a + b; }";
    expect(containsSecretPattern(text)).toBe(false);
    expect(redactSecretPatterns(text)).toBe(text);
  });

  it("redacts every occurrence, not just the first", () => {
    const text = 'const a = "AKIAABCDEFGHIJKLMNOP"; const b = "AKIAABCDEFGHIJKLMNOP";';
    const redacted = redactSecretPatterns(text);
    expect(redacted).not.toContain("AKIAABCDEFGHIJKLMNOP");
  });

  it("is idempotent: redacting already-redacted text changes nothing further", () => {
    const text = 'const key = "AKIAABCDEFGHIJKLMNOP";';
    const once = redactSecretPatterns(text);
    const twice = redactSecretPatterns(once);
    expect(twice).toBe(once);
  });

  it("findSecretPatternMatches reports the matched pattern id", () => {
    const matches = findSecretPatternMatches('const apiKey = "sk_live_abcdefghij1234567890";');
    expect(matches.some((m) => m.patternId === "generic-api-key-assignment")).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { describeSonarConfigFailure, loadSonarConfig } from "../../../src/config/sonar-config";

const VALID_ENV = {
  SONAR_TOKEN: "abcdef0123456789abcdef0123456789abcdef01",
  SONAR_PROJECT_KEY: "my-org_my-project",
  SONAR_ORGANIZATION: "my-org",
};

describe("loadSonarConfig", () => {
  it("loads a valid configuration", () => {
    const result = loadSonarConfig(VALID_ENV);
    expect(result).toEqual({
      ok: true,
      config: { token: VALID_ENV.SONAR_TOKEN, projectKey: VALID_ENV.SONAR_PROJECT_KEY, organization: VALID_ENV.SONAR_ORGANIZATION },
    });
  });

  it("reports missing_fields when SONAR_TOKEN is absent", () => {
    const { SONAR_TOKEN, ...rest } = VALID_ENV;
    const result = loadSonarConfig(rest);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("missing_fields");
    expect(result.issues).toEqual([{ field: "token", message: "SONAR_TOKEN is not set" }]);
  });

  it("reports missing_fields when SONAR_PROJECT_KEY is absent", () => {
    const { SONAR_PROJECT_KEY, ...rest } = VALID_ENV;
    const result = loadSonarConfig(rest);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("missing_fields");
    expect(result.issues).toEqual([{ field: "projectKey", message: "SONAR_PROJECT_KEY is not set" }]);
  });

  it("reports missing_fields when SONAR_ORGANIZATION is absent", () => {
    const { SONAR_ORGANIZATION, ...rest } = VALID_ENV;
    const result = loadSonarConfig(rest);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("missing_fields");
    expect(result.issues).toEqual([{ field: "organization", message: "SONAR_ORGANIZATION is not set" }]);
  });

  it("treats an empty-string value the same as an absent variable", () => {
    const result = loadSonarConfig({ ...VALID_ENV, SONAR_TOKEN: "" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("missing_fields");
  });

  it("reports all missing fields at once when several are absent", () => {
    const result = loadSonarConfig({});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.issues.map((i) => i.field).sort()).toEqual(["organization", "projectKey", "token"]);
  });

  it("rejects a token containing whitespace as invalid_fields", () => {
    const result = loadSonarConfig({ ...VALID_ENV, SONAR_TOKEN: "abc def" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("invalid_fields");
    expect(result.issues[0].field).toBe("token");
  });

  it("rejects a malformed project key (invalid characters)", () => {
    const result = loadSonarConfig({ ...VALID_ENV, SONAR_PROJECT_KEY: "has a space" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("invalid_fields");
    expect(result.issues[0].field).toBe("projectKey");
  });

  it("rejects a malformed organization (invalid characters)", () => {
    const result = loadSonarConfig({ ...VALID_ENV, SONAR_ORGANIZATION: "not;valid" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("invalid_fields");
    expect(result.issues[0].field).toBe("organization");
  });

  it("never includes the raw token value anywhere in a failure result", () => {
    const secretToken = "s3cr3t with spaces";
    const result = loadSonarConfig({ ...VALID_ENV, SONAR_TOKEN: secretToken });
    expect(result.ok).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain("s3cr3t");
  });

  it("never includes the raw token value when it is merely missing", () => {
    const result = loadSonarConfig({ SONAR_PROJECT_KEY: "k", SONAR_ORGANIZATION: "o" });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/SONAR_TOKEN=/);
  });

  it("describeSonarConfigFailure never includes a value, only field names and messages", () => {
    const result = loadSonarConfig({});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    const description = describeSonarConfigFailure(result);
    expect(description).toContain("SONAR_TOKEN");
    expect(description).toContain("SONAR_PROJECT_KEY");
    expect(description).toContain("SONAR_ORGANIZATION");
  });

  it("defaults to process.env when no env map is supplied", () => {
    const original = { ...process.env };
    try {
      delete process.env.SONAR_TOKEN;
      delete process.env.SONAR_PROJECT_KEY;
      delete process.env.SONAR_ORGANIZATION;
      const result = loadSonarConfig();
      expect(result.ok).toBe(false);
    } finally {
      process.env = original;
    }
  });
});

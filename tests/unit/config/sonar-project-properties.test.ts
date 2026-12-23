import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..", "..", "..");

function readProperties(): Record<string, string> {
  const text = readFileSync(join(REPO_ROOT, "sonar-project.properties"), "utf8");
  const properties: Record<string, string> = {};
  for (const line of text.split(/\r\n|\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) continue;
    properties[trimmed.slice(0, separatorIndex)] = trimmed.slice(separatorIndex + 1);
  }
  return properties;
}

describe("sonar-project.properties", () => {
  it("preserves the existing project identity (projectKey/organization unchanged)", () => {
    const properties = readProperties();
    expect(properties["sonar.projectKey"]).toBe("bhavyasree19");
    expect(properties["sonar.organization"]).toBe("bhavyasree19");
  });

  it("preserves existing sources/tests/encoding configuration", () => {
    const properties = readProperties();
    expect(properties["sonar.sources"]).toBe("src");
    expect(properties["sonar.tests"]).toBe("tests");
    expect(properties["sonar.sourceEncoding"]).toBe("UTF-8");
  });

  it("declares the real lcov report path produced by `npm run test:coverage`", () => {
    const properties = readProperties();
    expect(properties["sonar.javascript.lcov.reportPaths"]).toBe("coverage/lcov.info");
  });
});

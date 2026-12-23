import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..", "..", "..");

describe("vitest coverage configuration", () => {
  it("defines a v8 coverage provider with lcov, text and json-summary reporters", async () => {
    const config = (await import("../../../vitest.config.mts")) as {
      default: { test?: { coverage?: Record<string, unknown> } };
    };
    const coverage = config.default.test?.coverage;
    expect(coverage).toBeDefined();
    expect(coverage?.provider).toBe("v8");
    expect(coverage?.reportsDirectory).toBe("coverage");
    expect(coverage?.reporter).toEqual(expect.arrayContaining(["text", "lcov", "json-summary"]));
  });

  it("includes real source files under src/**/*.ts", async () => {
    const config = (await import("../../../vitest.config.mts")) as { default: { test?: { coverage?: { include?: string[] } } } };
    expect(config.default.test?.coverage?.include).toEqual(expect.arrayContaining(["src/**/*.ts"]));
  });

  it("excludes only declaration/generated-artifact files, never meaningful source modules", async () => {
    const config = (await import("../../../vitest.config.mts")) as { default: { test?: { coverage?: { exclude?: string[] } } } };
    const exclude = config.default.test?.coverage?.exclude ?? [];
    for (const pattern of exclude) {
      expect(pattern).toMatch(/\.(d\.ts|sql)$/);
    }
  });

  it("coverage/ is ignored by git", () => {
    const gitignore = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8");
    expect(gitignore).toMatch(/^coverage\//m);
  });

  it("package.json exposes a test:coverage script that runs vitest with --coverage, and leaves plain test untouched", () => {
    const packageJson = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(packageJson.scripts["test:coverage"]).toMatch(/vitest run --coverage/);
    expect(packageJson.scripts.test).toBe("vitest run");
  });
});

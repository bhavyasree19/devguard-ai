import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRepositoryGraph } from "../../../../src/tools/repository-graph/repository-graph";
import {
  computeImpactedFiles,
  computeImpactedModules,
  computeCoverageEvidence,
} from "../../../../src/tools/repository-graph/impact-analysis";

function write(root: string, relativePath: string, content: string): void {
  const fullPath = join(root, ...relativePath.split("/"));
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

describe("computeImpactedFiles", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-impact-test-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds a module explicitly named in the requirement text", () => {
    write(root, "src/billing.ts", "export const billing = 1;\n");
    write(root, "src/shipping.ts", "export const shipping = 1;\n");
    const graph = buildRepositoryGraph(root);

    const impacted = computeImpactedFiles(graph, "Fix a bug in billing.ts where totals are wrong.");

    expect(impacted).toEqual(["src/billing.ts"]);
  });

  it("returns an empty list when the requirement names no known file — never guesses", () => {
    write(root, "src/billing.ts", "export const billing = 1;\n");
    const graph = buildRepositoryGraph(root);

    const impacted = computeImpactedFiles(graph, "Improve overall system performance.");

    expect(impacted).toEqual([]);
  });

  it("is case-insensitive", () => {
    write(root, "src/Billing.ts", "export const billing = 1;\n");
    const graph = buildRepositoryGraph(root);

    const impacted = computeImpactedFiles(graph, "please check BILLING logic");

    expect(impacted).toEqual(["src/Billing.ts"]);
  });
});

describe("computeImpactedModules", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-impact-modules-test-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("includes direct dependents of a seed file (1-hop blast radius)", () => {
    write(root, "src/a.ts", "import './b';\n");
    write(root, "src/b.ts", "export const b = 1;\n");
    const graph = buildRepositoryGraph(root);

    const impacted = computeImpactedModules(graph, ["src/b.ts"], 1);

    expect(impacted).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("includes transitive dependents up to maxDepth, and stops beyond it", () => {
    write(root, "src/a.ts", "import './b';\n");
    write(root, "src/b.ts", "import './c';\n");
    write(root, "src/c.ts", "export const c = 1;\n");
    const graph = buildRepositoryGraph(root);

    const depthOne = computeImpactedModules(graph, ["src/c.ts"], 1);
    const depthTwo = computeImpactedModules(graph, ["src/c.ts"], 2);

    expect(depthOne).toEqual(["src/b.ts", "src/c.ts"]);
    expect(depthTwo).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  it("returns only the seed when nothing depends on it", () => {
    write(root, "src/isolated.ts", "export const isolated = 1;\n");
    const graph = buildRepositoryGraph(root);

    const impacted = computeImpactedModules(graph, ["src/isolated.ts"]);

    expect(impacted).toEqual(["src/isolated.ts"]);
  });

  it("returns an empty list for an empty seed set", () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    const graph = buildRepositoryGraph(root);

    expect(computeImpactedModules(graph, [])).toEqual([]);
  });
});

describe("computeCoverageEvidence", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-coverage-evidence-test-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reports available:false honestly when no coverage report exists yet", async () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    const graph = buildRepositoryGraph(root);

    const coverage = await computeCoverageEvidence(root, graph);

    expect(coverage.available).toBe(false);
    expect(coverage.modules).toEqual([]);
  });

  it("maps real LCOV data onto discovered modules only", async () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    write(
      root,
      "coverage/lcov.info",
      ["TN:", "SF:src/a.ts", "FNF:0", "FNH:0", "LF:10", "LH:8", "BRF:0", "BRH:0", "end_of_record",
        "TN:", "SF:src/not-discovered.ts", "FNF:0", "FNH:0", "LF:5", "LH:5", "BRF:0", "BRH:0", "end_of_record"].join("\n"),
    );
    const graph = buildRepositoryGraph(root);

    const coverage = await computeCoverageEvidence(root, graph);

    expect(coverage.available).toBe(true);
    expect(coverage.modules).toEqual([{ moduleId: "src/a.ts", linesFound: 10, linesHit: 8, coveragePercent: 80 }]);
  });

  it("never attributes 0% coverage to a module simply absent from the report", async () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "src/b.ts", "export const b = 1;\n");
    write(root, "coverage/lcov.info", ["TN:", "SF:src/a.ts", "FNF:0", "FNH:0", "LF:10", "LH:8", "BRF:0", "BRH:0", "end_of_record"].join("\n"));
    const graph = buildRepositoryGraph(root);

    const coverage = await computeCoverageEvidence(root, graph);

    expect(coverage.modules.map((m) => m.moduleId)).toEqual(["src/a.ts"]);
    expect(coverage.modules.map((m) => m.moduleId)).not.toContain("src/b.ts");
  });

  it("reports available:false for a malformed coverage report, never a fabricated summary", async () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "coverage/lcov.info", "not a real lcov file\n");
    const graph = buildRepositoryGraph(root);

    const coverage = await computeCoverageEvidence(root, graph);

    expect(coverage.available).toBe(false);
  });
});

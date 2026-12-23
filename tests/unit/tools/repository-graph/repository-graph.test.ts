import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRepositoryGraph,
  mapTestsToModules,
  findUntestedModules,
  RepositoryRootError,
} from "../../../../src/tools/repository-graph/repository-graph";

function write(root: string, relativePath: string, content: string): void {
  const fullPath = join(root, ...relativePath.split("/"));
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

describe("buildRepositoryGraph", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-repo-graph-test-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("1. discovers source, test and config files with the correct kinds", () => {
    write(root, "src/foo.ts", "export const foo = 1;\n");
    write(root, "tests/foo.test.ts", "import { foo } from '../src/foo';\n");
    write(root, "package.json", "{}\n");
    write(root, "README.md", "# nothing\n");

    const graph = buildRepositoryGraph(root);

    const byId = new Map(graph.files.map((f) => [f.id, f.kind]));
    expect(byId.get("src/foo.ts")).toBe("source");
    expect(byId.get("tests/foo.test.ts")).toBe("test");
    expect(byId.get("package.json")).toBe("config");
    expect(byId.has("README.md")).toBe(false); // not a recognized module/config extension
  });

  it("2. builds a real dependency edge only for a resolvable relative import", () => {
    write(root, "src/a.ts", "import { b } from './b';\nexport const a = b;\n");
    write(root, "src/b.ts", "export const b = 1;\n");

    const graph = buildRepositoryGraph(root);

    expect(graph.edges).toContainEqual({ from: "src/a.ts", to: "src/b.ts" });
  });

  it("3. resolves an import to an index file", () => {
    write(root, "src/a.ts", "import { x } from './lib';\n");
    write(root, "src/lib/index.ts", "export const x = 1;\n");

    const graph = buildRepositoryGraph(root);

    expect(graph.edges).toContainEqual({ from: "src/a.ts", to: "src/lib/index.ts" });
  });

  it("4. reports an unresolved relative import honestly, never fabricating a target", () => {
    write(root, "src/a.ts", "import { missing } from './does-not-exist';\n");

    const graph = buildRepositoryGraph(root);

    expect(graph.edges).toHaveLength(0);
    expect(graph.unresolvedImports).toContainEqual({
      from: "src/a.ts", specifier: "./does-not-exist", reason: "not_found",
    });
  });

  it("5. classifies a bare package specifier as an external_package, never a graph edge", () => {
    write(root, "src/a.ts", "import { z } from 'zod';\nimport fs from 'node:fs';\n");

    const graph = buildRepositoryGraph(root);

    expect(graph.edges).toHaveLength(0);
    expect(graph.unresolvedImports).toContainEqual({ from: "src/a.ts", specifier: "zod", reason: "external_package" });
    expect(graph.unresolvedImports).toContainEqual({ from: "src/a.ts", specifier: "node:fs", reason: "external_package" });
  });

  it("6. detects a real circular dependency", () => {
    write(root, "src/a.ts", "import './b';\n");
    write(root, "src/b.ts", "import './c';\n");
    write(root, "src/c.ts", "import './a';\n");

    const graph = buildRepositoryGraph(root);

    expect(graph.cycles).toHaveLength(1);
    expect(graph.cycles[0]).toEqual(expect.arrayContaining(["src/a.ts", "src/b.ts", "src/c.ts"]));
  });

  it("7. reports zero cycles for an acyclic graph", () => {
    write(root, "src/a.ts", "import './b';\n");
    write(root, "src/b.ts", "export const b = 1;\n");

    const graph = buildRepositoryGraph(root);

    expect(graph.cycles).toEqual([]);
  });

  it("8. excludes node_modules, .git, coverage and dist directories entirely", () => {
    write(root, "node_modules/left-pad/index.js", "module.exports = 1;\n");
    write(root, ".git/HEAD", "ref: refs/heads/main\n");
    write(root, "coverage/lcov.info", "TN:\n");
    write(root, "dist/compiled.js", "module.exports = 1;\n");
    write(root, "src/real.ts", "export const real = 1;\n");

    const graph = buildRepositoryGraph(root);

    const ids = graph.files.map((f) => f.id);
    expect(ids).toEqual(["src/real.ts"]);
  });

  it("9. never reads or reports the contents of a .env file", () => {
    write(root, ".env", "SONAR_TOKEN=should-never-appear\n");
    write(root, "src/real.ts", "export const real = 1;\n");

    const graph = buildRepositoryGraph(root);

    const ids = graph.files.map((f) => f.id);
    expect(ids).not.toContain(".env");
    expect(JSON.stringify(graph)).not.toContain("should-never-appear");
  });

  it("10. produces byte-identical output across two scans of an unchanged tree (deterministic)", () => {
    write(root, "src/a.ts", "import './b';\nimport './c';\n");
    write(root, "src/b.ts", "export const b = 1;\n");
    write(root, "src/c.ts", "export const c = 1;\n");

    const first = buildRepositoryGraph(root);
    const second = buildRepositoryGraph(root);

    expect(JSON.stringify({ ...first, scannedAt: null })).toBe(JSON.stringify({ ...second, scannedAt: null }));
  });

  it("11. rejects a non-existent repository root", () => {
    expect(() => buildRepositoryGraph(join(root, "does-not-exist"))).toThrow(RepositoryRootError);
  });

  it("12. rejects a repository root that is not a directory", () => {
    write(root, "plain-file.txt", "x");
    expect(() => buildRepositoryGraph(join(root, "plain-file.txt"))).toThrow(RepositoryRootError);
  });

  it("13. never produces a module id or edge pointing outside the repository root", () => {
    write(root, "src/a.ts", "import '../../outside';\n");

    const graph = buildRepositoryGraph(root);

    for (const file of graph.files) {
      expect(file.id.startsWith("..")).toBe(false);
    }
    for (const edge of graph.edges) {
      expect(edge.to.startsWith("..")).toBe(false);
    }
    // The traversal-style specifier simply never resolves to anything inside the root.
    expect(graph.unresolvedImports.some((u) => u.specifier === "../../outside")).toBe(true);
  });
});

describe("mapTestsToModules", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-repo-graph-mapping-test-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("maps a test to the real source modules it actually imports", () => {
    write(root, "src/foo.ts", "export const foo = 1;\n");
    write(root, "src/bar.ts", "export const bar = 1;\n");
    write(root, "tests/foo.test.ts", "import { foo } from '../src/foo';\nimport { bar } from '../src/bar';\n");

    const graph = buildRepositoryGraph(root);
    const mapping = mapTestsToModules(graph);

    expect(mapping).toEqual([{ testId: "tests/foo.test.ts", moduleIds: ["src/bar.ts", "src/foo.ts"] }]);
  });

  it("maps a test with zero resolvable imports to an empty module list, never a guess", () => {
    write(root, "src/foo.ts", "export const foo = 1;\n");
    write(root, "tests/unrelated.test.ts", "import { expect } from 'vitest';\n");

    const graph = buildRepositoryGraph(root);
    const mapping = mapTestsToModules(graph);

    expect(mapping).toEqual([{ testId: "tests/unrelated.test.ts", moduleIds: [] }]);
  });
});

describe("findUntestedModules", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "devguard-repo-graph-untested-test-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("identifies a real source module with zero mapped tests as untested", () => {
    write(root, "src/covered.ts", "export const covered = 1;\n");
    write(root, "src/uncovered.ts", "export const uncovered = 1;\n");
    write(root, "tests/covered.test.ts", "import { covered } from '../src/covered';\n");

    const graph = buildRepositoryGraph(root);
    const mapping = mapTestsToModules(graph);
    const untested = findUntestedModules(graph, mapping);

    expect(untested).toEqual(["src/uncovered.ts"]);
  });
});

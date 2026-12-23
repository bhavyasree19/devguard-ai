import { join } from "node:path";
import type { LcovReportSummary } from "../coverage/lcov-report";
import { readLcovReport } from "../coverage/lcov-report";
import type { RepositoryGraph } from "./repository-graph";

/**
 * Deterministic, evidence-based impact computation layered on top of the
 * Codebase Digital Twin. Every fact here — which files a requirement
 * textually mentions, which other modules transitively depend on them,
 * and what real coverage data says — is derived mechanically from the
 * graph or a real coverage report, never from an LLM. An LLM only ever
 * narrates/explains these facts afterward; it is never the source of the
 * facts themselves.
 */

function basenameWithoutExtension(moduleId: string): string {
  const base = moduleId.split("/").pop() ?? moduleId;
  return base.replace(/\.(test|spec)$/, "").replace(/\.[^.]+$/, "");
}

/**
 * A module is "impacted" by the requirement text only when its own
 * filename (sans extension/test suffix) appears as a literal, case-
 * insensitive substring of that text — an explicit textual mention, not a
 * guess. An empty requirement, or one that names no file, legitimately
 * yields an empty result.
 */
export function computeImpactedFiles(graph: RepositoryGraph, requirementText: string): string[] {
  const haystack = requirementText.toLowerCase();
  if (haystack.trim().length === 0) return [];

  const impacted: string[] = [];
  for (const file of graph.files) {
    if (file.kind !== "source" && file.kind !== "test") continue;
    const name = basenameWithoutExtension(file.id);
    if (name.length === 0) continue;
    if (haystack.includes(name.toLowerCase())) impacted.push(file.id);
  }
  return impacted.sort((a, b) => a.localeCompare(b));
}

/**
 * Blast radius: every module that transitively depends on (imports, or
 * imports something that imports, ...) one of `seedFiles`, bounded to
 * `maxDepth` hops along real, resolved dependency edges — never a guess
 * beyond what the graph's own edges actually show.
 */
export function computeImpactedModules(graph: RepositoryGraph, seedFiles: readonly string[], maxDepth = 2): string[] {
  const reverseEdges = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const dependents = reverseEdges.get(edge.to) ?? [];
    dependents.push(edge.from);
    reverseEdges.set(edge.to, dependents);
  }

  const impacted = new Set<string>(seedFiles);
  let frontier = [...seedFiles];
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const moduleId of frontier) {
      for (const dependent of reverseEdges.get(moduleId) ?? []) {
        if (!impacted.has(dependent)) {
          impacted.add(dependent);
          next.push(dependent);
        }
      }
    }
    frontier = next;
  }
  return [...impacted].sort((a, b) => a.localeCompare(b));
}

export interface ModuleCoverage {
  readonly moduleId: string;
  readonly linesFound: number;
  readonly linesHit: number;
  readonly coveragePercent: number;
}

export interface CoverageEvidenceResult {
  readonly available: boolean;
  readonly modules: readonly ModuleCoverage[];
  readonly detail: string;
}

function normalizeLcovPath(path: string): string {
  return path.split("\\").join("/");
}

function toModuleCoverage(summary: LcovReportSummary, graph: RepositoryGraph): ModuleCoverage[] {
  const knownIds = new Set(graph.files.map((file) => file.id));
  const modules: ModuleCoverage[] = [];
  for (const file of summary.files) {
    const normalized = normalizeLcovPath(file.path);
    if (!knownIds.has(normalized)) continue; // never attribute coverage to a file the twin didn't itself discover
    const coveragePercent = file.linesFound === 0 ? 0 : (file.linesHit / file.linesFound) * 100;
    modules.push({
      moduleId: normalized,
      linesFound: file.linesFound,
      linesHit: file.linesHit,
      coveragePercent: Math.round(coveragePercent * 100) / 100,
    });
  }
  return modules.sort((a, b) => a.moduleId.localeCompare(b.moduleId));
}

/**
 * Reads the real `coverage/lcov.info` (same file/format `npm run
 * test:coverage` produces — see Stage 4.7.1) if present. A module absent
 * from that report is never assigned 0% — it is simply absent from
 * `modules`, and callers must treat that as "unknown", not "uncovered".
 */
export async function computeCoverageEvidence(repositoryRoot: string, graph: RepositoryGraph): Promise<CoverageEvidenceResult> {
  const lcovPath = join(repositoryRoot, "coverage", "lcov.info");
  const result = await readLcovReport(lcovPath);
  if (!result.ok) {
    return { available: false, modules: [], detail: result.reason === "missing_file" ? result.detail : `Coverage report was invalid: ${result.detail}` };
  }
  return { available: true, modules: toModuleCoverage(result.summary, graph), detail: "coverage/lcov.info" };
}

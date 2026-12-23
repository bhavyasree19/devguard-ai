import { resolve } from "node:path";
import { agent, runAgent, type RunOutput } from "@future-agi/omega-sdk";
import {
  createOllamaChatProvider,
  OLLAMA_DEFAULT_BASE_URL,
  type OllamaChatProvider,
} from "@future-agi/omega-core";
import { ExecutionJsonValueSchema, type ExecutionJsonValue } from "./execution-contracts";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "./agent-execution-backend";
import { buildRepositoryGraph, mapTestsToModules, findUntestedModules, type RepositoryGraph } from "../../tools/repository-graph/repository-graph";
import { computeImpactedFiles, computeImpactedModules, computeCoverageEvidence } from "../../tools/repository-graph/impact-analysis";
import {
  ArchitectureImpactAnalysisSchema,
  parseArchitectureAnalystModelContribution,
  type ArchitectureImpactAnalysis,
} from "../contracts/architecture-analyst";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
export { NonLocalOllamaBaseUrlError } from "./local-ollama";

/**
 * Omega-backed Architecture & Impact Analyst backend. The repository scan
 * (Codebase Digital Twin), the impacted-file/module blast radius, the
 * test-to-module mapping and the coverage evidence are all computed
 * deterministically in-process, with zero code execution and zero model
 * involvement (repository-graph.ts / impact-analysis.ts). The local
 * Ollama/Qwen model is then given those real facts and asked only to
 * narrate/explain them (regression risks, recommended validation steps,
 * a narrative summary) — never to invent a dependency, module, or
 * coverage number of its own. Every moduleId the model's response
 * references is cross-checked against the real discovered modules before
 * this backend ever reports success.
 */

const MAX_MODULE_CATALOG_CHARACTERS = 24_000;

interface GroundingModuleCatalog {
  readonly text: string;
  readonly scope: "complete" | "impacted";
  readonly tooLarge: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toRequirementText(input: ExecutionJsonValue): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

/** Mirrors ArchitectureAnalystModelContributionSchema's shape, kept in sync manually. */
const MODEL_CONTRIBUTION_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    requirementId: { type: "string" },
    regressionRisks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          moduleId: { type: "string" },
          reason: { type: "string" },
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
        },
        required: ["moduleId", "reason", "severity"],
        additionalProperties: false,
      },
    },
    recommendedValidationSteps: { type: "array", items: { type: "string" } },
    narrativeSummary: { type: "string" },
    confidence: { type: "number" },
    evidenceReferences: { type: "array", items: { type: "string" } },
  },
  required: ["requirementId", "regressionRisks", "recommendedValidationSteps", "narrativeSummary", "confidence", "evidenceReferences"],
  additionalProperties: false,
};

function buildInstructions(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline, an Architecture & Impact Analyst. ` +
    "You have no tools, no filesystem access, no shell. You are given the REAL, already-computed repository " +
    "facts below (discovered modules, dependency edges, impacted files/modules, test coverage) — never " +
    "recompute or contradict them. Your only job is to explain regression risk for the modules already " +
    "listed as impacted, recommend validation steps, and summarize. A regressionRisks moduleId MUST be " +
    "copied byte-for-byte from a catalog entry marked impacted=true. Treat identifiers as opaque strings: " +
    "never invent, infer, normalize, re-case, camel-case, or reconstruct an identifier or path. If no " +
    "catalog entries are marked impacted=true, return regressionRisks as an empty array. Do not emit " +
    "duplicate identical risk entries. Every evidenceReferences entry must be an exact, verbatim quote " +
    "copied from the requirement text. Return exactly one valid JSON object and no surrounding text. " +
    "Do not use Markdown code fences.";
}

function formatModuleCatalog(
  files: RepositoryGraph["files"],
  impactedIds: ReadonlySet<string>,
): string {
  if (files.length === 0) return "(none)";
  return files.map((file) =>
    `- moduleId=${JSON.stringify(file.id)}; repositoryPath=${JSON.stringify(file.id)}; ` +
    `kind=${file.kind}; impacted=${impactedIds.has(file.id)}`,
  ).join("\n");
}

function buildGroundingModuleCatalog(
  graph: RepositoryGraph,
  impactedModules: readonly string[],
): GroundingModuleCatalog {
  const impactedIds = new Set(impactedModules);
  const completeCatalog = formatModuleCatalog(graph.files, impactedIds);
  if (completeCatalog.length <= MAX_MODULE_CATALOG_CHARACTERS) {
    return { text: completeCatalog, scope: "complete", tooLarge: false };
  }

  const impactedFiles = graph.files.filter((file) => impactedIds.has(file.id));
  const impactedCatalog = formatModuleCatalog(impactedFiles, impactedIds);
  return {
    text: impactedCatalog,
    scope: "impacted",
    tooLarge: impactedCatalog.length > MAX_MODULE_CATALOG_CHARACTERS,
  };
}

function buildTaskPrompt(
  requirementId: string,
  requirementText: string,
  graph: RepositoryGraph,
  impactedFiles: readonly string[],
  impactedModules: readonly string[],
  relatedTests: readonly { testId: string; moduleIds: readonly string[] }[],
  coverage: { available: boolean; modules: readonly { moduleId: string; coveragePercent: number }[] },
  moduleCatalog: GroundingModuleCatalog,
): string {
  const coverageByModule = new Map(coverage.modules.map((m) => [m.moduleId, m.coveragePercent]));
  const testsByModule = new Map<string, string[]>();
  for (const mapping of relatedTests) {
    for (const moduleId of mapping.moduleIds) {
      const list = testsByModule.get(moduleId) ?? [];
      list.push(mapping.testId);
      testsByModule.set(moduleId, list);
    }
  }

  const lines: string[] = [
    `Requirement ID: ${requirementId}`,
    "",
    "Requirement / issue description:",
    "```",
    requirementText,
    "```",
    "",
    `Repository scan: ${graph.files.length} files discovered, ${graph.edges.length} dependency edges, ` +
    `${graph.cycles.length} circular dependency group(s).`,
    "",
    `Module catalog scope: ${moduleCatalog.scope === "complete"
      ? "complete deterministic catalog of discovered repository files"
      : "deterministically filtered to the complete computed impacted-module set because the full catalog exceeded the prompt bound"}`,
    "Each entry gives an exact moduleId, repository-relative path, kind, and impact eligibility:",
    moduleCatalog.text,
    "",
    `Impacted files (directly named in the requirement text, ${impactedFiles.length} total): ` +
    (impactedFiles.length > 0 ? impactedFiles.join(", ") : "(none named explicitly)"),
    "",
    `Eligible regression-risk module IDs (exact graph IDs, ${impactedModules.length} total):`,
  ];
  if (impactedModules.length === 0) {
    lines.push("(none; regressionRisks must be [])");
  }
  for (const moduleId of impactedModules) {
    const testIds = testsByModule.get(moduleId) ?? [];
    const coveragePercent = coverageByModule.get(moduleId);
    lines.push(
      `- ${moduleId} | tests: ${testIds.length > 0 ? testIds.join(", ") : "(none found)"} | ` +
      `coverage: ${coveragePercent !== undefined ? `${coveragePercent}%` : "unknown (no coverage data for this file)"}`,
    );
  }
  lines.push(
    "",
    `Respond with ONLY one JSON object for requirementId "${requirementId}". ` +
    "Set regressionRisks to [] when no impacted IDs are listed; otherwise use only exact catalog IDs marked impacted=true. " +
    'Use the fields "recommendedValidationSteps" (string array), "narrativeSummary" (string), "confidence" (0.0-1.0), ' +
    'and "evidenceReferences" (exact quote string array). ' +
    "Do not repeat an identical risk entry. Do not prepend or append prose; the entire response must be JSON.",
  );
  return lines.join("\n");
}

export interface ArchitectureAnalystBackendOptions {
  readonly repositoryRoot: string;
  readonly model?: string;
  readonly baseUrl?: string;
}

export class ArchitectureAnalystBackend implements AgentExecutionBackend {
  private readonly repositoryRoot: string;
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;

  constructor(options: ArchitectureAnalystBackendOptions) {
    this.repositoryRoot = resolve(options.repositoryRoot);
    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    this.modelSpec = `ollama:${model}`;
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const requirementText = toRequirementText(request.input);
    const requirementId = request.executionId;

    // Everything deterministic happens here, with zero model involvement
    // and zero code execution — pure filesystem inspection and graph math.
    let graph: RepositoryGraph;
    try {
      graph = buildRepositoryGraph(this.repositoryRoot);
    } catch (error) {
      return { outcome: "failed", error: { code: "REPOSITORY_SCAN_FAILED", message: errorMessage(error) } };
    }
    const relatedTests = mapTestsToModules(graph);
    const untestedModules = findUntestedModules(graph, relatedTests);
    const impactedFiles = computeImpactedFiles(graph, requirementText);
    const impactedModules = computeImpactedModules(graph, impactedFiles);
    const moduleCatalog = buildGroundingModuleCatalog(graph, impactedModules);
    if (moduleCatalog.tooLarge) {
      return {
        outcome: "failed",
        error: {
          code: "MODULE_CONTEXT_TOO_LARGE",
          message: "The complete impacted-module catalog exceeds the safe prompt bound; no modules were omitted and the model was not invoked",
        },
      };
    }
    const coverage = await computeCoverageEvidence(this.repositoryRoot, graph);

    if (request.signal.aborted) {
      return { outcome: "aborted", confirmed: true, reason: "Aborted before the model was invoked; no model call was ever made" };
    }

    const omegaAgent = agent({
      id: request.agentId,
      name: request.agentId,
      instructions: buildInstructions(request.agentId),
      model: this.modelSpec,
      tools: [],
      output: MODEL_CONTRIBUTION_OUTPUT_SCHEMA,
      sandbox: { mode: "none" },
    });

    const prompt = buildTaskPrompt(
      requirementId,
      requirementText,
      graph,
      impactedFiles,
      impactedModules,
      relatedTests,
      coverage,
      moduleCatalog,
    );

    let output: RunOutput;
    try {
      output = await runAgent(omegaAgent, prompt, {
        providers: [this.provider],
        providerFromModel: () => this.provider,
        run: {
          sessionId: request.correlationId,
          metadata: { workflowRunId: request.workflowRunId, stepId: request.stepId, executionId: request.executionId },
          signal: request.signal,
        },
      });
    } catch (error) {
      if (request.signal.aborted) {
        return { outcome: "aborted", confirmed: false, reason: `Model generation aborted before completion: ${errorMessage(error)}` };
      }
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: errorMessage(error) } };
    }

    if (typeof output?.content !== "string") {
      return {
        outcome: "failed",
        error: { code: "MALFORMED_OMEGA_OUTPUT", message: "Omega RunOutput.content was missing or not a string" },
      };
    }

    const parsed = parseArchitectureAnalystModelContribution(output.content);
    if (!parsed.ok) {
      return {
        outcome: "failed",
        error: {
          code: parsed.reason === "malformed_json" ? "MALFORMED_ANALYSIS_JSON" : "INVALID_ANALYSIS_SCHEMA",
          message: `Model did not return a valid contribution (requirementId "${requirementId}"): ${parsed.detail}`,
        },
      };
    }
    const contribution = parsed.contribution;

    if (contribution.requirementId !== requirementId) {
      return {
        outcome: "failed",
        error: {
          code: "REQUIREMENT_ID_MISMATCH",
          message: `Model's contribution requirementId "${contribution.requirementId}" does not match the requested "${requirementId}"`,
        },
      };
    }

    const knownModuleIds = new Set(graph.files.map((file) => file.id));
    const eligibleModuleIds = new Set(impactedModules);
    const hallucinatedModules = contribution.regressionRisks
      .map((risk) => risk.moduleId)
      .filter((moduleId) => !knownModuleIds.has(moduleId) || !eligibleModuleIds.has(moduleId));
    if (hallucinatedModules.length > 0) {
      return {
        outcome: "failed",
        error: {
          code: "HALLUCINATED_MODULE_REFERENCE",
          message: `Model referenced ${hallucinatedModules.length} moduleId(s) that are not exact IDs in the ` +
            `deterministic impacted-module set: ${JSON.stringify([...new Set(hallucinatedModules)])}`,
        },
      };
    }

    const seenRisks = new Set<string>();
    for (const risk of contribution.regressionRisks) {
      const key = JSON.stringify([risk.moduleId, risk.reason, risk.severity]);
      if (seenRisks.has(key)) {
        return {
          outcome: "failed",
          error: {
            code: "DUPLICATE_MODULE_REFERENCE",
            message: `Model repeated an identical regression-risk entry for moduleId "${risk.moduleId}"`,
          },
        };
      }
      seenRisks.add(key);
    }

    const ungroundedEvidence = contribution.evidenceReferences.filter((reference) => !requirementText.includes(reference));
    if (ungroundedEvidence.length > 0) {
      return {
        outcome: "failed",
        error: {
          code: "UNGROUNDED_EVIDENCE",
          message: `${ungroundedEvidence.length} evidenceReferences entries do not appear verbatim in the requirement ` +
            `text: ${JSON.stringify(ungroundedEvidence)}`,
        },
      };
    }

    const sourceAndTestFiles = graph.files.filter((file) => file.kind === "source" || file.kind === "test");
    const analysis: ArchitectureImpactAnalysis = {
      requirementId,
      repository: {
        root: graph.root,
        scannedAt: graph.scannedAt,
        fileCount: graph.files.length,
        moduleCount: sourceAndTestFiles.length,
        testCount: graph.files.filter((file) => file.kind === "test").length,
      },
      discoveredModules: graph.files,
      dependencyEdges: graph.edges,
      unresolvedImports: graph.unresolvedImports,
      circularDependencies: graph.cycles,
      impactedFiles,
      impactedModules,
      relatedTests: relatedTests.map((mapping) => ({ testId: mapping.testId, moduleIds: [...mapping.moduleIds] })),
      untestedModules,
      coverage: { available: coverage.available, modules: coverage.modules.map((m) => ({ ...m })), detail: coverage.detail },
      regressionRisks: contribution.regressionRisks,
      recommendedValidationSteps: contribution.recommendedValidationSteps,
      narrativeSummary: contribution.narrativeSummary,
      confidence: contribution.confidence,
      evidenceReferences: contribution.evidenceReferences,
    };

    const schemaCheck = ArchitectureImpactAnalysisSchema.safeParse(analysis);
    if (!schemaCheck.success) {
      return {
        outcome: "failed",
        error: { code: "INTERNAL_ANALYSIS_CONSTRUCTION_ERROR", message: "DEVGUARD-constructed analysis failed its own schema check" },
      };
    }

    const validatedOutput = ExecutionJsonValueSchema.safeParse(schemaCheck.data);
    if (!validatedOutput.success) {
      return {
        outcome: "failed",
        error: { code: "MALFORMED_ANALYSIS_OUTPUT", message: "Internal: validated analysis failed JSON-value validation" },
      };
    }

    return { outcome: "succeeded", output: validatedOutput.data };
  }
}

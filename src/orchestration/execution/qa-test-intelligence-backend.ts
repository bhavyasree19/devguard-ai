import { resolve } from "node:path";
import { agent, createOmega } from "@future-agi/omega-sdk";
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
import { buildRepositoryGraph, mapTestsToModules, type RepositoryGraph } from "../../tools/repository-graph/repository-graph";
import { computeImpactedModules, computeCoverageEvidence } from "../../tools/repository-graph/impact-analysis";
import { QaTestRunner, type QaTestRunnerSpawnFn } from "../../tools/test-runner/qa-test-runner";
import {
  QaAnalysisSchema,
  QaTestIntelligenceInputSchema,
  parseQaModelContribution,
  type QaAnalysis,
  type QaTestIntelligenceInput,
} from "../contracts/qa-test-intelligence";
import { assertLocalOllamaBaseUrl } from "./local-ollama";
export { NonLocalOllamaBaseUrlError } from "./local-ollama";

/**
 * Omega-backed QA & Test Intelligence backend. Affected modules, existing
 * test-to-module mappings and real coverage evidence are all computed
 * deterministically (repository-graph.ts / impact-analysis.ts) from the
 * caller-supplied `changedFiles` — never from the model. The local
 * Ollama/Qwen model is given those real facts and asked only to propose
 * new test cases, pick which existing tests are worth running, and
 * narrate risk. Which of its recommended tests actually execute is
 * decided entirely by this backend against a caller-supplied allowlist
 * (`approvedTestIds`) via QaTestRunner — the model can never cause an
 * arbitrary command to run.
 */

const MAX_CONTEXT_EXISTING_TESTS = 50;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseInput(input: ExecutionJsonValue): QaTestIntelligenceInput | null {
  const result = QaTestIntelligenceInputSchema.safeParse(input);
  return result.success ? result.data : null;
}

/** Mirrors QaModelContributionSchema's shape, kept in sync manually. */
const QA_CONTRIBUTION_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    analysisId: { type: "string" },
    proposedTestCases: {
      type: "array",
      items: {
        type: "object",
        properties: {
          testCaseId: { type: "string" },
          title: { type: "string" },
          preconditions: { type: "array", items: { type: "string" } },
          steps: { type: "array", items: { type: "string" } },
          expectedResult: { type: "string" },
          priority: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
          category: { type: "string", enum: ["positive", "negative", "boundary", "edge_case"] },
        },
        required: ["testCaseId", "title", "preconditions", "steps", "expectedResult", "priority", "category"],
        additionalProperties: false,
      },
    },
    recommendedTestsToRun: { type: "array", items: { type: "string" } },
    uncoveredRisks: { type: "array", items: { type: "string" } },
    regressionRisk: {
      type: "object",
      properties: { level: { type: "string", enum: ["critical", "high", "medium", "low"] }, reason: { type: "string" } },
      required: ["level", "reason"],
      additionalProperties: false,
    },
    recommendations: { type: "array", items: { type: "string" } },
    evidenceReferences: { type: "array", items: { type: "string" } },
    confidence: { type: "number" },
  },
  required: ["analysisId", "proposedTestCases", "recommendedTestsToRun", "uncoveredRisks", "regressionRisk", "recommendations", "evidenceReferences", "confidence"],
  additionalProperties: false,
};

function buildInstructions(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline, a QA & Test Intelligence analyst. ` +
    "You have no tools, no filesystem access, no shell, and you can never execute anything yourself. You are " +
    "given REAL, already-computed facts (affected modules, existing tests mapped to them, and real coverage " +
    "data) — never recompute or contradict them. Propose new test cases covering positive, negative, boundary " +
    "and edge-case scenarios for gaps you see, and list which of the EXISTING tests given to you are most " +
    "worth running. Every entry in \"recommendedTestsToRun\" MUST be copied exactly from the existing test " +
    "list you were given — never invent a test file that is not in that list. Every entry in " +
    "\"evidenceReferences\" must be an exact, verbatim quote from the text you were given. Return exactly " +
    "one valid JSON object and no surrounding text. Do not use Markdown code fences. Do not prepend or " +
    "append prose; the entire response must be JSON.";
}

function buildTaskPrompt(
  analysisId: string,
  requirementReferences: readonly string[],
  context: string | undefined,
  changedFiles: readonly string[],
  affectedModules: readonly string[],
  existingTests: readonly { testId: string; moduleIds: readonly string[] }[],
  coverage: { available: boolean; modules: readonly { moduleId: string; coveragePercent: number }[] },
): string {
  const boundedTests = existingTests.slice(0, MAX_CONTEXT_EXISTING_TESTS);
  const coverageByModule = new Map(coverage.modules.map((m) => [m.moduleId, m.coveragePercent]));

  const lines: string[] = [
    `Analysis ID: ${analysisId}`,
    `Requirement references: ${requirementReferences.length > 0 ? requirementReferences.join(", ") : "(none supplied)"}`,
  ];
  if (context) lines.push("", "Additional context:", context);

  lines.push(
    "",
    `Changed files (${changedFiles.length}): ${changedFiles.join(", ")}`,
    "",
    `Affected modules (changed files plus their dependents, ${affectedModules.length} total):`,
    ...affectedModules.map((moduleId) => `- ${moduleId} | coverage: ${coverageByModule.has(moduleId) ? `${coverageByModule.get(moduleId)}%` : "unknown"}`),
    "",
    `Existing tests already mapped to these modules (${existingTests.length} total` +
    (existingTests.length > boundedTests.length ? `, showing first ${boundedTests.length}` : "") + "):",
    ...boundedTests.map((t) => `- ${t.testId} (covers: ${t.moduleIds.join(", ") || "none"})`),
    "",
    `Respond with ONLY a JSON object: {"analysisId": "${analysisId}", "proposedTestCases": [{"testCaseId": ` +
    '"...", "title": "...", "preconditions": ["..."], "steps": ["..."], "expectedResult": "...", "priority": ' +
    '"P0|P1|P2|P3", "category": "positive|negative|boundary|edge_case"}], "recommendedTestsToRun": ' +
    '["<copied exactly from the existing tests list above>"], "uncoveredRisks": ["..."], "regressionRisk": ' +
    '{"level": "critical|high|medium|low", "reason": "..."}, "recommendations": ["..."], "evidenceReferences": ' +
    '["exact quotes from the text above"], "confidence": 0.0-1.0}. No text outside the JSON object.',
  );
  return lines.join("\n");
}

export interface QaTestIntelligenceBackendOptions {
  readonly repositoryRoot: string;
  /** The ONLY test files QaTestRunner will ever actually execute, regardless of what the model recommends. */
  readonly approvedTestIds: readonly string[];
  readonly model?: string;
  readonly baseUrl?: string;
  readonly testRunnerSpawnFn?: QaTestRunnerSpawnFn;
  readonly testTimeoutMs?: number;
}

export class QaTestIntelligenceBackend implements AgentExecutionBackend {
  private readonly repositoryRoot: string;
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;
  private readonly testRunner: QaTestRunner;

  constructor(options: QaTestIntelligenceBackendOptions) {
    this.repositoryRoot = resolve(options.repositoryRoot);
    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    this.modelSpec = `ollama:${model}`;
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });
    this.testRunner = new QaTestRunner({
      repositoryRoot: this.repositoryRoot,
      approvedTestIds: options.approvedTestIds,
      spawnFn: options.testRunnerSpawnFn,
      timeoutMs: options.testTimeoutMs,
    });
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const analysisId = request.executionId;
    const input = parseInput(request.input);
    if (!input) {
      return { outcome: "failed", error: { code: "INVALID_INPUT", message: "Input must be an object with requirementReferences and changedFiles string arrays" } };
    }

    let graph: RepositoryGraph;
    try {
      graph = buildRepositoryGraph(this.repositoryRoot);
    } catch (error) {
      return { outcome: "failed", error: { code: "REPOSITORY_SCAN_FAILED", message: errorMessage(error) } };
    }

    const knownFileIds = new Set(graph.files.map((f) => f.id));
    const unknownChangedFiles = input.changedFiles.filter((f) => !knownFileIds.has(f));
    if (unknownChangedFiles.length > 0) {
      return {
        outcome: "failed",
        error: { code: "UNKNOWN_CHANGED_FILE", message: `changedFiles referenced file(s) not present in the repository: ${JSON.stringify(unknownChangedFiles)}` },
      };
    }

    const affectedModules = computeImpactedModules(graph, input.changedFiles);
    const affectedModuleSet = new Set(affectedModules);
    const allTestMappings = mapTestsToModules(graph);
    const existingTests = allTestMappings.filter((mapping) => mapping.moduleIds.some((id) => affectedModuleSet.has(id)));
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
      output: QA_CONTRIBUTION_OUTPUT_SCHEMA,
      sandbox: { mode: "none" },
    });

    const prompt = buildTaskPrompt(analysisId, input.requirementReferences, input.context, input.changedFiles, affectedModules, existingTests, coverage);

    try {
      const omegaApp = createOmega({ providers: [this.provider], agents: [omegaAgent] });
      const structured = await omegaApp.runJson(prompt, {
        output: QA_CONTRIBUTION_OUTPUT_SCHEMA,
        maxRepairs: 1,
        sessionId: request.correlationId,
        metadata: { workflowRunId: request.workflowRunId, stepId: request.stepId, executionId: request.executionId },
        signal: request.signal,
      });
      const parsed = parseQaModelContribution(JSON.stringify(structured.json));
      if (!parsed.ok) {
        return {
          outcome: "failed",
          error: {
            code: parsed.reason === "malformed_json" ? "MALFORMED_ANALYSIS_JSON" : "INVALID_ANALYSIS_SCHEMA",
            message: `Model did not return a valid contribution (analysisId "${analysisId}"): ${parsed.detail}`,
          },
        };
      }
      const contribution = parsed.contribution;

      if (contribution.analysisId !== analysisId) {
        return {
          outcome: "failed",
          error: { code: "ANALYSIS_ID_MISMATCH", message: `Model's contribution analysisId "${contribution.analysisId}" does not match the requested "${analysisId}"` },
        };
      }

      const knownTestIds = new Set(existingTests.map((t) => t.testId));
      const hallucinatedTests = contribution.recommendedTestsToRun.filter((testId) => !knownTestIds.has(testId));
      if (hallucinatedTests.length > 0) {
        return {
          outcome: "failed",
          error: { code: "HALLUCINATED_TEST_REFERENCE", message: `Model recommended ${hallucinatedTests.length} test(s) not in the real existing tests list: ${JSON.stringify(hallucinatedTests)}` },
        };
      }

      const combinedInputText = [input.requirementReferences.join("\n"), input.context ?? "", prompt].join("\n");
      const ungroundedEvidence = contribution.evidenceReferences.filter((ref) => !combinedInputText.includes(ref));
      if (ungroundedEvidence.length > 0) {
        return {
          outcome: "failed",
          error: { code: "UNGROUNDED_EVIDENCE", message: `${ungroundedEvidence.length} evidenceReferences entries do not appear verbatim in the supplied text: ${JSON.stringify(ungroundedEvidence)}` },
        };
      }

      // Real, controlled execution — only ever against the caller-approved allowlist, never the model's raw say-so.
      const executionRun = await this.testRunner.runApprovedTests(contribution.recommendedTestsToRun, request.signal);

      const analysis: QaAnalysis = {
        analysisId,
        requirementReferences: [...input.requirementReferences],
        changedFiles: [...input.changedFiles],
        affectedModules,
        existingTestReferences: existingTests.map((t) => ({ testId: t.testId, moduleIds: [...t.moduleIds] })),
        proposedTestCases: contribution.proposedTestCases,
        coverageEvidence: { available: coverage.available, modules: coverage.modules.map((m) => ({ ...m })), detail: coverage.detail },
        executionResults: executionRun.results.map((r) => ({ ...r, cases: r.cases.map((c) => ({ ...c })) })),
        uncoveredRisks: contribution.uncoveredRisks,
        regressionRisk: contribution.regressionRisk,
        recommendations: contribution.recommendations,
        evidenceReferences: contribution.evidenceReferences,
        confidence: contribution.confidence,
      };

      const schemaCheck = QaAnalysisSchema.safeParse(analysis);
      if (!schemaCheck.success) {
        return {
          outcome: "failed",
          error: { code: "INTERNAL_ANALYSIS_CONSTRUCTION_ERROR", message: `DEVGUARD-constructed analysis failed its own schema check: ${schemaCheck.error.issues.map((i) => i.message).join("; ")}` },
        };
      }

      const validatedOutput = ExecutionJsonValueSchema.safeParse(schemaCheck.data);
      if (!validatedOutput.success) {
        return { outcome: "failed", error: { code: "MALFORMED_ANALYSIS_OUTPUT", message: "Internal: validated analysis failed JSON-value validation" } };
      }

      return { outcome: "succeeded", output: validatedOutput.data };
    } catch (error) {
      if (request.signal.aborted) {
        return { outcome: "aborted", confirmed: false, reason: `Model generation aborted before completion: ${errorMessage(error)}` };
      }
      return { outcome: "failed", error: { code: "OMEGA_PROVIDER_ERROR", message: errorMessage(error) } };
    }
  }
}

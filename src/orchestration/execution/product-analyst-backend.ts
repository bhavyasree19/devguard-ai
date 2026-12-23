import { agent, runAgent, type RunOutput } from "@future-agi/omega-sdk";
import {
  createOllamaChatProvider,
  OLLAMA_DEFAULT_BASE_URL,
  type OllamaChatProvider,
} from "@future-agi/omega-core";
import { ExecutionJsonValueSchema, type ExecutionJsonValue } from "./execution-contracts";
import { assertLocalOllamaBaseUrl, NonLocalOllamaBaseUrlError } from "./local-ollama";
export { NonLocalOllamaBaseUrlError } from "./local-ollama";
import type {
  AgentExecutionBackend,
  AgentExecutionBackendRequest,
  AgentExecutionBackendResult,
} from "./agent-execution-backend";
import { parseProductAnalystAnalysis, verifyEvidenceGrounding } from "../contracts/product-analyst";

/**
 * Omega-backed Product Analyst backend: given a free-text requirement or
 * issue description, asks the local Ollama/Qwen model for a strictly
 * structured analysis (ProductAnalystAnalysisSchema), then independently
 * verifies the model's own cited evidence actually appears verbatim in
 * the source text before ever reporting success. No tools, no filesystem
 * access, no sandbox beyond "none" — this agent only ever reasons over
 * the text it was given.
 */

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toRequirementText(input: ExecutionJsonValue): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

/** Mirrors ProductAnalystAnalysisSchema's shape, kept in sync manually (same convention as every prior Omega output-schema backend). */
const PRODUCT_ANALYST_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    requirementId: { type: "string" },
    summary: { type: "string" },
    functionalRequirements: { type: "array", items: { type: "string" } },
    nonFunctionalRequirements: { type: "array", items: { type: "string" } },
    acceptanceCriteria: { type: "array", items: { type: "string" } },
    ambiguities: { type: "array", items: { type: "string" } },
    assumptions: { type: "array", items: { type: "string" } },
    priority: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
    severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
    dependencies: { type: "array", items: { type: "string" } },
    risks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["security", "reliability", "usability", "other"] },
          description: { type: "string" },
        },
        required: ["category", "description"],
        additionalProperties: false,
      },
    },
    confidence: { type: "number" },
    evidenceReferences: { type: "array", items: { type: "string" } },
  },
  required: [
    "requirementId", "summary", "functionalRequirements", "nonFunctionalRequirements",
    "acceptanceCriteria", "ambiguities", "assumptions", "priority", "severity",
    "dependencies", "risks", "confidence", "evidenceReferences",
  ],
  additionalProperties: false,
};

function buildInstructions(agentId: string): string {
  return `You are the "${agentId}" agent in the DEVGUARD AI pipeline, a Product Analyst. ` +
    "You have no tools, no filesystem access, no shell. Analyze only the requirement text you are given. " +
    "Identify functional and non-functional requirements, write measurable acceptance criteria, assign a " +
    "priority (P0/P1/P2/P3) and severity (critical/high/medium/low), and list dependencies, assumptions and " +
    "risks (security, reliability, usability). If information is missing or unclear, list it under " +
    "\"ambiguities\" — never invent a requirement, acceptance criterion, or fact that is not actually " +
    "present in or directly implied by the text. Every entry in \"evidenceReferences\" must be an exact, " +
    "verbatim quote copied from the requirement text — not a paraphrase. Return exactly one valid JSON " +
    "object and no surrounding text. Do not use Markdown code fences.";
}

function buildTaskPrompt(requirementId: string, requirementText: string): string {
  return [
    `Requirement ID: ${requirementId}`,
    "",
    "Requirement / issue description:",
    "```",
    requirementText,
    "```",
    "",
    `Respond with ONLY a JSON object matching this shape: {"requirementId": "${requirementId}", ` +
    '"summary": "...", "functionalRequirements": ["..."], "nonFunctionalRequirements": ["..."], ' +
    '"acceptanceCriteria": ["..."], "ambiguities": ["..."], "assumptions": ["..."], "priority": "P0|P1|P2|P3", ' +
    '"severity": "critical|high|medium|low", "dependencies": ["..."], ' +
    '"risks": [{"category": "security|reliability|usability|other", "description": "..."}], ' +
    '"confidence": 0.0-1.0, "evidenceReferences": ["exact quotes from the text above"]}. ' +
    "Return exactly one valid JSON object and no surrounding text. Do not use Markdown code fences.",
  ].join("\n");
}

export interface ProductAnalystBackendOptions {
  readonly model?: string;
  readonly baseUrl?: string;
}

export class ProductAnalystBackend implements AgentExecutionBackend {
  private readonly provider: OllamaChatProvider;
  private readonly modelSpec: string;

  constructor(options: ProductAnalystBackendOptions = {}) {
    const model = options.model ?? "qwen2.5-coder:7b";
    const baseUrl = options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
    assertLocalOllamaBaseUrl(baseUrl);
    this.modelSpec = `ollama:${model}`;
    this.provider = createOllamaChatProvider({ model, baseUrl, id: this.modelSpec });
  }

  async execute(request: AgentExecutionBackendRequest): Promise<AgentExecutionBackendResult> {
    const requirementText = toRequirementText(request.input);
    const requirementId = request.executionId;

    const omegaAgent = agent({
      id: request.agentId,
      name: request.agentId,
      instructions: buildInstructions(request.agentId),
      model: this.modelSpec,
      tools: [],
      output: PRODUCT_ANALYST_OUTPUT_SCHEMA,
      sandbox: { mode: "none" },
    });

    let output: RunOutput;
    try {
      output = await runAgent(omegaAgent, buildTaskPrompt(requirementId, requirementText), {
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

    const parsed = parseProductAnalystAnalysis(output.content);
    if (!parsed.ok) {
      return {
        outcome: "failed",
        error: {
          code: parsed.reason === "malformed_json" ? "MALFORMED_ANALYSIS_JSON" : "INVALID_ANALYSIS_SCHEMA",
          message: `Model did not return a valid ProductAnalystAnalysis (requirementId "${requirementId}"): ${parsed.detail}`,
        },
      };
    }

    if (parsed.analysis.requirementId !== requirementId) {
      return {
        outcome: "failed",
        error: {
          code: "REQUIREMENT_ID_MISMATCH",
          message: `Model's analysis requirementId "${parsed.analysis.requirementId}" does not match the requested "${requirementId}"`,
        },
      };
    }

    const grounding = verifyEvidenceGrounding(parsed.analysis, requirementText);
    if (!grounding.ok) {
      return {
        outcome: "failed",
        error: { code: "UNGROUNDED_EVIDENCE", message: `${grounding.detail}: ${JSON.stringify(grounding.invalidReferences)}` },
      };
    }

    const validatedOutput = ExecutionJsonValueSchema.safeParse(parsed.analysis);
    if (!validatedOutput.success) {
      return {
        outcome: "failed",
        error: { code: "MALFORMED_ANALYSIS_OUTPUT", message: "Internal: validated analysis failed JSON-value validation" },
      };
    }

    return { outcome: "succeeded", output: validatedOutput.data };
  }
}

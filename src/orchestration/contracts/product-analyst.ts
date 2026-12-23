import { z } from "zod";
import { extractStructuredJsonObject } from "./structured-json";

/**
 * Strict output contract for the Product Analyst agent. The model is
 * asked to analyze a supplied requirement/issue description; this
 * contract is DEVGUARD's own validation of that response, never Omega's
 * or the provider's native structured-output enforcement (established
 * project convention — see Stage 4.4/4.5/4.6's reports on why that's
 * unreliable for this model+tool combination).
 */

export const PriorityLevelSchema = z.enum(["P0", "P1", "P2", "P3"]);
export type PriorityLevel = z.infer<typeof PriorityLevelSchema>;

export const SeverityLevelSchema = z.enum(["critical", "high", "medium", "low"]);
export type SeverityLevel = z.infer<typeof SeverityLevelSchema>;

export const RiskCategorySchema = z.enum(["security", "reliability", "usability", "other"]);
export type RiskCategory = z.infer<typeof RiskCategorySchema>;

export const ProductAnalystRiskSchema = z
  .object({
    category: RiskCategorySchema,
    description: z.string().trim().min(1).max(2000),
  })
  .strict();
export type ProductAnalystRisk = z.infer<typeof ProductAnalystRiskSchema>;

const MAX_LIST_ITEMS = 50;
const MAX_ITEM_LENGTH = 1000;
const listOf = (max = MAX_LIST_ITEMS) => z.array(z.string().trim().min(1).max(MAX_ITEM_LENGTH)).max(max);

export const ProductAnalystAnalysisSchema = z
  .object({
    requirementId: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(4000),
    functionalRequirements: listOf(),
    nonFunctionalRequirements: listOf(),
    acceptanceCriteria: listOf(),
    /** Explicitly named gaps/unclear points — the model must list these rather than silently inventing an answer. */
    ambiguities: listOf(),
    assumptions: listOf(),
    priority: PriorityLevelSchema,
    severity: SeverityLevelSchema,
    dependencies: listOf(),
    risks: z.array(ProductAnalystRiskSchema).max(MAX_LIST_ITEMS),
    confidence: z.number().min(0).max(1),
    /** Verbatim excerpts from the original requirement text — cross-checked by the backend, never trusted as-is. */
    evidenceReferences: listOf(),
  })
  .strict();
export type ProductAnalystAnalysis = z.infer<typeof ProductAnalystAnalysisSchema>;

export interface ParseProductAnalystFailure {
  readonly ok: false;
  readonly reason: "malformed_json" | "schema_invalid";
  readonly detail: string;
}
export interface ParseProductAnalystSuccess {
  readonly ok: true;
  readonly analysis: ProductAnalystAnalysis;
}
export type ParseProductAnalystResult = ParseProductAnalystSuccess | ParseProductAnalystFailure;

/** Parses and validates a plain or single Markdown-fenced JSON object reply. */
export function parseProductAnalystAnalysis(rawText: string): ParseProductAnalystResult {
  const extracted = extractStructuredJsonObject(rawText);
  if (!extracted.ok) {
    return { ok: false, reason: "malformed_json", detail: extracted.detail };
  }
  const result = ProductAnalystAnalysisSchema.safeParse(extracted.value);
  if (!result.success) {
    return { ok: false, reason: "schema_invalid", detail: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  return { ok: true, analysis: result.data };
}

export interface GroundingFailure {
  readonly ok: false;
  readonly reason: "ungrounded_evidence";
  readonly detail: string;
  readonly invalidReferences: readonly string[];
}
export interface GroundingSuccess {
  readonly ok: true;
}

/**
 * Anti-hallucination check: every `evidenceReferences` entry must be a
 * verbatim substring of the original requirement text actually supplied
 * to the model. This is the one part of "do not invent facts" that can be
 * mechanically verified rather than merely requested — a reference that
 * doesn't literally appear in the source text is, by definition, invented.
 */
export function verifyEvidenceGrounding(
  analysis: ProductAnalystAnalysis,
  originalRequirementText: string,
): GroundingSuccess | GroundingFailure {
  const invalidReferences = analysis.evidenceReferences.filter(
    (reference) => !originalRequirementText.includes(reference),
  );
  if (invalidReferences.length > 0) {
    return {
      ok: false,
      reason: "ungrounded_evidence",
      detail: `${invalidReferences.length} evidenceReferences entr${invalidReferences.length === 1 ? "y" : "ies"} ` +
        "do not appear verbatim in the original requirement text",
      invalidReferences,
    };
  }
  return { ok: true };
}

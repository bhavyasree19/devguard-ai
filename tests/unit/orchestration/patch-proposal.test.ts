import { describe, expect, it } from "vitest";
import { parsePatchProposal, PatchProposalSchema } from "../../../src/orchestration/execution/patch-proposal";

function validProposal(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "TASK-1",
    filesChanged: ["notes.txt"],
    diff: "--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new",
    explanation: "Updated notes.txt.",
    assumptions: [],
    risks: [],
    ...overrides,
  };
}

describe("PatchProposalSchema / parsePatchProposal", () => {
  it("accepts a valid proposal", () => {
    const result = PatchProposalSchema.safeParse(validProposal());
    expect(result.success).toBe(true);
  });

  it("parsePatchProposal accepts valid JSON text", () => {
    const result = parsePatchProposal(JSON.stringify(validProposal()));
    expect(result.ok).toBe(true);
  });

  it("rejects malformed (non-JSON) text", () => {
    const result = parsePatchProposal("not json at all");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("malformed_json");
  });

  it("rejects an empty taskId", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ taskId: "" }));
    expect(result.success).toBe(false);
  });

  it("rejects an empty diff", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ diff: "" }));
    expect(result.success).toBe(false);
  });

  it("rejects an empty filesChanged array", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ filesChanged: [] }));
    expect(result.success).toBe(false);
  });

  it("rejects duplicate file paths in filesChanged", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ filesChanged: ["a.txt", "a.txt"] }));
    expect(result.success).toBe(false);
  });

  it("rejects unknown/extra top-level fields", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ extraField: "not allowed" }));
    expect(result.success).toBe(false);
  });

  it("rejects an oversized taskId", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ taskId: "x".repeat(201) }));
    expect(result.success).toBe(false);
  });

  it("rejects an oversized diff", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ diff: "x".repeat(1_000_001) }));
    expect(result.success).toBe(false);
  });

  it("rejects an oversized explanation", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ explanation: "x".repeat(10_001) }));
    expect(result.success).toBe(false);
  });

  it("rejects an oversized filesChanged array", () => {
    const result = PatchProposalSchema.safeParse(
      validProposal({ filesChanged: Array.from({ length: 51 }, (_, i) => `file${i}.txt`) }),
    );
    expect(result.success).toBe(false);
  });

  it("rejects a non-string entry in filesChanged (invalid file path)", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ filesChanged: [42] }));
    expect(result.success).toBe(false);
  });

  it("rejects a missing required field", () => {
    const proposal = validProposal() as Record<string, unknown>;
    delete proposal.explanation;
    const result = PatchProposalSchema.safeParse(proposal);
    expect(result.success).toBe(false);
  });

  it("accepts empty assumptions/risks arrays", () => {
    const result = PatchProposalSchema.safeParse(validProposal({ assumptions: [], risks: [] }));
    expect(result.success).toBe(true);
  });

  it("parsePatchProposal surfaces schema_invalid for a schema violation", () => {
    const result = parsePatchProposal(JSON.stringify(validProposal({ taskId: "" })));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("schema_invalid");
  });
});

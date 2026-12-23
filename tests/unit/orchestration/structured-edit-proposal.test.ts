import { describe, expect, it } from "vitest";
import { parseStructuredEditProposal } from "../../../src/orchestration/execution/structured-edit-proposal";

function validProposal(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "exec-1",
    edits: [{ path: "src/app.js", operation: "replace", oldText: "old", newText: "new" }],
    explanation: "Update the implementation.",
    ...overrides,
  };
}

describe("parseStructuredEditProposal", () => {
  it("accepts a plain JSON object", () => {
    expect(parseStructuredEditProposal(JSON.stringify(validProposal()))).toMatchObject({
      ok: true,
      proposal: validProposal(),
    });
  });

  it("accepts one complete JSON-labeled fence", () => {
    const json = JSON.stringify(validProposal());
    expect(parseStructuredEditProposal(`\`\`\`json\n${json}\n\`\`\``)).toMatchObject({
      ok: true,
      proposal: validProposal(),
    });
  });

  it.each([
    ["leading prose", `Proposal:\n${JSON.stringify(validProposal())}`],
    ["multiple JSON objects", `${JSON.stringify(validProposal())}\n${JSON.stringify(validProposal())}`],
    ["invalid JSON", "```json\n{invalid}\n```"],
  ])("rejects %s", (_description, response) => {
    expect(parseStructuredEditProposal(response)).toMatchObject({
      ok: false,
      reason: "malformed_json",
    });
  });

  it("rejects schema-invalid content inside a valid fence", () => {
    const response = `\`\`\`json\n${JSON.stringify(validProposal({ unexpected: true }))}\n\`\`\``;
    expect(parseStructuredEditProposal(response)).toMatchObject({
      ok: false,
      reason: "schema_invalid",
    });
  });
});

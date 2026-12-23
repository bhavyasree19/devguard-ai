import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateStructuredEditProposal } from "../../../src/orchestration/execution/structured-edit-validator";
import type { StructuredEditProposal } from "../../../src/orchestration/execution/structured-edit-proposal";

function makeProposal(overrides: Partial<StructuredEditProposal> = {}): StructuredEditProposal {
  return {
    taskId: "TASK-1",
    edits: [{ path: "existing.txt", operation: "replace", oldText: "old", newText: "new" }],
    explanation: "Fixed it.",
    ...overrides,
  };
}

describe("validateStructuredEditProposal", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-structured-edit-validator-"));
    workspaceRoot = join(temporaryDirectory, "workspace");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, "existing.txt"), "line1\nold\nline3\n", "utf8");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("accepts a valid single-edit proposal", () => {
    const result = validateStructuredEditProposal(makeProposal(), {
      workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.files).toEqual([{ path: "existing.txt", originalContent: "line1\nold\nline3\n", oldText: "old", newText: "new" }]);
  });

  it("accepts a valid multi-edit proposal across different files", () => {
    writeFileSync(join(workspaceRoot, "existing2.txt"), "foo\nbar\n", "utf8");
    const proposal = makeProposal({
      edits: [
        { path: "existing.txt", operation: "replace", oldText: "old", newText: "new" },
        { path: "existing2.txt", operation: "replace", oldText: "bar", newText: "baz" },
      ],
    });
    const result = validateStructuredEditProposal(proposal, {
      workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt", "existing2.txt"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.files).toHaveLength(2);
  });

  it("rejects a task ID mismatch", () => {
    const result = validateStructuredEditProposal(makeProposal({ taskId: "WRONG" }), {
      workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("task_id_mismatch");
  });

  it("rejects missing oldText (no occurrence in the real file)", () => {
    const proposal = makeProposal({ edits: [{ path: "existing.txt", operation: "replace", oldText: "nope-not-here", newText: "x" }] });
    const result = validateStructuredEditProposal(proposal, { workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("missing_old_text_match");
  });

  it("rejects ambiguous oldText (multiple occurrences)", () => {
    writeFileSync(join(workspaceRoot, "existing.txt"), "old\nold\n", "utf8");
    const result = validateStructuredEditProposal(makeProposal(), { workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("ambiguous_old_text_match");
  });

  it("rejects an unauthorized (out-of-scope) path", () => {
    const result = validateStructuredEditProposal(makeProposal(), { workspaceRoot, taskId: "TASK-1", approvedPaths: ["other.txt"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("out_of_scope");
  });

  it("rejects a protected path", () => {
    writeFileSync(join(workspaceRoot, "package.json"), "{\"old\":1}\n", "utf8");
    const proposal = makeProposal({ edits: [{ path: "package.json", operation: "replace", oldText: "old", newText: "new" }] });
    const result = validateStructuredEditProposal(proposal, { workspaceRoot, taskId: "TASK-1", approvedPaths: ["package.json"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("protected_path");
  });

  it("rejects an edit targeting a file that does not exist", () => {
    const proposal = makeProposal({ edits: [{ path: "does-not-exist.txt", operation: "replace", oldText: "old", newText: "new" }] });
    const result = validateStructuredEditProposal(proposal, { workspaceRoot, taskId: "TASK-1", approvedPaths: ["does-not-exist.txt"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("not_found");
  });

  it("rejects a no-op edit (identical oldText and newText)", () => {
    const proposal = makeProposal({ edits: [{ path: "existing.txt", operation: "replace", oldText: "old", newText: "old" }] });
    const result = validateStructuredEditProposal(proposal, { workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("no_op_edit");
  });

  it("rejects excessive edit count", () => {
    writeFileSync(join(workspaceRoot, "existing2.txt"), "bar\n", "utf8");
    const proposal = makeProposal({
      edits: [
        { path: "existing.txt", operation: "replace", oldText: "old", newText: "new" },
        { path: "existing2.txt", operation: "replace", oldText: "bar", newText: "baz" },
      ],
    });
    const result = validateStructuredEditProposal(proposal, {
      workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt", "existing2.txt"], maxEdits: 1,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("excessive_edit_count");
  });

  it("rejects oversized content", () => {
    const proposal = makeProposal({ edits: [{ path: "existing.txt", operation: "replace", oldText: "old", newText: "x".repeat(100) }] });
    const result = validateStructuredEditProposal(proposal, {
      workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt"], maxTextBytes: 10,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("oversized_content");
  });

  it("is side-effect free: the workspace is byte-identical before and after validation", () => {
    const before = readFileSync(join(workspaceRoot, "existing.txt"), "utf8");
    validateStructuredEditProposal(makeProposal(), { workspaceRoot, taskId: "TASK-1", approvedPaths: ["existing.txt"] });
    const after = readFileSync(join(workspaceRoot, "existing.txt"), "utf8");
    expect(after).toBe(before);
  });
});

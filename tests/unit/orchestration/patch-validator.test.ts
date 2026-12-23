import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePatch } from "../../../src/orchestration/execution/patch-validator";
import type { PatchProposal } from "../../../src/orchestration/execution/patch-proposal";

function makeProposal(overrides: Partial<PatchProposal> = {}): PatchProposal {
  return {
    taskId: "TASK-1",
    filesChanged: ["existing.txt"],
    diff: ["--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-old", "+new"].join("\n"),
    explanation: "Updated existing.txt.",
    assumptions: [],
    risks: [],
    ...overrides,
  };
}

describe("validatePatch", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-patch-validator-"));
    workspaceRoot = join(temporaryDirectory, "workspace");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, "existing.txt"), "old\n", "utf8");
    writeFileSync(join(workspaceRoot, "existing2.txt"), "old2\n", "utf8");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("accepts a valid single-file modification patch", () => {
    const result = validatePatch(makeProposal(), { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.touchedFiles).toEqual(["existing.txt"]);
  });

  it("accepts a valid multi-file modification patch", () => {
    const proposal = makeProposal({
      filesChanged: ["existing.txt", "existing2.txt"],
      diff: [
        "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-old", "+new",
        "--- a/existing2.txt", "+++ b/existing2.txt", "@@ -1 +1 @@", "-old2", "+new2",
      ].join("\n"),
    });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(true);
  });

  it("accepts a valid file-creation patch", () => {
    const proposal = makeProposal({
      filesChanged: ["brand-new.txt"],
      diff: ["--- /dev/null", "+++ b/brand-new.txt", "@@ -0,0 +1 @@", "+hello"].join("\n"),
    });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(true);
  });

  it("accepts a valid file-deletion patch", () => {
    const proposal = makeProposal({
      filesChanged: ["existing.txt"],
      diff: ["--- a/existing.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-old"].join("\n"),
    });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(true);
  });

  it("rejects a task ID mismatch", () => {
    const result = validatePatch(makeProposal({ taskId: "TASK-OTHER" }), { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("task_id_mismatch");
  });

  it("rejects an oversized patch", () => {
    const result = validatePatch(makeProposal(), { workspaceRoot, taskId: "TASK-1", maxPatchBytes: 10 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("oversized_patch");
  });

  it("rejects excessive file count", () => {
    const proposal = makeProposal({
      filesChanged: ["existing.txt", "existing2.txt"],
      diff: [
        "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-old", "+new",
        "--- a/existing2.txt", "+++ b/existing2.txt", "@@ -1 +1 @@", "-old2", "+new2",
      ].join("\n"),
    });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1", maxFilesChanged: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("excessive_file_count");
  });

  it("rejects when the diff touches a path not declared in filesChanged", () => {
    const proposal = makeProposal({ filesChanged: ["some-other-name.txt"] });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("files_changed_mismatch");
  });

  it("rejects when filesChanged declares a path the diff never touches", () => {
    const proposal = makeProposal({ filesChanged: ["existing.txt", "existing2.txt"] });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("files_changed_mismatch");
  });

  it("rejects a patch touching a protected path", () => {
    writeFileSync(join(workspaceRoot, "package.json"), "{}\n", "utf8");
    const proposal = makeProposal({
      filesChanged: ["package.json"],
      diff: ["--- a/package.json", "+++ b/package.json", "@@ -1 +1 @@", "-{}", "+{\"x\":1}"].join("\n"),
    });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("protected_path");
  });

  it("rejects a patch outside the explicitly approved task scope", () => {
    const result = validatePatch(makeProposal(), {
      workspaceRoot, taskId: "TASK-1", approvedPaths: ["some-other-file.txt"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("out_of_scope");
  });

  it("rejects a patch modifying a file that does not actually exist in the workspace", () => {
    const proposal = makeProposal({
      filesChanged: ["phantom.txt"],
      diff: ["--- a/phantom.txt", "+++ b/phantom.txt", "@@ -1 +1 @@", "-old", "+new"].join("\n"),
    });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("not_found");
  });

  it("propagates a diff-parser failure reason (e.g. binary_patch)", () => {
    const proposal = makeProposal({ diff: "Binary files a/existing.txt and b/existing.txt differ" });
    const result = validatePatch(proposal, { workspaceRoot, taskId: "TASK-1" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("binary_patch");
  });

  it("is side-effect free: the workspace is byte-identical before and after validation", () => {
    const before = readFileSync(join(workspaceRoot, "existing.txt"), "utf8");
    validatePatch(makeProposal(), { workspaceRoot, taskId: "TASK-1" });
    const after = readFileSync(join(workspaceRoot, "existing.txt"), "utf8");
    expect(after).toBe(before);
  });
});

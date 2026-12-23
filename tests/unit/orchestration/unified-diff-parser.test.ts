import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../../../src/orchestration/execution/unified-diff-parser";

function expectFailure(diff: string, reason: string) {
  const result = parseUnifiedDiff(diff);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("unreachable");
  expect(result.reason).toBe(reason);
}

describe("parseUnifiedDiff", () => {
  it("parses a valid single-file modification", () => {
    const diff = [
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1,3 +1,3 @@",
      " line1",
      "-old line",
      "+new line",
      " line3",
    ].join("\n");

    const result = parseUnifiedDiff(diff);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({ oldPath: "notes.txt", newPath: "notes.txt", isCreation: false, isDeletion: false });
  });

  it("parses a valid multi-file modification", () => {
    const diff = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1 +1 @@",
      "-old2",
      "+new2",
    ].join("\n");

    const result = parseUnifiedDiff(diff);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.files.map((f) => f.newPath)).toEqual(["a.txt", "b.txt"]);
  });

  it("parses file creation via /dev/null", () => {
    const diff = [
      "--- /dev/null",
      "+++ b/newfile.txt",
      "@@ -0,0 +1,2 @@",
      "+line1",
      "+line2",
    ].join("\n");

    const result = parseUnifiedDiff(diff);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.files[0]).toMatchObject({ oldPath: null, newPath: "newfile.txt", isCreation: true, isDeletion: false });
  });

  it("parses file deletion via /dev/null", () => {
    const diff = [
      "--- a/oldfile.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-line1",
      "-line2",
    ].join("\n");

    const result = parseUnifiedDiff(diff);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.files[0]).toMatchObject({ oldPath: "oldfile.txt", newPath: null, isCreation: false, isDeletion: true });
  });

  it("accepts the conventional diff --git header when its paths agree with ---/+++", () => {
    const diff = [
      "diff --git a/notes.txt b/notes.txt",
      "index abc123..def456 100644",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");

    const result = parseUnifiedDiff(diff);
    expect(result.ok).toBe(true);
  });

  it("rejects an empty diff", () => {
    expectFailure("   \n  ", "empty_diff");
  });

  it("rejects text with no recognizable file sections", () => {
    expectFailure("just some unrelated text\nwith no diff structure", "malformed_header");
  });

  it("rejects a malformed header: --- without a following +++", () => {
    expectFailure(["--- a/x.txt", "@@ -1 +1 @@", "-a", "+b"].join("\n"), "malformed_header");
  });

  it("rejects a hunk whose body does not satisfy its declared line counts", () => {
    expectFailure(
      ["--- a/x.txt", "+++ b/x.txt", "@@ -1,2 +1,2 @@", "-only one removed line"].join("\n"),
      "malformed_header",
    );
  });

  it("rejects an incorrect hunk count rather than consuming the next header as body", () => {
    expectFailure(
      ["--- a/x.txt", "+++ b/x.txt", "@@ -1,2 +1 @@", "-old", "+new"].join("\n"),
      "malformed_header",
    );
  });

  it("rejects a blank line inside the declared hunk body", () => {
    expectFailure(
      ["--- a/x.txt", "+++ b/x.txt", "@@ -1,2 +1,2 @@", " context", "", "-old", "+new"].join("\n"),
      "malformed_header",
    );
  });

  it("rejects a context-only hunk with no actual change", () => {
    expectFailure(
      ["diff --git a/x.txt b/x.txt", "--- a/x.txt", "+++ b/x.txt", "@@ -1,2 +1,2 @@", " context", " unchanged"].join("\n"),
      "malformed_header",
    );
  });

  it("rejects a truncated hunk", () => {
    expectFailure(
      ["--- a/x.txt", "+++ b/x.txt", "@@ -1,2 +1,2 @@", " context", "-old"].join("\n"),
      "malformed_header",
    );
  });

  it("rejects prose before an otherwise valid unified diff", () => {
    expectFailure(
      ["Here is your patch:", "--- a/x.txt", "+++ b/x.txt", "@@ -1 +1 @@", "-old", "+new"].join("\n"),
      "malformed_header",
    );
  });

  it("rejects a file section with no hunks at all", () => {
    expectFailure(["--- a/x.txt", "+++ b/x.txt", "--- a/y.txt", "+++ b/y.txt", "@@ -1 +1 @@", "-a", "+b"].join("\n"), "malformed_header");
  });

  it("rejects an absolute path in a diff header", () => {
    expectFailure(
      ["--- /etc/passwd", "+++ /etc/passwd", "@@ -1 +1 @@", "-a", "+b"].join("\n"),
      "absolute_path",
    );
  });

  it("rejects a path-traversal path in a diff header", () => {
    expectFailure(
      ["--- a/../../etc/passwd", "+++ b/../../etc/passwd", "@@ -1 +1 @@", "-a", "+b"].join("\n"),
      "path_traversal",
    );
  });

  it('rejects a "Binary files ... differ" marker', () => {
    expectFailure("Binary files a/image.png and b/image.png differ", "binary_patch");
  });

  it('rejects a "GIT binary patch" marker', () => {
    expectFailure(["diff --git a/image.png b/image.png", "GIT binary patch", "literal 10 ..."].join("\n"), "binary_patch");
  });

  it("rejects a pure file mode change (old mode / new mode) with no content change", () => {
    expectFailure(["diff --git a/script.sh b/script.sh", "old mode 100644", "new mode 100755"].join("\n"), "file_mode_change");
  });

  it("rejects a symlink mode change (120000)", () => {
    expectFailure(["diff --git a/link b/link", "old mode 100644", "new mode 120000"].join("\n"), "symlink_mode_change");
  });

  it("rejects a new file declared with symlink mode 120000", () => {
    expectFailure(["diff --git a/link b/link", "new file mode 120000"].join("\n"), "symlink_mode_change");
  });

  it("rejects a pure rename with no content change", () => {
    expectFailure(
      ["diff --git a/old.txt b/new.txt", "similarity index 100%", "rename from old.txt", "rename to new.txt"].join("\n"),
      "rename_or_copy_unsupported",
    );
  });

  it("rejects a copy operation", () => {
    expectFailure(["diff --git a/src.txt b/dst.txt", "copy from src.txt", "copy to dst.txt"].join("\n"), "rename_or_copy_unsupported");
  });

  it('rejects when "diff --git" paths disagree with the following ---/+++ paths', () => {
    expectFailure(
      ["diff --git a/x.txt b/y.txt", "--- a/x.txt", "+++ b/z.txt", "@@ -1 +1 @@", "-a", "+b"].join("\n"),
      "unexpected_path",
    );
  });

  it("rejects a duplicate file section", () => {
    expectFailure(
      [
        "--- a/x.txt", "+++ b/x.txt", "@@ -1 +1 @@", "-a", "+b",
        "--- a/x.txt", "+++ b/x.txt", "@@ -1 +1 @@", "-c", "+d",
      ].join("\n"),
      "duplicate_file_section",
    );
  });
});

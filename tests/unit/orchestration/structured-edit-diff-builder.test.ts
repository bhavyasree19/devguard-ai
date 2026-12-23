import { describe, expect, it } from "vitest";
import {
  buildCombinedUnifiedDiff,
  buildReplacementDiffSection,
  countOccurrences,
  OldTextNotUniqueError,
  planReplacementHunk,
} from "../../../src/orchestration/execution/structured-edit-diff-builder";
import { parseUnifiedDiff } from "../../../src/orchestration/execution/unified-diff-parser";

describe("countOccurrences", () => {
  it("counts non-overlapping literal occurrences", () => {
    expect(countOccurrences("aXaXa", "a")).toBe(3);
    expect(countOccurrences("abcabc", "abc")).toBe(2);
    expect(countOccurrences("abc", "xyz")).toBe(0);
    expect(countOccurrences("abc", "")).toBe(0);
  });
});

describe("planReplacementHunk", () => {
  it("throws OldTextNotUniqueError when oldText is not unique", () => {
    expect(() => planReplacementHunk("a\na\n", "a", "b")).toThrow(OldTextNotUniqueError);
    expect(() => planReplacementHunk("x\n", "missing", "y")).toThrow(OldTextNotUniqueError);
  });

  it("expands a mid-line match to the whole enclosing line", () => {
    const plan = planReplacementHunk("function add(a, b) {\n  return a - b;\n}\n", "a - b", "a + b");
    expect(plan.oldLines).toEqual(["  return a - b;"]);
    expect(plan.newLines).toEqual(["  return a + b;"]);
    expect(plan.startLine).toBe(2);
    expect(plan.oldEndsWithNewline).toBe(true);
    expect(plan.newEndsWithNewline).toBe(true);
  });

  it("handles a match on the first line", () => {
    const plan = planReplacementHunk("first\nsecond\n", "first", "FIRST");
    expect(plan.startLine).toBe(1);
    expect(plan.oldLines).toEqual(["first"]);
    expect(plan.newLines).toEqual(["FIRST"]);
  });

  it("handles a match at the very end of a file with no trailing newline", () => {
    const plan = planReplacementHunk("one\ntwo", "two", "TWO");
    expect(plan.startLine).toBe(2);
    expect(plan.oldEndsWithNewline).toBe(false);
    expect(plan.newEndsWithNewline).toBe(false);
  });

  it("handles a multi-line oldText span", () => {
    const original = "a\nb\nc\nd\n";
    const plan = planReplacementHunk(original, "b\nc", "B\nC");
    expect(plan.startLine).toBe(2);
    expect(plan.oldLines).toEqual(["b", "c"]);
    expect(plan.newLines).toEqual(["B", "C"]);
  });

  it("includes up to 3 lines of context before and after a mid-file match", () => {
    const original = "l1\nl2\nl3\nl4\ntarget\nl6\nl7\nl8\nl9\n";
    const plan = planReplacementHunk(original, "target", "TARGET");
    expect(plan.beforeContext).toEqual(["l2", "l3", "l4"]);
    expect(plan.afterContext).toEqual(["l6", "l7", "l8"]);
  });

  it("bounds context to what's actually available at the start and end of the file", () => {
    const original = "first\nsecond\nthird\n";
    const plan = planReplacementHunk(original, "second", "SECOND");
    expect(plan.beforeContext).toEqual(["first"]);
    expect(plan.afterContext).toEqual(["third"]);
  });

  it("strips an embedded trailing CR from every extracted line (CRLF source files)", () => {
    const original = "a\r\nold\r\nb\r\n";
    const plan = planReplacementHunk(original, "old", "new");
    expect(plan.beforeContext).toEqual(["a"]);
    expect(plan.oldLines).toEqual(["old"]);
    expect(plan.newLines).toEqual(["new"]);
    expect(plan.afterContext).toEqual(["b"]);
  });
});

describe("buildReplacementDiffSection / buildCombinedUnifiedDiff — round-trip through parseUnifiedDiff", () => {
  it("produces a diff that parseUnifiedDiff accepts for a single-line replacement", () => {
    const original = "function add(a, b) {\n  return a - b;\n}\n";
    const section = buildReplacementDiffSection("src/math.js", original, "a - b", "a + b");

    const parsed = parseUnifiedDiff(section);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("unreachable");
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]).toMatchObject({ oldPath: "src/math.js", newPath: "src/math.js" });
  });

  it("produces a diff that parseUnifiedDiff accepts when the match has no trailing newline", () => {
    const original = "one\ntwo";
    const section = buildReplacementDiffSection("notes.txt", original, "two", "TWO");

    const parsed = parseUnifiedDiff(section);
    expect(parsed.ok).toBe(true);
  });

  it("produces a diff that parseUnifiedDiff accepts for a multi-line replacement", () => {
    const original = "a\nb\nc\nd\n";
    const section = buildReplacementDiffSection("f.txt", original, "b\nc", "B\nC");

    const parsed = parseUnifiedDiff(section);
    expect(parsed.ok).toBe(true);
  });

  it("produces a diff whose hunk includes real surrounding context (required by real git apply)", () => {
    const original = "l1\nl2\nl3\nl4\ntarget\nl6\nl7\nl8\nl9\n";
    const section = buildReplacementDiffSection("f.txt", original, "target", "TARGET");

    expect(section).toContain(" l4");
    expect(section).toContain(" l6");
    const parsed = parseUnifiedDiff(section);
    expect(parsed.ok).toBe(true);
  });

  it("buildCombinedUnifiedDiff concatenates multiple files into one diff parseUnifiedDiff accepts", () => {
    const diff = buildCombinedUnifiedDiff([
      { path: "a.txt", originalContent: "old-a\n", oldText: "old-a", newText: "new-a" },
      { path: "b.txt", originalContent: "old-b\n", oldText: "old-b", newText: "new-b" },
    ]);

    const parsed = parseUnifiedDiff(diff);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("unreachable");
    expect(parsed.files.map((f) => f.newPath)).toEqual(["a.txt", "b.txt"]);
  });
});

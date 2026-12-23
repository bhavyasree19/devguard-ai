import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorizePath } from "../../../src/orchestration/execution/path-authorization";

describe("authorizePath", () => {
  let temporaryDirectory: string;
  let workspaceRoot: string;

  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "devguard-path-auth-"));
    workspaceRoot = join(temporaryDirectory, "workspace");
    mkdirSync(join(workspaceRoot, "src"), { recursive: true });
    writeFileSync(join(workspaceRoot, "src", "existing.txt"), "hello", "utf8");
  });

  afterEach(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("accepts an existing file inside the workspace", () => {
    const result = authorizePath("src/existing.txt", { workspaceRoot, mustExist: true });
    expect(result.ok).toBe(true);
  });

  it("accepts a new file inside an authorized existing directory", () => {
    const result = authorizePath("src/new-file.txt", { workspaceRoot, mustExist: false });
    expect(result.ok).toBe(true);
  });

  it("accepts a new file whose immediate directory does not exist yet, as long as an ancestor does", () => {
    const result = authorizePath("src/nested/deeper/new-file.txt", { workspaceRoot, mustExist: false });
    expect(result.ok).toBe(true);
  });

  it("rejects an absolute path", () => {
    const result = authorizePath(join(workspaceRoot, "src", "existing.txt"), { workspaceRoot, mustExist: true });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("absolute_path");
  });

  it("rejects a traversal path", () => {
    const result = authorizePath("../outside.txt", { workspaceRoot, mustExist: false });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("path_traversal");
  });

  it("rejects a missing existing-required file", () => {
    const result = authorizePath("src/does-not-exist.txt", { workspaceRoot, mustExist: true });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("not_found");
  });

  it("rejects a default protected path (.git)", () => {
    const result = authorizePath(".git/config", { workspaceRoot, mustExist: false });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("protected_path");
  });

  it("rejects a default protected path (package.json)", () => {
    const result = authorizePath("package.json", { workspaceRoot, mustExist: false });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("protected_path");
  });

  it("accepts a custom protected-paths list and rejects a match within it", () => {
    const result = authorizePath("src/existing.txt", { workspaceRoot, mustExist: true, protectedPaths: ["src"] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("protected_path");
  });

  it("rejects a path outside the approved task scope", () => {
    const result = authorizePath("src/existing.txt", {
      workspaceRoot, mustExist: true, approvedPaths: ["other.txt"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("out_of_scope");
  });

  it("accepts a path that is within the approved task scope", () => {
    const result = authorizePath("src/existing.txt", {
      workspaceRoot, mustExist: true, approvedPaths: ["src/existing.txt"],
    });
    expect(result.ok).toBe(true);
  });

  it("a symlink escaping the workspace is rejected for an existing target", async (context) => {
    const outsideDir = join(temporaryDirectory, "outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "nope", "utf8");
    const linkPath = join(workspaceRoot, "escape-link.txt");
    try {
      symlinkSync(join(outsideDir, "secret.txt"), linkPath, "file");
    } catch {
      context.skip(); // symlink creation unprivileged on this OS/environment; cannot exercise this case here.
      return;
    }
    const result = authorizePath("escape-link.txt", { workspaceRoot, mustExist: true });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("symlink_escape");
  });

  it("a symlinked ancestor directory escaping the workspace is rejected for a new-file target", async (context) => {
    const outsideDir = join(temporaryDirectory, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    const linkDir = join(workspaceRoot, "escape-dir");
    try {
      symlinkSync(outsideDir, linkDir, "dir");
    } catch {
      context.skip();
      return;
    }
    const result = authorizePath("escape-dir/new-file.txt", { workspaceRoot, mustExist: false });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("symlink_escape");
  });
});

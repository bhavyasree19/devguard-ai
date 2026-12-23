import { existsSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { tryRealpath } from "./worktree-safety";

/**
 * Reuses worktree-safety.ts's realpath-and-contain pattern (already proven
 * in OmegaReadOnlyCodingBackend's read_file tool) for patch-proposal paths.
 * Read-only: every check here only ever reads the filesystem (existsSync,
 * realpath) — it never writes, never spawns a process.
 */

export type PathAuthorizationFailureReason =
  | "absolute_path"
  | "path_traversal"
  | "symlink_escape"
  | "protected_path"
  | "out_of_scope"
  | "not_found";

export type PathAuthorizationResult =
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly reason: PathAuthorizationFailureReason; readonly detail: string };

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  ".git",
  "node_modules",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "tirion-settings.toml",
];

export interface AuthorizePathOptions {
  readonly workspaceRoot: string;
  /** True for a modification/deletion target (must already exist); false allows a not-yet-existing creation target. */
  readonly mustExist: boolean;
  readonly protectedPaths?: readonly string[];
  /** When given, `requestedPath` must be a member (exact relative-path match) or this is "out_of_scope". */
  readonly approvedPaths?: readonly string[];
}

function containedBy(candidateReal: string, rootReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const rel = relative(rootReal, candidateReal);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** Walks up from `path` to the nearest ancestor that actually exists on disk. */
function nearestExistingAncestor(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current; // reached filesystem root without finding anything
    current = parent;
  }
  return current;
}

function isProtected(relativePath: string, protectedPaths: readonly string[]): boolean {
  const normalized = relativePath.split(/[/\\]/).join("/");
  return protectedPaths.some((protectedEntry) => {
    const normalizedProtected = protectedEntry.split(/[/\\]/).join("/");
    return normalized === normalizedProtected || normalized.startsWith(`${normalizedProtected}/`);
  });
}

/**
 * Authorizes one relative path extracted from a patch proposal's diff
 * against a workspace root. Never follows an external symlink: both the
 * target itself (when it exists) and, for a not-yet-existing creation
 * target, its nearest existing ancestor directory are realpath-resolved
 * and checked for containment — the same defense used by read_file, so a
 * symlinked ancestor directory cannot smuggle a write outside the root.
 */
export function authorizePath(requestedPath: string, options: AuthorizePathOptions): PathAuthorizationResult {
  if (isAbsolute(requestedPath)) {
    return { ok: false, reason: "absolute_path", detail: `Absolute path is not allowed: "${requestedPath}"` };
  }
  const segments = requestedPath.split(/[/\\]/);
  if (segments.some((segment) => segment === "..")) {
    return { ok: false, reason: "path_traversal", detail: `Path traversal is not allowed: "${requestedPath}"` };
  }

  const protectedPaths = options.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  if (isProtected(requestedPath, protectedPaths)) {
    return { ok: false, reason: "protected_path", detail: `Path is protected: "${requestedPath}"` };
  }

  if (options.approvedPaths && !options.approvedPaths.includes(requestedPath)) {
    return { ok: false, reason: "out_of_scope", detail: `Path is outside the approved task scope: "${requestedPath}"` };
  }

  const normalizedRoot = resolve(options.workspaceRoot);
  const candidate = resolve(normalizedRoot, requestedPath);
  const relativeToRoot = relative(normalizedRoot, candidate);
  if (relativeToRoot.startsWith("..") || isAbsolute(relativeToRoot)) {
    return { ok: false, reason: "path_traversal", detail: `Path resolves outside the workspace root: "${requestedPath}"` };
  }

  const realRoot = tryRealpath(normalizedRoot);
  if (!realRoot) {
    return { ok: false, reason: "not_found", detail: `Workspace root could not be resolved: "${options.workspaceRoot}"` };
  }

  if (options.mustExist) {
    if (!existsSync(candidate)) {
      return { ok: false, reason: "not_found", detail: `Path does not exist: "${requestedPath}"` };
    }
    const realCandidate = tryRealpath(candidate);
    if (!realCandidate || !containedBy(realCandidate, realRoot)) {
      return { ok: false, reason: "symlink_escape", detail: `Path resolves outside the workspace via a symlink: "${requestedPath}"` };
    }
    return { ok: true, canonicalPath: realCandidate };
  }

  // Creation target: validate the nearest EXISTING ancestor instead, since
  // the file itself does not exist yet.
  const ancestor = nearestExistingAncestor(candidate);
  const realAncestor = tryRealpath(ancestor);
  if (!realAncestor || !containedBy(realAncestor, realRoot)) {
    return { ok: false, reason: "symlink_escape", detail: `Path's nearest existing ancestor resolves outside the workspace via a symlink: "${requestedPath}"` };
  }
  return { ok: true, canonicalPath: candidate };
}

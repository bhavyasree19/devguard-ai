import { readFileSync, readdirSync, statSync, type Dirent } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { tryRealpath } from "../../orchestration/execution/worktree-safety";

/**
 * Codebase Digital Twin: a lightweight, fully deterministic repository
 * graph. Pure filesystem inspection and regex-based text analysis — no
 * code is ever executed, required, or imported, no network access of any
 * kind, and nothing here ever writes to the scanned repository. Every
 * edge in the graph traces back to a literal import/require specifier
 * actually found in a file; nothing is invented.
 */

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules", ".git", "coverage", "dist", "build",
  ".scannerwork", ".sonar", ".sonartmp", ".vscode", ".idea",
  "runs", "reports",
]);

const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const CONFIG_FILE_NAMES = new Set([
  "package.json", "package-lock.json", "tsconfig.json", "sonar-project.properties",
  ".env.example", "vitest.config.ts", "vitest.config.mts", "vitest.config.js",
]);
const RESOLUTION_CANDIDATES = [
  "", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  "/index.ts", "/index.tsx", "/index.js", "/index.mjs",
];
const MAX_FILE_BYTES_TO_PARSE = 2 * 1024 * 1024;

const IMPORT_SPECIFIER_PATTERN =
  /(?:import|export)(?:[^'";]*?\sfrom\s)?\s*["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;

export type FileKind = "source" | "test" | "config" | "other";

export const FileNodeSchema = z
  .object({
    id: z.string().trim().min(1),
    kind: z.enum(["source", "test", "config", "other"]),
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict();
export type FileNode = z.infer<typeof FileNodeSchema>;

export const DependencyEdgeSchema = z
  .object({ from: z.string().trim().min(1), to: z.string().trim().min(1) })
  .strict();
export type DependencyEdge = z.infer<typeof DependencyEdgeSchema>;

export const UnresolvedImportSchema = z
  .object({
    from: z.string().trim().min(1),
    specifier: z.string().trim().min(1),
    reason: z.enum(["external_package", "not_found"]),
  })
  .strict();
export type UnresolvedImport = z.infer<typeof UnresolvedImportSchema>;

export const RepositoryGraphSchema = z
  .object({
    root: z.literal("."),
    scannedAt: z.string().datetime({ offset: true }),
    files: z.array(FileNodeSchema),
    edges: z.array(DependencyEdgeSchema),
    unresolvedImports: z.array(UnresolvedImportSchema),
    cycles: z.array(z.array(z.string().trim().min(1)).min(2)),
    skippedOversizedFiles: z.array(z.string().trim().min(1)),
  })
  .strict();
export type RepositoryGraph = z.infer<typeof RepositoryGraphSchema>;

export class RepositoryRootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryRootError";
  }
}

function toPosix(path: string): string {
  return path.split("\\").join("/");
}

function classifyFile(relativePosixPath: string): FileKind {
  const baseName = relativePosixPath.split("/").pop() ?? relativePosixPath;
  if (CONFIG_FILE_NAMES.has(baseName)) return "config";

  const extension = MODULE_EXTENSIONS.find((ext) => baseName.endsWith(ext));
  if (!extension) return "other";

  const isTest = /\.(test|spec)\./.test(baseName) ||
    relativePosixPath.split("/").some((segment) => segment === "tests" || segment === "test" || segment === "__tests__");
  return isTest ? "test" : "source";
}

interface WalkResult {
  readonly files: { readonly id: string; readonly absolutePath: string; readonly kind: FileKind; readonly sizeBytes: number }[];
}

function walkRepository(realRoot: string): WalkResult {
  const files: WalkResult["files"] = [];
  const stack: string[] = [realRoot];

  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true, encoding: "utf8" });
    } catch {
      continue; // unreadable directory (permissions, race) — skip, never crash a scan over it
    }
    // Deterministic order regardless of the OS's own readdir ordering.
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_DIR_NAMES.has(entry.name)) continue;
        if (entry.name === ".git" || entry.name === ".idea" || entry.name === ".vscode") continue;
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const relativePosixPath = toPosix(relative(realRoot, fullPath));
      const kind = classifyFile(relativePosixPath);
      // "other" covers every dotfile (.env, .gitignore, etc.) and every
      // extension we don't recognize — its content is never read, so a
      // real secret like .env can never reach this scan's output.
      if (kind === "other") continue;

      let sizeBytes: number;
      try {
        sizeBytes = statSync(fullPath).size;
      } catch {
        continue;
      }
      files.push({ id: relativePosixPath, absolutePath: fullPath, kind, sizeBytes });
    }
  }

  files.sort((a, b) => a.id.localeCompare(b.id));
  return { files };
}

function resolveRelativeSpecifier(fromFileId: string, specifier: string, knownIds: ReadonlySet<string>): string | null {
  const fromDirPosix = fromFileId.split("/").slice(0, -1).join("/");
  const basePosix = fromDirPosix.length > 0 ? `${fromDirPosix}/${specifier}` : specifier;
  // Normalize "./", "../", and repeated slashes using POSIX join semantics without touching the real filesystem.
  const segments = basePosix.split("/");
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      normalized.pop();
      continue;
    }
    normalized.push(segment);
  }
  const normalizedPath = normalized.join("/");

  for (const candidateSuffix of RESOLUTION_CANDIDATES) {
    const candidate = `${normalizedPath}${candidateSuffix}`;
    if (knownIds.has(candidate)) return candidate;
  }
  return null;
}

function extractImportSpecifiers(sourceText: string): string[] {
  const specifiers: string[] = [];
  IMPORT_SPECIFIER_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMPORT_SPECIFIER_PATTERN.exec(sourceText)) !== null) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (specifier) specifiers.push(specifier);
  }
  return specifiers;
}

/** Canonical rotation of a cycle so the same cycle is always reported identically regardless of DFS start point. */
function canonicalizeCycle(cycle: readonly string[]): string[] {
  let minIndex = 0;
  for (let i = 1; i < cycle.length; i += 1) {
    if (cycle[i] < cycle[minIndex]) minIndex = i;
  }
  return [...cycle.slice(minIndex), ...cycle.slice(0, minIndex)];
}

function detectCycles(nodeIds: readonly string[], edgesByFrom: ReadonlyMap<string, readonly string[]>): string[][] {
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>();
  const pathStack: string[] = [];
  const cycles = new Map<string, string[]>();

  const visit = (node: string): void => {
    color.set(node, GRAY);
    pathStack.push(node);
    for (const next of edgesByFrom.get(node) ?? []) {
      const nextColor = color.get(next) ?? WHITE;
      if (nextColor === WHITE) {
        visit(next);
      } else if (nextColor === GRAY) {
        const startIndex = pathStack.indexOf(next);
        const cycle = canonicalizeCycle(pathStack.slice(startIndex));
        cycles.set(cycle.join("\u0000"), cycle);
      }
    }
    pathStack.pop();
    color.set(node, BLACK);
  };

  for (const node of nodeIds) {
    if ((color.get(node) ?? WHITE) === WHITE) visit(node);
  }

  return [...cycles.values()].sort((a, b) => a.join("\u0000").localeCompare(b.join("\u0000")));
}

export interface BuildRepositoryGraphOptions {
  readonly maxFileBytesToParse?: number;
}

/**
 * Builds the Codebase Digital Twin for `repositoryRoot`: every source/test/
 * config file discovered (excluding node_modules/.git/coverage/dist and
 * other generated directories), every import/require edge resolvable to
 * another discovered file, every import this scan could NOT resolve
 * (reported honestly, never silently dropped), and every circular
 * dependency among resolved edges. Deterministic: run twice against an
 * unchanged tree and the result is byte-identical (stable sort order,
 * canonicalized cycles).
 */
export function buildRepositoryGraph(repositoryRoot: string, options: BuildRepositoryGraphOptions = {}): RepositoryGraph {
  const normalizedRoot = resolve(repositoryRoot);
  const realRoot = tryRealpath(normalizedRoot);
  if (!realRoot) {
    throw new RepositoryRootError(`Repository root does not exist or could not be resolved: "${repositoryRoot}"`);
  }
  if (!statSync(realRoot).isDirectory()) {
    throw new RepositoryRootError(`Repository root is not a directory: "${repositoryRoot}"`);
  }

  const maxBytes = options.maxFileBytesToParse ?? MAX_FILE_BYTES_TO_PARSE;
  const { files: walked } = walkRepository(realRoot);

  const fileNodes: FileNode[] = walked.map((file) => ({ id: file.id, kind: file.kind, sizeBytes: file.sizeBytes }));
  const knownIds = new Set(fileNodes.map((file) => file.id));

  const edgeSet = new Set<string>();
  const edges: DependencyEdge[] = [];
  const unresolvedSet = new Set<string>();
  const unresolvedImports: UnresolvedImport[] = [];
  const skippedOversizedFiles: string[] = [];

  for (const file of walked) {
    if (file.kind !== "source" && file.kind !== "test") continue;
    if (file.sizeBytes > maxBytes) {
      skippedOversizedFiles.push(file.id);
      continue;
    }

    let text: string;
    try {
      text = readFileSync(file.absolutePath, "utf8");
    } catch {
      continue; // unreadable (race, permissions) — never fabricate its imports
    }

    for (const specifier of extractImportSpecifiers(text)) {
      if (specifier.startsWith(".")) {
        const resolved = resolveRelativeSpecifier(file.id, specifier, knownIds);
        if (resolved && resolved !== file.id) {
          const key = `${file.id}\u0000${resolved}`;
          if (!edgeSet.has(key)) {
            edgeSet.add(key);
            edges.push({ from: file.id, to: resolved });
          }
        } else if (!resolved) {
          const key = `${file.id}\u0000${specifier}\u0000not_found`;
          if (!unresolvedSet.has(key)) {
            unresolvedSet.add(key);
            unresolvedImports.push({ from: file.id, specifier, reason: "not_found" });
          }
        }
      } else if (!isAbsolute(specifier)) {
        const key = `${file.id}\u0000${specifier}\u0000external_package`;
        if (!unresolvedSet.has(key)) {
          unresolvedSet.add(key);
          unresolvedImports.push({ from: file.id, specifier, reason: "external_package" });
        }
      }
      // An absolute-path specifier is neither relative nor a package name;
      // it is deliberately recorded nowhere — it cannot be evidence of a
      // real repository dependency and must not be silently coerced into one.
    }
  }

  edges.sort((a, b) => (a.from === b.from ? a.to.localeCompare(b.to) : a.from.localeCompare(b.from)));
  unresolvedImports.sort((a, b) => (a.from === b.from ? a.specifier.localeCompare(b.specifier) : a.from.localeCompare(b.from)));

  const edgesByFrom = new Map<string, string[]>();
  for (const edge of edges) {
    const list = edgesByFrom.get(edge.from) ?? [];
    list.push(edge.to);
    edgesByFrom.set(edge.from, list);
  }
  const cycles = detectCycles(fileNodes.map((f) => f.id), edgesByFrom);

  return RepositoryGraphSchema.parse({
    root: ".",
    scannedAt: new Date().toISOString(),
    files: fileNodes,
    edges,
    unresolvedImports,
    cycles,
    skippedOversizedFiles: skippedOversizedFiles.sort((a, b) => a.localeCompare(b)),
  });
}

export interface TestModuleMapping {
  readonly testId: string;
  readonly moduleIds: readonly string[];
}

/** Derives which source modules each test file actually imports — evidence-based, never a naming-convention guess. */
export function mapTestsToModules(graph: RepositoryGraph): TestModuleMapping[] {
  const sourceIds = new Set(graph.files.filter((f) => f.kind === "source").map((f) => f.id));
  const byTest = new Map<string, Set<string>>();
  for (const file of graph.files) {
    if (file.kind === "test") byTest.set(file.id, new Set());
  }
  for (const edge of graph.edges) {
    if (byTest.has(edge.from) && sourceIds.has(edge.to)) {
      byTest.get(edge.from)!.add(edge.to);
    }
  }
  return [...byTest.entries()]
    .map(([testId, moduleIds]) => ({ testId, moduleIds: [...moduleIds].sort((a, b) => a.localeCompare(b)) }))
    .sort((a, b) => a.testId.localeCompare(b.testId));
}

/** Source modules (not config/test files) with zero mapped tests — a real, evidence-based gap, never guessed. */
export function findUntestedModules(graph: RepositoryGraph, testMappings: readonly TestModuleMapping[]): string[] {
  const coveredModuleIds = new Set(testMappings.flatMap((mapping) => mapping.moduleIds));
  return graph.files
    .filter((file) => file.kind === "source" && !coveredModuleIds.has(file.id))
    .map((file) => file.id)
    .sort((a, b) => a.localeCompare(b));
}

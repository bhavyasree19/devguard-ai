import type { AgentDefinitionInput } from "./contracts/agent";
import type { AgentRegistry } from "./agent-registry";

/**
 * Stable agent definitions for the Stage 4.8 specialist agents. Kept
 * separate from their backend implementations (product-analyst-backend.ts
 * / architecture-analyst-backend.ts) so a workflow definition can
 * reference a stable `id` without importing Omega/filesystem code, same
 * separation already used between contracts/agent.ts and the execution/
 * backends throughout this project.
 */

export const PRODUCT_ANALYST_AGENT_ID = "product-analyst";
export const ARCHITECTURE_ANALYST_AGENT_ID = "architecture-impact-analyst";

export const PRODUCT_ANALYST_DEFINITION: AgentDefinitionInput = {
  id: PRODUCT_ANALYST_AGENT_ID,
  role: "Product Analyst",
  version: "1.0.0",
  description: "Analyzes a supplied requirement or issue description into functional/non-functional " +
    "requirements, measurable acceptance criteria, priority, severity, dependencies and risks.",
  inputSchemaId: "product-analyst.input.v1",
  outputSchemaId: "product-analyst.output.v1",
  executionPolicy: { timeoutMs: 180_000, maxAttempts: 1 },
  enabled: true,
  capabilities: [
    "requirement-analysis",
    "acceptance-criteria-generation",
    "priority-assignment",
    "severity-assignment",
  ],
};

export const ARCHITECTURE_ANALYST_DEFINITION: AgentDefinitionInput = {
  id: ARCHITECTURE_ANALYST_AGENT_ID,
  role: "Architecture & Impact Analyst",
  version: "1.0.0",
  description: "Scans a repository to build a deterministic dependency graph (Codebase Digital Twin), " +
    "identifies modules impacted by a supplied requirement, maps tests to modules, reads real coverage " +
    "evidence, and reports regression risk and recommended validation steps.",
  inputSchemaId: "architecture-analyst.input.v1",
  outputSchemaId: "architecture-analyst.output.v1",
  executionPolicy: { timeoutMs: 180_000, maxAttempts: 1 },
  enabled: true,
  capabilities: [
    "repository-scanning",
    "dependency-graph-construction",
    "impact-analysis",
    "coverage-evidence-reading",
    "regression-risk-assessment",
  ],
};

/** Registers both Stage 4.8 agents against `registry`. Idempotent only in the sense AgentRegistry.register() itself is — calling twice throws DuplicateAgentError, same as any other agent. */
export function registerStage48Agents(registry: AgentRegistry): void {
  registry.register(PRODUCT_ANALYST_DEFINITION);
  registry.register(ARCHITECTURE_ANALYST_DEFINITION);
}

export const QA_TEST_INTELLIGENCE_AGENT_ID = "qa-test-intelligence";
export const SECURITY_RED_TEAM_AGENT_ID = "security-red-team";

export const QA_TEST_INTELLIGENCE_DEFINITION: AgentDefinitionInput = {
  id: QA_TEST_INTELLIGENCE_AGENT_ID,
  role: "QA & Test Intelligence",
  version: "1.0.0",
  description: "Given a requirement and real code-change evidence, identifies affected modules via the " +
    "repository graph, reviews existing test coverage, proposes missing positive/negative/boundary/edge-case " +
    "test cases, and executes only explicitly approved existing tests through a restricted process runner.",
  inputSchemaId: "qa-test-intelligence.input.v1",
  outputSchemaId: "qa-test-intelligence.output.v1",
  executionPolicy: { timeoutMs: 300_000, maxAttempts: 1 },
  enabled: true,
  capabilities: [
    "test-coverage-review",
    "test-case-generation",
    "regression-risk-assessment",
    "controlled-test-execution",
  ],
};

export const SECURITY_RED_TEAM_DEFINITION: AgentDefinitionInput = {
  id: SECURITY_RED_TEAM_AGENT_ID,
  role: "Security & Red-Team",
  version: "1.0.0",
  description: "Performs static, read-only security analysis of changed source files: detects hardcoded " +
    "secrets, injection-prone patterns, insecure configuration and dependency vulnerability evidence, and " +
    "produces prioritized, evidence-grounded findings distinguishing confirmed detections from suspected risks.",
  inputSchemaId: "security-red-team.input.v1",
  outputSchemaId: "security-red-team.output.v1",
  executionPolicy: { timeoutMs: 180_000, maxAttempts: 1 },
  enabled: true,
  capabilities: [
    "static-security-analysis",
    "secret-detection",
    "injection-detection",
    "dependency-evidence-review",
  ],
};

/** Registers both Stage 4.9 agents against `registry`. Idempotent only in the sense AgentRegistry.register() itself is — calling twice throws DuplicateAgentError, same as any other agent. */
export function registerStage49Agents(registry: AgentRegistry): void {
  registry.register(QA_TEST_INTELLIGENCE_DEFINITION);
  registry.register(SECURITY_RED_TEAM_DEFINITION);
}

export const PERFORMANCE_RESILIENCE_AGENT_ID = "performance-resilience";
export const CODE_REVIEW_DEBATE_AGENT_ID = "code-review-debate";
export const CICD_RELEASE_AGENT_ID = "cicd-release";
export const RECOVERY_DOCUMENTATION_AGENT_ID = "recovery-documentation";
export const ENGINEERING_MANAGER_AGENT_ID = "engineering-manager";

const stage410Definition = (
  id: string,
  role: "Performance & Resilience" | "Code Review & Debate" | "CI/CD & Release" | "Recovery & Documentation" | "Engineering Manager",
  description: string,
  inputSchemaId: string,
  outputSchemaId: string,
  capabilities: readonly string[],
): AgentDefinitionInput => ({
  id,
  role,
  version: "1.0.0",
  description,
  inputSchemaId,
  outputSchemaId,
  executionPolicy: { timeoutMs: 300_000, maxAttempts: 1 },
  enabled: true,
  capabilities: [...capabilities],
});

export const PERFORMANCE_RESILIENCE_DEFINITION = stage410Definition(
  PERFORMANCE_RESILIENCE_AGENT_ID, "Performance & Resilience",
  "Analyzes repository evidence for performance and resilience risks without claiming measured results.",
  "performance-resilience.input.v1", "performance-resilience.output.v1",
  ["static-performance-analysis", "resilience-analysis", "benchmark-evidence-review"],
);
export const CODE_REVIEW_DEBATE_DEFINITION = stage410Definition(
  CODE_REVIEW_DEBATE_AGENT_ID, "Code Review & Debate",
  "Reviews actual diffs and requirements and produces structured independent debate conclusions.",
  "code-review-debate.input.v1", "code-review-debate.output.v1",
  ["git-diff-review", "correctness-review", "structured-debate"],
);
export const CICD_RELEASE_DEFINITION = stage410Definition(
  CICD_RELEASE_AGENT_ID, "CI/CD & Release",
  "Assesses actual build, test, Sonar and repository evidence for release readiness.",
  "cicd-release.input.v1", "cicd-release.output.v1",
  ["release-readiness", "pipeline-evidence-review", "sonar-quality-gate-review"],
);
export const RECOVERY_DOCUMENTATION_DEFINITION = stage410Definition(
  RECOVERY_DOCUMENTATION_AGENT_ID, "Recovery & Documentation",
  "Documents persisted workflow and execution recovery evidence without rewriting history.",
  "recovery-documentation.input.v1", "recovery-documentation.output.v1",
  ["recovery-assessment", "execution-timeline", "operational-documentation"],
);
export const ENGINEERING_MANAGER_DEFINITION = stage410Definition(
  ENGINEERING_MANAGER_AGENT_ID, "Engineering Manager",
  "Aggregates persisted specialist evidence into an engineering morning report.",
  "engineering-manager.input.v1", "engineering-manager.output.v1",
  ["multi-agent-aggregation", "risk-prioritization", "human-decision-routing"],
);

export function registerStage410Agents(registry: AgentRegistry): void {
  registry.register(PERFORMANCE_RESILIENCE_DEFINITION);
  registry.register(CODE_REVIEW_DEBATE_DEFINITION);
  registry.register(CICD_RELEASE_DEFINITION);
  registry.register(RECOVERY_DOCUMENTATION_DEFINITION);
  registry.register(ENGINEERING_MANAGER_DEFINITION);
}

export const DEVELOPER_AGENT_ID = "developer";

export const DEVELOPER_DEFINITION: AgentDefinitionInput = {
  id: DEVELOPER_AGENT_ID,
  role: "Developer",
  version: "1.0.0",
  description: "Applies approved engineering changes through existing worktree and patch safety controls.",
  inputSchemaId: "developer.input.v1",
  outputSchemaId: "developer.output.v1",
  executionPolicy: { timeoutMs: 300_000, maxAttempts: 3 },
  enabled: true,
  capabilities: ["structured-edit", "patch-execution", "candidate-worktree", "git-diff"],
};

export function registerAllDevguardAgents(registry: AgentRegistry): void {
  registerStage48Agents(registry);
  registerStage49Agents(registry);
  registerStage410Agents(registry);
  registry.register(DEVELOPER_DEFINITION);
}

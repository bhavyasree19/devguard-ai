# DEVGUARD AI

> **An autonomous engineering team that works while you sleep.**
>
> **Don't just generate code. Prove that it works.**

DEVGUARD AI coordinates specialist agents across an engineering workflow: **Analyze → Architect → Develop → Challenge → Verify → Deliver.** Its goal is to go beyond code generation by persisting execution history, enforcing workflow dependencies and approvals, running validation, and presenting evidence with explicit limitations.

This repository contains the orchestration platform and integrations. The reproducible demo described here uses deterministic test backends; it is **not** a live-model ten-agent acceptance run.

## The problem

AI coding assistants can produce useful code, but code generation alone does not establish that a change is safe or ready to ship. Teams still need to address:

- Generated changes that have not been verified.
- Missing regression coverage for affected behavior.
- Security risks that were not reviewed against source evidence.
- Incomplete or ungrounded code review.
- Weak traceability between a request, execution attempts, and results.
- Failure recovery when a process stops before its result is persisted.

## The DEVGUARD approach

DEVGUARD AI coordinates ten specialist roles through **Analyze → Architect → Develop → Challenge → Verify → Deliver**. It records workflow state, agent executions, approvals, events, and execution ancestry in SQLite so a reviewer can inspect what was attempted and what evidence was persisted. The orchestration and persistence path is reproducible with deterministic backends; provider-backed integrations are separate and do not imply a successful live end-to-end run.

## What it does

- Registers ten specialist agent definitions and coordinates an eleven-step, dependency-aware workflow.
- Persists workflow state, execution attempts, lineage, approvals, and lifecycle events in SQLite.
- Supports restart reconstruction and conservative recovery reconciliation; ambiguous running work is left unchanged rather than automatically retried.
- Integrates Omega's agent execution SDK with a local Ollama provider.
- Integrates Tirion as a governed coding subprocess, and supports structured/patch-based coding paths that validate and apply changes in an isolated candidate worktree.
- Includes QA, static security, code-review grounding, CI/CD/release, and SonarQube evidence components.

The engineering coordinator sequences the workflow; the state machine validates dependencies and transitions; the execution adapter brackets backend calls with persisted execution state; and the SQLite transaction coordinator applies related state, execution, and event changes atomically. Structured-edit and patch paths validate approved paths and candidate worktree state before applying changes. See [the architecture guide](./docs/architecture.md) for boundaries and limitations.

### Agent roster

| Specialist | Responsibility |
|---|---|
| Product Analyst | Turns a requirement into structured requirements and acceptance criteria. |
| Architecture & Impact Analyst | Builds repository impact and regression-risk evidence. |
| Developer | Produces a constrained, reviewed code change through an approved coding backend. |
| QA & Test Intelligence | Analyzes tests and runs only approved repository test IDs. |
| Security & Red-Team | Performs static, read-only security analysis. |
| Performance & Resilience | Reviews performance/resilience risks and distinguishes them from measured benchmarks. |
| Code Review & Debate | Reviews changes against current source and grounded evidence. |
| CI/CD & Release | Collects build/test/coverage evidence and optional Sonar quality-gate results. |
| Recovery & Documentation | Records workflow/execution recovery facts without rewriting history. |
| Engineering Manager | Produces the plan and final evidence summary. |

The Engineering Manager appears at both the planning and final-report steps; this is one registered agent used twice in the eleven-step workflow.

## Architecture

```mermaid
flowchart LR
  U[User / Developer] --> C[Engineering Workflow Coordinator]
  C --> S[Workflow State Machine]
  S --> T[SQLite Transaction Coordinator]
  T --> DB[(Workflow, execution, approval and event records)]
  C --> A[Agent Execution Adapter]
  R[Ten-agent registry] --> A
  A --> O[Omega SDK backend]
  O --> L[Local Ollama / Qwen]
  A --> TI[Tirion coding subprocess]
  TI --> W[Isolated candidate worktree]
  A --> Q[QA / Security / Review / Release agents]
  Q --> E[Evidence and engineering report]
  S --> E
```

See [Architecture](./docs/architecture.md) for component boundaries, normal execution, and restart/recovery behavior.

## Technology

- TypeScript, Node.js (validated here on v24.21.0), Zod, and Vitest.
- Node's built-in SQLite API for workflow, execution, event, and approval persistence.
- Future AGI Omega SDK (`@future-agi/omega-sdk`, `@future-agi/omega-core`) for agent execution.
- Ollama with `qwen2.5-coder:7b` as the default local model; provider URLs are restricted to loopback in the relevant backends.
- Tirion CLI for an isolated, permission-governed coding subprocess.
- Git for worktree and patch safety.
- SonarQube Cloud scanner and quality-gate client integration.

There is no implemented React dashboard in `frontend/dashboard/`, and React is not a project dependency. The current `src/index.ts` is a bootstrap banner, not a fully interactive product UI.

## Getting started

### Prerequisites

- Node.js with the built-in `node:sqlite` API and npm. Node v24.21.0 was used for the checks recorded here.
- Git is needed for candidate-worktree and patch-safety paths.
- Local Ollama and Tirion are needed only for their optional model-backed integrations; they are not needed for the isolated deterministic demo.

### Install and verify

```powershell
Set-Location 'C:\path\to\devguard-ai'
npm ci
npm run build
npm test
```

The environment template is [.env.example](./.env.example). Automated tests and the deterministic demo do not need secrets. Optional Sonar, GitHub, model, or Tirion configuration must be supplied only through an authorized local environment; never put tokens or private keys in source control. The Omega backend defaults to local Ollama and `qwen2.5-coder:7b`; it rejects non-loopback provider URLs.

For an optional local-model run, install Ollama separately, start its local service, and ensure the default model is available:

```powershell
ollama pull qwen2.5-coder:7b
```

The backend accepts `model` and `baseUrl` constructor options; any supplied base URL must resolve to loopback. `.env.example` does not define an Ollama URL or model variable. Tirion similarly requires its CLI and an explicitly configured isolated linked worktree. Neither integration is needed by the deterministic demo.

### Verify agent registration

```powershell
npx tsx -e "import { AgentRegistry } from './src/orchestration/agent-registry'; import { registerAllDevguardAgents } from './src/orchestration/agent-definitions'; const registry = new AgentRegistry(); registerAllDevguardAgents(registry); const agents = registry.getAll().map(agent => agent.id).sort(); console.log(JSON.stringify({ count: agents.length, agents }, null, 2)); if (agents.length !== 10) process.exit(1);"
```

### Run the isolated demo

This integration test uses a fresh temporary SQLite database and deterministic fake backends. It completes the workflow through real orchestration, persistence, lineage, and close/reopen continuation; it does not call a live model or touch the retained Stage 4.11.7 database.

```powershell
npx vitest run tests/integration/orchestration/engineering-coordinator-continuation.test.ts
```

### Run the integrated demo application

```powershell
npm run demo
```

Open `http://127.0.0.1:4173`. The server uses an isolated SQLite database at
`runs/devguard-demo.sqlite` and deterministic fake backends. It exposes
`/api/health`, `/api/agents`, `/api/workflows`, workflow detail and continuation
routes, and local evidence package generation. This is not a live-model or
production deployment run.

For the complete PowerShell sequence, including runtime checks and worktree inspection, see [Reproducibility](./docs/reproducibility.md).

For the focused registration and restart checks used in the completion assessment:

```powershell
npx vitest run tests/unit/orchestration/agent-registry.test.ts tests/integration/orchestration/engineering-coordinator-continuation.test.ts tests/integration/orchestration/recovery-crash-resilience.test.ts tests/integration/orchestration/stage-4-11-4-5-finalization.test.ts tests/integration/orchestration/stage-4-10-agents.test.ts
```

The three-minute narration and exact demo sequence are in [docs/demo-script.md](./docs/demo-script.md).

## Current evidence snapshot

- Latest full-suite run recorded for this checkout: **74 test files; 934 passed, 3 skipped**.
- Latest recorded coverage artifact: **88.14% statements, 78.99% branches, 93.93% functions, 89.81% lines**. This is repository-wide coverage, not changed-code coverage.
- Ten agent IDs were confirmed in a direct runtime registration check.
- Deterministic isolated integration tests cover all eleven workflow steps and restart continuation.
- A prior deterministic process-kill demonstration is documented; it did not kill a live model call.
- The previous live acceptance was partial: seven steps succeeded; Code Review failed grounding validation and later steps did not run.
- No SonarQube quality-gate result or six-hour autonomous-run evidence is available for this submission.

See the [repository evidence index](./docs/evidence-index.md) and the [final submission evidence index](./artifacts/final-submission/evidence-index.md) for sources, scope, and caveats for each claim.

## Important limitations

- No full live-model ten-agent acceptance has been demonstrated. The isolated eleven-step test uses deterministic fake backends.
- No SonarQube quality gate has been verified for this submission, and there is no evidence of a six-hour autonomous run.
- The retained Stage 4.11.7 workflow remains at its last documented revision 12 with QA attempt 1 running and an unknown backend outcome. It was not recovered or changed.
- Production recovery-key provisioning is blocked on genuine human authorization and independent fingerprint verification. No recovery decision was signed or executed.
- The successful deterministic eleven-step test is not a live-model ten-agent acceptance. Historical model-backed runs do not establish that the full workflow succeeds reliably.
- Prior Security, Performance, and Code Review model outputs were not all independently validated; see the linked stage reports.
- SonarQube is integrated but no authorized submission quality gate has been run. Six-hour autonomy is not established.
- The root `npm run dev` / `npm start` entry points currently print a bootstrap banner; use the integration test for the reproducible demo.

## Documentation and submission

- [Architecture](./docs/architecture.md)
- [Three-minute demo script](./docs/demo-script.md)
- [Reproducibility commands](./docs/reproducibility.md)
- [Evidence index](./docs/evidence-index.md)
- [Hackathon submission checklist](./docs/hackathon-submission-checklist.md)
- [Final submission evidence index](./artifacts/final-submission/evidence-index.md)
- [Final submission checklist](./artifacts/final-submission/submission-checklist.md)
- [Final submission readiness report](./artifacts/final-submission/final-readiness-report.md)
- [Completion assessment](./artifacts/two-hour-completion/final-completion-assessment.md)

**Submission status: conditional prototype.** Present the deterministic orchestration demo and its verified persistence/restart behavior, but do not claim recovery of the retained run, complete live ten-agent acceptance, a Sonar gate pass, or six-hour autonomy.

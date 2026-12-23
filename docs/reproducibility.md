# Reproducibility

These commands verify the current DEVGUARD AI source from PowerShell. They do not invoke paid or remote models, SonarQube, or the retained Stage 4.11.7 workflow/database. The continuation integration test creates and removes its own temporary SQLite fixture.

## 1. Check Node.js and npm

```powershell
Set-Location 'C:\Users\BhavyaSreeChennamset\Desktop\hackthon\devguard-ai'
node --version
npm --version
```

The implementation uses Node's built-in `node:sqlite` API. Node v24.21.0 was used for the verification recorded in this repository; use a supported Node version with that API.

## 2. Build

```powershell
npm run build
```

The `build` script runs TypeScript compilation and copies the SQLite schema into the build output.

## 3. Register and verify all ten agents

```powershell
npx tsx -e "import { AgentRegistry } from './src/orchestration/agent-registry'; import { registerAllDevguardAgents } from './src/orchestration/agent-definitions'; const registry = new AgentRegistry(); registerAllDevguardAgents(registry); const agents = registry.getAll().map(agent => agent.id).sort(); console.log(JSON.stringify({ count: agents.length, agents }, null, 2)); if (agents.length !== 10) process.exit(1);"
```

Expected: JSON with `count: 10` and ten distinct IDs. This verifies registration only, not live agent execution.

## 4. Run focused integration and restart tests

```powershell
npx vitest run tests/unit/orchestration/agent-registry.test.ts tests/integration/orchestration/engineering-coordinator-continuation.test.ts tests/integration/orchestration/recovery-crash-resilience.test.ts tests/integration/orchestration/stage-4-11-4-5-finalization.test.ts tests/integration/orchestration/stage-4-10-agents.test.ts
```

The end-to-end continuation fixture uses a fresh temporary database and deterministic fake backends. It does not target `artifacts/stage-4.11.7/engineering-acceptance.sqlite`.

## 5. Run the complete test suite

```powershell
npx vitest run --reporter=dot
```

The full suite result recorded for this checkout is 74 files, 934 passed, and 3 skipped. Re-running the full suite takes longer than the three-minute demo and is optional for documentation-only changes.

## 6. Inspect Git branch and worktrees

```powershell
git branch --show-current
git rev-parse --short HEAD
git status --short
git worktree list
```

These are read-only inspections. This checkout already has substantial uncommitted changes; review the output and preserve them. Do not use reset, clean, checkout, stash, or other commands that discard work as part of this verification.

## Scope and safety

- The commands above do not read or write the retained Stage 4.11.7 database, WAL, or SHM files.
- Do not run the fixed-path historical script `scripts/run-stage-4-11-5-kill-demo.ts`; its result is linked as historical evidence.
- Do not run live-model smoke tests, SonarQube, recovery authorization, or Stage 4.12 as part of this reproducibility sequence.
- For the timed walkthrough, see [the demo script](./demo-script.md). For evidence scope, see [the final submission evidence index](../artifacts/final-submission/evidence-index.md).

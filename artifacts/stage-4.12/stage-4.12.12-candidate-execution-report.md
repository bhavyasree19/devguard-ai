# DEVGUARD AI — Stage 4.12.12 Candidate Execution Report

## Summary

Stage 4.12.12 adds a real local-model candidate-generation backend, isolated worktree validation hooks, candidate-generation status, and evidence-aware debate integration. The implementation reuses PatchProposal, PatchExecutor, SQLite, the existing scoring service, and the existing dashboard/API shell.

## Live model verification

- Ollama endpoint: `http://127.0.0.1:11434`
- Local model: `qwen2.5-coder:7b`
- Ollama availability: verified.
- Live API generation: attempted for a README documentation task with `maxCandidates: 2`.
- Result: both model replies were rejected as `UNAUTHORIZED_PROPOSAL` because the existing unified-diff validator rejected malformed hunk body lines.
- Persisted genuine candidates: 0.
- Model errors: recorded explicitly; no candidate was fabricated.

## Actual candidates generated

No candidate PatchProposal passed the existing patch validator and was persisted from the live probe. The live model was reachable, but rejected replies were not converted into candidates or fake alternatives.

## Model provenance

- Provider: local Ollama
- Model: `qwen2.5-coder:7b`
- Provider URL: loopback only
- Paid or remote models: not used

## Worktree isolation

- `SimulationWorktreeManager` supports unique candidate worktrees and owned cleanup.
- The common-baseline isolation test created two linked worktrees and confirmed both started at the same commit.
- A change in candidate A did not appear in candidate B.
- Candidate worktree patch application remains through `PatchExecutor`.
- Original working trees are not patched by the simulation service.
- No live candidate reached worktree application in the live probe because patch validation failed first.

## Validation behavior

The implementation persists:

- Patch validity.
- Worktree patch application.
- TypeScript build.
- Regression test execution.
- Static security analysis.
- Missing coverage/performance evidence as non-passing rather than inferred.

No genuine live candidate validation measurements were completed because the live generated patches were rejected before worktree application.

## Candidate ranking

- No live candidates were ranked.
- The existing deterministic ranking and eligibility service remains in place.
- Missing candidate evidence cannot become an eligible score.
- Human approval remains required.

## QA debate

The debate service now distinguishes caller-supplied fixtures from Ollama-generated candidates and uses persisted validation status in the challenge. No live candidate debate was started because no live candidate passed patch validation.

## Human approval

- Eligible candidates remain `REQUIRES_HUMAN_APPROVAL`.
- Approval is explicit and persisted.
- No merge or deployment is performed.

## API and dashboard

No-candidate and model-unavailable states are returned in simulation results. The dashboard reports `MODEL_UNAVAILABLE` when generation errors contain that code.

## Tests

- Build: passed.
- Candidate generation/API focused tests: 7 passed.
- Worktree common-baseline isolation test: passed.
- Full suite: 942 passed, 0 failed, 3 skipped.
- 186 suites passed.
- Targeted ESLint: passed.
- `git diff --check`: passed.

The baseline comparison improved from 937 passed to 942 passed with the 5 new candidate/API tests.

## Remaining limitations

- The live Qwen replies in this probe did not produce an accepted unified diff.
- Genuine multi-candidate worktree application was not completed in the live probe.
- Coverage and genuine performance evidence are not fabricated.
- Full equivalent build/test/security execution is implemented in code for generated candidates but was not exercised by an accepted live candidate.
- Real model output quality and patch validity remain model-dependent.

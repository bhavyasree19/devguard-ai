# Stage 4.11.6 - Code Review grounding remediation and evidence reliability

## Verdict: VERIFIED, with limitations on how strong the live review is
All ten acceptance criteria are met. The live reviewer, run against a fresh disposable change, executed and persisted a grounded result on the second live attempt. The first live attempt failed and is preserved. The successful review has no findings, so it shows correct context and persistence, not strong code inspection (see Limitations).

## Original failure and root cause
See `root-cause-analysis.md`. Execution `270a791c-5389-4243-8f37-262e773e6470` cited `return true;` as `repository_file`. The reviewer received only the diff and no current file, and the diff did not separate removed from current code, although its rules told it to cite a `repository_file` source that was never supplied. It took the removed line `-return true;` as current text. The validator rejected it correctly. The Stage 4.11.5 artifacts are untouched.

## Code changes
- `code-review-debate-backend.ts`
  - The prompt has separately delimited sources: `git_diff`, one `repository_file` per changed file (CURRENT contents, line-numbered, with line count and sha256), `requirement` and `test_result`. It states that `-` lines are removed code.
  - It instructs the model to set `lineNumber` to null.
  - It fails closed with `REVIEW_CONTEXT_UNAVAILABLE`, `REVIEW_CONTEXT_TOO_LARGE` (over 24,000 characters per file, never truncated) or `STALE_REVIEW_CONTEXT` (diff disagrees with the current file).
- `code-review-grounding.ts`: exact untrimmed quotations; declared-side `git_diff` matching (removed text needs `diffSide: "old"`); stricter top-level references (bare removed-only text rejected, whole `-` lines accepted); stale-version detection; **line numbers derived from the verified snippet** (approved change).
- `stage-4-10.ts`: optional `diffSide`; quotations no longer trimmed by the schema.
- Tests: new `code-review-grounding-regression.test.ts` (18 tests); two existing test files adjusted (see below). New script `scripts/run-stage-4-11-6-live-review.ts`.

## Line-number change (approved by the project owner)
A model-supplied line number no longer decides validity. After the snippet is verified exactly, the stored line number is computed from it: a unique location is used; if the snippet occurs several times the model's number is kept only when it is a real location, otherwise null; requirement and test evidence get null. This **relaxes** the earlier rule that rejected a wrong line number: a correct quotation with a wrong line is now accepted with the corrected line. Ungrounded quotations are still rejected whatever line is cited. The existing test `code-review-grounding.test.ts` ("bad finding line") was updated accordingly: wrong line 42 is now accepted with verified line 7.

## Validation rules now enforced
1. Findings must name a changed file.
2. Snippets are exact substrings of the declared source: the current file for `repository_file`; the new side (default) or old side (`diffSide: "old"`) for `git_diff`; the supplied requirement or test text.
3. Evidence references must be whole diff lines, new-side diff text, the commit reference, a changed-file path, a `file:line` in the current file, or exact requirement, test or current-file text.
4. Classification stays separate from confirmation (suggestion cannot be confirmed).
5. The diff must match the current file, and context is never truncated.

## Regression tests
18 new tests, all passing, covering the 16 required scenarios (the original `return true;` case is rejected as `repository_file`, as `git_diff` and as a bare reference), derived line numbers, and the labeled prompt. `stage-4-10-backends.test.ts`: two review tests now use a repository whose current file matches the sample diff (asserted codes unchanged).

## Live Code Review
- **Attempt 1** (preserved in `attempt-1/`): workflow `stage-4-11-6-live-review-20261223050033-a7977bd0`. Developer `731cf7aa-7749-41ef-824b-a243ee506551` succeeded; Code Review `704804ac-4ef6-4c18-b7c8-9de2189a04af` **failed** `INVALID_LINE_REFERENCE` (a real quotation, cited on line 2 instead of 3). Not retried.
- **Attempt 2**, after the approved line-number change, on a **new** disposable repository, worktree, database and workflow `stage-4-11-6-live-review-20261223050806-9e126420`. It is not a retry of the failed execution, and no override was used.
  - Developer `b4f9872a-813e-4de6-b1c9-07794e17d74a` succeeded; 4 of 4 regression tests passed.
  - Reviewer input: the real diff, the current file, 3 requirements and 4 real test results (`reviewer-input-*`).
  - Code Review `de3b1ffc-26cb-4ac2-817f-d74fa2188236` **succeeded**: APPROVE, 0 findings, 4 evidence references (all exact test-result strings, grounded).
  - Persisted after reopen: both executions stored, integrity check ok, 0 override rows.

## Quality
- Full suite: 72 files, 911 passed, 3 skipped, 0 failed (focused grounding, backend, contract and structured-JSON tests all pass).
- Coverage: 88.32% statements, 78.34% branches, 93.88% functions, 90.02% lines. Build: pass.
- Lint on the changed source, new test and new script: clean. `stage-4-10-backends.test.ts` and `code-review-grounding.test.ts` each have a pre-existing `import()` type-annotation lint error on lines I did not write; not fixed.
- SonarQube: NOT_RUN (no separate project; the real `bhavyasree19` project was not used).

## Limitations and risks
- **The successful review is weak.** It returned no findings and cited only test results, so it did not show the reviewer pointing at a source line, and the derived line-number path was not exercised live (only by unit tests).
- The debate rounds are model-written dialogue; grounding does not validate prose.
- Attempt 1 failed live; attempt 2 succeeded after a design change, so there is one pass out of two real runs, not a measured reliability.
- Grounding proves a quote exists, not that claims about it are true.
- The isolated two-step workflow does not exercise the human approval gate, and the Stage 4.11.5 workflow is still stopped at its original Code Review failure.

Artifacts: `stage-4.11.6-report.json`, `root-cause-analysis.md`, `grounding-regression-results.json`, `live-review-evidence.json`, `reviewer-input-diff.patch`, `reviewer-input-current-file.js`, `attempt-1/`, logs. Nothing was committed or pushed. Stage 4.11.7 not started.

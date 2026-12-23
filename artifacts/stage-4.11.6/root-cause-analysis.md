# Stage 4.11.6 - Root-cause analysis of the Stage 4.11.5 Code Review failure

Failed execution: `270a791c-5389-4243-8f37-262e773e6470` (step `code-review`, agent `code-review-debate`).
Failure: `UNGROUNDED_REVIEW_EVIDENCE` - `Finding "FIND-001" cited evidenceSnippet not found in repository_file: "return true;"`.
The Stage 4.11.5 artifacts were read only and are unchanged.

## What the model produced (`artifacts/stage-4.11.5/diagnostics/code-review-270a791c-....json`)
`FIND-001` had `evidenceSource: "repository_file"`, `affectedFile: "src/password-reset.js"`, `lineNumber: null`, `evidenceSnippet: "return true;"`, explanation "The current implementation always returns true". Its debate round had the developer arguing that the implementation "is correct and meets the requirements" while the evidence presented was `src/password-reset.js:lines 1-9`.

## Pipeline trace, with the evidence for each stage
| # | Stage | Finding | Source evidence |
|---|---|---|---|
| 1 | Developer Git diff | Correct. | The reviewer's `input.diff` in `execution-evidence.json` equals `actual-diff.patch` (the only difference is a trailing newline). It shows `-return true;` followed by three `+` lines. |
| 2 | Changed-file collection | Correct. | `buildGroundingSources` found `src/password-reset.js` via the `+++ b/` header; the model's `changedFiles` matched. |
| 3 | Repository file retrieval | Correct but **unused by the prompt**. | The validator read the current file from the worktree (post-change, no `return true;`). `code-review-debate-backend.ts` (before this stage) never put that content into the prompt. |
| 4 | Review context | **Defect.** | The prompt had: reference, `Actual diff`, changed-file names, new-side line range, requirements, test results and context. The recorded input has no `verifiedTestResults` (the Stage 4.11.5 script passed none even though the Developer regression tests had passed) and no `context`. No current file text and no source-version information were supplied. |
| 5 | Prompt generation | **Defect.** | The grounding rules told the model that `evidenceSource` may be `repository_file` and that a snippet "must be an exact verbatim substring copied from that exact evidenceSource", but no `repository_file` source existed in the prompt. The diff was a single unlabeled block in which removed (`-`) and current lines looked alike. Nothing said removed lines no longer exist. |
| 6 | Omega / Qwen execution | Model error, enabled by 4-5. | With only a diff to read, the 7B model took the removed line `-return true;` (the only place `return true;` appears) as the file's content and labeled it `repository_file`. |
| 7 | JSON parsing | Correct. | The output parsed. |
| 8 | Zod validation | Correct, but with a flaw. | `CodeReviewOutputSchema` passed. The shared `text()` helper trims strings, so quotations were silently trimmed before grounding. |
| 9 | Grounding validation | Correctly **rejected** the finding. | `matchesRepositoryFile` searched the current file and `return true;` is not in it. See "Validator weaknesses" below. |
| 10 | Persisted failure evidence | Correct. | The execution is stored as `failed` with the error code, and the raw model output and rejected reference are in `diagnostics/`. |

## Answers to the specific questions
- **Original source instead of post-change source?** The reviewer received no source file at all; it saw only the diff, whose `-` line carries the original source. The repository file on disk was the post-change source.
- **Diff parsed incorrectly?** No. The diff text is identical to the Git output and the hunk header `@@ -1,7 +1,9 @@` is consistent with its body.
- **Old and new line numbers confused?** The model cited no line number (`null`), so this did not cause the failure. The validator did, however, accept an old-side or new-side number interchangeably, which is a latent weakness.
- **File content truncated?** No. Nothing was truncated because no file content was supplied.
- **Evidence associated with the wrong file?** No, there is one changed file.
- **Stale developer context?** Not the cause. The Developer execution `849d27e6-d091-40b8-9ec4-b340cf9b9e93` had completed and its regression tests passed.
- **Multiple source versions mixed?** Yes, in the sense that matters: the prompt's only text from the old version (`-return true;`) sat in the same undifferentiated block as the current version, and the model was told to cite a `repository_file` source that was not provided.

## Root cause
**The reviewer was asked to cite the current repository file but was never given it, and the diff it was given did not distinguish removed (stale) code from current code.** The model mislabeled a removed diff line as current repository text. The validator rejected it correctly.
The fix therefore belongs in the reviewer's context, not in loosening the validator.

## Validator weaknesses found while tracing (tightened in this stage, none loosened)
1. Quotations were trimmed by the schema (`text()`), so a snippet differing only in surrounding whitespace was accepted.
2. A `git_diff` snippet that existed only on a removed line was accepted exactly like current code, so the same stale claim labeled `git_diff` would have passed grounding.
3. Bare `return true;` was accepted as a top-level evidence reference because the raw diff string contained it inside the line `-return true;`.
4. Line numbers were valid against either the old or new side and were not checked against the quoted text, so a real snippet could be paired with an unrelated line.
5. Nothing detected a diff whose new side disagreed with the current file (mixed versions), and over-large files could not be handled except by silent omission.

## Remaining limit
Grounding proves a quotation exists where it is claimed to. It cannot prove the claim made about it is true (for example, a model can still quote real current code and misdescribe it).

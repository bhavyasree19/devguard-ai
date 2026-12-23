# DEVGUARD AI — Submission Checklist

This checklist records evidence available in the repository. An unchecked item is not assumed complete; organizer-specific requirements must be confirmed by the team.

## Project package

- [x] Project overview and limitations are documented in [`README.md`](../../README.md).
- [x] Architecture and implemented component boundaries are documented in [`docs/architecture.md`](../../docs/architecture.md).
- [x] Reproducible PowerShell commands are documented in [`docs/reproducibility.md`](../../docs/reproducibility.md).
- [x] A timed demo script is prepared in [`docs/demo-script.md`](../../docs/demo-script.md).
- [x] Existing implementation, tests, and reports are indexed in [`evidence-index.md`](./evidence-index.md).
- [x] Final readiness decision and blockers are documented in [`final-readiness-report.md`](./final-readiness-report.md).

## Technical evidence and review

- [x] Ten-agent registration runtime check passed.
- [x] Deterministic isolated eleven-step orchestration and restart continuation passed.
- [x] Build passed in the recorded verification.
- [x] Full suite result recorded: 74 files, 934 passed, 3 skipped.
- [x] SQLite persistence, lineage, and crash-boundary tests are indexed.
- [x] Historical process-kill evidence is labeled deterministic and not live-model evidence.
- [ ] Complete live-model ten-agent acceptance — **NOT VERIFIED**; previous live acceptance stopped after seven successful steps at a Code Review grounding failure.
- [ ] SonarQube Cloud connected to the submission project — **NOT VERIFIED**.
- [ ] Main-branch SonarQube quality gate passing — **NOT VERIFIED**.
- [ ] Six-hour autonomous Omega execution — **NOT VERIFIED**.
- [ ] Required timestamped autonomy logs — **NOT VERIFIED**.
- [ ] Live-model pull-the-plug demonstration — **NOT VERIFIED**.

## Recording and presentation

- [x] Three-minute narration and proof boundaries are prepared.
- [ ] Record the demo and check the final recording duration is at most three minutes.
- [ ] Review the recording for accurate terminal output and clear “deterministic test backend” labeling.
- [ ] Confirm that no credentials, private keys, or unrelated personal data appear on screen.
- [ ] Do not run or show the fixed-path historical kill-demo script as a live demo.

## Repository and publication

- [ ] Confirm GitHub repository visibility (public/private) and the submission URL using the actual repository settings — **NOT VERIFIED**.
- [ ] Review branch, commit, and dirty worktree; select intended submission files without discarding existing work.
- [ ] Review evidence links, artifact provenance, and limitations before submitting.
- [ ] Complete a final secret scan of files intended for publication; do not include secret values in reports or screenshots.
- [ ] Confirm no Stage 4.12 implementation or retained Stage 4.11.7 state change is included unintentionally.

## Sponsor and organizer requirements

- [ ] Confirm sponsor-tool requirements and required evidence with the event organizers.
- [ ] Submit required sponsor feedback forms — **NOT VERIFIED**.
- [ ] Submit any required team/project details and general event feedback form — **NOT VERIFIED**.
- [ ] Confirm final submission category, deadline, team names, and demo/video requirements.

## Eligibility decision

**Do not mark the project fully eligible based on assumptions.** The current evidence supports a conditional deterministic prototype demo only. Live autonomy, SonarQube gate, six-hour logs, live-model pull-the-plug evidence, public repository visibility, and sponsor feedback submission remain unverified.

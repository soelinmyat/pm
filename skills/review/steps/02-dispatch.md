---
name: Dispatch reviewers
order: 2
description: Run the target-planned read-only wave and collect schema-valid context-separated results
requires:
  - ../references/evidence-contract.md
  - ../references/reviewer-briefs.md
  - ../../../references/trust-model.md
  - ../../dev/references/agent-runtime.md
---

## Goal

Produce exactly one hash-bound JSON result for every physical reviewer in `target.json`, with a verdict for every assigned logical lens.

## How

1. Read the target, reviewer briefs, personas, project instructions, AGENTS/CLAUDE conventions, acceptance criteria, and exact diff. Do not give reviewers prior findings or the intended answer.
2. Verify risk routing before dispatch. When the target's bound Dev context says `security_review_required: true`, require `security` to appear in logical applicability and exactly one allocation row. A missing, duplicate, or folded security assignment is a target-contract failure: stop and regenerate after fixing the routing input. Do not ask a bug/edge reviewer to cover it implicitly.
3. Use the scoped review exception to dispatch all planned physical reviewers in one read-only parallel wave when native subagents are available. This is requested context separation for variance reduction, not an independent security principal. With one physical reviewer or no safe subagent capability, run assigned lenses sequentially without mixing their verdict sections and describe the fallback as shared-orchestrator execution.
4. Give each reviewer only its assigned lenses, exact target binding, runtime/profile identity, changed files, diff, acceptance criteria, and the shared JSON schema. Include the security risk inspection brief only for a worker assigned `security`, and give it the whole section, its trust model paragraph included. A multi-lens reviewer must return an isolated verdict for each lens.
5. Require evidence locators that the checker can resolve. Source/test/contract/design-token evidence uses `path:line[-line]` against the frozen source commit. Trace/benchmark uses `artifact:path#literal-locator` plus the artifact's exact `sha256`; upstream-gate evidence uses a project-relative JSON artifact path plus its exact `sha256`, recognized outcome, and `commit` equal to the target source commit. For `changed-hunk-anchor-v1` targets, require 1–8 causal anchors per finding: `head` for current changed lines, `base` for removed lines, or `path` only for non-textual changes without hunks. Each line anchor overlaps Git-backed evidence on the same causal path; every anchor names an affected primary/evidence locator and explains the cause/effect relation in one bounded line. The primary line may be unchanged and effects may cross files, but the anchor must bind the change that caused the finding to the location it affects.
6. Save exactly one file per allocation row at `.pm/dev-sessions/{slug}/review/runs/{RUN_ID}/round-{N}/results/{worker-id}.json`, deriving `{RUN_ID}` and `{N}` from the target. Do not repair malformed reviewer JSON by inventing content; re-dispatch that worker once with the validation error.
7. Reviewers are read-only. They do not edit, commit, push, update gates, or decide product/design questions.
8. Never cap how many findings a formal reviewer may return below the checker's own limits (24 findings and 7,200 rendered characters per round). Tell reviewers the budget, and that critical and high findings come first; do not ask for "at most N findings". An arbitrary count throttles discovery and turns one review into many rounds.

### Exhaustive sweep (before a formal wave)

**Goal:** surface every issue reviewers can find in one pass, outside the formal report budget, so the formal round confirms a finished change instead of discovering problems a few at a time.

**When:** before the first formal round when the routed size is M or larger, or the diff touches persisted state, files, locks, concurrency or external effects; and before the next formal round after any formal round fails. Skip it for XS/S changes without those risks.

**How:**
- Run it at the current HEAD *before* freezing the formal target. Dispatch the same planned lenses with the same briefs (`reviewer-briefs.md` § Exhaustive sweep brief), read-only, in one parallel wave.
- Do not cap the number of findings and do not apply the round text budget. Ask each reviewer to group findings by root cause.
- Save raw outputs at `.pm/dev-sessions/{slug}/review/sweeps/{commit}/{worker-id}.json`. This folder is advisory: it is never bound into a target, result or report, and never satisfies a lens or a gate.
- Triage every finding as `fix` or `reject` (with a one-line reason) in `review/sweeps/{commit}/triage.md`.
- Fix all `fix` findings in one batch, applying the class rule in `04-resolve.md` (fix every path that shares the root cause). Run the relevant tests and commit.
- Then freeze the formal target for the new HEAD and run the formal wave above.

**Done when:** every sweep finding is triaged, all `fix` findings are committed together with passing tests, and the formal target is frozen at that commit.

## Done-when

- Every planned worker produced one result bound to the exact target, source identity, runtime, and assigned lens list.
- Risk-triggered security work has one distinct `security` verdict with the concrete brief applied.
- Each assigned lens has exactly one `clean` or `findings` verdict whose outcome agrees with emitted findings.
- Every finding has deterministic identity, concrete evidence, ownership, fix kind, and an advisory verification plan that is never executed directly.
- When a sweep was due (M+ or state/concurrency/external-effect risk, or the previous formal round failed), it ran, was triaged, and its fixes are in the frozen commit.

**Advance:** proceed to Step 3 (Synthesize evidence).

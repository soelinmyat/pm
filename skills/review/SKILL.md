---
name: review
description: "Review committed source changes with bound findings, coverage and freshness checks. Use when reviewing a diff, branch or PR, or satisfying the Dev/Ship review gate; not visual critique or live QA."
---

# Review

## Purpose

Review the exact current branch diff for source correctness, contracts, tests, reuse, maintainability, efficiency, source-level design-system violations, and risk-triggered security failures. Produce a commit-bound `target.json`, reviewer results, canonical `report.json`, and, when requested, readable `report.html` that Dev and Ship can verify without trusting a prose claim.

## Iron Law

**NEVER PASS REVIEW FROM UNBOUND, INCOMPLETE, OR STALE REVIEWER EVIDENCE.**

## When NOT to use

- For rendered hierarchy, density, responsive craft, or print presentation, use `pm:design-critique`.
- For live flows, navigation, integrations, and runtime state transitions, use QA inside `pm:dev`.
- Before implementation is committed; Review binds committed Git diff bytes.
- For product scope or architecture approval; return those decisions to Groom/RFC or the user.
- For the same HEAD when a checked `report.json` and gate row already pass current validation.
- For a bounded post-pass fix (at most 50 changed code lines inside the certified file set) or a content-identical rebase/amend after a passed round; use the delta-supplement protocol in `references/delta-supplement.md` (`scripts/review-delta.js`) instead of a new full round. Any failing freshness check falls back to a full round here.

**Workflow:** `review` | **Telemetry steps:** `target`, `dispatch`, `synthesize`, `resolve`, `publish`

Read `${CLAUDE_PLUGIN_ROOT}/references/skill-runtime.md` for path resolution, telemetry, and custom instructions.
Read `${CLAUDE_PLUGIN_ROOT}/references/writing.md` before generating any output.

## Ownership

| Gate | Owns |
|---|---|
| Review | Source correctness, contracts, tests, reuse, maintainability, efficiency, source-level design-system compliance, and security when required by the Dev risk route or conservatively inferred from a standalone diff |
| Design Critique | Rendered hierarchy, density, responsive/print craft, presentation accessibility |
| QA | Live behavior, navigation, state transitions, integrations, runtime recovery |

Review may create Design Critique or QA handoffs. Those handoffs stay visible but cannot block or pass Review. Canonical current JSON is sufficient source Review evidence; file count, risk and findings do not force report-rendering work. Optional HTML has its own presentation checks, and this does not reduce actual product UX gates.

## Status definitions

- `passed` — every applicable logical lens is current; no unresolved Review-owned high/critical finding, no unresolved disagreement.
- `failed` — current evidence contains Review-owned high/critical blockers that require a source fix and another round.
- `blocked` — disagreement, decision-required work, deferred blocker, material scope/risk change, or missing capability prevents a safe verdict.

## Workflow

Execute the ordered files in `${CLAUDE_PLUGIN_ROOT}/skills/review/steps/`. Resolve a same-named `.pm/workflows/review/` override first. Read the step's `requires` files before acting. Do not replace the scripts with a hand-written summary.

1. `01-target.md` — freeze Git identity, route logical lenses, and plan reviewer allocation.
2. `02-dispatch.md` — dispatch the planned read-only reviewers and collect exact JSON.
3. `03-synthesize.md` — validate, deduplicate, retain signals, and expose disagreement.
4. `04-resolve.md` — apply only safe fixes or explicit decisions; create a new complete round after mutation.
5. `05-publish.md` — publish and check the canonical machine and human reports, then update the gate row.

For a finalized mechanical/behavioral classification dispute whose reviewers now
agree on one remedy, follow the immutable reconciliation protocol in
`references/evidence-contract.md`; it can only strengthen the effective repair
classification and cannot grant product-decision authority.

Detailed schemas and identity rules live in `references/evidence-contract.md`. Reviewer calibration and JSON output live in `references/reviewer-briefs.md`.

Resolve session paths with `deriveSessionSlug` from `scripts/lib/session-slug.js`: a branch such as `codex/pm-dev-workflow-proposal` uses the slug `pm-dev-workflow-proposal`.

## Red Flags — Self-Check

- **"The finding sounds similar, so I can merge it."** Keep deterministic identity; semantic guessing can erase evidence.
- **"Confidence above 80 means the fix is safe."** Check Review ownership, dispute/decision state, and existing implementation authority. Behavioral corrections also need a bound Dev acceptance contract and observed red/green regression evidence; eligibility alone is not authorization or certification.
- **"Design Critique passed, so source design review is redundant."** Keep rendered craft and source-level design-system compliance in their distinct ownership domains.
- **"The bug or edge reviewer will notice security issues anyway."** Stop: security is a distinct risk-triggered lens; include its own verdict when `security_review_required` is true or a standalone diff touches security-sensitive paths or dependency manifests.
- **"I fixed the blocker, so the old results still count."** Stop and recertify because any source mutation invalidates the target/results/report chain.
- **"The reviewers worded the fix differently (or one called it dismissed), so I need the user to decide."** Stop: on conservative-merge targets neither is a decision. Fix the defect so every signal's impact is addressed, and let the next complete round verify; only a finding the independent adjudicator rules `decision-required` goes to the user.

## Escalation paths

- Product or architecture decision (after adjudication, when an acceptance contract exists): "Review found a decision outside source-quality authority: {issue}. Return to {pm:groom|pm:rfc} or decide explicitly before continuing."
- A finding flagged as needing a product decision: first run the independent adjudicator against the approved acceptance criteria. Only if it rules `decision-required`, ask: "Review needs one product decision: {adjudicator question}". Disagreement about remedy wording, fix kind or severity is not an escalation; fix at the strictest reading and continue.
- Three rounds without convergence: preserve the failed report, diagnose the observed cause, change the authorized scoped approach, and continue the same lineage with fresh checks. A counter alone cannot require human reapproval. Product/commercial decisions the adjudicator could not settle, material security/privacy/operational risk, unavailable dependencies, and evidence resource limits retain their actual blockers; a remedy-wording dispute never does on conservative-merge targets.
- Missing safe reviewer runtime: "The configured profile cannot provide structured read-only review safely. Switch/fix the profile or run the planned lenses inline-sequentially."

## Common rationalizations

| Rationalization | Reality |
|---|---|
| "I already inspected the diff while implementing." | Implementation context is not independent, structured review evidence. |
| "This is only a small task." | Route may reduce physical reviewers, never evidence freshness or required logical coverage. |
| "Capping each reviewer at two findings keeps the report in budget." | It throttles discovery to a few issues per round and multiplies rounds. Run an uncapped sweep first, then a formal round that states the budget without a count cap. |
| "I fixed the line the reviewer cited." | Siblings that share the root cause surface next round. Fix the whole class in one set. |
| "Reusing old results saves time." | Result bindings intentionally fail after any commit or diff change; the hash-bound freshness paths in `references/delta-supplement.md` are the only sanctioned exception. |
| "A handoff to QA means Review failed." | Handoffs are non-overlapping ownership, not Review blockers. |
| "One aggregate verdict is enough." | Each assigned lens needs its own clean/findings verdict and summary. |
| "A new run ID gives the reviewers a clean slate." | It erases unresolved failure history. Continue the active lineage with grounded recovery; advance the Dev decision version only for a genuine externally supplied decision. |

## Before marking done

- [ ] `runs/{run-id}/round-{N}/target.json`, every planned result, and the round report are preserved; a pass also publishes canonical `review/report.json`, plus `review/report.html` when presentation is required.
- [ ] The user confirmed the implementation scope, or the Dev/RFC session supplies it.
- [ ] When due (M+, a design-risk trigger, or after a failed round), an uncapped sweep ran, its `fix` groups are in the reviewed commit, and its `carry` groups reached the formal round.
- [ ] `review-check.js` passes against current HEAD and the authoritative remote base.
- [ ] All applicable logical lenses have exact verdict coverage; disputes and decisions are explicit.
- [ ] Review-owned blockers are resolved in a new complete round or the gate is reported failed/blocked.
- [ ] Structured eligibility and exact report hash pass, or the HTML artifact passes structural, locally observed browser viewport, accessibility, offline, and print checks.
- [ ] The `review` gate row points to the current checked report without deleting other gate rows.

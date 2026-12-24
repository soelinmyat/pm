---
name: Synthesize evidence
order: 3
description: Validate all results, merge exact identities, retain signals, and expose disagreements
requires:
  - ../references/evidence-contract.md
---

## Goal

Generate a mutable draft review report from current evidence without losing reviewer signals or hiding disagreements.

## How

1. Run `review-check.js --stage draft --write-report` with the target and every result path to write `round-{N}/draft-report.json`, initially omitting `--human-report`. Include `--decisions` only when an existing decision artifact belongs to this target and round, and `--adjudication round-{N}/adjudication.json` once step 4 has written one. For the canonical current source contract, retain `human_report: null` regardless of risk, file count, findings or round, skip draft HTML rendering, and recheck the draft with `--stage draft --from-report --report .../draft-report.json`; no browser is required. If HTML is explicitly requested, check eligibility on the mutable draft with `--human-report .../draft-report.html` before any immutable publication. Only after successful structured validation, an HTML-only layout-limit failure selects structured publication: retain or regenerate the complete structured draft without truncation and report the presentation limit. If eligible, render the bound HTML draft with `review-report.js --report .../draft-report.json --out .../draft-report.html` and validate it with the same draft checker arguments without `--write-report`. Legacy/unknown contracts reporting `HTML presentation required` retain their required presentation checks.
2. All other checker failures remain evidence failures. Apply Step 2’s worker retry limits, including its distinct native evidence procedure, without resetting counts; regenerate the target after Git drift; never patch hashes by hand. Repeat structured validation and requested HTML eligibility after adjudication or decisions change the draft.
3. Inspect canonical findings:
   - same deterministic ID becomes one finding with every reviewer signal retained;
   - maximum confidence and highest severity lead; confidence is never averaged;
   - on conservative-merge targets (1.16.0+), disagreement resolves to the strictest reading and remedy wording never disputes; only a disagreement about `decision_required` remains a dispute (legacy targets: severity spread, fix kind, remedy wording, disposition, or `decision_required` disputes);
   - every reviewer signal remains Review-owned; proposed Design Critique/QA handoffs are not authority.
4. **Adjudicate decision flags before finalizing.** On conservative-merge targets (1.16.0+) bound to a non-empty Dev acceptance contract, any `decision_required` finding must be adjudicated before the round can finalize; the checker refuses a final report without it. Dispatch one independent adjudicator per `references/reviewer-briefs.md` § Decision adjudicator brief, write `round-{N}/adjudication.json`, and rerun the draft check with `--adjudication`. A `within-approved-scope` verdict turns the flag into an ordinary open blocker for the fix loop; a `decision-required` verdict keeps the round blocked and its `next_action` carries the one question to ask. Never ask the user before the adjudicator has ruled. Without a non-empty acceptance contract (for example a standalone review) a decision-required finding cannot be adjudicated: it stays blocked, and the person gets one question naming the choice, built from the finding's issue and impact.
5. Use the generated `auto_fix_eligible` list as a ceiling, not a command. Do not auto-fix anything absent from it.
6. If outcome is `passed`, continue to publishing. If `failed`, continue to the fix loop. If `blocked`, check why: only a finding the adjudicator ruled `decision-required` (or an unadjudicable one when no acceptance contract exists), a deferred blocker or a recovery decision goes through the explicit decision/capability path — ask exactly the adjudicator's question, or one question built from the finding when there is no adjudicator. Nothing else in Review needs a person.

## Done-when

- The checker recomputed Git identity and accepted exact logical coverage.
- `draft-report.json` preserves result bindings, signals, disputes, blockers, handoffs, and next action without finalizing the round.
- Outcome follows machine policy; no prose override changes it.

**Advance:** proceed to Step 4 (Resolve blockers).

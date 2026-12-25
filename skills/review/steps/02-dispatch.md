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
6. Save exactly one file per allocation row at `.pm/dev-sessions/{slug}/review/runs/{RUN_ID}/round-{N}/results/{worker-id}.json`, deriving `{RUN_ID}` and `{N}` from the target. Do not repair malformed reviewer JSON by inventing content; preserve the original output, receipt and checker diagnostics before re-dispatching that worker once with the validation error. For native evidence failures use the procedure below.
7. After a reviewer's own independent pass, give it the sweep's `carry` groups for its lenses as unverified hypotheses (the one exception to not sharing prior findings). It reports a carried group as a formal finding only when it substantiates it with its own evidence; otherwise it ignores it.
7a. Reviewers are read-only. They do not edit, commit, push, update gates, or decide product/design questions.
8. Structured evidence is the default. Share the 24-finding round limit across reviewers; retain per-field, evidence, JSON and I/O limits. Do not assign aggregate character shares or redispatch for aggregate prose overflow. Never add a smaller finding-count cap. If the round exceeds 24 findings, re-dispatch the largest result once (break ties by lexicographically lowest worker ID) to group only otherwise identical signals, retaining every citation. With verified grouping history, a structured round may retain up to 48 signals including the fresh independent pass. Above 48 stop and report the resource limit. Never request another grouping or drop distinct findings. Only explicitly requested HTML has a 7,200-character combined finding and adjudication layout budget. Check that eligibility before publication; overflow selects structured publication without shortening findings.

### Import a completed grouping after count rejection

Only for a reserved native grouping whose independent and carry turns both completed but whose consolidation exceeded the old limit, use this exception to the missing-output stop below. Before synthesis, verify the original checksum inventory from the project root. Take the two lowercase SHA-256 values for `retry/{worker-id}/redispatch-independent.json` and `redispatch-carry.json` from that preserved inventory, in that order. Never generate replacement hashes from current files. Leave the canonical results, reservation, archives and receipts in place.

```bash
node "$PM_PLUGIN_ROOT/scripts/review-codex.js" "$target" "$worker_id" --import-grouping "$independent_sha" "$carry_sha" > "$unused_output"
```

Use a new output path outside the results directory. This validates existing observations without opening a thread or granting another attempt. If interrupted after receipt publication, repeat the identical import with the same hashes and a fresh output path. A sealed pending output resumes validation only. If `2.json` already exists, use its exact bytes under the ordinary interrupted-output rule. Only after exit zero install the exact output as that worker's canonical result. Keep all retained files for replay. Resume Step 3 with every worker and structured output. The import cannot clear a blocker or replace independent adjudication. If evidence is missing, inconsistent, unsealed or changed, stop blocked. Do not reconstruct an answer, delete a reservation or start a new lineage.

### Native Codex allocation

For formal results only (the advisory sweep below stays separate), for `codex-astra-floor` or legacy `codex-astra-63`, replace generic dispatch and the reviewer envelope with
`node "$PM_PLUGIN_ROOT/scripts/review-codex.js" "$target" "$worker_id" < "$brief"`
from the source root. Use the project-relative target path. Supply the assigned
brief, applicable evidence rules and acceptance criteria. The launcher appends
the verified committed diff. Ask for
only the verdicts and findings arrays inside one JSON object. Capture stdout to a new private temporary file. Never redirect over an existing result. Install successful stdout unchanged using step 6. Keep the launcher receipt beside the results directory. On launcher failure stop, preserve diagnostics
and fix the launcher. Inline fallback cannot certify this profile.
When step 7 applies, pass the project-relative file of this worker's carry
groups as a third argument after the worker ID. Keep those hypotheses out of
the initial brief. The launcher sends them after the independent answer,
checks both turns on the same thread and records the consolidated result.
On initial native carry, return combined `verdicts` and only substantiated
new records in `additional_findings`. The launcher and checker independently
append them to the exact first answer. Reused IDs and ambiguous overlaps
with an independent rule at the same range block composition. Both original
turns remain in the receipt. Legacy full answers and redispatches still
require unchanged independent findings. Never convert an old observation.
Startup is bounded to 2 minutes; independent and carry turns each have a fixed
30-minute budget starting at their turn request. Progress does not reset it.
Preserve the stage/elapsed diagnostic on timeout or process failure. A failed
launch supplies no passing result. Retry an unreserved transport failure only after diagnosis and only without completed observations. For either reserved evidence attempt below, never replay.
Allow 64 MiB of protocol traffic per worker and 4 MiB less 8 KiB of overhead for
the escaped final response, split equally between turns when carrying groups.
Keep initial completed turn diagnostics in `retry/{worker-id}/initial-{independent|carry}.json` even on parsing or consolidation failure. They cannot certify a result. If stdout delivery was interrupted after initial result publication, recover the identical `retry/{worker-id}/1.json` and run Step 3 validation. When a live lookup fails after the launcher has saved an initial or ordinary `N.pending.json` and its digest but before `N.json`, restore connectivity and repeat the same command. It validates the exact retained bytes without another launch. Never install pending bytes directly. Otherwise, if a completed observation exists without that file, preserve the orphan receipt and stop blocked. For a subsequent source correction see Incomplete native predecessor below. Never reconstruct a result from a receipt.

For every profile, verify actual provider, model and effort against the frozen
allocation before accepting output. If unavailable or different, stop. Never
copy a target identity into a mismatched worker response.

### Distinct native evidence failures before synthesis

Keep the frozen target, Dev lineage, run, round, worker and runtime unchanged. Preserve every launch diagnostic, result and launcher receipt, including unsuccessful attempts. A transport failure without a result cannot count as evidence. Never resume an expired thread.

The additional correction requires two evidence-only failures on a reproducible native full-index diff. For the ordinary malformed-result or Step 8 grouping redispatch, use the native command with carry and the checker errors. Repair only invalid fields. Group only otherwise identical signals by combining their citations and recomputing the ID. If no grouping preserves all signals, report the resource limit. Check every prior signal before accepting. Neither path qualifies for the additional correction. Mixed malformed outputs remain under the ordinary Step 6 limit and cannot qualify for the additional correction. The launcher retains each completed result exclusively before stdout, including mixed errors. Use the Step 3 checker diagnostics. Verify the original bytes at `round-{N}/retry/{worker-id}/1.json`. For the ordinary single redispatch run the normal native command with the original brief and a carry file containing checker errors and original sweep hypotheses. The launcher detects the archive, reserves the redispatch, binds the original bytes and supplies previous findings only after a fresh independent pass. Keep prior answers out of the independent prompt. Require the reviewer to substantiate each prior signal, preserving every field and citation except for adding verified evidence and recomputing the deterministic ID. Never invent or relabel citations. If interrupted, use the identical archived `2.json` when present. Without it stop blocked unless the sealed pending output above permits validation only. Accept a valid redispatch only after comparing all signals for loss or downgrade.

If the redispatch also fails evidence validation, verify the automatically retained bytes as `2.json` beside `1.json`. Neither failed output supersedes the other. For existing unfinished full-index targets with only one failed result, first copy its exact bytes to `1.json` and use the ordinary redispatch with carry. With two failed results copy both preserved failures byte-for-byte into these paths if absent. Never overwrite an archive. Only pre-1.16.23 targets may enter with a failed redispatch that missed earlier signals. Current targets require retention on the ordinary redispatch too. Without a reserved redispatch, a pre-1.16.23 second receipt may have only the original independent pass when no carry was required. The correction always requires both turns and must retain the union. Keep the original receipts in place. Before any accepted draft or final report, supply the original independent brief and a project-relative carry file with checker errors and original sweep hypotheses:

```bash
node "$PM_PLUGIN_ROOT/scripts/review-codex.js" "$target" "$worker_id" "$carry" --evidence-retry < "$brief"
```

The launcher rechecks both results and receipts and permits **one** extra launch per worker and round only for disjoint missing evidence requirements. It refuses other errors, repeated requirements and an existing reservation. It reserves before starting a fresh independent pass and supplies both sets of prior findings only during carry on that same thread. It retains bounded completed turn observations before parsing, including on consolidation failure. These diagnostics cannot certify a result. It archives the completed output as `3.json` and checks every prior signal and citation before emitting stdout. Never delete or reset the reservation. Any failure after reservation ends recovery, even for a new error. Preserve diagnostics and stop blocked. Never stack retries, regroup away findings or restart the lineage.

On success install the exact stdout bytes at the canonical worker result path. If interrupted after checked publication, use the identical retained `3.json` only with `checked.json` present. Resume Step 3 with every planned result. Synthesis verifies the correction and retained bindings. All usual checks and Step 4 blocker resolution still apply.

### Incomplete native predecessor

The first full round of a Dev session can stop permanently if one native reviewer changes an independent finding during carry. At initial dispatch retain stderr in a fresh `{worker-id}.err` beside the target. For a failed carry, retain the original empty stdout at the unused canonical result path exclusively. This remains a diagnostic only. Preserve the original zero-byte result, worker stderr (`{worker-id}.err`), both initial observations, and every peer's initial archive, pending bytes, digest, result and receipt. Preserve an independently retained `shasum -a 256` list over the project-relative target, all bound upstream snapshots, all files under `retry/`, `launcher/`, `results/` and every worker's stderr. For a successful peer, only the separate pin for `retry/{worker-id}/1.pending.json.sha256` may be absent. The file must still exist and contain exactly the 64 lowercase hexadecimal bytes of the independently pinned `1.pending.json` digest, without a newline. PM checks any supplied sidecar pin too. Store the checksum list, carry inputs and working logs outside the round directory. Only the listed evidence and optional worker briefs belong there. Never regenerate missing pins to accept changed evidence. Prior Dev Review history, a changed allocation, a recoverable pending answer, a reservation, another failed worker, an omitted independent ID, pending product decision, invalid evidence or an existing report excludes this path.

Verify the actual defect against the frozen source, add regression coverage and commit the correction on the same branch. Complete the required sweep and release preparation first. At the clean corrected commit run

```bash
node "$PM_PLUGIN_ROOT/scripts/review-check.js" --seal-incomplete "$target" "$pins"
```

If publication was interrupted with a complete temporary file, repeat the same seal command with the original pins and unchanged correction. Before sealing, PM rejects non-UTF-8 diffs and checks the minimum serialized native payload against the transport budget. Under the report lock PM rechecks branch, HEAD, Dev context and pinned bytes. Only a private, byte-identical temporary file or a second link to that exact published inode can be reconciled. Preserve malformed, competing or partial files and stop. A completed seal without an interrupted link cannot be replayed.

This reproduces the retention failure, checks the pins and requires a non-whitespace change at a head-side change anchor of an independent finding changed under the same ID, in a modified file at its original path in a descendant commit (base-only deletions and adjacent insertions do not qualify). Use PM's locked Acorn dependency. Only parseable JavaScript scripts (`.js`, `.cjs`) and modules (`.mjs`) up to 4 MiB qualify. At least one changed line within the anchor, the original changed hunk and a cited `source` evidence range must lose its original token sequence. The checker ignores comments and whitespace between tokens, preserves literal text, and compares against the entire corrected file. At least one decoded word or literal value on that line must also disappear from the entire file. Reordering, punctuation and changes between equivalent property spellings alone cannot qualify. Some real fixes will remain ineligible. This detects source changes only. Reproduce the original failure and verify the regression turns green on the corrected commit. During successor review, block unresolved defects even if the source comparison passed. Correction hunks containing multiline tokens or square-bracket expressions on either side cannot establish eligibility. This includes arrays and computed property keys. Unsupported or ambiguous cases can remain blocked. Confirm the change actually fixes the defect during independent review. The exclusively created round-one `report.json` records a blocked predecessor only. It supplies no gate or reviewer result. Freeze round two at that exact commit using the same Dev session, run ID, allocation and runtime with `--round 2 --prior-report "$round1/report.json"`. Run every reviewer afresh. The native launcher supplies both versions of every retained finding to its assigned reviewer only after the new independent turn. Recheck them against current evidence. Continue normal synthesis, adjudication, QA, verification and protected delivery. Never replay an old turn or edit a sealed file.

### Exhaustive sweep (before a formal wave)

**Goal:** surface every issue reviewers can find in one pass, outside the formal report budget, so the formal round confirms a finished change instead of discovering problems a few at a time.

**When:** before the first formal round when the routed size is M or larger (a standalone Review without a Dev session counts as M when `design-risks.md` applies), or when `../../dev/references/design-risks.md` applies to the diff (runtime file I/O or persisted state, locks, concurrency, external effects); and before the next formal round after any formal round fails. Skip it for XS/S changes without those risks. A genuinely advisory, read-only Review may run a sweep but never mutates source.

**How:**
- Run it at the current HEAD *before* freezing the formal target, against the authoritative remote base and three-dot diff resolved the same way target creation does. No target or allocation exists yet, so dispatch one read-only sweeper per applicable lens, decided by the same applicability rules as target creation (`deriveLensApplicability`). Give each sweeper the same context a formal reviewer gets (project instructions, acceptance criteria, exact diff) plus the briefs (`reviewer-briefs.md` § Exhaustive sweep brief) and the design-risk checklist. Honor the observed safe reviewer capacity: run lenses in batches, or sequentially when capacity is one, still producing exactly one output per lens.
- Do not cap the number of findings and do not apply the round text budget. Ask each sweeper to group findings by root cause.
- Save raw outputs at `.pm/dev-sessions/{slug}/review/sweeps/{commit}/attempt-{N}/{lens}.json`. Create each attempt directory exclusively (if it exists, take the next number) and never overwrite a file in it. Sweep notes are advisory and cheap to repeat: when an attempt is incomplete or its scope is in doubt, start a new attempt rather than validating or reusing the old one. The folder is advisory: it is never bound into a target, result or report, and never satisfies a lens or a gate. Triage only a complete attempt (every dispatched lens returned).
- Triage every group in `attempt-{N}/triage.md` as exactly one of:
  - `fix`: the root has itself verified the cited defect against the source, and it is a Review-owned defect with confidence 80 or higher, not disputed between sweepers, not decision-required, and within existing implementation authority and owned paths. (Sweep groups have no formal finding IDs, so these criteria stand in for the formal `auto_fix_eligible` list.) Behavioral fixes still need a failing then passing regression test. Fixing is required for critical and high groups; low and medium groups are fixed when cheap and in scope, otherwise carried. When the run has no implementation authority (an advisory, read-only Review) or a group is outside it, the group is `carry`, never `fix`, and nothing is committed.
  - `carry`: decision-required, disputed, out of scope, or needing external action. It is not fixed here; the formal round surfaces it through its normal decision or handoff path.
  - `reject`: with a one-line reason.
- Fix every `fix` group in one batch, applying the class rule in `04-resolve.md`. Run the relevant tests and commit.
- If the batch changed behavior, sweep the new HEAD once more (a new attempt) and fix its `fix` groups the same way. Stop after two sweeps of a change; the formal round decides the rest. Then freeze the formal target at the final HEAD and run the formal wave above. If the remote base moved between sweep and target, no re-sweep is needed: the formal round reviews the whole current diff.

**Done when:** every group in the final complete attempt is triaged, all `fix` groups (if any, and only under implementation authority) are committed together with passing tests, `carry` groups are listed for the formal round, and the formal target is frozen at that commit.

## Done-when

- Every planned worker produced one result bound to the exact target, source identity, runtime, and assigned lens list.
- Risk-triggered security work has one distinct `security` verdict with the concrete brief applied.
- Each assigned lens has exactly one `clean` or `findings` verdict whose outcome agrees with emitted findings.
- Every finding has deterministic identity, concrete evidence, ownership, fix kind, and an advisory verification plan that is never executed directly.
- When a sweep was due (M+, `design-risks.md` applies, or the previous formal round failed), it ran, was triaged, its `fix` groups are in the frozen commit, and its `carry` groups reached the formal reviewers.

**Advance:** proceed to Step 3 (Synthesize evidence).

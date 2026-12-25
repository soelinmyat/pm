# Review Evidence Contract

## Assurance and threat model

Review is a trusted-local-root workflow. It assumes the local user/root orchestrator, installed PM plugin and validators, operating system, selected model runtime, and browser process are honest. Repository content, reviewer prose, HTML, and imported artifacts are untrusted inputs. The contract detects stale, malformed, swapped, hidden, path-escaped, or accidentally edited evidence; it does not authenticate evidence against a malicious root with arbitrary filesystem and process control. This is the review case of the plugin-wide trust model in `${CLAUDE_PLUGIN_ROOT}/references/trust-model.md`.

Hashes bind the package's internal consistency and make post-production drift visible. They do not prove who produced an artifact or which process executed. The legacy allocation field `independent: true` requests context-separated reviewer execution for variance reduction; it is not an attestation of an independent security principal, and inline-sequential fallback shares the root orchestrator. Local keys, HMACs, nonces, timestamps, hardware-backed signatures, browser paths, or executable hashes are not adversarial controls when the same root can fabricate inputs or invoke the signer.

The default assurance level is `local-observation`. An optional future externally attested mode may bind the same package to a protected CI or other trusted service identity, but no external attestation is attempted by this contract.

Canonical current JSON is sufficient for source Review, including high-risk or non-passing reviews and later rounds. Its complete source/lens/finding/decision chain remains mandatory. HTML is optional presentation; actual product UI keeps its separate QA/Design Critique obligations. Choosing HTML retains its structural and browser checks. A missing browser does not erase source findings or prevent canonical JSON publication.

## Browser compatibility and method context

Read `${CLAUDE_PLUGIN_ROOT}/references/browser-evidence-preflight.md` at target creation when HTML may be required and recheck it before collection. Current tool documentation and executor policy determine permitted methods; this evidence contract does not authorize a separate browser or CDP. Retain bounded session-local method context through supported evidence/dispatch inputs, reuse it for unchanged retries within existing authority, and refresh it when capabilities, policy, target or action scope change. Context is not approval and cannot override platform cross-thread authorization.

CUA observations may supplement a narrative but do not replace the renderer's browser-computed metrics, marker observations and compact/full manifest. There is no trusted CUA producer for product-UI route schema v2; do not confuse that Design Critique capture contract with Review presentation or QA receipts. An unavailable collector blocks required presentation while retaining the source findings. Only the existing checker may select compact HTML evidence; missing browser access never authorizes fabricated observations or producer impersonation. Structured source publication is independent of browser availability.

## Files

Reviewer findings may optionally carry `remediation_agreement` with unique `finding_ids` (including the current finding) and a bounded nonempty `remedy`. All signals for every named ID must confirm exactly the same group and remedy, with at least two distinct planned reviewers. Result target/source/run/round bindings remain mandatory. Without a classification field this additive clarification resolves only fix-prose disagreement. On supported targets, unanimous agreements may also declare `fix_kind: behavioral`: mechanical/behavioral signals then use the stricter behavioral classification while every original signal remains intact. This never weakens a behavioral repair to mechanical or clears severity, ownership, disposition, product-decision or other authority conflicts. Canonical findings retain original signals and add `agreed_fix`; human reports show both. Original result files must be preserved and clarified results supplied separately before round finalization. On conservative-merge targets (generator 1.16.0+) clarification is optional: it only adds a shared `agreed_fix` for display, because differing remedy wording no longer blocks. Legacy targets keep their original disagreement handling. Like reviewer results generally, these are local observations, not cryptographic identity attestations.

Store the chain under `.pm/dev-sessions/{slug}/review/`:

```text
runs/{run-id}/
  round-1/
    target.json
    results/{worker-id}.json
    clarifications/{worker-id}.json # optional additive agreement; original required unchanged
    decisions.json        # only when decisions exist
    draft-report.json     # mutable synthesis before decisions
    draft-report.html     # only when draft presentation requires HTML
    report.json           # retained when the round does not pass
    report.html
  round-2/                 # created only after source mutation
  round-3/                 # diagnosis threshold
  round-4/                 # grounded scoped recovery; same run, fresh source
report.json              # canonical passing projection only
report.html              # required only for HTML presentation
renders/
  manifest.json          # hash-binds canonical viewports, full pages, metrics, and print
supplements/
  pending.json           # in-flight delta review request (deleted on record)
  supplement-{N}.json    # hash-bound passed delta reviews, N = 1..2
  rejected-*.json        # audit records of failed delta reviews
```

Each fresh Review invocation gets a new kebab-case run directory only when no unfinished lineage exists for the same Dev run and decision version. An unfinished Dev lineage owns its run ID through every consecutive round; changing the run ID cannot reset retained failure history. A new lineage is allowed after the latest one passes, or after explicit direction advances the Dev decision version. Synthesis first attempts structured draft publication without `--human-report`. Eligible drafts retain `human_report: null` and are rechecked without a browser; only `HTML presentation required` selects a bound and validated draft HTML fallback. Synthesis may overwrite only `runs/{run-id}/round-N/draft-report.json` and, when required, `draft-report.html` while decisions are pending. Finalize the round report exactly once after decisions. Never overwrite a finalized prior run or round: later rounds bind the exact preceding report path. A passing round is projected to the canonical root `report.json` and, when required, `report.html` for Dev/Ship gate discovery; its target and result bindings still point into the run directory.

A finalized passing round may be the immutable predecessor of a later full review when corrective source changes were made before its canonical projection. The later round stays in the same run and binds exactly the immediately preceding round; it requires a changed descendant commit and fresh complete reviewer results. The checker revalidates the predecessor's entire finalized report and frozen Git evidence regardless of its outcome. This supports already-created targets without rewriting their history. A passing predecessor alone never certifies the changed source. Once the latest pass is canonically projected, target creation still requires a new round-1 run.

For structured publication the canonical gate row binds `report.json` with its raw `report_sha256` and no render manifest. For HTML publication the canonical gate row binds `renders/manifest.json` with `render_manifest` and raw `render_manifest_sha256`. The manifest's source hash equals the canonical `report.html` bytes. Full presentation (schema 1) retains desktop, tablet, and narrow viewport plus full-page PNGs and print PDF with project-relative paths, byte counts, dimensions/pages, and `sha256:` hashes. Automatic compact presentation (schema 2) retains current DOM metrics at all three viewports, a desktop viewport PNG, current rendered marker proof, and `print: null`. Its `presentation` binds the exact report, target, current renderer and template hashes under `bounded-review-content-v1`. Compact eligibility is derived again at gate time: a current schema-v2 passing target/report, at most two bounded low/medium findings, no disputes/decisions or design/security review risk, and no presentation-source changes. Variable text budgets and markup/control-character detection send complex content to full evidence. Compact HTML must exactly equal the current canonical generator output and pass the normal structural, accessibility, offline and sanitization checks. Unknown policy/schema, incomplete evidence, custom HTML, or changed bound inputs cannot claim compact evidence; the full route remains required. Presentation routing never changes logical source-review coverage or outcome. The renderer descriptor-reads a bounded canonical HTML baseline, observes the exact canonical file URL, and rechecks its path identity and digest after every viewport, full-page, print, metrics, and marker observation. A separate filesystem-event watcher makes even transient change-and-restore activity fail. Metrics and marker probes evaluate through Chromium's debugging channel in the already loaded canonical page, so they preserve the same URL and resource base as screenshots. This preserves relative resources and URL semantics without writing beside the source. It also retains locally observed browser-computed `data-review-*` marker visibility and an `observation` record: assurance level, producer/plugin version, canonical executable path, executable SHA-256 before and after capture, Chromium-family version, and canonical invocation-configuration digest. Executable drift during capture fails. These fields detect accidental drift or substitution; a malicious local root can forge the complete record. Gate-time validation rechecks the frozen package without launching a browser or contacting the network. Compact evidence additionally rechecks the current canonical renderer/template identity; upgrading either requires fresh presentation evidence.

New Review targets and delta supplements bind `source.diff_format: "full-index-v1"`: binary diff hashes use complete object IDs, independent of repository growth and automatic abbreviation width. For retained records without this field, validation reproduces the complete trusted Git diff at bounded historical abbreviation widths and accepts only an exact match to the original SHA-256. It never rewrites targets, results or reports, and retains source ancestry, file inventory, current-base, scope and delta-budget checks. Unknown formats fail closed; marked full-index records cannot fall back to abbreviated output. A historical collision that prevents exact reproduction remains blocked.

Source inventory and content identity use Git three-dot semantics against the live authoritative remote-default object. A feature branch may legitimately diverge from that object; frozen validation authenticates both commits and their merge base rather than requiring the moving default-branch tip to be a linear ancestor. Deleted-file line evidence resolves from that merge base.

Review JSON bindings (targets, results, decisions, reports, gate-row references, and retained render payloads) use project-relative regular-file paths. Inputs are opened once with no-follow semantics, identity-checked, byte-bounded, and read through the same descriptor. Target, machine-report, and HTML publication descends from an anchored project-root child process and creates plus commits the temporary file relative to the opened directory, so an ancestor swap cannot redirect the write. Publication returns explicit `committed` and `directory_synced` state. Known platform limitations (`EBADF`, `EINVAL`, `EISDIR`, `ENOSYS`, `ENOTSUP`, `EPERM`) are exposed as non-blocking `directory_sync_error` warnings; genuine storage errors such as `EIO` block the workflow with an explicit committed/do-not-retry error. Traversal, absolute retained paths, stale bindings, unknown fields, and JSON over 4 MiB fail.

## Target

Generate `target.json` with `scripts/review-target.js`. It freezes:

- `schema_version: 2`. The checker can finish an already frozen schema-v1 target with its original six-lens plan, but every newly generated target uses v2 and cannot omit the security applicability decision: use the bound Dev risk route when present, otherwise conservatively infer exposure from standalone changed paths and dependency manifests. Resume never rewrites immutable evidence in place.

- run ID, consecutive round, `iteration_cap: 3` (legacy cap / current diagnosis threshold), `recovery_policy: scoped-diagnosis-v1` on new targets, mode, timestamp;
- the exact `pm:review` generator version that created the frozen target;
- additive relevance policy `changed-hunk-anchor-v1` for newly generated targets; legacy targets without it remain readable only for inspection and cannot publish an authoritative final pass;
- current commit, authoritative remote base ref/object, and binary diff SHA-256;
- for Dev-routed work, canonical Dev run/slug, routed mode/version, acceptance-criteria digest, and the risk-derived `security_review_required` decision;
- sorted changed-file status, old path, current byte hash, and byte count;
- optional exact acceptance, Design Critique, and prior-report bindings;
- non-overlapping gate ownership;
- every logical lens with applicability deterministically derived from the frozen changed files and bound Dev risk decision;
- every physical reviewer with exact profile, runtime, and assigned lenses.

Rounds after 1 bind the immediately prior non-passing report for the same run. Nested validation derives the historical report generator version from that prior report's hash-bound target, never from the consumer repository. Targets from the released pre-binding Review schema (v1.13.15–v1.13.21) remain inspection-readable and may continue their existing bounded lineage only when the HTML names one of those exact legacy versions; grafting one of those versions into a target is rejected. Present target bindings accept only canonical, exact patch versions in the v1.13.22-through-current bound-generator window. Leading-zero aliases, pre-binding versions, later patch versions, and a future minor/major line all fail closed until compatibility membership is deliberately extended. Legacy targets cannot publish an authoritative pass until the new round freezes the current generator. This keeps remediation valid when the project has no plugin source and rejects versions outside the released compatibility windows. Round 1 cannot bind a prior report. For Dev-routed work, target creation scans the bounded review inventory and rejects a new run ID while the latest matching Dev decision-version lineage is unfinished.

## Results

One result is required for every allocation row. Result run, round, target binding, source, worker, profile, runtime, and ordered lens list exactly match the target. `verdicts` covers every assigned lens exactly once with `clean` or `findings`; the outcome agrees with emitted finding categories. Reviewer findings always use `owner: review` and `disposition: open`; reviewer output cannot dismiss, defer, or hand off a finding.

Findings use the schema in `reviewer-briefs.md`. The `verify` field is an untrusted, non-executable plan; the resolving root independently derives trusted commands from repository-controlled test configuration and never executes reviewer text directly. Deterministic identity is `rv-` plus the first 20 lowercase SHA-256 hex characters over compact JSON:

Each finding may contain at most 12 evidence entries. Exact duplicate evidence identities are rejected before any locator is resolved; identity includes kind and ref plus the exact digest for trace, benchmark, and upstream-gate evidence. Frozen Git blobs and bound artifacts are read at most once per path and identity during one check, and their unique resolved bytes share a 64 MiB aggregate per-check budget.

```text
[normalized file, line_start, line_end, normalized rule, sorted normalized "kind:ref:digest" evidence]
```

`digest` is the exact SHA-256 for trace, benchmark, and upstream-gate evidence. Git-backed source, test, contract, and design-token evidence must not include `sha256` and use the literal `unbound` sentinel in the identity tuple. For example: `source:src/cache.js:18:unbound`.

Category is deliberately excluded so context-separated lenses can converge on the same defect. A reviewer may emit only assigned categories. The primary file must be changed and line ranges must exist in current text (deleted-file diff locations remain valid).

When the target declares `relevance_policy: changed-hunk-anchor-v1`, each finding carries 1–8 causal `change_anchors`. Every anchor contains a bounded, single-line `relation` and an `affected_ref` that exactly binds the finding's primary locator or a Git-backed evidence locator. A `head` anchor intersects an added/current zero-context hunk range; a `base` anchor intersects a removed zero-context hunk range. Both line-addressed forms must overlap source/test/contract/design-token evidence on the same causal path, so an arbitrary changed hunk cannot justify an unrelated pre-existing observation. A `path` anchor names a frozen changed path that has no textual hunks (for example a binary or metadata-only change), omits line fields, and uses its explicit relation plus affected locator to bind a legitimate cross-file effect. Anchor paths may use the current path or the frozen old path of a rename. Validation derives and lazily caches hunks from the authenticated merge base and target commit with bounded, argument-only Git calls. This permits an unchanged primary line and cross-file consequences when their cause/effect chain is explicit. Anchors are retained in signals, canonical findings, JSON, and HTML, but excluded from deterministic finding identity so adding provenance does not split otherwise identical signals.

Evidence locator forms:

| Kind | Locator |
|---|---|
| `source`, `test`, `contract`, `design-token` | `project/path:line[-line]` |
| `trace`, `benchmark` | `artifact:project/path#locator` |
| `upstream-gate` | `project/path/to/gate-artifact.json` with `commit` equal to the target source commit |

Required support by category is checked. Evidence files and line bounds must exist; deleted changed source is resolved from the frozen diff.

## Exhaustive sweeps

Sweep outputs under `.pm/dev-sessions/{slug}/review/sweeps/{commit}/attempt-{N}/` are advisory, write-once working notes. They are never bound into a target, result, report or gate, never satisfy a lens, and never reduce the formal round's coverage or freshness requirements. Sweep fixes need the same implementation authority, eligibility and regression evidence as `04-resolve.md`; decision-required groups are carried to the formal round, never fixed in the sweep. Formal prompts share the round's 24-finding limit across reviewers and never add a smaller count cap. Structured evidence has no aggregate prose cap; only explicitly requested HTML is subject to the combined finding and adjudication layout budget.

## Decisions

`decisions.json` binds the same target/run/round. Each unique current finding decision contains `finding_id`, human `approver`, action, concrete rationale, and RFC 3339 timestamp. Actions are:

- `keep-review`
- `handoff-design`
- `handoff-qa`
- `dismiss`
- `defer`

Never infer approver identity or create a decision from reviewer majority. Repository-local approver text is not authentication. `keep-review` is safety-monotonic for ownership and disposition, but it cannot authenticate resolution of a dispute or decision requirement. The checker preserves every local decision proposal for audit and keeps authority-bearing state blocked until a trusted external approval channel exists.

## Canonical merge

Exact IDs merge. Keep all signals. Initial answers and ordinary rounds allow at most 24 findings. Only after the single verified grouping may the consolidated answer and complete structured round contain up to 48 findings total. HTML retains the 24-finding limit. A completed reserved grouping imported under Step 2 binds both original observation hashes and rechecks both files on every report replay. Each finding prose field is capped at 2,000 characters. Structured evidence has no aggregate prose cap. Explicitly requested HTML caps combined finding and adjudication text at 7,200 characters; its cross-browser safety margin keeps the accepted boundary below the 16,000px render budget, with browser rendering the final layout gate. HTML overflow selects structured publication before the first immutable write, without truncation. Use maximum confidence, highest severity, and the strongest signal's detail.

**Conservative merge (targets generated by 1.16.0+).** Reviewer disagreement resolves automatically to the strictest reading: highest severity, strongest fix kind (`decision` > `behavioral` > `mechanical`), Review owner, open disposition. Differing remedy wording — within one finding or across overlapping findings with different IDs — is not a dispute; every remedy stays visible in the retained signals, the fixer addresses the defect, and the next complete round verifies the result. None of these resolutions can weaken a blocker, so none needs an approver. The only remaining dispute is disagreement about whether a product decision is required; the merged finding is then `decision_required`.

**Decision adjudication (conservative targets with a bound Dev acceptance contract).** Every `decision_required` finding must carry an independent adjudication before the round finalizes. `round-{N}/adjudication.json` binds the target, run and round; names an adjudicator `worker_id` outside the planned reviewers; binds the exact dispatch `prompt` (embedding the canonical `ADJUDICATION-INPUT` block — approved criteria plus each adjudicated finding's ID, issue, impact and every reviewer remedy, each in its own slot) and raw `output` (whose verdicts equal the recorded ones) under `round-{N}/adjudication/`; copies the exact acceptance criteria (hash-checked against `dev_context.acceptance_sha256`); and gives one verdict per decision-required finding. `within-approved-scope` must cite 1-based governing criteria, one remedy and `fix_kind` `mechanical` or `behavioral`; the finding becomes an open Review blocker at any severity, with `agreed_fix` and `adjudication`, until a later complete round shows it fixed; it is never dismissed, deferred, downgraded or handed off, and its fix kind is `behavioral` whenever any reviewer signal was behavioral. The report's `next_action` lists every `decision-required` question. `decision-required` keeps the finding blocked and records the single question with 2–4 named `options`, which the report's `next_action` lists. The report binds the file as `adjudication` (null when absent). **Trust model.** Adjudicator identity has the same standing as reviewer identity: local, auditable evidence, not a cryptographic attestation. An orchestrator able to forge an adjudication could equally forge reviewer results. Its safety comes from what an adjudication can do — reroute a decision to a blocker that must still be fixed and re-reviewed, never dismiss, defer, downgrade or hand one off — and from the bound prompt/output audit trail. Signed dispatch would strengthen both reviewers and adjudicators and is out of scope here. A target whose `recovery` already requires a decision (a predecessor's adjudicated genuine product decision) stays `blocked` even if the current round adjudicates its own findings in scope: only the product owner's direction, recorded with `dev-session advance-decision`, clears a carried-forward decision. Its `next_action` still lists any current questions. For explicitly requested HTML only, adjudication remedy, rationale and question text share the layout budget with findings. Standalone reviews without acceptance criteria cannot be adjudicated. A frozen predecessor carries decision authority into the next round only when one of its findings is `decision_required`; an older report's wording, fix-kind or severity dispute does not.

**Legacy targets (before 1.16.0)** keep their frozen semantics so retained history re-validates byte-for-byte: severity spread greater than one tier, fix kind, normalized remediation, disposition, or decision requirement creates a dispute. After exact merging, findings are grouped by normalized file and swept in line order; overlapping ranges become disputed when their fix kind or normalized remediation conflicts, even if reviewer-authored rule names or corroborating evidence produced different IDs. Local decision rows never resolve the gate-level dispute; they preserve the proposed action and rationale for a future authenticated resolution channel.

Auto-fix eligibility requires all of: Review owner, open, confidence at least 80, not disputed, not decision-required, and either `fix_kind: mechanical` or a behavioral correction with a bound Dev acceptance contract. Eligibility is a ceiling, not authority or a passing verdict. The root verifies the defect and existing implementation scope; behavioral corrections require observed red/green regression evidence. New scope, product/security decisions, disputes and external actions retain their gates. Source mutation always requires a complete new review round.

Outcome policy:

- `failed`: unresolved Review-owned high/critical finding at any confidence, or an open finding adjudicated `within-approved-scope` at any severity.
- `blocked`: a genuine decision requirement (including a reviewer disagreement about whether one is needed), an unauthenticated local decision row, or a deferred Review-owned high/critical finding.
- `passed`: complete logical coverage and neither condition above.

Design Critique and QA handoffs require a trusted external approval channel. Reviewer-authored ownership or a self-declared approver can never change Review's outcome.

## Report and HTML

Generate canonical `report.json` with `review-check.js --write-report`. It binds target, every result, decisions, prior report, source identity, coverage, findings/signals, blockers, disputes, auto-fix eligibility, handoffs, top issue, and next action.

When HTML presentation is required or requested, render `report.html` with `scripts/review-report.js`, which uses `references/templates/review-report.html`. Metadata generator exactly matches the hash-bound generator recorded by `target.json` and propagated into `report.json`. Metadata source binds `report.json`; evidence binds target, every result, and decisions. Unresolved tokens fail.

For HTML, the first screenful visibly binds outcome, round, blocker count, top issue, and next action. The top issue ranks gate blockers and disputes first, then every residual finding by severity and confidence; a passing report cannot claim there is no issue while lower-severity findings remain. Every finding marker visibly includes issue, impact, fix, owner, evidence refs, signals, dispute/decision state, and the advisory, non-executable verification plan. Structural and locally observed browser validation ignore hidden/offscreen/clipped text.

## Post-pass freshness

A passing source Review may also publish its complete checked report at the exact frozen round's `report.json` path, with its round-local HTML when requested. That checkpoint is exclusive and immutable; canonical report publication remains the delivery-discovery path. Dev may record a failed Review phase when this source checkpoint passed but a separately retained required test failed. The source-history anchor preserves `passed`, while the phase attempt records `failed`, remains in Review, and supplies no passing gate evidence. This failure-only recording can validate an ancestor checkpoint through frozen Git after a descendant repair; it never certifies the changed HEAD. Other verdict contradictions, interrupted checks, missing failure artifacts and passing results retain the existing strict rules.

### Delivery-attestation projection

After Review converges, Ship may project the canonical report and current routed gate artifacts into one `delivery-attestation-v1` record at `.pm/dev-sessions/{slug}/ship/delivery-attestation.json`. This projection does not replace Review. It re-hashes bounded canonical evidence and binds the exact commit, base, merge base, affected plan, hook/config/tool/preflight and command identities, producer, outcome, invalidation generation, repository-declared bypass semantics, destination, and four-field ref-update input. The record requires a separately supplied machine-local authentication key; arbitrary paths, copied evidence, stale observations, unsupported schemas, later findings, or later feature mutation are not reusable.

Review-gate equivalence is exact: `review-bypass` is permitted only when the canonical PM Review covers every repository-declared Codex-review requirement and the repository's authenticated policy declares the precise `SKIP_CODEX_REVIEW=1` contract. Evidence similarity, reviewer count, or the existence of a mechanical escape hatch is never equivalence.

A canonical passing report stays frozen at its reviewed commit. When HEAD moves after the pass, gate validation (`scripts/dev-gate-check.js`, via `scripts/lib/review-freshness.js`) accepts the frozen report for the new commit through exactly two fail-closed paths — any git error, hash mismatch, or budget violation falls back to requiring a full new round:

- **Content identity.** A rebase or amend keeps certification when the current commit carries the same objects the reviewers read. Both commits are inventoried with `git ls-tree -r` against their own merge bases, and all three of these must hold: the changed **path sets** are equal, every reviewed path has the identical **mode and object ID** in both, and the reviewed changed set equals the **certified changed-file inventory** in the frozen target. Files the moved base itself changed may differ; a reviewed path that differs fails, and so does any path the commit changes that the inventory does not list. Identity is deliberately decided over object IDs rather than over diff text: a diff is a rendering whose content is steerable by branch-carried config (`diff.external`, textconv, a `.gitmodules` `ignore = all` that erases submodule rows, algorithm, context, prefixes), while object IDs are not. `ls-tree -r` stops at submodules and emits the gitlink as a leaf, so a pointer bump is a plain object change even when every diff is told to ignore it.
- **Delta supplements.** A post-pass fix of at most 50 changed code lines (exempt: a `test/`, `tests/`, or `__tests__/` directory at the repository root only, `*.test.*`/`*.spec.*` files with a JS or TS extension at any depth — the one rule that stays unanchored — and repo-root `docs/**/*.md` only; a nested `tests/` directory below the root is budgeted unless its files carry that suffix, and runtime Markdown, including nested `docs/` under runtime trees, is source and stays budgeted — see `delta-supplement.md` for the exact rule) whose every changed file is either inside the certified changed-file set or budget-exempt may be certified by one scoped reviewer over the delta diff, recorded as `supplements/supplement-{N}.json` hash-bound to the canonical report bytes and the delta diff bytes. Budget-exempt paths are exempt from the file-set scope as well — a fix must be able to add a new test — and are covered by that scoped delta review rather than by the frozen round. At most two supplements chain from one certification; the chain head must equal the current commit, or reach it only through clean merges from the delivery base.
- **Merges from the delivery base.** A merge whose second parent is on the delivery base is judged by `git show --remerge-diff`: a clean one needs no supplement, and a conflicted one is certified by a supplement over its resolution alone (`source.delta_mode: "remerge"`). See `delta-supplement.md` for the protocol and `scripts/review-delta.js` for the commands.

Base equivalence is a separate check, not a third acceptance path. It authenticates the *reviewed* commit's base binding when the authoritative default branch advances past the frozen `base_commit`: the frozen base must be an ancestor of the live base and `git merge-base` of the reviewed commit against both bases must be identical, so the reviewed three-dot diff scope is unchanged. A rewritten base, or a base that absorbed the branch's own content, fails. It says nothing about HEAD — `evaluateReviewFreshness` never calls it — so it neither accepts nor rejects a moved delivery commit on its own.

Initial publication uses the same base-equivalence proof when the authoritative default advances during a reviewer wave. This only authenticates the frozen base: the target must still name exact current HEAD, the configured remote and push URL must match, and the live three-dot diff and complete file inventory must equal the frozen inputs. Targets and results are never rebound to the newer base. A changed HEAD, rewritten base, absorbed feature or missing Git object remains a failure.

The gate row still requires `verified_commit`/`verified_at` for the current commit (after `dev-session recertify`, rerun `dev-session gate --name review` to write both together); a passing `review-delta.js check` (exit 0) is the sanctioned recheck evidence for that recertification. Freshness acceptance never overwrites the frozen report, target, or render manifest.

## Commands

Generate the canonical report using structured publication by default. Before any immutable final write, validate the structured draft. If HTML was explicitly requested, check its eligibility using `--stage draft --write-report` at `round-{N}/draft-report.json`; when within budget, select the HTML binding for the first final write and render it. On HTML layout overflow, select structured publication before writing, retain complete evidence and report the presentation limit. Never rewrite a finalized report to add HTML. Structured reports retain `human_report: null`; the gate artifact is `review/report.json` with its raw `report_sha256`. Every source/result/session and freshness check still applies.

Generate an HTML-backed report:

```bash
node "$PM_PLUGIN_ROOT/scripts/review-check.js" \
  --root "$PWD" \
  --target ".pm/dev-sessions/{slug}/review/runs/{RUN_ID}/round-{N}/target.json" \
  --result ".pm/dev-sessions/{slug}/review/runs/{RUN_ID}/round-{N}/results/reviewer-1.json" \
  --report ".pm/dev-sessions/{slug}/review/report.json" \
  --human-report ".pm/dev-sessions/{slug}/review/report.html" \
  --write-report
```

Repeat `--result` for every planned reviewer, add `--decisions` when present, and add `--adjudication ".pm/dev-sessions/{slug}/review/runs/{RUN_ID}/round-{N}/adjudication.json"` whenever the round has decision-required findings on a conservative-merge target that binds a non-empty Dev acceptance contract (`--from-report` rechecks pick it up from the report's `adjudication` binding). A standalone review has no acceptance contract to adjudicate against, so its decision-required findings stay blocked. The same applies to the structured command without `--human-report`. After rendering HTML, rerun the same command without `--write-report`.

Source, test, contract, and design-token locators are resolved from the target's frozen Git commit, from its authenticated merge base for deleted files, or from that merge base when a rename locator uses the frozen `old_path`; they are never resolved from a later worktree. Trace and benchmark evidence uses `artifact:<project-path>#<literal UTF-8 locator>` and includes the artifact's exact `sha256`. Upstream-gate evidence includes an exact `sha256` and points to JSON with a recognized `outcome` and a `commit` exactly equal to the target source commit. Optional Design Critique evidence follows the same current-commit rule. Missing locators, digest drift, stale commits, symlinked inputs, or malformed gate semantics fail validation.

For a non-passing round, write its report and HTML inside `runs/{RUN_ID}/round-{N}/` instead of the canonical root. Bind that stable report with `--prior-report` after the fix commit.

During synthesis, use `--stage draft` with the current run's `round-{N}/draft-report.json` and `draft-report.html`. After decisions are complete, rerun with `--stage final` (or omit `--stage`) and finalize the appropriate canonical or round report exactly once.

### Immutable upstream design evidence

New target publication snapshots Design Critique JSON under the round's `upstream/design-critique.json` and binds those exact bytes. Snapshot publication refuses changed existing content. Current source freshness still requires the design commit to equal the target commit.

For pre-snapshot targets, `review-upstream.js recover --root <root> --target <target.json> --archive <original.json>` verifies the original digest, commit and outcome, preserves the exact bytes, and writes an exclusive `upstream/design-critique-recovery.json`. Its schema-v1 record contains the original target path/digest, original design binding, archive path/digest and fixed snapshot path/digest. Historical lineage validation rechecks the target, archive and snapshot; normal current validation never applies this relocation. The original target and canonical design report are unchanged. Recovery authenticates preserved upstream bytes only: every other historical report, source and lineage check still applies.

## Scoped recovery after the diagnosis threshold

New targets preserve `iteration_cap: 3` for compatibility and add
`recovery_policy: "scoped-diagnosis-v1"`. A scoped blocker remains `failed`, not
`blocked` merely because of the count; its independently eligible remedies keep
existing scope and dispute checks. Before round 4 and every later round, supply
`--recovery <project-relative JSON>`. The target embeds these exact fields:

```json
{
  "classification": "product-defect",
  "observed": "The retained finding still demonstrates the accepted contract failure.",
  "cause": "Earlier changes corrected a different branch; this is the next testable hypothesis.",
  "change": "Correct the cited branch using the incumbent behavior.",
  "next_check": "Run the focused regression and the complete current review lenses.",
  "evidence_ids": ["<finding ID in immediately prior report>"],
  "scope_assessment": "within-approved-scope"
}
```

Classifications are `product-defect`, `harness-environment`, `stale-evidence`,
`external-dependency`, `product-decision`, and `scope-risk-change`. The last three
require `scope_assessment: decision-required` and a blocked outcome. An unresolved
predecessor dispute/decision cannot be waived with an in-scope claim. An unchanged
normalized `change` plus `next_check` is rejected even with new IDs or commits.
Unknown fields and ungrounded current/unknown evidence IDs fail. This verifies
structure and retained observations; it does not establish the truth of a
model-authored cause or independently grant authority.

An external dependency may be restored through a changed approach grounded in
the retained failure and fresh current checks. A predecessor product decision,
scope/risk change, or other explicit `decision-required` scope assessment remains
unresolved in the same run: diagnosis is required even below the normal threshold,
and neither omission nor relabeling it as a restorable dependency clears authority.
Use the existing explicit Dev product-decision version boundary and a new reviewed
lineage when trusted direction changes the approved decision; a diagnosis never
authenticates that direction.

When the immediately prior canonical report is blocked with no source findings
and its bound diagnosis is `external-dependency`, `evidence_ids` may cite
`recovery-report:<prior-report-relative-path>#sha256:<prior-report-sha256>`.
Both producer and checker derive this identity from the exact predecessor
bindings; old finding IDs, foreign paths and stale/wrong digests cannot replace
it. This retains the dependency observation without inventing source findings
or clearing product/risk authority. Restoration still requires fresh checks.

The immediately prior non-passing report is hash-bound, recursively checked
against frozen Git and original upstream evidence, and belongs to the same run
at round N−1. Current source must be a different descendant commit. Every new
wave independently covers all applicable lenses. Frozen legacy reports keep
original count semantics; they can be predecessors of a new current-policy
target without rewriting old bytes. Report/HTML, file, finding, aggregate evidence
budgets remain enforced, with at most 50 retained rounds. Resource exhaustion is
an actual capability blocker, never fabricated product disapproval. Dev records
checked non-passing report anchors in optional `recovery_history`; these anchors
cannot supply passing gate evidence or permit report replay/reset.

## Frozen classification reconciliation

When an already finalized blocked round contains only a mechanical/behavioral
classification disagreement, do not overwrite its report or reviewer results.
Obtain additive `clarifications/{worker-id}.json` files from every involved
reviewer. Each preserves every original value and adds the same
`remediation_agreement` group, remedy and `fix_kind: behavioral`. Missing peers,
changed original fields and any genuine decision flag remain blocked.

Run the owning writer with every planned reviewer result (use the unchanged
original for a reviewer without findings):

```bash
node "$PM_PLUGIN_ROOT/scripts/review-classification.js" \
  --root "$PWD" --report "{round}/report.json" \
  --result "{round}/clarifications/reviewer-1.json" \
  --result "{round}/clarifications/reviewer-2.json"
```

It validates the frozen Git/source/evidence chain, checks the additive peer
observations, and writes immutable `{round}/classification-resolution.json`.
The record is a trusted-local observation, not a human approval or source pass.
The next full target may use `--prior-report "{round}/report.json"` and
`--prior-resolution "{round}/classification-resolution.json"`. Target creation
and report checking independently recompute the resolution, including retained
result bytes. They preserve every original report and require fresh complete
review of the successor source. The old source may still have high findings;
resolving classification never marks those findings fixed.

A round with an explicit decision-required recovery or a genuine decision cannot
be reconciled by this mechanism. Preserve that authority boundary; do not relabel
it, omit the diagnosis, or use a new run to erase it. A genuinely new externally
supplied task direction uses the existing Dev decision-version workflow and
requires fresh source review and gates for the changed work.

If the immutable classification record already exists, inspect it without
replaying creation using `review-classification.js --root "$PWD" --report
"{round}/report.json" --check "{round}/classification-resolution.json"`.

### Native Astra reviewer results

`codex-astra-floor` and legacy `codex-astra-63` results add a required `launcher` path and SHA-256 binding to the
exclusive `round-{N}/launcher/{turnId}.json` receipt. The floor permits selection
within the explicit supported family; the observation must still match the
frozen allocation's exact provider, model and effort. It binds the worker, exact
target, launcher settings and final message. Each worker needs a fresh thread
and turn. The local
orchestrator records `modelProvider` (OpenAI's `openai` in Codex), `model`,
`reasoningEffort` and `threadId` from the fresh read-only thread, then `turnId`
and successful `status` from its matching turn. No turn overrides or reroutes
are permitted. Only verdicts and findings come from the final message.
A carry follow-up adds `independent` with the first launcher observation and
message. Both turns must complete on the same thread with different IDs.
The first response must cover every assigned lens. The second can add findings
but must retain every original finding unchanged.
The normal result hash covers the observation. This is trusted local evidence,
not a cryptographic attestation. Historical records retain their original shape.

Structured Review retains complete validated findings independently of the optional HTML 7,200-character aggregate prose budget. Per-field, finding-count, evidence, identity, JSON and I/O limits still apply. Choose structured or explicitly requested within-budget HTML before the first final publication. If requested HTML exceeds its layout budget, publish structured JSON and report the HTML layout limit. Never rewrite an immutable report to change its human_report binding. Do not truncate reviewer findings. HTML structural and browser safeguards, including the 16,000px height limit, remain required.

# PM — Shared Product Brain for Small Teams

Opt-in ProductMemory native Dev uses a currently reviewed structured remote bundle and an already authorized host transport, with private local execution mechanics and unchanged canonical quality gates. It does not auto-configure credentials or enroll existing work. See [the native workflow contract](references/productmemory-native-workflow.md).

Small, explicitly assessed low-risk web UI changes use one combined visual/browser QA pass (desktop, narrow screen, and keyboard), followed by source review and release checks. Mobile, mixed-platform, larger, sensitive, or uncertain changes retain standalone design critique. No safety-bypass flag is needed.

In Dev, product UI is reviewed by a Design Director by default: a separate agent that uses the running app, measures spacing, edges, nesting and contrast on the live page, and approves or rejects against a ten-dimension rubric with a floor of 4 on every dimension. Composition and craft can block. It needs no capture markers, assertion files or hash chain, and runs up to three rounds before work is parked. The capture path still serves PM artifacts, PDFs, sessions already in flight on it, hosts that cannot dispatch a separate reviewer, and projects whose PM instructions say `Design review: capture`. If the UI changes after approval, `reopen-design` can retain older exact-ref push absence records and a single uncertified ordinary push plan with zero attempts. Exclusive ownership and fresh remote checks must confirm that the delivery branch and any pull requests for it are absent; the journal stays intact and fresh Design plus downstream checks remain required. See [the review flow](skills/dev/references/design-director.md) and [the rubric](skills/dev/references/design-director-rubric.md).

Approving a groomed proposal also authorizes the merge of the resulting work to the remote default branch, with no further human review, by default. Ship merges under it only when `dev-session.js merge-check` passes at the exact PR head: the authorization is bound to that proposal and not revoked, every routed gate is passed and current, the Design Director approved with passing mechanical checks, nothing is parked or blocked, required CI is green on that head, and the PR is open, mergeable and targets the default branch. Any failure leaves the PR open with the recorded reasons. Decline it at approval ("approve, but I'll merge"), revoke it with `dev-session.js merge-authorization-revoke --proposal <proposal.json> --reason <text>`, turn it off for a project with a line `Merge: manual` in `pm/instructions.md`, or set `preferences.ship.auto_merge: false` in `.pm/config.json` to stop every such merge at the green PR for you (`merge-check` then answers `ship-auto-merge-off`). Direct tasks, bug fixes and other work without an approved groomed proposal keep the merge confirmation. Each automatic merge records its authorization, commit, gate evidence and CI result in the session, and the retro says it merged without a human review.

When repeated row or item controls change, Dev checks a populated mixed-status example early to make sure each action visibly belongs to the right item. Standalone Design Critique reuses that example without adding capture requirements or replacing required evidence.

Research, Ideate and Groom turn evidence into a customer/commercial recommendation: beneficiary, buyer (including unknown), user outcome, commercial hypothesis, contrary evidence, uncertainty, build/test-first/defer and a test that can reverse the decision. New Groom producers retain this as a cited `decision_brief.value_decision`; existing idea ranking stays unchanged. A valid structure authenticates references, not market truth.

Consequential app journeys can be groomed in an isolated consumer worktree using the real app shell, navigation and components with separate synthetic fixtures. `scripts/app-preview.js` binds exact source, reviewed UI code, fixtures, launch recipe and observed states, then checks adoption of that UI delta into an isolated Dev base. Inert document prototypes remain supported. Preserve the pinned source worktree until adoption; a preview identity is neither a source bundle nor backend certification.

Product approval may explicitly delegate technical derivation and implementation for the exact reviewed content. Independent RFC reviewers must preserve product, commercial, security, privacy and operational boundaries. The v4/v5 technical audits retain the original product decision and record reviewed derivation/maintenance; generated RFC bytes never become newly human-approved. Missing delegation keeps the existing initial RFC approval path. External and platform permissions remain separate.

Design Critique and Review recover within the same approved scope after their diagnosis thresholds, keeping immutable failed reports and continuous round counts. A grounded changed approach, fresh affected checks and a bounded resource budget replace count-only reapproval. Genuine decisions, disputes, missing dependencies and risk changes still stop with concrete evidence.

Nonpassing QA candidates finalized during a supported design reopen can be retained with `dev-session record-qa-nonpassing`. This records history only; fresh current QA remains required before delivery.

Frozen Design Critique checkpoints retain supported capture-time producer and report-generator versions across runtime upgrades, including their original active flags, failed native audit checks, cross-state visual-distance failures and duplicate image content at independently bound paths in nonpassing reports. Recursive validation checks their complete bindings without rewriting history. Current captures and audits must pass every quality check. Active captures require the current producer or an explicitly compatible release, and reports require the current generator; caller flags cannot grant compatibility. Release 1.14.33 also retains the unchanged sparse heading/caption proof first emitted by 1.14.32, while rejecting backdated and unknown sparse producers. Dev gates select the current checked phase report from its bounded session/run/round path, allowing predecessor reports to remain unchanged at their original locations.

Native web capture verifies calendar date buttons through Tab and arrow navigation, including month replacements matched by date, accessible name and calendar owner. It probes composites inside native named dialogs before background navigation can dismiss portaled widgets. Within that context, later controls are probed before earlier selections can change their enabled members, regardless of unrelated layout wrappers. It distinguishes verified current-date styling and selection inherited from dated semantic gridcells, localized focus labels and absolute/fixed overlay controls while retaining failures for keyboard traps, invalid evidence and ordinary layout drift. After native traversal, controlled selection and URL updates settle before restoration is assessed; native restore-key safety and the final exact URL/network checks remain required. Release 1.14.44 requires fresh active captures; older supported records remain frozen history, while sparse-content and native file-label proof retain their existing checks.

The checker permits identical shared error images across different web subjects only when each has a separate verified native manifest, distinct same-origin route path, page/frame/loader and invocation identity, and matching visible named alert guards at the same viewport. Canonical image paths stay unique; duplicates within a subject, other states, copied observations and failed audits still fail. This checker-only release explicitly retains unchanged 1.14.44 native capture and report evidence; older producers remain history-only.

Screenshots-only Design Director reviews can report no live journeys. A score of 4 based only on unavailable examination needs a named limit matching the report's limitation list exactly; screenshot evidence and product-finding rules remain required. Release 1.16.31 explicitly retains the reviewed 1.16.30 capture-evidence lineage and registers its own sparse and file-label proofs; other unpublished versions are not inferred. Artifact-only workers can complete at the dispatcher's observed unchanged HEAD without inheriting earlier implementation changes; new source changes retain ownership checks.

Native capture can recover a strict hit on verified nonpainting, pointer-events-none native popover backdrops, including multiple popovers above a modal, when an ordinary hit reaches the exact assertion target or its descendant. Each foreground backdrop needs its own native owner and style proof. Overlapping direct text is excluded only when its freshly verified native parent applies an empty absolute clip with hidden overflow. Opaque, masked, unknown and unrelated covering overlays retain rejection; visibility, pixel and evidence authentication checks remain required.

Native accessibility audits bound the names of exported controls, landmarks, dialogs and popups to 1,000 characters. Longer ordinary response text remains visible in screenshots without being exported as a control name; native state assertions and the existing network, source and evidence budgets still apply.

For an already-focused named return region or heading outside the Tab order, a closed native Shift preparation can expose keyboard focus styling. It preserves DOM content, field values, focus and accessibility semantics through capture; it does not certify Tab reach or replace functional QA.

Native sizing checks recognize legitimate textarea growth only when browser-computed CSS confirms both intrinsic height and `field-sizing: content`. Fixed heights, differing minimum/maximum constraints and other style differences remain checked; a caller attribute cannot exempt a control.

Product UI reviews start with the user's task and ordinary navigation, assess the composition independently before the implementation rationale, and compare a relevant sibling screen. Reviewers explain checkable usability claims and accepted tradeoffs; fixes get a bounded recheck of the affected journey. Evidence validation supports that judgment without treating report completeness or capture counts as proof of good UX. Reviewers personally inspect rendered desktop/narrow composition: field alignment, sizing and content growth, tab integration, spacing and hierarchy. A completed journey or shared-component compliance cannot certify those visual qualities.

Visible UI implementation starts with the relevant repository design guide and a strong comparable screen. The initial brief makes task hierarchy, disclosure, metadata and actions concrete, preserving the approved interaction and existing navigation. Before accepting the first hierarchy/interaction-changing slice, inspect realistic whole-page before/after composition within existing implementation work. This adds no review round or universal alternative prototype; unavailable pixels remain an explicit gap, and final critique/QA still certify current UI. See [implementation examples](skills/dev/references/product-ui-judgment.md#apply-during-implementation), including detail pages and drawers with manual Save.

Evidence helpers preserve source findings, counterevidence and prior analyst context. Linking or refreshing a source produces a traceable digest; changed sources leave conclusions pending synthesis rather than increasing confidence from file counts. Reasoning scores describe structural readiness, with evidence binding and semantic quality reported separately. Research distinguishes observed public behavior from inferred architecture or demand, and engineering examples use real outcome assertions rather than vacuous checks.

Permitted CUA observations can support a specific product journey with explicit provenance and capability limits. They do not currently produce the trusted schema-v2 capture bundle; unavailable native/network/build evidence and real-backend coverage remain unknown or blocked. See [capture guidance](skills/dev/references/design-critique-capture-guide.md).

Sparse loading captures can validate a native named heading and a separate visible loading indicator against their measured pixel regions. The full viewport image, ordinary density thresholds, atomic capture checks and offline pixel verification remain required.

Sparse empty/loading comparisons can use the native measured union of an explicitly visible named loading indicator and a distinct empty-state heading. Both regions must retain meaningful pixels and material change with at least 32 full-contrast pixels of support; shared page headings, identical images and small beacons cannot establish the state difference.
Sparse empty and static confirmation screens can also prove meaningful content through an exact native heading and separate caption. Both measured regions must independently contain varied, readable pixels and at least 32 full-contrast pixels of opacity-weighted support. Full-viewport integrity, spatial coverage, native assertions, source, network and audit checks remain required; no screenshot crop or density waiver is used. Existing passing 1.14.28–1.14.31 native evidence remains compatible without rewriting its capture-time identity.

Native capture hit-testing uses the visible input host rather than its browser-internal shadow nodes. Static text guards accept the exact containing element returned by native hit-testing; sibling and nested overlays remain failures. Keyboard audits recognize an unambiguous combobox controlling a separate listbox, including a single suggestion, only after native Tab and arrow events demonstrate access to its options. Broken handlers, static active-descendant markup and actual occluding elements remain failures.

Visible `status` and `alert` messages can use `role-text` with an exact native StaticText descendant and a separate exact visible StaticText guard. This preserves the region's native accessible name and rejects unrelated, ambiguous, hidden or covered message content; other roles still use their existing locators.

Distinct error variants can prove a localized message change through those exact native captions inside their own visibly asserted alerts. Anchored geometry, meaningful regional pixels, material change and the existing pixel-support floor remain required; identical messages, unbound text and beacons stay rejected.

Native named headings and captions in primary and empty-state locale variants may retain an exact horizontal center while their localized text changes intrinsic width. Exact vertical origin and height, visibly asserted native names, meaningful measured-region differences and the existing pixel-support floor remain required. Shifted centers, changed heights, identical content and tiny beacons do not qualify. This checker-only comparison preserves the supported native capture contracts and all pixel thresholds. Localized modal titles additionally require an exact visibly asserted heading that matches the visible native dialog's name and lies wholly inside its measured bounds; unrelated captions do not qualify.

The checker-only 1.14.39 release explicitly accepts unchanged native 1.14.37 and 1.14.38 evidence without rewriting its recorded identity. Earlier incompatible producers remain restricted to their existing immutable historical paths; unknown and future producers do not gain compatibility.

A native busy button may grow around its exact horizontal center as well as a fixed left edge. Both states must visibly assert the same named control, with unchanged vertical origin and height, width change capped by that height, genuine busy semantics and the existing meaningful-pixel and support floors. Position drift and excessive growth remain failures.

An image-preview button may inherit busy semantics from its named group. Both captures must visibly assert the same named native group and button, with anchored bounds and the button wholly inside the group. Loading must explicitly assert the group's `aria-busy="true"`. Only the measured button region supplies pixel proof; unrelated group content, missing counterparts and small beacons cannot qualify.

Native keyboard evidence tests popup exit/return before an outside focus probe can dismiss it. A sole already-active option may keep focus after an arrow when actual native Tab entry and the focused owner/member relationship are proved. Multi-option widgets still require observed traversal to every option; functional activation remains part of QA.

Named modal evidence follows focus into a popup through one expanded native controls relationship; ambiguous and cyclic links cannot establish ownership even across intervening popup or modal wrappers, and a separate focused modal keeps its own context. Typography checks retain the modal's expanded popup content, including unfocused sibling popups, while geometry checks continue observing the whole viewport.

Product UI capture supports reserved scrollbar gutters without treating the smaller content area as a viewport mismatch. Screenshot dimensions, zoom, and capture identity checks still apply. Native design audits compare typography within related semantic regions and, while one named modal owns focus, within that modal rather than its inactive background. They also accept localized state changes and same-sized before/after fixes with verified native observations and meaningful changed tiles, and compare native-measured error alerts when shared page chrome obscures an error/empty content difference. Duplicate images, pixel beacons, and genuine accessibility defects still fail. Interactive consistency comparisons also separate focused controls using native accessibility focus, while differences among unfocused peers remain findings.

Small keyboard-focus indicators are compared within bounded outline, outer-shadow, or centered unblurred inset-ring bands when viewport-wide averaging misses them. Inset bands include native border widths, remain at most 16 pixels deep, and exclude the control center; offset or blurred inset shadows are unsupported. This fallback requires native Tab input, an observed indicator-style change, matching viewport geometry, and material changes on at least two bands. Unchanged screenshots, control-center noise, adjacent noise, and untrusted captures do not qualify. It does not replace the visual accessibility review.

An intentionally hidden native file input can bind focus evidence to its visible containing HTML label through the closed `native-file-input-label-v1` policy. Native Tab focus, a unique input ID, the label's matching `for` association, native visibility/hit tests, and changed visible focus bands remain required. Each capture retains a hash-bound pre-Tab native screenshot of the same unfocused input, physical label, page, and viewport. The producer and checker independently require material change in at least two native focus bands with the existing 32-pixel support floor, including for a sole capture at one viewport or when unrelated content changes. Already-focused data variants retain ordinary cross-scenario visual-distance checks. Ordinary assertions retain their same-node focus rule; this policy does not make the hidden input visible.

Native iOS design critique can retain Maestro hierarchy observations with a capture-bound scope of changed controls. It checks measured labels, enabled states, and visible touch-target geometry without fabricating browser landmarks or tab order. VoiceOver traversal, semantics, occlusion, and focus still need separate observation. Maestro commands also qualify as native UI-automation QA receipts when the existing output and assertion bindings pass. Repeated native controls can use predeclared observed occurrences; changed noninteractive states require an explicit source-reviewed scope and produce only screen-geometry evidence, never vacuous name or touch-target passes.

Verified corrections within an already-approved Dev task do not need repeated approval: behavioral fixes require red/green regression evidence and fresh review. New scope, consequential decisions, disputes and external actions retain their approval boundaries.

QA does not stop or request permission merely after three rounds. It diagnoses persistent product, harness or evidence failures, changes the scoped recovery approach and continues with immutable round history. Genuine unresolved dependencies, product decisions and material scope/risk changes remain explicit boundaries.


When reviewers recommend the same fix in different words, they can explicitly confirm a common remedy without replacing their original findings. Every affected reviewer must agree; incomplete or conflicting clarification remains blocked, and no finding is dismissed by that agreement.

Release and Review can use the original Dev session across registered Git worktrees. The source worktree keeps its own evidence and release transaction; the session is not copied. Repository, namespace, branch and assigned-worktree checks prevent an unrelated session from authorizing delivery.

Explicit evidence recertification supersedes the original records at its verified commit, including a refresh at the same commit. Gates still recheck the selected evidence and cannot fall back to an older success when the replacement is missing or failing.

Release 1.14.24 retains the unchanged 1.14.23 native capture and Design Critique report contract. This explicit compatibility pair preserves valid evidence across the recorder-only update while rerunning all source, browser, pixel, audit, reviewer, history and report checks. Older incompatible active producers and unknown future versions remain rejected.

Release 1.14.25 also accepts those unchanged 1.14.23/1.14.24 native observation contracts. Localized primary captions can establish a visual difference through an exact visibly asserted native StaticText name and material pixel changes in its anchored measured region, even when an authored heading stays unchanged. Heading, keyboard-focus, duplicate-image and all other evidence checks remain required; a changed label or a few pixels alone cannot grant a pass.

Release 1.14.26 recognizes a localized spinner inside a wide native busy button without averaging it away across the unchanged button area. Both states must visibly assert the named button; loading must assert `aria-busy="true"`. Matching native bounds, meaningful content, changed tiles and the existing absolute pixel-support floor remain required. Other comparison rules stay unchanged, and the unchanged 1.14.23–1.14.25 native evidence contracts remain supported.

[![CI](https://github.com/soelinmyat/pm/actions/workflows/ci.yml/badge.svg)](https://github.com/soelinmyat/pm/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/soelinmyat/pm)](https://github.com/soelinmyat/pm/releases)

PM is a free, open-source plugin for Claude Code, Codex, and OpenCode V2 (interactive workflows). It keeps market research, strategy, competitor context, groomed work, and delivery state in one place inside the repo — context that compounds over time, not another doc that decays after the meeting.

Quality gates focus on consequential task, data, access and evidence failures. QA finding indexes and Design Critique scores remain visible diagnostics; minor concerns use contextual judgment. Source Review publishes canonical JSON without requiring browser-rendered reports. Actual core-journey UX, source identity, required assertions and product/security/privacy authority retain their gates.

Web Design Critique capture recognizes genuinely owned modal listboxes alongside menus after native exit, trigger Tab reach, keyboard reopening, and complete enabled-member arrow traversal. It retains measured popup identities and fails on unsupported or unverified keyboard structures. Textless checkbox and switch groups compare measured glyph geometry while rendered text keeps typography checks. Partially clipped touch targets retain layout/style checks without inventing glyph differences from offscreen descendants. Glyph completeness also accounts for native-measured borderless scrollports; CSS clipping and fully visible glyph differences remain checked.

Web Design Critique can name multiple locale or task scenarios on the same page without inventing separate pages. Every scenario remains source-bound and subject to native and cross-state pixel checks. Small busy-button changes can use matching native button bounds with the existing meaningful-image and material-distance thresholds.

Design Critique validates each review response before reconciliation. Its read-only Codex controller can make one explicitly enabled format correction in the original isolated context when only owner or basis enums are invalid. It retains both responses and requires the full report and gate checks. See [review evidence and correction](skills/design-critique/references/evidence-contract.md).

A resolved web P0/P1 horizontal-overflow finding can be proven fixed when only a scrollbar disappears. The finding must cite both captures' normalized DOM audits; the checker recomputes them from the trusted raw probes and requires scroll width above client width before and equal after, at an identical viewport. This replaces only the material-pixel floor. Finding text and caller fields cannot qualify, and every chronology, hash, source, producer, browser, network and reviewer binding still applies. See [the evidence contract](skills/design-critique/references/evidence-contract.md).

Controlled named popups can prove small open/closed or filtered-content changes through their native dialog bounds. The visibly asserted combobox must bind the dialog through its exact expanded controls ID; visible semantic content with exact counterpart absence for content transitions, keyboard focus where applicable, meaningful changed pixels and the existing pixel-support floor remain required. This checker-only comparison preserves native 1.14.46 and 1.14.47 evidence without accepting unknown producers.

When a native round exceeds 24 findings, its one verified grouping may retain up to 48 signals in structured output. [Import completed grouping observations](skills/review/steps/02-dispatch.md#import-a-completed-grouping-after-count-rejection) to recover a count rejection without another reviewer launch. All findings still require normal resolution.

Before synthesis, [Review dispatch](skills/review/steps/02-dispatch.md) permits one extra native correction when two completed attempts fail distinct lens evidence requirements. It preserves both attempts and requires a fresh independent review, verified carry of all findings and full validation.

Review preserves finalized passing predecessors when a corrective full-review round was started before canonical projection. Every predecessor is revalidated with its frozen source and reviewer evidence; changed source still requires a complete fresh review. New Review and delta records hash full Git object IDs. Existing abbreviated hashes remain readable only when the complete trusted diff reproduces their exact original hash, without changing retained evidence.

## MCP as a product surface

Projects can require MCP support as part of feature completion. Add the policy
marker described in [MCP feature coverage](references/mcp-feature-coverage.md)
to the project's root `AGENTS.md` with the owner's approval. Groom and RFC carry
agent workflows into acceptance criteria and implementation; Review checks
coverage, and Dev verification blocks missing, deferred or stale evidence.
The project owns the MCP policy; PM follows its permitted scope and completion
requirements. The marker does not grant capabilities or require write access.
Read-only projects can cover state-changing features with applicable reads,
analysis and product UI handoffs, without adding MCP mutation or confirmation tools.
Specific non-applicability is supported for changes without an agent workflow.
Projects that do not opt in keep their existing checks.

## Why PM?

Product context decays. The research doc goes stale, the strategy deck is six months old, and nobody remembers why you decided against that feature.

PM fixes this by making product knowledge **durable** and **wired into your workflow**:

- Every `/pm:dev` session builds on prior `/pm:research` and `/pm:groom` — context compounds instead of decaying
- Research, strategy, and competitive intel live in your repo, not in a separate tool nobody opens
- Evidence flows into insights, insights inform strategy, strategy gates grooming, grooming gates dev

Built for teams where roles blur. The engineer makes product calls. The PM ships minor features. The designer reviews implementation. The biz lead needs context without asking for updates.

Loading-state visual captures can retain genuine outstanding read-only Fetch/XHR
and image requests after document load. The helper records those requests and keeps origin,
visibility, and atomic stability checks enabled.

Design Critique can inspect actual static product report PDFs through an explicit
PDF route. Its offline Poppler producer retains the original file and every page,
then independently verifies pixels, source and tool identities. Reports disclose
text-extraction and tagging limits; they do not claim native assistive-technology
certification. Existing web/mobile and HTML checks remain unchanged.

## What PM Is Not

- Not a project management tool — Linear and Jira handle sprints and assignments
- Not a standalone analytics product
- Not an enterprise workflow suite

PM handles the thinking layer: what to build, why it matters, and how that context carries through the work.

## Quickstart

```text
/pm:think "should we add team filtering to the dashboard?"
```

That's it. PM challenges your assumptions, explores tradeoffs, and captures the thinking as a durable artifact. No setup required.

When you're ready to go deeper:

```text
/pm:start                          # bootstrap the knowledge base
/pm:research landscape             # scan the market
/pm:strategy                       # define ICP, positioning, priorities
/pm:groom "feature idea"           # scope and spec the first feature
```

If you have customer evidence (support tickets, interview notes, sales calls), ingest it before research:

```text
/pm:ingest ~/path/to/evidence
```

## What PM Creates

PM writes committed product context to `pm/` and runtime state to `.pm/`.

```text
pm/
  strategy.md                  # ICP, positioning, priorities, non-goals
  evidence/
    provenance.json            # portable Evidence-ID ledger and revision history
    research/                  # market landscape, topic research
    competitors/               # competitor profiles and intel
    transcripts/               # ingested interview/call transcripts
    user-feedback/             # ingested customer evidence
    notes/                     # quick-captured observations and signals
  insights/                    # synthesized product and business insights
  backlog/                     # proposals, RFCs, wireframes
    proposals/                 # groomed product proposals
    rfcs/                      # implementation plans (HTML)
    wireframes/                # design wireframes
  thinking/                    # pre-commitment exploration artifacts
  product/
    features.md                # feature inventory

.pm/
  config.json                  # integration config (Linear, Ahrefs)
  evidence/                    # private normalized records, requests, conflicts
  dev-sessions/                # active dev session state
  groom-sessions/              # active groom session state
  rfc-sessions/                # active RFC session state
  workflows/                   # user step overrides
```

`pm/` is the durable product memory — commit it. `.pm/` is runtime state — gitignore it.

Dev sessions retain reports, receipts and supporting evidence. Use `dev-session.js scratch --session <session.json>` for a private temporary build or test directory; it is recorded in the session's resource ledger. Register worktrees, started servers, databases, seeded accounts and simulators with `dev-session.js resource-add`. `dev-session.js close --session <session.json> [--dry-run]` removes them on any outcome and reports bytes freed and what it kept. It keeps dirty worktrees, never deletes a branch, and removes databases, accounts and simulators only through a teardown declared under `dev.teardown` in the project's PM config. `dev-session.js sweep` reports leftovers from finished or abandoned sessions and removes them only with `--remove`. After a merged Design Director run, `dev-session.js follow-ups` lists the run's system notes and filed findings and `dev-session.js follow-up-record` records each as filed, merged, declined or pending, so a rerun never files twice. Use `dev-session.js storage --session <session.json> --json` to inspect active or completed runs. Completion removes misplaced Xcode output, dependency installs and stopped PostgreSQL clusters from the session folder. It keeps and pauses on any such folder that holds referenced evidence. A file of at least 64 MiB or a run totaling at least 256 MiB requires a storage review. Keep required large evidence with `record --retain-large-evidence "<reason>"`.

### Example output

Think-to-Groom handoff preserves approved proposal identity even when the selected Think direction has a different slug. Promotion still verifies exact approval and source lineage; generated `proposal:<slug>` reader IDs are accepted by KB validation when their filename, kind, and proposal link match.

Historical promoted decisions can validate exact approved source bytes retained locally under `.pm/proposal-sources/`. Current proposal and delivery checks still require current evidence. See the [proposal format reference](skills/groom/references/proposal-format.md#historical-source-retention) for recovery and integrity checks.

A backlog entry after grooming:

```yaml
---
type: backlog
id: "PM-042"
title: "Dashboard Filtering System"
outcome: "Users can narrow dashboard data to their team's metrics"
status: proposed
priority: high
labels: [dashboard, ux]
research_refs:
  - pm/evidence/research/dashboard-filtering.md
created: 2026-04-01
updated: 2026-04-01
---
```

A research finding (reader Markdown stays concise; the ledger carries portable hashes, privacy state, revisions, and artifact bindings):

```yaml
---
type: evidence
evidence_type: research
topic: Dashboard Filtering
source_origin: external
provenance_version: 2
created: 2026-04-01
updated: 2026-04-01
sources:
  - url: "https://example.com/analytics-trends"
    title: "Analytics Dashboard Trends 2026"
---

## Findings

- Teams repeatedly narrow shared dashboards by ownership. [evidence:ev_0123456789abcdef01234567]
- Hypothesis: saved team views will reduce repeated filter setup. [evidence:ev_0123456789abcdef01234567]
```

Evidence v2 keeps raw customer inputs and machine-local paths under `.pm/`. `/pm:note`, `/pm:ingest`, and `/pm:research` publish stable Evidence-IDs into `pm/evidence/provenance.json`; changed sources retain revision history, and `/pm:refresh` rejects stale ledger or artifact snapshots instead of overwriting newer work. Legacy research remains readable and upgrades incrementally when touched.

## Install

### Claude Code

```bash
claude plugin marketplace add soelinmyat/pm
claude plugin install pm@pm
```

### Codex

PM ships a native Codex plugin manifest at `.codex-plugin/plugin.json`. Skills appear as `pm:groom`, `pm:research`, `pm:dev`, etc.

If your Codex install isn't loading the plugin directly yet, see the fallback steps in [`.codex/INSTALL.md`](.codex/INSTALL.md).

Use one current PM installation. The read-only `scripts/pm-installations.js`
diagnostic reports fallback/native versions, duplicate workflows, and skill
hashes. Its explicit migration command moves verified fallback symlinks into a
private backup with a restore receipt; it preserves unrelated skills. See the
installation guide for migration and rollback commands.

Use [`codex-astra-floor`](references/execution-policy.md#astra-6-and-newer) for
explicit OpenAI Codex Astra 6 and newer selections across Dev, Groom, RFC and
native Review. Select an exact available model and effort; each native reviewer
requires a matching completed Codex turn. Legacy exact profiles, including
`codex-astra-63` Medium, retain their identities. No silent fallback is allowed.

For a completed native carry that changed an independent finding, [seal a blocked predecessor](skills/review/steps/02-dispatch.md#incomplete-native-predecessor) only after correcting cited source. A successful peer’s pending digest sidecar must exactly match the independently pinned pending file digest. Its own checksum is optional and enforced when supplied. Full independent Review remains required.

The launcher allows 2 minutes for startup and a separate 30 minutes for each
independent review and carry follow-up. Progress does not extend these limits.
Failures identify the stage, elapsed time, and timeout or process failure;
incomplete reviews still fail.

For a consistent model choice across Dev, Groom, RFC, and Review, save an
explicit [execution policy](references/execution-policy.md). Named profile
overrides and existing sessions keep their choices; inline work inherits the
host agent. No policy grants additional authority.

PM loads current workflow instructions as needed and continues authorized
drafting without routine confirmation pauses. Genuine product decisions and
approval records remain explicit. Dev and Groom prompt packets reject excess
content against configurable budgets rather than silently truncating contracts.

Simple generated Review reports use current browser checks at three widths and
a desktop capture. Rich reports, presentation changes, and unsupported evidence
use the full responsive/print route. Workspace verification plans reuse only
matching source/environment/dependency evidence and preserve required final
checks. Structural proposal scores are explicitly labeled; semantic judgment
still requires evidence-based review.

Review targets retain immutable copies of their upstream design report. If an older target references a canonical report that has since advanced, PM can recover an archived original only when its hash, commit and outcome match exactly, preserving the historical target and recording the recovery separately.

Source Review can finish when main advances during the review if the frozen base is still its ancestor and both bases have the same merge base with the reviewed commit. Exact current HEAD, remote identity, diff and file inventory checks still apply; targets and reviewer results remain unchanged.

When source Review passes but required verification fails, Dev keeps an immutable source checkpoint and records the failed test without advancing delivery. The source verdict and verification outcome remain separate; current tests and all applicable gates are still required before merge.

The [quality evaluation suite](evals/README.md) covers daily Research, Think,
Strategy, and Ideate work as well as delivery workflows. It reports observed
efficiency data and leaves unavailable measurements unknown. No general Astra
quality or speed advantage is claimed without comparable live runs.

### Other platforms

PM supports Claude Code, Codex, and OpenCode V2 interactive workflows. OpenCode installation, supported capabilities, and headless limitations are documented in [`.opencode/INSTALL.md`](.opencode/INSTALL.md). Community contributions for other platforms are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Core Workflows

See the [workflow map](docs/workflow-map.md) for routing from evidence through delivery,
and the [artifact gallery](docs/artifact-gallery.md) for the source, reader, validation,
and rendered-evidence contract behind PM's flagship reports.

### Product discovery

| Command | What it does |
|---|---|
| `/pm:start` | Bootstrap the knowledge base or resume where you left off |
| `/pm:think` | Structured product thinking with a traceable decision brief and verified promotion |
| `/pm:research <topic>` | Source-register market landscape, competitor profiles, or claim-level cited topic research |
| `/pm:strategy` | Create or update strategy plus stable priority/non-goal tokens for downstream checks |
| `/pm:groom [idea]` | Build a resumable, evidence-backed product proposal with canonical JSON, responsive HTML/Markdown readers, a visible source-bound prototype entry point when UI exploration is warranted and approved, quality calibration, and explicit hash-bound approval |
| `/pm:ideate` | Mine evidence-backed ideas, rank them deterministically, and flag strategy conflicts |
| `/pm:survey <what-to-test>` | Rank positioning, feature, onboarding or pricing options by surveying AI-played respondents; results are labelled synthetic, never customer evidence |

### Development and delivery

| Command | What it does |
|---|---|
| `/pm:task <title>` | Capture a lightweight chore (version bump, small cleanup) — skips groom/RFC, feeds straight into `/pm:dev` |
| `/pm:bug <title>` | File a bug report with observed/expected/reproduction stubs — skips groom/RFC, feeds straight into `/pm:dev` |
| `/pm:rfc <feature-slug>` | Generate or maintain a technical RFC; reviewed in-scope execution corrections retain the original approval |
| `/pm:dev [ticket]` | Routes by canonical proposal scope and observed risk, resumes phase-local state, implements with TDD, and verifies delivery evidence |
| `/pm:design-critique` | Review product UI or PM HTML artifacts with trusted state/viewport captures (including bounded native keyboard navigation and below-fold scrolling), decoded-pixel and accessibility evidence, separately recorded Primary and Fresh Eyes perspectives with workflow-attested isolation, explicit reconciliation, and an accessible commit-bound report |
| `/pm:review` | Run evidence-bound source review with six baseline lenses plus risk-triggered security, disagreement handling, bounded fix rounds, and canonical JSON; routine clean source reviews need no browser, while complex/risky reviews retain checked HTML |
| `/pm:ship [PR]` | Prepare the final tree, bind the reviewed PR body through creation and a fresh pre-merge attestation, then resumably push, monitor CI, merge (asking first unless a grooming approval's standing merge authorization applies and `merge-check` passes), and place any release tag on the verified main SHA |
| `/pm:loop status` | Show the git-backed loop board and scheduler-safe orchestration; unattended stages use validated stage results and park contract or approval failures at non-dispatchable `needs-human` |
| `/pm:loop reconcile` | Dry-run stale-card classification from durable run/recovery and repository-pinned PR evidence; `--apply` requires Git readiness and isolated PM transactions |
| `/pm:board` | Open a visual Kanban view of backlog, leases, recent runs, and budget state |
| `/pm:list` | Show the same in-flight PM state as a compact terminal-oriented inventory |

PM automatically discovers repository-native delivery capabilities and chooses
the safest supported route with zero consumer edits. An optimized review-first
route requires an explicitly authorized machine-readable candidate-publication
policy; otherwise PM retains comprehensive Review → Push → PR → CI behavior.
CleanLog's current contract therefore gets repository-native planning and
guidance but stays comprehensive. Set `PM_DELIVERY_COMPREHENSIVE=1` as the
single kill switch to force comprehensive delivery; capability guidance is
read-only and setup changes require separate explicit authority.

Groom and RFC artifact work is isolated from the shared knowledge-base checkout. Each
session uses a dedicated `codex/` worktree created from the Git remote's observed
default branch, fetched from that same delivery URL, so an unrelated dirty session or
feature branch cannot be swept into the proposal or RFC commit. Product-source identity
and private workflow state remain anchored to the consumer repository while proposal and
RFC artifacts are bound to the isolated knowledge-base worktree. Existing unowned branch
collisions stop for manual recovery instead of being reused or published. Fresh RFC
intake rejects omitted or unowned artifact roots, and resumed Groom work revalidates its
recorded helper branch and delivery URL before proceeding. RFC work inherits only a
clean, approval-audit-verified proposal from the matching Groom artifact branch, safely
fast-forwarding an otherwise-unused early RFC worktree when necessary, then revalidates
its own helper-owned branch on resume. Branch names always append the workflow kind to
the complete session slug, preventing suffix-like slugs from aliasing another session.

### Supervised loop rollout

Keep the scheduler paused or uninstalled while validating a new loop runtime. Run all
three cases against the same plugin version, source commit, resolved config, and engine:

Set `CLEANLOG_ROOT` to the absolute consumer project root. Set `CANARY_CARD` to an
eligible approved card that is expected to produce an OPEN PR, then run the exact
commands from the installed PM plugin root:

```bash
export PM_PLUGIN_ROOT=/absolute/path/to/installed/pm
cd "$PM_PLUGIN_ROOT"
```

```bash
node scripts/loop-canary.js --project-dir "$CLEANLOG_ROOT" --case preflight-failure
node scripts/loop-canary.js --project-dir "$CLEANLOG_ROOT" --case blocked-result
node scripts/loop-canary.js --project-dir "$CLEANLOG_ROOT" --case verified-pr --card "$CANARY_CARD" --no-merge
```

Evidence is written under `.pm/loop-canary/<run_id>/<case>.json`. Installation and
resume fail closed when evidence is missing, stale, mixed across identities, or failed.
Gate-owned scheduler entries mark every unattended wake with `--scheduled`; the worker
rechecks current same-identity evidence before any claim, so stale or changed runtime
identity cannot keep dispatching unattended work. Generated assets are previews only.
The canary never merges: `autonomy.merge_pr` must remain `false`.
Unmarked worker CLI invocations also default to scheduler-safe gating for legacy
scheduler entries; an explicitly supervised one-off worker run uses `--manual`.

Run ledgers record structured token usage when the engine exposes it and
`usage_available: false` when it does not; PM never invents usage numbers and does not
support exact token cutoffs for engines without stable structured usage. Repeated exact
card/stage/blocker signatures are parked at `needs-human` before another engine launch.
An in-flight STOP sends TERM to the engine process group, then KILL after the configured
shutdown grace, with timestamps and signals persisted in the ledger and durable event.

### Knowledge base management

| Command | What it does |
|---|---|
| `/pm:features` | Write `features.md` plus a stable, source-bound `features.json` inventory |
| `/pm:ingest <path>` | Normalize customer evidence privately and publish portable, ledger-backed findings |
| `/pm:note` | Atomically capture a product signal with a stable Evidence-ID |
| `/pm:refresh [scope]` | Audit exact source freshness and conflict-safe patch stale research |
| `/pm:setup` | Enable or disable integrations (Linear, Ahrefs) |
| `/pm:sync [pull\|push\|status]` | Bidirectionally synchronize the git-backed PM knowledge base, with explicit one-way and inspection modes |

Git sync setup preserves pending edits in an existing KB repository. A successful
setup verifies its upstream; run `/pm:sync` afterward to pull, commit, and publish
those edits.

Compatibility: deprecated `/pm:simplify` redirects to `/pm:review`; Review owns its
reuse, quality, and efficiency lenses, so Simplify is not a separate workflow or gate.

## How PM Fits a Team

- **Engineers** use it in the editor — research, groom, build, ship
- **PMs and biz leads** use the knowledge base for strategy, research, and roadmap context
- **Designers** review proposals and implementation against the original intent

The knowledge base is the shared context. Everyone works from the same research, strategy, and decisions.

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the plugin works at runtime — skill loading, step execution, agent dispatch, and state management.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to add platform support, create commands and skills, run tests, and submit PRs.

## Feedback

- Open an [issue](https://github.com/soelinmyat/pm/issues)
- Start a [discussion](https://github.com/soelinmyat/pm/discussions)

## License

MIT. Copyright (c) 2026 Soe Lin Myat. See [LICENSE](./LICENSE).

Design capture follows real keyboard focus, including asynchronous roving tab controls. It restores URL-backed tabs through their native handlers and requires the original URL afterward. Typography consistency is compared within semantic page regions.

Known network violations complete their bounded observation with isolation still installed before capture fails. Atomic network drift also remains a failure; neither condition can certify an image.

### Reading generated artifacts

Proposal and RFC HTML readers use section/subsection navigation, short decision-first prose, and expandable execution detail. Proposals place source-bound prototype links before implementation detail; absent prototypes are labeled honestly. Risks and pending decisions remain visible, and complete evidence and execution contracts remain available for review and printing.

ProductMemory shared projects can use the credential-free Codex MCP host for
remote-first Groom/RFC publication and native development. See
[the host protocol and approval boundaries](references/productmemory-codex-host.md).
Private runtime state stays local; connecting MCP and writer cutover remain
separate user-coordinated steps.

### Evidence reuse and sync receipts

Codex workers use a provider-compatible JSON transport while PM validates the complete canonical result locally, including conditional rules, evidence, commit identity and owned paths. Provider schema/HTTP 400 failures remain distinct from actual usage limits; unrelated telemetry cannot turn a configuration rejection into quota advice.

A resolved Design Critique P0/P1 can prove a localized fix inside one native measured element region. The finding names that element with `"proof_assertion": "state assertion clause N"`, and both captures must visibly assert that clause with matching measured origin and width. The region must cover at least 1% of the viewport and pass the unchanged meaningful-image, changed-tile and pixel-support floors. Anything painted inside the cited element's measured bounds counts, so reviewers must attribute the change to the fix. Changes outside those bounds, caller crops, beacons, mismatched locators and missing geometry still fail.

Interrupted Design Critique transport attempts retain their evidence and attempt history. Before any finalized report or recovery anchor exists, and with no retained partial findings or unresolved decisions, a restored runtime can complete the same run’s first review round using fresh current-source captures and both reviewers; completed failures keep their immutable predecessor chain. The Design gate can certify an already anchored finalized attempt under its original filenames if the source and artifact bindings still pass. Native web capture accepts the same bounded attempt directory, with attempt-local state assertions and managed capture bundles.

PM separates retained feature review from integration checks when main advances. `scripts/review-impact.js` reports changed upstream paths against an explicitly complete dependency/contract closure; unknown coverage requires full validation. The report is advisory, while the existing review freshness checker and exact-head CI remain delivery gates. Identical workflow grants reuse their audit; material changes and platform permissions retain their own approval requirements.

QA preflights fixtures, selectors, capture names, build setup and simulator ownership, and distinguishes harness failures from product assertions. Report formatting repairs preserve acceptance evidence only when its source and run bindings remain valid. Git KB sync records a live remote acknowledgement and blocks pull with staged changes to preserve staged and working variants. Missing upstream, mixed ownership, conflicts and unavailable remotes stay explicit blockers.

Browser-dependent work uses the [method and evidence preflight](references/browser-evidence-preflight.md) to choose permitted collectors early, preserve bounded method context for unchanged retries, and state missing coverage. Platform authorization remains authoritative; supplemental observations do not replace certifying capture contracts.

Named primary and success variants can use visibly asserted native heading or StaticText name changes with bounded measured geometry and unchanged material pixel requirements. Native loading controls permit only anchored intrinsic width growth; every state now retains its counterpart native semantics.

Unsupported and fully transparent inset components do not contribute focus regions; independently supported outline and outer-shadow bands remain available. Focus fallback requires material changes on at least two native bands and at least 32 full-contrast pixel equivalents across qualifying disjoint bands. This reuses the existing absolute support floor while retaining distance, changed-tile, native provenance and resource thresholds; thin bands account for occupied grid cells. No-ring edge beacons do not qualify.

A comprehensive Dev session that reaches Ship without required QA can recover through `dev-session require-qa`, including settled historical publication of the same PR when the current generation has no delivery effects. The runner preserves prior evidence, adds actual QA, and requires fresh Review and verification; it cannot reset existing QA history or bypass delivery gates. See [the recovery contract](skills/dev/references/state-schema.md#requiring-first-qa-before-delivery).

Ship honors explicit task or standing authorization covering PR title and description updates without asking again. Missing or unclear scope still requires clarification; exact PR identity, body observation, review, CI and execution restrictions remain in force. PM cannot override a platform or tool denial.

### PM source push preflight

The PM source repository checks every pushed branch's remote, inventory, release
preparation and gate evidence before running its full pre-push suite. Temporary
test checkouts install the pushed commit's `package-lock.json` with
`npm ci --include=dev --ignore-scripts --no-audit --no-fund`; missing or invalid
locks and failed installs stop before tests. Lifecycle scripts are disabled for
this plugin's dependency setup. This does not replace independent CI, reuse test
receipts, or modify consumer repository hooks or installed PM runtimes.

Version 1.14.54 explicitly preserves the unchanged native evidence contract from
1.14.50–1.14.53, including supported sparse-content and file-label focus proof.
Unknown future producer versions remain rejected; source and evidence freshness
checks still apply.

Review text segmentation consumes Unicode iterator records incrementally, keeping
long proposal evidence within bounded memory on Node 20 while preserving token
and multilingual review checks.

### Authenticated baseline verification

Repeated deterministic workspace-only Node baselines can use the owning
[verification execution runner](skills/dev/references/verification-execution.md).
It captures real output, authenticates receipts, checks complete workspace and
installed dependency bytes, runtime and environment identities, and rejects
changed, unknown, expired or forged evidence. This is opt-in through an audited
owner contract; macOS system-cache-only dependencies currently force execution.
Mandatory final suites, pre-push checks, Review authority and independent CI remain
in place. Mutable-service, Rails and browser suites are not enrolled by this contract.

Authenticated consumer policies can name required environment settings. The
repository runner rejects missing settings before comprehensive fallback suites
as well as optimized execution, and checks configuration identity without exposing
values. This release does not modify or enroll installed consumer hooks.

Review can retain immutable peer consensus when one reviewer called a repair
mechanical and another called it behavioral. Both must confirm the same remedy;
the effective classification becomes behavioral. The owning
`review-classification.js` writer validates frozen evidence and records the
agreement separately. Successor targets recheck that record and still require
fresh complete Review; genuine decisions and other disagreements remain blocked.

Structured Review retains complete validated findings independently of the optional HTML 7,200-character aggregate prose budget. Per-field, finding-count, evidence, identity, JSON and I/O limits still apply. Validate a mutable structured draft first, then check explicitly requested HTML eligibility and choose its binding before the single final publication. If HTML exceeds its layout budget, publish complete structured JSON and report the HTML layout limit. Do not truncate reviewer findings. HTML structural and browser safeguards, including the 16,000px height limit, remain required.

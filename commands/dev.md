---
description: "Implement or fix code, or resume an active development session. Use Ship for delivery of already committed changes."
argument-hint: "[ticket-id or description]"
---

Read the skill file at ${CLAUDE_PLUGIN_ROOT}/skills/dev/SKILL.md and follow it exactly. The user's message after /pm:dev is the task context argument.

Explicitly assessed low-risk XS/S web UI work combines desktop, narrow, and keyboard visual checks into current browser QA. Mobile, mixed-platform, consequential, or uncertain UI changes retain standalone design critique. Tests, source review, authorization, CI, and deployment checks remain mandatory as routed.

There are no safety bypass flags. M/L/XL proposal work without a groomed proposal halts with a direct `/pm:groom` instruction; routed proposal work without an approved RFC halts with a direct `/pm:rfc` instruction. Task and bug intake may skip that ceremony when scope is sufficient, but observed risk still controls review, QA, and verification.

Visible UI implementation applies the relevant repository design guide and a strong comparable screen in its initial brief. Inspect realistic whole-page before/after composition before accepting the first hierarchy/interaction-changing slice, within existing implementation work. Preserve approved interactions, including manual Save; this adds no review round or universal alternative prototype. Later routed critique/QA still own certification.

PM automatically discovers repository-native delivery capabilities with zero consumer edits. An optimized route requires an explicitly authorized machine-readable candidate-publication policy; otherwise, including for CleanLog's current contract, Dev prepares the comprehensive route. `PM_DELIVERY_COMPREHENSIVE=1` is the single comprehensive kill switch. Guidance is read-only and setup requires separate explicit authority.

For explicitly enrolled ProductMemory work, follow `references/productmemory-native-workflow.md`: fresh structured remote-native sessions and resumed native sessions advance only through an already authorized live host transport. The same canonical quality gates apply; current bundle review grants no external actions.

QA continues authorized scoped recovery beyond three rounds without a counter-triggered approval request. Persistent failures require diagnosis and a changed approach; immutable failure history, acceptance criteria and genuine dependency/product/scope-risk boundaries remain intact.

Use `dev-session recertify` for rechecked phase evidence. Its verification records take precedence at the verified commit even when that is the original commit; missing or failing replacement records never restore an older passing result. Preserve the original records and all gate-specific evidence checks.

Projects requiring MCP feature coverage follow `references/mcp-feature-coverage.md`: assess agent workflows during scoping, carry contracts into implementation, and verify current coverage before completion. Dev delivery enforces the opted-in project policy through its verification gate.

When Ship discovers a missing first QA phase, follow `dev-session require-qa` in `skills/dev/references/state-schema.md`. It archives predecessor evidence, preserves authority and review lineage, and requires actual QA plus fresh Review and verification before delivery.

When retained QA history fails its integrity check (a file an accepted run bound has drifted or vanished), run `dev-session restart-qa` yourself; see `skills/dev/references/qa.md`. It archives the damaged history and demands a complete new QA run, so it needs no approval.

For changed UI after an approved Director run, `dev-session reopen-design` can
retain one uncertified ordinary push plan with zero attempts and no receipt. It
requires exact session/commit identity, exclusive locks and fresh remote branch
and all-state PR absence. Managed plans, attempted or certified current effects
remain ineligible; see `skills/dev/references/design-director.md`. The plan and
history stay intact, and fresh Design plus downstream gates remain mandatory.

After `reopen-design`, retain a genuine nonpassing ancestor QA candidate with
`dev-session record-qa-nonpassing` as documented in `skills/dev/references/qa.md`.
This appends validated history only; current QA and delivery gates remain required.

Repeated baseline/focused verification can use authenticated execution receipts
under the [execution contract](../skills/dev/references/verification-execution.md).
Final repository checks and independent CI still execute.

Keep build products and disposable services in a private run scratch directory. Inspect storage before completion and preserve the reports and files used as evidence.
Register what the run creates with `dev-session resource-add`, run `dev-session sweep` at session start, and run `dev-session close` on every outcome.
Work routed from an approved groomed proposal merges without another confirmation when `dev-session merge-check` passes at the PR head, unless the approver declined it or the project's PM instructions say `Merge: manual`; a refusal leaves the PR open with the reasons. Other work asks before merging.

After a merged Design Director run, Retro files its follow-up items with `dev-session follow-ups` and `follow-up-record`; Linear issues are created only after one batched confirmation.

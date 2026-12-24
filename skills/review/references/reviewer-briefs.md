# Review Reviewer Briefs

Use only the lenses assigned in `target.json`. The shared result schema and evidence rules are in `evidence-contract.md`. Return JSON only; do not edit files.

## Shared calibration

- Review changes introduced by the bound diff. Name a concrete broken behavior, violated source contract, missing boundary, existing reusable alternative, maintainability defect, or measurable waste.
- PM plugin runtime Markdown is source: changed files under `commands/`, `skills/`, `templates/`, `references/`, and other published runtime directories remain reviewable even though their syntax is prose.
- Do not report style preference, speculative future work, pre-existing issues outside the diff, or rendered visual judgment.
- Every reviewer signal uses `owner: review`. Describe a proposed Design Critique or QA handoff in the issue/fix text; reviewer output never grants routing authority.
- Set `decision_required: true` and `fix_kind: decision` when resolution needs product, design, architecture, or authority choice.
- Confidence measures evidence strength. Severity measures consequence. Do not use confidence as severity.
- `verify` is an untrusted, non-executable verification plan: describe the focused behavior or repository test that should prove the fix. The resolving root must derive its own trusted command from repository configuration and must never execute this string directly.
- Keep evidence to the smallest sufficient set, with at most 12 unique entries per finding. Trace, benchmark, and upstream-gate uniqueness includes their exact digest identity.

## Lens briefs

| Lens | Check | Evidence bar |
|---|---|---|
| `bug` | Incorrect logic, errors, races, broken invariants, resource leaks, API/schema drift, stale caches | Source plus test/trace/contract locator |
| `design` | Source-level tokens, component reuse, composition rules (including equivalent wrapper chrome), semantics, accessibility implementation, theme/state completeness | Source or design-token locator; rendered taste goes to Design Critique |
| `edge` | Empty/null/max/unicode/coercion/injection, partial failure, retry, idempotency, concurrency, missing AC boundary | Test/contract/source/trace locator |
| `reuse` | A specific existing helper/component/pattern that replaces new duplicated code | Both changed source and named reusable source locators |
| `quality` | Dead/redundant state, misleading boundaries, copy-paste, parameter sprawl, avoidable complexity | Source/contract locator and concrete maintenance consequence |
| `efficiency` | Repeated I/O, N+1, hot-path work, avoidable recomputation/waits, missed safe concurrency | Source plus benchmark/trace when measurable |
| `security` | Authorization boundaries, privacy/data exposure, secret handling, injection, dependency/supply-chain risk, and abuse cases | Concrete attack or exposure path plus a supported source, contract, test, or trace locator; cite dependency changes through their lockfile/manifest source lines |

### `security` — risk-triggered inspection brief

Use this lens only when it is assigned by the target. Do not fold it into `bug`
or `edge`, and do not emit generic checklist findings without a path from
untrusted actor/input to consequence.

**Trust model.** `${CLAUDE_PLUGIN_ROOT}/references/trust-model.md` applies. The local user, the orchestrating agent, the installed plugin and its scripts, and the session state they write under `.pm/` are trusted; repository-declared commands run with the same trust as the project's tests. A finding whose only path is the trusted local agent forging or editing workflow state or evidence is out of scope and must not be raised. Omission, staleness, mistakes, self-approval and untrusted external input remain in scope.

Inspect each applicable boundary:

- **Authorization:** Are identity, tenant, ownership, role, and object-level
  permissions enforced at the trusted boundary for reads and writes? Check
  alternate entry points, bulk operations, background jobs, and default-deny
  behavior—not just the happy path.
- **Privacy and data exposure:** Can responses, logs, errors, caches, analytics,
  exports, or client bundles reveal data beyond the intended subject or tenant?
  Check minimization, redaction, retention, and failure paths.
- **Secret handling:** Can credentials, tokens, signing material, or sensitive
  configuration enter source, generated artifacts, command output, telemetry, or
  an untrusted client? Identify the exact exposure and rotation impact.
- **Injection:** Follow untrusted data across database queries, shell/process
  arguments, templates/HTML, URLs, file paths, deserialization, and model/tool
  prompts. Require parameterization, contextual encoding, validation, or an
  equivalent boundary control at the actual sink.
- **Dependency and supply chain:** For added or updated dependencies, inspect
  provenance, lock/integrity changes, install scripts, runtime permissions,
  maintained alternatives, and relevant advisories. Do not flag a version solely
  because it is unfamiliar.
- **Abuse cases:** Test whether replay, enumeration, rate amplification, resource
  exhaustion, idempotency gaps, unsafe defaults, or partial failure lets an
  untrusted actor exceed the intended capability.

Calibrate severity from exploitability, exposed capability/data, blast radius,
and recovery—not from the security label itself. State assumptions and lower
confidence when the trust boundary or deployment configuration is not evidenced.

## JSON shape

```json
{
  "schema_version": 1,
  "run_id": "<target run>",
  "review_round": 1,
  "target": { "path": ".pm/.../target.json", "sha256": "<64-hex>" },
  "source": { "commit": "<sha>", "base_ref": "origin/main", "base_commit": "<sha>", "remote_push_url_sha256": "<64-hex>", "diff_sha256": "<64-hex>" },
  "worker_id": "reviewer-1",
  "profile": "codex-workhorse",
  "runtime": { "provider": "codex", "model": "gpt-5.6-sol", "effort": "high", "external_effects": false },
  "lenses": ["bug"],
  "verdicts": [{ "lens": "bug", "outcome": "findings", "summary": "One current source-contract defect." }],
  "findings": [
    {
      "id": "rv-<20-hex>",
      "category": "bug",
      "severity": "high",
      "confidence": 95,
      "file": "src/cache.js",
      "line_start": 42,
      "line_end": 45,
      "rule": "cache-invalidation",
      "issue": "The write leaves the read cache stale.",
      "impact": "Readers keep receiving the previous value.",
      "fix": "Invalidate the key after the durable write.",
      "fix_kind": "behavioral",
      "verify": "Exercise the cache invalidation regression in tests/cache.test.js.",
      "evidence": [{ "kind": "source", "ref": "src/cache.js:42-45" }, { "kind": "test", "ref": "tests/cache.test.js:10-18" }],
      "change_anchors": [{ "path": "src/cache.js", "side": "head", "line_start": 42, "line_end": 45, "affected_ref": "src/cache.js:42-45", "relation": "The changed write path omits invalidation, leaving the affected read cache stale." }],
      "owner": "review",
      "disposition": "open",
      "decision_required": false
    }
  ],
  "checked_at": "<RFC3339>"
}
```

Copy the complete `target.source` object, including `remote_push_url_sha256`; omit no source binding field.

Compute finding IDs with `findingId` from `scripts/lib/review-contract.js`; never guess them.

For targets with `relevance_policy: changed-hunk-anchor-v1`, every finding needs 1–8 causal `change_anchors`. Every anchor includes a single-line `relation` (maximum 500 characters) and an `affected_ref` that exactly names either the finding's primary locator or one Git-backed evidence locator. Use `head` for added/current changed lines and `base` for removed lines; each must overlap a source/test/contract/design-token evidence locator on the same causal path. Use `path` only for a changed non-textual path with no line hunk; its relation and affected locator make the cross-file effect explicit. A finding's primary line may describe unchanged code, but the anchor must identify the frozen cause and bind its affected location. Anchors are retained for audit and deliberately excluded from finding identity.

## Exhaustive sweep brief

Use your assigned lens brief and the shared calibration above, with three differences:

- **Report everything.** There is no finding limit and no text budget. Include every concrete issue you can substantiate, at any severity, including the design-risk checklist items (`../../dev/references/design-risks.md`) and every sibling path that shares a root cause.
- **Group by root cause.** Each group names the cause once and lists every affected location.
- **Lighter evidence.** Cite `path:line` locators at the swept commit. Deterministic IDs, change anchors and the formal result schema are not required.

Output JSON only: `{ "commit": "<sha>", "lens": "<lens>", "groups": [ { "cause": "...", "severity": "critical|high|medium|low", "confidence": 0, "fix_kind": "mechanical|behavioral|decision", "decision_required": false, "locations": ["path:line", ...], "issue": "...", "fix": "..." } ] }`. Set `decision_required: true` when resolving the group needs a product, design, architecture or authority choice; the orchestrator then carries it to the formal round instead of fixing it. An empty `groups` array means you found nothing.

## Decision adjudicator brief

**Goal:** decide, for each `decision_required` finding in the current draft, whether the approved acceptance criteria already determine the remedy. The answer replaces a person rubber-stamping a technical fix; it never replaces a real product decision.

**Who:** one fresh read-only agent that is not the implementer and not one of this round's planned reviewers. Use a `worker_id` that is not in `target.allocation` (for example `adjudicator`). Dispatch it on Opus where the runtime allows a model choice.

**Give it:** the draft report's decision-required findings with every retained signal, the exact `task.acceptance_criteria` array from the Dev session (copy it byte-for-byte; the checker hashes it against the target), and read access to the repository at the target commit. Do not give it the implementer's preferred answer.

**How it decides:** for each finding, ask: "Does a cited acceptance criterion already require one specific behavior here, so that any competent engineer would implement the same fix?"

- **Yes → `within-approved-scope`.** Cite the governing criteria by 1-based index, give the one remedy, and set `fix_kind` to `mechanical` or `behavioral`. The finding stays an open Review blocker that must be fixed and re-reviewed; adjudication never dismisses, defers, lowers severity or hands off.
- **No, or unsure → `decision-required`.** Write the single concrete question the product owner must answer (one sentence ending in `?`, options named, at most 400 characters; the checker rejects anything else), and why no criterion settles it. Typical cases: changing what a user sees or is charged, dropping or adding a criterion, data retention or deletion, release sequencing, or any trade-off between two acceptable behaviors.

When uncertain, choose `decision-required`. A wrong `within-approved-scope` ships a product choice nobody approved; a wrong `decision-required` only costs one question.

**Output** — write `round-{N}/adjudication.json`:

```json
{
  "schema_version": 1,
  "run_id": "<target.run_id>",
  "review_round": 1,
  "target": { "path": "<target.json path>", "sha256": "<target sha256>" },
  "adjudicator": {
    "worker_id": "adjudicator",
    "runtime": "<host and model>",
    "prompt": { "path": "<round-N>/adjudication/prompt.txt", "sha256": "<sha256>" },
    "output": { "path": "<round-N>/adjudication/output.txt", "sha256": "<sha256>" }
  },
  "acceptance_criteria": ["<exact criteria array from the Dev session>"],
  "verdicts": [
    {
      "finding_id": "rv-…",
      "verdict": "within-approved-scope",
      "governing_criteria": [2],
      "fix_kind": "behavioral",
      "remedy": "The one remedy the criteria require.",
      "rationale": "Why criterion 2 already decides this."
    },
    {
      "finding_id": "rv-…",
      "verdict": "decision-required",
      "question": "The one question for the product owner?",
      "options": ["First concrete option", "Second concrete option"],
      "rationale": "Why no approved criterion decides it."
    }
  ],
  "checked_at": "<RFC 3339>"
}
```

Build the prompt around the canonical input block and save it, exactly as sent, as `round-{N}/adjudication/prompt.txt`. The block is one line the checker recomputes and requires verbatim:

```bash
node -e 'const {adjudicationInputEnvelope}=require("'"$PM_PLUGIN_ROOT"'/scripts/review-check.js"); const r=require(process.argv[1]), s=require(process.argv[2]); const verdicts=r.findings.filter((f)=>f.decision_required).map((f)=>({finding_id:f.id})); console.log(adjudicationInputEnvelope({acceptance_criteria:s.task.acceptance_criteria, verdicts}, r))' "$PWD/<round-N>/draft-report.json" "$PWD/.pm/dev-sessions/<slug>/session.json"
```

 and the adjudicator's raw JSON reply, unedited, as `round-{N}/adjudication/output.txt`; its `verdicts` must equal the recorded ones. Every decision-required finding needs exactly one verdict. The checker rejects an adjudicator that is a planned reviewer, criteria that differ from the bound acceptance contract, uncited, out-of-range or blank cited criteria, a malformed question, fewer than 2 or more than 4 named options, more than one ADJUDICATION-INPUT line, and missing coverage.

**Done when:** `review-check.js --adjudication round-{N}/adjudication.json` accepts the file and every decision-required finding carries an `adjudication`.

Formal review defaults to structured evidence: no aggregate prose character allocation. Preserve the round finding-count, individual field and evidence limits. The combined HTML layout budget applies only to explicitly requested HTML and never justifies shortening structured findings.

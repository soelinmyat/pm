"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

const {
  allocateLenses,
  changeAnchorText,
  devReviewContext,
  deriveLensApplicability,
  findingId,
  mergeSignals,
  predecessorRequiresDecision,
  usesConservativeMerge,
  applyAdjudication,
  CONSERVATIVE_MERGE_VERSION,
} = require("../scripts/lib/review-contract");

const ALL = ["bug", "design", "edge", "reuse", "quality", "efficiency", "security"];

test("change-anchor labels share exact head, base, and path formatting", () => {
  assert.equal(
    changeAnchorText({
      path: "src/cache.js",
      side: "head",
      line_start: 4,
      line_end: 9,
      affected_ref: "src/cache.js:12",
      relation: "The changed write leaves the affected read stale.",
    }),
    "src/cache.js [head 4-9] → src/cache.js:12 — The changed write leaves the affected read stale."
  );
  assert.equal(
    changeAnchorText({
      path: "src/cache.js",
      side: "base",
      line_start: 2,
      line_end: 3,
      affected_ref: "src/cache.js:8",
      relation: "Removing the guard changes the affected branch.",
    }),
    "src/cache.js [base 2-3] → src/cache.js:8 — Removing the guard changes the affected branch."
  );
  assert.equal(
    changeAnchorText({
      path: "assets/logo.png",
      side: "path",
      affected_ref: "src/header.js:10",
      relation: "The changed asset is displayed by the affected header.",
    }),
    "assets/logo.png [path] → src/header.js:10 — The changed asset is displayed by the affected header."
  );
});

test("adaptive allocation covers every logical lens exactly once", () => {
  for (const maxWorkers of [1, 2, 3, 4, 5, 6, 10]) {
    const allocation = allocateLenses(ALL, maxWorkers, "codex-workhorse");
    const assigned = allocation.flatMap((worker) => worker.lenses);
    assert.deepEqual([...assigned].sort(), [...ALL].sort());
    assert.equal(new Set(assigned).size, ALL.length);
    assert.equal(allocation.length, Math.min(maxWorkers, ALL.length));
    if (maxWorkers >= 3) {
      assert.deepEqual(allocation.find((worker) => worker.lenses.includes("bug")).lenses, ["bug"]);
      assert.deepEqual(allocation.find((worker) => worker.lenses.includes("edge")).lenses, [
        "edge",
      ]);
    }
  }
});

test("finding identity is deterministic across evidence order but changes with location", () => {
  const finding = sampleFinding();
  const reversed = { ...finding, evidence: [...finding.evidence].reverse() };
  assert.equal(findingId(finding), findingId(reversed));
  assert.equal(findingId(finding), findingId({ ...finding, category: "edge" }));
  const saltedSource = structuredClone(finding);
  saltedSource.evidence[0].sha256 = "f".repeat(64);
  assert.equal(findingId(finding), findingId(saltedSource));
  assert.notEqual(findingId(finding), findingId({ ...finding, line_start: 11 }));
});

test("merge retains reviewer signals and exposes material disagreement", () => {
  const first = { ...sampleFinding(), id: findingId(sampleFinding()), reviewer_id: "worker-bug" };
  const second = {
    ...first,
    reviewer_id: "worker-edge",
    severity: "low",
    owner: "qa",
    fix: "Exercise the live flow in QA.",
  };
  const merged = mergeSignals([first, second], []);
  assert.equal(merged.findings.length, 1);
  assert.equal(merged.findings[0].signals.length, 2);
  assert.equal(merged.findings[0].disputed, true);
  assert.equal(merged.unresolved_disagreements.length, 1);

  const decided = mergeSignals(
    [first, second],
    [
      {
        finding_id: first.id,
        approver: "Maintainer",
        action: "keep-review",
        rationale: "The defect is statically reproducible and belongs to Review.",
        decided_at: "2026-07-12T00:00:00Z",
      },
    ]
  );
  assert.deepEqual(decided.unresolved_disagreements, [first.id]);
  assert.equal(decided.findings[0].owner, "review");
});

test("decision requirement disagreement is material and remains decision-bound", () => {
  const first = { ...sampleFinding(), id: findingId(sampleFinding()), reviewer_id: "worker-a" };
  const second = { ...first, reviewer_id: "worker-b", decision_required: true };
  const merged = mergeSignals([first, second], []);
  assert.equal(merged.findings[0].disputed, true);
  assert.equal(merged.findings[0].decision_required, true);
  assert.deepEqual(merged.unresolved_disagreements, [first.id]);
});

test("incompatible fixes are material disagreement even with the same fix kind", () => {
  const first = { ...sampleFinding(), id: findingId(sampleFinding()), reviewer_id: "worker-a" };
  const second = { ...first, reviewer_id: "worker-b", fix: "Delete the cache entirely." };
  const merged = mergeSignals([first, second], []);
  assert.equal(merged.findings[0].disputed, true);
  assert.deepEqual(merged.unresolved_disagreements, [first.id]);
});

test("overlapping findings with different identities cannot evade fix disagreement", () => {
  const first = { ...sampleFinding(), reviewer_id: "worker-a" };
  first.id = findingId(first);
  const second = {
    ...sampleFinding(),
    reviewer_id: "worker-b",
    rule: "cache-coherency-contract",
    evidence: [{ kind: "source", ref: "src/example.js:11" }],
    fix: "Delete caching from the read path.",
  };
  second.id = findingId(second);
  assert.notEqual(first.id, second.id);
  const merged = mergeSignals([first, second], []);
  assert.equal(
    merged.findings.every((finding) => finding.disputed),
    true
  );
  assert.deepEqual(merged.unresolved_disagreements, [first.id, second.id].sort());
});

function agreeingSignals() {
  const first = { ...sampleFinding(), reviewer_id: "worker-a" };
  first.id = findingId(first);
  const second = {
    ...first,
    reviewer_id: "worker-b",
    rule: "second-rule",
    fix: "Equivalent wording.",
  };
  second.id = findingId(second);
  const agreement = {
    finding_ids: [first.id, second.id].sort(),
    remedy: "Invalidate the stale cache before reading.",
  };
  first.remediation_agreement = structuredClone(agreement);
  second.remediation_agreement = structuredClone(agreement);
  return [first, second];
}

test("matching independent clarification resolves prose only and retains original signals", () => {
  const signals = agreeingSignals();
  const merged = mergeSignals(signals, []);
  assert.deepEqual(merged.unresolved_disagreements, []);
  assert.equal(merged.findings.length, 2);
  assert.ok(
    merged.findings.every(
      (finding) => finding.agreed_fix === signals[0].remediation_agreement.remedy
    )
  );
  assert.deepEqual(
    merged.findings.flatMap((finding) => finding.signals).sort((a, b) => a.id.localeCompare(b.id)),
    [...signals].sort((a, b) => a.id.localeCompare(b.id))
  );
});

test("incomplete, mismatched, malformed or non-independent clarification stays blocked", () => {
  const mutations = [
    (rows) => {
      delete rows[1].remediation_agreement;
    },
    (rows) => {
      rows[1].remediation_agreement.remedy = "Delete the cache.";
    },
    (rows) => {
      rows[1].reviewer_id = rows[0].reviewer_id;
    },
    (rows) => {
      for (const row of rows) row.remediation_agreement.finding_ids.push("rv-unknown");
    },
    (rows) => {
      for (const row of rows) row.remediation_agreement.finding_ids = [rows[0].id];
    },
    (rows) => {
      for (const row of rows) row.remediation_agreement.remedy = "";
    },
    (rows) => {
      rows[1].fix_kind = "decision";
    },
    (rows) => {
      rows[1].owner = "qa";
    },
    (rows) => {
      rows[1].disposition = "dismissed";
    },
    (rows) => {
      rows[1].decision_required = true;
    },
    (rows) => {
      rows[0].severity = "low";
      rows[1].severity = "critical";
    },
  ];
  for (const mutate of mutations) {
    const signals = agreeingSignals();
    mutate(signals);
    assert.ok(mergeSignals(signals, []).unresolved_disagreements.length > 0, mutate.toString());
  }
});

test("every signal for an agreed finding must independently confirm", () => {
  const signals = agreeingSignals();
  signals.push({ ...signals[0], reviewer_id: "worker-c", remediation_agreement: undefined });
  assert.ok(mergeSignals(signals, []).unresolved_disagreements.length > 0);
});

test("partial clarification cannot silently include an unconfirmed overlapping reviewer", () => {
  const signals = agreeingSignals();
  const third = {
    ...sampleFinding(),
    reviewer_id: "worker-c",
    rule: "third-rule",
    fix: "Third remedy.",
  };
  third.id = findingId(third);
  signals.push(third);
  for (const row of signals.slice(0, 2)) row.remediation_agreement.remedy = third.fix;
  assert.ok(mergeSignals(signals, []).unresolved_disagreements.length > 0);
  const agreement = { finding_ids: signals.map((row) => row.id).sort(), remedy: third.fix };
  for (const row of signals) row.remediation_agreement = structuredClone(agreement);
  assert.deepEqual(mergeSignals(signals, []).unresolved_disagreements, []);
});

test("Dev review context binds route identity and ordered acceptance criteria", () => {
  const session = {
    run_id: "dev_example",
    slug: "example",
    routing: { review_mode: "full", decision_version: 2 },
    task: { acceptance_criteria: ["First", "Second"] },
  };
  const context = devReviewContext(session);
  assert.deepEqual(context, {
    run_id: "dev_example",
    slug: "example",
    review_mode: "full",
    decision_version: 2,
    acceptance_sha256: context.acceptance_sha256,
    security_review_required: false,
  });
  assert.match(context.acceptance_sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(
    context.acceptance_sha256,
    devReviewContext({
      ...session,
      task: { acceptance_criteria: ["Second", "First"] },
    }).acceptance_sha256
  );
});

test("Review security applicability follows Dev risk or conservative standalone paths", () => {
  const context = devReviewContext({
    run_id: "dev_sensitive",
    slug: "sensitive",
    routing: { review_mode: "full", decision_version: 1 },
    task: {
      acceptance_criteria: ["Keep tenant data private"],
      risk: { security: 2, auth: 0, data: 1, destructive_data: false },
    },
  });
  assert.equal(context.security_review_required, true);
  assert.deepEqual(
    deriveLensApplicability("full", [{ path: "server/account.js" }], context).find(
      (item) => item.name === "security"
    ),
    {
      name: "security",
      applicable: true,
      reason: "canonical Dev risk route requires dedicated security review",
    }
  );
  assert.equal(
    deriveLensApplicability("code-scan", [{ path: "server/account.js" }], null).find(
      (item) => item.name === "security"
    ).applicable,
    false
  );
  assert.deepEqual(
    deriveLensApplicability("full", [{ path: "src/auth/login.js" }], null).find(
      (item) => item.name === "security"
    ),
    {
      name: "security",
      applicable: true,
      reason: "standalone diff touches a security-sensitive path or dependency manifest",
    }
  );
  assert.equal(
    deriveLensApplicability("code-scan", [{ path: "package-lock.json" }], null).find(
      (item) => item.name === "security"
    ).applicable,
    true
  );
  assert.equal(
    deriveLensApplicability("full", [{ path: "src/author.js" }], null).find(
      (item) => item.name === "security"
    ).applicable,
    false
  );
});

test("Review design applicability shares Dev's UI-impact classifier", () => {
  const positives = [
    "src/app/app.component.ts",
    "apps/admin/app/page.ts",
    "src/features/orders/useOrderFilters.ts",
    "src/router/index.ts",
    "tailwind.config.ts",
    "packages/ui/tokens/colors.json",
    "app/page.mdx",
    "frontend/state.ts",
    "ios/ContentView.swift",
    "ios/Checkout/CardViewController.m",
    "ios/en.lproj/Checkout.strings",
    "ios/App/Main.storyboard",
    "ios/App/Assets.xcassets/Accent.colorset/Contents.json",
    "ContentView.swift",
    "MyApp/ContentView.swift",
    "Features/Home/HomeScreen.swift",
    "Checkout/CardViewController.swift",
    "Checkout/CardViewController.m",
    "AppDelegate.swift",
    "MyApp/SceneDelegate.m",
    "android/CheckoutScreen.kt",
    "android/app/src/main/res/layout/checkout.xml",
    "android/app/src/main/res/drawable/card.xml",
    "mobile/src/main/java/com/acme/CheckoutScreen.kt",
    "feature-checkout/src/main/kotlin/com/acme/CheckoutActivity.kt",
    "checkout/src/main/kotlin/com/acme/CheckoutScreen.kt",
    "payments/src/release/java/com/acme/PaymentActivity.kt",
    "app/src/main/kotlin/com/acme/services/PaymentActivity.kt",
    "services/payments/src/main/kotlin/com/acme/PaymentActivity.kt",
    "feature-checkout/src/main/kotlin/com/acme/ui/CheckoutView.kt",
    "feature-checkout/src/main/kotlin/com/acme/adapters/CheckoutAdapter.kt",
    "feature-checkout/src/main/res/layout/checkout.xml",
    "feature-checkout/src/debug/res/values/colors.xml",
    "lib/widgets/cart_widget.dart",
    "public/images/checkout-card.svg",
    "src/routes/home.js",
    "src/routes/api/users.ts",
    "src/routes/server/status.ts",
    "src/routes/services/plans.ts",
    "frontend/routes/account.ts",
    "client/routes/settings.js",
  ];
  for (const path of positives) {
    const design = deriveLensApplicability("full", [{ path }]).find(
      (item) => item.name === "design"
    );
    assert.equal(design.applicable, true, path);
  }
  for (const path of [
    "server/jobs/sync.ts",
    "server/routes/users.js",
    "backend/routes/admin.ts",
    "api/routes/health.js",
    "server/routes.ts",
    "backend/router.js",
    "api/routing.ts",
    "src/server/routes.ts",
    "src/backend/router.ts",
    "src/api/routing.js",
    "server/src/routes/users.js",
    "backend/src/routes/admin.ts",
    "api/src/routes/health.js",
    "services/payments/src/routes/refunds.ts",
    "pm/backlog/rfc.html",
    ".pm/private/report.html",
    "Sources/Networking/APIClient.swift",
    "Sources/Core/DateParser.swift",
    "Sources/Models/User.swift",
    "services/payments/src/main/kotlin/com/acme/Ledger.kt",
    "services/payments/src/main/kotlin/com/acme/PaymentAdapter.kt",
    "services/payments/src/main/kotlin/com/acme/Overview.kt",
    "app/services/Billing.kt",
    "app/domain/Ledger.kt",
    "app/jobs/Reconcile.kt",
    "ios/Networking/APIClient.swift",
    "ios/Domain/Ledger.swift",
    "android/app/src/main/java/com/acme/data/Repository.kt",
    "android/build-logic/src/main/kotlin/ConventionPlugin.kt",
    "server/SyncActivity.kt",
    "services/payments/PaymentDialog.kt",
    "android/server/SyncActivity.kt",
    "lib/server/http_server.dart",
    "lib/domain/ledger.dart",
  ]) {
    const design = deriveLensApplicability("full", [{ path }]).find(
      (item) => item.name === "design"
    );
    assert.equal(design.applicable, false, path);
  }
});

test("standalone Ship bootstraps session-bound Review authority", () => {
  const ship = fs.readFileSync(path.join(ROOT, "skills/ship/steps/03-review.md"), "utf8");
  const target = fs.readFileSync(path.join(ROOT, "skills/review/steps/01-target.md"), "utf8");
  const publish = fs.readFileSync(path.join(ROOT, "skills/review/steps/05-publish.md"), "utf8");
  assert.match(ship, /dev-session\.js" init/);
  assert.match(ship, /sessionless Review.*cannot authorize delivery/);
  assert.match(target, /Review invoked by Ship, `--dev-session` is mandatory/);
  assert.match(publish, /advisory standalone Review.*do not create or update `gates\.json`/);
});

function sampleFinding() {
  return {
    category: "bug",
    severity: "high",
    confidence: 96,
    file: "src/example.js",
    line_start: 10,
    line_end: 12,
    rule: "stale-cache",
    issue: "The mutation leaves the cached value stale.",
    impact: "Readers observe the pre-mutation value.",
    fix: "Invalidate the cache after the write.",
    fix_kind: "behavioral",
    verify: "node --test tests/example.test.js",
    evidence: [
      { kind: "source", ref: "src/example.js:10" },
      { kind: "test", ref: "tests/example.test.js:20" },
    ],
    owner: "review",
    disposition: "open",
    decision_required: false,
  };
}

test("unanimous repair agreement can only strengthen mechanical classification to behavioral", () => {
  const signals = agreeingSignals();
  signals[0].fix_kind = "mechanical";
  for (const row of signals) row.remediation_agreement.fix_kind = "behavioral";
  const merged = mergeSignals(signals, []);
  assert.deepEqual(merged.unresolved_disagreements, []);
  assert.ok(
    merged.findings.every((f) => f.fix_kind === "behavioral" && f.agreed_fix_kind === "behavioral")
  );
  assert.equal(signals[0].fix_kind, "mechanical", "original classification must remain intact");
});

for (const variant of [
  "partial",
  "weaken",
  "decision",
  "authority",
  "severity",
  "owner",
  "disposition",
]) {
  test(`classification consensus preserves ${variant} barriers`, () => {
    const signals = agreeingSignals();
    signals[0].fix_kind = "mechanical";
    for (const row of signals) row.remediation_agreement.fix_kind = "behavioral";
    if (variant === "partial") delete signals[1].remediation_agreement.fix_kind;
    if (variant === "weaken")
      for (const row of signals) row.remediation_agreement.fix_kind = "mechanical";
    if (variant === "decision") signals[0].fix_kind = "decision";
    if (variant === "authority") signals[0].decision_required = true;
    if (variant === "severity") {
      signals[0].severity = "critical";
      signals[1].severity = "low";
    }
    if (variant === "owner") signals[0].owner = "qa";
    if (variant === "disposition") signals[0].disposition = "deferred";
    assert.ok(mergeSignals(signals, []).unresolved_disagreements.length > 0);
  });
}

const CONSERVATIVE = { conservative: true };

test("conservative merge keeps a differently worded remedy as an open blocker, not a dispute", () => {
  const first = { ...sampleFinding(), id: findingId(sampleFinding()), reviewer_id: "worker-a" };
  const second = { ...first, reviewer_id: "worker-b", fix: "Delete the cache entirely." };
  const merged = mergeSignals([first, second], [], CONSERVATIVE);
  assert.deepEqual(merged.unresolved_disagreements, []);
  assert.equal(merged.findings[0].disputed, false);
  assert.equal(merged.findings[0].owner, "review");
  assert.equal(merged.findings[0].disposition, "open");
  assert.deepEqual(
    merged.findings[0].signals.map((signal) => signal.fix).sort(),
    [first.fix, second.fix].sort()
  );
});

test("conservative merge never lets overlapping differently worded findings dispute each other", () => {
  const first = { ...sampleFinding(), reviewer_id: "worker-a" };
  first.id = findingId(first);
  const second = {
    ...sampleFinding(),
    reviewer_id: "worker-b",
    rule: "cache-coherency-contract",
    evidence: [{ kind: "source", ref: "src/example.js:11" }],
    fix: "Delete caching from the read path.",
  };
  second.id = findingId(second);
  const merged = mergeSignals([first, second], [], CONSERVATIVE);
  assert.deepEqual(merged.unresolved_disagreements, []);
  assert.equal(merged.findings.length, 2);
  assert.ok(merged.findings.every((finding) => finding.disputed === false));
});

test("conservative merge resolves severity and fix kind to the strictest signal", () => {
  const first = {
    ...sampleFinding(),
    id: findingId(sampleFinding()),
    reviewer_id: "worker-a",
    severity: "low",
    fix_kind: "mechanical",
  };
  const second = {
    ...first,
    reviewer_id: "worker-b",
    severity: "critical",
    fix_kind: "behavioral",
  };
  const merged = mergeSignals([first, second], [], CONSERVATIVE);
  assert.deepEqual(merged.unresolved_disagreements, []);
  assert.equal(merged.findings[0].severity, "critical");
  assert.equal(merged.findings[0].fix_kind, "behavioral");
  assert.equal(merged.findings[0].disputed, false);
});

test("conservative merge still blocks a disagreement about whether a product decision is required", () => {
  const first = { ...sampleFinding(), id: findingId(sampleFinding()), reviewer_id: "worker-a" };
  const second = {
    ...first,
    reviewer_id: "worker-b",
    decision_required: true,
    fix_kind: "decision",
  };
  const merged = mergeSignals([first, second], [], CONSERVATIVE);
  assert.equal(merged.findings[0].disputed, true);
  assert.equal(merged.findings[0].decision_required, true);
  assert.equal(merged.findings[0].fix_kind, "decision");
  assert.deepEqual(merged.unresolved_disagreements, [first.id]);
});

test("conservative merge still refuses repository-local dismissal decisions", () => {
  const first = { ...sampleFinding(), id: findingId(sampleFinding()), reviewer_id: "worker-a" };
  const merged = mergeSignals(
    [first],
    [
      {
        finding_id: first.id,
        approver: "Reviewer",
        action: "dismiss",
        rationale: "Looks fine.",
        decided_at: "2026-12-01T00:00:00Z",
      },
    ],
    CONSERVATIVE
  );
  assert.deepEqual(merged.unresolved_disagreements, [first.id]);
});

test("only a genuine decision-required predecessor finding carries authority forward", () => {
  assert.equal(
    predecessorRequiresDecision({
      unresolved_disagreements: ["rv-a", "rv-b"],
      findings: [
        { id: "rv-a", disputed: true, decision_required: false },
        { id: "rv-b", disputed: true, decision_required: false },
      ],
    }),
    false
  );
  assert.equal(
    predecessorRequiresDecision({ findings: [{ id: "rv-a", decision_required: true }] }),
    true
  );
  assert.equal(predecessorRequiresDecision(null), false);
});

test("conservative merge applies from its release version onward", () => {
  assert.equal(usesConservativeMerge(CONSERVATIVE_MERGE_VERSION), true);
  assert.equal(usesConservativeMerge("1.15.2"), false);
  assert.equal(usesConservativeMerge("2.0.0"), true);
  assert.equal(usesConservativeMerge("not-a-version"), false);
});

test("adjudication reroutes only cited in-scope decisions and never dismisses", () => {
  const first = {
    ...sampleFinding(),
    reviewer_id: "worker-a",
    fix_kind: "decision",
    decision_required: true,
  };
  first.id = findingId(first);
  const merged = mergeSignals([first], [], CONSERVATIVE);
  assert.deepEqual(merged.unresolved_disagreements, [first.id]);
  const within = applyAdjudication(merged, [
    {
      finding_id: first.id,
      verdict: "within-approved-scope",
      governing_criteria: [1],
      fix_kind: "behavioral",
      remedy: "Invalidate the cache after the write.",
      rationale: "Criterion 1 requires fresh reads.",
    },
  ]);
  assert.deepEqual(within.unresolved_disagreements, []);
  assert.equal(within.findings[0].decision_required, false);
  assert.equal(within.findings[0].owner, "review");
  assert.equal(within.findings[0].disposition, "open");
  assert.equal(within.findings[0].severity, first.severity);

  const kept = applyAdjudication(mergeSignals([first], [], CONSERVATIVE), [
    {
      finding_id: first.id,
      verdict: "decision-required",
      question: "Which callers keep the old value?",
      options: ["Ship it in this release", "Defer it to the next release"],
      rationale: "No criterion decides it.",
    },
  ]);
  assert.deepEqual(kept.unresolved_disagreements, [first.id]);
  assert.equal(kept.findings[0].decision_required, true);
  assert.equal(kept.findings[0].adjudication.question, "Which callers keep the old value?");
});

test("keep-review does not stop an in-scope adjudication from clearing the decision", () => {
  const first = {
    ...sampleFinding(),
    reviewer_id: "worker-a",
    fix_kind: "decision",
    decision_required: true,
  };
  first.id = findingId(first);
  const merged = mergeSignals(
    [first],
    [
      {
        finding_id: first.id,
        approver: "Reviewer",
        action: "keep-review",
        rationale: "Keep it in Review.",
        decided_at: "2026-12-01T00:00:00Z",
      },
    ],
    CONSERVATIVE
  );
  const within = applyAdjudication(merged, [
    {
      finding_id: first.id,
      verdict: "within-approved-scope",
      governing_criteria: [1],
      fix_kind: "behavioral",
      remedy: "Invalidate the cache after the write.",
      rationale: "Criterion 1 requires fresh reads.",
    },
  ]);
  assert.deepEqual(within.unresolved_disagreements, []);
});

test("conservative merge takes canonical detail from the strictest signal", () => {
  const strict = {
    ...sampleFinding(),
    reviewer_id: "worker-b",
    severity: "critical",
    confidence: 80,
    fix: "Strict remedy.",
  };
  strict.id = findingId(strict);
  const confident = {
    ...strict,
    reviewer_id: "worker-a",
    severity: "low",
    confidence: 99,
    fix: "Lenient remedy.",
  };
  const merged = mergeSignals([confident, strict], [], CONSERVATIVE);
  assert.equal(merged.findings[0].fix, "Strict remedy.");
});

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { fixture, digest, publishedHistory } = require("./helpers/qa-recovery-fixture");
const {
  assertScopeRevision,
  assertScopeEnvelope,
  assertPreparedTransaction,
  revisedSession,
  retireScopeDocuments,
} = require("../scripts/lib/dev-approved-scope");
const { currentEvidenceRecords } = require("../scripts/lib/workflow-runtime/records");
const { createSession, applyRouting } = require("../scripts/lib/dev-session-schema");
const slug = "transport";
const oldApproval = {
  slug,
  proposal_id: "proposal:transport",
  revision: 2,
  decision_id: "groom-approval:groom_old",
  content_sha256: digest("old"),
};
const revision = {
  ...oldApproval,
  revision: 3,
  decision_id: "groom-approval:groom_new",
  content_sha256: digest("new"),
};

test("only a later, independently approved revision of the bound feature qualifies", () => {
  assertScopeRevision({ slug }, oldApproval, revision);
  for (const change of [
    { slug: "other" },
    { proposal_id: "proposal:other" },
    { revision: 2 },
    { decision_id: oldApproval.decision_id },
    { content_sha256: oldApproval.content_sha256 },
  ]) {
    assert.throws(
      () => assertScopeRevision({ slug }, oldApproval, { ...revision, ...change }),
      /same bound product/
    );
  }
});
test("adding a new unit, dependency or ownership scope requires fresh risk routing", () => {
  const old = { id: "a", owns: ["web/a", "api/b"], depends_on: [] };
  const session = { task: { work_units: [old] } };
  assertScopeEnvelope(session, [{ ...old, owns: ["web/a"] }]);
  for (const diff of [{ id: "unknown" }, { depends_on: ["new"] }, { owns: ["**"] }])
    assert.throws(() => assertScopeEnvelope(session, [{ ...old, ...diff }]), /risk routing/);
});

test("unpublished prepared release is retained and an external effect or stale head stops rebind", (t) => {
  const f = fixture(t);
  const txn = JSON.parse(f.beforeTransaction);
  assertPreparedTransaction(txn, f.session, f.head);
  assert.throws(() => assertPreparedTransaction(txn, f.session, "e".repeat(40)), /uncertified/);
  const published = publishedHistory(f);
  assert.throws(() => assertPreparedTransaction(published, f.session, f.head), /uncertified/);
  assert.deepEqual(fs.readFileSync(f.transactionPath), f.beforeTransaction);
});

test("revised scope withdraws prior authority and certification and preserves attempts", (t) => {
  const f = fixture(t);
  const session = applyRouting(createSession({ slug, sourceDir: f.root }), {
    kind: "proposal",
    size: "L",
    ui_platform: "web",
    risk: { security: 3, ui: 2 },
    acceptance_criteria: ["original"],
    work_units: [],
  });
  session.phase = "review";
  const at = session.updated_at;
  session.authority.push_feature_branch = true;
  session.evidence["design-critique"] = { commit: f.head, records: [], recorded_at: at };
  session.evidence.review = { commit: f.head, records: [], recorded_at: at };
  session.evidence["design-critique"].recovery_history = [
    {
      outcome: "passed",
      attempt: 1,
      round: 1,
      run_id: "director-fixture",
      commit: f.head,
      report: {
        path: ".pm/dev-sessions/transport/design-critique/director.json",
        sha256: "a".repeat(64),
      },
    },
  ];
  session.evidence.qa = {
    commit: f.head,
    records: [],
    recorded_at: at,
    qa_run_count: 1,
    qa_run_anchors: [{ run: 1, commit: f.head, verdict: "pass", report_sha256: "b".repeat(64) }],
  };
  const previous = structuredClone(session);
  const pkg = {
    prior: oldApproval,
    identity: revision,
    sidecar: { path: "/tmp/example-rfc", sha256: digest("rfc") },
    approvalRun: "rfc_new",
    units: [],
    contract: {
      acceptance_criteria: [
        {
          id: "ac:report",
          given: "a report",
          when: "opened",
          then: "the original area is visible",
        },
      ],
      design_context: null,
    },
  };
  const next = revisedSession(session, pkg, digest(JSON.stringify(session)), at);
  assert.equal(next.phase, "readiness");
  assert.equal(next.routing.decision_version, 2);
  assert.deepEqual(next.task.acceptance_criteria, [
    "ac:report: Given a report, when opened, then the original area is visible",
  ]);
  assert.equal(next.authority.push_feature_branch, false);
  for (const phase of ["design-critique", "review"])
    assert.equal(currentEvidenceRecords(next.evidence[phase], f.head), null);
  assert.deepEqual(
    next.evidence["design-critique"].recovery_history,
    session.evidence["design-critique"].recovery_history
  );
  assert.deepEqual(next.evidence.qa.qa_run_anchors, session.evidence.qa.qa_run_anchors);
  assert.equal(currentEvidenceRecords(next.evidence.qa, f.head), null);
  assert.deepEqual(next.attempts, session.attempts);
  assert.deepEqual(session, previous);
});

test("old same-head gate manifest and delivery grants are retained then withdrawn", (t) => {
  const f = fixture(t);
  const dir = ".pm/dev-sessions/transport";
  const binding = digest(f.before);
  const gates = Buffer.from(
    JSON.stringify({
      run_id: f.session.run_id,
      gates: { qa: { commit: f.head, status: "passed" } },
    })
  );
  const delivery = Buffer.from(
    JSON.stringify({ run_id: f.session.run_id, authorization: ["push_feature_branch"] })
  );
  for (const [name, bytes] of [
    ["gates.json", gates],
    ["ship/delivery-contract.json", delivery],
  ])
    fs.writeFileSync(path.join(f.root, dir, name), bytes);
  retireScopeDocuments(f.root, f.root, dir, binding, f.session.run_id);
  for (const [name, bytes] of [
    ["gates", gates],
    ["delivery-contract", delivery],
  ]) {
    assert.deepEqual(
      fs.readFileSync(
        path.join(
          f.root,
          dir,
          "recovery/approved-scope",
          binding.slice(7) + "-" + name + "-" + digest(bytes).slice(7) + ".json"
        )
      ),
      bytes
    );
  }
  assert.equal(fs.existsSync(path.join(f.root, dir, "gates.json")), false);
  assert.equal(fs.existsSync(path.join(f.root, dir, "ship/delivery-contract.json")), false);
  assert.deepEqual(fs.readFileSync(f.transactionPath), f.beforeTransaction);
  retireScopeDocuments(f.root, f.root, dir, binding, f.session.run_id);
});

test("CLI rejects a blocked session before inspecting a caller-supplied proposal", (t) => {
  const f = fixture(t);
  const run = f.run([
    "rebind-scope",
    "--session",
    f.sessionPath,
    "--expected-session-sha256",
    digest(f.before),
    "--expected-sidecar-sha256",
    digest("unapproved"),
    "--proposal",
    "/does-not-exist",
    "--commit",
    f.head,
  ]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /active unpublished full-review/);
  assert.deepEqual(fs.readFileSync(f.sessionPath), f.before);
});

test("CLI binds a reviewed and approved successor package and rejects a changed audit or a replay", (t) => {
  const { scopeFixture, hash } = require("./helpers/approved-scope-fixture");
  const { spawnSync } = require("node:child_process");
  const f = scopeFixture(t);
  const cli = path.join(__dirname, "../scripts/dev-session.js");
  const before = fs.readFileSync(f.sessionPath);
  const args = [
    "rebind-scope",
    "--session",
    f.sessionPath,
    "--expected-session-sha256",
    hash(before),
    "--expected-sidecar-sha256",
    f.revised.identity.sha256,
    "--proposal",
    f.revised.proposalPath,
    "--commit",
    f.head,
    "--json",
  ];
  const run = () => spawnSync(process.execPath, [cli, ...args], { cwd: f.wt, encoding: "utf8" });
  const sidecar = fs.readFileSync(f.revised.sidecarPath);
  fs.appendFileSync(f.revised.sidecarPath, "\n");
  const tampered = run();
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /RFC approval audit/);
  assert.deepEqual(fs.readFileSync(f.sessionPath), before);
  fs.writeFileSync(f.revised.sidecarPath, sidecar);
  const prior = fs.readFileSync(f.revised.groomArchive);
  const altered = JSON.parse(prior);
  altered.approval.decision_sha256 = hash("different decision");
  fs.writeFileSync(f.revised.groomArchive, JSON.stringify(altered));
  const rejected = run();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Groom|approval|decision/);
  assert.deepEqual(fs.readFileSync(f.sessionPath), before);
  fs.writeFileSync(f.revised.groomArchive, prior);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  const current = JSON.parse(fs.readFileSync(f.sessionPath));
  assert.equal(current.phase, "readiness");
  assert.equal(current.task.proposal.content_sha256, f.revised.checked.contract.content_sha256);
  assert.equal(current.task.rfc_sidecar.sha256, f.revised.identity.sha256);
  assert.ok(current.task.acceptance_criteria.some((c) => c.includes("Product revision 2.")));
  const output = JSON.parse(ok.stdout);
  assert.deepEqual(fs.readFileSync(path.join(current.source.repo_root, output.snapshot)), before);
  assert.notEqual(run().status, 0);
});

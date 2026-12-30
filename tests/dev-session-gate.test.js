"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const CLI = path.resolve(__dirname, "..", "scripts", "dev-session.js");
const CHECK = path.resolve(__dirname, "..", "scripts", "dev-gate-check.js");
const { planGateWrite } = require("../scripts/lib/dev-gate-writer");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// A feature branch with an authoritative origin, so the writer resolves the
// same trusted base the delivery checker does.
function makeRepo(slug = "gate-cli") {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-dev-gate-")));
  const remote = path.join(scratch, "origin.git");
  const root = path.join(scratch, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  fs.mkdirSync(root);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  fs.writeFileSync(path.join(root, ".gitignore"), ".pm/\n.test-config/\n");
  git(root, ["add", "README.md", ".gitignore"]);
  git(root, ["commit", "-q", "-m", "fixture"]);
  git(root, ["remote", "add", "origin", remote]);
  git(root, ["push", "-q", "origin", "main"]);
  git(root, ["checkout", "-q", "-b", `feat/${slug}`]);
  fs.mkdirSync(path.join(root, "scripts"));
  fs.writeFileSync(path.join(root, "scripts", "feature.js"), "module.exports = 1;\n");
  git(root, ["add", "scripts/feature.js"]);
  git(root, ["commit", "-q", "-m", "feature"]);
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(root, ".test-config"),
    PM_EXECUTION_POLICY_FILE: "",
  };
  const run = (script, args, cwd = root) =>
    spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", env });
  const init = run(CLI, ["init", "--slug", slug, "--source-dir", root, "--json"]);
  assert.equal(init.status, 0, init.stderr);
  const sessionPath = JSON.parse(init.stdout).session_path;
  const repo = {
    root,
    env,
    sessionPath,
    gatesPath: path.join(path.dirname(sessionPath), "gates.json"),
    head: () => git(root, ["rev-parse", "HEAD"]),
    run: (args) => run(CLI, args),
    check: (args, cwd) => run(CHECK, args, cwd),
    session: () => JSON.parse(fs.readFileSync(sessionPath, "utf8")),
    saveSession(value) {
      fs.writeFileSync(sessionPath, JSON.stringify(value, null, 2));
    },
    recordEvidence(phase, records, commit = repo.head()) {
      const session = repo.session();
      session.evidence[phase] = { commit, records, recorded_at: new Date().toISOString() };
      repo.saveSession(session);
    },
    gate(args) {
      return run(CLI, ["gate", "--session", sessionPath, ...args, "--json"]);
    },
    gates: () => JSON.parse(fs.readFileSync(repo.gatesPath, "utf8")),
    cleanup: () => fs.rmSync(scratch, { recursive: true, force: true }),
  };
  const session = repo.session();
  session.task.kind = "bug";
  session.task.size = "S";
  repo.saveSession(session);
  return repo;
}

const passingTest = [{ kind: "test", command: "node --test", exit_code: 0, artifact: null }];

test("gate creates the canonical manifest from current session evidence", () => {
  const repo = makeRepo();
  try {
    repo.recordEvidence("implementation", passingTest);
    const result = repo.gate(["--name", "tdd"]);
    assert.equal(result.status, 0, result.stderr);
    const manifest = repo.gates();
    const session = repo.session();
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.run_id, session.run_id);
    assert.equal(manifest.size, "S");
    assert.equal(manifest.kind, "bug");
    assert.equal(manifest.gates.length, 1);
    const [row] = manifest.gates;
    assert.equal(row.name, "tdd");
    assert.equal(row.status, "passed");
    assert.equal(row.commit, repo.head());
    assert.equal(row.reason, "");
    assert.equal(row.artifact, ".pm/dev-sessions/gate-cli/session.json#evidence.implementation");
    assert.ok(!Number.isNaN(Date.parse(row.checked_at)));
    assert.equal("verified_commit" in row, false);
    assert.equal(JSON.parse(result.stdout).row.name, "tdd");

    const checked = repo.check(["--manifest", repo.gatesPath, "--require", "tdd", "--json"]);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  } finally {
    repo.cleanup();
  }
});

test("gate refuses missing or stale evidence and writes nothing", () => {
  const repo = makeRepo();
  try {
    const missing = repo.gate(["--name", "tdd"]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /no passing test evidence for implementation/);
    assert.equal(fs.existsSync(repo.gatesPath), false);

    repo.recordEvidence("implementation", [
      { kind: "test", command: "node --test", exit_code: 1, artifact: null },
    ]);
    assert.notEqual(repo.gate(["--name", "tdd"]).status, 0);
    assert.equal(fs.existsSync(repo.gatesPath), false);

    repo.recordEvidence("implementation", passingTest);
    fs.writeFileSync(path.join(repo.root, "scripts", "feature.js"), "module.exports = 2;\n");
    git(repo.root, ["commit", "-qam", "move head"]);
    const stale = repo.gate(["--name", "tdd"]);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /record or recertify/);
    assert.equal(fs.existsSync(repo.gatesPath), false);
  } finally {
    repo.cleanup();
  }
});

test("gate binds recertified evidence with verified_commit and verified_at together", () => {
  const repo = makeRepo();
  try {
    const original = repo.head();
    repo.recordEvidence("implementation", passingTest);
    fs.writeFileSync(path.join(repo.root, "scripts", "feature.js"), "module.exports = 2;\n");
    git(repo.root, ["commit", "-qam", "move head"]);
    const session = repo.session();
    session.evidence.implementation.verified_commit = repo.head();
    session.evidence.implementation.verified_at = new Date().toISOString();
    session.evidence.implementation.verification_records = passingTest;
    repo.saveSession(session);

    const result = repo.gate(["--name", "tdd"]);
    assert.equal(result.status, 0, result.stderr);
    const [row] = repo.gates().gates;
    assert.equal(row.commit, original);
    assert.equal(row.verified_commit, repo.head());
    assert.ok(!Number.isNaN(Date.parse(row.verified_at)));
  } finally {
    repo.cleanup();
  }
});

test("same-commit CLI recertification selects the refreshed gate artifact", () => {
  const repo = makeRepo();
  try {
    repo.recordEvidence("implementation", passingTest);
    const artifact = path.join(path.dirname(repo.sessionPath), "fresh-test.txt");
    fs.writeFileSync(artifact, "fresh passing test evidence\n");
    const evidence = path.join(path.dirname(repo.sessionPath), "recertify.json");
    fs.writeFileSync(
      evidence,
      JSON.stringify({
        implementation: [{ kind: "test", command: "node --test", exit_code: 0, artifact }],
      })
    );
    const recertified = repo.run([
      "recertify",
      "--session",
      repo.sessionPath,
      "--phases",
      "implementation",
      "--commit",
      repo.head(),
      "--evidence",
      evidence,
    ]);
    assert.equal(recertified.status, 0, recertified.stderr);
    assert.deepEqual(repo.session().evidence.implementation.records, passingTest);
    const result = repo.gate(["--name", "tdd"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.gates().gates[0].artifact, ".pm/dev-sessions/gate-cli/fresh-test.txt");
    assert.equal("verified_commit" in repo.gates().gates[0], false);
  } finally {
    repo.cleanup();
  }
});

test("gate upserts only the named row and preserves the others", () => {
  const repo = makeRepo();
  try {
    repo.recordEvidence("implementation", passingTest);
    const blocked = repo.gate([
      "--name",
      "verification",
      "--status",
      "blocked",
      "--reason",
      "suite needs a database",
    ]);
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.equal(repo.gate(["--name", "tdd"]).status, 0);
    const failed = repo.gate([
      "--name",
      "verification",
      "--status",
      "failed",
      "--reason",
      "two tests fail",
    ]);
    assert.equal(failed.status, 0, failed.stderr);
    const rows = repo.gates().gates;
    assert.deepEqual(
      rows.map((row) => [row.name, row.status]),
      [
        ["verification", "failed"],
        ["tdd", "passed"],
      ]
    );
    assert.equal(rows[0].reason, "two tests fail");
  } finally {
    repo.cleanup();
  }
});

test("gate enforces reasons and the checker's skip policy", () => {
  const repo = makeRepo();
  try {
    for (const status of ["failed", "blocked", "skipped"]) {
      const result = repo.gate(["--name", "tdd", "--status", status]);
      assert.equal(result.status, 2, `${status}: ${result.stderr}`);
      assert.match(result.stderr, /--reason/);
    }
    for (const name of ["review", "verification"]) {
      const result = repo.gate(["--name", name, "--status", "skipped", "--reason", "docs only"]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /cannot be skipped/);
    }
    const behavior = repo.gate([
      "--name",
      "tdd",
      "--status",
      "skipped",
      "--reason",
      "documentation-only change",
    ]);
    assert.notEqual(behavior.status, 0);
    assert.match(behavior.stderr, /behavior files changed/);
    assert.equal(fs.existsSync(repo.gatesPath), false);

    const reasonOnPass = repo.gate(["--name", "tdd", "--reason", "looks fine"]);
    assert.equal(reasonOnPass.status, 2);
    const unknown = repo.gate(["--name", "simplify"]);
    assert.equal(unknown.status, 2);
    assert.equal(fs.existsSync(repo.gatesPath), false);
  } finally {
    repo.cleanup();
  }
});

test("gate refuses a manifest that belongs to another run", () => {
  const repo = makeRepo();
  try {
    repo.recordEvidence("implementation", passingTest);
    const foreign = { schema_version: 1, run_id: "dev_other", gates: [] };
    fs.writeFileSync(repo.gatesPath, JSON.stringify(foreign));
    const result = repo.gate(["--name", "tdd"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /run_id/);
    assert.deepEqual(repo.gates(), foreign);
  } finally {
    repo.cleanup();
  }
});

function writerFixture(gateName, phase, records) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-gate-writer-")));
  const dir = path.join(root, ".pm", "dev-sessions", "unit");
  fs.mkdirSync(dir, { recursive: true });
  const sessionPath = path.join(dir, "session.json");
  const session = {
    run_id: "dev_unit",
    slug: "unit",
    source: { worktree: root, branch: "feat/unit", delivery_remote: "origin" },
    task: { kind: "bug", size: "M" },
    routing: { review_mode: "full", required_gates: [gateName] },
    evidence: { [phase]: { commit: "c".repeat(40), records } },
  };
  fs.writeFileSync(sessionPath, JSON.stringify(session));
  const calls = {};
  const deps = {
    head: () => "c".repeat(40),
    resolveContext: () => ({
      currentBranch: "feat/unit",
      changedFiles: ["scripts/feature.js"],
      authoritativeBaseRef: "origin/main",
      authoritativeBaseCommit: "b".repeat(40),
      authoritativePushUrlSha256: "d".repeat(64),
    }),
    checkManifest(manifest, opts) {
      calls.manifest = { manifest, opts };
      return { ok: true, issues: [] };
    },
    checkDesignCritique(options) {
      calls.designCritique = options;
      return { ok: true, issues: [] };
    },
    validateQa(_session, currentRecords, commit) {
      calls.qa = { currentRecords, commit };
    },
    isAncestor(_root, ancestor, descendant) {
      (calls.ancestry ||= []).push([ancestor, descendant]);
      return true;
    },
  };
  return {
    root,
    dir,
    sessionPath,
    session,
    deps,
    calls,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function writeReviewReport(fx) {
  const reviewDir = path.join(fx.dir, "review");
  fs.mkdirSync(path.join(reviewDir, "renders"), { recursive: true });
  fs.writeFileSync(
    path.join(reviewDir, "report.json"),
    JSON.stringify({
      human_report: { path: ".pm/dev-sessions/unit/review/report.html" },
      coverage: { completed: ["bug", "edge", "reuse", "quality", "efficiency", "product"] },
    })
  );
  fs.writeFileSync(path.join(reviewDir, "report.html"), "<html></html>");
  const renderBytes = Buffer.from('{"renders":[]}');
  fs.writeFileSync(path.join(reviewDir, "renders", "manifest.json"), renderBytes);
  return renderBytes;
}

function writeLegacySimplify(fx, status) {
  fs.writeFileSync(
    path.join(fx.dir, "gates.json"),
    JSON.stringify({
      schema_version: 1,
      run_id: "dev_unit",
      gates: [
        {
          name: "simplify",
          status,
          commit: "a".repeat(40),
          artifact: "",
          reason: "old",
          checked_at: "2026-01-01T00:00:00Z",
        },
      ],
    })
  );
}

test("review rows are derived from the canonical review report", () => {
  const fx = writerFixture("review", "review", [
    { kind: "review", command: "review-check.js", exit_code: 0, artifact: null },
  ]);
  try {
    const renderBytes = writeReviewReport(fx);

    const plan = planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "review" },
      fx.deps
    );
    assert.deepEqual(
      {
        artifact: plan.row.artifact,
        evidence_kind: plan.row.evidence_kind,
        render_manifest: plan.row.render_manifest,
        render_manifest_sha256: plan.row.render_manifest_sha256,
        lenses: plan.row.lenses,
      },
      {
        artifact: ".pm/dev-sessions/unit/review/report.html",
        evidence_kind: "review-report-v1",
        render_manifest: ".pm/dev-sessions/unit/review/renders/manifest.json",
        render_manifest_sha256: crypto.createHash("sha256").update(renderBytes).digest("hex"),
        lenses: ["bug", "edge", "reuse", "quality", "efficiency", "product"],
      }
    );
    assert.deepEqual(fx.calls.manifest.opts.requiredGates, ["review"]);
    assert.equal(fx.calls.manifest.opts.reviewEvidenceMode, "enforce");
    assert.equal(fx.calls.manifest.opts.authoritativeBaseCommit, "b".repeat(40));
    assert.equal(fx.calls.manifest.opts.artifactRoot, fx.root);

    const structuredBytes = Buffer.from(
      JSON.stringify({ human_report: null, coverage: { completed: ["bug"] } })
    );
    fs.writeFileSync(path.join(fx.dir, "review", "report.json"), structuredBytes);
    const structured = planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "review" },
      fx.deps
    );
    assert.equal(structured.row.artifact, ".pm/dev-sessions/unit/review/report.json");
    assert.equal(
      structured.row.report_sha256,
      crypto.createHash("sha256").update(structuredBytes).digest("hex")
    );
    assert.equal("render_manifest" in structured.row, false);

    fx.deps.checkManifest = () => ({
      ok: false,
      issues: [{ path: "gates.json", message: "review-report-v1 outcome must be passed" }],
    });
    assert.throws(
      () =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "review" },
          fx.deps
        ),
      /outcome must be passed/
    );
  } finally {
    fx.cleanup();
  }
});

test("design-critique rows rerun the full critique chain before writing", () => {
  const fx = writerFixture("design-critique", "design-critique", [
    { kind: "review", command: "design-critique-check.js", exit_code: 0, artifact: null },
  ]);
  try {
    const dc = path.join(fx.dir, "design-critique");
    fs.mkdirSync(dc);
    fs.writeFileSync(
      path.join(dc, "route.json"),
      JSON.stringify({ source: { base_commit: "a".repeat(40) } })
    );
    fs.writeFileSync(path.join(dc, "report.html"), "<html></html>");
    fs.writeFileSync(
      path.join(dc, "report.json"),
      JSON.stringify({
        outcome: "passed",
        rounds: 1,
        route: { path: ".pm/dev-sessions/unit/design-critique/route.json" },
        captures: { path: ".pm/dev-sessions/unit/design-critique/captures.json" },
      })
    );
    const plan = planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
      fx.deps
    );
    assert.equal(plan.row.artifact, ".pm/dev-sessions/unit/design-critique/report.html");
    assert.deepEqual(fx.calls.designCritique, {
      root: fx.root,
      routePath: ".pm/dev-sessions/unit/design-critique/route.json",
      capturesPath: ".pm/dev-sessions/unit/design-critique/captures.json",
      reportPath: ".pm/dev-sessions/unit/design-critique/report.json",
      commit: "c".repeat(40),
      baseRef: "origin/main",
      baseCommit: "b".repeat(40),
      verifyRemote: false,
    });
    fx.deps.checkDesignCritique = () => ({
      ok: false,
      issues: [{ path: "report.outcome", message: "must be passed" }],
    });
    assert.throws(
      () =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
          fx.deps
        ),
      /design-critique check failed.*report\.outcome/
    );
  } finally {
    fx.cleanup();
  }
});

test("qa rows revalidate the recorded QA report and point at it", () => {
  const fx = writerFixture("qa", "qa", []);
  try {
    const reportPath = path.join(fx.dir, "qa", "report.json");
    fs.mkdirSync(path.dirname(reportPath));
    fs.writeFileSync(reportPath, "{}");
    fx.session.evidence.qa.records = [
      {
        kind: "test",
        command: "qa-report-check.js --report x",
        exit_code: 0,
        artifact: reportPath,
      },
    ];
    const plan = planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "qa" },
      fx.deps
    );
    assert.equal(plan.row.artifact, ".pm/dev-sessions/unit/qa/report.json");
    assert.equal(fx.calls.qa.commit, "c".repeat(40));
    fx.deps.validateQa = (s, r, c, m, issues) =>
      issues.push({ path: m, message: "canonical QA report outcome: must be passed" });
    assert.throws(
      () =>
        planGateWrite({ sessionPath: fx.sessionPath, session: fx.session, name: "qa" }, fx.deps),
      /canonical QA report outcome/
    );
  } finally {
    fx.cleanup();
  }
});

test("gate writes the worktree manifest for a session kept in the originating checkout", () => {
  const repo = makeRepo("split");
  try {
    const worktree = path.join(path.dirname(repo.root), "split-worktree");
    git(repo.root, ["worktree", "add", "-q", "-b", "fix/split", worktree]);
    const moved = repo.run(["workspace", "--session", repo.sessionPath, "--worktree", worktree]);
    assert.equal(moved.status, 0, moved.stderr);
    repo.recordEvidence("implementation", passingTest, git(worktree, ["rev-parse", "HEAD"]));
    const result = repo.gate(["--name", "tdd"]);
    assert.equal(result.status, 0, result.stderr);
    const gatesPath = path.join(worktree, ".pm", "dev-sessions", "split", "gates.json");
    assert.equal(JSON.parse(result.stdout).manifest_path, gatesPath);
    assert.equal(fs.existsSync(repo.gatesPath), false);
    const [row] = JSON.parse(fs.readFileSync(gatesPath, "utf8")).gates;
    assert.equal(row.artifact, `${repo.sessionPath}#evidence.implementation`);
    const checked = repo.check(["--manifest", gatesPath, "--require", "tdd", "--json"], worktree);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  } finally {
    repo.cleanup();
  }
});

test("failed rows still write in the split layout on a detached worktree", () => {
  const repo = makeRepo("detached");
  try {
    const worktree = path.join(path.dirname(repo.root), "detached-worktree");
    git(repo.root, ["worktree", "add", "-q", "-b", "fix/detached", worktree]);
    const moved = repo.run(["workspace", "--session", repo.sessionPath, "--worktree", worktree]);
    assert.equal(moved.status, 0, moved.stderr);
    repo.recordEvidence("implementation", passingTest, git(worktree, ["rev-parse", "HEAD"]));
    git(worktree, ["checkout", "-q", "--detach"]);
    const failed = repo.gate([
      "--name",
      "review",
      "--status",
      "failed",
      "--reason",
      "rebase stopped on a conflict",
    ]);
    assert.equal(failed.status, 0, failed.stderr);
    const gatesPath = path.join(worktree, ".pm", "dev-sessions", "detached", "gates.json");
    const rows = JSON.parse(fs.readFileSync(gatesPath, "utf8")).gates;
    assert.deepEqual(
      rows.map((row) => [row.name, row.status]),
      [["review", "failed"]]
    );
    const passed = repo.gate(["--name", "tdd"]);
    assert.notEqual(passed.status, 0);
    assert.match(passed.stderr, /canonical session/);
  } finally {
    repo.cleanup();
  }
});

test("qa rows in the split layout keep the originating report path absolute", () => {
  const repo = makeRepo("split-qa");
  try {
    const worktree = path.join(path.dirname(repo.root), "split-qa-worktree");
    git(repo.root, ["worktree", "add", "-q", "-b", "fix/split-qa", worktree]);
    const moved = repo.run(["workspace", "--session", repo.sessionPath, "--worktree", worktree]);
    assert.equal(moved.status, 0, moved.stderr);
    const head = git(worktree, ["rev-parse", "HEAD"]);
    const reportPath = path.join(path.dirname(repo.sessionPath), "qa", "report.json");
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, "{}");
    repo.recordEvidence(
      "qa",
      [{ kind: "test", command: "qa-report-check.js", exit_code: 0, artifact: reportPath }],
      head
    );
    const session = repo.session();
    const plan = planGateWrite(
      { sessionPath: repo.sessionPath, session, name: "qa" },
      {
        head: () => head,
        resolveContext: () => ({
          currentBranch: "fix/split-qa",
          changedFiles: ["scripts/feature.js"],
          authoritativeBaseRef: "origin/main",
          authoritativeBaseCommit: "b".repeat(40),
          authoritativePushUrlSha256: "d".repeat(64),
        }),
        checkManifest: () => ({ ok: true, issues: [] }),
        validateQa: () => {},
      }
    );
    assert.equal(plan.row.artifact, reportPath);
  } finally {
    repo.cleanup();
  }
});

test("evidence artifacts follow the checker's path rules", () => {
  const repo = makeRepo();
  try {
    const log = path.join(path.dirname(repo.sessionPath), "tdd.log");
    fs.writeFileSync(log, "ok\n");
    repo.recordEvidence("implementation", [
      {
        kind: "test",
        command: "node --test",
        exit_code: 0,
        artifact: " .pm/dev-sessions/gate-cli/tdd.log ",
      },
    ]);
    const result = repo.gate(["--name", "tdd"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.gates().gates[0].artifact, ".pm/dev-sessions/gate-cli/tdd.log");
  } finally {
    repo.cleanup();
  }
});

test("gate refuses a session copy the checker would not resolve", () => {
  const repo = makeRepo("stale");
  try {
    repo.recordEvidence("implementation", passingTest);
    const copy = path.join(path.dirname(repo.root), "copy", ".pm", "dev-sessions", "stale");
    fs.mkdirSync(copy, { recursive: true });
    fs.copyFileSync(repo.sessionPath, path.join(copy, "session.json"));
    const result = repo.run([
      "gate",
      "--session",
      path.join(copy, "session.json"),
      "--name",
      "tdd",
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /canonical session/);
    assert.equal(fs.existsSync(repo.gatesPath), false);
  } finally {
    repo.cleanup();
  }
});

test("the writer and the delivery check share one current-evidence rule", () => {
  const { currentPassingRecords } = require("../scripts/dev-gate-check");
  const fx = writerFixture("tdd", "implementation", [
    ...passingTest,
    { kind: "lint", command: "eslint", exit_code: 0, artifact: null },
    { kind: "test", command: "node --test red", exit_code: 1, artifact: null },
  ]);
  try {
    const shared = currentPassingRecords(fx.session, "tdd", "c".repeat(40));
    assert.deepEqual(shared.contract, { phase: "implementation", kind: "test" });
    assert.equal(shared.records.length, 3);
    assert.deepEqual(shared.passing, passingTest);
    assert.deepEqual(currentPassingRecords(fx.session, "tdd", "e".repeat(40)).passing, []);
    const plan = planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "tdd" },
      fx.deps
    );
    assert.equal(plan.row.status, "passed");
  } finally {
    fx.cleanup();
  }
});

test("a passed review retires a failed legacy simplify row", () => {
  const fx = writerFixture("review", "review", [
    { kind: "review", command: "review-check.js", exit_code: 0, artifact: null },
  ]);
  try {
    writeReviewReport(fx);
    writeLegacySimplify(fx, "failed");
    const plan = planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "review" },
      fx.deps
    );
    assert.deepEqual(plan.retired, ["simplify"]);
    assert.deepEqual(
      plan.manifest.gates.map((gate) => gate.name),
      ["review"]
    );
  } finally {
    fx.cleanup();
  }
});

test("other gates keep a blocked legacy simplify row and say how to clear it", () => {
  const fx = writerFixture("tdd", "implementation", passingTest);
  try {
    writeLegacySimplify(fx, "blocked");
    fx.deps.checkManifest = () => ({
      ok: false,
      issues: [{ file: "gates.json#gates[0]", message: "legacy gate simplify is blocked" }],
    });
    assert.throws(
      () =>
        planGateWrite({ sessionPath: fx.sessionPath, session: fx.session, name: "tdd" }, fx.deps),
      /gates\.json#gates\[0\]: legacy gate simplify is blocked; a passed review gate retires/
    );
  } finally {
    fx.cleanup();
  }
});

test("a failed legacy simplify row does not block recording another failure", () => {
  const fx = writerFixture("tdd", "implementation", passingTest);
  try {
    writeLegacySimplify(fx, "failed");
    fx.deps.checkManifest = require("../scripts/dev-gate-check").checkGateManifest;
    const plan = planGateWrite(
      {
        sessionPath: fx.sessionPath,
        session: fx.session,
        name: "tdd",
        status: "failed",
        reason: "suite red",
      },
      fx.deps
    );
    assert.equal(plan.row.status, "failed");
    assert.deepEqual(plan.retired, []);
  } finally {
    fx.cleanup();
  }
});

test("gate refuses a session outside its own worktree", () => {
  const fx = writerFixture("tdd", "implementation", passingTest);
  try {
    fx.session.source.worktree = path.join(fx.root, "elsewhere");
    assert.throws(
      () =>
        planGateWrite({ sessionPath: fx.sessionPath, session: fx.session, name: "tdd" }, fx.deps),
      /canonical session/
    );
  } finally {
    fx.cleanup();
  }
});

test("gate resolves the base through the session's delivery remote", () => {
  const repo = makeRepo();
  try {
    git(repo.root, ["remote", "rename", "origin", "upstream"]);
    const session = repo.session();
    session.source.delivery_remote = "upstream";
    repo.saveSession(session);
    repo.recordEvidence("implementation", passingTest);
    const result = repo.gate(["--name", "tdd"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(repo.gates().gates[0].status, "passed");
  } finally {
    repo.cleanup();
  }
});

test("failed and blocked rows need neither a reachable remote nor a branch", () => {
  const repo = makeRepo();
  try {
    git(repo.root, ["remote", "set-url", "origin", path.join(repo.root, "missing.git")]);
    git(repo.root, ["checkout", "-q", "--detach"]);
    const failed = repo.gate([
      "--name",
      "review",
      "--status",
      "failed",
      "--reason",
      "blocked on P1",
    ]);
    assert.equal(failed.status, 0, failed.stderr);
    const blocked = repo.gate(["--name", "qa", "--status", "blocked", "--reason", "no device"]);
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.deepEqual(
      repo.gates().gates.map((row) => [row.name, row.status]),
      [
        ["review", "failed"],
        ["qa", "blocked"],
      ]
    );
    const passed = repo.gate(["--name", "tdd"]);
    assert.notEqual(passed.status, 0);
  } finally {
    repo.cleanup();
  }
});

test("recertified design-critique rows rerun the critique at the critiqued commit", () => {
  const fx = writerFixture("design-critique", "design-critique", [
    { kind: "review", command: "design-critique-check.js", exit_code: 0, artifact: null },
  ]);
  try {
    const records = fx.session.evidence["design-critique"].records;
    fx.session.evidence["design-critique"] = {
      commit: "e".repeat(40),
      records,
      verified_commit: "c".repeat(40),
      verified_at: "2026-09-26T00:00:00.000Z",
      verification_records: records,
    };
    const dc = path.join(fx.dir, "design-critique");
    fs.mkdirSync(dc);
    fs.writeFileSync(
      path.join(dc, "route.json"),
      JSON.stringify({ source: { commit: "e".repeat(40), base_commit: "a".repeat(40) } })
    );
    fs.writeFileSync(path.join(dc, "report.html"), "<html></html>");
    fs.writeFileSync(
      path.join(dc, "report.json"),
      JSON.stringify({
        outcome: "passed",
        rounds: 1,
        route: { path: ".pm/dev-sessions/unit/design-critique/route.json" },
        captures: { path: ".pm/dev-sessions/unit/design-critique/captures.json" },
      })
    );
    const request = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
    const plan = planGateWrite(request, fx.deps);
    assert.equal(plan.row.commit, "e".repeat(40));
    assert.equal(plan.row.verified_commit, "c".repeat(40));
    assert.equal(plan.row.artifact, ".pm/dev-sessions/unit/design-critique/report.html");
    assert.deepEqual(fx.calls.designCritique, {
      root: fx.root,
      routePath: ".pm/dev-sessions/unit/design-critique/route.json",
      capturesPath: ".pm/dev-sessions/unit/design-critique/captures.json",
      reportPath: ".pm/dev-sessions/unit/design-critique/report.json",
      commit: "e".repeat(40),
      baseRef: "origin/main",
      verifyGit: false,
    });
    assert.equal(fx.calls.ancestry, undefined);
    fx.deps.checkDesignCritique = () => ({
      ok: false,
      issues: [{ path: "report.outcome", message: "must be passed" }],
    });
    assert.throws(
      () => planGateWrite(request, fx.deps),
      /design-critique check failed.*report\.outcome/
    );
  } finally {
    fx.cleanup();
  }
});

test("recertified design-critique re-captured at HEAD reruns the full HEAD-bound check", () => {
  const fx = writerFixture("design-critique", "design-critique", [
    { kind: "review", command: "design-critique-check.js", exit_code: 0, artifact: null },
  ]);
  try {
    const records = fx.session.evidence["design-critique"].records;
    fx.session.evidence["design-critique"] = {
      commit: "e".repeat(40),
      records,
      verified_commit: "c".repeat(40),
      verified_at: "2026-09-26T00:00:00.000Z",
      verification_records: records,
    };
    const dc = path.join(fx.dir, "design-critique");
    fs.mkdirSync(dc);
    fs.writeFileSync(
      path.join(dc, "route.json"),
      JSON.stringify({ source: { commit: "c".repeat(40), base_commit: "b".repeat(40) } })
    );
    fs.writeFileSync(path.join(dc, "report.html"), "<html></html>");
    fs.writeFileSync(
      path.join(dc, "report.json"),
      JSON.stringify({
        outcome: "passed",
        rounds: 1,
        route: { path: ".pm/dev-sessions/unit/design-critique/route.json" },
        captures: { path: ".pm/dev-sessions/unit/design-critique/captures.json" },
      })
    );
    const request = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
    const plan = planGateWrite(request, fx.deps);
    assert.equal(plan.row.commit, "e".repeat(40));
    assert.equal(plan.row.verified_commit, "c".repeat(40));
    assert.deepEqual(fx.calls.designCritique, {
      root: fx.root,
      routePath: ".pm/dev-sessions/unit/design-critique/route.json",
      capturesPath: ".pm/dev-sessions/unit/design-critique/captures.json",
      reportPath: ".pm/dev-sessions/unit/design-critique/report.json",
      commit: "c".repeat(40),
      baseRef: "origin/main",
      baseCommit: "b".repeat(40),
      verifyRemote: false,
    });
  } finally {
    fx.cleanup();
  }
});

test("recertified design-critique re-captured after the critiqued commit reruns at its route source", () => {
  const fx = writerFixture("design-critique", "design-critique", [
    { kind: "review", command: "design-critique-check.js", exit_code: 0, artifact: null },
  ]);
  try {
    const records = fx.session.evidence["design-critique"].records;
    fx.session.evidence["design-critique"] = {
      commit: "e".repeat(40),
      records,
      verified_commit: "c".repeat(40),
      verified_at: "2026-09-26T00:00:00.000Z",
      verification_records: records,
    };
    const dc = path.join(fx.dir, "design-critique");
    fs.mkdirSync(dc);
    fs.writeFileSync(
      path.join(dc, "route.json"),
      JSON.stringify({ source: { commit: "d".repeat(40), base_commit: "a".repeat(40) } })
    );
    fs.writeFileSync(path.join(dc, "report.html"), "<html></html>");
    fs.writeFileSync(
      path.join(dc, "report.json"),
      JSON.stringify({
        outcome: "passed",
        rounds: 1,
        route: { path: ".pm/dev-sessions/unit/design-critique/route.json" },
        captures: { path: ".pm/dev-sessions/unit/design-critique/captures.json" },
      })
    );
    const request = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
    const plan = planGateWrite(request, fx.deps);
    assert.equal(plan.row.commit, "e".repeat(40));
    assert.equal(plan.row.verified_commit, "c".repeat(40));
    assert.deepEqual(fx.calls.designCritique, {
      root: fx.root,
      routePath: ".pm/dev-sessions/unit/design-critique/route.json",
      capturesPath: ".pm/dev-sessions/unit/design-critique/captures.json",
      reportPath: ".pm/dev-sessions/unit/design-critique/report.json",
      commit: "d".repeat(40),
      baseRef: "origin/main",
      verifyGit: false,
    });
    assert.deepEqual(fx.calls.ancestry, [
      ["e".repeat(40), "d".repeat(40)],
      ["d".repeat(40), "c".repeat(40)],
    ]);
    fx.deps.isAncestor = (_root, ancestor) => ancestor !== "e".repeat(40);
    assert.throws(
      () => planGateWrite(request, fx.deps),
      /could not prove design-critique route source d{40} descends from e{40} and precedes HEAD/
    );
    fx.deps.isAncestor = (_root, ancestor) => ancestor !== "d".repeat(40);
    assert.throws(() => planGateWrite(request, fx.deps), /precedes HEAD/);
  } finally {
    fx.cleanup();
  }
});

test("recertified design-critique without a route source reruns at the critiqued commit", () => {
  const fx = writerFixture("design-critique", "design-critique", [
    { kind: "review", command: "design-critique-check.js", exit_code: 0, artifact: null },
  ]);
  try {
    const records = fx.session.evidence["design-critique"].records;
    fx.session.evidence["design-critique"] = {
      commit: "e".repeat(40),
      records,
      verified_commit: "c".repeat(40),
      verified_at: "2026-09-26T00:00:00.000Z",
      verification_records: records,
    };
    const dc = path.join(fx.dir, "design-critique");
    fs.mkdirSync(dc);
    fs.writeFileSync(path.join(dc, "route.json"), JSON.stringify({ source: {} }));
    fs.writeFileSync(path.join(dc, "report.html"), "<html></html>");
    fs.writeFileSync(
      path.join(dc, "report.json"),
      JSON.stringify({
        outcome: "passed",
        rounds: 1,
        route: { path: ".pm/dev-sessions/unit/design-critique/route.json" },
        captures: { path: ".pm/dev-sessions/unit/design-critique/captures.json" },
      })
    );
    planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
      fx.deps
    );
    assert.equal(fx.calls.designCritique.commit, "e".repeat(40));
    assert.equal(fx.calls.designCritique.verifyGit, false);
    assert.equal(fx.calls.ancestry, undefined);
  } finally {
    fx.cleanup();
  }
});

test("gate writer ancestry proof ignores an inherited Git environment", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pm-gate-ancestry-env-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  const inherited = process.env.GIT_DIR;
  try {
    git("init", "-q");
    const [older, newer] = ["older", "newer"].map((name) => {
      git("commit", "-q", "--allow-empty", "-m", name);
      return git("rev-parse", "HEAD");
    });
    process.env.GIT_DIR = path.join(repo, "not-a-git-dir");
    const { isAncestor } = require("../scripts/lib/dev-gate-writer").defaultDeps();
    assert.equal(isAncestor(repo, older, newer), true);
    assert.equal(isAncestor(repo, newer, older), false);
  } finally {
    if (inherited === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = inherited;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("gate writer proves a re-captured critique's ancestry with real Git in order", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pm-gate-ancestry-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  try {
    git("init", "-q");
    const commits = ["original", "source", "head"].map((name) => {
      git("commit", "-q", "--allow-empty", "-m", name);
      return git("rev-parse", "HEAD");
    });
    const [original, source, head] = commits;
    const fx = writerFixture("design-critique", "design-critique", [
      { kind: "review", command: "design-critique-check.js", exit_code: 0, artifact: null },
    ]);
    try {
      const records = fx.session.evidence["design-critique"].records;
      fx.session.evidence["design-critique"] = {
        commit: original,
        records,
        verified_commit: head,
        verified_at: "2026-09-26T00:00:00.000Z",
        verification_records: records,
      };
      const dc = path.join(fx.dir, "design-critique");
      fs.mkdirSync(dc);
      const route = path.join(dc, "route.json");
      fs.writeFileSync(path.join(dc, "report.html"), "<html></html>");
      fs.writeFileSync(
        path.join(dc, "report.json"),
        JSON.stringify({
          outcome: "passed",
          rounds: 1,
          route: { path: ".pm/dev-sessions/unit/design-critique/route.json" },
          captures: { path: ".pm/dev-sessions/unit/design-critique/captures.json" },
        })
      );
      const { isAncestor } = require("../scripts/lib/dev-gate-writer").defaultDeps();
      fx.deps.head = () => head;
      fx.deps.isAncestor = (_root, ancestor, descendant) => isAncestor(repo, ancestor, descendant);
      const request = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
      fs.writeFileSync(route, JSON.stringify({ source: { commit: source } }));
      planGateWrite(request, fx.deps);
      assert.equal(fx.calls.designCritique.commit, source);
      fx.session.evidence["design-critique"].commit = source;
      fs.writeFileSync(route, JSON.stringify({ source: { commit: original } }));
      assert.throws(() => planGateWrite(request, fx.deps), /could not prove/);
    } finally {
      fx.cleanup();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function selectedReportFixture(round = 3) {
  const fx = writerFixture("design-critique", "design-critique", [
    { kind: "review", command: "design-critique-check.js", exit_code: 0, artifact: null },
  ]);
  const dc = path.join(fx.dir, "design-critique");
  fs.mkdirSync(dc);
  const selected = `.pm/dev-sessions/unit/design-critique/runs/dc_selected/round-${round}`;
  fs.mkdirSync(path.join(fx.root, selected), { recursive: true });
  fs.writeFileSync(
    path.join(fx.root, selected, "route.json"),
    JSON.stringify({ source: { commit: "c".repeat(40) } })
  );
  const report = {
    outcome: "passed",
    run_id: "dc_selected",
    rounds: round,
    route: { path: `${selected}/route.json`, sha256: "d".repeat(64) },
    captures: { path: `${selected}/captures.json`, sha256: "e".repeat(64) },
  };
  fx.report = report;
  fx.reportFile = path.join(dc, "report.json");
  fx.writeReport = () => fs.writeFileSync(fx.reportFile, JSON.stringify(fx.report));
  fx.writeReport();
  return fx;
}
for (const retained of [false, true]) {
  test(`legacy HTML phase evidence selects its checked machine report: ${retained}`, () => {
    const fx = selectedReportFixture();
    try {
      const selected = retained
        ? path.posix.dirname(fx.report.route.path)
        : ".pm/dev-sessions/unit/design-critique";
      const reportPath = `${selected}/report.json`;
      const htmlPath = `${selected}/report.html`;
      if (!retained) {
        fx.report.rounds = 1;
        fx.report.route.path = `${selected}/route.json`;
        fx.report.captures.path = `${selected}/captures.json`;
        fs.writeFileSync(
          path.join(fx.root, selected, "route.json"),
          JSON.stringify({ source: { commit: "c".repeat(40) } })
        );
      }
      fx.report.human_report = { path: htmlPath };
      fs.writeFileSync(path.join(fx.root, reportPath), JSON.stringify(fx.report));
      fs.writeFileSync(path.join(fx.root, htmlPath), "<html></html>");
      fx.session.evidence["design-critique"].records[0].artifact = path.join(fx.root, htmlPath);
      const plan = planGateWrite(
        { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
        fx.deps
      );
      assert.equal(fx.calls.designCritique.reportPath, reportPath);
      assert.equal(fx.calls.designCritique.routePath, fx.report.route.path);
      assert.equal(plan.row.artifact, htmlPath);
    } finally {
      fx.cleanup();
    }
  });
}

for (const variant of ["mismatched-human-report", "malformed-human-report", "symlink-html"]) {
  test(`legacy HTML phase mapping rejects ${variant}`, () => {
    const fx = selectedReportFixture();
    try {
      const selected = path.posix.dirname(fx.report.route.path);
      const htmlPath = `${selected}/report.html`;
      fx.report.human_report =
        variant === "malformed-human-report"
          ? htmlPath
          : { path: variant === "mismatched-human-report" ? `${selected}/other.html` : htmlPath };
      fs.writeFileSync(path.join(fx.root, selected, "report.json"), JSON.stringify(fx.report));
      if (variant === "symlink-html") fs.symlinkSync(fx.reportFile, path.join(fx.root, htmlPath));
      else fs.writeFileSync(path.join(fx.root, htmlPath), "<html></html>");
      fx.session.evidence["design-critique"].records[0].artifact = path.join(fx.root, htmlPath);
      assert.throws(() =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
          fx.deps
        )
      );
      assert.equal(fx.calls.designCritique, undefined);
    } finally {
      fx.cleanup();
    }
  });
}

test("same-commit Design recertification selects its canonical report and still reruns the checker", () => {
  const fx = selectedReportFixture();
  try {
    const selected = path.posix.dirname(fx.report.route.path);
    const reportPath = `${selected}/report.json`;
    fs.writeFileSync(path.join(fx.root, reportPath), JSON.stringify(fx.report));
    const phase = fx.session.evidence["design-critique"];
    phase.records[0].artifact = path.join(fx.root, selected, "report-draft.json");
    phase.verified_commit = phase.commit;
    phase.verified_at = "2026-10-17T00:00:00.000Z";
    phase.verification_records = [
      {
        kind: "review",
        command: "design-critique-check.js",
        exit_code: 0,
        artifact: path.join(fx.root, reportPath),
      },
    ];
    const before = structuredClone(phase);
    const request = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
    const plan = planGateWrite(request, fx.deps);
    assert.equal(fx.calls.designCritique.reportPath, reportPath);
    assert.equal(fx.calls.designCritique.commit, phase.commit);
    assert.equal(fx.calls.designCritique.verifyRemote, false);
    assert.equal(plan.row.artifact, `${selected}/report.html`);
    assert.deepEqual(phase, before);
    fx.deps.checkDesignCritique = () => ({
      ok: false,
      issues: [{ path: "report.captures.sha256", message: "hash mismatch" }],
    });
    assert.throws(() => planGateWrite(request, fx.deps), /hash mismatch/);
  } finally {
    fx.cleanup();
  }
});

test("phase-bound immutable report selects a later round without overwriting the predecessor", () => {
  const fx = selectedReportFixture();
  try {
    const selected = path.posix.dirname(fx.report.route.path);
    const reportPath = `${selected}/report.json`;
    fs.writeFileSync(path.join(fx.root, reportPath), JSON.stringify(fx.report));
    fx.session.evidence["design-critique"].records[0].artifact = path.join(fx.root, reportPath);
    const frozen = {
      run_id: "dc_selected",
      rounds: 1,
      route: { path: ".pm/dev-sessions/unit/design-critique/route.json", sha256: "a".repeat(64) },
      captures: {
        path: ".pm/dev-sessions/unit/design-critique/captures.json",
        sha256: "b".repeat(64),
      },
    };
    fs.writeFileSync(fx.reportFile, JSON.stringify(frozen));
    fs.writeFileSync(
      path.join(fx.dir, "design-critique/route.json"),
      JSON.stringify({ source: { commit: "e".repeat(40) } })
    );
    const before = fs.readFileSync(fx.reportFile);
    const request = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
    const plan = planGateWrite(request, fx.deps);
    assert.equal(fx.calls.designCritique.reportPath, reportPath);
    assert.equal(fx.calls.designCritique.routePath, fx.report.route.path);
    assert.equal(fx.calls.designCritique.capturesPath, fx.report.captures.path);
    assert.equal(fx.calls.designCritique.commit, "c".repeat(40));
    assert.equal(plan.row.artifact, `${selected}/report.html`);
    assert.deepEqual(fs.readFileSync(fx.reportFile), before);
    fx.deps.checkDesignCritique = () => ({
      ok: false,
      issues: [{ path: "report.route.sha256", message: "hash mismatch" }],
    });
    assert.throws(() => planGateWrite(request, fx.deps), /hash mismatch/);
    assert.deepEqual(fs.readFileSync(fx.reportFile), before);
  } finally {
    fx.cleanup();
  }
});

for (const variant of [
  "outside",
  "foreign-session",
  "run-mismatch",
  "round-mismatch",
  "over-budget",
  "filename",
  "input-mismatch",
  "symlink",
]) {
  test(`phase-bound immutable report rejects ${variant}`, () => {
    const fx = selectedReportFixture();
    try {
      const selected = path.posix.dirname(fx.report.route.path);
      let artifact = `${selected}/report.json`;
      if (variant === "outside") artifact = "../outside/report.json";
      if (variant === "foreign-session")
        artifact = artifact.replace("dev-sessions/unit/", "dev-sessions/foreign/");
      if (variant === "over-budget") artifact = artifact.replace("round-3/", "round-51/");
      if (variant === "filename") artifact = artifact.replace("report.json", "other.json");
      const target = path.join(fx.root, artifact);
      if (["run-mismatch", "round-mismatch", "input-mismatch", "symlink"].includes(variant)) {
        if (variant === "run-mismatch") fx.report.run_id = "dc_other";
        if (variant === "round-mismatch") fx.report.rounds = 2;
        if (variant === "input-mismatch") {
          fx.report.route.path = ".pm/dev-sessions/unit/design-critique/route.json";
          fx.report.captures.path = ".pm/dev-sessions/unit/design-critique/captures.json";
        }
        if (variant === "symlink") fs.symlinkSync(fx.reportFile, target);
        else fs.writeFileSync(target, JSON.stringify(fx.report));
      }
      fx.session.evidence["design-critique"].records[0].artifact = target;
      assert.throws(() =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
          fx.deps
        )
      );
      assert.equal(
        fx.calls.designCritique,
        undefined,
        "unsafe selection never reaches the checker"
      );
    } finally {
      fx.cleanup();
    }
  });
}

test("report-selected immutable inputs reach the full gate checker exactly", () => {
  const fx = selectedReportFixture();
  try {
    planGateWrite(
      { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
      fx.deps
    );
    assert.equal(fx.calls.designCritique.routePath, fx.report.route.path);
    assert.equal(fx.calls.designCritique.capturesPath, fx.report.captures.path);
    fx.deps.checkDesignCritique = () => ({
      ok: false,
      issues: [{ path: "report.route.sha256", message: "hash mismatch" }],
    });
    assert.throws(
      () =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
          fx.deps
        ),
      /hash mismatch/
    );
  } finally {
    fx.cleanup();
  }
});
for (const variant of [
  "outside",
  "foreign-session",
  "different-round",
  "different-run",
  "over-budget",
  "missing-binding",
]) {
  test(`report-selected inputs reject ${variant}`, () => {
    const fx = selectedReportFixture();
    try {
      if (variant === "outside") fx.report.route.path = "../outside/route.json";
      if (variant === "foreign-session")
        fx.report.route.path = fx.report.route.path.replace("/unit/", "/other/");
      if (variant === "different-round")
        fx.report.captures.path = fx.report.captures.path.replace("round-3", "round-2");
      if (variant === "different-run") fx.report.run_id = "dc_other";
      if (variant === "over-budget") {
        fx.report.rounds = 51;
        fx.report.route.path = fx.report.route.path.replace("round-3", "round-51");
        fx.report.captures.path = fx.report.captures.path.replace("round-3", "round-51");
      }
      if (variant === "missing-binding") delete fx.report.route.path;
      fx.writeReport();
      assert.throws(() =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
          fx.deps
        )
      );
    } finally {
      fx.cleanup();
    }
  });
}

test("report-selected inputs refuse a symlinked canonical report", () => {
  const fx = selectedReportFixture();
  try {
    const original = path.join(fx.root, "foreign-report.json");
    fs.renameSync(fx.reportFile, original);
    fs.symlinkSync(original, fx.reportFile);
    assert.throws(
      () =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
          fx.deps
        ),
      /symlink/
    );
  } finally {
    fx.cleanup();
  }
});
test("report-selected inputs refuse oversized canonical report bytes", () => {
  const fx = selectedReportFixture();
  try {
    fs.writeFileSync(fx.reportFile, " ".repeat(4 * 1024 * 1024 + 1));
    assert.throws(
      () =>
        planGateWrite(
          { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" },
          fx.deps
        ),
      /budget|maximum|size|large/
    );
  } finally {
    fx.cleanup();
  }
});

test("policy-approved UI skips advance only their active phase without passing evidence", () => {
  const repo = makeRepo();
  try {
    const session = repo.session();
    session.phase = "design-critique";
    session.routing.required_phases = [
      "intake",
      "workspace",
      "implementation",
      "design-critique",
      "qa",
      "review",
      "ship",
      "retro",
    ];
    session.routing.required_gates = ["tdd", "design-critique", "qa", "review", "verification"];
    session.task.risk.ui = 1;
    repo.saveSession(session);
    const args = (name) => [
      "--name",
      name,
      "--status",
      "skipped",
      "--reason",
      "No UI impact: command-only changes.",
    ];
    assert.equal(repo.gate(args("qa")).status, 0);
    assert.equal(repo.session().phase, "design-critique");
    const first = repo.gate(args("design-critique"));
    assert.equal(first.status, 0, first.stderr);
    assert.equal(repo.session().phase, "qa");
    assert.equal(repo.session().evidence["design-critique"], undefined);
    assert.equal(repo.gate(args("qa")).status, 0);
    assert.equal(repo.session().phase, "review");
    assert.equal(repo.session().evidence.qa, undefined);
    assert.equal(repo.session().history.length, 2);
    assert.match(repo.session().history[0].reason, /policy-approved.*skip/);
    assert.equal(repo.gate(args("qa")).status, 0);
    assert.equal(repo.session().history.length, 2);
    const blocked = repo.session();
    blocked.phase = "qa";
    repo.saveSession(blocked);
    const before = fs.readFileSync(repo.sessionPath, "utf8");
    assert.notEqual(
      repo.gate(["--name", "qa", "--status", "skipped", "--reason", "Browser unavailable"]).status,
      0
    );
    assert.equal(fs.readFileSync(repo.sessionPath, "utf8"), before);
    fs.writeFileSync(path.join(repo.root, "view.tsx"), "export const View = () => <div />;\n");
    git(repo.root, ["add", "view.tsx"]);
    git(repo.root, ["commit", "-qm", "add UI"]);
    assert.notEqual(repo.gate(args("qa")).status, 0);
    assert.equal(fs.readFileSync(repo.sessionPath, "utf8"), before);
  } finally {
    repo.cleanup();
  }
});

test("completion rechecks policy skips against current source and commit", () => {
  const repo = makeRepo();
  try {
    for (const name of ["design-critique", "qa"]) {
      const result = repo.gate([
        "--name",
        name,
        "--status",
        "skipped",
        "--reason",
        "No UI impact: CLI only.",
      ]);
      assert.equal(result.status, 0, result.stderr);
    }
    const { recordResult } = require("../scripts/lib/dev-session-schema");
    const session = repo.session();
    session.phase = "retro";
    session.routing.required_phases = ["retro"];
    session.routing.required_gates = ["design-critique", "qa"];
    repo.saveSession(session);
    const result = {
      schema_version: 1,
      run_id: session.run_id,
      phase: "retro",
      attempt: 1,
      status: "passed",
      summary: "Complete non-UI fixture",
      commit: repo.head(),
      files_changed: [],
      evidence: [
        {
          kind: "retro",
          command: "review retained release evidence",
          exit_code: 0,
          artifact: null,
        },
      ],
      blocker: null,
      runtime: { provider: "codex", model: "inherit", reasoning: "inherit", session_id: null },
    };
    assert.equal(recordResult(session, result).status, "complete");
    const retained = repo.gates();
    for (const corrupt of [
      { ...retained, gates: retained.gates.map((row) => ({ ...row, checked_at: "invalid" })) },
      { ...retained, gates: [...retained.gates, { ...retained.gates[0], status: "failed" }] },
    ]) {
      fs.writeFileSync(repo.gatesPath, JSON.stringify(corrupt));
      assert.throws(() => recordResult(session, result), /missing or stale/);
    }
    fs.writeFileSync(repo.gatesPath, JSON.stringify(retained));
    git(repo.root, ["commit", "--allow-empty", "-qm", "advance"]);
    result.commit = repo.head();
    assert.throws(() => recordResult(session, result), /missing or stale/);
  } finally {
    repo.cleanup();
  }
});

test("attempt-path Design gate retains the original report paths and rejects cross-attempt inputs", (t) => {
  const fx = selectedReportFixture(1);
  t.after(() => fx.cleanup());
  fx.session.phase = "design-critique";
  fx.session.phase_attempt = 4;
  const round = path.posix.dirname(fx.report.route.path);
  const selected = `${round}/attempt-4`;
  fs.mkdirSync(path.join(fx.root, selected));
  fx.report.route.path = `${selected}/route.json`;
  fx.report.captures.path = `${selected}/captures.json`;
  fx.report.human_report = { path: `${selected}/report.html` };
  const report = `${selected}/report.json`;
  const reportFile = path.join(fx.root, report);
  const options = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
  const refresh = () => fs.writeFileSync(reportFile, JSON.stringify(fx.report));
  refresh();
  const bytes = fs.readFileSync(reportFile);
  fx.session.evidence["design-critique"].records[0].artifact = reportFile;
  const plan = planGateWrite(options, fx.deps);
  assert.deepEqual(fs.readFileSync(reportFile), bytes);
  assert.equal(plan.row.artifact, `${selected}/report.html`);
  assert.equal(fx.calls.designCritique.reportPath, report);
  assert.equal(fx.calls.designCritique.routePath, fx.report.route.path);
  assert.equal(fx.calls.designCritique.capturesPath, fx.report.captures.path);
  const phase = fx.session.evidence["design-critique"];
  fx.report.commit = phase.commit;
  refresh();
  const anchor = {
    outcome: "passed",
    attempt: 4,
    run_id: fx.report.run_id,
    round: fx.report.rounds,
    commit: fx.report.commit,
    report: {
      path: report,
      sha256: crypto.createHash("sha256").update(fs.readFileSync(reportFile)).digest("hex"),
    },
  };
  phase.recovery_history = [anchor];
  planGateWrite(options, fx.deps);
  assert.deepEqual(fx.calls.designCritique.retainedReviewReport, anchor.report);
  fx.report.next_action = "Changed after the original phase.";
  refresh();
  assert.throws(
    () => planGateWrite(options, fx.deps),
    /retained passing Design Critique report binding changed/
  );
  delete phase.recovery_history;
  fx.report.outcome = "blocked";
  refresh();
  assert.throws(() => planGateWrite(options, fx.deps), /explicitly passed report/);
  fx.report.outcome = "passed";
  fx.report.captures.path = `${round}/attempt-3/captures.json`;
  refresh();
  assert.throws(() => planGateWrite(options, fx.deps), /must select the same run\/round/);
  fx.report.captures.path = `${selected}/captures.json`;
  fx.report.human_report.path = `${round}/attempt-3/report.html`;
  refresh();
  assert.throws(() => planGateWrite(options, fx.deps), /HTML must belong to the selected attempt/);
});

for (const variant of [
  "exact",
  "unanchored",
  "wrong-path",
  "changed-bytes",
  "cross-attempt",
  "wrong-html",
  "other-filename",
  "later-round",
  "foreign-attempt",
]) {
  test(`finalized attempt report remains bound to its original filename: ${variant}`, (t) => {
    const fx = selectedReportFixture(variant === "later-round" ? 3 : 1);
    t.after(() => fx.cleanup());
    fx.session.phase = "design-critique";
    fx.session.phase_attempt = 4;
    const round = path.posix.dirname(fx.report.route.path);
    const dir = `${round}/attempt-${variant === "foreign-attempt" ? 3 : 4}`;
    fs.mkdirSync(path.join(fx.root, dir));
    const report = `${dir}/${variant === "other-filename" ? "some-report" : "report-final"}.json`;
    const html = `${dir}/report-final.html`;
    const phase = fx.session.evidence["design-critique"];
    Object.assign(fx.report, {
      commit: phase.commit,
      route: { path: `${dir}/route.json` },
      captures: {
        path: `${variant === "cross-attempt" ? `${round}/attempt-3` : dir}/captures-final.json`,
      },
      reviews: { path: `${dir}/reviews-final.json` },
      human_report: { path: variant === "wrong-html" ? `${dir}/report.html` : html },
    });
    const file = path.join(fx.root, report);
    const bytes = JSON.stringify(fx.report);
    fs.writeFileSync(file, variant === "changed-bytes" ? bytes + "\n" : bytes);
    phase.records[0].artifact = file;
    if (variant !== "unanchored") {
      phase.recovery_history = [
        {
          outcome: "passed",
          attempt: 4,
          run_id: fx.report.run_id,
          round: fx.report.rounds,
          commit: phase.commit,
          report: {
            path: variant === "wrong-path" ? `${dir}/report.json` : report,
            sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
          },
        },
      ];
    }
    const options = { sessionPath: fx.sessionPath, session: fx.session, name: "design-critique" };
    if (variant !== "exact") {
      assert.throws(() => planGateWrite(options, fx.deps));
      assert.equal(fx.calls.designCritique, undefined);
      return;
    }
    fx.session.phase = "qa";
    fx.session.phase_attempt = 1;
    const plan = planGateWrite(options, fx.deps);
    assert.equal(plan.row.artifact, html);
    assert.equal(fx.calls.designCritique.reportPath, report);
    assert.equal(fx.calls.designCritique.capturesPath, fx.report.captures.path);
    assert.deepEqual(
      fx.calls.designCritique.retainedReviewReport,
      phase.recovery_history[0].report
    );
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
    assert.equal(fs.existsSync(path.join(fx.root, dir, "report.json")), false);
  });
}

test("Design phase recording refuses to advance or publish if the attempt cannot be certified", (t) => {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const session = repo.session();
  session.phase = "design-critique";
  repo.saveSession(session);
  repo.recordEvidence("implementation", passingTest);
  assert.equal(repo.gate(["--name", "tdd"]).status, 0);
  const before = fs.readFileSync(repo.sessionPath);
  const priorGate = fs.readFileSync(repo.gatesPath);
  const resultFile = path.join(path.dirname(repo.sessionPath), "design-attempt-result.json");
  const artifact = path.join(
    path.dirname(repo.sessionPath),
    "design-critique/runs/synthetic/round-1/attempt-4/report.json"
  );
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(
    artifact,
    JSON.stringify({
      schema_version: 2,
      run_id: "synthetic",
      rounds: 1,
      outcome: "passed",
      commit: repo.head(),
      route: { path: path.relative(repo.root, path.join(path.dirname(artifact), "route.json")) },
      captures: {
        path: path.relative(repo.root, path.join(path.dirname(artifact), "captures.json")),
      },
      human_report: {
        path: path.relative(repo.root, path.join(path.dirname(artifact), "report.html")),
      },
    })
  );
  fs.writeFileSync(
    resultFile,
    JSON.stringify({
      schema_version: 1,
      run_id: session.run_id,
      phase: session.phase,
      attempt: session.phase_attempt,
      status: "passed",
      summary: "Claimed passing synthetic design evidence with missing inputs.",
      commit: repo.head(),
      files_changed: [],
      evidence: [
        {
          kind: "review",
          command: "node scripts/design-critique-check.js",
          exit_code: 0,
          artifact,
        },
      ],
      blocker: null,
      runtime: { provider: "inline", model: "inherit", reasoning: "inherit", session_id: null },
    })
  );
  const result = repo.run([
    "record",
    "--session",
    repo.sessionPath,
    "--result",
    resultFile,
    "--json",
  ]);
  assert.notEqual(result.status, 0);
  assert.deepEqual(fs.readFileSync(repo.sessionPath), before);
  assert.deepEqual(fs.readFileSync(repo.gatesPath), priorGate);
});

const directorFixture = require("./helpers/design-director-fixture");

function directorResult(repo, session, status, artifact) {
  return {
    schema_version: 1,
    run_id: session.run_id,
    phase: session.phase,
    attempt: session.phase_attempt,
    status,
    summary: `Design Director ${status}.`,
    commit: repo.head(),
    files_changed: [],
    evidence: [
      { kind: "review", command: "node scripts/design-director-check.js", exit_code: 0, artifact },
    ],
    blocker: null,
    runtime: { provider: "inline", model: "inherit", reasoning: "inherit", session_id: null },
  };
}

function directorRepo() {
  const repo = makeRepo();
  const session = repo.session();
  session.phase = "design-critique";
  repo.saveSession(session);
  repo.recordEvidence("implementation", passingTest);
  assert.equal(repo.gate(["--name", "tdd"]).status, 0);
  repo.record = (result) => {
    const file = path.join(path.dirname(repo.sessionPath), "director-result.json");
    fs.writeFileSync(file, JSON.stringify(result));
    return repo.run(["record", "--session", repo.sessionPath, "--result", file, "--json"]);
  };
  return repo;
}

test("an approved Design Director report at HEAD passes the Design Critique gate", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  const session = repo.session();
  const report = directorFixture.approval({ session_run_id: session.run_id, commit: repo.head() });
  const written = directorFixture.write(repo.root, 1, report, "gate-cli");
  const recorded = repo.record(directorResult(repo, session, "passed", written.absolutePath));
  assert.equal(recorded.status, 0, recorded.stderr + recorded.stdout);
  const row = repo.gates().gates.find((gate) => gate.name === "design-critique");
  assert.equal(row.status, "passed");
  assert.equal(row.commit, repo.head());
  assert.equal(row.artifact, written.reportPath);
  assert.equal(row.evidence_kind, "design-director-report-v1");
  assert.notEqual(repo.session().phase, "design-critique");
  const checked = repo.check([
    "--manifest",
    repo.gatesPath,
    "--require",
    "design-critique",
    "--json",
  ]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});

// A director session whose bound design context declares one surface. The
// proposal identity only satisfies the session schema; the CLI would also
// reverify the proposal file, so these tests record through recordResult.
function surfacedDirectorRepo() {
  const repo = directorRepo();
  const session = repo.session();
  const digest = `sha256:${"b".repeat(64)}`;
  const proposals = path.join(repo.root, "pm", "backlog", "proposals");
  fs.mkdirSync(proposals, { recursive: true });
  session.task.proposal = {
    path: path.join(proposals, "orders.json"),
    kind: "approved-canonical-json",
    trusted_approval: true,
    proposal_id: "orders",
    slug: "orders",
    revision: 1,
    lifecycle: "planned",
    content_sha256: digest,
    approved_proposal_sha256: digest,
    decision_id: null,
    decision_sha256: null,
  };
  session.task.design_context = {
    design_requirements: ["Filter orders by status."],
    ui_impact: true,
    prototype: null,
    critical_states: ["empty"],
    experience_invariants: ["The filter survives a reload."],
    visual_invariants: ["The filter sits above the table."],
    surfaces: [{ name: "Orders list", paths: ["web/orders/**"] }],
  };
  repo.saveSession(session);
  fs.mkdirSync(path.join(repo.root, "web", "orders"), { recursive: true });
  fs.mkdirSync(path.join(repo.root, "web", "settings"), { recursive: true });
  fs.writeFileSync(path.join(repo.root, "web", "orders", "list.tsx"), "export {};\n");
  fs.writeFileSync(path.join(repo.root, "web", "settings", "page.tsx"), "export {};\n");
  git(repo.root, ["add", "web"]);
  git(repo.root, ["commit", "-qm", "orders ui"]);
  return repo;
}

test("a Design Director approval cannot pass while a mechanical check fails", (t) => {
  const { recordResult } = require("../scripts/lib/dev-session-schema");
  const repo = surfacedDirectorRepo();
  t.after(() => repo.cleanup());
  const session = repo.session();
  const report = directorFixture.approval({ session_run_id: session.run_id, commit: repo.head() });
  const written = directorFixture.write(repo.root, 1, report, "gate-cli");
  const result = directorResult(repo, session, "passed", written.absolutePath);
  assert.throws(
    () => recordResult(session, result),
    (error) =>
      /mechanical checks fail: scope: web\/settings\/page\.tsx is outside every declared surface/.test(
        JSON.stringify(error.issues || error.message)
      )
  );

  const checks = path.join(path.dirname(repo.sessionPath), "design-critique", "mechanical");
  fs.mkdirSync(checks, { recursive: true });
  fs.writeFileSync(
    path.join(checks, "checks.json"),
    JSON.stringify({
      schema: "design-director-mechanical",
      schema_version: 1,
      dispositions: [
        {
          check: "scope",
          file: "web/settings/page.tsx",
          kind: "decision",
          ref: "visual_invariants[0] moves the settings link",
        },
      ],
    })
  );
  const next = recordResult(session, result);
  assert.notEqual(next.phase, "design-critique");
  assert.equal(next.evidence["design-critique"].commit, repo.head());
});

test("recording a Design Director approval runs the mechanical checks once", (t) => {
  const { recordResult } = require("../scripts/lib/dev-session-schema");
  const mechanical = require("../scripts/lib/design-director-mechanical");
  const repo = surfacedDirectorRepo();
  t.after(() => repo.cleanup());
  const original = mechanical.runMechanicalChecks;
  let runs = 0;
  mechanical.runMechanicalChecks = (...args) => {
    runs += 1;
    return original(...args);
  };
  t.after(() => {
    mechanical.runMechanicalChecks = original;
  });
  const session = repo.session();
  const report = directorFixture.approval({ session_run_id: session.run_id, commit: repo.head() });
  const written = directorFixture.write(repo.root, 1, report, "gate-cli");
  const result = directorResult(repo, session, "passed", written.absolutePath);
  assert.throws(() => recordResult(session, result), /mechanical checks fail/);
  assert.equal(runs, 1, "a failing record runs the checks once");

  const checks = path.join(path.dirname(repo.sessionPath), "design-critique", "mechanical");
  fs.mkdirSync(checks, { recursive: true });
  fs.writeFileSync(
    path.join(checks, "checks.json"),
    JSON.stringify({
      schema: "design-director-mechanical",
      schema_version: 1,
      dispositions: [
        {
          check: "scope",
          file: "web/settings/page.tsx",
          kind: "decision",
          ref: "visual_invariants[0] moves the settings link",
        },
      ],
    })
  );
  runs = 0;
  recordResult(session, result);
  assert.equal(runs, 1, "a passing record runs the checks once");
});

test("a mechanical failure the builder cannot fix parks the session with its own code", (t) => {
  const { recordResult } = require("../scripts/lib/dev-session-schema");
  const repo = surfacedDirectorRepo();
  t.after(() => repo.cleanup());
  const session = repo.session();
  const result = directorResult(repo, session, "blocked", null);
  result.evidence = [];
  result.blocker = {
    code: "design-director-mechanical",
    reason: "web/settings/page.tsx is outside every declared surface",
    remediation: "The owner widens the surfaces or the change moves out of this session",
  };
  const blocked = recordResult(session, result);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.phase, "design-critique");
  assert.equal(blocked.blockers.at(-1).code, "design-director-mechanical");
});

test("a Design Director report cannot pass the gate when it rejects, is stale or self-approved", (t) => {
  for (const [name, mutate, pattern] of [
    [
      "stale commit",
      (report) => {
        report.commit = "f".repeat(40);
      },
      /the review ran at f{40}/,
    ],
    [
      "builder approved its own work",
      (report) => {
        report.agents.director = report.agents.builder;
      },
      /separate agent from the builder/,
    ],
    [
      "another run",
      (report) => {
        report.session_run_id = "dev_other";
      },
      /must equal the session run/,
    ],
    [
      "score below the floor",
      (report) => {
        report.findings = [directorFixture.finding("f-01", "major", "craft")];
        directorFixture.setScore(report, "craft", 3, {
          finding_ids: ["f-01"],
          to_reach_5: "Align the toolbar",
        });
      },
      /cannot approve/,
    ],
  ]) {
    const repo = directorRepo();
    t.after(() => repo.cleanup());
    const session = repo.session();
    const report = directorFixture.approval({
      session_run_id: session.run_id,
      commit: repo.head(),
    });
    mutate(report);
    const written = directorFixture.write(repo.root, 1, report, "gate-cli");
    const before = fs.readFileSync(repo.sessionPath);
    const recorded = repo.record(directorResult(repo, session, "passed", written.absolutePath));
    assert.notEqual(recorded.status, 0, name);
    assert.match(recorded.stderr + recorded.stdout, pattern, name);
    assert.deepEqual(fs.readFileSync(repo.sessionPath), before, name);
    assert.equal(
      repo.gates().gates.some((gate) => gate.name === "design-critique"),
      false,
      name
    );
  }
});

test("a Design Director rejection is retained and the next review continues its lineage", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  let session = repo.session();
  const rejected = directorFixture.approval({
    session_run_id: session.run_id,
    commit: repo.head(),
    verdict: "reject",
    outcome: "failed",
    first_impression: null,
    first_impression_answers: [],
    findings: [directorFixture.finding("f-01", "major", "hierarchy")],
  });
  directorFixture.setScore(rejected, "hierarchy", 3, {
    finding_ids: ["f-01"],
    to_reach_5: "One primary action",
  });
  const first = directorFixture.write(repo.root, 1, rejected, "gate-cli");
  const failed = repo.record(directorResult(repo, session, "failed", first.absolutePath));
  assert.equal(failed.status, 0, failed.stderr + failed.stdout);
  session = repo.session();
  assert.equal(session.phase, "design-critique");
  assert.equal(session.phase_attempt, 2);
  const [anchor] = session.evidence["design-critique"].recovery_history;
  assert.deepEqual(
    { round: anchor.round, outcome: anchor.outcome, report: anchor.report },
    { round: 1, outcome: "failed", report: { path: first.reportPath, sha256: first.sha256 } }
  );

  fs.writeFileSync(path.join(repo.root, "scripts", "feature.js"), "module.exports = 2;\n");
  git(repo.root, ["commit", "-qam", "fix hierarchy"]);
  const approved = directorFixture.approval({
    session_run_id: session.run_id,
    commit: repo.head(),
    review: 2,
    round: 2,
    prior_report: { path: first.reportPath, sha256: first.sha256 },
    findings: [directorFixture.finding("f-01", "major", "hierarchy", "fixed")],
  });
  const unlinked = { ...approved, prior_report: null };
  const orphan = directorFixture.write(repo.root, 2, unlinked, "gate-cli");
  const refused = repo.record(directorResult(repo, session, "passed", orphan.absolutePath));
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /prior_report/);

  const second = directorFixture.write(repo.root, 2, approved, "gate-cli");
  const passed = repo.record(directorResult(repo, session, "passed", second.absolutePath));
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  const row = repo.gates().gates.find((gate) => gate.name === "design-critique");
  assert.equal(row.artifact, second.reportPath);
  assert.equal(repo.session().evidence["design-critique"].recovery_history.length, 2);
});

test("the Design Director's third round can pass after two retained rejections", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  let prior = null;
  for (const review of [1, 2]) {
    const session = repo.session();
    const rejected = directorFixture.approval({
      session_run_id: session.run_id,
      commit: repo.head(),
      review,
      round: review,
      prior_report: prior,
      verdict: "reject",
      outcome: "failed",
      first_impression: null,
      first_impression_answers: [],
      findings: [directorFixture.finding("f-01", "major", "hierarchy")],
    });
    directorFixture.setScore(rejected, "hierarchy", 3, {
      finding_ids: ["f-01"],
      to_reach_5: "One primary action",
    });
    const written = directorFixture.write(repo.root, review, rejected, "gate-cli");
    const failed = repo.record(directorResult(repo, session, "failed", written.absolutePath));
    assert.equal(failed.status, 0, failed.stderr + failed.stdout);
    prior = { path: written.reportPath, sha256: written.sha256 };
    fs.writeFileSync(
      path.join(repo.root, "scripts", "feature.js"),
      `module.exports = ${review + 10};\n`
    );
    git(repo.root, ["commit", "-qam", `fix round ${review}`]);
  }
  const session = repo.session();
  assert.equal(session.phase_attempt, 3);
  const approved = directorFixture.approval({
    session_run_id: session.run_id,
    commit: repo.head(),
    review: 3,
    round: 3,
    prior_report: prior,
    findings: [
      directorFixture.finding("f-01", "major", "hierarchy", "fixed"),
      directorFixture.finding("f-02", "small", "microcopy", "filed", {
        first_seen_round: 3,
        late: { ui: "changed-by-fix" },
      }),
    ],
  });
  directorFixture.setScore(approved, "microcopy", 4, {
    finding_ids: ["f-02"],
    to_reach_5: "Shorten the empty text",
  });
  const written = directorFixture.write(repo.root, 3, approved, "gate-cli");
  const passed = repo.record(directorResult(repo, session, "passed", written.absolutePath));
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  assert.equal(
    repo.gates().gates.find((gate) => gate.name === "design-critique").artifact,
    written.reportPath
  );
});

test("a commit after a Design Director approval is reviewed as a new run", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  const session = repo.session();
  const first = directorFixture.write(
    repo.root,
    1,
    directorFixture.approval({ session_run_id: session.run_id, commit: repo.head() }),
    "gate-cli"
  );
  assert.equal(repo.record(directorResult(repo, session, "passed", first.absolutePath)).status, 0);

  fs.writeFileSync(path.join(repo.root, "scripts", "feature.js"), "module.exports = 9;\n");
  git(repo.root, ["commit", "-qam", "change the UI after approval"]);
  const stale = repo.gate(["--name", "design-critique"]);
  assert.notEqual(stale.status, 0, "the earlier approval does not cover the new commit");

  const reopened = repo.session();
  reopened.phase = "design-critique";
  reopened.phase_attempt = 2;
  repo.saveSession(reopened);
  const second = directorFixture.write(
    repo.root,
    1,
    directorFixture.approval({
      run_id: "after-approval",
      session_run_id: session.run_id,
      commit: repo.head(),
    }),
    "gate-cli"
  );
  const recorded = repo.record(directorResult(repo, reopened, "passed", second.absolutePath));
  assert.equal(recorded.status, 0, recorded.stderr + recorded.stdout);
  const row = repo.gates().gates.find((gate) => gate.name === "design-critique");
  assert.equal(row.commit, repo.head());
  assert.equal(row.artifact, second.reportPath);
  assert.match(row.artifact, /director\/after-approval\/review-1/);
});

test("a Design Director rejection in round 3 blocks the session as parked", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  let prior = null;
  for (const review of [1, 2, 3]) {
    const session = repo.session();
    const rejected = directorFixture.approval({
      session_run_id: session.run_id,
      commit: repo.head(),
      review,
      round: review,
      prior_report: prior,
      verdict: "reject",
      outcome: "failed",
      first_impression: null,
      first_impression_answers: [],
      findings: [directorFixture.finding("f-01", "major", "hierarchy")],
    });
    directorFixture.setScore(rejected, "hierarchy", 3, {
      finding_ids: ["f-01"],
      to_reach_5: "One primary action",
    });
    const written = directorFixture.write(repo.root, review, rejected, "gate-cli");
    const failed = repo.record(directorResult(repo, session, "failed", written.absolutePath));
    // Recording a parked run succeeds in writing a blocked session, which the
    // CLI reports with its blocked exit status.
    if (review < 3) assert.equal(failed.status, 0, failed.stderr + failed.stdout);
    else assert.match(failed.stdout, /design-director-parked/);
    prior = { path: written.reportPath, sha256: written.sha256 };
    assert.equal(repo.session().status, review < 3 ? "active" : "blocked");
    fs.writeFileSync(
      path.join(repo.root, "scripts", "feature.js"),
      `module.exports = ${review + 20};\n`
    );
    git(repo.root, ["commit", "-qam", `fix round ${review}`]);
  }
  const parked = repo.session();
  assert.equal(parked.phase, "design-critique");
  const blocker = parked.blockers.at(-1);
  assert.equal(blocker.code, "design-director-parked");
  assert.match(blocker.reason, /director\/main\/review-3\/report\.json/);
  assert.equal(parked.evidence["design-critique"].recovery_history.length, 3);
});

test("a gate repair refuses a Design Director report edited after its approval", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  const session = repo.session();
  const report = directorFixture.approval({ session_run_id: session.run_id, commit: repo.head() });
  const written = directorFixture.write(repo.root, 1, report, "gate-cli");
  assert.equal(
    repo.record(directorResult(repo, session, "passed", written.absolutePath)).status,
    0
  );
  assert.equal(repo.gate(["--name", "design-critique"]).status, 0, "unchanged bytes re-certify");

  report.scores[0].anchor = "Edited after the approval was recorded";
  fs.writeFileSync(written.absolutePath, JSON.stringify(report, null, 2));
  const repaired = repo.gate(["--name", "design-critique"]);
  assert.notEqual(repaired.status, 0);
  assert.match(repaired.stderr, /retained passing Design Director report binding changed/);
});

test("the Design Director check runs from a subdirectory with an absolute report path", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  const session = repo.session();
  const written = directorFixture.write(
    repo.root,
    1,
    directorFixture.approval({ session_run_id: session.run_id, commit: repo.head() }),
    "gate-cli"
  );
  const checker = path.resolve(__dirname, "..", "scripts", "design-director-check.js");
  const run = spawnSync(
    process.execPath,
    [checker, "--report", written.absolutePath, "--run-id", session.run_id, "--json"],
    { cwd: path.join(repo.root, "scripts"), encoding: "utf8" }
  );
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(JSON.parse(run.stdout).verdict, "approve");
});

test("reopen-design requires a fresh Director run and keeps the prior approval", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  const initial = repo.session();
  const first = directorFixture.approval({ session_run_id: initial.run_id, commit: repo.head() });
  const original = directorFixture.write(repo.root, 1, first, "gate-cli");
  const record = (artifact) =>
    repo.record(directorResult(repo, repo.session(), "passed", artifact));
  assert.equal(record(original.absolutePath).status, 0);
  const reopen = () =>
    repo.run([
      "reopen-design",
      "--session",
      repo.sessionPath,
      "--commit",
      repo.head(),
      "--reason",
      "The revised list changes the recorded UI",
      "--json",
    ]);
  assert.notEqual(reopen().status, 0);
  fs.writeFileSync(
    path.join(repo.root, "orders.tsx"),
    "export default function Orders() { return null }"
  );
  git(repo.root, ["add", "orders.tsx"]);
  git(repo.root, ["commit", "-qm", "Revise the list"]);
  const evidencePath = path.join(path.dirname(repo.sessionPath), "carry.json");
  fs.writeFileSync(
    evidencePath,
    JSON.stringify({ "design-critique": repo.session().evidence["design-critique"].records })
  );
  const carried = repo.run([
    "recertify",
    "--session",
    repo.sessionPath,
    "--phases",
    "design-critique",
    "--commit",
    repo.head(),
    "--evidence",
    evidencePath,
  ]);
  assert.notEqual(carried.status, 0);
  assert.match(carried.stderr, /reviewed UI changed/);
  const previous = fs.readFileSync(original.absolutePath);
  fs.appendFileSync(original.absolutePath, " ");
  assert.match(reopen().stderr, /prior Design Director approval/);
  fs.writeFileSync(original.absolutePath, previous);
  const reopened = reopen();
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.equal(repo.session().phase, "design-critique");
  assert.equal(repo.session().evidence["design-critique"].commit, null);
  assert.notEqual(reopen().status, 0);
  assert.notEqual(repo.gate(["--name", "design-critique"]).status, 0);
  assert.notEqual(record(original.absolutePath).status, 0);
  const fresh = directorFixture.approval({
    session_run_id: initial.run_id,
    run_id: "revised-list",
    commit: repo.head(),
  });
  const written = directorFixture.write(repo.root, 1, fresh, "gate-cli");
  const approved = record(written.absolutePath);
  assert.equal(approved.status, 0, approved.stderr + approved.stdout);
  const anchors = repo.session().evidence["design-critique"].recovery_history;
  assert.deepEqual(
    anchors.map((a) => a.report.path),
    [original.reportPath, written.reportPath]
  );
  assert.equal(repo.gates().gates.find((g) => g.name === "design-critique").commit, repo.head());
});

test("reopen-design preserves an ordinary plan under exclusive locks and requires fresh gates", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  const first = directorFixture.approval({
    session_run_id: repo.session().run_id,
    commit: repo.head(),
  });
  const original = directorFixture.write(repo.root, 1, first, "gate-cli");
  assert.equal(
    repo.record(directorResult(repo, repo.session(), "passed", original.absolutePath)).status,
    0
  );
  const originalBytes = fs.readFileSync(original.absolutePath);
  repo.recordEvidence("qa", passingTest);
  repo.recordEvidence("review", passingTest);
  fs.writeFileSync(path.join(repo.root, "orders.tsx"), "export default () => null;\n");
  git(repo.root, ["add", "orders.tsx"]);
  git(repo.root, ["commit", "-qm", "Change reviewed UI"]);
  const {
    createReleaseTransaction,
    planEffect,
  } = require("../scripts/lib/release-transaction-schema");
  const { digest } = require("./helpers/qa-recovery-fixture");
  const url = "https://github.com/test/repo.git";
  const session = repo.session();
  const tx = planEffect(
    createReleaseTransaction({
      runId: session.run_id,
      slug: session.slug,
      repository: "test/repo",
      deliveryRemote: "origin",
      pushUrlSha256: digest(url),
      headBranch: session.source.branch,
      baseBranch: "main",
      releaseMode: "delivery-only",
      manifestHashes: [],
      preparedCommit: repo.head(),
    }),
    {
      effect: "push",
      target: {
        remote: "origin",
        repository: "test/repo",
        branch: session.source.branch,
        commit: repo.head(),
      },
    }
  );
  const ship = path.join(path.dirname(repo.sessionPath), "ship");
  fs.mkdirSync(ship, { recursive: true });
  const transactionPath = path.join(ship, "release-transaction.json");
  fs.writeFileSync(transactionPath, JSON.stringify(tx));
  const beforeTransaction = fs.readFileSync(transactionPath);
  const beforeSession = fs.readFileSync(repo.sessionPath);
  const beforeGates = fs.readFileSync(repo.gatesPath);
  const leasePath = path.join(ship, "native-push.owner.lock");
  const bin = path.join(repo.root, ".pm/test-bin");
  fs.mkdirSync(bin);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  // Isolate only remote GitHub transport; all session, report and Git checks are real.
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "remote" && args.includes("--all")) console.log(${JSON.stringify(url)});
else if (args[0] === "ls-remote" && args.includes("--refs")) process.stdout.write(process.env.PM_TEST_REMOTE_TIP || "");
else {
  if (args.includes(${JSON.stringify(url)})) throw new Error("unexpected network read");
  process.stdout.write(execFileSync(${JSON.stringify(realGit)}, args));
}
`,
    { mode: 0o700 }
  );
  fs.writeFileSync(
    path.join(bin, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
for (const file of ${JSON.stringify([repo.sessionPath + ".lock/owner.json", transactionPath + ".lock", leasePath])}) {
  if (!fs.existsSync(file)) throw new Error("recovery lock missing: " + file);
}
console.log("[]");
`,
    { mode: 0o700 }
  );
  const originalPath = repo.env.PATH;
  repo.env.PATH = bin + path.delimiter + originalPath;
  const reopen = () =>
    repo.run([
      "reopen-design",
      "--session",
      repo.sessionPath,
      "--commit",
      repo.head(),
      "--reason",
      "Changed UI requires new review",
      "--json",
    ]);
  const refused = (pattern) => {
    const result = reopen();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    assert.deepEqual(fs.readFileSync(repo.sessionPath), beforeSession);
    assert.deepEqual(fs.readFileSync(transactionPath), beforeTransaction);
    assert.deepEqual(fs.readFileSync(repo.gatesPath), beforeGates);
  };
  for (const content of [
    JSON.stringify({ pid: process.pid, token: "active-owner" }),
    "ambiguous owner",
  ]) {
    fs.writeFileSync(leasePath, content);
    refused(/native push.*owned/i);
    assert.equal(fs.readFileSync(leasePath, "utf8"), content);
    fs.unlinkSync(leasePath);
  }
  fs.symlinkSync(path.join(ship, "missing-owner"), leasePath);
  refused(/native push.*owned/i);
  assert.equal(fs.lstatSync(leasePath).isSymbolicLink(), true);
  fs.unlinkSync(leasePath);
  fs.mkdirSync(repo.sessionPath + ".lock");
  fs.writeFileSync(repo.sessionPath + ".lock/owner.json", JSON.stringify({ pid: process.pid }));
  refused(/session is locked/);
  fs.rmSync(repo.sessionPath + ".lock", { recursive: true });
  const { acquireOwnedLock } = require("../scripts/lib/owned-lock");
  const unlock = acquireOwnedLock(transactionPath + ".lock");
  try {
    refused(/release transaction lock/);
  } finally {
    unlock();
  }
  repo.env.PM_TEST_REMOTE_TIP = repo.head();
  refused(/branch is present/);
  delete repo.env.PM_TEST_REMOTE_TIP;
  for (const change of [
    (s) => (s.candidate.route = "review-candidate"),
    (s) => (s.candidate.external_effect_started_at = new Date().toISOString()),
    (s) => (s.authority.local_writes = false),
  ]) {
    const altered = structuredClone(session);
    change(altered);
    repo.saveSession(altered);
    const bytes = fs.readFileSync(repo.sessionPath);
    assert.notEqual(reopen().status, 0);
    assert.deepEqual(fs.readFileSync(repo.sessionPath), bytes);
    fs.writeFileSync(repo.sessionPath, beforeSession);
  }
  const reopened = reopen();
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.equal(repo.session().phase, "design-critique");
  assert.equal(repo.session().evidence["design-critique"].commit, null);
  assert.equal(repo.session().evidence.qa.commit, null);
  assert.deepEqual(repo.session().evidence.qa.records, []);
  assert.equal(repo.session().evidence.review.commit, null);
  assert.deepEqual(repo.session().evidence.review.records, []);
  assert.deepEqual(repo.session().authority, session.authority);
  assert.deepEqual(fs.readFileSync(transactionPath), beforeTransaction);
  assert.deepEqual(fs.readFileSync(original.absolutePath), originalBytes);
  assert.equal(fs.existsSync(leasePath), false);
  repo.env.PATH = originalPath;
  assert.notEqual(repo.gate(["--name", "design-critique"]).status, 0);
  assert.notEqual(
    repo.record(directorResult(repo, repo.session(), "passed", original.absolutePath)).status,
    0
  );
  const fresh = directorFixture.approval({
    session_run_id: session.run_id,
    run_id: "ordinary-recovery",
    commit: repo.head(),
  });
  const written = directorFixture.write(repo.root, 1, fresh, "gate-cli");
  const recorded = repo.record(
    directorResult(repo, repo.session(), "passed", written.absolutePath)
  );
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(repo.session().phase, "qa");
  assert.deepEqual(
    repo.session().evidence["design-critique"].recovery_history.map((a) => a.report.path),
    [original.reportPath, written.reportPath]
  );
  assert.deepEqual(fs.readFileSync(transactionPath), beforeTransaction);
});

test("an unchanged Director surface carries its existing approval through a backend commit", (t) => {
  const repo = directorRepo();
  t.after(() => repo.cleanup());
  const first = directorFixture.approval({
    session_run_id: repo.session().run_id,
    commit: repo.head(),
  });
  const written = directorFixture.write(repo.root, 1, first, "gate-cli");
  const result = repo.record(directorResult(repo, repo.session(), "passed", written.absolutePath));
  assert.equal(result.status, 0, result.stderr);
  fs.writeFileSync(path.join(repo.root, "scripts", "worker.js"), "module.exports = 2;");
  git(repo.root, ["add", "scripts/worker.js"]);
  git(repo.root, ["commit", "-qm", "Update background worker"]);
  const proof = path.join(path.dirname(repo.sessionPath), "carry.json");
  fs.writeFileSync(
    proof,
    JSON.stringify({ "design-critique": repo.session().evidence["design-critique"].records })
  );
  const carried = repo.run([
    "recertify",
    "--session",
    repo.sessionPath,
    "--phases",
    "design-critique",
    "--commit",
    repo.head(),
    "--evidence",
    proof,
  ]);
  assert.equal(carried.status, 0, carried.stderr);
  const gate = repo.gate(["--name", "design-critique"]);
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(JSON.parse(gate.stdout).row.verified_commit, repo.head());
});

test("reopen-design refuses historical publication even after a release advances", (t) => {
  const { fixture, publishedHistory } = require("./helpers/qa-recovery-fixture");
  const f = fixture(t);
  const published = publishedHistory(f);
  assert.equal(Object.keys(published.effects).length, 0);
  fs.writeFileSync(f.transactionPath, JSON.stringify(published));
  const before = fs.readFileSync(f.sessionPath);
  const child = spawnSync(
    process.execPath,
    [
      CLI,
      "reopen-design",
      "--session",
      f.sessionPath,
      "--commit",
      f.head,
      "--reason",
      "Changed reviewed UI",
    ],
    { cwd: f.root, encoding: "utf8" }
  );
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /no prior delivery effects/);
  assert.deepEqual(fs.readFileSync(f.sessionPath), before);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { execFileSync, spawnSync } = require("node:child_process");

const {
  MAX_QA_SCREENSHOT_DECODED_BYTES_TOTAL,
  MAX_QA_VALIDATION_ISSUES,
  checkQaReport,
  expectedQaReportPath,
  validateQaReport,
} = require("../scripts/lib/qa-report-schema");
const { MAX_SESSION_BYTES } = require("../scripts/qa-report-check");
const { validateCanonicalQaDeliveryEvidence } = require("../scripts/dev-gate-check");
const {
  anchorQaHistory,
  createSession,
  recertifyEvidence,
  recordNonPassingQaCandidate,
  recordResult,
  resumeBlocked,
  validateResult,
  writeSession,
} = require("../scripts/lib/dev-session-schema");

const SHA_A = "a".repeat(40);
const QA_COMMAND = "node --test tests/acceptance.test.js";

test("focused UI QA cannot pass with a generic browser receipt alone", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "focused-ui", sourceDir: repo.root });
  session.task.size = "XS";
  session.task.ui_platform = "web";
  session.task.risk = {
    behavioral: 1,
    security: 0,
    auth: 0,
    data: 0,
    external_contract: 0,
    operational: 0,
    ui: 1,
    reversibility: 0,
    cross_module: 0,
    destructive_data: false,
  };
  session.routing.required_gates = ["tdd", "qa", "review", "verification"];
  const { reportPath } = writePassingReport(session, repo.head(), {
    kind: "browser",
    command: "playwright test contextual link",
  });
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  report.tier = "quick";
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /session-bound rows/);
  report.coverage.critical_states = [
    "Desktop layout",
    "Narrow layout",
    "Keyboard focus and navigation",
  ].map((target, index) => ({ index, target, assertion_ids: [`acceptance-${index + 1}`] }));
  const png = testPng();
  report.screenshots = ["desktop", "narrow"].map((id) => {
    const screenshotPath = path.join(path.dirname(reportPath), "evidence", `${id}.png`);
    fs.writeFileSync(screenshotPath, png);
    return {
      id,
      run: 1,
      commit: repo.head(),
      path: screenshotPath,
      sha256: digest(png),
      bytes: png.length,
      width: 10,
      height: 10,
    };
  });
  report.receipts[0].screenshot_ids = ["desktop", "narrow"];
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const verify = () =>
    checkQaReport({
      session,
      reportPath,
      expectedCommit: repo.head(),
      requirePassing: true,
      qaCandidate: "required",
    });
  assert.equal(verify().ok, false, "two identical tiny captures do not prove responsive QA");
  for (const [index, screenshot] of report.screenshots.entries()) {
    const width = index === 0 ? 1440 : 375;
    const height = index === 0 ? 900 : 812;
    const bytes = testPng(width, height);
    fs.writeFileSync(screenshot.path, bytes);
    Object.assign(screenshot, { width, height, bytes: bytes.length, sha256: digest(bytes) });
    report.coverage.critical_states[index].screenshot_id = screenshot.id;
  }
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.equal(verify().ok, false, "PNG dimensions alone do not attest a CSS viewport");
  const outputBinding = report.receipts[0].output;
  const output = JSON.parse(fs.readFileSync(outputBinding.path, "utf8"));
  const saveOutput = () => {
    const bytes = Buffer.from(JSON.stringify(output));
    fs.writeFileSync(outputBinding.path, bytes);
    outputBinding.bytes = bytes.length;
    outputBinding.sha256 = digest(bytes);
    fs.writeFileSync(reportPath, JSON.stringify(report));
  };
  output.assertions[0].capture = {
    screenshot_id: "desktop",
    css_width: 1440,
    css_height: 900,
    device_pixel_ratio: 1,
    scale: "css",
    full_page: false,
  };
  output.assertions[1].capture = {
    screenshot_id: "narrow",
    css_width: 375,
    css_height: 812,
    device_pixel_ratio: 3,
    scale: "css",
    full_page: false,
  };
  saveOutput();
  assert.equal(verify().ok, true, JSON.stringify(verify().issues));
  report.platform = "mobile";
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.equal(verify().ok, false, "focused web QA must reject contradictory mobile evidence");
  assert.match(JSON.stringify(verify().issues), /platform.*web/);
  report.platform = "web";
  output.assertions[0].capture.css_width = 480;
  output.assertions[0].capture.device_pixel_ratio = 3;
  output.assertions[0].capture.scale = "device";
  saveOutput();
  assert.equal(verify().ok, false, "device pixels cannot impersonate a desktop CSS viewport");
  Object.assign(output.assertions[0].capture, {
    css_width: 1440,
    device_pixel_ratio: 1,
    scale: "css",
    full_page: true,
  });
  saveOutput();
  assert.equal(verify().ok, false, "full-page pixels cannot impersonate viewport evidence");
  output.assertions[0].capture.full_page = false;
  saveOutput();
  report.coverage.critical_states[1].screenshot_id = "desktop";
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.equal(verify().ok, false, "a desktop capture cannot satisfy narrow coverage");
  report.coverage.critical_states[1].screenshot_id = "narrow";
  report.receipts[0].screenshot_ids = ["desktop"];
  report.screenshots.pop();
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.match(JSON.stringify(verify().issues), /current browser screenshot/);
  report.coverage.critical_states[2].assertion_ids = ["acceptance-1"];
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.match(JSON.stringify(verify().issues), /distinct assertions/);
  report.coverage.critical_states[2].assertion_ids = ["absent-assertion"];
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.equal(verify().ok, false);
  report.coverage.critical_states[2].assertion_ids = ["acceptance-3"];
  report.receipts[0].screenshot_ids = [];
  report.screenshots = [];
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.match(JSON.stringify(verify().issues), /current browser screenshot/);
});

function qaOutput(
  commit,
  receiptId = "qa-run-1-tests",
  assertions = 12,
  exitCode = 0,
  options = {}
) {
  const kind = options.kind || "deterministic";
  const command = options.command || QA_COMMAND;
  const idPrefix = options.idPrefix || "acceptance";
  const findingIds = options.findingIds || [];
  return Buffer.from(
    `${JSON.stringify(
      {
        schema_version: 1,
        assurance: "workflow-attested-non-cryptographic",
        receipt_id: receiptId,
        commit,
        kind,
        command,
        exit_code: exitCode,
        assertions: Array.from({ length: assertions }, (_, index) => ({
          id: `${idPrefix}-${index + 1}`,
          status: index < 10 && exitCode !== 0 ? "passed" : exitCode === 0 ? "passed" : "failed",
          probe: `acceptance assertion ${index + 1}`,
          observed: index < 10 || exitCode === 0 ? "expected state observed" : "failure observed",
          expected: "expected state observed",
          finding_ids: findingIds,
        })),
      },
      null,
      2
    )}\n`
  );
}

test("strict QA report accepts a closed, internally consistent passing artifact", () => {
  const report = passingReport(SHA_A);
  assert.deepEqual(validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }), []);
});

test("strict QA report rejects unknown fields and inconsistent totals, counts, scores, and runs", () => {
  const report = passingReport(SHA_A);
  report.untrusted = true;
  report.assertions.passed = 13;
  report.finding_counts.low = 1;
  report.category_breakdown[0].score = 99;
  report.runs[0].health_score = 99;
  report.runs[0].finding_ids = ["unknown-finding"];

  const messages = validateQaReport(report, {
    expectedCommit: SHA_A,
    requirePassing: true,
  }).map((entry) => `${entry.path}: ${entry.message}`);
  assert.ok(messages.some((message) => /report\.untrusted: unknown field/.test(message)));
  assert.ok(messages.some((message) => /assertions\.passed: cannot exceed total/.test(message)));
  assert.ok(messages.some((message) => /finding_counts\.low: must equal 0/.test(message)));
  assert.ok(messages.some((message) => /category_breakdown\[0\]\.score/.test(message)));
  assert.ok(messages.some((message) => /must equal top-level health_score/.test(message)));
  assert.ok(messages.some((message) => /unknown finding unknown-finding/.test(message)));
});

test("strict QA report bounds collection traversal and caps validation diagnostics", () => {
  const report = passingReport(SHA_A);
  report.receipts[0].screenshot_ids = Array.from(
    { length: 16 },
    (_, index) => `unbound-screenshot-${index}`
  );
  Object.defineProperty(report.receipts[0].screenshot_ids, 15, {
    configurable: true,
    get() {
      throw new Error("validator traversed beyond the receipt screenshot limit");
    },
  });
  report.findings = Array.from({ length: 1_100 }, () => null);
  Object.defineProperty(report.findings, 1_000, {
    configurable: true,
    get() {
      throw new Error("validator traversed beyond the finding limit");
    },
  });
  report.runs[0].finding_ids = Array.from(
    { length: 1_001 },
    (_, index) => `unbound-finding-${index}`
  );
  Object.defineProperty(report.runs[0].finding_ids, 1_000, {
    configurable: true,
    get() {
      throw new Error("validator traversed beyond the run finding limit");
    },
  });

  const issues = validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true });

  assert.equal(issues.length, MAX_QA_VALIDATION_ISSUES);
  assert.match(issues.at(-1).message, /validation diagnostics were capped/);
  assert.ok(
    issues.every((entry) => !/^report\.findings\[(?:10\d\d|[2-9]\d{3,})\]/.test(entry.path)),
    "validation must not visit findings beyond the declared maximum"
  );
});

test("minor QA findings can be disclosed as concerns regardless of the numerical index", () => {
  const report = passingReport(SHA_A);
  report.verdict = "pass-with-concerns";
  report.findings = [
    finding({
      id: "qa-secondary-label",
      severity: "low",
      summary: "A secondary label could be clearer; the required action succeeds.",
    }),
  ];
  report.finding_counts.low = 1;
  report.category_breakdown = categoryRows({ functional: 97 });
  report.health_score = 99;
  Object.assign(report.runs[0], {
    verdict: report.verdict,
    health_score: report.health_score,
    finding_ids: ["qa-secondary-label"],
  });
  assert.deepEqual(validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }), []);
  report.findings[0].severity = "high";
  report.finding_counts.low = 0;
  report.finding_counts.high = 1;
  report.category_breakdown = categoryRows({ functional: 85 });
  report.health_score = 96;
  report.runs[0].health_score = 96;
  const issues = validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true });
  assert.match(JSON.stringify(issues), /unresolved Critical or High/);
});

test("actual QA gate consumer accepts advisory evidence once and rechecks altered inputs", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  fs.writeFileSync(path.join(repo.root, ".gitignore"), ".pm/\n");
  execFileSync("git", ["add", ".gitignore"], { cwd: repo.root });
  execFileSync("git", ["commit", "-qm", "ignore private evidence"], { cwd: repo.root });
  const remote = repo.root + "-origin.git";
  t.after(() => fs.rmSync(remote, { recursive: true, force: true }));
  execFileSync("git", ["init", "--bare", "-b", "main", remote]);
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo.root });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repo.root });
  execFileSync("git", ["checkout", "-qb", "fix/qa-context"], { cwd: repo.root });
  let session = createSession({ slug: "qa-context", sourceDir: repo.root });
  session.phase = "qa";
  session.task.acceptance_criteria = ["The required action completes without losing data."];
  const { reportPath, outputPath } = writePassingReport(session, repo.head());
  const report = JSON.parse(fs.readFileSync(reportPath));
  report.verdict = "pass-with-concerns";
  report.findings = [
    finding({
      id: "secondary-label",
      severity: "low",
      summary: "Secondary label could be clearer; the core action passes.",
    }),
  ];
  report.finding_counts.low = 1;
  report.category_breakdown = categoryRows({ functional: 97 });
  report.health_score = 99;
  Object.assign(report.runs[0], {
    verdict: report.verdict,
    health_score: report.health_score,
    finding_ids: ["secondary-label"],
  });
  fs.writeFileSync(reportPath, JSON.stringify(report));
  session = recordResult(session, phaseResult(session, repo.head(), reportPath));
  const sessionPath = path.join(repo.root, ".pm/dev-sessions/qa-context/session.json");
  writeSession(sessionPath, session);
  const writer = require("../scripts/lib/dev-gate-writer");
  const deps = writer.defaultDeps(),
    originalCheck = deps.validateQa;
  let validations = 0;
  deps.validateQa = (...args) => {
    validations += 1;
    return originalCheck(...args);
  };
  const request = { sessionPath, session, name: "qa" };
  const valid = writer.planGateWrite(request, deps);
  assert.equal(validations, 1);
  assert.equal(valid.row.status, "passed");
  const cli = () =>
    spawnSync(
      process.execPath,
      [
        path.join(__dirname, "../scripts/dev-session.js"),
        "gate",
        "--session",
        sessionPath,
        "--name",
        "qa",
        "--json",
      ],
      { cwd: repo.root, encoding: "utf8" }
    );
  const written = cli();
  assert.equal(written.status, 0, written.stdout + written.stderr);
  const gateBytes = fs.readFileSync(valid.manifestPath);
  fs.appendFileSync(outputPath, "\n");
  assert.throws(() => writer.planGateWrite(request, deps), /canonical QA report/);
  assert.equal(validations, 2, "later operations must revalidate instead of retaining a cache");
  assert.notEqual(cli().status, 0);
  assert.deepEqual(
    fs.readFileSync(valid.manifestPath),
    gateBytes,
    "rejection must not write a passing gate"
  );
  fs.writeFileSync(reportPath, JSON.stringify({ ...report, commit: "b".repeat(40) }));
  assert.notEqual(cli().status, 0, "a wrong-source report must remain blocked");
  assert.deepEqual(fs.readFileSync(valid.manifestPath), gateBytes);
});

test("passing QA verdict rejects unresolved Critical or High findings", () => {
  const report = passingReport(SHA_A);
  report.findings = [finding({ id: "qa-core-flow", severity: "high" })];
  report.finding_counts.high = 1;
  report.category_breakdown = categoryRows({ functional: 85 });
  report.health_score = 96;
  report.runs[0].health_score = 96;
  report.runs[0].finding_ids = ["qa-core-flow"];

  const messages = validateQaReport(report, {
    expectedCommit: SHA_A,
    requirePassing: true,
  }).map((entry) => entry.message);
  assert.ok(messages.some((message) => /unresolved Critical or High/.test(message)));
});

test("re-verification history is ordered and bound to the latest report state", () => {
  const report = passingReport(SHA_A);
  report.findings = [finding({ id: "qa-fixed-modal", disposition: "fixed" })];
  report.runs[0] = {
    ...report.runs[0],
    verdict: "fail",
    health_score: 98,
    assertions: { passed: 10, total: 12 },
    finding_ids: ["qa-fixed-modal"],
  };
  report.receipts[0].exit_code = 1;
  report.receipts[0].assertions = { passed: 10, total: 12 };
  report.receipts.push({
    ...report.receipts[0],
    id: "qa-run-2-tests",
    run: 2,
    exit_code: 0,
    assertions: { passed: 12, total: 12 },
    output: {
      ...report.receipts[0].output,
      path: "/tmp/qa/evidence/run-2.tap",
    },
  });
  report.runs.push({
    run: 2,
    kind: "reverify",
    commit: SHA_A,
    checked_at: "2026-09-04T01:10:00.000Z",
    verdict: "pass",
    health_score: 100,
    assertions: { passed: 12, total: 12 },
    finding_ids: ["qa-fixed-modal"],
    receipt_ids: ["qa-run-2-tests"],
    previous_verdict: "fail",
    previous_health_score: 98,
    fixed_finding_ids: ["qa-fixed-modal"],
    still_open_finding_ids: [],
    new_finding_ids: [],
    fixed_finding_evidence: [{ finding_id: "qa-fixed-modal", assertion_ids: ["acceptance-1"] }],
    previous_report: {
      path: "/tmp/qa/evidence/report-run-1.json",
      sha256: "b".repeat(64),
      bytes: 1024,
    },
  });

  assert.deepEqual(validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }), []);
  report.runs[0].checked_at = "2026-09-04T01:00:00.000+02:00";
  report.runs[1].checked_at = "2026-09-04T00:30:00.000Z";
  assert.deepEqual(
    validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }),
    [],
    "chronology must compare represented instants, not timestamp text"
  );
  report.runs[0].checked_at = "2026-09-04T01:00:00.000-02:00";
  report.runs[1].checked_at = "2026-09-04T02:00:00.000Z";
  assert.ok(
    validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }).some(
      (entry) =>
        entry.path === "report.runs[1].checked_at" &&
        /must not precede the previous run/.test(entry.message)
    ),
    "an earlier represented instant must be rejected even when its timestamp text sorts later"
  );
  report.runs[0].checked_at = "2026-09-04T01:00:00.0002Z";
  report.runs[1].checked_at = "2026-09-04T01:00:00.0001Z";
  assert.ok(
    validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }).some(
      (entry) =>
        entry.path === "report.runs[1].checked_at" &&
        /must not precede the previous run/.test(entry.message)
    ),
    "chronology must preserve accepted sub-millisecond precision"
  );
  report.runs[0].checked_at = "2026-09-04T01:00:00.0001Z";
  report.runs[1].checked_at = "2026-09-04T01:00:00.0002Z";
  assert.deepEqual(
    validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }),
    [],
    "sub-millisecond instants must remain ordered"
  );
  report.runs[0].checked_at = "2026-09-04T01:00:00.000Z";
  report.runs[1].checked_at = "2026-09-04T01:10:00.000Z";
  report.runs[1].previous_health_score = 97;
  assert.ok(
    validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }).some((entry) =>
      /previous run health_score/.test(entry.message)
    )
  );
});

test("canonical re-verification preserves historical commits and exact finding transitions", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = { slug: "qa-history", source: { repo_root: repo.root } };
  const initialCommit = repo.head();
  writeFailingReport(session, initialCommit);
  fs.appendFileSync(path.join(repo.root, "README.md"), "fixed\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "fix QA finding"], { cwd: repo.root });
  const fixedCommit = repo.head();
  const written = writeFixedReverifiedReport(session, fixedCommit);

  const check = () =>
    checkQaReport({
      session,
      reportPath: written.reportPath,
      expectedCommit: fixedCommit,
      requirePassing: true,
    });
  const validReportBytes = fs.readFileSync(written.reportPath);
  const validReport = JSON.parse(validReportBytes);
  const validSnapshotBytes = fs.readFileSync(written.snapshotPath);
  assert.equal(check().ok, true, JSON.stringify(check().issues));
  assert.equal(validReport.runs[0].commit, initialCommit);
  assert.equal(validReport.receipts[0].commit, initialCommit);
  assert.equal(validReport.runs[1].commit, fixedCommit);
  assert.equal(validReport.receipts[1].commit, fixedCommit);

  const fakeCommit = "f".repeat(40);
  const initialOutputPath = validReport.receipts[0].output.path;
  const validInitialOutputBytes = fs.readFileSync(initialOutputPath);
  const fakeInitialOutput = JSON.parse(validInitialOutputBytes);
  fakeInitialOutput.commit = fakeCommit;
  const fakeInitialOutputBytes = Buffer.from(`${JSON.stringify(fakeInitialOutput, null, 2)}\n`);
  fs.writeFileSync(initialOutputPath, fakeInitialOutputBytes);
  const fakeSnapshot = JSON.parse(validSnapshotBytes);
  fakeSnapshot.commit = fakeCommit;
  fakeSnapshot.runs[0].commit = fakeCommit;
  fakeSnapshot.receipts[0].commit = fakeCommit;
  fakeSnapshot.receipts[0].output.sha256 = digest(fakeInitialOutputBytes);
  fakeSnapshot.receipts[0].output.bytes = fakeInitialOutputBytes.length;
  const fakeSnapshotBytes = Buffer.from(`${JSON.stringify(fakeSnapshot, null, 2)}\n`);
  fs.writeFileSync(written.snapshotPath, fakeSnapshotBytes);
  const fakeHistory = structuredClone(validReport);
  fakeHistory.runs[0].commit = fakeCommit;
  fakeHistory.receipts[0].commit = fakeCommit;
  fakeHistory.receipts[0].output.sha256 = digest(fakeInitialOutputBytes);
  fakeHistory.receipts[0].output.bytes = fakeInitialOutputBytes.length;
  fakeHistory.runs[1].previous_report.sha256 = digest(fakeSnapshotBytes);
  fakeHistory.runs[1].previous_report.bytes = fakeSnapshotBytes.length;
  fs.writeFileSync(written.reportPath, `${JSON.stringify(fakeHistory, null, 2)}\n`);
  let rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /must resolve to a Git commit/);
  fs.writeFileSync(initialOutputPath, validInitialOutputBytes);
  fs.writeFileSync(written.snapshotPath, validSnapshotBytes);

  execFileSync("git", ["checkout", "-b", "qa-unrelated", initialCommit], { cwd: repo.root });
  fs.appendFileSync(path.join(repo.root, "README.md"), "unrelated history\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "unrelated QA history"], { cwd: repo.root });
  const unrelatedCommit = repo.head();
  execFileSync("git", ["checkout", "main"], { cwd: repo.root });
  const unrelatedOutput = JSON.parse(validInitialOutputBytes);
  unrelatedOutput.commit = unrelatedCommit;
  const unrelatedOutputBytes = Buffer.from(`${JSON.stringify(unrelatedOutput, null, 2)}\n`);
  fs.writeFileSync(initialOutputPath, unrelatedOutputBytes);
  const unrelatedSnapshot = JSON.parse(validSnapshotBytes);
  unrelatedSnapshot.commit = unrelatedCommit;
  unrelatedSnapshot.runs[0].commit = unrelatedCommit;
  unrelatedSnapshot.receipts[0].commit = unrelatedCommit;
  unrelatedSnapshot.receipts[0].output.sha256 = digest(unrelatedOutputBytes);
  unrelatedSnapshot.receipts[0].output.bytes = unrelatedOutputBytes.length;
  const unrelatedSnapshotBytes = Buffer.from(`${JSON.stringify(unrelatedSnapshot, null, 2)}\n`);
  fs.writeFileSync(written.snapshotPath, unrelatedSnapshotBytes);
  const unrelatedHistory = structuredClone(validReport);
  unrelatedHistory.runs[0].commit = unrelatedCommit;
  unrelatedHistory.receipts[0].commit = unrelatedCommit;
  unrelatedHistory.receipts[0].output.sha256 = digest(unrelatedOutputBytes);
  unrelatedHistory.receipts[0].output.bytes = unrelatedOutputBytes.length;
  unrelatedHistory.runs[1].previous_report.sha256 = digest(unrelatedSnapshotBytes);
  unrelatedHistory.runs[1].previous_report.bytes = unrelatedSnapshotBytes.length;
  fs.writeFileSync(written.reportPath, `${JSON.stringify(unrelatedHistory, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /must descend from the immediately preceding/);
  fs.writeFileSync(initialOutputPath, validInitialOutputBytes);
  fs.writeFileSync(written.snapshotPath, validSnapshotBytes);

  const rewrittenCommit = structuredClone(validReport);
  rewrittenCommit.runs[0].commit = fixedCommit;
  rewrittenCommit.receipts[0].commit = fixedCommit;
  fs.writeFileSync(written.reportPath, `${JSON.stringify(rewrittenCommit, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /immutable current-history prefix|bound receipt/);

  const omittedFixed = structuredClone(validReport);
  omittedFixed.runs[1].fixed_finding_ids = [];
  omittedFixed.runs[1].fixed_finding_evidence = [];
  fs.writeFileSync(written.reportPath, `${JSON.stringify(omittedFixed, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /must equal the exact set: qa-core-flow/);

  const priorOnlyEvidence = structuredClone(validReport);
  priorOnlyEvidence.runs[1].fixed_finding_evidence[0].assertion_ids = ["prior-1"];
  fs.writeFileSync(written.reportPath, `${JSON.stringify(priorOnlyEvidence, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /outside this run/);

  const rewrittenEvidence = structuredClone(validReport);
  rewrittenEvidence.findings[0].evidence.observed = "rewritten after the fix";
  fs.writeFileSync(written.reportPath, `${JSON.stringify(rewrittenEvidence, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /changed immutable field evidence/);

  const inventedNew = structuredClone(validReport);
  inventedNew.findings.push(finding({ id: "qa-new-regression", severity: "low" }));
  inventedNew.finding_counts.low = 1;
  inventedNew.category_breakdown = categoryRows({ functional: 97 });
  inventedNew.health_score = 99;
  inventedNew.runs[1].health_score = 99;
  inventedNew.runs[1].finding_ids.push("qa-new-regression");
  fs.writeFileSync(written.reportPath, `${JSON.stringify(inventedNew, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /new_finding_ids.*qa-new-regression/);

  fs.writeFileSync(written.reportPath, validReportBytes);
  fs.appendFileSync(written.snapshotPath, "\n");
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /does not match retained file bytes/);

  fs.writeFileSync(written.snapshotPath, validSnapshotBytes);
  const crossPath = structuredClone(validReport);
  crossPath.runs[1].previous_report.path = path.join(repo.root, "prior-report.json");
  fs.writeFileSync(written.reportPath, `${JSON.stringify(crossPath, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /canonical prior snapshot/);

  fs.writeFileSync(written.reportPath, validReportBytes);
  fs.rmSync(written.snapshotPath);
  fs.symlinkSync(path.join(repo.root, "README.md"), written.snapshotPath);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /symbolic links are not allowed/);

  fs.rmSync(written.snapshotPath);
  fs.writeFileSync(written.snapshotPath, validSnapshotBytes);
  const freshOutputPath = path.join(path.dirname(written.outputPath), "fresh-run.json");
  const freshOutput = qaOutput(fixedCommit);
  fs.writeFileSync(freshOutputPath, freshOutput);
  const freshReport = passingReport(fixedCommit, freshOutputPath);
  fs.writeFileSync(written.reportPath, `${JSON.stringify(freshReport, null, 2)}\n`);
  rejected = check();
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /orphan prior-report snapshot/);
});

test("a fixed finding requires a passed assertion from its own re-verification run", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = { slug: "qa-fixed-assertion", source: { repo_root: repo.root } };
  writeFailingReport(session, repo.head());
  fs.appendFileSync(path.join(repo.root, "README.md"), "attempted fix\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "attempt QA fix"], { cwd: repo.root });
  const written = writeFixedReverifiedReport(session, repo.head());
  const report = JSON.parse(fs.readFileSync(written.reportPath, "utf8"));
  const result = JSON.parse(fs.readFileSync(written.outputPath, "utf8"));
  result.assertions[0].finding_ids = [];
  let resultBytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`);
  fs.writeFileSync(written.outputPath, resultBytes);
  report.receipts[1].output.sha256 = digest(resultBytes);
  report.receipts[1].output.bytes = resultBytes.length;
  fs.writeFileSync(written.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  let rejected = checkQaReport({
    session,
    reportPath: written.reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
  });
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /does not identify fixed finding qa-core-flow/);

  result.assertions[0].finding_ids = ["qa-core-flow"];
  result.assertions[0].status = "failed";
  result.assertions[0].observed = "the defect remains";
  result.exit_code = 1;
  resultBytes = Buffer.from(`${JSON.stringify(result, null, 2)}\n`);
  fs.writeFileSync(written.outputPath, resultBytes);
  report.verdict = "fail";
  report.assertions = { passed: 11, total: 12 };
  report.receipts[1].exit_code = 1;
  report.receipts[1].assertions = { passed: 11, total: 12 };
  report.receipts[1].output.sha256 = digest(resultBytes);
  report.receipts[1].output.bytes = resultBytes.length;
  report.runs[1].verdict = "fail";
  report.runs[1].assertions = { passed: 11, total: 12 };
  fs.writeFileSync(written.reportPath, `${JSON.stringify(report, null, 2)}\n`);

  rejected = checkQaReport({
    session,
    reportPath: written.reportPath,
    expectedCommit: repo.head(),
    requirePassing: false,
  });
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /requires passed assertion current-1/);
});

test("third QA failure keeps authorized recovery active for the fourth round", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-autonomous-fourth", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const originalAuthority = structuredClone(session.authority);
  for (let run = 1; run <= 3; run += 1) {
    const { reportPath } =
      run === 1
        ? writeFailingReport(session, repo.head())
        : appendStillFailingQaRun(session, repo.head());
    const result = {
      ...phaseResult(session, repo.head(), reportPath),
      status: "failed",
      summary: "The same core-flow assertion remains failing; retained for diagnosis",
    };
    result.evidence[0].command = "node scripts/qa-report-check.js --allow-nonpassing";
    assert.deepEqual(validateResult(session, result), []);
    session = recordResult(session, result);
  }
  assert.equal(session.status, "active", "a QA counter cannot require permission to continue");
  assert.equal(session.phase_attempt, 4);
  assert.equal(session.evidence.qa.qa_run_count, 3);
  assert.equal(session.evidence.qa.qa_run_anchors.length, 3);
  assert.equal(session.attempts.filter((attempt) => attempt.phase === "qa").length, 3);
  assert.equal(session.evidence.qa.commit, null, "failed recovery grants no passing gate");
  assert.deepEqual(session.authority, originalAuthority);
});

test("legacy blocked QA recovery resumes continuous history without resetting attempts", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-legacy-counter", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  for (let run = 1; run <= 3; run += 1) {
    const { reportPath } =
      run === 1
        ? writeFailingReport(session, repo.head())
        : appendStillFailingQaRun(session, repo.head());
    const result = { ...phaseResult(session, repo.head(), reportPath), status: "failed" };
    result.evidence[0].command = "node scripts/qa-report-check.js --allow-nonpassing";
    session = recordResult(session, result);
  }
  // Model a real pre-update counter blocker even after the new policy is installed.
  session.status = "blocked";
  if (!session.blockers.length)
    session.blockers.push({
      code: "retry-exhausted",
      reason: "qa failed 3 times",
      remediation: "Reconcile root cause",
      phase: "qa",
      recorded_at: new Date().toISOString(),
    });
  const history = structuredClone(session.evidence.qa.qa_run_anchors);
  const recovered = resumeBlocked(
    session,
    "Within approved scope: diagnose the core assertion before changing recovery approach"
  );
  assert.equal(recovered.phase_attempt, 4);
  assert.equal(recovered.status, "active");
  assert.deepEqual(recovered.evidence.qa.qa_run_anchors, history);
  assert.deepEqual(recovered.attempts, session.attempts);
  assert.deepEqual(recovered.authority, session.authority);
});

test("persistent QA failure requires grounded changed recovery without human reapproval", (t) => {
  const { repo, session, reportPath } = threeFailedQaRuns(t, "qa-diagnosis");
  appendStillFailingQaRun(session, repo.head());
  const verify = () =>
    checkQaReport({
      session,
      reportPath,
      expectedCommit: repo.head(),
      requirePassing: false,
      qaCandidate: "required",
    });
  let checked = verify();
  assert.equal(checked.ok, false, "fourth attempt must diagnose the persistent failure");
  assert.match(JSON.stringify(checked.issues), /recovery diagnosis/);
  const report = JSON.parse(fs.readFileSync(reportPath));
  report.runs.at(-1).recovery = recoveryDiagnosis();
  fs.writeFileSync(reportPath, JSON.stringify(report));
  checked = verify();
  assert.equal(checked.ok, true, JSON.stringify(checked.issues));
  const result = { ...phaseResult(session, repo.head(), reportPath), status: "failed" };
  result.evidence[0].command = "node scripts/qa-report-check.js --allow-nonpassing";
  const continued = recordResult(session, result);
  assert.equal(continued.status, "active");
  assert.equal(continued.phase_attempt, 5);
  assert.equal(continued.evidence.qa.qa_run_count, 4);
  appendStillFailingQaRun(continued, repo.head());
  const fifth = JSON.parse(fs.readFileSync(reportPath));
  fifth.runs.at(-1).recovery = recoveryDiagnosis({ evidence_receipt_ids: ["qa-run-4-tests"] });
  fs.writeFileSync(reportPath, JSON.stringify(fifth));
  checked = checkQaReport({
    session: continued,
    reportPath,
    expectedCommit: repo.head(),
    requirePassing: false,
    qaCandidate: "required",
  });
  assert.equal(
    checked.ok,
    false,
    "unchanged failing source and recovery approach cannot be repeated blindly"
  );
  assert.match(JSON.stringify(checked.issues), /changed recovery approach/);
});

test("fourth-round harness recovery can pass unchanged source through the actual CLI", (t) => {
  const { repo, session, reportPath } = threeFailedQaRuns(t, "qa-harness-recovery");
  writeReverifiedReport(session, repo.head());
  const report = JSON.parse(fs.readFileSync(reportPath));
  const run = report.runs.at(-1);
  const receipt = report.receipts.at(-1);
  const output = qaOutput(repo.head(), receipt.id, 12, 0, {
    idPrefix: "repaired",
    findingIds: ["qa-core-flow"],
  });
  fs.writeFileSync(receipt.output.path, output);
  Object.assign(receipt.output, { sha256: digest(output), bytes: output.length });
  report.findings[0].disposition = "fixed";
  report.finding_counts.high = 0;
  report.category_breakdown = categoryRows();
  run.fixed_finding_ids = ["qa-core-flow"];
  run.still_open_finding_ids = [];
  run.fixed_finding_evidence = [{ finding_id: "qa-core-flow", assertion_ids: ["repaired-1"] }];
  run.recovery = recoveryDiagnosis({
    classification: "harness-environment",
    cause: "The controlled fixture omitted the approved seeded data; app source did not change",
    change:
      "Repair the owned fixture seed and verify its data before repeating the acceptance assertions",
    next_check:
      "Check seed readiness, then the original acceptance assertions and adjacent-route smoke",
  });
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const sessionPath = path.join(repo.root, ".pm", "dev-sessions", session.slug, "session.json");
  writeSession(sessionPath, session);
  const result = phaseResult(session, repo.head(), reportPath);
  const resultPath = path.join(path.dirname(sessionPath), "fourth-result.json");
  fs.writeFileSync(resultPath, JSON.stringify(result));
  const recorded = spawnSync(
    process.execPath,
    [
      path.join(__dirname, "..", "scripts", "dev-session.js"),
      "record",
      "--session",
      sessionPath,
      "--result",
      resultPath,
      "--json",
    ],
    { encoding: "utf8" }
  );
  assert.equal(recorded.status, 0, recorded.stderr || recorded.stdout);
  const completed = JSON.parse(fs.readFileSync(sessionPath));
  assert.equal(completed.phase, "review");
  assert.equal(completed.evidence.qa.qa_run_count, 4);
  assert.deepEqual(
    completed.evidence.qa.qa_run_anchors.slice(0, 3),
    session.evidence.qa.qa_run_anchors
  );
  assert.equal(completed.evidence.qa.commit, repo.head());
  assert.deepEqual(
    completed.authority_log,
    session.authority_log,
    "no counter-triggered approval grant"
  );
  assert.deepEqual(completed.task, session.task);
});

test("a genuine scope or product decision remains blocked during QA recovery", (t) => {
  const { repo, session, reportPath } = threeFailedQaRuns(t, "qa-real-decision");
  appendStillFailingQaRun(session, repo.head());
  const report = JSON.parse(fs.readFileSync(reportPath));
  report.runs.at(-1).recovery = recoveryDiagnosis({
    classification: "scope-risk-change",
    scope_assessment: "within-approved-scope",
    cause: "Fixing this result would change the approved user-visible policy",
    change: "Preserve the failing evidence and request the missing policy decision",
    next_check: "Resume the acceptance test only after that material decision is resolved",
  });
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const check = () =>
    checkQaReport({
      session,
      reportPath,
      expectedCommit: repo.head(),
      requirePassing: false,
      qaCandidate: "required",
    });
  assert.equal(check().ok, false, "a scope claim cannot waive a material decision");
  report.verdict = "blocked";
  report.runs.at(-1).verdict = "blocked";
  report.runs.at(-1).recovery.scope_assessment = "decision-required";
  fs.writeFileSync(reportPath, JSON.stringify(report));
  assert.equal(check().ok, true, JSON.stringify(check().issues));
  const blocked = {
    ...phaseResult(session, repo.head(), reportPath),
    status: "blocked",
    blocker: {
      code: "product-decision",
      reason: "Policy change is outside approved scope",
      remediation: "Resolve the actual policy decision",
    },
  };
  blocked.evidence[0].command = "node scripts/qa-report-check.js --allow-nonpassing";
  const stopped = recordResult(session, blocked);
  assert.equal(stopped.status, "blocked");
  assert.equal(stopped.blockers.at(-1).code, "product-decision");
  assert.equal(stopped.evidence.qa.commit, null);
  assert.equal(stopped.evidence.qa.qa_run_count, 4);
  assert.deepEqual(stopped.authority, session.authority);
});

test("stale-evidence recovery cannot waive current source, retained bytes or grounded cause", (t) => {
  const { repo, session, reportPath } = threeFailedQaRuns(t, "qa-stale-recovery");
  appendStillFailingQaRun(session, repo.head());
  const report = JSON.parse(fs.readFileSync(reportPath));
  report.runs.at(-1).recovery = recoveryDiagnosis({
    classification: "stale-evidence",
    cause: "The attempted capture referred to stale fixture context, not a verified product change",
    change:
      "Preserve rejected capture and collect current evidence for the unchanged approved assertions",
    next_check: "Bind fresh current-source evidence, then rerun the affected assertions",
  });
  const save = () => fs.writeFileSync(reportPath, JSON.stringify(report));
  const check = () =>
    checkQaReport({
      session,
      reportPath,
      expectedCommit: repo.head(),
      requirePassing: false,
      qaCandidate: "required",
    });
  save();
  assert.equal(check().ok, true, JSON.stringify(check().issues));
  const receipt = report.receipts.at(-1);
  const hash = receipt.output.sha256;
  receipt.output.sha256 = "f".repeat(64);
  save();
  assert.equal(check().ok, false, "diagnosis cannot manufacture valid execution bytes");
  receipt.output.sha256 = hash;
  report.runs.at(-1).recovery.evidence_receipt_ids = [receipt.id];
  save();
  assert.equal(check().ok, false, "cause must refer to retained prior-run evidence");
  report.runs.at(-1).recovery.evidence_receipt_ids = ["qa-run-3-tests"];
  report.commit = SHA_A;
  save();
  assert.equal(check().ok, false, "recovery cannot waive source-current binding");
  report.commit = repo.head();
  save();
  const previous = report.runs.at(-1).previous_report;
  const bytes = fs.readFileSync(previous.path);
  fs.appendFileSync(previous.path, " ");
  assert.equal(check().ok, false, "counter continuation cannot rewrite accepted history");
  fs.writeFileSync(previous.path, bytes);
  assert.equal(check().ok, true, JSON.stringify(check().issues));
});

test("post-QA fourth failed candidate and fifth recertification preserve review budget and history", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-post-round-four", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const { reportPath } = writePassingReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), reportPath));
  writeFailingReverifiedReport(session, repo.head());
  session = recordNonPassingQaCandidate(session, "failed", repo.head(), [
    nonPassingCandidateRecord(reportPath),
  ]);
  appendStillFailingQaRun(session, repo.head(), "qa-post-phase-regression");
  session = recordNonPassingQaCandidate(session, "failed", repo.head(), [
    nonPassingCandidateRecord(reportPath),
  ]);
  const originalEvidence = structuredClone(session.evidence.qa);
  appendStillFailingQaRun(session, repo.head(), "qa-post-phase-regression");
  assert.throws(
    () =>
      recordNonPassingQaCandidate(session, "failed", repo.head(), [
        nonPassingCandidateRecord(reportPath),
      ]),
    /recovery diagnosis/
  );
  let report = JSON.parse(fs.readFileSync(reportPath));
  report.runs.at(-1).recovery = recoveryDiagnosis();
  fs.writeFileSync(reportPath, JSON.stringify(report));
  session = recordNonPassingQaCandidate(session, "failed", repo.head(), [
    nonPassingCandidateRecord(reportPath),
  ]);
  assert.equal(session.phase, "review");
  assert.equal(
    session.phase_attempt,
    1,
    "QA recovery must not reset or consume the separate Review budget"
  );
  assert.equal(session.evidence.qa.qa_run_count, 4);
  assert.equal(session.evidence.qa.commit, originalEvidence.commit);
  assert.deepEqual(session.evidence.qa.records, originalEvidence.records);
  const anchors = structuredClone(session.evidence.qa.qa_run_anchors);
  fs.appendFileSync(
    path.join(repo.root, "README.md"),
    "source fix for the approved acceptance case\n"
  );
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "fix retained QA regression"], { cwd: repo.root });
  writeFixedCandidateReport(session, repo.head());
  report = JSON.parse(fs.readFileSync(reportPath));
  report.runs.at(-1).recovery = recoveryDiagnosis({ evidence_receipt_ids: ["qa-run-4-tests"] });
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const recertified = recertifyEvidence(session, ["qa"], repo.head(), {
    qa: [recertificationRecord(reportPath)],
  });
  assert.equal(recertified.evidence.qa.qa_run_count, 5);
  assert.deepEqual(recertified.evidence.qa.qa_run_anchors.slice(0, 4), anchors);
  assert.equal(recertified.evidence.qa.verified_commit, repo.head());
  assert.equal(recertified.phase, "review");
  assert.equal(recertified.phase_attempt, 1);
  assert.deepEqual(recertified.authority_log, session.authority_log);
});

test("receiptless blocked QA history can recover on round four without rewriting evidence", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-receiptless-recovery", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  let reportPath;
  for (let run = 1; run <= 3; run += 1) {
    ({ reportPath } =
      run === 1
        ? writePassingReport(session, repo.head())
        : writeReverifiedReport(session, repo.head()));
    const report = JSON.parse(fs.readFileSync(reportPath));
    report.receipts = [];
    for (const entry of [report, report.runs.at(-1)]) {
      entry.verdict = "blocked";
      entry.assertions = { passed: 0, total: 0 };
    }
    report.runs.at(-1).receipt_ids = [];
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    const result = {
      ...phaseResult(session, repo.head(), reportPath),
      status: "blocked",
      summary: "Owned QA harness is unavailable before execution",
      blocker: {
        code: "qa-harness-unavailable",
        reason: "The local acceptance runner cannot start",
        remediation: "Repair the owned harness and resume the same assertions",
      },
    };
    result.evidence[0].command = "node scripts/qa-report-check.js --allow-nonpassing";
    assert.deepEqual(validateResult(session, result), []);
    session = resumeBlocked(recordResult(session, result), "Owned harness repaired for recheck");
  }
  const anchors = structuredClone(session.evidence.qa.qa_run_anchors);
  const priorBytes = fs.readFileSync(reportPath);
  const recovered = writeReverifiedReport(session, repo.head());
  const report = JSON.parse(fs.readFileSync(reportPath));
  report.runs.at(-1).recovery = recoveryDiagnosis({
    classification: "harness-environment",
    observed: "The retained blocked reports show no assertion runner could start",
    cause: "The owned local harness lacked its required startup fixture",
    change: "Restore that fixture and inspect readiness before acceptance execution",
    next_check: "Execute the original acceptance assertions after readiness succeeds",
    evidence_receipt_ids: [],
  });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const result = phaseResult(session, repo.head(), reportPath);
  assert.deepEqual(validateResult(session, result), []);
  const passed = recordResult(session, result);
  assert.equal(passed.phase, "review");
  assert.equal(passed.evidence.qa.qa_run_count, 4);
  assert.deepEqual(passed.evidence.qa.qa_run_anchors.slice(0, 3), anchors);
  assert.deepEqual(fs.readFileSync(recovered.snapshotPath), priorBytes);
  assert.equal(report.receipts.length, 1);
  assert.deepEqual(report.runs.at(-1).assertions, { passed: 12, total: 12 });
  report.runs.at(-1).recovery.evidence_receipt_ids = [report.receipts[0].id];
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  assert.match(JSON.stringify(validateResult(session, result)), /references unknown finding/);
  report.runs.at(-1).recovery.evidence_receipt_ids = [];
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  fs.appendFileSync(recovered.snapshotPath, " ");
  assert.match(JSON.stringify(validateResult(session, result)), /sha256|bytes/);
});

function recoveryDiagnosis(overrides = {}) {
  return {
    classification: "product-defect",
    observed: "The bound third-run core-flow assertion still returns the error state",
    cause:
      "The corrective branch misses the empty-domain-input case shown by the retained assertion",
    change:
      "Correct that branch and isolate its empty-input regression before the adjacent-route smoke",
    next_check:
      "Re-run the bound core-flow assertions with empty input, then adjacent-route acceptance smoke",
    evidence_receipt_ids: ["qa-run-3-tests"],
    scope_assessment: "within-approved-scope",
    ...overrides,
  };
}

function threeFailedQaRuns(t, slug) {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug, sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  let reportPath;
  for (let run = 1; run <= 3; run += 1) {
    ({ reportPath } =
      run === 1
        ? writeFailingReport(session, repo.head())
        : appendStillFailingQaRun(session, repo.head()));
    const result = { ...phaseResult(session, repo.head(), reportPath), status: "failed" };
    result.evidence[0].command = "node scripts/qa-report-check.js --allow-nonpassing";
    session = recordResult(session, result);
  }
  return { repo, session, reportPath };
}

function appendStillFailingQaRun(session, commit, findingId = "qa-core-flow") {
  const written = writeReverifiedReport(session, commit);
  const report = JSON.parse(fs.readFileSync(written.reportPath));
  const run = report.runs.at(-1);
  const receipt = report.receipts.at(-1);
  const output = qaOutput(commit, receipt.id, 12, 1, {
    idPrefix: "persistent",
    findingIds: [findingId],
  });
  fs.writeFileSync(written.outputPath, output);
  Object.assign(receipt, {
    exit_code: 1,
    assertions: { passed: 10, total: 12 },
    output: { path: written.outputPath, sha256: digest(output), bytes: output.length },
  });
  for (const target of [report, run])
    Object.assign(target, {
      verdict: "fail",
      health_score: 96,
      assertions: { passed: 10, total: 12 },
    });
  fs.writeFileSync(written.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return written;
}

test("every QA verdict is runner-recorded before re-verification and prevents history reset", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-attempt-history", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const initialCommit = repo.head();
  const written = writeFailingReport(session, initialCommit);
  const sessionPath = path.join(repo.root, ".pm", "dev-sessions", session.slug, "session.json");
  writeSession(sessionPath, session);
  const checker = path.join(__dirname, "..", "scripts", "qa-report-check.js");

  let checked = spawnSync(
    process.execPath,
    [checker, "--session", sessionPath, "--report", written.reportPath, "--commit", initialCommit],
    { encoding: "utf8" }
  );
  assert.equal(checked.status, 1);
  checked = spawnSync(
    process.execPath,
    [
      checker,
      "--session",
      sessionPath,
      "--report",
      written.reportPath,
      "--commit",
      initialCommit,
      "--allow-nonpassing",
    ],
    { encoding: "utf8" }
  );
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);

  const failed = {
    ...phaseResult(session, initialCommit, written.reportPath),
    status: "failed",
    summary: "QA found a blocking core-flow defect",
  };
  failed.evidence[0].command =
    "node scripts/qa-report-check.js --allow-nonpassing --session session.json";
  assert.deepEqual(validateResult(session, failed), []);
  session = recordResult(session, failed);
  assert.equal(session.phase, "qa");
  assert.equal(session.phase_attempt, 2);
  assert.equal(session.attempts.at(-1).status, "failed");
  assert.equal(session.evidence.qa.commit, null);
  assert.deepEqual(session.evidence.qa.records, []);
  assert.equal(session.evidence.qa.qa_run_count, 1);
  assert.equal(
    session.evidence.qa.qa_run_anchors[0].report_sha256,
    crypto.createHash("sha256").update(fs.readFileSync(written.reportPath)).digest("hex")
  );

  fs.appendFileSync(path.join(repo.root, "README.md"), "fixed after recorded QA\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "fix recorded QA finding"], { cwd: repo.root });
  const fixedCommit = repo.head();
  const reverified = writeFixedReverifiedReport(session, fixedCommit);
  assert.deepEqual(
    validateResult(session, phaseResult(session, fixedCommit, reverified.reportPath)),
    []
  );

  fs.rmSync(reverified.snapshotPath);
  const reset = writePassingReport(session, fixedCommit);
  const resetErrors = validateResult(session, phaseResult(session, fixedCommit, reset.reportPath));
  assert.ok(
    resetErrors.some((entry) =>
      /one per runner-recorded QA run plus the current candidate/.test(entry.message)
    )
  );
});

test("QA can complete as the final routed phase without inventing another candidate run", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-final-phase", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa"];
  session.routing.required_gates = ["qa"];
  const { reportPath } = writePassingReport(session, repo.head());

  const completed = recordResult(session, phaseResult(session, repo.head(), reportPath));
  assert.equal(completed.status, "complete");
  assert.equal(completed.evidence.qa.qa_run_count, 1);

  const sessionPath = path.join(repo.root, ".pm", "dev-sessions", session.slug, "session.json");
  writeSession(sessionPath, completed);
  const script = path.join(__dirname, "..", "scripts", "qa-report-check.js");
  const checked = spawnSync(
    process.execPath,
    [script, "--session", sessionPath, "--report", reportPath, "--commit", repo.head()],
    { encoding: "utf8" }
  );
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
});

test("blocked QA reports can be structurally checked and recorded without becoming a pass", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-blocked-report", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const written = writeFailingReport(session, repo.head(), "blocked");
  const result = {
    ...phaseResult(session, repo.head(), written.reportPath),
    status: "blocked",
    summary: "QA environment could not authenticate",
    blocker: {
      code: "qa-auth-unavailable",
      reason: "The seeded account cannot authenticate",
      remediation: "Repair the local seed and resume QA",
    },
  };
  result.evidence[0].command = "node scripts/qa-report-check.js --allow-nonpassing";
  assert.deepEqual(validateResult(session, result), []);
  assert.notEqual(JSON.parse(fs.readFileSync(written.reportPath, "utf8")).verdict, "pass");
  const recorded = recordResult(session, result);
  assert.equal(recorded.evidence.qa.commit, null);
  assert.deepEqual(recorded.evidence.qa.records, []);
  assert.equal(recorded.evidence.qa.qa_run_anchors[0].verdict, "blocked");
  assert.equal(
    recorded.evidence.qa.qa_run_anchors[0].report_sha256,
    crypto.createHash("sha256").update(fs.readFileSync(written.reportPath)).digest("hex")
  );
  const checkRecorded = () =>
    checkQaReport({
      session: recorded,
      reportPath: written.reportPath,
      expectedCommit: repo.head(),
      requirePassing: false,
    });
  assert.equal(checkRecorded().ok, true);
  fs.appendFileSync(written.reportPath, "\n");
  const rewritten = checkRecorded();
  assert.equal(rewritten.ok, false);
  assert.match(JSON.stringify(rewritten.issues), /exact accepted QA report bytes/);
});

test("QA report file must use the exact in-session path and rejects symlinks", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "quality-gate", source: { repo_root: root } };
  const { reportPath } = writePassingReport(session, SHA_A);

  assert.equal(
    checkQaReport({ session, reportPath, expectedCommit: SHA_A, requirePassing: true }).ok,
    true
  );
  const aliasedPath = `${path.dirname(reportPath)}/../qa/report.json`;
  const aliased = checkQaReport({
    session,
    reportPath: aliasedPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });
  assert.equal(aliased.ok, false);
  assert.match(JSON.stringify(aliased.issues), /must equal/);

  const outside = path.join(root, "outside.json");
  fs.renameSync(reportPath, outside);
  fs.symlinkSync(outside, reportPath);
  const linked = checkQaReport({ session, reportPath, expectedCommit: SHA_A });
  assert.equal(linked.ok, false);
  assert.match(JSON.stringify(linked.issues), /symbolic links are not allowed/);
});

test("canonical QA report is read from one bounded descriptor without a pathname reopen", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-descriptor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "descriptor-read", source: { repo_root: root } };
  const { reportPath } = writePassingReport(session, SHA_A);

  const originalReadFile = fs.readFileSync;
  fs.readFileSync = function rejectReportPathReopen(file, ...args) {
    if (path.resolve(String(file)) === reportPath) {
      throw new Error("canonical report pathname was reopened");
    }
    return originalReadFile.call(fs, file, ...args);
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.readFileSync = originalReadFile;
  }

  assert.equal(checked.ok, true, JSON.stringify(checked.issues));
});

test("canonical QA report cannot be rebound between location inspection and descriptor open", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-open-swap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "report-open-swap", source: { repo_root: root } };
  const { reportPath } = writePassingReport(session, SHA_A);
  const replacement = Buffer.concat([fs.readFileSync(reportPath), Buffer.from("\n")]);

  const originalLstat = fs.lstatSync;
  const originalStat = fs.statSync;
  let reportLstats = 0;
  let swapped = false;
  const swapAfterInspection = () => {
    if (swapped) return;
    swapped = true;
    fs.renameSync(reportPath, `${reportPath}.opened`);
    fs.writeFileSync(reportPath, replacement);
  };
  fs.lstatSync = function patchedLstat(file, ...args) {
    const stat = originalLstat.call(fs, file, ...args);
    if (path.resolve(String(file)) === reportPath && ++reportLstats === 2) swapAfterInspection();
    return stat;
  };
  fs.statSync = function patchedStat(file, ...args) {
    const stat = originalStat.call(fs, file, ...args);
    if (path.resolve(String(file)) === reportPath) swapAfterInspection();
    return stat;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.lstatSync = originalLstat;
    fs.statSync = originalStat;
  }

  assert.equal(swapped, true);
  assert.equal(checked.ok, false);
  assert.match(
    JSON.stringify(checked.issues),
    /changed before.*opened safely|could not read QA report/
  );
});

test("canonical QA report detects a pathname swap during descriptor read", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-read-swap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "report-read-swap", source: { repo_root: root } };
  const { reportPath } = writePassingReport(session, SHA_A);
  const reportBytes = fs.readFileSync(reportPath);

  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  let reportDescriptor;
  let swapped = false;
  fs.openSync = function captureReportDescriptor(file, ...args) {
    const descriptor = originalOpen.call(fs, file, ...args);
    if (path.resolve(String(file)) === reportPath) reportDescriptor = descriptor;
    return descriptor;
  };
  fs.readSync = function swapReportPath(descriptor, buffer, offset, length, position) {
    const count = originalRead.call(fs, descriptor, buffer, offset, length, position);
    if (descriptor === reportDescriptor && count > 0 && !swapped) {
      swapped = true;
      fs.renameSync(reportPath, `${reportPath}.opened`);
      fs.writeFileSync(reportPath, reportBytes);
    }
    return count;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
  }

  assert.equal(swapped, true);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /report(?: path)? changed during validation/);
});

test("canonical QA report growth is stopped at the four MiB descriptor limit", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-growth-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "report-growth", source: { repo_root: root } };
  const { reportPath } = writePassingReport(session, SHA_A);
  const maximumBytes = 4 * 1024 * 1024;
  const reportBytes = fs.readFileSync(reportPath);
  fs.writeFileSync(
    reportPath,
    Buffer.concat([reportBytes, Buffer.alloc(maximumBytes - reportBytes.length, 0x20)])
  );

  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  let reportDescriptor;
  let grew = false;
  fs.openSync = function captureReportDescriptor(file, ...args) {
    const descriptor = originalOpen.call(fs, file, ...args);
    if (path.resolve(String(file)) === reportPath) reportDescriptor = descriptor;
    return descriptor;
  };
  fs.readSync = function growAtReadBoundary(descriptor, buffer, offset, length, position) {
    let count = originalRead.call(fs, descriptor, buffer, offset, length, position);
    if (descriptor === reportDescriptor && count === 0 && !grew) {
      grew = true;
      fs.appendFileSync(reportPath, " ");
      count = originalRead.call(fs, descriptor, buffer, offset, length, position);
    }
    return count;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
  }

  assert.equal(grew, true);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /exceeds 4194304 bytes/);
});

test("canonical QA report rejects a FIFO without blocking on open", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX FIFO regression");
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-fifo-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "report-fifo", source: { repo_root: root } };
  const reportPath = expectedQaReportPath(session);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  try {
    execFileSync("mkfifo", [reportPath]);
  } catch {
    t.skip("mkfifo is unavailable");
    return;
  }

  const checkerPath = require.resolve("../scripts/lib/qa-report-schema");
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs");
const path = require("node:path");
const { checkQaReport } = require(process.argv[1]);
const originalOpen = fs.openSync;
let reportOpens = 0;
fs.openSync = function countedOpen(file, ...args) {
  if (path.resolve(String(file)) === path.resolve(process.argv[4])) reportOpens += 1;
  return originalOpen.call(fs, file, ...args);
};
const result = checkQaReport({
  session: JSON.parse(process.argv[2]),
  reportPath: process.argv[3],
  expectedCommit: "${SHA_A}",
  requirePassing: true,
});
process.stdout.write(JSON.stringify({ result, reportOpens }));`,
      checkerPath,
      JSON.stringify(session),
      reportPath,
      reportPath,
    ],
    { encoding: "utf8", timeout: 1_500 }
  );

  assert.notEqual(child.error?.code, "ETIMEDOUT", "FIFO validation must not block");
  assert.equal(child.status, 0, child.stderr);
  const { result: checked, reportOpens } = JSON.parse(child.stdout);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /regular file/);
  assert.equal(reportOpens, 0, "a known FIFO must be rejected before open");
});

test("canonical QA rejects a vacuous all-100 report and revalidates retained output bytes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-forgery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "forged-pass", source: { repo_root: root } };
  const reportPath = expectedQaReportPath(session);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const forged = passingReport(SHA_A);
  delete forged.receipts;
  delete forged.runs[0].receipt_ids;
  fs.writeFileSync(reportPath, `${JSON.stringify(forged, null, 2)}\n`);

  const rejected = checkQaReport({
    session,
    reportPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });
  assert.equal(rejected.ok, false);
  assert.match(JSON.stringify(rejected.issues), /executed evidence receipt|receipt_ids/);

  const materialized = writePassingReport(session, SHA_A);
  assert.equal(
    checkQaReport({ session, reportPath, expectedCommit: SHA_A, requirePassing: true }).ok,
    true
  );
  fs.appendFileSync(materialized.outputPath, "forged after QA\n");
  const tampered = checkQaReport({
    session,
    reportPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });
  assert.equal(tampered.ok, false);
  assert.match(JSON.stringify(tampered.issues), /does not match retained file bytes/);

  const arbitrary = Buffer.from("all tests passed\n");
  fs.writeFileSync(materialized.outputPath, arbitrary);
  const rebound = passingReport(SHA_A, materialized.outputPath);
  rebound.receipts[0].output.sha256 = digest(arbitrary);
  rebound.receipts[0].output.bytes = arbitrary.length;
  fs.writeFileSync(reportPath, `${JSON.stringify(rebound, null, 2)}\n`);
  const unstructured = checkQaReport({
    session,
    reportPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });
  assert.equal(unstructured.ok, false);
  assert.match(JSON.stringify(unstructured.issues), /structured QA execution result/);
});

test("retained execution evidence validates bounded assertion and finding-ID prefixes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-output-bounds-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "output-bounds", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);

  let report = passingReport(SHA_A, outputPath);
  let output = JSON.parse(qaOutput(SHA_A, "qa-run-1-tests", 2_000).toString("utf8"));
  output.assertions.push({
    id: "beyond-assertion-limit",
    status: "invalid",
    probe: "must not be inspected",
    observed: "must not be inspected",
    expected: "must not be inspected",
    finding_ids: ["beyond-finding-limit"],
  });
  let outputBytes = Buffer.from(`${JSON.stringify(output)}\n`);
  fs.writeFileSync(outputPath, outputBytes);
  report.assertions = { passed: 2_000, total: 2_000 };
  report.receipts[0].assertions = { passed: 2_000, total: 2_000 };
  report.receipts[0].output = {
    path: outputPath,
    sha256: digest(outputBytes),
    bytes: outputBytes.length,
  };
  report.runs[0].assertions = { passed: 2_000, total: 2_000 };
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  let checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /no more than 2000 assertion results/);
  assert.doesNotMatch(JSON.stringify(checked.issues), /assertions\[2000\]|beyond-assertion-limit/);

  report = passingReport(SHA_A, outputPath);
  output = JSON.parse(qaOutput(SHA_A, "qa-run-1-tests", 1).toString("utf8"));
  output.assertions[0].finding_ids = [
    ...Array.from({ length: 1_000 }, (_, index) => `missing-finding-${index}`),
    "beyond-finding-limit",
  ];
  outputBytes = Buffer.from(`${JSON.stringify(output)}\n`);
  fs.writeFileSync(outputPath, outputBytes);
  report.assertions = { passed: 1, total: 1 };
  report.receipts[0].assertions = { passed: 1, total: 1 };
  report.receipts[0].output = {
    path: outputPath,
    sha256: digest(outputBytes),
    bytes: outputBytes.length,
  };
  report.runs[0].assertions = { passed: 1, total: 1 };
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });
  assert.equal(checked.ok, false);
  assert.equal(checked.issues.length, MAX_QA_VALIDATION_ISSUES);
  assert.match(checked.issues.at(-1).message, /validation diagnostics were capped/);
  assert.doesNotMatch(JSON.stringify(checked.issues), /beyond-finding-limit/);
});

test("retained QA evidence cannot be rebound by a path swap after inspection", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-retained-swap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "retained-swap", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);
  const openedBytes = fs.readFileSync(outputPath);
  const replacementBytes = Buffer.concat([openedBytes, Buffer.from("\n")]);
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  report.receipts[0].output.bytes = replacementBytes.length;
  report.receipts[0].output.sha256 = digest(replacementBytes);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  const originalOpen = fs.openSync;
  const originalStat = fs.statSync;
  const originalFstat = fs.fstatSync;
  let evidenceDescriptor;
  let swapped = false;
  const swapAfterInspection = () => {
    if (swapped) return;
    swapped = true;
    fs.renameSync(outputPath, `${outputPath}.opened`);
    fs.writeFileSync(outputPath, replacementBytes);
  };
  fs.statSync = function patchedStat(file, ...args) {
    const stat = originalStat.call(fs, file, ...args);
    if (path.resolve(file) === outputPath) swapAfterInspection();
    return stat;
  };
  fs.openSync = function captureEvidenceDescriptor(file, ...args) {
    const descriptor = originalOpen.call(fs, file, ...args);
    if (path.resolve(String(file)) === outputPath) evidenceDescriptor = descriptor;
    return descriptor;
  };
  fs.fstatSync = function patchedFstat(descriptor, ...args) {
    const stat = originalFstat.call(fs, descriptor, ...args);
    if (descriptor === evidenceDescriptor) swapAfterInspection();
    return stat;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.openSync = originalOpen;
    fs.statSync = originalStat;
    fs.fstatSync = originalFstat;
  }

  assert.equal(swapped, true);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /changed during.*validation|does not match/);
});

test("retained QA evidence cannot be rebound while its descriptor is being read", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-retained-read-swap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "retained-read-swap", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);
  const openedBytes = fs.readFileSync(outputPath);

  const originalOpen = fs.openSync;
  const originalFstat = fs.fstatSync;
  const originalRead = fs.readSync;
  let evidenceDescriptor;
  let openedStat;
  let swapped = false;
  fs.openSync = function patchedOpen(file, ...args) {
    const descriptor = originalOpen.call(fs, file, ...args);
    if (path.resolve(String(file)) === outputPath && evidenceDescriptor === undefined) {
      evidenceDescriptor = descriptor;
    }
    return descriptor;
  };
  fs.fstatSync = function stableOpenedStat(descriptor, ...args) {
    const stat = originalFstat.call(fs, descriptor, ...args);
    if (descriptor !== evidenceDescriptor) return stat;
    openedStat ||= stat;
    return openedStat;
  };
  fs.readSync = function patchedRead(descriptor, buffer, offset, length, position) {
    const count = originalRead.call(fs, descriptor, buffer, offset, length, position);
    if (descriptor === evidenceDescriptor && count > 0 && !swapped) {
      swapped = true;
      fs.renameSync(outputPath, `${outputPath}.opened`);
      fs.writeFileSync(outputPath, openedBytes);
    }
    return count;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.openSync = originalOpen;
    fs.fstatSync = originalFstat;
    fs.readSync = originalRead;
  }

  assert.equal(swapped, true);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /evidence path changed during validation/);
});

test("retained QA evidence detects same-inode mutation after the descriptor read", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-retained-final-mutation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "retained-final-mutation", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);

  const originalOpen = fs.openSync;
  const originalFstat = fs.fstatSync;
  let evidenceDescriptor;
  let evidenceFstats = 0;
  let mutated = false;
  fs.openSync = function patchedOpen(file, ...args) {
    const descriptor = originalOpen.call(fs, file, ...args);
    if (path.resolve(String(file)) === outputPath && evidenceDescriptor === undefined) {
      evidenceDescriptor = descriptor;
    }
    return descriptor;
  };
  fs.fstatSync = function mutateAfterFinalDescriptorStat(descriptor, ...args) {
    const stat = originalFstat.call(fs, descriptor, ...args);
    if (descriptor === evidenceDescriptor && ++evidenceFstats === 2) {
      fs.appendFileSync(outputPath, " ");
      mutated = true;
    }
    return stat;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.openSync = originalOpen;
    fs.fstatSync = originalFstat;
  }

  assert.equal(mutated, true);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /evidence path changed during validation/);
});

test("retained QA evidence growth is stopped at the per-file read limit", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-retained-growth-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "retained-growth", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);
  const maximumBytes = 16 * 1024 * 1024;
  const output = fs.readFileSync(outputPath);
  const padded = Buffer.concat([output, Buffer.alloc(maximumBytes - output.length, 0x20)]);
  fs.writeFileSync(outputPath, padded);
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  report.receipts[0].output.bytes = padded.length;
  report.receipts[0].output.sha256 = digest(padded);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  let evidenceDescriptor;
  let grew = false;
  fs.openSync = function patchedOpen(file, ...args) {
    const descriptor = originalOpen.call(fs, file, ...args);
    if (path.resolve(file) === outputPath) evidenceDescriptor = descriptor;
    return descriptor;
  };
  fs.readSync = function patchedRead(descriptor, buffer, offset, length, position) {
    let count = originalRead.call(fs, descriptor, buffer, offset, length, position);
    if (descriptor === evidenceDescriptor && count === 0 && !grew) {
      grew = true;
      fs.appendFileSync(outputPath, " ");
      count = originalRead.call(fs, descriptor, buffer, offset, length, position);
    }
    return count;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
  }

  assert.equal(grew, true);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /1 through 16777216 bytes/);
});

test("retained QA evidence stops before reading a file beyond the aggregate limit", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-retained-total-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "retained-total", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);
  const maximumBytes = 16 * 1024 * 1024;
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const template = report.receipts[0];
  const evidencePaths = Array.from({ length: 5 }, (_, index) => {
    const evidencePath =
      index === 0 ? outputPath : path.join(path.dirname(outputPath), `run-${index + 1}.json`);
    fs.writeFileSync(evidencePath, "{}\n");
    fs.truncateSync(evidencePath, maximumBytes);
    return evidencePath;
  });
  report.receipts = evidencePaths.map((evidencePath, index) => ({
    ...template,
    id: `qa-run-1-tests-${index + 1}`,
    output: { path: evidencePath, sha256: "a".repeat(64), bytes: maximumBytes },
  }));
  report.assertions = { passed: 60, total: 60 };
  report.runs[0].assertions = { passed: 60, total: 60 };
  report.runs[0].receipt_ids = report.receipts.map((receipt) => receipt.id);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  const states = new Map();
  const openedStates = [];
  const evidenceSet = new Set(evidencePaths.map((item) => path.resolve(item)));
  fs.openSync = function patchedOpen(file, ...args) {
    const descriptor = originalOpen.call(fs, file, ...args);
    if (evidenceSet.has(path.resolve(String(file)))) {
      const state = { path: path.resolve(String(file)), read: 0 };
      states.set(descriptor, state);
      openedStates.push(state);
    }
    return descriptor;
  };
  fs.readSync = function patchedRead(descriptor, buffer, offset, length, position) {
    const state = states.get(descriptor);
    const count = originalRead.call(fs, descriptor, buffer, offset, length, position);
    if (state) state.read += count;
    return count;
  };
  let checked;
  try {
    checked = checkQaReport({
      session,
      reportPath,
      expectedCommit: SHA_A,
      requirePassing: true,
    });
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
  }

  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /retained evidence exceeds 67108864 total bytes/);
  assert.equal(
    openedStates.at(-1)?.read,
    maximumBytes,
    "the fourth in-budget file should be read completely"
  );
  assert.equal(openedStates.length, 4, "the fifth over-budget file must not be opened or read");
});

test("retained QA evidence rejects a FIFO without blocking on open", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX FIFO regression");
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-retained-fifo-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "retained-fifo", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);
  fs.unlinkSync(outputPath);
  try {
    execFileSync("mkfifo", [outputPath]);
  } catch {
    t.skip("mkfifo is unavailable");
    return;
  }

  const checkerPath = require.resolve("../scripts/lib/qa-report-schema");
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs");
const path = require("node:path");
const { checkQaReport } = require(process.argv[1]);
const originalOpen = fs.openSync;
let evidenceOpens = 0;
fs.openSync = function countedOpen(file, ...args) {
  if (path.resolve(String(file)) === path.resolve(process.argv[5])) evidenceOpens += 1;
  return originalOpen.call(fs, file, ...args);
};
const result = checkQaReport({
  session: JSON.parse(process.argv[2]),
  reportPath: process.argv[3],
  expectedCommit: process.argv[4],
  requirePassing: true,
});
process.stdout.write(JSON.stringify({ result, evidenceOpens }));`,
      checkerPath,
      JSON.stringify(session),
      reportPath,
      SHA_A,
      outputPath,
    ],
    { encoding: "utf8", timeout: 1_500 }
  );

  assert.notEqual(child.error?.code, "ETIMEDOUT", "FIFO validation must not block");
  assert.equal(child.status, 0, child.stderr);
  const { result: checked, evidenceOpens } = JSON.parse(child.stdout);
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /regular file/);
  assert.equal(evidenceOpens, 0, "a known non-regular path must be rejected before open");
});

test("passing QA covers the exact session criteria and critical states with current assertions", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-session-coverage", sourceDir: repo.root });
  session.task.acceptance_criteria = ["Save persists after reload", "Failure preserves input"];
  session.task.design_context = {
    ui_impact: false,
    critical_states: ["saved", "service unavailable"],
  };
  const { reportPath } = writePassingReport(session, repo.head());
  assert.equal(
    checkQaReport({
      session,
      reportPath,
      expectedCommit: repo.head(),
      requirePassing: true,
      qaCandidate: "required",
    }).ok,
    true
  );

  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  report.coverage.acceptance_criteria[0].target = "A plausible but different criterion";
  report.coverage.critical_states.pop();
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const drifted = checkQaReport({
    session,
    reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(drifted.ok, false);
  assert.match(JSON.stringify(drifted.issues), /exact session target|session-bound rows/);

  report.coverage = coverageForSession(session);
  report.coverage.acceptance_criteria[0].assertion_ids = ["invented-assertion"];
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const invented = checkQaReport({
    session,
    reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(invented.ok, false);
  assert.match(JSON.stringify(invented.issues), /outside the current run/);
});

test("passing QA tier is derived from the routed Dev task size", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-session-tier", sourceDir: repo.root });
  session.task.size = "M";
  const { reportPath } = writePassingReport(session, repo.head());
  assert.equal(
    checkQaReport({
      session,
      reportPath,
      expectedCommit: repo.head(),
      requirePassing: true,
      qaCandidate: "required",
    }).ok,
    true
  );

  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  report.tier = "quick";
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const weakened = checkQaReport({
    session,
    reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(weakened.ok, false);
  assert.match(JSON.stringify(weakened.issues), /must equal full for session task size M/);

  session.task.size = "S";
  report.tier = "focused";
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  assert.equal(
    checkQaReport({
      session,
      reportPath,
      expectedCommit: repo.head(),
      requirePassing: true,
      qaCandidate: "required",
    }).ok,
    true
  );
});

test("UI-impact QA requires current browser evidence for design context or routed risk", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-ui-browser", sourceDir: repo.root });
  session.task.design_context = { ui_impact: true, critical_states: ["empty dashboard"] };
  let written = writePassingReport(session, repo.head());
  let checked = checkQaReport({
    session,
    reportPath: written.reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /browser evidence receipt|browser receipt/);

  written = writePassingReport(session, repo.head(), {
    kind: "browser",
    command: "playwright test dashboard acceptance flow",
  });
  checked = checkQaReport({
    session,
    reportPath: written.reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(checked.ok, true, JSON.stringify(checked.issues));

  session.task.design_context = null;
  session.task.risk.ui = 1;
  writePassingReport(session, repo.head());
  checked = checkQaReport({
    session,
    reportPath: written.reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /browser evidence receipt/);
});

test("mobile UI receipts accept the executed Maestro driver without weakening evidence checks", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-maestro", sourceDir: repo.root });
  session.task.risk.ui = 1;
  for (const command of [
    "JAVA_HOME=/opt/java maestro --device simulator-id test actions.yaml",
    "maestro --device simulator-id hierarchy",
  ]) {
    const written = writePassingReport(session, repo.head(), { kind: "browser", command });
    const report = JSON.parse(fs.readFileSync(written.reportPath, "utf8"));
    report.platform = "mobile";
    fs.writeFileSync(written.reportPath, JSON.stringify(report));
    const checked = checkQaReport({
      session,
      reportPath: written.reportPath,
      expectedCommit: repo.head(),
      requirePassing: true,
      qaCandidate: "required",
    });
    assert.equal(checked.ok, true, JSON.stringify(checked.issues));
    fs.appendFileSync(written.outputPath, " ");
    assert.equal(
      checkQaReport({
        session,
        reportPath: written.reportPath,
        expectedCommit: repo.head(),
        requirePassing: true,
        qaCandidate: "required",
      }).ok,
      false
    );
  }
  const report = passingReport(SHA_A, undefined, {
    kind: "browser",
    command: "node qa-runner.cjs",
  });
  report.platform = "mobile";
  assert.ok(
    validateQaReport(report, { expectedCommit: SHA_A, requirePassing: true }).some((issue) =>
      /automation driver/.test(issue.message)
    )
  );
});

test("optional browser screenshots are dimension- and hash-bound to their receipt", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-screenshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "screenshot-proof", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);
  const screenshotPath = path.join(path.dirname(reportPath), "evidence", "dashboard.png");
  const screenshot = testPng();
  fs.writeFileSync(screenshotPath, screenshot);
  const report = passingReport(SHA_A, outputPath);
  report.receipts[0].screenshot_ids = ["dashboard-primary"];
  report.screenshots = [
    {
      id: "dashboard-primary",
      run: 1,
      commit: SHA_A,
      path: screenshotPath,
      sha256: digest(screenshot),
      bytes: screenshot.length,
      width: 10,
      height: 10,
    },
  ];
  report.findings = [
    finding({
      id: "qa-dashboard-overlap",
      category: "visual",
      evidence: {
        type: "visual",
        probe: "open the dashboard action menu",
        observed: "the menu overlaps the primary action",
        expected: "the menu leaves the primary action visible",
        screenshot: screenshotPath,
      },
    }),
  ];
  report.finding_counts.medium = 1;
  report.category_breakdown = categoryRows({ visual: 92 });
  report.health_score = 99;
  report.runs[0].health_score = 99;
  report.runs[0].finding_ids = ["qa-dashboard-overlap"];
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  assert.equal(
    checkQaReport({ session, reportPath, expectedCommit: SHA_A, requirePassing: true }).ok,
    true
  );

  report.screenshots[0].width = 11;
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const mismatched = checkQaReport({
    session,
    reportPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });
  assert.equal(mismatched.ok, false);
  assert.match(JSON.stringify(mismatched.issues), /dimensions do not match/);
});

test("retained screenshots reject an aggregate decoded PNG budget before further inflation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-png-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = { slug: "screenshot-budget", source: { repo_root: root } };
  const { reportPath, outputPath } = writePassingReport(session, SHA_A);
  const width = 8_000;
  const height = 4_000;
  const decodedBytesPerScreenshot = BigInt((width * 4 + 1) * height);
  assert.ok(decodedBytesPerScreenshot < 128n * 1024n * 1024n);
  assert.ok(decodedBytesPerScreenshot * 4n < BigInt(MAX_QA_SCREENSHOT_DECODED_BYTES_TOTAL));
  assert.ok(decodedBytesPerScreenshot * 5n > BigInt(MAX_QA_SCREENSHOT_DECODED_BYTES_TOTAL));

  const screenshot = testPngWithDeclaredDimensions(width, height);
  const report = passingReport(SHA_A, outputPath);
  for (let index = 1; index <= 5; index += 1) {
    const id = `large-capture-${index}`;
    const screenshotPath = path.join(path.dirname(reportPath), "evidence", `${id}.png`);
    fs.writeFileSync(screenshotPath, screenshot);
    report.receipts[0].screenshot_ids.push(id);
    report.screenshots.push({
      id,
      run: 1,
      commit: SHA_A,
      path: screenshotPath,
      sha256: digest(screenshot),
      bytes: screenshot.length,
      width,
      height,
    });
  }
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  const checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: SHA_A,
    requirePassing: true,
  });

  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /cumulative decoded bytes/);
  assert.equal(
    checked.issues.filter((entry) => /must be a strict PNG screenshot/.test(entry.message)).length,
    4,
    "strict decode must run for four in-budget images and skip the rejected fifth image"
  );
});

test("screenshots have one run-and-commit owner and a per-run rather than global cap", () => {
  const report = twoRunScreenshotReport(15, 15);
  assert.deepEqual(
    validateQaReport(report, { expectedCommit: report.commit, requirePassing: true }),
    []
  );

  const tooManyInRunOne = structuredClone(report);
  const movedId = tooManyInRunOne.receipts[1].screenshot_ids.shift();
  tooManyInRunOne.receipts[0].screenshot_ids.push(movedId);
  const moved = tooManyInRunOne.screenshots.find((screenshot) => screenshot.id === movedId);
  moved.run = 1;
  moved.commit = tooManyInRunOne.runs[0].commit;
  let messages = validateQaReport(tooManyInRunOne, {
    expectedCommit: tooManyInRunOne.commit,
    requirePassing: true,
  }).map((entry) => entry.message);
  assert.ok(
    messages.some((message) => /run 1 must contain no more than 15 screenshots/.test(message))
  );

  const crossRun = structuredClone(report);
  crossRun.screenshots[0].run = 2;
  crossRun.screenshots[0].commit = crossRun.runs[1].commit;
  messages = validateQaReport(crossRun, {
    expectedCommit: crossRun.commit,
    requirePassing: true,
  }).map((entry) => entry.message);
  assert.ok(messages.some((message) => /must identify run 1/.test(message)));

  const twiceOwned = structuredClone(report);
  twiceOwned.receipts[1].screenshot_ids.pop();
  twiceOwned.receipts[1].screenshot_ids.push(twiceOwned.screenshots[0].id);
  messages = validateQaReport(twiceOwned, {
    expectedCommit: twiceOwned.commit,
    requirePassing: true,
  }).map((entry) => entry.message);
  assert.ok(messages.some((message) => /bound to exactly one receipt/.test(message)));
});

test("QA phase attempts retain their exact runs across intermediary recertifications", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "interleaved-qa", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const { reportPath } = writePassingReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), reportPath));

  writeReverifiedReport(session, repo.head());
  session = recertifyEvidence(session, ["qa"], repo.head(), {
    qa: [recertificationRecord(reportPath)],
  });
  fs.appendFileSync(path.join(repo.root, "README.md"), "corrected workflow\n");
  execFileSync("git", ["commit", "-am", "corrected workflow"], { cwd: repo.root });
  session.phase = "qa";
  session.phase_attempt = 2;
  writeReverifiedReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), reportPath));
  const check = (candidate) =>
    checkQaReport({ session: candidate, reportPath, expectedCommit: repo.head() });
  assert.deepEqual(check(session).issues, []);
  const attempts = session.attempts.filter((attempt) => attempt.phase === "qa");
  assert.deepEqual(
    attempts.map((attempt) => attempt.qa_run.run),
    [1, 3]
  );
  assert.equal(attempts[1].qa_run.report_sha256, digest(fs.readFileSync(reportPath)));

  const legacy = structuredClone(session);
  for (const attempt of legacy.attempts) delete attempt.qa_run;
  assert.deepEqual(check(legacy).issues, []);

  writeReverifiedReport(session, repo.head());
  session = recertifyEvidence(session, ["qa"], repo.head(), {
    qa: [recertificationRecord(reportPath)],
  });
  assert.deepEqual(check(session).issues, []);
  session.phase = "qa";
  session.phase_attempt = 3;
  writeReverifiedReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), reportPath));
  assert.deepEqual(check(session).issues, []);
  const archived = structuredClone(session);
  delete archived.evidence.qa.qa_run_anchors;
  delete archived.evidence.qa.qa_run_count;
  const restored = anchorQaHistory(archived, repo.head(), [historyAnchorRecord(reportPath)]);
  assert.deepEqual(restored.evidence.qa.qa_run_anchors, session.evidence.qa.qa_run_anchors);
  const corrupted = (mutate) => {
    const candidate = structuredClone(session);
    mutate(candidate.attempts.filter((attempt) => attempt.phase === "qa"));
    assert.equal(check(candidate).ok, false);
  };
  corrupted((rows) => {
    rows[2].qa_run = rows[1].qa_run;
  });
  corrupted((rows) => {
    [rows[1].qa_run, rows[2].qa_run] = [rows[2].qa_run, rows[1].qa_run];
  });
  corrupted((rows) => {
    rows[2].qa_run.report_sha256 = "0".repeat(64);
  });
  corrupted((rows) => {
    delete rows[2].qa_run;
  });
  corrupted((rows) => {
    for (const row of rows) delete row.qa_run;
  });
  corrupted((rows) => {
    rows[2].qa_run.run = 6;
  });
  corrupted((rows) => {
    rows[2].status = "failed";
  });
});

test("Dev QA phase and later recertification require the bound report artifact", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-bound", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const { reportPath } = writePassingReport(session, repo.head());

  const result = phaseResult(session, repo.head(), reportPath);
  assert.deepEqual(validateResult(session, result), []);
  const nullCommand = phaseResult(session, repo.head(), reportPath);
  nullCommand.evidence[0].command = null;
  assert.ok(
    validateResult(session, nullCommand).some((entry) =>
      /executed qa-report-check command/.test(entry.message)
    )
  );
  assert.ok(
    validateResult(session, phaseResult(session, repo.head(), null)).some((entry) =>
      /absolute report artifact path/.test(entry.message)
    )
  );
  session = recordResult(session, result);
  assert.equal(session.evidence.qa.qa_run_anchors.length, 1);

  fs.appendFileSync(path.join(repo.root, "README.md"), "final review fix\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "review fix"], { cwd: repo.root });
  const finalCommit = repo.head();
  const stale = recertificationRecord(reportPath);
  assert.throws(
    () => recertifyEvidence(session, ["qa"], finalCommit, { qa: [stale] }),
    /must equal current result commit/
  );

  writeReverifiedReport(session, finalCommit);
  const missingCandidateFlag = recertificationRecord(reportPath);
  missingCandidateFlag.command = "node scripts/qa-report-check.js";
  assert.throws(
    () => recertifyEvidence(session, ["qa"], finalCommit, { qa: [missingCandidateFlag] }),
    /must record --qa-candidate validation/
  );
  let recertified = recertifyEvidence(session, ["qa"], finalCommit, { qa: [stale] });
  assert.equal(recertified.evidence.qa.verified_commit, finalCommit);
  assert.equal(recertified.evidence.qa.verification_records[0].artifact, reportPath);
  assert.equal(recertified.evidence.qa.qa_run_count, 2);
  assert.equal(recertified.evidence.qa.qa_run_anchors.length, 2);
  assert.throws(
    () => recertifyEvidence(recertified, ["qa"], finalCommit, { qa: [stale] }),
    /exactly 3 runs: one per runner-recorded QA run plus the current candidate/
  );
  const unanchoredVerified = structuredClone(recertified);
  delete unanchoredVerified.evidence.qa.qa_run_count;
  delete unanchoredVerified.evidence.qa.qa_run_anchors;
  assert.throws(
    () => recertifyEvidence(unanchoredVerified, ["qa"], finalCommit, { qa: [stale] }),
    /without immutable run anchors/
  );
  const recovered = anchorQaHistory(unanchoredVerified, finalCommit, [
    historyAnchorRecord(reportPath),
  ]);
  assert.equal(recovered.evidence.qa.qa_run_count, 2);
  assert.equal(recovered.evidence.qa.qa_run_anchors.length, 2);
  recertified = recovered;

  fs.appendFileSync(path.join(repo.root, "README.md"), "second review fix\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "second review fix"], { cwd: repo.root });
  const secondCommit = repo.head();
  writeReverifiedReport(recertified, secondCommit);
  recertified = recertifyEvidence(recertified, ["qa"], secondCommit, { qa: [stale] });
  assert.equal(recertified.evidence.qa.qa_run_count, 3);

  for (const message of ["unrecorded review fix one\n", "unrecorded review fix two\n"]) {
    fs.appendFileSync(path.join(repo.root, "README.md"), message);
    execFileSync("git", ["add", "README.md"], { cwd: repo.root });
    execFileSync("git", ["commit", "-m", message.trim()], { cwd: repo.root });
    writeReverifiedReport(recertified, repo.head());
  }
  assert.throws(
    () => recertifyEvidence(recertified, ["qa"], repo.head(), { qa: [stale] }),
    /exactly 4 runs: one per runner-recorded QA run plus the current candidate/
  );
});

test("design reopen retains an ancestor failure as history without granting a gate", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const director = require("./helpers/design-director-fixture");
  let session = createSession({ slug: "qa-reopen-history", sourceDir: repo.root });
  session.task.acceptance_criteria = ["The approved workflow completes"];
  session.phase = "design-critique";
  session.routing.required_phases = ["design-critique", "qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const approve = (runId) => {
    const report = director.write(
      repo.root,
      1,
      director.approval({
        session_run_id: session.run_id,
        run_id: runId,
        commit: repo.head(),
      }),
      session.slug
    );
    const result = phaseResult(session, repo.head(), report.absolutePath);
    result.phase = "design-critique";
    result.evidence[0].kind = "review";
    result.evidence[0].command = "node scripts/design-director-check.js";
    session = recordResult(session, result);
  };
  approve("initial");
  const { reportPath } = writePassingReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), reportPath));
  // Five immutable predecessors, as in the interrupted real lifecycle.
  for (let run = 2; run <= 5; run++) {
    writeReverifiedReport(session, repo.head());
    session = recertifyEvidence(session, ["qa"], repo.head(), {
      qa: [recertificationRecord(reportPath)],
    });
  }
  const commit = (message) => {
    fs.appendFileSync(path.join(repo.root, "README.md"), `${message}\n`);
    execFileSync("git", ["add", "README.md"], { cwd: repo.root });
    execFileSync("git", ["commit", "-m", message], { cwd: repo.root });
    return repo.head();
  };
  const failingCommit = commit("regression found during design recovery");
  const sessionPath = path.join(repo.root, ".pm/dev-sessions", session.slug, "session.json");
  writeSession(sessionPath, session);
  const cli = path.resolve(__dirname, "../scripts/dev-session.js");
  const reopened = spawnSync(
    process.execPath,
    [
      cli,
      "reopen-design",
      "--session",
      sessionPath,
      "--commit",
      failingCommit,
      "--reason",
      "Recheck changed UI",
    ],
    { cwd: repo.root, encoding: "utf8" }
  );
  assert.equal(reopened.status, 0, reopened.stderr);
  session = JSON.parse(fs.readFileSync(sessionPath));
  assert.equal(session.phase, "design-critique");
  assert.equal(session.evidence.qa.commit, null);
  writeReverifiedReport(session, failingCommit);
  const passingBytes = fs.readFileSync(reportPath);
  // Restore QA5 before finalizing the genuine failed QA6 candidate.
  fs.copyFileSync(JSON.parse(passingBytes).runs[5].previous_report.path, reportPath);
  writeFailingReverifiedReport(session, failingCommit);
  const bytes = fs.readFileSync(reportPath);
  const record = nonPassingCandidateRecord(reportPath);
  assert.equal(
    checkQaReport({
      session,
      reportPath,
      expectedCommit: failingCommit,
      requirePassing: false,
      qaCandidate: "required",
    }).ok,
    true
  );
  const duringDesign = recordNonPassingQaCandidate(session, "failed", failingCommit, [record]);
  assert.equal(duringDesign.phase, "design-critique");
  assert.equal(duringDesign.evidence.qa.qa_run_count, 6);
  commit("visible identity fix");
  approve("reopened");
  assert.equal(session.phase, "qa");
  const before = structuredClone(session);
  for (const status of ["failed", "blocked"]) {
    const incomplete = JSON.parse(status === "failed" ? bytes : passingBytes);
    for (const rows of Object.values(incomplete.coverage)) {
      for (const row of rows) row.assertion_ids = [];
    }
    if (status === "blocked") {
      incomplete.receipts = incomplete.receipts.filter((receipt) => receipt.run < 6);
      incomplete.runs.at(-1).receipt_ids = [];
      for (const entry of [incomplete, incomplete.runs.at(-1)]) {
        entry.verdict = "blocked";
        entry.assertions = { passed: 0, total: 0 };
      }
    }
    const incompleteBytes = Buffer.from(JSON.stringify(incomplete));
    fs.writeFileSync(reportPath, incompleteBytes);
    const candidateCheck = checkQaReport({
      session,
      reportPath,
      expectedCommit: failingCommit,
      requirePassing: false,
      qaCandidate: "required",
    });
    assert.equal(candidateCheck.ok, true, JSON.stringify(candidateCheck.issues));
    const retained = recordNonPassingQaCandidate(session, status, failingCommit, [record]);
    const expectedRetained = structuredClone(before);
    expectedRetained.evidence.qa.qa_run_count = 6;
    expectedRetained.evidence.qa.qa_run_anchors = retained.evidence.qa.qa_run_anchors;
    expectedRetained.updated_at = retained.updated_at;
    assert.deepEqual(retained, expectedRetained);
    assert.equal(retained.evidence.qa.qa_run_anchors[5].report_sha256, digest(incompleteBytes));
    assert.deepEqual(fs.readFileSync(reportPath), incompleteBytes);
  }
  fs.writeFileSync(reportPath, passingBytes);
  assert.throws(
    () => recordNonPassingQaCandidate(session, "failed", failingCommit, [record]),
    /contradicts failed/
  );
  fs.writeFileSync(reportPath, bytes);
  const result = phaseResult(session, failingCommit, reportPath);
  result.status = "failed";
  result.evidence = [record];
  assert.ok(validateResult(session, result).some((e) => /is stale/.test(e.message)));
  writeSession(sessionPath, session);
  const evidencePath = path.join(path.dirname(sessionPath), "history-evidence.json");
  fs.writeFileSync(evidencePath, JSON.stringify({ qa: [record] }));
  const cliResult = spawnSync(
    process.execPath,
    [
      cli,
      "record-qa-nonpassing",
      "--session",
      sessionPath,
      "--status",
      "failed",
      "--commit",
      failingCommit,
      "--evidence",
      evidencePath,
    ],
    { cwd: repo.root, encoding: "utf8" }
  );
  assert.equal(cliResult.status, 0, cliResult.stderr);
  const recovered = JSON.parse(fs.readFileSync(sessionPath));
  const expected = structuredClone(before);
  expected.evidence.qa.qa_run_count = 6;
  expected.evidence.qa.qa_run_anchors = recovered.evidence.qa.qa_run_anchors;
  expected.updated_at = recovered.updated_at;
  assert.deepEqual(recovered, expected);
  assert.deepEqual(
    recovered.evidence.qa.qa_run_anchors.slice(0, 5),
    before.evidence.qa.qa_run_anchors
  );
  assert.equal(recovered.evidence.qa.qa_run_anchors[5].report_sha256, digest(bytes));
  assert.deepEqual(fs.readFileSync(reportPath), bytes);
  assert.throws(
    () => recordNonPassingQaCandidate(recovered, "failed", failingCommit, [record]),
    /exactly 7 runs/
  );
  assert.throws(
    () => recordNonPassingQaCandidate(session, "failed", "a".repeat(40), [record]),
    /not reachable/
  );
  const noReopen = structuredClone(session);
  noReopen.history = noReopen.history.filter((h) => h.next_phase !== "design-critique");
  assert.throws(
    () => recordNonPassingQaCandidate(noReopen, "failed", failingCommit, [record]),
    /post-QA/
  );
  const changedScope = structuredClone(session);
  changedScope.task.acceptance_criteria = ["Different approved requirement"];
  assert.throws(
    () => recordNonPassingQaCandidate(changedScope, "failed", failingCommit, [record]),
    /coverage/
  );
  fs.writeFileSync(reportPath, "{}");
  assert.throws(
    () => recordNonPassingQaCandidate(session, "failed", failingCommit, [record]),
    /invalid/
  );
  fs.writeFileSync(reportPath, bytes);
  const priorPath = JSON.parse(bytes).runs[5].previous_report.path;
  const priorBytes = fs.readFileSync(priorPath);
  fs.appendFileSync(priorPath, " ");
  assert.throws(
    () => recordNonPassingQaCandidate(session, "failed", failingCommit, [record]),
    /invalid/
  );
  fs.writeFileSync(priorPath, priorBytes);
  const gate = spawnSync(
    process.execPath,
    [cli, "gate", "--session", sessionPath, "--name", "qa"],
    { cwd: repo.root, encoding: "utf8" }
  );
  assert.notEqual(gate.status, 0, "history append must not grant the current QA gate");
  const stalePostQa = structuredClone(before);
  stalePostQa.phase = "review";
  stalePostQa.evidence.qa.commit = before.evidence.qa.qa_run_anchors[0].commit;
  assert.throws(
    () => recordNonPassingQaCandidate(stalePostQa, "failed", failingCommit, [record]),
    /is stale/
  );
  writeFixedCandidateReport(recovered, repo.head());
  const fixedReport = JSON.parse(fs.readFileSync(reportPath));
  fixedReport.coverage.acceptance_criteria[0].assertion_ids = ["fixed-1"];
  fixedReport.runs.at(-1).recovery = recoveryDiagnosis({
    evidence_receipt_ids: ["qa-run-6-tests"],
    observed: "QA6 retained the failing regression assertion",
    cause: "Visible identity was lost during the earlier change",
    change: "Restore the full visible identity within approved scope",
    next_check: "Check the restored identity and adjacent acceptance assertions",
  });
  fs.writeFileSync(reportPath, JSON.stringify(fixedReport));
  const completed = recordResult(recovered, phaseResult(recovered, repo.head(), reportPath));
  assert.equal(completed.evidence.qa.qa_run_count, 7);
  assert.equal(completed.evidence.qa.commit, repo.head());
  assert.equal(completed.phase, "review");
});

test("post-QA non-passing candidates advance only the history anchor before a fixed candidate recertifies", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-post-phase-recovery", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const initial = writePassingReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), initial.reportPath));
  assert.equal(session.evidence.qa.qa_run_count, 1);

  fs.appendFileSync(path.join(repo.root, "README.md"), "post-QA regression\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "post-QA regression"], { cwd: repo.root });
  const failingCommit = repo.head();
  writeFailingReverifiedReport(session, failingCommit);
  const failingRecord = nonPassingCandidateRecord(initial.reportPath);

  const beforeRecovery = structuredClone(session);
  assert.throws(
    () => recordNonPassingQaCandidate(session, "passed", failingCommit, [failingRecord]),
    /requires failed or blocked status/
  );
  const missingCandidateFlag = structuredClone(failingRecord);
  missingCandidateFlag.command = "node scripts/qa-report-check.js --allow-nonpassing";
  assert.throws(
    () => recordNonPassingQaCandidate(session, "failed", failingCommit, [missingCandidateFlag]),
    /must record --qa-candidate validation/
  );
  const missingNonPassingFlag = structuredClone(failingRecord);
  missingNonPassingFlag.command = "node scripts/qa-report-check.js --qa-candidate";
  assert.throws(
    () => recordNonPassingQaCandidate(session, "failed", failingCommit, [missingNonPassingFlag]),
    /must record --allow-nonpassing validation/
  );
  const stillInQa = structuredClone(session);
  stillInQa.phase = "qa";
  assert.throws(
    () => recordNonPassingQaCandidate(stillInQa, "failed", failingCommit, [failingRecord]),
    /active post-QA phase/
  );

  const sessionPath = path.join(repo.root, ".pm", "dev-sessions", session.slug, "session.json");
  const evidencePath = path.join(path.dirname(sessionPath), "qa-nonpassing.json");
  writeSession(sessionPath, session);
  fs.writeFileSync(evidencePath, `${JSON.stringify({ qa: [failingRecord] }, null, 2)}\n`);
  const devSessionScript = path.join(__dirname, "..", "scripts", "dev-session.js");
  const cliArgs = [
    devSessionScript,
    "record-qa-nonpassing",
    "--session",
    sessionPath,
    "--status",
    "failed",
    "--commit",
    failingCommit,
    "--evidence",
    evidencePath,
    "--json",
  ];
  const closed = spawnSync(process.execPath, [...cliArgs, "--phases", "qa"], {
    encoding: "utf8",
  });
  assert.equal(closed.status, 2);
  assert.match(closed.stderr, /unexpected option for this command: --phases/);
  const recorded = spawnSync(process.execPath, cliArgs, { encoding: "utf8" });
  assert.equal(recorded.status, 0, recorded.stderr || recorded.stdout);
  session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  assert.equal(session.evidence.qa.qa_run_count, 2);
  const expectedRecovery = structuredClone(beforeRecovery);
  expectedRecovery.evidence.qa.qa_run_count = 2;
  expectedRecovery.evidence.qa.qa_run_anchors = session.evidence.qa.qa_run_anchors;
  expectedRecovery.updated_at = session.updated_at;
  assert.deepEqual(session, expectedRecovery);
  assert.throws(
    () => recordNonPassingQaCandidate(session, "failed", failingCommit, [failingRecord]),
    /exactly 3 runs/
  );

  const failedGateSession = structuredClone(session);
  failedGateSession.phase = "retro";
  failedGateSession.routing.required_phases = ["retro"];
  const retroAtFailure = retroResult(failedGateSession, failingCommit);
  assert.throws(() => recordResult(failedGateSession, retroAtFailure), /required gates: qa/);

  fs.appendFileSync(path.join(repo.root, "README.md"), "fix post-QA regression\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "fix post-QA regression"], { cwd: repo.root });
  const fixedCommit = repo.head();
  writeFixedCandidateReport(session, fixedCommit);
  const passingRecord = recertificationRecord(initial.reportPath);
  assert.throws(
    () => recertifyEvidence(beforeRecovery, ["qa"], fixedCommit, { qa: [passingRecord] }),
    /exactly 2 runs/
  );
  session = recertifyEvidence(session, ["qa"], fixedCommit, { qa: [passingRecord] });
  assert.equal(session.evidence.qa.qa_run_count, 3);
  assert.equal(session.evidence.qa.qa_run_anchors.length, 3);
  assert.equal(session.evidence.qa.verified_commit, fixedCommit);

  session.phase = "retro";
  session.routing.required_phases = ["retro"];
  const completed = recordResult(session, retroResult(session, fixedCommit));
  assert.equal(completed.status, "complete");
});

test("accepted post-QA run anchors reject same-index rewrites in current and later reports", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-post-phase-rewrite", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const initial = writePassingReport(session, repo.head());
  const initialBytes = fs.readFileSync(initial.reportPath);
  session = recordResult(session, phaseResult(session, repo.head(), initial.reportPath));

  writeFailingReverifiedReport(session, repo.head());
  session = recordNonPassingQaCandidate(session, "failed", repo.head(), [
    nonPassingCandidateRecord(initial.reportPath),
  ]);
  assert.equal(session.evidence.qa.qa_run_anchors[1].verdict, "fail");

  fs.writeFileSync(initial.reportPath, initialBytes);
  writeReverifiedReport(session, repo.head());
  let checked = checkQaReport({
    session,
    reportPath: initial.reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
  });
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /accepted QA run identity|accepted QA report bytes/);

  writeReverifiedReport(session, repo.head());
  checked = checkQaReport({
    session,
    reportPath: initial.reportPath,
    expectedCommit: repo.head(),
    requirePassing: true,
    qaCandidate: "required",
  });
  assert.equal(checked.ok, false);
  assert.match(JSON.stringify(checked.issues), /accepted QA run identity|accepted QA report bytes/);
});

test("final Dev completion does not grandfather legacy null QA evidence", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-final-gate", sourceDir: repo.root });
  session.phase = "retro";
  session.routing.required_phases = ["retro"];
  session.routing.required_gates = ["qa"];
  session.evidence.qa = {
    commit: repo.head(),
    records: [{ kind: "test", command: "legacy QA", exit_code: 0, artifact: null }],
    recorded_at: "2026-09-04T01:00:00.000Z",
  };
  const result = {
    ...phaseResult(session, repo.head(), null),
    phase: "retro",
    evidence: [{ kind: "retro", command: "retro", exit_code: 0, artifact: null }],
  };
  assert.throws(() => recordResult(session, result), /required gates: qa/);

  const { reportPath } = writePassingReport(session, repo.head());
  session.evidence.qa.records = [recertificationRecord(reportPath)];
  assert.equal(recordResult(session, result).status, "complete");
});

test("qa-report-check CLI validates the canonical session artifact", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-cli", sourceDir: repo.root });
  session.phase = "qa";
  const sessionPath = path.join(repo.root, ".pm", "dev-sessions", session.slug, "session.json");
  const { reportPath } = writePassingReport(session, repo.head());
  writeSession(sessionPath, session);
  const script = path.join(__dirname, "..", "scripts", "qa-report-check.js");

  const checked = spawnSync(
    process.execPath,
    [script, "--session", sessionPath, "--report", reportPath, "--commit", repo.head()],
    { encoding: "utf8" }
  );
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  assert.equal(JSON.parse(checked.stdout).ok, true);
});

test("qa-report-check CLI exposes a closed one-run recertification candidate mode", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-cli-candidate", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const initial = writePassingReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), initial.reportPath));

  fs.appendFileSync(path.join(repo.root, "README.md"), "candidate change\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "candidate change"], { cwd: repo.root });
  writeReverifiedReport(session, repo.head());

  const sessionPath = path.join(repo.root, ".pm", "dev-sessions", session.slug, "session.json");
  writeSession(sessionPath, session);
  const script = path.join(__dirname, "..", "scripts", "qa-report-check.js");
  const args = ["--session", sessionPath, "--report", initial.reportPath, "--commit", repo.head()];

  const ordinary = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  assert.equal(ordinary.status, 1);
  assert.match(ordinary.stdout, /must contain exactly 1 runs/);

  const candidate = spawnSync(process.execPath, [script, ...args, "--qa-candidate"], {
    encoding: "utf8",
  });
  assert.equal(candidate.status, 0, candidate.stderr || candidate.stdout);
  assert.equal(JSON.parse(candidate.stdout).run_count, 2);

  const duplicate = spawnSync(
    process.execPath,
    [script, ...args, "--qa-candidate", "--qa-candidate"],
    { encoding: "utf8" }
  );
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /duplicate argument --qa-candidate/);

  const unknown = spawnSync(process.execPath, [script, ...args, "--qa-candidates"], {
    encoding: "utf8",
  });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument --qa-candidates/);
});

test("runner-owned QA history anchoring recovers schema-v3 count-only sessions", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  let session = createSession({ slug: "qa-cli-history-anchor", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const initial = writePassingReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), initial.reportPath));

  fs.appendFileSync(path.join(repo.root, "README.md"), "legacy recertification\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "legacy recertification"], { cwd: repo.root });
  writeReverifiedReport(session, repo.head());
  session = recertifyEvidence(session, ["qa"], repo.head(), {
    qa: [recertificationRecord(initial.reportPath)],
  });
  const staleRecordedCommit = session.evidence.qa.commit;
  const staleVerifiedCommit = session.evidence.qa.verified_commit;

  fs.appendFileSync(path.join(repo.root, "README.md"), "legacy unaudited report head\n");
  execFileSync("git", ["add", "README.md"], { cwd: repo.root });
  execFileSync("git", ["commit", "-m", "legacy unaudited report head"], { cwd: repo.root });
  writeReverifiedReport(session, repo.head());
  session.evidence.qa.qa_run_count = 3;
  delete session.evidence.qa.qa_run_anchors;
  assert.notEqual(session.evidence.qa.commit, repo.head());
  assert.notEqual(session.evidence.qa.verified_commit, repo.head());

  const sessionPath = path.join(repo.root, ".pm", "dev-sessions", session.slug, "session.json");
  const evidencePath = path.join(path.dirname(sessionPath), "qa-history-anchor.json");
  writeSession(sessionPath, session);
  fs.writeFileSync(
    evidencePath,
    `${JSON.stringify({ qa: [historyAnchorRecord(initial.reportPath)] }, null, 2)}\n`
  );
  const qaScript = path.join(__dirname, "..", "scripts", "qa-report-check.js");
  const qaArgs = [
    qaScript,
    "--session",
    sessionPath,
    "--report",
    initial.reportPath,
    "--commit",
    repo.head(),
  ];
  const ordinary = spawnSync(process.execPath, qaArgs, { encoding: "utf8" });
  assert.equal(ordinary.status, 1);
  assert.match(ordinary.stdout, /must immutably bind every accepted QA run/);
  const audit = spawnSync(process.execPath, [...qaArgs, "--qa-history-anchor"], {
    encoding: "utf8",
  });
  assert.equal(audit.status, 0, audit.stderr || audit.stdout);
  assert.equal(JSON.parse(audit.stdout).run_count, 3);
  const unboundStoredGate = structuredClone(session);
  unboundStoredGate.evidence.qa.verified_commit = SHA_A;
  assert.throws(
    () =>
      anchorQaHistory(unboundStoredGate, repo.head(), [historyAnchorRecord(initial.reportPath)]),
    /commit must identify a passing run in the audited QA history/
  );

  const devSessionScript = path.join(__dirname, "..", "scripts", "dev-session.js");
  const beforeMigration = fs.readFileSync(sessionPath);
  const unexpectedOption = spawnSync(
    process.execPath,
    [
      devSessionScript,
      "anchor-qa-history",
      "--session",
      sessionPath,
      "--commit",
      repo.head(),
      "--evidence",
      evidencePath,
      "--phases",
      "qa",
    ],
    { encoding: "utf8" }
  );
  assert.equal(unexpectedOption.status, 2);
  assert.match(unexpectedOption.stderr, /unexpected option for this command: --phases/);
  assert.deepEqual(fs.readFileSync(sessionPath), beforeMigration);

  const wrongIdentity = spawnSync(
    process.execPath,
    [
      devSessionScript,
      "anchor-qa-history",
      "--session",
      sessionPath,
      "--commit",
      SHA_A,
      "--evidence",
      evidencePath,
    ],
    { encoding: "utf8" }
  );
  assert.equal(wrongIdentity.status, 3);
  assert.match(wrongIdentity.stderr, /current at the anchor commit|anchor commit is invalid/);
  assert.deepEqual(fs.readFileSync(sessionPath), beforeMigration);

  const oversizedEvidencePath = path.join(path.dirname(sessionPath), "oversized-anchor.json");
  fs.closeSync(fs.openSync(oversizedEvidencePath, "w"));
  fs.truncateSync(oversizedEvidencePath, 4 * 1024 * 1024 + 1);
  const oversizedEvidence = spawnSync(
    process.execPath,
    [
      devSessionScript,
      "anchor-qa-history",
      "--session",
      sessionPath,
      "--commit",
      repo.head(),
      "--evidence",
      oversizedEvidencePath,
    ],
    { encoding: "utf8" }
  );
  assert.equal(oversizedEvidence.status, 2);
  assert.match(oversizedEvidence.stderr, /input must be a bounded regular file/);
  assert.deepEqual(fs.readFileSync(sessionPath), beforeMigration);

  const anchored = spawnSync(
    process.execPath,
    [
      devSessionScript,
      "anchor-qa-history",
      "--session",
      sessionPath,
      "--commit",
      repo.head(),
      "--evidence",
      evidencePath,
      "--json",
    ],
    { encoding: "utf8" }
  );
  assert.equal(anchored.status, 0, anchored.stderr || anchored.stdout);
  session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  assert.equal(session.evidence.qa.qa_run_count, 3);
  assert.equal(session.evidence.qa.qa_run_anchors.length, 3);
  assert.equal(session.evidence.qa.commit, staleRecordedCommit);
  assert.equal(session.evidence.qa.verified_commit, staleVerifiedCommit);
  assert.notEqual(session.evidence.qa.verified_commit, repo.head());
  assert.equal(spawnSync(process.execPath, qaArgs, { encoding: "utf8" }).status, 0);
  const anchoredBytes = fs.readFileSync(sessionPath);
  const idempotent = spawnSync(
    process.execPath,
    [
      devSessionScript,
      "anchor-qa-history",
      "--session",
      sessionPath,
      "--commit",
      repo.head(),
      "--evidence",
      evidencePath,
      "--json",
    ],
    { encoding: "utf8" }
  );
  assert.equal(idempotent.status, 0, idempotent.stderr || idempotent.stdout);
  assert.deepEqual(fs.readFileSync(sessionPath), anchoredBytes);

  const mixedModes = spawnSync(
    process.execPath,
    [...qaArgs, "--qa-history-anchor", "--qa-candidate"],
    { encoding: "utf8" }
  );
  assert.equal(mixedModes.status, 2);
  assert.match(mixedModes.stderr, /mutually exclusive/);
});

test("qa-report-check CLI rejects an oversized session before allocating its contents", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-session-oversized-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionPath = path.join(root, "session.json");
  fs.closeSync(fs.openSync(sessionPath, "w"));
  fs.truncateSync(sessionPath, MAX_SESSION_BYTES + 1);
  const script = path.join(__dirname, "..", "scripts", "qa-report-check.js");

  const checked = spawnSync(
    process.execPath,
    [
      script,
      "--session",
      sessionPath,
      "--report",
      path.join(root, "report.json"),
      "--commit",
      SHA_A,
    ],
    { encoding: "utf8", timeout: 1_500 }
  );

  assert.notEqual(checked.error?.code, "ETIMEDOUT");
  assert.equal(checked.status, 2);
  assert.match(checked.stderr, /cannot read --session .*input must be a bounded regular file/);
});

test("qa-report-check CLI rejects a session FIFO without blocking", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX FIFO regression");
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-session-fifo-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionPath = path.join(root, "session.json");
  try {
    execFileSync("mkfifo", [sessionPath]);
  } catch {
    t.skip("mkfifo is unavailable");
    return;
  }
  const script = path.join(__dirname, "..", "scripts", "qa-report-check.js");

  const checked = spawnSync(
    process.execPath,
    [
      script,
      "--session",
      sessionPath,
      "--report",
      path.join(root, "report.json"),
      "--commit",
      SHA_A,
    ],
    { encoding: "utf8", timeout: 1_500 }
  );

  assert.notEqual(checked.error?.code, "ETIMEDOUT", "session FIFO validation must not block");
  assert.equal(checked.status, 2, checked.stderr || checked.stdout);
  assert.match(checked.stderr, /cannot read --session .*input must be a bounded regular file/);
});

function passingReport(commit, outputPath = "/tmp/qa/evidence/run-1.tap", options = {}) {
  const kind = options.kind || "deterministic";
  const command = options.command || QA_COMMAND;
  const output = qaOutput(commit, "qa-run-1-tests", 12, 0, { ...options, kind, command });
  return {
    schema_version: 2,
    commit,
    verdict: "pass",
    health_score: 100,
    tier: "full",
    platform: "web",
    assertions: { passed: 12, total: 12 },
    finding_counts: { critical: 0, high: 0, medium: 0, low: 0 },
    findings: [],
    category_breakdown: categoryRows(),
    coverage: { acceptance_criteria: [], critical_states: [] },
    receipts: [
      {
        id: "qa-run-1-tests",
        run: 1,
        kind,
        commit,
        command,
        exit_code: 0,
        assertions: { passed: 12, total: 12 },
        output: {
          path: outputPath,
          sha256: digest(output),
          bytes: output.length,
        },
        screenshot_ids: [],
      },
    ],
    screenshots: [],
    runs: [
      {
        run: 1,
        kind: "initial",
        commit,
        checked_at: "2026-09-04T01:00:00.000Z",
        verdict: "pass",
        health_score: 100,
        assertions: { passed: 12, total: 12 },
        finding_ids: [],
        receipt_ids: ["qa-run-1-tests"],
      },
    ],
  };
}

function writePassingReport(session, commit, options = {}) {
  const reportPath = expectedQaReportPath(session);
  const outputPath = path.join(path.dirname(reportPath), "evidence", "run-1.json");
  const output = qaOutput(commit, "qa-run-1-tests", 12, 0, options);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, output);
  const report = passingReport(commit, outputPath, options);
  report.coverage = coverageForSession(session);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return { reportPath, outputPath };
}

function writeFailingReport(session, commit, verdict = "fail") {
  const reportPath = expectedQaReportPath(session);
  const outputPath = path.join(path.dirname(reportPath), "evidence", "run-1.json");
  const options = { idPrefix: "prior", findingIds: ["qa-core-flow"] };
  const output = qaOutput(commit, "qa-run-1-tests", 12, 1, options);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, output);
  const report = passingReport(commit, outputPath, options);
  report.verdict = verdict;
  report.health_score = 96;
  report.assertions = { passed: 10, total: 12 };
  report.findings = [finding({ id: "qa-core-flow", severity: "high" })];
  report.finding_counts.high = 1;
  report.category_breakdown = categoryRows({ functional: 85 });
  report.coverage = coverageForSession(session);
  Object.assign(report.receipts[0], {
    exit_code: 1,
    assertions: { passed: 10, total: 12 },
    output: { path: outputPath, sha256: digest(output), bytes: output.length },
  });
  Object.assign(report.runs[0], {
    verdict,
    health_score: 96,
    assertions: { passed: 10, total: 12 },
    finding_ids: ["qa-core-flow"],
  });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return { reportPath, outputPath };
}

function writeFixedReverifiedReport(session, commit) {
  const reportPath = expectedQaReportPath(session);
  const previousBytes = fs.readFileSync(reportPath);
  const previous = JSON.parse(previousBytes);
  const evidenceRoot = path.join(path.dirname(reportPath), "evidence");
  const snapshotPath = path.join(evidenceRoot, "report-run-1.json");
  fs.writeFileSync(snapshotPath, previousBytes);
  const receiptId = "qa-run-2-tests";
  const outputPath = path.join(evidenceRoot, "run-2.json");
  const output = qaOutput(commit, receiptId, 12, 0, {
    idPrefix: "current",
    findingIds: ["qa-core-flow"],
  });
  fs.writeFileSync(outputPath, output);
  const report = structuredClone(previous);
  report.commit = commit;
  report.verdict = "pass";
  report.health_score = 100;
  report.assertions = { passed: 12, total: 12 };
  report.findings = report.findings.map((entry) => ({ ...entry, disposition: "fixed" }));
  report.finding_counts.high = 0;
  report.category_breakdown = categoryRows();
  report.coverage = coverageForSession(session);
  report.receipts.push({
    id: receiptId,
    run: 2,
    kind: "deterministic",
    commit,
    command: QA_COMMAND,
    exit_code: 0,
    assertions: { passed: 12, total: 12 },
    output: { path: outputPath, sha256: digest(output), bytes: output.length },
    screenshot_ids: [],
  });
  report.runs.push({
    run: 2,
    kind: "reverify",
    commit,
    checked_at: "2026-09-04T02:00:00.000Z",
    verdict: "pass",
    health_score: 100,
    assertions: { passed: 12, total: 12 },
    finding_ids: ["qa-core-flow"],
    receipt_ids: [receiptId],
    previous_verdict: "fail",
    previous_health_score: 96,
    fixed_finding_ids: ["qa-core-flow"],
    still_open_finding_ids: [],
    new_finding_ids: [],
    fixed_finding_evidence: [{ finding_id: "qa-core-flow", assertion_ids: ["current-1"] }],
    previous_report: {
      path: snapshotPath,
      sha256: digest(previousBytes),
      bytes: previousBytes.length,
    },
  });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return { reportPath, outputPath, snapshotPath };
}

function writeReverifiedReport(session, commit) {
  const reportPath = expectedQaReportPath(session);
  const previousBytes = fs.readFileSync(reportPath);
  const previous = JSON.parse(previousBytes);
  const run = previous.runs.length + 1;
  const evidenceRoot = path.join(path.dirname(reportPath), "evidence");
  const snapshotPath = path.join(evidenceRoot, `report-run-${run - 1}.json`);
  fs.writeFileSync(snapshotPath, previousBytes);
  const receiptId = `qa-run-${run}-tests`;
  const outputPath = path.join(evidenceRoot, `run-${run}.json`);
  const output = qaOutput(commit, receiptId);
  fs.writeFileSync(outputPath, output);
  const next = structuredClone(previous);
  next.commit = commit;
  next.verdict = "pass";
  next.health_score = 100;
  next.assertions = { passed: 12, total: 12 };
  next.coverage = coverageForSession(session);
  next.receipts.push({
    id: receiptId,
    run,
    kind: "deterministic",
    commit,
    command: QA_COMMAND,
    exit_code: 0,
    assertions: { passed: 12, total: 12 },
    output: { path: outputPath, sha256: digest(output), bytes: output.length },
    screenshot_ids: [],
  });
  next.runs.push({
    run,
    kind: "reverify",
    commit,
    checked_at: "2026-09-04T02:00:00.000Z",
    verdict: "pass",
    health_score: 100,
    assertions: { passed: 12, total: 12 },
    finding_ids: next.findings.map((finding) => finding.id),
    receipt_ids: [receiptId],
    previous_verdict: previous.verdict,
    previous_health_score: previous.health_score,
    fixed_finding_ids: [],
    still_open_finding_ids: previous.findings
      .filter((finding) => finding.disposition === "open")
      .map((finding) => finding.id),
    new_finding_ids: [],
    fixed_finding_evidence: [],
    previous_report: {
      path: snapshotPath,
      sha256: digest(previousBytes),
      bytes: previousBytes.length,
    },
  });
  fs.writeFileSync(reportPath, `${JSON.stringify(next, null, 2)}\n`);
  return { reportPath, outputPath, snapshotPath };
}

function writeFailingReverifiedReport(session, commit) {
  const reportPath = expectedQaReportPath(session);
  const previousBytes = fs.readFileSync(reportPath);
  const previous = JSON.parse(previousBytes);
  const run = previous.runs.length + 1;
  const evidenceRoot = path.join(path.dirname(reportPath), "evidence");
  const snapshotPath = path.join(evidenceRoot, `report-run-${run - 1}.json`);
  fs.writeFileSync(snapshotPath, previousBytes);
  const findingId = "qa-post-phase-regression";
  const receiptId = `qa-run-${run}-tests`;
  const outputPath = path.join(evidenceRoot, `run-${run}.json`);
  const output = qaOutput(commit, receiptId, 12, 1, {
    idPrefix: "regression",
    findingIds: [findingId],
  });
  fs.writeFileSync(outputPath, output);
  const next = structuredClone(previous);
  next.commit = commit;
  next.verdict = "fail";
  next.health_score = 96;
  next.assertions = { passed: 10, total: 12 };
  next.findings.push(finding({ id: findingId, severity: "high" }));
  next.finding_counts.high += 1;
  next.category_breakdown = categoryRows({ functional: 85 });
  next.coverage = coverageForSession(session);
  next.receipts.push({
    id: receiptId,
    run,
    kind: "deterministic",
    commit,
    command: QA_COMMAND,
    exit_code: 1,
    assertions: { passed: 10, total: 12 },
    output: { path: outputPath, sha256: digest(output), bytes: output.length },
    screenshot_ids: [],
  });
  next.runs.push({
    run,
    kind: "reverify",
    commit,
    checked_at: "2026-09-04T02:00:00.000Z",
    verdict: "fail",
    health_score: 96,
    assertions: { passed: 10, total: 12 },
    finding_ids: [findingId],
    receipt_ids: [receiptId],
    previous_verdict: previous.verdict,
    previous_health_score: previous.health_score,
    fixed_finding_ids: [],
    still_open_finding_ids: [],
    new_finding_ids: [findingId],
    fixed_finding_evidence: [],
    previous_report: {
      path: snapshotPath,
      sha256: digest(previousBytes),
      bytes: previousBytes.length,
    },
  });
  fs.writeFileSync(reportPath, `${JSON.stringify(next, null, 2)}\n`);
  return { reportPath, outputPath, snapshotPath };
}

function writeFixedCandidateReport(session, commit) {
  const reportPath = expectedQaReportPath(session);
  const previousBytes = fs.readFileSync(reportPath);
  const previous = JSON.parse(previousBytes);
  const run = previous.runs.length + 1;
  const evidenceRoot = path.join(path.dirname(reportPath), "evidence");
  const snapshotPath = path.join(evidenceRoot, `report-run-${run - 1}.json`);
  fs.writeFileSync(snapshotPath, previousBytes);
  const findingId = "qa-post-phase-regression";
  const receiptId = `qa-run-${run}-tests`;
  const outputPath = path.join(evidenceRoot, `run-${run}.json`);
  const output = qaOutput(commit, receiptId, 12, 0, {
    idPrefix: "fixed",
    findingIds: [findingId],
  });
  fs.writeFileSync(outputPath, output);
  const next = structuredClone(previous);
  next.commit = commit;
  next.verdict = "pass";
  next.health_score = 100;
  next.assertions = { passed: 12, total: 12 };
  next.findings = next.findings.map((entry) =>
    entry.id === findingId ? { ...entry, disposition: "fixed" } : entry
  );
  next.finding_counts.high -= 1;
  next.category_breakdown = categoryRows();
  next.coverage = coverageForSession(session);
  next.receipts.push({
    id: receiptId,
    run,
    kind: "deterministic",
    commit,
    command: QA_COMMAND,
    exit_code: 0,
    assertions: { passed: 12, total: 12 },
    output: { path: outputPath, sha256: digest(output), bytes: output.length },
    screenshot_ids: [],
  });
  next.runs.push({
    run,
    kind: "reverify",
    commit,
    checked_at: "2026-09-04T03:00:00.000Z",
    verdict: "pass",
    health_score: 100,
    assertions: { passed: 12, total: 12 },
    finding_ids: [findingId],
    receipt_ids: [receiptId],
    previous_verdict: previous.verdict,
    previous_health_score: previous.health_score,
    fixed_finding_ids: [findingId],
    still_open_finding_ids: [],
    new_finding_ids: [],
    fixed_finding_evidence: [{ finding_id: findingId, assertion_ids: ["fixed-1"] }],
    previous_report: {
      path: snapshotPath,
      sha256: digest(previousBytes),
      bytes: previousBytes.length,
    },
  });
  fs.writeFileSync(reportPath, `${JSON.stringify(next, null, 2)}\n`);
  return { reportPath, outputPath, snapshotPath };
}

function coverageForSession(session) {
  const assertionIds = ["acceptance-1"];
  const criticalStates = [];
  const seen = new Set();
  for (const context of [
    session.task?.design_context,
    ...(Array.isArray(session.task?.work_units)
      ? session.task.work_units.map((unit) => unit?.contract?.design_context)
      : []),
  ]) {
    for (const state of Array.isArray(context?.critical_states) ? context.critical_states : []) {
      if (!seen.has(state)) {
        seen.add(state);
        criticalStates.push(state);
      }
    }
  }
  const rows = (targets) =>
    targets.map((target, index) => ({ index, target, assertion_ids: assertionIds }));
  return {
    acceptance_criteria: rows(
      Array.isArray(session.task?.acceptance_criteria) ? session.task.acceptance_criteria : []
    ),
    critical_states: rows(criticalStates),
  };
}

function twoRunScreenshotReport(runOneCount, runTwoCount) {
  const SHA_B = "b".repeat(40);
  const report = passingReport(SHA_B, "/tmp/qa/evidence/run-2.json");
  report.receipts[0] = {
    ...report.receipts[0],
    id: "qa-run-1-browser",
    run: 1,
    kind: "browser",
    commit: SHA_A,
    command: "playwright test historical flow",
    assertions: { passed: 1, total: 1 },
    output: {
      path: "/tmp/qa/evidence/run-1.json",
      sha256: "c".repeat(64),
      bytes: 1024,
    },
    screenshot_ids: [],
  };
  report.receipts.push({
    id: "qa-run-2-browser",
    run: 2,
    kind: "browser",
    commit: SHA_B,
    command: "playwright test current flow",
    exit_code: 0,
    assertions: { passed: 1, total: 1 },
    output: {
      path: "/tmp/qa/evidence/run-2.json",
      sha256: "d".repeat(64),
      bytes: 1024,
    },
    screenshot_ids: [],
  });
  report.runs[0] = {
    ...report.runs[0],
    commit: SHA_A,
    assertions: { passed: 1, total: 1 },
    receipt_ids: ["qa-run-1-browser"],
  };
  report.runs.push({
    run: 2,
    kind: "reverify",
    commit: SHA_B,
    checked_at: "2026-09-04T02:00:00.000Z",
    verdict: "pass",
    health_score: 100,
    assertions: { passed: 1, total: 1 },
    finding_ids: [],
    receipt_ids: ["qa-run-2-browser"],
    previous_verdict: "pass",
    previous_health_score: 100,
    fixed_finding_ids: [],
    still_open_finding_ids: [],
    new_finding_ids: [],
    fixed_finding_evidence: [],
    previous_report: {
      path: "/tmp/qa/evidence/report-run-1.json",
      sha256: "e".repeat(64),
      bytes: 1024,
    },
  });
  report.assertions = { passed: 1, total: 1 };
  report.screenshots = [];
  for (const [run, count, commit, receipt] of [
    [1, runOneCount, SHA_A, report.receipts[0]],
    [2, runTwoCount, SHA_B, report.receipts[1]],
  ]) {
    for (let index = 1; index <= count; index += 1) {
      const id = `run-${run}-shot-${index}`;
      const screenshotPath = `/tmp/qa/evidence/${id}.png`;
      receipt.screenshot_ids.push(id);
      report.screenshots.push({
        id,
        run,
        commit,
        path: screenshotPath,
        sha256: "f".repeat(64),
        bytes: 1024,
        width: 10,
        height: 10,
      });
    }
  }
  return report;
}

function digest(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function testPng(width = 10, height = 10) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.alloc(1024, 0x61)),
    pngChunk("IDAT", zlib.deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function testPngWithDeclaredDimensions(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.alloc(1024, 0x61)),
    pngChunk("IDAT", zlib.deflateSync(Buffer.from([0]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngChunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  name.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return output;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function finding(overrides = {}) {
  return {
    id: "qa-finding",
    severity: "medium",
    category: "functional",
    summary: "The tested interaction does not reach its expected state",
    route: "/dashboard",
    evidence: {
      type: "assertion",
      probe: "submit action result",
      observed: "error state",
      expected: "success state",
      screenshot: null,
    },
    disposition: "open",
    ...overrides,
  };
}

function categoryRows(overrides = {}) {
  return ["console", "links", "visual", "functional", "ux", "performance", "accessibility"].map(
    (category) => ({ category, score: overrides[category] ?? 100 })
  );
}

function phaseResult(session, commit, artifact) {
  return {
    schema_version: 1,
    run_id: session.run_id,
    phase: "qa",
    attempt: session.phase_attempt,
    status: "passed",
    summary: "QA passed",
    commit,
    files_changed: [],
    evidence: [
      {
        kind: "test",
        command: "node scripts/qa-report-check.js",
        exit_code: 0,
        artifact,
      },
    ],
    blocker: null,
    runtime: { provider: "inline", model: "test", reasoning: "high", session_id: null },
  };
}

function recertificationRecord(reportPath) {
  return {
    kind: "test",
    command: "node scripts/qa-report-check.js --qa-candidate",
    exit_code: 0,
    artifact: reportPath,
  };
}

function nonPassingCandidateRecord(reportPath) {
  return {
    kind: "test",
    command: "node scripts/qa-report-check.js --qa-candidate --allow-nonpassing",
    exit_code: 0,
    artifact: reportPath,
  };
}

function historyAnchorRecord(reportPath) {
  return {
    kind: "test",
    command: "node scripts/qa-report-check.js --qa-history-anchor",
    exit_code: 0,
    artifact: reportPath,
  };
}

function retroResult(session, commit) {
  return {
    schema_version: 1,
    run_id: session.run_id,
    phase: "retro",
    attempt: session.phase_attempt,
    status: "passed",
    summary: "Retrospective complete",
    commit,
    files_changed: [],
    evidence: [{ kind: "retro", command: "retro", exit_code: 0, artifact: null }],
    blocker: null,
    runtime: { provider: "inline", model: "test", reasoning: "high", session_id: null },
  };
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-qa-report-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
  fs.writeFileSync(path.join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync("git", ["commit", "-m", "fixture"], { cwd: root });
  return {
    root,
    head() {
      return execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: root,
        encoding: "utf8",
      }).trim();
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function checkFirstQaRecovery(t, published) {
  const f = require("./helpers/qa-recovery-fixture").fixture(t, { versioned: true });
  if (published)
    fs.writeFileSync(
      f.transactionPath,
      JSON.stringify(require("./helpers/qa-recovery-fixture").publishedHistory(f, 1))
    );
  const recovered = f.run();
  assert.equal(recovered.status, 0, recovered.stderr);
  const session = JSON.parse(fs.readFileSync(f.sessionPath));
  const { reportPath } = writePassingReport(session, f.head);
  const report = JSON.parse(fs.readFileSync(reportPath));
  report.tier = "focused";
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const result = phaseResult(session, f.head, reportPath);
  assert.deepEqual(validateResult(session, result), []);
  const next = recordResult(session, result);
  assert.equal(next.phase, "review");
  assert.equal(next.phase_attempt, 2);
  assert.equal(next.evidence.qa.qa_run_count, 1);
  assert.equal(next.evidence.qa.qa_run_anchors.length, 1);
  assert.equal(next.evidence.review.commit, null);
  assert.equal(next.attempts[0].status, "passed");
  assert.equal(next.routing.qa_recovery.archive.sha256, session.routing.qa_recovery.archive.sha256);
  writeSession(f.sessionPath, next);
  const root = f.root;
  const reviewRoot = ".pm/dev-sessions/transport/review";
  const targetPath = `${reviewRoot}/runs/recovered-review/round-1/target.json`;
  const target = require("../scripts/review-target").buildReviewTarget({
    root,
    mode: "code-scan",
    runId: "recovered-review",
    maxWorkers: 1,
    outPath: targetPath,
    devSessionPath: f.sessionPath,
  });
  const write = (relative, value) => {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, JSON.stringify(value, null, 2) + "\n");
  };
  write(targetPath, target);
  const targetHash = digest(fs.readFileSync(path.join(root, targetPath)));
  const resultPaths = target.allocation.map((worker) => {
    const relative = `${reviewRoot}/runs/recovered-review/round-1/results/${worker.worker_id}.json`;
    write(relative, {
      schema_version: 1,
      run_id: target.run_id,
      review_round: 1,
      target: { path: targetPath, sha256: targetHash },
      source: target.source,
      worker_id: worker.worker_id,
      profile: worker.profile,
      runtime: worker.runtime,
      lenses: worker.lenses,
      verdicts: worker.lenses.map((lens) => ({
        lens,
        outcome: "clean",
        summary: "No actionable findings in the fixture change.",
      })),
      findings: [],
      checked_at: new Date().toISOString(),
    });
    return relative;
  });
  const reviewReportPath = `${reviewRoot}/report.json`;
  const review = require("../scripts/review-check").checkReview({
    root,
    targetPath,
    resultPaths,
    reportPath: reviewReportPath,
    writeReport: true,
  });
  assert.equal(review.ok, true, JSON.stringify(review.issues));
  const reviewResult = {
    ...result,
    phase: "review",
    attempt: 2,
    summary: "Fresh fixture Review",
    evidence: [
      {
        kind: "review",
        command: "node scripts/review-check.js --from-report",
        exit_code: 0,
        artifact: path.join(root, reviewReportPath),
      },
      {
        kind: "test",
        command: "node --test",
        exit_code: 0,
        artifact: path.join(root, "README.md"),
      },
    ],
  };
  const shipped = recordResult(next, reviewResult);
  assert.equal(shipped.phase, "ship");
  writeSession(f.sessionPath, shipped);
  const transaction = JSON.parse(fs.readFileSync(f.transactionPath));
  const { assertRecoveryDeliveryReady } = require("../scripts/lib/dev-qa-recovery");
  assert.throws(
    () => assertRecoveryDeliveryReady(shipped, transaction),
    /fresh qa release binding/
  );
  const { planGateWrite } = require("../scripts/lib/dev-gate-writer");
  for (const name of ["tdd", "qa", "review", "verification"]) {
    const plan = planGateWrite({ sessionPath: f.sessionPath, session: shipped, name });
    fs.writeFileSync(plan.manifestPath, JSON.stringify(plan.manifest, null, 2) + "\n");
  }
  for (const kind of ["qa", "review", "verification"])
    transaction.evidence[kind] = {
      commit: f.head,
      artifact: kind === "qa" ? reportPath : reviewReportPath,
      sha256: `sha256:${digest(fs.readFileSync(kind === "qa" ? reportPath : path.join(root, reviewReportPath)))}`,
      checked_at: new Date().toISOString(),
    };
  assert.doesNotThrow(() => assertRecoveryDeliveryReady(shipped, transaction));
  // Finish a real fixture journal, then let the remote base absorb the head.
  const {
    planEffect,
    beginEffect,
    reconcileEffect,
    attestPrBody,
  } = require("../scripts/lib/release-transaction-schema");
  const body = "Recovery fixture delivery";
  const bodyHash = `sha256:${digest(body)}`;
  let delivered = transaction;
  const finish = (effect, target, receipt) => {
    delivered = planEffect(delivered, { effect, target });
    delivered = beginEffect(delivered, {
      effect,
      actor: "root",
      authority: shipped.authority,
    }).transaction;
    delivered = reconcileEffect(delivered, {
      effect,
      outcome: "matched",
      receipt,
      observation: { target, receipt },
    }).transaction;
  };
  finish(
    "push",
    { remote: "origin", repository: "test/repo", branch: "fix/transport", commit: f.head },
    { remote_tip: f.head }
  );
  finish(
    "create-pr",
    {
      repository: "test/repo",
      head: "fix/transport",
      base: "main",
      commit: f.head,
      draft: false,
      body_sha256: bodyHash,
      ...(published ? { existing_pr_number: 1 } : {}),
    },
    { pr_number: 1, state: "OPEN", head_oid: f.head, draft: false, body_sha256: bodyHash }
  );
  if (published) {
    // The supported CLI may only observe this existing PR, even if the live PR
    // is absent/closed. It must never grant permission to create a replacement.
    fs.writeFileSync(path.join(root, ".pm/dev-sessions/transport/ship/pr-body.md"), body);
    const pending = structuredClone(delivered);
    pending.effects["create-pr"].status = "planned";
    pending.effects["create-pr"].attempts = [];
    pending.effects["create-pr"].verified_receipt = null;
    fs.writeFileSync(f.transactionPath, JSON.stringify(pending));
    const cli = (...args) =>
      spawnSync(
        process.execPath,
        [
          path.resolve(__dirname, "../scripts/release-transaction.js"),
          ...args,
          "--transaction",
          f.transactionPath,
          "--json",
        ],
        { cwd: root, encoding: "utf8" }
      );
    const unbound = structuredClone(pending);
    const unboundTarget = { ...unbound.effects["create-pr"].target };
    delete unboundTarget.existing_pr_number;
    delete unbound.effects["create-pr"];
    fs.writeFileSync(
      f.transactionPath,
      JSON.stringify(planEffect(unbound, { effect: "create-pr", target: unboundTarget }))
    );
    const unboundBytes = fs.readFileSync(f.transactionPath);
    const rejectedBegin = cli(
      "begin",
      "--session",
      f.sessionPath,
      "--effect",
      "create-pr",
      "--actor",
      "root"
    );
    assert.notEqual(rejectedBegin.status, 0);
    assert.match(rejectedBegin.stderr, /historical existing_pr_number/);
    assert.deepEqual(fs.readFileSync(f.transactionPath), unboundBytes);
    fs.writeFileSync(f.transactionPath, JSON.stringify(pending));
    const begin = cli(
      "begin",
      "--session",
      f.sessionPath,
      "--effect",
      "create-pr",
      "--actor",
      "root"
    );
    assert.equal(begin.status, 0, begin.stderr);
    assert.equal(JSON.parse(begin.stdout).decision, "observe-first");
    const before = fs.readFileSync(f.transactionPath);
    const observed = JSON.parse(before);
    assert.equal(observed.effects["create-pr"].attempts.at(-1).classification, "observation");
    const target = observed.effects["create-pr"].target;
    for (const receipt of [
      { pr_number: 2, state: "OPEN", head_oid: f.head, draft: false, body_sha256: bodyHash },
      { pr_number: 1, state: "CLOSED", head_oid: f.head, draft: false, body_sha256: bodyHash },
    ]) {
      const receiptPath = path.join(root, ".pm/dev-sessions/transport/ship/receipt.json");
      const observationPath = path.join(root, ".pm/dev-sessions/transport/ship/observation.json");
      fs.writeFileSync(receiptPath, JSON.stringify(receipt));
      fs.writeFileSync(observationPath, JSON.stringify({ target, receipt }));
      const rejected = cli(
        "reconcile",
        "--effect",
        "create-pr",
        "--outcome",
        "matched",
        "--receipt-file",
        receiptPath,
        "--observation-file",
        observationPath
      );
      assert.notEqual(rejected.status, 0);
      assert.deepEqual(fs.readFileSync(f.transactionPath), before);
    }
    const absentPath = path.join(root, ".pm/dev-sessions/transport/ship/absent.json");
    fs.writeFileSync(
      absentPath,
      JSON.stringify({ target, result: "exact historical PR not found" })
    );
    const absent = cli(
      "reconcile",
      "--effect",
      "create-pr",
      "--outcome",
      "absent",
      "--observation-file",
      absentPath
    );
    assert.equal(absent.status, 0, absent.stderr);
    const retry = cli(
      "begin",
      "--session",
      f.sessionPath,
      "--effect",
      "create-pr",
      "--actor",
      "root"
    );
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(JSON.parse(retry.stdout).decision, "observe-first");
    const receipt = delivered.effects["create-pr"].verified_receipt.receipt;
    const receiptPath = path.join(root, ".pm/dev-sessions/transport/ship/receipt.json");
    const observationPath = path.join(root, ".pm/dev-sessions/transport/ship/observation.json");
    fs.writeFileSync(receiptPath, JSON.stringify(receipt));
    fs.writeFileSync(observationPath, JSON.stringify({ target, receipt }));
    const matched = cli(
      "reconcile",
      "--effect",
      "create-pr",
      "--outcome",
      "matched",
      "--receipt-file",
      receiptPath,
      "--observation-file",
      observationPath
    );
    assert.equal(matched.status, 0, matched.stderr);
    delivered = JSON.parse(fs.readFileSync(f.transactionPath));
  }
  delivered = attestPrBody(delivered, {
    observation: {
      repository: "test/repo",
      pr_number: 1,
      state: "OPEN",
      head_oid: f.head,
      base: "main",
      draft: false,
      body,
      observed_at: new Date().toISOString(),
    },
  });
  finish(
    "merge",
    {
      repository: "test/repo",
      pr_number: 1,
      head_commit: f.head,
      base: "main",
      method: "merge",
      body_sha256: bodyHash,
    },
    { pr_number: 1, state: "MERGED", head_oid: f.head, merge_sha: f.head, body_sha256: bodyHash }
  );
  execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: root, stdio: "pipe" });
  delivered = planEffect(delivered, {
    effect: "place-main-tag",
    target: { remote: "origin", tag: "v1.0.1", merge_sha: f.head, base: "main" },
  });
  assert.doesNotThrow(() => assertRecoveryDeliveryReady(shipped, delivered, "place-main-tag"));
  const tagAttempt = beginEffect(delivered, {
    effect: "place-main-tag",
    actor: "root",
    authority: shipped.authority,
  });
  assert.equal(tagAttempt.decision, "execute");
  assert.doesNotThrow(() =>
    assertRecoveryDeliveryReady(shipped, tagAttempt.transaction, "place-main-tag")
  );
  assert.equal(
    beginEffect(tagAttempt.transaction, {
      effect: "place-main-tag",
      actor: "root",
      authority: shipped.authority,
    }).decision,
    "observe-first"
  );
  const beginTag = () =>
    spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, "../scripts/release-transaction.js"),
        "begin",
        "--transaction",
        f.transactionPath,
        "--session",
        f.sessionPath,
        "--effect",
        "place-main-tag",
        "--actor",
        "root",
        "--json",
      ],
      { cwd: root, encoding: "utf8" }
    );
  const persist = (value) =>
    fs.writeFileSync(f.transactionPath, JSON.stringify(value, null, 2) + "\n");
  const mustRejectWithoutWrite = () => {
    const before = fs.readFileSync(f.transactionPath);
    const rejected = beginTag();
    assert.notEqual(rejected.status, 0, rejected.stdout);
    assert.deepEqual(fs.readFileSync(f.transactionPath), before);
  };
  persist(delivered);
  const qaBytes = fs.readFileSync(reportPath);
  fs.appendFileSync(reportPath, " ");
  mustRejectWithoutWrite();
  fs.writeFileSync(reportPath, qaBytes);
  for (const mutate of [
    (tr) => {
      tr.source.push_url_sha256 = `sha256:${"0".repeat(64)}`;
    },
    (tr) => {
      tr.effects["place-main-tag"].target.tag = "v9.9.9";
    },
    (tr) => {
      tr.effects.merge.verified_receipt.receipt.head_oid = "0".repeat(40);
    },
    (tr) => {
      tr.source.base_branch = "other";
    },
  ]) {
    const invalid = structuredClone(delivered);
    mutate(invalid);
    persist(invalid);
    mustRejectWithoutWrite();
  }
  persist(delivered);
  const remotePath = execFileSync("git", ["remote", "get-url", "origin"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  execFileSync("git", [
    "--git-dir",
    remotePath,
    "update-ref",
    "refs/heads/main",
    target.source.base_commit,
  ]);
  mustRejectWithoutWrite();
  execFileSync("git", ["--git-dir", remotePath, "update-ref", "refs/heads/main", f.head]);
  const executed = beginTag();
  assert.equal(executed.status, 0, executed.stderr);
  assert.equal(JSON.parse(executed.stdout).decision, "execute");
  const attemptingBytes = fs.readFileSync(f.transactionPath);
  fs.appendFileSync(reportPath, " ");
  const observed = beginTag();
  assert.equal(observed.status, 0, observed.stderr);
  assert.equal(JSON.parse(observed.stdout).decision, "observe-first");
  assert.deepEqual(fs.readFileSync(f.transactionPath), attemptingBytes);
  fs.writeFileSync(reportPath, qaBytes);
  const bad = JSON.parse(fs.readFileSync(reportPath));
  bad.receipts[0].output.sha256 = "0".repeat(64);
  fs.writeFileSync(reportPath, JSON.stringify(bad));
  assert.throws(() => recordResult(session, result), /QA|qa|hash|digest/);
}

for (const published of [false, true])
  test(`first-QA recovery ${published ? "with historical publication " : ""}records real checked report history and continues Review attempts`, (t) =>
    checkFirstQaRecovery(t, published));

function restartableSession(repo) {
  let session = createSession({ slug: "qa-restart", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const { reportPath, outputPath } = writePassingReport(session, repo.head());
  session = recordResult(session, phaseResult(session, repo.head(), reportPath));
  const sessionPath = path.join(path.dirname(path.dirname(reportPath)), "session.json");
  writeSession(sessionPath, session);
  return { session, sessionPath, reportPath, outputPath };
}

test("restart-qa refuses intact QA history", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath } = restartableSession(repo);
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () => restartQa({ sessionPath, commit: repo.head(), reason: "testing an intact history" }),
    /QA history is intact/
  );
});

test("restart-qa archives damaged history and requires a complete new QA run", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { session, sessionPath, reportPath, outputPath } = restartableSession(repo);
  assert.equal(session.evidence.qa.qa_run_anchors.length, 1);
  // A later run overwrote this run's retained receipt.
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () => restartQa({ sessionPath, commit: "f".repeat(40), reason: "damaged" }),
    /must equal current HEAD/
  );
  const result = restartQa({
    sessionPath,
    commit: repo.head(),
    reason: "run-1 receipt was overwritten by a later run",
  });
  const restarted = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  assert.equal(restarted.phase, "qa");
  assert.equal(restarted.status, "active");
  assert.equal(restarted.evidence.qa, undefined);
  assert.equal(
    restarted.attempts.some((attempt) => attempt.phase === "qa"),
    false
  );
  assert.equal(restarted.routing.qa_restarts.length, 1);
  assert.deepEqual(restarted.routing.qa_restarts[0].archive, result.archive);
  const Ajv = require("ajv/dist/2020");
  const ajv = new Ajv({ strict: false });
  require("ajv-formats")(ajv);
  const validatePublished = ajv.compile(
    require("../skills/dev/references/dev-session.schema.json")
  );
  assert.equal(validatePublished(restarted), true, JSON.stringify(validatePublished.errors));
  assert.ok(result.integrity_issues.length > 0);
  // The damaged history is archived immutably with the original session.
  const root = repo.root;
  const manifestBytes = fs.readFileSync(path.join(root, result.archive.path));
  assert.equal(digest(manifestBytes), result.archive.sha256.slice(7));
  const manifest = JSON.parse(manifestBytes);
  assert.equal(JSON.parse(manifest.session).evidence.qa.qa_run_count, 1);
  assert.ok(manifest.files.some((file) => file.path === "qa/report.json"));
  assert.ok(
    fs.existsSync(
      path.join(path.dirname(path.join(root, result.archive.path)), "qa", "report.json")
    )
  );
  assert.equal(fs.existsSync(reportPath), false);
  // Nothing is granted: a fresh, complete passing run is required and records as run 1.
  const fresh = writePassingReport(restarted, repo.head());
  // A report that does not name this restart (e.g. copied back from before it) is refused.
  assert.throws(
    () => recordResult(restarted, phaseResult(restarted, repo.head(), fresh.reportPath)),
    /restart_archive_sha256/
  );
  const freshReport = JSON.parse(fs.readFileSync(fresh.reportPath, "utf8"));
  freshReport.restart_archive_sha256 = result.archive.sha256;
  fs.writeFileSync(fresh.reportPath, `${JSON.stringify(freshReport, null, 2)}\n`);
  const recorded = recordResult(restarted, phaseResult(restarted, repo.head(), fresh.reportPath));
  assert.equal(recorded.evidence.qa.qa_run_count, 1);
  assert.equal(recorded.routing.qa_restarts.length, 1);
});

test("restart-qa cannot discard an unresolved failing run", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { session, sessionPath, outputPath } = restartableSession(repo);
  session.evidence.qa.qa_run_anchors.at(-1).verdict = "fail";
  writeSession(sessionPath, session);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () => restartQa({ sessionPath, commit: repo.head(), reason: "damaged" }),
    /unresolved failing run/
  );
});

test("a receipt cannot be written under another run's evidence filename", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-run-names", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const reportPath = expectedQaReportPath(session);
  const outputPath = path.join(path.dirname(reportPath), "evidence", "run-2-tests.json");
  const output = qaOutput(repo.head(), "qa-run-1-tests", 12, 0);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, output);
  const report = passingReport(repo.head(), outputPath);
  report.coverage = coverageForSession(session);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const checked = checkQaReport({ session, reportPath, expectedCommit: repo.head() });
  assert.equal(checked.ok, false);
  assert.ok(
    checked.issues.some((entry) => /must belong to run 1/.test(entry.message)),
    JSON.stringify(checked.issues)
  );
});

test("the restart-qa CLI refuses intact history without changing the session", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath } = restartableSession(repo);
  const before = fs.readFileSync(sessionPath);
  const result = spawnSync(
    process.execPath,
    [
      path.join(__dirname, "..", "scripts", "dev-session.js"),
      "restart-qa",
      "--session",
      sessionPath,
      "--commit",
      repo.head(),
      "--reason",
      "testing",
    ],
    { cwd: repo.root, encoding: "utf8" }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /QA history is intact/);
  assert.deepEqual(fs.readFileSync(sessionPath), before);
});

test("restart-qa refuses a session with an open blocker instead of settling it", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { session, sessionPath, outputPath } = restartableSession(repo);
  session.status = "blocked";
  session.blockers.push({
    code: "product-decision",
    phase: session.phase,
    reason: "Which plan tier keeps the legacy limit?",
    recorded_at: session.updated_at,
  });
  writeSession(sessionPath, session);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () => restartQa({ sessionPath, commit: repo.head(), reason: "damaged" }),
    /open blockers/
  );
});

test("an interrupted restart resumes from its own archive and later tampering is detected", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const reason = "run-1 receipt was overwritten";
  const restart = require("../scripts/lib/dev-qa-restart");
  // Simulate a crash after the archive and manifest were written but before the session was saved.
  const before = fs.readFileSync(sessionPath);
  const first = restart.restartQa({ sessionPath, commit: repo.head(), reason });
  fs.writeFileSync(sessionPath, before);
  const qaArchive = path.join(repo.root, path.dirname(first.archive.path), "qa");
  const resumed = restart.restartQa({ sessionPath, commit: repo.head(), reason });
  assert.equal(resumed.resumed, true);
  assert.deepEqual(resumed.archive, first.archive);
  const restarted = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  assert.doesNotThrow(() => restart.assertQaRestartArchives(restarted));
  fs.appendFileSync(path.join(qaArchive, "report.json"), " ");
  assert.throws(() => restart.assertQaRestartArchives(restarted), /archive file changed/);
});

test("restart-qa refuses a live report that is not the latest accepted run", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, reportPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  // An unrecorded candidate replaced the accepted report.
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  report.verdict = "fail";
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () => restartQa({ sessionPath, commit: repo.head(), reason: "damaged" }),
    /latest accepted run/
  );
});

test("a restarted lineage cannot deliver before new QA and Review, and relocation checks archived files", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const restart = require("../scripts/lib/dev-qa-restart");
  const result = restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const restarted = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  assert.throws(
    () =>
      restart.assertQaRestartDeliveryReady(
        restarted,
        { release: { prepared_commit: repo.head() } },
        "push"
      ),
    /requires new QA and fresh Review at the prepared commit/
  );
  // Even with QA and Review present, evidence recorded before the restart or
  // at another commit cannot authorize delivery.
  const stale = structuredClone(restarted);
  stale.phase = "ship";
  stale.evidence.qa = {
    commit: repo.head(),
    records: [],
    recorded_at: "2020-01-01T00:00:00.000Z",
    qa_run_count: 1,
    qa_run_anchors: [
      { run: 1, commit: repo.head(), verdict: "pass", report_sha256: "c".repeat(64) },
    ],
  };
  stale.evidence.review = {
    commit: repo.head(),
    records: [],
    recorded_at: new Date().toISOString(),
  };
  assert.throws(
    () =>
      restart.assertQaRestartDeliveryReady(
        stale,
        { release: { prepared_commit: repo.head() } },
        "push"
      ),
    /prepared commit/
  );
  const activeDir = path.dirname(sessionPath);
  const archiveDir = path.join(path.dirname(activeDir), "completed", "qa-restart");
  const archivedReport = path.join(
    repo.root,
    path.dirname(result.archive.path),
    "qa",
    "report.json"
  );
  fs.appendFileSync(archivedReport, " ");
  assert.throws(
    () => restart.relocateQaRestarts(structuredClone(restarted), activeDir, archiveDir),
    /archive file changed/
  );
});

test("restart-qa replays idempotently and refuses while a delivery effect is attempting", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const restart = require("../scripts/lib/dev-qa-restart");
  const transactionPath = path.join(path.dirname(sessionPath), "ship", "release-transaction.json");
  fs.mkdirSync(path.dirname(transactionPath), { recursive: true });
  fs.writeFileSync(
    transactionPath,
    JSON.stringify({
      effects: { push: { status: "attempting", attempts: [{ status: "attempting" }] } },
    })
  );
  assert.throws(
    () => restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" }),
    /push is attempting/
  );
  fs.writeFileSync(transactionPath, JSON.stringify({ effects: {} }));
  const first = restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const replay = restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  assert.equal(replay.idempotent, true);
  assert.deepEqual(replay.archive, first.archive);
});

test("restart-qa refuses a validation failure with no drifted retained file", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { session, sessionPath } = restartableSession(repo);
  // Retained files are intact; only the anchored commit disagrees.
  session.evidence.qa.qa_run_anchors.at(-1).commit = "b".repeat(40);
  writeSession(sessionPath, session);
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () => restartQa({ sessionPath, commit: repo.head(), reason: "damaged" }),
    /without a drifted or missing retained file/
  );
});

test("restart-qa accepts real-world damage: a drifted receipt beside a started re-verification snapshot", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, reportPath, outputPath } = restartableSession(repo);
  // The next run snapshotted the accepted report, then wrote its own receipt
  // over this run's file (the CleanLog CLE-3591 failure).
  fs.copyFileSync(reportPath, path.join(path.dirname(outputPath), "report-run-1.json"));
  fs.writeFileSync(outputPath, JSON.stringify({ receipt_id: "qa-run-2-tests" }));
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  const result = restartQa({
    sessionPath,
    commit: repo.head(),
    reason: "run-1 receipt overwritten",
  });
  assert.ok(result.integrity_issues.some((entry) => entry.code === "retained-file-drift"));
  assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).phase, "qa");
});

test("restart-qa withdraws delivery evidence bound before the restart", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { session, sessionPath, outputPath } = restartableSession(repo);
  const {
    bindReleaseEvidence,
    createReleaseTransaction,
  } = require("../scripts/lib/release-transaction-schema");
  let transaction = createReleaseTransaction({
    releaseMode: "delivery-only",
    runId: session.run_id,
    slug: session.slug,
    repository: "acme/widget",
    deliveryRemote: "origin",
    headBranch: session.source.branch,
    baseBranch: "main",
    pushUrlSha256: `sha256:${"a".repeat(64)}`,
    preparedCommit: repo.head(),
    manifestHashes: [],
  });
  transaction = bindReleaseEvidence(transaction, {
    kind: "qa",
    commit: repo.head(),
    artifact: `.pm/dev-sessions/${session.slug}/gates.json`,
    sha256: `sha256:${"b".repeat(64)}`,
  });
  const transactionPath = path.join(path.dirname(sessionPath), "ship", "release-transaction.json");
  fs.mkdirSync(path.dirname(transactionPath), { recursive: true });
  fs.writeFileSync(transactionPath, JSON.stringify(transaction));
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const after = JSON.parse(fs.readFileSync(transactionPath, "utf8"));
  assert.equal(after.evidence.qa, null);
  // An interrupted restart (session saved, evidence not yet withdrawn) finishes on replay.
  fs.writeFileSync(transactionPath, JSON.stringify(transaction));
  const replay = restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  assert.equal(replay.idempotent, true);
  assert.equal(JSON.parse(fs.readFileSync(transactionPath, "utf8")).evidence.qa, null);
});

test("a file added to a restart archive after its manifest is detected", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const restart = require("../scripts/lib/dev-qa-restart");
  const result = restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const restarted = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  fs.writeFileSync(
    path.join(repo.root, path.dirname(result.archive.path), "qa", "late-file.json"),
    "{}"
  );
  assert.throws(() => restart.assertQaRestartArchives(restarted), /file set does not match/);
});

test("restart-qa needs the accepted report: missing entirely is refused, an interrupted move resumes", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, reportPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const restart = require("../scripts/lib/dev-qa-restart");
  const accepted = fs.readFileSync(reportPath);
  fs.rmSync(reportPath);
  assert.throws(
    () => restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" }),
    /accepted QA report; it is missing/
  );
  fs.writeFileSync(reportPath, accepted);
  // Simulate a crash right after the live qa/ moved into the archive.
  const sessionBytes = fs.readFileSync(sessionPath);
  const archiveId = crypto.createHash("sha256").update(sessionBytes).digest("hex");
  const archiveRoot = path.join(path.dirname(sessionPath), "recovery", "restart-qa", archiveId);
  fs.mkdirSync(archiveRoot, { recursive: true });
  fs.renameSync(path.dirname(reportPath), path.join(archiveRoot, "qa"));
  const result = restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  assert.match(result.integrity_issues[0].message, /already moved into the restart archive/);
  assert.equal(JSON.parse(fs.readFileSync(sessionPath, "utf8")).phase, "qa");
});

test("restart-qa puts the live QA back when archiving fails before its manifest", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, reportPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const big = path.join(path.dirname(outputPath), "oversized.bin");
  fs.writeFileSync(big, Buffer.alloc(17 * 1024 * 1024));
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () => restartQa({ sessionPath, commit: repo.head(), reason: "damaged" }),
    /oversized QA file/
  );
  assert.ok(fs.existsSync(reportPath), "live QA was restored");
  assert.ok(fs.existsSync(big));
});

test("a deleted retained receipt is damage that restart-qa can archive", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.rmSync(outputPath);
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  const result = restartQa({ sessionPath, commit: repo.head(), reason: "run-1 receipt deleted" });
  assert.ok(result.integrity_issues.some((entry) => entry.code === "retained-file-drift"));
});

test("a restarted lineage delivers only with every transaction evidence kind re-bound after the restart", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const restart = require("../scripts/lib/dev-qa-restart");
  restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const ready = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  const later = new Date(Date.now() + 1000).toISOString();
  ready.phase = "ship";
  ready.evidence.qa = {
    commit: repo.head(),
    records: [],
    recorded_at: later,
    qa_run_count: 1,
    qa_run_anchors: [
      { run: 1, commit: repo.head(), verdict: "pass", report_sha256: "c".repeat(64) },
    ],
  };
  ready.evidence.review = { commit: repo.head(), records: [], recorded_at: later };
  const bound = (checkedAt) => ({
    commit: repo.head(),
    artifact: "gates.json",
    sha256: `sha256:${"d".repeat(64)}`,
    checked_at: checkedAt,
  });
  const transaction = {
    release: { prepared_commit: repo.head() },
    evidence: { review: bound(later), qa: bound(later), verification: bound(later) },
  };
  // State is ready, so the shared canonical evidence check runs and re-hashes artifacts.
  assert.throws(
    () => restart.assertQaRestartDeliveryReady(ready, transaction, "push"),
    /QA restart (?:verification|qa|review) release binding is stale|ENOENT|no such file/
  );
  // A binding from before the restart is refused before any artifact is read.
  transaction.evidence.qa = bound("2020-01-01T00:00:00.000Z");
  assert.throws(
    () => restart.assertQaRestartDeliveryReady(ready, transaction, "push"),
    /QA restart requires fresh qa release binding/
  );
});

test("a restarted lineage cannot skip QA, and the manifest keeps the pre-restart transaction", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  const transactionPath = path.join(path.dirname(sessionPath), "ship", "release-transaction.json");
  fs.mkdirSync(path.dirname(transactionPath), { recursive: true });
  const original = JSON.stringify({ effects: {} });
  fs.writeFileSync(transactionPath, original);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  const result = restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const manifest = JSON.parse(fs.readFileSync(path.join(repo.root, result.archive.path), "utf8"));
  assert.equal(manifest.transaction, original);
  assert.ok(manifest.integrity_issue_count >= manifest.integrity_issues.length);
  const skipped = spawnSync(
    process.execPath,
    [
      path.join(__dirname, "..", "scripts", "dev-session.js"),
      "gate",
      "--session",
      sessionPath,
      "--name",
      "qa",
      "--status",
      "skipped",
      "--reason",
      "No UI impact",
    ],
    { cwd: repo.root, encoding: "utf8" }
  );
  assert.notEqual(skipped.status, 0);
  assert.match(skipped.stderr, /cannot skip QA/);
});

test("an interrupted restart resumes even after the session file changed", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { session, sessionPath, reportPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  // Crash right after the move into an archive named for the old session bytes.
  const archiveId = crypto.createHash("sha256").update(fs.readFileSync(sessionPath)).digest("hex");
  const archiveRoot = path.join(path.dirname(sessionPath), "recovery", "restart-qa", archiveId);
  fs.mkdirSync(archiveRoot, { recursive: true });
  const original = fs.readFileSync(sessionPath, "utf8");
  fs.writeFileSync(
    path.join(archiveRoot, "intent.json"),
    JSON.stringify({
      schema_version: 1,
      commit: repo.head(),
      reason: "damaged",
      recorded_at: new Date().toISOString(),
      session: original,
      transaction: null,
      integrity_issues: [
        { path: "report", message: "receipt drifted", code: "retained-file-drift" },
      ],
      integrity_issue_count: 1,
    })
  );
  fs.renameSync(path.dirname(reportPath), path.join(archiveRoot, "qa"));
  // The session file changed afterwards (for example its updated_at).
  session.updated_at = new Date().toISOString();
  writeSession(sessionPath, session);
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  const result = restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  assert.equal(path.basename(path.dirname(result.archive.path)), archiveId);
  const manifest = JSON.parse(fs.readFileSync(path.join(repo.root, result.archive.path), "utf8"));
  assert.equal(manifest.session, original, "the manifest keeps the pre-move session bytes");
});

test("a dot-delimited run filename must also belong to its own run", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const session = createSession({ slug: "qa-run-dots", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const reportPath = expectedQaReportPath(session);
  const outputPath = path.join(path.dirname(reportPath), "evidence", "run-2.json");
  const output = qaOutput(repo.head(), "qa-run-1-tests", 12, 0);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, output);
  const report = passingReport(repo.head(), outputPath);
  report.coverage = coverageForSession(session);
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const checked = checkQaReport({ session, reportPath, expectedCommit: repo.head() });
  assert.ok(checked.issues.some((entry) => /must belong to run 1/.test(entry.message)));
});

test("a symlink inside damaged QA evidence is archived as observed damage, not followed", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.rmSync(outputPath);
  fs.symlinkSync("/etc/hosts", outputPath);
  const restart = require("../scripts/lib/dev-qa-restart");
  const result = restart.restartQa({
    sessionPath,
    commit: repo.head(),
    reason: "receipt replaced",
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(repo.root, result.archive.path), "utf8"));
  const link = manifest.files.find((file) => typeof file.symlink === "string");
  assert.equal(link.symlink, "/etc/hosts");
  const restarted = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  assert.doesNotThrow(() => restart.assertQaRestartArchives(restarted));
});

test("delivery waits while an interrupted QA restart is unfinished", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { session, sessionPath, reportPath } = restartableSession(repo);
  const archiveRoot = path.join(
    path.dirname(sessionPath),
    "recovery",
    "restart-qa",
    "e".repeat(64)
  );
  fs.mkdirSync(archiveRoot, { recursive: true });
  fs.renameSync(path.dirname(reportPath), path.join(archiveRoot, "qa"));
  const { assertQaRestartDeliveryReady } = require("../scripts/lib/dev-qa-restart");
  assert.throws(
    () =>
      assertQaRestartDeliveryReady(session, { release: { prepared_commit: repo.head() } }, "push"),
    /interrupted QA restart must be finished/
  );
});

test("restart archives list every archived file for completion cleanup", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const restart = require("../scripts/lib/dev-qa-restart");
  const result = restart.restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const restarted = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  const paths = restart.archivedPaths(repo.root, restarted.routing.qa_restarts[0]);
  const dir = path.posix.dirname(result.archive.path);
  assert.ok(paths.includes(result.archive.path));
  assert.ok(paths.includes(`${dir}/intent.json`));
  assert.ok(paths.includes(`${dir}/qa/report.json`));
  fs.appendFileSync(path.join(repo.root, dir, "intent.json"), " ");
  assert.throws(() => restart.assertQaRestartArchives(restarted), /intent.json/);
});

test("an interrupted restart still finishes after another command changed the transaction", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const { sessionPath, reportPath, outputPath } = restartableSession(repo);
  fs.writeFileSync(outputPath, "overwritten by a later run\n");
  const transactionPath = path.join(path.dirname(sessionPath), "ship", "release-transaction.json");
  fs.mkdirSync(path.dirname(transactionPath), { recursive: true });
  fs.writeFileSync(transactionPath, JSON.stringify({ effects: {} }));
  const archiveId = crypto.createHash("sha256").update(fs.readFileSync(sessionPath)).digest("hex");
  const archiveRoot = path.join(path.dirname(sessionPath), "recovery", "restart-qa", archiveId);
  fs.mkdirSync(archiveRoot, { recursive: true });
  fs.writeFileSync(
    path.join(archiveRoot, "intent.json"),
    JSON.stringify({
      schema_version: 1,
      commit: repo.head(),
      reason: "damaged",
      recorded_at: new Date().toISOString(),
      session: fs.readFileSync(sessionPath, "utf8"),
      transaction: JSON.stringify({ effects: {} }),
      integrity_issues: [
        { path: "report", message: "receipt drifted", code: "retained-file-drift" },
      ],
      integrity_issue_count: 1,
    })
  );
  fs.renameSync(path.dirname(reportPath), path.join(archiveRoot, "qa"));
  const changed = JSON.stringify({ effects: {}, note: "changed meanwhile" });
  fs.writeFileSync(transactionPath, changed);
  const { restartQa } = require("../scripts/lib/dev-qa-restart");
  const result = restartQa({ sessionPath, commit: repo.head(), reason: "damaged" });
  const manifest = JSON.parse(fs.readFileSync(path.join(repo.root, result.archive.path), "utf8"));
  assert.equal(manifest.transaction, changed);
});

test("a QA pass carries across merges from the delivery base and nothing else", (t) => {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo.root, encoding: "utf8" }).toString().trim();
  let session = createSession({ slug: "qa-carry", sourceDir: repo.root });
  session.phase = "qa";
  session.routing.required_phases = ["qa", "review", "retro"];
  session.routing.required_gates = ["qa"];
  const qaCommit = repo.head();
  const { reportPath } = writePassingReport(session, qaCommit);
  session = recordResult(session, phaseResult(session, qaCommit, reportPath));
  const record = recertificationRecord(reportPath);
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const remoteBase = `refs/remotes/origin/${session.source.default_branch}`;

  // Upstream work lands on the base, then the branch merges it in.
  git("switch", "-q", "-c", "upstream");
  fs.writeFileSync(path.join(repo.root, "upstream.txt"), "from main\n");
  git("add", "upstream.txt");
  git("commit", "-q", "-m", "upstream work");
  git("update-ref", remoteBase, "upstream");
  git("switch", "-q", branch);
  git("merge", "-q", "--no-ff", "--no-edit", "upstream");
  const merged = repo.head();

  const carried = recertifyEvidence(session, ["qa"], merged, { qa: [record] });
  assert.equal(carried.evidence.qa.verified_commit, merged);
  assert.equal(carried.evidence.qa.qa_run_count, session.evidence.qa.qa_run_count);
  const issues = [];
  validateCanonicalQaDeliveryEvidence(carried, [record], merged, "gates.json", issues);
  assert.deepEqual(issues, []);

  // A merge from a branch the base does not contain is new work.
  git("switch", "-q", "-c", "side", qaCommit);
  fs.writeFileSync(path.join(repo.root, "side.txt"), "unreviewed\n");
  git("add", "side.txt");
  git("commit", "-q", "-m", "side work");
  git("switch", "-q", branch);
  git("merge", "-q", "--no-ff", "--no-edit", "side");
  assert.throws(
    () => recertifyEvidence(session, ["qa"], repo.head(), { qa: [record] }),
    /must equal current result commit/
  );
  git("reset", "-q", "--hard", merged);

  // An ordinary commit after the merge needs a new QA run.
  fs.appendFileSync(path.join(repo.root, "README.md"), "branch fix\n");
  git("commit", "-q", "-am", "branch fix");
  assert.throws(
    () => recertifyEvidence(carried, ["qa"], repo.head(), { qa: [record] }),
    /must equal current result commit/
  );
  const gateIssues = [];
  validateCanonicalQaDeliveryEvidence(carried, [record], repo.head(), "gates.json", gateIssues);
  assert.ok(gateIssues.some((entry) => /must equal current result commit/.test(entry.message)));
});

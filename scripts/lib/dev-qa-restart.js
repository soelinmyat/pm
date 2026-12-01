"use strict";

// Agent-run QA restart for damaged retained QA history.
//
// When a retained QA file no longer matches the hash its accepted run bound
// (for example a later run overwrote an earlier run's receipt), the exact QA
// chain can never validate again. Restarting is safe without a person because
// it can only demand more evidence: it archives the damaged history immutably,
// removes it from the live session, grants nothing, and requires a complete new
// QA run at the current HEAD followed by fresh downstream certification.
//
// Guards: the history must actually fail its integrity check (an intact history
// cannot be restarted), and the latest anchored run must have passed, so a
// restart can never discard unresolved failing findings.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { readProjectInput, writeProjectJsonAtomic } = require("./project-file");
const { runGit } = require("../loop-git");
const { appendTransition } = require("./workflow-runtime/records");
const { checkQaReport } = require("./qa-report-schema");

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVED_FILES = 2000;
const MAX_REPORTED_ISSUES = 20;
const PASSING = new Set(["pass", "pass-with-concerns"]);
const digest = (bytes) => `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;

function listFiles(directory) {
  const files = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink())
        throw new Error(`QA restart refuses a symbolic link in QA evidence: ${entry.name}`);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) files.push(absolute);
      if (files.length > MAX_ARCHIVED_FILES)
        throw new Error("QA restart archive exceeds its file budget");
    }
  };
  walk(directory);
  return files.sort();
}

function integrityIssues(session, reportPath) {
  const anchors = session.evidence?.qa?.qa_run_anchors;
  if (!Array.isArray(anchors) || anchors.length === 0)
    throw new Error("QA restart requires anchored QA history; run dev-session anchor-qa-history");
  const latest = anchors.at(-1);
  if (!PASSING.has(latest.verdict))
    throw new Error(
      "QA restart cannot discard an unresolved failing run; fix its findings and re-verify instead"
    );
  if (!fs.existsSync(reportPath))
    return [{ path: "report", message: "canonical QA report is missing" }];
  const checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: latest.commit,
    requirePassing: false,
  });
  return checked.ok ? [] : checked.issues;
}

function restartedSession(session, archive, binding) {
  const { validateSession, RUNNER_VERSION } = require("./dev-session-schema");
  const next = structuredClone(session);
  const priorPhase = next.phase;
  // The archived session keeps every QA attempt and anchor; the live session
  // starts a fresh QA lineage that must be completed from run 1.
  next.attempts = next.attempts.filter((attempt) => attempt.phase !== "qa");
  delete next.evidence.qa;
  for (const phase of ["review", "ship", "retro"]) {
    if (next.evidence[phase])
      next.evidence[phase] = {
        commit: null,
        records: [],
        recorded_at: archive.recorded_at,
        ...(next.evidence[phase].recovery_history
          ? { recovery_history: next.evidence[phase].recovery_history }
          : {}),
      };
  }
  next.routing.qa_restarts = [
    ...(next.routing.qa_restarts || []),
    { archive: binding, commit: archive.commit, recorded_at: archive.recorded_at },
  ];
  next.routing.reasons.push(`QA restarted after damaged history: ${archive.reason}`);
  for (const blocker of next.blockers.filter((entry) => !entry.resolved_at)) {
    blocker.resolved_at = archive.recorded_at;
    blocker.resolution = `QA restarted from damaged history; fresh QA and downstream certification required: ${archive.reason}`;
  }
  next.phase = "qa";
  next.phase_attempt = 1;
  next.status = "active";
  next.updated_at = archive.recorded_at;
  appendTransition(next.history, {
    priorPhase,
    nextPhase: "qa",
    reason: `QA restarted after damaged history: ${archive.reason}`,
    result: { archive: binding, commit: archive.commit },
    timestamp: archive.recorded_at,
    runnerVersion: RUNNER_VERSION,
  });
  const issues = validateSession(next);
  if (issues.length) throw new Error(`invalid restarted session: ${issues[0].message}`);
  return next;
}

// Caller holds the canonical Dev session lock.
function restartQa(options) {
  const { validateSession, writeSession } = require("./dev-session-schema");
  const { value: located } = require("./dev-session-location").loadDevSession(
    path.resolve(path.dirname(options.sessionPath), "../../.."),
    {
      sessionPath: options.sessionPath,
    }
  );
  if (fs.realpathSync(located.source.repo_root) !== fs.realpathSync(located.source.worktree))
    throw new Error("QA restart requires a co-located session and worktree");
  const root = located.source.repo_root;
  const sessionPath = fs.realpathSync(options.sessionPath);
  const relative = path.relative(root, sessionPath).split(path.sep).join("/");
  const directory = path.posix.dirname(relative);
  if (relative !== `.pm/dev-sessions/${located.slug}/session.json`)
    throw new Error("QA restart requires the canonical active session path");
  if (typeof options.reason !== "string" || !options.reason.trim() || options.reason.length > 2000)
    throw new Error("QA restart requires a bounded non-empty reason");

  const sessionBytes = readProjectInput(root, relative, MAX_BYTES).bytes;
  const session = JSON.parse(sessionBytes);
  if (session.schema_version !== 3 || validateSession(session).length)
    throw new Error("QA restart requires a valid schema-v3 session");
  if (!["active", "blocked"].includes(session.status))
    throw new Error("QA restart requires an active or blocked session");
  if (!session.routing.required_gates.includes("qa"))
    throw new Error("QA restart requires a session routed through QA");
  const head = runGit(["rev-parse", "HEAD"], session.source.worktree);
  const branch = runGit(["branch", "--show-current"], session.source.worktree);
  if (head !== options.commit || branch !== session.source.branch)
    throw new Error("QA restart commit and branch must equal current HEAD");

  const qaDirectory = path.join(root, directory, "qa");
  const issues = integrityIssues(session, path.join(qaDirectory, "report.json"));
  if (issues.length === 0)
    throw new Error("QA history is intact; continue with the normal QA re-verification instead");

  const archiveId = digest(sessionBytes).slice(7);
  const archiveRelative = `${directory}/recovery/restart-qa/${archiveId}`;
  const archiveRoot = path.join(root, archiveRelative);
  if (fs.existsSync(archiveRoot))
    throw new Error("a QA restart archive already exists for this exact session; re-observe first");

  const files = fs.existsSync(qaDirectory) ? listFiles(qaDirectory) : [];
  const manifest = {
    schema_version: 1,
    commit: options.commit,
    reason: options.reason.trim(),
    recorded_at: new Date().toISOString(),
    session: sessionBytes.toString("utf8"),
    integrity_issues: issues.slice(0, MAX_REPORTED_ISSUES),
    files: files.map((absolute) => {
      const bytes = fs.readFileSync(absolute);
      return {
        path: `qa/${path.relative(qaDirectory, absolute).split(path.sep).join("/")}`,
        sha256: digest(bytes),
        bytes: bytes.length,
      };
    }),
  };
  const manifestRelative = `${archiveRelative}/manifest.json`;
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  if (manifestBytes.length > MAX_BYTES)
    throw new Error("QA restart manifest exceeds its byte budget");
  const binding = { path: manifestRelative, sha256: digest(manifestBytes) };
  const next = restartedSession(session, manifest, binding);

  writeProjectJsonAtomic(root, manifestRelative, manifest, {
    replace: false,
    fileMode: 0o600,
    directoryMode: 0o700,
  });
  if (fs.existsSync(qaDirectory)) fs.renameSync(qaDirectory, path.join(archiveRoot, "qa"));
  writeSession(sessionPath, next);
  return { session: next, archive: binding, integrity_issues: manifest.integrity_issues };
}

module.exports = { restartQa };

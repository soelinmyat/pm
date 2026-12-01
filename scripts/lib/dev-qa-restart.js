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
const { acquireOwnedLock } = require("./owned-lock");
const { writeJsonAtomic } = require("./atomic-file");
const { transactionIssues } = require("./release-transaction-schema");
const { runGit } = require("../loop-git");
const { appendTransition } = require("./workflow-runtime/records");
const { checkQaReport, RETAINED_FILE_DRIFT } = require("./qa-report-schema");
const { relocateArchiveBinding, resetDownstreamCertification } = require("./dev-qa-recovery");

const MAX_BYTES = 8 * 1024 * 1024;
// Archived QA files follow the QA evidence contract's own limits.
const MAX_ARCHIVED_FILE_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVED_TOTAL_BYTES = 64 * 1024 * 1024;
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
  // Only damage qualifies. The live report must still be the exact accepted
  // bytes of the latest anchored run; a report that changed (for example an
  // unrecorded failing candidate) goes through normal QA recording instead.
  const reportBytes = fs.readFileSync(reportPath);
  const reportHash = digest(reportBytes).slice(7);
  if (reportHash !== String(latest.report_sha256).replace(/^sha256:/, ""))
    throw new Error(
      "QA restart requires the live report to be the latest accepted run; record or re-verify the current candidate instead"
    );
  const checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: latest.commit,
    requirePassing: false,
  });
  if (checked.ok) return [];
  let verdict = null;
  try {
    verdict = JSON.parse(reportBytes).verdict;
  } catch {
    verdict = null;
  }
  if (!PASSING.has(verdict))
    throw new Error("QA restart requires the accepted latest report to be passing");
  // The live report is byte-identical to the latest accepted passing run, so
  // its content was validated when that run was accepted. Any issue now can
  // only come from files around it changing (a drifted receipt also breaks the
  // coverage rows that cite its assertions, and a started re-verification
  // leaves its normal prior-report snapshot). Require that at least one bound
  // retained file has actually drifted or vanished; the restart then demands a
  // complete new run, so the remaining issues are never relied upon.
  if (!checked.issues.some((entry) => entry.code === RETAINED_FILE_DRIFT))
    throw new Error(
      `QA history fails validation without a drifted or missing retained file (${checked.issues[0].path}: ${checked.issues[0].message}); fix that instead of restarting`
    );
  return checked.issues;
}

function restartedSession(session, archive, binding) {
  const { validateSession, RUNNER_VERSION } = require("./dev-session-schema");
  const next = structuredClone(session);
  const priorPhase = next.phase;
  // The archived session keeps every QA attempt and anchor; the live session
  // starts a fresh QA lineage that must be completed from run 1.
  next.attempts = next.attempts.filter((attempt) => attempt.phase !== "qa");
  delete next.evidence.qa;
  resetDownstreamCertification(next, archive.recorded_at);
  next.routing.qa_restarts = [
    ...(next.routing.qa_restarts || []),
    { archive: binding, commit: archive.commit, recorded_at: archive.recorded_at },
  ];
  next.routing.reasons.push(`QA restarted after damaged history: ${archive.reason}`);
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

  // Hold the release-transaction lock so no delivery effect can begin while
  // QA evidence is archived and reset, and refuse an in-flight effect.
  const transactionRelative = `${directory}/ship/release-transaction.json`;
  const transactionPath = path.join(root, transactionRelative);
  // Always take the canonical release lock (creating its directory if needed)
  // so transaction initialization and begin serialize with the restart.
  fs.mkdirSync(path.dirname(transactionPath), { recursive: true, mode: 0o700 });
  const release = acquireOwnedLock(`${transactionPath}.lock`, { attempts: 200, waitMs: 25 });
  try {
    if (fs.existsSync(transactionPath)) {
      const transaction = JSON.parse(
        readProjectInput(root, transactionRelative, MAX_BYTES).bytes.toString("utf8")
      );
      const inFlight = Object.entries(transaction.effects || {}).find(
        ([, effect]) =>
          effect?.status === "attempting" ||
          (effect?.attempts || []).some((attempt) => attempt?.status === "attempting")
      );
      if (inFlight)
        throw new Error(
          `QA restart refuses while delivery effect ${inFlight[0]} is attempting; observe and reconcile it first`
        );
    }
    const result = restartLocked({ options, root, relative, directory, sessionPath });
    // Withdraw delivery evidence bound before the restart so delivery must bind
    // the new QA, Review and verification evidence. Only more evidence is demanded.
    // Runs on idempotent replays too, so an interrupted restart always finishes.
    if (fs.existsSync(transactionPath)) {
      const transaction = JSON.parse(
        readProjectInput(root, transactionRelative, MAX_BYTES).bytes.toString("utf8")
      );
      if (transaction.evidence && Object.values(transaction.evidence).some(Boolean)) {
        transaction.evidence = Object.fromEntries(
          Object.keys(transaction.evidence).map((key) => [key, null])
        );
        const issues = transactionIssues(transaction);
        if (issues.length)
          throw new Error(`QA restart could not withdraw delivery evidence: ${issues[0]}`);
        writeJsonAtomic(transactionPath, transaction, { directoryMode: 0o700, fileMode: 0o600 });
      }
    }
    return result;
  } finally {
    release();
  }
}

function restartLocked({ options, root, relative, directory, sessionPath }) {
  const { validateSession, writeSession } = require("./dev-session-schema");
  const sessionBytes = readProjectInput(root, relative, MAX_BYTES).bytes;
  const session = JSON.parse(sessionBytes);
  if (session.schema_version !== 3 || validateSession(session).length)
    throw new Error("QA restart requires a valid schema-v3 session");
  if (!["active", "blocked"].includes(session.status))
    throw new Error("QA restart requires an active or blocked session");
  if (!session.routing.required_gates.includes("qa"))
    throw new Error("QA restart requires a session routed through QA");
  // An optimized delivery candidate has its own invalidation protocol; restart
  // only applies to comprehensive delivery or a candidate not yet published.
  if (
    session.candidate?.route &&
    session.candidate.route !== "comprehensive" &&
    !["implementation", "invalidated"].includes(session.candidate.state)
  )
    throw new Error(
      "QA restart refuses an active optimized delivery candidate; invalidate the candidate first"
    );
  // A restart only replaces damaged QA evidence. It never settles another
  // blocker (a product decision, a dependency, another phase's failure).
  if (session.blockers.some((entry) => !entry.resolved_at))
    throw new Error(
      "QA restart refuses a session with open blockers; resolve them through their own path first"
    );
  const head = runGit(["rev-parse", "HEAD"], session.source.worktree);
  const branch = runGit(["branch", "--show-current"], session.source.worktree);
  if (head !== options.commit || branch !== session.source.branch)
    throw new Error("QA restart commit and branch must equal current HEAD");

  assertQaRestartArchives(session);
  // Replaying a completed restart is idempotent: the session already records
  // this exact restart and has not started a new QA lineage yet.
  const lastRestart = session.routing.qa_restarts?.at(-1);
  if (lastRestart && !session.evidence.qa) {
    const prior = parseManifest(readProjectInput(root, lastRestart.archive.path, MAX_BYTES).bytes);
    if (prior.commit === options.commit && prior.reason === options.reason.trim())
      return {
        session,
        archive: lastRestart.archive,
        integrity_issues: prior.integrity_issues,
        idempotent: true,
      };
  }
  const qaDirectory = path.join(root, directory, "qa");
  const issues = integrityIssues(session, path.join(qaDirectory, "report.json"));
  if (issues.length === 0)
    throw new Error("QA history is intact; continue with the normal QA re-verification instead");

  const archiveId = digest(sessionBytes).slice(7);
  const archiveRelative = `${directory}/recovery/restart-qa/${archiveId}`;
  const archiveRoot = path.join(root, archiveRelative);
  const manifestRelative = `${archiveRelative}/manifest.json`;
  const archivedQa = path.join(archiveRoot, "qa");

  // Resume an interrupted restart of this exact session: its manifest binds the
  // session bytes, so the same archive is finished rather than replaced.
  if (fs.existsSync(path.join(root, manifestRelative))) {
    const manifestBytes = readProjectInput(root, manifestRelative, MAX_BYTES).bytes;
    const manifest = parseManifest(manifestBytes);
    if (
      manifest.session !== sessionBytes.toString("utf8") ||
      manifest.commit !== options.commit ||
      manifest.reason !== options.reason.trim()
    )
      throw new Error(
        "an existing QA restart archive does not match this request; re-observe first"
      );
    if (fs.existsSync(qaDirectory)) {
      if (fs.existsSync(archivedQa))
        throw new Error("QA restart found both live and archived QA directories; re-observe first");
      fs.renameSync(qaDirectory, archivedQa);
    }
    const binding = { path: manifestRelative, sha256: digest(manifestBytes) };
    verifyArchivedFiles(root, binding, manifest);
    const next = restartedSession(session, manifest, binding);
    writeSession(sessionPath, next);
    return {
      session: next,
      archive: binding,
      integrity_issues: manifest.integrity_issues,
      resumed: true,
    };
  }
  if (fs.existsSync(archivedQa))
    throw new Error("a QA restart archive directory exists without its manifest; re-observe first");

  const files = fs.existsSync(qaDirectory) ? listFiles(qaDirectory) : [];
  // Bound the archive by the QA evidence limits before reading anything, and
  // read through the project reader (no symlinks, no paths outside the project).
  let totalBytes = 0;
  for (const absolute of files) {
    const size = fs.lstatSync(absolute).size;
    if (size > MAX_ARCHIVED_FILE_BYTES)
      throw new Error(`QA restart refuses an oversized QA file: ${path.basename(absolute)}`);
    totalBytes += size;
    if (totalBytes > MAX_ARCHIVED_TOTAL_BYTES)
      throw new Error("QA restart archive exceeds the QA evidence byte budget");
  }
  const manifest = {
    schema_version: 1,
    commit: options.commit,
    reason: options.reason.trim(),
    recorded_at: new Date().toISOString(),
    session: sessionBytes.toString("utf8"),
    integrity_issues: issues.slice(0, MAX_REPORTED_ISSUES),
    files: files.map((absolute) => {
      const bytes = readProjectInput(
        root,
        path.relative(root, absolute).split(path.sep).join("/"),
        MAX_ARCHIVED_FILE_BYTES
      ).bytes;
      return {
        path: `qa/${path.relative(qaDirectory, absolute).split(path.sep).join("/")}`,
        sha256: digest(bytes),
        bytes: bytes.length,
      };
    }),
  };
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
  if (fs.existsSync(qaDirectory)) fs.renameSync(qaDirectory, archivedQa);
  verifyArchivedFiles(root, binding, manifest);
  writeSession(sessionPath, next);
  return { session: next, archive: binding, integrity_issues: manifest.integrity_issues };
}

function parseManifest(bytes) {
  const manifest = JSON.parse(bytes);
  if (
    manifest?.schema_version !== 1 ||
    typeof manifest.session !== "string" ||
    !Array.isArray(manifest.files)
  )
    throw new Error("QA restart manifest must be schema_version 1 with session and files");
  return manifest;
}

// Every archived file must still match the manifest that the session binds.
function verifyArchivedFiles(root, binding, manifest) {
  const archiveRelative = path.posix.dirname(binding.path);
  for (const file of manifest.files) {
    if (typeof file?.path !== "string" || file.path.split("/").includes(".."))
      throw new Error("QA restart manifest names a file outside its archive");
    let bytes;
    try {
      // The project reader refuses symlinks and paths outside the project.
      bytes = readProjectInput(
        root,
        path.posix.join(archiveRelative, file.path),
        MAX_ARCHIVED_FILE_BYTES
      ).bytes;
    } catch (error) {
      throw new Error(`QA restart archive is missing ${file.path}: ${error.message}`);
    }
    if (digest(bytes) !== file.sha256 || bytes.length !== file.bytes)
      throw new Error(`QA restart archive file changed: ${file.path}`);
  }
}

// Re-verify every recorded restart archive: the manifest bytes must equal the
// session's binding, belong to this session's run, and still hold every file.
function assertQaRestartArchives(session) {
  const restarts = session.routing?.qa_restarts;
  if (!restarts) return;
  const root = session.source.repo_root;
  for (const entry of restarts) {
    let manifestBytes;
    try {
      manifestBytes = readProjectInput(root, entry.archive.path, MAX_BYTES).bytes;
    } catch (error) {
      throw new Error(`QA restart archive is unreadable: ${error.message}`);
    }
    if (digest(manifestBytes) !== entry.archive.sha256)
      throw new Error("QA restart archive manifest hash changed");
    const manifest = parseManifest(manifestBytes);
    const archived = JSON.parse(manifest.session);
    if (
      archived.run_id !== session.run_id ||
      manifest.commit !== entry.commit ||
      manifest.recorded_at !== entry.recorded_at
    )
      throw new Error("QA restart archive does not belong to this session's restart record");
    verifyArchivedFiles(root, entry.archive, manifest);
  }
}

// Session completion moves the session directory; rebind each restart archive
// after checking its bytes at the active location (as relocateQaRecovery does).
function relocateQaRestarts(session, activeDir, archiveDir) {
  const restarts = session.routing?.qa_restarts;
  if (!restarts) return;
  const root = session.source.repo_root;
  for (const entry of restarts) {
    const { sourcePath, bytes } = relocateArchiveBinding(
      root,
      entry.archive,
      activeDir,
      archiveDir,
      "QA restart"
    );
    // Check every archived file at its active location before the move.
    verifyArchivedFiles(root, { path: sourcePath }, parseManifest(bytes));
  }
}

// Delivery on a restarted lineage needs intact archives plus a newly recorded
// QA lineage and fresh downstream certification, i.e. the session is back in Ship.
function assertQaRestartDeliveryReady(session, transaction) {
  if (!session.routing?.qa_restarts) return;
  assertQaRestartArchives(session);
  const restartedAt = Date.parse(session.routing.qa_restarts.at(-1).recorded_at);
  const prepared = transaction?.release?.prepared_commit;
  const current = (evidence) => evidence?.verified_commit || evidence?.commit;
  const after = (evidence) => Date.parse(evidence?.recorded_at || "") >= restartedAt;
  if (
    session.status !== "active" ||
    session.phase !== "ship" ||
    !Array.isArray(session.evidence?.qa?.qa_run_anchors) ||
    session.evidence.qa.qa_run_anchors.length === 0 ||
    !after(session.evidence.qa) ||
    !after(session.evidence.review) ||
    !prepared ||
    current(session.evidence.qa) !== prepared ||
    current(session.evidence.review) !== prepared ||
    runGit(["rev-parse", "HEAD"], session.source.worktree) !== prepared
  )
    throw new Error(
      "a restarted QA lineage requires new QA and fresh Review at the prepared commit before delivery"
    );
}

module.exports = {
  restartQa,
  assertQaRestartArchives,
  assertQaRestartDeliveryReady,
  relocateQaRestarts,
};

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
const { withReleaseTransactionLock } = require("./release-transaction-lock");
const { writeJsonAtomic } = require("./atomic-file");
const { transactionIssues } = require("./release-transaction-schema");
const { runGit } = require("../loop-git");
const { appendTransition } = require("./workflow-runtime/records");
const {
  checkQaReport,
  MAX_QA_EVIDENCE_BYTES,
  MAX_QA_EVIDENCE_TOTAL_BYTES,
  MAX_QA_REPORT_BYTES,
  RETAINED_FILE_DRIFT,
} = require("./qa-report-schema");
const {
  assertCanonicalDeliveryEvidence,
  relocateArchiveBinding,
  resetDownstreamCertification,
} = require("./dev-qa-recovery");

const MAX_BYTES = 8 * 1024 * 1024;
// Archived QA files follow the QA contract: retained evidence plus the report.
const MAX_ARCHIVED_FILE_BYTES = Math.max(MAX_QA_EVIDENCE_BYTES, MAX_QA_REPORT_BYTES);
const MAX_ARCHIVED_TOTAL_BYTES = MAX_QA_EVIDENCE_TOTAL_BYTES + MAX_QA_REPORT_BYTES;
const MAX_ARCHIVED_FILES = 2000;
const MAX_REPORTED_ISSUES = 20;
const MAX_RESTARTS = 20;
const MAX_ARCHIVE_DEPTH = 16;
const PASSING = new Set(["pass", "pass-with-concerns"]);

const digest = (bytes) => `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;

// Iterative walk that counts every entry (directories included) against the
// budget before descending and bounds depth. Regular files and symlinks are
// returned (a symlink is recorded as observed damage, never followed);
// sockets, FIFOs and devices are refused.
function listEntries(directory) {
  const files = [];
  const stack = [{ dir: directory, depth: 0 }];
  let entries = 0;
  while (stack.length) {
    const { dir, depth } = stack.pop();
    if (depth > MAX_ARCHIVE_DEPTH) throw new Error("QA restart archive exceeds its depth budget");
    const handle = fs.opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        entries += 1;
        if (entries > MAX_ARCHIVED_FILES)
          throw new Error("QA restart archive exceeds its file budget");
        const absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push({ dir: absolute, depth: depth + 1 });
        else if (entry.isFile() || entry.isSymbolicLink()) files.push(absolute);
        else
          throw new Error(
            `QA restart refuses a non-regular entry in QA evidence: ${path.relative(directory, absolute)}`
          );
      }
    } finally {
      handle.closeSync();
    }
  }
  return files.sort();
}

// Manifest record for one archived entry: a regular file by hash, or a symlink
// by its link text (read without following).
function entryRecord(root, archivedQa, absolute) {
  const relative = `qa/${path.relative(archivedQa, absolute).split(path.sep).join("/")}`;
  if (fs.lstatSync(absolute).isSymbolicLink())
    return { path: relative, symlink: fs.readlinkSync(absolute) };
  const bytes = readProjectInput(
    root,
    path.relative(root, absolute).split(path.sep).join("/"),
    MAX_ARCHIVED_FILE_BYTES
  ).bytes;
  return { path: relative, sha256: digest(bytes), bytes: bytes.length };
}

function boundedReport(root, absolute) {
  return readProjectInput(
    root,
    path.relative(root, absolute).split(path.sep).join("/"),
    MAX_QA_REPORT_BYTES
  ).bytes;
}

function integrityIssues(root, session, reportPath, archivedReportPath) {
  const anchors = session.evidence?.qa?.qa_run_anchors;
  if (!Array.isArray(anchors) || anchors.length === 0)
    throw new Error("QA restart requires anchored QA history; run dev-session anchor-qa-history");
  const latest = anchors.at(-1);
  if (!PASSING.has(latest.verdict))
    throw new Error(
      "QA restart cannot discard an unresolved failing run; fix its findings and re-verify instead"
    );
  if (!fs.existsSync(reportPath)) {
    // Only an interrupted restart leaves the live report missing: its archived
    // copy must be the exact accepted bytes of the latest anchored run.
    if (
      archivedReportPath &&
      fs.existsSync(archivedReportPath) &&
      digest(boundedReport(root, archivedReportPath)).slice(7) ===
        String(latest.report_sha256).replace(/^sha256:/, "")
    )
      return [
        {
          path: "report",
          message: "canonical QA report was already moved into the restart archive",
        },
      ];
    throw new Error(
      "QA restart requires the accepted QA report; it is missing and no interrupted restart archive holds it"
    );
  }
  // Only damage qualifies. The live report must still be the exact accepted
  // bytes of the latest anchored run; a report that changed (for example an
  // unrecorded failing candidate) goes through normal QA recording instead.
  const reportBytes = boundedReport(root, reportPath);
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
    { sessionPath: options.sessionPath }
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

  // Always hold the canonical release lock so transaction creation, mutation
  // and delivery begin serialize with the restart.
  const transactionRelative = `${directory}/ship/release-transaction.json`;
  const transactionPath = path.join(root, transactionRelative);
  return withReleaseTransactionLock(transactionPath, () => {
    const transactionBytes = fs.existsSync(transactionPath)
      ? readProjectInput(root, transactionRelative, MAX_BYTES).bytes.toString("utf8")
      : null;
    if (transactionBytes !== null) {
      const transaction = JSON.parse(transactionBytes);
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
    return restartLocked({
      options,
      root,
      relative,
      directory,
      sessionPath,
      transactionBytes,
      withdrawEvidence: () => withdrawDeliveryEvidence(root, transactionRelative),
    });
  });
}

// An interrupted restart is found by this session's run, not by the current
// session bytes (which may have changed since): an archive directory the
// session does not record yet, whose manifest (if any) belongs to this run.
function unfinishedArchive(root, directory, session) {
  const base = path.join(root, directory, "recovery", "restart-qa");
  if (!fs.existsSync(base)) return null;
  const recorded = new Set(
    (session.routing.qa_restarts || []).map((entry) => path.posix.dirname(entry.archive.path))
  );
  let pending = null;
  let seen = 0;
  const handle = fs.opendirSync(base);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      seen += 1;
      if (seen > MAX_RESTARTS * 4)
        throw new Error("QA restart recovery folder exceeds its entry budget");
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const relative = `${directory}/recovery/restart-qa/${entry.name}`;
      if (recorded.has(relative)) continue;
      if (fs.existsSync(path.join(root, relative, "manifest.json"))) {
        const manifest = parseManifest(
          readProjectInput(root, `${relative}/manifest.json`, MAX_BYTES).bytes
        );
        if (manifest.archived_session.run_id !== session.run_id) continue;
      } else if (!fs.existsSync(path.join(root, relative, "qa"))) continue;
      if (pending)
        throw new Error("more than one unfinished QA restart archive exists; re-observe first");
      pending = relative;
    }
  } finally {
    handle.closeSync();
  }
  return pending;
}

// Withdraw delivery evidence bound before the restart so delivery must bind the
// new QA, Review and verification evidence. It only demands more evidence, so
// it runs before the session is saved and again on every replay.
function withdrawDeliveryEvidence(root, transactionRelative) {
  const transactionPath = path.join(root, transactionRelative);
  if (!fs.existsSync(transactionPath)) return;
  const transaction = JSON.parse(
    readProjectInput(root, transactionRelative, MAX_BYTES).bytes.toString("utf8")
  );
  if (!transaction.evidence || !Object.values(transaction.evidence).some(Boolean)) return;
  transaction.evidence = Object.fromEntries(
    Object.keys(transaction.evidence).map((key) => [key, null])
  );
  const issues = transactionIssues(transaction);
  if (issues.length)
    throw new Error(`QA restart could not withdraw delivery evidence: ${issues[0]}`);
  writeJsonAtomic(transactionPath, transaction, { directoryMode: 0o700, fileMode: 0o600 });
}

function restartLocked({
  options,
  root,
  relative,
  directory,
  sessionPath,
  transactionBytes,
  withdrawEvidence,
}) {
  const { validateSession, writeSession } = require("./dev-session-schema");
  const sessionBytes = readProjectInput(root, relative, MAX_BYTES).bytes;
  const session = JSON.parse(sessionBytes);
  if (session.schema_version !== 3 || validateSession(session).length)
    throw new Error("QA restart requires a valid schema-v3 session");
  if (!["active", "blocked"].includes(session.status))
    throw new Error("QA restart requires an active or blocked session");
  const phases = session.routing.required_phases;
  if (
    !session.routing.required_gates.includes("qa") ||
    !phases.includes("qa") ||
    !phases.includes("review") ||
    phases.indexOf("qa") > phases.indexOf("review")
  )
    throw new Error("QA restart requires a session routed through QA and then Review");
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

  // Replaying a completed restart is idempotent; it still finishes withdrawal.
  const lastRestart = session.routing.qa_restarts?.at(-1);
  if (lastRestart && !session.evidence.qa) {
    const prior = parseManifest(readProjectInput(root, lastRestart.archive.path, MAX_BYTES).bytes);
    if (prior.commit === options.commit && prior.reason === options.reason.trim()) {
      withdrawEvidence();
      return {
        session,
        archive: lastRestart.archive,
        integrity_issues: prior.integrity_issues,
        idempotent: true,
      };
    }
  }

  const qaDirectory = path.join(root, directory, "qa");
  const archiveRelative =
    unfinishedArchive(root, directory, session) ||
    `${directory}/recovery/restart-qa/${digest(sessionBytes).slice(7)}`;
  const archiveRoot = path.join(root, archiveRelative);
  const manifestRelative = `${archiveRelative}/manifest.json`;
  const archivedQa = path.join(archiveRoot, "qa");

  let manifest;
  let manifestBytes;
  const resumed = fs.existsSync(path.join(root, manifestRelative));
  if (resumed) {
    // Resume an interrupted restart of this exact session from its manifest.
    manifestBytes = readProjectInput(root, manifestRelative, MAX_BYTES).bytes;
    manifest = parseManifest(manifestBytes);
    if (
      manifest.archived_session.run_id !== session.run_id ||
      manifest.commit !== options.commit ||
      manifest.reason !== options.reason.trim()
    )
      throw new Error(
        "an existing QA restart archive does not match this request; re-observe first"
      );
    if (fs.existsSync(qaDirectory))
      throw new Error("QA restart found both live and archived QA directories; re-observe first");
  } else {
    if ((session.routing.qa_restarts?.length || 0) >= MAX_RESTARTS)
      throw new Error(`QA restart limit of ${MAX_RESTARTS} reached for this session`);
    // Integrity is judged on the live history. After an interrupted move the
    // live report is gone, which is itself damage.
    const issues = integrityIssues(
      root,
      session,
      path.join(qaDirectory, "report.json"),
      path.join(archivedQa, "report.json")
    );
    if (issues.length === 0)
      throw new Error("QA history is intact; continue with the normal QA re-verification instead");
    // Move first so the archived snapshot cannot change, then hash exactly it.
    // Record the exact pre-move session and transaction first, so an interrupted
    // move resumes with the original bytes even if the session changes later.
    const intentRelative = `${archiveRelative}/intent.json`;
    let intent;
    if (fs.existsSync(path.join(root, intentRelative))) {
      intent = JSON.parse(readProjectInput(root, intentRelative, MAX_BYTES).bytes.toString("utf8"));
      if (
        intent?.schema_version !== 1 ||
        typeof intent.session !== "string" ||
        JSON.parse(intent.session).run_id !== session.run_id ||
        intent.commit !== options.commit ||
        intent.reason !== options.reason.trim() ||
        !Array.isArray(intent.integrity_issues)
      )
        throw new Error(
          "QA restart intent does not match this session and request; re-observe first"
        );
      // The withdrawn evidence must be exactly what the intent archived.
      if ((intent.transaction ?? null) !== transactionBytes)
        throw new Error(
          "the release transaction changed since the interrupted restart began; re-observe first"
        );
    } else {
      intent = {
        schema_version: 1,
        commit: options.commit,
        reason: options.reason.trim(),
        recorded_at: new Date().toISOString(),
        session: sessionBytes.toString("utf8"),
        transaction: transactionBytes,
        integrity_issues: issues.slice(0, MAX_REPORTED_ISSUES),
        integrity_issue_count: issues.length,
      };
      if (Buffer.byteLength(JSON.stringify(intent, null, 2)) + 1 > MAX_BYTES)
        throw new Error("QA restart intent exceeds its byte budget");
      writeProjectJsonAtomic(root, intentRelative, intent, {
        replace: false,
        fileMode: 0o600,
        directoryMode: 0o700,
      });
    }
    if (fs.existsSync(qaDirectory)) {
      if (fs.existsSync(archivedQa))
        throw new Error("QA restart found both live and archived QA directories; re-observe first");
      fs.renameSync(qaDirectory, archivedQa);
    }
    // Until the manifest exists, a validation failure puts the live QA back.
    // The intent authenticates this archive, so whichever invocation moved it,
    // an unmanifested archive is rolled back when the live directory is absent.
    const rollback = (error) => {
      if (
        !fs.existsSync(path.join(root, manifestRelative)) &&
        fs.existsSync(archivedQa) &&
        !fs.existsSync(qaDirectory)
      )
        fs.renameSync(archivedQa, qaDirectory);
      // With QA restored and no manifest, the intent-only directory is inert.
      if (!fs.existsSync(path.join(root, manifestRelative)) && !fs.existsSync(archivedQa))
        fs.rmSync(archiveRoot, { recursive: true, force: true });
      throw error;
    };
    try {
      // The moved snapshot must still hold the exact accepted report bytes that
      // eligibility was judged on.
      const latestAnchor = session.evidence.qa.qa_run_anchors.at(-1);
      const archivedReport = path.join(archivedQa, "report.json");
      if (
        !fs.existsSync(archivedReport) ||
        digest(boundedReport(root, archivedReport)).slice(7) !==
          String(latestAnchor.report_sha256).replace(/^sha256:/, "")
      )
        throw new Error("the QA report changed while it was being archived; re-run restart-qa");
      const files = fs.existsSync(archivedQa) ? listEntries(archivedQa) : [];
      let totalBytes = 0;
      for (const absolute of files) {
        const size = fs.lstatSync(absolute).size;
        if (size > MAX_ARCHIVED_FILE_BYTES)
          throw new Error(`QA restart refuses an oversized QA file: ${path.basename(absolute)}`);
        totalBytes += size;
        if (totalBytes > MAX_ARCHIVED_TOTAL_BYTES)
          throw new Error("QA restart archive exceeds the QA evidence byte budget");
      }
      manifest = {
        schema_version: 1,
        commit: options.commit,
        reason: options.reason.trim(),
        recorded_at: intent.recorded_at,
        session: intent.session,
        integrity_issues: intent.integrity_issues,
        integrity_issue_count: intent.integrity_issue_count,
        // The exact release transaction before its evidence is withdrawn.
        transaction: intent.transaction ?? null,
        intent_sha256: digest(
          readProjectInput(root, `${archiveRelative}/intent.json`, MAX_BYTES).bytes
        ),
        files: files.map((absolute) => entryRecord(root, archivedQa, absolute)),
      };
      manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
      if (manifestBytes.length > MAX_BYTES)
        throw new Error("QA restart manifest exceeds its byte budget");
      writeProjectJsonAtomic(root, manifestRelative, manifest, {
        replace: false,
        fileMode: 0o600,
        directoryMode: 0o700,
      });
    } catch (error) {
      if (!fs.existsSync(path.join(root, manifestRelative))) rollback(error);
      throw error;
    }
  }
  const binding = { path: manifestRelative, sha256: digest(manifestBytes) };
  verifyArchivedFiles(root, binding, manifest);
  const next = restartedSession(session, manifest, binding);
  withdrawEvidence();
  writeSession(sessionPath, next);
  return {
    session: next,
    archive: binding,
    integrity_issues: manifest.integrity_issues,
    ...(resumed ? { resumed: true } : {}),
  };
}

// The one closed validator for restart manifests; every caller consumes its result.
function parseManifest(bytes) {
  const manifest = JSON.parse(bytes);
  const fields = new Set([
    "schema_version",
    "commit",
    "reason",
    "recorded_at",
    "session",
    "integrity_issues",
    "integrity_issue_count",
    "transaction",
    "intent_sha256",
    "files",
  ]);
  const fileValid = (file) =>
    file &&
    typeof file.path === "string" &&
    (typeof file.symlink === "string"
      ? Object.keys(file).sort().join(",") === "path,symlink"
      : Object.keys(file).sort().join(",") === "bytes,path,sha256" &&
        /^sha256:[a-f0-9]{64}$/.test(file.sha256) &&
        Number.isInteger(file.bytes));
  if (
    !manifest ||
    typeof manifest !== "object" ||
    Object.keys(manifest).some((key) => !fields.has(key)) ||
    manifest.schema_version !== 1 ||
    !/^[a-f0-9]{40,64}$/.test(manifest.commit || "") ||
    typeof manifest.reason !== "string" ||
    !manifest.reason.trim() ||
    Number.isNaN(Date.parse(manifest.recorded_at || "")) ||
    typeof manifest.session !== "string" ||
    !Array.isArray(manifest.integrity_issues) ||
    !(
      manifest.integrity_issue_count === undefined ||
      Number.isInteger(manifest.integrity_issue_count)
    ) ||
    !(
      manifest.transaction === undefined ||
      manifest.transaction === null ||
      typeof manifest.transaction === "string"
    ) ||
    !Array.isArray(manifest.files) ||
    manifest.files.length > MAX_ARCHIVED_FILES ||
    manifest.integrity_issues.length > MAX_REPORTED_ISSUES ||
    !manifest.files.every(fileValid) ||
    !(manifest.intent_sha256 === undefined || /^sha256:[a-f0-9]{64}$/.test(manifest.intent_sha256))
  )
    throw new Error("QA restart manifest is not a valid schema_version 1 manifest");
  // Nested JSON is validated here too, so callers never parse it independently.
  let archivedSession;
  try {
    archivedSession = JSON.parse(manifest.session);
    if (typeof manifest.transaction === "string") JSON.parse(manifest.transaction);
  } catch {
    throw new Error("QA restart manifest holds unparseable session or transaction bytes");
  }
  if (typeof archivedSession?.run_id !== "string")
    throw new Error("QA restart manifest session has no run_id");
  return { ...manifest, archived_session: archivedSession };
}

// Every archived file must still match the manifest that the session binds.
function verifyArchivedFiles(root, binding, manifest) {
  const archiveRelative = path.posix.dirname(binding.path);
  if (manifest.intent_sha256) {
    let intentBytes;
    try {
      intentBytes = readProjectInput(root, `${archiveRelative}/intent.json`, MAX_BYTES).bytes;
    } catch (error) {
      throw new Error(`QA restart archive is missing intent.json: ${error.message}`);
    }
    if (digest(intentBytes) !== manifest.intent_sha256)
      throw new Error("QA restart archive file changed: intent.json");
  }
  // The archived file set must be exactly the manifest's: nothing added later.
  const archivedQa = path.join(root, archiveRelative, "qa");
  const onDisk = fs.existsSync(archivedQa)
    ? listEntries(archivedQa).map(
        (absolute) => `qa/${path.relative(archivedQa, absolute).split(path.sep).join("/")}`
      )
    : [];
  const listed = manifest.files.map((file) => file.path).sort();
  if (JSON.stringify(onDisk) !== JSON.stringify(listed))
    throw new Error("QA restart archive file set does not match its manifest");
  for (const file of manifest.files) {
    if (typeof file?.path !== "string" || file.path.split("/").includes(".."))
      throw new Error("QA restart manifest names a file outside its archive");
    if (typeof file.symlink === "string") {
      const absolute = path.join(root, archiveRelative, file.path);
      if (!fs.lstatSync(absolute).isSymbolicLink() || fs.readlinkSync(absolute) !== file.symlink)
        throw new Error(`QA restart archive file changed: ${file.path}`);
      continue;
    }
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
    const archived = manifest.archived_session;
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
function assertQaRestartDeliveryReady(session, transaction, effect) {
  // An interrupted restart (QA moved, session not yet saved) blocks delivery
  // until restart-qa is run again and finishes.
  const sessionDirectory = `.pm/dev-sessions/${session.slug}`;
  if (
    session.source?.repo_root &&
    session.routing &&
    unfinishedArchive(session.source.repo_root, sessionDirectory, session)
  )
    throw new Error(
      "an interrupted QA restart must be finished (run restart-qa again) before delivery"
    );
  if (!session.routing?.qa_restarts) return;
  const lastRestart = session.routing.qa_restarts.at(-1);
  const restartedAt = Date.parse(lastRestart.recorded_at);
  const prepared = transaction?.release?.prepared_commit;
  const current = (evidence) => evidence?.verified_commit || evidence?.commit;
  const after = (evidence) => Date.parse(evidence?.recorded_at || "") >= restartedAt;
  // Inexpensive state checks first.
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
    runGit(["rev-parse", "HEAD"], session.source.worktree) !== prepared ||
    runGit(["branch", "--show-current"], session.source.worktree) !== session.source.branch
  )
    throw new Error(
      "a restarted QA lineage requires new QA and fresh Review at the prepared commit before delivery"
    );
  // The same canonical evidence check first-QA recovery uses: every required
  // binding fresh since the restart, re-hashed, and the gate manifest passing.
  assertCanonicalDeliveryEvidence(
    session,
    transaction,
    effect,
    lastRestart.recorded_at,
    "QA restart"
  );
  assertQaRestartArchives(session);
}

// Every project-relative path a recorded restart archive holds, for cleanup,
// after full verification. A completion retry may already hold the relocated
// binding while files are still in the active session: fall back to that path.
function archivedPaths(root, entry, activeDir) {
  let binding = entry.archive;
  if (!fs.existsSync(path.join(root, binding.path)) && activeDir) {
    const completedRoot = path.join(path.dirname(activeDir), "completed", path.basename(activeDir));
    const absolute = path.join(root, binding.path);
    const relative = path.relative(completedRoot, absolute).split(path.sep);
    // completed/<slug>/<run_id>/... -> active/...
    if (relative.length > 1 && !relative[0].startsWith(".."))
      binding = {
        ...binding,
        path: path
          .relative(root, path.join(activeDir, ...relative.slice(1)))
          .split(path.sep)
          .join("/"),
      };
  }
  const manifestBytes = readProjectInput(root, binding.path, MAX_BYTES).bytes;
  if (digest(manifestBytes) !== binding.sha256)
    throw new Error("QA restart archive manifest hash changed");
  const manifest = parseManifest(manifestBytes);
  verifyArchivedFiles(root, binding, manifest);
  const archiveRelative = path.posix.dirname(binding.path);
  return [
    binding.path,
    `${archiveRelative}/intent.json`,
    ...manifest.files.map((file) => path.posix.join(archiveRelative, file.path)),
  ];
}

module.exports = {
  archivedPaths,
  restartQa,
  assertQaRestartArchives,
  assertQaRestartDeliveryReady,
  relocateQaRestarts,
};

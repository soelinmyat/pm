"use strict";

// Scripted writer for the canonical Dev gate manifest. A passed row is derived
// only from the session's recorded phase evidence at the worktree HEAD, the
// gate's own checker is rerun, and the candidate manifest must pass
// dev-gate-check for that gate before anything is written. Agents call this
// instead of hand-editing gates.json.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { loadDevSession } = require("./dev-session-location");
const { readProjectInput } = require("./project-file");
const { immutableCaptureRoute } = require("./design-critique-capture-path");

// Gate names and statuses come from the checker so the writer can never
// accept a row the checker rejects. Required lazily: the checker is heavy and
// tests inject their own deps.
function gateVocabulary() {
  const { DEFAULT_REQUIRED_GATES, VALID_STATUSES } = require("../dev-gate-check");
  return { names: new Set(DEFAULT_REQUIRED_GATES), statuses: VALID_STATUSES };
}

function defaultDeps() {
  const gateCheck = require("../dev-gate-check");
  return {
    head: (root) => gateCheck.currentGitCommit(root),
    resolveContext: (input) => gateCheck.resolveEnforcementContext(input),
    checkManifest: gateCheck.checkGateManifest,
    checkDesignCritique: (options) =>
      require("../design-critique-check").checkDesignCritique(options),
    checkDesignDirector: (options) =>
      require("./design-director-report").checkDesignDirector(options),
    validateQa: gateCheck.validateCanonicalQaDeliveryEvidence,
    isAncestor: (root, ancestor, descendant) =>
      require("./review-freshness").isAncestor(root, ancestor, descendant),
  };
}

function gateError(message) {
  return new Error(message);
}

function formatIssues(issues) {
  return issues
    .slice(0, 5)
    .map((item) => `${item.path ?? item.file}: ${item.message}`)
    .join("; ");
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

// The session must be the one the delivery checker resolves for its source
// worktree: either the sibling copy there or, in the default Dev layout, the
// originating session in another registered worktree. The manifest and every
// Review, QA and critique artifact stay local to the source worktree.
function resolveSessionLayout(sessionPath, session, { allowDetached = false } = {}) {
  const worktree = session?.source?.worktree;
  if (typeof worktree !== "string" || !path.isAbsolute(worktree))
    throw gateError("gate writes require a session with an absolute source.worktree");
  const slug = String(session.slug);
  let root;
  let resolvedSession;
  let canonical;
  try {
    root = fs.realpathSync(worktree);
    resolvedSession = fs.realpathSync(sessionPath);
    canonical = fs.realpathSync(loadDevSession(root, { slug, allowDetached }).path);
  } catch (error) {
    throw gateError(`gate writes require the canonical session for ${worktree}: ${error.message}`);
  }
  if (resolvedSession !== canonical)
    throw gateError(`gate writes require the canonical session ${canonical}`);
  const sessionDir = path.join(root, ".pm", "dev-sessions", slug);
  const local = path.relative(root, resolvedSession);
  return {
    root,
    sessionDir,
    // A session outside the worktree is anchored by its absolute path, which
    // the checker resolves as-is.
    sessionRef: local.startsWith("..") || path.isAbsolute(local) ? resolvedSession : toPosix(local),
    sessionDirRel: toPosix(path.relative(root, sessionDir)),
    manifestPath: path.join(sessionDir, "gates.json"),
  };
}

function projectRelative(root, file) {
  const absolute = path.isAbsolute(file) ? file : path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw gateError(`artifact ${file} is outside the project root`);
  return toPosix(relative);
}

function loadManifest(manifestPath, session) {
  if (!fs.existsSync(manifestPath))
    return {
      schema_version: 1,
      run_id: session.run_id,
      size: session.task?.size ?? null,
      kind: session.task?.kind ?? null,
      gates: [],
    };
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw gateError(`cannot read existing gate manifest: ${error.message}`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    throw gateError("existing gate manifest must be an object");
  if (manifest.schema_version !== 1)
    throw gateError("existing gate manifest schema_version must equal 1");
  if (manifest.run_id !== session.run_id)
    throw gateError(
      `existing gate manifest run_id ${manifest.run_id} does not match session run ${session.run_id}`
    );
  if (!Array.isArray(manifest.gates))
    throw gateError("existing gate manifest gates must be an array");
  return manifest;
}

// Returns the passing records for the gate's evidence phase at HEAD, and
// whether they were reached through recertification.
function currentPassingEvidence(session, name, head) {
  const { currentPassingRecords } = require("../dev-gate-check");
  const { contract, records, passing } = currentPassingRecords(session, name, head);
  const phaseEvidence = session.evidence?.[contract.phase];
  if (passing.length === 0)
    throw gateError(
      `no passing ${contract.kind} evidence for ${contract.phase} at HEAD ${head}; record or recertify it first`
    );
  return {
    contract,
    phaseEvidence,
    records: records || [],
    passing,
    recertified: phaseEvidence.commit !== head,
  };
}

function reviewRowFields(layout) {
  const reviewDir = path.join(layout.sessionDir, "review");
  const reportPath = path.join(reviewDir, "report.json");
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch (error) {
    throw gateError(
      `review gate requires ${projectRelative(layout.root, reportPath)}: ${error.message}`
    );
  }
  const lenses = Array.isArray(report?.coverage?.completed) ? [...report.coverage.completed] : [];
  if (report?.human_report === null) {
    return {
      artifact: `${layout.sessionDirRel}/review/report.json`,
      evidence_kind: "review-report-v1",
      report_sha256: sha256(fs.readFileSync(reportPath)),
      lenses,
    };
  }
  const renderManifest = path.join(reviewDir, "renders", "manifest.json");
  let renderBytes;
  try {
    renderBytes = fs.readFileSync(renderManifest);
  } catch (error) {
    throw gateError(`review gate requires its render manifest: ${error.message}`);
  }
  return {
    artifact: `${layout.sessionDirRel}/review/report.html`,
    evidence_kind: "review-report-v1",
    render_manifest: `${layout.sessionDirRel}/review/renders/manifest.json`,
    render_manifest_sha256: sha256(renderBytes),
    lenses,
  };
}

function retainedDesignPath(base, relative, basename, report) {
  if (!relative.startsWith(`${base}/runs/`) || path.posix.basename(relative) !== basename)
    return false;
  try {
    const namespace = immutableCaptureRoute(`${path.posix.dirname(relative)}/route.json`);
    return Boolean(
      namespace &&
      (!report || (report.run_id === namespace.runId && report.rounds === namespace.round))
    );
  } catch {
    return false;
  }
}

// The critique chain is always rerun. A fresh critique is checked at HEAD
// against the base the enforcement context already resolved. A recertified
// critique is bound to the commit it captured, so it is rerun at that commit
// without the HEAD-bound Git identity checks. It gets no base commit: the
// route's own base is the only record of it, so comparing the two proves nothing.
// A recertified phase whose critique was re-captured at HEAD (its route source
// commit is HEAD) is held to the full HEAD-bound check instead. One re-captured
// at a later commit that is not HEAD is rerun at that route source commit,
// since the captures are bound to it rather than to the original evidence.
// On that path the checker's own source-commit comparison is trivially met, so
// the ancestry proof below (original, then route source, then HEAD) is the guard.
// A Design Director report is its own artifact: there is no capture chain to
// rerun. The report is rechecked at the commit its evidence is bound to, which
// is HEAD unless the phase was recertified.
function designDirectorRowFields(layout, session, head, evidence, deps, reportPath) {
  if (!reportPath.startsWith(`${layout.sessionDirRel}/design-critique/director/`))
    throw gateError("Design Director report must belong to this session");
  if (evidence.recertified)
    require("./design-director-mechanical").assertDirectorCarryForward(
      session,
      evidence.phaseEvidence.commit,
      head
    );
  const result = deps.checkDesignDirector({
    root: layout.root,
    reportPath,
    commit: evidence.recertified ? evidence.phaseEvidence.commit : head,
    runId: session.run_id,
  });
  if (!result?.ok)
    throw gateError(`design-director check failed: ${formatIssues(result?.issues || [])}`);
  if (result.outcome !== "passed")
    throw gateError("Design Critique requires an approved Design Director report");
  // The row certifies the approval the session recorded, not whatever valid
  // report now sits at that path.
  const anchor = evidence.phaseEvidence.recovery_history?.at(-1);
  if (
    anchor?.outcome !== "passed" ||
    anchor.report?.path !== reportPath ||
    anchor.report.sha256 !== result.report_sha256 ||
    anchor.run_id !== result.run_id ||
    anchor.round !== result.review ||
    anchor.commit !== result.commit
  )
    throw gateError("retained passing Design Director report binding changed");
  return { artifact: reportPath, evidence_kind: "design-director-report-v1" };
}

function designCritiqueRowFields(layout, head, context, evidence, deps, session) {
  const base = `${layout.sessionDirRel}/design-critique`;
  const directorArtifact = evidence.passing[0]?.artifact;
  if (typeof directorArtifact === "string" && directorArtifact.trim()) {
    const { isDirectorReportPath } = require("./design-director-report");
    let candidate = null;
    try {
      candidate = projectRelative(layout.root, directorArtifact.trim());
    } catch {
      // Evidence outside the project is handled by the capture path below.
    }
    if (candidate && isDirectorReportPath(candidate))
      return designDirectorRowFields(layout, session, head, evidence, deps, candidate);
  }
  const paths = {
    root: layout.root,
    routePath: `${base}/route.json`,
    capturesPath: `${base}/captures.json`,
    reportPath: `${base}/report.json`,
  };
  // A phase-bound retained report takes precedence over the discovery copy.
  // An earlier report may still occupy that original path because its frozen
  // HTML and predecessor lineage authenticate those exact bytes.
  const phaseArtifact = evidence.passing[0]?.artifact;
  let phaseHtmlArtifact = null;
  let finalized = false;
  const anchor = evidence.phaseEvidence.recovery_history?.at(-1);
  if (typeof phaseArtifact === "string" && phaseArtifact.trim()) {
    const artifactPath = projectRelative(layout.root, phaseArtifact);
    const relative = artifactPath.endsWith("/report.html")
      ? `${path.posix.dirname(artifactPath)}/report.json`
      : artifactPath;
    finalized = path.posix.basename(relative) === "report-final.json";
    const name = finalized ? "report-final.json" : "report.json";
    if (relative !== paths.reportPath && !retainedDesignPath(base, relative, name))
      throw gateError(
        "design-critique phase artifact must select this session's exact bounded run/round report"
      );
    if (
      finalized &&
      (!/\/attempt-[1-9][0-9]*$/.test(path.posix.dirname(relative)) ||
        anchor?.outcome !== "passed" ||
        anchor.report?.path !== relative)
    )
      throw gateError(
        "finalized Design Critique attempt requires its exact passing recovery anchor"
      );
    if (artifactPath !== relative) {
      readProjectInput(layout.root, artifactPath, 4 * 1024 * 1024);
      phaseHtmlArtifact = artifactPath;
    }
    paths.reportPath = relative;
  }
  // The selected report binds its exact retained inputs. Restrict selection
  // to this session, then let the full checker validate every binding/hash,
  // predecessor, execution receipt and current source identity as before.
  let reportOutcome;
  let retainedReviewReport;
  const reportDirectory = path.posix.dirname(paths.reportPath);
  const namespace = immutableCaptureRoute(`${reportDirectory}/route.json`);
  if (namespace?.attempt) {
    const anchored = anchor?.report?.path === paths.reportPath;
    if (
      (session.phase === "design-critique" && namespace.attempt !== session.phase_attempt) ||
      (anchored && namespace.attempt !== anchor.attempt) ||
      (session.phase !== "design-critique" && !anchored)
    )
      throw gateError("interrupted report must match its recorded Dev attempt");
  }
  const htmlArtifact = `${reportDirectory}/${finalized ? "report-final.html" : "report.html"}`;
  if (fs.existsSync(path.join(layout.root, paths.reportPath))) {
    const bytes = readProjectInput(layout.root, paths.reportPath, 4 * 1024 * 1024).bytes;
    const report = JSON.parse(bytes);
    reportOutcome = report.outcome;
    if (
      paths.reportPath !== `${base}/report.json` &&
      !retainedDesignPath(base, paths.reportPath, path.posix.basename(paths.reportPath), report)
    )
      throw gateError("design-critique phase artifact run/round must match its report");
    if (anchor?.outcome === "passed" && anchor.report?.path === paths.reportPath) {
      if (
        anchor.run_id !== report.run_id ||
        anchor.round !== report.rounds ||
        anchor.commit !== report.commit ||
        anchor.commit !== evidence.phaseEvidence.commit ||
        anchor.report.sha256 !== sha256(bytes)
      )
        throw gateError("retained passing Design Critique report binding changed");
      retainedReviewReport = anchor.report;
    }
    if (
      /\/attempt-[1-9][0-9]*$/.test(reportDirectory) &&
      report.human_report?.path !== htmlArtifact
    )
      throw gateError("Design Critique HTML must belong to the selected attempt");
    if (phaseHtmlArtifact && report.human_report?.path !== phaseHtmlArtifact)
      throw gateError(
        "legacy design-critique HTML evidence must match the selected report's human artifact"
      );
    if (finalized && report.reviews?.path !== `${reportDirectory}/reviews-final.json`)
      throw gateError("finalized Design Critique reviews must belong to the selected attempt");
    const directories = [];
    for (const [binding, option] of [
      ["route", "routePath"],
      ["captures", "capturesPath"],
    ]) {
      const file = report?.[binding]?.path;
      if (typeof file !== "string" || !file.trim())
        throw gateError(`design-critique report.${binding}.path must name its bound input`);
      const relative = projectRelative(layout.root, file);
      const name = finalized && binding === "captures" ? "captures-final.json" : `${binding}.json`;
      if (relative !== `${base}/${name}` && !retainedDesignPath(base, relative, name, report))
        throw gateError(
          `design-critique report.${binding}.path must select this session's exact bounded run/round`
        );
      directories.push(path.posix.dirname(relative));
      paths[option] = relative;
    }
    if (directories[0] !== directories[1])
      throw gateError("design-critique report inputs must select the same run/round");
    if (
      paths.reportPath !== `${base}/report.json` &&
      path.posix.dirname(paths.reportPath) !== directories[0]
    )
      throw gateError("design-critique phase report and inputs must select the same run/round");
  } else if (paths.reportPath !== `${base}/report.json`) {
    throw gateError("design-critique phase report is missing");
  }
  const sourceCommit = routeSourceCommit(layout.root, paths.routePath);
  const recertifiedOffHead = evidence.recertified && sourceCommit !== head;
  const original = evidence.phaseEvidence.commit;
  if (recertifiedOffHead && sourceCommit && sourceCommit !== original) {
    const betweenOriginalAndHead =
      deps.isAncestor(layout.root, original, sourceCommit) &&
      deps.isAncestor(layout.root, sourceCommit, head);
    if (!betweenOriginalAndHead) {
      throw gateError(
        `could not prove design-critique route source ${sourceCommit} descends from ${original} and precedes HEAD`
      );
    }
  }
  const options = recertifiedOffHead
    ? {
        ...paths,
        commit: sourceCommit || original,
        baseRef: context.authoritativeBaseRef,
        verifyGit: false,
      }
    : {
        ...paths,
        commit: head,
        baseRef: context.authoritativeBaseRef,
        baseCommit: context.authoritativeBaseCommit,
        verifyRemote: false,
      };
  const result = deps.checkDesignCritique({
    ...options,
    ...(retainedReviewReport ? { retainedReviewReport } : {}),
  });
  if (!result?.ok)
    throw gateError(`design-critique check failed: ${formatIssues(result?.issues || [])}`);
  if (reportOutcome !== "passed")
    throw gateError("Design Critique requires an explicitly passed report");
  return { artifact: htmlArtifact };
}

function routeSourceCommit(root, routePath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, routePath), "utf8"))?.source?.commit ?? null;
  } catch {
    return null;
  }
}

function qaRowFields(layout, session, evidence, head, manifestPath, deps, context = {}) {
  const issues = [];
  deps.validateQa(
    session,
    evidence.records,
    head,
    manifestPath,
    issues,
    context.authoritativeBaseCommit || null
  );
  if (issues.length > 0) throw gateError(`QA check failed: ${formatIssues(issues)}`);
  const report = evidence.passing.find((record) => typeof record.artifact === "string");
  // In the default split layout the QA report stays beside the originating
  // session, which the checker resolves by its absolute path.
  const absolute = path.resolve(layout.root, report.artifact.trim());
  const local = path.relative(layout.root, absolute);
  if (local.startsWith("..") || path.isAbsolute(local)) return { artifact: absolute };
  return { artifact: toPosix(local) };
}

function evidenceArtifact(layout, evidence) {
  const { artifactExists } = require("../dev-gate-check");
  const withArtifact = evidence.passing.find(
    (record) => typeof record.artifact === "string" && artifactExists(record.artifact, layout.root)
  );
  if (withArtifact) {
    try {
      return projectRelative(layout.root, withArtifact.artifact.trim());
    } catch {
      // Evidence outside the project falls back to the session anchor below.
    }
  }
  return `${layout.sessionRef}#evidence.${evidence.contract.phase}`;
}

function isFailedLegacySimplify(gate) {
  return gate?.name === "simplify" && (gate.status === "failed" || gate.status === "blocked");
}

function validateRequest({ name, status, reason, artifact }) {
  const vocabulary = gateVocabulary();
  if (!vocabulary.names.has(name))
    throw Object.assign(gateError(`unknown gate ${name}`), { invalidInput: true });
  if (!vocabulary.statuses.has(status))
    throw Object.assign(gateError(`invalid gate status ${status}`), { invalidInput: true });
  if (status === "passed" && (reason || artifact))
    throw Object.assign(
      gateError("a passed gate derives its artifact from evidence; omit --reason and --artifact"),
      { invalidInput: true }
    );
  if (status !== "passed" && !String(reason || "").trim())
    throw Object.assign(gateError(`--reason is required for a ${status} gate`), {
      invalidInput: true,
    });
}

// Builds and validates the candidate manifest without writing it.
function planGateWrite(request, deps = defaultDeps()) {
  const { sessionPath, session, name } = request;
  const status = request.status || "passed";
  const reason = request.reason || "";
  validateRequest({ name, status, reason, artifact: request.artifact });
  // Passed and skipped rows are judged against the authoritative delivery
  // base. Recording a failure must work offline and on a detached HEAD, and
  // no checker reads the base for those rows.
  const enforce = status === "passed" || status === "skipped";
  const layout = resolveSessionLayout(sessionPath, session, { allowDetached: !enforce });
  const head = deps.head(layout.root);
  const now = request.now || new Date().toISOString();
  const manifest = loadManifest(layout.manifestPath, session);
  const context = deps.resolveContext({
    cwd: layout.root,
    session,
    enforce,
    currentCommit: head,
    remote: session.source?.delivery_remote,
  });

  let row;
  if (status === "passed") {
    const evidence = currentPassingEvidence(session, name, head);
    let fields;
    if (name === "review") fields = reviewRowFields(layout);
    else if (name === "design-critique")
      fields = designCritiqueRowFields(layout, head, context, evidence, deps, session);
    else if (name === "qa")
      fields = qaRowFields(layout, session, evidence, head, layout.manifestPath, deps, context);
    else fields = { artifact: evidenceArtifact(layout, evidence) };
    row = {
      name,
      status,
      commit: evidence.recertified ? evidence.phaseEvidence.commit : head,
      artifact: fields.artifact,
      reason: "",
      checked_at: now,
      ...(evidence.recertified ? { verified_commit: head, verified_at: now } : {}),
    };
    for (const [key, value] of Object.entries(fields)) if (key !== "artifact") row[key] = value;
  } else {
    row = {
      name,
      status,
      commit: head,
      artifact: request.artifact ? projectRelative(layout.root, request.artifact) : "",
      reason: reason.trim(),
      checked_at: now,
    };
  }

  // Review absorbed the legacy simplify gate, so a passed Review retires a
  // recorded simplify failure instead of being blocked by it forever.
  const retired = [];
  const gates = manifest.gates.filter((gate) => {
    if (gate?.name === name) return false;
    if (name === "review" && status === "passed" && isFailedLegacySimplify(gate)) {
      retired.push(gate.name);
      return false;
    }
    return true;
  });
  const index = manifest.gates.findIndex((gate) => gate?.name === name);
  if (index === -1) gates.push(row);
  else gates.splice(index, 0, row);
  const candidate = { ...manifest, gates };

  const result = deps.checkManifest(candidate, {
    currentCommit: head,
    currentBranch: context.currentBranch,
    manifestPath: layout.manifestPath,
    artifactRoot: layout.root,
    requiredGates: [name],
    changedFiles: context.changedFiles,
    runId: session.run_id,
    canonicalSession: session,
    requireSessionBinding: true,
    authoritativeBaseRef: context.authoritativeBaseRef,
    authoritativeBaseCommit: context.authoritativeBaseCommit,
    authoritativePushUrlSha256: context.authoritativePushUrlSha256,
    reviewEvidenceMode: "enforce",
  });
  // A recorded failure is the requested outcome, not a reason to refuse it.
  // Neither is an existing unresolved legacy simplify row, which only a
  // passed review retires.
  const recordedOutcomes = new Set([
    `required gate ${name} is ${status}`,
    "legacy gate simplify is failed — resolve or remove it",
    "legacy gate simplify is blocked — resolve or remove it",
  ]);
  const issues = (result?.issues || []).filter(
    (item) => !(status !== "passed" && status !== "skipped" && recordedOutcomes.has(item.message))
  );
  if (issues.length > 0) {
    const hint = gates.some(isFailedLegacySimplify)
      ? "; a passed review gate retires the legacy simplify row"
      : "";
    throw gateError(`gate ${name} failed dev-gate-check: ${formatIssues(issues)}${hint}`);
  }
  return { manifestPath: layout.manifestPath, manifest: candidate, row, retired };
}

// Completion must revalidate the retained skip, never turn it into passed
// phase evidence or refresh its commit merely because source is inspected.
function hasCurrentUiSkip(session, name, head) {
  if (!["design-critique", "qa"].includes(name)) return false;
  try {
    const root = session.source.worktree;
    const sessionPath = loadDevSession(root, { slug: session.slug }).path;
    const layout = resolveSessionLayout(sessionPath, session);
    const relative = projectRelative(root, layout.manifestPath);
    const manifest = JSON.parse(readProjectInput(root, relative, 4 * 1024 * 1024).bytes);
    const row = manifest.gates?.find((gate) => gate.name === name);
    if (row?.status !== "skipped" || row.commit !== head) return false;
    const deps = defaultDeps();
    const context = deps.resolveContext({
      cwd: root,
      session,
      enforce: true,
      currentCommit: head,
      remote: session.source.delivery_remote,
    });
    const checked = deps.checkManifest(manifest, {
      currentCommit: head,
      currentBranch: context.currentBranch,
      manifestPath: layout.manifestPath,
      artifactRoot: root,
      requiredGates: [name],
      changedFiles: context.changedFiles,
      runId: session.run_id,
      canonicalSession: session,
      requireSessionBinding: true,
      authoritativeBaseRef: context.authoritativeBaseRef,
      authoritativeBaseCommit: context.authoritativeBaseCommit,
      authoritativePushUrlSha256: context.authoritativePushUrlSha256,
      reviewEvidenceMode: "enforce",
    });
    return checked.ok;
  } catch {
    return false;
  }
}

module.exports = { planGateWrite, defaultDeps, hasCurrentUiSkip, resolveSessionLayout };

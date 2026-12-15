#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  OBSERVATION_ASSURANCE_LEVEL,
  OBSERVATION_PRODUCER,
  VIEWPORTS: REVIEW_RENDER_VIEWPORTS,
  isCanonicalFullPageHeight,
  invocationConfigurationDigest,
  validateMetrics,
} = require("./artifact-render-check");
const { inspectPdfBytes, inspectPngBytes } = require("./lib/media-inspect");
const { gitExec, trustedDiffArgs } = require("./lib/git-env");
const { readProjectInput } = require("./lib/project-file");
const { MAX_HTML_BYTES, MAX_JSON_BYTES } = require("./lib/review-limits");
const { isUiImpactPath } = require("./lib/ui-impact");
const { deriveSessionSlug } = require("./lib/session-slug");
const { resolveGateEvidenceContract } = require("./lib/dev-session-schema");
const { checkQaReport } = require("./lib/qa-report-schema");
const { currentEvidenceRecords } = require("./lib/workflow-runtime/records");
const { sessionUsesFocusedUiQa } = require("./lib/dev-risk");
const { checkMcpCoverage } = require("./lib/mcp-coverage");
// One rule for which merge grants came only from a standing authorization.
const {
  durableRevocation,
  readMergeRevocations,
  standingMergeOnly,
} = require("./lib/merge-authorization");

const DEFAULT_MANIFEST_PATH = ".pm/dev-sessions/current.gates.json";
const DEFAULT_REQUIRED_GATES = ["tdd", "design-critique", "qa", "review", "verification"];
// "simplify" was absorbed into Review in v1.9. It remains readable only as a
// legacy manifest row; current callers cannot require or produce that gate.
const VALID_REQUIRED_GATE_NAMES = new Set(DEFAULT_REQUIRED_GATES);
const VALID_MANIFEST_GATE_NAMES = new Set([...DEFAULT_REQUIRED_GATES, "simplify"]);
const VALID_STATUSES = new Set(["passed", "skipped", "failed", "blocked"]);
const DEFAULT_ALLOW_SKIPPED_GATES = ["tdd", "design-critique", "qa"];
const NEVER_SKIPPABLE_GATES = new Set(["review", "verification"]);
const VALID_REQUIRED_AUTHORITIES = new Set(["push_feature_branch", "create_pr", "merge"]);
const REQUIRED_GATE_FIELDS = ["name", "status", "commit", "artifact", "reason", "checked_at"];
const UI_SKIP_GATES = new Set(["design-critique", "qa"]);
const NO_UI_SKIP_REASON =
  /(no (ui|visual|user-visible|interaction) (impact|change|surface)|no visual impact|no user-visible (impact|change|surface)|backend-only|docs-only|config-only|generated-only|pure refactor)/i;
const ENVIRONMENT_SKIP_REASON =
  /(server|environment|db|database|auth|login|seed|screenshot|artifact|can't start|cannot start|failed to start|not running)/i;
const TDD_SKIP_REASON =
  /(docs-only|documentation-only|config-only|generated-only|lockfile-only|non-behavior|no behavior change|no runtime behavior)/i;
const PM_RUNTIME_PATH_RE =
  /^(commands|skills|templates|hooks|scripts|tests|references|agents|\.githooks)\//;
const PM_RUNTIME_FILE_RE = /^(plugin\.config\.json|\.claude-plugin\/|\.codex-plugin\/)/;
const DOC_OR_CONFIG_PATH_RE =
  /(^|\/)(README|CHANGELOG|LICENSE)(\.[^/]*)?$|(^|\/)docs\/|\.md$|\.mdx$|\.txt$|\.ya?ml$|\.json$|\.toml$|\.ini$|\.env(\.|$)|(^|\/)(package-lock|pnpm-lock|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|composer\.lock)$/i;
const GENERATED_PATH_RE =
  /(^|\/)(dist|build|coverage|generated|__generated__|vendor|node_modules)\//i;

function checkGateManifest(manifest, opts = {}) {
  const issues = [];
  const reviewEvidenceMode = opts.reviewEvidenceMode ?? "enforce";
  if (!new Set(["enforce", "inspect"]).has(reviewEvidenceMode))
    return {
      ok: false,
      issues: [issue(opts.manifestPath || DEFAULT_MANIFEST_PATH, "reviewEvidenceMode is invalid")],
    };
  const requiredGatesInput = normalizeGateNames(opts.requiredGates);
  const routedGates = opts.canonicalSession?.routing?.required_gates;
  const requiredGates =
    requiredGatesInput.length > 0
      ? requiredGatesInput
      : Array.isArray(routedGates) && routedGates.length > 0
        ? [...routedGates]
        : DEFAULT_REQUIRED_GATES;
  const allowSkippedGates = new Set(
    normalizeGateNames(opts.allowSkippedGates || DEFAULT_ALLOW_SKIPPED_GATES)
  );
  const currentCommit = opts.currentCommit || "";
  const manifestPath = opts.manifestPath || DEFAULT_MANIFEST_PATH;
  const artifactRoot = opts.artifactRoot || process.cwd();
  const changedFiles = normalizeChangedFiles(opts.changedFiles || []);

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, issues: [issue(manifestPath, "gate manifest must be an object")] };
  }
  if (manifest.schema_version !== 1) {
    issues.push(issue(manifestPath, "schema_version must equal 1"));
  }
  if (opts.runId && manifest.run_id !== opts.runId) {
    issues.push(issue(manifestPath, `run_id must equal active session ${opts.runId}`));
  }
  if (!Array.isArray(manifest.gates)) {
    issues.push(issue(manifestPath, "gates must be an array"));
    return { ok: false, issues };
  }
  const sessionContext = readSessionContext(manifest, opts);
  const canonicalSession = opts.canonicalSession || null;
  if (
    canonicalSession?.routing?.qa_recovery &&
    manifest.gates.some((gate) => gate?.name === "qa" && gate.status === "skipped")
  )
    issues.push(issue(manifestPath, "explicit first-QA recovery cannot skip QA"));
  if (
    canonicalSession?.routing?.qa_restarts &&
    manifest.gates.some((gate) => gate?.name === "qa" && gate.status === "skipped")
  )
    issues.push(issue(manifestPath, "a restarted QA lineage cannot skip QA"));
  if (opts.requireSessionBinding && !canonicalSession)
    issues.push(
      issue(manifestPath, opts.sessionError || "canonical gates require sibling session.json")
    );
  if (canonicalSession) {
    if (requiredGatesInput.length === 0) {
      const minimum = ["review", "verification"];
      const task = canonicalSession.task;
      const hasTddException =
        task?.risk?.behavioral === 0 &&
        typeof task.non_behavioral_reason === "string" &&
        task.non_behavioral_reason.trim().length > 0;
      if (!hasTddException) minimum.push("tdd");
      if (canonicalSession.task?.risk?.ui > 0 || canonicalSession.task?.design_context?.ui_impact) {
        minimum.push("qa");
        if (!sessionUsesFocusedUiQa(canonicalSession)) minimum.push("design-critique");
      }
      for (const name of minimum) {
        if (!requiredGates.includes(name))
          issues.push(issue(manifestPath, `canonical risk requires gate ${name}`));
      }
    }
    if (canonicalSession.run_id !== manifest.run_id)
      issues.push(issue(manifestPath, "gate run_id must equal sibling session.json"));
    if (!new Set(["full", "code-scan"]).has(canonicalSession.routing?.review_mode))
      issues.push(issue(manifestPath, "sibling session.json requires routing.review_mode"));
    const expectedSlug = path.basename(
      path.dirname(resolveArtifactPath(manifestPath, artifactRoot))
    );
    if (canonicalSession.slug !== expectedSlug)
      issues.push(issue(manifestPath, `sibling session slug must equal ${expectedSlug}`));
    if (opts.currentBranch && canonicalSession.source?.branch !== opts.currentBranch)
      issues.push(issue(manifestPath, `sibling session branch must equal ${opts.currentBranch}`));
  }
  for (const action of opts.requiredAuthorities || []) {
    if (!VALID_REQUIRED_AUTHORITIES.has(action)) {
      issues.push(issue(manifestPath, `unknown required authority ${action}`));
      continue;
    }
    if (!canonicalSession) {
      issues.push(issue(manifestPath, `required authority ${action} needs canonical session.json`));
      continue;
    }
    const logged = canonicalSession.authority_log?.some(
      (entry) => Array.isArray(entry?.actions) && entry.actions.includes(action)
    );
    if (canonicalSession.authority?.[action] !== true || !logged)
      issues.push(issue(manifestPath, `canonical session does not grant authority ${action}`));
    else if (action === "merge" && standingMergeOnly(canonicalSession)) {
      // A merge granted only by a grooming approval's standing authorization
      // holds only while the latest recorded merge-check allowed this commit.
      // A revocation withdraws it even when a merge decision was recorded
      // first, including one recorded durably beside the approval by another
      // session, which merge-check reads too.
      const ledger = canonicalSession.merge_authorization;
      const latest = ledger?.decisions?.at?.(-1);
      const durable =
        typeof ledger?.proposal?.path === "string" && ledger.proposal.path
          ? durableRevocation(ledger, readMergeRevocations(ledger.proposal.path))
          : null;
      if (ledger?.revoked || durable?.code === "authorization-revoked")
        issues.push(
          issue(
            manifestPath,
            `standing merge authorization was revoked${
              durable?.code === "authorization-revoked" ? ` (${durable.message})` : ""
            }; merging needs the user's own confirmation`
          )
        );
      else if (durable)
        issues.push(
          issue(manifestPath, `${durable.message}; merging needs the user's own confirmation`)
        );
      else if (latest?.decision !== "merge" || latest.commit !== currentCommit)
        issues.push(
          issue(
            manifestPath,
            "standing merge authorization requires a recorded merge-check decision of merge at this commit"
          )
        );
    }
  }
  if (
    ((opts.requiredAuthorities || []).length > 0 || opts.requireDeliveryEvidence === true) &&
    Array.isArray(canonicalSession?.routing?.required_gates)
  ) {
    validateCanonicalDeliveryEvidence(
      canonicalSession,
      requiredGates,
      currentCommit,
      manifestPath,
      issues,
      manifest.gates,
      opts.authoritativeBaseCommit || null
    );
  }

  const byName = new Map();
  manifest.gates.forEach((gate, index) => {
    const where = `${manifestPath}#gates[${index}]`;
    const legacyRow = gate?.name === "simplify";
    validateGateRow(gate, where, issues, { artifactRoot, skipArtifactExistence: legacyRow });
    if (!gate || typeof gate !== "object" || Array.isArray(gate)) return;
    if (byName.has(gate.name)) {
      issues.push(issue(where, `duplicate gate ${gate.name}`));
      return;
    }
    // Legacy tolerance covers passed/skipped/stale rows, never recorded failures.
    if (legacyRow && (gate.status === "failed" || gate.status === "blocked")) {
      issues.push(issue(where, `legacy gate simplify is ${gate.status} — resolve or remove it`));
    }
    byName.set(gate.name, gate);
  });

  for (const name of requiredGates) {
    if (!VALID_REQUIRED_GATE_NAMES.has(name)) {
      issues.push(issue(manifestPath, `unknown required gate ${name}`));
      continue;
    }
    const gate = byName.get(name);
    if (!gate) {
      issues.push(issue(manifestPath, `missing required gate ${name}`));
      continue;
    }
    if (gate.status !== "passed" && gate.status !== "skipped") {
      issues.push(issue(manifestPath, `required gate ${name} is ${gate.status}`));
    }
    if (
      gate.status === "skipped" &&
      (NEVER_SKIPPABLE_GATES.has(name) || !allowSkippedGates.has(name))
    ) {
      issues.push(issue(manifestPath, `required gate ${name} cannot be skipped`));
    }
    if (gate.status === "skipped") {
      validateRequiredSkipReason(gate, manifestPath, { changedFiles, ...sessionContext }, issues);
    }
    if (gate.commit !== currentCommit && gate.verified_commit !== currentCommit) {
      issues.push(issue(manifestPath, `required gate ${name} is stale for current commit`));
    }
  }

  if (requiredGates.includes("review")) {
    const reviewGate = byName.get("review");
    validateReviewLenses(reviewGate, manifestPath, sessionContext, issues);
    validateReviewReportArtifact(
      reviewGate,
      manifestPath,
      artifactRoot,
      currentCommit,
      canonicalSession,
      Boolean(manifest.run_id),
      reviewEvidenceMode === "enforce",
      canonicalSession?.routing?.review_mode || null,
      opts.authoritativeBaseRef || null,
      opts.authoritativeBaseCommit || null,
      opts.authoritativePushUrlSha256 || null,
      issues
    );
  }

  if (requiredGates.includes("verification") && canonicalSession) {
    const coverage = checkMcpCoverage({
      root: canonicalSession.source?.worktree || artifactRoot,
      session: canonicalSession,
      commit: currentCommit,
      baseCommit: opts.authoritativeBaseCommit || canonicalSession.source?.base_commit,
      reportDirectory: path.dirname(resolveArtifactPath(manifestPath, artifactRoot)),
    });
    issues.push(...coverage.issues.map((message) => issue(manifestPath, message)));
  }

  if (reviewEvidenceMode === "inspect")
    return {
      ok: false,
      authoritative: false,
      inspection_ok: issues.length === 0,
      issues,
    };
  return { ok: issues.length === 0, issues };
}

// The gate's evidence phase records at commit and those its evidence contract
// accepts as passing. The gate writer uses the same rule.
function currentPassingRecords(session, gate, commit) {
  const contract = resolveGateEvidenceContract(gate);
  const records = currentEvidenceRecords(session.evidence?.[contract.phase], commit);
  const passing = (records || []).filter(
    (record) => record?.exit_code === 0 && record.kind === contract.kind
  );
  return { contract, records, passing };
}

function validateCanonicalDeliveryEvidence(
  session,
  requestedGates,
  currentCommit,
  manifestPath,
  issues,
  gateRows,
  authoritativeBaseCommit = null
) {
  for (const gate of session.routing.required_gates) {
    if (!requestedGates.includes(gate)) {
      issues.push(issue(manifestPath, `delivery check omitted routed gate ${gate}`));
      continue;
    }
    // The normal manifest checks below still validate duplicate rows, freshness,
    // skip reasons and source impact. A UI skip is not passed phase evidence.
    if (
      UI_SKIP_GATES.has(gate) &&
      gateRows.some((row) => row?.name === gate && row.status === "skipped")
    )
      continue;
    const { records: currentRecords, passing } = currentPassingRecords(
      session,
      gate,
      currentCommit
    );
    if (passing.length === 0) {
      issues.push(
        issue(
          manifestPath,
          `canonical session evidence for ${gate} is missing or stale at current commit`
        )
      );
      continue;
    }
    if (gate === "qa") {
      validateCanonicalQaDeliveryEvidence(
        session,
        currentRecords,
        currentCommit,
        manifestPath,
        issues,
        authoritativeBaseCommit
      );
    }
  }
}

function validateCanonicalQaDeliveryEvidence(
  session,
  records,
  currentCommit,
  manifestPath,
  issues,
  authoritativeBaseCommit = null
) {
  const passingTests = records.filter(
    (record) => record?.kind === "test" && record.exit_code === 0
  );
  if (passingTests.length !== 1) {
    issues.push(
      issue(manifestPath, "canonical QA evidence requires exactly one passing test record")
    );
    return;
  }
  if (
    typeof passingTests[0].command !== "string" ||
    !/qa-report-check(?:\.js)?(?:\s|$)/i.test(passingTests[0].command)
  ) {
    issues.push(
      issue(manifestPath, "canonical QA evidence must record the executed qa-report-check command")
    );
  }
  const reportPath = passingTests[0].artifact;
  if (typeof reportPath !== "string" || !path.isAbsolute(reportPath)) {
    issues.push(
      issue(manifestPath, "canonical QA evidence requires an absolute report artifact path")
    );
    return;
  }
  // A report from an earlier commit stands when only merges from the delivery
  // base lie between it and HEAD (see lib/qa-carry-over.js).
  const { qaCarriesOver, qaReportCommit } = require("./lib/qa-carry-over");
  const reportCommit = qaReportCommit(reportPath);
  const carried =
    reportCommit &&
    reportCommit !== currentCommit &&
    qaCarriesOver({
      session,
      fromCommit: reportCommit,
      toCommit: currentCommit,
      authoritativeBaseCommit,
    }).ok;
  const checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: carried ? reportCommit : currentCommit,
    requirePassing: true,
  });
  for (const reportIssue of checked.issues) {
    issues.push(
      issue(manifestPath, `canonical QA report ${reportIssue.path}: ${reportIssue.message}`)
    );
  }
}

function validateReviewReportArtifact(
  reviewGate,
  manifestPath,
  artifactRoot,
  currentCommit,
  canonicalSession,
  canonicalDeclared,
  enforceReviewEvidence,
  expectedReviewMode,
  authoritativeBaseRef,
  authoritativeBaseCommit,
  authoritativePushUrlSha256,
  issues
) {
  if (!reviewGate || reviewGate.status !== "passed") return;
  if (reviewGate.evidence_kind === undefined) {
    const artifact = String(reviewGate.artifact || "")
      .split(path.sep)
      .join("/");
    if (enforceReviewEvidence)
      issues.push(
        issue(
          manifestPath,
          "required passed review gate requires evidence_kind review-report-v1 in enforcement mode"
        )
      );
    else if (canonicalDeclared || /(^|\/)review\/report\.html$/.test(artifact))
      issues.push(
        issue(manifestPath, "canonical review/report.html requires evidence_kind review-report-v1")
      );
    return;
  }
  if (reviewGate.evidence_kind !== "review-report-v1") {
    issues.push(issue(manifestPath, "review evidence_kind must equal review-report-v1"));
    return;
  }
  const structured = /(?:^|\/)review\/report\.json$/.test(reviewGate.artifact || "");
  const htmlPath = resolveArtifactPath(reviewGate.artifact, artifactRoot);
  if (canonicalSession) {
    const canonicalReview = path.join(
      path.dirname(resolveArtifactPath(manifestPath, artifactRoot)),
      "review",
      structured ? "report.json" : "report.html"
    );
    if (path.resolve(htmlPath) !== path.resolve(canonicalReview)) {
      issues.push(
        issue(manifestPath, "review-report-v1 artifact must belong to the canonical Dev session")
      );
      return;
    }
  }
  if (
    path.basename(htmlPath) !== (structured ? "report.json" : "report.html") ||
    path.basename(path.dirname(htmlPath)) !== "review"
  ) {
    issues.push(issue(manifestPath, "review-report-v1 artifact must point to review/report.html"));
    return;
  }
  const reportPath = path.join(path.dirname(htmlPath), "report.json");
  if (!fs.existsSync(reportPath)) {
    issues.push(issue(manifestPath, "review-report-v1 requires sibling review/report.json"));
    return;
  }
  const expectedRenderManifest = path.join(path.dirname(htmlPath), "renders", "manifest.json");
  const resolvedRenderManifest = resolveArtifactPath(reviewGate.render_manifest, artifactRoot);
  const renderBindingValid =
    resolvedRenderManifest &&
    path.resolve(resolvedRenderManifest) === path.resolve(expectedRenderManifest) &&
    /^[a-f0-9]{64}$/.test(reviewGate.render_manifest_sha256 || "");
  if (
    !structured &&
    (!resolvedRenderManifest ||
      path.resolve(resolvedRenderManifest) !== path.resolve(expectedRenderManifest))
  )
    issues.push(
      issue(manifestPath, "review-report-v1 requires render_manifest review/renders/manifest.json")
    );
  else if (!structured && !/^[a-f0-9]{64}$/.test(reviewGate.render_manifest_sha256 || ""))
    issues.push(issue(manifestPath, "review-report-v1 requires render_manifest_sha256"));
  let renderValidated = false;
  try {
    const root = path.resolve(artifactRoot || process.cwd());
    const relative = path.relative(root, reportPath).split(path.sep).join("/");
    const { checkReview, expandFromReport } = require("./review-check");
    const result = checkReview(
      expandFromReport({
        root,
        reportPath: relative,
        fromReport: true,
        verifyGit: false,
        verifyFrozenGit: true,
        verifyBrowser: false,
      })
    );
    if (structured) {
      const file = require("./lib/project-file").readProjectInput(root, relative, MAX_JSON_BYTES);
      if (digest(file.bytes) !== reviewGate.report_sha256)
        issues.push(issue(manifestPath, "structured review requires exact report_sha256"));
      if (result.report?.human_report !== null)
        issues.push(issue(manifestPath, "structured review must not bind HTML"));
    }
    if (!structured && renderBindingValid) {
      validateReviewRenderManifest(
        reviewGate,
        htmlPath,
        artifactRoot,
        manifestPath,
        result.report,
        result.validated_human_report,
        issues
      );
      renderValidated = true;
    }
    if (!result.ok)
      issues.push(
        issue(
          manifestPath,
          `review-report-v1 failed current validation: ${result.issues
            .slice(0, 3)
            .map((item) => `${item.path}: ${item.message}`)
            .join("; ")}`
        )
      );
    if (result.report?.outcome !== "passed")
      // Outcome only. Binding to the current commit is decided below, where a
      // moved HEAD still has the freshness paths available to it.
      issues.push(issue(manifestPath, "review-report-v1 outcome must be passed"));
    else if (result.report?.source?.commit !== currentCommit) {
      const freshness = require("./lib/review-freshness");
      const acceptance = freshness.evaluateReviewFreshness({
        root,
        reviewDir: path.dirname(reportPath),
        report: result.report,
        target: result.target,
        currentCommit,
        authoritativeBaseCommit: authoritativeBaseCommit || null,
      });
      if (!acceptance.ok)
        issues.push(
          issue(
            manifestPath,
            `review-report-v1 must be passed and bound to current commit (${acceptance.reason})`
          )
        );
    }
    const completed = [...(result.report?.coverage?.completed || [])].sort();
    const recorded = [...(reviewGate.lenses || [])].sort();
    if (JSON.stringify(recorded) !== JSON.stringify(completed))
      issues.push(issue(manifestPath, "review row lenses must exactly match report coverage"));
    if (expectedReviewMode) {
      if (result.target?.mode !== expectedReviewMode)
        issues.push(
          issue(
            manifestPath,
            `review target mode ${result.target?.mode || "missing"} must equal routed ${expectedReviewMode}`
          )
        );
    }
    if (canonicalSession) {
      const expectedContext = require("./lib/review-contract").devReviewContext(canonicalSession);
      if (JSON.stringify(result.target?.dev_context) !== JSON.stringify(expectedContext))
        issues.push(
          issue(
            manifestPath,
            "review target must bind the canonical Dev run, route, and acceptance criteria"
          )
        );
    }
    if (canonicalSession && (!authoritativeBaseRef || !authoritativeBaseCommit))
      issues.push(issue(manifestPath, "canonical Review enforcement requires authoritative base"));
    else if (
      authoritativeBaseRef &&
      (result.target?.source?.base_ref !== authoritativeBaseRef ||
        (authoritativePushUrlSha256 &&
          result.target?.source?.remote_push_url_sha256 !== authoritativePushUrlSha256))
    )
      issues.push(
        issue(manifestPath, "review target base must equal the authoritative delivery base")
      );
    else if (
      authoritativeBaseRef &&
      result.target?.source?.base_commit !== authoritativeBaseCommit
    ) {
      const freshness = require("./lib/review-freshness");
      // Base equivalence is defined over the *reviewed* commit: it asks whether
      // the authoritative base moved by absorbing unrelated work, which is a
      // property of the certification, not of HEAD. Passing the current commit
      // would reject every rebase onto the advanced base — the exact case the
      // content-identity path exists to accept — while adding no protection: a
      // rewritten base still fails the ancestor test, and a base that absorbed
      // this branch's own content still moves the reviewed commit's merge base.
      const equivalence = freshness.baseEquivalence({
        root,
        commit: result.target?.source?.commit,
        frozenBaseCommit: result.target?.source?.base_commit,
        liveBaseCommit: authoritativeBaseCommit,
      });
      if (!equivalence.ok)
        issues.push(
          issue(
            manifestPath,
            `review target base must equal the authoritative delivery base or keep its merge base (${equivalence.reason})`
          )
        );
    }
  } catch (error) {
    if (!structured && renderBindingValid && !renderValidated)
      validateReviewRenderManifest(
        reviewGate,
        htmlPath,
        artifactRoot,
        manifestPath,
        null,
        null,
        issues
      );
    issues.push(issue(manifestPath, `cannot validate review-report-v1: ${error.message}`));
  }
}

function validateReviewRenderManifest(
  reviewGate,
  htmlPath,
  artifactRoot,
  manifestPath,
  report,
  validatedHumanReport,
  issues
) {
  const expected = path.join(path.dirname(htmlPath), "renders", "manifest.json");
  const manifest = resolveArtifactPath(reviewGate.render_manifest, artifactRoot);
  if (!manifest || path.resolve(manifest) !== path.resolve(expected)) {
    issues.push(
      issue(manifestPath, "review-report-v1 requires render_manifest review/renders/manifest.json")
    );
    return;
  }
  if (!/^[a-f0-9]{64}$/.test(reviewGate.render_manifest_sha256 || "")) {
    issues.push(issue(manifestPath, "review-report-v1 requires render_manifest_sha256"));
    return;
  }
  let value;
  try {
    const file = readRegularProjectFile(manifest, artifactRoot, MAX_JSON_BYTES);
    if (digest(file.bytes) !== reviewGate.render_manifest_sha256)
      throw new Error("render manifest SHA-256 does not match its bytes");
    value = JSON.parse(file.bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("render manifest must be a non-array object");
  } catch (error) {
    issues.push(issue(manifestPath, `cannot validate review render manifest: ${error.message}`));
    return;
  }
  let html;
  try {
    html = readRegularProjectFile(htmlPath, artifactRoot, MAX_HTML_BYTES);
  } catch (error) {
    issues.push(issue(manifestPath, `cannot bind review render source: ${error.message}`));
    return;
  }
  if (
    ![1, 2].includes(value.schema_version) ||
    !isProjectRelative(value.source?.path) ||
    resolveArtifactPath(value.source?.path, artifactRoot) !== path.resolve(htmlPath) ||
    value.source?.sha256 !== `sha256:${digest(html.bytes)}` ||
    (validatedHumanReport && validatedHumanReport.sha256 !== digest(html.bytes))
  )
    issues.push(
      issue(manifestPath, "review render manifest must bind the exact report.html bytes")
    );
  const compact = value.schema_version === 2;
  if (compact) {
    try {
      require("./lib/review-presentation").validateCompactReviewPresentation(
        artifactRoot,
        htmlPath,
        value.presentation
      );
    } catch (error) {
      issues.push(issue(manifestPath, `compact presentation failed: ${error.message}`));
    }
  } else if (value.presentation !== undefined) {
    issues.push(issue(manifestPath, "legacy full manifest cannot declare a presentation policy"));
  }
  validateRenderObservation(value.observation, manifestPath, issues, compact ? "compact" : "full");

  const captures = Array.isArray(value.captures) ? value.captures : [];
  const names = captures.map((item) => item?.name);
  if (captures.length !== REVIEW_RENDER_VIEWPORTS.length || new Set(names).size !== names.length)
    issues.push(
      issue(manifestPath, "review render manifest requires one canonical capture per viewport")
    );
  for (const viewport of REVIEW_RENDER_VIEWPORTS) {
    const capture = captures.find((item) => item?.name === viewport.name);
    const label = `review render ${viewport.name}`;
    if (!capture || capture.width !== viewport.width || capture.height !== viewport.height) {
      issues.push(issue(manifestPath, `${label} uses noncanonical viewport dimensions`));
      continue;
    }
    try {
      validateMetrics(capture.metrics, viewport);
    } catch (error) {
      issues.push(issue(manifestPath, `${label} metrics failed: ${error.message}`));
    }
    if (compact && viewport.name !== "desktop") {
      if (Object.keys(capture).some((key) => !["name", "width", "height", "metrics"].includes(key)))
        issues.push(
          issue(manifestPath, `${label} compact metrics record has unexpected capture fields`)
        );
      continue;
    }
    validateRenderedFile(
      capture,
      "png",
      viewport.width,
      viewport.height,
      artifactRoot,
      manifestPath,
      label,
      issues
    );
    if (compact) {
      if (capture.full_page !== undefined)
        issues.push(
          issue(manifestPath, `${label} compact capture cannot declare full-page evidence`)
        );
      continue;
    }
    if (
      !capture.full_page ||
      capture.full_page.width !== viewport.width ||
      !isCanonicalFullPageHeight(
        viewport.height,
        capture.full_page.document_height,
        capture.full_page.height
      )
    )
      issues.push(
        issue(
          manifestPath,
          `${label} full-page height must equal its same-render measured document height`
        )
      );
    else
      validateRenderedFile(
        capture.full_page,
        "png",
        viewport.width,
        capture.full_page.height,
        artifactRoot,
        manifestPath,
        `${label} full-page`,
        issues
      );
  }
  if (compact) {
    if (value.print !== null)
      issues.push(issue(manifestPath, "compact presentation must declare print null"));
  } else if (!value.print || !Number.isInteger(value.print.pages) || value.print.pages < 1)
    issues.push(issue(manifestPath, "review render manifest requires a non-empty print PDF"));
  else if (!compact)
    validateRenderedFile(
      value.print,
      "pdf",
      null,
      value.print.pages,
      artifactRoot,
      manifestPath,
      "review render print",
      issues
    );
  if (!Array.isArray(value.markers)) {
    issues.push(issue(manifestPath, "review render manifest requires browser marker evidence"));
  } else if (report) {
    try {
      const markerIssues = [];
      require("./review-check").validateRenderedReportMarkers(value.markers, report, markerIssues);
      for (const markerIssue of markerIssues)
        issues.push(
          issue(manifestPath, `retained browser marker evidence failed: ${markerIssue.message}`)
        );
    } catch (error) {
      issues.push(issue(manifestPath, `retained browser marker evidence failed: ${error.message}`));
    }
  }
}

function validateRenderObservation(observation, manifestPath, issues, presentation = "full") {
  const browser = observation?.browser;
  const expectedInvocation = invocationConfigurationDigest("data-review-", presentation);
  if (
    observation?.assurance_level !== OBSERVATION_ASSURANCE_LEVEL ||
    observation?.producer?.name !== OBSERVATION_PRODUCER ||
    // Any released bound-generator runtime may produce render evidence: while
    // a release is in flight the installed plugin runs one patch behind the
    // tree, and requiring exact equality here deadlocks the release gate.
    !require("./review-check").boundTargetGeneratorVersion(observation?.producer?.version)
  )
    issues.push(
      issue(
        manifestPath,
        "review render manifest requires a released local-observation producer identity"
      )
    );
  if (
    !browser ||
    typeof browser.path !== "string" ||
    !path.isAbsolute(browser.path) ||
    path.normalize(browser.path) !== browser.path ||
    browser.engine !== "chromium" ||
    typeof browser.version !== "string" ||
    !browser.version.trim() ||
    browser.version.length > 500 ||
    !/^sha256:[a-f0-9]{64}$/.test(browser.executable_sha256_before || "") ||
    browser.executable_sha256_after !== browser.executable_sha256_before
  )
    issues.push(
      issue(
        manifestPath,
        "review render manifest requires a stable canonical Chromium executable observation"
      )
    );
  if (observation?.invocation_configuration_sha256 !== expectedInvocation)
    issues.push(
      issue(manifestPath, "review render manifest uses a noncanonical invocation configuration")
    );
}

function validateRenderedFile(
  entry,
  kind,
  width,
  heightOrPages,
  artifactRoot,
  manifestPath,
  label,
  issues
) {
  try {
    if (
      !entry ||
      !isProjectRelative(entry.path) ||
      !/^sha256:[a-f0-9]{64}$/.test(entry.sha256 || "")
    )
      throw new Error("requires a project-relative path and SHA-256 binding");
    const file = readRegularProjectFile(
      resolveArtifactPath(entry.path, artifactRoot),
      artifactRoot,
      64 * 1024 * 1024
    );
    if (entry.sha256 !== `sha256:${digest(file.bytes)}` || entry.bytes !== file.bytes.length)
      throw new Error("hash or byte count does not match rendered bytes");
    if (kind === "png") {
      const image = inspectPngBytes(file.bytes);
      if (image.width !== width || image.height !== heightOrPages)
        throw new Error(`PNG dimensions must equal ${width}x${heightOrPages}`);
    } else if (inspectPdfBytes(file.bytes).pages !== heightOrPages) {
      throw new Error(`PDF pages must equal ${heightOrPages}`);
    }
  } catch (error) {
    issues.push(issue(manifestPath, `${label}: ${error.message}`));
  }
}

function isProjectRelative(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !path.isAbsolute(value) &&
    !value.split(/[\\/]+/).some((part) => !part || part === "." || part === "..")
  );
}

function readRegularProjectFile(filePath, artifactRoot, maxBytes) {
  const requestedRoot = path.resolve(artifactRoot || process.cwd());
  const root = fs.realpathSync(requestedRoot);
  const absolute = path.resolve(filePath);
  let relative = path.relative(requestedRoot, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    relative = path.relative(root, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error("path resolves outside the project root");
  try {
    return readProjectInput(root, relative, maxBytes);
  } catch (error) {
    if (error.message === `input exceeds ${maxBytes}-byte budget`)
      throw new Error("evidence exceeds its byte budget");
    throw error;
  }
}

function digest(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// The v1.9 absorption of simplify into review is enforceable, not prose-only:
// M/L/XL sessions must show the review row actually ran the absorbed lenses.
const ABSORBED_REVIEW_LENSES = ["reuse", "quality", "efficiency"];
const LENSED_SIZES = new Set(["m", "l", "xl"]);

function validateReviewLenses(reviewGate, manifestPath, sessionContext, issues) {
  if (!reviewGate || reviewGate.status !== "passed") return;
  if (!LENSED_SIZES.has(sessionContext.sessionSize)) return;
  if (!Array.isArray(reviewGate.lenses)) {
    issues.push(
      issue(
        manifestPath,
        "review row must record lenses for M/L/XL sessions (6-lens fan-out, v1.9)"
      )
    );
    return;
  }
  const have = new Set(reviewGate.lenses.map(normalizeContextValue));
  if (!ABSORBED_REVIEW_LENSES.every((l) => have.has(l))) {
    issues.push(issue(manifestPath, "review lenses must include reuse, quality, efficiency"));
  }
}

function validateGateRow(gate, where, issues, context = {}) {
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
    issues.push(issue(where, "gate row must be an object"));
    return;
  }
  for (const field of REQUIRED_GATE_FIELDS) {
    if (!(field in gate)) issues.push(issue(where, `missing gate field ${field}`));
  }
  if (!VALID_MANIFEST_GATE_NAMES.has(gate.name)) {
    issues.push(issue(where, `invalid gate name ${gate.name}`));
  }
  if (!VALID_STATUSES.has(gate.status)) {
    issues.push(issue(where, `invalid gate status ${gate.status}`));
  }
  if (!gate.commit || typeof gate.commit !== "string") {
    issues.push(issue(where, "commit must be a string"));
  }
  if (typeof gate.artifact !== "string") {
    issues.push(issue(where, "artifact must be a string"));
  } else if (gate.status === "passed" && gate.artifact.trim() === "") {
    issues.push(issue(where, "artifact is required when gate passed"));
  } else if (
    gate.status === "passed" &&
    !context.skipArtifactExistence &&
    !artifactExists(gate.artifact, context.artifactRoot || process.cwd())
  ) {
    issues.push(issue(where, `artifact path does not exist: ${gate.artifact}`));
  }
  if (["skipped", "failed", "blocked"].includes(gate.status) && !gate.reason) {
    issues.push(issue(where, "reason is required when gate is skipped, failed, or blocked"));
  }
  if (!gate.checked_at || Number.isNaN(Date.parse(gate.checked_at))) {
    issues.push(issue(where, "checked_at must be an ISO timestamp"));
  }
  if ("verified_commit" in gate && typeof gate.verified_commit !== "string") {
    issues.push(issue(where, "verified_commit must be a string when present"));
  }
  if ("verified_at" in gate && Number.isNaN(Date.parse(gate.verified_at))) {
    issues.push(issue(where, "verified_at must be an ISO timestamp when present"));
  }
  if ("verified_commit" in gate !== "verified_at" in gate) {
    issues.push(issue(where, "verified_commit and verified_at must be written together"));
  }
}

function validateRequiredSkipReason(gate, manifestPath, context, issues) {
  const reason = String(gate.reason || "");
  if (UI_SKIP_GATES.has(gate.name)) {
    validateUiSkipReason(gate, reason, manifestPath, context, issues);
    return;
  }
  if (gate.name === "tdd") {
    validateTddSkipReason(reason, manifestPath, context, issues);
    return;
  }
}

function validateUiSkipReason(gate, reason, manifestPath, context, issues) {
  const environmentFailure = ENVIRONMENT_SKIP_REASON.test(reason);
  if (environmentFailure) {
    issues.push(
      issue(manifestPath, `required gate ${gate.name} cannot be skipped for environment failure`)
    );
    return;
  }
  if (!NO_UI_SKIP_REASON.test(reason)) {
    issues.push(
      issue(manifestPath, `required gate ${gate.name} skip reason must describe no UI impact`)
    );
  }
  if (hasUiImpact(context.changedFiles)) {
    issues.push(
      issue(
        manifestPath,
        `required gate ${gate.name} cannot be skipped when UI-impact files changed`
      )
    );
  }
}

function validateTddSkipReason(reason, manifestPath, context, issues) {
  if (!TDD_SKIP_REASON.test(reason)) {
    issues.push(issue(manifestPath, "required gate tdd skip reason is not allowed"));
  }
  if (context.changedFiles.length > 0 && !context.changedFiles.every(isTddSkippablePath)) {
    issues.push(
      issue(manifestPath, "required gate tdd cannot be skipped when behavior files changed")
    );
  }
}

function hasUiImpact(changedFiles) {
  return changedFiles.some(isUiImpactPath);
}

function artifactExists(artifact, artifactRoot) {
  const filePath = resolveArtifactPath(artifact, artifactRoot);
  return filePath !== "" && fs.existsSync(filePath);
}

function resolveArtifactPath(artifact, artifactRoot) {
  const raw = String(artifact || "").trim();
  const withoutFragment = raw.split("#")[0].trim();
  if (withoutFragment === "") return "";
  return path.isAbsolute(withoutFragment)
    ? withoutFragment
    : path.resolve(artifactRoot || process.cwd(), withoutFragment);
}

function isTddSkippablePath(file) {
  if (isPmRuntimePath(file)) return false;
  if (isUiImpactPath(file)) return false;
  return DOC_OR_CONFIG_PATH_RE.test(file) || GENERATED_PATH_RE.test(file);
}

function isPmRuntimePath(file) {
  return PM_RUNTIME_PATH_RE.test(file) || PM_RUNTIME_FILE_RE.test(file);
}

function readSessionContext(manifest, opts) {
  const context = manifest.context && typeof manifest.context === "object" ? manifest.context : {};
  return {
    sessionSize: normalizeContextValue(
      opts.sessionSize || opts.size || manifest.size || manifest.session_size || context.size
    ),
    sessionKind: normalizeContextValue(
      opts.sessionKind || opts.kind || manifest.kind || manifest.session_kind || context.kind
    ),
  };
}

function normalizeContextValue(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function normalizeGateNames(value) {
  const names = Array.isArray(value) ? value : String(value || "").split(",");
  return names
    .flatMap((name) => String(name).split(","))
    .map((name) => name.trim())
    .filter(Boolean);
}

function normalizeChangedFiles(value) {
  const files = Array.isArray(value) ? value : String(value || "").split(",");
  return files
    .flatMap((file) => String(file).split(","))
    .map((file) => file.trim())
    .filter(Boolean)
    .map((file) => file.split(path.sep).join("/"));
}

function loadGateManifest(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

// This list decides which gates apply to the change, so it takes the trust set
// for the same reason the review target does: a tracked .gitmodules carrying
// `ignore = all` would otherwise drop a submodule pointer bump out of the
// changed-file set and with it every gate that bump should have required.
function loadChangedFilesFromGit(baseRef, cwd = process.cwd(), targetRef = "HEAD") {
  const output = gitExec(cwd, trustedDiffArgs("--name-only", `${baseRef}...${targetRef}`));
  return normalizeChangedFiles(output.split(/\r?\n/));
}

// Every local git probe in this checker goes through gitExec. An inherited
// GIT_DIR would otherwise let a different repository answer "what is HEAD
// here", and the answer decides which commit all the gate evidence is bound
// against.
function currentGitCommit(cwd = process.cwd()) {
  return gitExec(cwd, ["rev-parse", "HEAD"]).trim();
}

function parseArgs(argv) {
  const opts = {
    manifestPath: DEFAULT_MANIFEST_PATH,
    requiredGates: [],
    allowSkippedGates: DEFAULT_ALLOW_SKIPPED_GATES,
    changedFiles: [],
    reviewEvidenceMode: "enforce",
    json: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--manifest") {
      opts.manifestPath = requireValue(argv, ++index, arg);
    } else if (arg === "--commit") {
      opts.currentCommit = requireValue(argv, ++index, arg);
    } else if (arg === "--branch") {
      opts.currentBranch = requireValue(argv, ++index, arg);
    } else if (arg === "--run-id") {
      opts.runId = requireValue(argv, ++index, arg);
    } else if (arg === "--require") {
      opts.requiredGates.push(...normalizeGateNames(requireValue(argv, ++index, arg)));
    } else if (arg === "--require-authority") {
      opts.requiredAuthorities ||= [];
      opts.requiredAuthorities.push(
        ...requireValue(argv, ++index, arg)
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean)
      );
    } else if (arg === "--allow-skip") {
      const gateNames = normalizeGateNames(requireValue(argv, ++index, arg));
      for (const gateName of gateNames) {
        if (!VALID_REQUIRED_GATE_NAMES.has(gateName)) {
          throw new Error(`${arg} includes unknown current gate ${gateName}`);
        }
        if (NEVER_SKIPPABLE_GATES.has(gateName)) {
          throw new Error(`${arg} cannot include non-skippable gate ${gateName}`);
        }
      }
      opts.allowSkippedGates.push(...gateNames);
    } else if (arg === "--no-skip") {
      opts.allowSkippedGates = [];
    } else if (arg === "--base") {
      opts.baseRef = requireValue(argv, ++index, arg);
    } else if (arg === "--remote") {
      opts.remote = requireValue(argv, ++index, arg);
    } else if (arg === "--changed-file") {
      opts.changedFiles.push(requireValue(argv, ++index, arg));
    } else if (arg === "--changed-files") {
      opts.changedFiles.push(...normalizeChangedFiles(requireValue(argv, ++index, arg)));
    } else if (arg === "--review-evidence-mode") {
      opts.reviewEvidenceMode = requireValue(argv, ++index, arg);
      if (!new Set(["enforce", "inspect"]).has(opts.reviewEvidenceMode)) {
        throw new Error("--review-evidence-mode must be enforce or inspect");
      }
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }

  return opts;
}

function requireValue(argv, index, flag) {
  if (index >= argv.length || argv[index].startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return argv[index];
}

function usage() {
  return [
    "Usage: node scripts/dev-gate-check.js [--manifest PATH] [--run-id ID] [--commit SHA] [--branch NAME] [--base REF] [--remote NAME] [--changed-files file[,file]] [--changed-file file] [--require gate[,gate]] [--require-authority action[,action]] [--allow-skip gate[,gate]] [--no-skip] [--review-evidence-mode enforce|inspect] [--json]",
    "",
    "Default manifest: .pm/dev-sessions/current.gates.json",
    `Default required gates: ${DEFAULT_REQUIRED_GATES.join(", ")}`,
    `Default skip-allowed gates: ${DEFAULT_ALLOW_SKIPPED_GATES.join(", ")}`,
    "Default review evidence mode: enforce (inspect is migration-only and cannot authorize delivery)",
  ].join("\n");
}

// These four helpers are intentionally NOT pulled from scripts/lib/check-cli.js
// (where rfc-sidecar-check.js gets them). .githooks/pre-push runs the archived
// `scripts/` tree, plugin.config.json, and the Dev/RFC model-profile data from the
// pushed commit in /tmp. Review evidence validation may use that archived bundle,
// but adding undeclared dependencies outside it would break the push gate. Keep
// these trivial CLI helpers local.
function issue(file, message) {
  return { file: toRel(file), message };
}

function toRel(file) {
  return path.relative(process.cwd(), file).split(path.sep).join("/") || file;
}

function printResult(result, json) {
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
  if (result.authoritative === false && result.inspection_ok) {
    process.stdout.write("Dev gate inspection complete (non-authoritative).\n");
    return;
  }
  if (result.ok) {
    process.stdout.write("Dev gate check passed.\n");
    return;
  }
  process.stdout.write("Dev gate check failed:\n");
  for (const found of result.issues) {
    process.stdout.write(`- ${found.file}: ${found.message}\n`);
  }
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(usage() + "\n");
      return 0;
    }
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${usage()}\n`);
    return 2;
  }

  const manifestPath = path.resolve(opts.manifestPath);
  let currentCommit;
  try {
    currentCommit = opts.currentCommit || currentGitCommit(process.cwd());
  } catch (err) {
    const result = {
      ok: false,
      issues: [issue(process.cwd(), `unable to determine current git commit: ${err.message}`)],
    };
    printResult(result, opts.json);
    return 1;
  }
  let manifest;
  try {
    manifest = loadGateManifest(manifestPath);
  } catch (err) {
    const result = {
      ok: false,
      issues: [issue(manifestPath, `unable to read gate manifest: ${err.message}`)],
    };
    printResult(result, opts.json);
    return 1;
  }
  const sibling = readSiblingSessionContext(manifestPath);
  let context;
  try {
    context = resolveEnforcementContext({
      cwd: process.cwd(),
      session: sibling.session,
      enforce: opts.reviewEvidenceMode === "enforce",
      currentCommit,
      currentBranch: opts.currentBranch || null,
      changedFiles: opts.changedFiles,
      baseRef: opts.baseRef || null,
      remote: opts.remote,
    });
  } catch (err) {
    const result = {
      ok: false,
      issues: [issue(err.issuePath === "manifest" ? manifestPath : process.cwd(), err.message)],
    };
    printResult(result, opts.json);
    return 1;
  }
  const {
    currentBranch,
    changedFiles,
    authoritativeBaseRef,
    authoritativeBaseCommit,
    authoritativePushUrlSha256,
  } = context;

  const result = checkGateManifest(manifest, {
    currentCommit,
    currentBranch,
    manifestPath,
    requiredGates: opts.requiredGates,
    allowSkippedGates: opts.allowSkippedGates,
    changedFiles,
    runId: opts.runId || sibling.session?.run_id || null,
    canonicalSession: sibling.session,
    requireSessionBinding: opts.reviewEvidenceMode === "enforce",
    sessionError: sibling.error,
    authoritativeBaseRef,
    authoritativeBaseCommit,
    authoritativePushUrlSha256,
    reviewEvidenceMode: opts.reviewEvidenceMode,
    requiredAuthorities: opts.requiredAuthorities || [],
  });
  printResult(result, opts.json);
  return result.ok ? 0 : 1;
}

// Resolves the delivery branch, authoritative remote base, and changed files a
// canonical gate check is judged against. Shared by the checker CLI and the
// scripted gate writer so both bind a row to the same base.
function resolveEnforcementContext({
  cwd = process.cwd(),
  session = null,
  enforce = true,
  currentCommit,
  currentBranch = null,
  changedFiles,
  baseRef = null,
  remote,
}) {
  const fail = (message, issuePath) => {
    const error = new Error(message);
    error.issuePath = issuePath;
    return error;
  };
  let branch = currentBranch || null;
  if (session && enforce && !branch) {
    try {
      branch = gitExec(cwd, ["branch", "--show-current"]).trim();
      if (!branch) throw new Error("detached HEAD");
    } catch (error) {
      throw fail(`unable to determine delivery branch: ${error.message}`, "manifest");
    }
  }
  const context = {
    currentBranch: branch,
    changedFiles,
    authoritativeBaseRef: baseRef || null,
    authoritativeBaseCommit: null,
    authoritativePushUrlSha256: null,
  };
  if (session && enforce) {
    try {
      const deliveryRemote = remote || "origin";
      if (session.source?.delivery_remote && session.source.delivery_remote !== deliveryRemote)
        throw new Error(
          `delivery remote ${deliveryRemote} must equal session remote ${session.source.delivery_remote}`
        );
      const trusted = require("./review-target").resolveTrustedBase(cwd, deliveryRemote);
      if (baseRef && baseRef !== trusted.ref)
        throw new Error(`supplied base ${baseRef} must equal remote default ${trusted.ref}`);
      context.authoritativeBaseRef = trusted.ref;
      context.authoritativeBaseCommit = trusted.commit;
      context.authoritativePushUrlSha256 = trusted.remote_push_url_sha256;
      context.changedFiles = loadChangedFilesFromGit(trusted.commit, cwd, currentCommit);
    } catch (err) {
      throw fail(`unable to resolve authoritative remote base: ${err.message}`, "cwd");
    }
  } else if (baseRef) {
    try {
      context.changedFiles = loadChangedFilesFromGit(baseRef, cwd, currentCommit);
      context.authoritativeBaseCommit = gitExec(cwd, ["rev-parse", baseRef]).trim();
    } catch (err) {
      throw fail(`unable to determine changed files: ${err.message}`, "cwd");
    }
  }
  return context;
}

function readSiblingSessionContext(manifestPath) {
  if (path.basename(manifestPath) !== "gates.json") return { session: null, error: null };
  try {
    const sessionPath = path.join(path.dirname(manifestPath), "session.json");
    const { value: session } = require("./lib/dev-session-location").loadDevSession(process.cwd(), {
      sessionPath,
    });
    const validation = require("./lib/dev-session-schema").validateSession(session);
    if (validation.length > 0)
      throw new Error(
        validation
          .slice(0, 3)
          .map((item) => `${item.path}: ${item.message}`)
          .join("; ")
      );
    return { session, error: null };
  } catch (error) {
    return { session: null, error: `cannot validate sibling session.json: ${error.message}` };
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  DEFAULT_ALLOW_SKIPPED_GATES,
  artifactExists,
  DEFAULT_REQUIRED_GATES,
  VALID_STATUSES,
  checkGateManifest,
  currentPassingRecords,
  validateReviewRenderManifest,
  deriveSessionSlug,
  loadChangedFilesFromGit,
  loadGateManifest,
  normalizeChangedFiles,
  parseArgs,
  resolveEnforcementContext,
  resolveArtifactPath,
  validateCanonicalQaDeliveryEvidence,
  currentGitCommit,
  main,
};

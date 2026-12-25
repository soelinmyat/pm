#!/usr/bin/env node
"use strict";

const {
  parseReviewMessage,
  parseObservation,
  isNativeProfile,
  matchesProfile,
  validLauncher,
} = require("./lib/review-profiles");
const crypto = require("node:crypto");
// Shared wrapper: sanitizes the Git environment for every call site here,
// including the frozen-diff re-derivation the target binding depends on.
const { gitExec: git, trustedDiffArgs } = require("./lib/git-env");
const { DIFF_FORMAT, matchesReviewDiff } = require("./lib/review-diff-identity");
const { baseEquivalence } = require("./lib/review-freshness");
const fs = require("node:fs");
const path = require("node:path");
const { inspectHtmlArtifact } = require("./artifact-check");
const { probeDataMarkerVisibility, resolveBrowser } = require("./artifact-render-check");
const projectFile = require("./lib/project-file");
const { readProjectInput } = projectFile;
const {
  expectedPriorReportPath,
  expectedReviewPath,
  reviewPathContext,
} = require("./lib/review-paths");
const { isRfc3339DateTime } = require("./lib/iso-time");
const {
  MAX_CHANGED_FILE_BYTES,
  MAX_EVIDENCE_PER_FINDING,
  MAX_EVIDENCE_BYTES_PER_CHECK,
  MAX_FINDING_PROSE_CHARS,
  MAX_FINDING_RENDER_CHARS_PER_ROUND,
  MAX_FINDINGS_PER_REVIEWER,
  MAX_FINDINGS_PER_ROUND,
  MAX_GROUPED_FINDINGS,
  MAX_HTML_BYTES,
  MAX_JSON_BYTES,
} = require("./lib/review-limits");
const {
  DECISION_ACTIONS,
  changeAnchorText,
  deriveLensApplicability,
  LENSES,
  OWNERS,
  SEVERITIES,
  findingId,
  mergeSignals,
  predecessorDecisionPending,
  usesConservativeMerge,
  applyAdjudication,
  ADJUDICATION_VERDICTS,
} = require("./lib/review-contract");
const {
  assertCleanWorktree,
  changedFileInventory,
  readCommittedBlob,
  remoteForBaseRef,
  resolveTrustedBase,
} = require("./review-target");
const { version: PLUGIN_VERSION } = require("../plugin.config.json");
const {
  MAX_RECOVERY_ROUNDS,
  RECOVERY_POLICY,
  recoveryRequiresAuthority,
  recoveryRequiresDecision,
  reviewRecoveryEvidenceIds,
  validateScopedRecovery,
} = require("./lib/scoped-recovery");

const EVIDENCE_KINDS = new Set([
  "source",
  "test",
  "contract",
  "trace",
  "benchmark",
  "design-token",
  "upstream-gate",
]);
const FIX_KINDS = new Set(["mechanical", "behavioral", "decision"]);
const LEGACY_TARGET_GENERATOR_VERSIONS = new Set([
  "1.13.15",
  "1.13.16",
  "1.13.17",
  "1.13.18",
  "1.13.19",
  "1.13.20",
  "1.13.21",
]);
const SIGNAL_DISPOSITIONS = new Set(["open"]);
const REQUIRED_EVIDENCE = Object.freeze({
  bug: new Set(["source", "test", "trace", "contract"]),
  design: new Set(["source", "design-token", "upstream-gate"]),
  edge: new Set(["source", "test", "contract", "trace"]),
  reuse: new Set(["source"]),
  quality: new Set(["source", "contract"]),
  efficiency: new Set(["source", "benchmark", "trace"]),
  security: new Set(["source", "test", "contract", "trace"]),
});
const FROZEN_MERGE_BASE = Symbol("review-frozen-merge-base");
const CHANGE_HUNK_CACHE = Symbol("review-change-hunk-cache");
const FROZEN_BLOB_CACHE = Symbol("review-frozen-blob-cache");
const BOUND_ARTIFACT_CACHE = Symbol("review-bound-artifact-cache");
const EVIDENCE_BYTE_LEDGER = Symbol("review-evidence-byte-ledger");
const CHANGE_HUNK_ANCHOR_POLICY = "changed-hunk-anchor-v1";
const MAX_CHANGE_ANCHORS = 8;
const LINE_COUNT_CACHE = new WeakMap();
const MAX_ANCHOR_PATHS = 500;
const MAX_ANCHOR_RELATION_CHARS = 500;
const TARGET_SCHEMA_VERSION = 2;
const REVIEW_HISTORY_LEDGER = Symbol("review-history-ledger");
const MAX_REVIEW_HISTORY_BYTES = 64 * 1024 * 1024;

// The adjudication's bound prompt/output files belong to the retained package too.
function adjudicationDispatchPaths(input) {
  if (!input) return [];
  try {
    const value = JSON.parse(input.bytes.toString("utf8"));
    return ["prompt", "output"]
      .map((name) => value?.adjudicator?.[name]?.path)
      .filter((relative) => projectPath(relative));
  } catch {
    return [];
  }
}

function checkReview(options) {
  options = {
    ...options,
    [REVIEW_HISTORY_LEDGER]: options[REVIEW_HISTORY_LEDGER] || { paths: new Set(), bytes: 0 },
  };
  const root = fs.realpathSync(path.resolve(options.root || process.cwd()));
  const issues = [];
  const warnings = [];
  // Later rounds recursively validate their frozen predecessors. Bound the
  // entire retained JSON/HTML package, not 50 independent per-round budgets.
  // The adjudication and its dispatch files are kept for this check so they
  // are read once and reused for parsing and hashing. Other inputs are only
  // charged here; holding their bytes too would double the package in memory.
  const loadedInputs = new Map();
  const charge = (relative, keep = false) => {
    const ledger = options[REVIEW_HISTORY_LEDGER];
    if (ledger.paths.has(relative)) return true;
    try {
      const input = readProjectInput(root, relative, MAX_JSON_BYTES);
      if (keep) loadedInputs.set(relative, input);
      chargeHistory(ledger, relative, input.bytes.length);
    } catch (error) {
      if (error.code !== "ENOENT") {
        add(issues, "history", error.message);
        return false;
      }
    }
    return true;
  };
  for (const relative of [
    options.targetPath,
    options.reportPath,
    options.humanReportPath,
    options.decisionsPath,
    options.adjudicationPath,
    ...(options.resultPaths || []),
  ].filter(Boolean))
    if (!charge(relative, relative === options.adjudicationPath))
      return { ok: false, issues, report: null };
  for (const relative of adjudicationDispatchPaths(loadedInputs.get(options.adjudicationPath)))
    if (!charge(relative, true)) return { ok: false, issues, report: null };
  const targetFile = readJson(root, options.targetPath, "target", issues);
  if (!targetFile) return { ok: false, issues, report: null };
  const target = targetFile.value;
  validateTarget(target, issues);
  if (issues.length > 0) return { ok: false, issues, report: null };
  let reviewRoot = null;
  let canonicalReviewRoot = null;
  try {
    const context = reviewPathContext(targetFile.relative, target.review_round, target.run_id);
    reviewRoot = context.evidenceRoot;
    canonicalReviewRoot = context.canonicalRoot;
  } catch (error) {
    add(issues, "target.path", error.message);
  }
  validateTargetBindings(root, target, reviewRoot, options, issues);
  if (options.verifyGit !== false) validateLiveTarget(root, target, issues);
  else if (options.verifyFrozenGit === true) validateFrozenTarget(root, target, issues);

  const planned = new Map((target.allocation || []).map((item) => [item.worker_id, item]));
  const resultFiles = (options.resultPaths || []).map((resultPath, index) =>
    readJson(root, resultPath, `results[${index}]`, issues)
  );
  const signals = [];
  let grouped = false;
  const seenWorkers = new Set();
  const turns = new Set(),
    threads = new Set();
  for (const [index, resultFile] of resultFiles.entries()) {
    if (!resultFile) continue;
    let receipt;
    if (isNativeProfile(resultFile.value?.profile)) {
      receipt = checkLauncher(root, resultFile.value, targetFile, threads, turns, charge, issues);
    }
    validateResult(
      root,
      resultFile.value,
      resultFile,
      target,
      targetFile,
      planned,
      seenWorkers,
      signals,
      `results[${index}]`,
      issues,
      receipt?.redispatch ? MAX_GROUPED_FINDINGS : MAX_FINDINGS_PER_REVIEWER,
      MAX_GROUPED_FINDINGS
    );
    if (reviewRoot && object(resultFile.value) && slug(resultFile.value.worker_id)) {
      try {
        const expected = expectedReviewPath(reviewRoot, target.review_round, "result", {
          workerId: resultFile.value.worker_id,
        });
        if (receipt)
          grouped =
            checkCorrection(
              root,
              targetFile,
              resultFile,
              receipt,
              threads,
              turns,
              charge,
              issues
            ) || grouped;
        if (resultFile.relative === expected.replace("/results/", "/clarifications/")) {
          const original = readJson(root, expected, `results[${index}].original`, issues);
          const clarified = structuredClone(resultFile.value);
          const additions = (clarified.findings || []).filter(
            (finding) => finding.remediation_agreement !== undefined
          );
          for (const finding of clarified.findings || []) delete finding.remediation_agreement;
          if (
            !additions.length ||
            !original ||
            JSON.stringify(clarified) !== JSON.stringify(original.value)
          )
            add(
              issues,
              `results[${index}].original`,
              "clarification may only add remediation_agreement to preserved original findings"
            );
        } else if (resultFile.relative !== expected)
          add(issues, `results[${index}].path`, `must equal ${expected}`);
      } catch (error) {
        add(issues, `results[${index}].path`, error.message);
      }
    }
  }
  if (signals.length > MAX_FINDINGS_PER_ROUND && grouped && options.humanReportPath)
    add(
      issues,
      "report.human_report",
      "HTML layout limit: at most 24 findings. Use structured output."
    );
  if (signals.length > MAX_FINDINGS_PER_ROUND && !grouped)
    add(
      issues,
      "results",
      `round must contain at most ${MAX_FINDINGS_PER_ROUND} findings without structured grouping`
    );
  for (const workerId of planned.keys())
    if (!seenWorkers.has(workerId)) add(issues, "results", `missing planned reviewer ${workerId}`);
  if (resultFiles.filter(Boolean).length !== planned.size)
    add(issues, "results", "must contain exactly one result for every planned reviewer");

  const decisionsFile = options.decisionsPath
    ? readJson(root, options.decisionsPath, "decisions", issues)
    : null;
  if (
    reviewRoot &&
    decisionsFile &&
    decisionsFile.relative !== expectedReviewPath(reviewRoot, target.review_round, "decisions")
  )
    add(
      issues,
      "decisions.path",
      `must equal ${expectedReviewPath(reviewRoot, target.review_round, "decisions")}`
    );
  const decisions = validateDecisions(
    decisionsFile?.value,
    decisionsFile,
    target,
    targetFile,
    new Set(signals.map((item) => item.id)),
    issues
  );
  const conservative = conservativeMergeTarget(target);
  let merged = mergeSignals(signals, decisions, { conservative });
  validateDecisionCoverage(merged, decisions, issues);
  const cachedAdjudication = loadedInputs.get(options.adjudicationPath);
  const adjudicationFile = !options.adjudicationPath
    ? null
    : cachedAdjudication
      ? loadedJson(cachedAdjudication, "adjudication", issues)
      : readJson(root, options.adjudicationPath, "adjudication", issues);
  if (adjudicationFile) {
    const expected = reviewRoot
      ? expectedReviewPath(reviewRoot, target.review_round, "adjudication")
      : null;
    if (expected && adjudicationFile.relative !== expected)
      add(issues, "adjudication.path", `must equal ${expected}`);
    const verdicts = validateAdjudication(
      root,
      reviewRoot,
      loadedInputs,
      adjudicationFile.value,
      target,
      targetFile,
      planned,
      merged,
      conservative,
      issues
    );
    merged = applyAdjudication(merged, verdicts);
  }
  const report = buildCanonicalReport(
    target,
    targetFile,
    resultFiles.filter(Boolean),
    decisionsFile,
    merged,
    options.humanReportPath,
    conservative ? { adjudicationFile } : null
  );
  if (conservative && (options.reportStage || "final") === "final" && acceptanceBound(target))
    for (const finding of merged.findings)
      if (finding.decision_required && !finding.adjudication)
        add(
          issues,
          "adjudication",
          `decision-required finding ${finding.id} needs an independent adjudication against the approved acceptance criteria before finalization`
        );
  if (options.humanReportPath) {
    const findingChars = merged.findings
      .flatMap((finding) => finding.signals)
      .reduce((sum, signal) => sum + findingRenderChars(signal), 0);
    const adjudicationChars = (
      Array.isArray(adjudicationFile?.value?.verdicts) ? adjudicationFile.value.verdicts : []
    )
      .filter(object)
      .reduce(
        (sum, verdict) =>
          sum +
          [
            verdict.remedy,
            verdict.rationale,
            verdict.question,
            ...(Array.isArray(verdict.options) ? verdict.options : []),
          ]
            .filter((item) => typeof item === "string")
            .reduce((total, item) => total + item.length, 0),
        0
      );
    if (findingChars + adjudicationChars > MAX_FINDING_RENDER_CHARS_PER_ROUND)
      add(
        issues,
        "report.human_report",
        `HTML layout limit: findings and adjudication text together must not exceed ${MAX_FINDING_RENDER_CHARS_PER_ROUND} rendered characters`
      );
  }
  const structured = !options.humanReportPath;
  if (structured && options.validateOnly !== true) {
    let session = null;
    if (target.dev_context) {
      try {
        session = require("./lib/dev-session-location").loadDevSession(root, {
          slug: target.dev_context.slug,
        }).value;
      } catch (error) {
        add(issues, "session", error.message);
      }
    }
    const policy = require("./lib/review-presentation").structuredReviewPolicy({
      report,
      target,
      session,
    });
    if (!policy.eligible)
      add(issues, "report.presentation", `HTML presentation required: ${policy.reason}`);
  }
  const reportStage = options.reportStage || "final";
  const checkpointReport = reviewRoot
    ? expectedReviewPath(reviewRoot, target.review_round, "report", { outcome: "failed" })
    : null;
  const roundCheckpoint =
    reportStage === "final" &&
    report.outcome === "passed" &&
    options.reportPath === checkpointReport;
  if (
    reportStage === "final" &&
    report.outcome === "passed" &&
    (target.relevance_policy !== CHANGE_HUNK_ANCHOR_POLICY || !target.generator)
  )
    add(
      issues,
      "target.relevance_policy",
      `final passing review evidence requires ${CHANGE_HUNK_ANCHOR_POLICY} and a target-bound generator; legacy targets are inspection-only`
    );
  if (reviewRoot && options.validateOnly !== true) {
    if (!new Set(["draft", "final"]).has(reportStage))
      add(issues, "report.stage", "must be draft or final");
    const expectedReport = expectedReviewPath(reviewRoot, target.review_round, "report", {
      outcome: report.outcome,
      stage: reportStage,
      canonicalRoot: canonicalReviewRoot,
    });
    const expectedHuman = expectedReviewPath(reviewRoot, target.review_round, "human", {
      outcome: report.outcome,
      stage: reportStage,
      canonicalRoot: canonicalReviewRoot,
    });
    if (options.reportPath !== expectedReport && !roundCheckpoint)
      add(issues, "report.path", `must equal ${expectedReport}`);
    const allowedHuman = roundCheckpoint
      ? expectedReviewPath(reviewRoot, target.review_round, "human", { outcome: "failed" })
      : expectedHuman;
    if (!structured && options.humanReportPath !== allowedHuman)
      add(issues, "report.human_report.path", `must equal ${allowedHuman}`);
  }

  let validatedHumanReport = null;
  if (options.reportPath && !options.writeReport) {
    const reportFile = readJson(root, options.reportPath, "report", issues);
    if (reportFile)
      validatedHumanReport = validateReport(
        root,
        reportFile.value,
        report,
        reportFile,
        options,
        issues
      );
  }
  if (options.writeReport && options.reportPath && issues.length === 0)
    if (projectPath(options.reportPath)) {
      try {
        const immutable =
          (options.reportStage || "final") === "final" &&
          (report.outcome !== "passed" || roundCheckpoint);
        const publication = projectFile.writeProjectJsonAtomic(root, options.reportPath, report, {
          fileMode: 0o600,
          directoryMode: 0o700,
          replace: !immutable,
          maxBytes: MAX_JSON_BYTES,
        });
        if (!publication.directory_synced)
          warnings.push({
            path: "report.path",
            message: `committed with unsupported directory sync ${publication.directory_sync_error}`,
          });
      } catch (error) {
        add(
          issues,
          "report.path",
          /EEXIST|file exists/i.test(error.message)
            ? roundCheckpoint
              ? "refusing to overwrite immutable passing round checkpoint"
              : "refusing to overwrite immutable non-passing round report"
            : error.message
        );
        return { ok: false, issues, report };
      }
    } else add(issues, "report.path", "must be project-relative without traversal");
  return {
    ok: issues.length === 0,
    issues,
    report,
    target,
    validated_human_report: validatedHumanReport,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function validateTarget(target, issues) {
  if (!object(target)) return add(issues, "target", "must be an object");
  closed(
    target,
    [
      "schema_version",
      "relevance_policy",
      "run_id",
      "review_round",
      "iteration_cap",
      "created_at",
      "mode",
      "generator",
      "source",
      "changed_files",
      "dev_context",
      "acceptance",
      "upstream",
      "ownership",
      "lenses",
      "allocation",
      "prior_report",
      "prior_resolution",
      "recovery_policy",
      "recovery",
    ],
    "target",
    issues
  );
  if (![1, TARGET_SCHEMA_VERSION].includes(target.schema_version))
    add(
      issues,
      "target.schema_version",
      `must equal legacy version 1 or current version ${TARGET_SCHEMA_VERSION}`
    );
  if (
    target.relevance_policy !== undefined &&
    target.relevance_policy !== CHANGE_HUNK_ANCHOR_POLICY
  )
    add(issues, "target.relevance_policy", `must equal ${CHANGE_HUNK_ANCHOR_POLICY} when present`);
  if (!slug(target.run_id)) add(issues, "target.run_id", "must be kebab-case");
  if (!isRfc3339DateTime(target.created_at)) add(issues, "target.created_at", "must be RFC 3339");
  const maxRound = target.recovery_policy === RECOVERY_POLICY ? MAX_RECOVERY_ROUNDS : 3;
  if (
    !Number.isInteger(target.review_round) ||
    target.review_round < 1 ||
    target.review_round > maxRound
  )
    add(issues, "target.review_round", `must be 1 through ${maxRound}`);
  if (target.recovery_policy !== undefined && target.recovery_policy !== RECOVERY_POLICY)
    add(issues, "target.recovery_policy", `must equal ${RECOVERY_POLICY}`);
  if (target.recovery !== undefined && !object(target.recovery))
    add(issues, "target.recovery", "a present recovery diagnosis must be an object");
  if (target.review_round > 3 && !object(target.recovery))
    add(
      issues,
      "target.recovery",
      "diagnosis is required before continuing unresolved Review beyond three rounds"
    );
  if (
    target.recovery !== undefined &&
    (target.recovery_policy !== RECOVERY_POLICY || target.review_round === 1)
  )
    add(
      issues,
      "target.recovery",
      "requires scoped recovery policy and a retained predecessor round"
    );
  if (target.iteration_cap !== 3) add(issues, "target.iteration_cap", "must equal 3");
  if (!new Set(["full", "code-scan"]).has(target.mode)) add(issues, "target.mode", "is invalid");
  if (
    target.generator !== undefined &&
    (!object(target.generator) ||
      target.generator.name !== "pm:review" ||
      !boundTargetGeneratorVersion(target.generator.version))
  )
    add(
      issues,
      "target.generator",
      `must bind pm:review to a released bound-generator version from 1.13.22 through ${PLUGIN_VERSION}`
    );
  validateSource(target.source, "target.source", issues);
  validateDevContext(target.dev_context, target.schema_version, issues);
  validateBindingShape(target.acceptance, "target.acceptance", issues, true);
  validateBindingShape(target.prior_report, "target.prior_report", issues, true);
  if (target.review_round === 1 && target.prior_report !== null)
    add(issues, "target.prior_report", "round 1 cannot bind a prior report");
  if (target.review_round > 1 && !object(target.prior_report))
    add(issues, "target.prior_report", "later rounds require a prior report binding");
  if (!object(target.upstream)) add(issues, "target.upstream", "must be an object");
  else {
    closed(target.upstream, ["design_critique"], "target.upstream", issues);
    const design = target.upstream.design_critique;
    if (design !== null) {
      validateBindingShape(design, "target.upstream.design_critique", issues, false, [
        "commit",
        "outcome",
      ]);
      if (
        !sha(design?.commit) ||
        !new Set(["passed", "failed", "blocked", "deferred"]).has(design?.outcome)
      )
        add(issues, "target.upstream.design_critique", "requires commit and outcome");
      else if (design.commit !== target.source?.commit)
        add(
          issues,
          "target.upstream.design_critique.commit",
          "must attest the target source commit"
        );
    }
  }
  validateOwnership(target.ownership, issues);
  validateChangedFiles(target.changed_files, issues);
  validateLensesAndAllocation(target, issues);
}

function validateDevContext(context, schemaVersion, issues) {
  if (context === null || context === undefined) return;
  if (!object(context)) return add(issues, "target.dev_context", "must be null or an object");
  closed(
    context,
    [
      "run_id",
      "slug",
      "review_mode",
      "decision_version",
      "acceptance_sha256",
      "security_review_required",
    ],
    "target.dev_context",
    issues
  );
  if (
    typeof context.run_id !== "string" ||
    !context.run_id.startsWith("dev_") ||
    !text(context.slug) ||
    !new Set(["full", "code-scan"]).has(context.review_mode) ||
    !Number.isInteger(context.decision_version) ||
    context.decision_version < 1 ||
    !sha256(context.acceptance_sha256) ||
    (schemaVersion >= TARGET_SCHEMA_VERSION
      ? typeof context.security_review_required !== "boolean"
      : context.security_review_required !== undefined &&
        typeof context.security_review_required !== "boolean")
  )
    add(issues, "target.dev_context", "must contain a valid canonical Dev context");
}

function validateSource(source, label, issues) {
  if (!object(source)) return add(issues, label, "must be an object");
  closed(
    source,
    ["commit", "base_ref", "base_commit", "remote_push_url_sha256", "diff_sha256", "diff_format"],
    label,
    issues
  );
  if (!sha(source.commit)) add(issues, `${label}.commit`, "must be a Git object ID");
  if (!text(source.base_ref)) add(issues, `${label}.base_ref`, "is required");
  if (!sha(source.base_commit)) add(issues, `${label}.base_commit`, "must be a Git object ID");
  if (source.remote_push_url_sha256 !== undefined && !sha256(source.remote_push_url_sha256))
    add(issues, `${label}.remote_push_url_sha256`, "must be SHA-256 when present");
  if (!sha256(source.diff_sha256)) add(issues, `${label}.diff_sha256`, "must be SHA-256");
  if (source.diff_format !== undefined && source.diff_format !== DIFF_FORMAT)
    add(issues, `${label}.diff_format`, "must be full-index-v1 when present");
}

function validateOwnership(ownership, issues) {
  if (!object(ownership)) return add(issues, "target.ownership", "must be an object");
  closed(ownership, ["review", "design_critique", "qa"], "target.ownership", issues);
  for (const key of ["review", "design_critique", "qa"])
    if (
      !Array.isArray(ownership[key]) ||
      ownership[key].length === 0 ||
      ownership[key].some((v) => !text(v))
    )
      add(issues, `target.ownership.${key}`, "must be a non-empty string array");
}

function validateTargetBindings(root, target, reviewRoot, options, issues) {
  if (target.acceptance) {
    const acceptanceFile = validateExactBinding(
      root,
      target.acceptance,
      "target.acceptance",
      issues
    );
    if (acceptanceFile && target.dev_context) {
      const acceptanceDigest = canonicalAcceptanceDigest(
        acceptanceFile.bytes,
        "target.acceptance",
        issues
      );
      if (acceptanceDigest && acceptanceDigest !== target.dev_context.acceptance_sha256)
        add(
          issues,
          "target.acceptance",
          "must canonically equal the bound Dev session acceptance criteria"
        );
    }
  }
  if (target.upstream?.design_critique) {
    let value;
    if (
      options.allowHistoricalUpstreamRecovery === true &&
      options.verifyGit === false &&
      options.verifyFrozenGit === true
    ) {
      try {
        value = require("./review-upstream").recoveredDesign(root, options.targetPath, target);
      } catch (error) {
        add(issues, "target.upstream.design_critique", error.message);
      }
    }
    if (!value)
      value = validateExactJsonBinding(
        root,
        target.upstream.design_critique,
        "target.upstream.design_critique",
        issues
      );
    if (
      value &&
      (value.commit !== target.upstream.design_critique.commit ||
        value.outcome !== target.upstream.design_critique.outcome)
    )
      add(
        issues,
        "target.upstream.design_critique",
        "stored commit and outcome must match bound JSON"
      );
  }
  if (target.prior_resolution && !target.prior_report)
    add(issues, "target.prior_resolution", "requires an exact predecessor report");
  if (target.prior_resolution && !boundTargetGeneratorVersion(target.generator?.version, "1.14.55"))
    add(issues, "target.prior_resolution", "requires a supported classification-resolution target");
  if (target.prior_report) {
    if (
      reviewRoot &&
      target.review_round > 1 &&
      target.prior_report.path !== expectedPriorReportPath(reviewRoot, target.review_round)
    )
      add(
        issues,
        "target.prior_report.path",
        `must equal ${expectedPriorReportPath(reviewRoot, target.review_round)}`
      );
    const value = validateExactJsonBinding(
      root,
      target.prior_report,
      "target.prior_report",
      issues,
      options[REVIEW_HISTORY_LEDGER]
    );
    if (value) {
      let previousRecovery = null;
      if (object(value.target)) {
        const previousTarget = validateExactJsonBinding(
          root,
          value.target,
          "target.prior_report.target",
          issues
        );
        previousRecovery = previousTarget?.recovery;
      }
      let priorResolved = false;
      if (target.prior_resolution) {
        try {
          require("./review-classification").verifyClassificationResolution(
            root,
            target.prior_resolution,
            target.prior_report
          );
          priorResolved = true;
        } catch (error) {
          add(issues, "target.prior_resolution", error.message);
        }
      }
      const previousDecisionRequired =
        recoveryRequiresAuthority(previousRecovery) ||
        (!priorResolved && predecessorDecisionPending(value, conservativeMergeTarget(target)));
      if (
        target.recovery === undefined &&
        (recoveryRequiresAuthority(previousRecovery) ||
          (target.recovery_policy === RECOVERY_POLICY && previousDecisionRequired))
      )
        add(
          issues,
          "target.recovery",
          "unresolved predecessor decision authority requires retained diagnosis; omission cannot clear the trusted product-decision boundary"
        );
      if (object(target.recovery))
        issues.push(
          ...validateScopedRecovery(target.recovery, {
            path: "target.recovery",
            evidenceIds: reviewRecoveryEvidenceIds(value, target.prior_report, previousRecovery),
            previousRecovery,
            previousDecisionRequired,
          })
        );
    }
    if (value && (value.run_id !== target.run_id || value.review_round !== target.review_round - 1))
      add(issues, "target.prior_report", "must bind the immediately prior report for the same run");
    if (value?.source?.commit) {
      if (value.source.commit === target.source.commit)
        add(issues, "target.prior_report", "later review rounds require a source mutation");
      else {
        try {
          git(root, ["merge-base", "--is-ancestor", value.source.commit, target.source.commit]);
        } catch {
          add(
            issues,
            "target.prior_report",
            "prior report source commit must be an ancestor of current target commit"
          );
        }
      }
    }
    if (value && object(value)) {
      try {
        if (value.kind === "incomplete-native-v1") {
          target[INCOMPLETE] = verifyIncomplete(
            root,
            value,
            target,
            options[REVIEW_HISTORY_LEDGER]
          );
          return;
        }
        const prior = checkReview(
          expandFromReport({
            root,
            reportPath: target.prior_report.path,
            fromReport: true,
            verifyGit: false,
            verifyFrozenGit: true,
            verifyBrowser: false,
            allowHistoricalUpstreamRecovery: true,
            [REVIEW_HISTORY_LEDGER]: options[REVIEW_HISTORY_LEDGER],
          })
        );
        if (!prior.ok)
          add(
            issues,
            "target.prior_report",
            `must be a canonical finalized Review report: ${prior.issues
              .map((item) => `${item.path} ${item.message}`)
              .join("; ")}`
          );
      } catch (error) {
        add(
          issues,
          "target.prior_report",
          `must be a canonical finalized Review report: ${error.message}`
        );
      }
    }
  }
}

function validateExactBinding(root, value, label, issues) {
  const file = readBoundFile(root, value.path, `${label}.path`, issues);
  if (file && file.sha256 !== value.sha256)
    add(issues, `${label}.sha256`, "does not match file bytes");
  return file;
}

function validateExactJsonBinding(root, value, label, issues, ledger) {
  const file = validateExactBinding(root, value, label, issues);
  if (!file) return null;
  if (file.bytes.length > MAX_JSON_BYTES) {
    add(issues, label, `exceeds ${MAX_JSON_BYTES} bytes`);
    return null;
  }
  try {
    if (ledger) chargeHistory(ledger, file.relative, file.bytes.length);
    return JSON.parse(file.bytes.toString("utf8"));
  } catch (error) {
    add(issues, label, `invalid JSON: ${error.message}`);
    return null;
  }
}

function canonicalAcceptanceDigest(bytes, label, issues) {
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    add(issues, label, `must be valid JSON: ${error.message}`);
    return null;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    add(issues, label, "must be a JSON array of strings");
    return null;
  }
  return digest(Buffer.from(JSON.stringify(value)));
}

function validateChangedFiles(files, issues) {
  if (!Array.isArray(files) || files.length === 0)
    return add(issues, "target.changed_files", "must be a non-empty array");
  if (files.length > 500)
    add(issues, "target.changed_files", "must not exceed the 500-file budget");
  const seen = new Set();
  let committedBytes = 0;
  let aggregateIssue = false;
  for (const [index, item] of files.entries()) {
    const at = `target.changed_files[${index}]`;
    if (!object(item)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(item, ["path", "old_path", "status", "sha256", "bytes"], at, issues);
    if (!projectPath(item.path) || seen.has(item.path))
      add(issues, `${at}.path`, "must be unique and project-relative");
    seen.add(item.path);
    if (item.old_path !== null && !projectPath(item.old_path))
      add(issues, `${at}.old_path`, "is invalid");
    if (!/^(?:[ACDMRTUXB]|R\d{1,3}|C\d{1,3})$/.test(item.status || ""))
      add(issues, `${at}.status`, "is invalid");
    if (item.status === "D") {
      if (item.sha256 !== null || item.bytes !== null)
        add(issues, at, "deleted files require null bytes and hash");
    } else if (!sha256(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0)
      add(issues, at, "current files require SHA-256 and safe byte count");
    else if (!aggregateIssue) {
      if (item.bytes > MAX_CHANGED_FILE_BYTES - committedBytes) {
        add(
          issues,
          "target.changed_files",
          `must not exceed the ${MAX_CHANGED_FILE_BYTES}-byte aggregate committed-byte budget`
        );
        aggregateIssue = true;
      } else committedBytes += item.bytes;
    }
  }
}

function validateLensesAndAllocation(target, issues) {
  if (!Array.isArray(target.lenses) || target.lenses.length === 0)
    add(issues, "target.lenses", "must be a non-empty array");
  const logical = new Map();
  const lensRows = Array.isArray(target.lenses) ? target.lenses : [];
  for (const [index, item] of lensRows.entries()) {
    const at = `target.lenses[${index}]`;
    if (!object(item)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(item, ["name", "applicable", "reason"], at, issues);
    if (!LENSES.includes(item.name) || logical.has(item.name))
      add(issues, `${at}.name`, "must be a unique logical lens");
    logical.set(item.name, item);
    if (typeof item.applicable !== "boolean" || !text(item.reason))
      add(issues, at, "requires applicability and reason");
  }
  const schemaLenses =
    target.schema_version >= TARGET_SCHEMA_VERSION
      ? LENSES
      : LENSES.filter((lens) => lens !== "security");
  const expected =
    target.mode === "full" ? schemaLenses : schemaLenses.filter((lens) => lens !== "design");
  if (expected.some((lens) => !logical.has(lens)) || logical.size !== expected.length)
    add(issues, "target.lenses", `must exactly cover ${expected.join(", ")}`);
  if (
    new Set(["full", "code-scan"]).has(target.mode) &&
    Array.isArray(target.changed_files) &&
    target.changed_files.every((item) => object(item) && typeof item.path === "string")
  ) {
    const derived = new Map(
      deriveLensApplicability(target.mode, target.changed_files, target.dev_context)
        .filter((item) => expected.includes(item.name))
        .map((item) => [item.name, item])
    );
    for (const [name, lens] of logical) {
      const expectedLens = derived.get(name);
      if (
        expectedLens &&
        (lens.applicable !== expectedLens.applicable || lens.reason !== expectedLens.reason)
      )
        add(issues, "target.lenses", `lens ${name} applicability must match the frozen diff`);
    }
  }
  if (!Array.isArray(target.allocation) || target.allocation.length === 0)
    return add(issues, "target.allocation", "must plan at least one reviewer");
  const workers = new Set();
  const assigned = new Map();
  for (const [index, worker] of target.allocation.entries()) {
    const at = `target.allocation[${index}]`;
    if (!object(worker)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(worker, ["worker_id", "profile", "lenses", "independent", "runtime"], at, issues);
    if (!slug(worker.worker_id) || workers.has(worker.worker_id))
      add(issues, `${at}.worker_id`, "must be unique kebab-case");
    workers.add(worker.worker_id);
    if (!text(worker.profile) || worker.independent !== true)
      add(issues, at, "requires profile and independent true");
    if (!matchesProfile(worker.profile, worker.runtime))
      add(issues, at, "must match a known Review profile");
    validateRuntime(worker.runtime, `${at}.runtime`, issues);
    if (!Array.isArray(worker.lenses) || worker.lenses.length === 0)
      add(issues, `${at}.lenses`, "must be non-empty");
    for (const lens of worker.lenses || []) {
      if (!logical.get(lens)?.applicable)
        add(issues, `${at}.lenses`, `cannot assign inapplicable lens ${lens}`);
      assigned.set(lens, (assigned.get(lens) || 0) + 1);
    }
  }
  for (const [name, lens] of logical)
    if ((assigned.get(name) || 0) !== (lens.applicable ? 1 : 0))
      add(
        issues,
        "target.allocation",
        `lens ${name} must be assigned exactly ${lens.applicable ? 1 : 0} times`
      );
}

function validateRuntime(runtime, label, issues) {
  if (!object(runtime)) return add(issues, label, "must be an object");
  closed(runtime, ["provider", "model", "effort", "external_effects"], label, issues);
  if (
    !new Set(["codex", "claude", "inline"]).has(runtime.provider) ||
    !text(runtime.model) ||
    !text(runtime.effort) ||
    runtime.external_effects !== false
  )
    add(issues, label, "must contain a safe exact runtime profile");
}

function requireRemoteForBaseRef(root, baseRef) {
  const remote = remoteForBaseRef(root, baseRef);
  if (!remote) throw new Error("target base_ref does not name a configured remote");
  return remote;
}

function validateLiveTarget(root, target, issues) {
  let head = "";
  try {
    assertCleanWorktree(root);
    head = git(root, ["rev-parse", "HEAD"]).toString().trim();
    if (target.source?.commit !== head)
      add(issues, "target.source.commit", `is stale for current HEAD ${head}`);
    const trusted = resolveTrustedBase(
      root,
      requireRemoteForBaseRef(root, target.source?.base_ref)
    );
    if (
      target.source?.base_ref !== trusted.ref ||
      target.source?.remote_push_url_sha256 !== trusted.remote_push_url_sha256
    )
      add(issues, "target.source", "does not match the authoritative remote default");
    const base = baseEquivalence({
      root,
      commit: head,
      frozenBaseCommit: target.source?.base_commit,
      liveBaseCommit: trusted.commit,
    });
    if (!base.ok)
      add(
        issues,
        "target.source",
        `does not match the authoritative remote default: ${base.reason}`
      );
    target[FROZEN_MERGE_BASE] = git(root, ["merge-base", trusted.commit, head]).toString().trim();
    if (
      !matchesReviewDiff(
        root,
        `${trusted.commit}...${head}`,
        target.source?.diff_sha256,
        target.source?.diff_format
      )
    )
      add(issues, "target.source.diff_sha256", "does not match current diff bytes");
    const inventory = changedFileInventory(root, trusted.commit, head);
    if (JSON.stringify(target.changed_files) !== JSON.stringify(inventory))
      add(issues, "target.changed_files", "does not match current changed-file bytes");
  } catch (error) {
    add(issues, "target.source", `cannot verify live Git identity: ${error.message}`);
  }
}

function validateFrozenTarget(root, target, issues) {
  try {
    git(root, ["cat-file", "-e", `${target.source.commit}^{commit}`]);
    git(root, ["cat-file", "-e", `${target.source.base_commit}^{commit}`]);
    target[FROZEN_MERGE_BASE] = git(root, [
      "merge-base",
      target.source.base_commit,
      target.source.commit,
    ])
      .toString()
      .trim();
    if (!sha(target[FROZEN_MERGE_BASE])) throw new Error("source and base have no merge base");
    if (
      !matchesReviewDiff(
        root,
        `${target.source.base_commit}...${target.source.commit}`,
        target.source.diff_sha256,
        target.source.diff_format
      )
    )
      add(issues, "target.source.diff_sha256", "does not match frozen Git diff bytes");
    const inventory = changedFileInventory(root, target.source.base_commit, target.source.commit);
    if (JSON.stringify(target.changed_files) !== JSON.stringify(inventory))
      add(issues, "target.changed_files", "does not match frozen Git changed-file bytes");
  } catch (error) {
    add(issues, "target.source", `cannot authenticate frozen Git identity: ${error.message}`);
  }
}

const INCOMPLETE = Symbol("incomplete");
function checkLauncher(root, result, targetFile, threads, turns, charge, issues) {
  const receipt = result.launcher;
  const prefix = targetFile.relative.replace(/target\.json$/, "launcher/");
  try {
    if (
      !receipt?.path?.startsWith(prefix) ||
      !/^[a-zA-Z0-9_-]{1,128}\.json$/.test(receipt.path.slice(prefix.length))
    )
      throw new Error("Missing launcher receipt");
    if (!charge(receipt.path)) return;
    const file = readJson(root, receipt.path, "launcher", issues);
    if (!file) throw new Error("Missing launcher evidence");
    const retained = targetFile.value[INCOMPLETE];
    if (
      retained &&
      ((retained.workers.has(result.worker_id) && !file.value.independent) ||
        file.value.predecessor !== targetFile.value.prior_report.sha256 ||
        retained.threads.has(file.value.launcher?.threadId) ||
        retained.turns.has(file.value.launcher?.turnId) ||
        retained.turns.has(file.value.independent?.launcher?.turnId))
    )
      throw new Error("Expected fresh independent predecessor check");
    closed(
      file.value,
      [
        "target",
        "worker_id",
        "launcher",
        "text",
        "independent",
        "correction",
        "redispatch",
        "grouping",
        ...(retained ? ["predecessor"] : []),
      ],
      "launcher observation",
      issues
    );
    validateBinding(receipt, file, "launcher", issues);
    const { target: binding, worker_id, launcher, text } = file.value;
    validateBinding(binding, targetFile, "launcher.target", issues);
    if (
      !validLauncher(launcher, result.runtime) ||
      worker_id !== result.worker_id ||
      receipt.path !== prefix + launcher.turnId + ".json"
    )
      throw new Error("Launcher identity mismatch");
    if (turns.has(launcher.turnId) || threads.has(launcher.threadId))
      throw new Error("Reused launcher thread or turn");
    turns.add(launcher.turnId);
    threads.add(launcher.threadId);
    let independent;
    if (Object.hasOwn(file.value, "independent")) {
      const first = file.value.independent;
      closed(first, ["launcher", "text"], "launcher independent pass", issues);
      if (
        !validLauncher(first?.launcher, result.runtime) ||
        first.launcher.threadId !== launcher.threadId ||
        turns.has(first.launcher.turnId)
      )
        throw new Error("Invalid independent launcher turn");
      independent = parseReviewMessage(first.text);
      validateIndependentReview(
        independent,
        result.lenses,
        result.findings,
        Boolean(file.value.redispatch)
      );
      turns.add(first.launcher.turnId);
    }
    if (Object.hasOwn(file.value, "grouping")) {
      if (!file.value.redispatch || file.value.correction)
        throw new Error("Expected grouping redispatch");
      const recorded = groupingObservations(
        root,
        targetFile,
        result.worker_id,
        file.value.grouping,
        charge
      );
      if (
        !require("node:util").isDeepStrictEqual(recorded, {
          independent: file.value.independent,
          launcher,
          text,
        })
      )
        throw new Error("Changed grouping receipt");
    }
    const output = parseReviewMessage(
      text,
      file.value.redispatch || file.value.correction ? undefined : independent
    );
    if (
      !require("node:util").isDeepStrictEqual(output, {
        verdicts: result.verdicts,
        findings: result.findings,
      })
    )
      throw new Error("Launcher output mismatch");
    return file.value;
  } catch (error) {
    add(issues, "launcher", error.message);
  }
}

function validateResult(
  root,
  result,
  resultFile,
  target,
  targetFile,
  planned,
  seenWorkers,
  signals,
  label,
  issues,
  reviewerLimit = MAX_FINDINGS_PER_REVIEWER,
  roundLimit = MAX_FINDINGS_PER_ROUND
) {
  if (!object(result)) return add(issues, label, "must be an object");
  closed(
    result,
    [
      "schema_version",
      "run_id",
      "review_round",
      "target",
      "source",
      "worker_id",
      "profile",
      "runtime",
      ...(isNativeProfile(result.profile) ? ["launcher"] : []),
      "lenses",
      "verdicts",
      "findings",
      "checked_at",
    ],
    label,
    issues
  );
  if (
    result.schema_version !== 1 ||
    result.run_id !== target.run_id ||
    result.review_round !== target.review_round
  )
    add(issues, label, "schema, run, and round must match target");
  validateBinding(result.target, targetFile, `${label}.target`, issues);
  if (JSON.stringify(result.source) !== JSON.stringify(target.source))
    add(issues, `${label}.source`, "must exactly match target source");
  validateSource(result.source, `${label}.source`, issues);
  const plan = planned.get(result.worker_id);
  if (!plan || seenWorkers.has(result.worker_id))
    add(issues, `${label}.worker_id`, "must identify one unused planned reviewer");
  seenWorkers.add(result.worker_id);
  if (plan) {
    if (result.profile !== plan.profile) add(issues, `${label}.profile`, "must match allocation");
    if (JSON.stringify(result.runtime) !== JSON.stringify(plan.runtime))
      add(issues, `${label}.runtime`, "must match allocation runtime");
    if (JSON.stringify(result.lenses) !== JSON.stringify(plan.lenses))
      add(issues, `${label}.lenses`, "must exactly match assigned lenses");
  }
  validateRuntime(result.runtime, `${label}.runtime`, issues);
  if (!isRfc3339DateTime(result.checked_at)) add(issues, `${label}.checked_at`, "must be RFC 3339");
  if (!Array.isArray(result.findings)) return add(issues, `${label}.findings`, "must be an array");
  if (result.findings.length > reviewerLimit)
    return add(issues, `${label}.findings`, `must contain at most ${reviewerLimit} findings`);
  if (signals.length + result.findings.length > roundLimit)
    return add(issues, `${label}.findings`, `round must contain at most ${roundLimit} findings`);
  const ids = new Set();
  for (const [index, finding] of result.findings.entries()) {
    const at = `${label}.findings[${index}]`;
    if (validateSignal(root, finding, result.worker_id, plan?.lenses || [], target, at, issues)) {
      if (ids.has(finding.id)) add(issues, `${at}.id`, "is duplicated within one reviewer");
      ids.add(finding.id);
      signals.push({
        ...structuredClone(finding),
        reviewer_id: result.worker_id,
        result_sha256: resultFile.sha256,
      });
    }
  }
  validateVerdicts(
    result.verdicts,
    plan?.lenses || [],
    result.findings,
    `${label}.verdicts`,
    issues
  );
}

function validateIndependentReview(
  { verdicts, findings },
  lenses,
  consolidated = null,
  grouped = false
) {
  if (findings.length > MAX_FINDINGS_PER_REVIEWER || verdicts.length !== lenses.length)
    throw new Error("Invalid independent review size");
  if (consolidated !== null) {
    if (
      !Array.isArray(consolidated) ||
      consolidated.length > (grouped ? MAX_GROUPED_FINDINGS : MAX_FINDINGS_PER_REVIEWER)
    )
      throw new Error("Invalid consolidated findings");
    const remaining = [...consolidated];
    for (const finding of findings) {
      const index = remaining.findIndex((candidate) =>
        require("node:util").isDeepStrictEqual(candidate, finding)
      );
      if (index === -1)
        throw Object.assign(
          new Error("Consolidated answer must retain each independent finding unchanged"),
          { code: "INDEPENDENT_RETENTION" }
        );
      remaining.splice(index, 1);
    }
  }
  const issues = [];
  validateVerdicts(verdicts, lenses, findings, "independent", issues);
  if (issues.length || findings.some((f) => !lenses.includes(f?.category)))
    throw new Error("Incomplete independent reviewer coverage");
}

function validateVerdicts(verdicts, assignedLenses, findings, label, issues) {
  if (!Array.isArray(verdicts)) return add(issues, label, "must be an array");
  const byLens = new Map();
  for (const [index, verdict] of verdicts.entries()) {
    const at = `${label}[${index}]`;
    if (!object(verdict)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(verdict, ["lens", "outcome", "summary"], at, issues);
    if (!assignedLenses.includes(verdict.lens) || byLens.has(verdict.lens))
      add(issues, `${at}.lens`, "must uniquely reference an assigned lens");
    byLens.set(verdict.lens, verdict);
    if (!new Set(["clean", "findings"]).has(verdict.outcome) || !text(verdict.summary))
      add(issues, at, "requires clean/findings outcome and summary");
    const count = (findings || []).filter(
      (finding) => object(finding) && finding.category === verdict.lens
    ).length;
    if (
      (verdict.outcome === "clean" && count !== 0) ||
      (verdict.outcome === "findings" && count === 0)
    )
      add(issues, at, "outcome must agree with emitted findings for this lens");
  }
  if (assignedLenses.some((lens) => !byLens.has(lens)) || byLens.size !== assignedLenses.length)
    add(issues, label, "must exactly cover assigned lenses");
}

// Preserve public diagnostics while distinguishing missing support from malformed evidence.
const evidenceFailures = new WeakMap();
function validateSignal(root, finding, reviewerId, assignedLenses, target, label, issues) {
  if (!object(finding)) {
    add(issues, label, "must be an object");
    return false;
  }
  closed(
    finding,
    [
      "id",
      "category",
      "severity",
      "confidence",
      "file",
      "line_start",
      "line_end",
      "rule",
      "issue",
      "impact",
      "fix",
      "fix_kind",
      "verify",
      "evidence",
      "change_anchors",
      "owner",
      "disposition",
      "decision_required",
      "remediation_agreement",
    ],
    label,
    issues
  );
  let valid = true;
  if (finding.remediation_agreement !== undefined) {
    const agreement = finding.remediation_agreement;
    const at = `${label}.remediation_agreement`;
    if (!object(agreement)) add(issues, at, "must be an object");
    else {
      closed(agreement, ["finding_ids", "remedy", "fix_kind"], at, issues);
      if (
        agreement.fix_kind !== undefined &&
        (agreement.fix_kind !== "behavioral" ||
          !boundTargetGeneratorVersion(target.generator?.version, "1.14.55"))
      )
        add(
          issues,
          `${at}.fix_kind`,
          "only an explicit behavioral strengthening on a supported target is allowed"
        );
      if (!text(agreement.remedy) || agreement.remedy.length > MAX_FINDING_PROSE_CHARS)
        add(issues, `${at}.remedy`, "requires a bounded nonempty common remedy");
      if (
        !Array.isArray(agreement.finding_ids) ||
        !agreement.finding_ids.length ||
        agreement.finding_ids.length > MAX_FINDINGS_PER_ROUND ||
        !agreement.finding_ids.includes(finding.id) ||
        new Set(agreement.finding_ids).size !== agreement.finding_ids.length ||
        agreement.finding_ids.some((id) => typeof id !== "string" || !/^rv-[a-f0-9]{20}$/.test(id))
      )
        add(issues, `${at}.finding_ids`, "requires unique finding IDs including this finding");
    }
  }
  if (!assignedLenses.includes(finding.category)) {
    add(issues, `${label}.category`, "must be assigned to this reviewer");
    valid = false;
  }
  if (!SEVERITIES.includes(finding.severity)) add(issues, `${label}.severity`, "is invalid");
  if (!Number.isInteger(finding.confidence) || finding.confidence < 0 || finding.confidence > 100)
    add(issues, `${label}.confidence`, "must be 0 through 100");
  const changed = new Map((target.changed_files || []).map((item) => [item.path, item]));
  if (!projectPath(finding.file) || !changed.has(finding.file)) {
    add(issues, `${label}.file`, "must reference a changed file");
    valid = false;
  }
  if (
    !positiveLine(finding.line_start) ||
    !positiveLine(finding.line_end) ||
    finding.line_end < finding.line_start
  )
    add(issues, label, "requires a valid positive line range");
  const changedFile = changed.get(finding.file);
  if (changedFile && positiveLine(finding.line_end))
    validateChangedLineRange(
      root,
      target,
      changedFile,
      finding.line_end,
      `${label}.line_end`,
      issues
    );
  if (target.relevance_policy === CHANGE_HUNK_ANCHOR_POLICY)
    validateChangeAnchors(root, finding, target, `${label}.change_anchors`, issues);
  for (const field of ["rule", "issue", "impact", "fix", "verify"])
    if (!text(finding[field]) || finding[field].length > MAX_FINDING_PROSE_CHARS)
      add(
        issues,
        `${label}.${field}`,
        `is required and must not exceed ${MAX_FINDING_PROSE_CHARS} characters`
      );
  if (!FIX_KINDS.has(finding.fix_kind)) add(issues, `${label}.fix_kind`, "is invalid");
  if (!OWNERS.includes(finding.owner)) add(issues, `${label}.owner`, "is invalid");
  else if (finding.owner !== "review")
    add(
      issues,
      `${label}.owner`,
      "reviewer signals must remain Review-owned; only an authenticated external approval may hand off ownership"
    );
  if (!SIGNAL_DISPOSITIONS.has(finding.disposition))
    add(
      issues,
      `${label}.disposition`,
      "reviewer signals must be open; only decisions may dismiss"
    );
  if (typeof finding.decision_required !== "boolean")
    add(issues, `${label}.decision_required`, "must be boolean");
  let identityReady = true;
  if (!Array.isArray(finding.evidence) || finding.evidence.length === 0) {
    add(issues, `${label}.evidence`, "must be non-empty");
    identityReady = false;
  } else {
    let categoryEvidence = false;
    const refs = new Set();
    let duplicateEvidence = false;
    const overEvidenceBudget = finding.evidence.length > MAX_EVIDENCE_PER_FINDING;
    if (overEvidenceBudget) {
      add(issues, `${label}.evidence`, `must contain at most ${MAX_EVIDENCE_PER_FINDING} entries`);
      identityReady = false;
    }
    for (const [index, evidence] of finding.evidence.entries()) {
      const at = `${label}.evidence[${index}]`;
      if (!object(evidence)) {
        add(issues, at, "must be an object");
        identityReady = false;
        continue;
      }
      closed(evidence, ["kind", "ref", "sha256"], at, issues);
      if (!EVIDENCE_KINDS.has(evidence.kind) || !text(evidence.ref) || evidence.ref.length > 1000) {
        if (!EVIDENCE_KINDS.has(evidence.kind)) add(issues, at + ".kind", "requires a known kind");
        if (!text(evidence.ref) || evidence.ref.length > 1000)
          add(issues, at + ".ref", "requires a bounded reference");
        identityReady = false;
      }
      const evidenceKey = evidenceIdentityKey(evidence);
      if (refs.has(evidenceKey)) {
        add(issues, at, "duplicates evidence in this finding");
        duplicateEvidence = true;
        identityReady = false;
      }
      refs.add(evidenceKey);
      if (
        assignedLenses.includes(finding.category) &&
        REQUIRED_EVIDENCE[finding.category]?.has(evidence.kind)
      )
        categoryEvidence = true;
    }
    if (!overEvidenceBudget && !duplicateEvidence)
      for (const [index, evidence] of finding.evidence.entries()) {
        if (
          !object(evidence) ||
          !EVIDENCE_KINDS.has(evidence.kind) ||
          !text(evidence.ref) ||
          evidence.ref.length > 1000
        )
          continue;
        const at = `${label}.evidence[${index}]`;
        if (
          ["source", "test", "contract", "design-token"].includes(evidence.kind) &&
          evidence.sha256 !== undefined
        )
          add(issues, `${at}.sha256`, "Git-backed evidence must not include sha256");
        validateEvidenceReference(
          root,
          evidence,
          target,
          at,
          issues,
          evidenceAnchorSide(finding, evidence, at, issues)
        );
      }
    function missing(message, keys) {
      const issue = { path: label + ".evidence", message };
      evidenceFailures.set(issue, { count: finding.evidence.length, keys });
      issues.push(issue);
    }
    const kinds = new Set(finding.evidence.filter(object).map((item) => item.kind));
    const needed = [];
    if (finding.category === "bug") {
      if (!kinds.has("source")) needed.push("bug-source");
      if (!["test", "trace", "contract"].some((kind) => kinds.has(kind)))
        needed.push("bug-corroboration");
    } else if (finding.category === "reuse") {
      const sources = new Set(
        finding.evidence
          .filter((item) => object(item) && item.kind === "source" && text(item.ref))
          .map((item) => item.ref)
      );
      if (sources.size < 2) needed.push("reuse");
      if (!sources.size) needed.push("reuse-source");
    } else if (!categoryEvidence && assignedLenses.includes(finding.category))
      needed.push(finding.category);
    if (!categoryEvidence) missing(`does not support ${finding.category}`, needed);
    if (needed.length && finding.category === "bug")
      missing("bug requires source plus test, trace, or contract corroboration", needed);
    if (needed.length && finding.category === "reuse")
      missing("reuse requires distinct changed-source and reusable-source locators", needed);
  }
  if (identityReady) {
    const expectedId = findingId(finding);
    if (finding.id !== expectedId) {
      add(issues, `${label}.id`, `must equal deterministic identity ${expectedId}`);
      valid = false;
    }
  } else {
    valid = false;
  }
  if (finding.fix_kind === "decision" && finding.decision_required !== true)
    add(issues, label, "decision fixes must set decision_required true");
  return valid;
}

function validateEvidenceReference(root, evidence, target, label, issues, anchorSide = null) {
  if (["source", "test", "contract", "design-token"].includes(evidence.kind)) {
    const match = evidence.ref.match(/^(.+):(\d+)(?:-(\d+))?$/);
    if (!match || !projectPath(match[1]))
      return add(issues, `${label}.ref`, "must be a project path with a line or line range");
    const start = Number(match[2]);
    const end = Number(match[3] || match[2]);
    if (!positiveLine(start) || !positiveLine(end) || end < start)
      return add(issues, `${label}.ref`, "has an invalid line range");
    const changed = (target.changed_files || []).find(
      (item) => item.path === match[1] || item.old_path === match[1]
    );
    try {
      const commit =
        anchorSide === "base" ||
        changed?.status === "D" ||
        (changed?.old_path === match[1] && changed.path !== match[1])
          ? target[FROZEN_MERGE_BASE] || target.source.base_commit
          : target.source.commit;
      const bytes = readFrozenBlob(root, target, commit, match[1]);
      validateTextLineRange(bytes, end, `${label}.ref`, issues);
    } catch (error) {
      add(issues, `${label}.ref`, `cannot resolve frozen evidence: ${error.message}`);
    }
    return;
  }
  if (evidence.kind === "upstream-gate") {
    if (!projectPath(evidence.ref))
      return add(issues, `${label}.ref`, "must be a project-relative gate artifact path");
    const file = readBoundArtifact(root, target, evidence.ref, `${label}.ref`, issues);
    validateArtifactEvidence(file, evidence, label, issues, true, target.source.commit);
    return;
  }
  const match = evidence.ref.match(/^artifact:([^#]+)#([^#\r\n]{1,500})$/);
  if (!match || !projectPath(match[1]))
    return add(
      issues,
      `${label}.ref`,
      "trace and benchmark evidence must use artifact:<project-path>#locator"
    );
  const file = readBoundArtifact(root, target, match[1], `${label}.ref`, issues);
  if (!validateArtifactEvidence(file, evidence, label, issues, false)) return;
  if (!file.bytes.toString("utf8").includes(match[2]))
    add(issues, `${label}.ref`, "locator is not present in the bound artifact bytes");
}

function evidenceAnchorSide(finding, evidence, label, issues) {
  if (!object(evidence) || !["source", "test", "contract", "design-token"].includes(evidence.kind))
    return null;
  const locator = parseGitLocator(evidence.ref);
  if (!locator) return null;
  const sides = new Set(
    (finding.change_anchors || [])
      .filter(
        (anchor) =>
          object(anchor) &&
          (anchor.side === "head" || anchor.side === "base") &&
          anchor.path === locator.path &&
          positiveLine(anchor.line_start) &&
          positiveLine(anchor.line_end) &&
          anchor.line_start <= locator.end &&
          locator.start <= anchor.line_end
      )
      .map((anchor) => anchor.side)
  );
  if (sides.size > 1) {
    add(
      issues,
      `${label}.ref`,
      "cannot bind the same Git evidence range to both head and base anchors"
    );
    return null;
  }
  return sides.size === 1 ? [...sides][0] : null;
}

function evidenceIdentityKey(evidence) {
  if (!object(evidence)) return `invalid:${String(evidence)}`;
  const digestIdentity = new Set(["trace", "benchmark", "upstream-gate"]).has(evidence.kind)
    ? String(evidence.sha256 || "")
    : "unbound";
  return `${String(evidence.kind)}\0${String(evidence.ref)}\0${digestIdentity}`;
}

function readFrozenBlob(root, target, commit, relative) {
  let cache = target[FROZEN_BLOB_CACHE];
  if (!cache) {
    cache = new Map();
    target[FROZEN_BLOB_CACHE] = cache;
  }
  const key = `${commit}\0${relative}`;
  if (!cache.has(key)) {
    const remaining = remainingEvidenceBytes(target);
    const bytes = readCommittedBlob(
      root,
      commit,
      relative,
      remaining,
      `review evidence exceeds the ${MAX_EVIDENCE_BYTES_PER_CHECK}-byte aggregate byte budget`
    );
    consumeEvidenceBytes(target, bytes.length);
    cache.set(key, bytes);
  }
  return cache.get(key);
}

function readBoundArtifact(root, target, relative, label, issues) {
  let cache = target[BOUND_ARTIFACT_CACHE];
  if (!cache) {
    cache = new Map();
    target[BOUND_ARTIFACT_CACHE] = cache;
  }
  if (cache.has(relative)) return cache.get(relative);
  const remaining = remainingEvidenceBytes(target);
  const file = readBoundFile(root, relative, label, issues, remaining, {
    budgetMessage: `review evidence exceeds the ${MAX_EVIDENCE_BYTES_PER_CHECK}-byte aggregate byte budget`,
  });
  if (file) {
    consumeEvidenceBytes(target, file.bytes.length);
    cache.set(relative, file);
  }
  return file;
}

function remainingEvidenceBytes(target) {
  return MAX_EVIDENCE_BYTES_PER_CHECK - (target[EVIDENCE_BYTE_LEDGER] || 0);
}

function consumeEvidenceBytes(target, bytes) {
  const used = target[EVIDENCE_BYTE_LEDGER] || 0;
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_EVIDENCE_BYTES_PER_CHECK - used)
    throw new Error(
      `review evidence exceeds the ${MAX_EVIDENCE_BYTES_PER_CHECK}-byte aggregate byte budget`
    );
  target[EVIDENCE_BYTE_LEDGER] = used + bytes;
}

function validateArtifactEvidence(file, evidence, label, issues, gate, targetCommit = null) {
  if (!sha256(evidence.sha256)) {
    add(issues, `${label}.sha256`, "artifact evidence requires an exact SHA-256 binding");
    return false;
  }
  if (!file) return false;
  if (file.sha256 !== evidence.sha256) {
    add(issues, `${label}.sha256`, "does not match artifact bytes");
    return false;
  }
  if (gate) {
    try {
      const value = JSON.parse(file.bytes.toString("utf8"));
      if (
        !object(value) ||
        !new Set(["passed", "failed", "blocked", "deferred"]).has(value.outcome)
      )
        add(issues, `${label}.ref`, "upstream gate JSON requires a recognized outcome");
      else if (!sha(value.commit))
        add(issues, `${label}.ref`, "upstream gate JSON requires a valid commit attestation");
      else if (value.commit !== targetCommit)
        add(issues, `${label}.ref`, "upstream gate commit must equal the target source commit");
    } catch (error) {
      add(issues, `${label}.ref`, `upstream gate must be JSON: ${error.message}`);
    }
  }
  return true;
}

function validateChangedLineRange(root, target, changed, end, label, issues) {
  try {
    const commit =
      changed.status === "D"
        ? target[FROZEN_MERGE_BASE] || target.source.base_commit
        : target.source.commit;
    const bytes = readFrozenBlob(root, target, commit, changed.path);
    validateTextLineRange(bytes, end, label, issues);
  } catch (error) {
    add(issues, label, `cannot resolve frozen source: ${error.message}`);
  }
}

function gitLocators(finding) {
  return (finding.evidence || [])
    .filter(
      (item) =>
        object(item) &&
        ["source", "test", "contract", "design-token"].includes(item.kind) &&
        text(item.ref)
    )
    .map((item) => ({ ref: item.ref, locator: parseGitLocator(item.ref) }))
    .filter((item) => item.locator);
}

function validateChangeAnchors(root, finding, target, label, issues) {
  const anchors = finding.change_anchors;
  if (!Array.isArray(anchors) || anchors.length < 1 || anchors.length > MAX_CHANGE_ANCHORS)
    return add(issues, label, `must contain 1 through ${MAX_CHANGE_ANCHORS} causal anchors`);
  const gitEvidence = gitLocators(finding);
  const primaryRefs = new Set([
    `${finding.file}:${finding.line_start}`,
    `${finding.file}:${finding.line_start}-${finding.line_end}`,
  ]);
  const affectedRefs = new Set([...primaryRefs, ...gitEvidence.map((item) => item.ref)]);
  const changedByPath = new Map();
  for (const changed of target.changed_files || []) {
    changedByPath.set(changed.path, changed);
    if (changed.old_path) changedByPath.set(changed.old_path, changed);
  }
  for (const [index, anchor] of anchors.entries()) {
    const at = `${label}[${index}]`;
    if (!object(anchor)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(
      anchor,
      ["path", "side", "line_start", "line_end", "affected_ref", "relation"],
      at,
      issues
    );
    if (
      !text(anchor.relation) ||
      anchor.relation.length > MAX_ANCHOR_RELATION_CHARS ||
      /[\r\n]/.test(anchor.relation)
    )
      add(
        issues,
        `${at}.relation`,
        `is required, single-line, and must not exceed ${MAX_ANCHOR_RELATION_CHARS} characters`
      );
    if (!text(anchor.affected_ref) || !affectedRefs.has(anchor.affected_ref))
      add(
        issues,
        `${at}.affected_ref`,
        "must exactly bind the finding primary locator or one Git-backed evidence locator"
      );
    const changed = changedByPath.get(anchor.path);
    if (!projectPath(anchor.path) || !changed) {
      add(issues, `${at}.path`, "must reference a frozen changed path or its old rename path");
      continue;
    }
    if (!new Set(["head", "base", "path"]).has(anchor.side)) {
      add(issues, `${at}.side`, "must be head, base, or path");
      continue;
    }
    if (anchor.side === "head" && anchor.path !== changed.path)
      add(issues, `${at}.path`, "head anchors must use the frozen current path");
    if (anchor.side === "base" && anchor.path !== (changed.old_path || changed.path))
      add(issues, `${at}.path`, "base anchors must use the frozen base or old rename path");
    let change;
    try {
      change = frozenPathChange(root, target, changed);
    } catch (error) {
      add(issues, at, `cannot resolve frozen change hunks: ${error.message}`);
      continue;
    }
    if (anchor.side === "path") {
      if (
        (anchor.line_start !== null && anchor.line_start !== undefined) ||
        (anchor.line_end !== null && anchor.line_end !== undefined)
      )
        add(issues, at, "path anchors must omit line_start and line_end");
      if (!change.non_textual)
        add(issues, at, "path anchors require a changed path with no textual hunks");
      continue;
    }
    if (
      !positiveLine(anchor.line_start) ||
      !positiveLine(anchor.line_end) ||
      anchor.line_end < anchor.line_start
    ) {
      add(issues, at, "head and base anchors require a valid positive line range");
      continue;
    }
    const intersects = overlapsHunk(change.hunks, anchor);
    if (!intersects)
      add(issues, at, `does not intersect a ${anchor.side} changed hunk in the frozen diff`);
    const evidenceOverlap = gitEvidence.some(
      ({ locator }) =>
        locator.path === anchor.path &&
        anchor.line_start <= locator.end &&
        locator.start <= anchor.line_end
    );
    if (!evidenceOverlap)
      add(
        issues,
        at,
        "head and base anchors require overlapping Git-backed evidence on the same path"
      );
  }
}

function parseGitLocator(value) {
  const match = String(value || "").match(/^(.+):(\d+)(?:-(\d+))?$/);
  if (!match || !projectPath(match[1])) return null;
  const start = Number(match[2]);
  const end = Number(match[3] || match[2]);
  if (!positiveLine(start) || !positiveLine(end) || end < start) return null;
  return { path: match[1], start, end };
}

function parseHunks(patch) {
  const hunks = [];
  const pattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  for (const match of patch.matchAll(pattern))
    hunks.push({
      old_start: Number(match[1]),
      old_count: match[2] === undefined ? 1 : Number(match[2]),
      new_start: Number(match[3]),
      new_count: match[4] === undefined ? 1 : Number(match[4]),
    });
  return hunks;
}
function overlapsHunk(hunks, anchor) {
  return hunks.some((hunk) => {
    const start = anchor.side === "head" ? hunk.new_start : hunk.old_start;
    const count = anchor.side === "head" ? hunk.new_count : hunk.old_count;
    return count > 0 && anchor.line_start <= start + count - 1 && start <= anchor.line_end;
  });
}
function frozenPathChange(root, target, changed) {
  let cache = target[CHANGE_HUNK_CACHE];
  if (!cache) {
    cache = new Map();
    target[CHANGE_HUNK_CACHE] = cache;
  }
  const key = `${changed.old_path || ""}\0${changed.path}`;
  if (cache.has(key)) return cache.get(key);
  if (cache.size >= MAX_ANCHOR_PATHS)
    throw new Error(`anchor verification exceeds the ${MAX_ANCHOR_PATHS}-path budget`);
  let mergeBase = target[FROZEN_MERGE_BASE];
  if (!mergeBase) {
    mergeBase = git(root, ["merge-base", target.source.base_commit, target.source.commit])
      .toString()
      .trim();
    if (!sha(mergeBase)) throw new Error("source and base have no merge base");
    target[FROZEN_MERGE_BASE] = mergeBase;
  }
  const paths = [...new Set([changed.old_path, changed.path].filter(Boolean))];
  const common = [mergeBase, target.source.commit, "--", ...paths];
  // The same trust set as every other bound diff: this patch decides whether an
  // anchor intersects a real changed hunk, so a driver or config that reshapes
  // it decides which claims a reviewer is allowed to make. `--unified=0` still
  // wins over the pinned diff.context.
  const patch = git(
    root,
    trustedDiffArgs("--inter-hunk-context=0", "--unified=0", "--no-color", ...common),
    "utf8"
  );
  const hunks = parseHunks(patch);
  const summary = git(root, trustedDiffArgs("--summary", ...common), "utf8").trim();
  const numstat = git(root, trustedDiffArgs("--numstat", ...common), "utf8").trim();
  const value = {
    hunks,
    non_textual: hunks.length === 0 && (summary.length > 0 || numstat.length > 0),
  };
  cache.set(key, value);
  return value;
}

function validateTextLineRange(bytes, end, label, issues) {
  let metadata = LINE_COUNT_CACHE.get(bytes);
  if (metadata === undefined) {
    metadata = { binary: false, lines: 0 };
    for (const byte of bytes) {
      if (byte === 0) metadata.binary = true;
      if (byte === 0x0a) metadata.lines += 1;
    }
    if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) metadata.lines += 1;
    LINE_COUNT_CACHE.set(bytes, metadata);
  }
  if (metadata.binary) return add(issues, label, "cannot line-address a binary file");
  if (end > metadata.lines) add(issues, label, `line range exceeds file length ${metadata.lines}`);
}

function validateDecisions(value, file, target, targetFile, findingIds, issues) {
  if (value === undefined || value === null) return [];
  if (!object(value)) {
    add(issues, "decisions", "must be an object");
    return [];
  }
  closed(
    value,
    ["schema_version", "run_id", "review_round", "target", "decisions", "checked_at"],
    "decisions",
    issues
  );
  if (
    value.schema_version !== 1 ||
    value.run_id !== target.run_id ||
    value.review_round !== target.review_round
  )
    add(issues, "decisions", "schema, run, and round must match target");
  validateBinding(value.target, targetFile, "decisions.target", issues);
  if (!isRfc3339DateTime(value.checked_at)) add(issues, "decisions.checked_at", "must be RFC 3339");
  if (!Array.isArray(value.decisions)) {
    add(issues, "decisions.decisions", "must be an array");
    return [];
  }
  const seen = new Set();
  for (const [index, decision] of value.decisions.entries()) {
    const at = `decisions.decisions[${index}]`;
    if (!object(decision)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(decision, ["finding_id", "approver", "action", "rationale", "decided_at"], at, issues);
    if (!findingIds.has(decision.finding_id) || seen.has(decision.finding_id))
      add(issues, `${at}.finding_id`, "must uniquely reference a current finding");
    seen.add(decision.finding_id);
    if (
      !text(decision.approver) ||
      !text(decision.rationale) ||
      !isRfc3339DateTime(decision.decided_at)
    )
      add(issues, at, "requires approver, rationale, and RFC 3339 timestamp");
    if (!DECISION_ACTIONS.includes(decision.action)) add(issues, `${at}.action`, "is invalid");
  }
  return value.decisions.filter(object);
}

function adjudicatedQuestion(findings) {
  // An adjudicated finding carries its checked question. Without an acceptance
  // contract there is no adjudicator, so name the choice from the finding itself.
  const questions = findings
    .filter(
      (finding) =>
        finding.decision_required &&
        (!finding.adjudication || finding.adjudication.verdict === "decision-required")
    )
    .map((finding) =>
      finding.adjudication
        ? `(${finding.id}) ${finding.adjudication.question} Options: ${finding.adjudication.options.join(" / ")}.`
        : `(${finding.id}) Which behavior should ship for: ${questionText(finding.issue, 240)} (impact: ${questionText(finding.impact, 140)})?`
    );
  if (!questions.length) return null;
  const lead = questions.length === 1 ? "this question" : `these ${questions.length} questions`;
  return `Ask the product owner ${lead}: ${questions.join(" ")} Record the answers with dev-session advance-decision, then start a fresh full Review.`;
}

// Bind the adjudicator's actual dispatch: the exact prompt it received and the
// raw output it returned. Trust model: like reviewer results, these are local
// evidence, not identity attestations. Their safety comes from what an
// adjudication can do (reroute a decision to a blocker that must still be fixed
// and re-reviewed, never retire one) and from the audit trail: the prompt must
// carry exactly one canonical ADJUDICATION-INPUT line (see
// adjudicationInputEnvelope for its fields), and the recorded verdicts must be
// exactly the ones the adjudicator returned.
function validateAdjudicatorDispatch(
  root,
  reviewRoot,
  loadedInputs,
  value,
  target,
  merged,
  issues
) {
  const adjudicator = object(value?.adjudicator) ? value.adjudicator : {};
  const files = {};
  for (const name of ["prompt", "output"]) {
    const bound = adjudicator[name];
    const label = `adjudication.adjudicator.${name}`;
    validateBindingShape(bound, label, issues);
    if (!object(bound) || !projectPath(bound.path)) continue;
    const expected = reviewRoot
      ? expectedReviewPath(reviewRoot, target.review_round, `adjudication-${name}`)
      : null;
    if (expected && bound.path !== expected) add(issues, `${label}.path`, `must equal ${expected}`);
    const cached = loadedInputs.get(bound.path);
    let file;
    if (cached) {
      file = { ...cached, sha256: digest(cached.bytes) };
      if (file.sha256 !== bound.sha256) add(issues, `${label}.sha256`, "does not match file bytes");
    } else file = validateExactBinding(root, bound, label, issues);
    if (file && file.bytes.length > MAX_JSON_BYTES)
      add(issues, label, `exceeds ${MAX_JSON_BYTES} bytes`);
    else files[name] = file;
  }
  if (files.prompt) {
    const prompt = files.prompt.bytes.toString("utf8");
    const envelope = adjudicationInputEnvelope(value, merged);
    // The canonical line may itself quote the marker inside finding text, so
    // remove that one line and then reject the marker anywhere else.
    const lines = prompt.split(/\r?\n/);
    const canonical = envelope ? lines.filter((item) => item.trim() === envelope).length : 0;
    const canonicalIndex = envelope ? lines.findIndex((row) => row.trim() === envelope) : -1;
    const remainder = lines.filter((item, index) => index !== canonicalIndex);
    if (
      !envelope ||
      canonical !== 1 ||
      remainder.some((item) => item.includes("ADJUDICATION-INPUT"))
    )
      add(
        issues,
        "adjudication.adjudicator.prompt",
        "must contain exactly one ADJUDICATION-INPUT line, equal to the canonical adjudication input block (approved criteria plus each adjudicated finding's ID, issue, impact and every reviewer remedy)"
      );
  }
  if (files.output) {
    let returned = null;
    try {
      returned = JSON.parse(files.output.bytes.toString("utf8"));
    } catch {
      returned = null;
    }
    if (!object(returned) || JSON.stringify(returned.verdicts) !== JSON.stringify(value.verdicts))
      add(
        issues,
        "adjudication.adjudicator.output",
        "must be the adjudicator's raw JSON output with exactly the recorded verdicts"
      );
  }
}

// The one structured line an adjudicator prompt must embed verbatim, exactly
// once: approved criteria plus, per adjudicated finding, its id, issue, impact
// and every reviewer remedy. Each field has its own slot, so no required text
// can hide inside another field.
function adjudicationInputEnvelope(value, merged) {
  if (!Array.isArray(value?.acceptance_criteria) || !Array.isArray(value?.verdicts)) return null;
  const adjudicated = new Set(value.verdicts.map((item) => item?.finding_id));
  const findings = merged.findings
    .filter((finding) => adjudicated.has(finding.id))
    .map((finding) => ({
      id: finding.id,
      issue: finding.issue,
      impact: finding.impact,
      remedies: finding.signals.map((signal) => signal.fix),
    }));
  if (findings.length === 0) return null;
  return `ADJUDICATION-INPUT ${JSON.stringify({
    acceptance_criteria: value.acceptance_criteria,
    findings,
  })}`;
}

function acceptanceBound(target) {
  return (
    Boolean(target.dev_context?.acceptance_sha256) &&
    target.dev_context.acceptance_sha256 !== crypto.createHash("sha256").update("[]").digest("hex")
  );
}

// An adjudication is local evidence like a reviewer result: target-bound,
// written by a worker that is not one of the round's planned reviewers, and
// bound to the exact approved acceptance criteria. It can only reroute a
// decision-required finding to an ordinary open blocker when cited criteria
// already determine the remedy; it can never dismiss, defer, or hand off.
function validateAdjudication(
  root,
  reviewRoot,
  loadedInputs,
  value,
  target,
  targetFile,
  planned,
  merged,
  conservative,
  issues
) {
  if (!conservative) {
    add(issues, "adjudication", "requires a conservative-merge Review target");
    return [];
  }
  if (!acceptanceBound(target)) {
    add(issues, "adjudication", "requires a bound non-empty Dev acceptance contract");
    return [];
  }
  if (!object(value)) {
    add(issues, "adjudication", "must be an object");
    return [];
  }
  closed(
    value,
    [
      "schema_version",
      "run_id",
      "review_round",
      "target",
      "adjudicator",
      "acceptance_criteria",
      "verdicts",
      "checked_at",
    ],
    "adjudication",
    issues
  );
  if (
    value.schema_version !== 1 ||
    value.run_id !== target.run_id ||
    value.review_round !== target.review_round
  )
    add(issues, "adjudication", "schema, run, and round must match target");
  validateBinding(value.target, targetFile, "adjudication.target", issues);
  if (!isRfc3339DateTime(value.checked_at))
    add(issues, "adjudication.checked_at", "must be RFC 3339");
  if (!object(value.adjudicator)) add(issues, "adjudication.adjudicator", "must be an object");
  else {
    closed(
      value.adjudicator,
      ["worker_id", "runtime", "prompt", "output"],
      "adjudication.adjudicator",
      issues
    );
    if (!slug(value.adjudicator.worker_id) || !text(value.adjudicator.runtime))
      add(issues, "adjudication.adjudicator", "requires a kebab-case worker_id and runtime");
    else if (planned.has(value.adjudicator.worker_id))
      add(
        issues,
        "adjudication.adjudicator.worker_id",
        "must be independent of this round's planned reviewers"
      );
  }
  validateAdjudicatorDispatch(root, reviewRoot, loadedInputs, value, target, merged, issues);
  const criteria = value.acceptance_criteria;
  const criteriaDigest = Array.isArray(criteria)
    ? canonicalAcceptanceDigest(
        Buffer.from(JSON.stringify(criteria)),
        "adjudication.acceptance_criteria",
        issues
      )
    : null;
  if (
    !Array.isArray(criteria) ||
    criteria.length === 0 ||
    criteriaDigest !== target.dev_context.acceptance_sha256
  )
    add(
      issues,
      "adjudication.acceptance_criteria",
      "must equal the exact approved acceptance criteria bound by the target"
    );
  if (!Array.isArray(value.verdicts) || value.verdicts.length === 0) {
    add(issues, "adjudication.verdicts", "must be a non-empty array");
    return [];
  }
  const decisionCount = merged.findings.filter((finding) => finding.decision_required).length;
  if (value.verdicts.length > Math.min(decisionCount, MAX_GROUPED_FINDINGS)) {
    add(
      issues,
      "adjudication.verdicts",
      "must not contain more verdicts than decision-required findings"
    );
    return [];
  }
  const decisionIds = new Set(
    merged.findings.filter((finding) => finding.decision_required).map((finding) => finding.id)
  );
  const seen = new Set();
  const accepted = [];
  for (const [index, verdict] of value.verdicts.entries()) {
    const at = `adjudication.verdicts[${index}]`;
    if (!object(verdict)) {
      add(issues, at, "must be an object");
      continue;
    }
    const within = verdict.verdict === "within-approved-scope";
    closed(
      verdict,
      within
        ? ["finding_id", "verdict", "governing_criteria", "fix_kind", "remedy", "rationale"]
        : ["finding_id", "verdict", "question", "options", "rationale"],
      at,
      issues
    );
    let valid = true;
    if (!decisionIds.has(verdict.finding_id) || seen.has(verdict.finding_id)) {
      add(
        issues,
        `${at}.finding_id`,
        "must uniquely reference a current decision-required finding"
      );
      valid = false;
    }
    seen.add(verdict.finding_id);
    if (!ADJUDICATION_VERDICTS.includes(verdict.verdict)) {
      add(issues, `${at}.verdict`, "is invalid");
      valid = false;
    }
    if (!text(verdict.rationale) || verdict.rationale.length > MAX_FINDING_PROSE_CHARS) {
      add(issues, `${at}.rationale`, "is required");
      valid = false;
    }
    if (within) {
      const cited = verdict.governing_criteria;
      if (
        !Array.isArray(cited) ||
        cited.length === 0 ||
        new Set(cited).size !== cited.length ||
        cited.some(
          (item) =>
            !Number.isInteger(item) ||
            item < 1 ||
            !Array.isArray(criteria) ||
            item > criteria.length ||
            !text(criteria[item - 1])
        )
      ) {
        add(
          issues,
          `${at}.governing_criteria`,
          "must cite unique 1-based approved acceptance criteria that are non-blank"
        );
        valid = false;
      }
      if (!["mechanical", "behavioral"].includes(verdict.fix_kind)) {
        add(issues, `${at}.fix_kind`, "must be mechanical or behavioral");
        valid = false;
      }
      if (!text(verdict.remedy) || verdict.remedy.length > MAX_FINDING_PROSE_CHARS) {
        add(issues, `${at}.remedy`, "is required");
        valid = false;
      }
    } else if (verdict.verdict === "decision-required") {
      if (!singleQuestion(verdict.question)) {
        add(
          issues,
          `${at}.question`,
          "must state exactly one product question, ending in a question mark, within 400 characters"
        );
        valid = false;
      }
      const options = verdict.options;
      if (
        !Array.isArray(options) ||
        options.length < 2 ||
        options.length > 4 ||
        options.some((option) => !text(option) || option.length > 200 || option.includes("?")) ||
        new Set(options.map((option) => option.trim().toLowerCase())).size !== options.length
      ) {
        add(
          issues,
          `${at}.options`,
          "must name 2-4 distinct concrete options, each at most 200 characters"
        );
        valid = false;
      }
    }
    if (valid) accepted.push(verdict);
  }
  for (const id of decisionIds)
    if (!seen.has(id))
      add(issues, "adjudication.verdicts", `must cover decision-required finding ${id}`);
  return issues.some((issue) => issue.path.startsWith("adjudication")) ? [] : accepted;
}

function validateDecisionCoverage(merged, decisions, issues) {
  const decisionIds = new Set((decisions || []).map((item) => item.finding_id));
  for (const finding of merged.findings)
    if (finding.decision && !decisionIds.has(finding.id))
      add(issues, "decisions", `decision for ${finding.id} is invalid`);
}

function buildCanonicalReport(
  target,
  targetFile,
  resultFiles,
  decisionsFile,
  merged,
  humanReportPath,
  conservativeEvidence = null
) {
  // A finding an adjudicator moved off the decision path keeps blocking at any
  // severity: it was a blocker as a decision, and the next complete round must
  // show it fixed. Adjudication can reroute a blocker, never retire one.
  const blockers = merged.findings.filter(
    (finding) =>
      finding.owner === "review" &&
      finding.disposition === "open" &&
      (["critical", "high"].includes(finding.severity) ||
        finding.adjudication?.verdict === "within-approved-scope")
  );
  const deferredBlockers = merged.findings.filter(
    (finding) =>
      finding.owner === "review" &&
      finding.disposition === "deferred" &&
      ["critical", "high"].includes(finding.severity)
  );
  const scopedRecovery = target.recovery_policy === RECOVERY_POLICY;
  const capReached = !scopedRecovery && target.review_round >= target.iteration_cap;
  const outcome =
    merged.unresolved_disagreements.length > 0 ||
    deferredBlockers.length > 0 ||
    recoveryRequiresDecision(target.recovery)
      ? "blocked"
      : blockers.length > 0
        ? capReached
          ? "blocked"
          : "failed"
        : "passed";
  const priorityFindingIds = new Set([
    ...blockers.map((finding) => finding.id),
    ...deferredBlockers.map((finding) => finding.id),
    ...merged.unresolved_disagreements,
  ]);
  const topFinding = [...merged.findings].sort(
    (left, right) =>
      Number(priorityFindingIds.has(right.id)) - Number(priorityFindingIds.has(left.id)) ||
      SEVERITIES.indexOf(right.severity) - SEVERITIES.indexOf(left.severity) ||
      right.confidence - left.confidence ||
      left.id.localeCompare(right.id)
  )[0];
  const nextAction =
    outcome === "passed"
      ? "Proceed to full verification."
      : outcome === "failed"
        ? scopedRecovery && target.review_round >= target.iteration_cap
          ? "Diagnose the retained failure, change the authorized scoped approach, and create the next review round with fresh checks."
          : "Fix Review-owned blockers and create the next review round."
        : recoveryRequiresDecision(target.recovery)
          ? [
              "Resolve the genuine dependency, product/commercial decision or material scope/risk change before continuing.",
              conservativeMergeTarget(target) ? adjudicatedQuestion(merged.findings) : null,
            ]
              .filter(Boolean)
              .join(" ")
          : capReached && blockers.length > 0
            ? "Review reached its three-round cap. Preserve this report and ask the user for direction."
            : (conservativeMergeTarget(target) && adjudicatedQuestion(merged.findings)) ||
              "Resolve reviewer disagreement or deferred blockers before continuing.";
  const applicable = target.lenses.filter((item) => item.applicable).map((item) => item.name);
  const notApplicable = target.lenses.filter((item) => !item.applicable).map((item) => item.name);
  const autoFixEligible =
    capReached || recoveryRequiresDecision(target.recovery)
      ? []
      : merged.findings
          .filter(
            (finding) =>
              finding.owner === "review" &&
              finding.disposition === "open" &&
              finding.confidence >= 80 &&
              (finding.fix_kind === "mechanical" ||
                (finding.fix_kind === "behavioral" &&
                  boundTargetGeneratorVersion(target.generator?.version, "1.13.56") &&
                  acceptanceBound(target))) &&
              finding.disputed === false &&
              finding.decision_required === false
          )
          .map((finding) => finding.id);
  return {
    schema_version: 1,
    run_id: target.run_id,
    review_round: target.review_round,
    generator: structuredClone(target.generator),
    source: structuredClone(target.source),
    target: binding(targetFile),
    results: resultFiles.map(binding).sort((left, right) => left.path.localeCompare(right.path)),
    decisions: decisionsFile ? binding(decisionsFile) : null,
    ...(conservativeEvidence
      ? {
          adjudication: conservativeEvidence.adjudicationFile
            ? binding(conservativeEvidence.adjudicationFile)
            : null,
        }
      : {}),
    prior_report: target.prior_report,
    coverage: { required: applicable, completed: applicable, not_applicable: notApplicable },
    outcome,
    top_issue: topFinding ? topFinding.issue : "No unresolved Review finding.",
    blockers: [...blockers, ...deferredBlockers].map((item) => item.id),
    unresolved_disagreements: merged.unresolved_disagreements,
    auto_fix_eligible: autoFixEligible,
    handoffs: {
      design_critique: merged.findings
        .filter((item) => item.owner === "design-critique")
        .map((item) => item.id),
      qa: merged.findings.filter((item) => item.owner === "qa").map((item) => item.id),
    },
    findings: merged.findings,
    next_action: nextAction,
    human_report: humanReportPath ? { path: humanReportPath } : null,
    checked_at: new Date().toISOString(),
  };
}

function validateReport(root, report, canonical, reportFile, options, issues) {
  if (!object(report)) {
    add(issues, "report", "must be an object");
    return null;
  }
  closed(
    report,
    [
      "schema_version",
      "run_id",
      "review_round",
      "generator",
      "source",
      "target",
      "results",
      "decisions",
      "adjudication",
      "prior_report",
      "coverage",
      "outcome",
      "top_issue",
      "blockers",
      "unresolved_disagreements",
      "auto_fix_eligible",
      "handoffs",
      "findings",
      "next_action",
      "human_report",
      "checked_at",
    ],
    "report",
    issues
  );
  const comparable = structuredClone(report);
  const expected = structuredClone(canonical);
  comparable.checked_at = "<timestamp>";
  expected.checked_at = "<timestamp>";
  if (JSON.stringify(comparable) !== JSON.stringify(expected))
    add(issues, "report", "does not match the canonical merge of current evidence");
  if (!isRfc3339DateTime(report.checked_at)) add(issues, "report.checked_at", "must be RFC 3339");
  if (report.human_report !== null)
    return validateHumanReport(root, report.human_report, report, reportFile, options, issues);
  return null;
}

function validateHumanReport(root, human, report, reportFile, options, issues) {
  if (!object(human) || !text(human.path))
    return add(issues, "report.human_report", "requires a path");
  const htmlFile = readBoundFile(
    root,
    human.path,
    "report.human_report.path",
    issues,
    MAX_HTML_BYTES
  );
  if (!htmlFile) return null;
  const inspected = inspectHtmlArtifact(htmlFile.bytes, { expectedKind: "report" });
  for (const item of inspected.issues || [])
    add(issues, `report.human_report${item.path || ""}`, item.message);
  const metadata = inspected.metadata;
  const expectedGeneratorVersion = report.generator?.version;
  const generatorVersionValid = expectedGeneratorVersion
    ? metadata?.generator?.version === expectedGeneratorVersion
    : LEGACY_TARGET_GENERATOR_VERSIONS.has(metadata?.generator?.version);
  if (
    metadata &&
    (metadata.generator?.name !== "pm:review" ||
      !generatorVersionValid ||
      metadata.source?.path !== reportFile.relative ||
      metadata.source?.sha256 !== `sha256:${reportFile.sha256}`)
  )
    add(issues, "report.human_report", "metadata must bind the exact Review report JSON");
  const expectedEvidence = [
    report.target,
    ...(report.results || []),
    report.decisions,
    report.adjudication,
  ]
    .filter(Boolean)
    .map((item) => ({ path: item.path, sha256: `sha256:${item.sha256}` }));
  if (metadata && JSON.stringify(metadata.evidence) !== JSON.stringify(expectedEvidence))
    add(
      issues,
      "report.human_report",
      "metadata evidence must exactly equal the canonical target, results, and decisions bindings"
    );
  const html = htmlFile.bytes.toString("utf8");
  for (const [attribute, value] of [
    ["data-review-outcome", report.outcome],
    ["data-review-round", String(report.review_round)],
    ["data-review-blockers", String(report.blockers.length)],
    [
      "data-review-coverage",
      `${report.coverage?.completed?.length || 0}/${report.coverage?.required?.length || 0}`,
    ],
  ])
    if (!new RegExp(`${attribute}=["']${escapeRegex(value)}["']`, "i").test(html))
      add(issues, "report.human_report", `missing ${attribute}=${value}`);
  for (const finding of report.findings || [])
    if (!new RegExp(`data-review-finding-id=["']${escapeRegex(finding.id)}["']`, "i").test(html))
      add(issues, "report.human_report", `missing finding ${finding.id}`);
  if (options.verifyBrowser !== false) {
    try {
      const markers = options.markerProbe
        ? options.markerProbe(htmlFile.path)
        : probeDataMarkerVisibility(
            resolveBrowser(options.browserPath),
            htmlFile.path,
            path.dirname(htmlFile.path),
            "data-review-"
          );
      validateRenderedReportMarkers(markers, report, issues);
    } catch (error) {
      add(issues, "report.human_report", `cannot verify rendered markers: ${error.message}`);
    }
  }
  return { path: htmlFile.relative, sha256: htmlFile.sha256 };
}

function validateRenderedReportMarkers(markers, report, issues) {
  const expected = [
    {
      attributes: { "data-review-outcome": report.outcome },
      exact: report.outcome,
      firstScreen: true,
    },
    {
      attributes: { "data-review-round": String(report.review_round) },
      exact: String(report.review_round),
      firstScreen: true,
    },
    {
      attributes: { "data-review-blockers": String(report.blockers.length) },
      exact: String(report.blockers.length),
      firstScreen: true,
    },
    {
      attributes: {
        "data-review-coverage": `${report.coverage?.completed?.length || 0}/${report.coverage?.required?.length || 0}`,
      },
      exact: `${report.coverage?.completed?.length || 0}/${report.coverage?.required?.length || 0}`,
      firstScreen: true,
    },
    {
      attributes: {
        "data-review-source-sha256": digest(Buffer.from(report.source?.commit || "")),
      },
      required: [report.source?.commit || ""],
      firstScreen: true,
    },
    {
      attributes: {
        "data-review-base-sha256": digest(
          Buffer.from(
            `${report.source?.base_ref || ""}:${report.source?.base_commit || ""}:${report.source?.remote_push_url_sha256 || ""}`
          )
        ),
      },
      required: [
        report.source?.base_ref || "",
        report.source?.base_commit || "",
        report.source?.remote_push_url_sha256 || "",
      ],
      firstScreen: true,
    },
    {
      attributes: { "data-review-top-issue-sha256": digest(Buffer.from(report.top_issue)) },
      required: [report.top_issue],
      firstScreen: true,
    },
    {
      attributes: { "data-review-next-action-sha256": digest(Buffer.from(report.next_action)) },
      required: [report.next_action],
      firstScreen: true,
    },
    ...(report.findings || []).map((finding) => ({
      attributes: { "data-review-finding-id": finding.id },
      required: [
        finding.issue,
        finding.impact,
        finding.fix,
        ...(finding.agreed_fix ? [finding.agreed_fix] : []),
        finding.verify,
        finding.owner,
        `Decision required: ${finding.decision_required ? "yes" : "no"}`,
        `Disputed: ${finding.disputed ? "yes" : "no"}`,
        ...(finding.decision
          ? [finding.decision.action, finding.decision.approver, finding.decision.rationale]
          : ["No recorded decision."]),
        ...finding.evidence.map((item) => item.ref),
        ...(finding.change_anchors || []).map(changeAnchorText),
        ...(finding.signals || []).flatMap((signal) => [
          signal.reviewer_id,
          signal.category,
          signal.severity,
          `${signal.confidence}%`,
          `owner ${signal.owner}`,
          `disposition ${signal.disposition}`,
          `fix ${signal.fix_kind}`,
          `decision required ${signal.decision_required ? "yes" : "no"}`,
          ...(signal.change_anchors || []).map(changeAnchorText),
          ...(signal.issue !== finding.issue ? [signal.issue] : []),
          ...(signal.fix !== finding.fix ? [signal.fix] : []),
        ]),
      ],
      firstScreen: false,
    })),
  ];
  for (const item of expected) {
    const matches = markers.filter((marker) =>
      Object.entries(item.attributes).every(([name, value]) => marker.attributes?.[name] === value)
    );
    const marker = matches[0];
    const visibleText = normalizeText(
      (item.firstScreen ? marker?.firstScreenText : marker?.text) || ""
    );
    const textMatches = item.exact
      ? visibleText.toLowerCase() === normalizeText(item.exact).toLowerCase()
      : (item.required || []).every((value) => visibleText.includes(normalizeText(value)));
    if (
      matches.length !== 1 ||
      marker?.visible !== true ||
      (item.firstScreen && marker?.inViewport !== true) ||
      !textMatches
    )
      add(
        issues,
        "report.human_report",
        `rendered marker ${JSON.stringify(item.attributes)} must be uniquely visible with matching text${item.firstScreen ? " in the first screenful" : ""}`
      );
  }
}

function loadedJson(input, label, issues) {
  if (!input) return null;
  try {
    return {
      ...input,
      sha256: digest(input.bytes),
      value: JSON.parse(input.bytes.toString("utf8")),
    };
  } catch (error) {
    add(issues, label, `invalid JSON: ${error.message}`);
    return null;
  }
}

function readJson(root, relative, label, issues) {
  const file = readBoundFile(root, relative, `${label}.path`, issues, MAX_JSON_BYTES);
  if (!file) return null;
  if (file.bytes.length > MAX_JSON_BYTES) {
    add(issues, label, `exceeds ${MAX_JSON_BYTES} bytes`);
    return null;
  }
  try {
    return { ...file, value: JSON.parse(file.bytes.toString("utf8")) };
  } catch (error) {
    add(issues, label, `invalid JSON: ${error.message}`);
    return null;
  }
}

function readBoundFile(root, relative, label, issues, maxBytes = 64 * 1024 * 1024, options = {}) {
  if (!projectPath(relative)) {
    add(issues, label, "must be project-relative without traversal");
    return null;
  }
  try {
    const loaded = readProjectInput(root, relative, maxBytes);
    const { bytes } = loaded;
    return {
      path: loaded.path,
      relative: loaded.relative,
      bytes,
      sha256: digest(bytes),
    };
  } catch (error) {
    add(
      issues,
      label,
      options.budgetMessage && error.message === `input exceeds ${maxBytes}-byte budget`
        ? options.budgetMessage
        : error.message
    );
    return null;
  }
}

function validateBinding(value, file, label, issues) {
  validateBindingShape(value, label, issues);
  if (file && (value?.path !== file.relative || value?.sha256 !== file.sha256))
    add(issues, label, "must bind the exact file bytes");
}

function validateBindingShape(value, label, issues, nullable = false, extra = []) {
  if (nullable && value === null) return;
  if (!object(value)) return add(issues, label, "must be an object");
  closed(value, ["path", "sha256", ...extra], label, issues);
  if (!projectPath(value.path) || !sha256(value.sha256))
    add(issues, label, "requires path and SHA-256");
}

function binding(file) {
  return { path: file.relative, sha256: file.sha256 };
}

function parseArgs(argv) {
  const out = { resultPaths: [] };
  const valueArgs = new Map([
    ["--root", "root"],
    ["--target", "targetPath"],
    ["--result", "resultPaths"],
    ["--decisions", "decisionsPath"],
    ["--adjudication", "adjudicationPath"],
    ["--report", "reportPath"],
    ["--human-report", "humanReportPath"],
    ["--stage", "reportStage"],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--write-report") {
      out.writeReport = true;
      continue;
    }
    if (argv[index] === "--from-report") {
      out.fromReport = true;
      continue;
    }
    const key = valueArgs.get(argv[index]);
    if (!key) throw new Error(`unknown argument ${argv[index]}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`${argv[index - 1]} requires a value`);
    if (key === "resultPaths") out.resultPaths.push(value);
    else out[key] = value;
  }
  if (!out.reportPath) throw new Error("--report is required");
  if (!out.fromReport && !out.targetPath) throw new Error("--target is required");
  if (!out.fromReport && out.resultPaths.length === 0)
    throw new Error("at least one --result is required");
  if (out.writeReport && out.fromReport)
    throw new Error("--write-report and --from-report cannot be combined");
  return out;
}

function expandFromReport(options) {
  if (!options.fromReport) return options;
  const root = path.resolve(options.root || process.cwd());
  if (!projectPath(options.reportPath)) throw new Error("--report must be project-relative");
  const reportFile = readProjectInput(root, options.reportPath, MAX_JSON_BYTES);
  const report = JSON.parse(reportFile.bytes.toString("utf8"));
  if (!object(report.target) || !Array.isArray(report.results) || report.results.length === 0)
    throw new Error("report does not contain target and result bindings");
  return {
    ...options,
    targetPath: report.target.path,
    resultPaths: report.results.map((item) => item.path),
    decisionsPath: report.decisions?.path,
    adjudicationPath: report.adjudication?.path,
    humanReportPath: report.human_report?.path,
  };
}

function main(argv = process.argv.slice(2)) {
  try {
    if (argv[0] === "--seal-incomplete") {
      if (argv.length !== 3) throw new Error("Expected target and checksum list");
      sealIncomplete(process.cwd(), argv[1], argv[2]);
      process.stdout.write("Blocked predecessor sealed. No Review gate granted.\n");
      return 0;
    }
    const options = expandFromReport(parseArgs(argv));
    const result = checkReview(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
}

function digest(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function findingRenderChars(finding) {
  const fields = [
    finding.category,
    finding.severity,
    finding.file,
    finding.rule,
    finding.issue,
    finding.impact,
    finding.fix,
    finding.fix_kind,
    finding.remediation_agreement?.remedy,
    finding.remediation_agreement?.fix_kind,
    finding.verify,
    finding.owner,
    finding.disposition,
    ...(finding.evidence || []).flatMap((item) => [item?.kind, item?.ref]),
    ...(finding.change_anchors || []).flatMap((item) => [
      item?.path,
      item?.side,
      item?.affected_ref,
      item?.relation,
      Number.isInteger(item?.line_start) ? String(item.line_start) : "",
      Number.isInteger(item?.line_end) ? String(item.line_end) : "",
    ]),
  ];
  return fields.reduce((sum, value) => sum + (typeof value === "string" ? value.length : 0), 0);
}
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function text(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 10_000;
}
function sha(value) {
  return typeof value === "string" && /^[a-f0-9]{40,64}$/.test(value);
}
function sha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function conservativeMergeTarget(target) {
  const version = target?.generator?.version;
  return usesConservativeMerge(version) && boundTargetGeneratorVersion(version);
}

// Finding prose quoted inside a generated question: no stray question marks, bounded.
function questionText(value, limit) {
  const clean = String(value || "")
    .replace(/\?/g, ".")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

// The question reaches a person verbatim, so it must be one bounded question.
// A full stop ends a sentence unless the word before it is an initialism
// ("e.g.", "U.S.") or one of a few listed abbreviations ("Dr.", "etc.").
const ABBREVIATION_RE = /^(?:(?:[A-Za-z]\.)+[A-Za-z]|Dr|Mr|Mrs|Ms|St|Jr|Sr|No|etc|vs|approx)$/;
// Sentence enders other than the ASCII full stop, exclamation and question.
const OTHER_TERMINATORS_RE =
  /[\u2026\u203C\u2047-\u2049\u3002\uFE52\uFE57\uFF01\uFF0E\uFF1F\uFF61]/u;

function singleQuestion(value) {
  // \p{Cc} covers tabs and line breaks; U+2028/2029 are Unicode line breaks.
  if (!text(value) || value.length > 400 || /[\p{Cc}\u2028\u2029]/u.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed.endsWith("?") || (trimmed.match(/\?/g) || []).length !== 1) return false;
  const body = trimmed.slice(0, -1);
  if (body.includes("!") || OTHER_TERMINATORS_RE.test(body)) return false;
  // Every full stop followed by more text must close an abbreviation.
  for (const match of body.matchAll(/(\S+)\.(?=\s|$)/g))
    if (!ABBREVIATION_RE.test(match[1])) return false;
  return true;
}

function boundTargetGeneratorVersion(value, minimum = "1.13.22") {
  const canonical = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const parse = (version) => {
    const match = typeof version === "string" && version.match(canonical);
    if (!match) return null;
    const parts = match.slice(1).map(Number);
    return parts.every(Number.isSafeInteger) ? parts : null;
  };
  const candidate = parse(value),
    current = parse(PLUGIN_VERSION),
    floor = parse(minimum);
  if (!candidate || !current || !floor) return false;
  const compare = (left, right) => {
    for (let index = 0; index < 3; index += 1)
      if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
    return 0;
  };
  return compare(candidate, floor) >= 0 && compare(candidate, current) <= 0;
}

function slug(value) {
  return typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}
function projectPath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !path.isAbsolute(value) &&
    !value.split(/[\\/]/).includes("..") &&
    !value.includes("\0")
  );
}
function positiveLine(value) {
  return Number.isInteger(value) && value > 0;
}
function add(issues, pathName, message) {
  issues.push({ path: pathName, message });
}
function closed(value, allowed, pathName, issues) {
  const fields = new Set(allowed);
  for (const key of Object.keys(value || {}))
    if (!fields.has(key)) add(issues, `${pathName}.${key}`, "unknown field");
}
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function normalizeText(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

// Only completed turns from the already reserved grouping may be imported.
// Reopen the same two hash-bound observations on every report recheck.
function groupingObservations(root, file, workerId, pins, charge) {
  if (!Array.isArray(pins) || pins.length !== 2)
    throw new Error("Supply both original observation SHA-256 values");
  const dir = retryDirectory(file.relative, workerId);
  const [independent, carry] = ["independent", "carry"].map((turn, i) => {
    const name = dir + "redispatch-" + turn + ".json";
    if (!charge(name)) throw new Error("Grouping exceeds history budget");
    const { bytes } = readProjectInput(root, name, MAX_JSON_BYTES);
    if (digest(bytes) !== pins[i] || !require("node:buffer").isUtf8(bytes))
      throw new Error("Changed grouping observation");
    const record = parseObservation(bytes.toString());
    const { launcher, text } = record;
    if (
      typeof text !== "string" ||
      Buffer.byteLength(JSON.stringify(text)) > (MAX_JSON_BYTES - 8192) / 2 ||
      !require("node:util").isDeepStrictEqual(record, {
        target: binding(file),
        workerId,
        launcher,
        text,
      })
    )
      throw new Error("Invalid grouping observation");
    return { launcher, text };
  });
  return { independent, ...carry };
}

// A reservation survives launcher failure. Only this call can publish the checked digest.
function reserveEvidenceRetry(targetPath, workerId, target, targetHash, retry, carry, pins) {
  const dir = retryDirectory(targetPath, workerId);
  const initial = !retry && !fs.lstatSync(dir + "1.json", { throwIfNoEntry: false });
  const root = process.cwd(),
    issues = [];
  const file = { relative: targetPath, sha256: targetHash };
  function requireValid() {
    if (issues.length) throw new Error(JSON.stringify(issues));
  }
  validateTarget(target, issues);
  requireValid();
  const { evidenceRoot, canonicalRoot } = reviewPathContext(
    targetPath,
    target.review_round,
    target.run_id
  );
  const worker = target.allocation.find((w) => w.worker_id === workerId);
  if (!isNativeProfile(worker?.profile)) throw new Error("Expected native allocation");

  const publish = (name, data) =>
    projectFile.writeProjectTextAtomic(root, dir + name, data, {
      replace: false,
      fileMode: 0o600,
      directoryMode: 0o700,
    });
  function revalidate() {
    const fresh = readJson(root, targetPath, "target", issues);
    requireValid();
    if (fresh.sha256 !== targetHash) throw new Error("Target changed during review");
    target = fresh.value; // Authenticate the same object used for merge-base evidence replay.
    beforeSynthesis(true);
    return fresh;
  }
  function beforeSynthesis(finishing = false) {
    if (target.dev_context) {
      const live = require("./review-target").loadDevContext(
        root,
        canonicalRoot.replace(/review$/, "session.json"),
        { expectedSlug: canonicalRoot.split("/")[2], expectedMode: target.mode }
      );
      if (!require("node:util").isDeepStrictEqual(live.context, target.dev_context))
        throw new Error("Changed Dev context");
    }
    if (!initial || finishing) {
      validateLiveTarget(root, target, issues);
      validateTargetBindings(root, target, evidenceRoot, { targetPath }, issues);
    }
    requireValid();
    const reportPath = (options) =>
      expectedReviewPath(evidenceRoot, target.review_round, "report", {
        canonicalRoot,
        ...options,
      });
    const canonical = reportPath({ outcome: "passed" });
    if (fs.lstatSync(canonical, { throwIfNoEntry: false })) {
      const retained = readJson(root, canonical, "canonical", issues);
      requireValid();
      if (retained.value.target.path === targetPath && retained.value.target.sha256 === targetHash)
        throw new Error("Correction only before synthesis");
    }
    for (const report of [reportPath({ stage: "draft" }), reportPath({ outcome: "failed" })]) {
      if (fs.lstatSync(report, { throwIfNoEntry: false }))
        throw new Error("Correction only before synthesis");
    }
  }
  beforeSynthesis();

  const canonicalResult = expectedReviewPath(evidenceRoot, target.review_round, "result", {
    workerId,
  });
  if (fs.lstatSync(canonicalResult, { throwIfNoEntry: false })?.size) {
    const saved = readJson(root, canonicalResult, "existing result", issues);
    requireValid();
    if (saved.value?.launcher?.path) {
      const paths = initial ? [] : retry ? [1, 2] : [1];
      const archived = paths.some(
        (n) => readJson(root, dir + n + ".json", "archive", issues)?.sha256 === saved.sha256
      );
      if (!archived)
        throw new Error(
          "Existing native result: archive exact bytes as " +
            dir +
            (initial ? "1" : "2") +
            ".json before redispatch; never replace an existing archive"
        );
      requireValid();
    }
  }
  function preserve(turn, observation) {
    const name = (initial ? "initial-" : retry ? "" : "redispatch-") + turn;
    publish(name + ".json", JSON.stringify({ target: binding(file), workerId, ...observation }));
  }
  const slot = initial ? "1" : "2";
  const pending = slot + ".pending.json";
  // A failed live lookup must not consume another reviewer turn. The sealed
  // result is never eligible as an archive until the original checks finish.
  function finishOrdinary(encoded) {
    if (encoded !== undefined) {
      publish(pending, encoded);
      publish(pending + ".sha256", digest(encoded));
    }
    const saved = readJson(root, dir + pending, "pending", issues);
    requireValid();
    if (
      saved.sha256 !== readProjectInput(root, dir + pending + ".sha256", 64).bytes.toString() ||
      saved.value.worker_id !== workerId
    )
      throw new Error("Changed pending output");
    const fresh = revalidate();
    const receipt = checkLauncher(
      root,
      saved.value,
      fresh,
      new Set(),
      new Set(),
      retryCharge(root),
      issues
    );
    requireValid();
    if (!require("node:util").isDeepStrictEqual(receipt.grouping, pins))
      throw new Error("Pending grouping pins differ");
    if (receipt.correction || Boolean(receipt.redispatch) === initial)
      throw new Error("Wrong pending receipt");
    if (!initial) {
      const history = retryHistory(root, fresh, workerId, false);
      if (
        !receipt.independent ||
        history.archive("redispatch").bytes.toString() !== history.reservation
      )
        throw new Error("Changed retry history");
      validateBinding(
        receipt.redispatch,
        { relative: history.bindings[0].path, sha256: history.bindings[0].sha256 },
        "redispatch",
        issues
      );
      requireValid();
    }
    const output = saved.bytes.toString();
    publish(slot + ".json", output);
    return output;
  }
  if (!retry && exhausted(root, dir)) throw new Error("Ordinary redispatch exhausted");
  if (pins) {
    if (initial || retry) throw new Error("Expected unfinished grouping");
    file.value = target;
    const threads = new Set(),
      turns = new Set(),
      charge = retryCharge(root);
    const history = retryHistory(root, file, workerId, false, threads, turns, charge, true, true);
    if (
      !history.errors.has("overflow") ||
      history.archive("redispatch").bytes.toString() !== history.reservation
    )
      throw new Error("Expected unchanged grouping reservation");
    for (const original of history.bindings) {
      const path = original.path.replace(/retry\/([^/]+)\/[123]\.json$/, "results/$1.json");
      if (!charge(path) || readJson(root, path, "original", issues)?.sha256 !== original.sha256)
        throw new Error("Missing or changed original grouping result");
    }
    const observation = groupingObservations(root, file, workerId, pins, charge);
    const { independent, launcher, text } = observation;
    for (const turn of [independent.launcher, launcher]) {
      if (
        !validLauncher(turn, worker.runtime) ||
        threads.has(turn.threadId) ||
        turns.has(turn.turnId)
      )
        throw new Error("Invalid grouping launcher");
      turns.add(turn.turnId);
    }
    if (independent.launcher.threadId !== launcher.threadId)
      throw new Error("Grouping thread mismatch");
    const answer = parseReviewMessage(text);
    validateIndependentReview(
      parseReviewMessage(independent.text),
      worker.lenses,
      answer.findings,
      true
    );
    if (answer.findings.length <= MAX_FINDINGS_PER_REVIEWER)
      throw new Error("Expected legacy consolidation count overflow");
    if (answer.findings.length + history.peerCount > MAX_GROUPED_FINDINGS)
      throw new Error("Structured grouping exceeds round limit");
    const validation = {
      ...worker,
      ...answer,
      schema_version: 1,
      run_id: target.run_id,
      review_round: target.review_round,
      target: binding(file),
      source: target.source,
      checked_at: new Date().toISOString(),
    };
    delete validation.independent;
    validateResult(
      root,
      validation,
      file,
      target,
      file,
      new Map([[workerId, worker]]),
      new Set(),
      [],
      "grouping",
      issues,
      MAX_GROUPED_FINDINGS,
      MAX_GROUPED_FINDINGS
    );
    requireValid();
    if (unmatchedSignals(history.prior[0], answer.findings, false, new Map(), true).length)
      throw new Error("Grouping lost prior signals");
    if (fs.lstatSync(dir + pending, { throwIfNoEntry: false }))
      return { retained: finishOrdinary() };
    return {
      observed: { ...observation, ...answer },
      redispatch: history.bindings[0],
      finish: finishOrdinary,
    };
  }
  if (!retry && fs.lstatSync(dir + pending, { throwIfNoEntry: false }))
    return { retained: finishOrdinary() };
  if (!retry && fs.lstatSync(dir + "redispatch.json", { throwIfNoEntry: false }))
    throw new Error("Ordinary redispatch exhausted");
  if (initial) {
    if (fs.lstatSync(dir + "initial-independent.json", { throwIfNoEntry: false }))
      throw new Error("Unresolved initial observation. Preserve diagnostics and stop blocked.");
    return { preserve, finish: finishOrdinary };
  }
  if (!carry) throw new Error("Evidence recovery requires carry");
  file.value = target;
  const { prior, bindings, reservation, errors } = retryHistory(root, file, workerId, retry);
  const report = expectedReviewPath(evidenceRoot, target.review_round, "report", {
    canonicalRoot,
    outcome: "failed",
  });
  const release = projectFile.acquireProjectWriteLock(root, report);
  try {
    if (fs.existsSync(report)) throw new Error("Correction only before synthesis");
    publish(retry ? "reserved.json" : "redispatch.json", reservation);
  } finally {
    release();
  }
  return {
    prior,
    mode: [...errors],
    reservation: retry
      ? { path: dir + "reserved.json", sha256: digest(Buffer.from(reservation)) }
      : undefined,
    redispatch: retry ? undefined : bindings[0],
    preserve,
    finish(encoded) {
      if (!retry) return finishOrdinary(encoded);
      publish("3.json", encoded);
      const fresh = revalidate();
      const history = retryHistory(root, fresh, workerId, retry);
      if (history.reservation !== reservation) throw new Error("Changed retry history");
      const corrected = history.inspect(3);
      history.requireValid();
      for (const findings of prior) requireRetention(findings, corrected);
      publish(
        "checked.json",
        JSON.stringify({ path: dir + "3.json", sha256: digest(Buffer.from(encoded)) })
      );
    },
  };
}

function retryDirectory(targetPath, workerId) {
  if (!slug(workerId)) throw new Error("Invalid retry worker");
  return targetPath.replace(/target\.json$/, "retry/" + workerId + "/");
}

function sameSignal(signal, candidate) {
  return require("node:util").isDeepStrictEqual(candidate, {
    ...signal,
    id: candidate.id,
    evidence: candidate.evidence,
  });
}

// Match distinct signals even when several corrections extend the same subset.
function unmatchedSignals(
  prior,
  corrected,
  capacity = false,
  repairs = new Map(),
  grouping = false
) {
  const same = require("node:util").isDeepStrictEqual;
  const matches = new Map();
  function compatible(signal, candidate) {
    const invalid = repairs.get(signal);
    if (!object(signal)) return false;
    const expected = invalid ? structuredClone(signal) : { ...signal };
    if (invalid)
      for (const field of invalid) {
        if (field.startsWith("evidence[") && !Object.hasOwn(signal, field)) continue;
        let left = expected,
          right = candidate,
          key = field;
        if (!Object.hasOwn(signal, field)) {
          const part = field.match(/^change_anchors\[(\d+)\](?:\.(.+))?$/);
          if (part) {
            if (!Array.isArray(left.change_anchors) || !right.change_anchors?.[part[1]])
              return false;
            left = left.change_anchors;
            right = right.change_anchors;
            key = part[1];
            // A range or hunk diagnostic on an existing anchor never releases
            // its causal relation, path, side or affected evidence locator.
            if (!part[2] && object(left[key])) {
              for (const line of ["line_start", "line_end"]) {
                if (Object.hasOwn(right[key], line)) left[key][line] = right[key][line];
                else delete left[key][line];
              }
              continue;
            }
            if (part[2]) {
              left = left[key];
              right = right[key];
              key = part[2];
            }
          } else if (field.startsWith("remediation_agreement.")) {
            left = left.remediation_agreement;
            right = right.remediation_agreement;
            key = field.slice("remediation_agreement.".length);
          }
        }
        if (!left || !right) return false;
        if (Object.hasOwn(right, key)) left[key] = right[key];
        else delete left[key];
      }
    if (!sameSignal(expected, candidate)) return false;
    if (capacity)
      return (
        new Set([...candidate.evidence, ...signal.evidence].map(evidenceIdentityKey)).size <=
        MAX_EVIDENCE_PER_FINDING
      );
    if (!Array.isArray(signal.evidence)) return invalid?.has("evidence");
    return signal.evidence.every((old, i) => {
      const key = "evidence[" + i + "]";
      if (invalid?.has(key) && !Object.hasOwn(signal, key)) return true;
      return candidate.evidence.some((item) => {
        if (!invalid || !object(old)) return same(item, old);
        const expected = { ...old };
        for (const field of invalid) {
          if (Object.hasOwn(signal, field) || !field.startsWith(key + ".")) continue;
          const prop = field.slice(key.length + 1);
          if (Object.hasOwn(item, prop)) expected[prop] = item[prop];
          else delete expected[prop];
        }
        return same(item, expected);
      });
    });
  }
  if (grouping)
    return prior.filter((signal) => !corrected.some((candidate) => compatible(signal, candidate)));
  function assign(signal, seen) {
    for (const candidate of corrected) {
      if (seen.has(candidate) || !compatible(signal, candidate)) continue;
      seen.add(candidate);
      if (!matches.has(candidate) || assign(matches.get(candidate), seen)) {
        matches.set(candidate, signal);
        return true;
      }
    }
    return false;
  }
  return prior.filter((signal) => !assign(signal, new Set()));
}
function requireRetention(prior, corrected) {
  const [missing] = unmatchedSignals(prior, corrected);
  if (missing) throw new Error("Must retain prior finding and evidence " + missing.id);
}

function checkCorrection(
  root,
  targetFile,
  resultFile,
  receipt,
  threads,
  turns,
  charge,
  issues,
  peer = false
) {
  const result = resultFile.value;
  const dir = retryDirectory(targetFile.relative, result.worker_id);
  const correction = Object.hasOwn(receipt, "correction");
  if (!correction && !Object.hasOwn(receipt, "redispatch")) {
    if (
      exhausted(root, dir) ||
      fs.lstatSync(path.join(root, dir, "redispatch.json"), { throwIfNoEntry: false })
    )
      throw new Error("Initial result superseded by reserved correction or redispatch");
    const first = dir + "1.json";
    if (fs.lstatSync(path.join(root, first), { throwIfNoEntry: false }) && charge(first)) {
      const saved = readJson(root, first, "correction", issues);
      if (!require("node:util").isDeepStrictEqual(saved?.value, result))
        throw new Error("Expected archived initial result or bound correction");
    }
    return;
  }
  if (!receipt.independent) throw new Error("Expected independent and carry turns for correction");
  if (
    !correction &&
    ["reserved", "3", "checked"].some((name) =>
      fs.lstatSync(path.join(root, dir, name + ".json"), { throwIfNoEntry: false })
    )
  )
    throw new Error("Exhausted redispatch requires checked correction");
  const history = retryHistory(
    root,
    targetFile,
    result.worker_id,
    correction,
    threads,
    turns,
    charge,
    !peer
  );
  if (correction) {
    const reservation = history.archive("reserved");
    validateBinding(receipt.correction, reservation, "correction", issues);
    if (reservation.bytes.toString() !== history.reservation)
      throw new Error("Changed correction history");
    const third = history.archive(3);
    validateBinding(history.archive("checked").value, third, "correction", issues);
    if (third.sha256 !== resultFile.sha256) throw new Error("Expected exact checked correction");
  } else {
    history.verifyOrdinary(resultFile);
    const first = history.bindings[0];
    validateBinding(
      receipt.redispatch,
      { relative: first.path, sha256: first.sha256 },
      "correction",
      issues
    );
  }
  const grouped = history.errors.has("overflow");
  if (receipt.grouping) {
    if (!grouped || !history.archive("redispatch").bytes.equals(Buffer.from(history.reservation)))
      throw new Error("Changed grouping reservation");
  } else if (!grouped && result.findings.length > MAX_FINDINGS_PER_REVIEWER) {
    throw new Error("Oversized result requires a reserved grouping turn");
  }
  for (const prior of history.prior) {
    if (
      unmatchedSignals(
        prior,
        result.findings,
        false,
        history.malformed,
        history.errors.has("overflow")
      ).length
    )
      throw new Error("Must retain all prior signals and valid evidence");
  }
  return grouped;
}

// Parse the entire committed source to give regexes, templates and comments
// their actual lexical context. Git counts LF, not JS line terminators.
function correctionTokens(bytes, filename) {
  if (bytes.length > MAX_JSON_BYTES || !require("node:buffer").isUtf8(bytes))
    throw new Error("Correction requires bounded UTF-8 JavaScript");
  const source = bytes.toString();
  const acorn = require("acorn");
  if (acorn.version !== "8.16.0") throw new Error("Install PM's locked Acorn dependency");
  const lines = new Map(),
    ambiguous = new Set();
  let cursor = 0,
    brackets = 0,
    line = 1;
  acorn.parse(source, {
    ecmaVersion: "latest",
    sourceType: filename.endsWith(".mjs") ? "module" : "script",
    onToken(token) {
      if (token.type === acorn.tokTypes.eof) return;
      while (cursor < token.start) if (source[cursor++] === "\n") line++;
      // Refuse bracketed expressions rather than evaluating computed keys.
      if (token.type === acorn.tokTypes.bracketL) brackets++;
      if (brackets) ambiguous.add(line);
      if (token.type === acorn.tokTypes.bracketR) brackets--;
      // JSON escapes embedded NULs. Delimit both ends for exact token boundaries.
      const raw = source.slice(token.start, token.end);
      const entry = lines.get(line) || { exact: "", values: [] };
      entry.exact += JSON.stringify(raw) + "\0";
      // Require loss of a decoded value, never just punctuation or order.
      // Conflate equivalent spellings across identifiers and literal kinds.
      if (
        token.type.keyword ||
        ["name", "string", "template", "num", "regexp"].includes(token.type.label)
      ) {
        const value =
          token.type === acorn.tokTypes.regexp
            ? "/" + token.value.pattern + "/" + [...token.value.flags].sort().join("")
            : token.value;
        if (value !== null && value !== undefined && value !== "") entry.values.push(String(value));
      }
      lines.set(line, entry);
      if (raw.includes("\n")) {
        ambiguous.add(line);
        while (cursor < token.end) if (source[cursor++] === "\n") ambiguous.add(++line);
      }
    },
  });
  return { lines, ambiguous };
}

// This record is only a predecessor. It cannot enter the result/report writer.
function incompleteRecord(root, targetPath, correction, ledger, sealing = false) {
  const same = require("node:util").isDeepStrictEqual;
  const issues = [];
  function requireValid() {
    if (issues.length) throw new Error(issues.map((x) => x.path + " " + x.message).join("; "));
  }
  const file = readJson(root, targetPath, "target", issues);
  requireValid();
  const t = file.value;
  validateTarget(t, issues);
  requireValid();
  const { evidenceRoot } = reviewPathContext(targetPath, t.review_round, t.run_id);
  const dir = evidenceRoot + "/round-1/";
  if (
    !t.dev_context ||
    t.mode !== "full" ||
    t.review_round !== 1 ||
    targetPath !== dir + "target.json" ||
    t.source.diff_format !== DIFF_FORMAT ||
    t.recovery_policy !== RECOVERY_POLICY ||
    !t.allocation.every((w) => isNativeProfile(w.profile))
  )
    throw new Error("Expected initial full native Dev round");
  validateFrozenTarget(root, t, issues);
  validateTargetBindings(root, t, evidenceRoot, { targetPath }, issues);
  requireValid();
  const old = t.source.commit;
  if (old === correction || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(correction))
    throw new Error("Requires a new correction commit");
  git(root, ["merge-base", "--is-ancestor", old, correction]);
  const files = {},
    findings = [],
    turns = new Set(),
    threads = new Set();
  ledger ??= { paths: new Set(), bytes: 0 };
  function read(name, data = readProjectInput(root, name, MAX_JSON_BYTES).bytes) {
    chargeHistory(ledger, name, data.length);
    files[name] = digest(data);
    return data;
  }
  read(targetPath, file.bytes);
  if (t.upstream?.design_critique) read(t.upstream.design_critique.path);
  const planned = new Map(t.allocation.map((w) => [w.worker_id, w]));
  const peerSignals = [],
    changedIndependent = [];
  let failure;
  for (const [id, w] of planned) {
    const retry = retryDirectory(targetPath, id);
    const paired = !!fs.lstatSync(path.join(root, retry + "initial-carry.json"), {
      throwIfNoEntry: false,
    });
    const [first, last] = (paired ? ["independent", "carry"] : ["independent"]).map((k) => {
      const obs = parseObservation(read(retry + "initial-" + k + ".json").toString());
      if (
        !same(obs.target, binding(file)) ||
        obs.workerId !== id ||
        !validLauncher(obs.launcher, w.runtime)
      )
        throw new Error("Invalid observation binding");
      if (
        typeof obs.text !== "string" ||
        Buffer.byteLength(JSON.stringify(obs.text)) >
          require("./review-codex").RESPONSE_BYTES / (paired ? 2 : 1)
      )
        throw new Error("Observation exceeds response budget");
      return { launcher: obs.launcher, text: obs.text };
    });
    const a = parseReviewMessage(first.text),
      b = last && parseReviewMessage(last.text, a);
    if (
      paired &&
      (first.launcher.threadId !== last.launcher.threadId ||
        first.launcher.turnId === last.launcher.turnId)
    )
      throw new Error("Expected distinct turns on one thread");
    for (const answer of [a, b].filter(Boolean)) {
      validateIndependentReview(answer, w.lenses);
      const ids = new Set();
      // The combined verdict covers both turns. Attribute only newly
      // emitted records to a delta carry, never its inherited prefix.
      const observed =
        answer === b && Object.hasOwn(JSON.parse(last.text), "additional_findings")
          ? answer.findings.slice(a.findings.length)
          : answer.findings;
      for (const row of observed) {
        if (row.decision_required)
          throw new Error("Unresolved decision requires separate authority");
        if (ids.has(row.id)) throw new Error("Duplicate finding");
        ids.add(row.id);
        validateSignal(root, row, id, w.lenses, t, id, issues);
        findings.push({
          worker_id: id,
          turn: answer === a ? "independent" : "carry",
          finding: row,
        });
      }
    }
    requireValid();
    const resultPath = dir + "results/" + id + ".json";
    const bytes = read(resultPath);
    const diagnostic = read(dir + id + ".err").toString();
    if (!bytes.length) {
      if (
        failure ||
        !paired ||
        !/^Codex review protocol or stream failure: stage=carry stage_elapsed_ms=\d+ total_elapsed_ms=\d+$/.test(
          diagnostic.trim()
        ) ||
        threads.has(first.launcher.threadId) ||
        turns.has(first.launcher.turnId) ||
        turns.has(last.launcher.turnId)
      )
        throw new Error("Invalid failed worker");
      threads.add(first.launcher.threadId);
      turns.add(first.launcher.turnId);
      turns.add(last.launcher.turnId);
      try {
        validateIndependentReview(a, w.lenses, b.findings);
      } catch (error) {
        if (error.code !== "INDEPENDENT_RETENTION") throw error;
        for (const original of a.findings) {
          const counterpart = b.findings.find((row) => row.id === original.id);
          if (!counterpart) throw new Error("Missing independent finding in carry");
          if (!same(original, counterpart)) changedIndependent.push(original);
        }
        failure = { worker_id: id, error: error.code, count: b.findings.length };
      }
      if (!failure) throw new Error("No reproducible carry failure");
      continue;
    }
    const result = { relative: resultPath, sha256: files[resultPath], value: JSON.parse(bytes) };
    requireValid();
    validateResult(
      root,
      result.value,
      result,
      t,
      file,
      planned,
      new Set(),
      peerSignals,
      id,
      issues
    );
    const receipt = checkLauncher(
      root,
      result.value,
      file,
      threads,
      turns,
      (name) => {
        read(name);
        return true;
      },
      issues
    );
    requireValid();
    if (
      result.value.worker_id !== id ||
      receipt.redispatch ||
      receipt.correction ||
      !same(paired ? first : undefined, receipt.independent) ||
      !same(last ?? first, { launcher: receipt.launcher, text: receipt.text }) ||
      !read(retry + "1.json").equals(bytes) ||
      !read(retry + "1.pending.json").equals(bytes) ||
      !read(retry + "1.pending.json.sha256").equals(Buffer.from(result.sha256))
    )
      throw new Error("Changed initial archive");
    if (files[result.value.launcher.path] !== result.value.launcher.sha256)
      throw new Error("Changed receipt");
  }
  if (!failure) throw new Error("Missing incomplete observation");
  if (failure.count + peerSignals.length > MAX_FINDINGS_PER_ROUND)
    throw new Error("Round exceeds finding budget");
  checkSealInventory(root, dir, files, t, sealing);
  let scanBudget = MAX_REVIEW_HISTORY_BYTES;
  const changed = new Map();
  if (
    !changedIndependent.some((finding) =>
      finding.change_anchors.some((anchor) => {
        if (anchor.side !== "head" || !/\.[cm]?js$/.test(anchor.path)) return false;
        if (!changed.has(anchor.path)) {
          const args = trustedDiffArgs(
            "--diff-filter=M",
            "--inter-hunk-context=0",
            "--ignore-blank-lines",
            "--unified=0",
            "--no-color",
            old,
            correction,
            "--",
            anchor.path
          );
          const hunks = parseHunks(git(root, ["--literal-pathspecs", ...args]));
          const content = (commit) =>
            correctionTokens(readFrozenBlob(root, t, commit, anchor.path), anchor.path);
          if (!hunks.length) changed.set(anchor.path, null);
          else {
            const after = content(correction);
            const rows = [...after.lines.values()];
            changed.set(anchor.path, {
              hunks,
              before: content(old),
              exact: "\0" + rows.map((row) => row.exact).join(""),
              values: new Set(rows.flatMap((row) => row.values)),
              ambiguous: after.ambiguous,
            });
          }
        }
        const change = changed.get(anchor.path);
        if (!change) return false;
        const citations = finding.evidence
          .filter((item) => item.kind === "source")
          .map((item) => parseGitLocator(item.ref))
          .filter((loc) => loc?.path === anchor.path);
        const original = frozenPathChange(
          root,
          t,
          t.changed_files.find((row) => row.path === anchor.path)
        );
        return change.hunks.some((hunk) => {
          if (!overlapsHunk([hunk], { ...anchor, side: "base" })) return false;
          for (let line = hunk.old_start; line < hunk.old_start + hunk.old_count; line++) {
            if (change.before.ambiguous.has(line)) return false;
          }
          for (let line = hunk.new_start; line < hunk.new_start + hunk.new_count; line++) {
            if (change.ambiguous.has(line)) return false;
          }
          const end = Math.min(hunk.old_start + hunk.old_count - 1, anchor.line_end);
          for (let n = Math.max(hunk.old_start, anchor.line_start); n <= end; n++) {
            if (
              !citations.some((loc) => loc.start <= n && n <= loc.end) ||
              !overlapsHunk(original.hunks, { side: "head", line_start: n, line_end: n })
            )
              continue;
            const text = change.before.lines.get(n);
            if (!text?.values.length) continue;
            scanBudget -= change.exact.length + text.exact.length;
            if (scanBudget < 0) throw new Error("Correction scan exceeds review budget");
            if (
              !change.exact.includes("\0" + text.exact) &&
              text.values.some((value) => !change.values.has(value))
            )
              return true;
          }
          return false;
        });
      })
    )
  )
    throw new Error("Correction must change a cited source range");
  return {
    threads: [...threads],
    turns: [...turns],
    kind: "incomplete-native-v1",
    outcome: "blocked",
    run_id: t.run_id,
    review_round: 1,
    target: binding(file),
    source: t.source,
    dev_context: t.dev_context,
    allocation: t.allocation,
    correction,
    failure,
    files,
    observations: findings,
  };
}

function verifyIncomplete(root, record, next, ledger) {
  const same = require("node:util").isDeepStrictEqual;
  if (
    next.review_round !== 2 ||
    next.run_id !== record.run_id ||
    next.mode !== "full" ||
    !same(record.dev_context, next.dev_context) ||
    !same(record.allocation, next.allocation) ||
    next.prior_report.path !== record.target.path.replace(/target\.json$/, "report.json") ||
    !same(record, incompleteRecord(root, record.target.path, next.source.commit, ledger))
  )
    throw new Error("Changed incomplete predecessor or successor");
  return {
    threads: new Set(record.threads),
    turns: new Set(record.turns),
    workers: new Set(record.observations.map((row) => row.worker_id)),
  };
}

function checkSealInventory(root, dir, files, t, temporary) {
  // Fail closed on any other attempt, reservation, pending output or synthesis.
  function inventory(prefix, depth) {
    for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && depth && Object.keys(files).some((k) => k.startsWith(name + "/")))
        inventory(name + "/", depth - 1);
      else if (
        !entry.isFile() ||
        !(
          Object.hasOwn(files, name) ||
          name === dir + "report.json" ||
          (prefix === dir &&
            (entry.name === temporary ||
              (temporary === true &&
                /^\.report\.json\.tmp-[1-9]\d*-[a-f0-9]{12}$/.test(entry.name)))) ||
          t.allocation.some((w) => name === dir + w.worker_id + ".brief")
        )
      )
        throw new Error("Unexpected review artifact " + name);
    }
  }
  inventory(dir, 2);
}

function sealIncomplete(root, targetPath, pins) {
  assertCleanWorktree(root);
  const ledger = { paths: new Set(), bytes: 0 };
  const record = incompleteRecord(
    root,
    targetPath,
    git(root, ["rev-parse", "HEAD"]).trim(),
    ledger,
    true
  );
  const dir = path.posix.dirname(targetPath);
  const { canonicalRoot } = reviewPathContext(targetPath, 1, record.run_id);
  const session = canonicalRoot.replace(/review$/, "session.json");
  function checkDev() {
    const review = path.join(root, canonicalRoot);
    if (
      fs.readdirSync(review).includes("report.json") ||
      fs.readdirSync(path.join(review, "runs")).some((name) => name !== record.run_id) ||
      fs
        .readdirSync(path.dirname(path.join(root, dir)))
        .some((name) => /^round-/.test(name) && name !== "round-1")
    )
      throw new Error("Cannot seal over prior Dev Review artifacts");
    const live = require("./review-target").loadDevContext(root, session, {
      firstReviewOnly: true,
      expectedSlug: dir.split("/")[2],
      expectedMode: "full",
    });
    if (!require("node:util").isDeepStrictEqual(live.context, record.dev_context))
      throw new Error("Changed Dev context");
  }
  checkDev();
  const pinBytes = readProjectInput(root, pins, MAX_JSON_BYTES).bytes;
  const supplied = pinBytes.toString().trimEnd().split("\n").sort();
  // incompleteRecord verified these exact bytes against the pending file.
  // Its pin remains mandatory. Any supplied sidecar pin must also match.
  const derived = new Set();
  for (const { worker_id } of record.allocation) {
    const pending = retryDirectory(targetPath, worker_id) + "1.pending.json";
    if (supplied.includes(record.files[pending] + "  " + pending)) derived.add(pending + ".sha256");
  }
  const expected = Object.entries(record.files)
    .filter(([name, hash]) => !derived.has(name) || supplied.includes(hash + "  " + name))
    .map(([name, hash]) => hash + "  " + name)
    .sort();
  if (!require("node:util").isDeepStrictEqual(expected, supplied))
    throw new Error("Missing or changed evidence pins");
  // Check the corrected tree against the live base before irreversibly binding it.
  const worker = record.allocation[0];
  const preview = require("./review-target").buildReviewTarget({
    root,
    outPath: targetPath,
    runId: record.run_id,
    commit: record.correction,
    devSessionPath: session,
    maxWorkers: record.allocation.length,
    remote: requireRemoteForBaseRef(root, record.source.base_ref),
    profile: worker.profile,
    model: worker.runtime.model,
    effort: worker.runtime.effort,
  });
  if (!require("node:util").isDeepStrictEqual(preview.allocation, record.allocation))
    throw new Error("Changed successor allocation");
  const diff = require("./lib/review-diff-identity").reviewDiffBytes(
    root,
    preview.source.base_commit + "..." + record.correction
  );
  if (digest(diff) !== preview.source.diff_sha256) throw new Error("Changed successor diff");
  require("./review-codex").checkSuccessorTransport(diff, record);
  const body = JSON.stringify(record) + "\n";
  if (Buffer.byteLength(body) > MAX_JSON_BYTES)
    throw new Error("Predecessor exceeds report budget");
  if (!require("node:util").isDeepStrictEqual(record, JSON.parse(body)))
    throw new Error("Predecessor cannot round trip");
  chargeHistory(ledger, dir + "/report.json", Buffer.byteLength(body));
  chargeHistory(
    ledger,
    dir.replace(/round-1$/, "round-2") + "/target.json",
    Buffer.byteLength(
      JSON.stringify(
        {
          ...preview,
          review_round: 2,
          prior_report: { path: dir + "/report.json", sha256: digest(body) },
        },
        null,
        2
      ) + "\n"
    )
  );
  require("./lib/project-atomic-write").publishExclusiveCli(
    dir + "/report.json",
    body,
    (temporary) => {
      // Repeat frozen validation after remote preview, including acceptance
      // and external evidence bindings outside the worker inventory.
      const fresh = incompleteRecord(root, targetPath, record.correction, undefined, temporary);
      if (!require("node:util").isDeepStrictEqual(fresh, record))
        throw new Error("Changed predecessor evidence");
      checkDev();
      assertCleanWorktree(root);
      if (!readProjectInput(root, pins, MAX_JSON_BYTES).bytes.equals(pinBytes))
        throw new Error("Changed evidence pins");
      for (const [name, hash] of Object.entries(record.files))
        if (digest(readProjectInput(root, name, MAX_JSON_BYTES).bytes) !== hash)
          throw new Error("Changed seal evidence");
      checkSealInventory(root, dir + "/", record.files, record, temporary);
      if (git(root, ["rev-parse", "HEAD"]).trim() !== record.correction)
        throw new Error("Changed correction HEAD");
    }
  );
}

function chargeHistory(ledger, name, length) {
  if (ledger.paths.has(name)) return;
  ledger.paths.add(name);
  ledger.bytes += length;
  if (ledger.bytes > MAX_REVIEW_HISTORY_BYTES)
    throw new Error(
      `retained Review package exceeds the ${MAX_REVIEW_HISTORY_BYTES}-byte aggregate resource budget`
    );
}
function retryCharge(root) {
  const seen = new Set();
  let remaining = MAX_REVIEW_HISTORY_BYTES;
  return (name) => {
    if (!seen.has(name)) {
      remaining -= readProjectInput(root, name, MAX_JSON_BYTES).bytes.length;
      seen.add(name);
    }
    if (remaining < 0) throw new Error("Retry history exceeds budget");
    return true;
  };
}
function retryHistory(
  root,
  file,
  workerId,
  retry,
  threads = new Set(),
  turns = new Set(),
  charge = retryCharge(root),
  allowGrouping = true,
  importing = false
) {
  const target = file.value,
    targetHash = file.sha256,
    dir = retryDirectory(file.relative, workerId);
  const worker = target.allocation.find((w) => w.worker_id === workerId);
  const issues = [];
  function requireValid() {
    if (issues.length) throw new Error(JSON.stringify(issues));
  }
  function archive(name) {
    const namePath = dir + name + ".json";
    if (!charge(namePath)) throw new Error("Correction archive exceeds history budget");
    const saved = readJson(root, namePath, "correction", issues);
    requireValid();
    return saved;
  }
  function reservationData() {
    // Artifact drift cannot expand the fields a reviewer is allowed to repair.
    const repairs = malformed.size
      ? prior[0].map((signal) => [...(malformed.get(signal) || [])].sort())
      : undefined;
    return { targetHash, workerId, bindings, errors: [...errors], ...(repairs ? { repairs } : {}) };
  }
  function verifyOrdinary(attempt) {
    const reserved = archive("redispatch");
    const expected = reservationData();
    if (
      !require("node:util").isDeepStrictEqual(reserved.value, expected) ||
      archive(2).sha256 !== attempt.sha256
    )
      throw new Error("Invalid redispatch history");
  }
  let peerCount = 0;
  const errors = new Set(),
    malformed = new Map(),
    prior = [],
    bindings = [];
  function inspect(n) {
    const attempt = archive(n);
    requireValid();
    const result = attempt.value;
    if (result?.worker_id !== workerId) throw new Error("Wrong retry worker");
    const receipt = checkLauncher(root, result, file, threads, turns, charge, issues);
    requireValid();
    if (
      (n === 3 || (n === 2 && boundTargetGeneratorVersion(target.generator?.version, "1.16.23"))) &&
      !receipt.independent
    )
      throw new Error("Expected independent and carry turns");
    if (n < 3) {
      if (Object.hasOwn(receipt, "correction")) throw new Error("Cannot retry a correction");
      if (n === 1 && Object.hasOwn(receipt, "redispatch"))
        throw new Error("Cannot start with redispatch");
      if (
        n === 2 &&
        (boundTargetGeneratorVersion(target.generator?.version, "1.16.23") ||
          Object.hasOwn(receipt, "redispatch") ||
          fs.lstatSync(path.join(root, dir, "redispatch.json"), { throwIfNoEntry: false }))
      ) {
        if (!receipt.redispatch) throw new Error("Missing redispatch binding");
        if (!receipt.independent) throw new Error("Expected independent and carry turns");
        requireRetention(prior[0], result.findings);
        verifyOrdinary(attempt);

        validateBinding(
          receipt.redispatch,
          { relative: bindings[0].path, sha256: bindings[0].sha256 },
          "redispatch",
          issues
        );
      }
      bindings.push(binding(attempt));
    }
    validateResult(
      root,
      result,
      attempt,
      target,
      file,
      new Map([[workerId, worker]]),
      new Set(),
      [],
      "result",
      issues
    );
    return result.findings;
  }
  for (const n of retry ? [1, 2] : [1]) {
    const findings = inspect(n);
    if (!issues.length) {
      if (retry || !allowGrouping) throw new Error("Expected failed evidence validation");
      // Step 8 allows one largest-result grouping, never an evidence correction.
      let count = findings.length;
      const seenThreads = importing ? threads : new Set(),
        seenTurns = importing ? turns : new Set();
      for (const peer of target.allocation) {
        if (peer.worker_id === workerId) continue;
        const peerDir = retryDirectory(file.relative, peer.worker_id);
        const exists = (name) =>
          fs.lstatSync(path.join(root, peerDir, name + ".json"), { throwIfNoEntry: false });
        const latest = exists("reserved") ? 3 : exists("redispatch") ? 2 : 1;
        const name = peerDir + latest + ".json";
        if (!charge(name)) throw new Error("Overflow history exceeds budget");
        const saved = readJson(root, name, "peer", issues);
        requireValid();
        const observed = checkLauncher(
          root,
          saved.value,
          file,
          seenThreads,
          seenTurns,
          charge,
          issues
        );
        requireValid();
        if (latest === 2 || latest === 3) {
          if ((latest === 2 && !observed.redispatch) || (latest === 3 && !observed.correction))
            throw new Error("Missing peer retry receipt");
          checkCorrection(
            root,
            file,
            saved,
            observed,
            seenThreads,
            seenTurns,
            charge,
            issues,
            true
          );
        }
        validateResult(
          root,
          saved.value,
          saved,
          target,
          file,
          new Map([[peer.worker_id, peer]]),
          new Set(),
          [],
          "peer",
          issues
        );
        requireValid();
        if (
          saved.value.findings.length > findings.length ||
          (saved.value.findings.length === findings.length && peer.worker_id < workerId)
        )
          throw new Error("Group the largest result, breaking ties by lowest worker ID");
        count += saved.value.findings.length;
        bindings.push(binding(saved));
      }
      if (count <= MAX_FINDINGS_PER_ROUND)
        throw new Error("Expected failed evidence validation or round overflow");
      if (importing) peerCount = count - findings.length;
      errors.add("overflow");
    }
    const current = new Set();
    for (const issue of issues) {
      const failure = evidenceFailures.get(issue);
      if (!failure) {
        if (!retry && /^result\.(findings\[|verdicts(?:\[|$))/.test(issue.path)) {
          const index = issue.path.match(/^result\.findings\[(\d+)\](?:\.(.+))?$/s);
          if (index) {
            const signal = findings[Number(index[1])];
            if (!malformed.has(signal)) malformed.set(signal, new Set());
            const fields = malformed.get(signal);
            if (index[2]) fields.add(index[2]);
            else if (issue.message.includes("decision fixes")) fields.add("decision_required");
            else if (issue.message.includes("line range")) {
              fields.add("line_start");
              fields.add("line_end");
            }
          }
          current.add("malformed");
          continue;
        }
        requireValid();
      }
      if (retry && failure.count + failure.keys.length > MAX_EVIDENCE_PER_FINDING)
        throw new Error("Insufficient evidence capacity");
      for (const key of failure.keys) {
        if (errors.has(key)) throw new Error("Blocked repeated evidence requirement: " + key);
        current.add(key);
      }
    }
    for (const key of current) errors.add(key);
    issues.length = 0;

    prior.push(findings);
  }
  const unmatched = unmatchedSignals(prior[0], prior[1] || [], true);
  if (unmatched.length + (prior[1]?.length || 0) > MAX_FINDINGS_PER_REVIEWER)
    throw new Error("Prior signals exceed reviewer capacity");
  const reservation = JSON.stringify(reservationData());
  return {
    prior,
    peerCount,
    bindings,
    reservation,
    archive,
    verifyOrdinary,
    inspect,
    requireValid,
    errors,
    malformed,
  };
}

function exhausted(root, dir) {
  return ["2", "reserved", "3", "checked"].some((name) =>
    fs.lstatSync(path.join(root, dir, name + ".json"), { throwIfNoEntry: false })
  );
}
module.exports = {
  verifyIncomplete,
  reserveEvidenceRetry,
  adjudicationInputEnvelope,
  boundTargetGeneratorVersion,
  buildCanonicalReport,
  checkReview,
  expandFromReport,
  findingRenderChars,
  parseArgs,
  validateFrozenTarget,
  validateIndependentReview,
  validateRenderedReportMarkers,
  validateSignal,
  validateTextLineRange,
};

if (require.main === module) process.exitCode = main();

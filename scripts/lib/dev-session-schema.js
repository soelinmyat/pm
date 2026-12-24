"use strict";

const crypto = require("node:crypto");
const nativeContext = require("./native-dev-context");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { loadWorkflow, selectWorkflowStep } = require("../step-loader");
const { findGitRoot, runGit: sharedRunGit } = require("../loop-git");
const {
  writeJsonAtomic: writeAtomicJson,
  writeTextAtomic: writeAtomicText,
} = require("./atomic-file");
const { markdownTableValue } = require("./session-scan");
const { routeDevWork } = require("./dev-risk");
const { deriveSessionSlug } = require("./session-slug");
const { extractSidecarHash, sha256Hex, validateRfcSidecar } = require("../rfc-sidecar-check");
const {
  analyzeWorkUnits,
  ownershipOverlaps,
  validateDesignContext,
  validateWorkUnitResult,
  validateWorkUnits,
} = require("./dev-work-units");
const { isRfc3339DateTime } = require("./iso-time");
const { validateResources } = require("./dev-session-resources");
const { validateFollowUps } = require("./design-director-follow-ups");
const {
  applyRevocationRecord,
  buildSessionLedger,
  readMergeRevocations,
  validateSessionMergeAuthorization,
} = require("./merge-authorization");
const { grantActions } = require("./workflow-runtime/authority");
const {
  appendTransition,
  currentEvidenceRecords,
  hashResult,
  isObject: isRecordObject,
} = require("./workflow-runtime/records");
const { evidenceRecordIssues, runtimeRecordIssues } = require("./workflow-runtime/result-envelope");
const {
  assertAstraProfileIntegrity,
  assertRuntimeMatchesAstraProfile,
} = require("./workflow-runtime/model-profile");
const { bindEffectReceipt } = require("./workflow-runtime/effect-receipt");
const { transactionIssues } = require("./release-transaction-schema");
const { checkQaReport, QA_RECOVERY_THRESHOLD } = require("./qa-report-schema");
const { qaCarriesOver, qaReportCommit } = require("./qa-carry-over");
const { MAX_RECOVERY_ROUNDS, RECOVERY_POLICY, RECOVERY_THRESHOLDS } = require("./scoped-recovery");
const { readProjectInput } = require("./project-file");
const { readApprovedProposal } = require("./proposal-schema");
const {
  findContainingGitRoot,
  readCompletedRun,
  verifyRfcApproval,
} = require("./rfc-approval-audit");
const { rfcIssuesToDevWorkUnits } = require("./rfc-work-units");
const devModelProfiles = require("../../skills/dev/references/model-profiles.json");

const RUNNER_VERSION = "3.0.0";
const MAX_PHASE_ATTEMPTS = 3;
const DEV_SESSION_SCHEMA_VERSION = 3;
const PRE_UPGRADE_SNAPSHOT_SUFFIX = ".v2.snapshot.json";
const PRE_UPGRADE_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PHASES = Object.freeze([
  "intake",
  "workspace",
  "readiness",
  "implementation",
  "design-critique",
  "qa",
  "review",
  "ship",
  "retro",
]);
const CANDIDATE_STATES = Object.freeze([
  "implementation",
  "review-candidate",
  "reviewing",
  "review-converged",
  "certifying",
  "base-check",
  "merge-ready",
  "invalidated",
]);
const CANDIDATE_STATE_SET = new Set(CANDIDATE_STATES);
const CANDIDATE_RISK_FACTS = Object.freeze([
  "auth",
  "data",
  "migration",
  "external_contract",
  "shared",
  "operational",
  "configuration",
  "lockfile",
  "ambiguous",
]);
const SESSION_STATUSES = new Set(["active", "blocked", "handoff", "complete"]);
const GRANTABLE_AUTHORITY = new Set([
  "push_feature_branch",
  "create_pr",
  "merge",
  "tracker_updates",
]);
const RESULT_STATUSES = new Set(["passed", "failed", "blocked", "noop"]);
const RESULT_TOP_LEVEL_FIELDS = new Set([
  "schema_version",
  "run_id",
  "phase",
  "attempt",
  "status",
  "summary",
  "commit",
  "files_changed",
  "evidence",
  "blocker",
  "runtime",
]);
const GATE_EVIDENCE_CONTRACTS = Object.freeze({
  tdd: Object.freeze({ phase: "implementation", kind: "test" }),
  "design-critique": Object.freeze({ phase: "design-critique", kind: "review" }),
  qa: Object.freeze({ phase: "qa", kind: "test" }),
  review: Object.freeze({ phase: "review", kind: "review" }),
  verification: Object.freeze({ phase: "review", kind: "test" }),
});
const SESSION_TOP_LEVEL_FIELDS = new Set([
  "schema_version",
  "run_id",
  "slug",
  "status",
  "phase",
  "phase_attempt",
  "created_at",
  "updated_at",
  "source",
  "task",
  "execution",
  "authority",
  "authority_log",
  "routing",
  "candidate",
  "evidence",
  "attempts",
  "blockers",
  "history",
  "migration",
]);
const SESSION_FIELDS_WITH_OPTIONAL = new Set([
  ...SESSION_TOP_LEVEL_FIELDS,
  "resources",
  "follow_ups",
  "merge_authorization",
]);

function resolvePhaseContract(session, options = {}) {
  const pluginRoot = path.resolve(options.pluginRoot || path.join(__dirname, "..", ".."));
  const steps = loadWorkflow("dev", path.join(session.source.repo_root, "pm"), pluginRoot);
  const step = selectWorkflowStep(steps, { phase: session.phase });
  if (!step) throw new Error(`no enabled Dev workflow step for phase ${session.phase}`);
  const bundledRoot = path.join(pluginRoot, "skills", "dev", "steps") + path.sep;
  const instructionPath = step.filePath.startsWith(bundledRoot)
    ? path.relative(pluginRoot, step.filePath)
    : step.filePath;
  return {
    instruction_path: instructionPath,
    required_capabilities: [...step.requiredCapabilities],
    gates: [...step.gates],
    requires_commit: step.requiresCommit,
    required_evidence_kinds: [...step.requiredEvidence],
    allowed_modes:
      step.allowedModes.length > 0 ? [...step.allowedModes] : ["inline", "delegated", "headless"],
    requires: [...step.requires],
    result_schema: step.resultSchema,
  };
}

function issue(pathValue, message) {
  return { path: pathValue, message };
}

function isObject(value) {
  return isRecordObject(value);
}

function isIsoDate(value) {
  return isRfc3339DateTime(value);
}

function isAbsolutePath(value) {
  return typeof value === "string" && path.isAbsolute(value);
}

function validateExactFields(value, allowed, objectPath, errors) {
  if (!isObject(value)) return;
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) errors.push(issue(`${objectPath}.${field}`, "unknown field"));
  }
}

function requireField(value, field, objectPath, errors) {
  if (!Object.prototype.hasOwnProperty.call(value, field)) {
    errors.push(issue(`${objectPath}.${field}`, "required field is missing"));
  }
}

function validateSession(session) {
  const errors = [];
  if (!isObject(session)) return [issue("$", "session must be an object")];
  validateExactFields(session, SESSION_FIELDS_WITH_OPTIONAL, "$", errors);
  for (const field of SESSION_TOP_LEVEL_FIELDS) requireField(session, field, "$", errors);
  // The resource ledger is optional: sessions without one stay valid.
  validateResources(session.resources, errors);
  // So is the follow-up ledger, written only after a merged director run.
  validateFollowUps(session.follow_ups, errors);
  // So is the standing merge authorization carried from the grooming approval.
  validateSessionMergeAuthorization(session, errors, issue);
  if (session.schema_version !== DEV_SESSION_SCHEMA_VERSION) {
    errors.push(issue("$.schema_version", `must equal ${DEV_SESSION_SCHEMA_VERSION}`));
  }
  if (typeof session.run_id !== "string" || !session.run_id.startsWith("dev_")) {
    errors.push(issue("$.run_id", "must be a dev_ run identifier"));
  }
  if (typeof session.slug !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(session.slug)) {
    errors.push(issue("$.slug", "must be a normalized lowercase slug"));
  }
  if (!SESSION_STATUSES.has(session.status)) errors.push(issue("$.status", "invalid status"));
  if (!PHASES.includes(session.phase)) errors.push(issue("$.phase", "invalid phase"));
  if (!Number.isInteger(session.phase_attempt) || session.phase_attempt < 1) {
    errors.push(issue("$.phase_attempt", "must be a positive integer"));
  }
  if (!isIsoDate(session.created_at)) errors.push(issue("$.created_at", "must be an ISO date"));
  if (!isIsoDate(session.updated_at)) errors.push(issue("$.updated_at", "must be an ISO date"));
  validateSource(session.source, errors);
  validateTask(session.task, errors);
  validateExecution(session.execution, errors);
  validateAuthority(session.authority, errors);
  validateAuthorityLog(session.authority_log, errors);
  validateRouting(session.routing, errors);
  validateCandidate(session.candidate, errors);
  validateStateEvidence(session.evidence, errors, session.routing);
  validateAttempts(session.attempts, errors);
  const currentRecovery = session.evidence?.[session.phase]?.recovery_history?.at?.(-1);
  if (
    currentRecovery &&
    currentRecovery.outcome !== "passed" &&
    (session.phase_attempt < currentRecovery.attempt ||
      (session.phase_attempt === currentRecovery.attempt &&
        !(session.status === "blocked" && currentRecovery.outcome === "blocked")))
  )
    errors.push(issue("$.phase_attempt", "cannot reset an unresolved anchored recovery attempt"));
  const recordedQaAttempts = Array.isArray(session.attempts)
    ? session.attempts.filter((attempt) => attempt?.phase === "qa").length
    : 0;
  const qaRunCount = session.evidence?.qa?.qa_run_count;
  if (Number.isInteger(qaRunCount) && qaRunCount < recordedQaAttempts) {
    errors.push(
      issue(
        "$.evidence.qa.qa_run_count",
        "cannot be less than the number of runner-recorded QA attempts"
      )
    );
  }
  if (isObject(session.execution) && Array.isArray(session.attempts)) {
    session.attempts.forEach((attempt, index) => {
      validateAstraRuntimeBinding(
        session.execution,
        attempt?.runtime,
        errors,
        `$.attempts[${index}].runtime`,
        true
      );
    });
  }
  validateBlockers(session.blockers, errors);
  if (Array.isArray(session.history)) validateHistory(session.history, errors);
  if (session.migration !== null && session.migration !== undefined) {
    if (!isObject(session.migration)) {
      errors.push(issue("$.migration", "must be null or an object"));
    } else {
      if (!isAbsolutePath(session.migration.legacy_path)) {
        errors.push(issue("$.migration.legacy_path", "must be an absolute path"));
      }
      if (!isIsoDate(session.migration.migrated_at)) {
        errors.push(issue("$.migration.migrated_at", "must be an ISO date"));
      }
    }
  }
  return errors;
}

function validateCandidate(candidate, errors) {
  if (!isObject(candidate)) {
    errors.push(issue("$.candidate", "must be an object"));
    return;
  }
  const fields = new Set([
    "state",
    "route",
    "route_reasons",
    "affected_identity",
    "review_requirements",
    "repository_capability_identity",
    "gate_plan_identity",
    "invalidation",
    "transition_history",
    "external_effect_started_at",
    "authority",
  ]);
  validateExactFields(candidate, fields, "$.candidate", errors);
  for (const field of fields) requireField(candidate, field, "$.candidate", errors);
  if (!CANDIDATE_STATE_SET.has(candidate.state)) {
    errors.push(issue("$.candidate.state", "invalid candidate state"));
  }
  if (!["comprehensive", "review-candidate"].includes(candidate.route)) {
    errors.push(issue("$.candidate.route", "invalid candidate route"));
  }
  validateStringArray(candidate.route_reasons, "$.candidate.route_reasons", errors);
  validateNullableIdentity(candidate.affected_identity, "$.candidate.affected_identity", errors);
  validateStringArray(candidate.review_requirements, "$.candidate.review_requirements", errors);
  validateNullableIdentity(
    candidate.repository_capability_identity,
    "$.candidate.repository_capability_identity",
    errors
  );
  validateNullableIdentity(candidate.gate_plan_identity, "$.candidate.gate_plan_identity", errors);
  if (
    candidate.external_effect_started_at !== null &&
    !isIsoDate(candidate.external_effect_started_at)
  ) {
    errors.push(issue("$.candidate.external_effect_started_at", "must be null or an ISO date"));
  }
  validateCandidateInvalidation(candidate.invalidation, errors);
  validateCandidateTransitions(candidate.transition_history, errors);
  validateCandidateAuthority(
    candidate.authority,
    CANDIDATE_STATE_SET.has(candidate.state) ? candidate.state : "implementation",
    errors
  );
}

function validateStringArray(value, objectPath, errors) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    errors.push(issue(objectPath, "must be an array of non-empty strings"));
  }
}

function validateNullableIdentity(value, objectPath, errors) {
  if (value !== null && (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value))) {
    errors.push(issue(objectPath, "must be null or a sha256 identity"));
  }
}

function validateCandidateInvalidation(value, errors) {
  if (value === null) return;
  if (!isObject(value)) {
    errors.push(issue("$.candidate.invalidation", "must be null or an object"));
    return;
  }
  validateExactFields(
    value,
    new Set(["reason", "recorded_at"]),
    "$.candidate.invalidation",
    errors
  );
  if (typeof value.reason !== "string" || !value.reason.trim()) {
    errors.push(issue("$.candidate.invalidation.reason", "must be a non-empty string"));
  }
  if (!isIsoDate(value.recorded_at)) {
    errors.push(issue("$.candidate.invalidation.recorded_at", "must be an ISO date"));
  }
}

function validateCandidateTransitions(value, errors) {
  if (!Array.isArray(value)) {
    errors.push(issue("$.candidate.transition_history", "must be an array"));
    return;
  }
  for (const [index, entry] of value.entries()) {
    const objectPath = `$.candidate.transition_history[${index}]`;
    if (!isObject(entry)) {
      errors.push(issue(objectPath, "must be an object"));
      continue;
    }
    validateExactFields(
      entry,
      new Set(["from", "to", "reason", "recorded_at"]),
      objectPath,
      errors
    );
    if (!CANDIDATE_STATE_SET.has(entry.from))
      errors.push(issue(`${objectPath}.from`, "invalid state"));
    if (!CANDIDATE_STATE_SET.has(entry.to)) errors.push(issue(`${objectPath}.to`, "invalid state"));
    if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      errors.push(issue(`${objectPath}.reason`, "must be a non-empty string"));
    }
    if (!isIsoDate(entry.recorded_at))
      errors.push(issue(`${objectPath}.recorded_at`, "must be an ISO date"));
  }
}

function validateCandidateAuthority(value, state, errors) {
  const expected = candidateAuthorityForState(state);
  if (!isObject(value)) {
    errors.push(issue("$.candidate.authority", "must be an object"));
    return;
  }
  const fields = new Set(Object.keys(expected));
  validateExactFields(value, fields, "$.candidate.authority", errors);
  for (const field of fields) {
    requireField(value, field, "$.candidate.authority", errors);
    if (value[field] !== expected[field]) {
      errors.push(
        issue(`$.candidate.authority.${field}`, `must equal ${expected[field]} in ${state}`)
      );
    }
  }
}

function validateSource(source, errors) {
  if (!isObject(source)) {
    errors.push(issue("$.source", "must be an object"));
    return;
  }
  const fields = new Set([
    "repo_root",
    "worktree",
    "branch",
    "default_branch",
    "base_commit",
    "delivery_remote",
  ]);
  validateExactFields(source, fields, "$.source", errors);
  for (const field of ["repo_root", "worktree", "branch", "default_branch", "base_commit"])
    requireField(source, field, "$.source", errors);
  for (const field of ["repo_root", "worktree"]) {
    if (!isAbsolutePath(source[field])) errors.push(issue(`$.source.${field}`, "must be absolute"));
  }
  for (const field of ["branch", "default_branch", "base_commit"]) {
    if (typeof source[field] !== "string" || !source[field]) {
      errors.push(issue(`$.source.${field}`, "must be a non-empty string"));
    }
  }
  if (
    source.delivery_remote !== undefined &&
    (typeof source.delivery_remote !== "string" || !source.delivery_remote.trim())
  ) {
    errors.push(issue("$.source.delivery_remote", "must be a non-empty string when present"));
  }
}

const RFC_CONTRACT_HISTORY_FIELDS = new Set([
  "from_sidecar_sha256",
  "to_sidecar_sha256",
  "approval_run_id",
  "approval_sha256",
  "amends_run_id",
  "reason",
  "changed_units",
  "recorded_at",
]);
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const RFC_RUN_ID_PATTERN = /^rfc_[A-Za-z0-9_-]+$/;

// Each rebind-rfc appends one entry; together they explain every sidecar hash
// the session has been bound to since route.
function validateRfcContractHistory(history, errors) {
  if (history === undefined) return;
  const base = "$.task.rfc_contract_history";
  if (!Array.isArray(history) || history.length === 0) {
    errors.push(issue(base, "must be a non-empty array; omit it until the first rebind"));
    return;
  }
  history.forEach((entry, index) => {
    const entryPath = `${base}[${index}]`;
    if (!isObject(entry)) {
      errors.push(issue(entryPath, "must be an object"));
      return;
    }
    validateExactFields(entry, RFC_CONTRACT_HISTORY_FIELDS, entryPath, errors);
    for (const field of RFC_CONTRACT_HISTORY_FIELDS) requireField(entry, field, entryPath, errors);
    for (const field of ["from_sidecar_sha256", "to_sidecar_sha256", "approval_sha256"]) {
      if (!SHA256_PATTERN.test(entry[field] || "")) {
        errors.push(issue(`${entryPath}.${field}`, "must be sha256"));
      }
    }
    for (const field of ["approval_run_id", "amends_run_id"]) {
      if (typeof entry[field] !== "string" || !RFC_RUN_ID_PATTERN.test(entry[field])) {
        errors.push(issue(`${entryPath}.${field}`, "must be an RFC run id"));
      }
    }
    if (typeof entry.reason !== "string" || !entry.reason.trim() || entry.reason.length > 2000) {
      errors.push(
        issue(`${entryPath}.reason`, "must be a non-empty string of at most 2000 characters")
      );
    }
    if (!isIsoDate(entry.recorded_at)) {
      errors.push(issue(`${entryPath}.recorded_at`, "must be an ISO timestamp"));
    }
    if (!Array.isArray(entry.changed_units) || entry.changed_units.length === 0) {
      errors.push(issue(`${entryPath}.changed_units`, "must be a non-empty array"));
    } else {
      entry.changed_units.forEach((unit, unitIndex) => {
        const unitPath = `${entryPath}.changed_units[${unitIndex}]`;
        if (!isObject(unit)) {
          errors.push(issue(unitPath, "must be an object"));
          return;
        }
        validateExactFields(
          unit,
          new Set(["id", "status", "added_owns", "changed_contract_fields", "invalidated_result"]),
          unitPath,
          errors
        );
        if (typeof unit.id !== "string" || !unit.id)
          errors.push(issue(`${unitPath}.id`, "required"));
        if (!["pending", "running", "blocked", "failed", "completed"].includes(unit.status)) {
          errors.push(issue(`${unitPath}.status`, "must be a work-unit status"));
        }
        if (
          !Array.isArray(unit.added_owns) ||
          (unit.added_owns.length === 0 && !unit.changed_contract_fields?.length) ||
          unit.added_owns.some((owned) => typeof owned !== "string" || !owned)
        ) {
          errors.push(
            issue(`${unitPath}.added_owns`, "must name added paths or changed technical fields")
          );
        }
        if (
          unit.changed_contract_fields !== undefined &&
          (!Array.isArray(unit.changed_contract_fields) ||
            !unit.changed_contract_fields.length ||
            new Set(unit.changed_contract_fields).size !== unit.changed_contract_fields.length ||
            unit.changed_contract_fields.some(
              (field) => !["approach", "verification_commands", "test_hooks"].includes(field)
            ))
        )
          errors.push(issue(`${unitPath}.changed_contract_fields`, "invalid"));
        if (unit.invalidated_result !== undefined) {
          try {
            validateWorkUnitResult(unit.invalidated_result, { expectedWorkUnitId: unit.id });
          } catch (error) {
            errors.push(issue(`${unitPath}.invalidated_result`, error.message));
          }
        }
      });
    }
    const previous = history[index - 1];
    if (previous && previous.to_sidecar_sha256 !== entry.from_sidecar_sha256) {
      errors.push(
        issue(
          `${entryPath}.from_sidecar_sha256`,
          "must chain: each entry starts at the previous to_sidecar_sha256"
        )
      );
    }
  });
}

function validateTask(task, errors) {
  if (!isObject(task)) {
    errors.push(issue("$.task", "must be an object"));
    return;
  }
  const fields = new Set([
    "reference",
    "native",
    "rfc_sidecar",
    "proposal",
    "design_context",
    "preview_source_root",
    "kind",
    "size",
    "risk",
    "risk_tier",
    "non_behavioral_reason",
    "ui_platform",
    "acceptance_criteria",
    "work_units",
    "rfc_contract_history",
  ]);
  validateExactFields(task, fields, "$.task", errors);
  for (const field of fields) {
    if (
      !new Set([
        "native",
        "rfc_sidecar",
        "rfc_contract_history",
        "proposal",
        "design_context",
        "preview_source_root",
        "non_behavioral_reason",
        "ui_platform",
      ]).has(field)
    )
      requireField(task, field, "$.task", errors);
  }
  if (
    task.ui_platform !== undefined &&
    !["web", "mobile", "mixed", "unknown"].includes(task.ui_platform)
  ) {
    errors.push(issue("$.task.ui_platform", "must be web, mobile, mixed, or unknown"));
  }
  if (
    task.non_behavioral_reason !== undefined &&
    (typeof task.non_behavioral_reason !== "string" ||
      !task.non_behavioral_reason.trim() ||
      task.non_behavioral_reason.length > 2000)
  ) {
    errors.push(
      issue("$.task.non_behavioral_reason", "must be a non-empty string of at most 2000 characters")
    );
  }
  if (task.reference !== null && typeof task.reference !== "string") {
    errors.push(issue("$.task.reference", "must be null or a string"));
  }
  if (task.rfc_sidecar !== undefined && task.rfc_sidecar !== null) {
    const sidecarFields = new Set(["path", "sha256", "schema_version", "slug"]);
    if (!isObject(task.rfc_sidecar)) {
      errors.push(issue("$.task.rfc_sidecar", "must be an object"));
      return;
    }
    validateExactFields(task.rfc_sidecar, sidecarFields, "$.task.rfc_sidecar", errors);
    for (const field of sidecarFields) {
      requireField(task.rfc_sidecar, field, "$.task.rfc_sidecar", errors);
    }
    if (!isAbsolutePath(task.rfc_sidecar.path)) {
      errors.push(issue("$.task.rfc_sidecar.path", "must be absolute"));
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(task.rfc_sidecar.sha256 || "")) {
      errors.push(issue("$.task.rfc_sidecar.sha256", "must be sha256"));
    }
    if (task.rfc_sidecar.schema_version !== 3) {
      errors.push(issue("$.task.rfc_sidecar.schema_version", "must equal 3"));
    }
    if (typeof task.rfc_sidecar.slug !== "string" || !task.rfc_sidecar.slug) {
      errors.push(issue("$.task.rfc_sidecar.slug", "required"));
    }
  }
  if (task.native !== undefined && task.native !== null) {
    try {
      nativeContext.validateNative(task.native);
      if (task.proposal || task.rfc_sidecar || task.rfc_contract_history?.length)
        throw new Error("Native provenance cannot impersonate legacy proposal/RFC authority");
    } catch (error) {
      errors.push(issue("$.task.native", error.message));
    }
  }
  if (
    task.preview_source_root !== undefined &&
    (typeof task.preview_source_root !== "string" || !path.isAbsolute(task.preview_source_root))
  )
    errors.push(
      issue("$.task.preview_source_root", "must be an explicitly selected absolute worktree path")
    );
  validateRfcContractHistory(task.rfc_contract_history, errors);
  validateProposalIdentity(task.proposal, errors);
  if (task.design_context !== undefined && task.design_context !== null) {
    const contractPath =
      task.native?.snapshot_root || task.proposal?.path || task.rfc_sidecar?.path;
    if (!contractPath) {
      errors.push(
        issue(
          "$.task.design_context",
          "must be null without approved proposal or RFC sidecar provenance"
        )
      );
    } else {
      try {
        const repoRoot = task.native?.snapshot_root || findGitRoot(path.dirname(contractPath));
        validateDesignContext(task.design_context, "task design_context", {
          repoRoot,
          previewSourceRoot: task.preview_source_root,
        });
      } catch (error) {
        errors.push(issue("$.task.design_context", error.message));
      }
    }
  }
  if (typeof task.kind !== "string" || !task.kind) errors.push(issue("$.task.kind", "required"));
  if (!new Set(["XS", "S", "M", "L", "XL", "unknown"]).has(task.size)) {
    errors.push(issue("$.task.size", "invalid size"));
  }
  validateRisk(task.risk, errors);
  if (typeof task.risk_tier !== "string" || !task.risk_tier) {
    errors.push(issue("$.task.risk_tier", "must be a non-empty string"));
  }
  if (!Array.isArray(task.acceptance_criteria)) {
    errors.push(issue("$.task.acceptance_criteria", "must be an array"));
  } else if (task.acceptance_criteria.some((item) => typeof item !== "string")) {
    errors.push(issue("$.task.acceptance_criteria", "entries must be strings"));
  }
  if (!Array.isArray(task.work_units)) {
    errors.push(issue("$.task.work_units", "must be an array"));
  } else {
    try {
      const contractPath =
        task.native?.snapshot_root || task.rfc_sidecar?.path || task.proposal?.path;
      if (
        !contractPath &&
        task.work_units.some(
          (unit) =>
            unit?.contract?.design_context !== undefined && unit?.contract?.design_context !== null
        )
      ) {
        throw new Error(
          "work-unit design_context requires approved proposal or RFC sidecar provenance"
        );
      }
      const repoRoot =
        task.native?.snapshot_root ||
        (contractPath ? findGitRoot(path.dirname(contractPath)) : null);
      validateWorkUnits(task.work_units, {
        persisted: true,
        repoRoot,
        previewSourceRoot: task.preview_source_root,
      });
    } catch (error) {
      errors.push(issue("$.task.work_units", error.message));
    }
  }
}

function validateProposalIdentity(value, errors) {
  if (value === undefined || value === null) return;
  const objectPath = "$.task.proposal";
  const fields = new Set([
    "path",
    "kind",
    "trusted_approval",
    "proposal_id",
    "slug",
    "revision",
    "lifecycle",
    "content_sha256",
    "approved_proposal_sha256",
    "decision_id",
    "decision_sha256",
  ]);
  if (!isObject(value)) {
    errors.push(issue(objectPath, "must be null or an object"));
    return;
  }
  validateExactFields(value, fields, objectPath, errors);
  for (const field of fields) requireField(value, field, objectPath, errors);
  if (!isAbsolutePath(value.path)) errors.push(issue(`${objectPath}.path`, "must be absolute"));
  if (value.kind !== "approved-canonical-json")
    errors.push(issue(`${objectPath}.kind`, "must identify approved canonical JSON"));
  if (value.trusted_approval !== true)
    errors.push(issue(`${objectPath}.trusted_approval`, "must be true"));
  for (const field of ["proposal_id", "slug"]) {
    if (typeof value[field] !== "string" || !value[field].trim())
      errors.push(issue(`${objectPath}.${field}`, "required"));
  }
  if (!Number.isInteger(value.revision) || value.revision < 1)
    errors.push(issue(`${objectPath}.revision`, "must be a positive integer"));
  if (!["approved", "planned", "in-progress", "done"].includes(value.lifecycle))
    errors.push(issue(`${objectPath}.lifecycle`, "must preserve approved lineage"));
  for (const field of ["content_sha256", "approved_proposal_sha256"]) {
    if (!/^sha256:[0-9a-f]{64}$/.test(value[field] || ""))
      errors.push(issue(`${objectPath}.${field}`, "must be sha256"));
  }
  if ((value.decision_id === null) !== (value.decision_sha256 === null))
    errors.push(issue(objectPath, "decision identity and hash must both be null or both be bound"));
  if (
    value.decision_id !== null &&
    (typeof value.decision_id !== "string" || !value.decision_id.trim())
  )
    errors.push(issue(`${objectPath}.decision_id`, "must be null or a string"));
  if (value.decision_sha256 !== null && !/^sha256:[0-9a-f]{64}$/.test(value.decision_sha256 || ""))
    errors.push(issue(`${objectPath}.decision_sha256`, "must be null or sha256"));
}

function validateRisk(risk, errors) {
  const fields = new Set([
    "behavioral",
    "security",
    "auth",
    "data",
    "destructive_data",
    "external_contract",
    "operational",
    "ui",
    "reversibility",
    "cross_module",
  ]);
  if (!isObject(risk)) {
    errors.push(issue("$.task.risk", "must be an object"));
    return;
  }
  validateExactFields(risk, fields, "$.task.risk", errors);
  for (const field of fields) {
    requireField(risk, field, "$.task.risk", errors);
    if (field === "destructive_data") {
      if (typeof risk[field] !== "boolean") {
        errors.push(issue(`$.task.risk.${field}`, "must be boolean"));
      }
    } else if (!Number.isInteger(risk[field]) || risk[field] < 0 || risk[field] > 3) {
      errors.push(issue(`$.task.risk.${field}`, "must be an integer from 0 to 3"));
    }
  }
}

function validateExecution(execution, errors) {
  if (!isObject(execution)) {
    errors.push(issue("$.execution", "must be an object"));
    return;
  }
  const fields = new Set([
    "profile",
    "runtime",
    "model",
    "reasoning",
    "mode",
    "runtime_session_id",
  ]);
  validateExactFields(execution, fields, "$.execution", errors);
  for (const field of fields) requireField(execution, field, "$.execution", errors);
  for (const field of ["profile", "runtime", "model", "reasoning"]) {
    if (typeof execution[field] !== "string" || !execution[field]) {
      errors.push(issue(`$.execution.${field}`, "must be a non-empty string"));
    }
  }
  if (!new Set(["inline", "delegated", "headless"]).has(execution.mode)) {
    errors.push(issue("$.execution.mode", "invalid execution mode"));
  }
  if (execution.runtime_session_id !== null && typeof execution.runtime_session_id !== "string") {
    errors.push(issue("$.execution.runtime_session_id", "must be null or a string"));
  }
  try {
    assertAstraProfileIntegrity({
      data: devModelProfiles,
      provider: execution.runtime,
      profileName: execution.profile,
      model: execution.model,
      effort: execution.reasoning,
      profileWasExplicit: true,
      legacyRead: true,
    });
  } catch (error) {
    errors.push(issue("$.execution", error.message));
  }
}

function validateAuthority(authority, errors) {
  const fields = new Set([
    "local_writes",
    "commit",
    "push_feature_branch",
    "create_pr",
    "merge",
    "tracker_updates",
  ]);
  if (!isObject(authority)) {
    errors.push(issue("$.authority", "must be an object"));
    return;
  }
  validateExactFields(authority, fields, "$.authority", errors);
  for (const field of fields) {
    requireField(authority, field, "$.authority", errors);
    if (typeof authority[field] !== "boolean") {
      errors.push(issue(`$.authority.${field}`, "must be boolean"));
    }
  }
}

function validateAuthorityLog(log, errors) {
  if (!Array.isArray(log)) {
    errors.push(issue("$.authority_log", "must be an array"));
    return;
  }
  log.forEach((entry, index) => {
    const entryPath = `$.authority_log[${index}]`;
    if (!isObject(entry)) {
      errors.push(issue(entryPath, "must be an object"));
      return;
    }
    const fields = new Set(["actions", "reason", "granted_at"]);
    validateExactFields(entry, fields, entryPath, errors);
    for (const field of fields) requireField(entry, field, entryPath, errors);
    if (!Array.isArray(entry.actions) || entry.actions.length === 0) {
      errors.push(issue(`${entryPath}.actions`, "must be a non-empty array"));
    } else {
      for (const action of entry.actions) {
        if (!GRANTABLE_AUTHORITY.has(action)) {
          errors.push(issue(`${entryPath}.actions`, `invalid grant action ${String(action)}`));
        }
      }
    }
    if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      errors.push(issue(`${entryPath}.reason`, "must be a non-empty string"));
    }
    if (!isIsoDate(entry.granted_at)) {
      errors.push(issue(`${entryPath}.granted_at`, "must be an ISO date"));
    }
  });
}

function validateRouting(routing, errors) {
  const fields = new Set([
    "required_phases",
    "required_gates",
    "review_mode",
    "decision_version",
    "decision_log",
    "reasons",
    "qa_recovery",
    "qa_restarts",
  ]);
  if (!isObject(routing)) {
    errors.push(issue("$.routing", "must be an object"));
    return;
  }
  validateExactFields(routing, fields, "$.routing", errors);
  for (const field of fields)
    if (field !== "qa_recovery" && field !== "qa_restarts")
      requireField(routing, field, "$.routing", errors);
  if (routing.qa_restarts !== undefined) {
    // Audit of agent-run QA restarts after damaged retained history. Each binds
    // the immutable archive manifest that holds the original session and files.
    if (
      !Array.isArray(routing.qa_restarts) ||
      routing.qa_restarts.length === 0 ||
      routing.qa_restarts.length > 20 ||
      routing.qa_restarts.some(
        (entry) =>
          !isObject(entry) ||
          Object.keys(entry).sort().join(",") !== "archive,commit,recorded_at" ||
          !/^[a-f0-9]{40,64}$/.test(entry.commit || "") ||
          !isIsoDate(entry.recorded_at) ||
          !isObject(entry.archive) ||
          Object.keys(entry.archive).sort().join(",") !== "path,sha256" ||
          !/^\.pm\/dev-sessions\/(?:completed\/)?[a-z0-9._/-]+\/recovery\/restart-qa\/[a-f0-9]{64}\/manifest\.json$/.test(
            entry.archive.path || ""
          ) ||
          entry.archive.path.includes("..") ||
          !/^sha256:[a-f0-9]{64}$/.test(entry.archive.sha256 || "")
      )
    )
      errors.push(
        issue("$.routing.qa_restarts", "must list immutable QA restart archive bindings")
      );
    if (
      !Array.isArray(routing.required_gates) ||
      !routing.required_gates.includes("qa") ||
      !Array.isArray(routing.required_phases) ||
      !routing.required_phases.includes("qa") ||
      !routing.required_phases.includes("review") ||
      routing.required_phases.indexOf("qa") > routing.required_phases.indexOf("review")
    )
      errors.push(
        issue("$.routing.qa_restarts", "requires the QA gate and QA routed before Review")
      );
  }
  if (routing.qa_recovery !== undefined) {
    const r = routing.qa_recovery;
    if (
      !isObject(r) ||
      Object.keys(r).sort().join(",") !== "archive,commit,recorded_at" ||
      !/^[a-f0-9]{40,64}$/.test(r.commit || "") ||
      !isIsoDate(r.recorded_at) ||
      !isObject(r.archive) ||
      Object.keys(r.archive).sort().join(",") !== "path,sha256" ||
      !/^\.pm\/dev-sessions\/(?:completed\/)?[a-z0-9._/-]+\/recovery\/require-qa\/[a-f0-9]{64}\.json$/.test(
        r.archive.path || ""
      ) ||
      r.archive.path.includes("..") ||
      !/^sha256:[a-f0-9]{64}$/.test(r.archive.sha256 || "")
    )
      errors.push(
        issue("$.routing.qa_recovery", "must bind an immutable first-QA recovery archive")
      );
    if (
      !Array.isArray(routing.required_phases) ||
      !routing.required_phases.includes("qa") ||
      !Array.isArray(routing.required_gates) ||
      !routing.required_gates.includes("qa")
    )
      errors.push(issue("$.routing.qa_recovery", "requires QA phase and gate"));
  }
  if (!Array.isArray(routing.required_phases) || routing.required_phases.length === 0) {
    errors.push(issue("$.routing.required_phases", "must be a non-empty array"));
  } else {
    for (const phase of routing.required_phases) {
      if (!PHASES.includes(phase))
        errors.push(issue("$.routing.required_phases", `invalid phase ${phase}`));
    }
  }
  if (!Array.isArray(routing.required_gates)) {
    errors.push(issue("$.routing.required_gates", "must be an array"));
  }
  if (!new Set(["code-scan", "full"]).has(routing.review_mode)) {
    errors.push(issue("$.routing.review_mode", "must be code-scan or full"));
  }
  if (!Number.isInteger(routing.decision_version) || routing.decision_version < 1) {
    errors.push(issue("$.routing.decision_version", "must be a positive integer"));
  }
  if (routing.decision_log !== undefined) {
    if (!Array.isArray(routing.decision_log)) {
      errors.push(issue("$.routing.decision_log", "must be an array"));
    } else {
      routing.decision_log.forEach((entry, index) => {
        const entryPath = `$.routing.decision_log[${index}]`;
        if (!isObject(entry)) {
          errors.push(issue(entryPath, "must be an object"));
          return;
        }
        const entryFields = new Set(["version", "reason", "recorded_at"]);
        validateExactFields(entry, entryFields, entryPath, errors);
        for (const field of entryFields) requireField(entry, field, entryPath, errors);
        if (!Number.isInteger(entry.version) || entry.version < 2) {
          errors.push(issue(`${entryPath}.version`, "must be an integer of at least 2"));
        }
        if (typeof entry.reason !== "string" || !entry.reason.trim()) {
          errors.push(issue(`${entryPath}.reason`, "must be a non-empty string"));
        }
        if (!isIsoDate(entry.recorded_at)) {
          errors.push(issue(`${entryPath}.recorded_at`, "must be an ISO date"));
        }
      });
      const versions = routing.decision_log.map((entry) => entry?.version);
      if (new Set(versions).size !== versions.length) {
        errors.push(issue("$.routing.decision_log", "versions must be unique"));
      }
      if (versions.some((version, index) => version !== index + 2)) {
        errors.push(issue("$.routing.decision_log", "versions must be contiguous from 2"));
      }
      if (versions.length > 0 && versions.at(-1) !== routing.decision_version) {
        errors.push(issue("$.routing.decision_log", "latest version must match decision_version"));
      }
    }
  }
  if (routing.decision_version > 1 && !routing.decision_log?.length) {
    errors.push(issue("$.routing.decision_log", "required when decision_version exceeds 1"));
  }
  if (!Array.isArray(routing.reasons)) errors.push(issue("$.routing.reasons", "must be an array"));
}

function validateHistory(history, errors) {
  history.forEach((entry, index) => {
    const entryPath = `$.history[${index}]`;
    if (!isObject(entry)) {
      errors.push(issue(entryPath, "must be an object"));
      return;
    }
    const fields = new Set([
      "prior_phase",
      "next_phase",
      "reason",
      "result_hash",
      "timestamp",
      "runner_version",
    ]);
    validateExactFields(entry, fields, entryPath, errors);
    for (const field of fields) {
      requireField(entry, field, entryPath, errors);
    }
    if (!PHASES.includes(entry.prior_phase))
      errors.push(issue(`${entryPath}.prior_phase`, "invalid phase"));
    if (!PHASES.includes(entry.next_phase))
      errors.push(issue(`${entryPath}.next_phase`, "invalid phase"));
    if (typeof entry.reason !== "string" || !entry.reason)
      errors.push(issue(`${entryPath}.reason`, "required"));
    if (typeof entry.result_hash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(entry.result_hash)) {
      errors.push(issue(`${entryPath}.result_hash`, "must be a SHA-256 result hash"));
    }
    if (!isIsoDate(entry.timestamp))
      errors.push(issue(`${entryPath}.timestamp`, "must be an ISO date"));
  });
}

function validateStateEvidence(evidence, errors, routing) {
  if (!isObject(evidence)) {
    errors.push(issue("$.evidence", "must be an object"));
    return;
  }
  for (const [phase, evidenceSet] of Object.entries(evidence)) {
    const evidencePath = `$.evidence.${phase}`;
    if (!PHASES.includes(phase)) errors.push(issue(evidencePath, "unknown evidence phase"));
    if (!isObject(evidenceSet)) {
      errors.push(issue(evidencePath, "must be an object"));
      continue;
    }
    const fields = new Set([
      "commit",
      "records",
      "recorded_at",
      "verified_commit",
      "verified_at",
      "verification_records",
      "qa_run_count",
      "qa_run_anchors",
      "recovery_history",
    ]);
    validateExactFields(evidenceSet, fields, evidencePath, errors);
    for (const field of ["commit", "records", "recorded_at"]) {
      requireField(evidenceSet, field, evidencePath, errors);
    }
    if (
      evidenceSet.commit !== null &&
      (typeof evidenceSet.commit !== "string" || !evidenceSet.commit)
    ) {
      errors.push(issue(`${evidencePath}.commit`, "must be null or a commit string"));
    }
    if (!Array.isArray(evidenceSet.records)) {
      errors.push(issue(`${evidencePath}.records`, "must be an array"));
    } else {
      evidenceSet.records.forEach((record, index) =>
        validateEvidenceRecord(record, index, errors, `${evidencePath}.records`)
      );
    }
    if (!isIsoDate(evidenceSet.recorded_at)) {
      errors.push(issue(`${evidencePath}.recorded_at`, "must be an ISO date"));
    }
    if (Object.prototype.hasOwnProperty.call(evidenceSet, "qa_run_count")) {
      if (phase !== "qa") {
        errors.push(issue(`${evidencePath}.qa_run_count`, "is only valid for QA evidence"));
      } else if (!Number.isInteger(evidenceSet.qa_run_count) || evidenceSet.qa_run_count < 1) {
        errors.push(issue(`${evidencePath}.qa_run_count`, "must be a positive integer"));
      }
    }
    if (Object.prototype.hasOwnProperty.call(evidenceSet, "qa_run_anchors")) {
      if (phase !== "qa") {
        errors.push(issue(`${evidencePath}.qa_run_anchors`, "is only valid for QA evidence"));
      } else {
        validateQaRunAnchors(evidenceSet, evidencePath, errors);
      }
    }
    if (Object.hasOwn(evidenceSet, "recovery_history")) {
      if (!Object.hasOwn(RECOVERY_THRESHOLDS, phase))
        errors.push(
          issue(
            `${evidencePath}.recovery_history`,
            "is only valid for Design Critique and Review evidence"
          )
        );
      const history = evidenceSet.recovery_history;
      if (!Array.isArray(history) || !history.length || history.length > MAX_RECOVERY_ROUNDS)
        errors.push(
          issue(
            `${evidencePath}.recovery_history`,
            `requires 1 through ${MAX_RECOVERY_ROUNDS} retained report anchors`
          )
        );
      else
        history.forEach((anchor, index) => {
          const at = `${evidencePath}.recovery_history[${index}]`;
          const fields = new Set([
            "attempt",
            "round",
            "run_id",
            "commit",
            "outcome",
            "report",
            "decision_boundary",
          ]);
          if (!isObject(anchor)) {
            errors.push(issue(at, "must be an object"));
            return;
          }
          validateExactFields(anchor, fields, at, errors);
          for (const field of fields)
            if (field !== "decision_boundary") requireField(anchor, field, at, errors);
          for (const field of ["attempt", "round"])
            if (
              !Number.isInteger(anchor[field]) ||
              anchor[field] < 1 ||
              (field === "round" && anchor.round > MAX_RECOVERY_ROUNDS)
            )
              errors.push(issue(`${at}.${field}`, "must be a bounded positive integer"));
          const boundary = anchor.decision_boundary;
          const previousAnchor = history[index - 1];
          const loggedBoundary =
            phase === "review" &&
            index > 0 &&
            isObject(boundary) &&
            Object.keys(boundary).sort().join(",") ===
              "from_version,predecessor_sha256,recorded_at,to_version" &&
            Number.isInteger(boundary.from_version) &&
            boundary.from_version >= 1 &&
            Number.isInteger(boundary.to_version) &&
            boundary.to_version > boundary.from_version &&
            boundary.to_version <= routing?.decision_version &&
            boundary.predecessor_sha256 === previousAnchor?.report?.sha256 &&
            (routing?.decision_log || []).some(
              (entry) =>
                entry.version === boundary.to_version &&
                entry.recorded_at === boundary.recorded_at &&
                isIsoDate(entry.recorded_at) &&
                entry.reason?.trim()
            ) &&
            anchor.run_id !== previousAnchor.run_id &&
            anchor.round === 1 &&
            anchor.attempt > previousAnchor.attempt;
          if (boundary !== undefined && !loggedBoundary)
            errors.push(
              issue(
                `${at}.decision_boundary`,
                "requires the logged decision and exact predecessor binding"
              )
            );
          if (
            index > 0 &&
            !loggedBoundary &&
            !(
              history[index - 1].outcome === "passed" &&
              anchor.run_id !== history[index - 1].run_id &&
              anchor.round === 1
            ) &&
            (anchor.attempt <= history[index - 1].attempt ||
              anchor.round <= history[index - 1].round ||
              anchor.run_id !== history[index - 1].run_id)
          )
            errors.push(issue(at, "must preserve increasing attempts/rounds in the same run"));
          if (!new Set(["passed", "failed", "blocked", "deferred"]).has(anchor.outcome))
            errors.push(issue(`${at}.outcome`, "invalid outcome"));
          if (
            typeof anchor.run_id !== "string" ||
            !anchor.run_id ||
            !/^[a-f0-9]{40,64}$/.test(anchor.commit || "")
          )
            errors.push(issue(at, "requires run and source identity"));
          if (
            !isObject(anchor.report) ||
            typeof anchor.report.path !== "string" ||
            !anchor.report.path ||
            !/^[a-f0-9]{64}$/.test(anchor.report.sha256 || "") ||
            Object.keys(anchor.report).some((key) => !["path", "sha256"].includes(key))
          )
            errors.push(issue(`${at}.report`, "requires exact report path and SHA-256"));
        });
    }
    const hasVerifiedCommit = Object.prototype.hasOwnProperty.call(evidenceSet, "verified_commit");
    const hasVerifiedAt = Object.prototype.hasOwnProperty.call(evidenceSet, "verified_at");
    if (hasVerifiedCommit !== hasVerifiedAt) {
      errors.push(issue(evidencePath, "verified_commit and verified_at must be written together"));
    } else if (hasVerifiedCommit) {
      if (typeof evidenceSet.verified_commit !== "string" || !evidenceSet.verified_commit) {
        errors.push(issue(`${evidencePath}.verified_commit`, "must be a commit string"));
      }
      if (!isIsoDate(evidenceSet.verified_at)) {
        errors.push(issue(`${evidencePath}.verified_at`, "must be an ISO date"));
      }
      if (
        !Array.isArray(evidenceSet.verification_records) ||
        evidenceSet.verification_records.length === 0
      ) {
        errors.push(
          issue(`${evidencePath}.verification_records`, "must contain fresh passing evidence")
        );
      } else {
        evidenceSet.verification_records.forEach((record, index) =>
          validateEvidenceRecord(record, index, errors, `${evidencePath}.verification_records`)
        );
      }
    }
  }
}

function validateQaRunAnchors(evidenceSet, evidencePath, errors) {
  const anchors = evidenceSet.qa_run_anchors;
  if (!Array.isArray(anchors) || anchors.length === 0) {
    errors.push(issue(`${evidencePath}.qa_run_anchors`, "must be a non-empty array"));
    return;
  }
  if (!Number.isInteger(evidenceSet.qa_run_count)) {
    errors.push(issue(`${evidencePath}.qa_run_count`, "is required with QA run anchors"));
  } else if (anchors.length !== evidenceSet.qa_run_count) {
    errors.push(
      issue(`${evidencePath}.qa_run_anchors`, "must contain exactly qa_run_count entries")
    );
  }
  anchors.forEach((anchor, index) => {
    const anchorPath = `${evidencePath}.qa_run_anchors[${index}]`;
    if (!isObject(anchor)) {
      errors.push(issue(anchorPath, "must be an object"));
      return;
    }
    const fields = new Set(["run", "commit", "verdict", "report_sha256"]);
    validateExactFields(anchor, fields, anchorPath, errors);
    for (const field of fields) requireField(anchor, field, anchorPath, errors);
    if (anchor.run !== index + 1) {
      errors.push(issue(`${anchorPath}.run`, `must equal ${index + 1}`));
    }
    if (
      typeof anchor.commit !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(anchor.commit)
    ) {
      errors.push(issue(`${anchorPath}.commit`, "must be a Git object ID"));
    }
    if (!new Set(["pass", "pass-with-concerns", "fail", "blocked"]).has(anchor.verdict)) {
      errors.push(issue(`${anchorPath}.verdict`, "is invalid"));
    }
    if (typeof anchor.report_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(anchor.report_sha256)) {
      errors.push(issue(`${anchorPath}.report_sha256`, "must be a SHA-256 digest"));
    }
  });
}

function validateAttempts(attempts, errors) {
  if (!Array.isArray(attempts)) {
    errors.push(issue("$.attempts", "must be an array"));
    return;
  }
  attempts.forEach((attempt, index) => {
    const attemptPath = `$.attempts[${index}]`;
    if (!isObject(attempt)) {
      errors.push(issue(attemptPath, "must be an object"));
      return;
    }
    const fields = new Set([
      "phase",
      "attempt",
      "status",
      "summary",
      "commit",
      "recorded_at",
      "runtime",
    ]);
    validateExactFields(attempt, new Set([...fields, "qa_run"]), attemptPath, errors);
    if (Object.hasOwn(attempt, "qa_run")) {
      const binding = attempt.qa_run;
      if (
        attempt.phase !== "qa" ||
        !isObject(binding) ||
        !Number.isInteger(binding.run) ||
        binding.run < 1 ||
        typeof binding.report_sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(binding.report_sha256)
      ) {
        errors.push(issue(`${attemptPath}.qa_run`, "must bind a QA run number and report SHA-256"));
      } else {
        validateExactFields(
          binding,
          new Set(["run", "report_sha256"]),
          `${attemptPath}.qa_run`,
          errors
        );
      }
    }
    for (const field of fields) requireField(attempt, field, attemptPath, errors);
    if (!PHASES.includes(attempt.phase))
      errors.push(issue(`${attemptPath}.phase`, "invalid phase"));
    if (!Number.isInteger(attempt.attempt) || attempt.attempt < 1) {
      errors.push(issue(`${attemptPath}.attempt`, "must be a positive integer"));
    }
    if (!RESULT_STATUSES.has(attempt.status))
      errors.push(issue(`${attemptPath}.status`, "invalid status"));
    if (typeof attempt.summary !== "string" || !attempt.summary)
      errors.push(issue(`${attemptPath}.summary`, "required"));
    if (!isIsoDate(attempt.recorded_at))
      errors.push(issue(`${attemptPath}.recorded_at`, "must be an ISO date"));
    validateResultRuntime(attempt.runtime, errors, `${attemptPath}.runtime`);
  });
}

function validateBlockers(blockers, errors) {
  if (!Array.isArray(blockers)) {
    errors.push(issue("$.blockers", "must be an array"));
    return;
  }
  blockers.forEach((blocker, index) => {
    const blockerPath = `$.blockers[${index}]`;
    if (!isObject(blocker)) {
      errors.push(issue(blockerPath, "must be an object"));
      return;
    }
    for (const field of ["code", "reason", "phase", "recorded_at"]) {
      requireField(blocker, field, blockerPath, errors);
    }
    if (typeof blocker.code !== "string" || !blocker.code)
      errors.push(issue(`${blockerPath}.code`, "required"));
    if (typeof blocker.reason !== "string" || !blocker.reason)
      errors.push(issue(`${blockerPath}.reason`, "required"));
    if (!PHASES.includes(blocker.phase))
      errors.push(issue(`${blockerPath}.phase`, "invalid phase"));
    if (!isIsoDate(blocker.recorded_at))
      errors.push(issue(`${blockerPath}.recorded_at`, "must be an ISO date"));
    const hasResolvedAt = Object.prototype.hasOwnProperty.call(blocker, "resolved_at");
    const hasResolution = Object.prototype.hasOwnProperty.call(blocker, "resolution");
    if (hasResolvedAt !== hasResolution) {
      errors.push(issue(blockerPath, "resolved_at and resolution must be written together"));
    } else if (hasResolvedAt) {
      if (!isIsoDate(blocker.resolved_at)) {
        errors.push(issue(`${blockerPath}.resolved_at`, "must be an ISO date"));
      }
      if (typeof blocker.resolution !== "string" || !blocker.resolution.trim()) {
        errors.push(issue(`${blockerPath}.resolution`, "must be a non-empty string"));
      }
    }
  });
}

function validateResultEnvelope(result) {
  const errors = [];
  if (!isObject(result)) return [issue("$", "result must be an object")];
  validateExactFields(result, RESULT_TOP_LEVEL_FIELDS, "$", errors);
  for (const field of RESULT_TOP_LEVEL_FIELDS) requireField(result, field, "$", errors);
  if (result.schema_version !== 1) errors.push(issue("$.schema_version", "must equal 1"));
  if (typeof result.run_id !== "string" || !result.run_id)
    errors.push(issue("$.run_id", "required"));
  if (!PHASES.includes(result.phase)) errors.push(issue("$.phase", "invalid phase"));
  if (!Number.isInteger(result.attempt) || result.attempt < 1) {
    errors.push(issue("$.attempt", "must be a positive integer"));
  }
  if (!RESULT_STATUSES.has(result.status)) errors.push(issue("$.status", "invalid status"));
  if (typeof result.summary !== "string" || !result.summary.trim()) {
    errors.push(issue("$.summary", "must be a non-empty string"));
  }
  if (result.commit !== null && (typeof result.commit !== "string" || !result.commit)) {
    errors.push(issue("$.commit", "must be null or a commit string"));
  }
  if (!Array.isArray(result.files_changed)) {
    errors.push(issue("$.files_changed", "must be an array"));
  } else if (result.files_changed.some((file) => typeof file !== "string" || !file)) {
    errors.push(issue("$.files_changed", "entries must be non-empty strings"));
  }
  if (!Array.isArray(result.evidence)) {
    errors.push(issue("$.evidence", "must be an array"));
  } else {
    result.evidence.forEach((record, index) => validateEvidenceRecord(record, index, errors));
  }
  if (result.status === "blocked") {
    if (!isObject(result.blocker) || !result.blocker.code || !result.blocker.reason) {
      errors.push(issue("$.blocker", "blocked results require code and reason"));
    }
  } else if (result.blocker !== null) {
    errors.push(issue("$.blocker", "must be null unless status is blocked"));
  }
  validateResultRuntime(result.runtime, errors);
  return errors;
}

function validateEvidenceRecord(record, index, errors, basePath = "$.evidence") {
  errors.push(...evidenceRecordIssues(record, index, basePath));
}

function validateResultRuntime(runtime, errors, runtimePath = "$.runtime") {
  errors.push(...runtimeRecordIssues(runtime, runtimePath));
}

function validateResult(session, result, options = {}) {
  nativeContext.assertLive(session);
  const errors = [...validateResultEnvelope(result)];
  if (!isObject(session) || !isObject(result)) return errors;
  validateAstraRuntimeBinding(session.execution, result.runtime, errors, "$.runtime");
  if (result.run_id !== session.run_id)
    errors.push(issue("$.run_id", "does not match session run_id"));
  if (result.phase !== session.phase) errors.push(issue("$.phase", "does not match session phase"));
  if (result.attempt !== session.phase_attempt) {
    errors.push(issue("$.attempt", "does not match session phase_attempt"));
  }
  if (session.status !== "active")
    errors.push(issue("$.status", `session is ${session.status}, not active`));

  const metadata = resolvePhaseContract(session, options);
  if (result.status === "noop") {
    errors.push(
      issue("$.status", `${session.phase} cannot use noop; omit optional phases in routing`)
    );
  }
  if (result.status === "passed") {
    if (metadata?.requires_commit && !result.commit) {
      errors.push(issue("$.commit", `${session.phase} requires a commit`));
    }
    const requiredEvidenceKinds = metadata.required_evidence_kinds;
    if (requiredEvidenceKinds.length > 0) {
      const records = Array.isArray(result.evidence) ? result.evidence : [];
      const missingKinds = requiredEvidenceKinds.filter(
        (kind) => !records.some((record) => record?.kind === kind && record.exit_code === 0)
      );
      if (missingKinds.length > 0) {
        errors.push(
          issue(
            "$.evidence",
            `${session.phase} requires passing evidence: ${missingKinds.join(", ")}`
          )
        );
      }
      if (records.some((record) => Number.isInteger(record?.exit_code) && record.exit_code !== 0)) {
        errors.push(issue("$.evidence", "passed results cannot contain failing evidence"));
      }
    }
    validatePhaseEvidence(session, result, options, errors);
  } else if (session.phase === "qa" && new Set(["failed", "blocked"]).has(result.status)) {
    validateQaEvidence(session, result, errors, "$.evidence", { qaCandidate: "required" });
  }
  let scopedEvidence;
  if (
    Object.hasOwn(RECOVERY_THRESHOLDS, session.phase) &&
    new Set(["passed", "failed", "blocked"]).has(result.status)
  )
    scopedEvidence = validateScopedGateEvidence(session, result, errors, options.scopedMemo);

  if (result.commit)
    validateCommit(
      session,
      result.commit,
      options,
      errors,
      session.phase === "review" &&
        result.status === "failed" &&
        scopedEvidence?.outcome === "passed"
    );
  return errors;
}

// Anchors whose checked Design Director report parked its run. The anchor's
// stored fields are closed, so the checker's verdict travels beside it.
const PARKED_DIRECTOR_ANCHORS = new WeakSet();

// `memo`, when given, carries the mechanical-check result from one check of a
// record to its re-check, so one record runs them once.
function validateScopedGateEvidence(session, result, errors, memo = null) {
  const phase = session.phase;
  const history = session.evidence[phase]?.recovery_history || [];
  const records = (result.evidence || []).filter(
    (record) =>
      record.kind === "review" && record.exit_code === 0 && typeof record.artifact === "string"
  );
  const required =
    history.length > 0 ||
    (result.status !== "blocked" && session.phase_attempt >= RECOVERY_THRESHOLDS[phase]);
  if (!required && records.length === 0) return null; // Legacy reports/sessions remain readable.
  if (result.status === "blocked" && records.length === 0) return null; // A real unavailable dependency may block before capture.
  if (records.length !== 1 || !path.isAbsolute(records[0].artifact)) {
    errors.push(
      issue("$.evidence", `${phase} scoped recovery requires one checked absolute report artifact`)
    );
    return null;
  }
  const root = fs.realpathSync(session.source.worktree);
  try {
    const relative = path
      .relative(root, fs.realpathSync(records[0].artifact))
      .split(path.sep)
      .join("/");
    const input = readProjectInput(root, relative, 4 * 1024 * 1024);
    const report = JSON.parse(input.bytes.toString("utf8"));
    const failedVerification =
      phase === "review" &&
      result.status === "failed" &&
      report.outcome === "passed" &&
      (result.evidence || []).some((record) => {
        if (
          record.kind !== "test" ||
          !Number.isInteger(record.exit_code) ||
          record.exit_code <= 0 ||
          typeof record.artifact !== "string" ||
          !path.isAbsolute(record.artifact)
        )
          return false;
        try {
          return fs.lstatSync(record.artifact).isFile();
        } catch {
          return false;
        }
      });
    let checked;
    let policy;
    let round;
    let previous;
    let reviewContext = null;
    if (phase === "review") {
      const { checkReview, expandFromReport } = require("../review-check");
      checked = checkReview(
        expandFromReport({
          root,
          reportPath: relative,
          fromReport: true,
          verifyBrowser: false,
          ...(failedVerification ? { verifyGit: false, verifyFrozenGit: true } : {}),
        })
      );
      const targetInput = readProjectInput(root, report.target?.path, 4 * 1024 * 1024);
      const target = JSON.parse(targetInput.bytes.toString("utf8"));
      reviewContext = target.dev_context;
      policy = target.recovery_policy;
      round = report.review_round;
      previous = report.prior_report;
      if (
        failedVerification &&
        relative !== `${path.posix.dirname(report.target.path)}/report.json`
      )
        throw new Error("failed verification requires an immutable passing round checkpoint");
    } else if (require("./design-director-report").isDirectorReportPath(relative)) {
      // A Design Director report satisfies the same gate without the capture
      // chain. Its review number continues the retained lineage; a reset
      // restarts the director's round count, never the lineage.
      checked = require("./design-director-report").checkDesignDirector({
        root,
        reportPath: relative,
        commit: result.commit,
        runId: session.run_id,
      });
      policy = report.recovery_policy;
      round = report.review;
      previous = report.prior_report;
    } else {
      const namespace = require("./design-critique-capture-path").immutableCaptureRoute(
        `${path.posix.dirname(relative)}/route.json`
      );
      if (namespace?.attempt && namespace.attempt !== result.attempt)
        throw new Error("interrupted report must match its recorded Dev attempt");
      const { checkDesignCritique } = require("../design-critique-check");
      const base = require("../review-target").resolveTrustedBase(
        root,
        session.source.delivery_remote
      );
      checked = checkDesignCritique({
        root,
        routePath: report.route?.path,
        capturesPath: report.captures?.path,
        reportPath: relative,
        commit: result.commit,
        baseRef: base.ref,
        baseCommit: base.commit,
        verifyBrowser: false,
      });
      const reviewsInput = readProjectInput(root, report.reviews?.path, 4 * 1024 * 1024);
      const reviews = JSON.parse(reviewsInput.bytes.toString("utf8"));
      policy = reviews.recovery_policy;
      round = report.rounds;
      previous = reviews.rounds?.at(-1)?.previous_report;
    }
    if (!checked.ok)
      throw new Error(
        checked.issues
          .slice(0, 10)
          .map((item) => `${item.path}: ${item.message}`)
          .join("; ")
      );
    const commit = phase === "review" ? report.source?.commit : report.commit;
    if (commit !== result.commit) throw new Error("report source must equal result commit");
    // An approval passes only while the director path's mechanical checks
    // pass at the reviewed commit. They enforce only for declared surfaces.
    const mechanicalChecks = require("./design-director-mechanical");
    if (
      phase !== "review" &&
      result.status === "passed" &&
      require("./design-director-report").isDirectorReportPath(relative) &&
      mechanicalChecks.sessionSurfaces(session).length > 0
    ) {
      const memoKey = JSON.stringify([root, session.run_id, result.commit]);
      const mechanical =
        memo?.mechanical?.get(memoKey) ||
        mechanicalChecks.runMechanicalChecks({ root, session, commit: result.commit });
      if (memo) (memo.mechanical ||= new Map()).set(memoKey, mechanical);
      if (!mechanical.ok)
        throw new Error(
          `mechanical checks fail: ${mechanical.issues
            .slice(0, 5)
            .map((item) => `${item.check}: ${item.message}`)
            .join("; ")}`
        );
    }
    if (report.outcome !== result.status && !failedVerification)
      throw new Error(`report outcome ${report.outcome} contradicts ${result.status}`);
    if (required && policy !== RECOVERY_POLICY)
      throw new Error(
        "continued recovery requires scoped diagnosis policy; legacy evidence cannot reset a lineage"
      );
    const last = history.at(-1);
    if (phase === "design-critique" && last) {
      const { isDirectorReportPath } = require("./design-director-report");
      if (isDirectorReportPath(last.report.path) !== isDirectorReportPath(relative))
        throw new Error("cannot switch between capture and Director review in the same session");
      if (isDirectorReportPath(relative) && last.outcome === "passed") {
        if (history.some((anchor) => anchor.run_id === report.run_id))
          throw new Error("a new Director review requires a previously unused run name");
        const predecessor = readProjectInput(root, last.report.path, 4 * 1024 * 1024);
        if (
          crypto.createHash("sha256").update(predecessor.bytes).digest("hex") !== last.report.sha256
        )
          throw new Error("prior Design Director approval no longer matches its retained anchor");
      }
    }
    const startsAfterPass =
      last?.outcome === "passed" && report.run_id !== last.run_id && round === 1;
    // Match target creation's explicitly advanced Dev decision boundary. A new
    // report version alone cannot reset history: re-read the exact retained
    // predecessor target and require the runner's corresponding decision log.
    let startsAfterNewDecision = false;
    let decisionBoundary = null;
    if (
      last &&
      !startsAfterPass &&
      phase === "review" &&
      round === 1 &&
      report.run_id !== last.run_id &&
      reviewContext?.run_id === session.run_id &&
      reviewContext?.slug === session.slug &&
      reviewContext?.decision_version === session.routing.decision_version
    ) {
      const retained = readProjectInput(root, last.report.path, 4 * 1024 * 1024);
      if (crypto.createHash("sha256").update(retained.bytes).digest("hex") !== last.report.sha256)
        throw new Error("retained predecessor report binding changed");
      const oldReport = JSON.parse(retained.bytes);
      const oldTarget = readProjectInput(root, oldReport.target.path, 4 * 1024 * 1024);
      if (
        crypto.createHash("sha256").update(oldTarget.bytes).digest("hex") !==
        oldReport.target.sha256
      )
        throw new Error("retained predecessor target binding changed");
      const oldContext = JSON.parse(oldTarget.bytes).dev_context;
      const decision = session.routing.decision_log.find(
        (entry) =>
          entry.version === reviewContext.decision_version &&
          typeof entry.reason === "string" &&
          entry.reason.trim() &&
          isIsoDate(entry.recorded_at)
      );
      startsAfterNewDecision =
        oldContext?.run_id === session.run_id &&
        oldContext?.slug === session.slug &&
        Number.isInteger(oldContext?.decision_version) &&
        oldContext.decision_version < reviewContext.decision_version &&
        Boolean(decision);
      if (startsAfterNewDecision)
        decisionBoundary = {
          from_version: oldContext.decision_version,
          to_version: reviewContext.decision_version,
          predecessor_sha256: last.report.sha256,
          recorded_at: decision.recorded_at,
        };
    }
    if (
      last &&
      !startsAfterPass &&
      !startsAfterNewDecision &&
      (report.run_id !== last.run_id ||
        round !== last.round + 1 ||
        previous?.path !== last.report.path ||
        previous?.sha256 !== last.report.sha256)
    )
      throw new Error(
        "must continue the retained immediately prior report in the same run without replay or reset"
      );
    // Phase attempts include unavailable dependencies before any report exists.
    // Only checked report anchors establish report-round continuity; the report
    // checker validates any predecessor chain when importing a first anchor.
    const anchor = {
      attempt: result.attempt,
      round,
      run_id: report.run_id,
      commit,
      outcome: report.outcome,
      ...(decisionBoundary ? { decision_boundary: decisionBoundary } : {}),
      report: {
        path: relative,
        sha256: crypto.createHash("sha256").update(input.bytes).digest("hex"),
      },
    };
    if (checked.parks === true) PARKED_DIRECTOR_ANCHORS.add(anchor);
    return anchor;
  } catch (error) {
    errors.push(issue("$.evidence", `${phase} report: ${error.message}`));
    return null;
  }
}

function validateAstraRuntimeBinding(execution, runtime, errors, runtimePath, legacyRead = false) {
  if (!isObject(execution) || !isObject(runtime)) return;
  try {
    assertRuntimeMatchesAstraProfile({
      data: devModelProfiles,
      execution,
      runtime,
      legacyRead,
    });
  } catch (error) {
    errors.push(issue(runtimePath, error.message));
  }
}

function validatePhaseEvidence(session, result, options, errors) {
  if (session.phase === "readiness") validateReadinessEvidence(session, result, errors);
  if (session.phase === "implementation" && session.task.work_units.length > 0) {
    const incomplete = session.task.work_units.filter((unit) => unit.status !== "completed");
    if (incomplete.length > 0) {
      errors.push(
        issue(
          "$.evidence",
          `implementation cannot pass with incomplete work units: ${incomplete
            .map((unit) => `${unit.id}:${unit.status}`)
            .join(", ")}`
        )
      );
    }
  }
  if (session.phase === "qa") {
    validateQaEvidence(session, result, errors, "$.evidence", { qaCandidate: "required" });
  }
  if (session.phase === "ship") validateDeliveryEvidence(session, result, options, errors);
}

function evidenceArtifact(result, kind, errors) {
  const record = result.evidence.find(
    (candidate) => candidate?.kind === kind && candidate.exit_code === 0
  );
  if (!record || typeof record.artifact !== "string" || !path.isAbsolute(record.artifact)) {
    errors.push(issue("$.evidence", `${kind} evidence requires an absolute artifact path`));
    return null;
  }
  return record.artifact;
}

function validateQaEvidence(session, result, errors, basePath = "$.evidence", options = {}) {
  const resultStatus = result.status || "passed";
  const records = Array.isArray(result.evidence) ? result.evidence : [];
  const checkedReports = records.filter(
    (record) => record?.kind === "test" && record.exit_code === 0
  );
  if (checkedReports.length !== 1) {
    errors.push(issue(basePath, "QA requires exactly one successful report-check evidence record"));
    return;
  }
  if (
    typeof checkedReports[0].command !== "string" ||
    !/qa-report-check(?:\.js)?(?:\s|$)/i.test(checkedReports[0].command)
  ) {
    errors.push(
      issue(basePath, "QA test evidence must record the executed qa-report-check command")
    );
  }
  if (
    options.requireQaCandidateCommand === true &&
    !/--qa-candidate(?:\s|$)/.test(checkedReports[0].command || "")
  ) {
    errors.push(
      issue(basePath, "QA recertification evidence must record --qa-candidate validation")
    );
  }
  if (
    options.requireQaHistoryAnchorCommand === true &&
    !/--qa-history-anchor(?:\s|$)/.test(checkedReports[0].command || "")
  ) {
    errors.push(
      issue(basePath, "QA history anchoring evidence must record --qa-history-anchor validation")
    );
  }
  if (
    new Set(["failed", "blocked"]).has(resultStatus) &&
    !/--allow-nonpassing(?:\s|$)/.test(checkedReports[0].command)
  ) {
    errors.push(
      issue(basePath, "failed or blocked QA evidence must record --allow-nonpassing validation")
    );
  }
  if (typeof result.commit !== "string" || !result.commit) {
    errors.push(issue(basePath, "every QA verdict requires a commit-bound report"));
    return;
  }
  const reportPath = checkedReports[0].artifact;
  if (typeof reportPath !== "string" || !path.isAbsolute(reportPath)) {
    errors.push(issue(basePath, "QA test evidence requires an absolute report artifact path"));
    return;
  }
  const checked = checkQaReport({
    session,
    reportPath,
    expectedCommit: result.commit,
    requirePassing: resultStatus === "passed",
    qaCandidate: options.qaCandidate,
    qaHistoryAnchor: options.qaHistoryAnchor,
    requireCoverageIdentity: options.requireCoverageIdentity,
  });
  for (const reportIssue of checked.issues) {
    errors.push(issue(basePath, `QA report ${reportIssue.path}: ${reportIssue.message}`));
  }
  const expectedVerdicts =
    resultStatus === "passed"
      ? new Set(["pass", "pass-with-concerns"])
      : resultStatus === "blocked"
        ? new Set(["blocked"])
        : new Set(["fail"]);
  if (!expectedVerdicts.has(checked.verdict)) {
    errors.push(
      issue(basePath, `QA report verdict ${checked.verdict} contradicts ${resultStatus}`)
    );
  }
  return checked;
}

function verifyRfcReadinessProvenance(session) {
  const errors = [];
  validateReadinessEvidence(
    session,
    {
      evidence: [{ kind: "rfc-readiness", exit_code: 0, artifact: session.task.rfc_sidecar.path }],
    },
    errors
  );
  if (errors.length) throw validationError("RFC readiness provenance invalid", errors);
}

function validateReadinessEvidence(session, result, errors) {
  if (session.task.native) {
    nativeContext.assertLive(session);
    const artifact = evidenceArtifact(result, "rfc-readiness", errors);
    const entry = session.task.native.entries.find((item) => item.role === "rfc");
    if (artifact !== path.join(session.task.native.snapshot_root, entry.path))
      errors.push(issue("$.evidence", "Native readiness must identify the pinned RFC snapshot"));
    return;
  }
  const sidecarPath = evidenceArtifact(result, "rfc-readiness", errors);
  if (!sidecarPath) return;
  const htmlPath = sidecarPath.replace(/\.json$/i, ".html");
  const approvalPath = sidecarPath.replace(/\.json$/i, ".approval.json");
  if (htmlPath === sidecarPath) {
    errors.push(issue("$.evidence", "rfc-readiness artifact must be an RFC JSON sidecar"));
    return;
  }
  try {
    const sidecarBytes = fs.readFileSync(sidecarPath);
    const sidecar = JSON.parse(sidecarBytes.toString("utf8"));
    const html = fs.readFileSync(htmlPath, "utf8");
    const validation = validateRfcSidecar(sidecar, sidecarPath, {
      expectedSlug: session.slug,
      htmlPath,
      storedHash: extractSidecarHash(html),
      sidecarHash: `sha256:${sha256Hex(sidecarBytes)}`,
      repoRoot: findGitRoot(path.dirname(sidecarPath)),
      requireCurrentDesignContext: true,
      previewSourceRoot: session.task.preview_source_root,
    });
    if (!validation.ok) {
      errors.push(
        issue(
          "$.evidence",
          `RFC readiness artifact is invalid: ${validation.issues.map((entry) => entry.message).join("; ")}`
        )
      );
    }
    let verified = null;
    try {
      verified = verifyRfcApproval({
        sidecarPath,
        slug: session.slug,
        archiveRepoRoot: session.source.repo_root,
      });
    } catch (error) {
      errors.push(issue("$.evidence", `RFC readiness rejected: ${error.message}`));
    }
    // Design-context drift is reported even when the approval itself fails, so
    // one readiness attempt surfaces every recertification the operator owes.
    const archived = verified?.archived ?? readReadinessArchive(session, approvalPath);
    const artifactRepoRoot = verified?.artifact_repo_root ?? findContainingGitRoot(sidecarPath);
    if (archived && artifactRepoRoot) {
      validateRfcReadinessDesignContext(
        {
          archived,
          artifactRepoRoot,
          devContext: session.task.design_context,
          sidecarContext: sidecar.design_context,
          previewSourceRoot: session.task.preview_source_root,
        },
        errors
      );
    }
  } catch (error) {
    errors.push(issue("$.evidence", `could not verify RFC readiness artifact: ${error.message}`));
  }
}

function validateRfcReadinessDesignContext(
  { archived, artifactRepoRoot, devContext, sidecarContext, previewSourceRoot },
  errors
) {
  const contexts = [
    ["completed RFC run", archived.context?.design_context],
    ["Dev intake", devContext],
  ];
  for (const [label, context] of contexts) {
    if (context === null || context === undefined) {
      errors.push(
        issue(
          "$.evidence",
          `${label} has legacy unbound design_context; recertify RFC intake and reroute the current sidecar`
        )
      );
      continue;
    }
    try {
      validateDesignContext(context, `${label} design_context`, {
        repoRoot: artifactRepoRoot,
        previewSourceRoot: previewSourceRoot || archived.context?.preview_source_root,
        requireCurrentPrototypeIdentity: true,
        requireExperienceClassification: true,
      });
    } catch (error) {
      errors.push(issue("$.evidence", error.message));
      continue;
    }
    if (canonicalJson(context) !== canonicalJson(sidecarContext)) {
      errors.push(
        issue("$.evidence", `${label} design_context must exactly match the approved RFC sidecar`)
      );
    }
  }
}

function readReadinessArchive(session, approvalPath) {
  try {
    const runId = JSON.parse(fs.readFileSync(approvalPath, "utf8"))?.run_id;
    if (typeof runId !== "string" || !RFC_RUN_ID_PATTERN.test(runId)) return null;
    return readCompletedRun(session.source.repo_root, session.slug, runId);
  } catch {
    return null;
  }
}

function validateDeliveryEvidence(session, result, options, errors) {
  const headless = session.execution.mode === "headless";
  const requiredActions = headless
    ? ["push_feature_branch", "create_pr"]
    : ["push_feature_branch", "create_pr", "merge"];
  for (const action of requiredActions) {
    if (session.authority[action] !== true) {
      errors.push(issue("$.evidence", `ship requires explicit ${action} authority`));
    }
  }
  const receiptPath = evidenceArtifact(result, "delivery", errors);
  if (!receiptPath) return;
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  } catch (error) {
    errors.push(issue("$.evidence", `could not read delivery receipt: ${error.message}`));
    return;
  }
  const required = [
    "schema_version",
    "pr_number",
    "pr_url",
    "state",
    "merge_sha",
    "head_branch",
    "feature_commit",
  ];
  const optional = ["release_transaction_sha256", "release_tag"];
  if (
    !isObject(receipt) ||
    required.some((field) => !Object.hasOwn(receipt, field)) ||
    Object.keys(receipt).some((field) => !required.includes(field) && !optional.includes(field))
  ) {
    errors.push(issue("$.evidence", "delivery receipt is missing required fields"));
    return;
  }
  const transactionPath = path.join(
    session.source.repo_root,
    ".pm",
    "dev-sessions",
    session.slug,
    "ship",
    "release-transaction.json"
  );
  if (fs.existsSync(transactionPath)) {
    try {
      const transactionBytes = fs.readFileSync(transactionPath);
      const transaction = JSON.parse(transactionBytes.toString("utf8"));
      const issues = transactionIssues(transaction);
      const requiredEffects = headless ? ["push", "create-pr"] : ["push", "create-pr", "merge"];
      if (
        issues.length > 0 ||
        transaction.run_id !== session.run_id ||
        transaction.release.prepared_commit !== result.commit ||
        receipt.release_transaction_sha256 !== `sha256:${sha256Hex(transactionBytes)}` ||
        receipt.release_tag !== transaction.release.tag ||
        requiredEffects.some((name) => transaction.effects[name]?.status !== "verified") ||
        (!headless &&
          transaction.effects.merge?.verified_receipt?.receipt?.merge_sha !== receipt.merge_sha) ||
        (transaction.release.mode === "versioned" &&
          !headless &&
          transaction.effects["place-main-tag"]?.status !== "verified")
      ) {
        errors.push(
          issue("$.evidence", "delivery receipt does not match the verified release transaction")
        );
        return;
      }
    } catch (error) {
      errors.push(issue("$.evidence", `could not verify release transaction: ${error.message}`));
      return;
    }
  }
  if (
    receipt.schema_version !== 1 ||
    !Number.isInteger(receipt.pr_number) ||
    receipt.pr_number < 1 ||
    typeof receipt.pr_url !== "string" ||
    !receipt.pr_url.startsWith("https://") ||
    receipt.state !== (headless ? "OPEN" : "MERGED") ||
    receipt.head_branch !== session.source.branch ||
    receipt.feature_commit !== result.commit ||
    (headless
      ? receipt.merge_sha !== null
      : typeof receipt.merge_sha !== "string" || !receipt.merge_sha)
  ) {
    errors.push(
      issue("$.evidence", "delivery receipt does not match the session and merged state")
    );
    return;
  }
  try {
    const observed = (options.verifyDelivery || defaultVerifyDelivery)(receipt, session);
    try {
      bindEffectReceipt({
        effect: "pull-request-delivery",
        target: {
          number: receipt.pr_number,
          url: receipt.pr_url,
          head_branch: receipt.head_branch,
          feature_commit: receipt.feature_commit,
        },
        authorityActions: requiredActions,
        attempt: result.attempt,
        receipt: { state: receipt.state, merge_sha: receipt.merge_sha },
        observation: {
          target: {
            number: observed.number,
            url: observed.url,
            head_branch: observed.headRefName,
            feature_commit: observed.headRefOid,
          },
          receipt: {
            state: observed.state,
            merge_sha: headless ? null : observed.mergeCommit?.oid,
          },
        },
      });
    } catch {
      errors.push(
        issue("$.evidence", "delivery receipt does not match observed pull-request state")
      );
    }
  } catch (error) {
    errors.push(
      issue("$.evidence", `could not verify pull-request delivery state: ${error.message}`)
    );
  }
}

function defaultVerifyDelivery(receipt, session) {
  const output = execFileSync(
    "gh",
    [
      "pr",
      "view",
      String(receipt.pr_number),
      "--json",
      "number,url,state,mergeCommit,headRefName,headRefOid",
    ],
    {
      cwd: session.source.worktree,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  return JSON.parse(output);
}

function validateCommit(session, commit, options, errors, allowAncestor = false) {
  const isReachable = options.isCommitReachable || defaultCommitReachable;
  const branchHead = options.branchHead || defaultBranchHead;
  try {
    if (!isReachable(session, commit)) {
      errors.push(issue("$.commit", "is not reachable from the session branch"));
      return;
    }
    const current = branchHead(session);
    if (current && current !== commit && !allowAncestor) {
      errors.push(issue("$.commit", `is stale; current branch head is ${current}`));
    }
  } catch (error) {
    errors.push(issue("$.commit", `could not validate commit: ${error.message}`));
  }
}

function defaultCommitReachable(session, commit) {
  try {
    const currentBranch = runGit(session.source.worktree, ["branch", "--show-current"]);
    if (currentBranch !== session.source.branch) return false;
    runGit(session.source.worktree, ["merge-base", "--is-ancestor", commit, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function defaultBranchHead(session) {
  const currentBranch = runGit(session.source.worktree, ["branch", "--show-current"]);
  if (currentBranch !== session.source.branch) {
    throw new Error(
      `worktree branch drift: expected ${session.source.branch}, observed ${currentBranch || "detached"}`
    );
  }
  return runGit(session.source.worktree, ["rev-parse", "HEAD"]);
}

function candidateAuthorityForState(state) {
  if (!CANDIDATE_STATE_SET.has(state)) throw new Error(`invalid candidate state: ${String(state)}`);
  return {
    push_feature_branch: state === "review-candidate",
    create_draft_pr: state === "review-candidate",
    certify: state === "review-converged",
    ready_for_review: state === "merge-ready",
    auto_merge: false,
    merge: false,
  };
}

function defaultCandidate() {
  return {
    state: "implementation",
    route: "comprehensive",
    route_reasons: ["Comprehensive delivery is the default until every candidate fact is proven"],
    affected_identity: null,
    review_requirements: [],
    repository_capability_identity: null,
    gate_plan_identity: null,
    invalidation: null,
    transition_history: [],
    external_effect_started_at: null,
    authority: candidateAuthorityForState("implementation"),
  };
}

function classifyDeliveryCandidate(facts) {
  if (!isObject(facts)) {
    return {
      route: "comprehensive",
      eligible: false,
      reasons: ["delivery candidate facts are missing"],
    };
  }
  const reasons = [];
  if (!["XS", "S"].includes(facts.size)) {
    reasons.push(
      facts.size === undefined || facts.size === null
        ? "task size is unknown"
        : `size ${String(facts.size)} is not eligible`
    );
  }
  const appRoot = normalizeRepositoryPath(facts.app_root);
  if (!appRoot) reasons.push("app root is unknown");
  const changedPaths = Array.isArray(facts.changed_paths)
    ? facts.changed_paths.map(normalizeRepositoryPath)
    : null;
  if (!changedPaths || changedPaths.length === 0 || changedPaths.some((entry) => !entry)) {
    reasons.push("changed paths are unknown or malformed");
  } else if (
    appRoot &&
    changedPaths.some((entry) => entry !== appRoot && !entry.startsWith(`${appRoot}/`))
  ) {
    reasons.push(`a changed path is outside app root ${appRoot}`);
  }
  if (facts.dependency_scope !== "app-local") {
    reasons.push(
      facts.dependency_scope
        ? `dependency scope ${String(facts.dependency_scope)} is not app-local`
        : "dependency scope is unknown"
    );
  }
  if (
    typeof facts.configuration_identity !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(facts.configuration_identity)
  ) {
    reasons.push("configuration identity is unknown");
  }
  if (!isObject(facts.risk)) {
    reasons.push("risk facts are unknown");
  } else {
    for (const name of CANDIDATE_RISK_FACTS) {
      if (facts.risk[name] === true) reasons.push(`${name} risk is present`);
      else if (facts.risk[name] !== false) reasons.push(`${name} risk is unknown`);
    }
    for (const name of Object.keys(facts.risk)) {
      if (!CANDIDATE_RISK_FACTS.includes(name))
        reasons.push(`unknown risk fact ${name} is present`);
    }
  }
  if (reasons.length > 0) return { route: "comprehensive", eligible: false, reasons };
  return {
    route: "review-candidate",
    eligible: true,
    reasons: [
      `${facts.size} change is confined to ${appRoot} with known app-local dependencies and no listed risk`,
    ],
  };
}

function normalizeRepositoryPath(value) {
  if (typeof value !== "string" || !value.trim() || path.isAbsolute(value)) return null;
  const normalized = path.posix.normalize(value.trim().replaceAll("\\", "/")).replace(/^\.\//, "");
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized.replace(/\/$/, "");
}

function transitionCandidate(session, input, options = {}) {
  assertValidSession(session);
  if (!isObject(input) || !CANDIDATE_STATE_SET.has(input.state)) {
    throw new Error(`invalid candidate target state: ${String(input?.state)}`);
  }
  if (typeof input.reason !== "string" || !input.reason.trim()) {
    throw new Error("candidate transition requires a non-empty reason");
  }
  const current = session.candidate.state;
  const allowed = {
    implementation: ["review-candidate", "invalidated"],
    "review-candidate": ["reviewing", "invalidated"],
    reviewing: ["review-candidate", "review-converged", "invalidated"],
    "review-converged": ["certifying", "invalidated"],
    certifying: ["base-check", "invalidated"],
    "base-check": ["merge-ready", "invalidated"],
    "merge-ready": ["invalidated"],
    invalidated: ["implementation"],
  };
  if (!allowed[current].includes(input.state)) {
    throw new Error(`invalid candidate transition: ${current} -> ${input.state}`);
  }
  if (input.state === "review-candidate" && session.candidate.route !== "review-candidate") {
    throw new Error("comprehensive route cannot enter review-candidate");
  }
  const timestamp = options.now || new Date().toISOString();
  if (!isIsoDate(timestamp)) throw new Error("candidate transition timestamp must be an ISO date");
  const next = structuredClone(session);
  if (current === "invalidated" && input.state === "implementation") {
    const transitionHistory = next.candidate.transition_history;
    next.candidate = { ...defaultCandidate(), transition_history: transitionHistory };
  }
  next.candidate.state = input.state;
  next.candidate.authority = candidateAuthorityForState(input.state);
  next.candidate.transition_history.push({
    from: current,
    to: input.state,
    reason: input.reason.trim(),
    recorded_at: timestamp,
  });
  next.candidate.invalidation =
    input.state === "invalidated"
      ? { reason: input.reason.trim(), recorded_at: timestamp }
      : input.state === "implementation"
        ? null
        : next.candidate.invalidation;
  if (input.external_effect_started_at !== undefined) {
    if (next.candidate.external_effect_started_at !== null) {
      throw new Error("candidate external effect start is already recorded");
    }
    if (input.state !== "review-candidate" || !isIsoDate(input.external_effect_started_at)) {
      throw new Error("external_effect_started_at requires review-candidate and an ISO date");
    }
    next.candidate.external_effect_started_at = input.external_effect_started_at;
  }
  next.updated_at = timestamp;
  assertValidSession(next);
  return next;
}

function refreshCandidateIdentities(session, input, options = {}) {
  assertValidSession(session);
  if (session.candidate.route !== "review-candidate") {
    throw new Error("candidate identity refresh requires the review-candidate route");
  }
  if (!new Set(["implementation", "reviewing"]).has(session.candidate.state)) {
    throw new Error(
      `candidate identity refresh is unavailable in state ${session.candidate.state}`
    );
  }
  if (!isObject(input)) throw new Error("candidate identity refresh input is required");
  for (const [name, value] of [
    ["affected identity", input.affectedIdentity],
    ["repository capability identity", input.repositoryCapabilityIdentity],
    ["gate plan identity", input.gatePlanIdentity],
  ]) {
    if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) {
      throw new Error(`${name} must be a sha256 identity`);
    }
  }
  const currentHead = (options.branchHead || defaultBranchHead)(session);
  if (input.commit !== currentHead) {
    throw new Error(`candidate identity refresh commit must equal current HEAD ${currentHead}`);
  }
  const timestamp = options.now || new Date().toISOString();
  if (!isIsoDate(timestamp))
    throw new Error("candidate identity refresh timestamp must be an ISO date");
  const next = structuredClone(session);
  next.candidate.affected_identity = input.affectedIdentity;
  next.candidate.repository_capability_identity = input.repositoryCapabilityIdentity;
  next.candidate.gate_plan_identity = input.gatePlanIdentity;
  next.updated_at = timestamp;
  assertValidSession(next);
  return next;
}

function markCandidateExternalEffectStarted(session, options = {}) {
  assertValidSession(session);
  if (session.candidate.state !== "review-candidate") {
    throw new Error("candidate external effects can start only in review-candidate");
  }
  if (session.candidate.external_effect_started_at !== null) {
    throw new Error("candidate external effect start is already recorded");
  }
  const timestamp = options.now || new Date().toISOString();
  if (!isIsoDate(timestamp))
    throw new Error("candidate external effect timestamp must be an ISO date");
  const next = structuredClone(session);
  next.candidate.external_effect_started_at = timestamp;
  next.updated_at = timestamp;
  assertValidSession(next);
  return next;
}

function createSession(options) {
  if (!options || !options.slug || !options.sourceDir) {
    throw new Error("createSession requires slug and sourceDir");
  }
  const sourceDir = path.resolve(options.sourceDir);
  let repoRoot;
  try {
    repoRoot = path.resolve(runGit(sourceDir, ["rev-parse", "--show-toplevel"]));
  } catch {
    throw new Error(`source directory is not a Git worktree: ${sourceDir}`);
  }
  const slug = normalizeSlug(options.slug);
  const now = options.now || new Date().toISOString();
  const branch = gitValue(sourceDir, ["branch", "--show-current"], "detached");
  const head = gitValue(sourceDir, ["rev-parse", "HEAD"], "unknown");
  const defaultBranch = detectDefaultBranch(sourceDir);
  if (
    !options.allowSlugMismatch &&
    branch !== defaultBranch &&
    normalizeSlug(deriveSessionSlug(branch)) !== slug
  ) {
    throw new Error(
      `slug ${slug} does not match current branch ${branch} (${deriveSessionSlug(branch)})`
    );
  }
  const loopWorker = process.env.PM_LOOP_WORKER === "1";
  if (loopWorker && options.mode && options.mode !== "headless") {
    throw new Error("PM_LOOP_WORKER=1 requires execution mode headless");
  }
  const session = {
    schema_version: DEV_SESSION_SCHEMA_VERSION,
    run_id: options.runId || generateRunId(),
    slug,
    status: "active",
    phase: "intake",
    phase_attempt: 1,
    created_at: now,
    updated_at: now,
    source: {
      repo_root: repoRoot,
      worktree: repoRoot,
      branch,
      default_branch: defaultBranch,
      base_commit: head,
      delivery_remote: "origin",
    },
    task: {
      reference: options.task || null,
      rfc_sidecar: null,
      proposal: null,
      design_context: null,
      kind: options.kind || "unknown",
      size: options.size || "unknown",
      risk: defaultRisk(),
      risk_tier: "unassessed",
      acceptance_criteria: [],
      work_units: [],
    },
    execution: {
      profile: options.profile || "inherit",
      runtime: options.runtime || "inline",
      model: options.model || "inherit",
      reasoning: options.reasoning || "inherit",
      mode: loopWorker ? "headless" : options.mode || "inline",
      runtime_session_id: null,
    },
    authority: {
      local_writes: true,
      commit: true,
      push_feature_branch: false,
      create_pr: false,
      merge: false,
      tracker_updates: false,
    },
    authority_log: [],
    routing: {
      required_phases: [...PHASES],
      required_gates: ["tdd", "review", "verification"],
      review_mode: "full",
      decision_version: 1,
      decision_log: [],
      reasons: ["Compatibility route until intake records observed risk"],
    },
    candidate: defaultCandidate(),
    evidence: {},
    attempts: [],
    blockers: [],
    history: [],
    migration: null,
  };
  assertValidSession(session);
  return session;
}

// The standing merge authorization travels with the approved proposal. A
// direct proposal route carries it from the proposal's approval audit. An RFC
// route names the approved proposal it was derived from in
// `merge_authorization_proposal_path`; the proposal must share the RFC's slug
// and exact design context. Anything else carries no authorization.
function standingMergeLedger({
  proposalIdentity,
  proposalApproval,
  facts,
  rfcSidecar,
  designContext,
  previewSourceRoot,
}) {
  if (proposalIdentity) {
    if (facts.merge_authorization_proposal_path !== undefined)
      throw new Error("merge_authorization_proposal_path applies only to an RFC route");
    if (!proposalApproval?.merge_authorization) return null;
    return withDurableRevocation(
      buildSessionLedger(proposalApproval.merge_authorization, proposalIdentity)
    );
  }
  const named = facts.merge_authorization_proposal_path;
  if (named === undefined || named === null) return null;
  if (!rfcSidecar)
    throw new Error("merge_authorization_proposal_path needs an approved RFC sidecar route");
  if (typeof named !== "string" || !path.isAbsolute(named))
    throw new Error("merge_authorization_proposal_path must be an absolute path");
  const proposalPath = fs.realpathSync(named);
  const canonical = readApprovedProposal(proposalPath, {
    projectRoot: fs.realpathSync(findGitRoot(path.dirname(proposalPath))),
    previewSourceRoot,
    requireCurrentPrototypeIdentity: true,
    requireExperienceClassification: true,
  });
  if (canonical.contract.slug !== rfcSidecar.slug)
    throw new Error("the merge authorization proposal must share the RFC's slug");
  if (canonicalJson(canonical.contract.design_context ?? null) !== canonicalJson(designContext))
    throw new Error("the merge authorization proposal's design context differs from the RFC's");
  if (!canonical.approval.merge_authorization) return null;
  const ledger = buildSessionLedger(canonical.approval.merge_authorization, {
    path: proposalPath,
    proposal_id: canonical.contract.proposal_id,
    slug: canonical.contract.slug,
    revision: canonical.contract.revision,
    content_sha256: canonical.contract.content_sha256,
    decision_id: canonical.approval.decision_id,
  });
  return withDurableRevocation(ledger);
}

// A revocation recorded against this exact approval in an earlier session
// carries into the new session's ledger.
function withDurableRevocation(ledger) {
  return applyRevocationRecord(ledger, readMergeRevocations(ledger.proposal.path));
}

function applyRouting(session, facts, options = {}) {
  assertValidSession(session);
  if (session.status !== "active" || session.phase !== "intake") {
    throw new Error("routing can only be recorded during an active intake phase");
  }
  const previewSourceRoot = facts.preview_source_root;
  if (
    previewSourceRoot !== undefined &&
    (typeof previewSourceRoot !== "string" || !path.isAbsolute(previewSourceRoot))
  )
    throw new Error("preview_source_root must be an explicitly selected absolute worktree path");
  let effectiveFacts = facts;
  let proposalIdentity = null;
  let proposalApproval = null;
  let proposalDesignContext = null;
  if (typeof facts.proposal_path === "string" && facts.proposal_path.trim()) {
    const proposalPath = fs.realpathSync(path.resolve(facts.proposal_path));
    const projectRoot = fs.realpathSync(findGitRoot(path.dirname(proposalPath)));
    const canonical = readApprovedProposal(proposalPath, {
      projectRoot,
      previewSourceRoot,
      requireCurrentPrototypeIdentity: true,
      requireExperienceClassification: true,
    });
    if (!canonical.contract.design_context) {
      throw new Error(
        "approved canonical proposal lacks durable design_context; return to pm:groom to recertify design intent"
      );
    }
    proposalDesignContext = structuredClone(canonical.contract.design_context);
    if (
      facts.design_context !== undefined &&
      canonicalJson(facts.design_context) !== canonicalJson(proposalDesignContext)
    ) {
      throw new Error("Dev design_context contradicts the canonical proposal execution contract");
    }
    const contractCriteria = canonical.contract.acceptance_criteria.map(formatProposalCriterion);
    if (facts.size !== undefined && facts.size !== canonical.contract.size)
      throw new Error(
        `Dev size ${facts.size} contradicts canonical proposal size ${canonical.contract.size}`
      );
    if (
      facts.acceptance_criteria !== undefined &&
      JSON.stringify(facts.acceptance_criteria) !== JSON.stringify(contractCriteria)
    )
      throw new Error(
        "Dev acceptance_criteria contradict the canonical proposal execution contract"
      );
    effectiveFacts = {
      ...facts,
      reference: proposalPath,
      size: canonical.contract.size,
      acceptance_criteria: contractCriteria,
      design_context: proposalDesignContext,
    };
    proposalApproval = canonical.approval;
    proposalIdentity = {
      path: proposalPath,
      kind: canonical.kind,
      trusted_approval: true,
      proposal_id: canonical.contract.proposal_id,
      slug: canonical.contract.slug,
      revision: canonical.contract.revision,
      lifecycle: canonical.contract.lifecycle,
      content_sha256: canonical.contract.content_sha256,
      approved_proposal_sha256: canonical.approval.proposal_sha256,
      decision_id: canonical.approval.decision_id,
      decision_sha256: canonical.approval.decision_sha256,
    };
  }
  const hasDesignContract = Boolean(session.task.native || proposalIdentity || options.rfcSidecar);
  if (
    !hasDesignContract &&
    ((effectiveFacts.design_context !== undefined && effectiveFacts.design_context !== null) ||
      (Array.isArray(effectiveFacts.work_units) &&
        effectiveFacts.work_units.some(
          (unit) =>
            unit?.contract?.design_context !== undefined && unit?.contract?.design_context !== null
        )))
  ) {
    throw new Error(
      "non-proposal Dev design_context requires approved proposal or RFC sidecar provenance"
    );
  }
  const effectiveDesignContext = proposalDesignContext || effectiveFacts.design_context || null;
  if (effectiveDesignContext) {
    const contractPath =
      session.task.native?.snapshot_root || options.rfcSidecar?.path || proposalIdentity?.path;
    validateDesignContext(effectiveDesignContext, "Dev design_context", {
      previewSourceRoot,
      repoRoot:
        session.task.native?.snapshot_root ||
        (contractPath ? findGitRoot(path.dirname(contractPath)) : undefined),
      requireCurrentPrototypeIdentity: true,
      requireExperienceClassification: true,
    });
  }
  const designContexts = [
    effectiveDesignContext,
    ...(Array.isArray(effectiveFacts.work_units)
      ? effectiveFacts.work_units.map((unit) => unit?.contract?.design_context)
      : []),
  ].filter(Boolean);
  if (designContexts.some((context) => context.ui_impact === true)) {
    effectiveFacts = {
      ...effectiveFacts,
      risk: {
        ...(isObject(effectiveFacts.risk) ? effectiveFacts.risk : {}),
        ui: Math.max(effectiveFacts.risk?.ui || 0, 1),
      },
    };
  }
  const route = routeDevWork(effectiveFacts);
  const next = structuredClone(session);
  next.task.reference = effectiveFacts.reference ?? next.task.reference;
  if (previewSourceRoot !== undefined)
    next.task.preview_source_root = fs.realpathSync(previewSourceRoot);
  else delete next.task.preview_source_root;
  next.task.proposal = proposalIdentity;
  const mergeLedger = standingMergeLedger({
    proposalIdentity,
    proposalApproval,
    facts,
    rfcSidecar: options.rfcSidecar,
    designContext: effectiveDesignContext,
    previewSourceRoot,
  });
  if (mergeLedger) next.merge_authorization = mergeLedger;
  else delete next.merge_authorization;
  next.task.design_context = effectiveDesignContext
    ? structuredClone(effectiveDesignContext)
    : null;
  next.task.kind = route.kind;
  next.task.size = route.size;
  next.task.risk = {
    ...route.risk.dimensions,
    destructive_data: route.risk.destructive_data,
  };
  next.task.risk_tier = route.risk_tier;
  if (effectiveFacts.ui_platform !== undefined) {
    if (!["web", "mobile", "mixed", "unknown"].includes(effectiveFacts.ui_platform))
      throw new TypeError("ui_platform must be web, mobile, mixed, or unknown");
    next.task.ui_platform = effectiveFacts.ui_platform;
  } else delete next.task.ui_platform;
  if (!route.required_gates.includes("tdd"))
    next.task.non_behavioral_reason = effectiveFacts.non_behavioral_reason.trim();
  else delete next.task.non_behavioral_reason;
  if (effectiveFacts.acceptance_criteria !== undefined) {
    if (!Array.isArray(effectiveFacts.acceptance_criteria)) {
      throw new TypeError("acceptance_criteria must be an array");
    }
    next.task.acceptance_criteria = structuredClone(effectiveFacts.acceptance_criteria);
  }
  if (facts.work_units !== undefined) {
    if (!Array.isArray(facts.work_units)) throw new TypeError("work_units must be an array");
    const contractPath =
      session.task.native?.snapshot_root || options.rfcSidecar?.path || proposalIdentity?.path;
    const workUnits = structuredClone(facts.work_units);
    if (effectiveDesignContext) {
      for (const unit of workUnits) {
        if (!isObject(unit?.contract)) continue;
        if (
          unit.contract.design_context !== undefined &&
          canonicalJson(unit.contract.design_context) !== canonicalJson(effectiveDesignContext)
        ) {
          throw new Error(
            `work unit ${unit.id || "(unknown)"} design_context contradicts the intake execution contract`
          );
        }
        unit.contract.design_context = structuredClone(effectiveDesignContext);
      }
    }
    validateWorkUnits(workUnits, {
      previewSourceRoot,
      repoRoot:
        session.task.native?.snapshot_root ||
        (contractPath ? findGitRoot(path.dirname(contractPath)) : null),
      requireCurrentPrototypeIdentity: true,
      requireExperienceClassification: true,
    });
    next.task.work_units = workUnits;
  }
  if (options.rfcSidecar !== undefined) {
    next.task.rfc_sidecar = structuredClone(options.rfcSidecar);
  }
  next.routing = {
    required_phases: [...route.required_phases],
    required_gates: [...route.required_gates],
    review_mode: route.review_mode,
    decision_version: route.decision_version,
    decision_log: [],
    reasons: [...route.reasons],
  };
  const candidateRoute = classifyDeliveryCandidate({
    ...(isObject(effectiveFacts.delivery_candidate) ? effectiveFacts.delivery_candidate : {}),
    size: route.size,
  });
  next.candidate = {
    ...next.candidate,
    state: "implementation",
    route: candidateRoute.route,
    route_reasons: [...candidateRoute.reasons],
    affected_identity: effectiveFacts.delivery_candidate?.affected_identity ?? null,
    review_requirements: Array.isArray(effectiveFacts.delivery_candidate?.review_requirements)
      ? [...effectiveFacts.delivery_candidate.review_requirements]
      : [],
    repository_capability_identity:
      effectiveFacts.delivery_candidate?.repository_capability_identity ?? null,
    gate_plan_identity: effectiveFacts.delivery_candidate?.gate_plan_identity ?? null,
    invalidation: null,
    transition_history: [],
    external_effect_started_at: null,
    authority: candidateAuthorityForState("implementation"),
  };
  next.updated_at = options.now || new Date().toISOString();
  assertValidSession(next);
  return next;
}

function formatProposalCriterion(criterion) {
  return `${criterion.id}: Given ${criterion.given}, when ${criterion.when}, then ${criterion.then}`;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function transitionWorkUnit(session, input, options = {}) {
  assertValidSession(session);
  if (session.status !== "active" || session.phase !== "implementation") {
    throw new Error("work units can only transition during active implementation");
  }
  if (!isObject(input) || typeof input.id !== "string" || !input.id.trim()) {
    throw new TypeError("work-unit transition requires an id");
  }
  const targetStatus = input.status;
  if (!["pending", "running", "completed", "blocked", "failed"].includes(targetStatus)) {
    throw new Error(`invalid work-unit target status: ${String(targetStatus)}`);
  }
  const next = structuredClone(session);
  const unit = next.task.work_units.find((candidate) => candidate.id === input.id);
  if (!unit) throw new Error(`unknown work unit: ${input.id}`);
  const priorStatus = unit.status;
  const allowed = {
    pending: ["running"],
    running: ["completed", "blocked", "failed"],
    blocked: ["pending"],
    failed: ["pending"],
    completed: [],
  };
  if (!allowed[priorStatus].includes(targetStatus)) {
    throw new Error(`invalid work-unit transition: ${priorStatus} -> ${targetStatus}`);
  }

  let result = null;
  if (targetStatus === "running") {
    const analysis = analyzeWorkUnits(next.task.work_units);
    if (!analysis.runnable.some((candidate) => candidate.id === unit.id)) {
      throw new Error(`work unit ${unit.id} is not dependency-ready and ownership-safe`);
    }
    const assignedWorktree = fs.realpathSync(
      path.resolve(input.worktree || session.source.worktree)
    );
    if (resolveGitCommonDir(assignedWorktree) !== resolveGitCommonDir(session.source.repo_root)) {
      throw new Error(`assigned worktree does not belong to the session repository`);
    }
    const assignedBranch = runGit(assignedWorktree, ["branch", "--show-current"]);
    if (!assignedBranch) throw new Error("assigned worktree must be on a branch");
    unit.assigned_worktree = assignedWorktree;
    unit.assigned_branch = assignedBranch;
    unit.base_commit = runGit(assignedWorktree, ["rev-parse", "HEAD"]);
    for (const dependencyId of unit.depends_on) {
      const dependency = next.task.work_units.find((candidate) => candidate.id === dependencyId);
      if (dependency?.status !== "completed" || !dependency.result?.commit) {
        throw new Error(`work unit ${unit.id} dependency ${dependencyId} lacks a completed commit`);
      }
      try {
        runGit(assignedWorktree, ["merge-base", "--is-ancestor", dependency.result.commit, "HEAD"]);
      } catch {
        throw new Error(
          `assigned worktree for ${unit.id} does not contain dependency ${dependencyId} commit ${dependency.result.commit}`
        );
      }
    }
  } else if (["completed", "blocked", "failed"].includes(targetStatus)) {
    const assignedWorktree = unit.assigned_worktree || session.source.worktree;
    const assignedBranch = unit.assigned_branch || session.source.branch;
    if (input.worktree && fs.realpathSync(path.resolve(input.worktree)) !== assignedWorktree) {
      throw new Error(`work-unit result worktree does not match its running assignment`);
    }
    const observedBranch = runGit(assignedWorktree, ["branch", "--show-current"]);
    if (observedBranch !== assignedBranch) {
      throw new Error(
        `assigned worktree branch drift: expected ${assignedBranch}, observed ${observedBranch || "detached"}`
      );
    }
    result = validateWorkUnitResult(input.result, {
      expectedWorkUnitId: unit.id,
      expectedOwnership: unit.owns,
      worktree: assignedWorktree,
      baseCommit: unit.base_commit,
    });
    if (result.status !== targetStatus) {
      throw new Error(
        `work-unit result status mismatch: expected ${targetStatus}, received ${result.status}`
      );
    }
  } else if (typeof input.reason !== "string" || !input.reason.trim()) {
    throw new Error("retrying a blocked or failed work unit requires a reason");
  }

  const timestamp = options.now || new Date().toISOString();
  unit.status = targetStatus;
  unit.result = result ? structuredClone(result) : null;
  unit.updated_at = timestamp;
  unit.transitions = Array.isArray(unit.transitions) ? unit.transitions : [];
  unit.transitions.push({
    from: priorStatus,
    to: targetStatus,
    reason: input.reason?.trim() || result?.summary || "runner transition",
    commit: result?.commit || null,
    recorded_at: timestamp,
  });
  next.updated_at = timestamp;
  assertValidSession(next);
  return next;
}

function recertifyEvidence(session, phases, commit, verificationByPhase, options = {}) {
  assertValidSession(session);
  if (!Array.isArray(phases) || phases.length === 0) {
    throw new TypeError("recertification requires at least one evidence phase");
  }
  if (!isObject(verificationByPhase)) {
    throw new TypeError("recertification requires fresh evidence grouped by phase");
  }
  const commitErrors = [];
  validateCommit(session, commit, options, commitErrors);
  if (commitErrors.length > 0)
    throw validationError("recertification commit is invalid", commitErrors);
  const next = structuredClone(session);
  const timestamp = options.now || new Date().toISOString();
  for (const phase of [...new Set(phases)]) {
    if (!PHASES.includes(phase)) throw new Error(`unknown evidence phase: ${phase}`);
    const evidence = next.evidence[phase];
    if (!evidence?.commit) throw new Error(`cannot recertify missing evidence for ${phase}`);
    const directorAnchor = evidence.recovery_history?.at(-1);
    if (
      phase === "design-critique" &&
      require("./design-director-report").isDirectorReportPath(directorAnchor?.report.path)
    )
      require("./design-director-mechanical").assertDirectorCarryForward(
        session,
        evidence.commit,
        commit
      );
    const records = verificationByPhase[phase];
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`recertification requires fresh evidence for ${phase}`);
    }
    const recordErrors = [];
    records.forEach((record, index) =>
      validateEvidenceRecord(record, index, recordErrors, `$.verification.${phase}`)
    );
    if (recordErrors.length > 0) {
      throw validationError(`recertification evidence for ${phase} is invalid`, recordErrors);
    }
    if (records.some((record) => record.exit_code !== 0)) {
      throw new Error(`recertification evidence for ${phase} must be passing`);
    }
    const originalKinds = new Set(evidence.records.map((record) => record.kind));
    if (!records.some((record) => originalKinds.has(record.kind))) {
      throw new Error(
        `recertification evidence for ${phase} must recheck an original evidence kind`
      );
    }
    const requiredKinds = requiredRecertificationKinds(session, phase);
    const observedKinds = new Set(records.map((record) => record.kind));
    const missingKinds = [...requiredKinds].filter((kind) => !observedKinds.has(kind));
    if (missingKinds.length > 0) {
      throw new Error(
        `recertification evidence for ${phase} is missing required kinds: ${missingKinds.join(", ")}`
      );
    }
    // A QA report the session already certified still stands at a commit
    // reached from it only through merges from the delivery base. Its run is
    // already counted, so history and anchors are left as they are.
    if (phase === "qa" && !carriedQaReport(next, evidence, records, commit)) {
      if (
        !Number.isInteger(evidence.qa_run_count) ||
        !Array.isArray(evidence.qa_run_anchors) ||
        evidence.qa_run_anchors.length !== evidence.qa_run_count
      ) {
        throw new Error(
          "cannot recertify QA history without immutable run anchors; run dev-session anchor-qa-history"
        );
      }
      const qaErrors = [];
      const checked = validateQaEvidence(
        next,
        { commit, evidence: records },
        qaErrors,
        `$.verification.${phase}`,
        { qaCandidate: "required", requireQaCandidateCommand: true }
      );
      if (qaErrors.length > 0) {
        throw validationError("recertification evidence for qa is invalid", qaErrors);
      }
      if (!Number.isInteger(checked?.run_count) || checked.run_count < 1) {
        throw new Error("recertification evidence for qa did not produce a valid run count");
      }
      evidence.qa_run_count = checked.run_count;
      evidence.qa_run_anchors = structuredClone(checked.run_anchors);
    }
    evidence.verified_commit = commit;
    evidence.verified_at = timestamp;
    evidence.verification_records = structuredClone(records);
  }
  next.updated_at = timestamp;
  assertValidSession(next);
  return next;
}

// Returns the carried report's commit when `records` re-check a QA report this
// session already certified, that report passes at its own commit, and only
// merges from the delivery base lie between that commit and `commit`. Returns
// null when the records describe anything else, so the full new-run rules apply.
function carriedQaReport(session, evidence, records, commit) {
  const passing = records.filter((record) => record.kind === "test" && record.exit_code === 0);
  if (passing.length !== 1) return null;
  const [record] = passing;
  if (
    typeof record.command !== "string" ||
    !/qa-report-check(?:\.js)?(?:\s|$)/i.test(record.command) ||
    typeof record.artifact !== "string" ||
    !path.isAbsolute(record.artifact)
  )
    return null;
  const certified = [...(evidence.records || []), ...(evidence.verification_records || [])].some(
    (prior) => prior?.kind === "test" && prior.exit_code === 0 && prior.artifact === record.artifact
  );
  if (!certified) return null;
  const reportCommit = qaReportCommit(record.artifact);
  if (!reportCommit || reportCommit === commit) return null;
  if (!qaCarriesOver({ session, fromCommit: reportCommit, toCommit: commit }).ok) return null;
  const checked = checkQaReport({
    session,
    reportPath: record.artifact,
    expectedCommit: reportCommit,
    requirePassing: true,
  });
  if (checked.issues.length > 0)
    throw validationError(
      "carried-over QA report is invalid",
      checked.issues.map((item) => issue("$.verification.qa", `${item.path}: ${item.message}`))
    );
  return reportCommit;
}

function anchorQaHistory(session, commit, records, options = {}) {
  assertValidSession(session);
  const qaEvidence = session.evidence.qa;
  if (!qaEvidence?.commit) throw new Error("QA history anchoring requires recorded QA evidence");

  const commitErrors = [];
  validateCommit(session, commit, options, commitErrors);
  if (commitErrors.length > 0) {
    throw validationError("QA history anchor commit is invalid", commitErrors);
  }
  const anchorErrors = [];
  const checked = validateQaEvidence(
    session,
    { commit, evidence: records },
    anchorErrors,
    "$.qa_history_anchor",
    { qaHistoryAnchor: true, requireQaHistoryAnchorCommand: true }
  );
  if (anchorErrors.length > 0) {
    throw validationError("QA history anchoring evidence is invalid", anchorErrors);
  }
  validateStoredQaGateBindings(
    qaEvidence,
    checked.run_anchors,
    checked.expected_path,
    anchorErrors
  );
  if (anchorErrors.length > 0) {
    throw validationError(
      "stored QA gate evidence is not bound to the audited history",
      anchorErrors
    );
  }
  if (
    !Number.isInteger(checked?.run_count) ||
    !Array.isArray(checked.run_anchors) ||
    checked.run_anchors.length !== checked.run_count
  ) {
    throw new Error("QA history anchoring did not produce a complete immutable run ledger");
  }
  if (Array.isArray(qaEvidence.qa_run_anchors)) {
    if (canonicalJson(qaEvidence.qa_run_anchors) !== canonicalJson(checked.run_anchors)) {
      throw new Error("existing immutable QA run anchors do not match the audited report history");
    }
    return structuredClone(session);
  }

  const next = structuredClone(session);
  next.evidence.qa.qa_run_count = checked.run_count;
  next.evidence.qa.qa_run_anchors = structuredClone(checked.run_anchors);
  next.updated_at = options.now || new Date().toISOString();
  assertValidSession(next);
  return next;
}

function validateStoredQaGateBindings(qaEvidence, anchors, reportPath, errors) {
  const evidenceSets = [
    {
      at: "$.evidence.qa",
      commit: qaEvidence.commit,
      records: qaEvidence.records,
    },
  ];
  if (typeof qaEvidence.verified_commit === "string") {
    evidenceSets.push({
      at: "$.evidence.qa.verification_records",
      commit: qaEvidence.verified_commit,
      records: qaEvidence.verification_records,
    });
  }
  for (const evidenceSet of evidenceSets) {
    const matchingRun = Array.isArray(anchors)
      ? anchors.find(
          (anchor) =>
            anchor?.commit === evidenceSet.commit &&
            new Set(["pass", "pass-with-concerns"]).has(anchor.verdict)
        )
      : null;
    if (!matchingRun) {
      errors.push(
        issue(evidenceSet.at, "commit must identify a passing run in the audited QA history")
      );
    }
    const successfulChecks = Array.isArray(evidenceSet.records)
      ? evidenceSet.records.filter((record) => record?.kind === "test" && record.exit_code === 0)
      : [];
    if (successfulChecks.length !== 1) {
      errors.push(issue(evidenceSet.at, "must contain exactly one successful QA report check"));
      continue;
    }
    const record = successfulChecks[0];
    if (
      typeof record.command !== "string" ||
      !/qa-report-check(?:\.js)?(?:\s|$)/i.test(record.command)
    ) {
      errors.push(issue(evidenceSet.at, "must record the executed qa-report-check command"));
    }
    if (record.artifact !== reportPath) {
      errors.push(issue(evidenceSet.at, "must identify the canonical QA report artifact"));
    }
  }
}

function recordNonPassingQaCandidate(session, status, commit, records, options = {}) {
  assertValidSession(session);
  if (!new Set(["failed", "blocked"]).has(status)) {
    throw new Error("QA candidate history recording requires failed or blocked status");
  }
  const qaEvidence = session.evidence.qa;
  // reopen-design withdraws certification but retains the ledger. A candidate
  // finalized during that recovery is a historical observation, never a gate.
  // Match the withdrawal's transition timestamp, which Design approval leaves
  // intact, so ordinary QA retries do not acquire ancestor acceptance.
  const reopenedHistory =
    ["design-critique", "qa"].includes(session.phase) &&
    qaEvidence?.commit === null &&
    qaEvidence.records.length === 0 &&
    !qaEvidence.verified_commit &&
    session.candidate.route === "comprehensive" &&
    session.candidate.state === "implementation" &&
    !session.candidate.external_effect_started_at &&
    session.routing.required_phases.includes("design-critique") &&
    session.routing.required_phases.includes("qa") &&
    session.history.some(
      (entry) =>
        ["qa", "review", "ship"].includes(entry.prior_phase) &&
        entry.next_phase === "design-critique" &&
        entry.timestamp === qaEvidence.recorded_at
    );
  if (
    session.status !== "active" ||
    (PHASES.indexOf(session.phase) <= PHASES.indexOf("qa") && !reopenedHistory)
  ) {
    throw new Error(
      "non-passing QA candidates require an active post-QA phase or retained design-reopen history"
    );
  }
  if (
    (!qaEvidence?.commit && !reopenedHistory) ||
    !Number.isInteger(qaEvidence.qa_run_count) ||
    !Array.isArray(qaEvidence.qa_run_anchors) ||
    qaEvidence.qa_run_anchors.length !== qaEvidence.qa_run_count
  ) {
    throw new Error(
      "non-passing QA candidate recording requires immutable run anchors; run dev-session anchor-qa-history"
    );
  }

  const errors = [];
  validateCommit(session, commit, options, errors, reopenedHistory);
  let checked = null;
  if (!Array.isArray(records) || records.length === 0) {
    errors.push(issue("$.qa_candidate", "requires fresh QA candidate evidence"));
  } else {
    records.forEach((record, index) =>
      validateEvidenceRecord(record, index, errors, "$.qa_candidate")
    );
    checked = validateQaEvidence(
      session,
      { status, commit, evidence: records },
      errors,
      "$.qa_candidate",
      {
        qaCandidate: "required",
        requireQaCandidateCommand: true,
        requireCoverageIdentity: reopenedHistory,
      }
    );
  }
  if (errors.length > 0) {
    throw validationError("non-passing QA candidate is invalid", errors);
  }
  if (checked.run_count !== qaEvidence.qa_run_count + 1) {
    throw new Error("non-passing QA candidate did not advance the run-count anchor by exactly one");
  }

  const next = structuredClone(session);
  next.evidence.qa.qa_run_count = checked.run_count;
  next.evidence.qa.qa_run_anchors = structuredClone(checked.run_anchors);
  next.updated_at = options.now || new Date().toISOString();
  assertValidSession(next);
  return next;
}

function requiredRecertificationKinds(session, phase) {
  return new Set(
    session.routing.required_gates
      .map(resolveGateEvidenceContract)
      .filter((contract) => contract.phase === phase)
      .map((contract) => contract.kind)
  );
}

function resolveGateEvidenceContract(gate) {
  return GATE_EVIDENCE_CONTRACTS[gate] || { phase: gate, kind: gate };
}

function defaultRisk() {
  return {
    behavioral: 0,
    security: 0,
    auth: 0,
    data: 0,
    destructive_data: false,
    external_contract: 0,
    operational: 0,
    ui: 0,
    reversibility: 0,
    cross_module: 0,
  };
}

function generateRunId() {
  return `dev_${Date.now().toString(36)}${crypto.randomBytes(6).toString("hex")}`;
}

function normalizeSlug(value) {
  const slug = String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new Error("slug must contain a letter or number");
  if (slug === "completed") throw new Error('slug "completed" is reserved for archived sessions');
  return slug;
}

function detectDefaultBranch(repoDir) {
  const remoteHead = gitValue(repoDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], "");
  if (remoteHead.startsWith("origin/")) return remoteHead.slice("origin/".length);
  for (const candidate of ["main", "master"]) {
    try {
      runGit(repoDir, ["show-ref", "--verify", `refs/heads/${candidate}`]);
      return candidate;
    } catch {
      // Continue to the current branch fallback.
    }
  }
  return gitValue(repoDir, ["branch", "--show-current"], "main");
}

function gitValue(repoDir, args, fallback) {
  try {
    return runGit(repoDir, args);
  } catch {
    return fallback;
  }
}

function runGit(repoDir, args) {
  return sharedRunGit(args, repoDir);
}

function assertValidSession(session) {
  nativeContext.assertLive(session);
  const errors = validateSession(session);
  if (errors.length > 0) throw validationError("session is invalid", errors);
}

function validationError(message, errors) {
  const error = new Error(
    `${message}: ${errors.map((entry) => `${entry.path} ${entry.message}`).join("; ")}`
  );
  error.validationErrors = errors;
  return error;
}

function readSession(sessionPath) {
  let input;
  let source;
  try {
    source = fs.readFileSync(sessionPath, "utf8");
    input = JSON.parse(source);
  } catch (error) {
    throw new Error(`cannot read session ${sessionPath}: ${error.message}`);
  }
  if (!isObject(input) || !Number.isInteger(input.schema_version)) {
    throw new Error(`cannot read session ${sessionPath}: schema_version must be an integer`);
  }
  if (input.schema_version > DEV_SESSION_SCHEMA_VERSION) {
    throw new Error(
      `cannot read session ${sessionPath}: unsupported Dev session schema version ${input.schema_version}`
    );
  }
  if (input.schema_version < 2) {
    throw new Error(
      `cannot read session ${sessionPath}: unsupported Dev session schema version ${input.schema_version}`
    );
  }
  const session = upgradeCompatibleSession(input);
  assertValidSession(session);
  if (input.schema_version === 2) {
    archivePreUpgradeSnapshot(sessionPath, input, source);
    writeJsonAtomic(sessionPath, session);
  }
  return session;
}

function upgradeCompatibleSession(input) {
  if (!isObject(input) || input.schema_version === DEV_SESSION_SCHEMA_VERSION) return input;
  if (input.schema_version !== 2) return input;
  const session = structuredClone(input);
  if (!Array.isArray(session.authority_log)) session.authority_log = [];
  if (isObject(session.routing) && !Array.isArray(session.routing.decision_log)) {
    session.routing.decision_log = [];
  }
  const loggedGrants = new Set(
    session.authority_log
      .filter((entry) => isObject(entry) && Array.isArray(entry.actions))
      .flatMap((entry) => entry.actions.filter((action) => GRANTABLE_AUTHORITY.has(action)))
  );
  if (isObject(session.authority)) {
    for (const action of GRANTABLE_AUTHORITY) {
      session.authority[action] = session.authority[action] === true && loggedGrants.has(action);
    }
  }
  if (isObject(session.execution)) delete session.execution.capabilities;
  if (isObject(session.task) && !Object.hasOwn(session.task, "proposal"))
    session.task.proposal = null;
  if (isObject(session.evidence)) {
    for (const evidence of Object.values(session.evidence)) {
      if (!isObject(evidence)) continue;
      const hasLegacyRecertification = evidence.verified_commit || evidence.verified_at;
      if (hasLegacyRecertification && !Array.isArray(evidence.verification_records)) {
        delete evidence.verified_commit;
        delete evidence.verified_at;
        delete evidence.verification_records;
      }
    }
  }
  const units = session.task?.work_units;
  let resetLegacyUnits = false;
  if (Array.isArray(units)) {
    const terminalSession = new Set(["complete", "handoff"]).has(session.status);
    const timestamp = isIsoDate(session.updated_at)
      ? session.updated_at
      : isIsoDate(session.created_at)
        ? session.created_at
        : new Date().toISOString();
    for (const unit of units) {
      if (!isObject(unit) || unit.status === "pending") continue;
      const missingLegacyAssignment =
        typeof unit.assigned_worktree !== "string" ||
        !unit.assigned_worktree ||
        typeof unit.assigned_branch !== "string" ||
        !unit.assigned_branch;
      if (!missingLegacyAssignment) continue;
      if (terminalSession) {
        unit.base_commit ||= session.source?.base_commit;
        unit.assigned_worktree ||= session.source?.worktree;
        unit.assigned_branch ||= session.source?.branch;
        unit.updated_at ||= timestamp;
        continue;
      }
      const priorStatus = unit.status;
      const commit =
        isObject(unit.result) && typeof unit.result.commit === "string" ? unit.result.commit : null;
      unit.transitions = Array.isArray(unit.transitions) ? unit.transitions : [];
      unit.transitions.push({
        from: priorStatus,
        to: "pending",
        reason: "compatibility upgrade requires reassignment and result revalidation",
        commit,
        recorded_at: timestamp,
      });
      unit.status = "pending";
      unit.result = null;
      unit.updated_at = timestamp;
      delete unit.base_commit;
      delete unit.assigned_worktree;
      delete unit.assigned_branch;
      resetLegacyUnits = true;
    }
  }
  if (resetLegacyUnits) {
    session.status = "active";
    session.phase = "implementation";
    session.phase_attempt = 1;
    if (isObject(session.routing)) {
      const existing = Array.isArray(session.routing.required_phases)
        ? session.routing.required_phases
        : [];
      const implementationIndex = PHASES.indexOf("implementation");
      session.routing.required_phases = [
        "implementation",
        ...existing.filter(
          (phase, index) =>
            PHASES.indexOf(phase) > implementationIndex && existing.indexOf(phase) === index
        ),
      ];
      session.routing.reasons = Array.isArray(session.routing.reasons)
        ? session.routing.reasons
        : [];
      session.routing.reasons.push(
        "Legacy work-unit state was reset for safe reassignment and fresh gate evidence."
      );
    }
    if (isObject(session.evidence)) {
      for (const phase of ["implementation", "design-critique", "qa", "review", "ship", "retro"]) {
        delete session.evidence[phase];
      }
    }
  }
  if (!Object.hasOwn(session, "migration")) session.migration = null;
  session.schema_version = DEV_SESSION_SCHEMA_VERSION;
  session.candidate = defaultCandidate();
  return session;
}

function archivePreUpgradeSnapshot(sessionPath, input, source) {
  const snapshotPath = `${sessionPath}${PRE_UPGRADE_SNAPSHOT_SUFFIX}`;
  if (fs.existsSync(snapshotPath)) {
    const existingSource = fs.readFileSync(snapshotPath, "utf8");
    const existing = JSON.parse(existingSource);
    if (!isObject(existing) || existing.schema_version !== 2) {
      throw new Error(`pre-upgrade snapshot is invalid: ${snapshotPath}`);
    }
    if (existingSource !== source)
      throw new Error(`pre-upgrade snapshot does not match the current v2 source: ${snapshotPath}`);
    fs.chmodSync(snapshotPath, 0o600);
    return snapshotPath;
  }
  writeAtomicText(snapshotPath, source, { directoryMode: 0o700, fileMode: 0o600 });
  return snapshotPath;
}

function restorePreUpgradeSnapshot(sessionPath) {
  const snapshotPath = `${sessionPath}${PRE_UPGRADE_SNAPSHOT_SUFFIX}`;
  const current = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  if (current.schema_version !== DEV_SESSION_SCHEMA_VERSION) {
    throw new Error("only a v3 Dev session can restore its v2 snapshot");
  }
  if (current.candidate?.external_effect_started_at !== null) {
    throw new Error("cannot restore the v2 snapshot after an external effect has started");
  }
  const snapshotSource = fs.readFileSync(snapshotPath, "utf8");
  const snapshot = JSON.parse(snapshotSource);
  if (!isObject(snapshot) || snapshot.schema_version !== 2) {
    throw new Error("pre-upgrade snapshot is not a v2 Dev session");
  }
  writeAtomicText(sessionPath, snapshotSource, { directoryMode: 0o700, fileMode: 0o600 });
  fs.rmSync(snapshotPath, { force: true });
  return snapshot;
}

function prunePreUpgradeSnapshot(sessionPath, session, options = {}) {
  const snapshotPath = `${sessionPath}${PRE_UPGRADE_SNAPSHOT_SUFFIX}`;
  if (!fs.existsSync(snapshotPath)) return false;
  const now = options.now ? new Date(options.now).getTime() : Date.now();
  const updatedAt = new Date(session.updated_at).getTime();
  const completed = session.status === "complete";
  const abandoned = ["blocked", "handoff"].includes(session.status);
  const expired = Number.isFinite(updatedAt) && now - updatedAt >= PRE_UPGRADE_SNAPSHOT_MAX_AGE_MS;
  if (!completed && !(abandoned && expired)) return false;
  fs.rmSync(snapshotPath, { force: true });
  return true;
}

function writeSession(sessionPath, session) {
  assertValidSession(session);
  writeJsonAtomic(sessionPath, session);
  prunePreUpgradeSnapshot(sessionPath, session);
}

function writeJsonAtomic(filePath, value) {
  writeAtomicJson(filePath, value, { directoryMode: 0o700, fileMode: 0o600 });
}

function nextDecision(session, sessionPath = null, options = {}) {
  assertValidSession(session);
  verifyRfcSidecarIdentity(
    session.task.rfc_sidecar,
    session.task.design_context,
    session.task.work_units,
    { previewSourceRoot: session.task.preview_source_root }
  );
  verifyProposalIdentity(
    session.task.proposal,
    session.task.design_context,
    session.task.work_units,
    { previewSourceRoot: session.task.preview_source_root }
  );
  const metadata = resolvePhaseContract(session, options);
  return {
    schema_version: 1,
    run_id: session.run_id,
    session_path: sessionPath ? path.resolve(sessionPath) : null,
    status: session.status,
    phase: session.phase,
    instruction_path: metadata.instruction_path,
    attempt: session.phase_attempt,
    required_capabilities: [...metadata.required_capabilities],
    applicable_gates: metadata.gates.filter((gate) =>
      session.routing.required_gates.includes(gate)
    ),
    required_evidence_kinds: [...metadata.required_evidence_kinds],
    requires_commit: metadata.requires_commit,
    input_paths: [
      session.task.reference,
      session.task.rfc_sidecar?.path,
      session.task.proposal?.path,
      session.source.worktree,
    ].filter(Boolean),
    allowed_modes: session.status === "active" ? [...metadata.allowed_modes] : [],
    requires: [...metadata.requires],
    result_schema: metadata.result_schema,
  };
}

function verifyProposalIdentity(identity, expectedDesignContext, workUnits = [], options = {}) {
  if (!identity) return;
  let projectRoot;
  try {
    projectRoot = fs.realpathSync(findGitRoot(path.dirname(identity.path)));
  } catch (error) {
    throw new Error(`proposal identity cannot resolve its Git worktree: ${error.message}`);
  }
  let trusted;
  try {
    trusted = readApprovedProposal(identity.path, {
      projectRoot,
      previewSourceRoot: options.previewSourceRoot,
      requireCurrentPrototypeIdentity: true,
      requireExperienceClassification: true,
      expectedDecision:
        identity.decision_id === null
          ? undefined
          : { id: identity.decision_id, sha256: identity.decision_sha256 },
    });
  } catch (error) {
    throw new Error(`proposal identity is no longer trusted: ${error.message}`);
  }
  if (!trusted.contract.design_context) {
    throw new Error(
      "proposal identity is no longer trusted: approved proposal lacks durable design_context"
    );
  }
  if (canonicalJson(expectedDesignContext) !== canonicalJson(trusted.contract.design_context)) {
    throw new Error(
      "proposal design_context drifted; re-run Dev intake against the approved proposal"
    );
  }
  for (const unit of workUnits) {
    if (!isObject(unit?.contract)) continue;
    if (
      canonicalJson(unit.contract.design_context) !== canonicalJson(trusted.contract.design_context)
    ) {
      throw new Error(
        `work unit ${unit.id || "(unknown)"} design_context drifted from the approved proposal`
      );
    }
  }
  const observed = {
    proposal_id: trusted.contract.proposal_id,
    slug: trusted.contract.slug,
    revision: trusted.contract.revision,
    content_sha256: trusted.contract.content_sha256,
    approved_proposal_sha256: trusted.approval.proposal_sha256,
  };
  for (const [field, value] of Object.entries(observed)) {
    if (identity[field] !== value)
      throw new Error(
        `proposal identity ${field} drifted; re-run Dev intake against the approved proposal`
      );
  }
  const order = { approved: 0, planned: 1, "in-progress": 2, done: 3 };
  if (order[trusted.contract.lifecycle] < order[identity.lifecycle])
    throw new Error(
      "proposal lifecycle moved backwards; re-run Dev intake against the approved proposal"
    );
}

function verifyRfcSidecarIdentity(identity, expectedDesignContext, workUnits = [], options = {}) {
  if (!identity) return;
  let bytes;
  try {
    bytes = fs.readFileSync(identity.path);
  } catch (error) {
    throw new Error(`RFC sidecar identity cannot be read: ${error.message}`);
  }
  const observed = `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
  if (observed !== identity.sha256) {
    throw new Error(
      "RFC sidecar identity hash drifted; rerun route --rfc-sidecar while intake is active, adopt an approved RFC amendment with rebind-rfc, or reinitialize Dev"
    );
  }
  let sidecar;
  try {
    sidecar = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`RFC sidecar identity is malformed: ${error.message}`);
  }
  if (expectedDesignContext === null || expectedDesignContext === undefined) {
    throw new Error(
      "RFC-routed Dev session has legacy unbound design_context; rerun RFC intake and route the current schema-v3 sidecar"
    );
  }
  const validation = validateRfcSidecar(sidecar, identity.path, {
    expectedSlug: identity.slug,
    expectedDesignContext,
    previewSourceRoot: options.previewSourceRoot,
    repoRoot: findGitRoot(path.dirname(identity.path)),
    requireCurrentDesignContext: true,
  });
  if (!validation.ok) {
    throw new Error(
      `RFC sidecar identity is no longer executable: ${validation.issues
        .map((entry) => entry.message)
        .join("; ")}`
    );
  }
  for (const unit of workUnits) {
    if (
      isObject(unit?.contract) &&
      canonicalJson(unit.contract.design_context) !== canonicalJson(expectedDesignContext)
    ) {
      throw new Error(
        `work unit ${unit.id || "(unknown)"} design_context drifted from the RFC sidecar`
      );
    }
  }
}

const REBIND_RFC_PHASES = new Set(["workspace", "readiness", "implementation"]);
const OWNERSHIP_REBIND_PHASES = new Set(["design-critique", "qa", "review", "ship"]);

// Adopts exact reviewed maintenance or a historical re-approved ownership
// amendment. Protected product contracts remain identical. Corrected execution
// details reopen only the affected completed units while preserving prior proof.
function rebindRfcContract(session, { sidecarPath, expectedSha256, reason, now = new Date() }) {
  assertValidSession(session);
  const bound = session.task.rfc_sidecar;
  if (!bound) {
    throw new Error(
      "Dev session is not bound to an RFC sidecar; route --rfc-sidecar binds one during intake"
    );
  }
  if (session.phase === "intake") {
    throw new Error(
      "rebind-rfc applies after intake; rerun route --rfc-sidecar while intake is active"
    );
  }
  const ownershipOnly = OWNERSHIP_REBIND_PHASES.has(session.phase);
  if (!REBIND_RFC_PHASES.has(session.phase) && !ownershipOnly) {
    throw new Error(
      `rebind-rfc is unavailable in ${session.phase}; delivery phases permit reviewed ownership additions only`
    );
  }
  if (!["active", "blocked"].includes(session.status)) {
    throw new Error(
      `rebind-rfc requires an active or blocked session; status is ${session.status}`
    );
  }
  if (ownershipOnly && session.task.work_units.some((unit) => unit.status !== "completed")) {
    throw new Error("delivery-phase RFC rebind requires all work units to remain completed");
  }
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) {
    throw new Error("rebind-rfc requires a --reason of at most 2000 characters");
  }
  if (!SHA256_PATTERN.test(expectedSha256 || "")) {
    throw new Error("--expected-sidecar-sha256 must be sha256:<64 lowercase hex>");
  }
  let requested;
  try {
    requested = fs.realpathSync(sidecarPath);
  } catch (error) {
    throw new Error(`cannot resolve RFC sidecar ${sidecarPath}: ${error.message}`);
  }
  if (requested !== fs.realpathSync(bound.path)) {
    throw new Error(`rebind-rfc must rebind the bound RFC sidecar ${bound.path}`);
  }
  const bytes = fs.readFileSync(bound.path);
  const observed = `sha256:${sha256Hex(bytes)}`;
  if (observed !== expectedSha256) {
    throw new Error(
      `--expected-sidecar-sha256 ${expectedSha256} does not match the observed RFC sidecar ${observed}`
    );
  }
  if (observed === bound.sha256) {
    verifyRfcSidecarIdentity(bound, session.task.design_context, session.task.work_units, {
      previewSourceRoot: session.task.preview_source_root,
    });
    return { session, idempotent: true, entry: null };
  }
  verifyRfcSidecarIdentity(
    { ...bound, sha256: observed },
    session.task.design_context,
    session.task.work_units,
    { previewSourceRoot: session.task.preview_source_root }
  );
  const sidecar = JSON.parse(bytes.toString("utf8"));
  const repoRoot = findGitRoot(path.dirname(bound.path));
  const verified = verifyRfcApproval({
    sidecarPath: bound.path,
    slug: session.slug,
    archiveRepoRoot: session.source.repo_root,
    lineageTo: bound.sha256,
  });
  // The approval re-reads the file, so bind it to the bytes the units come from.
  if (verified.sidecar_sha256 !== observed) {
    throw new Error(
      `RFC approval covers ${verified.sidecar_sha256}, not the observed RFC sidecar ${observed}; retry rebind-rfc once the sidecar is stable`
    );
  }
  const rebuilt = rfcIssuesToDevWorkUnits(sidecar, {
    repoRoot,
    previewSourceRoot: session.task.preview_source_root,
  });
  const current = session.task.work_units;
  if (
    rebuilt.length !== current.length ||
    rebuilt.some((unit, index) => unit.id !== current[index].id)
  ) {
    throw new Error("amended RFC changed the Dev work-unit list; only ownership may change");
  }
  const next = structuredClone(session);
  const changedUnits = [];
  rebuilt.forEach((unit, index) => {
    const existing = current[index];
    for (const field of ["title", "depends_on"]) {
      if (canonicalJson(unit[field]) !== canonicalJson(existing[field]))
        throw new Error(
          `work unit ${unit.id} ${field} changed; product scope requires a user decision`
        );
    }
    const changedContractFields = ["approach", "verification_commands", "test_hooks"].filter(
      (field) => canonicalJson(unit.contract[field]) !== canonicalJson(existing.contract[field])
    );
    if (ownershipOnly && changedContractFields.length) {
      throw new Error(
        "delivery-phase RFC rebind permits ownership additions only; execution changes require implementation recovery"
      );
    }
    const protectedContract = { ...unit.contract };
    for (const field of changedContractFields) protectedContract[field] = existing.contract[field];
    // Exact lineage verification above checks every v2 ownership or v3
    // maintenance hop back to the bound sidecar; its newest audit need not be v3.
    if (canonicalJson(protectedContract) !== canonicalJson(existing.contract)) {
      throw new Error(
        `work unit ${unit.id} contract changed without reviewed in-scope maintenance`
      );
    }
    if (changedContractFields.length && existing.status === "running")
      throw new Error(
        `work unit ${unit.id} is running; finish or release it before changing its contract`
      );
    const removed = existing.owns.filter((owned) => !unit.owns.includes(owned));
    if (removed.length > 0) {
      throw new Error(`work unit ${unit.id} ownership is append-only; ${removed[0]} was removed`);
    }
    const added = unit.owns.filter((owned) => !existing.owns.includes(owned));
    if (added.length === 0 && changedContractFields.length === 0) return;
    const target = next.task.work_units[index];
    target.owns = [...unit.owns];
    target.contract = structuredClone(unit.contract);
    const changed = { id: unit.id, status: existing.status, added_owns: added };
    if (changedContractFields.length) changed.changed_contract_fields = changedContractFields;
    if (changedContractFields.length && existing.status === "completed") {
      changed.invalidated_result = structuredClone(existing.result);
      target.transitions = [
        ...(target.transitions || []),
        {
          from: "completed",
          to: "pending",
          reason: `RFC maintenance requires re-verification of ${changedContractFields.join(", ")}`,
          commit: existing.result?.commit || null,
          recorded_at: now.toISOString(),
        },
      ];
      target.status = "pending";
      target.result = null;
      target.updated_at = now.toISOString();
      delete target.assigned_worktree;
      delete target.assigned_branch;
      delete target.base_commit;
    }
    changedUnits.push(changed);
  });
  if (changedUnits.length === 0) {
    throw new Error("amended RFC changes no ownership or execution detail of any Dev work unit");
  }
  const running = next.task.work_units.filter((unit) => unit.status === "running");
  running.forEach((left, index) => {
    for (const right of running.slice(index + 1)) {
      if (ownershipOverlaps(left.owns, right.owns)) {
        throw new Error(
          `running work units ${left.id} and ${right.id} would share ownership; finish or release one before rebinding`
        );
      }
    }
  });
  const entry = {
    from_sidecar_sha256: bound.sha256,
    to_sidecar_sha256: observed,
    approval_run_id: verified.approval.run_id,
    approval_sha256: verified.approval_sha256,
    amends_run_id: verified.approval.amends.run_id,
    reason: reason.trim(),
    changed_units: changedUnits,
    recorded_at: now.toISOString(),
  };
  next.task.rfc_sidecar = { ...bound, sha256: observed };
  next.task.rfc_contract_history = [...(session.task.rfc_contract_history || []), entry];
  assertValidSession(next);
  verifyRfcSidecarIdentity(next.task.rfc_sidecar, next.task.design_context, next.task.work_units, {
    previewSourceRoot: next.task.preview_source_root,
  });
  return { session: next, idempotent: false, entry };
}

function promptMetadata(session, sessionPath) {
  const decision = nextDecision(session, sessionPath);
  return {
    schema_version: 1,
    run_id: session.run_id,
    phase: session.phase,
    attempt: session.phase_attempt,
    session_path: path.resolve(sessionPath),
    decision,
    context_hooks: {
      phase_instructions: decision.instruction_path,
      project_instructions: ["AGENTS.md", "CLAUDE.md"],
      result_schema: "skills/dev/references/dev-session.schema.json#/$defs/phase_result",
    },
  };
}

function recordResult(session, result, options = {}) {
  assertValidSession(session);
  const scopedMemo = {};
  const errors = validateResult(session, result, { ...options, scopedMemo });
  if (errors.length > 0) throw validationError("result is invalid", errors);
  const next = structuredClone(session);
  const timestamp = options.now || new Date().toISOString();
  const priorPhase = session.phase;
  let nextPhase = priorPhase;
  let reason = `phase ${result.status}`;

  next.attempts.push({
    phase: priorPhase,
    attempt: result.attempt,
    status: result.status,
    summary: result.summary,
    commit: result.commit,
    recorded_at: timestamp,
    runtime: result.runtime,
  });

  if (result.runtime.session_id) {
    next.execution.runtime_session_id = result.runtime.session_id;
    next.execution.runtime = result.runtime.provider;
    next.execution.model = result.runtime.model;
    next.execution.reasoning = result.runtime.reasoning;
  }

  if (result.status === "passed" && result.evidence.length > 0) {
    next.evidence[priorPhase] = {
      commit: result.commit,
      records: structuredClone(result.evidence),
      recorded_at: timestamp,
      ...(session.evidence[priorPhase]?.recovery_history
        ? { recovery_history: structuredClone(session.evidence[priorPhase].recovery_history) }
        : {}),
    };
  }
  let parkedDirectorReport = null;
  if (Object.hasOwn(RECOVERY_THRESHOLDS, priorPhase)) {
    if (["failed", "blocked"].includes(result.status) && next.evidence[priorPhase]) {
      next.evidence[priorPhase] = {
        commit: null,
        records: [],
        recorded_at: timestamp,
        ...(session.evidence[priorPhase]?.recovery_history
          ? { recovery_history: structuredClone(session.evidence[priorPhase].recovery_history) }
          : {}),
      };
    }
    const recoveryErrors = [];
    const anchor = validateScopedGateEvidence(session, result, recoveryErrors, scopedMemo);
    if (recoveryErrors.length)
      throw validationError(
        "scoped gate evidence changed before it could be recorded",
        recoveryErrors
      );
    if (anchor) {
      next.evidence[priorPhase] ||= { commit: null, records: [], recorded_at: timestamp };
      next.evidence[priorPhase].recovery_history ||= [];
      next.evidence[priorPhase].recovery_history.push(anchor);
      if (PARKED_DIRECTOR_ANCHORS.has(anchor)) parkedDirectorReport = anchor.report.path;
    }
  }
  if (priorPhase === "qa" && ["passed", "failed", "blocked"].includes(result.status)) {
    const qaErrors = [];
    const checked = validateQaEvidence(session, result, qaErrors, "$.evidence", {
      qaCandidate: "required",
    });
    if (qaErrors.length > 0) {
      throw validationError("QA evidence changed before it could be recorded", qaErrors);
    }
    const { run, report_sha256 } = checked.run_anchors.at(-1);
    next.attempts.at(-1).qa_run = { run, report_sha256 };
    // Non-passing attempts retain immutable history without granting gate evidence.
    next.evidence.qa ||= { commit: null, records: [], recorded_at: timestamp };
    next.evidence.qa.qa_run_count = checked.run_count;
    next.evidence.qa.qa_run_anchors = structuredClone(checked.run_anchors);
  }

  if (result.status === "passed" && priorPhase === "ship" && next.execution.mode === "headless") {
    assertFinalGates(next, result.commit, options);
    next.status = "handoff";
    reason = "reviewed open PR handed off to the loop worker";
  } else if (result.status === "passed" || result.status === "noop") {
    const phases = next.routing.required_phases;
    const currentIndex = phases.indexOf(priorPhase);
    if (currentIndex < 0) throw new Error(`current phase ${priorPhase} is not routed`);
    if (currentIndex === phases.length - 1) {
      assertFinalGates(next, result.commit, options);
      next.status = "complete";
      reason = "all routed phases and final gates completed";
    } else {
      nextPhase = phases[currentIndex + 1];
      next.phase = nextPhase;
      next.phase_attempt = Math.max(
        1,
        ...next.attempts
          .filter((entry) => entry.phase === nextPhase)
          .map((entry) => entry.attempt + 1)
      );
      reason = `validated ${result.status} result`;
    }
  } else if (result.status === "blocked") {
    next.status = "blocked";
    next.blockers.push({
      ...structuredClone(result.blocker),
      phase: priorPhase,
      recorded_at: timestamp,
    });
    reason = `blocked: ${result.blocker.code}`;
  } else {
    if (priorPhase === "qa") {
      // QA failures are retained observations, not a withdrawal of approved
      // scope. Continue the same lineage; the report contract owns recovery
      // diagnosis and keeps non-passing evidence from granting a gate.
      next.phase_attempt = Math.max(next.phase_attempt, next.evidence.qa.qa_run_count) + 1;
      reason =
        next.phase_attempt > QA_RECOVERY_THRESHOLD
          ? "QA recovery diagnosis required before repeating a failed approach"
          : "validated QA retry with continuous history";
    } else if (parkedDirectorReport) {
      // A parked Design Director run takes no further review. Recording it as
      // an ordinary retry would tell a resuming worker to diagnose and continue.
      next.phase_attempt += 1;
      next.status = "blocked";
      next.blockers.push({
        code: "design-director-parked",
        reason: `the Design Director rejected the work in its last round: ${parkedDirectorReport}`,
        remediation: "Report the open findings to the owner; the work restarts in a new session",
        phase: priorPhase,
        recorded_at: timestamp,
      });
      reason = "blocked: design-director-parked";
    } else if (Object.hasOwn(RECOVERY_THRESHOLDS, priorPhase)) {
      next.phase_attempt += 1;
      reason =
        next.phase_attempt > RECOVERY_THRESHOLDS[priorPhase]
          ? `${priorPhase} recovery diagnosis required with retained history and a changed scoped approach`
          : `validated ${priorPhase} retry with continuous history`;
    } else if (next.phase_attempt >= MAX_PHASE_ATTEMPTS) {
      next.status = "blocked";
      next.blockers.push({
        code: "retry-exhausted",
        reason: `${priorPhase} failed ${MAX_PHASE_ATTEMPTS} times`,
        remediation: "Reconcile the repeated root cause before resuming",
        phase: priorPhase,
        recorded_at: timestamp,
      });
      reason = "retry budget exhausted";
    } else {
      next.phase_attempt += 1;
      reason = "validated retry of the same phase";
    }
  }

  next.updated_at = timestamp;
  appendTransition(next.history, {
    priorPhase,
    nextPhase,
    reason,
    result,
    timestamp,
    runnerVersion: RUNNER_VERSION,
  });
  assertValidSession(next);
  return next;
}

function assertFinalGates(session, resultCommit, options) {
  const latestRecordedCommit = [...session.attempts]
    .reverse()
    .find((attempt) => attempt.commit)?.commit;
  const head =
    resultCommit || latestRecordedCommit || (options.branchHead || defaultBranchHead)(session);
  const missing = [];
  for (const gate of session.routing.required_gates) {
    const contract = resolveGateEvidenceContract(gate);
    const phase = contract.phase;
    const record = session.evidence[phase];
    const currentRecords = currentEvidenceRecords(record, head);
    const missingOrStale =
      !record ||
      !record.commit ||
      (record.commit !== head && record.verified_commit !== head) ||
      !currentRecords?.some(
        (evidence) => evidence.kind === contract.kind && evidence.exit_code === 0
      );
    if (missingOrStale) {
      if (require("./dev-gate-writer").hasCurrentUiSkip(session, gate, head)) continue;
      missing.push(gate);
      continue;
    }
    if (gate === "qa") {
      const qaErrors = [];
      validateQaEvidence(
        session,
        { commit: head, evidence: currentRecords },
        qaErrors,
        "$.evidence.qa"
      );
      if (qaErrors.length > 0) missing.push(gate);
    }
  }
  if (missing.length > 0) {
    throw validationError("final gate evidence is missing or stale", [
      issue("$.evidence", `required gates: ${missing.join(", ")}`),
    ]);
  }
}

function resumeBlocked(session, resolution, options = {}) {
  assertValidSession(session);
  if (session.status !== "blocked") throw new Error("only a blocked session can be resumed");
  if (typeof resolution !== "string" || !resolution.trim()) {
    throw new TypeError("resume resolution must be a non-empty string");
  }
  const next = structuredClone(session);
  const blocker = [...next.blockers].reverse().find((entry) => !entry.resolved_at);
  if (!blocker) throw new Error("blocked session has no unresolved blocker");
  const timestamp = options.now || new Date().toISOString();
  blocker.resolved_at = timestamp;
  blocker.resolution = resolution.trim();
  next.status = "active";
  next.phase_attempt =
    next.phase === "qa"
      ? Math.max(
          next.phase_attempt,
          (next.evidence.qa?.qa_run_count || 0) + 1,
          next.attempts.filter((attempt) => attempt.phase === "qa").length + 1
        )
      : Object.hasOwn(RECOVERY_THRESHOLDS, next.phase)
        ? Math.max(
            next.phase_attempt,
            ...next.attempts
              .filter((attempt) => attempt.phase === next.phase)
              .map((attempt) => attempt.attempt + 1)
          )
        : 1;
  next.updated_at = timestamp;
  assertValidSession(next);
  return next;
}

function grantAuthority(session, actions, reason, options = {}) {
  assertValidSession(session);
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new TypeError("authority grant requires at least one action");
  }
  if (typeof reason !== "string" || !reason.trim()) {
    throw new TypeError("authority grant requires a non-empty reason");
  }
  const grantedAt = options.now || new Date().toISOString();
  const granted = grantActions({
    authority: session.authority,
    log: session.authority_log,
    actions,
    allowedActions: GRANTABLE_AUTHORITY,
    reason,
    timestamp: grantedAt,
    notGrantableMessage: (action) => `authority action is not externally grantable: ${action}`,
  });
  // Replay the same scoped grant without prompting or growing the audit.
  // Validate through grantActions first; an already-true field is not permission
  // to grant an unsupported action. New reasons/effects retain their own audit.
  const requested = [...new Set(actions)].sort();
  if (
    actions.every((action) => session.authority[action] === true) &&
    session.authority_log.some(
      (entry) =>
        entry.reason === reason.trim() &&
        JSON.stringify([...entry.actions].sort()) === JSON.stringify(requested)
    )
  ) {
    return structuredClone(session);
  }
  const next = structuredClone(session);
  next.authority = granted.authority;
  next.authority_log = granted.log;
  next.updated_at = grantedAt;
  assertValidSession(next);
  return next;
}

function advanceDecisionVersion(session, expectedVersion, reason, options = {}) {
  assertValidSession(session);
  if (session.status !== "active") throw new Error("only an active session can advance a decision");
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new TypeError("expected decision version must be a positive integer");
  }
  if (session.routing.decision_version !== expectedVersion) {
    throw new Error(
      `decision version changed: expected ${expectedVersion}, observed ${session.routing.decision_version}`
    );
  }
  if (typeof reason !== "string" || !reason.trim()) {
    throw new TypeError("decision advance requires a non-empty reason");
  }
  const next = structuredClone(session);
  const recordedAt = options.now || new Date().toISOString();
  const version = expectedVersion + 1;
  next.routing.decision_version = version;
  next.routing.decision_log.push({ version, reason: reason.trim(), recorded_at: recordedAt });
  next.updated_at = recordedAt;
  assertValidSession(next);
  return next;
}

function updateWorkspace(session, worktree, options = {}) {
  assertValidSession(session);
  const requested = path.resolve(worktree);
  const resolved = path.resolve(runGit(requested, ["rev-parse", "--show-toplevel"]));
  const sourceCommon = resolveGitCommonDir(session.source.repo_root);
  const worktreeCommon = resolveGitCommonDir(resolved);
  if (sourceCommon !== worktreeCommon) {
    throw new Error(`worktree does not belong to the session repository: ${resolved}`);
  }
  const branch = runGit(resolved, ["branch", "--show-current"]);
  if (!branch) throw new Error(`worktree is detached: ${resolved}`);
  const branchSlug = normalizeSlug(deriveSessionSlug(branch));
  if (branchSlug !== session.slug) {
    throw new Error(
      `worktree branch slug mismatch: session ${session.slug}, branch ${branch} derives ${branchSlug}`
    );
  }
  const next = structuredClone(session);
  next.source.worktree = resolved;
  next.source.branch = branch;
  next.updated_at = options.now || new Date().toISOString();
  assertValidSession(next);
  return next;
}

function resolveGitCommonDir(worktree) {
  const value = runGit(worktree, ["rev-parse", "--git-common-dir"]);
  return fs.realpathSync(path.resolve(worktree, value));
}

function migrateLegacyMarkdown(legacyPath, options = {}) {
  const absoluteLegacyPath = path.resolve(legacyPath);
  const text = fs.readFileSync(absoluteLegacyPath, "utf8");
  const values = parseMarkdownState(text);
  const slug = normalizeSlug(options.slug || legacySlug(absoluteLegacyPath));
  const inferredRoot = inferLegacyRepoRoot(absoluteLegacyPath);
  const sourceDir = path.resolve(values["Repo root"] || inferredRoot);
  const now = options.now || new Date().toISOString();
  const session = createSession({
    slug,
    sourceDir,
    task: values.Ticket || null,
    size: normalizeSize(values.Size),
    runId: normalizeLegacyRunId(values["Run ID"]),
    allowSlugMismatch: true,
    now: isIsoDate(values["Started at"]) ? new Date(values["Started at"]).toISOString() : now,
  });
  const legacyPhase = normalizeLegacyPhase(values.Stage);
  session.phase = ["review", "ship", "retro"].includes(legacyPhase)
    ? "implementation"
    : legacyPhase;
  if (session.phase === "implementation" && legacyPhase !== "implementation") {
    session.routing.reasons = [
      `Legacy ${legacyPhase} session routed through implementation to rebuild current gate evidence`,
    ];
  }
  const legacyWorktree = values.Worktree || values["Active cwd"];
  session.source.worktree = legacyWorktree ? path.resolve(sourceDir, legacyWorktree) : sourceDir;
  session.source.branch = values.Branch || session.source.branch;
  session.updated_at = now;
  session.migration = { legacy_path: absoluteLegacyPath, migrated_at: now };
  const outputPath = path.resolve(
    options.output || path.join(sourceDir, ".pm", "dev-sessions", slug, "session.json")
  );
  assertValidSession(session);
  return { session, outputPath };
}

function parseMarkdownState(text) {
  const values = {};
  for (const field of [
    "Repo root",
    "Run ID",
    "Started at",
    "Ticket",
    "Size",
    "Stage",
    "Worktree",
    "Active cwd",
    "Branch",
  ]) {
    const value = markdownTableValue(text, field);
    if (value) values[field] = value;
  }
  return values;
}

function legacySlug(legacyPath) {
  return path
    .basename(legacyPath, path.extname(legacyPath))
    .replace(/^\.dev-(?:epic-)?state-/, "")
    .replace(/^epic-/, "");
}

function inferLegacyRepoRoot(legacyPath) {
  const directory = path.dirname(legacyPath);
  if (
    path.basename(directory) === "dev-sessions" &&
    path.basename(path.dirname(directory)) === ".pm"
  ) {
    return path.dirname(path.dirname(directory));
  }
  return directory;
}

function normalizeLegacyPhase(value) {
  const normalized = String(value || "intake")
    .trim()
    .toLowerCase();
  const aliases = {
    implement: "implementation",
    "rfc-check": "readiness",
    simplify: "review",
  };
  const phase = aliases[normalized] || normalized;
  return PHASES.includes(phase) ? phase : "intake";
}

function normalizeLegacyRunId(value) {
  if (typeof value === "string" && value.startsWith("dev_")) return value;
  return generateRunId();
}

function normalizeSize(value) {
  const size = String(value || "unknown").toUpperCase();
  return new Set(["XS", "S", "M", "L", "XL"]).has(size) ? size : "unknown";
}

function projectMarkdown(session) {
  assertValidSession(session);
  const next = nextDecision(session);
  return [
    "# Dev Session State",
    "",
    "| Field | Value |",
    "|---|---|",
    `| Run ID | ${session.run_id} |`,
    `| Stage | ${session.phase} |`,
    `| Status | ${session.status} |`,
    `| Size | ${session.task.size} |`,
    `| Repo root | ${session.source.repo_root} |`,
    `| Active cwd | ${session.source.worktree} |`,
    `| Branch | ${session.source.branch} |`,
    `| Started at | ${session.created_at} |`,
    `| Updated at | ${session.updated_at} |`,
    "",
    "## Resume Instructions",
    `- Stage: ${session.phase}`,
    `- Next action: execute ${next.phase} attempt ${next.attempt}`,
    `- Required gates: ${next.applicable_gates.join(", ") || "none"}`,
    `- Blockers: ${session.blockers.length ? session.blockers.map((item) => item.reason).join("; ") : "none"}`,
    "",
  ].join("\n");
}

module.exports = {
  CANDIDATE_STATES,
  DEV_SESSION_SCHEMA_VERSION,
  MAX_PHASE_ATTEMPTS,
  PHASES,
  resolvePhaseContract,
  resolveGateEvidenceContract,
  RUNNER_VERSION,
  advanceDecisionVersion,
  applyRouting,
  anchorQaHistory,
  candidateAuthorityForState,
  classifyDeliveryCandidate,
  createSession,
  grantAuthority,
  hashResult,
  markCandidateExternalEffectStarted,
  migrateLegacyMarkdown,
  nextDecision,
  projectMarkdown,
  promptMetadata,
  readSession,
  prunePreUpgradeSnapshot,
  refreshCandidateIdentities,
  recertifyEvidence,
  recordNonPassingQaCandidate,
  rebindRfcContract,
  recordResult,
  resumeBlocked,
  restorePreUpgradeSnapshot,
  validateResult,
  validateResultEnvelope,
  validateSession,
  validationError,
  verifyRfcSidecarIdentity,
  verifyRfcReadinessProvenance,
  updateWorkspace,
  upgradeCompatibleSession,
  transitionWorkUnit,
  transitionCandidate,
  writeJsonAtomic,
  writeSession,
};

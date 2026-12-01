"use strict";

const crypto = require("node:crypto");
const { isUiImpactPath } = require("./ui-impact");
const { parseVersion, compare: compareVersions } = require("./semver-range");

const LENSES = Object.freeze([
  "bug",
  "design",
  "edge",
  "reuse",
  "quality",
  "efficiency",
  "security",
]);
const SEVERITIES = Object.freeze(["low", "medium", "high", "critical"]);
const OWNERS = Object.freeze(["review", "design-critique", "qa"]);
const DISPOSITIONS = Object.freeze(["open", "resolved", "dismissed", "deferred"]);
const DECISION_ACTIONS = Object.freeze([
  "keep-review",
  "handoff-design",
  "handoff-qa",
  "dismiss",
  "defer",
]);

const SECURITY_PATH_SEGMENTS = new Set([
  "auth",
  "authentication",
  "authorization",
  "crypto",
  "credential",
  "credentials",
  "login",
  "oauth",
  "oidc",
  "password",
  "permissions",
  "security",
  "sso",
]);
const DEPENDENCY_MANIFESTS = new Set([
  "cargo.lock",
  "cargo.toml",
  "composer.json",
  "composer.lock",
  "gemfile",
  "gemfile.lock",
  "go.mod",
  "go.sum",
  "package-lock.json",
  "package.json",
  "pipfile",
  "pipfile.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "requirements.txt",
  "yarn.lock",
]);

function isStandaloneSecurityImpactPath(filePath) {
  const normalized = String(filePath || "")
    .replaceAll("\\", "/")
    .toLowerCase();
  const basename = normalized.split("/").at(-1) || "";
  if (DEPENDENCY_MANIFESTS.has(basename) || /^requirements(?:-[a-z0-9._-]+)?\.txt$/.test(basename))
    return true;
  return normalized
    .split(/[/. _-]+/)
    .filter(Boolean)
    .some((segment) => SECURITY_PATH_SEGMENTS.has(segment));
}

function deriveLensApplicability(mode, changedFiles, devContext = null) {
  if (!new Set(["full", "code-scan"]).has(mode)) throw new Error("unknown Review mode");
  const logical = mode === "full" ? [...LENSES] : LENSES.filter((lens) => lens !== "design");
  const designApplicable = Array.isArray(changedFiles)
    ? changedFiles.some((item) => isUiImpactPath(item?.path))
    : false;
  const inferredSecurityApplicable =
    devContext === null &&
    Array.isArray(changedFiles) &&
    changedFiles.some((item) => isStandaloneSecurityImpactPath(item?.path));
  return logical.map((name) => {
    if (name === "security") {
      return devContext?.security_review_required === true || inferredSecurityApplicable
        ? {
            name,
            applicable: true,
            reason:
              devContext?.security_review_required === true
                ? "canonical Dev risk route requires dedicated security review"
                : "standalone diff touches a security-sensitive path or dependency manifest",
          }
        : {
            name,
            applicable: false,
            reason:
              devContext === null
                ? "standalone diff has no security-sensitive paths or dependency manifests"
                : "canonical Dev route does not require dedicated security review",
          };
    }
    if (name !== "design")
      return { name, applicable: true, reason: "required source-quality lens" };
    return designApplicable
      ? {
          name,
          applicable: true,
          reason: "UI source changed; inspect source-level design-system compliance only",
        }
      : { name, applicable: false, reason: "no UI source files changed" };
  });
}

function devReviewContext(session) {
  const acceptance = Array.isArray(session?.task?.acceptance_criteria)
    ? session.task.acceptance_criteria
    : [];
  const risk = session?.task?.risk || {};
  const securityReviewRequired =
    risk.destructive_data === true ||
    ["security", "auth", "data"].some(
      (dimension) => Number.isFinite(risk[dimension]) && risk[dimension] > 0
    );
  return {
    run_id: session?.run_id,
    slug: session?.slug,
    review_mode: session?.routing?.review_mode,
    decision_version: session?.routing?.decision_version,
    acceptance_sha256: crypto.createHash("sha256").update(JSON.stringify(acceptance)).digest("hex"),
    security_review_required: securityReviewRequired,
  };
}

function allocateLenses(lenses, maxWorkers, profile) {
  const unique = [...new Set(lenses || [])];
  if (
    unique.length === 0 ||
    unique.some((lens) => !LENSES.includes(lens)) ||
    !Number.isInteger(maxWorkers) ||
    maxWorkers < 1
  )
    throw new Error("allocation requires known lenses and a positive worker count");
  const count = Math.min(maxWorkers, unique.length);
  let groups;
  if (count === 1) groups = [[...unique]];
  else if (count === 2) {
    const preferred = [
      ["bug", "reuse", "efficiency"],
      ["edge", "design", "quality"],
    ];
    groups = preferred.map((group) => group.filter((lens) => unique.includes(lens)));
    for (const lens of unique)
      if (!groups.some((group) => group.includes(lens)))
        groups
          .reduce((shortest, group) => (group.length < shortest.length ? group : shortest))
          .push(lens);
    groups = groups.filter((group) => group.length > 0);
  } else {
    groups = [];
    for (const isolated of ["bug", "edge"]) if (unique.includes(isolated)) groups.push([isolated]);
    while (groups.length < count) groups.push([]);
    const flexibleStart = groups.filter((group) => group.length > 0).length;
    let cursor = flexibleStart;
    for (const lens of unique.filter((item) => !["bug", "edge"].includes(item))) {
      groups[cursor].push(lens);
      cursor = flexibleStart + ((cursor - flexibleStart + 1) % (groups.length - flexibleStart));
    }
    groups = groups.filter((group) => group.length > 0);
  }
  return groups.map((group, index) => ({
    worker_id: `reviewer-${index + 1}`,
    profile,
    lenses: group,
    independent: true,
  }));
}

function findingId(finding) {
  const evidence = [...(finding?.evidence || [])]
    .map((item) => {
      const artifact = new Set(["trace", "benchmark", "upstream-gate"]).has(item.kind);
      return `${normalize(item.kind)}:${normalize(item.ref)}:${normalize(
        artifact ? item.sha256 : "unbound"
      )}`;
    })
    .sort();
  const identity = [
    normalizePath(finding?.file),
    integer(finding?.line_start),
    integer(finding?.line_end),
    normalize(finding?.rule),
    evidence,
  ];
  return `rv-${crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 20)}`;
}

// Review generators at or above this version merge reviewer disagreement
// conservatively instead of blocking on it. Older frozen targets keep their
// original semantics so retained history re-validates byte-for-byte.
const CONSERVATIVE_MERGE_VERSION = "1.16.0";
const FIX_KIND_STRENGTH = ["mechanical", "behavioral", "decision"];

function mergeSignals(signals, decisions, options = {}) {
  const conservative = options.conservative === true;
  const agreements = agreedRemedies(signals || [], conservative);
  const byId = new Map();
  for (const signal of signals || []) {
    const rows = byId.get(signal.id) || [];
    rows.push(structuredClone(signal));
    byId.set(signal.id, rows);
  }
  const decisionByFinding = new Map((decisions || []).map((item) => [item.finding_id, item]));
  const findings = [];
  const unresolved = [];
  for (const [id, rows] of [...byId].sort(([left], [right]) => left.localeCompare(right))) {
    rows.sort((left, right) => String(left.reviewer_id).localeCompare(String(right.reviewer_id)));
    const decision = decisionByFinding.get(id) || null;
    // Conservative merge takes canonical remedy text from the signal with the
    // strongest fix kind, so the fix and verify text match the merged fix kind;
    // severity is the highest signal's independently, and every signal stays visible.
    const lead = [...rows].sort((left, right) =>
      conservative
        ? FIX_KIND_STRENGTH.indexOf(right.fix_kind) - FIX_KIND_STRENGTH.indexOf(left.fix_kind) ||
          severityRank(right.severity) - severityRank(left.severity) ||
          right.confidence - left.confidence ||
          String(left.reviewer_id).localeCompare(String(right.reviewer_id))
        : right.confidence - left.confidence ||
          severityRank(right.severity) - severityRank(left.severity) ||
          String(left.reviewer_id).localeCompare(String(right.reviewer_id))
    )[0];
    const severity = rows
      .map((row) => row.severity)
      .sort((left, right) => severityRank(right) - severityRank(left))[0];
    const agreement = agreements.get(id);
    const agreedFix = agreement?.remedy;
    const behavioralAgreed = agreement?.fix_kind === "behavioral";
    // Conservative merge: severity takes the highest signal, fix kind the
    // strongest, and differing remedy wording stays visible in the retained
    // signals. None of these can weaken a blocker, so none needs an approver;
    // the next complete round verifies whatever fix is applied. Only a
    // disagreement about whether a product decision is required remains.
    const disputed = conservative
      ? new Set(rows.map((row) => row.decision_required)).size > 1
      : materialDisagreement(rows, Boolean(agreedFix), behavioralAgreed) ||
        (rows.some((row) => row.remediation_agreement !== undefined) && !agreedFix);
    const strongestFixKind = rows
      .map((row) => row.fix_kind)
      .sort((left, right) => FIX_KIND_STRENGTH.indexOf(right) - FIX_KIND_STRENGTH.indexOf(left))[0];
    const canonical = {
      id,
      category: lead.category,
      severity,
      confidence: Math.max(...rows.map((row) => row.confidence)),
      file: lead.file,
      line_start: lead.line_start,
      line_end: lead.line_end,
      rule: lead.rule,
      issue: lead.issue,
      impact: lead.impact,
      fix: lead.fix,
      fix_kind: conservative
        ? behavioralAgreed && strongestFixKind === "mechanical"
          ? "behavioral"
          : strongestFixKind
        : behavioralAgreed
          ? "behavioral"
          : lead.fix_kind,
      verify: lead.verify,
      evidence: lead.evidence,
      change_anchors: lead.change_anchors,
      owner: "review",
      disposition: lead.disposition,
      decision_required: rows.some((row) => row.decision_required === true),
      disputed,
      decision,
      signals: rows,
      ...(agreedFix ? { agreed_fix: agreedFix } : {}),
      ...(behavioralAgreed ? { agreed_fix_kind: "behavioral" } : {}),
    };
    const decisionAuthoritative = applyDecision(canonical, decision);
    if (
      (decision && !decisionAuthoritative) ||
      ((disputed || canonical.decision_required) && !decisionAuthoritative)
    )
      unresolved.push(id);
    findings.push(canonical);
  }
  if (!conservative) markCrossFindingConflicts(findings, unresolved);
  return { findings, unresolved_disagreements: [...new Set(unresolved)].sort() };
}

// Under conservative merge a frozen predecessor carries decision authority
// forward only for a finding that genuinely requires a product decision.
// Remedy wording, fix-kind or severity disagreement in an older report never
// needed an approver: the new complete round re-reviews whatever was fixed.
// Independent adjudication of decision-required findings (conservative-merge
// targets only). An adjudicator that is not one of the round's reviewers reads
// the exact approved acceptance criteria. When cited criteria already determine
// the remedy, the finding stays an open Review blocker that must be fixed; it is
// never dismissed. Otherwise the finding remains decision-required and carries
// one concrete question for the person who owns the product decision.
const ADJUDICATION_VERDICTS = ["within-approved-scope", "decision-required"];

function applyAdjudication(merged, verdicts) {
  const byFinding = new Map((verdicts || []).map((item) => [item.finding_id, item]));
  const unresolved = new Set(merged.unresolved_disagreements);
  for (const finding of merged.findings) {
    const verdict = byFinding.get(finding.id);
    if (!verdict) continue;
    if (verdict.verdict === "within-approved-scope") {
      finding.decision_required = false;
      finding.disputed = false;
      // An adjudicator may classify a former decision as mechanical only when
      // no reviewer signal already called it behavioral; it never weakens one.
      finding.fix_kind =
        verdict.fix_kind === "mechanical" &&
        !finding.signals.some((signal) => signal.fix_kind === "behavioral")
          ? "mechanical"
          : "behavioral";
      finding.agreed_fix = verdict.remedy;
      finding.adjudication = {
        verdict: verdict.verdict,
        governing_criteria: [...verdict.governing_criteria],
        rationale: verdict.rationale,
      };
      // keep-review is safety-monotonic; any other local decision row stays unresolved.
      if (!finding.decision || finding.decision.action === "keep-review")
        unresolved.delete(finding.id);
    } else {
      finding.adjudication = {
        verdict: verdict.verdict,
        question: verdict.question,
        options: [...verdict.options],
        rationale: verdict.rationale,
      };
    }
  }
  return { ...merged, unresolved_disagreements: [...unresolved].sort() };
}

function usesConservativeMerge(version) {
  const candidate = parseVersion(version);
  if (!candidate || candidate.prerelease.length > 0) return false;
  return compareVersions(candidate, parseVersion(CONSERVATIVE_MERGE_VERSION)) >= 0;
}

function predecessorRequiresDecision(report) {
  return (report?.findings || []).some((finding) => finding.decision_required === true);
}

// Whether a frozen predecessor report still carries decision authority into the
// next round. Conservative targets: only a genuine decision-required finding.
// Legacy targets keep their original dispute semantics.
function predecessorDecisionPending(report, conservative) {
  return conservative
    ? predecessorRequiresDecision(report)
    : (report?.unresolved_disagreements || []).length > 0 ||
        (report?.findings || []).some((finding) => finding.decision_required || finding.disputed);
}

function agreedRemedies(signals, conservative = false) {
  const remedies = new Map();
  for (const signal of signals) {
    const agreement = signal.remediation_agreement;
    if (
      !agreement ||
      !Array.isArray(agreement.finding_ids) ||
      typeof agreement.remedy !== "string" ||
      !agreement.remedy.trim() ||
      Object.keys(agreement).some((key) => !["finding_ids", "remedy", "fix_kind"].includes(key))
    )
      continue;
    const ids = agreement.finding_ids;
    if (
      !ids.includes(signal.id) ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== "string")
    )
      continue;
    const group = signals.filter((row) => ids.includes(row.id));
    if (
      new Set(group.map((row) => row.id)).size !== ids.length ||
      new Set(group.map((row) => row.reviewer_id)).size < 2 ||
      signals.some(
        (outside) =>
          !ids.includes(outside.id) &&
          group.some(
            (inside) =>
              normalizePath(outside.file) === normalizePath(inside.file) &&
              outside.line_start <= inside.line_end &&
              inside.line_start <= outside.line_end &&
              (outside.fix_kind !== inside.fix_kind ||
                normalize(outside.fix) !== normalize(inside.fix))
          )
      )
    )
      continue;
    const key = JSON.stringify([...ids].sort());
    const behavioralAgreed =
      agreement.fix_kind === "behavioral" &&
      group.every(
        (row) =>
          ["mechanical", "behavioral"].includes(row.fix_kind) && row.decision_required === false
      );
    if (agreement.fix_kind !== undefined && !behavioralAgreed) continue;
    if (
      group.some((row) => {
        const other = row.remediation_agreement;
        return (
          !other ||
          !Array.isArray(other.finding_ids) ||
          Object.keys(other).some(
            (field) => !["finding_ids", "remedy", "fix_kind"].includes(field)
          ) ||
          JSON.stringify([...other.finding_ids].sort()) !== key ||
          other.remedy !== agreement.remedy ||
          other.fix_kind !== agreement.fix_kind
        );
      }) ||
      (conservative
        ? new Set(group.map((row) => row.decision_required)).size > 1
        : materialDisagreement(group, true, behavioralAgreed))
    )
      continue;
    for (const id of ids)
      remedies.set(id, {
        remedy: agreement.remedy,
        ...(behavioralAgreed ? { fix_kind: "behavioral" } : {}),
      });
  }
  return remedies;
}

function markCrossFindingConflicts(findings, unresolved) {
  const byFile = new Map();
  for (const finding of findings) {
    const file = normalizePath(finding.file);
    const rows = byFile.get(file) || [];
    rows.push(finding);
    byFile.set(file, rows);
  }
  for (const rows of byFile.values()) {
    rows.sort(
      (left, right) =>
        left.line_start - right.line_start ||
        left.line_end - right.line_end ||
        left.id.localeCompare(right.id)
    );
    for (let leftIndex = 0; leftIndex < rows.length; leftIndex += 1) {
      const left = rows[leftIndex];
      for (let rightIndex = leftIndex + 1; rightIndex < rows.length; rightIndex += 1) {
        const right = rows[rightIndex];
        if (right.line_start > left.line_end) break;
        const overlaps = left.line_start <= right.line_end && right.line_start <= left.line_end;
        const incompatibleFix =
          left.fix_kind !== right.fix_kind ||
          normalize(left.agreed_fix || left.fix) !== normalize(right.agreed_fix || right.fix);
        if (!overlaps || !incompatibleFix) continue;
        left.disputed = true;
        right.disputed = true;
        unresolved.push(left.id, right.id);
      }
    }
  }
}

function materialDisagreement(rows, proseAgreed = false, behavioralAgreed = false) {
  if (rows.length < 2) return false;
  const severities = rows.map((row) => severityRank(row.severity));
  const owners = new Set(rows.map((row) => row.owner));
  const dispositions = new Set(rows.map((row) => row.disposition));
  const fixKinds = new Set(rows.map((row) => row.fix_kind));
  const fixes = new Set(rows.map((row) => normalize(row.fix)));
  const decisionRequirements = new Set(rows.map((row) => row.decision_required));
  return (
    Math.max(...severities) - Math.min(...severities) > 1 ||
    owners.size > 1 ||
    dispositions.size > 1 ||
    (fixKinds.size > 1 && !behavioralAgreed) ||
    (!proseAgreed && fixes.size > 1) ||
    decisionRequirements.size > 1
  );
}

function applyDecision(finding, decision) {
  if (!decision) return false;
  if (!DECISION_ACTIONS.includes(decision.action)) return false;
  if (decision.action === "keep-review") {
    finding.owner = "review";
    finding.disposition = "open";
    // Keeping ownership and disposition is monotonic, but a repository-local
    // row still cannot authenticate resolution of a dispute or decision gate.
    // Preserve it for audit while leaving authority-bearing state unresolved.
    return false;
  }
  // A repository file cannot prove that a human, rather than the reviewing
  // model, authorized a blocker-reducing action. Preserve the requested action
  // for audit, but never let it dismiss, defer, or hand off gate authority.
  return false;
}

function severityRank(value) {
  return SEVERITIES.indexOf(value);
}

function normalize(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function normalizePath(value) {
  return String(value || "")
    .trim()
    .replaceAll("\\", "/");
}

function integer(value) {
  return Number.isInteger(value) ? value : null;
}

function changeAnchorText(anchor) {
  const cause =
    anchor?.side === "path"
      ? `${anchor.path} [path]`
      : `${anchor?.path || "unknown"} [${anchor?.side || "unknown"} ${anchor?.line_start}-${anchor?.line_end}]`;
  return `${cause} → ${anchor?.affected_ref || "unbound"} — ${anchor?.relation || "missing relation"}`;
}

module.exports = {
  DECISION_ACTIONS,
  DISPOSITIONS,
  LENSES,
  OWNERS,
  SEVERITIES,
  allocateLenses,
  changeAnchorText,
  deriveLensApplicability,
  isStandaloneSecurityImpactPath,
  devReviewContext,
  findingId,
  mergeSignals,
  severityRank,
  CONSERVATIVE_MERGE_VERSION,
  predecessorRequiresDecision,
  predecessorDecisionPending,
  usesConservativeMerge,
  applyAdjudication,
  ADJUDICATION_VERDICTS,
};

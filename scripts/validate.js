#!/usr/bin/env node
// pm validate — checks pm/ artifact integrity
// Usage: node validate.js --dir <pm-directory>

"use strict";

const fs = require("fs");
const path = require("path");
const {
  inspectKbPath,
  isIsoDate,
  normalizeKbPath,
  parseFrontmatter,
} = require("./kb-frontmatter.js");
const { CANONICAL_CARD_STATUSES } = require("./loop-card-state.js");
const { validateCitationBindings, validateEvidenceLedger } = require("./lib/evidence-schema.js");
const {
  validateDecisionBrief,
  validateFeatureSourceRefs,
  validateFeatureInventory,
} = require("./lib/product-reasoning-schema.js");
const { readProjectInput } = require("./lib/safe-project-output.js");
const { walkMarkdownFiles } = require("./lib/markdown-files.js");
const {
  verifyArtifactBindings,
  verifyDecisionBriefBindings,
} = require("./lib/product-reasoning-bindings.js");

// ========== Config ==========

const VALID_STATUSES = CANONICAL_CARD_STATUSES;
const VALID_PRIORITIES = ["critical", "high", "medium", "low"];
const VALID_EVIDENCE = ["strong", "moderate", "weak", "hypothesis"];
const VALID_SCOPE = ["small", "medium", "large"];
const VALID_GAP = ["unique", "partial", "parity", "behind"];
const VALID_BACKLOG_KINDS = ["proposal", "task", "bug"];

// Canonical default for backlog item `kind`. Keep in sync with VALID_BACKLOG_KINDS.
// Absent / null / undefined / non-string `kind` resolves to "proposal" — the
// validator enforces the enum at write time, but readers (pm:dev routing,
// pm:list emitter) run on unvalidated files too, so coerce here.
function resolveKind(fm) {
  const v = fm && fm.kind;
  if (typeof v !== "string") return "proposal";
  return v;
}

const LEGACY_BACKLOG_TYPES = ["backlog-issue", "proposal", "idea", "notes"];
const VALID_COMPETITOR_TYPES = [
  "competitor-profile",
  "competitor-features",
  "competitor-sentiment",
  "competitor-api",
  "competitor-seo",
];
const REQUIRED_COMPETITOR_FIELDS = ["type", "company", "slug", "profiled", "sources"];
const PRODUCT_REASONING_INSPECTION_CACHES = new WeakMap();

const VALID_MEMORY_CATEGORIES = ["scope", "research", "review", "process", "quality"];
const VALID_INSIGHT_STATUSES = ["active", "stale", "draft"];
const VALID_CONFIDENCE = ["high", "medium", "low"];
const VALID_SOURCE_ORIGINS = ["internal", "external", "mixed"];
const VALID_LOG_ACTIONS = new Set(["create", "update", "move", "delete", "cite", "uncite", "skip"]);

const REQUIRED_BACKLOG_FIELDS = [
  "type",
  "id",
  "title",
  "outcome",
  "status",
  "priority",
  "created",
  "updated",
];
const REQUIRED_STRATEGY_FIELDS = ["type", "created", "updated"];
const REQUIRED_INSIGHT_FIELDS = [
  "type",
  "domain",
  "topic",
  "last_updated",
  "status",
  "confidence",
  "sources",
];
const REQUIRED_EVIDENCE_FIELDS = [
  "type",
  "evidence_type",
  "source_origin",
  "created",
  "sources",
  "cited_by",
];
const REQUIRED_NOTES_FIELDS = ["type", "month", "updated", "note_count", "digested_through"];
const REQUIRED_THINKING_FIELDS = ["type", "topic", "slug", "created", "updated", "status"];
const VALID_THINKING_STATUSES = ["active", "parked", "promoted"];

// ========== Forbidden-syntax pattern ==========
// Rejects enum values with trailing parenthetical free text, e.g. "high (needs review)"
const FORBIDDEN_ENUM_PATTERN = /\(.*\)/;

function validateEnum(relativeFile, field, value, validValues, errors) {
  if (!value) return;
  if (FORBIDDEN_ENUM_PATTERN.test(value)) {
    pushIssue(
      errors,
      relativeFile,
      field,
      `forbidden syntax in "${value}" — enum values must not contain parenthetical content`
    );
    return;
  }
  if (!validValues.includes(value)) {
    pushIssue(
      errors,
      relativeFile,
      field,
      `invalid ${field} "${value}" — valid: ${validValues.join(", ")}`
    );
  }
}

// ========== Helpers ==========

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function pushIssue(list, file, field, msg) {
  list.push({ file, field, msg });
}

function relativeToPm(pmDir, filePath) {
  return toPosix(path.relative(pmDir, filePath));
}

function pathEntryExists(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function readParsedFrontmatter(filePath, relativeFile, errors, options = {}) {
  let content;
  let input = null;
  let bindingPath = null;
  try {
    if (options.pmDir) {
      bindingPath = relativeToPm(options.pmDir, filePath);
      input = options.cache?.get(bindingPath);
      if (!input) {
        input = readProjectInput(options.pmDir, bindingPath, 4 * 1024 * 1024);
      }
      content = input.bytes.toString("utf8");
    } else content = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    pushIssue(errors, relativeFile, "-", `cannot read regular Markdown file: ${error.message}`);
    return null;
  }
  const parsed = parseFrontmatter(content);
  if (
    input &&
    options.cache &&
    (options.hasCompanion ||
      Object.hasOwn(parsed.data || {}, "reasoning_version") ||
      Object.hasOwn(parsed.data || {}, "decision_brief"))
  ) {
    try {
      cacheProductReasoningInput(bindingPath, input, options.cache, options.budgetState);
    } catch (error) {
      pushIssue(errors, relativeFile, "-", error.message);
      return null;
    }
  }
  if (!parsed.hasFrontmatter) {
    pushIssue(errors, relativeFile, "-", "no YAML frontmatter found");
    return null;
  }
  return parsed;
}

function cacheProductReasoningInput(relative, input, cache, budgetState) {
  if (cache.has(relative)) return cache.get(relative);
  if (budgetState) {
    if (input.bytes.length > budgetState.remaining)
      throw new Error(`${relative}: aggregate product reasoning bytes exceed 64 MiB`);
    budgetState.remaining -= input.bytes.length;
  }
  cache.set(relative, input);
  return input;
}

function readProductReasoningInput(pmDir, relative, cache, budgetState, maxFileBytes) {
  const cached = cache?.get(relative);
  if (cached) {
    if (cached.bytes.length > maxFileBytes)
      throw new Error(`${relative}: input exceeds ${maxFileBytes} bytes`);
    return cached;
  }
  const remaining = budgetState?.remaining ?? maxFileBytes;
  if (remaining <= 0)
    throw new Error(`${relative}: aggregate product reasoning bytes exceed 64 MiB`);
  try {
    const input = readProjectInput(pmDir, relative, Math.min(maxFileBytes, remaining));
    return cacheProductReasoningInput(relative, input, cache, budgetState);
  } catch (error) {
    if (remaining < maxFileBytes && /input exceeds/.test(error.message))
      throw new Error(`${relative}: aggregate product reasoning bytes exceed 64 MiB`);
    throw error;
  }
}

function validateEvidenceV2(pmDir, errors) {
  const ledgerPath = path.join(pmDir, "evidence", "provenance.json");
  let ledger = null;

  if (fs.existsSync(ledgerPath)) {
    try {
      ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    } catch (error) {
      pushIssue(errors, "evidence/provenance.json", "-", `invalid JSON: ${error.message}`);
      return;
    }

    const ledgerIssues = validateEvidenceLedger(ledger);
    for (const issue of ledgerIssues) {
      pushIssue(errors, "evidence/provenance.json", "provenance", issue);
    }
    if (ledgerIssues.length > 0) return;
  }

  for (const filePath of walkMarkdownFiles(path.join(pmDir, "evidence"))) {
    const markdown = fs.readFileSync(filePath, "utf8");
    if (!/\bprovenance_version:\s*2\b/.test(markdown)) continue;
    const relativeFile = relativeToPm(pmDir, filePath);
    if (!ledger) {
      pushIssue(
        errors,
        relativeFile,
        "provenance_version",
        "v2 evidence artifact requires evidence/provenance.json"
      );
      continue;
    }
    for (const issue of validateCitationBindings({
      markdown,
      ledger,
      artifactPath: relativeFile,
    })) {
      pushIssue(errors, relativeFile, "provenance", issue);
    }
  }
}

function folderEvidenceType(folderName) {
  if (folderName === "transcripts") {
    return "transcript";
  }
  return folderName;
}

function extractFirstSegment(relativeFile, rootSegment) {
  const parts = relativeFile.split("/");
  const rootIndex = parts.indexOf(rootSegment);
  if (rootIndex === -1 || parts.length <= rootIndex + 1) {
    return "";
  }
  return parts[rootIndex + 1];
}

function validateRequiredFields(relativeFile, data, requiredFields, errors) {
  for (const field of requiredFields) {
    if (data[field] === undefined || data[field] === null) {
      pushIssue(errors, relativeFile, field, `missing required field "${field}"`);
    }
  }
}

function validateArrayField(relativeFile, field, value, errors) {
  if (!Array.isArray(value)) {
    pushIssue(errors, relativeFile, field, `expected "${field}" to be an array`);
    return false;
  }
  return true;
}

function parseBooleanFlag(value) {
  if (value === undefined || value === null) return null;
  if (value === true || value === false) return value;
  if (typeof value !== "string") return "invalid";

  const normalized = value.trim().toLowerCase();
  if (["true", "yes", "y", "1"].includes(normalized)) return true;
  if (["false", "no", "n", "0"].includes(normalized)) return false;
  return "invalid";
}

function validateImplementationApproval(rel, data, errors) {
  const flag = parseBooleanFlag(data.implementation_approved);
  if (flag === "invalid") {
    pushIssue(
      errors,
      rel,
      "implementation_approved",
      "implementation_approved must be a boolean-like true/false value"
    );
  }

  if (data.approved_at && !isIsoDate(data.approved_at)) {
    pushIssue(
      errors,
      rel,
      "approved_at",
      `invalid date format "${data.approved_at}" — expected YYYY-MM-DD`
    );
  }

  if (flag !== true) return;

  if (!data.approved_by || !String(data.approved_by).trim()) {
    pushIssue(
      errors,
      rel,
      "approved_by",
      'implementation_approved: true requires non-empty "approved_by"'
    );
  }

  if (!data.approved_at) {
    pushIssue(errors, rel, "approved_at", 'implementation_approved: true requires "approved_at"');
  }
}

function validateBacklogItem(filePath, data, errors, warnings) {
  const rel = path.basename(filePath);

  validateRequiredFields(rel, data, REQUIRED_BACKLOG_FIELDS, errors);

  // Type validation: "backlog" is canonical, legacy values produce warnings
  if (data.type) {
    if (data.type === "backlog") {
      // canonical — no action
    } else if (LEGACY_BACKLOG_TYPES.includes(data.type)) {
      pushIssue(warnings, rel, "type", `type "${data.type}" is deprecated, use "backlog"`);
    } else {
      pushIssue(
        errors,
        rel,
        "type",
        `invalid backlog type "${data.type}" — expected "backlog" (or legacy: ${LEGACY_BACKLOG_TYPES.join(", ")})`
      );
    }
  }

  // Labels validation: must be a non-empty array when present
  if (data.labels !== undefined && data.labels !== null) {
    if (!Array.isArray(data.labels) || data.labels.length === 0) {
      pushIssue(errors, rel, "labels", "labels must be a non-empty array");
    }
  }

  const proposalSlug =
    typeof data.id === "string" ? /^proposal:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(data.id)?.[1] : null;
  const proposalId =
    proposalSlug &&
    data.kind === "proposal" &&
    rel === `${proposalSlug}.md` &&
    data.prd === `proposals/${proposalSlug}.html`;
  if (data.id && !/^[A-Z]+-\d+$/.test(data.id) && !proposalId) {
    pushIssue(
      errors,
      rel,
      "id",
      `invalid ID format "${data.id}" — expected TEAM-NNN or proposal:<slug> on a matching proposal reader`
    );
  }

  validateEnum(rel, "status", data.status, VALID_STATUSES, errors);
  validateEnum(rel, "priority", data.priority, VALID_PRIORITIES, errors);
  validateEnum(rel, "evidence_strength", data.evidence_strength, VALID_EVIDENCE, errors);
  validateEnum(rel, "scope_signal", data.scope_signal, VALID_SCOPE, errors);
  validateEnum(rel, "competitor_gap", data.competitor_gap, VALID_GAP, errors);
  if (data.kind !== undefined && data.kind !== null) {
    validateEnum(rel, "kind", data.kind, VALID_BACKLOG_KINDS, errors);
  }
  validateImplementationApproval(rel, data, errors);

  for (const field of ["created", "updated"]) {
    if (data[field] && !isIsoDate(data[field])) {
      pushIssue(errors, rel, field, `invalid date format "${data[field]}" — expected YYYY-MM-DD`);
    }
  }
}

function validateStrategy(filePath, data, errors) {
  const rel = path.basename(filePath);
  validateRequiredFields(rel, data, REQUIRED_STRATEGY_FIELDS, errors);

  if (data.type && data.type !== "strategy") {
    pushIssue(errors, rel, "type", `expected "strategy", got "${data.type}"`);
  }

  for (const field of ["created", "updated"]) {
    if (data[field] && !isIsoDate(data[field])) {
      pushIssue(errors, rel, field, `invalid date format "${data[field]}" — expected YYYY-MM-DD`);
    }
  }
}

function validateInsightFile(pmDir, filePath, data, errors, kbState) {
  const relativeFile = relativeToPm(pmDir, filePath);
  if (data.type !== "insight") {
    return;
  }

  validateRequiredFields(relativeFile, data, REQUIRED_INSIGHT_FIELDS, errors);

  if (data.type && data.type !== "insight") {
    pushIssue(errors, relativeFile, "type", `expected "insight", got "${data.type}"`);
  }

  if (data.domain && !/^[a-z0-9-]+$/.test(data.domain)) {
    pushIssue(errors, relativeFile, "domain", `invalid domain "${data.domain}"`);
  }

  const expectedDomain = extractFirstSegment(relativeFile, "insights");
  if (data.domain && expectedDomain && data.domain !== expectedDomain) {
    pushIssue(
      errors,
      relativeFile,
      "domain",
      `expected domain "${expectedDomain}" from folder, got "${data.domain}"`
    );
  }

  validateEnum(relativeFile, "status", data.status, VALID_INSIGHT_STATUSES, errors);
  validateEnum(relativeFile, "confidence", data.confidence, VALID_CONFIDENCE, errors);

  if (data.last_updated && !isIsoDate(data.last_updated)) {
    pushIssue(
      errors,
      relativeFile,
      "last_updated",
      `invalid date format "${data.last_updated}" — expected YYYY-MM-DD`
    );
  }

  if (validateArrayField(relativeFile, "sources", data.sources, errors)) {
    for (const source of data.sources) {
      const inspected = inspectKbPath(source);
      if (!inspected.ok) {
        pushIssue(
          errors,
          relativeFile,
          "sources",
          `invalid path "${source}" (${inspected.reason})`
        );
        continue;
      }
      if (inspected.legacyPrefix) {
        pushIssue(
          errors,
          relativeFile,
          "sources",
          `canonical KB paths must not include "pm/" prefix: "${source}"`
        );
        continue;
      }
      if (!inspected.value.startsWith("evidence/")) {
        pushIssue(
          errors,
          relativeFile,
          "sources",
          `insight sources must target evidence paths, got "${source}"`
        );
      }
    }
  }

  kbState.insights.set(relativeFile, data);
}

function validateEvidenceFile(pmDir, filePath, data, errors, kbState) {
  const relativeFile = relativeToPm(pmDir, filePath);

  validateRequiredFields(relativeFile, data, REQUIRED_EVIDENCE_FIELDS, errors);

  if (data.type && data.type !== "evidence") {
    pushIssue(errors, relativeFile, "type", `expected "evidence", got "${data.type}"`);
  }

  const expectedType = folderEvidenceType(extractFirstSegment(relativeFile, "evidence"));
  if (data.evidence_type && expectedType && data.evidence_type !== expectedType) {
    pushIssue(
      errors,
      relativeFile,
      "evidence_type",
      `expected evidence_type "${expectedType}" from folder, got "${data.evidence_type}"`
    );
  }

  validateEnum(relativeFile, "source_origin", data.source_origin, VALID_SOURCE_ORIGINS, errors);

  if (data.created && !isIsoDate(data.created)) {
    pushIssue(
      errors,
      relativeFile,
      "created",
      `invalid date format "${data.created}" — expected YYYY-MM-DD`
    );
  }

  if (validateArrayField(relativeFile, "sources", data.sources, errors)) {
    for (const source of data.sources) {
      // Accept both string URLs and {url, accessed} objects
      let urlValue;
      if (typeof source === "string") {
        urlValue = source;
      } else if (source && typeof source === "object" && typeof source.url === "string") {
        urlValue = source.url;
      } else {
        pushIssue(
          errors,
          relativeFile,
          "sources",
          "evidence sources entries must be strings or {url, accessed} objects"
        );
        continue;
      }
      if (/^https?:\/\//.test(urlValue)) {
        continue;
      }

      const inspected = inspectKbPath(urlValue);
      if (!inspected.ok) {
        pushIssue(
          errors,
          relativeFile,
          "sources",
          `invalid path "${urlValue}" (${inspected.reason})`
        );
        continue;
      }
      if (inspected.legacyPrefix) {
        pushIssue(
          errors,
          relativeFile,
          "sources",
          `canonical KB paths must not include "pm/" prefix: "${urlValue}"`
        );
        continue;
      }
      if (!inspected.value.startsWith("evidence/")) {
        pushIssue(
          errors,
          relativeFile,
          "sources",
          `internal evidence sources must target evidence paths, got "${urlValue}"`
        );
      }
    }
  }

  if (validateArrayField(relativeFile, "cited_by", data.cited_by, errors)) {
    for (const citedBy of data.cited_by) {
      const inspected = inspectKbPath(citedBy);
      if (!inspected.ok) {
        pushIssue(
          errors,
          relativeFile,
          "cited_by",
          `invalid path "${citedBy}" (${inspected.reason})`
        );
        continue;
      }
      if (inspected.legacyPrefix) {
        pushIssue(
          errors,
          relativeFile,
          "cited_by",
          `canonical KB paths must not include "pm/" prefix: "${citedBy}"`
        );
        continue;
      }
      if (!inspected.value.startsWith("insights/")) {
        pushIssue(
          errors,
          relativeFile,
          "cited_by",
          `evidence cited_by entries must target insight paths, got "${citedBy}"`
        );
      }
    }
  }

  kbState.evidence.set(relativeFile, data);
}

function validateCompetitorFile(pmDir, filePath, data, errors) {
  const relativeFile = relativeToPm(pmDir, filePath);

  validateRequiredFields(relativeFile, data, REQUIRED_COMPETITOR_FIELDS, errors);

  if (data.type && !VALID_COMPETITOR_TYPES.includes(data.type)) {
    pushIssue(
      errors,
      relativeFile,
      "type",
      `invalid competitor type "${data.type}" — valid: ${VALID_COMPETITOR_TYPES.join(", ")}`
    );
  }

  // Validate slug matches parent directory name
  if (data.slug) {
    const parentDir = path.basename(path.dirname(filePath));
    if (data.slug !== parentDir) {
      pushIssue(
        errors,
        relativeFile,
        "slug",
        `slug "${data.slug}" does not match parent directory "${parentDir}"`
      );
    }
  }

  // Validate profiled as YYYY-MM-DD
  if (data.profiled && !isIsoDate(data.profiled)) {
    pushIssue(
      errors,
      relativeFile,
      "profiled",
      `invalid date format "${data.profiled}" — expected YYYY-MM-DD`
    );
  }

  // Validate sources as array
  if (data.sources !== undefined && data.sources !== null) {
    validateArrayField(relativeFile, "sources", data.sources, errors);
  }
}

function validateNotesFile(pmDir, filePath, data, errors) {
  const relativeFile = relativeToPm(pmDir, filePath);

  validateRequiredFields(relativeFile, data, REQUIRED_NOTES_FIELDS, errors);

  if (data.type && data.type !== "notes") {
    pushIssue(errors, relativeFile, "type", `expected "notes", got "${data.type}"`);
  }

  if (data.month && !/^\d{4}-\d{2}$/.test(data.month)) {
    pushIssue(
      errors,
      relativeFile,
      "month",
      `invalid month format "${data.month}" — expected YYYY-MM`
    );
  }

  if (data.updated && !isIsoDate(data.updated)) {
    pushIssue(
      errors,
      relativeFile,
      "updated",
      `invalid date format "${data.updated}" — expected YYYY-MM-DD`
    );
  }

  const parsedCount = parseInt(data.note_count, 10);
  if (
    data.note_count !== undefined &&
    data.note_count !== null &&
    (isNaN(parsedCount) || parsedCount < 0)
  ) {
    pushIssue(
      errors,
      relativeFile,
      "note_count",
      `invalid note_count "${data.note_count}" — expected non-negative integer`
    );
  }

  if (
    data.digested_through !== undefined &&
    data.digested_through !== null &&
    data.digested_through !== "null" &&
    !/^\d{4}-\d{2}-\d{2}/.test(data.digested_through)
  ) {
    pushIssue(
      errors,
      relativeFile,
      "digested_through",
      `invalid digested_through "${data.digested_through}" — expected null or ISO timestamp`
    );
  }
}

function validateThinkingFile(pmDir, filePath, data, errors, warnings) {
  const relativeFile = relativeToPm(pmDir, filePath);

  validateRequiredFields(relativeFile, data, REQUIRED_THINKING_FIELDS, errors);

  if (data.type && data.type !== "thinking") {
    pushIssue(errors, relativeFile, "type", `expected "thinking", got "${data.type}"`);
  }

  if (data.status) {
    validateEnum(relativeFile, "status", data.status, VALID_THINKING_STATUSES, errors);
  }

  if (data.created && !isIsoDate(data.created)) {
    pushIssue(
      errors,
      relativeFile,
      "created",
      `invalid date format "${data.created}" — expected YYYY-MM-DD`
    );
  }

  if (data.updated && !isIsoDate(data.updated)) {
    pushIssue(
      errors,
      relativeFile,
      "updated",
      `invalid date format "${data.updated}" — expected YYYY-MM-DD`
    );
  }

  // slug must match filename
  if (data.slug) {
    const expectedSlug = path.basename(filePath, ".md");
    if (data.slug !== expectedSlug) {
      pushIssue(
        errors,
        relativeFile,
        "slug",
        `slug "${data.slug}" does not match filename "${expectedSlug}"`
      );
    }
  }

  // promoted_to constraints
  if (data.status === "promoted") {
    if (!data.promoted_to || data.promoted_to === "null") {
      pushIssue(
        errors,
        relativeFile,
        "promoted_to",
        "promoted_to must be set when status is promoted"
      );
    }
  } else if (data.promoted_to && data.promoted_to !== "null" && data.promoted_to !== null) {
    pushIssue(
      warnings,
      relativeFile,
      "promoted_to",
      `promoted_to is set but status is "${data.status}", not "promoted"`
    );
  }
}

function parseIndexRows(content) {
  const tableLines = content
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("|") && line.trim().endsWith("|"));

  if (tableLines.length < 2) {
    return { header: "", divider: "", rows: [] };
  }

  const rows = tableLines.slice(2).map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim())
  );

  return {
    header: tableLines[0].trim(),
    divider: tableLines[1].trim(),
    rows,
  };
}

function extractLinkedTarget(cell) {
  const linkMatch = cell.match(/\[[^\]]+\]\(([^)]+)\)/);
  return linkMatch ? linkMatch[1].trim() : cell.trim();
}

function validateIndexFile(pmDir, filePath, errors) {
  const relativeFile = relativeToPm(pmDir, filePath);
  const content = fs.readFileSync(filePath, "utf8");
  const { header, divider, rows } = parseIndexRows(content);

  if (header !== "| Topic/Source | Description | Updated | Status |") {
    pushIssue(errors, relativeFile, "header", "index.md must use the canonical KB table header");
  }

  if (!/^\|\s*-+\s*\|\s*-+\s*\|\s*-+\s*\|\s*-+\s*\|$/.test(divider)) {
    pushIssue(
      errors,
      relativeFile,
      "divider",
      "index.md must include a markdown table divider row"
    );
  }

  const directory = path.dirname(filePath);
  const expectedFiles = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        !entry.name.startsWith(".") &&
        entry.name !== "index.md" &&
        entry.name !== "log.md"
    )
    .map((entry) => entry.name)
    .sort();

  const foundTargets = rows
    .map((row) => (row.length > 0 ? extractLinkedTarget(row[0]) : ""))
    .filter(Boolean)
    .sort();

  for (const target of foundTargets) {
    if (target.includes("/") || target.startsWith("..")) {
      pushIssue(
        errors,
        relativeFile,
        "rows",
        `index row target must stay in-folder, got "${target}"`
      );
    }
  }

  for (const expected of expectedFiles) {
    if (!foundTargets.includes(expected)) {
      pushIssue(errors, relativeFile, "rows", `missing index row for "${expected}"`);
    }
  }

  for (const target of foundTargets) {
    if (!expectedFiles.includes(target)) {
      pushIssue(errors, relativeFile, "rows", `index row points to non-existent file "${target}"`);
    }
  }
}

function validateLogFile(pmDir, filePath, errors) {
  const relativeFile = relativeToPm(pmDir, filePath);
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/).filter((line) => line.trim() !== "");

  for (const line of lines) {
    const match = line.match(/^(\d{4}-\d{2}-\d{2})\s+([a-z-]+)\s+(.+)$/);
    if (!match) {
      pushIssue(errors, relativeFile, "line", `invalid log line "${line}"`);
      continue;
    }

    const [, date, action, payload] = match;
    if (!isIsoDate(date)) {
      pushIssue(errors, relativeFile, "date", `invalid log date "${date}"`);
    }

    if (!VALID_LOG_ACTIONS.has(action)) {
      pushIssue(errors, relativeFile, "action", `invalid log action "${action}"`);
    }

    if ((action === "cite" || action === "uncite") && !payload.includes(" -> ")) {
      pushIssue(errors, relativeFile, "line", `log action "${action}" must use "A -> B" format`);
    }
  }
}

function validateBidirectionalCitations(errors, kbState) {
  for (const [insightPath, data] of kbState.insights) {
    if (!Array.isArray(data.sources)) {
      continue;
    }

    for (const source of data.sources) {
      const normalized = normalizeKbPath(source);
      if (!normalized || source.startsWith("pm/")) {
        continue;
      }

      const evidence = kbState.evidence.get(normalized);
      if (!evidence) {
        pushIssue(errors, insightPath, "sources", `missing evidence file "${normalized}"`);
        continue;
      }

      const citedBy = Array.isArray(evidence.cited_by) ? evidence.cited_by : [];
      const evidenceLinksBack = citedBy.some((entry) => normalizeKbPath(entry) === insightPath);
      if (!evidenceLinksBack) {
        pushIssue(
          errors,
          insightPath,
          "sources",
          `evidence "${normalized}" does not cite "${insightPath}" back in cited_by`
        );
      }
    }
  }

  for (const [evidencePath, data] of kbState.evidence) {
    if (!Array.isArray(data.cited_by)) {
      continue;
    }

    for (const citedBy of data.cited_by) {
      const normalized = normalizeKbPath(citedBy);
      if (!normalized || citedBy.startsWith("pm/")) {
        continue;
      }

      const insight = kbState.insights.get(normalized);
      if (!insight) {
        pushIssue(errors, evidencePath, "cited_by", `missing insight file "${normalized}"`);
        continue;
      }

      const sources = Array.isArray(insight.sources) ? insight.sources : [];
      const insightLinksBack = sources.some((entry) => normalizeKbPath(entry) === evidencePath);
      if (!insightLinksBack) {
        pushIssue(
          errors,
          evidencePath,
          "cited_by",
          `insight "${normalized}" does not cite "${evidencePath}" back in sources`
        );
      }
    }
  }
}

const REQUIRED_FEATURES_FIELDS = [
  "generated",
  "source_project",
  "files_scanned",
  "feature_count",
  "area_count",
  "areas",
];

function unquoteYamlScalar(value) {
  return String(value || "")
    .trim()
    .replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_, double, single) => double ?? single);
}

function parseFeatureFrontmatterAreas(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  const start = lines.findIndex((line) => /^areas:\s*$/.test(line));
  if (start < 0) return null;
  const areas = [];
  let current = null;
  let inFeatures = false;
  for (const line of lines.slice(start + 1)) {
    if (/^[A-Za-z_][A-Za-z0-9_-]*:/.test(line)) break;
    const area = line.match(/^ {2}- name:\s*(.+)$/);
    if (area) {
      current = { name: unquoteYamlScalar(area[1]), features: [] };
      areas.push(current);
      inFeatures = false;
      continue;
    }
    if (/^ {4}features:\s*$/.test(line) && current) {
      inFeatures = true;
      continue;
    }
    const feature = line.match(/^ {6}-\s*(.+)$/);
    if (feature && current && inFeatures) {
      current.features.push(unquoteYamlScalar(feature[1]));
      continue;
    }
    if (line.trim()) return null;
  }
  return areas.length ? areas : null;
}

function parseFeatureBodyAreas(body) {
  const areas = [];
  const issues = [];
  let current = null;
  let activeFeature = null;
  let mode = "outcome";
  const finishFeature = () => {
    if (!activeFeature) return;
    activeFeature.outcome = activeFeature.outcome_lines
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" ");
    delete activeFeature.outcome_lines;
    if (!activeFeature.outcome) issues.push("every feature must include its rendered outcome");
    if (activeFeature.highlights.length === 0)
      issues.push("every feature must include its rendered Highlights list");
    activeFeature = null;
  };
  for (const line of String(body || "").split(/\r?\n/)) {
    const area = line.match(/^##\s+([^#].*?)\s*$/);
    if (area) {
      finishFeature();
      current = { name: area[1], features: [] };
      areas.push(current);
      continue;
    }
    if (/^###\s+/.test(line)) {
      finishFeature();
      const feature = line.match(/^###\s+(.+?)\s+<!--\s*(feat-[a-f0-9]{20})\s*-->\s*$/);
      if (!feature) {
        issues.push("every feature heading must include its canonical feat-* marker");
        continue;
      }
      if (!current) {
        issues.push("feature headings must belong to a product area");
        continue;
      }
      activeFeature = {
        name: feature[1],
        feature_id: feature[2],
        outcome_lines: [],
        highlights: [],
      };
      current.features.push(activeFeature);
      mode = "outcome";
      continue;
    }
    if (!activeFeature) continue;
    if (/^\*\*Highlights:\*\*\s*$/.test(line)) {
      mode = "highlights";
      continue;
    }
    const highlight = line.match(/^-\s+(.+?)\s*$/);
    if (mode === "highlights" && highlight) {
      activeFeature.highlights.push(highlight[1]);
      continue;
    }
    if (line.trim()) {
      if (mode === "highlights")
        issues.push("feature Highlights must contain only Markdown list items");
      else activeFeature.outcome_lines.push(line);
    }
  }
  finishFeature();
  return { areas, issues };
}

function validateFeatureProjection(data, body, content, inventory) {
  const issues = [];
  const features = inventory.areas.flatMap((area) => area.features);
  const scalarChecks = [
    ["generated", data.generated, inventory.generated_at.slice(0, 10)],
    ["source_project", data.source_project, inventory.source_project],
    ["files_scanned", Number(data.files_scanned), inventory.scan.files_scanned],
    ["files_total", Number(data.files_total ?? data.files_scanned), inventory.scan.files_total],
    ["feature_count", Number(data.feature_count), features.length],
    ["area_count", Number(data.area_count), inventory.areas.length],
  ];
  for (const [field, observed, expected] of scalarChecks)
    if (observed !== expected) issues.push(`${field} does not match product/features.json`);

  const frontmatterAreas = parseFeatureFrontmatterAreas(content);
  const expectedFrontmatterAreas = inventory.areas.map((area) => ({
    name: area.name,
    features: area.features.map((feature) => feature.key),
  }));
  if (JSON.stringify(frontmatterAreas) !== JSON.stringify(expectedFrontmatterAreas))
    issues.push("frontmatter areas and feature keys do not match product/features.json");

  const parsedBody = parseFeatureBodyAreas(body);
  issues.push(...parsedBody.issues);
  const observedBodyAreas = parsedBody.areas.map((area) => ({
    name: area.name,
    features: area.features.map((feature) => ({
      name: feature.name,
      feature_id: feature.feature_id,
      outcome: feature.outcome,
      highlights: feature.highlights,
    })),
  }));
  const expectedBodyAreas = inventory.areas.map((area) => ({
    name: area.name,
    features: area.features.map((feature) => ({
      name: feature.name,
      feature_id: feature.feature_id,
      outcome: feature.outcome.replace(/\s+/g, " ").trim(),
      highlights: feature.highlights,
    })),
  }));
  if (JSON.stringify(observedBodyAreas) !== JSON.stringify(expectedBodyAreas))
    issues.push(
      "body area names, feature names, feature IDs, outcomes, or highlights do not match product/features.json"
    );
  return issues;
}

function validateFeaturesFile(pmDir, filePath, content, errors, cache, budgetState) {
  const relativeFile = relativeToPm(pmDir, filePath);
  const parsed = parseFrontmatter(content);
  if (!parsed.hasFrontmatter) {
    pushIssue(errors, relativeFile, "-", "no YAML frontmatter found");
    return;
  }
  const data = parsed.data;

  validateRequiredFields(relativeFile, data, REQUIRED_FEATURES_FIELDS, errors);

  if (!Array.isArray(data.areas) || data.areas.length === 0) {
    pushIssue(errors, relativeFile, "areas", "areas must be a non-empty array");
  }

  // Count h3 headings in the markdown body to verify feature_count
  if (data.feature_count !== undefined && data.feature_count !== null) {
    const body = parsed.body || "";
    const h3Count = (body.match(/^### /gm) || []).length;
    if (Number(data.feature_count) !== h3Count) {
      pushIssue(
        errors,
        relativeFile,
        "feature_count",
        `feature_count is ${data.feature_count} but found ${h3Count} h3 headings in body`
      );
    }
  }

  const hasVersion = Object.prototype.hasOwnProperty.call(data, "inventory_version");
  const hasFile = Object.prototype.hasOwnProperty.call(data, "inventory_file");
  if (!hasVersion && !hasFile) return;
  if (String(data.inventory_version) !== "2")
    pushIssue(errors, relativeFile, "inventory_version", "must equal 2");
  const expectedInventory = "product/features.json";
  if (data.inventory_file !== expectedInventory) {
    pushIssue(
      errors,
      relativeFile,
      "inventory_file",
      `must equal canonical companion ${expectedInventory}`
    );
    return;
  }
  const inspected = inspectProductReasoningJson(
    pmDir,
    path.join(pmDir, expectedInventory),
    "feature-inventory",
    cache,
    budgetState
  );
  if (inspected.readError) {
    pushIssue(errors, relativeFile, "inventory_file", `invalid companion: ${inspected.readError}`);
    return;
  }
  for (const issue of inspected.issues) pushIssue(errors, relativeFile, "inventory_file", issue);
  if (inspected.issues.length) return;
  for (const issue of inspected.bindingIssues)
    pushIssue(errors, relativeFile, "inventory_file", issue);
  if (inspected.bindingIssues.length) return;
  for (const issue of validateFeatureProjection(data, parsed.body, content, inspected.value))
    pushIssue(errors, relativeFile, "inventory_file", issue);
}

function inspectProductReasoningJson(pmDir, filePath, expectedType, cache, budgetState) {
  const relativeFile = relativeToPm(pmDir, filePath);
  const key = `${expectedType}:${relativeFile}`;
  let inspectionCache = null;
  if (cache) {
    inspectionCache = PRODUCT_REASONING_INSPECTION_CACHES.get(cache);
    if (!inspectionCache) {
      inspectionCache = new Map();
      PRODUCT_REASONING_INSPECTION_CACHES.set(cache, inspectionCache);
    }
  }
  if (inspectionCache?.has(key)) return inspectionCache.get(key);
  let result;
  try {
    const bytes = readProductReasoningInput(
      pmDir,
      relativeFile,
      cache,
      budgetState,
      4 * 1024 * 1024
    ).bytes;
    const value = JSON.parse(bytes.toString("utf8"));
    const issues =
      expectedType === "decision-brief"
        ? validateDecisionBrief(value)
        : validateFeatureInventory(value);
    const bindingIssues =
      issues.length > 0
        ? []
        : expectedType === "decision-brief"
          ? verifyDecisionBriefBindings(pmDir, value, { cache, budgetState })
          : verifyArtifactBindings(pmDir, [value.markdown_binding], { cache, budgetState });
    result = { value, issues, bindingIssues, readError: null };
  } catch (error) {
    result = { value: null, issues: [], bindingIssues: [], readError: error.message };
  }
  if (inspectionCache) inspectionCache.set(key, result);
  return result;
}

function validateProductReasoningJson(
  pmDir,
  filePath,
  errors,
  expectedType,
  sourceDir = null,
  cache = null,
  budgetState = null
) {
  const relativeFile = relativeToPm(pmDir, filePath);
  const inspected = inspectProductReasoningJson(pmDir, filePath, expectedType, cache, budgetState);
  if (inspected.readError)
    return pushIssue(
      errors,
      relativeFile,
      "-",
      `invalid product reasoning JSON: ${inspected.readError}`
    );
  for (const issue of inspected.issues) pushIssue(errors, relativeFile, "contract", issue);
  if (inspected.issues.length) return;
  for (const issue of inspected.bindingIssues) pushIssue(errors, relativeFile, "binding", issue);
  if (expectedType === "feature-inventory") {
    if (!sourceDir) {
      pushIssue(errors, relativeFile, "source_refs", "source directory is required for validation");
    } else {
      for (const issue of validateFeatureSourceRefs(inspected.value, sourceDir))
        pushIssue(errors, relativeFile, "source_refs", issue);
    }
  }
}

function validateReasoningFrontmatter(pmDir, markdownPath, data, errors, kind, cache, budgetState) {
  const relativeMarkdown = relativeToPm(pmDir, markdownPath);
  const hasVersion = Object.prototype.hasOwnProperty.call(data, "reasoning_version");
  const hasBrief = Object.prototype.hasOwnProperty.call(data, "decision_brief");
  if (!hasVersion && !hasBrief) return;
  if (String(data.reasoning_version) !== "2")
    pushIssue(errors, relativeMarkdown, "reasoning_version", "must equal 2");
  const slug = path.basename(markdownPath, ".md");
  const expectedBrief =
    kind === "strategy"
      ? "strategy.decision.json"
      : `${kind === "think" ? "thinking" : "backlog"}/${slug}.decision.json`;
  if (data.decision_brief !== expectedBrief) {
    pushIssue(
      errors,
      relativeMarkdown,
      "decision_brief",
      `must equal canonical companion ${expectedBrief}`
    );
    return;
  }
  const inspected = inspectProductReasoningJson(
    pmDir,
    path.join(pmDir, expectedBrief),
    "decision-brief",
    cache,
    budgetState
  );
  if (inspected.readError) {
    pushIssue(
      errors,
      relativeMarkdown,
      "decision_brief",
      `invalid companion: ${inspected.readError}`
    );
    return;
  }
  const brief = inspected.value;
  const issues = [...inspected.issues];
  if (brief !== null && typeof brief === "object" && !Array.isArray(brief)) {
    if (brief.kind !== kind) issues.push(`decision kind must equal ${kind}`);
    if (kind !== "strategy" && brief.slug !== slug) issues.push(`decision slug must equal ${slug}`);
  }
  for (const issue of issues) pushIssue(errors, relativeMarkdown, "decision_brief", issue);
  if (issues.length) return;
  for (const issue of inspected.bindingIssues)
    pushIssue(errors, relativeMarkdown, "decision_brief", issue);
}

function validateMemoryEntry(relativeFile, entry, index, errors, requireArchivedAt) {
  const prefix = `entries[${index}]`;
  const requiredFields = ["date", "source", "category", "learning"];
  for (const field of requiredFields) {
    if (entry[field] === undefined || entry[field] === null) {
      pushIssue(errors, relativeFile, prefix, `missing required field "${field}"`);
    }
  }

  if (entry.date && !isIsoDate(entry.date)) {
    pushIssue(
      errors,
      relativeFile,
      prefix,
      `invalid date format "${entry.date}" — expected YYYY-MM-DD`
    );
  }

  if (entry.category) {
    if (FORBIDDEN_ENUM_PATTERN.test(entry.category)) {
      pushIssue(
        errors,
        relativeFile,
        prefix,
        `forbidden syntax in "${entry.category}" — enum values must not contain parenthetical content`
      );
    } else if (!VALID_MEMORY_CATEGORIES.includes(entry.category)) {
      pushIssue(
        errors,
        relativeFile,
        prefix,
        `invalid category "${entry.category}" — valid: ${VALID_MEMORY_CATEGORIES.join(", ")}`
      );
    }
  }

  if (entry.pinned !== undefined && entry.pinned !== "true" && entry.pinned !== "false") {
    pushIssue(errors, relativeFile, prefix, `pinned must be a boolean, got "${entry.pinned}"`);
  }

  if (requireArchivedAt) {
    if (entry.archived_at === undefined || entry.archived_at === null) {
      pushIssue(errors, relativeFile, prefix, `missing required field "archived_at"`);
    } else if (!isIsoDate(entry.archived_at)) {
      pushIssue(
        errors,
        relativeFile,
        prefix,
        `invalid archived_at format "${entry.archived_at}" — expected YYYY-MM-DD`
      );
    }
  }
}

function validateMemoryDocument(pmDir, fileName, expectedType, requireArchivedAt, errors) {
  const filePath = path.join(pmDir, fileName);
  if (!fs.existsSync(filePath)) {
    return;
  }

  const parsed = readParsedFrontmatter(filePath, fileName, errors);
  if (!parsed) {
    return;
  }

  const data = parsed.data;

  if (data.type !== expectedType) {
    pushIssue(errors, fileName, "type", `expected "${expectedType}", got "${data.type}"`);
  }

  if (!Array.isArray(data.entries)) {
    pushIssue(errors, fileName, "entries", "entries must be a list");
    return;
  }

  for (let i = 0; i < data.entries.length; i++) {
    validateMemoryEntry(fileName, data.entries[i], i, errors, requireArchivedAt);
  }
}

function validateConfig(configPath) {
  const errors = [];
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return { errors: [{ file: configPath, field: "-", msg: "invalid or missing config.json" }] };
  }

  if (config.sync !== undefined && config.sync !== null) {
    if (typeof config.sync !== "object" || Array.isArray(config.sync)) {
      pushIssue(errors, "config.json", "sync", "sync must be an object");
    } else {
      for (const field of ["enabled", "auto_pull", "auto_push"]) {
        if (config.sync[field] !== undefined && typeof config.sync[field] !== "boolean") {
          pushIssue(
            errors,
            "config.json",
            `sync.${field}`,
            `sync.${field} must be a boolean, got ${typeof config.sync[field]}`
          );
        }
      }
    }
  }

  return { errors };
}

function validate(pmDir, options = {}) {
  const errors = [];
  const warnings = [];
  const backlogIds = new Map();
  const kbState = {
    insights: new Map(),
    evidence: new Map(),
  };
  const productReasoningCache = new Map();
  const productReasoningBudget = {
    remaining: options.productReasoningBudgetBytes ?? 64 * 1024 * 1024,
  };

  const backlogDir = path.join(pmDir, "backlog");
  if (fs.existsSync(backlogDir)) {
    const files = fs.readdirSync(backlogDir).filter((file) => file.endsWith(".md"));
    for (const file of files) {
      const filePath = path.join(backlogDir, file);
      if (file === "index.md") {
        validateIndexFile(pmDir, filePath, errors);
        continue;
      }

      const parsed = readParsedFrontmatter(filePath, file, errors, {
        pmDir,
        cache: productReasoningCache,
        budgetState: productReasoningBudget,
        hasCompanion: pathEntryExists(
          path.join(backlogDir, `${path.basename(file, ".md")}.decision.json`)
        ),
      });
      if (!parsed) {
        continue;
      }

      validateBacklogItem(filePath, parsed.data, errors, warnings);
      validateReasoningFrontmatter(
        pmDir,
        filePath,
        parsed.data,
        errors,
        "idea",
        productReasoningCache,
        productReasoningBudget
      );

      if (parsed.data.id) {
        if (backlogIds.has(parsed.data.id)) {
          pushIssue(
            errors,
            file,
            "id",
            `duplicate ID "${parsed.data.id}" — also used by ${backlogIds.get(parsed.data.id)}`
          );
        } else {
          backlogIds.set(parsed.data.id, file);
        }
      }

      if (parsed.data.parent && parsed.data.parent !== "null") {
        const parentFile = `${parsed.data.parent}.md`;
        if (!fs.existsSync(path.join(backlogDir, parentFile))) {
          pushIssue(
            warnings,
            file,
            "parent",
            `parent "${parsed.data.parent}" not found in backlog/`
          );
        }
      }

      // children: field removed (PM-231) — issue decomposition lives in the RFC, not the backlog
    }

    const itemIds = Array.from(backlogIds.keys()).filter((id) => /^[A-Z]+-\d+$/.test(id));
    // Once items acquire tracker IDs, the remaining PM numbers are a partial sequence.
    if (itemIds.length > 0 && itemIds.every((id) => /^PM-\d+$/.test(id))) {
      const ids = itemIds.map((id) => Number(id.slice(3))).sort((a, b) => a - b);
      const minId = ids[0];
      const maxId = ids[ids.length - 1];
      const gaps = [];
      for (let value = minId; value <= maxId; value++) {
        if (!ids.includes(value)) {
          gaps.push(`PM-${String(value).padStart(3, "0")}`);
        }
      }
      if (gaps.length > 0) {
        pushIssue(warnings, "backlog/", "id", `ID gaps: ${gaps.join(", ")}`);
      }
    }
  }

  const strategyPath = path.join(pmDir, "strategy.md");
  if (fs.existsSync(strategyPath)) {
    const parsed = readParsedFrontmatter(strategyPath, "strategy.md", errors, {
      pmDir,
      cache: productReasoningCache,
      budgetState: productReasoningBudget,
      hasCompanion: pathEntryExists(path.join(pmDir, "strategy.decision.json")),
    });
    if (parsed) {
      validateStrategy(strategyPath, parsed.data, errors);
      validateReasoningFrontmatter(
        pmDir,
        strategyPath,
        parsed.data,
        errors,
        "strategy",
        productReasoningCache,
        productReasoningBudget
      );
    }
  }

  const thinkingDir = path.join(pmDir, "thinking");
  for (const filePath of walkMarkdownFiles(thinkingDir)) {
    const base = path.basename(filePath);
    if (base === "index.md") {
      validateIndexFile(pmDir, filePath, errors);
      continue;
    }

    const relativeFile = relativeToPm(pmDir, filePath);
    const parsed = readParsedFrontmatter(filePath, relativeFile, errors, {
      pmDir,
      cache: productReasoningCache,
      budgetState: productReasoningBudget,
      hasCompanion: pathEntryExists(
        path.join(path.dirname(filePath), `${path.basename(filePath, ".md")}.decision.json`)
      ),
    });
    if (!parsed) {
      continue;
    }

    validateThinkingFile(pmDir, filePath, parsed.data, errors, warnings);
    validateReasoningFrontmatter(
      pmDir,
      filePath,
      parsed.data,
      errors,
      "think",
      productReasoningCache,
      productReasoningBudget
    );
  }

  const insightsDir = path.join(pmDir, "insights");
  for (const filePath of walkMarkdownFiles(insightsDir)) {
    const base = path.basename(filePath);
    if (base === "index.md") {
      validateIndexFile(pmDir, filePath, errors);
      continue;
    }
    if (base === "log.md") {
      validateLogFile(pmDir, filePath, errors);
      continue;
    }

    const relativeFile = relativeToPm(pmDir, filePath);
    const parsed = readParsedFrontmatter(filePath, relativeFile, errors);
    if (!parsed) {
      continue;
    }

    if (parsed.data.type === "landscape") {
      pushIssue(warnings, relativeFile, "type", "type 'landscape' is deprecated, use 'insight'");
      parsed.data.type = "insight";
    }

    validateInsightFile(pmDir, filePath, parsed.data, errors, kbState);
  }

  const evidenceDir = path.join(pmDir, "evidence");
  for (const filePath of walkMarkdownFiles(evidenceDir)) {
    const base = path.basename(filePath);
    if (base === "index.md") {
      validateIndexFile(pmDir, filePath, errors);
      continue;
    }
    if (base === "log.md") {
      validateLogFile(pmDir, filePath, errors);
      continue;
    }

    const relativeFile = relativeToPm(pmDir, filePath);
    const parsed = readParsedFrontmatter(filePath, relativeFile, errors);
    if (!parsed) {
      continue;
    }

    if (parsed.data.type === "notes") {
      validateNotesFile(pmDir, filePath, parsed.data, errors);
    } else if (parsed.data.type && parsed.data.type.startsWith("competitor-")) {
      validateCompetitorFile(pmDir, filePath, parsed.data, errors);
      kbState.evidence.set(relativeFile, parsed.data);
    } else {
      validateEvidenceFile(pmDir, filePath, parsed.data, errors, kbState);
    }
  }

  validateBidirectionalCitations(errors, kbState);
  validateEvidenceV2(pmDir, errors);

  const featuresPath = path.join(pmDir, "product", "features.md");
  if (fs.existsSync(featuresPath)) {
    try {
      const relative = relativeToPm(pmDir, featuresPath);
      const uncachedInput = readProjectInput(pmDir, relative, 4 * 1024 * 1024);
      const preview = parseFrontmatter(uncachedInput.bytes.toString("utf8"));
      const relevant =
        pathEntryExists(path.join(pmDir, "product", "features.json")) ||
        Object.hasOwn(preview.data || {}, "inventory_version") ||
        Object.hasOwn(preview.data || {}, "inventory_file");
      const input = relevant
        ? cacheProductReasoningInput(
            relative,
            uncachedInput,
            productReasoningCache,
            productReasoningBudget
          )
        : uncachedInput;
      validateFeaturesFile(
        pmDir,
        featuresPath,
        input.bytes.toString("utf8"),
        errors,
        productReasoningCache,
        productReasoningBudget
      );
    } catch (error) {
      pushIssue(
        errors,
        "product/features.md",
        "-",
        `cannot read regular Markdown file: ${error.message}`
      );
    }
  }

  const decisionCandidates = [path.join(pmDir, "strategy.decision.json")];
  for (const directory of [path.join(pmDir, "thinking"), path.join(pmDir, "backlog")]) {
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.endsWith(".decision.json")) {
        decisionCandidates.push(path.join(directory, entry.name));
      }
    }
  }
  for (const candidate of decisionCandidates) {
    if (pathEntryExists(candidate))
      validateProductReasoningJson(
        pmDir,
        candidate,
        errors,
        "decision-brief",
        null,
        productReasoningCache,
        productReasoningBudget
      );
  }
  const featureInventoryPath = path.join(pmDir, "product", "features.json");
  if (pathEntryExists(featureInventoryPath)) {
    validateProductReasoningJson(
      pmDir,
      featureInventoryPath,
      errors,
      "feature-inventory",
      options.sourceDir || null,
      productReasoningCache,
      productReasoningBudget
    );
  }

  validateMemoryDocument(pmDir, "memory.md", "project-memory", false, errors);
  validateMemoryDocument(pmDir, "memory-archive.md", "project-memory-archive", true, errors);

  return { errors, warnings, backlogCount: backlogIds.size };
}

function runPluginMode(args) {
  const { loadRules, runPack } = require("./rules/plugin/index.js");
  const {
    SEMANTIC_RULE_IDS,
    validateSemanticContracts,
  } = require("./lib/skill-authoring/semantic-contracts.js");
  let rootDir = process.cwd();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) {
      rootDir = args[i + 1];
      i++;
    }
  }
  if (!fs.existsSync(rootDir)) {
    console.log(JSON.stringify({ ok: false, error: `plugin root not found: ${rootDir}` }));
    process.exitCode = 1;
    return;
  }
  // Only enforced rules enter the authoritative plugin check. The authoring
  // contract graduated to error severity after the runtime tree reached a
  // zero-issue baseline; skill-audit remains the grouped presentation view.
  const enforcedRules = loadRules().filter((rule) => rule.severity === "error");
  const result = runPack(rootDir, { rules: enforcedRules });
  const semanticIssues = validateSemanticContracts(rootDir);
  const issues = [...result.issues, ...semanticIssues].sort((left, right) =>
    [left.ruleId, left.file, left.message]
      .join("\0")
      .localeCompare([right.ruleId, right.file, right.message].join("\0"))
  );
  const hasError = issues.some((i) => i.severity === "error");
  const out = {
    ok: !hasError,
    mode: "plugin",
    pack_version: result.packVersion,
    rules_run: result.rulesRun + SEMANTIC_RULE_IDS.length,
    files_scanned: result.filesScanned,
    issues,
  };
  console.log(JSON.stringify(out, null, 2));
  // exitCode, not process.exit(): a hard exit drops piped stdout past the
  // first 8KB chunk, truncating large issue lists mid-JSON.
  process.exitCode = hasError ? 1 : 0;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--plugin")) {
    runPluginMode(args);
    return;
  }
  let pmDir = null;
  let sourceDir = process.cwd();

  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--dir" && args[index + 1]) {
      pmDir = args[index + 1];
      index++;
    } else if (args[index] === "--source-dir" && args[index + 1]) {
      sourceDir = args[index + 1];
      index++;
    }
  }

  if (!pmDir) {
    pmDir = path.join(process.cwd(), "pm");
  }

  if (!fs.existsSync(pmDir)) {
    console.log(JSON.stringify({ ok: false, error: `pm directory not found: ${pmDir}` }));
    process.exitCode = 1;
    return;
  }

  const { errors, warnings, backlogCount } = validate(pmDir, { sourceDir });
  const result = {
    ok: errors.length === 0,
    backlog_items: backlogCount,
    errors: errors.length,
    warnings: warnings.length,
    details: [],
  };

  for (const error of errors) {
    result.details.push({
      level: "error",
      file: error.file,
      field: error.field,
      message: error.msg,
    });
  }

  for (const warning of warnings) {
    result.details.push({
      level: "warning",
      file: warning.file,
      field: warning.field,
      message: warning.msg,
    });
  }

  console.log(JSON.stringify(result, null, 2));
  process.exitCode = errors.length > 0 ? 1 : 0;
}

// Export before invoking main() so that lazy requires from submodules (e.g.
// scripts/rules/plugin/index.js) observe a populated module.exports when the
// CLI re-enters this module via runPluginMode's child require.
module.exports = {
  validate,
  validateConfig,
  parseBooleanFlag,
  resolveKind,
  walkMarkdownFiles,
  // Exported for drift-detection tests
  VALID_STATUSES,
  VALID_PRIORITIES,
  VALID_EVIDENCE,
  VALID_SCOPE,
  VALID_GAP,
  VALID_BACKLOG_KINDS,
  VALID_INSIGHT_STATUSES,
  VALID_CONFIDENCE,
  VALID_SOURCE_ORIGINS,
  VALID_MEMORY_CATEGORIES,
  VALID_COMPETITOR_TYPES,
  VALID_THINKING_STATUSES,
  REQUIRED_BACKLOG_FIELDS,
  REQUIRED_STRATEGY_FIELDS,
  REQUIRED_INSIGHT_FIELDS,
  REQUIRED_EVIDENCE_FIELDS,
  REQUIRED_NOTES_FIELDS,
  REQUIRED_COMPETITOR_FIELDS,
};

if (require.main === module) {
  main();
}

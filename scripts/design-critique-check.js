#!/usr/bin/env node
"use strict";
const { validatePendingAtCapture } = require("./lib/capture-loading-readiness");

const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { inspectHtmlArtifact, structuralMarkup } = require("./artifact-check");
const {
  VIEWPORTS: ARTIFACT_VIEWPORTS,
  probeDataMarkerVisibility,
  resolveBrowser,
  validateMetrics,
} = require("./artifact-render-check");
const { compareRfc3339DateTimes, isRfc3339DateTime } = require("./lib/iso-time");
const {
  PRODUCT_UI_VISUAL_THRESHOLDS,
  inspectPdfBytes,
  inspectPngHeaderBytes,
  inspectPngVisualBytes,
  visualDifference,
} = require("./lib/media-inspect");
const {
  isManagedCaptureMemberPath,
  immutableCaptureRoute,
  assertAttemptArtifactPaths,
} = require("./lib/design-critique-capture-path");
const { coverageReasonIssue } = require("./lib/design-critique-coverage-reason");
const { validateScenarios, coverageIdentity } = require("./lib/design-critique-scenarios");
const { hasNativeFocusBandChange } = require("./lib/native-focus-pixels");
const { createNativeRegionCache } = require("./lib/native-region-cache");
const {
  MAX_EVIDENCE_ROWS,
  REVIEW_ASSURANCE,
  SCORE_KEYS,
  canonicalJson,
  normalizePrimaryReviewResult,
  reviewFindingId,
} = require("./lib/design-critique-review-result");
const { checkCorrectionProof } = require("./lib/design-review-correction");
const { FINDING_FIELDS, findingEnums, findingVocabulary } = require("./lib/design-review-schema");
const { createProjectInputVerificationContext, readProjectInput } = require("./lib/project-file");
const { MAX_RAW_AUDIT_BYTES, normalizeAuditBytes } = require("./design-critique-audit-normalize");
const {
  MAX_RECOVERY_ROUNDS,
  RECOVERY_POLICY,
  recoveryRequiresAuthority,
  recoveryRequiresDecision,
  validateScopedRecovery,
} = require("./lib/scoped-recovery");
const {
  nativeRequiredChecks,
  validateNativeControls,
} = require("./lib/design-critique-native-audit");
const {
  ACQUISITION_METHOD: TRUSTED_CAPTURE_ACQUISITION,
  BROWSER_ARGS_PROFILE: TRUSTED_CAPTURE_BROWSER_PROFILE,
  CAPTURE_ASSURANCE: TRUSTED_CAPTURE_ASSURANCE,
  browserIdentity,
  captureVisualMetrics,
  validateMeaningfulVisual,
  manifestShape: validateCaptureManifestShape,
  validateAssertionVisibility,
  validateFileLabelBaseline,
  validateStateAssertion,
  validateSurfacePattern,
  validateUrlIdentity,
  validateViewport,
  validViewportScroll,
  urlMatchesSurface,
} = require("./design-critique-capture");
const { version: PLUGIN_VERSION } = require("../plugin.config.json");
const { maestroAppLabels, maestroLabelRegions } = require("./lib/maestro-label-regions");
const { nativePopupStateRegion } = require("./lib/native-popup-content");
const { loadPdfCapture, normalizePdfAudit } = require("./lib/design-critique-pdf");
// These capture-time identities use the supported native observation contract.
// Inactive rows and internally revalidated frozen checkpoints retain these
// capture-time identities. Active evidence must use this release or an
// explicitly compatible release with the same native evidence contract.
// 1.14.24 changes evidence-record selection only; its capture producer, native
// audits, pixel thresholds and report renderer are unchanged from 1.14.23.
// 1.14.25 extends checker-side named-text comparison only. Its native producer,
// audit and report observation contracts remain unchanged. Compatibility is
// explicit and never grants acceptance to an unknown future release.
// 1.14.26 changes only checker-side localized pending-button comparison.
// 1.14.27 adds optional native Shift preparation; existing observations and
// all audit/pixel acceptance guards are unchanged for earlier producers.
const COMPATIBLE_NATIVE_EVIDENCE_VERSIONS = new Map([
  ["1.14.24", new Set(["1.14.23"])],
  ["1.14.25", new Set(["1.14.23", "1.14.24"])],
  ["1.14.26", new Set(["1.14.23", "1.14.24", "1.14.25"])],
  ["1.14.27", new Set(["1.14.23", "1.14.24", "1.14.25", "1.14.26"])],
  // 1.14.29 changes checker-side sparse state comparison only; the native
  // producer and observation contract are unchanged from 1.14.28.
  ["1.14.29", new Set(["1.14.28"])],
  // 1.14.30 only extends offline regional comparison of existing native proof.
  ["1.14.30", new Set(["1.14.28", "1.14.29"])],
  // 1.14.31 changes lifecycle guidance only. 1.14.32 adds optional sparse
  // metrics; existing native collections, audits and integrity stay unchanged.
  ["1.14.31", new Set(["1.14.28", "1.14.29", "1.14.30"])],
  ["1.14.32", new Set(["1.14.28", "1.14.29", "1.14.30", "1.14.31"])],
  // 1.14.33 retains failed historical duplicate-image quality only. Native
  // collections, audits, pixel identity and current evidence are unchanged.
  ["1.14.33", new Set(["1.14.28", "1.14.29", "1.14.30", "1.14.31", "1.14.32"])],
  // 1.14.34 extends checker-side centered named-text comparison only.
  // Native collections, audits, pixel thresholds and producer bytes are unchanged.
  ["1.14.34", new Set(["1.14.28", "1.14.29", "1.14.30", "1.14.31", "1.14.32", "1.14.33"])],
  // 1.14.38 extends offline modal-title comparison only. The native producer,
  // observations and pixel thresholds are unchanged from 1.14.37.
  ["1.14.38", new Set(["1.14.37"])],
  // 1.14.39 extends offline empty-state text comparison only. The native
  // producer, audits, report contract and all pixel thresholds are unchanged.
  ["1.14.39", new Set(["1.14.37", "1.14.38"])],
  // 1.14.40 adds loading-only pending image reads. Existing native records,
  // audits and pixel proof from these producers retain the same contract.
  ["1.14.40", new Set(["1.14.37", "1.14.38", "1.14.39"])],
  // The optional native file-label binding is new; ordinary captures retain
  // their original native and audit contracts.
  ["1.14.41", new Set(["1.14.37", "1.14.38", "1.14.39", "1.14.40"])],
  // Direct PDF evidence is additive; native web collection and audit contracts
  // are unchanged. Only these explicitly known releases remain compatible.
  ["1.14.42", new Set(["1.14.37", "1.14.38", "1.14.39", "1.14.40", "1.14.41"])],
  // Review checkpoint recording changes no native capture or audit contract.
  ["1.14.43", new Set(["1.14.37", "1.14.38", "1.14.39", "1.14.40", "1.14.41", "1.14.42"])],
  // Shared-error comparison is checker-only. Preserve the unchanged 44 native
  // producer and report contracts; earlier producers remain historical only.
  ["1.14.45", new Set(["1.14.44"])],
  // MCP workflow coverage leaves native capture, audit and report contracts unchanged.
  ["1.14.47", new Set(["1.14.46"])],
  // Controlled-popup comparison changes no native capture or audit contract.
  ["1.14.48", new Set(["1.14.46", "1.14.47"])],
  // Horizontal-overflow geometry proof is checker-only. The 1.14.50 native
  // producer, raw audits, normalizer and report contracts are unchanged.
  ["1.14.51", new Set(["1.14.50"])],
  // Review identity recovery changes no native collection or audit contract.
  ["1.14.52", new Set(["1.14.50", "1.14.51"])],
  // Delivery ownership maintenance changes no native capture or audit contract.
  ["1.14.53", new Set(["1.14.50", "1.14.51", "1.14.52"])],
  // Push preflight changes no native producer, audit or report contract.
  ["1.14.54", new Set(["1.14.50", "1.14.51", "1.14.52", "1.14.53"])],
  // Execution receipts and configuration preflight do not change native evidence.
  ["1.14.55", new Set(["1.14.50", "1.14.51", "1.14.52", "1.14.53", "1.14.54"])],
  // Published-PR QA recovery changes no native producer, audit or report contract.
  ["1.14.56", new Set(["1.14.50", "1.14.51", "1.14.52", "1.14.53", "1.14.54", "1.14.55"])],
  // Metadata authorization guidance changes no native producer, audit or report contract.
  [
    "1.14.57",
    new Set(["1.14.50", "1.14.51", "1.14.52", "1.14.53", "1.14.54", "1.14.55", "1.14.56"]),
  ],
  // Provider transport and awaited failure observation preserve the successful
  // native contract: pre-connect isolation, samples and audit checks are unchanged.
  [
    "1.14.58",
    new Set([
      "1.14.50",
      "1.14.51",
      "1.14.52",
      "1.14.53",
      "1.14.54",
      "1.14.55",
      "1.14.56",
      "1.14.57",
    ]),
  ],
  // Interrupted-attempt guidance changes no native capture or audit contract.
  [
    "1.14.59",
    new Set([
      "1.14.50",
      "1.14.51",
      "1.14.52",
      "1.14.53",
      "1.14.54",
      "1.14.55",
      "1.14.56",
      "1.14.57",
      "1.14.58",
    ]),
  ],
  ["1.14.60", new Set(Array.from({ length: 10 }, (_, i) => `1.14.${50 + i}`))],
  ["1.14.61", new Set(Array.from({ length: 11 }, (_, i) => `1.14.${50 + i}`))],
  // The resolved P0/P1 element-region path only reads retained native
  // visual_bounds. It changes no native capture or audit contract.
  ["1.14.62", new Set(Array.from({ length: 12 }, (_, i) => `1.14.${50 + i}`))],
  // 1.14.63 passes the preview source root to RFC re-verification and
  // survives an early runtime exit. It changes no native capture or audit contract.
  ["1.14.63", new Set(Array.from({ length: 13 }, (_, i) => `1.14.${50 + i}`))],
  // 1.14.64 changes only visible report text matching.
  ["1.14.64", new Set(Array.from({ length: 14 }, (_, i) => `1.14.${50 + i}`))],
  // Implementation and critique setup guidance do not change native evidence.
  ["1.14.65", new Set(Array.from({ length: 15 }, (_, i) => `1.14.${50 + i}`))],
  // A new standalone skill does not change native evidence.
  ["1.14.66", new Set(Array.from({ length: 16 }, (_, i) => `1.14.${50 + i}`))],
  // Session archive storage preserves the native evidence format.
  ["1.14.67", new Set(Array.from({ length: 17 }, (_, i) => `1.14.${50 + i}`))],
  // The Design Director path adds a separate report; native evidence is unchanged.
  ["1.14.68", new Set(Array.from({ length: 18 }, (_, i) => `1.14.${50 + i}`))],
  // Design Director report checks do not touch native evidence.
  ["1.14.69", new Set(Array.from({ length: 19 }, (_, i) => `1.14.${50 + i}`))],
  // Standing merge authorization and the director build path do not touch native evidence.
  ["1.15.0", new Set(Array.from({ length: 20 }, (_, i) => `1.14.${50 + i}`))],
  // The browser now waits for protocol handlers without changing the evidence format.
  ["1.15.1", new Set([...Array.from({ length: 20 }, (_, i) => `1.14.${50 + i}`), "1.15.0"])],
  // Verification planning does not change the native capture evidence format.
  [
    "1.15.2",
    new Set([...Array.from({ length: 20 }, (_, i) => `1.14.${50 + i}`), "1.15.0", "1.15.1"]),
  ],
]);
// Review dispute merging and adjudication do not change the native capture evidence format.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.0",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.15.2"), "1.15.2"])
);
// QA restart and write-once receipt naming do not change the native capture evidence format.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.1",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.0"), "1.16.0"])
);
// Review sweep guidance does not change the native capture evidence format.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.2",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.1"), "1.16.1"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.3",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.2"), "1.16.2"])
);
// Merge-from-base freshness does not change the native capture evidence format.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.4",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.3"), "1.16.3"])
);
// This release adds checker-side Maestro comparison only. Capture and audit formats are unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.5",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.4"), "1.16.4"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.6",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.5"), "1.16.5"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.7",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.6"), "1.16.6"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.8",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.7"), "1.16.7"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.9",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.8"), "1.16.8"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.10",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.9"), "1.16.9"])
);
// 1.16.11 changes Dev QA recovery, not native evidence capture.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.11",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.10"), "1.16.10"])
);
// 1.16.12 changes local final verification, not native evidence capture.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.12",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.11"), "1.16.11"])
);
// 1.16.13 changes Design recovery. The capture format is unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.13",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.12"), "1.16.12"])
);
// 1.16.14 changes Review model selection. Native captures are unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.14",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.13"), "1.16.13"])
);
// 1.16.15 adds attempt-local paths without changing native evidence bytes.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.15",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.14"), "1.16.14"])
);
// 1.16.16 changes source Review prose limits. Native evidence is unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.16",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.15"), "1.16.15"])
);
// 1.16.17 repairs native popover hit testing without changing evidence format.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.17",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.16"), "1.16.16"])
);
// 1.16.18 repairs QA history recording without changing native evidence format.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.18",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.17"), "1.16.17"])
);
// 1.16.19 expands Fresh Eyes vocabulary; capture and prompt formats are unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.19",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.18"), "1.16.18"])
);
// 1.16.20 changes only the source-review launcher budget; native evidence is unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.20",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.19"), "1.16.19"])
);
// 1.16.21 changes source-review lifecycle only; native evidence bytes are unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.21",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.20"), "1.16.20"])
);
// 1.16.22 changes model selection; native capture evidence bytes are unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.22",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.21"), "1.16.21"])
);
// 1.16.23 changes Review recovery only. Capture evidence is unchanged.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.23",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.22"), "1.16.22"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.24",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.23"), "1.16.23"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.25",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.24"), "1.16.24"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.26",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.25"), "1.16.25"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.27",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.26"), "1.16.26"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.28",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.27"), "1.16.27"])
);
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.29",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.28"), "1.16.28"])
);
// 1.16.30 adds native backdrop/clip proof without changing exported evidence.
// Preserve the explicitly registered released evidence lineage.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.30",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.29"), "1.16.29"])
);
// 1.16.31 changes Design recovery eligibility, not capture evidence bytes.
COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.set(
  "1.16.31",
  new Set([...COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get("1.16.30"), "1.16.30"])
);
function currentNativeEvidenceVersion(version) {
  return (
    version === PLUGIN_VERSION ||
    COMPATIBLE_NATIVE_EVIDENCE_VERSIONS.get(PLUGIN_VERSION)?.has(version) === true
  );
}
// Sparse heading/caption proof first shipped in 1.14.32. A compatible
// ordinary native producer does not necessarily support this optional proof.
const SPARSE_CONTENT_PRODUCER_VERSIONS = new Map([
  ["1.14.32", new Set(["1.14.32"])],
  ["1.14.33", new Set(["1.14.32", "1.14.33"])],
  ["1.14.34", new Set(["1.14.32", "1.14.33", "1.14.34"])],
  // 1.14.35 changes paragraph hierarchy collection, not sparse pixel proof.
  // Earlier producers are retained only through the historical identity gate.
  ["1.14.35", new Set(["1.14.32", "1.14.33", "1.14.34", "1.14.35"])],
  // 1.14.36 changes calendar selection collection, not sparse pixel proof.
  ["1.14.36", new Set(["1.14.32", "1.14.33", "1.14.34", "1.14.35", "1.14.36"])],
  // 1.14.37 scopes accessible-name bounds to exported roles. Sparse pixel
  // proof is unchanged; historical identities still require the frozen gate.
  ["1.14.37", new Set(["1.14.32", "1.14.33", "1.14.34", "1.14.35", "1.14.36", "1.14.37"])],
  [
    "1.14.38",
    new Set(["1.14.32", "1.14.33", "1.14.34", "1.14.35", "1.14.36", "1.14.37", "1.14.38"]),
  ],
  [
    "1.14.39",
    new Set([
      "1.14.32",
      "1.14.33",
      "1.14.34",
      "1.14.35",
      "1.14.36",
      "1.14.37",
      "1.14.38",
      "1.14.39",
    ]),
  ],
]);
// Image-loading eligibility does not change the sparse heading/caption proof.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.40",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.39"), "1.14.40"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.41",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.40"), "1.14.41"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.42",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.41"), "1.14.42"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.43",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.42"), "1.14.43"])
);
// Native tab restoration changes active collection, not sparse pixel proof.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.44",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.43"), "1.14.44"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.45",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.44"), "1.14.45"])
);
// Searchable-listbox probe ordering leaves sparse pixel proof unchanged.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.46",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.45"), "1.14.46"])
);
// MCP workflow coverage leaves sparse pixel proof unchanged.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.47",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.46"), "1.14.47"])
);
// Controlled-popup regional comparison changes no sparse producer contract.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.48",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.47"), "1.14.48"])
);
// Native key encoding changes active collection, not sparse pixel proof.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.49",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.48"), "1.14.49"])
);
// QA lifecycle recovery leaves native collection and sparse pixel proof unchanged.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.50",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.49"), "1.14.50"])
);
// Horizontal-overflow geometry proof leaves sparse pixel proof unchanged.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.51",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.50"), "1.14.51"])
);
// Review identity recovery leaves sparse pixel proof unchanged.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.52",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.51"), "1.14.52"])
);
// Delivery ownership maintenance leaves sparse pixel proof unchanged.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.53",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.52"), "1.14.53"])
);
// Push preflight leaves sparse pixel proof unchanged.
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.54",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.53"), "1.14.54"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.55",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.54"), "1.14.55"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.56",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.55"), "1.14.56"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.57",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.56"), "1.14.57"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.58",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.57"), "1.14.58"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.59",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.58"), "1.14.59"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.60",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.59"), "1.14.60"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.61",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.60"), "1.14.61"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.62",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.61"), "1.14.62"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.63",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.62"), "1.14.63"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.64",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.63"), "1.14.64"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.65",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.64"), "1.14.65"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.66",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.65"), "1.14.66"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.67",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.66"), "1.14.67"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.68",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.67"), "1.14.68"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.14.69",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.68"), "1.14.69"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.15.0",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.14.69"), "1.15.0"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.15.1",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.15.0"), "1.15.1"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.15.2",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.15.1"), "1.15.2"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.0",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.15.2"), "1.16.0"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.1",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.0"), "1.16.1"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.2",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.1"), "1.16.2"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.3",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.2"), "1.16.3"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.4",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.3"), "1.16.4"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.5",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.4"), "1.16.5"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.6",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.5"), "1.16.6"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.7",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.6"), "1.16.7"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.8",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.7"), "1.16.8"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.9",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.8"), "1.16.9"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.10",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.9"), "1.16.10"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.11",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.10"), "1.16.11"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.12",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.11"), "1.16.12"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.13",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.12"), "1.16.13"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.14",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.13"), "1.16.14"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.15",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.14"), "1.16.15"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.16",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.15"), "1.16.16"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.17",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.16"), "1.16.17"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.18",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.17"), "1.16.18"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.19",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.18"), "1.16.19"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.20",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.19"), "1.16.20"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.21",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.20"), "1.16.21"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.22",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.21"), "1.16.22"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.23",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.22"), "1.16.23"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.24",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.23"), "1.16.24"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.25",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.24"), "1.16.25"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.26",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.25"), "1.16.26"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.27",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.26"), "1.16.27"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.28",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.27"), "1.16.28"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.29",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.28"), "1.16.29"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.30",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.29"), "1.16.30"])
);
SPARSE_CONTENT_PRODUCER_VERSIONS.set(
  "1.16.31",
  new Set([...SPARSE_CONTENT_PRODUCER_VERSIONS.get("1.16.30"), "1.16.31"])
);
const HISTORICAL_CAPTURE_PRODUCER_VERSIONS = new Set([
  "1.14.6",
  "1.14.7",
  "1.14.11",
  "1.14.12",
  "1.14.13",
  "1.14.14",
  "1.14.15",
  "1.14.17",
  "1.14.18",
  "1.14.19",
  "1.14.21",
  "1.14.22",
  // The 1.14.35 hierarchy producer requires fresh active captures. Preserve
  // these formerly compatible releases only as inactive/frozen history.
  "1.14.28",
  "1.14.29",
  "1.14.30",
  "1.14.31",
  "1.14.32",
  "1.14.33",
  "1.14.34",
  // Calendar selection changes require fresh active captures; retain 35 only
  // behind the existing immutable inactive/frozen-history checks.
  "1.14.35",
  // Long-text collection requires fresh active captures; preserve 36 only
  // through the existing immutable inactive/frozen-history checks.
  "1.14.36",
  // Bounded tab restoration requires fresh active captures. Earlier native
  // records remain eligible only as inactive captures or frozen predecessors.
  "1.14.37",
  "1.14.38",
  "1.14.39",
  "1.14.40",
  "1.14.41",
  "1.14.42",
  "1.14.43",
  // Searchable-listbox probe ordering requires fresh active captures;
  // preserve these producers only behind inactive/frozen-history checks.
  "1.14.44",
  "1.14.45",
  // Portable native keyboard input requires fresh active captures. Preserve
  // earlier producers only through the immutable inactive/history checks.
  "1.14.46",
  "1.14.47",
  "1.14.48",
  // Retain the previous release only behind immutable history checks.
  "1.14.49",
  "1.14.50",
  "1.14.51",
  "1.14.52",
  "1.14.53",
  "1.14.54",
]);

const MODES = new Set(["product-ui", "pm-artifact"]);
const ROUTE_SCHEMA_VERSIONS = new Set([1, 2]);
const OUTCOMES = new Set(["passed", "failed", "blocked", "deferred"]);
const PRIORITIES = new Set(["P0", "P1", "P2", "P3"]);
const PRIORITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });
const FINDING_STATUSES = new Set(["open", "resolved", "deferred", "dismissed"]);
const REVIEW_PERSPECTIVES = new Set(["primary", "fresh-eyes"]);
const REVIEW_EXECUTION_MODES = new Set(["delegated", "same-runtime-isolated"]);
const FRESH_INTERFACE_TERM = new RegExp(
  String.raw`\b(?:badge|banner|breadcrumb|button|card|chart|column|dialog|field|footer|form|header|heading|icon|image|input|label|link|list|menu|message|modal|navigation|panel|row|sidebar|tab|table|title)s?\b`,
  "i"
);
const FRESH_PDF_ELEMENT_TERM =
  /\b(?:paragraphs?|page (?:text|numbers?|margins?)|submitted text|report text|signature(?: image)?s?)\b/i;
const FRESH_VISUAL_DETAIL_TERM = new RegExp(
  String.raw`\b(?:above|adjacent|after|aligned|alignment|background|before|below|beneath|beside|between|blue|bold|border|bottom|bright|centered|column|contrast|cropped|dark|dense|disabled|evenly|first|focused|gray|green|grey|grid|grouped|hidden|hierarchy|inside|larger|left|light|margin|misaligned|muted|narrow|near|next to|order|overlap|overflow|padding|placement|position|prominent|red|right|scale|second|separated|short|smaller|spacing|stacked|subordinate|tall|top|truncated|weight|whitespace|wide|wrapped)\b`,
  "i"
);
// Additional observation nouns need a bounded visual cue. These
// cues exclude ambiguous left/right and every routed state/viewport label;
// metadata alone therefore cannot admit the new vocabulary. Keep the legacy
// predicate unchanged instead of attempting to parse arbitrary English.
// First impressions and answers retain only the baseline vocabulary.
const FRESH_ADDITIONAL_INTERFACE_TERM = /\b(?:chevrons?|notifications?)\b/i;
const FRESH_ADDITIONAL_VISUAL_DETAIL_TERM =
  /\b(?:above|below|beneath|beside|blue|bold|cropped|gray|green|grey|misaligned|red|separated|truncated|whitespace)\b/i;
const FRESH_PLACEHOLDER_PROSE = new RegExp(
  String.raw`(?:\b(?:current )?rendered evidence\b|\bwas inspected directly\b|\bshows?\s+\S+\s+with clear purpose\b|\b(?:looks|is|are)(?:\s+\w+){0,2}\s+(?:good|clear|consistent)\b)`,
  "i"
);
const RECONCILIATION_AGREEMENTS = new Set(["single-source", "aligned", "disputed"]);
const RECONCILIATION_DISPOSITIONS = new Set(["accepted", "dismissed"]);
const VIEWPORTS = new Set(["desktop", "tablet", "narrow", "device", "print"]);
const PRODUCT_UI_WEB_VIEWPORTS = new Set(["desktop", "tablet", "narrow"]);
const PRODUCT_UI_DEVICE_BOUNDS = Object.freeze({ min: 240, minHeight: 400 });
const {
  minVisiblePixelRatio: MIN_VISIBLE_PIXEL_RATIO,
  minMeaningfulPixelRatio: MIN_MEANINGFUL_PIXEL_RATIO,
  minMeaningfulTileRatio: MIN_MEANINGFUL_TILE_RATIO,
  minLuminanceRange: MIN_LUMINANCE_RANGE,
  minVisualDistance: MIN_CROSS_STATE_VISUAL_DISTANCE,
  minChangedTileRatio: MIN_CROSS_STATE_CHANGED_TILE_RATIO,
} = PRODUCT_UI_VISUAL_THRESHOLDS;
const PRODUCT_UI_STATES = Object.freeze([
  "primary",
  "empty",
  "error",
  "boundary",
  "loading",
  "success",
  "focus",
  "disabled",
  "keyboard",
  "modal",
]);
const LEGACY_PRODUCT_UI_STATES = Object.freeze(["primary", "empty", "error", "boundary"]);
const STATES = new Set([...PRODUCT_UI_STATES, "responsive", "print"]);
const MAX_ROUTE_SUBJECTS = 100;
const MAX_ROUTE_COVERAGE_ROWS = 1_000;
const MAX_CAPTURE_ROWS = MAX_ROUTE_COVERAGE_ROWS * 2;
const EVIDENCE_KINDS = new Set([
  "accessibility-tree",
  "dom-audit",
  "artifact-structural",
  "artifact-render",
  "pdf-document",
]);
const MAX_RULE_DIAGNOSTICS = 25;
const MAX_NETWORK_ORIGINS = 100;
const MAX_NETWORK_REQUESTS = 2_000;
const MAX_EVIDENCE_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const EMPTY_SHA256 = crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex");
const TRUSTED_CAPTURE_PRODUCER = "pm:design-critique-capture";
const ARTIFACT_VIEWPORT_NAMES = Object.freeze(ARTIFACT_VIEWPORTS.map((item) => item.name));
let activeReadCache = null;
const REVIEW_PROMPTS = Object.freeze({
  primary: Object.freeze({
    profile: "primary-v1",
    path: path.join(__dirname, "../skills/dev/references/design-critique-reviewer.md"),
  }),
  "fresh-eyes": Object.freeze({
    profile: "fresh-eyes-v2",
    path: path.join(__dirname, "../skills/dev/references/design-critique-fresh-eyes.md"),
  }),
});
// Exact v1.14.41 Primary instructions; compatible only with non-PDF inputs.
const PRE_PDF_PRIMARY_PROMPT = "e176dab19a2f04cf978f123ee3ab049a084ac44360fa63b145dd36cb97c508b3";

// The preceding released prompts are readable only through frozen lineage.
const PRIOR_REVIEW_PROMPTS = Object.freeze({
  primary: ["5af260f855339f2622f05a5ccb7ed154942859101bc1226b624e52769e96f401"],
  "fresh-eyes": [
    "09592a72677b36fd504f1cd5dcf28c195a629878d5c21c2ae6b48e321f61bc68",
    "bacb1b1945263be8dd4534252e83e023d0f30458256c27b37cff26b0ac9a2c87",
  ],
});

function designReviewInstructions(perspective) {
  if (!Object.hasOwn(REVIEW_PROMPTS, perspective)) throw new Error("unknown design reviewer");
  return `${fs.readFileSync(REVIEW_PROMPTS[perspective].path, "utf8").trimEnd()}

${findingVocabulary(perspective)}
`;
}

function withEvidenceReadCache(operation) {
  const previousCache = activeReadCache;
  activeReadCache = {
    files: new Map(),
    bytes: 0,
    browsers: new Map(),
    media: new Map(),
    nativeRegions: createNativeRegionCache(),
    namedTextGuards: new WeakMap(),
    maestroScreens: new WeakMap(),
    rowIndexes: new WeakMap(),
    projectInputVerificationContext: createProjectInputVerificationContext(),
  };
  try {
    return operation();
  } finally {
    activeReadCache = previousCache;
  }
}

function checkDesignCritique(options) {
  return withEvidenceReadCache(() => checkDesignCritiqueUncached(options));
}

function checkDesignCritiqueUncached(options, frozenPredecessor = false) {
  const root = fs.realpathSync(path.resolve(options.root || process.cwd()));
  const issues = [];
  try {
    assertAttemptArtifactPaths(options.routePath, [options.capturesPath, options.reportPath]);
  } catch (error) {
    add(issues, "paths", error.message);
    return { ok: false, issues };
  }
  const routeFile = readJsonFile(root, options.routePath, "route", issues);
  const capturesFile = readJsonFile(root, options.capturesPath, "captures", issues);
  const reportFile = readJsonFile(root, options.reportPath, "report", issues);
  if (!routeFile || !capturesFile || !reportFile) return { ok: false, issues };

  const rawRoute = routeFile.value;
  const rawCaptures = capturesFile.value;
  const report = reportFile.value;
  validateRawCollectionCardinality(rawRoute, rawCaptures, issues);
  const { route, captures } = boundedInputViews(rawRoute, rawCaptures);
  const reviewsFile =
    report?.schema_version === 2 && object(report.reviews) && text(report.reviews.path)
      ? readJsonFile(root, report.reviews.path, "reviews", issues)
      : null;
  const gitIdentity =
    options.verifyGit === false
      ? { commit: options.commit, baseRef: options.baseRef, baseCommit: options.baseCommit }
      : resolveGitIdentity(root, options, issues);
  const currentSource =
    options.verifyGit === false ? null : currentGitTreeIdentity(root, "before", issues);
  const history = readDesignHistory(root, reviewsFile?.value, report, route, options, issues);
  validateRoute(route, gitIdentity.commit, gitIdentity.baseRef, gitIdentity.baseCommit, issues);
  if (options.verifyGit !== false)
    validateDiffIdentity(root, route, gitIdentity.baseCommit, issues);
  const nativeObservations = validateCaptures(
    root,
    captures,
    route,
    routeFile,
    {
      options,
      currentSource,
      history,
      frozenPredecessor,
      // Captions can identify the label, never prove a pixel difference. validateReport
      // also checks the entire bound reviewer receipt, input, round and result.
      reviews:
        report?.schema_version === 2 && reviewsFile && report.reviews.sha256 === reviewsFile.sha256
          ? reviewsFile.value
          : null,
      // Recursive history validation retains failures; it never certifies a live audit.
      retainFailedAuditChecks:
        frozenPredecessor && ["failed", "blocked", "deferred"].includes(report.outcome),
    },
    issues
  );
  validateReport(
    root,
    report,
    route,
    captures,
    routeFile,
    capturesFile,
    reviewsFile,
    reportFile,
    { ...options, designHistory: history, nativeObservations, frozenPredecessor },
    issues
  );
  if (shouldVerifyCaptureBrowser(options)) finalizeBrowserIdentities(issues);
  if (options.verifyGit !== false) {
    const sourceAfter = currentGitTreeIdentity(root, "after", issues);
    if (currentSource && sourceAfter && !isDeepStrictEqual(currentSource, sourceAfter))
      add(
        issues,
        "git",
        "Git HEAD, tree, or tracked status changed while checking trusted capture evidence"
      );
  }
  const legacyRouteMode = options.legacyRouteMode || "enforce";
  const legacyReportMode = options.legacyReportMode || legacyRouteMode;
  if (!new Set(["enforce", "inspect"]).has(legacyRouteMode))
    add(issues, "route.schema_version", "legacyRouteMode must be enforce or inspect");
  if (!new Set(["enforce", "inspect"]).has(legacyReportMode))
    add(issues, "report.schema_version", "legacyReportMode must be enforce or inspect");
  const legacyRoute = route.schema_version === 1;
  const legacyReport = report.schema_version === 1;
  if (legacyRoute || legacyReport) {
    const inspectionAllowed =
      (!legacyRoute || legacyRouteMode === "inspect") &&
      (!legacyReport || legacyReportMode === "inspect");
    if (inspectionAllowed)
      return {
        ok: false,
        authoritative: false,
        inspection_ok: issues.length === 0,
        issues,
      };
    if (legacyRoute)
      add(
        issues,
        "route.schema_version",
        "schema version 1 is migration-only and cannot certify a current Design Critique gate; create and run a schema-version-2 route"
      );
    if (legacyReport)
      add(
        issues,
        "report.schema_version",
        "schema version 1 is inspection-only and cannot certify Primary and Fresh Eyes review; create a schema-version-2 report with reviews.json"
      );
  }
  return { ok: issues.length === 0, issues };
}

function readDesignHistory(root, reviews, report, route, options, issues) {
  const history = { rounds: new Map(), captures: new Map() };
  if (reviews?.recovery_policy !== RECOVERY_POLICY || !Array.isArray(reviews.rounds))
    return history;
  for (const [index, row] of reviews.rounds.slice(0, MAX_RECOVERY_ROUNDS).entries()) {
    if (row?.round === 1) continue;
    if (!object(row?.previous_report)) {
      // Legacy prefixes remain readable; a source change still cannot use a
      // historical row without a checkpoint binding its original route.
      if (row?.round === report.rounds && row.round > 2)
        add(
          issues,
          `reviews.rounds[${index}].previous_report`,
          "continuation requires immutable predecessor evidence"
        );
      continue;
    }
    const label = `reviews.rounds[${index}].previous_report`;
    const prior = readJsonFile(root, row.previous_report.path, label, issues);
    if (!prior) continue;
    validateBinding(row.previous_report, prior, label, issues);
    if (
      prior.value.run_id !== report.run_id ||
      prior.value.rounds !== row.round - 1 ||
      prior.value.outcome === "passed"
    ) {
      add(
        issues,
        label,
        "must retain the immediately preceding non-passing report in the same run"
      );
      continue;
    }
    const oldRoute = readJsonFile(root, prior.value.route?.path, `${label}.route`, issues);
    const oldCaptures = readJsonFile(root, prior.value.captures?.path, `${label}.captures`, issues);
    const oldReviews = readJsonFile(root, prior.value.reviews?.path, `${label}.reviews`, issues);
    if (!oldRoute || !oldCaptures || !oldReviews) continue;
    for (const [kind, file] of [
      ["route", oldRoute],
      ["captures", oldCaptures],
      ["reviews", oldReviews],
    ])
      validateBinding(prior.value[kind], file, `${label}.${kind}`, issues);
    const scope = (value) => {
      const retained = { ...(value || {}) };
      delete retained.source;
      delete retained.created_at;
      if (retained.mode === "pm-artifact" && Array.isArray(retained.subjects))
        retained.subjects = retained.subjects.map((subject) => {
          if (
            !object(subject) ||
            subject.platform !== "document" ||
            subject.artifact?.format !== "pdf"
          )
            return subject;
          // Document bytes and their retained location belong to a round. The
          // task/variant identity, format, kind and complete coverage stay fixed.
          return {
            ...subject,
            surface: "<round-pdf>",
            artifact: {
              ...subject.artifact,
              path: "<round-pdf>",
              sha256: "<round-pdf>",
            },
          };
        });
      return retained;
    };
    if (!isDeepStrictEqual(scope(oldRoute.value), scope(route)))
      add(
        issues,
        `${label}.route`,
        "historical source may advance only inside the same frozen route scope"
      );
    let source = null;
    if (options.verifyGit !== false) {
      try {
        if (prior.value.commit !== report.commit)
          execFileSync("git", ["merge-base", "--is-ancestor", prior.value.commit, report.commit], {
            cwd: root,
            stdio: "pipe",
          });
        source = {
          head: prior.value.commit,
          tree: execFileSync("git", ["rev-parse", `${prior.value.commit}^{tree}`], {
            cwd: root,
            encoding: "utf8",
          }).trim(),
          tracked_status_sha256: EMPTY_SHA256,
          clean: true,
        };
      } catch {
        add(
          issues,
          `${label}.route`,
          "historical source must be an ancestor of the current source"
        );
      }
    }
    const context = {
      route: oldRoute.value,
      routeFile: oldRoute,
      captures: oldCaptures.value,
      reviews: oldReviews.value,
      outcome: prior.value.outcome,
      source,
    };
    for (const previousRow of oldReviews.value.rounds || [])
      if (!history.rounds.has(previousRow.round) || previousRow.round === prior.value.rounds)
        history.rounds.set(previousRow.round, context);
    for (const capture of oldCaptures.value.captures || [])
      if (!history.captures.has(capture.id) || capture.round === prior.value.rounds)
        history.captures.set(capture.id, { ...context, capture });
  }
  return history;
}

function validateRawCollectionCardinality(route, captures, issues) {
  if (!object(route)) add(issues, "route", "must be an object");
  if (
    !Array.isArray(route?.subjects) ||
    route.subjects.length < 1 ||
    route.subjects.length > MAX_ROUTE_SUBJECTS
  )
    add(issues, "route.subjects", `must contain 1 through ${MAX_ROUTE_SUBJECTS} subjects`);
  else validateCollectionRowObjects(route.subjects, "route.subjects", issues);
  if (
    !Array.isArray(route?.coverage) ||
    route.coverage.length < 1 ||
    route.coverage.length > MAX_ROUTE_COVERAGE_ROWS
  )
    add(issues, "route.coverage", `must contain 1 through ${MAX_ROUTE_COVERAGE_ROWS} rows`);
  else validateCollectionRowObjects(route.coverage, "route.coverage", issues);
  if (!Array.isArray(captures?.captures)) add(issues, "captures.captures", "must be an array");
  else if (captures.captures.length > MAX_CAPTURE_ROWS)
    add(
      issues,
      "captures.captures",
      `must contain at most ${MAX_CAPTURE_ROWS} rows across the retained review lineage`
    );
  else validateCollectionRowObjects(captures.captures, "captures.captures", issues);
  if (!Array.isArray(captures?.evidence)) add(issues, "captures.evidence", "must be an array");
  else if (captures.evidence.length > MAX_EVIDENCE_ROWS)
    add(issues, "captures.evidence", `must contain at most ${MAX_EVIDENCE_ROWS} evidence rows`);
  else validateCollectionRowObjects(captures.evidence, "captures.evidence", issues);
  if (!object(captures)) add(issues, "captures", "must be an object");
}

function validateCollectionRowObjects(rows, label, issues) {
  let invalidCount = 0;
  let emittedDiagnostics = 0;
  for (const [index, row] of rows.entries()) {
    if (object(row)) continue;
    invalidCount += 1;
    if (emittedDiagnostics < MAX_RULE_DIAGNOSTICS - 1) {
      add(issues, `${label}[${index}]`, "must be an object");
      emittedDiagnostics += 1;
    }
  }
  if (invalidCount > emittedDiagnostics)
    add(
      issues,
      label,
      `${invalidCount - emittedDiagnostics} additional non-object rows omitted after ${emittedDiagnostics} indexed diagnostics`
    );
}

function boundedInputViews(route, captures) {
  return {
    route: object(route)
      ? {
          ...route,
          subjects: boundedArrayView(route.subjects, MAX_ROUTE_SUBJECTS),
          coverage: boundedArrayView(route.coverage, MAX_ROUTE_COVERAGE_ROWS),
        }
      : { subjects: [], coverage: [] },
    captures: object(captures)
      ? {
          ...captures,
          captures: boundedArrayView(captures.captures, MAX_CAPTURE_ROWS),
          evidence: boundedArrayView(captures.evidence, MAX_EVIDENCE_ROWS),
        }
      : { captures: [], evidence: [] },
  };
}

function boundedArrayView(value, limit) {
  if (!Array.isArray(value) || value.length > limit) return [];
  return value.filter((row, index) => {
    if (!object(row)) return false;
    activeReadCache?.rowIndexes.set(row, index);
    return true;
  });
}

function collectionRowIndex(row, fallback) {
  return activeReadCache?.rowIndexes.get(row) ?? fallback;
}

function validateRoute(route, commit, baseRef, baseCommit, issues) {
  closed(
    route,
    [
      "schema_version",
      "run_id",
      "created_at",
      "mode",
      "source",
      "subjects",
      "coverage",
      "scenarios",
    ],
    "route",
    issues
  );
  if (!ROUTE_SCHEMA_VERSIONS.has(route.schema_version))
    add(issues, "route.schema_version", "must equal 1 or 2");
  if (!text(route.run_id)) add(issues, "route.run_id", "is required");
  if (!isRfc3339DateTime(route.created_at)) add(issues, "route.created_at", "must be RFC 3339");
  if (!MODES.has(route.mode)) add(issues, "route.mode", "must be product-ui or pm-artifact");
  if (!object(route.source)) add(issues, "route.source", "is required");
  else {
    closed(
      route.source,
      ["commit", "base_ref", "base_commit", "remote_push_url_sha256", "diff_sha256"],
      "route.source",
      issues
    );
    if (!sha(route.source.commit))
      add(issues, "route.source.commit", "must be a SHA-1 or SHA-256 commit");
    if (commit && route.source.commit !== commit)
      add(issues, "route.source.commit", `must equal current commit ${commit}`);
    if (!text(route.source.base_ref)) add(issues, "route.source.base_ref", "is required");
    if (baseRef && route.source.base_ref !== baseRef)
      add(issues, "route.source.base_ref", `must equal expected base ${baseRef}`);
    if (!sha(route.source.base_commit))
      add(issues, "route.source.base_commit", "must be an immutable Git object ID");
    if (baseCommit && route.source.base_commit !== baseCommit)
      add(issues, "route.source.base_commit", `must equal remote base commit ${baseCommit}`);
    if (!sha256(route.source.diff_sha256))
      add(issues, "route.source.diff_sha256", "must be SHA-256");
    if (
      route.source.remote_push_url_sha256 !== undefined &&
      !sha256(route.source.remote_push_url_sha256)
    )
      add(issues, "route.source.remote_push_url_sha256", "must be SHA-256 when present");
  }
  const subjects = route.subjects;
  const subjectIds = new Set();
  for (const [index, subject] of subjects.entries()) {
    const at = `route.subjects[${collectionRowIndex(subject, index)}]`;
    if (!object(subject)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(subject, ["id", "title", "surface", "platform", "artifact"], at, issues);
    if (object(subject.artifact))
      closed(subject.artifact, ["path", "sha256", "kind", "format"], `${at}.artifact`, issues);
    if (
      subject.artifact?.format !== undefined &&
      !["html", "pdf"].includes(subject.artifact.format)
    )
      add(issues, `${at}.artifact.format`, "must be html or pdf");
    if (
      subject.artifact?.format === "pdf" &&
      (route.mode !== "pm-artifact" ||
        subject.platform !== "document" ||
        subject.artifact.kind !== "report" ||
        subject.surface !== subject.artifact.path)
    )
      add(
        issues,
        `${at}.artifact`,
        "direct PDF evidence requires a document report artifact and its exact source surface"
      );
    if (!slug(subject.id) || subjectIds.has(subject.id))
      add(issues, `${at}.id`, "must be unique kebab-case");
    subjectIds.add(subject.id);
    if (!text(subject.title) || !text(subject.surface))
      add(issues, at, "requires title and surface");
    if (!["web", "mobile", "document"].includes(subject.platform))
      add(issues, `${at}.platform`, "must be web, mobile, or document");
    if (route.mode === "pm-artifact" && subject.platform !== "document")
      add(issues, `${at}.platform`, "pm-artifact subjects must use document");
    if (route.mode === "product-ui" && subject.platform === "document")
      add(issues, `${at}.platform`, "product-ui subjects cannot use document");
  }
  validateCoverage(route, subjects, subjectIds, issues);
}

function resolveGitIdentity(root, options, issues) {
  let head = "";
  try {
    head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch (error) {
    add(issues, "git", `cannot resolve current HEAD: ${error.message}`);
  }
  if (options.commit && head && options.commit !== head)
    add(issues, "commit", `supplied commit must equal current HEAD ${head}`);
  if (!text(options.baseRef)) add(issues, "base", "an expected base ref is required");
  const trusted =
    options.verifyRemote === false
      ? { ref: options.baseRef, commit: options.baseCommit }
      : resolveTrustedBase(root, issues);
  if (trusted.ref && options.baseRef && trusted.ref !== options.baseRef)
    add(issues, "base", `supplied base must equal remote default ${trusted.ref}`);
  if (trusted.commit && options.baseCommit && trusted.commit !== options.baseCommit)
    add(issues, "baseCommit", `supplied base commit must equal remote default ${trusted.commit}`);
  return {
    commit: head || options.commit,
    baseRef: trusted.ref || options.baseRef,
    baseCommit: trusted.commit || options.baseCommit,
  };
}

function currentGitTreeIdentity(root, phase, issues) {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const status = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=no"], {
      cwd: root,
      encoding: null,
    });
    if (!sha(head) || !sha(tree)) throw new Error("Git returned an invalid object identity");
    const identity = {
      head,
      tree,
      tracked_status_sha256: digest(status),
      clean: status.length === 0,
    };
    if (!identity.clean)
      add(issues, "git", `${phase} tracked source must be clean before certification`);
    return identity;
  } catch (error) {
    add(issues, "git", `cannot resolve ${phase} Git tree identity: ${error.message}`);
    return null;
  }
}

function validateCurrentBrowserIdentity(expected, options, label, issues) {
  if (!object(expected) || !text(expected.path)) return;
  let key;
  let expectedPath;
  try {
    key = fs.realpathSync(resolveBrowser(options.browserPath));
    expectedPath = fs.realpathSync(expected.path);
  } catch (error) {
    add(issues, label, `cannot resolve current browser executable: ${error.message}`);
    return;
  }
  if (expectedPath !== key) {
    add(
      issues,
      label,
      "does not name the configured current browser executable; pass --browser for a non-default capture browser"
    );
    return;
  }
  let entry = activeReadCache?.browsers.get(key);
  if (!entry) {
    try {
      entry = { before: browserIdentity(key).public, expected: [] };
      activeReadCache?.browsers.set(key, entry);
    } catch (error) {
      add(issues, label, `cannot revalidate current browser executable: ${error.message}`);
      return;
    }
  }
  entry.expected.push({ identity: expected, label });
  if (!isDeepStrictEqual(entry.before, expected))
    add(issues, label, "does not match the current browser executable identity");
}

function finalizeBrowserIdentities(issues) {
  for (const [browserPath, entry] of activeReadCache?.browsers || []) {
    try {
      const after = browserIdentity(browserPath).public;
      if (!isDeepStrictEqual(entry.before, after))
        add(issues, "captures", "browser executable changed while checking trusted evidence");
      for (const expected of entry.expected)
        if (!isDeepStrictEqual(after, expected.identity))
          add(issues, expected.label, "does not match the final browser executable identity");
    } catch (error) {
      add(issues, "captures", `cannot complete browser executable revalidation: ${error.message}`);
    }
  }
}

function resolveTrustedBase(root, issues) {
  try {
    const output = execFileSync("git", ["ls-remote", "--symref", "origin", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    const ref = output.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m)?.[1];
    const commit = output.match(/^([a-f0-9]{40,64})\s+HEAD$/m)?.[1];
    if (!ref || !commit) throw new Error("origin HEAD lacks a symbolic ref or object ID");
    return { ref: `origin/${ref}`, commit };
  } catch (error) {
    const detail =
      error.code === "ETIMEDOUT" || error.signal
        ? "timed out after 15 seconds with interactive prompts disabled"
        : String(error.stderr || error.message)
            .trim()
            .slice(0, 300);
    add(issues, "base", `cannot resolve authoritative origin default: ${detail}`);
    return { ref: "", commit: "" };
  }
}

function validateDiffIdentity(root, route, baseCommit, issues) {
  if (
    !text(route?.source?.base_ref) ||
    !sha(route?.source?.commit) ||
    !sha256(route?.source?.diff_sha256)
  )
    return;
  try {
    const bytes = execFileSync(
      "git",
      ["diff", "--binary", `${baseCommit}...${route.source.commit}`],
      {
        cwd: root,
        encoding: null,
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 32 * 1024 * 1024,
      }
    );
    if (digest(bytes) !== route.source.diff_sha256)
      add(issues, "route.source.diff_sha256", "does not match the frozen git diff bytes");
  } catch (error) {
    add(
      issues,
      "route.source",
      `cannot verify git diff identity: ${String(error.stderr || error.message)
        .trim()
        .slice(0, 300)}`
    );
  }
}

function validateCoverage(route, subjects, subjectIds, issues) {
  try {
    validateScenarios(route);
  } catch (error) {
    add(issues, "route.scenarios", error.message);
  }
  const coverageRows = route.coverage;
  const subjectsById = new Map(subjects.filter(object).map((subject) => [subject.id, subject]));
  const ids = new Set();
  const decisions = new Map();
  let duplicateDecisionCount = 0;
  let duplicateDecisionDiagnostics = 0;
  for (const [index, item] of coverageRows.entries()) {
    const sourceIndex = collectionRowIndex(item, index);
    const at = `route.coverage[${sourceIndex}]`;
    if (!object(item)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(
      item,
      [
        "id",
        "subject_id",
        "state",
        "viewport",
        "required",
        "reason",
        "native_controls",
        "native_scope",
        "scenario_id",
      ],
      at,
      issues
    );
    if (item.native_controls !== undefined || item.native_scope !== undefined) {
      if (route.mode !== "product-ui" || subjectsById.get(item.subject_id)?.platform !== "mobile")
        add(issues, `${at}.native_controls`, "requires a mobile product-ui subject");
      try {
        validateNativeControls(item.native_controls, item.native_scope);
      } catch (error) {
        add(issues, `${at}.native_controls`, error.message);
      }
    }
    if (!slug(item.id) || ids.has(item.id)) add(issues, `${at}.id`, "must be unique kebab-case");
    ids.add(item.id);
    const decisionKey = JSON.stringify([
      item.subject_id,
      item.state,
      item.viewport,
      item.scenario_id ?? null,
    ]);
    const priorDecision = decisions.get(decisionKey);
    if (priorDecision !== undefined) {
      duplicateDecisionCount += 1;
      if (duplicateDecisionDiagnostics < MAX_RULE_DIAGNOSTICS - 1) {
        add(
          issues,
          at,
          `duplicates the subject/state/viewport decision at route.coverage[${priorDecision}]`
        );
        duplicateDecisionDiagnostics += 1;
      }
    } else decisions.set(decisionKey, sourceIndex);
    if (!subjectIds.has(item.subject_id))
      add(issues, `${at}.subject_id`, "must reference a subject");
    if (!STATES.has(item.state)) add(issues, `${at}.state`, "is invalid");
    if (!VIEWPORTS.has(item.viewport)) add(issues, `${at}.viewport`, "is invalid");
    const platform = subjectsById.get(item.subject_id)?.platform;
    if (
      route.mode === "product-ui" &&
      platform === "web" &&
      VIEWPORTS.has(item.viewport) &&
      !PRODUCT_UI_WEB_VIEWPORTS.has(item.viewport)
    )
      add(issues, `${at}.viewport`, "web product-ui coverage must use desktop, tablet, or narrow");
    if (
      route.mode === "product-ui" &&
      platform === "mobile" &&
      VIEWPORTS.has(item.viewport) &&
      item.viewport !== "device"
    )
      add(issues, `${at}.viewport`, "mobile product-ui coverage must use device");
    if (typeof item.required !== "boolean") add(issues, `${at}.required`, "must be boolean");
    if (item.required === false && !text(item.reason))
      add(issues, `${at}.reason`, "is required when not applicable");
    else if (item.reason !== undefined) {
      const reasonIssue = coverageReasonIssue(item.reason, { allowBlank: true });
      if (reasonIssue) add(issues, `${at}.reason`, reasonIssue);
    }
  }
  if (duplicateDecisionCount > duplicateDecisionDiagnostics)
    add(
      issues,
      "route.coverage",
      `${duplicateDecisionCount - duplicateDecisionDiagnostics} additional duplicate subject/state/viewport decisions omitted after ${duplicateDecisionDiagnostics} diagnostics`
    );
  for (const subject of subjects.filter(object)) {
    const rows = coverageRows.filter((item) => item?.subject_id === subject?.id);
    const required = (state, viewport) =>
      rows.some((item) => item.state === state && item.viewport === viewport && item.required);
    if (route.mode === "product-ui") {
      const requiredStateDecisions =
        route.schema_version === 1 ? LEGACY_PRODUCT_UI_STATES : PRODUCT_UI_STATES;
      for (const state of requiredStateDecisions)
        if (!rows.some((item) => item.state === state))
          add(issues, `route.coverage.${subject.id}`, `must decide applicability for ${state}`);
      if (!required("primary", "desktop") && subject.platform === "web")
        add(issues, `route.coverage.${subject.id}`, "web primary desktop capture is required");
      if (
        subject.platform === "web" &&
        route.schema_version === 2 &&
        !required("primary", "narrow")
      )
        add(issues, `route.coverage.${subject.id}`, "web primary narrow capture is required");
      if (!required("primary", "device") && subject.platform === "mobile")
        add(issues, `route.coverage.${subject.id}`, "mobile primary device capture is required");
    } else if (subject.artifact?.format === "pdf") {
      if (
        !required("print", "print") ||
        rows.some((item) => item.state !== "print" || item.viewport !== "print")
      )
        add(
          issues,
          `route.coverage.${subject.id}`,
          "a fixed-page PDF requires complete print coverage without invented HTML viewports"
        );
    } else {
      for (const viewport of ARTIFACT_VIEWPORT_NAMES)
        if (!rows.some((item) => item.viewport === viewport && item.required))
          add(issues, `route.coverage.${subject.id}`, `${viewport} artifact render is required`);
      if (
        !rows.some((item) => item.state === "print" && item.viewport === "print" && item.required)
      )
        add(issues, `route.coverage.${subject.id}`, "print artifact capture is required");
    }
  }
}

function validateCaptures(root, captures, route, routeFile, runtime, issues) {
  try {
    assertAttemptArtifactPaths(
      routeFile.relative,
      [
        ...(captures.captures || []).flatMap((item) => [
          item?.path,
          ...(item?.observation ? [item.observation.path] : []),
        ]),
        ...(captures.evidence || []).map((item) => item?.path),
      ],
      { runId: route.run_id, allowHistoricalArtifacts: Boolean(runtime.history) }
    );
  } catch (error) {
    add(issues, "captures.attempt", error.message);
    return new Map();
  }
  closed(
    captures,
    ["schema_version", "run_id", "mode", "commit", "route", "captures", "evidence", "checked_at"],
    "captures",
    issues
  );
  if (object(captures.route)) closed(captures.route, ["path", "sha256"], "captures.route", issues);
  if (captures.schema_version !== 1) add(issues, "captures.schema_version", "must equal 1");
  if (captures.run_id !== route.run_id || captures.mode !== route.mode)
    add(issues, "captures", "run_id and mode must match route");
  if (captures.commit !== route.source?.commit)
    add(issues, "captures.commit", "must match route commit");
  if (!isRfc3339DateTime(captures.checked_at))
    add(issues, "captures.checked_at", "must be RFC 3339");
  validateBinding(captures.route, routeFile, "captures.route", issues);
  const coverageRows = route.coverage;
  const subjectRows = route.subjects;
  const validCoverageRows = coverageRows.filter(object);
  const coverage = new Map(validCoverageRows.map((item) => [item.id, item]));
  const subjects = new Map(subjectRows.filter(object).map((item) => [item.id, item]));
  const captureIds = new Set();
  const captureDecisions = new Map();
  let duplicateDecisionCount = 0;
  let duplicateDecisionDiagnostics = 0;
  const activeCoverage = new Map();
  const allCoverage = new Map();
  const decodedByCapture = new Map();
  const observationByCapture = new Map();
  const captureRows = captures.captures;
  const acceptedCaptureRows = [];
  captures.captures = acceptedCaptureRows;
  const capturesByCoverage = new Map();
  for (const [index, item] of captureRows.entries()) {
    const sourceIndex = collectionRowIndex(item, index);
    const at = `captures.captures[${sourceIndex}]`;
    if (!object(item) || !slug(item.id) || captureIds.has(item.id)) {
      add(issues, `${at}.id`, "must be unique kebab-case");
      continue;
    }
    closed(
      item,
      [
        "id",
        "coverage_id",
        "kind",
        "path",
        "sha256",
        "active",
        "round",
        "captured_at",
        "width",
        "height",
        "full_page",
        "pages",
        "pixel_sha256",
        "observation",
      ],
      at,
      issues
    );
    captureIds.add(item.id);
    const decisionKey =
      typeof item.coverage_id === "string" && Number.isInteger(item.round)
        ? JSON.stringify([item.coverage_id, item.round])
        : null;
    const priorDecision = decisionKey === null ? undefined : captureDecisions.get(decisionKey);
    if (priorDecision !== undefined) {
      duplicateDecisionCount += 1;
      if (duplicateDecisionDiagnostics < MAX_RULE_DIAGNOSTICS - 1) {
        add(
          issues,
          at,
          `duplicates the coverage/round capture at captures.captures[${priorDecision}]`
        );
        duplicateDecisionDiagnostics += 1;
      }
      continue;
    }
    if (decisionKey !== null) captureDecisions.set(decisionKey, sourceIndex);
    acceptedCaptureRows.push(item);
    if (!coverage.has(item.coverage_id))
      add(issues, `${at}.coverage_id`, "must reference route coverage");
    allCoverage.set(item.coverage_id, (allCoverage.get(item.coverage_id) || 0) + 1);
    const matchingCaptures = capturesByCoverage.get(item.coverage_id) || [];
    matchingCaptures.push(item);
    capturesByCoverage.set(item.coverage_id, matchingCaptures);
    if (item.active === true)
      activeCoverage.set(item.coverage_id, (activeCoverage.get(item.coverage_id) || 0) + 1);
    if (typeof item.active !== "boolean") add(issues, `${at}.active`, "must be boolean");
    const historical = item.active === false ? runtime.history?.captures.get(item.id) : null;
    if (historical) {
      const withoutActive = (value) => {
        const retained = { ...value };
        delete retained.active;
        return retained;
      };
      if (!isDeepStrictEqual(withoutActive(item), withoutActive(historical.capture)))
        add(
          issues,
          at,
          "historical captures must retain their original source, bytes, identity, and timestamps"
        );
    }
    if (!Number.isInteger(item.round) || item.round < 1 || item.round > MAX_RECOVERY_ROUNDS)
      add(issues, `${at}.round`, `must be 1 through ${MAX_RECOVERY_ROUNDS}`);
    if (!["screenshot", "pdf"].includes(item.kind))
      add(issues, `${at}.kind`, "must be screenshot or pdf");
    validateFileBinding(root, item, at, issues);
    const routeCoverage = coverage.get(item.coverage_id);
    const webViewport =
      route.schema_version === 2 &&
      route.mode === "product-ui" &&
      subjects.get(routeCoverage?.subject_id)?.platform === "web"
        ? routeCoverage?.viewport
        : null;
    const decoded = validateCaptureBytes(root, item, at, issues, { webViewport });
    if (decoded) decodedByCapture.set(item.id, decoded);
    if (
      route.mode === "pm-artifact" &&
      subjects.get(routeCoverage?.subject_id)?.artifact?.format === "pdf"
    ) {
      try {
        if (item.kind !== "pdf" || !object(item.observation))
          throw new Error("direct PDF capture requires its trusted document observation");
        closed(item.observation, ["path", "sha256"], `${at}.observation`, issues);
        const ownerRouteFile = historical?.routeFile || routeFile;
        const loaded = loadPdfCapture(root, item.observation.path, {
          active: !historical && !runtime.frozenPredecessor,
          capture: item,
          routeBinding: { path: ownerRouteFile.relative, sha256: ownerRouteFile.sha256 },
        });
        if (!isDeepStrictEqual(loaded.manifestBinding, item.observation))
          throw new Error("PDF observation hash does not match its producer bundle");
        observationByCapture.set(item.id, { verified: true, pdf: loaded, active: item.active });
      } catch (error) {
        add(issues, `${at}.observation`, error.message);
      }
    }
    let loadingContentVerified = false;
    if (
      route.schema_version === 2 &&
      route.mode === "product-ui" &&
      subjects.get(coverage.get(item.coverage_id)?.subject_id)?.platform === "web"
    ) {
      const observation = validateTrustedCaptureObservation(
        root,
        item,
        historical?.route || route,
        historical?.routeFile || routeFile,
        coverage.get(item.coverage_id),
        decoded,
        historical ? { ...runtime, currentSource: historical.source } : runtime,
        at,
        issues
      );
      if (observation) {
        observationByCapture.set(item.id, observation);
        loadingContentVerified = observation.loadingContentVerified;
      }
    }
    validateProductUiViewport(
      item,
      coverage.get(item.coverage_id),
      subjects,
      route.mode,
      route.schema_version,
      decoded,
      at,
      issues,
      loadingContentVerified
    );
    if (!isRfc3339DateTime(item.captured_at)) add(issues, `${at}.captured_at`, "must be RFC 3339");
    if (item.kind === "screenshot" && (!positiveInt(item.width) || !positiveInt(item.height)))
      add(issues, at, "screenshots require positive width and height");
    if (coverage.get(item.coverage_id)?.state === "print" && item.kind !== "pdf")
      add(issues, `${at}.kind`, "print coverage requires a PDF");
  }
  if (duplicateDecisionCount > duplicateDecisionDiagnostics)
    add(
      issues,
      "captures.captures",
      `${duplicateDecisionCount - duplicateDecisionDiagnostics} additional duplicate coverage/round captures omitted after ${duplicateDecisionDiagnostics} diagnostics`
    );
  for (const item of validCoverageRows) {
    const activeCount = activeCoverage.get(item.id) || 0;
    const totalCount = allCoverage.get(item.id) || 0;
    if (item.required && activeCount !== 1)
      add(
        issues,
        `captures.captures`,
        `required coverage ${item.id} must have exactly one active capture`
      );
    if (item.required && activeCount === 1) {
      const rows = capturesByCoverage.get(item.id) || [];
      const active = rows.find((capture) => capture.active === true);
      const latestRound = Math.max(...rows.map((capture) => capture.round));
      if (active.round !== latestRound)
        add(issues, `captures.captures`, `active coverage ${item.id} must use the latest round`);
    }
    if (!item.required && totalCount > 0)
      add(issues, `captures.captures`, `non-applicable coverage ${item.id} cannot have a capture`);
  }
  validateDistinctActiveCaptures(
    root,
    acceptedCaptureRows,
    coverage,
    decodedByCapture,
    observationByCapture,
    issues,
    runtime.retainFailedAuditChecks
  );
  validateEvidence(
    root,
    captures.evidence,
    route,
    acceptedCaptureRows,
    observationByCapture,
    issues,
    runtime.history,
    runtime.retainFailedAuditChecks,
    routeFile.relative
  );
  const latest = Array.isArray(runtime.reviews?.rounds) ? runtime.reviews.rounds.at(-1) : null;
  if (Array.isArray(latest?.reviews) && latest.reviews.length === 2) {
    const fresh = latest.reviews.find((row) => row?.perspective === "fresh-eyes");
    const rows = fresh?.result?.observations;
    if (Array.isArray(rows) && rows.length <= MAX_CAPTURE_ROWS) {
      const byId = new Map(acceptedCaptureRows.map((capture) => [capture.id, capture]));
      for (const row of rows) {
        const capture = byId.get(row?.capture_id);
        const screen = capture && activeReadCache.maestroScreens.get(capture);
        if (
          screen &&
          capture.round === latest.round &&
          capture.coverage_id === row.coverage_id &&
          typeof row.observation === "string" &&
          row.observation.length <= 2000
        )
          screen.caption = row.observation;
      }
    }
  }
  validateCrossStateVisualDistance(
    root,
    acceptedCaptureRows,
    coverage,
    decodedByCapture,
    observationByCapture,
    issues,
    runtime.retainFailedAuditChecks
  );
  return observationByCapture;
}

function validateDistinctActiveCaptures(
  root,
  captureRows,
  coverage,
  decodedByCapture,
  observationByCapture,
  issues,
  retainFailedContentQuality = false
) {
  const paths = new Map();
  const hashes = new Map();
  const pixelHashes = new Map();
  for (const capture of captureRows) {
    if (capture?.active !== true || !coverage.get(capture.coverage_id)?.required) continue;
    const file = readBoundFile(root, capture.path, `captures.captures.${capture.id}.path`, []);
    if (!file) continue;
    const priorPath = paths.get(file.path);
    if (priorPath && priorPath !== capture.coverage_id)
      add(
        issues,
        `captures.captures.${capture.id}`,
        `distinct required coverage ${priorPath} and ${capture.coverage_id} must use a distinct canonical capture path`
      );
    else paths.set(file.path, capture.coverage_id);
    const sharedError = sharedNativeErrorIdentity(capture, coverage, observationByCapture);
    const priorHash = recordDistinctCaptureContent(hashes, file.sha256, capture, sharedError);
    // Only internally revalidated nonpassing history may retain this quality
    // failure. Canonical paths and every individual byte/pixel binding remain checked.
    if (priorHash && priorHash !== capture.coverage_id && !retainFailedContentQuality)
      add(
        issues,
        `captures.captures.${capture.id}`,
        `distinct required coverage ${priorHash} and ${capture.coverage_id} must use a distinct capture content hash`
      );
    const pixelHash = decodedByCapture.get(capture.id)?.pixelSha256;
    const priorPixels = pixelHash
      ? recordDistinctCaptureContent(pixelHashes, pixelHash, capture, sharedError)
      : null;
    if (
      pixelHash &&
      priorPixels &&
      priorPixels !== capture.coverage_id &&
      !retainFailedContentQuality
    )
      add(
        issues,
        `captures.captures.${capture.id}`,
        `distinct required coverage ${priorPixels} and ${capture.coverage_id} must use a distinct decoded-pixel hash`
      );
  }
}

// A shared error fallback may render identically on separate routes. Its pixels
// do not establish a second acquisition: each route still needs its own fully
// verified native manifest, page context, URL and visible named alert guard.
function sharedNativeErrorIdentity(capture, coverage, observations) {
  const row = coverage.get(capture.coverage_id);
  const observed = observations.get(capture.id);
  if (row?.state !== "error" || observed?.verified !== true || !observed.manifest) return null;
  const { manifest, manifestFile, assertion } = observed;
  const { page, observation } = manifest;
  const checks = page.state_assertion.visibility.checks;
  const alerts = (assertion?.all || []).flatMap((clause, index) =>
    clause.locator?.by === "role-name" &&
    isAlertLocator(clause.locator) &&
    clause.expect?.kind === "visible" &&
    checks.some(
      (check) =>
        check.label === `state assertion clause ${index + 1}` &&
        check.native_role?.toLowerCase() === "alert" &&
        check.native_name_present === true
    )
      ? [
          clause.locator.value
            .slice(clause.locator.value.indexOf(":") + 1)
            .trim()
            .replace(/\s+/g, " "),
        ]
      : []
  );
  if (!alerts.length) return null;
  return {
    signature: canonicalJson([
      row.viewport,
      capture.width,
      capture.height,
      page.final_url.origin,
      uniqueSorted(alerts),
    ]),
    identities: [
      ["subject", row.subject_id],
      ["pathname", page.final_url.pathname],
      ["url", page.final_url.full_url_sha256],
      ["target", page.target_id],
      ["frame", page.main_frame_id],
      ["loader", page.loader_id],
      ["manifest-path", manifestFile.path],
      ["manifest-hash", manifestFile.sha256],
      ["invocation", observation.invocation_configuration_sha256],
    ].map(([kind, value]) => `${kind}:${value}`),
  };
}

// Keep collision checks linear even when many subjects share one error image.
// Every acquisition must be distinct from all predecessors, not only the first.
function recordDistinctCaptureContent(seen, hash, capture, sharedError) {
  const prior = seen.get(hash);
  if (!prior) {
    seen.set(hash, {
      coverageId: capture.coverage_id,
      signature: sharedError?.signature,
      identities: new Set(sharedError?.identities),
    });
    return null;
  }
  const independent =
    sharedError &&
    prior.signature === sharedError.signature &&
    sharedError.identities.every((identity) => !prior.identities.has(identity));
  if (sharedError) for (const identity of sharedError.identities) prior.identities.add(identity);
  if (!independent) prior.signature = null;
  return independent ? null : prior.coverageId;
}

function validateCrossStateVisualDistance(
  root,
  captureRows,
  coverage,
  decodedByCapture,
  observationByCapture,
  issues,
  retainFailedQualityChecks = false
) {
  const groups = new Map();
  for (const capture of captureRows) {
    const routeCoverage = coverage.get(capture?.coverage_id);
    if (
      capture?.active !== true ||
      routeCoverage?.required !== true ||
      capture.kind !== "screenshot" ||
      !decodedByCapture.has(capture.id)
    )
      continue;
    const groupKey = JSON.stringify([routeCoverage.subject_id, routeCoverage.viewport]);
    const states = groups.get(groupKey) || [];
    states.push({ capture, coverage: routeCoverage });
    groups.set(groupKey, states);
  }

  let violationCount = 0;
  let emittedDiagnostics = 0;
  for (const states of groups.values()) {
    const active = states;
    for (let leftIndex = 0; leftIndex < active.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < active.length; rightIndex += 1) {
        const left = active[leftIndex];
        const right = active[rightIndex];
        // Named scenarios never remove cross-state comparisons. Every capture
        // participates, including multiple variants of the same state.
        if (
          left.coverage.state === right.coverage.state &&
          (left.coverage.scenario_id ?? null) === (right.coverage.scenario_id ?? null)
        )
          continue;
        const difference = visualDifference(
          decodedByCapture.get(left.capture.id),
          decodedByCapture.get(right.capture.id)
        );
        // Native state assertions and stable capture receipts provide state proof.
        // Localized focus/content changes need meaningful changed tiles, not a
        // minimum average over the whole viewport. Legacy/untrusted captures
        // retain the stricter global-distance rule.
        const localizedNativeChange =
          observationByCapture.has(left.capture.id) &&
          observationByCapture.has(right.capture.id) &&
          difference !== null &&
          difference.changedTileRatio >= MIN_CROSS_STATE_CHANGED_TILE_RATIO;
        const nativeFocusChange =
          !isMaterialVisualDifference(difference) &&
          !localizedNativeChange &&
          hasNativeFocusPixelChange(root, left, right, observationByCapture);
        if (
          !isMaterialVisualDifference(difference) &&
          !localizedNativeChange &&
          !nativeFocusChange &&
          !hasMaestroLabelChange(
            root,
            left.capture,
            right.capture,
            difference,
            left.coverage,
            right.coverage
          ) &&
          !hasNativePendingButtonChange(root, left, right, observationByCapture) &&
          !hasNativeNamedTextChange(root, left, right, observationByCapture) &&
          !hasNativePopupContentChange(root, left, right, observationByCapture) &&
          !hasNativeStateContentChange(root, left, right, observationByCapture) &&
          !hasNativeEmptyLoadingChange(root, left, right, observationByCapture)
        ) {
          // A failed frozen predecessor is evidence of a failed state, not a
          // candidate for certification. Its bytes and native state proof were
          // still authenticated above; only its known visual-quality verdict
          // may remain failed while a fully checked current round replaces it.
          if (retainFailedQualityChecks) continue;
          violationCount += 1;
          if (emittedDiagnostics < MAX_RULE_DIAGNOSTICS - 1) {
            add(
              issues,
              `captures.captures.${right.capture.id}`,
              `states ${left.coverage.state} and ${right.coverage.state} for the same subject and viewport require materially different decoded pixels`
            );
            emittedDiagnostics += 1;
          }
        }
      }
    }
  }
  if (violationCount > emittedDiagnostics)
    add(
      issues,
      "captures.captures",
      `${violationCount - emittedDiagnostics} additional cross-state visual-distance failures omitted after ${emittedDiagnostics} diagnostics`
    );
  if (activeReadCache.nativeRegions.failure)
    add(issues, "captures.captures", activeReadCache.nativeRegions.failure);
}

// Native vertical origin and height remain fixed. Controls retain their exact
// left edge or center. Controls also retain capped width growth; native text
// can change intrinsic width as its exact guarded localized content changes.
// Only the measured union and unchanged pixel-support floor can qualify.
function anchoredNativeRegion(left, right, kind = "control") {
  if (
    !left ||
    !right ||
    (left.x !== right.x && left.x * 2 + left.width !== right.x * 2 + right.width) ||
    left.y !== right.y ||
    left.height !== right.height ||
    Math.min(left.width, right.width) < 32 ||
    left.height < (kind === "text" ? 8 : 20) ||
    (kind !== "text" && Math.abs(left.width - right.width) > left.height)
  )
    return null;
  return { ...left, x: Math.min(left.x, right.x), width: Math.max(left.width, right.width) };
}

// A busy button can be smaller than one viewport tile. Its named native
// identity and anchored measured bounds constrain this fallback.
function hasNativePendingButtonChange(root, left, right, observations) {
  const before = observations.get(left.capture.id);
  const after = observations.get(right.capture.id);
  if (
    !before ||
    !after ||
    left.capture.full_page ||
    right.capture.full_page ||
    left.capture.width !== right.capture.width ||
    left.capture.height !== right.capture.height ||
    !isDeepStrictEqual(before.manifest.page.css_viewport, after.manifest.page.css_viewport)
  )
    return false;
  const visibleControl = (observation, locator, role = "button") => {
    const index = observation.assertion?.all.findIndex(
      (clause) => clause.expect.kind === "visible" && isDeepStrictEqual(clause.locator, locator)
    );
    if (index === undefined || index < 0) return null;
    const check = observation.manifest.page.state_assertion.visibility.checks.find(
      (check) => check.label === `state assertion clause ${index + 1}`
    );
    return check?.native_role === role && check.native_name_present === true
      ? check.visual_bounds
      : null;
  };
  const namedRole = (locator, role) => {
    if (locator.by !== "role-name") return false;
    const separator = locator.value.indexOf(":");
    return (
      separator > 0 &&
      locator.value.slice(0, separator).trim().toLowerCase() === role &&
      locator.value.slice(separator + 1).trim().length > 0
    );
  };
  const contains = (outer, inner) =>
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height;
  for (const [side, loading, other] of [
    [left, before, after],
    [right, after, before],
  ]) {
    if (side.coverage.state !== "loading" || loading.assertion?.state !== "loading") continue;
    for (const guard of loading.assertion.all) {
      if (
        guard.expect.kind !== "attribute-equals" ||
        guard.expect.name !== "aria-busy" ||
        guard.expect.value !== "true"
      )
        continue;
      let locators = [guard.locator];
      let loadingGroup, otherGroup;
      if (namedRole(guard.locator, "group")) {
        loadingGroup = visibleControl(loading, guard.locator, "group");
        otherGroup = visibleControl(other, guard.locator, "group");
        if (!anchoredNativeRegion(loadingGroup, otherGroup)) continue;
        // Image previews commonly put busy on their named group. Require its
        // named button in both native captures; compare only that button,
        // never the larger group or caller-supplied crop geometry.
        locators = loading.assertion.all
          .filter(
            (clause) => clause.expect.kind === "visible" && namedRole(clause.locator, "button")
          )
          .map((clause) => clause.locator);
      }
      for (const locator of locators) {
        const loadingButton = visibleControl(loading, locator);
        const otherButton = visibleControl(other, locator);
        const region = anchoredNativeRegion(loadingButton, otherButton);
        if (!region) continue;
        if (
          loadingGroup &&
          (!contains(loadingGroup, loadingButton) || !contains(otherGroup, otherButton))
        )
          continue;
        if (hasMaterialNativeRegionChange(root, left, right, region, true)) return true;
      }
    }
  }
  return false;
}

function hasNativePopupContentChange(root, left, right, observations) {
  const region = nativePopupStateRegion(left, right, observations);
  return region !== null && hasMaterialNativeRegionChange(root, left, right, region);
}

function hasMaterialNativeRegionChange(root, left, right, region, allowLocalizedChange = false) {
  try {
    const a = readBoundFile(root, left.capture.path, "native regional comparison", []);
    const b = readBoundFile(root, right.capture.path, "native regional comparison", []);
    if (!a || !b || a.sha256 !== left.capture.sha256 || b.sha256 !== right.capture.sha256)
      return false;
    const aRegion = activeReadCache.nativeRegions.inspect(a, region);
    const bRegion = activeReadCache.nativeRegions.inspect(b, region);
    // Neither tiny semantic nodes nor blank regions can be magnified into
    // state proof. Apply the existing meaningful-image and distance rules.
    validateMeaningfulVisual(aRegion);
    validateMeaningfulVisual(bRegion);
    const difference = visualDifference(aRegion, bRegion);
    const pixelSupport = nativeRegionPixelSupport(difference, aRegion, region);
    // A verified busy button may add a small spinner inside a wide unchanged
    // control. Keep the native changed-tile and absolute pixel-support floors
    // rather than diluting that change over the whole button's area.
    const material =
      isMaterialVisualDifference(difference) ||
      (allowLocalizedChange &&
        difference !== null &&
        difference.changedTileRatio >= MIN_CROSS_STATE_CHANGED_TILE_RATIO);
    if (material && pixelSupport >= 32) return true;
  } catch {
    // Invalid, absent or unverified geometry grants no localized fallback.
  }
  return false;
}

function hasMaestroLabelChange(root, before, after, difference, left, right, finding) {
  if (
    !difference ||
    difference.changedTileRatio < MIN_CROSS_STATE_CHANGED_TILE_RATIO ||
    before.width !== after.width ||
    before.height !== after.height ||
    before.full_page ||
    after.full_page
  )
    return false;
  const screens = activeReadCache.maestroScreens;
  for (const { regions, labelCapture } of maestroLabelRegions(
    screens.get(before),
    screens.get(after),
    left,
    right,
    finding
  )) {
    try {
      const metrics = [before, after].map((capture, index) => {
        const file = readBoundFile(root, capture.path, "Maestro label pixels", []);
        if (!file || file.sha256 !== capture.sha256) throw new Error("unbound screenshot");
        return activeReadCache.nativeRegions.inspect(file, regions[index]);
      });
      // A new label can replace an entirely blank part of the prior screen.
      validateMeaningfulVisual(metrics[labelCapture]);
      const regional = visualDifference(...metrics);
      if (
        isMaterialVisualDifference(regional) &&
        nativeRegionPixelSupport(regional, metrics[labelCapture], regions[labelCapture]) >= 32
      )
        return true;
    } catch {
      // Missing visible content, malformed geometry or exhausted budgets cannot prove a change.
    }
  }
  return false;
}

function nativeRegionPixelSupport(difference, metrics, region) {
  const gridCells = Buffer.from(metrics.perceptualGrid, "base64").length / 3;
  const gridSize = Math.sqrt(gridCells);
  // Weight by the smallest occupied tile area. Thin bands have empty grid
  // cells, which contribute zero difference, and nonempty cells of at least
  // one pixel. This never magnifies a small beacon into regional state proof.
  const minimumCellPixels =
    Math.max(1, Math.floor(region.width / gridSize)) *
    Math.max(1, Math.floor(region.height / gridSize));
  return difference?.distance * gridCells * minimumCellPixels;
}

function nativeNamedTextGuards(observation) {
  const existing = activeReadCache.namedTextGuards.get(observation);
  if (existing) return existing;
  const rows = new Map();
  if (!observation.assertion) return rows;
  for (const [index, guard] of observation.assertion.all.entries()) {
    if (guard.expect.kind !== "visible" || guard.locator.by !== "role-name") continue;
    const colon = guard.locator.value.indexOf(":");
    const role = guard.locator.value.slice(0, colon).trim().toLowerCase();
    const name = guard.locator.value.slice(colon + 1).trim();
    if (!["heading", "statictext"].includes(role) || !name) continue;
    const check = observation.manifest.page.state_assertion.visibility.checks.find(
      (c) => c.label === "state assertion clause " + (index + 1)
    );
    if (
      !check ||
      String(check.native_role).toLowerCase() !== role ||
      check.native_name_present !== true ||
      check.native_name_sha256 !== crypto.createHash("sha256").update(name).digest("hex") ||
      !check.visual_bounds
    )
      continue;
    const region = check.visual_bounds;
    const row = { role, name: check.native_name_sha256, literal: name, region };
    // Index both exact supported anchors. Looking up only the left origin
    // loses centered translations with different measured intrinsic widths.
    for (const anchor of [`left:${region.x}`, `center:${region.x * 2 + region.width}`]) {
      const key = `${role}:${anchor}:${region.y}:${region.height}`;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(row);
    }
  }
  activeReadCache.namedTextGuards.set(observation, rows);
  return rows;
}

function hasBoundNativeAlertCaption(observation, caption) {
  if (caption.role !== "statictext" || observation.assertion?.state !== "error") return false;
  return observation.assertion.all.some((guard, index) => {
    if (guard.expect.kind !== "visible" || guard.locator.by !== "role-text") return false;
    const separator = guard.locator.value.indexOf(":");
    const role = guard.locator.value.slice(0, separator).trim().toLowerCase();
    const literal = guard.locator.value
      .slice(separator + 1)
      .trim()
      .replace(/\s+/g, " ");
    if (role !== "alert" || literal !== caption.literal.replace(/\s+/g, " ")) return false;
    const check = observation.manifest.page.state_assertion.visibility.checks.find(
      (item) => item.label === `state assertion clause ${index + 1}`
    );
    const alert = check?.visual_bounds;
    const text = caption.region;
    return (
      String(check?.native_role).toLowerCase() === "alert" &&
      alert &&
      text.x >= alert.x &&
      text.y >= alert.y &&
      text.x + text.width <= alert.x + alert.width &&
      text.y + text.height <= alert.y + alert.height
    );
  });
}

function hasBoundNativeModalTitle(observation, caption) {
  if (caption.role !== "heading" || observation.assertion?.state !== "modal") return false;
  return observation.assertion.all.some((guard, index) => {
    if (guard.expect.kind !== "visible" || guard.locator.by !== "role-name") return false;
    const separator = guard.locator.value.indexOf(":");
    const role = guard.locator.value.slice(0, separator).trim().toLowerCase();
    const name = guard.locator.value.slice(separator + 1).trim();
    if (role !== "dialog" || name !== caption.literal) return false;
    const check = observation.manifest.page.state_assertion.visibility.checks.find(
      (item) => item.label === `state assertion clause ${index + 1}`
    );
    const dialog = check?.visual_bounds;
    const title = caption.region;
    return (
      String(check?.native_role).toLowerCase() === "dialog" &&
      check.native_name_present === true &&
      dialog &&
      title.x >= dialog.x &&
      title.y >= dialog.y &&
      title.x + title.width <= dialog.x + dialog.width &&
      title.y + title.height <= dialog.y + dialog.height
    );
  });
}

function hasNativeNamedTextChange(root, left, right, observations) {
  // A primary or empty locale variant can translate a caption while preserving an
  // authored heading. Require the same native name/geometry/pixel proof for
  // that StaticText; keyboard variants still require their heading and focus.
  const roles = ["primary", "empty"].includes(left.coverage.state)
    ? ["heading", "statictext"]
    : ["focus", "keyboard", "modal"].includes(left.coverage.state)
      ? ["heading"]
      : ["success", "error"].includes(left.coverage.state)
        ? ["statictext"]
        : [];
  if (
    roles.length === 0 ||
    left.coverage.state !== right.coverage.state ||
    (left.coverage.scenario_id ?? null) === (right.coverage.scenario_id ?? null) ||
    left.capture.full_page ||
    right.capture.full_page ||
    left.capture.width !== right.capture.width ||
    left.capture.height !== right.capture.height
  )
    return false;
  const before = observations.get(left.capture.id),
    after = observations.get(right.capture.id);
  if (
    !before ||
    !after ||
    !isDeepStrictEqual(before.manifest.page.css_viewport, after.manifest.page.css_viewport)
  )
    return false;
  if (
    ["focus", "keyboard"].includes(left.coverage.state) &&
    ![before, after].every((observation) => nativeKeyboardFocusRegions(observation).length > 0)
  )
    return false;
  const afterGuards = nativeNamedTextGuards(after);
  for (const [key, entries] of nativeNamedTextGuards(before)) {
    for (const a of entries) {
      if (!roles.includes(a.role)) continue;
      for (const b of afterGuards.get(key) || []) {
        if (a.name === b.name) continue;
        if (
          left.coverage.state === "modal" &&
          (!hasBoundNativeModalTitle(before, a) || !hasBoundNativeModalTitle(after, b))
        )
          continue;
        if (
          left.coverage.state === "error" &&
          (a.literal.replace(/\s+/g, " ") === b.literal.replace(/\s+/g, " ") ||
            !hasBoundNativeAlertCaption(before, a) ||
            !hasBoundNativeAlertCaption(after, b))
        )
          continue;
        const region = anchoredNativeRegion(a.region, b.region, "text");
        if (region && hasMaterialNativeRegionChange(root, left, right, region)) return true;
      }
    }
  }
  return false;
}

// Error and empty content can occupy less than one coarse viewport tile.
// Only compare a native-measured, visibly asserted named alert region; caller
// crops and state labels alone cannot establish a localized pixel difference.
function hasNativeStateContentChange(root, left, right, observations) {
  if (
    ![left.coverage.state, right.coverage.state].includes("error") ||
    ![left.coverage.state, right.coverage.state].includes("empty")
  )
    return false;
  const beforeObservation = observations.get(left.capture.id);
  const afterObservation = observations.get(right.capture.id);
  if (
    !beforeObservation ||
    !afterObservation ||
    left.capture.width !== right.capture.width ||
    left.capture.height !== right.capture.height ||
    left.capture.full_page ||
    right.capture.full_page ||
    !isDeepStrictEqual(
      beforeObservation.manifest.page.css_viewport,
      afterObservation.manifest.page.css_viewport
    )
  )
    return false;
  const errorSide = left.coverage.state === "error" ? left : right;
  const observation = observations.get(errorSide.capture.id);
  const assertion = observation.assertion;
  const emptyObservation = observations.get(
    (left.coverage.state === "empty" ? left : right).capture.id
  );
  if (!assertion || assertion.state !== "error" || emptyObservation.assertion?.state !== "empty")
    return false;
  if (
    emptyObservation.assertion.all.some(
      (clause) => clause.expect.kind === "visible" && isAlertLocator(clause.locator)
    )
  )
    return false;
  for (const [index, clause] of assertion.all.entries()) {
    if (
      clause.expect.kind !== "visible" ||
      clause.locator.by !== "role-name" ||
      !isAlertLocator(clause.locator) ||
      !clause.locator.value.slice(clause.locator.value.indexOf(":") + 1).trim()
    )
      continue;
    const region = observation.manifest.page.state_assertion.visibility.checks.find(
      (check) => check.label === `state assertion clause ${index + 1}`
    )?.visual_bounds;
    // Never magnify a near-invisible semantic node into a convincing grid.
    // Use the existing meaningful visible-area floor before regional sampling.
    if (
      !region ||
      region.width * region.height <
        left.capture.width *
          left.capture.height *
          PRODUCT_UI_VISUAL_THRESHOLDS.minMeaningfulPixelRatio
    )
      continue;
    try {
      const before = readBoundFile(root, left.capture.path, "state content comparison", []);
      const after = readBoundFile(root, right.capture.path, "state content comparison", []);
      if (
        !before ||
        !after ||
        before.sha256 !== left.capture.sha256 ||
        after.sha256 !== right.capture.sha256
      )
        continue;
      const difference = visualDifference(
        activeReadCache.nativeRegions.inspect(before, region),
        activeReadCache.nativeRegions.inspect(after, region)
      );
      // Apply the existing native changed-tile rule inside the semantic region.
      // Wide alert containers can still dilute the whole-region average.
      if (difference && difference.changedTileRatio >= MIN_CROSS_STATE_CHANGED_TILE_RATIO)
        return true;
    } catch {
      // Unavailable or invalid native geometry cannot grant this fallback.
    }
  }
  return false;
}

// A small named loading indicator and its replacement empty heading may both
// fall below one viewport tile. Measure only their native semantic regions, with
// the same meaningful pixels, changed tiles and absolute support as other
// native regional comparisons. Shared page headings cannot supply state proof.
function hasNativeEmptyLoadingChange(root, left, right, observations) {
  if (
    activeReadCache.nativeRegions.failure ||
    ![left.coverage.state, right.coverage.state].includes("empty") ||
    ![left.coverage.state, right.coverage.state].includes("loading") ||
    left.capture.full_page ||
    right.capture.full_page ||
    left.capture.width !== right.capture.width ||
    left.capture.height !== right.capture.height
  )
    return false;
  const loading = observations.get((left.coverage.state === "loading" ? left : right).capture.id);
  const empty = observations.get((left.coverage.state === "empty" ? left : right).capture.id);
  if (
    !loading ||
    !empty ||
    loading.assertion?.state !== "loading" ||
    empty.assertion?.state !== "empty" ||
    !isDeepStrictEqual(loading.manifest.page.css_viewport, empty.manifest.page.css_viewport)
  )
    return false;
  const loadingRole = (clause) => {
    if (!["role-name", "role-text"].includes(clause.locator.by)) return "";
    return clause.locator.value.split(":", 1)[0].trim().toLowerCase();
  };
  if (
    empty.assertion.all.some(
      (clause) =>
        clause.expect.kind === "visible" && ["status", "progressbar"].includes(loadingRole(clause))
    )
  )
    return false;
  const sharedNames = new Set(
    [...nativeNamedTextGuards(loading).values()].flat().map((row) => row.name)
  );
  const marker = loading.manifest.page.state_assertion.visibility.checks.find(
    (row) => row.label === "state marker"
  );
  if (
    ["heading", "statictext"].includes(String(marker?.native_role).trim().toLowerCase()) &&
    marker.native_name_present === true &&
    /^[a-f0-9]{64}$/.test(marker.native_name_sha256)
  )
    sharedNames.add(marker.native_name_sha256);
  const headings = [...nativeNamedTextGuards(empty).values()]
    .flat()
    .filter(
      (row) =>
        row.role === "heading" &&
        !sharedNames.has(row.name) &&
        row.region.width >= 32 &&
        row.region.height >= 8
    );
  for (const [index, clause] of loading.assertion.all.entries()) {
    const role = loadingRole(clause);
    if (
      clause.expect.kind !== "visible" ||
      clause.locator.by !== "role-name" ||
      !["status", "progressbar"].includes(role) ||
      !clause.locator.value.slice(clause.locator.value.indexOf(":") + 1).trim()
    )
      continue;
    const check = loading.manifest.page.state_assertion.visibility.checks.find(
      (row) => row.label === `state assertion clause ${index + 1}`
    );
    const indicator = check?.visual_bounds;
    if (
      !indicator ||
      String(check.native_role).trim().toLowerCase() !== role ||
      check.native_name_present !== true ||
      indicator.width < 16 ||
      indicator.height < 16
    )
      continue;
    const loadingName = clause.locator.value.slice(clause.locator.value.indexOf(":") + 1).trim();
    const loadingNameHash = crypto.createHash("sha256").update(loadingName).digest("hex");
    for (const heading of headings) {
      if (heading.name === loadingNameHash) continue;
      try {
        const a = readBoundFile(root, left.capture.path, "empty/loading comparison", []);
        const b = readBoundFile(root, right.capture.path, "empty/loading comparison", []);
        if (!a || !b || a.sha256 !== left.capture.sha256 || b.sha256 !== right.capture.sha256)
          continue;
        const loadingFile = left.coverage.state === "loading" ? a : b;
        const emptyFile = left.coverage.state === "empty" ? a : b;
        // Each state must carry meaningful pixels in its own asserted element.
        // A replacement may leave the other state's element region blank.
        validateMeaningfulVisual(activeReadCache.nativeRegions.inspect(loadingFile, indicator));
        validateMeaningfulVisual(activeReadCache.nativeRegions.inspect(emptyFile, heading.region));
        for (const region of [indicator, heading.region]) {
          const before = activeReadCache.nativeRegions.inspect(a, region);
          const difference = visualDifference(
            before,
            activeReadCache.nativeRegions.inspect(b, region)
          );
          // Never count the gap or double-count overlapping element pixels.
          if (
            difference?.changedTileRatio >= MIN_CROSS_STATE_CHANGED_TILE_RATIO &&
            nativeRegionPixelSupport(difference, before, region) >= 32
          )
            return true;
        }
      } catch {
        // Invalid geometry, blank semantic content or exhausted work fails closed.
      }
      if (activeReadCache.nativeRegions.failure) return false;
    }
  }
  return false;
}

function isAlertLocator(locator) {
  if (!["role-name", "role-text"].includes(locator.by)) return false;
  const separator = locator.value.indexOf(":");
  return separator >= 0 && locator.value.slice(0, separator).trim().toLowerCase() === "alert";
}

function nativeKeyboardFocusRegions(observation) {
  const assertion = observation.assertion;
  if (!assertion?.before_capture?.some((action) => action.kind === "tab" && action.count > 0))
    return [];
  const regions = [];
  for (const clause of assertion.all.filter((item) => item.expect.kind === "focused")) {
    const locator =
      assertion.focus_label && isDeepStrictEqual(clause.locator, assertion.focus_label.control)
        ? assertion.focus_label.label
        : clause.locator;
    const index = assertion.all.findIndex(
      (item) => item.expect.kind === "visible" && isDeepStrictEqual(item.locator, locator)
    );
    if (index < 0) continue;
    const point = observation.manifest.page.state_assertion.visibility.checks.find(
      (check) => check.label === `state assertion clause ${index + 1}`
    );
    if (point?.focus_indicator_regions?.length >= 2) regions.push(point.focus_indicator_regions);
  }
  return regions;
}

// A native focus indicator can be much smaller than a viewport tile. Inspect a
// native bounds of the hit-tested focused control and its bounded outline instead.
// This is only a visual-distance fallback: all receipt, focus, audit and pixel
// identity checks still apply, as does the unchanged material-distance floor.
function hasNativeFocusPixelChange(root, left, right, observations) {
  const leftObservation = observations.get(left.capture.id);
  const rightObservation = observations.get(right.capture.id);
  if (
    !leftObservation ||
    !rightObservation ||
    left.capture.width !== right.capture.width ||
    left.capture.height !== right.capture.height ||
    left.capture.full_page ||
    right.capture.full_page ||
    !isDeepStrictEqual(
      leftObservation.manifest.page.css_viewport,
      rightObservation.manifest.page.css_viewport
    )
  )
    return false;
  for (const side of [left, right]) {
    if (!["focus", "keyboard"].includes(side.coverage.state)) continue;
    const observation = observations.get(side.capture.id);
    // Legacy hit-point-only receipts remain valid, but cannot grant a local
    // visual fallback without measured native focus-indicator geometry.
    for (const regions of nativeKeyboardFocusRegions(observation)) {
      try {
        const before = readBoundFile(root, left.capture.path, "focus comparison", []);
        const after = readBoundFile(root, right.capture.path, "focus comparison", []);
        if (
          !before ||
          !after ||
          before.sha256 !== left.capture.sha256 ||
          after.sha256 !== right.capture.sha256
        )
          continue;
        if (
          hasNativeFocusBandChange(
            (region) => activeReadCache.nativeRegions.inspect(before, region),
            (region) => activeReadCache.nativeRegions.inspect(after, region),
            regions
          )
        )
          return true;
      } catch {
        // Invalid or unavailable local evidence cannot grant an exception.
      }
    }
  }
  return false;
}

function validateTrustedCaptureObservation(
  root,
  capture,
  route,
  routeFile,
  coverage,
  decoded,
  runtime,
  label,
  issues
) {
  const at = `${label}.observation`;
  const initialIssues = issues.length;
  if (!object(capture.observation)) {
    add(issues, at, "schema-v2 product UI captures require a trusted capture manifest");
    return null;
  }
  closed(capture.observation, ["path", "sha256"], at, issues);
  if (!sha256(capture.observation.sha256)) {
    add(issues, at, "requires path and SHA-256");
    return null;
  }
  const file = readBoundFile(root, capture.observation.path, `${at}.path`, issues, MAX_JSON_BYTES);
  if (!file) return null;
  if (file.sha256 !== capture.observation.sha256)
    add(issues, `${at}.sha256`, "does not match trusted capture manifest bytes");
  let manifest;
  try {
    manifest = JSON.parse(file.bytes.toString("utf8"));
    validateCaptureManifestShape(manifest);
    assertAttemptArtifactPaths(
      routeFile.relative,
      [
        manifest.capture.path,
        ...Object.values(manifest.raw_evidence).map((binding) => binding.path),
        manifest.page.state_assertion.path,
        ...(manifest.page.state_assertion.focus_baseline
          ? [manifest.page.state_assertion.focus_baseline.screenshot.path]
          : []),
      ],
      { runId: manifest.run_id, round: manifest.capture.round }
    );
  } catch (error) {
    add(issues, at, `invalid trusted capture manifest: ${error.message}`);
    return null;
  }

  if (
    manifest.schema_version !== 2 ||
    manifest.kind !== "product-ui-capture" ||
    manifest.run_id !== route.run_id ||
    manifest.mode !== "product-ui" ||
    manifest.commit !== route.source?.commit
  )
    add(issues, at, "schema, run, mode, and commit must match the route");
  if (manifest.route.path !== routeFile.relative || manifest.route.sha256 !== routeFile.sha256)
    add(issues, `${at}.route`, "must bind the exact frozen route bytes");
  if (
    !coverage ||
    manifest.subject_id !== coverage.subject_id ||
    !isDeepStrictEqual(manifest.coverage, coverageIdentity(coverage))
  )
    add(issues, `${at}.coverage`, "must match the routed subject, state, and viewport");
  let expectedVisualMetrics = decoded
    ? captureVisualMetrics(decoded)
    : manifest.capture.visual_metrics;
  const hasLoadingContent = Object.hasOwn(manifest.capture.visual_metrics, "loading_content");
  const hasSparseContent = Object.hasOwn(manifest.capture.visual_metrics, "sparse_content");
  if (hasLoadingContent || hasSparseContent) {
    try {
      const screenshotFile = readBoundFile(root, capture.path, `${at}.capture.path`, issues);
      if (!decoded || !screenshotFile)
        throw new Error("loading content requires decoded bound full PNG bytes");
      if (
        hasSparseContent &&
        !SPARSE_CONTENT_PRODUCER_VERSIONS.get(PLUGIN_VERSION)?.has(
          manifest.observation.producer.version
        )
      )
        throw new Error("sparse content requires an explicitly supported native capture producer");
      const assertionFile = hasSparseContent
        ? readBoundFile(root, manifest.page.state_assertion.path, `${at}.state_assertion`, issues)
        : null;
      expectedVisualMetrics = validateMeaningfulVisual(decoded, {
        assertion: assertionFile ? JSON.parse(assertionFile.bytes.toString("utf8")) : null,
        inspectNativeRegion: hasSparseContent
          ? (region) =>
              region ? activeReadCache.nativeRegions.inspect(screenshotFile, region) : decoded
          : null,
        state: coverage?.state,
        visibility: manifest.page.state_assertion.visibility,
        bytes: screenshotFile.bytes,
      });
      if (hasSparseContent && !expectedVisualMetrics.sparse_content)
        throw new Error("sparse content requires a native visible heading and exact caption");
      if (hasLoadingContent && !expectedVisualMetrics.loading_content)
        throw new Error(
          "loading content requires native visible heading and loading indicator on a sparse loading page"
        );
    } catch (error) {
      add(
        issues,
        `${at}.capture.visual_metrics.${hasSparseContent ? "sparse_content" : "loading_content"}`,
        error.message
      );
    }
  }
  const expectedCapture = {
    id: capture.id,
    path: capture.path,
    sha256: capture.sha256,
    pixel_sha256: capture.pixel_sha256,
    visual_metrics: expectedVisualMetrics,
    width: capture.width,
    height: capture.height,
    full_page: capture.full_page,
    round: capture.round,
    captured_at: capture.captured_at,
  };
  if (!isDeepStrictEqual(manifest.capture, expectedCapture))
    add(issues, `${at}.capture`, "must exactly bind the capture row and decoded-pixel hash");

  const assertion = validateTrustedStateAssertion(root, manifest, routeFile, coverage, at, issues);
  const a11y = validateTrustedRawAudit(
    root,
    manifest.raw_evidence.accessibility_tree,
    "accessibility-tree",
    manifest,
    `${at}.raw_evidence.accessibility_tree`,
    issues
  );
  const dom = validateTrustedRawAudit(
    root,
    manifest.raw_evidence.dom_audit,
    "dom-audit",
    manifest,
    `${at}.raw_evidence.dom_audit`,
    issues
  );
  const network = validateTrustedNetworkLedger(root, manifest, at, issues);
  validateTrustedPage(manifest, capture, route, coverage, at, issues);
  validateTrustedObservationIdentity(
    manifest,
    capture,
    route,
    routeFile,
    assertion,
    a11y,
    dom,
    network,
    runtime,
    at,
    issues
  );
  validateTrustedTimestamps(manifest, at, issues);
  let focusAssertion = null;
  try {
    if (assertion) {
      const value = JSON.parse(assertion.bytes.toString("utf8"));
      validateStateAssertion(value, {
        subject_id: coverage?.subject_id,
        coverage_id: coverage?.id,
        state: coverage?.state,
      });
      focusAssertion = value;
    }
  } catch {
    // The assertion validator already reports malformed JSON.
  }
  validateNativeFileLabelBaseline(
    root,
    capture,
    file,
    manifest,
    focusAssertion,
    at,
    issues,
    runtime.retainFailedAuditChecks
  );
  return {
    manifest,
    manifestFile: file,
    assertion: focusAssertion,
    verified: issues.length === initialIssues,
    loadingContentVerified:
      (hasLoadingContent || hasSparseContent) && issues.length === initialIssues,
  };
}

// Every claimed native file-label focus has its own unfocused reference. This
// proof cannot depend on route grouping or compare two already-focused variants.
function validateNativeFileLabelBaseline(
  root,
  capture,
  manifestFile,
  manifest,
  assertion,
  label,
  issues,
  retainFailedQuality = false
) {
  const baseline = manifest.page.state_assertion.focus_baseline;
  if (!assertion?.focus_label) {
    if (baseline !== undefined)
      add(issues, label, "native file label baseline requires its assertion policy");
    return;
  }
  try {
    const page = Object.fromEntries(
      ["target_id", "main_frame_id", "loader_id", "final_url", "css_viewport"].map((key) => [
        key,
        manifest.page[key],
      ])
    );
    validateFileLabelBaseline(baseline, page, true);
    if (
      baseline.screenshot.path !== `${path.posix.dirname(manifestFile.relative)}/focus-baseline.png`
    )
      throw new Error("native file label baseline must use its canonical capture bundle path");
    if (
      compareRfc3339DateTimes(baseline.captured_at, manifest.timestamps.started_at) < 0 ||
      compareRfc3339DateTimes(baseline.captured_at, manifest.timestamps.page_ready_at) > 0
    )
      throw new Error("native file label baseline timestamp must precede post-Tab readiness");
    const before = readBoundFile(root, baseline.screenshot.path, `${label}.focus_baseline`, issues);
    const after = readBoundFile(root, capture.path, `${label}.capture`, issues);
    if (
      !before ||
      !after ||
      before.sha256 !== baseline.screenshot.sha256 ||
      after.sha256 !== capture.sha256
    )
      throw new Error("native file label baseline screenshot bytes do not match their binding");
    const decoded = inspectMediaOnce(before, "png", inspectPngVisualBytes);
    if (
      decoded.pixelSha256 !== baseline.screenshot.pixel_sha256 ||
      decoded.width !== capture.width ||
      decoded.height !== capture.height ||
      baseline.screenshot.width !== capture.width ||
      baseline.screenshot.height !== capture.height
    )
      throw new Error(
        "native file label baseline decoded pixels or dimensions differ from their binding"
      );
    const marker = manifest.page.state_assertion.visibility.checks.find(
      (check) => check.label === "state marker"
    );
    if (marker?.asserted_backend_node_id !== baseline.target.label_backend_node_id)
      throw new Error("native file label baseline must identify the focused physical label");
    const regions = nativeKeyboardFocusRegions({ assertion, manifest });
    if (
      !regions.some((bands) =>
        hasNativeFocusBandChange(
          (region) => activeReadCache.nativeRegions.inspect(before, region),
          (region) => activeReadCache.nativeRegions.inspect(after, region),
          bands
        )
      ) &&
      !retainFailedQuality
    )
      throw new Error(
        "native file label baseline requires materially different decoded pixels in its focus bands"
      );
  } catch (error) {
    add(issues, `${label}.focus_baseline`, `native file label baseline: ${error.message}`);
  }
}

function validateTrustedStateAssertion(root, manifest, routeFile, coverage, label, issues) {
  const assertion = manifest.page.state_assertion;
  const expectedPath = `${path.posix.dirname(routeFile.relative)}/state-assertions/${coverage?.id}.json`;
  if (assertion.path !== expectedPath)
    add(
      issues,
      `${label}.page.state_assertion.path`,
      "must be the canonical coverage assertion path"
    );
  if (assertion.passed !== true)
    add(issues, `${label}.page.state_assertion.passed`, "must equal true");
  const visibility = assertion.visibility;
  try {
    validateAssertionVisibility(visibility, "capture manifest.page.state_assertion.visibility");
  } catch (error) {
    add(issues, `${label}.page.state_assertion.visibility`, error.message);
  }
  const file = readBoundFile(
    root,
    assertion.path,
    `${label}.page.state_assertion.path`,
    issues,
    64 * 1024
  );
  if (!file) return null;
  if (file.sha256 !== assertion.sha256)
    add(issues, `${label}.page.state_assertion.sha256`, "does not match assertion bytes");
  try {
    const value = JSON.parse(file.bytes.toString("utf8"));
    validateStateAssertion(value, {
      subject_id: coverage?.subject_id,
      coverage_id: coverage?.id,
      state: coverage?.state,
    });
    if (
      value.focus_label &&
      !new Set([
        "1.14.41",
        "1.14.42",
        "1.14.43",
        "1.14.44",
        "1.14.45",
        "1.14.46",
        "1.14.47",
        "1.14.48",
        "1.14.49",
        "1.14.50",
        "1.14.51",
        "1.14.52",
        "1.14.53",
        "1.14.54",
        "1.14.55",
        "1.14.56",
        "1.14.57",
        "1.14.58",
        "1.14.59",
        "1.14.60",
        "1.14.61",
        "1.14.62",
        "1.14.63",
        "1.14.64",
        "1.14.65",
        "1.14.66",
        "1.14.67",
        "1.14.68",
        "1.14.69",
        "1.15.0",
        "1.15.1",
        "1.15.2",
        "1.16.0",
        "1.16.1",
        "1.16.2",
        "1.16.3",
        "1.16.4",
        "1.16.5",
        "1.16.6",
        "1.16.7",
        "1.16.8",
        "1.16.9",
        "1.16.10",
        "1.16.11",
        "1.16.12",
        "1.16.13",
        "1.16.14",
        "1.16.15",
        "1.16.16",
        "1.16.17",
        "1.16.18",
        "1.16.19",
        "1.16.20",
        "1.16.21",
        "1.16.22",
        "1.16.23",
        "1.16.24",
        "1.16.25",
        "1.16.26",
        "1.16.27",
        "1.16.28",
        "1.16.29",
        "1.16.30",
        "1.16.31",
      ]).has(manifest.observation.producer.version)
    )
      throw new Error("native file-label focus requires an explicitly supported producer");
    const expectedVisibleNodes =
      1 + value.all.filter((clause) => clause.expect.kind === "visible").length;
    validateAssertionVisibility(visibility, "capture manifest.page.state_assertion.visibility", [
      "state marker",
      ...value.all.flatMap((clause, index) =>
        clause.expect.kind === "visible" ? [`state assertion clause ${index + 1}`] : []
      ),
    ]);
    if (visibility.verified_nodes !== expectedVisibleNodes)
      throw new Error("state assertion visibility count does not match the assertion");
  } catch (error) {
    add(issues, `${label}.page.state_assertion`, `invalid declarative assertion: ${error.message}`);
  }
  return file;
}

function validateTrustedRawAudit(root, binding, kind, manifest, label, issues) {
  const file = readBoundFile(root, binding.path, `${label}.path`, issues, MAX_RAW_AUDIT_BYTES);
  if (!file) return null;
  if (file.sha256 !== binding.sha256)
    add(issues, `${label}.sha256`, "does not match raw audit bytes");
  let raw;
  try {
    raw = JSON.parse(file.bytes.toString("utf8"));
    normalizeAuditBytes(file.bytes, { path: file.relative, sha256: file.sha256 });
  } catch (error) {
    add(issues, label, `invalid normalized-audit source: ${error.message}`);
    return null;
  }
  if (
    raw.schema_version !== 1 ||
    raw.kind !== kind ||
    raw.subject_id !== manifest.subject_id ||
    raw.commit !== manifest.commit ||
    !isDeepStrictEqual(raw.capture_ids, [manifest.capture.id])
  )
    add(issues, label, "must identify the same kind, subject, commit, and single capture");
  return { file, raw };
}

function validateTrustedNetworkLedger(root, manifest, label, issues) {
  const binding = manifest.raw_evidence.network_ledger;
  const at = `${label}.raw_evidence.network_ledger`;
  const file = readBoundFile(root, binding.path, `${at}.path`, issues, MAX_JSON_BYTES);
  if (!file) return null;
  if (file.sha256 !== binding.sha256)
    add(issues, `${at}.sha256`, "does not match network ledger bytes");
  let ledger;
  try {
    ledger = JSON.parse(file.bytes.toString("utf8"));
  } catch (error) {
    add(issues, at, `invalid JSON: ${error.message}`);
    return null;
  }
  if (!object(ledger)) {
    add(issues, at, "must be an object");
    return null;
  }
  closed(
    ledger,
    [
      "schema_version",
      "policy",
      "allowed_origins",
      "observed_origins",
      "requests",
      "violations",
      "pending_at_capture",
    ],
    at,
    issues
  );
  if (ledger.schema_version !== 1 || ledger.policy !== "explicit-origin-allowlist")
    add(issues, at, "requires schema 1 and the explicit-origin-allowlist policy");
  const allowedOrigins = Array.isArray(ledger.allowed_origins)
    ? ledger.allowed_origins.slice(0, MAX_NETWORK_ORIGINS)
    : [];
  const observedOrigins = Array.isArray(ledger.observed_origins)
    ? ledger.observed_origins.slice(0, MAX_NETWORK_ORIGINS)
    : [];
  if (!boundedUniqueTextArray(ledger.allowed_origins, MAX_NETWORK_ORIGINS, false))
    add(issues, `${at}.allowed_origins`, "must be a bounded unique origin array");
  if (!boundedUniqueTextArray(ledger.observed_origins, MAX_NETWORK_ORIGINS, true))
    add(issues, `${at}.observed_origins`, "must be a bounded unique origin array");
  const requests = Array.isArray(ledger.requests)
    ? ledger.requests.slice(0, MAX_NETWORK_REQUESTS)
    : [];
  if (!Array.isArray(ledger.requests) || ledger.requests.length > MAX_NETWORK_REQUESTS)
    add(issues, `${at}.requests`, `must contain at most ${MAX_NETWORK_REQUESTS} requests`);
  let priorSequence = 0;
  for (const [index, request] of requests.entries()) {
    const requestAt = `${at}.requests[${index}]`;
    if (!object(request)) {
      add(issues, requestAt, "must be an object");
      continue;
    }
    closed(
      request,
      ["sequence", "method", "resource_type", "origin", "url_sha256"],
      requestAt,
      issues
    );
    if (!Number.isSafeInteger(request.sequence) || request.sequence <= priorSequence)
      add(issues, `${requestAt}.sequence`, "must increase monotonically");
    priorSequence = request.sequence;
    if (!boundedText(request.method, 20) || !boundedText(request.resource_type, 40))
      add(issues, requestAt, "requires bounded method and resource type");
    if (!boundedText(request.origin, 4096) || !sha256(request.url_sha256))
      add(issues, requestAt, "requires an origin and redacted URL SHA-256");
  }
  if (!Array.isArray(ledger.violations) || ledger.violations.length !== 0)
    add(issues, `${at}.violations`, "must be empty");
  const observed = uniqueSorted(requests.map((request) => request?.origin));
  if (!isDeepStrictEqual(observedOrigins, observed))
    add(issues, `${at}.observed_origins`, "must exactly equal the sorted request origins");
  const allowed = new Set(allowedOrigins);
  if (observed.some((origin) => !allowed.has(origin) && !new Set(["about:", "data:"]).has(origin)))
    add(issues, `${at}.observed_origins`, "contains an origin outside the explicit allowlist");
  return {
    file,
    ledger: {
      ...ledger,
      allowed_origins: allowedOrigins,
      observed_origins: observedOrigins,
      requests,
    },
  };
}

function validateTrustedPage(manifest, capture, route, coverage, label, issues) {
  const page = manifest.page;
  const subject = (route.subjects || []).find((item) => item.id === coverage?.subject_id);
  if (!subject || page.route_surface !== subject.surface)
    add(issues, `${label}.page.route_surface`, "must equal the routed subject surface");
  try {
    validateSurfacePattern(page.route_surface);
  } catch (error) {
    add(issues, `${label}.page.route_surface`, error.message);
  }
  for (const field of ["requested_url", "expected_url", "final_url"]) {
    try {
      validateUrlIdentity(page[field], `capture manifest.page.${field}`);
      if (!urlMatchesSurface(`${page[field].origin}${page[field].pathname}`, page.route_surface))
        add(issues, `${label}.page.${field}`, "path must match the routed subject surface");
    } catch (error) {
      add(issues, `${label}.page.${field}`, error.message);
    }
  }
  if (
    new Set(
      [page.requested_url, page.expected_url, page.final_url]
        .map((identity) => identity?.origin)
        .filter(Boolean)
    ).size !== 1
  )
    add(
      issues,
      `${label}.page.requested_url`,
      "requested, expected, and final URL origins must match"
    );
  if (!isDeepStrictEqual(page.final_url, page.expected_url))
    add(issues, `${label}.page.final_url`, "must equal the asserted expected URL");
  for (const field of ["target_id", "main_frame_id", "loader_id"])
    if (!boundedText(page[field], 500)) add(issues, `${label}.page.${field}`, "is required");
  const viewport = page.css_viewport;
  for (const field of [
    "inner_width",
    "inner_height",
    "client_width",
    "client_height",
    "scroll_width",
    "scroll_height",
  ])
    if (!positiveInt(viewport[field]))
      add(issues, `${label}.page.css_viewport.${field}`, "must be positive");
  if (
    viewport.inner_width !== capture.width ||
    viewport.inner_height !== capture.height ||
    viewport.client_width > viewport.inner_width ||
    viewport.client_height > viewport.inner_height ||
    viewport.scroll_width < viewport.client_width ||
    viewport.scroll_height < viewport.client_height ||
    viewport.device_scale_factor !== 1 ||
    !validViewportScroll(viewport) ||
    viewport.visual_scale !== 1 ||
    viewport.page_zoom !== 1
  )
    add(issues, `${label}.page.css_viewport`, "must exactly attest the routed CSS viewport");
}

function validateTrustedObservationIdentity(
  manifest,
  capture,
  route,
  routeFile,
  assertion,
  a11y,
  dom,
  network,
  runtime,
  label,
  issues
) {
  const observation = manifest.observation;
  if (
    observation.assurance_level !== TRUSTED_CAPTURE_ASSURANCE ||
    observation.producer.name !== TRUSTED_CAPTURE_PRODUCER ||
    (!currentNativeEvidenceVersion(observation.producer.version) &&
      !(
        (capture.active === false || runtime.frozenPredecessor === true) &&
        HISTORICAL_CAPTURE_PRODUCER_VERSIONS.has(observation.producer.version)
      ))
  )
    add(
      issues,
      label,
      "must identify the current or supported historical workflow-attested, non-cryptographic capture producer"
    );
  const browser = observation.browser;
  if (browser.engine !== "chromium" || !isDeepStrictEqual(browser.before, browser.after))
    add(issues, `${label}.browser`, "must attest one unchanged Chromium executable");
  for (const [side, identity] of Object.entries({ before: browser.before, after: browser.after })) {
    if (
      !text(identity.path) ||
      !path.isAbsolute(identity.path) ||
      !positiveInt(identity.bytes) ||
      !sha256(identity.sha256) ||
      !boundedText(identity.version, 500) ||
      !/(chrome|chromium|edge)/i.test(identity.version)
    )
      add(issues, `${label}.browser.${side}`, "has an invalid executable identity");
  }
  // Historical before evidence retains its capture-time identity after an installed-browser update.
  // Only explicitly inactive rows skip ambient executable checks; all bundle checks still apply.
  if (capture.active !== false && shouldVerifyCaptureBrowser(runtime.options))
    validateCurrentBrowserIdentity(browser.before, runtime.options, `${label}.browser`, issues);
  const source = observation.source;
  if (
    source.guard !== "clean-tracked-tree-before-and-after" ||
    !isDeepStrictEqual(source.before, source.after)
  )
    add(issues, `${label}.source`, "must attest one unchanged clean tracked tree");
  for (const [side, identity] of Object.entries({ before: source.before, after: source.after })) {
    if (
      identity.head !== route.source?.commit ||
      !sha(identity.tree) ||
      identity.tracked_status_sha256 !== EMPTY_SHA256 ||
      identity.clean !== true
    )
      add(issues, `${label}.source.${side}`, "must match the clean routed source identity");
  }
  if (runtime.currentSource && !isDeepStrictEqual(source.before, runtime.currentSource))
    add(
      issues,
      `${label}.source`,
      "does not match the current local Git HEAD and tree or clean tracked status identity"
    );
  const configuration = observation.configuration;
  if (
    !Number.isSafeInteger(configuration.readiness_timeout_ms) ||
    configuration.readiness_timeout_ms < 1000 ||
    configuration.readiness_timeout_ms > 30000 ||
    !Number.isSafeInteger(configuration.settle_ms) ||
    configuration.settle_ms < 100 ||
    configuration.settle_ms > 2000 ||
    configuration.browser_args_profile !== TRUSTED_CAPTURE_BROWSER_PROFILE ||
    configuration.acquisition !== TRUSTED_CAPTURE_ACQUISITION
  )
    add(issues, `${label}.configuration`, "contains an unsupported trusted capture configuration");
  const net = observation.network;
  try {
    validatePendingAtCapture(
      network?.ledger.pending_at_capture,
      network?.ledger.requests || [],
      manifest.coverage.state
    );
  } catch (error) {
    add(issues, `${label}.network.pending_at_capture`, error.message);
  }
  if (
    !network ||
    net.policy !== "explicit-origin-allowlist" ||
    !isDeepStrictEqual(net.allowed_origins, network.ledger.allowed_origins) ||
    !isDeepStrictEqual(net.observed_origins, network.ledger.observed_origins) ||
    net.request_count !== network.ledger.requests.length ||
    !isDeepStrictEqual(net.pending_at_capture, network.ledger.pending_at_capture) ||
    net.ledger_sha256 !== network.file.sha256 ||
    net.violations !== 0
  )
    add(issues, `${label}.network`, "must exactly summarize the bound violation-free ledger");
  try {
    const requestedOrigin = manifest.page.requested_url.origin;
    if (!net.allowed_origins.includes(requestedOrigin))
      add(issues, `${label}.network.allowed_origins`, "must include the requested page origin");
  } catch {
    // The URL-specific issue is reported by validateTrustedPage.
  }
  const invocation = {
    producer: { name: TRUSTED_CAPTURE_PRODUCER, version: observation.producer.version },
    route_sha256: routeFile.sha256,
    run_id: manifest.run_id,
    commit: manifest.commit,
    subject_id: manifest.subject_id,
    coverage: manifest.coverage,
    capture_id: manifest.capture.id,
    route_surface: manifest.page.route_surface,
    requested_url: manifest.page.requested_url,
    expected_url: manifest.page.expected_url,
    viewport: { width: manifest.capture.width, height: manifest.capture.height },
    assertion: {
      path: manifest.page.state_assertion.path,
      sha256: assertion?.sha256 || manifest.page.state_assertion.sha256,
    },
    allowed_origins: net.allowed_origins,
    readiness_timeout_ms: configuration.readiness_timeout_ms,
    settle_ms: configuration.settle_ms,
    browser_args_profile: configuration.browser_args_profile,
    acquisition: configuration.acquisition,
  };
  if (
    observation.invocation_configuration_sha256 !== digest(Buffer.from(JSON.stringify(invocation)))
  )
    add(issues, `${label}.invocation_configuration_sha256`, "does not match the bound invocation");
  const pageIdentity = {
    target_id: manifest.page.target_id,
    main_frame_id: manifest.page.main_frame_id,
    loader_id: manifest.page.loader_id,
    final_url: manifest.page.final_url,
    css_viewport: manifest.page.css_viewport,
  };
  const nativeObservations = {
    page: pageIdentity,
    assertion_visibility: manifest.page.state_assertion.visibility,
    accessibility: a11y?.raw.observations,
    dom: dom?.raw.observations,
  };
  if (
    !a11y ||
    !dom ||
    observation.stability.samples !== 2 ||
    observation.stability.native_observations_sha256 !==
      digest(Buffer.from(JSON.stringify(nativeObservations))) ||
    observation.stability.decoded_pixels_sha256 !== manifest.capture.pixel_sha256
  )
    add(
      issues,
      `${label}.stability`,
      "must bind two stable native observations and decoded pixels"
    );
}

function validateTrustedTimestamps(manifest, label, issues) {
  let previous = null;
  for (const field of ["started_at", "page_ready_at", "captured_at", "completed_at"]) {
    const timestamp = manifest.timestamps[field];
    if (
      !isRfc3339DateTime(timestamp) ||
      (previous !== null && compareRfc3339DateTimes(timestamp, previous) < 0)
    )
      add(issues, `${label}.timestamps`, "must contain ordered RFC 3339 timestamps");
    if (isRfc3339DateTime(timestamp)) previous = timestamp;
  }
  if (manifest.timestamps.captured_at !== manifest.capture.captured_at)
    add(issues, `${label}.timestamps.captured_at`, "must equal the capture timestamp");
}

function validateAuditEvidence(
  root,
  entry,
  route,
  captureRows,
  observationByCapture,
  label,
  issues,
  history,
  retainFailedAuditChecks,
  routePath
) {
  const startIssues = issues.length;
  const audit = readEvidenceJson(root, entry, label, issues);
  if (!audit) return null;
  if (Array.isArray(audit.capture_ids) && audit.capture_ids.length === 1) {
    const id = audit.capture_ids[0];
    const capture = captureRows.find((item) => item.id === id);
    const historical = history?.captures.get(id);
    if (capture?.active === false && historical) {
      route = historical.route;
      routePath = historical.routeFile.relative;
      retainFailedAuditChecks =
        ["failed", "blocked", "deferred"].includes(historical.outcome) &&
        Array.isArray(historical.captures.evidence) &&
        historical.captures.evidence.some((retained) => isDeepStrictEqual(retained, entry));
    }
  }
  try {
    assertAttemptArtifactPaths(routePath, audit.raw ? [audit.raw.path] : []);
  } catch (error) {
    add(issues, `${label}.raw`, error.message);
    return null;
  }
  const normalizedAuditRequired = route.schema_version === 2;
  const nativeAudit = audit.platform === "maestro-ios";
  closed(
    audit,
    [
      "schema_version",
      "subject_id",
      "commit",
      "capture_ids",
      ...(normalizedAuditRequired ? ["raw"] : []),
      "checks",
      "findings",
      ...(nativeAudit ? ["platform", "controls", "limitations", "native_scope"] : []),
    ],
    label,
    issues
  );
  if (
    audit.schema_version !== (normalizedAuditRequired ? 2 : 1) ||
    audit.subject_id !== entry.subject_id ||
    audit.commit !== route.source?.commit
  )
    add(issues, label, "audit schema, subject, and commit must match the route");
  const raw = normalizedAuditRequired
    ? validateNormalizedAudit(root, audit, entry, label, issues)
    : null;
  if (!nativeAudit) {
    const declaresNative = (audit.capture_ids || []).some((id) => {
      const capture = captureRows.find((item) => item.id === id);
      const coverage = route.coverage?.find((item) => item.id === capture?.coverage_id);
      return coverage?.native_controls !== undefined || coverage?.native_scope !== undefined;
    });
    if (declaresNative)
      add(issues, label, "coverage that declares native controls requires a native audit");
  }
  if (nativeAudit) {
    const subject = route.subjects?.find((item) => item.id === entry.subject_id);
    if (
      !normalizedAuditRequired ||
      route.mode !== "product-ui" ||
      subject?.platform !== "mobile" ||
      entry.kind !== "accessibility-tree" ||
      raw?.schema_version !== 2
    )
      add(
        issues,
        label,
        "native audit requires a schema-2 mobile product-ui accessibility capture"
      );
    const capture = captureRows.find((item) => item.id === audit.capture_ids?.[0]);
    const coverage = route.coverage?.find((item) => item.id === capture?.coverage_id);
    if (!coverage?.native_controls || !isDeepStrictEqual(coverage.native_controls, audit.controls))
      add(
        issues,
        `${label}.controls`,
        "must equal the native controls declared in cited route coverage"
      );
    if (!isDeepStrictEqual(coverage?.native_scope, audit.native_scope))
      add(
        issues,
        `${label}.native_scope`,
        "must equal the native scope declared in cited route coverage"
      );
    const viewport = raw?.observations?.viewport;
    if (
      capture?.kind !== "screenshot" ||
      !viewport ||
      viewport.width * viewport.scale !== capture.width ||
      viewport.height * viewport.scale !== capture.height
    )
      add(
        issues,
        `${label}.raw.observations.viewport`,
        "must match the cited native screenshot pixel dimensions"
      );
  }
  const subjectCoverage = new Set(
    (route.coverage || [])
      .filter((item) => item.subject_id === entry.subject_id)
      .map((item) => item.id)
  );
  const validCaptureIds = new Set(
    captureRows.filter((item) => subjectCoverage.has(item.coverage_id)).map((item) => item.id)
  );
  const activeCaptureIds = captureRows
    .filter((item) => item.active === true && subjectCoverage.has(item.coverage_id))
    .map((item) => item.id);
  if (
    !Array.isArray(audit.capture_ids) ||
    audit.capture_ids.length === 0 ||
    audit.capture_ids.some((id) => !validCaptureIds.has(id))
  )
    add(issues, `${label}.capture_ids`, "must cite captures for the same subject");
  else if (normalizedAuditRequired && route.mode === "product-ui") {
    if (audit.capture_ids.length !== 1)
      add(issues, `${label}.capture_ids`, "must cite exactly one capture for the subject");
    const trusted = observationByCapture.get(audit.capture_ids[0]);
    const rawKey = entry.kind === "accessibility-tree" ? "accessibility_tree" : "dom_audit";
    if (trusted && raw && !isDeepStrictEqual(audit.raw, trusted.manifest.raw_evidence[rawKey]))
      add(
        issues,
        `${label}.raw`,
        "must bind the raw observations from the trusted capture manifest"
      );
    if (entry.kind === "dom-audit" && raw) {
      const capture = captureRows.find((item) => item.id === audit.capture_ids[0]);
      if (capture?.kind !== "screenshot")
        add(issues, `${label}.capture_ids`, "DOM audit must cite an active screenshot");
      else if (raw.observations?.viewport?.inner_width !== capture.width)
        add(
          issues,
          `${label}.raw.observations.viewport.inner_width`,
          `must equal cited capture width ${capture.width}`
        );
    }
  } else if (activeCaptureIds.some((id) => !audit.capture_ids.includes(id)))
    add(issues, `${label}.capture_ids`, "must include every active capture for the subject");
  const requiredChecks =
    entry.kind === "accessibility-tree"
      ? nativeAudit
        ? nativeRequiredChecks(audit.native_scope)
        : ["landmarks", "names", "focus_order"]
      : [
          "overflow",
          "edge_alignment",
          "hierarchy",
          ...(normalizedAuditRequired ? ["consistency", "asymmetry"] : []),
        ];
  if (object(audit.checks)) closed(audit.checks, requiredChecks, `${label}.checks`, issues);
  if (
    !object(audit.checks) ||
    requiredChecks.some((name) =>
      retainFailedAuditChecks
        ? typeof audit.checks[name] !== "boolean"
        : audit.checks[name] !== true
    )
  )
    add(
      issues,
      `${label}.checks`,
      `requires ${retainFailedAuditChecks ? "boolean" : "passing"} ${requiredChecks.join(", ")}`
    );
  if (!Array.isArray(audit.findings)) add(issues, `${label}.findings`, "must be an array");
  if (nativeAudit && raw && issues.length === startIssues) {
    const capture = captureRows.find((item) => item.id === audit.capture_ids[0]);
    if (capture && path.dirname(capture.path) === path.dirname(audit.raw.path)) {
      // A second audit can never supply an unambiguous regional witness.
      const screens = activeReadCache.maestroScreens;
      screens.set(capture, screens.has(capture) ? null : maestroAppLabels(raw.observations));
    }
  }
  return audit;
}

function validateNormalizedAudit(root, audit, entry, label, issues) {
  if (!object(audit.raw)) {
    add(issues, `${label}.raw`, "requires a raw probe path and SHA-256");
    return null;
  }
  closed(audit.raw, ["path", "sha256"], `${label}.raw`, issues);
  if (!text(audit.raw.path) || !sha256(audit.raw.sha256)) {
    add(issues, `${label}.raw`, "requires a raw probe path and SHA-256");
    return null;
  }
  if (audit.raw.path === entry.path) {
    add(issues, `${label}.raw.path`, "must differ from the normalized audit path");
    return null;
  }
  const rawFile = readBoundFile(
    root,
    audit.raw.path,
    `${label}.raw.path`,
    issues,
    MAX_RAW_AUDIT_BYTES
  );
  if (!rawFile) return null;
  if (rawFile.sha256 !== audit.raw.sha256)
    add(issues, `${label}.raw.sha256`, "does not match raw probe bytes");
  let expected;
  try {
    expected = normalizeAuditBytes(rawFile.bytes, {
      path: rawFile.relative,
      sha256: rawFile.sha256,
    });
  } catch (error) {
    add(issues, `${label}.raw`, `cannot normalize raw probe: ${error.message}`);
    return null;
  }
  if (!isDeepStrictEqual(audit, expected))
    add(issues, label, "must exactly equal the deterministic normalization of the bound raw probe");
  try {
    return JSON.parse(rawFile.bytes.toString("utf8"));
  } catch {
    return null;
  }
}

function validateEvidence(
  root,
  evidence,
  route,
  captureRows,
  observationByCapture,
  issues,
  history,
  retainFailedAuditChecks,
  routePath
) {
  if (!Array.isArray(evidence)) return add(issues, "captures.evidence", "must be an array");
  const ids = new Set();
  const audits = [];
  for (const [index, item] of evidence.entries()) {
    const initialIssues = issues.length;
    const at = `captures.evidence[${index}]`;
    if (!object(item) || !slug(item.id) || ids.has(item.id))
      add(issues, `${at}.id`, "must be unique kebab-case");
    ids.add(item?.id);
    if (object(item)) closed(item, ["id", "subject_id", "kind", "path", "sha256"], at, issues);
    if (!(route.subjects || []).some((subject) => subject.id === item?.subject_id))
      add(issues, `${at}.subject_id`, "must reference a subject");
    if (!EVIDENCE_KINDS.has(item?.kind)) add(issues, `${at}.kind`, "is invalid");
    validateFileBinding(root, item, at, issues);
    if (["accessibility-tree", "dom-audit"].includes(item?.kind)) {
      const audit = validateAuditEvidence(
        root,
        item,
        route,
        captureRows,
        observationByCapture,
        at,
        issues,
        history,
        retainFailedAuditChecks,
        routePath
      );
      if (audit) {
        audits.push({ entry: item, audit });
        if (issues.length === initialIssues && audit.schema_version === 2) {
          for (const captureId of audit.capture_ids) {
            const observation = observationByCapture.get(captureId);
            if (!observation) continue;
            observation.normalizedAuditCounts ||= new Map();
            observation.normalizedAuditCounts.set(
              item.kind,
              (observation.normalizedAuditCounts.get(item.kind) || 0) + 1
            );
          }
        }
      }
    }
  }
  for (const subject of route.subjects || []) {
    const kinds = new Set(
      evidence.filter((item) => item.subject_id === subject.id).map((item) => item.kind)
    );
    if (subject.artifact?.format === "pdf") {
      validatePdfSubjectEvidence(
        root,
        subject,
        evidence,
        captureRows,
        observationByCapture,
        route,
        issues
      );
      continue;
    }
    if (kinds.has("pdf-document"))
      add(
        issues,
        `captures.evidence.${subject.id}`,
        "PDF observations cannot replace web, mobile, or HTML evidence"
      );
    if (!kinds.has("accessibility-tree"))
      add(issues, `captures.evidence.${subject.id}`, "requires accessibility-tree evidence");
    if (route.mode === "product-ui" && subject.platform === "web" && !kinds.has("dom-audit"))
      add(issues, `captures.evidence.${subject.id}`, "web UI requires dom-audit evidence");
    if (route.schema_version === 2 && route.mode === "product-ui") {
      const subjectCoverage = new Set(
        (route.coverage || [])
          .filter((item) => item.subject_id === subject.id)
          .map((item) => item.id)
      );
      const activeCaptures = captureRows.filter(
        (item) => item.active === true && subjectCoverage.has(item.coverage_id)
      );
      const requiredKinds =
        subject.platform === "web" ? ["accessibility-tree", "dom-audit"] : ["accessibility-tree"];
      for (const capture of activeCaptures)
        for (const kind of requiredKinds) {
          const count = audits.filter(
            ({ entry, audit }) =>
              entry.subject_id === subject.id &&
              entry.kind === kind &&
              audit.capture_ids?.includes(capture.id)
          ).length;
          if (count !== 1)
            add(
              issues,
              `captures.evidence.${subject.id}`,
              `${kind} must cover active capture ${capture.id} exactly once`
            );
        }
    }
    if (route.mode === "pm-artifact") {
      for (const kind of ["artifact-structural", "artifact-render"])
        if (!kinds.has(kind))
          add(issues, `captures.evidence.${subject.id}`, `requires ${kind} evidence`);
      validateArtifactSubject(root, subject, evidence, route, captureRows, issues);
    }
  }
}

function validatePdfSubjectEvidence(
  root,
  subject,
  evidence,
  captures,
  observations,
  route,
  issues
) {
  const counts = new Map();
  const rows = evidence.filter((entry) => entry.subject_id === subject.id);
  for (const entry of rows) {
    if (entry.kind !== "pdf-document") {
      add(
        issues,
        `captures.evidence.${entry.id}`,
        "direct PDF subjects require PDF document evidence, not HTML or browser audits"
      );
      continue;
    }
    const audit = readEvidenceJson(root, entry, `captures.evidence.${entry.id}`, issues);
    try {
      if (!Array.isArray(audit?.capture_ids) || audit.capture_ids.length !== 1)
        throw new Error("PDF audit must bind exactly one complete document capture");
      const id = audit.capture_ids[0];
      const loaded = observations.get(id)?.pdf;
      if (!loaded || loaded.manifest.subject_id !== subject.id)
        throw new Error("PDF audit has no verified capture for its subject");
      if (!isDeepStrictEqual(audit, normalizePdfAudit(loaded.manifest, loaded.raw)))
        throw new Error(
          "PDF audit differs from deterministic normalization of its verified original document"
        );
      counts.set(id, (counts.get(id) || 0) + 1);
    } catch (error) {
      add(issues, `captures.evidence.${entry.id}`, error.message);
    }
  }
  const coverageIds = new Set(
    route.coverage.filter((row) => row.subject_id === subject.id).map((row) => row.id)
  );
  for (const capture of captures.filter(
    (row) => row.active === true && coverageIds.has(row.coverage_id)
  ))
    if (counts.get(capture.id) !== 1)
      add(
        issues,
        `captures.evidence.${subject.id}`,
        `PDF document audit must cover active capture ${capture.id} exactly once`
      );
}

function validateArtifactSubject(root, subject, evidence, route, captureRows, issues) {
  const at = `route.subjects.${subject.id}.artifact`;
  if (!object(subject.artifact) || !["proposal", "rfc", "report"].includes(subject.artifact.kind)) {
    add(issues, at, "requires path, SHA-256, and proposal/rfc/report kind");
    return;
  }
  validateFileBinding(root, subject.artifact, at, issues);
  const artifactFile = readBoundFile(root, subject.artifact.path, `${at}.path`, []);
  if (!artifactFile) return;
  const inspected = inspectHtmlArtifact(artifactFile.bytes, {
    expectedKind: subject.artifact.kind,
  });
  for (const item of inspected.issues || []) add(issues, `${at}${item.path || ""}`, item.message);

  const structuralEntry = evidence.find(
    (item) => item.subject_id === subject.id && item.kind === "artifact-structural"
  );
  const renderEntry = evidence.find(
    (item) => item.subject_id === subject.id && item.kind === "artifact-render"
  );
  const structural = readEvidenceJson(root, structuralEntry, `${at}.structural`, issues);
  const render = readEvidenceJson(root, renderEntry, `${at}.render`, issues);
  if (
    structural &&
    (structural.schema_version !== 1 ||
      structural.artifact?.sha256 !== `sha256:${artifactFile.sha256}` ||
      realPathMaybe(structural.artifact?.path) !== artifactFile.path ||
      !object(structural.checks) ||
      Object.values(structural.checks).some((value) => value !== true))
  ) {
    add(
      issues,
      `${at}.structural`,
      "must be a passing structural manifest for the exact HTML bytes"
    );
  }
  if (render) {
    if (!isRfc3339DateTime(render.checked_at))
      add(issues, `${at}.render.checked_at`, "must be RFC 3339");
    const renderSource = readBoundFile(
      root,
      render.source?.path,
      `${at}.render.source.path`,
      issues
    );
    if (
      !renderSource ||
      renderSource.path !== artifactFile.path ||
      render.source?.sha256 !== `sha256:${artifactFile.sha256}`
    )
      add(issues, `${at}.render.source`, "must bind the exact HTML bytes");
    const viewports = new Set((render.captures || []).map((item) => item.name));
    for (const viewport of ARTIFACT_VIEWPORT_NAMES)
      if (!viewports.has(viewport)) add(issues, `${at}.render.captures`, `missing ${viewport}`);
    if (viewports.size !== (render.captures || []).length)
      add(issues, `${at}.render.captures`, "viewport names must be unique");
    const renderedPaths = new Set();
    for (const expected of ARTIFACT_VIEWPORTS) {
      const item = (render.captures || []).find((candidate) => candidate.name === expected.name);
      if (!item) continue;
      if (item.width !== expected.width || item.height !== expected.height)
        add(issues, `${at}.render.${expected.name}`, "viewport dimensions are noncanonical");
      validateRenderedPng(
        root,
        item,
        expected.width,
        expected.height,
        `${at}.render.${expected.name}`,
        renderedPaths,
        issues
      );
      if (
        !object(item.full_page) ||
        item.full_page.width !== expected.width ||
        item.full_page.height < expected.height
      )
        add(
          issues,
          `${at}.render.${expected.name}.full_page`,
          "requires canonical-width full-page metadata"
        );
      else
        validateRenderedPng(
          root,
          item.full_page,
          expected.width,
          item.full_page.height,
          `${at}.render.${expected.name}.full_page`,
          renderedPaths,
          issues
        );
      try {
        validateMetrics(item.metrics, expected);
      } catch (error) {
        add(issues, `${at}.render.${expected.name}.metrics`, error.message);
      }
    }
    if (
      !text(render.print?.path) ||
      !/^sha256:[a-f0-9]{64}$/.test(render.print?.sha256 || "") ||
      !positiveInt(render.print?.bytes) ||
      !positiveInt(render.print?.pages)
    )
      add(issues, `${at}.render.print`, "requires a non-empty hash-bound PDF");
    else {
      const printFile = readBoundFile(root, render.print.path, `${at}.render.print.path`, issues);
      if (
        printFile &&
        (render.print.sha256 !== `sha256:${printFile.sha256}` ||
          render.print.bytes !== printFile.bytes.length)
      )
        add(issues, `${at}.render.print`, "print hash and byte count must match the PDF");
    }
    const renderedByViewport = new Map();
    for (const item of render.captures || []) {
      const files = new Set();
      if (item.path && item.sha256) {
        const file = readBoundFile(root, item.path, `${at}.render.${item.name}.path`, []);
        if (file) files.add(`${file.path}|${item.sha256}`);
      }
      if (item.full_page?.path && item.full_page?.sha256) {
        const file = readBoundFile(
          root,
          item.full_page.path,
          `${at}.render.${item.name}.full_page.path`,
          []
        );
        if (file) files.add(`${file.path}|${item.full_page.sha256}`);
      }
      renderedByViewport.set(item.name, files);
    }
    const subjectCoverage = new Map(
      (route.coverage || [])
        .filter((item) => item.subject_id === subject.id && item.required)
        .map((item) => [item.id, item])
    );
    for (const capture of captureRows.filter(
      (item) => item.active === true && subjectCoverage.has(item.coverage_id)
    )) {
      const file = readBoundFile(root, capture.path, `${at}.capture.${capture.id}`, []);
      const coverage = subjectCoverage.get(capture.coverage_id);
      const renderedFiles =
        coverage.viewport === "print"
          ? (() => {
              const printFile = readBoundFile(
                root,
                render.print?.path,
                `${at}.render.print.path`,
                []
              );
              return new Set(printFile ? [`${printFile.path}|${render.print?.sha256}`] : []);
            })()
          : renderedByViewport.get(coverage.viewport) || new Set();
      if (capture.kind === "screenshot" && capture.full_page !== true)
        add(
          issues,
          `${at}.capture.${capture.id}`,
          "artifact screenshots must be full-page captures"
        );
      if (file && !renderedFiles.has(`${file.path}|sha256:${file.sha256}`))
        add(issues, `${at}.capture.${capture.id}`, "is not bound by the artifact render manifest");
    }
  }
}

function validateRenderedPng(root, item, width, height, label, seen, issues) {
  if (!object(item) || !text(item.path) || !/^sha256:[a-f0-9]{64}$/.test(item.sha256 || "")) {
    add(issues, label, "requires a hash-bound PNG");
    return;
  }
  const file = readBoundFile(root, item.path, `${label}.path`, issues);
  if (!file) return;
  if (seen.has(file.path)) add(issues, label, "render files must be distinct");
  seen.add(file.path);
  if (item.sha256 !== `sha256:${file.sha256}` || item.bytes !== file.bytes.length)
    add(issues, label, "render hash and byte count must match the file");
  try {
    const dimensions = inspectMediaOnce(file, "png", inspectPngVisualBytes);
    if (dimensions.width !== width || dimensions.height !== height)
      add(issues, label, `render dimensions must equal ${width}x${height}`);
  } catch (error) {
    add(issues, label, error.message);
  }
}

function readEvidenceJson(root, entry, label, issues) {
  if (!entry) return null;
  const file = readBoundFile(root, entry.path, `${label}.path`, issues);
  if (!file) return null;
  if (file.bytes.length > MAX_JSON_BYTES) {
    add(issues, label, `JSON exceeds ${MAX_JSON_BYTES} bytes`);
    return null;
  }
  try {
    return JSON.parse(file.bytes.toString("utf8"));
  } catch (error) {
    add(issues, label, `invalid JSON: ${error.message}`);
    return null;
  }
}

function validateReport(
  root,
  report,
  route,
  captures,
  routeFile,
  capturesFile,
  reviewsFile,
  reportFile,
  options,
  issues
) {
  if (!object(report)) return add(issues, "report", "must be an object");
  closed(
    report,
    [
      "schema_version",
      "run_id",
      "mode",
      "commit",
      "route",
      "captures",
      ...(report.schema_version === 2 ? ["reviews"] : []),
      ...(report.schema_version === 2 ? ["review_assurance"] : []),
      "outcome",
      "reason",
      "authority",
      "rounds",
      "coverage",
      "scores",
      "findings",
      ...(report.schema_version === 2 ? ["reconciliation"] : []),
      "top_issue",
      "next_action",
      "human_report",
      "checked_at",
    ],
    "report",
    issues
  );
  for (const [name, binding] of [
    ["route", report.route],
    ["captures", report.captures],
    ...(report.schema_version === 2 ? [["reviews", report.reviews]] : []),
  ])
    if (object(binding)) closed(binding, ["path", "sha256"], `report.${name}`, issues);
  if (object(report.coverage))
    closed(report.coverage, ["required", "captured", "percent"], "report.coverage", issues);
  if (object(report.human_report))
    closed(report.human_report, ["path"], "report.human_report", issues);
  if (object(report.authority))
    closed(report.authority, ["approver", "decision"], "report.authority", issues);
  if (![1, 2].includes(report.schema_version))
    add(issues, "report.schema_version", "must equal 1 or 2");
  if (!isRfc3339DateTime(report.checked_at)) add(issues, "report.checked_at", "must be RFC 3339");
  if (
    report.run_id !== route.run_id ||
    report.mode !== route.mode ||
    report.commit !== route.source?.commit
  )
    add(issues, "report", "run_id, mode, and commit must match route");
  try {
    assertAttemptArtifactPaths(
      routeFile.relative,
      [capturesFile.relative, reportFile.relative, report.reviews?.path, report.human_report?.path],
      { runId: route.run_id, round: report.rounds }
    );
  } catch (error) {
    add(issues, "report.attempt", error.message);
  }
  validateBinding(report.route, routeFile, "report.route", issues);
  validateBinding(report.captures, capturesFile, "report.captures", issues);
  let reviewState = null;
  if (report.schema_version === 2) {
    if (report.review_assurance !== REVIEW_ASSURANCE)
      add(
        issues,
        "report.review_assurance",
        `must equal ${REVIEW_ASSURANCE}; reviewer independence is workflow-attested, not cryptographically proven`
      );
    if (!reviewsFile) add(issues, "report.reviews", "requires a readable reviews.json binding");
    else {
      validateBinding(report.reviews, reviewsFile, "report.reviews", issues);
      reviewState = validateReviews(
        root,
        reviewsFile.value,
        route,
        captures,
        routeFile,
        capturesFile,
        report,
        issues,
        options.designHistory,
        options.frozenPredecessor ||
          (report.outcome === "passed" &&
            reportFile.relative === options.retainedReviewReport?.path &&
            reportFile.sha256 === options.retainedReviewReport?.sha256)
      );
    }
  }
  if (!OUTCOMES.has(report.outcome)) add(issues, "report.outcome", "is invalid");
  if (!text(report.next_action)) add(issues, "report.next_action", "is required");
  const expectedTopIssue = deriveTopIssue(report);
  if (report.top_issue !== expectedTopIssue)
    add(issues, "report.top_issue", `must equal ${expectedTopIssue}`);
  if (!Number.isInteger(report.rounds) || report.rounds < 1 || report.rounds > MAX_RECOVERY_ROUNDS)
    add(
      issues,
      "report.rounds",
      `must be 1 through ${MAX_RECOVERY_ROUNDS} within the retained lineage resource budget`
    );
  if ((captures.captures || []).some((item) => item.round > report.rounds))
    add(issues, "report.rounds", "must include every recorded capture round");
  validateScores(root, report.scores, route, captures, issues);
  validateFindings(
    root,
    report.findings,
    route,
    captures,
    report.outcome,
    issues,
    options.nativeObservations
  );
  if (report.schema_version === 2 && reviewState) {
    validateReconciliation(report, route, captures, reviewState, issues);
    validateSourceBlockingOutcome(report, reviewState, issues);
  }
  const required = (route.coverage || []).filter((item) => item.required).length;
  const captured = new Set(
    (captures.captures || []).filter((item) => item.active === true).map((item) => item.coverage_id)
  );
  const completed = (route.coverage || []).filter(
    (item) => item.required && captured.has(item.id)
  ).length;
  if (
    !object(report.coverage) ||
    report.coverage.required !== required ||
    report.coverage.captured !== completed
  )
    add(issues, "report.coverage", "must exactly account for required and captured coverage");
  const expectedPercent = required === 0 ? 0 : Math.round((completed / required) * 100);
  if (report.coverage?.percent !== expectedPercent)
    add(issues, "report.coverage.percent", `must equal ${expectedPercent}`);
  if (report.outcome === "passed" && expectedPercent !== 100)
    add(issues, "report.outcome", "passed requires 100% applicable coverage");
  if (["blocked", "deferred"].includes(report.outcome) && !text(report.reason))
    add(issues, "report.reason", `${report.outcome} requires a concrete reason`);
  const unresolvedBlocking = (report.findings || []).some(
    (finding) =>
      finding.owner === "design-critique" &&
      ["P0", "P1"].includes(finding.priority) &&
      ["open", "deferred"].includes(finding.status)
  );
  if (report.outcome === "failed" && !unresolvedBlocking && !text(report.reason))
    add(
      issues,
      "report.reason",
      "failed requires an unresolved Design Critique P0/P1 or a concrete reason"
    );
  if (
    report.outcome === "deferred" &&
    (!object(report.authority) ||
      !text(report.authority.approver) ||
      !text(report.authority.decision))
  )
    add(issues, "report.authority", "deferred requires approver and decision");
  validateHumanReport(
    root,
    report.human_report,
    report,
    reportFile,
    capturesFile,
    reviewsFile,
    reviewState,
    options,
    issues
  );
}

function validateDesignRecovery(root, row, at, reviews, report, issues) {
  if (reviews.recovery_policy !== RECOVERY_POLICY || row.round === 1)
    add(
      issues,
      `${at}.recovery`,
      "requires scoped recovery policy and a retained predecessor round"
    );
  const binding = row.previous_report;
  if (!object(binding) || !sha256(binding.sha256) || !text(binding.path)) {
    add(
      issues,
      `${at}.previous_report`,
      "requires the immutable immediately preceding non-passing report binding"
    );
    return;
  }
  closed(binding, ["path", "sha256"], `${at}.previous_report`, issues);
  const prior = readJsonFile(root, binding.path, `${at}.previous_report`, issues);
  if (!prior) return;
  validateBinding(binding, prior, `${at}.previous_report`, issues);
  if (
    prior.value.run_id !== report.run_id ||
    prior.value.rounds !== row.round - 1 ||
    prior.value.outcome === "passed"
  ) {
    add(
      issues,
      `${at}.previous_report`,
      "must retain the immediately preceding non-passing report in the same run"
    );
    return;
  }
  const priorReviews = readJsonFile(
    root,
    prior.value.reviews?.path,
    `${at}.previous_report.reviews`,
    issues
  );
  const priorCaptures = readJsonFile(
    root,
    prior.value.captures?.path,
    `${at}.previous_report.captures`,
    issues
  );
  if (!priorReviews || !priorCaptures) return;
  validateBinding(prior.value.reviews, priorReviews, `${at}.previous_report.reviews`, issues);
  validateBinding(prior.value.captures, priorCaptures, `${at}.previous_report.captures`, issues);
  const prefix = reviews.rounds.slice(0, row.round - 1);
  if (!isDeepStrictEqual(prefix, priorReviews.value.rounds))
    add(
      issues,
      `${at}.previous_report.reviews`,
      "must preserve every predecessor reviewer row exactly; no reset or rewritten failure history"
    );
  const previous = priorReviews.value.rounds?.at(-1);
  const previousDecisionRequired =
    prior.value.outcome === "deferred" || recoveryRequiresAuthority(previous?.recovery);
  if (Object.hasOwn(row, "recovery") || previousDecisionRequired)
    issues.push(
      ...validateScopedRecovery(row.recovery, {
        path: `${at}.recovery`,
        evidenceIds: [
          ...(priorCaptures.value.captures || []).map((capture) => capture.id),
          ...(prior.value.findings || []).map((finding) => finding.id),
          ...(previous?.reviews || []).map((review) => review.review_id),
        ],
        previousRecovery: previous?.recovery,
        previousDecisionRequired,
      })
    );
  if (
    row.round === report.rounds &&
    recoveryRequiresDecision(row.recovery) &&
    report.outcome !== "blocked"
  )
    add(
      issues,
      `${at}.recovery`,
      "a genuine dependency/product/scope-risk decision requires a blocked outcome"
    );
  // Recursing only from the latest row proves the complete immutable chain
  // without rechecking every embedded prefix exponentially.
  if (row.round === report.rounds) {
    const priorRoute = readJsonFile(
      root,
      prior.value.route?.path,
      `${at}.previous_report.route`,
      issues
    );
    if (!priorRoute) return;
    validateBinding(prior.value.route, priorRoute, `${at}.previous_report.route`, issues);
    const checked = checkDesignCritiqueUncached(
      {
        root,
        routePath: prior.value.route.path,
        capturesPath: prior.value.captures.path,
        reportPath: binding.path,
        verifyGit: false,
        verifyBrowser: false,
        commit: prior.value.commit,
        baseRef: priorRoute.value.source?.base_ref,
        baseCommit: priorRoute.value.source?.base_commit,
      },
      true
    );
    if (!checked.ok)
      add(
        issues,
        `${at}.previous_report`,
        `must be a checked frozen report: ${checked.issues
          .slice(0, 10)
          .map((issue) => `${issue.path} ${issue.message}`)
          .join("; ")}`
      );
  }
}

function validateReviews(
  root,
  reviews,
  route,
  captures,
  routeFile,
  capturesFile,
  report,
  issues,
  history,
  frozenPredecessor
) {
  const state = {
    reviews: new Map(),
    findings: new Map(),
    reconciledFinalBySource: new Map(),
    finalPrimaryScores: null,
    rows: [],
  };
  if (!object(reviews)) {
    add(issues, "reviews", "must be an object");
    return state;
  }
  closed(
    reviews,
    [
      "schema_version",
      "run_id",
      "mode",
      "commit",
      "route",
      "captures",
      "assurance",
      "rounds",
      "checked_at",
      "recovery_policy",
    ],
    "reviews",
    issues
  );
  if (reviews.schema_version !== 1) add(issues, "reviews.schema_version", "must equal 1");
  if (reviews.recovery_policy !== undefined && reviews.recovery_policy !== RECOVERY_POLICY)
    add(issues, "reviews.recovery_policy", `must equal ${RECOVERY_POLICY}`);
  if (report.rounds > 2 && reviews.recovery_policy !== RECOVERY_POLICY)
    add(
      issues,
      "reviews.recovery_policy",
      "continuation beyond two rounds requires scoped recovery policy"
    );
  if (reviews.assurance !== REVIEW_ASSURANCE)
    add(
      issues,
      "reviews.assurance",
      `must equal ${REVIEW_ASSURANCE}; reviewer independence is workflow-attested, not cryptographically proven`
    );
  if (
    reviews.run_id !== route.run_id ||
    reviews.mode !== route.mode ||
    reviews.commit !== route.source?.commit
  )
    add(issues, "reviews", "run_id, mode, and commit must match the route");
  for (const [name, binding] of [
    ["route", reviews.route],
    ["captures", reviews.captures],
  ])
    if (object(binding)) closed(binding, ["path", "sha256"], `reviews.${name}`, issues);
  validateBinding(reviews.route, routeFile, "reviews.route", issues);
  validateBinding(reviews.captures, capturesFile, "reviews.captures", issues);
  if (!isRfc3339DateTime(reviews.checked_at)) add(issues, "reviews.checked_at", "must be RFC 3339");
  if (
    isRfc3339DateTime(reviews.checked_at) &&
    isRfc3339DateTime(report.checked_at) &&
    compareRfc3339DateTimes(reviews.checked_at, report.checked_at) > 0
  )
    add(issues, "reviews.checked_at", "must not be later than report.checked_at");
  if (!Array.isArray(reviews.rounds)) {
    add(issues, "reviews.rounds", "must be an array");
    return state;
  }
  if (reviews.rounds.length !== report.rounds)
    add(issues, "reviews.rounds", "must contain exactly one entry per report round");
  if (reviews.rounds.length > MAX_RECOVERY_ROUNDS)
    add(
      issues,
      "reviews.rounds",
      `retained lineage exceeds the ${MAX_RECOVERY_ROUNDS}-round resource budget`
    );

  const captureById = new Map((captures.captures || []).map((item) => [item.id, item]));
  const evidenceById = new Map((captures.evidence || []).map((item) => [item.id, item]));
  const coverageById = new Map((route.coverage || []).map((item) => [item.id, item]));
  const expectedRounds = new Set(
    Array.from(
      {
        length:
          Number.isInteger(report.rounds) && report.rounds <= MAX_RECOVERY_ROUNDS
            ? report.rounds
            : 0,
      },
      (_, index) => index + 1
    )
  );
  const seenRounds = new Set();
  const seenReviewIds = new Set();
  const seenContextIds = new Set();
  const seenInvocationIds = new Set();

  for (const [roundIndex, roundRow] of reviews.rounds.slice(0, MAX_RECOVERY_ROUNDS).entries()) {
    const roundAt = `reviews.rounds[${roundIndex}]`;
    if (!object(roundRow)) {
      add(issues, roundAt, "must be an object");
      continue;
    }
    closed(roundRow, ["round", "reviews", "recovery", "previous_report"], roundAt, issues);
    if (roundRow.round > 2 && !object(roundRow.recovery))
      add(
        issues,
        `${roundAt}.recovery`,
        "diagnosis is required before continuing unresolved Design Critique beyond two rounds"
      );
    if (Object.hasOwn(roundRow, "recovery") || Object.hasOwn(roundRow, "previous_report"))
      validateDesignRecovery(root, roundRow, roundAt, reviews, report, issues);
    if (!expectedRounds.has(roundRow.round) || seenRounds.has(roundRow.round))
      add(issues, `${roundAt}.round`, "must be a unique consecutive report round");
    seenRounds.add(roundRow.round);
    if (!Array.isArray(roundRow.reviews) || roundRow.reviews.length !== 2) {
      add(issues, `${roundAt}.reviews`, "must contain exactly Primary and Fresh Eyes");
      continue;
    }
    const pair = [];
    const historical = roundRow.round < report.rounds ? history?.rounds.get(roundRow.round) : null;
    const roundRoute = historical?.route || route;
    const roundRouteFile = historical?.routeFile || routeFile;
    const roundCaptures = historical?.captures || captures;
    for (const [reviewIndex, review] of roundRow.reviews.entries()) {
      const at = `${roundAt}.reviews[${reviewIndex}]`;
      if (!object(review)) {
        add(issues, at, "must be an object");
        continue;
      }
      closed(review, ["review_id", "perspective", "input", "execution", "result"], at, issues);
      if (!reviewId(review.review_id) || seenReviewIds.has(review.review_id))
        add(issues, `${at}.review_id`, "must be a unique bounded review identity");
      seenReviewIds.add(review.review_id);
      if (!REVIEW_PERSPECTIVES.has(review.perspective))
        add(issues, `${at}.perspective`, "must be primary or fresh-eyes");
      const inputState = validateReviewInput(
        root,
        review.input,
        review.perspective,
        roundRow.round,
        roundRoute,
        roundRouteFile,
        roundCaptures,
        captureById,
        evidenceById,
        at,
        issues,
        frozenPredecessor === true ||
          historical?.reviews?.rounds?.some(
            (row) =>
              row.round === roundRow.round &&
              row.reviews?.some((retained) => isDeepStrictEqual(retained, review))
          ) === true
      );
      try {
        assertAttemptArtifactPaths(roundRouteFile.relative, [review.execution?.receipt?.path], {
          runId: roundRoute.run_id,
          round: roundRow.round,
        });
      } catch (error) {
        add(issues, `${at}.execution.receipt`, error.message);
      }
      const executionState = validateReviewExecution(
        root,
        review,
        inputState,
        review.execution,
        reviews.checked_at,
        seenContextIds,
        seenInvocationIds,
        at,
        issues
      );
      const resultState = validateReviewResult(
        review,
        inputState,
        roundRoute,
        captureById,
        evidenceById,
        at,
        issues
      );
      if (Object.hasOwn(review.execution || {}, "correction"))
        validateReviewCorrection(
          root,
          review,
          roundRoute,
          roundCaptures,
          at,
          issues,
          roundRouteFile.relative
        );
      const row = {
        review,
        round: roundRow.round,
        inputState,
        executionState,
        resultState,
        resultSha256: digest(Buffer.from(canonicalJson(review.result ?? null))),
      };
      pair.push(row);
      state.rows.push(row);
      state.reviews.set(review.review_id, row);
      for (const finding of resultState.findings)
        state.findings.set(`${review.review_id}:${finding.id}`, {
          review_id: review.review_id,
          perspective: review.perspective,
          round: roundRow.round,
          finding,
        });
    }
    validateReviewPair(pair, roundRow.round, report.rounds, captures, coverageById, issues);
    const primary = pair.find((item) => item.review.perspective === "primary");
    if (roundRow.round === report.rounds && primary)
      state.finalPrimaryScores = primary.review.result?.scores || null;
  }
  for (const expected of expectedRounds)
    if (!seenRounds.has(expected)) add(issues, "reviews.rounds", `missing round ${expected}`);
  validatePriorFindingRefs(state, issues);
  validateReviewRoundChronology(state, captures, report.rounds, issues);
  if (!isDeepStrictEqual(report.scores, state.finalPrimaryScores))
    add(issues, "report.scores", "must exactly equal the final-round Primary scores");
  return state;
}

function validateReviewInput(
  root,
  input,
  perspective,
  round,
  route,
  routeFile,
  captures,
  captureById,
  evidenceById,
  at,
  issues,
  frozenPrompt = false
) {
  const label = `${at}.input`;
  const state = {
    captureIds: [],
    evidenceIds: [],
    priorFindingRefs: [],
    payloadSha256: "",
    contextBinding: null,
    contextCreatedAt: null,
    captureManifestBinding: null,
    captureManifestCreatedAt: null,
    priorFindingsBinding: null,
    priorFindingsCreatedAt: null,
    priorFindings: new Map(),
  };
  if (!object(input)) {
    add(issues, label, "must be an object");
    return state;
  }
  try {
    assertAttemptArtifactPaths(
      routeFile.relative,
      [input.context_source?.path, input.capture_manifest?.path],
      { runId: route.run_id, round }
    );
  } catch (error) {
    add(issues, `${label}.attempt`, error.message);
  }
  const common = [
    "prompt_profile",
    "prompt_sha256",
    "context_source",
    "capture_manifest",
    "capture_ids",
    "payload_sha256",
  ];
  closed(
    input,
    perspective === "primary"
      ? [
          ...common,
          "acceptance_criteria",
          "evidence_ids",
          "prior_finding_refs",
          "prior_findings_source",
        ]
      : common,
    label,
    issues
  );
  const prompt = REVIEW_PROMPTS[perspective];
  if (!prompt || input.prompt_profile !== prompt.profile)
    add(issues, `${label}.prompt_profile`, `must equal ${prompt?.profile || "a known profile"}`);
  else {
    const expectedHash = digest(Buffer.from(designReviewInstructions(perspective)));
    const containsPdf =
      Array.isArray(input.capture_ids) &&
      input.capture_ids.some((id) => {
        const capture = captureById.get(id);
        const coverage = route.coverage.find((row) => row.id === capture?.coverage_id);
        return route.subjects.some(
          (subject) => subject.id === coverage?.subject_id && subject.artifact?.format === "pdf"
        );
      });
    const compatibleLegacy =
      frozenPrompt &&
      perspective === "primary" &&
      input.prompt_sha256 === PRE_PDF_PRIMARY_PROMPT &&
      !containsPdf;
    const retained =
      frozenPrompt && PRIOR_REVIEW_PROMPTS[perspective].includes(input.prompt_sha256);
    if (input.prompt_sha256 !== expectedHash && !compatibleLegacy && !retained)
      add(issues, `${label}.prompt_sha256`, "must bind the exact reviewer instruction bytes");
  }
  const contextState = validateReviewContextSource(
    root,
    input.context_source,
    route,
    routeFile,
    `${label}.context_source`,
    issues
  );
  state.contextBinding = contextState.binding;
  state.contextCreatedAt = contextState.createdAt;
  if (!uniqueTextArray(input.capture_ids, 200))
    add(issues, `${label}.capture_ids`, "must be a non-empty unique bounded array");
  else {
    state.captureIds = input.capture_ids;
    for (const id of input.capture_ids)
      if (!captureById.has(id)) add(issues, `${label}.capture_ids`, `unknown capture ${id}`);
  }
  const captureManifestState = validateReviewCaptureManifest(
    root,
    input.capture_manifest,
    state.captureIds,
    round,
    route,
    routeFile,
    captureById,
    `${label}.capture_manifest`,
    issues
  );
  state.captureManifestBinding = captureManifestState.binding;
  state.captureManifestCreatedAt = captureManifestState.createdAt;
  if (perspective === "primary") {
    if (
      !Array.isArray(input.acceptance_criteria) ||
      input.acceptance_criteria.length === 0 ||
      input.acceptance_criteria.length > 50 ||
      input.acceptance_criteria.some((item) => !boundedText(item, 2_000))
    )
      add(issues, `${label}.acceptance_criteria`, "must contain bounded acceptance criteria");
    if (!uniqueTextArray(input.evidence_ids, 400))
      add(issues, `${label}.evidence_ids`, "must be a non-empty unique bounded array");
    else {
      state.evidenceIds = input.evidence_ids;
      for (const id of input.evidence_ids)
        if (!evidenceById.has(id)) add(issues, `${label}.evidence_ids`, `unknown evidence ${id}`);
    }
    if (!Array.isArray(input.prior_finding_refs) || input.prior_finding_refs.length > 100)
      add(issues, `${label}.prior_finding_refs`, "must be a bounded array");
    else {
      state.priorFindingRefs = input.prior_finding_refs;
      for (const [index, ref] of input.prior_finding_refs.entries()) {
        const refAt = `${label}.prior_finding_refs[${index}]`;
        if (!object(ref)) add(issues, refAt, "must be an object");
        else {
          closed(ref, ["review_id", "finding_id"], refAt, issues);
          if (!text(ref.review_id) || !text(ref.finding_id))
            add(issues, refAt, "requires review_id and finding_id");
        }
      }
    }
    if (round === 1 && state.priorFindingRefs.length > 0)
      add(issues, `${label}.prior_finding_refs`, "round 1 cannot contain prior findings");
    const priorFindingsState = validatePriorFindingsSource(
      root,
      input.prior_findings_source,
      state.priorFindingRefs,
      round,
      route,
      `${label}.prior_findings_source`,
      issues
    );
    state.priorFindingsBinding = priorFindingsState.binding;
    state.priorFindingsCreatedAt = priorFindingsState.createdAt;
    state.priorFindings = priorFindingsState.findings;
    const requiredEvidence = requiredReviewEvidenceIds(root, route, captures, state.captureIds);
    if (!sameStringSet(state.evidenceIds, requiredEvidence))
      add(
        issues,
        `${label}.evidence_ids`,
        `must exactly equal the evidence bound to this round's captures: ${requiredEvidence.join(", ")}`
      );
  }
  const payload = { ...input };
  delete payload.payload_sha256;
  const expectedPayload = digest(Buffer.from(canonicalJson(payload)));
  state.payloadSha256 = expectedPayload;
  if (input.payload_sha256 !== expectedPayload)
    add(issues, `${label}.payload_sha256`, "must match the canonical reviewer input payload");
  return state;
}

function validatePriorFindingsSource(root, binding, refs, round, route, label, issues) {
  const state = { binding: null, createdAt: null, findings: new Map() };
  if (refs.length === 0) {
    if (binding !== undefined)
      add(issues, label, "must be omitted when prior_finding_refs is empty");
    return state;
  }
  if (!object(binding)) {
    add(issues, label, "requires a path and SHA-256 binding when prior findings are referenced");
    return state;
  }
  closed(binding, ["path", "sha256"], label, issues);
  const file = text(binding.path) ? readJsonFile(root, binding.path, label, issues) : null;
  if (!file) return state;
  validateBinding(binding, file, label, issues);
  state.binding = { path: file.relative, sha256: file.sha256 };
  const source = file.value;
  if (!object(source)) {
    add(issues, label, "must bind a JSON object");
    return state;
  }
  closed(
    source,
    ["schema_version", "run_id", "commit", "for_round", "findings", "created_at"],
    label,
    issues
  );
  if (source.schema_version !== 1) add(issues, `${label}.schema_version`, "must equal 1");
  if (
    source.run_id !== route.run_id ||
    source.commit !== route.source?.commit ||
    source.for_round !== round
  )
    add(issues, label, "run_id, commit, and for_round must match the review round");
  if (
    !Array.isArray(source.findings) ||
    source.findings.length === 0 ||
    source.findings.length > 100
  )
    add(issues, `${label}.findings`, "must be a non-empty bounded array");
  else
    for (const [index, row] of source.findings.entries()) {
      const at = `${label}.findings[${index}]`;
      if (!object(row)) {
        add(issues, at, "must be an object");
        continue;
      }
      closed(row, ["review_id", "finding"], at, issues);
      const findingIdValue = row.finding?.id;
      const key = `${row.review_id}:${findingIdValue}`;
      if (!reviewId(row.review_id) || !object(row.finding) || !text(findingIdValue))
        add(issues, at, "requires review_id and a complete finding object");
      else if (state.findings.has(key)) add(issues, at, "duplicates a prior finding");
      else state.findings.set(key, row.finding);
    }
  const expectedRefs = refs.map((ref) => `${ref?.review_id}:${ref?.finding_id}`);
  if (!sameStringSet([...state.findings.keys()], expectedRefs))
    add(issues, `${label}.findings`, "must exactly materialize prior_finding_refs");
  if (!isRfc3339DateTime(source.created_at)) add(issues, `${label}.created_at`, "must be RFC 3339");
  else {
    state.createdAt = source.created_at;
    if (
      isRfc3339DateTime(route.created_at) &&
      compareRfc3339DateTimes(source.created_at, route.created_at) < 0
    )
      add(issues, `${label}.created_at`, "must not precede route.created_at");
  }
  return state;
}

function validateReviewContextSource(root, binding, route, routeFile, label, issues) {
  const state = { binding: null, createdAt: null };
  if (!object(binding)) {
    add(issues, label, "requires a path and SHA-256 binding");
    return state;
  }
  closed(binding, ["path", "sha256"], label, issues);
  const file = text(binding.path) ? readJsonFile(root, binding.path, label, issues) : null;
  if (!file) return state;
  validateBinding(binding, file, label, issues);
  state.binding = { path: file.relative, sha256: file.sha256 };
  const source = file.value;
  if (!object(source)) {
    add(issues, label, "must bind a JSON object");
    return state;
  }
  closed(
    source,
    ["schema_version", "run_id", "commit", "route", "brief", "design_principles", "created_at"],
    label,
    issues
  );
  if (source.schema_version !== 1) add(issues, `${label}.schema_version`, "must equal 1");
  if (source.run_id !== route.run_id || source.commit !== route.source?.commit)
    add(issues, label, "run_id and commit must match the route");
  if (object(source.route)) closed(source.route, ["path", "sha256"], `${label}.route`, issues);
  validateBinding(source.route, routeFile, `${label}.route`, issues);
  if (!object(source.brief)) add(issues, `${label}.brief`, "must be an object");
  else {
    closed(
      source.brief,
      ["page_description", "persona", "job_to_be_done"],
      `${label}.brief`,
      issues
    );
    for (const key of ["page_description", "persona", "job_to_be_done"])
      if (!boundedText(source.brief[key], 2_000))
        add(issues, `${label}.brief.${key}`, "is required");
  }
  if (
    !Array.isArray(source.design_principles) ||
    source.design_principles.length > 20 ||
    source.design_principles.some((item) => !boundedText(item, 1_000))
  )
    add(issues, `${label}.design_principles`, "must contain at most 20 bounded text principles");
  if (!isRfc3339DateTime(source.created_at)) add(issues, `${label}.created_at`, "must be RFC 3339");
  else {
    state.createdAt = source.created_at;
    if (
      isRfc3339DateTime(route.created_at) &&
      compareRfc3339DateTimes(source.created_at, route.created_at) < 0
    )
      add(issues, `${label}.created_at`, "must not precede route.created_at");
  }
  return state;
}

function validateReviewCaptureManifest(
  root,
  binding,
  inputCaptureIds,
  round,
  route,
  routeFile,
  captureById,
  label,
  issues
) {
  const state = { binding: null, createdAt: null };
  if (!object(binding)) {
    add(issues, label, "requires a path and SHA-256 binding");
    return state;
  }
  closed(binding, ["path", "sha256"], label, issues);
  const file = text(binding.path) ? readJsonFile(root, binding.path, label, issues) : null;
  if (!file) return state;
  validateBinding(binding, file, label, issues);
  state.binding = { path: file.relative, sha256: file.sha256 };
  const manifest = file.value;
  if (!object(manifest)) {
    add(issues, label, "must bind a JSON object");
    return state;
  }
  closed(
    manifest,
    ["schema_version", "run_id", "round", "commit", "route", "capture_ids", "created_at"],
    label,
    issues
  );
  if (manifest.schema_version !== 1) add(issues, `${label}.schema_version`, "must equal 1");
  if (
    manifest.run_id !== route.run_id ||
    manifest.commit !== route.source?.commit ||
    manifest.round !== round
  )
    add(issues, label, "run_id, commit, and round must match the review round");
  if (object(manifest.route)) closed(manifest.route, ["path", "sha256"], `${label}.route`, issues);
  validateBinding(manifest.route, routeFile, `${label}.route`, issues);
  if (!uniqueTextArray(manifest.capture_ids, 200))
    add(issues, `${label}.capture_ids`, "must be a non-empty unique bounded array");
  else if (!sameStringSet(manifest.capture_ids, inputCaptureIds))
    add(issues, `${label}.capture_ids`, "must exactly match input.capture_ids");
  if (!isRfc3339DateTime(manifest.created_at))
    add(issues, `${label}.created_at`, "must be RFC 3339");
  else {
    state.createdAt = manifest.created_at;
    if (
      isRfc3339DateTime(route.created_at) &&
      compareRfc3339DateTimes(manifest.created_at, route.created_at) < 0
    )
      add(issues, `${label}.created_at`, "must not precede route.created_at");
  }
  for (const id of manifest.capture_ids || []) {
    const capture = captureById.get(id);
    if (!capture) continue;
    if (!Number.isInteger(capture.round) || capture.round > round)
      add(issues, `${label}.capture_ids`, `capture ${id} belongs to a later round`);
    if (
      isRfc3339DateTime(capture.captured_at) &&
      state.createdAt &&
      compareRfc3339DateTimes(capture.captured_at, state.createdAt) > 0
    )
      add(issues, `${label}.created_at`, `must not precede capture ${id}`);
  }
  return state;
}

function requiredReviewEvidenceIds(root, route, captures, captureIds) {
  const selected = new Set(captureIds);
  const coverageById = new Map((route.coverage || []).map((row) => [row.id, row]));
  return (captures.evidence || [])
    .filter((item) => {
      if (["accessibility-tree", "dom-audit", "pdf-document"].includes(item.kind)) {
        const audit = readEvidenceJson(root, item, `captures.evidence.${item.id}`, []);
        return (
          Array.isArray(audit?.capture_ids) &&
          audit.capture_ids.length > 0 &&
          audit.capture_ids.every((id) => selected.has(id))
        );
      }
      if (route.mode !== "pm-artifact") return false;
      if (item.kind === "artifact-structural") return true;
      if (item.kind !== "artifact-render") return false;
      const render = readEvidenceJson(root, item, `captures.evidence.${item.id}`, []);
      if (!render) return false;
      const renderedFiles = [
        ...(render.captures || []).map((capture) => capture.full_page),
        render.print,
      ].filter(Boolean);
      const renderedIdentities = renderedFiles.map(fileBindingIdentity);
      const selectedIdentities = (captures.captures || [])
        .filter(
          (capture) =>
            selected.has(capture.id) &&
            coverageById.get(capture.coverage_id)?.subject_id === item.subject_id
        )
        .map(fileBindingIdentity);
      return sameStringSet(renderedIdentities, selectedIdentities);
    })
    .map((item) => item.id);
}

function fileBindingIdentity(binding) {
  const normalizedPath = String(binding?.path || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  const normalizedSha = String(binding?.sha256 || "").replace(/^sha256:/, "");
  return `${normalizedPath}|${normalizedSha}`;
}

function validateReviewExecution(
  root,
  review,
  inputState,
  execution,
  reviewsCheckedAt,
  seenContextIds,
  seenInvocationIds,
  at,
  issues
) {
  const label = `${at}.execution`;
  const state = { startedAt: null, completedAt: null, receiptRecordedAt: null };
  if (!object(execution)) {
    add(issues, label, "must be an object");
    return state;
  }
  closed(
    execution,
    [
      "mode",
      "runtime",
      "context_id",
      "invocation_id",
      "assurance",
      "receipt",
      "started_at",
      "completed_at",
      "correction",
    ],
    label,
    issues
  );
  if (!REVIEW_EXECUTION_MODES.has(execution.mode))
    add(issues, `${label}.mode`, "must be delegated or same-runtime-isolated");
  if (execution.assurance !== REVIEW_ASSURANCE)
    add(
      issues,
      `${label}.assurance`,
      `must equal ${REVIEW_ASSURANCE}; identities are workflow attestations, not provider signatures`
    );
  if (!object(execution.runtime)) add(issues, `${label}.runtime`, "must be an object");
  else {
    closed(execution.runtime, ["provider", "model", "reasoning"], `${label}.runtime`, issues);
    for (const key of ["provider", "model", "reasoning"])
      if (!boundedText(execution.runtime[key], 200))
        add(issues, `${label}.runtime.${key}`, "is required");
  }
  for (const [key, seen] of [
    ["context_id", seenContextIds],
    ["invocation_id", seenInvocationIds],
  ]) {
    if (!reviewId(execution[key]) || seen.has(execution[key]))
      add(issues, `${label}.${key}`, "must be a globally unique bounded identity");
    seen.add(execution[key]);
  }
  if (!isRfc3339DateTime(execution.started_at))
    add(issues, `${label}.started_at`, "must be RFC 3339");
  else state.startedAt = execution.started_at;
  if (!isRfc3339DateTime(execution.completed_at))
    add(issues, `${label}.completed_at`, "must be RFC 3339");
  else state.completedAt = execution.completed_at;
  if (
    isRfc3339DateTime(execution.started_at) &&
    isRfc3339DateTime(execution.completed_at) &&
    compareRfc3339DateTimes(execution.started_at, execution.completed_at) > 0
  )
    add(issues, label, "completed_at must not precede started_at");
  if (
    isRfc3339DateTime(execution.completed_at) &&
    isRfc3339DateTime(reviewsCheckedAt) &&
    compareRfc3339DateTimes(execution.completed_at, reviewsCheckedAt) > 0
  )
    add(issues, `${label}.completed_at`, "must not be later than reviews.checked_at");
  for (const [sourceLabel, sourceTime] of [
    ["context source", inputState.contextCreatedAt],
    ["capture manifest", inputState.captureManifestCreatedAt],
    ["prior findings source", inputState.priorFindingsCreatedAt],
  ])
    if (
      isRfc3339DateTime(sourceTime) &&
      isRfc3339DateTime(execution.started_at) &&
      compareRfc3339DateTimes(sourceTime, execution.started_at) > 0
    )
      add(issues, `${label}.started_at`, `must not precede the bound ${sourceLabel}`);
  state.receiptRecordedAt = validateReviewReceipt(
    root,
    execution.receipt,
    review,
    inputState,
    reviewsCheckedAt,
    label,
    issues
  );
  return state;
}

function validateReviewCorrection(root, review, route, captures, at, issues, routePath) {
  const label = `${at}.execution.correction`;
  const binding = review.execution.correction;
  if (!object(binding)) return add(issues, label, "requires a correction proof binding");
  closed(binding, ["path", "sha256"], label, issues);
  const file = readJsonFile(root, binding.path, label, issues);
  if (!file) return;
  validateBinding(binding, file, label, issues);
  try {
    assertAttemptArtifactPaths(routePath, [binding.path]);
    checkCorrectionProof(file.value, {
      review,
      commit: route.source.commit,
      inspect: (raw) =>
        inspectDesignReviewResult(raw, {
          perspective: review.perspective,
          reviewId: review.review_id,
          route,
          captures,
          input: review.input,
        }),
    });
    for (const observation of [file.value.original, file.value.corrected]) {
      const artifacts = observation.body.artifacts;
      if (!Array.isArray(artifacts) || artifacts.length !== 9)
        throw new Error("correction observation must bind its original artifacts");
      for (const item of artifacts) {
        assertAttemptArtifactPaths(routePath, [item.path]);
        const retained = readBoundFile(root, item.path, label, issues, 4 * 1024 * 1024);
        if (retained) validateBinding(item, retained, label, issues);
      }
    }
  } catch (error) {
    add(issues, label, error.message);
  }
}

function validateReviewReceipt(root, binding, review, inputState, reviewsCheckedAt, label, issues) {
  const at = `${label}.receipt`;
  if (!object(binding)) {
    add(issues, at, "requires a path and SHA-256 binding");
    return null;
  }
  closed(binding, ["path", "sha256"], at, issues);
  const file = text(binding.path) ? readJsonFile(root, binding.path, at, issues) : null;
  if (!file) return null;
  validateBinding(binding, file, at, issues);
  const receipt = file.value;
  if (!object(receipt)) {
    add(issues, at, "must bind a JSON object");
    return null;
  }
  closed(
    receipt,
    [
      "schema_version",
      "assurance",
      "review_id",
      "perspective",
      "context_id",
      "invocation_id",
      "input_payload_sha256",
      "prompt_sha256",
      "result_sha256",
      "started_at",
      "completed_at",
      "recorded_at",
    ],
    at,
    issues
  );
  if (receipt.schema_version !== 1) add(issues, `${at}.schema_version`, "must equal 1");
  if (receipt.assurance !== REVIEW_ASSURANCE)
    add(issues, `${at}.assurance`, `must equal ${REVIEW_ASSURANCE}`);
  const expected = {
    review_id: review.review_id,
    perspective: review.perspective,
    context_id: review.execution?.context_id,
    invocation_id: review.execution?.invocation_id,
    input_payload_sha256: inputState.payloadSha256,
    prompt_sha256: review.input?.prompt_sha256,
    result_sha256: digest(Buffer.from(canonicalJson(review.result ?? null))),
    started_at: review.execution?.started_at,
    completed_at: review.execution?.completed_at,
  };
  for (const [key, value] of Object.entries(expected))
    if (receipt[key] !== value) add(issues, `${at}.${key}`, "must match the exact review record");
  if (!isRfc3339DateTime(receipt.recorded_at)) add(issues, `${at}.recorded_at`, "must be RFC 3339");
  else {
    if (
      isRfc3339DateTime(receipt.completed_at) &&
      compareRfc3339DateTimes(receipt.recorded_at, receipt.completed_at) < 0
    )
      add(issues, `${at}.recorded_at`, "must not precede completed_at");
    if (
      isRfc3339DateTime(reviewsCheckedAt) &&
      compareRfc3339DateTimes(receipt.recorded_at, reviewsCheckedAt) > 0
    )
      add(issues, `${at}.recorded_at`, "must not be later than reviews.checked_at");
  }
  return isRfc3339DateTime(receipt.recorded_at) ? receipt.recorded_at : null;
}

function validateReviewResult(review, inputState, route, captureById, evidenceById, at, issues) {
  const label = `${at}.result`;
  const result = review.result;
  const state = { findings: [] };
  const pdfDocument =
    inputState.captureIds.length > 0 &&
    inputState.captureIds.every((id) => {
      const capture = captureById.get(id);
      return (route.subjects || []).some(
        (subject) =>
          subject.id ===
            (route.coverage || []).find((row) => row.id === capture?.coverage_id)?.subject_id &&
          subject.artifact?.format === "pdf"
      );
    });
  if (!object(result)) {
    add(issues, label, "must be an object");
    return state;
  }
  if (review.perspective === "primary") {
    closed(result, ["summary", "scores", "findings"], label, issues);
    if (!boundedText(result.summary, 10_000)) add(issues, `${label}.summary`, "is required");
    validatePerspectiveScores(result.scores, route.mode, inputState, `${label}.scores`, issues);
  } else {
    closed(result, ["first_impression", "answers", "observations", "findings"], label, issues);
    if (!boundedText(result.first_impression, 10_000))
      add(issues, `${label}.first_impression`, "is required");
    else
      validateFreshVisualProse(result.first_impression, `${label}.first_impression`, issues, {
        minimumBytes: 60,
        requireVisualDetail: false,
        pdfDocument,
      });
    validateFreshAnswers(result.answers, inputState, label, issues, pdfDocument);
    validateFreshObservations(result.observations, inputState, route, captureById, label, issues);
  }
  const limit = review.perspective === "fresh-eyes" ? 5 : 50;
  if (!Array.isArray(result.findings) || result.findings.length > limit)
    add(issues, `${label}.findings`, `must be an array with at most ${limit} findings`);
  else {
    const ids = new Set();
    for (const [index, finding] of result.findings.entries()) {
      validateReviewFinding(
        finding,
        review,
        inputState,
        route,
        captureById,
        evidenceById,
        `${label}.findings[${index}]`,
        ids,
        issues
      );
      if (object(finding)) state.findings.push(finding);
    }
  }
  if (review.perspective === "primary" && Array.isArray(result.findings)) {
    const rawResult = {
      ...result,
      findings: result.findings.map((finding) => {
        if (!object(finding)) return finding;
        const rawFinding = { ...finding };
        delete rawFinding.id;
        return rawFinding;
      }),
    };
    try {
      const normalized = normalizePrimaryReviewResult(rawResult, {
        reviewId: review.review_id,
        mode: route.mode,
        route,
        captures: {
          captures: [...captureById.values()],
          evidence: [...evidenceById.values()],
        },
        input: {
          capture_ids: inputState.captureIds,
          evidence_ids: inputState.evidenceIds,
        },
      });
      if (!isDeepStrictEqual(result, normalized))
        add(
          issues,
          label,
          "must equal the validated Primary raw result after deterministic ID normalization"
        );
    } catch (error) {
      add(issues, `${label}.normalization`, error.message);
    }
  }
  return state;
}

function loadDesignReviewPacket(options) {
  // Integrity rechecks must start with fresh disk reads, never a cross-call cache.
  return withEvidenceReadCache(() => loadDesignReviewPacketUncached(options));
}

function loadDesignReviewPacketUncached({
  root,
  routePath,
  capturesPath,
  input,
  perspective,
  round,
}) {
  assertAttemptArtifactPaths(routePath, [capturesPath], { round, allowHistorical: false });
  const issues = [];
  const routeFile = readJsonFile(root, routePath, "route", issues);
  const capturesFile = readJsonFile(root, capturesPath, "captures", issues);
  if (!routeFile || !capturesFile) throw new Error(JSON.stringify(issues));
  const route = routeFile.value;
  const captures = capturesFile.value;
  assertAttemptArtifactPaths(routePath, [], { runId: route.run_id, round });
  validateRawCollectionCardinality(route, captures, issues);
  if (issues.length) throw new Error(JSON.stringify(issues));
  validateRoute(route, undefined, undefined, undefined, issues);
  if (issues.length) throw new Error(JSON.stringify(issues));
  assertAttemptArtifactPaths(
    routePath,
    [
      ...(captures.captures || []).flatMap((item) => [
        item?.path,
        ...(item?.observation ? [item.observation.path] : []),
      ]),
      ...(captures.evidence || []).map((item) => item?.path),
    ],
    { allowHistoricalArtifacts: round > 1 }
  );
  if (immutableCaptureRoute(routePath)?.attempt) {
    const currentSource = currentGitTreeIdentity(root, "before", issues);
    validateRoute(route, currentSource?.head, undefined, undefined, issues);
    validateDiffIdentity(root, route, route.source.base_commit, issues);
    validateCaptures(
      root,
      captures,
      route,
      routeFile,
      { options: { verifyBrowser: false }, currentSource },
      issues
    );
  }
  validateBinding(captures.route, routeFile, "captures.route", issues);
  if (issues.length) throw new Error(JSON.stringify(issues));
  const captureById = new Map(captures.captures.map((capture) => [capture.id, capture]));
  const evidenceById = new Map(
    (captures.evidence || []).map((evidence) => [evidence.id, evidence])
  );
  if (input?.prompt_sha256 !== digest(Buffer.from(designReviewInstructions(perspective))))
    throw new Error("new review dispatch requires the current generated instruction bytes");
  const state = validateReviewInput(
    root,
    input,
    perspective,
    round,
    route,
    routeFile,
    captures,
    captureById,
    evidenceById,
    "review",
    issues
  );
  const inputs = [
    ...state.captureIds.map((id) => captureById.get(id)),
    ...state.evidenceIds.map((id) => evidenceById.get(id)),
  ];
  for (const item of inputs) {
    if (!item) continue;
    const file = readBoundFile(root, item.path, `review asset ${item.id}`, issues);
    if (file) validateBinding(item, file, `review asset ${item.id}`, issues);
  }
  const context = readJsonFile(root, input.context_source?.path, "context", issues);
  if (context) validateBinding(input.context_source, context, "context", issues);
  const prior = input.prior_findings_source
    ? readJsonFile(root, input.prior_findings_source.path, "prior findings", issues)
    : null;
  if (prior) validateBinding(input.prior_findings_source, prior, "prior findings", issues);
  if (issues.length) throw new Error(JSON.stringify(issues));
  return {
    route,
    captures,
    identity: [routeFile.sha256, capturesFile.sha256, state.payloadSha256],
    inputCreatedAt: [
      state.contextCreatedAt,
      state.captureManifestCreatedAt,
      state.priorFindingsCreatedAt,
    ].filter(Boolean),
    assets: inputs,
    context: context?.value,
    prior: prior?.value,
  };
}

// Run the same nested semantic validation used by the owning report checker
// immediately, before any review record is eligible for reconciliation.
function inspectDesignReviewResult(raw, { perspective, reviewId: id, route, captures, input }) {
  const issues = [];
  if (!reviewId(id)) add(issues, "review_id", "must be a bounded review identity");
  if (!REVIEW_PERSPECTIVES.has(perspective)) throw new Error("unknown design reviewer");
  const normalized = Array.isArray(raw?.findings)
    ? {
        ...raw,
        findings: raw.findings.map((finding, index) => {
          if (!object(finding)) return finding;
          if (Object.hasOwn(finding, "id"))
            add(issues, `review.result.findings[${index}].id`, "raw findings must omit the ID");
          return { ...finding, id: reviewFindingId(id, finding) };
        }),
      }
    : raw;
  validateReviewResult(
    { review_id: id, perspective, result: normalized },
    { captureIds: input.capture_ids, evidenceIds: input.evidence_ids || [] },
    route,
    new Map(captures.captures.map((capture) => [capture.id, capture])),
    new Map((captures.evidence || []).map((evidence) => [evidence.id, evidence])),
    "review",
    issues
  );
  return { issues, result: normalized };
}

function validateFreshObservations(observations, inputState, route, captureById, label, issues) {
  const at = `${label}.observations`;
  if (!Array.isArray(observations)) return add(issues, at, "must be an array");
  const expected = new Set(inputState.captureIds);
  const seen = new Set();
  const seenObservationText = new Map();
  for (const [index, observation] of observations.entries()) {
    const rowAt = `${at}[${index}]`;
    if (!object(observation)) {
      add(issues, rowAt, "must be an object");
      continue;
    }
    closed(
      observation,
      ["capture_id", "coverage_id", "state", "viewport", "observation"],
      rowAt,
      issues
    );
    if (!expected.has(observation.capture_id))
      add(issues, `${rowAt}.capture_id`, "must reference a supplied rendered capture");
    if (seen.has(observation.capture_id)) add(issues, `${rowAt}.capture_id`, "must be unique");
    seen.add(observation.capture_id);
    const capture = captureById.get(observation.capture_id);
    const coverage = (route.coverage || []).find((item) => item.id === capture?.coverage_id);
    if (
      !coverage ||
      observation.coverage_id !== coverage.id ||
      observation.state !== coverage.state ||
      observation.viewport !== coverage.viewport
    )
      add(
        issues,
        rowAt,
        "coverage_id, state, and viewport must match the supplied capture's route coverage"
      );
    if (!boundedText(observation.observation, 10_000))
      add(issues, `${rowAt}.observation`, "is required");
    else {
      const normalized = normalizeText(observation.observation);
      const normalizedKey = normalized.toLowerCase();
      const substanceKey = freshObservationSubstanceKey(normalized, observation, coverage);
      if (Buffer.byteLength(normalized, "utf8") < 40)
        add(
          issues,
          `${rowAt}.observation`,
          "must contain a substantive capture-specific observation"
        );
      validateFreshVisualProse(normalized, `${rowAt}.observation`, issues, {
        minimumBytes: 40,
        requireVisualDetail: true,
        additionalSubstance: freshObservationSubstanceKey(normalized, observation, coverage, true),
        pdfDocument: (route.subjects || []).some(
          (subject) =>
            subject.id ===
              (route.coverage || []).find((row) => row.id === capture?.coverage_id)?.subject_id &&
            subject.artifact?.format === "pdf"
        ),
      });
      if (
        coverage &&
        (!containsObservationToken(normalizedKey, coverage.state) ||
          !containsObservationToken(normalizedKey, coverage.viewport))
      )
        add(
          issues,
          `${rowAt}.observation`,
          `must explicitly name the routed ${coverage.state} state and ${coverage.viewport} viewport`
        );
      const priorCapture = seenObservationText.get(substanceKey);
      if (priorCapture && priorCapture !== observation.capture_id)
        add(
          issues,
          `${rowAt}.observation`,
          `must contain visual substance distinct from the observation for capture ${priorCapture}, not only different capture metadata`
        );
      else seenObservationText.set(substanceKey, observation.capture_id);
    }
  }
  const missing = [...expected].filter((id) => !seen.has(id));
  if (missing.length > 0)
    add(
      issues,
      at,
      `must contain one observation for every supplied capture: ${missing.join(", ")}`
    );
}

function validateFreshVisualProse(
  value,
  label,
  issues,
  { minimumBytes, requireVisualDetail, pdfDocument = false, additionalSubstance = "" }
) {
  const normalized = normalizeText(value);
  const legacyVisualProse =
    (FRESH_INTERFACE_TERM.test(normalized) ||
      (pdfDocument && FRESH_PDF_ELEMENT_TERM.test(normalized))) &&
    (!requireVisualDetail || FRESH_VISUAL_DETAIL_TERM.test(normalized));
  const additionalVisualProse =
    FRESH_ADDITIONAL_INTERFACE_TERM.test(additionalSubstance) &&
    FRESH_ADDITIONAL_VISUAL_DETAIL_TERM.test(additionalSubstance);
  const words = normalized.match(/[\p{L}\p{N}]+/gu) || [];
  if (Buffer.byteLength(normalized, "utf8") < minimumBytes || words.length < 8)
    add(issues, label, "must contain substantive visual reasoning, not a short conclusion");
  if (FRESH_PLACEHOLDER_PROSE.test(normalized) || !(legacyVisualProse || additionalVisualProse))
    add(
      issues,
      label,
      requireVisualDetail
        ? "must name a concrete interface element and a directly observed visual property or relationship"
        : "must name a concrete interface element instead of giving a generic conclusion"
    );
}

function freshObservationSubstanceKey(value, observation, coverage, longestFirst = false) {
  let normalized = value.toLowerCase();
  const tokens = [
    observation.capture_id,
    observation.coverage_id,
    observation.state,
    observation.viewport,
    coverage?.id,
  ].map((token) => normalizeText(String(token || "")).toLowerCase());
  // Only the vocabulary extension needs whole-token, overlap-safe metadata removal.
  // Keep the legacy duplicate-substance key in its original removal order.
  if (longestFirst) tokens.sort((a, b) => b.length - a.length);
  for (const candidate of tokens) {
    if (!candidate) continue;
    const pattern = longestFirst
      ? `(?<![\\p{L}\\p{N}_-])${escapeRegex(candidate)}(?![\\p{L}\\p{N}_-])`
      : escapeRegex(candidate);
    normalized = normalized.replace(new RegExp(pattern, longestFirst ? "gu" : "g"), " ");
  }
  return normalized
    .replace(/\b(?:capture|coverage|state|viewport)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function containsObservationToken(value, token) {
  const normalizedToken = String(token || "")
    .toLowerCase()
    .replace(/[-_]+/g, " ");
  const normalizedValue = String(value).replace(/[-_]+/g, " ");
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegex(normalizedToken)}(?:$|[^a-z0-9])`).test(
    normalizedValue
  );
}

function validatePerspectiveScores(scores, mode, inputState, label, issues) {
  if (!object(scores)) return add(issues, label, "must be an object");
  const expected = new Set(SCORE_KEYS[mode] || []);
  const allowedEvidence = new Set([...inputState.captureIds, ...inputState.evidenceIds]);
  for (const key of Object.keys(scores))
    if (!expected.has(key)) add(issues, `${label}.${key}`, "is not valid for this mode");
  for (const key of expected) {
    const score = scores[key];
    const at = `${label}.${key}`;
    if (!object(score)) {
      add(issues, at, "must be an evidence-backed score object");
      continue;
    }
    closed(score, ["value", "rationale", "evidence_ids"], at, issues);
    if (!Number.isInteger(score.value) || score.value < 1 || score.value > 5)
      add(issues, `${at}.value`, "must be an integer from 1 to 5");
    if (!boundedText(score.rationale, 10_000)) add(issues, `${at}.rationale`, "is required");
    if (
      !uniqueTextArray(score.evidence_ids, 400) ||
      score.evidence_ids.some((id) => !allowedEvidence.has(id))
    )
      add(issues, `${at}.evidence_ids`, "must cite supplied Primary evidence");
  }
}

function validateFreshAnswers(answers, inputState, label, issues, pdfDocument = false) {
  const at = `${label}.answers`;
  if (!object(answers)) return add(issues, at, "must be an object");
  const keys = ["purpose", "visual_focus", "inconsistencies"];
  closed(answers, keys, at, issues);
  const allowed = new Set(inputState.captureIds);
  for (const key of keys) {
    const answer = answers[key];
    if (!object(answer)) {
      add(issues, `${at}.${key}`, "must be an evidence-backed answer");
      continue;
    }
    closed(answer, ["text", "evidence_ids"], `${at}.${key}`, issues);
    if (!boundedText(answer.text, 10_000)) add(issues, `${at}.${key}.text`, "is required");
    else
      validateFreshVisualProse(answer.text, `${at}.${key}.text`, issues, {
        minimumBytes: 50,
        requireVisualDetail: key !== "purpose",
        pdfDocument,
      });
    if (
      !uniqueTextArray(answer.evidence_ids, 200) ||
      answer.evidence_ids.some((id) => !allowed.has(id))
    )
      add(issues, `${at}.${key}.evidence_ids`, "must cite supplied rendered captures only");
  }
}

function validateReviewFinding(
  finding,
  review,
  inputState,
  route,
  captureById,
  evidenceById,
  at,
  ids,
  issues
) {
  if (!object(finding)) return add(issues, at, "must be an object");
  closed(finding, ["id", ...FINDING_FIELDS], at, issues);
  const expectedId = reviewFindingId(review.review_id, finding);
  if (finding.id !== expectedId || ids.has(finding.id))
    add(issues, `${at}.id`, `must equal deterministic identity ${expectedId}`);
  ids.add(finding.id);
  if (!(route.subjects || []).some((subject) => subject.id === finding.subject_id))
    add(issues, `${at}.subject_id`, "must reference a route subject");
  if (!slug(finding.region) || !slug(finding.rule))
    add(issues, at, "region and rule must be kebab-case");
  if (!uniqueTextArray(finding.coverage_ids, 100))
    add(issues, `${at}.coverage_ids`, "must be a non-empty unique array");
  else
    for (const id of finding.coverage_ids) {
      const coverage = (route.coverage || []).find((item) => item.id === id);
      if (!coverage || coverage.subject_id !== finding.subject_id)
        add(issues, `${at}.coverage_ids`, `invalid subject coverage ${id}`);
    }
  const allowedEvidence = new Set([
    ...inputState.captureIds,
    ...(review.perspective === "primary" ? inputState.evidenceIds : []),
  ]);
  if (
    !uniqueTextArray(finding.evidence_ids, 400) ||
    finding.evidence_ids.some((id) => !allowedEvidence.has(id))
  )
    add(
      issues,
      `${at}.evidence_ids`,
      review.perspective === "fresh-eyes"
        ? "Fresh Eyes findings must cite supplied rendered captures only"
        : "must cite supplied Primary evidence"
    );
  for (const id of Array.isArray(finding.evidence_ids) ? finding.evidence_ids : []) {
    const capture = captureById.get(id);
    const evidence = evidenceById.get(id);
    if (capture) {
      const coverage = (route.coverage || []).find((item) => item.id === capture.coverage_id);
      if (coverage?.subject_id !== finding.subject_id)
        add(issues, `${at}.evidence_ids`, `capture ${id} belongs to another subject`);
    } else if (evidence?.subject_id !== finding.subject_id)
      add(issues, `${at}.evidence_ids`, `evidence ${id} belongs to another subject`);
  }
  for (const [field, values] of Object.entries(findingEnums(review.perspective)))
    if (!values.includes(finding[field]))
      add(
        issues,
        `${at}.${field}`,
        field === "priority" && review.perspective === "fresh-eyes"
          ? "Fresh Eyes findings are limited to P0-P2"
          : "is invalid"
      );
  for (const key of ["summary", "impact", "remediation"])
    if (!boundedText(finding[key], 10_000)) add(issues, `${at}.${key}`, "is required");
}

function validateReviewPair(pair, round, reportRounds, captures, coverageById, issues) {
  const label = `reviews.rounds[${Math.max(0, round - 1)}].reviews`;
  const primaryRows = pair.filter((item) => item.review.perspective === "primary");
  const freshRows = pair.filter((item) => item.review.perspective === "fresh-eyes");
  if (primaryRows.length !== 1 || freshRows.length !== 1) {
    add(issues, label, "must contain exactly one Primary and one Fresh Eyes review");
    return;
  }
  const primary = primaryRows[0];
  const fresh = freshRows[0];
  if (!isDeepStrictEqual(primary.inputState.contextBinding, fresh.inputState.contextBinding))
    add(issues, label, "Primary and Fresh Eyes must bind the same brief and design principles");
  if (
    !isDeepStrictEqual(
      primary.inputState.captureManifestBinding,
      fresh.inputState.captureManifestBinding
    )
  )
    add(issues, label, "Primary and Fresh Eyes must bind the same round capture manifest");
  if (!sameStringSet(primary.inputState.captureIds, fresh.inputState.captureIds))
    add(issues, label, "Primary and Fresh Eyes must review the same rendered captures");
  if (primary.inputState.payloadSha256 === fresh.inputState.payloadSha256)
    add(issues, label, "Primary and Fresh Eyes must use distinct input payloads");
  if (primary.resultSha256 === fresh.resultSha256)
    add(issues, label, "Primary and Fresh Eyes cannot reuse the same result object");
  if (round === reportRounds) {
    const expected = (captures.captures || [])
      .filter((item) => item.active === true && coverageById.get(item.coverage_id)?.required)
      .map((item) => item.id);
    if (!sameStringSet(primary.inputState.captureIds, expected))
      add(issues, label, "final-round reviews must cover every active required capture");
  } else {
    const reviewedCoverage = new Set(
      primary.inputState.captureIds
        .map((id) => (captures.captures || []).find((item) => item.id === id)?.coverage_id)
        .filter(Boolean)
    );
    const missing = [...coverageById.values()]
      .filter((item) => item.required)
      .map((item) => item.id)
      .filter((id) => !reviewedCoverage.has(id));
    if (missing.length > 0)
      add(
        issues,
        label,
        `initial review must cover every required route row: ${missing.join(", ")}`
      );
  }
}

function validatePriorFindingRefs(state, issues) {
  for (const row of state.rows) {
    for (const [index, ref] of row.inputState.priorFindingRefs.entries()) {
      const key = `${ref.review_id}:${ref.finding_id}`;
      const source = state.findings.get(key);
      if (!source || source.round >= row.round)
        add(
          issues,
          `reviews.${row.review.review_id}.input.prior_finding_refs[${index}]`,
          "must reference a finding from an earlier review round"
        );
      const materialized = row.inputState.priorFindings.get(key);
      if (!source || !materialized || !isDeepStrictEqual(materialized, source.finding))
        add(
          issues,
          `reviews.${row.review.review_id}.input.prior_findings_source`,
          `must materialize the exact earlier reviewer finding ${key}`
        );
    }
  }
}

function validateReviewRoundChronology(state, captures, reportRounds, issues) {
  if (!Number.isInteger(reportRounds) || reportRounds < 2) return;
  const rowsByRound = new Map();
  for (const row of state.rows) {
    if (!rowsByRound.has(row.round)) rowsByRound.set(row.round, []);
    rowsByRound.get(row.round).push(row);
  }
  const captureById = new Map((captures.captures || []).map((item) => [item.id, item]));
  for (let round = 2; round <= reportRounds; round += 1) {
    const previousRows = rowsByRound.get(round - 1) || [];
    const currentRows = rowsByRound.get(round) || [];
    const previousBoundary = latestTimestamp(
      previousRows.flatMap((row) => [
        row.executionState?.completedAt,
        row.executionState?.receiptRecordedAt,
      ])
    );
    const currentStart = earliestTimestamp(currentRows.map((row) => row.executionState?.startedAt));
    const currentManifest = earliestTimestamp(
      currentRows.map((row) => row.inputState?.captureManifestCreatedAt)
    );
    for (const row of currentRows) {
      const priorCreatedAt = row.inputState?.priorFindingsCreatedAt;
      if (
        previousBoundary !== null &&
        typeof priorCreatedAt === "string" &&
        compareRfc3339DateTimes(priorCreatedAt, previousBoundary) <= 0
      )
        add(
          issues,
          `reviews.${row.review.review_id}.input.prior_findings_source.created_at`,
          `must be created after every round ${round - 1} review receipt`
        );
    }
    if (
      previousBoundary !== null &&
      (currentManifest === null || compareRfc3339DateTimes(currentManifest, previousBoundary) <= 0)
    )
      add(
        issues,
        `reviews.rounds[${round - 1}]`,
        `round ${round} capture manifest must be created after every round ${round - 1} review receipt`
      );
    if (
      previousBoundary !== null &&
      (currentStart === null || compareRfc3339DateTimes(currentStart, previousBoundary) <= 0)
    )
      add(
        issues,
        `reviews.rounds[${round - 1}]`,
        `round ${round} execution must start after every round ${round - 1} review receipt`
      );

    const selectedIds = new Set(currentRows.flatMap((row) => row.inputState?.captureIds || []));
    const newRoundCaptures = [...selectedIds]
      .map((id) => captureById.get(id))
      .filter((capture) => capture?.round === round);
    if (newRoundCaptures.length === 0)
      add(
        issues,
        `reviews.rounds[${round - 1}]`,
        `round ${round} must include at least one capture produced after the prior review round`
      );
    for (const capture of newRoundCaptures)
      if (
        previousBoundary !== null &&
        isRfc3339DateTime(capture.captured_at) &&
        compareRfc3339DateTimes(capture.captured_at, previousBoundary) <= 0
      )
        add(
          issues,
          `reviews.rounds[${round - 1}]`,
          `round ${round} capture ${capture.id} must postdate every round ${round - 1} review receipt`
        );
  }
}

function earliestTimestamp(values) {
  const timestamps = values.filter((value) => isRfc3339DateTime(value));
  return timestamps.reduce(
    (earliest, value) =>
      earliest === null || compareRfc3339DateTimes(value, earliest) < 0 ? value : earliest,
    null
  );
}

function latestTimestamp(values) {
  const timestamps = values.filter((value) => isRfc3339DateTime(value));
  return timestamps.reduce(
    (latest, value) =>
      latest === null || compareRfc3339DateTimes(value, latest) > 0 ? value : latest,
    null
  );
}

function validateReconciliation(report, route, captures, reviewState, issues) {
  if (!Array.isArray(report.reconciliation)) {
    add(issues, "report.reconciliation", "must be an array");
    return;
  }
  const finalById = new Map((report.findings || []).map((finding) => [finding.id, finding]));
  const knownEvidence = new Set([
    ...(captures.captures || []).map((item) => item.id),
    ...(captures.evidence || []).map((item) => item.id),
  ]);
  const evidenceIdentityById = new Map([
    ...(captures.captures || []).map((item) => [
      item.id,
      item.pixel_sha256 ? `pixels:${item.pixel_sha256}` : `bytes:${item.sha256}`,
    ]),
    ...(captures.evidence || []).map((item) => [item.id, `bytes:${item.sha256}`]),
  ]);
  const consumedSources = new Set();
  const consumedFinal = new Set();
  const ids = new Set();
  for (const [index, row] of report.reconciliation.entries()) {
    const at = `report.reconciliation[${index}]`;
    if (!object(row)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(
      row,
      [
        "id",
        "subject_id",
        "region",
        "rule",
        "coverage_ids",
        "source_finding_refs",
        "agreement",
        "disposition",
        "final_finding_id",
        "decision_evidence_ids",
        "rationale",
      ],
      at,
      issues
    );
    if (!slug(row.region) || !slug(row.rule)) add(issues, at, "region and rule must be kebab-case");
    if (!uniqueTextArray(row.coverage_ids, 100))
      add(issues, `${at}.coverage_ids`, "must be a non-empty unique array");
    const sourceRefs = Array.isArray(row.source_finding_refs) ? row.source_finding_refs : [];
    if (sourceRefs.length === 0)
      add(issues, `${at}.source_finding_refs`, "must contain source findings");
    const sources = [];
    for (const [refIndex, ref] of sourceRefs.entries()) {
      const refAt = `${at}.source_finding_refs[${refIndex}]`;
      if (!object(ref)) {
        add(issues, refAt, "must be an object");
        continue;
      }
      closed(ref, ["review_id", "finding_id"], refAt, issues);
      const key = `${ref.review_id}:${ref.finding_id}`;
      const source = reviewState.findings.get(key);
      if (!source) add(issues, refAt, "must reference a reviewer finding");
      else {
        if (consumedSources.has(key)) add(issues, refAt, "reviewer finding is reconciled twice");
        consumedSources.add(key);
        sources.push(source);
      }
    }
    const expectedId = reconciliationId(row);
    if (row.id !== expectedId || ids.has(row.id))
      add(issues, `${at}.id`, `must equal deterministic identity ${expectedId}`);
    ids.add(row.id);
    if (!RECONCILIATION_AGREEMENTS.has(row.agreement)) add(issues, `${at}.agreement`, "is invalid");
    if (!RECONCILIATION_DISPOSITIONS.has(row.disposition))
      add(issues, `${at}.disposition`, "is invalid");
    if (!boundedText(row.rationale, 10_000)) add(issues, `${at}.rationale`, "is required");
    const decisionEvidenceIds = Array.isArray(row.decision_evidence_ids)
      ? row.decision_evidence_ids
      : [];
    if (!boundedUniqueTextArray(row.decision_evidence_ids, 400, true))
      add(issues, `${at}.decision_evidence_ids`, "must be a bounded array");
    else
      for (const id of decisionEvidenceIds)
        if (!knownEvidence.has(id))
          add(issues, `${at}.decision_evidence_ids`, `unknown evidence ${id}`);
    const subjectIds = new Set(sources.map((item) => item.finding.subject_id));
    if (subjectIds.size > 1 || (subjectIds.size === 1 && !subjectIds.has(row.subject_id)))
      add(issues, `${at}.subject_id`, "must match every source finding");
    if (
      sources.some((item) => item.finding.region !== row.region || item.finding.rule !== row.rule)
    )
      add(issues, at, "canonical region and rule must match every source finding");
    const expectedCoverage = uniqueSorted(
      sources.flatMap((item) => item.finding.coverage_ids || [])
    );
    if (!sameStringSet(row.coverage_ids, expectedCoverage))
      add(issues, `${at}.coverage_ids`, "must equal the union of source finding coverage");
    const perspectives = new Set(sources.map((item) => item.perspective));
    const verdicts = new Set(
      sources.map((item) =>
        JSON.stringify([item.finding.priority, item.finding.owner, item.finding.basis])
      )
    );
    const expectedAgreement =
      perspectives.size === 1 ? "single-source" : verdicts.size === 1 ? "aligned" : "disputed";
    if (row.agreement !== expectedAgreement)
      add(issues, `${at}.agreement`, `must preserve reviewer agreement as ${expectedAgreement}`);
    const finalFinding = finalById.get(row.final_finding_id);
    if (!finalFinding) add(issues, `${at}.final_finding_id`, "must reference a final finding");
    else {
      if (consumedFinal.has(finalFinding.id))
        add(issues, `${at}.final_finding_id`, "final finding is reconciled twice");
      consumedFinal.add(finalFinding.id);
      if (
        finalFinding.subject_id !== row.subject_id ||
        finalFinding.region !== row.region ||
        finalFinding.rule !== row.rule
      )
        add(
          issues,
          `${at}.final_finding_id`,
          "final finding must match the canonical subject, region, and rule"
        );
      const sourceEvidence = uniqueSorted(
        sources.flatMap((item) => item.finding.evidence_ids || [])
      );
      const sourceEvidenceIdentities = new Set(
        sourceEvidence.map((id) => evidenceIdentityById.get(id)).filter(Boolean)
      );
      const hasNovelDecisionEvidence = decisionEvidenceIds.some((id) => {
        const identity = evidenceIdentityById.get(id);
        return identity && !sourceEvidenceIdentities.has(identity);
      });
      const expectedEvidence = uniqueSorted([...sourceEvidence, ...decisionEvidenceIds]);
      if (!sameStringSet(finalFinding.evidence_ids, expectedEvidence))
        add(
          issues,
          `${at}.final_finding_id`,
          "final finding evidence must equal source plus decision evidence"
        );
      const worstPriority = sources
        .map((item) => item.finding.priority)
        .filter((priority) => PRIORITIES.has(priority))
        .sort((left, right) => PRIORITY_RANK[left] - PRIORITY_RANK[right])[0];
      if (
        worstPriority &&
        PRIORITIES.has(finalFinding.priority) &&
        PRIORITY_RANK[finalFinding.priority] > PRIORITY_RANK[worstPriority]
      )
        add(
          issues,
          `${at}.final_finding_id`,
          `cannot lower reviewer priority below ${worstPriority}`
        );
      if (
        worstPriority &&
        PRIORITIES.has(finalFinding.priority) &&
        PRIORITY_RANK[finalFinding.priority] < PRIORITY_RANK[worstPriority] &&
        (!hasNovelDecisionEvidence || normalizeText(row.rationale).length < 20)
      )
        add(
          issues,
          `${at}.final_finding_id`,
          "severity escalation requires new decision evidence and a concrete rationale"
        );
      const designOwnedSource = sources.some((item) => item.finding.owner === "design-critique");
      if (
        designOwnedSource &&
        ["P0", "P1"].includes(finalFinding.priority) &&
        finalFinding.owner !== "design-critique"
      )
        add(
          issues,
          `${at}.final_finding_id`,
          "a Design Critique source that remains or becomes P0/P1 cannot be reassigned to another gate"
        );
      for (const source of sources)
        reviewState.reconciledFinalBySource.set(
          `${source.review_id}:${source.finding.id}`,
          finalFinding
        );
      if (row.disposition === "dismissed") {
        if (finalFinding.status !== "dismissed")
          add(
            issues,
            `${at}.final_finding_id`,
            "dismissed reconciliation requires a dismissed final finding"
          );
        if (decisionEvidenceIds.length === 0)
          add(issues, `${at}.decision_evidence_ids`, "dismissal requires decision evidence");
        if (
          ["P0", "P1"].includes(worstPriority) &&
          !decisionEvidenceIds.some((id) => !sourceEvidence.includes(id))
        )
          add(
            issues,
            `${at}.decision_evidence_ids`,
            "dismissed P0/P1 requires new contrary evidence"
          );
      } else if (finalFinding.status === "dismissed")
        add(
          issues,
          `${at}.final_finding_id`,
          "accepted reconciliation cannot dismiss the final finding"
        );
    }
  }
  for (const key of reviewState.findings.keys())
    if (!consumedSources.has(key))
      add(issues, "report.reconciliation", `dropped reviewer finding ${key}`);
  for (const id of finalById.keys())
    if (!consumedFinal.has(id)) add(issues, "report.reconciliation", `orphan final finding ${id}`);
}

function validateSourceBlockingOutcome(report, reviewState, issues) {
  if (report.outcome !== "passed") return;
  for (const [key, source] of reviewState.findings.entries()) {
    if (
      source.finding.owner !== "design-critique" ||
      !["P0", "P1"].includes(source.finding.priority)
    )
      continue;
    const finalFinding = reviewState.reconciledFinalBySource.get(key);
    if (
      !finalFinding ||
      finalFinding.owner !== "design-critique" ||
      finalFinding.status !== "resolved"
    )
      add(
        issues,
        "report.outcome",
        `passed requires source Design Critique blocker ${key} to remain Design-owned and resolve with before/after proof`
      );
  }
}

function validateScores(root, scores, route, captures, issues) {
  if (!object(scores)) return add(issues, "report.scores", "must be an object");
  const expected = new Set(SCORE_KEYS[route.mode] || []);
  const evidenceIds = new Set([
    ...(captures.captures || []).filter((item) => item.active === true).map((item) => item.id),
    ...(captures.evidence || []).map((item) => item.id),
  ]);
  for (const key of Object.keys(scores))
    if (!expected.has(key)) add(issues, `report.scores.${key}`, "is not valid for this mode");
  for (const key of expected) {
    const score = scores[key];
    if (!object(score)) {
      add(issues, `report.scores.${key}`, "must be an evidence-backed score object");
      continue;
    }
    closed(score, ["value", "rationale", "evidence_ids"], `report.scores.${key}`, issues);
    if (!Number.isInteger(score.value) || score.value < 1 || score.value > 5)
      add(issues, `report.scores.${key}.value`, "must be an integer from 1 to 5");
    if (!text(score.rationale)) add(issues, `report.scores.${key}.rationale`, "is required");
    if (
      !Array.isArray(score.evidence_ids) ||
      score.evidence_ids.length === 0 ||
      score.evidence_ids.some((id) => !evidenceIds.has(id))
    )
      add(issues, `report.scores.${key}.evidence_ids`, "must cite known evidence");
    else {
      const requiredEvidence = requiredScoreEvidence(root, key, route, captures);
      const cited = new Set(score.evidence_ids);
      const missing = requiredEvidence.filter((id) => !cited.has(id));
      if (missing.length > 0)
        add(
          issues,
          `report.scores.${key}.evidence_ids`,
          `must cite the required ${key} evidence: ${missing.join(", ")}`
        );
    }
  }
}

function requiredScoreEvidence(root, key, route, captures) {
  const coverageById = new Map((route.coverage || []).map((item) => [item.id, item]));
  const activeCaptures = (captures.captures || []).filter((item) => item.active === true);
  const activeCaptureIds = new Set(activeCaptures.map((item) => item.id));
  const evidence = captures.evidence || [];
  const idsOfKind = (...kinds) =>
    evidence
      .filter((item) => kinds.includes(item.kind))
      .filter((item) => {
        const captureBoundAudit =
          item.kind === "pdf-document" ||
          (route.schema_version === 2 &&
            route.mode === "product-ui" &&
            ["accessibility-tree", "dom-audit"].includes(item.kind));
        if (!captureBoundAudit) return true;
        const audit = readEvidenceJson(root, item, `captures.evidence.${item.id}`, []);
        return audit?.capture_ids?.some((id) => activeCaptureIds.has(id));
      })
      .map((item) => item.id);
  if (key === "accessibility") return idsOfKind("accessibility-tree", "pdf-document");
  if (key === "consistency")
    return route.mode === "product-ui"
      ? idsOfKind("dom-audit")
      : idsOfKind("artifact-structural", "artifact-render", "pdf-document");
  if (key === "responsive") {
    const rendered = activeCaptures
      .filter((item) =>
        ["desktop", "tablet", "narrow", "device"].includes(
          coverageById.get(item.coverage_id)?.viewport
        )
      )
      .map((item) => item.id);
    return [
      ...rendered,
      ...(route.mode === "product-ui"
        ? idsOfKind("dom-audit")
        : idsOfKind("artifact-render", "pdf-document")),
    ];
  }
  if (key === "state-clarity") return activeCaptures.map((item) => item.id);
  if (key === "print-navigation") {
    return [
      ...activeCaptures
        .filter((item) => coverageById.get(item.coverage_id)?.viewport === "print")
        .map((item) => item.id),
      ...idsOfKind("artifact-structural", "artifact-render", "pdf-document"),
    ];
  }
  return activeCaptures.map((item) => item.id);
}

function validateFindings(root, findings, route, captures, outcome, issues, nativeObservations) {
  if (!Array.isArray(findings)) return add(issues, "report.findings", "must be an array");
  const captureById = new Map((captures.captures || []).map((item) => [item.id, item]));
  const evidenceById = new Map((captures.evidence || []).map((item) => [item.id, item]));
  const coverageById = new Map((route.coverage || []).map((item) => [item.id, item]));
  const ids = new Set();
  for (const [index, finding] of findings.entries()) {
    const at = `report.findings[${index}]`;
    if (!object(finding)) {
      add(issues, at, "must be an object");
      continue;
    }
    closed(
      finding,
      [
        "id",
        "subject_id",
        "region",
        "rule",
        "evidence_ids",
        "priority",
        "status",
        "owner",
        "summary",
        "remediation",
        "before_capture_id",
        "after_capture_id",
        "defer_reason",
        "defer_owner",
        "proof_assertion",
      ],
      at,
      issues
    );
    if (
      finding.proof_assertion !== undefined &&
      (typeof finding.proof_assertion !== "string" ||
        !PROOF_ASSERTION_PATTERN.test(finding.proof_assertion))
    )
      add(issues, `${at}.proof_assertion`, 'must be "state assertion clause N"');
    const expectedId = findingId(finding);
    if (finding.id !== expectedId || ids.has(finding.id))
      add(issues, `${at}.id`, `must equal deterministic identity ${expectedId}`);
    ids.add(finding.id);
    if (!PRIORITIES.has(finding.priority)) add(issues, `${at}.priority`, "is invalid");
    if (!FINDING_STATUSES.has(finding.status)) add(issues, `${at}.status`, "is invalid");
    if (!["design-critique", "qa", "review"].includes(finding.owner))
      add(issues, `${at}.owner`, "is invalid");
    if (
      !text(finding.subject_id) ||
      !text(finding.region) ||
      !text(finding.rule) ||
      !text(finding.summary) ||
      !text(finding.remediation)
    )
      add(issues, at, "requires subject_id, region, rule, summary, and remediation");
    if (!(route.subjects || []).some((subject) => subject.id === finding.subject_id))
      add(issues, `${at}.subject_id`, "must reference a route subject");
    if (!Array.isArray(finding.evidence_ids) || finding.evidence_ids.length === 0)
      add(issues, `${at}.evidence_ids`, "must cite evidence");
    else
      for (const id of finding.evidence_ids) {
        if (!captureById.has(id) && !evidenceById.has(id))
          add(issues, `${at}.evidence_ids`, `unknown evidence ${id}`);
        else {
          const citedSubject = captureById.has(id)
            ? coverageById.get(captureById.get(id).coverage_id)?.subject_id
            : evidenceById.get(id)?.subject_id;
          if (citedSubject !== finding.subject_id)
            add(
              issues,
              `${at}.evidence_ids`,
              `evidence ${id} belongs to subject ${citedSubject || "unknown"}, not ${finding.subject_id}`
            );
        }
      }
    if (["P0", "P1"].includes(finding.priority) && finding.status === "resolved") {
      const before = captureById.get(finding.before_capture_id);
      const after = captureById.get(finding.after_capture_id);
      const requiresPixelIdentity =
        route.schema_version === 2 &&
        route.mode === "product-ui" &&
        before?.kind === "screenshot" &&
        after?.kind === "screenshot";
      const resolvedVisualDifference =
        requiresPixelIdentity && before && after
          ? visualDifferenceForCaptures(root, before, after)
          : null;
      const requiresPdfPixels = (route.subjects || []).some(
        (subject) => subject.id === finding.subject_id && subject.artifact?.format === "pdf"
      );
      const subjectCoverage = new Set(
        (route.coverage || [])
          .filter((item) => item.subject_id === finding.subject_id)
          .map((item) => item.id)
      );
      if (
        !before ||
        !after ||
        before.sha256 === after.sha256 ||
        (requiresPdfPixels && !hasPdfVisualRemediation(root, before, after, nativeObservations)) ||
        (requiresPixelIdentity &&
          (!sha256(before.pixel_sha256) ||
            !sha256(after.pixel_sha256) ||
            before.pixel_sha256 === after.pixel_sha256 ||
            (!isMaterialVisualDifference(resolvedVisualDifference) &&
              !isLocalizedNativeRemediation(
                resolvedVisualDifference,
                before,
                after,
                nativeObservations
              ) &&
              !hasMaestroLabelChange(
                root,
                before,
                after,
                resolvedVisualDifference,
                coverageById.get(before.coverage_id),
                coverageById.get(after.coverage_id),
                finding
              ) &&
              !hasNativeElementRegionRemediation(
                root,
                finding,
                before,
                after,
                nativeObservations
              ) &&
              !isHorizontalOverflowRemediation(
                root,
                finding,
                route,
                evidenceById,
                resolvedVisualDifference,
                before,
                after,
                nativeObservations
              )))) ||
        before.coverage_id !== after.coverage_id ||
        !subjectCoverage.has(before.coverage_id) ||
        before.active !== false ||
        after.active !== true ||
        !Number.isInteger(before.round) ||
        !Number.isInteger(after.round) ||
        before.round >= after.round ||
        !isRfc3339DateTime(before.captured_at) ||
        !isRfc3339DateTime(after.captured_at) ||
        compareRfc3339DateTimes(before.captured_at, after.captured_at) >= 0 ||
        !finding.evidence_ids.includes(before.id) ||
        !finding.evidence_ids.includes(after.id)
      )
        add(
          issues,
          at,
          "resolved P0/P1 requires chronologically ordered, distinct before and after capture hashes, including decoded pixels for product UI; decoded pixels must differ materially"
        );
    }
    if (
      finding.status === "deferred" &&
      (!text(finding.defer_reason) || !text(finding.defer_owner))
    )
      add(issues, at, "deferred findings require reason and owner");
  }
  if (
    outcome === "passed" &&
    findings.some(
      (f) =>
        f.owner === "design-critique" &&
        ["P0", "P1"].includes(f.priority) &&
        ["open", "deferred", "dismissed"].includes(f.status)
    )
  )
    add(
      issues,
      "report.outcome",
      "passed cannot contain open or deferred P0/P1 findings, or dismissed Design Critique P0/P1 findings"
    );
}

function visualDifferenceForCaptures(root, before, after) {
  try {
    const beforeFile = readBoundFile(root, before.path, "before capture", []);
    const afterFile = readBoundFile(root, after.path, "after capture", []);
    if (!beforeFile || !afterFile) return null;
    return visualDifference(
      inspectMediaOnce(beforeFile, "png", inspectPngVisualBytes),
      inspectMediaOnce(afterFile, "png", inspectPngVisualBytes)
    );
  } catch {
    return null;
  }
}

function hasPdfVisualRemediation(root, before, after, observations) {
  const left = observations?.get(before?.id)?.pdf?.manifest.pages;
  const right = observations?.get(after?.id)?.pdf?.manifest.pages;
  if (!left || !right) return false;
  try {
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
      const first = left[index],
        second = right[index];
      if (first && second) {
        if (first.pixel_sha256 === second.pixel_sha256) continue;
        const a = readBoundFile(root, first.path, "PDF before page", []);
        const b = readBoundFile(root, second.path, "PDF after page", []);
        if (
          a &&
          b &&
          isMaterialVisualDifference(
            visualDifference(
              inspectMediaOnce(a, "png", inspectPngVisualBytes),
              inspectMediaOnce(b, "png", inspectPngVisualBytes)
            )
          )
        )
          return true;
      } else {
        const page = first || second;
        const file = readBoundFile(root, page.path, "PDF added or removed page", []);
        if (file) {
          try {
            validateMeaningfulVisual(inspectMediaOnce(file, "png", inspectPngVisualBytes));
            return true;
          } catch {
            /* blank page is not remediation */
          }
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isMaterialVisualDifference(difference) {
  return (
    difference !== null &&
    difference.distance >= MIN_CROSS_STATE_VISUAL_DISTANCE &&
    difference.changedTileRatio >= MIN_CROSS_STATE_CHANGED_TILE_RATIO
  );
}

// A localized fix can be meaningful while unchanged page chrome dilutes its
// whole-viewport average. Only observations verified by validateCaptures qualify;
// neither a caller flag nor a reported native provenance label grants this path.
// All other capture, normalized-audit and reviewer failures still reject the gate.
function isLocalizedNativeRemediation(difference, before, after, nativeObservations) {
  return (
    nativeObservations?.get(before.id)?.verified === true &&
    nativeObservations.get(after.id)?.verified === true &&
    [before, after].every((capture) =>
      ["accessibility-tree", "dom-audit"].every(
        (kind) => nativeObservations.get(capture.id).normalizedAuditCounts?.get(kind) === 1
      )
    ) &&
    before.width === after.width &&
    before.height === after.height &&
    difference !== null &&
    difference.changedTileRatio >= MIN_CROSS_STATE_CHANGED_TILE_RATIO
  );
}

// A localized fix in a large page can change one viewport tile, below the
// localized changed-tile floor. A resolved finding may name its proof element
// with proof_assertion, the native visibility label of one visibly asserted
// clause. Only that clause is compared: both verified native captures must
// assert it with the same locator and retained visual_bounds, origin and
// width must match, and differing heights use their measured union. The
// region must meet the 1% visible-area floor, and both regional crops must
// pass the unchanged meaningful-image, changed-tile and 32 full-contrast pixel
// support floors. Without proof_assertion this path is unavailable.
const PROOF_ASSERTION_PATTERN = /^state assertion clause [1-9][0-9]{0,2}$/;
function hasNativeElementRegionRemediation(root, finding, before, after, nativeObservations) {
  const left = nativeObservations?.get(before.id);
  const right = nativeObservations?.get(after.id);
  const label = finding.proof_assertion;
  if (
    typeof label !== "string" ||
    !PROOF_ASSERTION_PATTERN.test(label) ||
    left?.verified !== true ||
    right?.verified !== true ||
    ![left, right].every((observation) =>
      ["accessibility-tree", "dom-audit"].every(
        (kind) => observation.normalizedAuditCounts?.get(kind) === 1
      )
    ) ||
    before.full_page ||
    after.full_page ||
    before.width !== after.width ||
    before.height !== after.height ||
    !isDeepStrictEqual(left.manifest.page.css_viewport, right.manifest.page.css_viewport)
  )
    return false;
  const index = Number(label.slice("state assertion clause ".length)) - 1;
  const assertedBounds = (observation) => {
    const clause = observation.assertion?.all?.[index];
    if (clause?.expect?.kind !== "visible") return null;
    const bounds = observation.manifest.page.state_assertion.visibility.checks.find(
      (check) => check.label === label
    )?.visual_bounds;
    return bounds ? { locator: JSON.stringify(clause.locator), bounds } : null;
  };
  const a = assertedBounds(left);
  const b = assertedBounds(right);
  if (
    !a ||
    !b ||
    // Both captures read one canonical coverage assertion, so valid evidence
    // cannot disagree here. Keep the guard in case that binding ever changes.
    a.locator !== b.locator ||
    a.bounds.x !== b.bounds.x ||
    a.bounds.y !== b.bounds.y ||
    a.bounds.width !== b.bounds.width
  )
    return false;
  const region = { ...a.bounds, height: Math.max(a.bounds.height, b.bounds.height) };
  return (
    region.width * region.height >=
      before.width * before.height * PRODUCT_UI_VISUAL_THRESHOLDS.minMeaningfulPixelRatio &&
    hasMaterialNativeRegionChange(root, { capture: before }, { capture: after }, region, true)
  );
}

// A document-level horizontal-overflow fix can remove only a scrollbar strip,
// which no decoded-pixel floor can see. For web product UI this path replaces
// only that floor with checker-recomputed geometry: the finding must cite the
// normalized DOM audits of both captures, each audit must bind its capture's
// verified raw probe and re-normalize exactly, the before probe must measure
// scroll width above client width with no other failed check, and the after
// probe must pass the overflow check at the identical viewport. Finding text,
// rules and caller fields never identify an overflow finding; every other
// resolution binding still applies.
function isHorizontalOverflowRemediation(
  root,
  finding,
  route,
  evidenceById,
  difference,
  before,
  after,
  nativeObservations
) {
  const subject = (route.subjects || []).find((item) => item.id === finding.subject_id);
  if (
    subject?.platform !== "web" ||
    difference === null ||
    before.width !== after.width ||
    before.height !== after.height ||
    nativeObservations?.get(before.id)?.verified !== true ||
    nativeObservations.get(after.id)?.verified !== true ||
    ![before, after].every((capture) =>
      ["accessibility-tree", "dom-audit"].every(
        (kind) => nativeObservations.get(capture.id).normalizedAuditCounts?.get(kind) === 1
      )
    )
  )
    return false;
  const beforeViewport = citedDomAuditViewport(
    root,
    finding,
    evidenceById,
    before,
    nativeObservations
  );
  const afterViewport = citedDomAuditViewport(
    root,
    finding,
    evidenceById,
    after,
    nativeObservations
  );
  return (
    beforeViewport !== null &&
    afterViewport !== null &&
    // Overflow must be the before audit's only failure, so a finding about a
    // different check cannot ride on an audit that also happens to overflow.
    onlyOverflowFails(beforeViewport.audit) &&
    beforeViewport.audit.findings.length === 1 &&
    isDocumentHorizontalOverflow(beforeViewport.audit.findings[0]) &&
    beforeViewport.viewport.scroll_width > beforeViewport.viewport.client_width &&
    afterViewport.audit.checks?.overflow === true &&
    !afterViewport.audit.findings.some(isDocumentHorizontalOverflow) &&
    afterViewport.viewport.scroll_width === afterViewport.viewport.client_width &&
    beforeViewport.viewport.inner_width === before.width &&
    afterViewport.viewport.inner_width === after.width &&
    beforeViewport.viewport.client_width === afterViewport.viewport.client_width
  );
}

function onlyOverflowFails(audit) {
  const checks = Object.entries(audit.checks || {});
  return (
    checks.length > 1 &&
    checks.every(([name, passed]) => (name === "overflow" ? passed === false : passed === true))
  );
}

function isDocumentHorizontalOverflow(item) {
  return (
    item?.check === "overflow" &&
    item.code === "horizontal-overflow" &&
    item.locator === "document.documentElement"
  );
}

// Returns the recomputed viewport of the one cited schema-2 DOM audit for a
// capture, or null unless it binds that capture's trusted raw DOM probe.
function citedDomAuditViewport(root, finding, evidenceById, capture, nativeObservations) {
  try {
    const trustedRaw = nativeObservations.get(capture.id)?.manifest?.raw_evidence?.dom_audit;
    if (!object(trustedRaw)) return null;
    const cited = [];
    for (const id of finding.evidence_ids) {
      const entry = evidenceById.get(id);
      if (entry?.kind !== "dom-audit" || entry.subject_id !== finding.subject_id) continue;
      const file = readBoundFile(root, entry.path, "overflow proof audit", []);
      if (!file || file.sha256 !== entry.sha256 || file.bytes.length > MAX_JSON_BYTES) return null;
      const audit = JSON.parse(file.bytes.toString("utf8"));
      if (!Array.isArray(audit?.capture_ids) || !audit.capture_ids.includes(capture.id)) continue;
      cited.push(audit);
    }
    if (cited.length !== 1) return null;
    const [audit] = cited;
    if (
      audit.schema_version !== 2 ||
      audit.subject_id !== finding.subject_id ||
      !isDeepStrictEqual(audit.capture_ids, [capture.id]) ||
      !isDeepStrictEqual(audit.raw, trustedRaw) ||
      !Array.isArray(audit.findings)
    )
      return null;
    const rawFile = readBoundFile(
      root,
      audit.raw.path,
      "overflow proof raw audit",
      [],
      MAX_RAW_AUDIT_BYTES
    );
    if (!rawFile || rawFile.sha256 !== audit.raw.sha256) return null;
    const recomputed = normalizeAuditBytes(rawFile.bytes, {
      path: audit.raw.path,
      sha256: rawFile.sha256,
    });
    if (!isDeepStrictEqual(audit, recomputed)) return null;
    const viewport = JSON.parse(rawFile.bytes.toString("utf8")).observations?.viewport;
    return object(viewport) ? { audit: recomputed, viewport } : null;
  } catch {
    return null;
  }
}

function inspectMediaOnce(file, profile, inspect) {
  const cacheKey = `${profile}:${file.sha256}`;
  let cached = activeReadCache?.media.get(cacheKey);
  if (!cached) {
    try {
      cached = { value: inspect(file.bytes) };
    } catch (error) {
      cached = { error: error instanceof Error ? error.message : String(error) };
    }
    activeReadCache?.media.set(cacheKey, cached);
  }
  if (cached.error !== undefined) throw new Error(cached.error);
  return cached.value;
}

function validateCaptureBytes(root, item, label, issues, options = {}) {
  if (!object(item) || !text(item.path)) return;
  const file = readBoundFile(root, item.path, `${label}.path`, []);
  if (!file) return;
  try {
    if (item.kind === "screenshot") {
      if (options.webViewport) {
        const header = inspectPngHeaderBytes(file.bytes);
        validateViewport(options.webViewport, header.width, header.height);
      }
      const dimensions = inspectMediaOnce(file, "png", inspectPngVisualBytes);
      if (dimensions.width !== item.width || dimensions.height !== item.height)
        add(
          issues,
          label,
          `declared dimensions must equal ${dimensions.width}x${dimensions.height}`
        );
      return dimensions;
    }
    if (item.kind === "pdf") {
      const inspected = inspectMediaOnce(file, "pdf", inspectPdfBytes);
      if (!positiveInt(item.pages) || item.pages !== inspected.pages)
        add(issues, label, `declared pages must equal ${inspected.pages}`);
      return inspected;
    }
  } catch (error) {
    add(issues, label, error.message);
  }
}

function validateProductUiViewport(
  item,
  coverage,
  subjects,
  mode,
  routeSchemaVersion,
  decoded,
  label,
  issues,
  loadingContentVerified = false
) {
  if (mode !== "product-ui" || routeSchemaVersion !== 2 || !coverage) return;
  if (item.kind !== "screenshot") {
    add(issues, `${label}.kind`, "product UI coverage requires a screenshot");
    return;
  }
  if (!decoded || !positiveInt(decoded.width)) return;
  if (!sha256(item.pixel_sha256) || item.pixel_sha256 !== decoded.pixelSha256)
    add(issues, `${label}.pixel_sha256`, "must equal the canonical decoded-pixel SHA-256");
  if (
    decoded.pixelSha256 === null ||
    decoded.visiblePixels === null ||
    decoded.hasVisualVariation === null
  )
    add(issues, label, "product UI screenshots must use 8-bit grayscale, RGB, or RGBA pixels");
  else {
    const visibleRatio = decoded.visiblePixels / decoded.totalPixels;
    if (visibleRatio < MIN_VISIBLE_PIXEL_RATIO)
      add(
        issues,
        label,
        `product UI screenshot effective visible coverage must be at least ${Math.round(MIN_VISIBLE_PIXEL_RATIO * 100)}% of the image`
      );
    if (!decoded.hasVisualVariation)
      add(issues, label, "product UI screenshot must contain non-uniform visible content");
    if (
      decoded.meaningfulPixelRatio === null ||
      (decoded.meaningfulPixelRatio < MIN_MEANINGFUL_PIXEL_RATIO && !loadingContentVerified)
    )
      add(
        issues,
        label,
        `product UI screenshot meaningful pixels must cover at least ${MIN_MEANINGFUL_PIXEL_RATIO * 100}%`
      );
    if (
      decoded.meaningfulTileRatio === null ||
      decoded.meaningfulTileRatio < MIN_MEANINGFUL_TILE_RATIO
    )
      add(
        issues,
        label,
        `product UI screenshot meaningful content must occupy at least ${MIN_MEANINGFUL_TILE_RATIO * 100}% of spatial tiles`
      );
    if (!Number.isSafeInteger(decoded.colorBucketCount) || decoded.colorBucketCount < 2)
      add(
        issues,
        label,
        "product UI screenshot must contain at least two meaningful color buckets"
      );
    if (
      !Number.isSafeInteger(decoded.luminanceRange) ||
      decoded.luminanceRange < MIN_LUMINANCE_RANGE
    )
      add(
        issues,
        label,
        `product UI screenshot luminance range must be at least ${MIN_LUMINANCE_RANGE}`
      );
  }
  const platform = subjects.get(coverage.subject_id)?.platform;
  if (platform === "web") {
    try {
      validateViewport(coverage.viewport, decoded.width, decoded.height);
    } catch (error) {
      add(issues, label, error.message);
    }
    return;
  }
  const bounds =
    platform === "mobile" && coverage.viewport === "device" ? PRODUCT_UI_DEVICE_BOUNDS : null;
  if (!bounds) return;
  if (bounds.min && decoded.width < bounds.min)
    add(
      issues,
      label,
      `${coverage.viewport} product UI capture width must be at least ${bounds.min} pixels; decoded width is ${decoded.width}`
    );
  if (bounds.max && decoded.width > bounds.max)
    add(
      issues,
      label,
      `${coverage.viewport} product UI capture width must be at most ${bounds.max} pixels; decoded width is ${decoded.width}`
    );
  if (bounds.minHeight && decoded.height < bounds.minHeight)
    add(
      issues,
      label,
      `${coverage.viewport} product UI capture height must be at least ${bounds.minHeight} pixels; decoded height is ${decoded.height}`
    );
}

function validateHumanReport(
  root,
  human,
  report,
  reportFile,
  capturesFile,
  reviewsFile,
  reviewState,
  options,
  issues
) {
  if (!object(human) || !text(human.path))
    return add(issues, "report.human_report", "requires an HTML path");
  const htmlFile = readBoundFile(root, human.path, "report.human_report.path", issues);
  if (!htmlFile) return;
  const inspection = inspectHtmlArtifact(htmlFile.bytes, { expectedKind: "report" });
  for (const item of inspection.issues || [])
    add(issues, `report.human_report${item.path || ""}`, item.message);
  const metadata = inspection.metadata;
  if (!metadata) return;
  if (
    metadata.generator?.name !== "pm:design-critique" ||
    (!currentNativeEvidenceVersion(metadata.generator?.version) &&
      !(
        options.frozenPredecessor === true &&
        HISTORICAL_CAPTURE_PRODUCER_VERSIONS.has(metadata.generator?.version)
      ))
  )
    add(
      issues,
      "report.human_report",
      `metadata generator must be pm:design-critique ${PLUGIN_VERSION}`
    );
  if (
    metadata.source?.path !== reportFile.relative ||
    metadata.source?.sha256 !== `sha256:${reportFile.sha256}`
  )
    add(issues, "report.human_report", "metadata source must bind the exact report JSON");
  if (
    !(metadata.evidence || []).some(
      (item) =>
        item.path === capturesFile.relative && item.sha256 === `sha256:${capturesFile.sha256}`
    )
  )
    add(issues, "report.human_report", "metadata evidence must bind the exact captures manifest");
  if (
    report.schema_version === 2 &&
    (!reviewsFile ||
      !(metadata.evidence || []).some(
        (item) =>
          item.path === reviewsFile.relative && item.sha256 === `sha256:${reviewsFile.sha256}`
      ))
  )
    add(issues, "report.human_report", "metadata evidence must bind the exact reviews manifest");
  const rawHtml = htmlFile.bytes.toString("utf8");
  const html = structuralMarkup(rawHtml);
  const css = [...rawHtml.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((match) => match[1])
    .join("\n");
  for (const observation of options.nativeObservations?.values() || []) {
    if (!observation.pdf || observation.active !== true) continue;
    const { manifest, raw } = observation.pdf;
    const marker = visibleMarker(
      html,
      {
        "data-dc-pdf-capture": manifest.capture.id,
        "data-dc-pdf-observation-sha256": manifest.observation.sha256,
      },
      css
    );
    const required = [
      `${manifest.capture.pages} pages`,
      ...normalizePdfAudit(manifest, raw).limitations,
    ];
    if (
      !marker ||
      required.some((text) => !normalizeVisible(marker.text).includes(normalizeText(text)))
    )
      add(
        issues,
        "report.human_report",
        `visible PDF evidence ${manifest.capture.id} must state its complete page count and actual accessibility assurance limits`
      );
  }
  if (report.schema_version === 2) {
    const assurance = visibleMarker(
      html,
      { "data-dc-review-assurance": report.review_assurance },
      css
    );
    if (
      !assurance ||
      !normalizeVisible(assurance.text).includes(normalizeText(report.review_assurance))
    )
      add(
        issues,
        "report.human_report",
        "visible reviewer assurance must state the workflow-attested non-cryptographic level"
      );
  }
  const outcome = visibleMarker(html, { "data-dc-outcome": report.outcome }, css);
  if (!outcome || normalizeVisible(outcome.text).toLowerCase() !== report.outcome)
    add(issues, "report.human_report", "visible outcome marker must match report JSON");
  const coverage = visibleMarker(
    html,
    {
      "data-dc-coverage": String(report.coverage?.percent),
    },
    css
  );
  if (!coverage || !normalizeVisible(coverage.text).includes(`${report.coverage?.percent}%`))
    add(issues, "report.human_report", "visible coverage marker must match report JSON");
  const nextAction = visibleMarker(
    html,
    {
      "data-dc-next-action-sha256": digest(Buffer.from(report.next_action || "")),
    },
    css
  );
  if (!nextAction || !normalizeVisible(nextAction.text).includes(normalizeText(report.next_action)))
    add(issues, "report.human_report", "visible next action must match report JSON");
  const topIssue = visibleMarker(
    html,
    {
      "data-dc-top-issue-sha256": digest(Buffer.from(report.top_issue || "")),
    },
    css
  );
  if (!topIssue || !normalizeVisible(topIssue.text).includes(normalizeText(report.top_issue)))
    add(issues, "report.human_report", "visible top issue must match report JSON");
  for (const [key, score] of Object.entries(report.scores || {})) {
    const marker = visibleMarker(
      html,
      {
        "data-dc-score-key": key,
        "data-dc-score-value": score.value,
      },
      css
    );
    if (!marker || !normalizeVisible(marker.text).includes(normalizeText(score.rationale)))
      add(issues, "report.human_report", `visible score ${key} must match report JSON`);
  }
  for (const finding of report.findings || []) {
    const projection = findingProjection(finding);
    const marker = visibleMarker(
      html,
      {
        "data-dc-finding-id": finding.id,
        "data-dc-finding-priority": finding.priority,
        "data-dc-finding-status": finding.status,
        "data-dc-finding-sha256": digest(Buffer.from(JSON.stringify(projection))),
      },
      css
    );
    const visibleText = normalizeVisible(marker?.text || "");
    if (
      !marker ||
      !findingVisibleText(finding).every((value) => visibleText.includes(normalizeText(value)))
    )
      add(issues, "report.human_report", `missing visible finding ${finding.id}`);
  }
  for (const row of reviewState?.rows || []) {
    const projection = reviewProjection(row);
    const marker = visibleMarker(
      html,
      {
        "data-dc-review-id": row.review.review_id,
        "data-dc-perspective": row.review.perspective,
        "data-dc-review-sha256": digest(Buffer.from(canonicalJson(projection))),
      },
      css
    );
    const visibleText = normalizeVisible(marker?.text || "");
    if (
      !marker ||
      ![
        row.review.perspective,
        row.review.execution?.assurance,
        row.review.execution?.runtime?.model,
        reviewSummary(row.review),
        String(row.resultState.findings.length),
      ].every((value) => visibleText.includes(normalizeText(value)))
    )
      add(issues, "report.human_report", `missing visible review ${row.review.review_id}`);
  }
  for (const row of Array.isArray(report.reconciliation) ? report.reconciliation : []) {
    const projection = reconciliationProjection(row);
    const marker = visibleMarker(
      html,
      {
        "data-dc-reconciliation-id": row.id,
        "data-dc-reconciliation-sha256": digest(Buffer.from(canonicalJson(projection))),
      },
      css
    );
    const visibleText = normalizeVisible(marker?.text || "");
    if (
      !marker ||
      ![
        row.agreement,
        row.disposition,
        row.rationale,
        row.final_finding_id,
        ...(Array.isArray(row.source_finding_refs) ? row.source_finding_refs : []).map(
          (ref) => `${ref?.review_id}:${ref?.finding_id}`
        ),
      ].every((value) => visibleText.includes(normalizeText(value)))
    )
      add(issues, "report.human_report", `missing visible reconciliation ${row.id}`);
  }
  if (options.verifyBrowser !== false) {
    try {
      const markers = options.markerProbe
        ? options.markerProbe(htmlFile.path)
        : probeDataMarkerVisibility(
            resolveBrowser(options.browserPath),
            htmlFile.path,
            path.dirname(htmlFile.path)
          );
      validateRenderedMarkers(markers, report, reviewState, issues);
    } catch (error) {
      add(
        issues,
        "report.human_report",
        `cannot verify rendered marker visibility: ${error.message}`
      );
    }
  }
}

function validateRenderedMarkers(markers, report, reviewState, issues) {
  const expected = [
    ...(report.schema_version === 2
      ? [
          {
            attributes: { "data-dc-review-assurance": report.review_assurance },
            requiredText: [report.review_assurance],
          },
        ]
      : []),
    {
      attributes: { "data-dc-outcome": report.outcome },
      exactText: report.outcome,
      firstScreen: true,
    },
    {
      attributes: { "data-dc-coverage": String(report.coverage?.percent) },
      requiredText: [`${report.coverage?.percent}%`],
      firstScreen: true,
    },
    {
      attributes: {
        "data-dc-top-issue-sha256": digest(Buffer.from(report.top_issue || "")),
      },
      requiredText: [report.top_issue],
      firstScreen: true,
    },
    {
      attributes: {
        "data-dc-next-action-sha256": digest(Buffer.from(report.next_action || "")),
      },
      requiredText: [report.next_action],
      firstScreen: true,
    },
    ...Object.entries(report.scores || {}).map(([key, score]) => ({
      attributes: {
        "data-dc-score-key": key,
        "data-dc-score-value": String(score.value),
      },
      requiredText: [score.rationale],
    })),
    ...(report.findings || []).map((finding) => ({
      attributes: {
        "data-dc-finding-id": finding.id,
        "data-dc-finding-priority": finding.priority,
        "data-dc-finding-status": finding.status,
        "data-dc-finding-sha256": digest(Buffer.from(JSON.stringify(findingProjection(finding)))),
      },
      requiredText: findingVisibleText(finding),
    })),
    ...(reviewState?.rows || []).map((row) => ({
      attributes: {
        "data-dc-review-id": row.review.review_id,
        "data-dc-perspective": row.review.perspective,
        "data-dc-review-sha256": digest(Buffer.from(canonicalJson(reviewProjection(row)))),
      },
      requiredText: [
        row.review.perspective,
        row.review.execution?.assurance,
        row.review.execution?.runtime?.model,
        reviewSummary(row.review),
        String(row.resultState.findings.length),
      ],
    })),
    ...(Array.isArray(report.reconciliation) ? report.reconciliation : []).map((row) => ({
      attributes: {
        "data-dc-reconciliation-id": row.id,
        "data-dc-reconciliation-sha256": digest(
          Buffer.from(canonicalJson(reconciliationProjection(row)))
        ),
      },
      requiredText: [
        row.agreement,
        row.disposition,
        row.rationale,
        row.final_finding_id,
        ...(Array.isArray(row.source_finding_refs) ? row.source_finding_refs : []).map(
          (ref) => `${ref?.review_id}:${ref?.finding_id}`
        ),
      ],
    })),
  ];
  for (const item of expected) {
    const { attributes } = item;
    const matches = markers.filter((marker) =>
      Object.entries(attributes).every(([name, value]) => marker.attributes?.[name] === value)
    );
    const renderedText = normalizeText(
      (item.firstScreen ? matches[0]?.firstScreenText : matches[0]?.text) || ""
    );
    const textMatches = item.exactText
      ? renderedText.toLowerCase() === normalizeText(item.exactText).toLowerCase()
      : (item.requiredText || []).every((value) =>
          renderedText.includes(normalizeText(value || ""))
        );
    if (
      matches.length !== 1 ||
      matches[0].visible !== true ||
      (item.firstScreen && matches[0].inViewport !== true) ||
      !textMatches
    )
      add(
        issues,
        "report.human_report",
        `rendered marker ${JSON.stringify(attributes)} must exist exactly once with matching visible text${item.firstScreen ? " in the first screenful" : ""}`
      );
  }
}

function hasDataValue(html, attribute, value) {
  const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${attribute}=["']${escaped}["']`, "i").test(html);
}

function visibleMarker(html, attributes, css) {
  const firstAttribute = Object.keys(attributes)[0];
  const pattern = new RegExp(
    `<([a-z][a-z0-9-]*)\\b(?=[^>]*\\b${firstAttribute}=["'])[^>]*>([\\s\\S]*?)<\\/\\1>`,
    "gi"
  );
  for (const match of String(html).matchAll(pattern)) {
    const opening = match[0].slice(0, match[0].indexOf(">") + 1);
    if (!Object.entries(attributes).every(([name, value]) => hasDataValue(opening, name, value)))
      continue;
    if (hiddenMarkup(opening, css) || hiddenAncestorAt(html, match.index, css)) continue;
    const visibleInner = removeHiddenSubtrees(match[2], css);
    const textValue = visibleInner.replace(/<[^>]+>/g, " ");
    if (normalizeVisible(textValue)) return { text: textValue };
  }
  return null;
}

function hiddenAncestorAt(html, targetIndex, css) {
  const stack = [];
  const voidTags = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "source",
    "track",
    "wbr",
  ]);
  for (const match of html.slice(0, targetIndex).matchAll(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi)) {
    const token = match[0];
    const name = match[1].toLowerCase();
    if (token.startsWith("</")) {
      const index = stack.map((item) => item.name).lastIndexOf(name);
      if (index >= 0) stack.splice(index);
    } else if (!token.endsWith("/>") && !voidTags.has(name)) {
      stack.push({ name, hidden: hiddenMarkup(token, css) });
    }
  }
  return stack.some((item) => item.hidden);
}

function hiddenMarkup(opening, css) {
  if (
    /\bhidden(?:\s|=|\/?>)|\baria-hidden=["']true["']|style=["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0)/i.test(
      opening
    )
  )
    return true;
  const classes =
    opening
      .match(/\bclass=["']([^"']*)["']/i)?.[1]
      ?.split(/\s+/)
      .filter(Boolean) || [];
  const id = opening.match(/\bid=["']([^"']+)["']/i)?.[1];
  return [
    ...classes.map((value) => `\\.${escapeRegex(value)}`),
    ...(id ? [`#${escapeRegex(id)}`] : []),
  ].some((selector) =>
    new RegExp(
      `${selector}(?:[^,{]*)\\{[^}]*(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden|opacity\\s*:\\s*0)`,
      "i"
    ).test(css)
  );
}

function removeHiddenSubtrees(html, css) {
  let output = String(html);
  let previous;
  do {
    previous = output;
    output = output.replace(
      /<([a-z][a-z0-9-]*)\b([^>]*)>([\s\S]*?)<\/\1>/gi,
      (whole, name, attrs) => (hiddenMarkup(`<${name}${attrs}>`, css) ? "" : whole)
    );
  } while (output !== previous);
  return output;
}

const NAMED_VISIBLE_ENTITIES = Object.freeze({
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
});

// Decode HTML entities in one pass, so "&amp;lt;" becomes the literal "&lt;"
// and is never decoded a second time into "<".
function decodeVisibleEntity(entity, name) {
  const lower = name.toLowerCase();
  if (Object.hasOwn(NAMED_VISIBLE_ENTITIES, lower)) return NAMED_VISIBLE_ENTITIES[lower];
  const codePoint = lower.startsWith("#x")
    ? Number.parseInt(lower.slice(2), 16)
    : Number.parseInt(lower.slice(1), 10);
  return codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)
    ? String.fromCodePoint(codePoint)
    : entity;
}

// Report JSON and other plain text keep their original normalization, which
// decodes only &nbsp; and &amp;. JSON that quotes those two therefore matches
// HTML that does not escape them again. Every other entity is decoded only in
// text read from HTML source, by normalizeVisible.
function normalizeText(value) {
  return String(value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeVisible(value) {
  return String(value)
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[0-9a-f]{1,6});/gi, decodeVisibleEntity)
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findingProjection(finding) {
  return {
    id: finding.id,
    priority: finding.priority,
    status: finding.status,
    owner: finding.owner,
    summary: finding.summary,
    remediation: finding.remediation,
    evidence_ids: finding.evidence_ids,
    before_capture_id: finding.before_capture_id || null,
    after_capture_id: finding.after_capture_id || null,
    // Present only when cited, so existing report hashes stay unchanged.
    ...(finding.proof_assertion !== undefined && { proof_assertion: finding.proof_assertion }),
  };
}

function findingVisibleText(finding) {
  return [
    finding.summary,
    finding.remediation,
    finding.owner,
    ...finding.evidence_ids,
    ...(typeof finding.proof_assertion === "string" ? [finding.proof_assertion] : []),
  ];
}

function reviewSummary(review) {
  return review?.perspective === "primary"
    ? review.result?.summary || ""
    : review?.result?.first_impression || "";
}

function reviewProjection(row) {
  return {
    review_id: row.review.review_id,
    perspective: row.review.perspective,
    round: row.round,
    execution_mode: row.review.execution?.mode,
    assurance: row.review.execution?.assurance,
    model: row.review.execution?.runtime?.model,
    summary: reviewSummary(row.review),
    finding_count: row.resultState.findings.length,
  };
}

function reconciliationProjection(row) {
  return {
    id: row.id,
    agreement: row.agreement,
    disposition: row.disposition,
    rationale: row.rationale,
    source_finding_refs: Array.isArray(row.source_finding_refs) ? row.source_finding_refs : [],
    final_finding_id: row.final_finding_id,
  };
}

function deriveTopIssue(report) {
  const priority = { P0: 0, P1: 1, P2: 2, P3: 3 };
  const unresolved = (report.findings || [])
    .filter(
      (finding) =>
        finding.owner === "design-critique" && ["open", "deferred"].includes(finding.status)
    )
    .sort(
      (left, right) =>
        priority[left.priority] - priority[right.priority] || left.id.localeCompare(right.id)
    );
  if (unresolved[0]) return unresolved[0].summary;
  if (report.outcome !== "passed" && text(report.reason)) return report.reason;
  return "No unresolved design issue.";
}

function findingId(finding) {
  const material = JSON.stringify([
    finding.subject_id || "",
    finding.region || "",
    finding.rule || "",
    [...(finding.evidence_ids || [])].sort(),
  ]);
  return `dc-${crypto.createHash("sha256").update(material).digest("hex").slice(0, 16)}`;
}

function reconciliationId(row) {
  const refs = (Array.isArray(row.source_finding_refs) ? row.source_finding_refs : [])
    .map((ref) => [ref?.review_id || "", ref?.finding_id || ""])
    .sort((left, right) => `${left[0]}:${left[1]}`.localeCompare(`${right[0]}:${right[1]}`));
  const material = canonicalJson([
    row.subject_id || "",
    row.region || "",
    row.rule || "",
    uniqueSorted(row.coverage_ids || []),
    refs,
  ]);
  return `dcr-${crypto.createHash("sha256").update(material).digest("hex").slice(0, 16)}`;
}

function reviewId(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._:-]{2,127}$/.test(value);
}

function boundedText(value, max) {
  return text(value) && Buffer.byteLength(value, "utf8") <= max;
}

function uniqueTextArray(value, maxLength) {
  return boundedUniqueTextArray(value, maxLength, false);
}

function boundedUniqueTextArray(value, maxLength, allowEmpty) {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.length <= maxLength &&
    value.every((item) => boundedText(item, 500)) &&
    new Set(value).size === value.length
  );
}

function uniqueSorted(value) {
  const items = Array.isArray(value) ? value : [];
  return [...new Set(items.filter((item) => typeof item === "string"))].sort();
}

function sameStringSet(left, right) {
  return isDeepStrictEqual(uniqueSorted(left), uniqueSorted(right));
}

function readJsonFile(root, rel, label, issues) {
  const file = readBoundFile(root, rel, label, issues);
  if (!file) return null;
  if (file.bytes.length > MAX_JSON_BYTES) {
    add(issues, label, `JSON exceeds ${MAX_JSON_BYTES} bytes`);
    return null;
  }
  try {
    return { ...file, value: JSON.parse(file.bytes.toString("utf8")) };
  } catch (error) {
    add(issues, label, `invalid JSON: ${error.message}`);
    return null;
  }
}

function readBoundFile(root, rel, label, issues, maxBytes = MAX_EVIDENCE_BYTES) {
  if (!text(rel) || path.isAbsolute(rel)) {
    add(issues, label, "must be a relative path");
    return null;
  }
  const resolved = path.resolve(root, rel);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    add(issues, label, "escapes the project root");
    return null;
  }
  try {
    const cacheKey = path.relative(root, resolved).split(path.sep).join("/");
    const cached = activeReadCache?.files.get(cacheKey);
    if (cached && cached.bytes.length > maxBytes)
      throw new Error(`input exceeds ${maxBytes}-byte budget`);
    const loaded =
      cached ||
      readProjectInput(root, cacheKey, maxBytes, {
        allowManagedDirectoryPointers: isManagedCaptureMemberPath(cacheKey),
        managedDirectoryVerificationContext: activeReadCache?.projectInputVerificationContext,
      });
    const file = cached || { path: loaded.path, bytes: loaded.bytes };
    if (!cached) {
      file.sha256 = digest(file.bytes);
      if (activeReadCache) {
        if (activeReadCache.bytes + file.bytes.length > MAX_CACHE_BYTES)
          throw new Error(`aggregate evidence exceeds the ${MAX_CACHE_BYTES}-byte cache budget`);
        activeReadCache.files.set(cacheKey, file);
        activeReadCache.bytes += file.bytes.length;
      }
    }
    return { ...file, relative: cacheKey };
  } catch (error) {
    const message = /^input exceeds (\d+)-byte budget$/.test(error.message)
      ? error.message.replace(
          /^input exceeds (\d+)-byte budget$/,
          "exceeds the $1-byte evidence budget"
        )
      : error.message;
    add(issues, label, message);
    return null;
  }
}

function validateFileBinding(root, binding, label, issues) {
  if (!object(binding) || !sha256(binding.sha256))
    return add(issues, label, "requires path and SHA-256");
  const file = readBoundFile(root, binding.path, `${label}.path`, issues);
  if (file && file.sha256 !== binding.sha256)
    add(issues, `${label}.sha256`, "does not match file bytes");
}

function validateBinding(binding, file, label, issues) {
  if (!object(binding) || binding.path !== file.relative || binding.sha256 !== file.sha256)
    add(issues, label, `must bind ${file.relative} at ${file.sha256}`);
}

function digest(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function realPathMaybe(value) {
  if (!text(value)) return "";
  try {
    return fs.realpathSync(path.resolve(value));
  } catch {
    return path.resolve(value);
  }
}
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function shouldVerifyCaptureBrowser(options) {
  return options.verifyCaptureBrowser === undefined
    ? options.verifyBrowser !== false
    : options.verifyCaptureBrowser !== false;
}
function text(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function slug(value) {
  return typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}
function sha(value) {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}
function sha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function positiveInt(value) {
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

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const key = {
      "--root": "root",
      "--route": "routePath",
      "--captures": "capturesPath",
      "--report": "reportPath",
      "--commit": "commit",
      "--base": "baseRef",
      "--base-commit": "baseCommit",
      "--browser": "browserPath",
    }[arg];
    if (!key) throw new Error(`unknown argument ${arg}`);
    if (!argv[index + 1] || argv[index + 1].startsWith("--"))
      throw new Error(`${arg} requires a value`);
    out[key] = argv[++index];
  }
  for (const key of ["routePath", "capturesPath", "reportPath", "commit", "baseRef", "baseCommit"])
    if (!out[key]) throw new Error(`missing required ${key}`);
  return out;
}

function main() {
  try {
    const result = checkDesignCritique(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}

if (require.main === module) main();

module.exports = {
  checkDesignCritique,
  designReviewInstructions,
  inspectDesignReviewResult,
  loadDesignReviewPacket,
  findingId,
  hasBoundNativeModalTitle,
  reconciliationId,
  reviewFindingId,
};

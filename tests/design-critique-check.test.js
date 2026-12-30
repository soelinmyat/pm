"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { buildManifest, inspectHtmlArtifact } = require("../scripts/artifact-check");
const { normalizeAuditBytes } = require("../scripts/design-critique-audit-normalize");
const { MAX_COVERAGE_REASON_LENGTH } = require("../scripts/lib/design-critique-coverage-reason");
const {
  ACQUISITION_METHOD,
  BROWSER_ARGS_PROFILE,
  CAPTURE_ASSURANCE,
  browserIdentity: inspectBrowserIdentity,
  captureVisualMetrics,
  validateMeaningfulVisual,
  redactedUrlIdentity,
} = require("../scripts/design-critique-capture");
const {
  checkDesignCritique,
  designReviewInstructions,
  loadDesignReviewPacket,
  findingId,
  reconciliationId,
  reviewFindingId,
} = require("../scripts/design-critique-check");
const {
  inspectPngVisualBytes,
  visualDifference,
  PRODUCT_UI_VISUAL_THRESHOLDS,
} = require("../scripts/lib/media-inspect");
const {
  createReviewReceipt,
  normalizePrimaryReviewResult,
} = require("../scripts/lib/design-critique-review-result");
const { writeProjectDirectoryAtomic } = require("../scripts/lib/project-atomic-write");
const { version: PLUGIN_VERSION } = require("../plugin.config.json");
const { createNativeRegionCache } = require("../scripts/lib/native-region-cache");

const COMMIT = "a".repeat(40);
const PNG_CACHE = new Map();

function digest(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function write(root, rel, bytes) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return { path: rel, sha256: digest(fs.readFileSync(file)) };
}

function makeFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-design-critique-"));
  const routePath = "evidence/route.json";
  const capturesPath = "evidence/captures.json";
  const reviewsPath = "evidence/reviews.json";
  const reportPath = "evidence/report.json";
  const mode = options.mode || "product-ui";
  const routeSchemaVersion = options.routeSchemaVersion ?? 2;
  const platform = mode === "pm-artifact" ? "document" : "web";
  const artifact =
    mode === "pm-artifact"
      ? { ...write(root, "evidence/files/subject.html", artifactSubjectHtml()), kind: "report" }
      : null;
  const coverage =
    mode === "pm-artifact"
      ? [
          coverageRow("artifact-desktop", "primary", "desktop", true),
          coverageRow("artifact-tablet", "responsive", "tablet", true),
          coverageRow("artifact-narrow", "responsive", "narrow", true),
          coverageRow("artifact-print", "print", "print", true),
        ]
      : routeSchemaVersion === 1
        ? [
            coverageRow("ui-primary", "primary", "desktop", true),
            coverageRow(
              "ui-empty",
              "empty",
              "desktop",
              false,
              "The changed detail route has no empty collection state."
            ),
            coverageRow(
              "ui-error",
              "error",
              "desktop",
              false,
              "Error rendering is unchanged and outside this surface."
            ),
            coverageRow(
              "ui-boundary",
              "boundary",
              "desktop",
              false,
              "The fixed label has a validated maximum length."
            ),
          ]
        : [
            coverageRow("ui-primary", "primary", "desktop", true),
            coverageRow("ui-primary-narrow", "primary", "narrow", true),
            coverageRow(
              "ui-empty",
              "empty",
              "desktop",
              false,
              "The changed detail route has no empty collection state."
            ),
            coverageRow(
              "ui-error",
              "error",
              "desktop",
              false,
              "Error rendering is unchanged and outside this surface."
            ),
            coverageRow(
              "ui-boundary",
              "boundary",
              "desktop",
              false,
              "The fixed label has a validated maximum length."
            ),
            ...["loading", "success", "focus", "disabled", "keyboard", "modal"].map((state) =>
              coverageRow(
                `ui-${state}`,
                state,
                "desktop",
                false,
                `The ${state} state is not present on this static detail surface.`
              )
            ),
          ];
  const route = {
    schema_version: routeSchemaVersion,
    run_id: "dc-test-run",
    created_at: "2026-07-12T00:00:00Z",
    mode,
    source: {
      commit: COMMIT,
      base_ref: "origin/main",
      base_commit: "c".repeat(40),
      diff_sha256: "b".repeat(64),
    },
    subjects: [
      {
        id: "account-detail",
        title: "Account detail",
        surface: "/accounts/1",
        platform,
        ...(artifact ? { artifact } : {}),
      },
    ],
    coverage,
  };
  write(root, routePath, `${JSON.stringify(route, null, 2)}\n`);
  const routeBinding = binding(root, routePath);

  const captures = [];
  const artifactDimensions = {
    desktop: { width: 1440, height: 1000 },
    tablet: { width: 768, height: 1024 },
    narrow: { width: 500, height: 812 },
  };
  for (const row of coverage.filter((item) => item.required)) {
    const isPrint = row.state === "print";
    const viewport = artifactDimensions[row.viewport] || { width: 1440, height: 1000 };
    const captureHeight =
      mode === "pm-artifact" && !isPrint ? viewport.height + 200 : viewport.height;
    const captureBytes = isPrint ? validPdf() : validPng(viewport.width, captureHeight);
    const file = write(root, `evidence/files/${row.id}.${isPrint ? "pdf" : "png"}`, captureBytes);
    const pixels = isPrint ? null : inspectPngVisualBytes(captureBytes);
    captures.push({
      id: `capture-${row.id}`,
      coverage_id: row.id,
      kind: isPrint ? "pdf" : "screenshot",
      ...file,
      active: true,
      round: 1,
      ...(isPrint
        ? { pages: 1 }
        : {
            width: viewport.width,
            height: captureHeight,
            full_page: mode === "pm-artifact",
            ...(mode === "product-ui" ? { pixel_sha256: pixels.pixelSha256 } : {}),
          }),
      captured_at: "2026-07-12T00:01:00Z",
    });
  }
  const evidence = [];
  if (mode === "product-ui" && routeSchemaVersion === 2) {
    for (const capture of captures) {
      evidence.push(
        auditEvidenceFile(
          root,
          `a11y-${capture.id}`,
          "accessibility-tree",
          [capture],
          routeSchemaVersion
        ),
        auditEvidenceFile(root, `dom-${capture.id}`, "dom-audit", [capture], routeSchemaVersion)
      );
    }
  } else {
    evidence.push(
      auditEvidenceFile(root, "a11y", "accessibility-tree", captures, routeSchemaVersion)
    );
  }
  if (mode === "product-ui" && routeSchemaVersion === 1)
    evidence.push(auditEvidenceFile(root, "dom", "dom-audit", captures, routeSchemaVersion));
  if (mode === "pm-artifact") {
    const artifactPath = path.join(root, artifact.path);
    const structural = buildManifest(
      artifactPath,
      inspectHtmlArtifact(fs.readFileSync(artifactPath), { expectedKind: "report" })
    );
    const renderCaptures = captures
      .filter((item) => item.kind === "screenshot")
      .map((item) => {
        const name = coverage.find((row) => row.id === item.coverage_id).viewport;
        const viewport = artifactDimensions[name];
        const screen = write(
          root,
          `evidence/files/artifact-${name}-screen.png`,
          validPng(viewport.width, viewport.height, 2)
        );
        return {
          name,
          ...viewport,
          path: screen.path,
          sha256: `sha256:${screen.sha256}`,
          bytes: fs.statSync(path.join(root, screen.path)).size,
          metrics: {
            innerWidth: viewport.width,
            clientWidth: viewport.width - 15,
            scrollWidth: viewport.width - 15,
            documentHeight: item.height,
            horizontalOverflow: false,
            mainVisible: true,
            h1Visible: true,
            bodyText: 500,
            anchorCount: 4,
          },
          full_page: {
            path: item.path,
            sha256: `sha256:${item.sha256}`,
            bytes: fs.statSync(path.join(root, item.path)).size,
            width: item.width,
            height: item.height,
          },
        };
      });
    const print = captures.find((item) => item.kind === "pdf");
    const render = {
      source: { path: artifact.path, sha256: `sha256:${artifact.sha256}` },
      captures: renderCaptures,
      print: {
        path: print.path,
        sha256: `sha256:${print.sha256}`,
        bytes: fs.statSync(path.join(root, print.path)).size,
        pages: 1,
      },
      checked_at: "2026-07-12T00:02:00Z",
    };
    evidence.push({
      id: "evidence-structural",
      subject_id: "account-detail",
      kind: "artifact-structural",
      ...write(root, "evidence/files/structural.json", `${JSON.stringify(structural)}\n`),
    });
    evidence.push({
      id: "evidence-render",
      subject_id: "account-detail",
      kind: "artifact-render",
      ...write(root, "evidence/files/render.json", `${JSON.stringify(render)}\n`),
    });
  }
  if (mode === "product-ui" && routeSchemaVersion === 2)
    for (const capture of captures)
      attachTrustedCaptureObservation(root, route, routeBinding, capture, evidence);
  const captureDoc = {
    schema_version: 1,
    run_id: route.run_id,
    mode,
    commit: COMMIT,
    route: routeBinding,
    captures,
    evidence,
    checked_at: "2026-07-12T00:02:00Z",
  };
  write(root, capturesPath, `${JSON.stringify(captureDoc, null, 2)}\n`);

  const scores = Object.fromEntries(
    (mode === "product-ui"
      ? ["hierarchy", "density", "consistency", "accessibility", "responsive", "state-clarity"]
      : ["hierarchy", "density", "consistency", "accessibility", "responsive", "print-navigation"]
    ).map((key) => [
      key,
      {
        value: 4,
        rationale: `${key} is supported by the cited current capture.`,
        evidence_ids: scoreEvidenceIds(root, key, mode, coverage, captures, evidence),
      },
    ])
  );
  const reviews = makeReviews(root, route, captureDoc, scores, 1);
  reviews.route = routeBinding;
  reviews.captures = binding(root, capturesPath);
  write(root, reviewsPath, `${JSON.stringify(reviews, null, 2)}\n`);
  const report = {
    schema_version: 2,
    run_id: route.run_id,
    mode,
    commit: COMMIT,
    route: routeBinding,
    captures: binding(root, capturesPath),
    reviews: binding(root, reviewsPath),
    review_assurance: "workflow-attested-non-cryptographic",
    outcome: "passed",
    rounds: 1,
    coverage: { required: captures.length, captured: captures.length, percent: 100 },
    scores,
    findings: [],
    reconciliation: [],
    top_issue: "No unresolved design issue.",
    next_action: "Proceed to QA.",
    human_report: { path: "evidence/report.html" },
    checked_at: "2026-07-12T02:00:00Z",
  };
  write(root, reportPath, `${JSON.stringify(report, null, 2)}\n`);
  write(
    root,
    "evidence/report.html",
    htmlReport(
      binding(root, reportPath),
      binding(root, capturesPath),
      binding(root, reviewsPath),
      reviews,
      report
    )
  );
  return {
    root,
    routePath,
    capturesPath,
    reviewsPath,
    reportPath,
    route,
    captures: captureDoc,
    reviews,
    report,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function promptHash(perspective) {
  return digest(Buffer.from(designReviewInstructions(perspective)));
}

function withPayloadHash(input) {
  return { ...input, payload_sha256: digest(Buffer.from(canonicalJson(input))) };
}

function makeReviews(
  root,
  route,
  captures,
  scores,
  rounds,
  routePath = "evidence/route.json",
  timeBase = null,
  startRound = 1
) {
  const time = (minute, second = 0) => reviewFixtureTime(minute, second, timeBase);
  const pdf = route.subjects[0].artifact?.format === "pdf";
  const routeBinding = binding(root, routePath);
  const evidenceDir = path.posix.dirname(routePath);
  const contextSource = {
    schema_version: 1,
    run_id: route.run_id,
    commit: route.source.commit,
    route: routeBinding,
    brief: {
      page_description: route.subjects[0].title,
      persona: pdf ? "Report reviewer" : "Account administrator",
      job_to_be_done: pdf
        ? "Inspect every submitted report page."
        : "Understand status and take the next action.",
    },
    design_principles: ["Use the established product hierarchy."],
    created_at: time(0),
  };
  const contextBinding = write(
    root,
    `${evidenceDir}/review-context.json`,
    `${JSON.stringify(contextSource, null, 2)}\n`
  );
  const requiredCoverage = route.coverage.filter((item) => item.required);
  const reviewRounds = [];
  for (let round = startRound; round <= rounds; round += 1) {
    const selected =
      round === rounds
        ? captures.captures.filter((item) => item.active)
        : requiredCoverage
            .map(
              (coverage) =>
                captures.captures
                  .filter((item) => item.coverage_id === coverage.id && item.round <= round)
                  .sort((left, right) => right.round - left.round)[0]
            )
            .filter(Boolean);
    const activeCaptureIds = selected.map((item) => item.id);
    const evidenceIds = reviewEvidenceIdsForCaptures(root, route, captures, activeCaptureIds);
    const minute = 10 + round * 10;
    const captureManifest = {
      schema_version: 1,
      run_id: route.run_id,
      round,
      commit: route.source.commit,
      route: routeBinding,
      capture_ids: activeCaptureIds,
      created_at: time(minute),
    };
    const captureManifestBinding = write(
      root,
      `${evidenceDir}/review-round-${round}-captures.json`,
      `${JSON.stringify(captureManifest, null, 2)}\n`
    );
    const primaryInput = withPayloadHash({
      prompt_profile: "primary-v1",
      prompt_sha256: promptHash("primary"),
      context_source: contextBinding,
      capture_manifest: captureManifestBinding,
      acceptance_criteria: [
        pdf
          ? "Every submitted PDF page is retained and readable."
          : "The primary action remains visible at every required viewport.",
      ],
      capture_ids: activeCaptureIds,
      evidence_ids: evidenceIds,
      prior_finding_refs: [],
    });
    const freshInput = withPayloadHash({
      prompt_profile: "fresh-eyes-v2",
      prompt_sha256: promptHash("fresh-eyes"),
      context_source: contextBinding,
      capture_manifest: captureManifestBinding,
      capture_ids: activeCaptureIds,
    });
    const pair = [
      {
        review_id: `dc-test-r${round}-primary`,
        perspective: "primary",
        input: primaryInput,
        execution: reviewExecution(`primary-r${round}`, round, timeBase),
        result: {
          summary: "The rendered interface is clear and supported by current evidence.",
          scores: JSON.parse(JSON.stringify(scores)),
          findings: [],
        },
      },
      {
        review_id: `dc-test-r${round}-fresh-eyes`,
        perspective: "fresh-eyes",
        input: freshInput,
        execution: reviewExecution(`fresh-r${round}`, round, timeBase),
        result: {
          first_impression:
            "A dark account header sits above two summary cards, while the blue Save account button anchors the action hierarchy.",
          answers: {
            purpose: {
              text: "The Account detail heading above the summary cards identifies the account review purpose.",
              evidence_ids: [activeCaptureIds[0]],
            },
            visual_focus: {
              text: "The dark header draws attention first, followed by the blue Save account button below the cards.",
              evidence_ids: [activeCaptureIds[0]],
            },
            inconsistencies: {
              text: "The two summary cards keep aligned left edges and equal padding; no spacing mismatch is visible.",
              evidence_ids: [activeCaptureIds[0]],
            },
          },
          observations: selected.map((capture) => {
            const coverage = route.coverage.find((item) => item.id === capture.coverage_id);
            const subject = route.subjects.find((item) => item.id === coverage.subject_id);
            const layout =
              {
                desktop: "a wide two-column card grid",
                tablet: "a medium-width two-column card grid",
                narrow: "a single stacked card column",
                print: "a print-ready single-page card stack",
                device: "a compact device-width card column",
              }[coverage.viewport] || "a bounded card layout";
            return {
              capture_id: capture.id,
              coverage_id: coverage.id,
              state: coverage.state,
              viewport: coverage.viewport,
              observation: pdf
                ? `The print state at the print viewport retains two numbered report pages, with large black submitted text near the upper left of each white page.`
                : coverage.state === "loading"
                  ? `The loading state at the ${coverage.viewport} viewport shows a short dark heading at the upper left of a white page, with a separate small loading indicator centered below and no cards or action controls.`
                  : coverage.state === "empty"
                    ? `The empty state at the ${coverage.viewport} viewport places a short No records found heading below the page header, leaving the result area white without cards or rows.`
                    : coverage.state === "boundary"
                      ? `The boundary state at the ${coverage.viewport} viewport retains the heading and card grid while a long record label wraps beside the blue action button at the lower edge.`
                      : `The ${coverage.state} state at the ${coverage.viewport} viewport places the ${subject.title} heading above ${layout}, with the blue Save account button below the cards.`,
            };
          }),
          findings: [],
        },
      },
    ];
    if (pdf) {
      pair[0].result.summary =
        "The submitted report retains both white pages with readable black text and complete PDF evidence.";
      pair[1].result.first_impression =
        "The submitted report separates its black submitted text across two white pages. The page text is prominent near each upper-left margin.";
      pair[1].result.answers = {
        purpose: {
          text: "The submitted report presents the original submitted text on both numbered pages.",
          evidence_ids: activeCaptureIds,
        },
        visual_focus: {
          text: "Large black submitted text at the upper left draws attention on each white report page.",
          evidence_ids: activeCaptureIds,
        },
        inconsistencies: {
          text: "Both pages use matching black report text aligned at equal left margins; no visual inconsistency is shown.",
          evidence_ids: activeCaptureIds,
        },
      };
    }
    for (const review of pair) attachReviewReceipt(root, review, round, time(minute, 50));
    reviewRounds.push({ round, reviews: pair });
  }
  return {
    schema_version: 1,
    run_id: route.run_id,
    mode: route.mode,
    commit: route.source.commit,
    route: null,
    captures: null,
    assurance: "workflow-attested-non-cryptographic",
    rounds: reviewRounds,
    checked_at: time(50),
  };
}

function reviewEvidenceIdsForCaptures(root, route, captures, captureIds) {
  const selected = new Set(captureIds);
  return captures.evidence
    .filter((item) => {
      const evidence = JSON.parse(fs.readFileSync(path.join(root, item.path), "utf8"));
      if (["accessibility-tree", "dom-audit", "pdf-document"].includes(item.kind))
        return (
          Array.isArray(evidence.capture_ids) &&
          evidence.capture_ids.length > 0 &&
          evidence.capture_ids.every((id) => selected.has(id))
        );
      if (route.mode !== "pm-artifact") return false;
      if (item.kind === "artifact-structural") return true;
      if (item.kind !== "artifact-render") return false;
      const rendered = [
        ...(evidence.captures || []).map((capture) => capture.full_page),
        evidence.print,
      ].filter(Boolean);
      const selectedCaptures = captures.captures.filter(
        (capture) =>
          selected.has(capture.id) &&
          route.coverage.some(
            (row) => row.id === capture.coverage_id && row.subject_id === item.subject_id
          )
      );
      return sameFileBindingSet(rendered, selectedCaptures);
    })
    .map((item) => item.id);
}

function sameFileBindingSet(left, right) {
  const identity = (binding) =>
    `${String(binding.path).replaceAll("\\", "/").replace(/^\.\//, "")}|${String(
      binding.sha256
    ).replace(/^sha256:/, "")}`;
  return (
    [...new Set(left.map(identity))].sort().join("\n") ===
    [...new Set(right.map(identity))].sort().join("\n")
  );
}

function reviewFixtureTime(minute, second = 0, base = null) {
  return base === null
    ? `2026-07-12T01:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}Z`
    : new Date(base + minute * 10 + second).toISOString();
}

function reviewExecution(suffix, round, timeBase = null) {
  const minute = 10 + round * 10;
  return {
    mode: "same-runtime-isolated",
    runtime: { provider: "openai", model: "gpt-5.6-sol", reasoning: "high" },
    context_id: `ctx-${suffix}`,
    invocation_id: `invoke-${suffix}`,
    assurance: "workflow-attested-non-cryptographic",
    receipt: null,
    started_at: reviewFixtureTime(minute, 10, timeBase),
    completed_at: reviewFixtureTime(minute, 40, timeBase),
  };
}

function attachReviewReceipt(
  root,
  review,
  round,
  recordedAt = `2026-07-12T01:${String(10 + round * 10).padStart(2, "0")}:50Z`
) {
  const receipt = createReviewReceipt({
    reviewId: review.review_id,
    perspective: review.perspective,
    contextId: review.execution.context_id,
    invocationId: review.execution.invocation_id,
    inputPayloadSha256: review.input.payload_sha256,
    promptSha256: review.input.prompt_sha256,
    result: review.result,
    startedAt: review.execution.started_at,
    completedAt: review.execution.completed_at,
    recordedAt,
  });
  const contextDirectory = path.posix.dirname(review.input.context_source.path);
  const receiptDirectory = /\/attempt-[1-9][0-9]{0,5}$/.test(contextDirectory)
    ? `${contextDirectory}/review-receipts`
    : "evidence/review-receipts";
  review.execution.receipt = write(
    root,
    `${receiptDirectory}/${review.review_id}.json`,
    `${JSON.stringify(receipt, null, 2)}\n`
  );
}

function scoreEvidenceIds(root, key, mode, coverage, captures, evidence) {
  const active = captures.filter((item) => item.active === true);
  const activeIds = new Set(active.map((item) => item.id));
  const coverageById = new Map(coverage.map((item) => [item.id, item]));
  const idsOfKind = (...kinds) =>
    evidence
      .filter((item) => kinds.includes(item.kind))
      .filter((item) => {
        if (mode !== "product-ui" || !["accessibility-tree", "dom-audit"].includes(item.kind))
          return true;
        const audit = JSON.parse(fs.readFileSync(path.join(root, item.path), "utf8"));
        return (audit.capture_ids || []).some((id) => activeIds.has(id));
      })
      .map((item) => item.id);
  if (key === "accessibility") return idsOfKind("accessibility-tree", "pdf-document");
  if (key === "consistency")
    return mode === "product-ui"
      ? idsOfKind("dom-audit")
      : idsOfKind("artifact-structural", "artifact-render", "pdf-document");
  if (key === "responsive")
    return [
      ...active
        .filter((item) =>
          ["desktop", "tablet", "narrow", "device"].includes(
            coverageById.get(item.coverage_id)?.viewport
          )
        )
        .map((item) => item.id),
      ...(mode === "product-ui"
        ? idsOfKind("dom-audit")
        : idsOfKind("artifact-render", "pdf-document")),
    ];
  if (key === "state-clarity") return active.map((item) => item.id);
  if (key === "print-navigation")
    return [
      ...active
        .filter((item) => coverageById.get(item.coverage_id)?.viewport === "print")
        .map((item) => item.id),
      ...idsOfKind("artifact-structural", "artifact-render", "pdf-document"),
    ];
  return active.map((item) => item.id);
}

function addRequiredStateCapture(fixture, state, bytes) {
  const coverage = fixture.route.coverage.find((item) => item.id === `ui-${state}`);
  coverage.required = true;
  coverage.reason = "";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const decoded = inspectPngVisualBytes(bytes);
  const file = write(fixture.root, `evidence/files/ui-${state}.png`, bytes);
  const capture = {
    id: `capture-ui-${state}`,
    coverage_id: coverage.id,
    kind: "screenshot",
    ...file,
    active: true,
    round: 1,
    width: decoded.width,
    height: decoded.height,
    full_page: false,
    pixel_sha256: decoded.pixelSha256,
    captured_at: "2026-07-12T00:04:00Z",
  };
  fixture.captures.captures.push(capture);
  fixture.captures.evidence.push(
    auditEvidenceFile(
      fixture.root,
      `a11y-capture-ui-${state}`,
      "accessibility-tree",
      [capture],
      2,
      "account-detail",
      fixture.route.source.commit
    ),
    auditEvidenceFile(
      fixture.root,
      `dom-capture-ui-${state}`,
      "dom-audit",
      [capture],
      2,
      "account-detail",
      fixture.route.source.commit
    )
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  const required = fixture.route.coverage.filter((item) => item.required).length;
  fixture.report.coverage = { required, captured: required, percent: 100 };
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      fixture.root,
      key,
      fixture.route.mode,
      fixture.route.coverage,
      fixture.captures.captures,
      fixture.captures.evidence
    );
  rewriteReportAndHtml(fixture);
}

function addProductUiSubject(fixture, subjectId) {
  fixture.route.subjects.push({
    id: subjectId,
    title: "Billing detail",
    surface: "/billing/1",
    platform: "web",
  });
  const addedCoverage = fixture.route.coverage.map((item) => ({
    ...item,
    id: item.id.replace(/^ui-/, `${subjectId}-`),
    subject_id: subjectId,
  }));
  fixture.route.coverage.push(...addedCoverage);
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);

  let marker = 10;
  for (const row of addedCoverage.filter((item) => item.required)) {
    const viewport =
      row.viewport === "narrow" ? { width: 500, height: 812 } : { width: 1440, height: 1000 };
    const bytes = validPng(viewport.width, viewport.height, marker++);
    const file = write(fixture.root, `evidence/files/${row.id}.png`, bytes);
    const capture = {
      id: `capture-${row.id}`,
      coverage_id: row.id,
      kind: "screenshot",
      ...file,
      active: true,
      round: 1,
      ...viewport,
      full_page: false,
      pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
      captured_at: "2026-07-12T00:01:00Z",
    };
    fixture.captures.captures.push(capture);
    fixture.captures.evidence.push(
      auditEvidenceFile(
        fixture.root,
        `a11y-${capture.id}`,
        "accessibility-tree",
        [capture],
        2,
        subjectId
      ),
      auditEvidenceFile(fixture.root, `dom-${capture.id}`, "dom-audit", [capture], 2, subjectId)
    );
  }
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  const required = fixture.route.coverage.filter((item) => item.required).length;
  fixture.report.coverage = { required, captured: required, percent: 100 };
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      fixture.root,
      key,
      fixture.route.mode,
      fixture.route.coverage,
      fixture.captures.captures,
      fixture.captures.evidence
    );
  rewriteReportAndHtml(fixture);
}

function configureResolvedPrimaryFinding(fixture, replacementBytes = null) {
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  before.active = false;
  const afterBytes = replacementBytes || validPng(1440, 1000, 21);
  const afterFile = write(fixture.root, "evidence/files/ui-primary-after.png", afterBytes);
  const after = {
    ...before,
    id: "capture-ui-primary-after",
    ...afterFile,
    pixel_sha256: inspectPngVisualBytes(afterBytes).pixelSha256,
    active: true,
    round: 2,
    captured_at: "2026-07-12T01:25:00Z",
  };
  fixture.captures.captures.push(after);
  fixture.captures.evidence.push(
    auditEvidenceFile(
      fixture.root,
      "a11y-capture-ui-primary-after",
      "accessibility-tree",
      [after],
      2
    ),
    auditEvidenceFile(fixture.root, "dom-capture-ui-primary-after", "dom-audit", [after], 2)
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const finding = {
    subject_id: "account-detail",
    region: "header",
    rule: "hierarchy",
    evidence_ids: [before.id, after.id],
    priority: "P1",
    status: "resolved",
    owner: "design-critique",
    summary: "Primary action hierarchy was repaired.",
    remediation: "Keep the corrected hierarchy.",
    before_capture_id: before.id,
    after_capture_id: after.id,
  };
  finding.id = findingId(finding);
  fixture.report.rounds = 2;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.findings = [finding];
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      fixture.root,
      key,
      fixture.route.mode,
      fixture.route.coverage,
      fixture.captures.captures,
      fixture.captures.evidence
    );
  rewriteReportAndHtml(fixture);
  return { before, after, finding };
}

function coverageRow(id, state, viewport, required, reason = "") {
  return { id, subject_id: "account-detail", state, viewport, required, reason };
}

function auditEvidenceFile(
  root,
  id,
  kind,
  captures,
  routeSchemaVersion,
  subjectId = "account-detail",
  sourceCommit = COMMIT
) {
  const checks =
    kind === "accessibility-tree"
      ? { landmarks: true, names: true, focus_order: true }
      : routeSchemaVersion === 1
        ? { overflow: true, edge_alignment: true, hierarchy: true }
        : {
            overflow: true,
            edge_alignment: true,
            hierarchy: true,
            consistency: true,
            asymmetry: true,
          };
  const captureIds = captures.map((item) => item.id);
  let audit;
  if (routeSchemaVersion === 1) {
    audit = {
      schema_version: 1,
      subject_id: subjectId,
      commit: sourceCommit,
      capture_ids: captureIds,
      checks,
      findings: [],
    };
  } else {
    const raw =
      kind === "accessibility-tree"
        ? {
            schema_version: 1,
            kind,
            subject_id: subjectId,
            commit: sourceCommit,
            capture_ids: captureIds,
            observations: {
              landmarks: [{ role: "main", name: "", locator: "main#content" }],
              controls: [
                {
                  role: "button",
                  name: "Save account",
                  locator: "button#save",
                  disabled: false,
                  tab_index: 0,
                  document_index: 0,
                },
              ],
            },
          }
        : {
            schema_version: 1,
            kind,
            subject_id: subjectId,
            commit: sourceCommit,
            capture_ids: captureIds,
            observations: {
              viewport: {
                inner_width: captures[0].width,
                client_width: captures[0].width,
                scroll_width: captures[0].width,
              },
              hierarchy: [],
              edge_alignment: [],
              consistency: [],
              asymmetry: [],
            },
          };
    const rawFile = write(root, `evidence/files/${id}-raw.json`, `${JSON.stringify(raw)}\n`);
    audit = normalizeAuditBytes(fs.readFileSync(path.join(root, rawFile.path)), rawFile);
  }
  return {
    id: `evidence-${id}`,
    subject_id: subjectId,
    kind,
    ...write(root, `evidence/files/${id}.json`, `${JSON.stringify(audit)}\n`),
  };
}

function refreshTrustedCaptureObservations(fixture) {
  const routeBinding = binding(fixture.root, fixture.routePath);
  for (const capture of fixture.captures.captures)
    attachTrustedCaptureObservation(
      fixture.root,
      fixture.route,
      routeBinding,
      capture,
      fixture.captures.evidence,
      0,
      {},
      fixture.nativeFocusProof ?? true,
      fixture.nativeStateProofByCapture?.[capture.id] ?? fixture.nativeStateProof,
      fixture.producerVersionByCapture?.[capture.id] ?? PLUGIN_VERSION,
      fixture.fileLabelBaselineByCapture?.[capture.id] ?? fixture.fileLabelBaseline ?? true,
      fixture.nativeAlertLocatorByCapture?.[capture.id] ?? null
    );
}

function attachTrustedCaptureObservation(
  root,
  route,
  routeBinding,
  capture,
  evidence,
  scrollY = 0,
  viewportOverrides = {},
  nativeFocusProof = true,
  nativeStateProof = null,
  producerVersion = PLUGIN_VERSION,
  fileLabelBaseline = true,
  nativeAlertLocator = null
) {
  const artifactRoot = /\/attempt-[1-9][0-9]{0,5}$/.test(path.posix.dirname(routeBinding.path))
    ? path.posix.dirname(routeBinding.path)
    : "evidence";
  const coverage = route.coverage.find((item) => item.id === capture.coverage_id);
  const subject = route.subjects.find((item) => item.id === coverage.subject_id);
  const audits = Object.fromEntries(
    ["accessibility-tree", "dom-audit"].map((kind) => {
      const entry = evidence.find((item) => {
        if (item.kind !== kind || item.subject_id !== subject.id) return false;
        const audit = JSON.parse(fs.readFileSync(path.join(root, item.path), "utf8"));
        return audit.capture_ids.includes(capture.id);
      });
      if (!entry) throw new Error(`test fixture lacks ${kind} evidence for ${capture.id}`);
      const audit = JSON.parse(fs.readFileSync(path.join(root, entry.path), "utf8"));
      const raw = JSON.parse(fs.readFileSync(path.join(root, audit.raw.path), "utf8"));
      return [kind, { binding: audit.raw, raw }];
    })
  );
  const assertion = {
    schema_version: 2,
    subject_id: subject.id,
    coverage_id: coverage.id,
    state: coverage.state,
    state_marker: {
      locator: { by: "test-id", value: "account-state" },
      attribute: "data-pm-state",
      value: coverage.state,
    },
    all: [
      {
        locator: { by: "role-name", value: "button:Save account" },
        expect: { kind: "visible" },
      },
    ],
  };
  if (nativeFocusProof && ["focus", "keyboard"].includes(coverage.state)) {
    if (nativeFocusProof !== "no-tab")
      assertion.before_capture = [{ kind: "tab", count: 1, reverse: false }];
    assertion.all.push({
      locator: { by: "role-name", value: "button:Save account" },
      expect: { kind: "focused" },
    });
    if (nativeFocusProof === "file-label") {
      assertion.focus_label = {
        policy: "native-file-input-label-v1",
        control: { by: "id", value: "native-file-input" },
        label: assertion.state_marker.locator,
      };
      assertion.all[0].locator = assertion.focus_label.label;
      assertion.all[1].locator = assertion.focus_label.control;
    }
  }
  if (
    nativeStateProof &&
    (coverage.state === "error" ||
      nativeStateProof === "empty-alert" ||
      nativeStateProof === "empty-alert-alias" ||
      nativeStateProof === "empty-alert-text")
  ) {
    assertion.all[0].locator = {
      by: "role-name",
      value:
        nativeStateProof === "unnamed"
          ? "alert:"
          : nativeStateProof === "empty-alert-alias" && coverage.state === "empty"
            ? "ALERT :Could not load records"
            : "alert:Could not load records",
    };
  }
  if (
    (nativeStateProof === "empty-alert-text" && coverage.state === "empty") ||
    (nativeStateProof === "error-alert-text" && coverage.state === "error")
  ) {
    assertion.all[0].locator.by = "role-text";
    assertion.all.push({
      locator: { by: "role-name", value: "statictext:Could not load records" },
      expect: { kind: "visible" },
    });
  }
  if (nativeStateProof === "sparse-loading" && coverage.state === "loading")
    assertion.all[0].locator = { by: "role-name", value: "status:Loading..." };
  if (nativeStateProof === "sparse-static" && coverage.state === "empty")
    assertion.all = ["heading:No records", "StaticText:Add your first record to get started."].map(
      (value) => ({
        locator: { by: "role-name", value },
        expect: { kind: "visible" },
      })
    );
  const pendingButtonProof =
    typeof nativeStateProof === "string" && nativeStateProof.startsWith("pending-");
  const pendingGroupProof =
    typeof nativeStateProof === "string" && nativeStateProof.startsWith("pending-group-");
  const namedTextProof =
    typeof nativeStateProof === "string" && nativeStateProof.startsWith("named-");
  const errorCaptionProof =
    namedTextProof && coverage.state === "error" && nativeStateProof.includes("error-caption");
  if (namedTextProof) {
    const role = nativeStateProof.includes("statictext") ? "statictext" : "heading";
    const baseName =
      coverage.id.endsWith("alternate") &&
      !nativeStateProof.includes("same-name") &&
      !nativeStateProof.includes("equivalent")
        ? "Compte"
        : "Account";
    const whitespace = nativeStateProof.includes("caption-nbsp")
      ? "\u00a0"
      : nativeStateProof.includes("caption-spaces")
        ? "  "
        : null;
    const separator =
      nativeStateProof.includes("equivalent") && !coverage.id.endsWith("alternate")
        ? " "
        : whitespace;
    const name = whitespace ? `${baseName}${separator}message` : baseName;
    assertion.all[0].locator = { by: "role-name", value: `${role}:${name}` };
    if (coverage.state === "modal" && !nativeStateProof.includes("missing-dialog"))
      assertion.all.push({
        locator: {
          by: "role-name",
          value: `dialog:${nativeStateProof.includes("foreign-title") ? "Other task" : name}`,
        },
        expect: { kind: "visible" },
      });
    if (nativeFocusProof && ["focus", "keyboard"].includes(coverage.state))
      assertion.all.push({
        locator: { by: "role-name", value: "button:Save account" },
        expect: { kind: "visible" },
      });
    if (errorCaptionProof && !nativeStateProof.includes("missing-alert")) {
      const literal = nativeStateProof.includes("unbound-caption")
        ? "Error"
        : nativeStateProof.includes("normalized-alert")
          ? name.replace(/\s+/g, " ")
          : name;
      assertion.all.push({
        locator: {
          by: nativeStateProof.includes("role-name-only") ? "role-name" : "role-text",
          value: `alert:${literal}`,
        },
        expect: { kind: "visible" },
      });
      if (nativeStateProof.includes("unbound-caption"))
        assertion.all.push({
          locator: { by: "role-name", value: `statictext:${literal}` },
          expect: { kind: "visible" },
        });
    }
  }
  if (
    pendingButtonProof &&
    coverage.state === "loading" &&
    !["pending-no-guard", "pending-center-no-guard", "pending-idle-loader"].includes(
      nativeStateProof
    )
  )
    assertion.all.push({
      locator: { ...assertion.all[0].locator },
      expect: { kind: "attribute-equals", name: "aria-busy", value: "true" },
    });
  if (nativeStateProof === "pending-idle-loader" && coverage.state === "loading")
    assertion.all.push({
      locator: { by: "role-name", value: "status:Loading records" },
      expect: { kind: "visible" },
    });
  if (pendingGroupProof) {
    const locator = nativeStateProof.includes("plain-group")
      ? { by: "id", value: "signature-group" }
      : {
          by: "role-name",
          value: `group:${nativeStateProof.includes("foreign-group") && coverage.state === "boundary" ? "Other signature" : "Recorded signature"}`,
        };
    if (coverage.state === "loading") {
      assertion.all[1].locator = locator;
      if (nativeStateProof.includes("no-busy")) assertion.all[1].expect.value = "false";
    }
    if (nativeStateProof.includes("plain-button"))
      assertion.all[0].locator = { by: "id", value: "signature-preview" };
    if (!(nativeStateProof.includes("missing-group") && coverage.state === "boundary"))
      assertion.all.push({ locator, expect: { kind: "visible" } });
  }
  const sparseStateProof =
    typeof nativeStateProof === "string" && nativeStateProof.startsWith("sparse-state");
  if (sparseStateProof && ["empty", "loading"].includes(coverage.state)) {
    const loading = coverage.state === "loading";
    assertion.all = [
      {
        locator: {
          by: "role-name",
          value: loading
            ? `${nativeStateProof.includes("progressbar") ? "progressbar" : "status"}:Loading records`
            : nativeStateProof.includes("same-name")
              ? "heading:Loading records"
              : "heading:No records found",
        },
        expect: { kind: "visible" },
      },
    ];
    if (nativeStateProof.includes("shared-heading") && loading)
      assertion.all.push({
        locator: { by: "role-name", value: "heading:No records found" },
        expect: { kind: "visible" },
      });
    if (nativeStateProof.includes("empty-loader") && !loading)
      assertion.all.push({
        locator: { by: "role-name", value: "status:Loading records" },
        expect: { kind: "visible" },
      });
  }
  if (nativeAlertLocator && coverage.state === "error")
    for (const clause of assertion.all)
      if (clause.locator.by === "role-name" && clause.locator.value.startsWith("alert:"))
        clause.locator.value = nativeAlertLocator;
  const resolvedRegionProof =
    typeof nativeStateProof === "string" && nativeStateProof.startsWith("resolved-region");
  if (resolvedRegionProof) {
    assertion.all[0].locator = { by: "role-name", value: "grid:Schedule" };
    // Both captures share one assertion file, so each asserts both grids.
    if (nativeStateProof.includes("two-grids"))
      assertion.all.push({
        locator: { by: "role-name", value: "grid:Roster" },
        expect: { kind: "visible" },
      });
  }
  const assertionBinding = write(
    root,
    `${path.posix.dirname(routeBinding.path)}/state-assertions/${coverage.id}.json`,
    `${JSON.stringify(assertion, null, 2)}\n`
  );
  const requestedUrl = new URL(subject.surface, "http://127.0.0.1:4173").href;
  const requestedUrlIdentity = redactedUrlIdentity(requestedUrl, "fixture URL").public;
  const allowedOrigins = [new URL(requestedUrl).origin];
  const requests = [
    {
      sequence: 1,
      method: "GET",
      resource_type: "Document",
      origin: allowedOrigins[0],
      url_sha256: digest(Buffer.from(requestedUrl)),
    },
  ];
  const networkLedger = {
    schema_version: 1,
    policy: "explicit-origin-allowlist",
    allowed_origins: allowedOrigins,
    observed_origins: allowedOrigins,
    requests,
    violations: [],
  };
  const networkBinding = write(
    root,
    `${artifactRoot}/files/${capture.id}-network.json`,
    `${JSON.stringify(networkLedger, null, 2)}\n`
  );
  const cssViewport = {
    inner_width: capture.width,
    inner_height: capture.height,
    client_width: capture.width,
    client_height: capture.height,
    scroll_width: capture.width,
    scroll_height: capture.height + 2000,
    device_scale_factor: 1,
    scroll_x: 0,
    scroll_y: scrollY,
    visual_scale: 1,
    page_zoom: 1,
    ...(nativeStateProof === "viewport-mismatch" && coverage.state === "error"
      ? { scroll_y: 1 }
      : {}),
    ...(nativeStateProof === "pending-viewport-mismatch" && coverage.state === "loading"
      ? { scroll_y: 1 }
      : {}),
    ...viewportOverrides,
  };
  const pageIdentity = {
    target_id: `target-${capture.id}`,
    main_frame_id: `frame-${capture.id}`,
    loader_id: `loader-${capture.id}`,
    final_url: requestedUrlIdentity,
    css_viewport: cssViewport,
  };
  const assertionVisibility = {
    method: "cdp-dom-get-node-for-location-v1",
    effective_opacity_floor: 0.01,
    verified_nodes: 2,
    checks: [
      {
        label: "state marker",
        asserted_backend_node_id: 1,
        hit_backend_node_id: 1,
        x: 10,
        y: 10,
      },
      {
        label: "state assertion clause 1",
        asserted_backend_node_id: 2,
        hit_backend_node_id: 2,
        x: 20,
        y: 20,
        ...(nativeFocusProof === "no-geometry"
          ? {}
          : {
              visual_bounds: { x: 5, y: 5, width: 70, height: 35 },
              focus_indicator_regions:
                nativeFocusProof === "thin-bands"
                  ? [
                      { x: 5, y: 5, width: 70, height: 2 },
                      { x: 5, y: 38, width: 70, height: 2 },
                      { x: 5, y: 7, width: 2, height: 31 },
                      { x: 73, y: 7, width: 2, height: 31 },
                    ]
                  : [
                      { x: 5, y: 5, width: 70, height: 3 },
                      { x: 5, y: 37, width: 70, height: 3 },
                      { x: 5, y: 8, width: 3, height: 29 },
                      { x: 72, y: 8, width: 3, height: 29 },
                    ],
            }),
      },
    ],
  };
  if (assertion.focus_label) {
    assertionVisibility.checks[0].asserted_backend_node_id = 2;
    assertionVisibility.checks[0].hit_backend_node_id = 2;
  }
  if (pendingButtonProof && ["boundary", "loading"].includes(coverage.state)) {
    const check = assertionVisibility.checks[1];
    Object.assign(check, {
      x: 450,
      y: 342,
      visual_bounds: { x: 390, y: 324, width: 120, height: 36 },
      native_role: "button",
      native_name_present: true,
    });
    delete check.focus_indicator_regions;
    if (nativeStateProof === "pending-no-geometry" && coverage.state === "loading")
      delete check.visual_bounds;
    if (nativeStateProof === "pending-no-counterpart" && coverage.state === "boundary")
      check.native_role = "heading";
    if (nativeStateProof === "pending-bounds-drift" && coverage.state === "loading")
      check.visual_bounds.x++;
    if (nativeStateProof === "pending-width-growth" && coverage.state === "loading")
      check.visual_bounds.width += 24;
    if (nativeStateProof === "pending-wide-growth" && coverage.state === "loading")
      check.visual_bounds.width += 37;
    if (nativeStateProof === "pending-height-drift" && coverage.state === "loading")
      check.visual_bounds.height++;
    if (nativeStateProof === "pending-unnamed") check.native_name_present = false;
    if (nativeStateProof === "pending-minimum") {
      check.x = 450;
      check.y = 340;
      check.visual_bounds = { x: 434, y: 330, width: 32, height: 20 };
    }
    if (nativeStateProof === "pending-wide-localized") {
      check.visual_bounds = { x: 390, y: 324, width: 341, height: 45 };
    }
    if (nativeStateProof === "pending-tiny") {
      check.x = 450;
      check.y = 340;
      check.visual_bounds = { x: 450, y: 340, width: 2, height: 1 };
    }
    if (nativeStateProof.startsWith("pending-center")) {
      if (coverage.state === "loading") {
        const growth = nativeStateProof.includes("excessive")
          ? 38
          : nativeStateProof.includes("maximum")
            ? 36
            : 24;
        check.visual_bounds.x -= growth / 2;
        check.visual_bounds.width += growth;
        if (nativeStateProof.includes("shift")) check.visual_bounds.x++;
        if (nativeStateProof.includes("vertical")) check.visual_bounds.y++;
        if (nativeStateProof.includes("height")) check.visual_bounds.height++;
      }
      if (nativeStateProof.includes("unnamed")) check.native_name_present = false;
      if (nativeStateProof.includes("no-counterpart") && coverage.state === "boundary")
        check.native_role = "heading";
    }
  }
  if (nativeStateProof === "pending-idle-loader" && coverage.state === "loading") {
    assertionVisibility.verified_nodes++;
    assertionVisibility.checks.push({
      label: "state assertion clause 2",
      asserted_backend_node_id: 3,
      hit_backend_node_id: 3,
      x: 900,
      y: 350,
      visual_bounds: { x: 880, y: 330, width: 40, height: 40 },
      native_role: "status",
      native_name_present: true,
    });
  }
  if (pendingGroupProof && ["boundary", "loading"].includes(coverage.state)) {
    const button = assertionVisibility.checks[1];
    if (nativeStateProof.includes("missing-button") && coverage.state === "boundary")
      button.native_role = "heading";
    if (nativeStateProof.includes("unnamed-button")) button.native_name_present = false;
    if (nativeStateProof.includes("moved-button") && coverage.state === "loading")
      button.visual_bounds.x++;
  }
  if (
    pendingGroupProof &&
    !(nativeStateProof.includes("missing-group") && coverage.state === "boundary")
  ) {
    assertionVisibility.verified_nodes++;
    const group = {
      label: `state assertion clause ${assertion.all.length}`,
      asserted_backend_node_id: 3,
      hit_backend_node_id: 3,
      x: 570,
      y: 342,
      visual_bounds: { x: 380, y: 314, width: 380, height: 60 },
      native_role: "group",
      native_name_present: true,
    };
    if (nativeStateProof.includes("outside-button")) group.visual_bounds.x = 520;
    if (nativeStateProof.includes("moved-group") && coverage.state === "loading")
      group.visual_bounds.y++;
    if (nativeStateProof.includes("unnamed-group")) group.native_name_present = false;
    if (nativeStateProof.includes("wrong-group-role")) group.native_role = "region";
    if (nativeStateProof.includes("no-group-geometry")) delete group.visual_bounds;
    assertionVisibility.checks.push(group);
  }
  if (namedTextProof) {
    const check = assertionVisibility.checks[1];
    if (nativeFocusProof && ["focus", "keyboard"].includes(coverage.state)) {
      assertionVisibility.verified_nodes++;
      assertionVisibility.checks.push({
        ...structuredClone(check),
        label: "state assertion clause 3",
        asserted_backend_node_id: 3,
        hit_backend_node_id: 3,
      });
    }
    const role = nativeStateProof.includes("statictext") ? "statictext" : "heading";
    const name = assertion.all[0].locator.value.split(":").slice(1).join(":");
    Object.assign(check, {
      x: 450,
      y: 342,
      visual_bounds: { x: 390, y: 324, width: 120, height: 36 },
      native_role: role,
      native_name_present: true,
      native_name_sha256: digest(Buffer.from(name)),
    });
    if (nativeStateProof.includes("thin-wide-text")) {
      check.visual_bounds = {
        x: 390,
        y: 324,
        width: coverage.id.endsWith("alternate") ? 151 : 80,
        height: 16,
      };
      check.x = check.visual_bounds.x + Math.floor(check.visual_bounds.width / 2);
      check.y = check.visual_bounds.y + 8;
    }
    delete check.focus_indicator_regions;
    if (nativeStateProof.includes("centered-text")) {
      const width = coverage.id.endsWith("alternate") ? 200 : 120;
      check.visual_bounds = { x: 450 - width / 2, y: 324, width, height: 36 };
      check.x = 450;
      check.y = 342;
      if (nativeStateProof.includes("vertical") && coverage.id.endsWith("alternate"))
        check.visual_bounds.y++;
    }
    if (nativeStateProof.includes("missing-hash")) delete check.native_name_sha256;
    if (nativeStateProof.includes("bad-hash")) check.native_name_sha256 = "a".repeat(64);
    if (nativeStateProof.includes("wrong-role")) {
      check.native_role = "button";
      delete check.native_name_sha256;
    }
    if (nativeStateProof.includes("moved") && coverage.id.endsWith("alternate"))
      check.visual_bounds.x++;
    if (nativeStateProof.includes("wide-growth") && coverage.id.endsWith("alternate"))
      check.visual_bounds.width += 37;
    if (nativeStateProof.includes("height-drift") && coverage.id.endsWith("alternate"))
      check.visual_bounds.height++;
    if (nativeStateProof.includes("unnamed")) {
      check.native_name_present = false;
      delete check.native_name_sha256;
    }
  }
  if (
    (nativeStateProof === "empty-alert-text" && coverage.state === "empty") ||
    (nativeStateProof === "error-alert-text" && coverage.state === "error")
  ) {
    assertionVisibility.verified_nodes = 3;
    assertionVisibility.checks.push({
      label: "state assertion clause 2",
      asserted_backend_node_id: 3,
      hit_backend_node_id: 3,
      x: 25,
      y: 20,
    });
  }
  if (nativeStateProof && coverage.state === "error" && !errorCaptionProof) {
    const check = assertionVisibility.checks[1];
    check.x = 350;
    check.y = 350;
    delete check.focus_indicator_regions;
    if (nativeStateProof === "no-geometry") delete check.visual_bounds;
    else if (nativeStateProof === "tiny-region") {
      check.x = 390;
      check.y = 324;
      check.visual_bounds = { x: 390, y: 324, width: 2, height: 1 };
    } else check.visual_bounds = { x: 300, y: 300, width: 400, height: 200 };
  }
  if (errorCaptionProof && !nativeStateProof.includes("missing-alert")) {
    assertionVisibility.verified_nodes++;
    assertionVisibility.checks.push({
      label: "state assertion clause 2",
      asserted_backend_node_id: 3,
      hit_backend_node_id: 3,
      x: 350,
      y: 350,
      native_role: nativeStateProof.includes("wrong-alert-role") ? "status" : "alert",
      native_name_present: nativeStateProof.includes("role-name-only"),
      visual_bounds: nativeStateProof.includes("outside-alert")
        ? { x: 800, y: 700, width: 400, height: 200 }
        : { x: 300, y: 300, width: 400, height: 200 },
    });
    if (nativeStateProof.includes("unbound-caption")) {
      assertionVisibility.verified_nodes++;
      assertionVisibility.checks.push({
        label: "state assertion clause 3",
        asserted_backend_node_id: 4,
        hit_backend_node_id: 4,
        x: 350,
        y: 310,
        native_role: "StaticText",
        native_name_present: true,
        native_name_sha256: digest(Buffer.from("Error")),
        visual_bounds: { x: 310, y: 300, width: 80, height: 20 },
      });
    }
  }
  if (
    namedTextProof &&
    coverage.state === "modal" &&
    !nativeStateProof.includes("missing-dialog")
  ) {
    assertionVisibility.verified_nodes++;
    assertionVisibility.checks.push({
      label: "state assertion clause 2",
      asserted_backend_node_id: 3,
      hit_backend_node_id: 3,
      x: nativeStateProof.includes("outside-dialog") ? 850 : 350,
      y: nativeStateProof.includes("outside-dialog") ? 750 : 350,
      native_role: nativeStateProof.includes("wrong-dialog-role") ? "status" : "dialog",
      native_name_present: !nativeStateProof.includes("unnamed-dialog"),
      visual_bounds: nativeStateProof.includes("outside-dialog")
        ? { x: 800, y: 700, width: 400, height: 200 }
        : { x: 300, y: 300, width: 400, height: 200 },
    });
  }
  if (nativeStateProof === "sparse-static" && coverage.state === "empty") {
    const regions = [
      { x: 48, y: 24, width: 240, height: 40 },
      { x: 400, y: 180, width: 400, height: 40 },
    ];
    const checks = assertion.all.map((clause, index) => {
      const [role, name] = clause.locator.value.split(":");
      const region = regions[index];
      return {
        label: `state assertion clause ${index + 1}`,
        asserted_backend_node_id: index + 1,
        hit_backend_node_id: index + 1,
        x: region.x + 5,
        y: region.y + 5,
        visual_bounds: region,
        native_role: role,
        native_name_present: true,
        native_name_sha256: digest(Buffer.from(name)),
      };
    });
    assertionVisibility.checks = [{ ...checks[0], label: "state marker" }, ...checks];
    assertionVisibility.verified_nodes = 3;
  }
  if (nativeStateProof === "sparse-loading" && coverage.state === "loading") {
    Object.assign(assertionVisibility.checks[0], {
      x: 80,
      y: 48,
      visual_bounds: { x: 48, y: 24, width: 240, height: 40 },
      native_role: "heading",
      native_name_present: true,
    });
    Object.assign(assertionVisibility.checks[1], {
      x: 516,
      y: 212,
      visual_bounds: { x: 500, y: 196, width: 32, height: 32 },
      native_role: "status",
      native_name_present: true,
    });
    delete assertionVisibility.checks[1].focus_indicator_regions;
  }
  if (sparseStateProof && ["empty", "loading"].includes(coverage.state)) {
    const loading = coverage.state === "loading";
    const makeCheck = (clause, index) => {
      const [role, name] = clause.locator.value.split(":");
      const heading = role === "heading";
      const region = heading
        ? { x: 390, y: 388, width: 120, height: 24 }
        : { x: 434, y: 324, width: 32, height: 32 };
      return {
        label: `state assertion clause ${index + 1}`,
        asserted_backend_node_id: index + 2,
        hit_backend_node_id: index + 2,
        x: region.x + Math.floor(region.width / 2),
        y: region.y + Math.floor(region.height / 2),
        visual_bounds: region,
        native_role: role,
        native_name_present: true,
        ...(heading ? { native_name_sha256: digest(Buffer.from(name)) } : {}),
      };
    };
    assertionVisibility.checks = [assertionVisibility.checks[0], ...assertion.all.map(makeCheck)];
    assertionVisibility.verified_nodes = assertionVisibility.checks.length;
    if (nativeStateProof.includes("marker-name") && loading)
      Object.assign(assertionVisibility.checks[0], {
        native_role: nativeStateProof.includes("statictext") ? "StaticText" : "heading",
        native_name_present: true,
        native_name_sha256: digest(
          Buffer.from(nativeStateProof.includes("distinct") ? "Records" : "No records found")
        ),
        visual_bounds: { x: 390, y: 388, width: 120, height: 24 },
        x: 450,
        y: 400,
      });
    const content = assertionVisibility.checks[1];
    if (nativeStateProof.includes("no-bounds")) delete content.visual_bounds;
    if (nativeStateProof.includes("unnamed")) content.native_name_present = false;
    if (nativeStateProof.includes("wrong-role")) content.native_role = "button";
    if (nativeStateProof.includes("bad-name") && !loading)
      content.native_name_sha256 = "f".repeat(64);
    if (nativeStateProof.includes("tiny") && loading) {
      content.visual_bounds.width = 8;
      content.visual_bounds.height = 8;
      content.x = content.visual_bounds.x + 4;
      content.y = content.visual_bounds.y + 4;
    }
    if (nativeStateProof.includes("full-page") && loading) capture.full_page = true;
  }
  if (resolvedRegionProof) {
    const check = assertionVisibility.checks[1];
    // A meaningful header/sidebar corner that holds the noise change but
    // covers less than 1% of the viewport.
    const region = nativeStateProof.includes("tiny")
      ? { x: 60, y: 0, width: 80, height: 175 }
      : nativeStateProof.includes("elsewhere")
        ? { x: 800, y: 100, width: 600, height: 400 }
        : { x: 200, y: 100, width: 600, height: 400 };
    if (nativeStateProof.includes("shifted")) region.x += 1;
    if (nativeStateProof.includes("lowered")) region.y += 1;
    if (nativeStateProof.includes("wider")) region.width += 1;
    if (nativeStateProof.includes("taller")) region.height += 40;
    Object.assign(check, {
      x: region.x + Math.floor(region.width / 2),
      y: region.y + Math.floor(region.height / 2),
      visual_bounds: region,
      native_role: "grid",
      native_name_present: true,
    });
    delete check.focus_indicator_regions;
    if (nativeStateProof.includes("no-geometry")) delete check.visual_bounds;
    if (nativeStateProof.includes("two-grids")) {
      const roster = { ...check, label: "state assertion clause 2" };
      if (nativeStateProof.includes("both")) {
        // Both grids are measured. The roster sits where nothing changed.
        roster.visual_bounds = { x: 800, y: 100, width: 600, height: 400 };
        Object.assign(roster, { x: 1100, y: 300 });
      }
      // Each capture measures the same geometry under a different locator.
      else if (nativeStateProof.includes("roster")) delete check.visual_bounds;
      else delete roster.visual_bounds;
      assertionVisibility.checks.push(roster);
      assertionVisibility.verified_nodes = assertionVisibility.checks.length;
    }
  }
  let sourceTree = "d".repeat(40);
  try {
    sourceTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Most fixtures are intentionally not Git repositories.
  }
  const sourceIdentity = {
    head: route.source.commit,
    tree: sourceTree,
    tracked_status_sha256: digest(Buffer.alloc(0)),
    clean: true,
  };
  const browserIdentity = {
    path: "/opt/pm-test/chromium",
    bytes: 1,
    sha256: "e".repeat(64),
    version: "Chromium 140.0.0.0",
  };
  const configuration = {
    readiness_timeout_ms: 15_000,
    settle_ms: 250,
    browser_args_profile: BROWSER_ARGS_PROFILE,
    acquisition: ACQUISITION_METHOD,
  };
  const captureBytes = fs.readFileSync(path.join(root, capture.path));
  const visualMetrics =
    (nativeStateProof === "sparse-loading" && coverage.state === "loading") ||
    (nativeStateProof === "sparse-static" && coverage.state === "empty")
      ? validateMeaningfulVisual(inspectPngVisualBytes(captureBytes), {
          state: coverage.state,
          assertion,
          visibility: assertionVisibility,
          bytes: captureBytes,
        })
      : captureVisualMetrics(inspectPngVisualBytes(captureBytes));
  const captureManifest = {
    id: capture.id,
    path: capture.path,
    sha256: capture.sha256,
    pixel_sha256: capture.pixel_sha256,
    visual_metrics: visualMetrics,
    width: capture.width,
    height: capture.height,
    full_page: capture.full_page,
    round: capture.round,
    captured_at: capture.captured_at,
  };
  const invocation = {
    producer: { name: "pm:design-critique-capture", version: producerVersion },
    route_sha256: routeBinding.sha256,
    run_id: route.run_id,
    commit: route.source.commit,
    subject_id: subject.id,
    coverage: {
      id: coverage.id,
      state: coverage.state,
      viewport: coverage.viewport,
      ...(coverage.scenario_id === undefined ? {} : { scenario_id: coverage.scenario_id }),
    },
    capture_id: capture.id,
    route_surface: subject.surface,
    requested_url: requestedUrlIdentity,
    expected_url: requestedUrlIdentity,
    viewport: { width: capture.width, height: capture.height },
    assertion: assertionBinding,
    allowed_origins: allowedOrigins,
    readiness_timeout_ms: configuration.readiness_timeout_ms,
    settle_ms: configuration.settle_ms,
    browser_args_profile: configuration.browser_args_profile,
    acquisition: configuration.acquisition,
  };
  const timestamps = {
    started_at: capture.captured_at,
    page_ready_at: capture.captured_at,
    captured_at: capture.captured_at,
    completed_at: capture.captured_at,
  };
  const manifest = {
    schema_version: 2,
    kind: "product-ui-capture",
    run_id: route.run_id,
    mode: "product-ui",
    commit: route.source.commit,
    route: routeBinding,
    subject_id: subject.id,
    coverage: invocation.coverage,
    capture: captureManifest,
    raw_evidence: {
      accessibility_tree: audits["accessibility-tree"].binding,
      dom_audit: audits["dom-audit"].binding,
      network_ledger: networkBinding,
    },
    page: {
      route_surface: subject.surface,
      requested_url: requestedUrlIdentity,
      expected_url: requestedUrlIdentity,
      final_url: requestedUrlIdentity,
      target_id: pageIdentity.target_id,
      main_frame_id: pageIdentity.main_frame_id,
      loader_id: pageIdentity.loader_id,
      css_viewport: cssViewport,
      state_assertion: {
        ...assertionBinding,
        passed: true,
        visibility: assertionVisibility,
      },
    },
    observation: {
      assurance_level: CAPTURE_ASSURANCE,
      producer: invocation.producer,
      browser: { engine: "chromium", before: browserIdentity, after: browserIdentity },
      source: {
        before: sourceIdentity,
        after: sourceIdentity,
        guard: "clean-tracked-tree-before-and-after",
      },
      network: {
        policy: networkLedger.policy,
        allowed_origins: networkLedger.allowed_origins,
        observed_origins: networkLedger.observed_origins,
        request_count: requests.length,
        ledger_sha256: networkBinding.sha256,
        violations: 0,
      },
      configuration,
      invocation_configuration_sha256: digest(Buffer.from(JSON.stringify(invocation))),
      stability: {
        samples: 2,
        native_observations_sha256: digest(
          Buffer.from(
            JSON.stringify({
              page: pageIdentity,
              assertion_visibility: assertionVisibility,
              accessibility: audits["accessibility-tree"].raw.observations,
              dom: audits["dom-audit"].raw.observations,
            })
          )
        ),
        decoded_pixels_sha256: capture.pixel_sha256,
      },
    },
    timestamps,
  };
  const manifestPath = assertion.focus_label
    ? `${artifactRoot}/files/${capture.id}/capture.json`
    : `${artifactRoot}/files/${capture.id}-capture.json`;
  if (assertion.focus_label && fileLabelBaseline !== "missing") {
    const bytes =
      fileLabelBaseline === "same-pixels"
        ? captureBytes
        : validPng(capture.width, capture.height, coverage.id.endsWith("alternate") ? 40 : 0);
    const image = inspectPngVisualBytes(bytes);
    const target = {
      control_backend_node_id: 3,
      label_backend_node_id: 2,
      control_focused: false,
      label_bounds: { x: 8, y: 8, width: 64, height: 29 },
    };
    const visibility = structuredClone(assertionVisibility);
    for (const point of visibility.checks) point.focus_indicator_regions = [];
    manifest.page.state_assertion.focus_baseline = {
      screenshot: {
        ...write(root, `${path.posix.dirname(manifestPath)}/focus-baseline.png`, bytes),
        pixel_sha256: image.pixelSha256,
        width: image.width,
        height: image.height,
      },
      page: pageIdentity,
      target,
      focused_target: { ...structuredClone(target), control_focused: true },
      visibility,
      stability: { samples: 2, decoded_pixels_sha256: image.pixelSha256 },
      captured_at: capture.captured_at,
    };
  }
  capture.observation = write(root, manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function publishManagedCaptureBundle(fixture, capture) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  const base = `.pm/dev-sessions/dc-test/design-critique/round-1/${capture.id}`;
  const payloads = new Map([
    ["capture.png", fs.readFileSync(path.join(fixture.root, capture.path))],
    [
      "accessibility-tree-raw.json",
      fs.readFileSync(path.join(fixture.root, manifest.raw_evidence.accessibility_tree.path)),
    ],
    [
      "dom-audit-raw.json",
      fs.readFileSync(path.join(fixture.root, manifest.raw_evidence.dom_audit.path)),
    ],
    [
      "network-ledger.json",
      fs.readFileSync(path.join(fixture.root, manifest.raw_evidence.network_ledger.path)),
    ],
  ]);
  const focusBaseline = manifest.page.state_assertion.focus_baseline;
  if (focusBaseline) {
    payloads.set(
      "focus-baseline.png",
      fs.readFileSync(path.join(fixture.root, focusBaseline.screenshot.path))
    );
    focusBaseline.screenshot.path = `${base}/focus-baseline.png`;
  }
  capture.path = `${base}/capture.png`;
  manifest.capture.path = capture.path;
  manifest.raw_evidence.accessibility_tree.path = `${base}/accessibility-tree-raw.json`;
  manifest.raw_evidence.dom_audit.path = `${base}/dom-audit-raw.json`;
  manifest.raw_evidence.network_ledger.path = `${base}/network-ledger.json`;
  for (const [kind, binding] of [
    ["accessibility-tree", manifest.raw_evidence.accessibility_tree],
    ["dom-audit", manifest.raw_evidence.dom_audit],
  ]) {
    const evidence = fixture.captures.evidence.find((item) => {
      if (item.kind !== kind) return false;
      const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, item.path), "utf8"));
      return audit.capture_ids.includes(capture.id);
    });
    const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path), "utf8"));
    audit.raw = binding;
    evidence.sha256 = write(
      fixture.root,
      evidence.path,
      `${JSON.stringify(audit, null, 2)}\n`
    ).sha256;
  }
  payloads.set("capture.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  writeProjectDirectoryAtomic(fixture.root, base, [...payloads], { commitFile: "capture.json" });
  capture.observation = {
    path: `${base}/capture.json`,
    sha256: digest(payloads.get("capture.json")),
  };
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  return { bundle: fs.realpathSync(path.join(fixture.root, base)), payloads };
}

function rewriteNormalizedAudit(fixture, evidence, mutate) {
  const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path), "utf8"));
  if (audit.schema_version === 1) {
    mutate(audit);
  } else {
    const raw = JSON.parse(fs.readFileSync(path.join(fixture.root, audit.raw.path), "utf8"));
    mutate(raw);
    const rawFile = write(fixture.root, audit.raw.path, `${JSON.stringify(raw)}\n`);
    Object.assign(
      audit,
      normalizeAuditBytes(fs.readFileSync(path.join(fixture.root, rawFile.path)), rawFile)
    );
  }
  const rebound = write(fixture.root, evidence.path, `${JSON.stringify(audit)}\n`);
  evidence.sha256 = rebound.sha256;
}

function validPng(
  width,
  height,
  marker = 0,
  ancillaryBytes = 0,
  onePixelMarker = null,
  markerPixelCount = 1,
  focusRing = false
) {
  const cacheKey = `${width}:${height}:${marker}:${ancillaryBytes}:${onePixelMarker}:${markerPixelCount}:${focusRing}`;
  if (PNG_CACHE.has(cacheKey)) return PNG_CACHE.get(cacheKey);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    const offset = row * (width * 4 + 1);
    rows[offset] = 0;
    for (let column = 0; column < width; column += 1) {
      const pixel = offset + 1 + column * 4;
      const header = row < Math.max(1, Math.floor(height * 0.16));
      const sidebar = !header && column < Math.max(1, Math.floor(width * 0.18));
      const card =
        !header &&
        !sidebar &&
        row > height * 0.3 &&
        row < height * 0.72 &&
        column > width * 0.28 &&
        column < width * 0.88;
      const accent = marker % 64;
      const color = header
        ? [25 + accent, 45 + Math.floor(accent / 2), 105 + accent]
        : sidebar
          ? [224, 231, 244]
          : card
            ? [255, 255, 255]
            : [242, 245, 250];
      rows[pixel] = color[0];
      rows[pixel + 1] = color[1];
      rows[pixel + 2] = color[2];
      rows[pixel + 3] = 255;
    }
  }
  if (onePixelMarker !== null) {
    for (let index = 0; index < markerPixelCount; index += 1) {
      const pixelIndex = width * height - 1 - index;
      const row = Math.floor(pixelIndex / width);
      const column = pixelIndex % width;
      const pixel = row * (width * 4 + 1) + 1 + column * 4;
      rows[pixel] = onePixelMarker;
      rows[pixel + 1] = 10;
      rows[pixel + 2] = 20;
    }
  }
  if (typeof focusRing === "string" && focusRing.startsWith("sparse-state-")) {
    for (let y = 324; y < 412; y++)
      for (let x = 390; x < 510; x++) {
        const spinner =
          ["sparse-state-loading", "sparse-state-shared", "sparse-state-gap"].includes(focusRing) &&
          x >= 434 &&
          x < 466 &&
          y < 356 &&
          (x === 434 || x === 465 || y === 324 || y === 355);
        const text =
          focusRing !== "sparse-state-loading" && y >= 392 && y < 400 && (x - 390) % 12 < 2;
        const pixel = y * (width * 4 + 1) + 1 + x * 4;
        rows[pixel] = rows[pixel + 1] = rows[pixel + 2] = spinner || text ? 32 : 255;
      }
    if (focusRing === "sparse-state-beacon") {
      const pixel = 340 * (width * 4 + 1) + 1 + 450 * 4;
      rows[pixel] = 255;
      rows[pixel + 1] = rows[pixel + 2] = 0;
    }
    if (focusRing === "sparse-state-unrelated")
      for (let y = 324; y < 332; y++)
        for (let x = 700; x < 708; x++) {
          const pixel = y * (width * 4 + 1) + 1 + x * 4;
          rows[pixel] = rows[pixel + 1] = rows[pixel + 2] = 32;
        }
    if (focusRing === "sparse-state-gap")
      for (let y = 364; y < 380; y++)
        for (let x = 420; x < 452; x++) {
          const pixel = y * (width * 4 + 1) + 1 + x * 4;
          rows[pixel] = rows[pixel + 1] = rows[pixel + 2] = 32;
        }
  } else if (typeof focusRing === "string" && focusRing.startsWith("pending-")) {
    for (let y = 324; y < 360; y++)
      for (let x = 390; x < 510; x++) {
        const busy = focusRing === "pending-busy";
        const border = x < 392 || x >= 508 || y < 326 || y >= 358;
        const text = y >= 336 && y < 348 && x >= 406 && x < 490 && (x - 406) % 12 < 5;
        const spinner =
          x >= 444 &&
          x < 460 &&
          y >= 334 &&
          y < 350 &&
          (x < 446 || x >= 458 || y < 336 || y >= 348);
        const color = busy
          ? spinner
            ? [255, 255, 255]
            : [32, 80, 180]
          : border
            ? [32, 80, 180]
            : text
              ? [30, 30, 30]
              : [255, 255, 255];
        const pixel = y * (width * 4 + 1) + 1 + x * 4;
        for (let channel = 0; channel < 3; channel++) rows[pixel + channel] = color[channel];
      }
    if (focusRing.startsWith("pending-wide-localized")) {
      for (let y = 324; y < 369; y++)
        for (let x = 390; x < 731; x++) {
          const text = y >= 342 && y < 351 && x >= 520 && x < 604 && (x - 520) % 12 < 5;
          const spinner =
            focusRing === "pending-wide-localized-busy" &&
            x >= 492 &&
            x < 508 &&
            y >= 338 &&
            y < 354 &&
            (x === 492 || x === 507 || y === 338 || y === 353);
          const color = text || spinner ? [255, 255, 255] : [190, 55, 45];
          const pixel = y * (width * 4 + 1) + 1 + x * 4;
          for (let channel = 0; channel < 3; channel++) rows[pixel + channel] = color[channel];
        }
      if (focusRing === "pending-wide-localized-beacon") {
        for (let y = 345; y < 347; y++)
          for (let x = 501; x < 503; x++) {
            const pixel = y * (width * 4 + 1) + 1 + x * 4;
            rows[pixel] = rows[pixel + 1] = rows[pixel + 2] = 255;
          }
      }
    }
    if (focusRing === "pending-four-pixel") {
      for (let y = 339; y <= 340; y++)
        for (let x = 449; x <= 450; x++) {
          const pixel = y * (width * 4 + 1) + 1 + x * 4;
          rows[pixel] = rows[pixel + 1] = rows[pixel + 2] = 0;
        }
    } else if (["pending-beacon", "pending-two-pixel"].includes(focusRing)) {
      for (let x = 450; x < (focusRing === "pending-beacon" ? 451 : 452); x++) {
        const pixel = 340 * (width * 4 + 1) + 1 + x * 4;
        rows[pixel] = 250;
        rows[pixel + 1] = 0;
        rows[pixel + 2] = 250;
      }
    }
    if (focusRing === "pending-group-noise") {
      for (let y = 324; y < 360; y++)
        for (let x = 600; x < 720; x++) {
          const pixel = y * (width * 4 + 1) + 1 + x * 4;
          rows[pixel] = 30;
          rows[pixel + 1] = 80;
          rows[pixel + 2] = 180;
        }
    }
  } else if (
    focusRing === "state-content" ||
    focusRing === "state-content-shifted" ||
    focusRing === "state-beacon" ||
    focusRing === "two-pixel-beacon"
  ) {
    for (
      let y = 324;
      y < (focusRing === "state-beacon" || focusRing === "two-pixel-beacon" ? 325 : 360);
      y++
    ) {
      for (
        let x = 390;
        x < (focusRing === "state-beacon" ? 391 : focusRing === "two-pixel-beacon" ? 392 : 510);
        x++
      ) {
        if (y % 12 >= 5) continue;
        const pixel =
          y * (width * 4 + 1) + 1 + (x + (focusRing === "state-content-shifted" ? 10 : 0)) * 4;
        rows[pixel] = 30;
        rows[pixel + 1] = 30;
        rows[pixel + 2] = 30;
      }
    }
  } else if (focusRing === "focus-edge-beacons") {
    for (const top of [5, 38])
      for (let y = top; y < top + 2; y++)
        for (let x = 10; x < 12; x++) {
          const pixel = y * (width * 4 + 1) + 1 + x * 4;
          for (let channel = 0; channel < 3; channel++) rows[pixel + channel] = 255;
        }
  } else if (focusRing === "nearby-noise" || focusRing === "interior-noise") {
    const left = focusRing === "interior-noise" ? 30 : 90;
    const size = focusRing === "interior-noise" ? 6 : 16;
    for (let y = 15; y < 15 + size; y += 1) {
      for (let x = left; x < left + size; x += 1) {
        const pixel = y * (width * 4 + 1) + 1 + x * 4;
        rows[pixel] = 255;
        rows[pixel + 1] = 255;
        rows[pixel + 2] = 255;
      }
    }
  } else if (focusRing) {
    for (let y = 5; y < 40; y += 1) {
      for (let x = 5; x < 75; x += 1) {
        if (x >= 8 && x < 72 && y >= 8 && y < 37) continue;
        const pixel = y * (width * 4 + 1) + 1 + x * 4;
        rows[pixel] = 20;
        rows[pixel + 1] = 240;
        rows[pixel + 2] = 130;
      }
    }
  }
  const chunks = [
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.alloc(1024 + ancillaryBytes, 65)),
  ];
  chunks.push(pngChunk("IDAT", zlib.deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0)));
  const png = Buffer.concat(chunks);
  PNG_CACHE.set(cacheKey, png);
  return png;
}

function pngHeaderOnly(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const prefix = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header)]);
  return Buffer.concat([prefix, Buffer.alloc(1024 - prefix.length)]);
}

function onePixelBeaconPng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    const offset = row * (width * 4 + 1);
    for (let column = 0; column < width; column += 1) {
      const pixel = offset + 1 + column * 4;
      rows[pixel] = 250;
      rows[pixel + 1] = 250;
      rows[pixel + 2] = 250;
      rows[pixel + 3] = 255;
    }
  }
  const lastPixel = rows.length - 4;
  rows[lastPixel] = 0;
  rows[lastPixel + 1] = 0;
  rows[lastPixel + 2] = 0;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.alloc(1024, 65)),
    pngChunk("IDAT", zlib.deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function nearUniformTwoTilePng(width, height) {
  const changedPixels = Math.ceil(width * height * 0.0025);
  const changedPerTile = Math.ceil(changedPixels / 2);
  const tileWidth = Math.ceil(width / 8);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * (width * 4 + 1);
    for (let column = 0; column < width; column += 1) {
      const firstTileIndex = row * tileWidth + column;
      const secondTileIndex = row * tileWidth + column - tileWidth;
      const changed =
        (column < tileWidth && firstTileIndex < changedPerTile) ||
        (column >= tileWidth &&
          column < tileWidth * 2 &&
          secondTileIndex < changedPixels - changedPerTile);
      const pixel = rowOffset + 1 + column * 4;
      rows[pixel] = changed ? 0 : 250;
      rows[pixel + 1] = changed ? 0 : 250;
      rows[pixel + 2] = changed ? 0 : 250;
      rows[pixel + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.alloc(1024, 65)),
    pngChunk("IDAT", zlib.deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function transparentPng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function nearTransparentVariedPng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * (width * 4 + 1);
    for (let column = 0; column < width; column += 1) {
      const pixel = rowOffset + 1 + column * 4;
      rows[pixel] = (column * 17 + row * 31) % 256;
      rows[pixel + 1] = (column * 47 + row * 13) % 256;
      rows[pixel + 2] = (column * 7 + row * 61) % 256;
      rows[pixel + 3] = 1;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function validPdf() {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
  ];
  let body = "%PDF-1.7\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += object;
  }
  body += `%${"padding".repeat(150)}\n`;
  const xref = Buffer.byteLength(body, "latin1");
  body += "xref\n0 4\n0000000000 65535 f \n";
  for (const offset of offsets.slice(1)) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(testCrc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return chunk;
}

function testCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function binding(root, rel) {
  return { path: rel, sha256: digest(fs.readFileSync(path.join(root, rel))) };
}

function htmlReport(source, captures, reviewsBinding, reviews, report) {
  source = { path: source.path, sha256: `sha256:${source.sha256}` };
  captures = { path: captures.path, sha256: `sha256:${captures.sha256}` };
  reviewsBinding = {
    path: reviewsBinding.path,
    sha256: `sha256:${reviewsBinding.sha256}`,
  };
  const meta = {
    schema_version: 1,
    id: "report:design-critique-test",
    kind: "report",
    slug: "design-critique-test",
    lifecycle: "reviewed",
    title: "Design critique test",
    generated_at: "2026-07-12T00:00:00Z",
    generator: { name: "pm:design-critique", version: PLUGIN_VERSION },
    source,
    evidence: [captures, reviewsBinding],
  };
  const findingMarkers = (report.findings || [])
    .map((finding) => {
      const projection = {
        id: finding.id,
        priority: finding.priority,
        status: finding.status,
        owner: finding.owner,
        summary: finding.summary,
        remediation: finding.remediation,
        evidence_ids: finding.evidence_ids,
        before_capture_id: finding.before_capture_id || null,
        after_capture_id: finding.after_capture_id || null,
        ...(finding.proof_assertion !== undefined && { proof_assertion: finding.proof_assertion }),
      };
      const projectionHash = digest(Buffer.from(JSON.stringify(projection)));
      const proof = finding.proof_assertion ? ` ${finding.proof_assertion}` : "";
      return `<article data-dc-finding-id="${finding.id}" data-dc-finding-priority="${finding.priority}" data-dc-finding-status="${finding.status}" data-dc-finding-sha256="${projectionHash}">${finding.priority} ${finding.status} ${finding.owner} ${finding.summary} ${finding.remediation} ${finding.evidence_ids.join(" ")}${proof}</article>`;
    })
    .join("");
  const scoreMarkers = Object.entries(report.scores)
    .map(
      ([key, score]) =>
        `<span data-dc-score-key="${key}" data-dc-score-value="${score.value}">${key} ${score.value} ${score.rationale}</span>`
    )
    .join("");
  const reviewMarkers = (reviews.rounds || [])
    .flatMap((round) =>
      round.reviews.map((review) => {
        const summary =
          review.perspective === "primary" ? review.result.summary : review.result.first_impression;
        const projection = {
          review_id: review.review_id,
          perspective: review.perspective,
          round: round.round,
          execution_mode: review.execution.mode,
          assurance: review.execution.assurance,
          model: review.execution.runtime.model,
          summary,
          finding_count: review.result.findings.length,
        };
        return `<article data-dc-review-id="${review.review_id}" data-dc-perspective="${review.perspective}" data-dc-review-sha256="${digest(Buffer.from(canonicalJson(projection)))}">${review.perspective} ${review.execution.assurance} ${review.execution.runtime.model} ${summary} ${review.result.findings.length}</article>`;
      })
    )
    .join("");
  const reconciliationMarkers = (report.reconciliation || [])
    .map((row) => {
      const projection = {
        id: row.id,
        agreement: row.agreement,
        disposition: row.disposition,
        rationale: row.rationale,
        source_finding_refs: row.source_finding_refs,
        final_finding_id: row.final_finding_id,
      };
      const refs = row.source_finding_refs
        .map((ref) => `${ref.review_id}:${ref.finding_id}`)
        .join(" ");
      return `<article data-dc-reconciliation-id="${row.id}" data-dc-reconciliation-sha256="${digest(Buffer.from(canonicalJson(projection)))}">${row.agreement} ${row.disposition} ${row.rationale} ${row.final_finding_id} ${refs}</article>`;
    })
    .join("");
  const nextHash = digest(Buffer.from(report.next_action));
  const topIssueHash = digest(Buffer.from(report.top_issue));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Design critique test</title><script id="pm-artifact" type="application/json">${JSON.stringify(meta)}</script><style>.skip-link{position:absolute}.skip-link:focus{position:static}:focus-visible{outline:3px solid #05f}@media(max-width:600px){main{padding:1rem}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto}}@media print{nav{display:none}}</style></head><body><a class="skip-link" href="#main">Skip</a><nav aria-label="Report"><a href="#findings">Findings</a></nav><main id="main"><h1>Design critique test</h1><p>Reviewed</p><p data-dc-outcome="${report.outcome}">${report.outcome}</p><p data-dc-coverage="${report.coverage.percent}">${report.coverage.percent}%</p><p data-dc-top-issue-sha256="${topIssueHash}">${report.top_issue}</p><p data-dc-next-action-sha256="${nextHash}">${report.next_action}</p>${scoreMarkers}<section id="reviews"><h2>Review perspectives</h2><p data-dc-review-assurance="${report.review_assurance}">${report.review_assurance}</p>${reviewMarkers}${reconciliationMarkers}</section><section id="findings"><h2>Findings</h2><p>No blocking findings.</p>${findingMarkers}</section></main></body></html>`;
}

function artifactSubjectHtml() {
  const meta = {
    schema_version: 1,
    id: "report:artifact-subject",
    kind: "report",
    slug: "artifact-subject",
    lifecycle: "reviewed",
    title: "Artifact subject",
    generated_at: "2026-07-12T00:00:00Z",
    generator: { name: "pm:test", version: "1" },
    source: { path: "source.md", sha256: null },
    evidence: [],
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Artifact subject</title><script id="pm-artifact" type="application/json">${JSON.stringify(meta)}</script><style>.skip-link{position:absolute}.skip-link:focus{position:static}:focus-visible{outline:3px solid #05f}@media(max-width:600px){main{padding:1rem}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto}}@media print{nav{display:none}}</style></head><body><a class="skip-link" href="#main">Skip</a><nav aria-label="Report"><a href="#content">Content</a></nav><main id="main"><h1>Artifact subject</h1><p data-pm-lifecycle>reviewed</p><section id="content"><h2>Content</h2><p>Evidence subject.</p></section></main></body></html>`;
}

function check(fixture, commit = COMMIT, options = {}) {
  return checkDesignCritique({
    root: fixture.root,
    routePath: fixture.routePath,
    capturesPath: fixture.capturesPath,
    reportPath: fixture.reportPath,
    commit,
    verifyGit: false,
    verifyBrowser: false,
    ...options,
  });
}

function renderedMarkers(report, hidden = () => false) {
  const rows = [
    [{ "data-dc-outcome": report.outcome }, report.outcome],
    [{ "data-dc-coverage": String(report.coverage.percent) }, `${report.coverage.percent}%`],
    [{ "data-dc-top-issue-sha256": digest(Buffer.from(report.top_issue)) }, report.top_issue],
    [{ "data-dc-next-action-sha256": digest(Buffer.from(report.next_action)) }, report.next_action],
    ...Object.entries(report.scores).map(([key, score]) => [
      { "data-dc-score-key": key, "data-dc-score-value": String(score.value) },
      score.rationale,
    ]),
  ];
  return rows.map(([attributes, text]) => ({
    attributes,
    text,
    firstScreenText: text,
    visible: !hidden(attributes),
    inViewport: true,
  }));
}

function rewrite(root, rel, value) {
  write(root, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function rewriteReportAndHtml(fixture) {
  refreshReviews(fixture);
  rewriteBoundReportAndHtml(fixture);
}

function rewriteBoundReportAndHtml(fixture) {
  rewrite(fixture.root, fixture.reportPath, fixture.report);
  write(
    fixture.root,
    "evidence/report.html",
    htmlReport(
      binding(fixture.root, fixture.reportPath),
      binding(fixture.root, fixture.capturesPath),
      binding(fixture.root, fixture.reviewsPath),
      fixture.reviews,
      fixture.report
    )
  );
}

function rewriteReviewsAndReport(fixture) {
  rewrite(fixture.root, fixture.reviewsPath, fixture.reviews);
  fixture.report.reviews = binding(fixture.root, fixture.reviewsPath);
  rewriteBoundReportAndHtml(fixture);
}

function refreshReviews(fixture) {
  const rebuilt = makeReviews(
    fixture.root,
    fixture.route,
    fixture.captures,
    fixture.report.scores,
    fixture.report.rounds,
    fixture.routePath
  );
  rebuilt.route = binding(fixture.root, fixture.routePath);
  rebuilt.captures = binding(fixture.root, fixture.capturesPath);
  for (const round of rebuilt.rounds) {
    const primary = round.reviews.find((item) => item.perspective === "primary");
    if (round.round !== fixture.report.rounds)
      for (const score of Object.values(primary.result.scores))
        score.evidence_ids = [primary.input.capture_ids[0]];
  }
  fixture.report.reconciliation = [];
  for (const finalFinding of fixture.report.findings || []) {
    const sourceRound =
      fixture.report.rounds === 2 &&
      finalFinding.status === "resolved" &&
      ["P0", "P1"].includes(finalFinding.priority)
        ? 1
        : fixture.report.rounds;
    const primary = rebuilt.rounds[sourceRound - 1].reviews.find(
      (item) => item.perspective === "primary"
    );
    const sourceEvidence =
      sourceRound === 1 && finalFinding.before_capture_id
        ? [finalFinding.before_capture_id]
        : finalFinding.evidence_ids.filter((id) =>
            [...primary.input.capture_ids, ...primary.input.evidence_ids].includes(id)
          );
    const coverageIds = uniqueCoverageIds(fixture, finalFinding, sourceEvidence);
    const reviewFinding = {
      subject_id: finalFinding.subject_id,
      region: finalFinding.region,
      rule: finalFinding.rule,
      coverage_ids: coverageIds,
      evidence_ids: sourceEvidence,
      priority: finalFinding.priority,
      owner: finalFinding.owner,
      basis: "objective",
      confidence: "high",
      summary: finalFinding.summary,
      impact: "The rendered evidence demonstrates the reported user impact.",
      remediation: finalFinding.remediation,
    };
    reviewFinding.id = reviewFindingId(primary.review_id, reviewFinding);
    primary.result.findings.push(reviewFinding);
    const ref = { review_id: primary.review_id, finding_id: reviewFinding.id };
    if (sourceRound < fixture.report.rounds) {
      const finalPrimary = rebuilt.rounds
        .at(-1)
        .reviews.find((item) => item.perspective === "primary");
      finalPrimary.input.prior_finding_refs.push(ref);
      const priorSourcePath = `evidence/review-round-${fixture.report.rounds}-prior-findings.json`;
      const priorSource = finalPrimary.input.prior_findings_source
        ? JSON.parse(fs.readFileSync(path.join(fixture.root, priorSourcePath), "utf8"))
        : {
            schema_version: 1,
            run_id: fixture.route.run_id,
            commit: fixture.route.source.commit,
            for_round: fixture.report.rounds,
            findings: [],
            created_at: "2026-07-12T01:29:55Z",
          };
      priorSource.findings.push({ review_id: primary.review_id, finding: reviewFinding });
      finalPrimary.input.prior_findings_source = write(
        fixture.root,
        priorSourcePath,
        `${JSON.stringify(priorSource, null, 2)}\n`
      );
      const payload = { ...finalPrimary.input };
      delete payload.payload_sha256;
      finalPrimary.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
    }
    const row = {
      subject_id: finalFinding.subject_id,
      region: finalFinding.region,
      rule: finalFinding.rule,
      coverage_ids: coverageIds,
      source_finding_refs: [ref],
      agreement: "single-source",
      disposition: finalFinding.status === "dismissed" ? "dismissed" : "accepted",
      final_finding_id: finalFinding.id,
      decision_evidence_ids: finalFinding.evidence_ids.filter((id) => !sourceEvidence.includes(id)),
      rationale: "The final report preserves the evidence-bound reviewer finding.",
    };
    row.id = reconciliationId(row);
    fixture.report.reconciliation.push(row);
  }
  for (const round of rebuilt.rounds)
    for (const review of round.reviews) attachReviewReceipt(fixture.root, review, round.round);
  fixture.reviews = rebuilt;
  rewrite(fixture.root, fixture.reviewsPath, fixture.reviews);
  fixture.report.reviews = binding(fixture.root, fixture.reviewsPath);
}

function uniqueCoverageIds(fixture, finalFinding, evidenceIds) {
  const coverage = new Set();
  for (const id of evidenceIds) {
    const capture = fixture.captures.captures.find((item) => item.id === id);
    if (capture) coverage.add(capture.coverage_id);
  }
  if (coverage.size === 0) {
    for (const item of fixture.route.coverage)
      if (item.subject_id === finalFinding.subject_id && item.required) coverage.add(item.id);
  }
  return [...coverage].sort();
}

test("accepts a complete product UI evidence chain", () => {
  const fixture = makeFixture();
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("hashes each managed capture bundle once per design-critique validation", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const capture = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const { bundle, payloads } = publishManagedCaptureBundle(fixture, capture);
  const payloadPaths = new Set([...payloads.keys()].map((name) => path.join(bundle, name)));
  const bytesRead = new Map([...payloadPaths].map((file) => [file, 0]));
  const descriptorPaths = new Map();
  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  const originalClose = fs.closeSync;
  fs.openSync = function trackManagedPayloadOpen(file, ...args) {
    const descriptor = Reflect.apply(originalOpen, fs, [file, ...args]);
    const resolved = path.resolve(String(file));
    if (payloadPaths.has(resolved)) descriptorPaths.set(descriptor, resolved);
    return descriptor;
  };
  fs.readSync = function trackManagedPayloadRead(descriptor, ...args) {
    const count = Reflect.apply(originalRead, fs, [descriptor, ...args]);
    const file = descriptorPaths.get(descriptor);
    if (file && count > 0) bytesRead.set(file, bytesRead.get(file) + count);
    return count;
  };
  fs.closeSync = function trackManagedPayloadClose(descriptor, ...args) {
    descriptorPaths.delete(descriptor);
    return Reflect.apply(originalClose, fs, [descriptor, ...args]);
  };

  try {
    assert.deepEqual(check(fixture), { ok: true, issues: [] });
    const bundleBytes = [...payloads.values()].reduce((total, bytes) => total + bytes.length, 0);
    assert.equal(
      [...bytesRead.values()].reduce((total, bytes) => total + bytes, 0),
      bundleBytes * 2
    );
    for (const [name, bytes] of payloads)
      assert.equal(bytesRead.get(path.join(bundle, name)), bytes.length * 2, name);

    assert.deepEqual(check(fixture), { ok: true, issues: [] });
    assert.equal(
      [...bytesRead.values()].reduce((total, bytes) => total + bytes, 0),
      bundleBytes * 4
    );
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
    fs.closeSync = originalClose;
  }
});

test("mirrors the trusted producer's route cardinality limits", async (t) => {
  await t.test("allows 100 subjects but rejects 101", () => {
    const fixture = makeFixture();
    for (let index = 1; index < 100; index += 1)
      fixture.route.subjects.push({
        ...fixture.route.subjects[0],
        id: `account-detail-${index}`,
        surface: `/accounts/${index + 1}`,
      });
    rewrite(fixture.root, fixture.routePath, fixture.route);

    const atLimit = check(fixture);
    assert.equal(
      atLimit.issues.some(
        (issue) => issue.path === "route.subjects" && /1 through 100/.test(issue.message)
      ),
      false
    );

    fixture.route.subjects.push({
      ...fixture.route.subjects[0],
      id: "account-detail-over-limit",
      surface: "/accounts/over-limit",
    });
    rewrite(fixture.root, fixture.routePath, fixture.route);

    const aboveLimit = check(fixture);
    assert.equal(aboveLimit.ok, false);
    assert.equal(
      aboveLimit.issues.filter(
        (issue) => issue.path === "route.subjects" && /1 through 100/.test(issue.message)
      ).length,
      1
    );
    assert.doesNotMatch(JSON.stringify(aboveLimit.issues), /account-detail-over-limit/);
  });

  await t.test("allows 1,000 coverage rows but rejects 1,001", () => {
    const fixture = makeFixture();
    const repeated = fixture.route.coverage.find((item) => item.id === "ui-empty");
    while (fixture.route.coverage.length < 1_000) {
      const index = fixture.route.coverage.length;
      fixture.route.coverage.push({ ...repeated, id: `repeated-empty-${index}` });
    }
    rewrite(fixture.root, fixture.routePath, fixture.route);

    const atLimit = check(fixture);
    assert.equal(
      atLimit.issues.some(
        (issue) => issue.path === "route.coverage" && /1 through 1000 rows/.test(issue.message)
      ),
      false
    );
    assert.ok(
      atLimit.issues.filter((issue) => /duplicate subject\/state\/viewport/.test(issue.message))
        .length <= 25
    );

    fixture.route.coverage.push({ ...repeated, id: "repeated-empty-over-limit" });
    rewrite(fixture.root, fixture.routePath, fixture.route);

    const aboveLimit = check(fixture);
    assert.equal(aboveLimit.ok, false);
    assert.equal(
      aboveLimit.issues.filter(
        (issue) => issue.path === "route.coverage" && /1 through 1000 rows/.test(issue.message)
      ).length,
      1
    );
    assert.equal(
      aboveLimit.issues.filter((issue) => /duplicate subject\/state\/viewport/.test(issue.message))
        .length,
      0
    );
    assert.doesNotMatch(JSON.stringify(aboveLimit.issues), /repeated-empty-over-limit/);
  });

  await t.test("rejects more than two capture rows per maximum coverage set", () => {
    const fixture = makeFixture();
    const template = fixture.captures.captures[0];
    while (fixture.captures.captures.length <= 2_000)
      fixture.captures.captures.push({
        ...template,
        id: `capture-history-${fixture.captures.captures.length}`,
        active: false,
      });
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);

    const target = fs.realpathSync(path.join(fixture.root, template.path));
    const original = fs.openSync;
    let captureReads = 0;
    fs.openSync = function counted(file, ...args) {
      try {
        if (fs.realpathSync(String(file)) === target) captureReads += 1;
      } catch {
        // Unrelated missing paths cannot be the retained capture under observation.
      }
      return original.call(this, file, ...args);
    };
    let result;
    try {
      result = check(fixture);
    } finally {
      fs.openSync = original;
    }
    assert.equal(result.ok, false);
    assert.equal(
      result.issues.filter(
        (issue) => issue.path === "captures.captures" && /at most 2000 rows/.test(issue.message)
      ).length,
      1
    );
    assert.equal(captureReads, 0);
    assert.doesNotMatch(JSON.stringify(result.issues), /capture-history-/);
  });

  await t.test(
    "rejects duplicate coverage and round rows at the limit without decode amplification",
    () => {
      const fixture = makeFixture();
      const template = fixture.captures.captures[0];
      fixture.captures.captures = [template];
      while (fixture.captures.captures.length < 2_000)
        fixture.captures.captures.push({
          ...template,
          id: `capture-amplification-${fixture.captures.captures.length}`,
          active: false,
        });
      rewrite(fixture.root, fixture.capturesPath, fixture.captures);

      const original = zlib.inflateSync;
      let inflations = 0;
      zlib.inflateSync = function counted(...args) {
        inflations += 1;
        return original.apply(this, args);
      };
      let result;
      try {
        result = check(fixture);
      } finally {
        zlib.inflateSync = original;
      }

      const details = result.issues.filter((issue) =>
        /duplicates the coverage\/round capture/.test(issue.message)
      );
      const summaries = result.issues.filter((issue) =>
        /additional duplicate coverage\/round captures omitted/.test(issue.message)
      );
      assert.equal(result.ok, false);
      assert.equal(details.length, 24);
      assert.equal(summaries.length, 1);
      assert.match(summaries[0].message, /^1975 additional/);
      assert.equal(inflations, 1);
    }
  );
});

test("malformed route and capture collections return issues instead of throwing", async (t) => {
  for (const field of ["subjects", "coverage"])
    await t.test(`route.${field} object`, () => {
      const fixture = makeFixture();
      fixture.route[field] = {};
      rewrite(fixture.root, fixture.routePath, fixture.route);

      let result;
      assert.doesNotThrow(() => {
        result = check(fixture);
      });
      assert.equal(result.ok, false);
      assert.equal(
        result.issues.some((issue) => issue.path === `route.${field}`),
        true
      );
    });

  for (const field of ["subjects", "coverage"])
    await t.test(`route.${field} non-object row`, () => {
      const fixture = makeFixture();
      fixture.route[field] = [null];
      rewrite(fixture.root, fixture.routePath, fixture.route);

      let result;
      assert.doesNotThrow(() => {
        result = check(fixture);
      });
      assert.equal(result.ok, false);
      assert.equal(
        result.issues.some(
          (issue) => issue.path === `route.${field}[0]` && issue.message === "must be an object"
        ),
        true
      );
    });

  for (const [label, value] of [
    ["object", {}],
    ["non-object rows", [null, 1, "bad"]],
  ])
    await t.test(`captures.evidence ${label}`, () => {
      const fixture = makeFixture();
      fixture.captures.evidence = value;
      rewrite(fixture.root, fixture.capturesPath, fixture.captures);
      let result;
      assert.doesNotThrow(() => {
        result = check(fixture);
      });
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((issue) => issue.path.startsWith("captures.evidence")));
      const packetRoute = ".pm/dev-sessions/example/design-critique/route.json";
      rewrite(fixture.root, packetRoute, fixture.route);
      assert.throws(
        () =>
          loadDesignReviewPacket({
            root: fixture.root,
            routePath: packetRoute,
            capturesPath: fixture.capturesPath,
            round: 1,
          }),
        /captures\.evidence.*must be an (array|object)/
      );
    });

  await t.test("captures.captures object", () => {
    const fixture = makeFixture();
    fixture.captures.captures = {};
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);

    let result;
    assert.doesNotThrow(() => {
      result = check(fixture);
    });
    assert.equal(result.ok, false);
    assert.equal(
      result.issues.some((issue) => issue.path === "captures.captures"),
      true
    );
  });

  await t.test("captures.captures non-object row", () => {
    const fixture = makeFixture();
    fixture.captures.captures = [null];
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);

    let result;
    assert.doesNotThrow(() => {
      result = check(fixture);
    });
    assert.equal(result.ok, false);
    assert.equal(
      result.issues.some(
        (issue) => issue.path === "captures.captures[0]" && issue.message === "must be an object"
      ),
      true
    );
  });

  await t.test("caps indexed non-object row diagnostics", () => {
    const fixture = makeFixture();
    fixture.route.coverage = Array.from({ length: 1_000 }, () => null);
    rewrite(fixture.root, fixture.routePath, fixture.route);

    let result;
    assert.doesNotThrow(() => {
      result = check(fixture);
    });
    const details = result.issues.filter(
      (issue) =>
        /^route\.coverage\[\d+\]$/.test(issue.path) && issue.message === "must be an object"
    );
    const summaries = result.issues.filter(
      (issue) =>
        issue.path === "route.coverage" &&
        /additional non-object rows omitted after 24 indexed diagnostics/.test(issue.message)
    );
    assert.equal(result.ok, false);
    assert.equal(details.length, 24);
    assert.equal(summaries.length, 1);
    assert.match(summaries[0].message, /^976 additional/);
  });

  for (const value of [null, "invalid", 7])
    await t.test(`scalar route ${JSON.stringify(value)}`, () => {
      const fixture = makeFixture();
      rewrite(fixture.root, fixture.routePath, value);

      let result;
      assert.doesNotThrow(() => {
        result = check(fixture);
      });
      assert.equal(result.ok, false);
      assert.equal(
        result.issues.some(
          (issue) => issue.path === "route" && issue.message === "must be an object"
        ),
        true
      );
    });

  for (const value of [null, "invalid", 7])
    await t.test(`scalar captures ${JSON.stringify(value)}`, () => {
      const fixture = makeFixture();
      rewrite(fixture.root, fixture.capturesPath, value);

      let result;
      assert.doesNotThrow(() => {
        result = check(fixture);
      });
      assert.equal(result.ok, false);
      assert.equal(
        result.issues.some(
          (issue) => issue.path === "captures" && issue.message === "must be an object"
        ),
        true
      );
    });
});

test("rejects duplicate subject, state, and viewport coverage decisions", () => {
  const fixture = makeFixture();
  fixture.route.coverage.push({
    ...fixture.route.coverage.find((item) => item.id === "ui-empty"),
    id: "ui-empty-duplicate",
  });
  rewrite(fixture.root, fixture.routePath, fixture.route);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /duplicates the subject\/state\/viewport decision/);
});

test("named scenarios admit distinct applicability decisions on one page", () => {
  const fixture = makeFixture();
  fixture.route.scenarios = [
    {
      id: "spanish",
      subject_id: "account-detail",
      description: "Spanish account settings with saved fixture data",
    },
  ];
  fixture.route.coverage.push({
    ...fixture.route.coverage.find((row) => row.id === "ui-empty"),
    id: "ui-empty-spanish",
    scenario_id: "spanish",
  });
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("named scenarios bind required capture identity and reject manifest drift", () => {
  const fixture = makeFixture();
  fixture.route.scenarios = [
    {
      id: "spanish",
      subject_id: "account-detail",
      description: "Spanish account settings with saved fixture data",
    },
  ];
  fixture.route.coverage[0].scenario_id = "spanish";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.root, capture.observation.path)));
  delete manifest.coverage.scenario_id;
  rewrite(fixture.root, capture.observation.path, manifest);
  capture.observation = binding(fixture.root, capture.observation.path);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.match(JSON.stringify(check(fixture).issues), /must match the routed subject/);
});

test("named scenarios cannot hide the second capture of a cross-state pixel comparison", () => {
  const fixture = makeFixture();
  addRequiredStateCapture(fixture, "boundary", validPng(1440, 1000, 20));
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 80));
  fixture.route.scenarios = [
    {
      id: "alternate",
      subject_id: "account-detail",
      description: "Alternate keyboard interaction with the same account page",
    },
  ];
  fixture.route.coverage.push({
    ...fixture.route.coverage.find((row) => row.id === "ui-keyboard"),
    id: "ui-keyboard-alternate",
    scenario_id: "alternate",
  });
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const bytes = validPng(1440, 1000, 20, 0, null, 1, "state-beacon");
  const capture = {
    ...fixture.captures.captures.find((row) => row.coverage_id === "ui-keyboard"),
    id: "capture-ui-keyboard-alternate",
    coverage_id: "ui-keyboard-alternate",
    ...write(fixture.root, "evidence/files/keyboard-alternate.png", bytes),
    pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
  };
  fixture.captures.captures.push(capture);
  fixture.captures.evidence.push(
    auditEvidenceFile(fixture.root, "alternate-a11y", "accessibility-tree", [capture], 2),
    auditEvidenceFile(fixture.root, "alternate-dom", "dom-audit", [capture], 2)
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.coverage = { required: 5, captured: 5, percent: 100 };
  rewriteReportAndHtml(fixture);
  assert.equal(
    check(fixture).issues.some(
      (issue) =>
        /materially different decoded pixels/.test(issue.message) && /alternate/.test(issue.path)
    ),
    true
  );
});

test("named scenarios reject beacon-only differences between variants of the same state", () => {
  const fixture = makeFixture();
  fixture.route.scenarios = [
    {
      id: "alternate",
      subject_id: "account-detail",
      description: "Alternate primary locale on the same account page",
    },
  ];
  fixture.route.coverage.push({
    ...fixture.route.coverage[0],
    id: "ui-primary-alternate",
    scenario_id: "alternate",
  });
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const bytes = validPng(1440, 1000, 0, 0, null, 1, "state-beacon");
  const capture = {
    ...fixture.captures.captures[0],
    id: "capture-ui-primary-alternate",
    coverage_id: "ui-primary-alternate",
    ...write(fixture.root, "evidence/files/primary-alternate.png", bytes),
    pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
  };
  fixture.captures.captures.push(capture);
  fixture.captures.evidence.push(
    auditEvidenceFile(fixture.root, "alternate-a11y", "accessibility-tree", [capture], 2),
    auditEvidenceFile(fixture.root, "alternate-dom", "dom-audit", [capture], 2)
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.coverage = { required: 3, captured: 3, percent: 100 };
  rewriteReportAndHtml(fixture);
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    true
  );
});

function namedTextVariantFixture({
  state = "primary",
  role = "heading",
  proof = "",
  pixels = "state-content",
} = {}) {
  const fixture = makeFixture();
  const beforeBytes = validPng(1440, 1000, 20, 0, null, 1, "pending-idle");
  if (state !== "primary") addRequiredStateCapture(fixture, state, beforeBytes);
  const row = fixture.route.coverage.find((r) => r.id === "ui-" + state);
  const before = fixture.captures.captures.find((c) => c.coverage_id === row.id);
  Object.assign(before, write(fixture.root, before.path, beforeBytes), {
    pixel_sha256: inspectPngVisualBytes(beforeBytes).pixelSha256,
  });
  fixture.route.scenarios = [
    {
      id: "alternate",
      subject_id: row.subject_id,
      description: "Alternate named text on the same rendered account task",
    },
  ];
  fixture.route.coverage.push({ ...row, id: row.id + "-alternate", scenario_id: "alternate" });
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const bytes = validPng(1440, 1000, 20, 0, null, 1, pixels);
  const capture = {
    ...before,
    id: before.id + "-alternate",
    coverage_id: row.id + "-alternate",
    ...write(fixture.root, "evidence/files/named-alternate.png", bytes),
    pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
  };
  fixture.captures.captures.push(capture);
  fixture.nativeStateProofByCapture = {
    [before.id]: "named-" + role + proof,
    [capture.id]: "named-" + role + proof,
  };
  fixture.captures.evidence.push(
    auditEvidenceFile(fixture.root, "named-alternate-a11y", "accessibility-tree", [capture], 2),
    auditEvidenceFile(fixture.root, "named-alternate-dom", "dom-audit", [capture], 2)
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  const required = fixture.route.coverage.filter((r) => r.required).length;
  fixture.report.coverage = { required, captured: required, percent: 100 };
  rewriteReportAndHtml(fixture);
  return fixture;
}

for (const role of ["heading", "statictext"]) {
  for (const proof of ["", "-centered-text"]) {
    for (const reversed of [false, true]) {
      test(`localized empty variants accept native text: ${role}/${proof}/${reversed}`, () => {
        const fixture = namedTextVariantFixture({ state: "empty", role, proof });
        if (reversed) {
          fixture.captures.captures.reverse();
          rewrite(fixture.root, fixture.capturesPath, fixture.captures);
          fixture.report.captures = binding(fixture.root, fixture.capturesPath);
          rewriteReportAndHtml(fixture);
        }
        assert.deepEqual(
          check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
          []
        );
      });
    }
  }
  for (const [proof, pixels] of [
    ["-same-name", "state-content"],
    ["-missing-hash", "state-content"],
    ["-bad-hash", "state-content"],
    ["-wrong-role", "state-content"],
    ["-unnamed", "state-content"],
    ["-moved", "state-content"],
    ["-centered-text-vertical", "state-content"],
    ["-height-drift", "state-content"],
    ["", "pending-idle"],
    ["", "pending-beacon"],
    ["", "pending-four-pixel"],
    ["", "nearby-noise"],
  ]) {
    test(`localized empty variants reject invalid proof: ${role}/${proof}/${pixels}`, () => {
      const fixture = namedTextVariantFixture({ state: "empty", role, proof, pixels });
      assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
    });
  }
}

for (const [state, role] of [
  ["primary", "heading"],
  ["primary", "statictext"],
  ["keyboard", "heading"],
  ["success", "statictext"],
]) {
  for (const reversed of [false, true]) {
    test(`centered native text accepts intrinsic width changes: ${state}/${role}/${reversed}`, () => {
      const fixture = namedTextVariantFixture({ state, role, proof: "-centered-text" });
      if (reversed) {
        fixture.captures.captures.reverse();
        rewrite(fixture.root, fixture.capturesPath, fixture.captures);
        fixture.report.captures = binding(fixture.root, fixture.capturesPath);
        rewriteReportAndHtml(fixture);
      }
      assert.deepEqual(
        check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
        []
      );
    });
  }
}

for (const reversed of [false, true]) {
  test(`native modal title variants accept contained localized heading: ${reversed}`, () => {
    const fixture = namedTextVariantFixture({ state: "modal", role: "heading" });
    if (reversed) {
      fixture.captures.captures.reverse();
      rewrite(fixture.root, fixture.capturesPath, fixture.captures);
      fixture.report.captures = binding(fixture.root, fixture.capturesPath);
      rewriteReportAndHtml(fixture);
    }
    assert.deepEqual(
      check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
      []
    );
  });
}

for (const [proof, pixels] of [
  ["-missing-dialog", "state-content"],
  ["-outside-dialog", "state-content"],
  ["-foreign-title", "state-content"],
  ["-wrong-dialog-role", "state-content"],
  ["-unnamed-dialog", "state-content"],
  ["-same-name", "state-content"],
  ["-moved", "state-content"],
  ["-bad-hash", "state-content"],
  ["", "pending-idle"],
  ["", "pending-beacon"],
  ["", "pending-four-pixel"],
  ["", "nearby-noise"],
]) {
  test(`native modal title variants reject unbound or immaterial evidence: ${proof}/${pixels}`, () => {
    const fixture = namedTextVariantFixture({ state: "modal", role: "heading", proof, pixels });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}

for (const [proof, pixels] of [
  ["-moved", "state-content"],
  ["-vertical", "state-content"],
  ["-height-drift", "state-content"],
  ["-same-name", "state-content"],
  ["-missing-hash", "state-content"],
  ["-bad-hash", "state-content"],
  ["-wrong-role", "state-content"],
  ["-unnamed", "state-content"],
  ["", "pending-idle"],
  ["", "pending-beacon"],
  ["", "pending-four-pixel"],
  ["", "nearby-noise"],
]) {
  test(`centered native text rejects invalid proof: ${proof}/${pixels}`, () => {
    const fixture = namedTextVariantFixture({ proof: "-centered-text" + proof, pixels });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}

for (const [state, role] of [
  ["primary", "heading"],
  ["success", "statictext"],
  ["focus", "heading"],
  ["keyboard", "heading"],
]) {
  test("named " + state + " text variants accept meaningful native " + role + " changes", () => {
    const fixture = namedTextVariantFixture({ state, role });
    const result = check(fixture);
    assert.deepEqual(
      result.issues.filter((issue) => issue.path.startsWith("captures")),
      []
    );
  });
}

for (const state of ["focus", "keyboard"]) {
  for (const [proof, pixels] of [
    ["-same-name", "state-content"],
    ["-missing-hash", "state-content"],
    ["-bad-hash", "state-content"],
    ["-wrong-role", "state-content"],
    ["-unnamed", "state-content"],
    ["-moved", "state-content"],
    ["-height-drift", "state-content"],
    ["", "pending-idle"],
    ["", "pending-beacon"],
    ["", "pending-four-pixel"],
    ["", "nearby-noise"],
  ]) {
    test(`localized ${state} retains named text and material region proof: ${proof}/${pixels}`, () => {
      const fixture = namedTextVariantFixture({ state, role: "heading", proof, pixels });
      assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
    });
  }
  for (const proof of [false, "no-tab", "no-geometry"]) {
    test(`localized ${state} cannot replace native keyboard focus proof: ${proof}`, () => {
      const fixture = namedTextVariantFixture({ state, role: "heading" });
      fixture.nativeFocusProof = proof;
      refreshTrustedCaptureObservations(fixture);
      rewrite(fixture.root, fixture.capturesPath, fixture.captures);
      fixture.report.captures = binding(fixture.root, fixture.capturesPath);
      rewriteReportAndHtml(fixture);
      assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
    });
  }
}

test("native error caption variants accept changed text inside their asserted alerts", () => {
  const fixture = namedTextVariantFixture({
    state: "error",
    role: "statictext",
    proof: "-error-caption",
  });
  const result = check(fixture);
  assert.deepEqual(
    result.issues.filter((issue) => issue.path.startsWith("captures")),
    []
  );
});

for (const whitespace of ["nbsp", "spaces"]) {
  test(`native error caption whitespace rejects equivalent ${whitespace} messages with changed pixels`, () => {
    const fixture = namedTextVariantFixture({
      state: "error",
      role: "statictext",
      proof: `-error-caption-${whitespace}-equivalent`,
    });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
  for (const alert of ["", "-normalized-alert"]) {
    test(`native error caption whitespace accepts ${whitespace}${alert}`, () => {
      const fixture = namedTextVariantFixture({
        state: "error",
        role: "statictext",
        proof: `-error-caption-${whitespace}${alert}`,
      });
      assert.deepEqual(
        check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
        []
      );
    });
  }
  for (const [proof, pixels] of [
    ["-bad-hash", "state-content"],
    ["-unbound-caption", "state-content"],
    ["-outside-alert", "state-content"],
    ["", "pending-idle"],
    ["", "pending-beacon"],
  ]) {
    test(`native error caption whitespace rejects ${whitespace}${proof}/${pixels}`, () => {
      const fixture = namedTextVariantFixture({
        state: "error",
        role: "statictext",
        proof: `-error-caption-${whitespace}${proof}`,
        pixels,
      });
      assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
    });
  }
}

for (const [proof, pixels] of [
  ["-same-name", "state-content"],
  ["-missing-hash", "state-content"],
  ["-bad-hash", "state-content"],
  ["-wrong-role", "state-content"],
  ["-unnamed", "state-content"],
  ["-moved", "state-content"],
  ["-height-drift", "state-content"],
  ["-outside-alert", "state-content"],
  ["-unbound-caption", "state-content"],
  ["-role-name-only", "state-content"],
  ["-missing-alert", "state-content"],
  ["-wrong-alert-role", "state-content"],
  ["", "pending-idle"],
  ["", "pending-beacon"],
  ["", "pending-four-pixel"],
  ["", "nearby-noise"],
]) {
  test(`native error caption variants reject ${proof || "pixel-proof"}/${pixels}`, () => {
    const fixture = namedTextVariantFixture({
      state: "error",
      role: "statictext",
      proof: "-error-caption" + proof,
      pixels,
    });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}

for (const [proof, pixels] of [
  ["-same-name", "state-content"],
  ["-missing-hash", "state-content"],
  ["-bad-hash", "state-content"],
  ["-wrong-role", "state-content"],
  ["-unnamed", "state-content"],
  ["-moved", "state-content"],
  ["", "pending-idle"],
  ["", "pending-beacon"],
  ["", "pending-four-pixel"],
  ["", "nearby-noise"],
])
  test("named text variants reject " + (proof || "pixel-proof") + "/" + pixels, () => {
    const fixture = namedTextVariantFixture({ proof, pixels });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
test("primary caption variants accept measured native StaticText changes", () => {
  const fixture = namedTextVariantFixture({ role: "statictext" });
  assert.deepEqual(
    check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
    []
  );
});
test("primary caption variants accept intrinsic-width localized text", () => {
  const fixture = namedTextVariantFixture({ role: "statictext", proof: "-thin-wide-text" });
  assert.deepEqual(
    check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
    []
  );
});
for (const [proof, pixels] of [
  ["-same-name", "state-content"],
  ["-missing-hash", "state-content"],
  ["-bad-hash", "state-content"],
  ["-wrong-role", "state-content"],
  ["-unnamed", "state-content"],
  ["-moved", "state-content"],
  ["-height-drift", "state-content"],
  ["", "pending-idle"],
  ["", "pending-beacon"],
  ["", "pending-four-pixel"],
  ["", "nearby-noise"],
]) {
  test(`primary caption variants reject invalid proof ${proof}/${pixels}`, () => {
    const fixture = namedTextVariantFixture({ role: "statictext", proof, pixels });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}
for (const state of ["focus", "keyboard"]) {
  test(`primary caption proof cannot replace a ${state} heading`, () => {
    const fixture = namedTextVariantFixture({ state, role: "statictext" });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}
test("named success variants cannot borrow a primary heading proof", () => {
  const fixture = namedTextVariantFixture({ state: "success", role: "heading" });
  assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
});

test("named text variants accept genuine intrinsic width growth", () => {
  const fixture = namedTextVariantFixture({ proof: "-wide-growth" });
  assert.deepEqual(
    check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
    []
  );
});

test("named success variants accept measured 16px text with different intrinsic widths", () => {
  const fixture = namedTextVariantFixture({
    state: "success",
    role: "statictext",
    proof: "-thin-wide-text",
  });
  assert.deepEqual(
    check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
    []
  );
});

for (const pixels of ["pending-idle", "pending-beacon", "pending-four-pixel", "nearby-noise"]) {
  test("thin named success text still rejects " + pixels, () => {
    const fixture = namedTextVariantFixture({
      state: "success",
      role: "statictext",
      proof: "-thin-wide-text",
      pixels,
    });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}

for (const proof of [
  "-moved",
  "-height-drift",
  "-missing-hash",
  "-bad-hash",
  "-wrong-role",
  "-unnamed",
]) {
  test("thin named success text rejects " + proof, () => {
    const fixture = namedTextVariantFixture({
      state: "success",
      role: "statictext",
      proof: "-thin-wide-text" + proof,
    });
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}

for (const [state, role] of [
  ["primary", "heading"],
  ["success", "statictext"],
]) {
  for (const damage of ["missing", "invalid"]) {
    test("named " + state + " variants report " + damage + " assertions without throwing", () => {
      const fixture = namedTextVariantFixture({ state, role });
      const capture = fixture.captures.captures.find((c) => c.coverage_id.endsWith("-alternate"));
      const manifest = JSON.parse(
        fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
      );
      const assertionPath = path.join(fixture.root, manifest.page.state_assertion.path);
      if (damage === "missing") fs.unlinkSync(assertionPath);
      else fs.writeFileSync(assertionPath, "{invalid JSON");
      const result = check(fixture);
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((issue) => issue.path.includes("state_assertion")));
    });
  }
}

test("requires a trusted same-session observation for schema-v2 web captures", () => {
  const fixture = makeFixture();
  delete fixture.captures.captures[0].observation;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /require a trusted capture manifest/);
});

test("reports object-valued network requests as structured validation issues", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  const ledgerPath = manifest.raw_evidence.network_ledger.path;
  const ledger = JSON.parse(fs.readFileSync(path.join(fixture.root, ledgerPath), "utf8"));
  ledger.requests = { sequence: 1 };
  ledger.observed_origins = [];
  const networkBinding = write(fixture.root, ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  manifest.raw_evidence.network_ledger = networkBinding;
  manifest.observation.network.observed_origins = [];
  manifest.observation.network.request_count = 0;
  manifest.observation.network.ledger_sha256 = networkBinding.sha256;
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  let result;
  assert.doesNotThrow(() => {
    result = check(fixture);
  });
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /network_ledger\.requests.*must contain at most 2000 requests/
  );
});

test("reports truthy non-array network origin fields without throwing", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  const ledgerPath = manifest.raw_evidence.network_ledger.path;
  const ledger = JSON.parse(fs.readFileSync(path.join(fixture.root, ledgerPath), "utf8"));
  ledger.allowed_origins = { local: "http://127.0.0.1:4173" };
  ledger.observed_origins = { local: "http://127.0.0.1:4173" };
  const networkBinding = write(fixture.root, ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  manifest.raw_evidence.network_ledger = networkBinding;
  manifest.observation.network.ledger_sha256 = networkBinding.sha256;
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  let result;
  assert.doesNotThrow(() => {
    result = check(fixture);
  });
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /allowed_origins.*bounded unique origin array.*observed_origins.*bounded unique origin array/
  );
});

test("rejects navigation drift inside a rebound trusted capture manifest", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  manifest.page.final_url = {
    ...manifest.page.expected_url,
    has_query: true,
    full_url_sha256: "0".repeat(64),
  };
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must equal the asserted expected URL/);
});

test("trusted checker accepts scrollbar gutters and rejects invalid viewport dimensions", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const gutter = {
    client_width: capture.width - 11,
    client_height: capture.height - 11,
    scroll_width: capture.width - 11,
    scroll_height: capture.height - 11,
  };
  for (const [overrides, accepted] of [
    [gutter, true],
    [{ ...gutter, scroll_height: capture.height + 2000 }, true],
    [{ ...gutter, client_width: 0 }, false],
    [{ ...gutter, client_height: 0 }, false],
    [{ ...gutter, client_width: capture.width + 1 }, false],
    [{ ...gutter, client_height: capture.height + 1 }, false],
    [{ ...gutter, inner_width: capture.width - 1 }, false],
    [{ ...gutter, inner_height: capture.height - 1 }, false],
    [{ ...gutter, scroll_width: capture.width - 12 }, false],
    [{ ...gutter, scroll_height: capture.height - 12 }, false],
  ]) {
    attachTrustedCaptureObservation(
      fixture.root,
      fixture.route,
      binding(fixture.root, fixture.routePath),
      capture,
      fixture.captures.evidence,
      0,
      overrides
    );
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const result = check(fixture);
    assert.equal(result.ok, accepted, JSON.stringify(result.issues));
    if (!accepted) assert.match(JSON.stringify(result.issues), /css_viewport|CSS viewport/);
  }
});

test("trusted checker accepts bound scroll offsets but rejects offsets outside document bounds", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  for (const scrollY of [1200, -1, 2001, 0.5]) {
    attachTrustedCaptureObservation(
      fixture.root,
      fixture.route,
      binding(fixture.root, fixture.routePath),
      capture,
      fixture.captures.evidence,
      scrollY
    );
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const result = check(fixture);
    assert.equal(result.ok, scrollY === 1200, JSON.stringify(result.issues));
    if (scrollY !== 1200) assert.match(JSON.stringify(result.issues), /CSS viewport/);
  }
});

test("rejects a cross-origin lookalike route even when that origin is allowlisted", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  const lookalike = redactedUrlIdentity("https://lookalike.test/accounts/1", "fixture URL").public;
  manifest.page.expected_url = lookalike;
  manifest.page.final_url = lookalike;
  manifest.observation.network.allowed_origins.push(lookalike.origin);
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /requested, expected, and final URL origins must match/
  );
});

test("rejects arbitrary-code state assertions even when their hashes are rebound", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  const assertionBinding = write(
    fixture.root,
    manifest.page.state_assertion.path,
    `${JSON.stringify({ schema_version: 1, expression: "window.ready === true" })}\n`
  );
  manifest.page.state_assertion.sha256 = assertionBinding.sha256;
  const configuration = manifest.observation.configuration;
  const invocation = {
    producer: manifest.observation.producer,
    route_sha256: manifest.route.sha256,
    run_id: manifest.run_id,
    commit: manifest.commit,
    subject_id: manifest.subject_id,
    coverage: manifest.coverage,
    capture_id: manifest.capture.id,
    requested_url: manifest.page.requested_url,
    expected_url: manifest.page.expected_url,
    viewport: { width: manifest.capture.width, height: manifest.capture.height },
    assertion: { path: assertionBinding.path, sha256: assertionBinding.sha256 },
    allowed_origins: manifest.observation.network.allowed_origins,
    readiness_timeout_ms: configuration.readiness_timeout_ms,
    settle_ms: configuration.settle_ms,
    browser_args_profile: configuration.browser_args_profile,
    acquisition: configuration.acquisition,
  };
  manifest.observation.invocation_configuration_sha256 = digest(
    Buffer.from(JSON.stringify(invocation))
  );
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /invalid declarative assertion:.*unknown field/);
});

test("accepts a complete PM artifact evidence chain", () => {
  const fixture = makeFixture({ mode: "pm-artifact" });
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("rejects a PM artifact whose reviewed HTML bytes changed", () => {
  const fixture = makeFixture({ mode: "pm-artifact" });
  fs.appendFileSync(
    path.join(fixture.root, fixture.route.subjects[0].artifact.path),
    "<!-- drift -->"
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /does not match file bytes/);
});

test("rejects artifact captures not bound by the render manifest", () => {
  const fixture = makeFixture({ mode: "pm-artifact" });
  const renderEvidence = fixture.captures.evidence.find((item) => item.kind === "artifact-render");
  const render = JSON.parse(fs.readFileSync(path.join(fixture.root, renderEvidence.path), "utf8"));
  render.captures[0].sha256 = `sha256:${"f".repeat(64)}`;
  const rebound = write(fixture.root, renderEvidence.path, `${JSON.stringify(render, null, 2)}\n`);
  renderEvidence.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /render hash and byte count must match the file/);
});

test("rejects non-portable absolute paths in retained artifact renders", () => {
  const fixture = makeFixture({ mode: "pm-artifact" });
  const renderEvidence = fixture.captures.evidence.find((item) => item.kind === "artifact-render");
  const render = JSON.parse(fs.readFileSync(path.join(fixture.root, renderEvidence.path), "utf8"));
  render.captures[0].path = path.join(fixture.root, render.captures[0].path);
  const rebound = write(fixture.root, renderEvidence.path, `${JSON.stringify(render, null, 2)}\n`);
  renderEvidence.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must be a relative path/);
});

test("rejects artifact captures swapped between viewport labels", () => {
  const fixture = makeFixture({ mode: "pm-artifact" });
  const renderEvidence = fixture.captures.evidence.find((item) => item.kind === "artifact-render");
  const render = JSON.parse(fs.readFileSync(path.join(fixture.root, renderEvidence.path), "utf8"));
  const desktop = { path: render.captures[0].path, sha256: render.captures[0].sha256 };
  render.captures[0].path = render.captures[2].path;
  render.captures[0].sha256 = render.captures[2].sha256;
  render.captures[2].path = desktop.path;
  render.captures[2].sha256 = desktop.sha256;
  const rebound = write(fixture.root, renderEvidence.path, `${JSON.stringify(render, null, 2)}\n`);
  renderEvidence.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /render dimensions must equal/);
});

test("rejects stale source identity", () => {
  const fixture = makeFixture();
  const result = check(fixture, "c".repeat(40));
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must equal current commit/);
});

test("revalidates the current browser executable identity before certifying captures", () => {
  const fixture = makeFixture();
  const browserPath = path.join(fixture.root, "fake-chromium");
  fs.writeFileSync(browserPath, "#!/bin/sh\necho 'Chromium 140.0.0.0'\n", { mode: 0o755 });
  const identity = inspectBrowserIdentity(browserPath).public;
  for (const capture of fixture.captures.captures) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
    );
    manifest.observation.browser = { engine: "chromium", before: identity, after: identity };
    capture.observation = write(
      fixture.root,
      capture.observation.path,
      `${JSON.stringify(manifest, null, 2)}\n`
    );
  }
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const verifyOptions = {
    verifyBrowser: false,
    verifyCaptureBrowser: true,
    browserPath,
  };
  assert.deepEqual(check(fixture, COMMIT, verifyOptions), { ok: true, issues: [] });

  fs.appendFileSync(browserPath, "# executable drift\n");
  const result = check(fixture, COMMIT, verifyOptions);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /current browser executable identity/);
});

function setCaptureBrowserIdentity(fixture, captures, identity) {
  for (const capture of captures) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
    );
    manifest.observation.browser = { engine: "chromium", before: identity, after: identity };
    capture.observation = write(
      fixture.root,
      capture.observation.path,
      `${JSON.stringify(manifest, null, 2)}\n`
    );
  }
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
}

function mixedBrowserHistoryFixture(t) {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const { before, after } = configureResolvedPrimaryFinding(fixture);
  const browserPath = path.join(fixture.root, "fake-chromium");
  fs.writeFileSync(browserPath, "#!/bin/sh\necho 'Chromium 140.0.7339.95'\n", { mode: 0o755 });
  const oldIdentity = inspectBrowserIdentity(browserPath).public;
  setCaptureBrowserIdentity(fixture, fixture.captures.captures, oldIdentity);
  const options = { verifyBrowser: false, verifyCaptureBrowser: true, browserPath };
  assert.deepEqual(check(fixture, COMMIT, options), { ok: true, issues: [] });
  const historicalManifest = fs.readFileSync(path.join(fixture.root, before.observation.path));
  fs.writeFileSync(browserPath, "#!/bin/sh\necho 'Chromium 140.0.7339.98'\n", { mode: 0o755 });
  const currentIdentity = inspectBrowserIdentity(browserPath).public;
  setCaptureBrowserIdentity(
    fixture,
    fixture.captures.captures.filter((capture) => capture.active === true),
    currentIdentity
  );
  assert.deepEqual(
    fs.readFileSync(path.join(fixture.root, before.observation.path)),
    historicalManifest
  );
  return { fixture, before, after, browserPath, oldIdentity, options };
}

test("preserves inactive before evidence across browser updates with current active captures", (t) => {
  const { fixture, options } = mixedBrowserHistoryFixture(t);
  assert.deepEqual(check(fixture, COMMIT, options), { ok: true, issues: [] });
});

test("browser history does not exempt an active capture from current executable checks", (t) => {
  const { fixture, after, oldIdentity, options } = mixedBrowserHistoryFixture(t);
  setCaptureBrowserIdentity(fixture, [after], oldIdentity);
  const result = check(fixture, COMMIT, options);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /current browser executable identity/);
});

test("browser history cannot replace required active coverage by relabeling it inactive", (t) => {
  const { fixture, after, oldIdentity, options } = mixedBrowserHistoryFixture(t);
  after.active = false;
  setCaptureBrowserIdentity(fixture, [after], oldIdentity);
  const result = check(fixture, COMMIT, options);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /required coverage ui-primary must have exactly one active capture/
  );
});

test("browser history still rejects executable changes during gate validation", (t) => {
  const { fixture, browserPath, options } = mixedBrowserHistoryFixture(t);
  const executablePath = fs.realpathSync(browserPath);
  const originalOpen = fs.openSync;
  let browserReads = 0;
  fs.openSync = function changeBrowserAtFinalRead(file, ...args) {
    if (String(file) === executablePath && ++browserReads === 2)
      fs.appendFileSync(browserPath, "# update during validation\n");
    return Reflect.apply(originalOpen, fs, [file, ...args]);
  };
  let result;
  try {
    result = check(fixture, COMMIT, options);
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(browserReads, 2);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /browser executable changed while checking/);
});

for (const [name, mutate, expected] of [
  [
    "different capture-time browser identities",
    (manifest) => {
      manifest.observation.browser.after.version = "Chromium 140.0.7339.96";
    },
    /one unchanged Chromium executable/,
  ],
  [
    "invalid executable path",
    (manifest) => {
      manifest.observation.browser.before.path = "relative-chromium";
      manifest.observation.browser.after.path = "relative-chromium";
    },
    /invalid executable identity/,
  ],
  [
    "invalid executable hash",
    (manifest) => {
      manifest.observation.browser.before.sha256 = "invalid";
      manifest.observation.browser.after.sha256 = "invalid";
    },
    /invalid executable identity/,
  ],
  [
    "invalid executable version",
    (manifest) => {
      manifest.observation.browser.before.version = "Firefox 140";
      manifest.observation.browser.after.version = "Firefox 140";
    },
    /invalid executable identity/,
  ],
  [
    "invalid executable byte count",
    (manifest) => {
      manifest.observation.browser.before.bytes = 0;
      manifest.observation.browser.after.bytes = 0;
    },
    /invalid executable identity/,
  ],
  [
    "stale capture source",
    (manifest) => {
      manifest.observation.source.before.head = "c".repeat(40);
      manifest.observation.source.after.head = "c".repeat(40);
    },
    /clean routed source identity/,
  ],
  [
    "stale capture producer",
    (manifest) => {
      manifest.observation.producer.version = "0.0.0";
    },
    /current or supported historical workflow-attested.*capture producer/,
  ],
  [
    "unbound metadata",
    (manifest) => {
      manifest.observation.extra = true;
    },
    /unsupported key|unknown|unexpected|not allowed/,
  ],
]) {
  test(`inactive browser history rejects ${name}`, (t) => {
    const { fixture, before, options } = mixedBrowserHistoryFixture(t);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(fixture.root, before.observation.path), "utf8")
    );
    mutate(manifest);
    before.observation = write(
      fixture.root,
      before.observation.path,
      `${JSON.stringify(manifest, null, 2)}\n`
    );
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const result = check(fixture, COMMIT, options);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), expected);
  });
}

for (const kind of ["screenshot", "raw-audit"]) {
  test(`inactive browser history rejects changed ${kind} bytes`, (t) => {
    const { fixture, before, options } = mixedBrowserHistoryFixture(t);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(fixture.root, before.observation.path), "utf8")
    );
    const file = kind === "screenshot" ? before.path : manifest.raw_evidence.dom_audit.path;
    fs.appendFileSync(path.join(fixture.root, file), "changed historical evidence\n");
    const result = check(fixture, COMMIT, options);
    assert.equal(result.ok, false);
    assert.match(
      JSON.stringify(result.issues),
      kind === "screenshot" ? /does not match file bytes/ : /does not match raw audit bytes/
    );
  });
}

test("does not execute a browser path supplied only by retained capture evidence", () => {
  const fixture = makeFixture();
  const markerPath = path.join(fixture.root, "untrusted-browser-ran");
  const untrustedBrowser = path.join(fixture.root, "untrusted-chromium");
  const trustedBrowser = path.join(fixture.root, "configured-chromium");
  fs.writeFileSync(
    untrustedBrowser,
    `#!/bin/sh\nprintf ran > '${markerPath}'\necho 'Chromium 140.0.0.0'\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(trustedBrowser, "#!/bin/sh\necho 'Chromium 140.0.0.0'\n", { mode: 0o755 });
  const untrustedBytes = fs.readFileSync(untrustedBrowser);
  const identity = {
    path: fs.realpathSync(untrustedBrowser),
    bytes: untrustedBytes.length,
    sha256: digest(untrustedBytes),
    version: "Chromium 140.0.0.0",
  };
  for (const capture of fixture.captures.captures) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
    );
    manifest.observation.browser = { engine: "chromium", before: identity, after: identity };
    capture.observation = write(
      fixture.root,
      capture.observation.path,
      `${JSON.stringify(manifest, null, 2)}\n`
    );
  }
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture, COMMIT, {
    verifyBrowser: false,
    verifyCaptureBrowser: true,
    browserPath: trustedBrowser,
  });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /configured current browser executable/);
  assert.equal(fs.existsSync(markerPath), false);
});

test("rejects changed capture bytes", () => {
  const fixture = makeFixture();
  fs.appendFileSync(path.join(fixture.root, fixture.captures.captures[0].path), "changed");
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /does not match file bytes/);
});

test("rejects one canonical capture path reused for distinct required states", () => {
  const fixture = makeFixture();
  const [desktop, narrow] = fixture.captures.captures;
  narrow.path = desktop.path;
  narrow.sha256 = desktop.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*canonical capture path/);
});

test("rejects identical capture bytes stored under distinct required-state paths", () => {
  const fixture = makeFixture();
  const [desktop, narrow] = fixture.captures.captures;
  const desktopBytes = fs.readFileSync(path.join(fixture.root, desktop.path));
  const rebound = write(fixture.root, narrow.path, desktopBytes);
  narrow.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*capture content hash/);
});

test("rejects re-encoded identical pixels for distinct required states", () => {
  const fixture = makeFixture();
  const desktop = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const reencoded = validPng(desktop.width, desktop.height, 0, 64);
  addRequiredStateCapture(fixture, "success", reencoded);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*decoded-pixel hash/);
});

function sharedErrorFixture(
  t,
  {
    reencoded = false,
    state = "error",
    sameUrl = false,
    alertLocators = null,
    proof = "named-error-caption-statictext-role-name-only",
  } = {}
) {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  addRequiredStateCapture(fixture, state, validPng(1440, 1000, 40));
  addProductUiSubject(fixture, "billing-detail");
  if (sameUrl) fixture.route.subjects[1].surface = fixture.route.subjects[0].surface;
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const first = fixture.captures.captures.find((row) => row.coverage_id === `ui-${state}`);
  const second = fixture.captures.captures.find(
    (row) => row.coverage_id === `billing-detail-${state}`
  );
  const bytes = reencoded
    ? validPng(first.width, first.height, 40, 64)
    : fs.readFileSync(path.join(fixture.root, first.path));
  second.sha256 = write(fixture.root, second.path, bytes).sha256;
  second.pixel_sha256 = inspectPngVisualBytes(bytes).pixelSha256;
  fixture.nativeStateProofByCapture = Object.fromEntries(
    [first, second].map((row) => [row.id, proof])
  );
  fixture.nativeAlertLocatorByCapture = alertLocators
    ? Object.fromEntries([first, second].map((row, index) => [row.id, alertLocators[index]]))
    : null;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const fresh = fixture.reviews.rounds[0].reviews.find((row) => row.perspective === "fresh-eyes");
  const errorObservations = fresh.result.observations.filter((row) => row.state === "error");
  for (const [index, observation] of errorObservations.entries())
    observation.observation =
      index === 0
        ? "The error state at the desktop viewport centers the alert above a Retry button, leaving the lower content area clear."
        : "The error state at the desktop viewport keeps the back link near the upper left; the recovery action sits below the explanatory message.";
  attachReviewReceipt(fixture.root, fresh, 1);
  rewriteReviewsAndReport(fixture);
  return { fixture, first, second };
}

for (const reencoded of [false, true]) {
  test(`accepts independently observed shared error UI across different routes (${reencoded ? "pixels" : "bytes"})`, (t) => {
    const { fixture } = sharedErrorFixture(t, { reencoded });
    const result = check(fixture);
    assert.equal(result.ok, true, JSON.stringify(result.issues));
  });
}

for (const [description, alertLocators, proof] of [
  ["mixed-case roles", ["Alert:Account", "ALERT:Account"], undefined],
  ["trimmed role and name whitespace", ["alert: Account ", " ALERT :  Account  "], undefined],
  [
    "normalized internal name whitespace",
    ["alert:Account message", "Alert:  Account\u00a0 message  "],
    "named-error-caption-statictext-role-name-only-caption-spaces",
  ],
]) {
  test(`shared error UI accepts native-equivalent alert guards: ${description}`, (t) => {
    const { fixture } = sharedErrorFixture(t, { alertLocators, proof });
    const result = check(fixture);
    assert.equal(result.ok, true, JSON.stringify(result.issues));
  });
}

test("shared error UI keeps distinct accessible alert names separate", (t) => {
  const { fixture } = sharedErrorFixture(t, { alertLocators: ["alert:Account", "alert:account"] });
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*decoded-pixel hash/);
});

test("shared error UI cannot reuse the same native route under different subjects", (t) => {
  const { fixture } = sharedErrorFixture(t, { sameUrl: true });
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*decoded-pixel hash/);
});

test("shared error UI cannot reuse another capture's native observation", (t) => {
  const { fixture, first, second } = sharedErrorFixture(t);
  second.observation = first.observation;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*decoded-pixel hash/);
});

for (const field of ["target_id", "main_frame_id", "loader_id"]) {
  test(`shared error UI rejects reused native ${field} even with rebound stability`, (t) => {
    const { fixture, first, second } = sharedErrorFixture(t);
    const read = (file) => JSON.parse(fs.readFileSync(path.join(fixture.root, file), "utf8"));
    const manifest = read(second.observation.path);
    manifest.page[field] = read(first.observation.path).page[field];
    const page = Object.fromEntries(
      ["target_id", "main_frame_id", "loader_id", "final_url", "css_viewport"].map((key) => [
        key,
        manifest.page[key],
      ])
    );
    manifest.observation.stability.native_observations_sha256 = digest(
      Buffer.from(
        JSON.stringify({
          page,
          assertion_visibility: manifest.page.state_assertion.visibility,
          accessibility: read(manifest.raw_evidence.accessibility_tree.path).observations,
          dom: read(manifest.raw_evidence.dom_audit.path).observations,
        })
      )
    );
    second.observation = write(fixture.root, second.observation.path, JSON.stringify(manifest));
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /distinct required coverage.*decoded-pixel hash/);
    assert.doesNotMatch(JSON.stringify(result.issues), /must bind two stable native observations/);
  });
}

test("shared error UI requires a visible named native alert in both acquisitions", (t) => {
  const { fixture, second } = sharedErrorFixture(t);
  fixture.nativeStateProofByCapture[second.id] = "named-error-caption-statictext";
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*decoded-pixel hash/);
});

test("shared error eligibility cannot waive identical success views across subjects", (t) => {
  const { fixture } = sharedErrorFixture(t, { state: "success" });
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct required coverage.*decoded-pixel hash/);
});

test("rejects different state captures whose only visual change is a one-pixel beacon", () => {
  const fixture = makeFixture();
  const desktop = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  addRequiredStateCapture(fixture, "success", validPng(desktop.width, desktop.height, 0, 0, 1));

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /states primary and success.*materially different/);
});

test("bounds cross-state visual-distance diagnostics after grouping by subject and viewport", () => {
  const fixture = makeFixture();
  const desktop = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const states = [
    "empty",
    "error",
    "boundary",
    "loading",
    "success",
    "focus",
    "disabled",
    "keyboard",
    "modal",
  ];
  for (const [index, state] of states.entries())
    addRequiredStateCapture(
      fixture,
      state,
      validPng(desktop.width, desktop.height, 0, 0, index + 1)
    );

  const result = check(fixture);
  const detail = result.issues.filter((issue) =>
    issue.message.includes("materially different decoded pixels")
  );
  const summaries = result.issues.filter((issue) =>
    issue.message.includes("additional cross-state visual-distance failures omitted")
  );
  assert.equal(result.ok, false);
  assert.equal(detail.length, 24);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0].message, /^21 additional/);
});

test("rejects an opaque near-blank screenshot with a one-pixel beacon", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const bytes = onePixelBeaconPng(capture.width, capture.height);
  const rebound = write(fixture.root, capture.path, bytes);
  capture.sha256 = rebound.sha256;
  capture.pixel_sha256 = inspectPngVisualBytes(bytes).pixelSha256;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /meaningful pixels|spatial tiles/);
});

test("rejects a 99.75 percent uniform screenshot spread across enough tiles to mimic content", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const bytes = nearUniformTwoTilePng(capture.width, capture.height);
  const inspected = inspectPngVisualBytes(bytes);
  assert.ok(inspected.meaningfulPixelRatio >= 0.002);
  assert.ok(inspected.meaningfulPixelRatio < 0.003);
  assert.equal(inspected.meaningfulTileRatio, 2 / 64);
  const rebound = write(fixture.root, capture.path, bytes);
  capture.sha256 = rebound.sha256;
  capture.pixel_sha256 = inspected.pixelSha256;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /meaningful pixels must cover at least 1%/);
});

test("rejects a transparent product UI screenshot", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const bytes = transparentPng(capture.width, capture.height);
  const rebound = write(fixture.root, capture.path, bytes);
  capture.sha256 = rebound.sha256;
  capture.pixel_sha256 = inspectPngVisualBytes(bytes).pixelSha256;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /effective visible coverage must be at least/);
});

test("rejects a near-transparent varied product UI screenshot", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const bytes = nearTransparentVariedPng(capture.width, capture.height);
  const rebound = write(fixture.root, capture.path, bytes);
  capture.sha256 = rebound.sha256;
  capture.pixel_sha256 = inspectPngVisualBytes(bytes).pixelSha256;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /effective visible coverage must be at least/);
});

for (const [coverageId, width] of [
  ["ui-primary", 1440],
  ["ui-primary-narrow", 500],
]) {
  test(`rejects a one-pixel-tall ${coverageId} capture`, () => {
    const fixture = makeFixture();
    const capture = fixture.captures.captures.find((item) => item.coverage_id === coverageId);
    const bytes = validPng(width, 1, 0, 1024);
    const rebound = write(fixture.root, capture.path, bytes);
    capture.sha256 = rebound.sha256;
    capture.pixel_sha256 = inspectPngVisualBytes(bytes).pixelSha256;
    capture.width = width;
    capture.height = 1;
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /viewport height 1 must be at least/);
  });
}

for (const [name, width, height, expected] of [
  ["over-width", 8193, 600, /desktop viewport width 8193 is outside its accepted range/],
  ["over-height", 1024, 8193, /desktop viewport height 8193 must be at most 8192/],
  ["over-pixel-budget", 8192, 3000, /exceeds the 16777216-pixel budget/],
]) {
  test(`rejects ${name} web PNG metadata before pixel inflation`, () => {
    const fixture = makeFixture();
    const capture = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
    const rebound = write(fixture.root, capture.path, pngHeaderOnly(width, height));
    capture.sha256 = rebound.sha256;
    capture.width = width;
    capture.height = height;
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), expected);
    assert.doesNotMatch(
      JSON.stringify(result.issues),
      /PNG must contain|pixel stream|decoded pixel budget/
    );
  });
}

test("rejects a PDF substituted for a mobile product UI capture", () => {
  const fixture = makeFixture();
  fixture.route.subjects[0].platform = "mobile";
  fixture.route.coverage.find((item) => item.id === "ui-primary").viewport = "device";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const capture = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const rebound = write(fixture.root, "evidence/files/ui-primary.pdf", validPdf());
  capture.kind = "pdf";
  capture.path = rebound.path;
  capture.sha256 = rebound.sha256;
  capture.pages = 1;
  delete capture.width;
  delete capture.height;
  delete capture.full_page;
  delete capture.pixel_sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /product UI coverage requires a screenshot/);
});

test("rejects screenshot bindings whose bytes are not an image", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const rebound = write(fixture.root, capture.path, "not an image");
  capture.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /invalid PNG capture/);
});

test("rejects decoded dimensions that differ from the capture manifest", () => {
  const fixture = makeFixture();
  fixture.captures.captures[0].width = 1;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /declared dimensions must equal 1440x1000/);
});

test("rejects PNG headers without a decodable pixel stream", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const fake = Buffer.alloc(1024);
  Buffer.from("89504e470d0a1a0a", "hex").copy(fake);
  fake.write("IHDR", 12, "ascii");
  fake.writeUInt32BE(1440, 16);
  fake.writeUInt32BE(1000, 20);
  const rebound = write(fixture.root, capture.path, fake);
  capture.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /PNG/);
});

test("rejects oversized evidence before reading it", () => {
  const fixture = makeFixture();
  const file = path.join(fixture.root, fixture.captures.captures[0].path);
  fs.truncateSync(file, 64 * 1024 * 1024 + 1);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /evidence budget/);
});

test("reads a large bound capture only once per validation run", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const large = write(fixture.root, capture.path, validPng(1440, 1000, 0, 4 * 1024 * 1024 + 1));
  capture.sha256 = large.sha256;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const target = fs.realpathSync(path.join(fixture.root, capture.path));
  const original = fs.openSync;
  let reads = 0;
  fs.openSync = function counted(file, ...args) {
    try {
      if (fs.realpathSync(String(file)) === target) reads += 1;
    } catch {
      // A missing/non-path open cannot be the retained capture under observation.
    }
    return original.call(this, file, ...args);
  };
  try {
    assert.deepEqual(check(fixture), { ok: true, issues: [] });
  } finally {
    fs.openSync = original;
  }
  assert.equal(reads, 1);
});

test("decodes repeated capture bytes once across distinct coverage rows", () => {
  const fixture = makeFixture();
  const desktop = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const narrow = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary-narrow");
  Object.assign(narrow, {
    path: desktop.path,
    sha256: desktop.sha256,
    pixel_sha256: desktop.pixel_sha256,
    width: desktop.width,
    height: desktop.height,
  });
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);

  const original = zlib.inflateSync;
  let inflations = 0;
  zlib.inflateSync = function counted(...args) {
    inflations += 1;
    return original.apply(this, args);
  };
  let result;
  try {
    result = check(fixture);
  } finally {
    zlib.inflateSync = original;
  }

  assert.equal(result.ok, false);
  assert.equal(inflations, 1);
});

test("rejects missing required coverage", () => {
  const fixture = makeFixture();
  fixture.captures.captures = [];
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must have exactly one active capture/);
});

test("requires a primary device capture for mobile UI", () => {
  const fixture = makeFixture();
  fixture.route.subjects[0].platform = "mobile";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /mobile primary device capture is required/);
});

test("rejects device and print viewport decisions for web product UI", () => {
  const fixture = makeFixture();
  fixture.route.coverage.find((item) => item.id === "ui-empty").viewport = "device";
  fixture.route.coverage.find((item) => item.id === "ui-error").viewport = "print";
  rewrite(fixture.root, fixture.routePath, fixture.route);

  const result = check(fixture);
  assert.equal(result.ok, false);
  const compatibilityIssues = result.issues.filter(
    (issue) =>
      issue.path.endsWith(".viewport") &&
      issue.message === "web product-ui coverage must use desktop, tablet, or narrow"
  );
  assert.equal(compatibilityIssues.length, 2);
});

test("rejects non-device viewport decisions for mobile product UI", () => {
  const fixture = makeFixture();
  fixture.route.subjects[0].platform = "mobile";
  fixture.route.coverage = fixture.route.coverage.filter((item) => item.id !== "ui-primary-narrow");
  for (const item of fixture.route.coverage) item.viewport = "device";
  for (const [id, viewport] of [
    ["ui-empty", "desktop"],
    ["ui-error", "tablet"],
    ["ui-boundary", "narrow"],
    ["ui-loading", "print"],
  ])
    fixture.route.coverage.find((item) => item.id === id).viewport = viewport;
  rewrite(fixture.root, fixture.routePath, fixture.route);

  const result = check(fixture);
  assert.equal(result.ok, false);
  const compatibilityIssues = result.issues.filter(
    (issue) =>
      issue.path.endsWith(".viewport") &&
      issue.message === "mobile product-ui coverage must use device"
  );
  assert.equal(compatibilityIssues.length, 4);
});

test("requires primary narrow viewport evidence for web UI", () => {
  const fixture = makeFixture();
  fixture.route.coverage = fixture.route.coverage.filter((item) => item.viewport !== "narrow");
  rewrite(fixture.root, fixture.routePath, fixture.route);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /web primary narrow capture is required/);
});

test("does not let a responsive narrow state replace the primary narrow capture", () => {
  const fixture = makeFixture();
  const narrow = fixture.route.coverage.find((item) => item.viewport === "narrow");
  narrow.state = "responsive";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  fixture.report.route = fixture.captures.route;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /web primary narrow capture is required/);
});

test("rejects a wide product UI screenshot labeled narrow", () => {
  const fixture = makeFixture();
  const narrowCoverage = fixture.route.coverage.find((item) => item.viewport === "narrow");
  const capture = fixture.captures.captures.find((item) => item.coverage_id === narrowCoverage.id);
  const rebound = write(fixture.root, capture.path, validPng(1440, 1000));
  capture.sha256 = rebound.sha256;
  capture.width = 1440;
  capture.height = 1000;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /narrow viewport width 1440 is outside its accepted range/
  );
});

test("legacy route v1 is readable for migration but cannot certify a current pass", () => {
  const fixture = makeFixture({ routeSchemaVersion: 1 });
  const enforced = check(fixture);
  assert.equal(enforced.ok, false);
  assert.match(JSON.stringify(enforced.issues), /schema version 1 is migration-only/);

  assert.deepEqual(check(fixture, COMMIT, { legacyRouteMode: "inspect" }), {
    ok: false,
    authoritative: false,
    inspection_ok: true,
    issues: [],
  });
});

test("documents route v2 as the only schema for newly authored critique routes", () => {
  const contract = fs.readFileSync(
    path.join(__dirname, "../skills/design-critique/references/evidence-contract.md"),
    "utf8"
  );
  const scope = fs.readFileSync(
    path.join(__dirname, "../skills/design-critique/steps/01-scope.md"),
    "utf8"
  );
  assert.match(contract, /"schema_version": 2/);
  assert.match(`${contract}\n${scope}`, /never create a new route with schema version 1/i);
});

test("documents the complete schema-v2 reviewer evidence contract", () => {
  const contract = fs.readFileSync(
    path.join(__dirname, "../skills/design-critique/references/evidence-contract.md"),
    "utf8"
  );
  const skill = fs.readFileSync(path.join(__dirname, "../skills/design-critique/SKILL.md"), "utf8");
  for (const required of [
    /report\.json.*schema-v2 machine outcome/i,
    /"schema_version": 2/,
    /"reviews".*reviews\.json/,
    /workflow-attested-non-cryptographic/,
    /shared context source/i,
    /round capture manifest/i,
    /one observation.*every supplied capture/i,
    /Every reviewer finding appears in exactly one reconciliation row/i,
    /Design Critique-owned source.*remains or becomes P0\/P1.*cannot be reassigned/i,
    /data-dc-review-assurance/,
    /Schema v1.*inspection mode.*never certify/i,
  ])
    assert.match(contract, required);
  assert.match(skill, /changed capture bytes invalidate reviews and report/i);
  assert.match(skill, /Route, captures, reviews\.json, structured report/i);
});

test("Fresh Eyes prompt renders each capture's routed coverage reason as visible-state context", () => {
  const read = (relative) => fs.readFileSync(path.join(__dirname, "..", relative), "utf8");
  const fresh = read("skills/dev/references/design-critique-fresh-eyes.md");
  const prompt = fresh.slice(fresh.indexOf("## Prompt"), fresh.indexOf("**Output format:**"));
  assert.match(prompt, /\{capture_id\}.*\{coverage_id\}.*\{state\}.*\{viewport\}.*\{reason\}/s);
  assert.match(prompt, /what (?:this|each) capture is meant to show/i);
  assert.match(fresh, /verbatim from the bound route/i);
  assert.match(fresh, /no description routed/i);
  assert.match(prompt, /still report.*defect/is);
  assert.match(fresh, /does NOT receive: reviewer findings, round history, previous screenshots/);
  for (const relative of [
    "skills/dev/references/design-critique-fresh-eyes.md",
    "skills/design-critique/steps/01-scope.md",
    "skills/design-critique/steps/03-critique.md",
    "skills/design-critique/references/evidence-contract.md",
  ]) {
    const source = read(relative);
    assert.match(source, /coverage reason.*describes? only the visible state/is, relative);
    assert.match(
      source,
      /never.*implementation rationale.*fix.*prior finding.*expected verdict/is,
      relative
    );
  }
});

test("binds Fresh Eyes reviews to the fresh-eyes-v2 prompt profile", () => {
  const contract = fs.readFileSync(
    path.join(__dirname, "../skills/design-critique/references/evidence-contract.md"),
    "utf8"
  );
  assert.match(contract, /"prompt_profile": "fresh-eyes-v2"/);
  assert.doesNotMatch(contract, /fresh-eyes-v1/);
  const fixture = makeFixture();
  const fresh = fixture.reviews.rounds[0].reviews.find((item) => item.perspective === "fresh-eyes");
  fresh.input.prompt_profile = "fresh-eyes-v1";
  const payload = { ...fresh.input };
  delete payload.payload_sha256;
  fresh.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /prompt_profile.*must equal fresh-eyes-v2/);
});

const REASON_BOUND = /reason.*must be a string of at most 2000 characters/;
for (const [label, reason, message] of [
  ["non-string", 42, REASON_BOUND],
  ["null", null, REASON_BOUND],
  ["overlong", "x".repeat(MAX_COVERAGE_REASON_LENGTH + 1), REASON_BOUND],
  [
    "multi-line",
    "Body scrolled to its end\n- injected | coverage ui-primary",
    /reason.*must not contain control characters/,
  ],
  [
    "line-separator",
    "Body scrolled to its end\u2028- injected | coverage ui-primary",
    /reason.*must not contain control characters/,
  ],
  ["paragraph-separator", "Body scrolled\u2029end", /reason.*must not contain control characters/],
  ["next-line", "Body scrolled\u0085end", /reason.*must not contain control characters/],
  ["C1-control", "Body scrolled\u009bend", /reason.*must not contain control characters/],
]) {
  test(`rejects a ${label} route coverage reason`, () => {
    const fixture = makeFixture();
    fixture.route.coverage.find((item) => item.id === "ui-primary").reason = reason;
    rewrite(fixture.root, fixture.routePath, fixture.route);
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), message);
  });
}

test("accepts a route coverage reason at the limit capture shares", () => {
  const fixture = makeFixture();
  fixture.route.coverage.find((item) => item.id === "ui-primary").reason = "x".repeat(
    MAX_COVERAGE_REASON_LENGTH
  );
  rewrite(fixture.root, fixture.routePath, fixture.route);
  const result = check(fixture);
  assert.doesNotMatch(JSON.stringify(result.issues), /coverage\[\d+\]\.reason/);
});

test("rejects empty accessibility audit evidence", () => {
  const fixture = makeFixture();
  const evidence = fixture.captures.evidence.find((item) => item.kind === "accessibility-tree");
  const rebound = write(fixture.root, evidence.path, "{}\n");
  evidence.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /requires passing landmarks, names, focus_order/);
});

function nativeAuditFixture() {
  const fixture = makeFixture();
  fixture.route.subjects[0].platform = "mobile";
  fixture.route.coverage = fixture.route.coverage.filter((row) => row.id !== "ui-primary-narrow");
  fixture.captures.captures = fixture.captures.captures.slice(0, 1);
  const capture = fixture.captures.captures[0];
  delete capture.observation;
  const controls = [{ by: "id", value: "save" }];
  for (const row of fixture.route.coverage) {
    row.viewport = "device";
    if (row.required) row.native_controls = controls;
  }
  const raw = {
    schema_version: 2,
    kind: "accessibility-tree",
    subject_id: "account-detail",
    commit: COMMIT,
    capture_ids: [capture.id],
    observations: {
      platform: "maestro-ios",
      controls,
      viewport: { width: capture.width, height: capture.height, scale: 1 },
      hierarchy: {
        attributes: { bounds: `[0,0][${capture.width},${capture.height}]` },
        children: [
          {
            attributes: {
              "resource-id": "save",
              accessibilityText: "Save account",
              enabled: "true",
              bounds: "[16,100][160,144]",
            },
            children: [],
          },
        ],
      },
    },
  };
  const bytes = Buffer.from(JSON.stringify(raw));
  const rawFile = write(fixture.root, "evidence/native-raw.json", bytes);
  const file = write(
    fixture.root,
    "evidence/native-audit.json",
    JSON.stringify(normalizeAuditBytes(bytes, rawFile))
  );
  fixture.captures.evidence = [
    { id: "native-a11y", subject_id: "account-detail", kind: "accessibility-tree", ...file },
  ];
  return fixture;
}

function bindNativeFixture(fixture) {
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = binding(fixture.root, fixture.routePath);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.coverage = { required: 1, captured: 1, percent: 100 };
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids =
      key === "accessibility" ? ["native-a11y"] : [fixture.captures.captures[0].id];
  rewriteReportAndHtml(fixture);
}

test("accepts measured native audits without imposing browser landmarks or tab indices", () => {
  const fixture = nativeAuditFixture();
  bindNativeFixture(fixture);
  const result = check(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
});

test("native audits cannot substitute for web evidence or omit declared scope", () => {
  for (const [mutate, expected] of [
    [
      (fixture) => {
        fixture.route.subjects[0].platform = "web";
      },
      /requires a schema-2 mobile/,
    ],
    [
      (fixture) => {
        delete fixture.route.coverage[0].native_controls;
      },
      /must equal the native controls/,
    ],
    [
      (fixture) => {
        fixture.route.coverage[0].native_controls = [{ by: "id", value: "other" }];
      },
      /must equal the native controls/,
    ],
  ]) {
    const fixture = nativeAuditFixture();
    mutate(fixture);
    bindNativeFixture(fixture);
    assert.match(JSON.stringify(check(fixture).issues), expected);
  }
});

test("native viewport and deterministic normalized output remain capture-bound", () => {
  const fixture = nativeAuditFixture();
  const evidence = fixture.captures.evidence[0];
  const rawPath = "evidence/native-raw.json";
  const raw = JSON.parse(fs.readFileSync(path.join(fixture.root, rawPath), "utf8"));
  raw.observations.viewport.scale = 2;
  const bytes = Buffer.from(JSON.stringify(raw));
  const rawFile = write(fixture.root, rawPath, bytes);
  const audit = normalizeAuditBytes(bytes, rawFile);
  audit.checks.touch_targets = false;
  evidence.sha256 = write(fixture.root, evidence.path, JSON.stringify(audit)).sha256;
  bindNativeFixture(fixture);
  const issues = JSON.stringify(check(fixture).issues);
  assert.match(issues, /cited native screenshot pixel dimensions/);
  assert.match(issues, /deterministic normalization/);
});

test("retained native audits bind to their cited capture even when it is inactive", () => {
  const fixture = nativeAuditFixture();
  fixture.captures.captures[0].active = false;
  bindNativeFixture(fixture);
  const issues = JSON.stringify(check(fixture).issues);
  assert.doesNotMatch(issues, /native screenshot pixel dimensions/);
});

test("coverage that declares native controls rejects a web-shaped audit", () => {
  const fixture = makeFixture();
  fixture.route.subjects[0].platform = "mobile";
  for (const row of fixture.route.coverage)
    if (row.required) row.native_controls = [{ by: "id", value: "save" }];
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = binding(fixture.root, fixture.routePath);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.match(
    JSON.stringify(check(fixture).issues),
    /coverage that declares native controls requires a native audit/
  );
});

test("rejects a normalized audit when its raw probe bytes are tampered", () => {
  const fixture = makeFixture();
  const evidence = fixture.captures.evidence.find((item) => item.kind === "accessibility-tree");
  const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path), "utf8"));
  fs.appendFileSync(path.join(fixture.root, audit.raw.path), "\n");

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /does not match raw probe bytes/);
});

test("rejects a claimed passing boolean contradicted by the raw probe", () => {
  const fixture = makeFixture();
  const evidence = fixture.captures.evidence.find((item) => item.kind === "dom-audit");
  const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path), "utf8"));
  const raw = JSON.parse(fs.readFileSync(path.join(fixture.root, audit.raw.path), "utf8"));
  raw.observations.viewport.scroll_width = raw.observations.viewport.client_width + 20;
  const rawFile = write(fixture.root, audit.raw.path, `${JSON.stringify(raw)}\n`);
  const contradicted = normalizeAuditBytes(
    fs.readFileSync(path.join(fixture.root, rawFile.path)),
    rawFile
  );
  contradicted.checks.overflow = true;
  const rebound = write(fixture.root, evidence.path, `${JSON.stringify(contradicted)}\n`);
  evidence.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /deterministic normalization of the bound raw probe/);
});

for (const issueKind of ["consistency", "asymmetry"]) {
  test(`rejects a normalized DOM audit with a measured ${issueKind} defect`, () => {
    const fixture = makeFixture();
    const evidence = fixture.captures.evidence.find((item) => item.kind === "dom-audit");
    rewriteNormalizedAudit(fixture, evidence, (raw) => {
      raw.observations[issueKind].push({
        code: `${issueKind}-defect`,
        locator: "main > section",
        detail: `Measured ${issueKind} defect in the rendered interface.`,
      });
    });
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), new RegExp(`requires passing.*${issueKind}`));
  });
}

test("rejects one desktop DOM probe claiming both desktop and narrow captures", () => {
  const fixture = makeFixture();
  const desktop = fixture.captures.captures.find((item) => item.width === 1440);
  const narrow = fixture.captures.captures.find((item) => item.width === 500);
  const desktopEvidence = fixture.captures.evidence.find((item) => {
    if (item.kind !== "dom-audit") return false;
    const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, item.path), "utf8"));
    return audit.capture_ids.includes(desktop.id);
  });
  fixture.captures.evidence = fixture.captures.evidence.filter((item) => {
    if (item.kind !== "dom-audit" || item === desktopEvidence) return true;
    const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, item.path), "utf8"));
    return !audit.capture_ids.includes(narrow.id);
  });
  rewriteNormalizedAudit(fixture, desktopEvidence, (raw) => {
    raw.capture_ids = [desktop.id, narrow.id];
  });
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must cite exactly one capture/);
});

test("rejects a narrow DOM probe measured at the desktop viewport", () => {
  const fixture = makeFixture();
  const narrow = fixture.captures.captures.find((item) => item.width === 500);
  const evidence = fixture.captures.evidence.find((item) => {
    if (item.kind !== "dom-audit") return false;
    const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, item.path), "utf8"));
    return audit.capture_ids.includes(narrow.id);
  });
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.viewport = { inner_width: 1440, client_width: 1440, scroll_width: 1440 };
  });
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must equal cited capture width 500/);
});

test("rejects normalized audit evidence when the retained raw probe is missing", () => {
  const fixture = makeFixture();
  const evidence = fixture.captures.evidence.find((item) => item.kind === "dom-audit");
  const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path), "utf8"));
  fs.unlinkSync(path.join(fixture.root, audit.raw.path));

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /ENOENT|input must be an existing regular file/);
});

test("rejects a self-attested schema-v1 audit on a route-v2 run", () => {
  const fixture = makeFixture();
  const evidence = fixture.captures.evidence.find((item) => item.kind === "accessibility-tree");
  const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path), "utf8"));
  audit.schema_version = 1;
  delete audit.raw;
  const rebound = write(fixture.root, evidence.path, `${JSON.stringify(audit)}\n`);
  evidence.sha256 = rebound.sha256;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /requires a raw probe path and SHA-256/);
});

test("rejects a passed report with an open P1", () => {
  const fixture = makeFixture();
  const finding = {
    subject_id: "account-detail",
    region: "header",
    rule: "hierarchy",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P1",
    status: "open",
    owner: "design-critique",
    summary: "Primary action is visually subordinate.",
    remediation: "Increase action prominence.",
  };
  finding.id = findingId(finding);
  fixture.report.findings = [finding];
  rewrite(fixture.root, fixture.reportPath, fixture.report);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /passed cannot contain open or deferred P0\/P1/);
});

test("rejects a passed report with an unevidenced dismissed Design Critique P1", () => {
  const fixture = makeFixture();
  const finding = {
    subject_id: "account-detail",
    region: "header",
    rule: "hierarchy",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P1",
    status: "dismissed",
    owner: "design-critique",
    summary: "Primary action is visually subordinate.",
    remediation: "Increase action prominence.",
  };
  finding.id = findingId(finding);
  fixture.report.findings = [finding];
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /dismissed Design Critique P0\/P1/);
});

test("allows a genuine QA P1 handoff but rejects Design blocker ownership laundering", () => {
  const fixture = makeFixture();
  const finding = {
    subject_id: "account-detail",
    region: "save-flow",
    rule: "functional-navigation",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P1",
    status: "open",
    owner: "qa",
    summary: "The post-save destination needs functional verification.",
    remediation: "Exercise the save flow in QA.",
  };
  finding.id = findingId(finding);
  fixture.report.findings = [finding];
  rewriteReportAndHtml(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });

  const round = fixture.reviews.rounds[0];
  const primary = round.reviews.find((item) => item.perspective === "primary");
  primary.result.findings[0].owner = "design-critique";
  attachReviewReceipt(fixture.root, primary, round.round);
  rewriteReviewsAndReport(fixture);
  const laundered = check(fixture);
  assert.equal(laundered.ok, false);
  assert.match(
    JSON.stringify(laundered.issues),
    /ownership cannot be reassigned|source Design Critique blocker/
  );
});

test("a Design P2 cannot be escalated to P1 and transferred to QA", () => {
  const fixture = makeFixture();
  const captureId = fixture.captures.captures[0].id;
  const decisionEvidenceId = fixture.captures.evidence[0].id;
  const finalFinding = {
    subject_id: "account-detail",
    region: "header-actions",
    rule: "primary-action-hierarchy",
    evidence_ids: [captureId, decisionEvidenceId],
    priority: "P1",
    status: "open",
    owner: "qa",
    summary: "The visually subordinate primary action was escalated and transferred.",
    remediation: "Keep the Design-owned blocker in Design Critique until resolved.",
  };
  finalFinding.id = findingId(finalFinding);
  fixture.report.findings = [finalFinding];
  rewriteReportAndHtml(fixture);

  const round = fixture.reviews.rounds[0];
  const primary = round.reviews.find((item) => item.perspective === "primary");
  const sourceFinding = primary.result.findings[0];
  sourceFinding.priority = "P2";
  sourceFinding.owner = "design-critique";
  attachReviewReceipt(fixture.root, primary, round.round);
  const row = fixture.report.reconciliation[0];
  row.decision_evidence_ids = [decisionEvidenceId];
  row.rationale = "Additional accessibility evidence raises the issue to blocking severity.";
  row.final_finding_id = finalFinding.id;
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /becomes P0\/P1 cannot be reassigned/);
});

test("rejects a human report whose visible outcome diverges from JSON", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs
      .readFileSync(htmlPath, "utf8")
      .replace('data-dc-outcome="passed"', 'data-dc-outcome="failed"')
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /visible outcome marker must match report JSON/);
});

test("rejects an unresolved or stale report generator version", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs
      .readFileSync(htmlPath, "utf8")
      .replace(`"version":"${PLUGIN_VERSION}"`, '"version":"{{PLUGIN_VERSION}}"')
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /metadata generator must be pm:design-critique/);
});

test("rejects correct outcome attributes with contradictory visible text", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs
      .readFileSync(htmlPath, "utf8")
      .replace('data-dc-outcome="passed">passed', 'data-dc-outcome="passed">failed')
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /visible outcome marker must match report JSON/);
});

test("ignores semantic markers hidden in HTML comments", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  const html = fs.readFileSync(htmlPath, "utf8");
  const marker = '<p data-dc-outcome="passed">passed</p>';
  fs.writeFileSync(htmlPath, html.replace(marker, `<!-- ${marker} -->`));
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /visible outcome marker must match report JSON/);
});

test("ignores semantic markers inside hidden ancestors", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  const html = fs.readFileSync(htmlPath, "utf8");
  const marker = '<p data-dc-outcome="passed">passed</p>';
  fs.writeFileSync(htmlPath, html.replace(marker, `<div hidden>${marker}</div>`));
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /visible outcome marker must match report JSON/);
});

test("ignores semantic markers hidden by a stylesheet class", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  const html = fs.readFileSync(htmlPath, "utf8");
  const marker = '<p data-dc-outcome="passed">passed</p>';
  fs.writeFileSync(
    htmlPath,
    html
      .replace("</style>", ".concealed{display:none}</style>")
      .replace(marker, `<div class="concealed">${marker}</div>`)
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /visible outcome marker must match report JSON/);
});

for (const [name, wrapper] of [
  ["an attribute selector", (marker) => `<style>[data-dc-outcome]{display:none}</style>${marker}`],
  ["a closed details element", (marker) => `<details>${marker}</details>`],
  ["a closed dialog element", (marker) => `<dialog>${marker}</dialog>`],
]) {
  test(`rejects an outcome marker hidden by ${name} in the rendered DOM`, () => {
    const fixture = makeFixture();
    const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
    const html = fs.readFileSync(htmlPath, "utf8");
    const marker = '<p data-dc-outcome="passed">passed</p>';
    fs.writeFileSync(htmlPath, html.replace(marker, wrapper(marker)));
    const result = check(fixture, COMMIT, {
      verifyBrowser: true,
      markerProbe: () =>
        renderedMarkers(fixture.report, (attributes) => attributes["data-dc-outcome"] === "passed"),
    });
    assert.equal(result.ok, false);
    assert.match(
      JSON.stringify(result.issues),
      /must exist exactly once with matching visible text/
    );
  });
}

test("rejects a marker whose JSON-bound text is hidden behind visible filler", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  const html = fs.readFileSync(htmlPath, "utf8");
  const marker = `<p data-dc-next-action-sha256="${digest(Buffer.from(fixture.report.next_action))}">${fixture.report.next_action}</p>`;
  fs.writeFileSync(
    htmlPath,
    html
      .replace("</style>", "[data-hide]{display:none}</style>")
      .replace(
        marker,
        marker.replace(
          fixture.report.next_action,
          `<span data-hide>${fixture.report.next_action}</span><span>Proceed</span>`
        )
      )
  );
  const markers = renderedMarkers(fixture.report);
  const nextAction = markers.find((item) => item.attributes["data-dc-next-action-sha256"]);
  nextAction.text = "Proceed";
  nextAction.firstScreenText = "Proceed";
  const result = check(fixture, COMMIT, {
    verifyBrowser: true,
    markerProbe: () => markers,
  });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /matching visible text in the first screenful/);
});

test("rejects a summary marker outside the first screenful", () => {
  const fixture = makeFixture();
  const markers = renderedMarkers(fixture.report);
  markers.find((item) => item.attributes["data-dc-top-issue-sha256"]).inViewport = false;
  const result = check(fixture, COMMIT, {
    verifyBrowser: true,
    markerProbe: () => markers,
  });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /matching visible text in the first screenful/);
});

test("rejects a marker clipped by an overflow ancestor", () => {
  const fixture = makeFixture();
  const markers = renderedMarkers(fixture.report);
  markers.find((item) => item.attributes["data-dc-score-key"] === "hierarchy").visible = false;
  const result = check(fixture, COMMIT, {
    verifyBrowser: true,
    markerProbe: () => markers,
  });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /matching visible text/);
});

test("rejects failed outcome without a blocking design finding or reason", () => {
  const fixture = makeFixture();
  fixture.report.outcome = "failed";
  fixture.report.top_issue = "No unresolved design issue.";
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /failed requires an unresolved Design Critique P0\/P1/
  );
});

test("rejects unknown durable schema fields", () => {
  const fixture = makeFixture();
  fixture.route.source.base_sha = "typo";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /route\.source\.base_sha.*unknown field/);
});

test("rejects a human report whose visible score diverges from JSON", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs
      .readFileSync(htmlPath, "utf8")
      .replace(
        'data-dc-score-key="hierarchy" data-dc-score-value="4"',
        'data-dc-score-key="hierarchy" data-dc-score-value="1"'
      )
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /visible score hierarchy must match report JSON/);
});

test("evidence-backed low craft scores are advisory when consequential findings are absent", () => {
  const fixture = makeFixture();
  fixture.report.scores.hierarchy.value = 2;
  fixture.report.scores.hierarchy.rationale =
    "Core entry and action remain usable; secondary grouping has notable craft opportunities.";
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
});

test("rejects score evidence from the wrong modality", () => {
  const fixture = makeFixture();
  fixture.report.scores.accessibility.evidence_ids = [fixture.captures.captures[0].id];
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /required accessibility evidence/);
});

test("score evidence must cover every active subject", () => {
  const fixture = makeFixture();
  addProductUiSubject(fixture, "billing-detail");
  fixture.report.scores.accessibility.evidence_ids =
    fixture.report.scores.accessibility.evidence_ids.filter((id) => !id.includes("billing-detail"));
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /required accessibility evidence:.*billing-detail/);
});

test("state-clarity scores must cite every active required state capture", () => {
  const fixture = makeFixture();
  fixture.report.scores["state-clarity"].evidence_ids = [fixture.captures.captures[0].id];
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /required state-clarity evidence/);
});

test("verifies the frozen git diff hash when enabled", () => {
  const fixture = makeFixture();
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fixture.root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: fixture.root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: fixture.root });
  write(fixture.root, ".gitignore", "/evidence/\n");
  write(fixture.root, "source.txt", "base\n");
  execFileSync("git", ["add", "."], { cwd: fixture.root });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: fixture.root });
  const base = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.root,
    encoding: "utf8",
  }).trim();
  write(fixture.root, "source.txt", "changed\n");
  execFileSync("git", ["add", "source.txt"], { cwd: fixture.root });
  execFileSync("git", ["commit", "-qm", "change"], { cwd: fixture.root });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.root,
    encoding: "utf8",
  }).trim();
  const origin = path.join(path.dirname(fixture.root), `${path.basename(fixture.root)}-origin.git`);
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["--git-dir", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: fixture.root });
  execFileSync("git", ["push", "-q", "origin", `${base}:refs/heads/main`], {
    cwd: fixture.root,
  });
  const diff = execFileSync("git", ["diff", "--binary", `${base}...${commit}`], {
    cwd: fixture.root,
  });
  fixture.route.source = {
    commit,
    base_ref: "origin/main",
    base_commit: base,
    diff_sha256: digest(diff),
  };
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.commit = commit;
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  for (const evidence of fixture.captures.evidence.filter((item) =>
    ["accessibility-tree", "dom-audit"].includes(item.kind)
  ))
    rewriteNormalizedAudit(fixture, evidence, (audit) => {
      audit.commit = commit;
    });
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.commit = commit;
  fixture.report.route = binding(fixture.root, fixture.routePath);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = checkDesignCritique({
    root: fixture.root,
    routePath: fixture.routePath,
    capturesPath: fixture.capturesPath,
    reportPath: fixture.reportPath,
    commit,
    baseRef: "origin/main",
    baseCommit: base,
    verifyBrowser: false,
  });
  assert.deepEqual(result, { ok: true, issues: [] });

  write(fixture.root, "source.txt", "dirty tracked UI mutation\n");
  const dirtySource = checkDesignCritique({
    root: fixture.root,
    routePath: fixture.routePath,
    capturesPath: fixture.capturesPath,
    reportPath: fixture.reportPath,
    commit,
    baseRef: "origin/main",
    baseCommit: base,
    verifyBrowser: false,
  });
  assert.equal(dirtySource.ok, false);
  assert.match(
    JSON.stringify(dirtySource.issues),
    /tracked source must be clean before certification/
  );
  write(fixture.root, "source.txt", "changed\n");

  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  manifest.observation.source.before.tree = "0".repeat(40);
  manifest.observation.source.after.tree = "0".repeat(40);
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const staleTree = checkDesignCritique({
    root: fixture.root,
    routePath: fixture.routePath,
    capturesPath: fixture.capturesPath,
    reportPath: fixture.reportPath,
    commit,
    baseRef: "origin/main",
    baseCommit: base,
    verifyBrowser: false,
  });
  assert.match(JSON.stringify(staleTree.issues), /current local Git HEAD and tree/);
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  assert.match(
    JSON.stringify(
      checkDesignCritique({
        root: fixture.root,
        routePath: fixture.routePath,
        capturesPath: fixture.capturesPath,
        reportPath: fixture.reportPath,
        commit: base,
        baseRef: "origin/main",
        baseCommit: base,
        verifyBrowser: false,
      }).issues
    ),
    /supplied commit must equal current HEAD/
  );
  assert.match(
    JSON.stringify(
      checkDesignCritique({
        root: fixture.root,
        routePath: fixture.routePath,
        capturesPath: fixture.capturesPath,
        reportPath: fixture.reportPath,
        commit,
        baseRef: commit,
        baseCommit: commit,
        verifyBrowser: false,
      }).issues
    ),
    /supplied base must equal remote default origin\/main/
  );
  fixture.route.source.diff_sha256 = "0".repeat(64);
  rewrite(fixture.root, fixture.routePath, fixture.route);
  assert.match(
    JSON.stringify(
      checkDesignCritique({
        root: fixture.root,
        routePath: fixture.routePath,
        capturesPath: fixture.capturesPath,
        reportPath: fixture.reportPath,
        commit,
        baseRef: "origin/main",
        baseCommit: base,
        verifyBrowser: false,
      }).issues
    ),
    /does not match the frozen git diff bytes/
  );
});

test("rejects resolved P1 without distinct before and after evidence", () => {
  const fixture = makeFixture();
  const captureId = fixture.captures.captures[0].id;
  const finding = {
    subject_id: "account-detail",
    region: "header",
    rule: "hierarchy",
    evidence_ids: [captureId],
    priority: "P1",
    status: "resolved",
    owner: "design-critique",
    summary: "Primary action was visually subordinate.",
    remediation: "Increased action prominence.",
    before_capture_id: captureId,
    after_capture_id: captureId,
  };
  finding.id = findingId(finding);
  fixture.report.findings = [finding];
  rewrite(fixture.root, fixture.reportPath, fixture.report);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct before and after capture hashes/);
});

test("rejects re-encoded identical pixels as resolved product UI evidence", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  before.active = false;
  const afterBytes = validPng(before.width, before.height, 0, 64);
  const afterFile = write(fixture.root, "evidence/files/ui-primary-reencoded.png", afterBytes);
  const after = {
    ...before,
    id: "capture-ui-primary-reencoded",
    ...afterFile,
    pixel_sha256: inspectPngVisualBytes(afterBytes).pixelSha256,
    active: true,
    round: 2,
    captured_at: "2026-07-12T01:25:00Z",
  };
  fixture.captures.captures.push(after);
  fixture.captures.evidence.push(
    auditEvidenceFile(
      fixture.root,
      "a11y-capture-ui-primary-reencoded",
      "accessibility-tree",
      [after],
      2
    ),
    auditEvidenceFile(fixture.root, "dom-capture-ui-primary-reencoded", "dom-audit", [after], 2)
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const finding = {
    subject_id: "account-detail",
    region: "header",
    rule: "hierarchy",
    evidence_ids: [before.id, after.id],
    priority: "P1",
    status: "resolved",
    owner: "design-critique",
    summary: "Primary action hierarchy was repaired.",
    remediation: "Keep the corrected hierarchy.",
    before_capture_id: before.id,
    after_capture_id: after.id,
  };
  finding.id = findingId(finding);
  fixture.report.rounds = 2;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.findings = [finding];
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      fixture.root,
      key,
      fixture.route.mode,
      fixture.route.coverage,
      fixture.captures.captures,
      fixture.captures.evidence
    );
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /including decoded pixels for product UI/);
});

test("resolved PM artifact evidence does not require product UI pixel fields", () => {
  const fixture = makeFixture({ mode: "pm-artifact" });
  const after = fixture.captures.captures.find((item) => item.coverage_id === "artifact-desktop");
  after.round = 2;
  after.captured_at = "2026-07-12T01:25:00Z";
  const beforeFile = write(
    fixture.root,
    "evidence/files/artifact-desktop-before.png",
    validPng(after.width, after.height, 4)
  );
  const before = {
    ...after,
    id: "capture-artifact-desktop-before",
    ...beforeFile,
    active: false,
    round: 1,
    captured_at: "2026-07-12T00:01:00Z",
  };
  fixture.captures.captures.push(before);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const finding = {
    subject_id: "account-detail",
    region: "summary",
    rule: "hierarchy",
    evidence_ids: [before.id, after.id],
    priority: "P1",
    status: "resolved",
    owner: "design-critique",
    summary: "The artifact summary hierarchy was repaired.",
    remediation: "Keep the corrected summary hierarchy.",
    before_capture_id: before.id,
    after_capture_id: after.id,
  };
  finding.id = findingId(finding);
  fixture.report.rounds = 2;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.findings = [finding];
  rewriteReportAndHtml(fixture);

  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("accepts a resolved P1 with inactive before and active after captures", () => {
  const fixture = makeFixture();
  const { before, after } = configureResolvedPrimaryFinding(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });

  after.captured_at = before.captured_at;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const unordered = check(fixture);
  assert.equal(unordered.ok, false);
  assert.match(JSON.stringify(unordered.issues), /chronologically ordered/);
});

test("rejects resolved P1 evidence whose only visual change is 200 pixels", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  configureResolvedPrimaryFinding(fixture, validPng(before.width, before.height, 0, 0, 1, 200));

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
});

test("accepts localized resolved P1 pixels only with verified native observations", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const { after } = configureResolvedPrimaryFinding(
    fixture,
    validPng(before.width, before.height, 0, 0, 50, before.width * 2)
  );
  assert.deepEqual(check(fixture), { ok: true, issues: [] });

  // Declaring an image native cannot replace the validated observation bundle.
  delete after.observation;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const untrusted = check(fixture, COMMIT, {
    nativeObservations: new Map([
      [before.id, {}],
      [after.id, {}],
    ]),
  });
  assert.equal(untrusted.ok, false);
  assert.match(JSON.stringify(untrusted.issues), /decoded pixels must differ materially/);
});

for (const missingKinds of [
  ["accessibility-tree"],
  ["dom-audit"],
  ["accessibility-tree", "dom-audit"],
]) {
  test(`localized resolved P1 proof requires before normalized audits: ${missingKinds.join(", ")}`, () => {
    const fixture = makeFixture();
    const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
    configureResolvedPrimaryFinding(
      fixture,
      validPng(before.width, before.height, 0, 0, 50, before.width * 2)
    );
    fixture.captures.evidence = fixture.captures.evidence.filter((entry) => {
      if (!missingKinds.includes(entry.kind)) return true;
      const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, entry.path), "utf8"));
      return !audit.capture_ids.includes(before.id);
    });
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
  });
}

test("localized resolved P1 proof rejects a failed before normalized audit", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  configureResolvedPrimaryFinding(
    fixture,
    validPng(before.width, before.height, 0, 0, 50, before.width * 2)
  );
  const evidence = fixture.captures.evidence.find(
    (entry) =>
      entry.kind === "accessibility-tree" &&
      JSON.parse(fs.readFileSync(path.join(fixture.root, entry.path), "utf8")).capture_ids.includes(
        before.id
      )
  );
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /requires passing landmarks/);
  assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
});

function upcomingReleaseCaptureFixture() {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  configureResolvedPrimaryFinding(
    fixture,
    validPng(before.width, before.height, 0, 0, 50, before.width * 2)
  );
  const version = PLUGIN_VERSION.split(".").map(Number);
  version[2]++;
  const nextVersion = version.join(".");
  fixture.producerVersionByCapture = Object.fromEntries(
    fixture.captures.captures.map((capture) => [
      capture.id,
      capture.id === before.id ? "1.14.17" : nextVersion,
    ])
  );
  const refresh = () => {
    refreshTrustedCaptureObservations(fixture);
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const html = path.join(fixture.root, fixture.report.human_report.path);
    fs.writeFileSync(
      html,
      fs
        .readFileSync(html, "utf8")
        .replace(`"version":"${PLUGIN_VERSION}"`, `"version":"${nextVersion}"`)
    );
  };
  refresh();
  const futureChecker = checkerAtCaptureTimeVersion(nextVersion);
  const run = () =>
    futureChecker({
      root: fixture.root,
      routePath: fixture.routePath,
      capturesPath: fixture.capturesPath,
      reportPath: fixture.reportPath,
      commit: COMMIT,
      verifyGit: false,
      verifyBrowser: false,
    });
  return { fixture, before, run, refresh };
}

test("release upgrade retains immutable 1.14.17 before captures", () => {
  const { fixture, before, run } = upcomingReleaseCaptureFixture();
  const bytes = fs.readFileSync(path.join(fixture.root, before.observation.path));
  assert.deepEqual(run(), { ok: true, issues: [] });
  assert.deepEqual(fs.readFileSync(path.join(fixture.root, before.observation.path)), bytes);
});

test("release upgrade still rejects 1.14.17 as an active capture producer", () => {
  const { fixture, run, refresh } = upcomingReleaseCaptureFixture();
  const active = fixture.captures.captures.find((capture) => capture.active !== false);
  fixture.producerVersionByCapture[active.id] = "1.14.17";
  refresh();
  const result = run();
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /capture producer/);
});

function recertificationReleaseFixture(version, consumerVersion = "1.14.24") {
  const fixture = makeFixture();
  fixture.producerVersionByCapture = Object.fromEntries(
    fixture.captures.captures.map((capture) => [capture.id, version])
  );
  const rewriteProducerVersion = () => {
    const html = path.join(fixture.root, fixture.report.human_report.path);
    fs.writeFileSync(
      html,
      fs
        .readFileSync(html, "utf8")
        .replace(`"version":"${PLUGIN_VERSION}"`, `"version":"${version}"`)
    );
  };
  const refresh = () => {
    refreshTrustedCaptureObservations(fixture);
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    rewriteProducerVersion();
  };
  refresh();
  const checker = checkerAtCaptureTimeVersion(consumerVersion);
  const run = (options = {}) =>
    checker({
      root: fixture.root,
      routePath: fixture.routePath,
      capturesPath: fixture.capturesPath,
      reportPath: fixture.reportPath,
      commit: COMMIT,
      verifyGit: false,
      verifyBrowser: false,
      ...options,
    });
  return { fixture, refresh, run, rewriteProducerVersion };
}

for (const version of ["1.14.37", "1.14.38"]) {
  for (const sparse of [false, true]) {
    test(`empty-locale release preserves unchanged native evidence: ${version}/${sparse}`, (t) => {
      const { fixture, refresh, run } = recertificationReleaseFixture(version, "1.14.39");
      t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      if (sparse) {
        fixture.nativeStateProof = "sparse-static";
        addRequiredStateCapture(fixture, "empty", sparseLoadingPixels(true));
        fixture.producerVersionByCapture = Object.fromEntries(
          fixture.captures.captures.map((capture) => [capture.id, version])
        );
        refresh();
      }
      const files = new Set([
        fixture.capturesPath,
        fixture.reportPath,
        ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
        ...fixture.captures.evidence.map((entry) => entry.path),
      ]);
      const before = new Map(
        [...files].map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
      );
      assert.deepEqual(run(), { ok: true, issues: [] });
      for (const [file, bytes] of before)
        assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
    });
  }
}
for (const version of ["1.14.35", "1.14.36", "1.14.40", "1.14.038", "999.0.0"]) {
  test(`empty-locale release rejects unsupported producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.39");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}
test("empty-locale release keeps native audit failures", (t) => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.38", "1.14.39");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  assert.deepEqual(run(), { ok: true, issues: [] });
  const evidence = fixture.captures.evidence.find((entry) => entry.kind === "accessibility-tree");
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
});

for (const sparse of [false, true]) {
  test(`modal-title release preserves unchanged native 1.14.37 evidence: ${sparse}`, (t) => {
    const { fixture, refresh, run } = recertificationReleaseFixture("1.14.37", "1.14.38");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    if (sparse) {
      fixture.nativeStateProof = "sparse-static";
      addRequiredStateCapture(fixture, "empty", sparseLoadingPixels(true));
      fixture.producerVersionByCapture = Object.fromEntries(
        fixture.captures.captures.map((capture) => [capture.id, "1.14.37"])
      );
      refresh();
    }
    const files = new Set([
      fixture.capturesPath,
      fixture.reportPath,
      ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
      ...fixture.captures.evidence.map((entry) => entry.path),
    ]);
    const before = new Map(
      [...files].map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
    );
    assert.deepEqual(run(), { ok: true, issues: [] });
    for (const [file, bytes] of before)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  });
}
for (const version of ["1.14.35", "1.14.36", "1.14.39", "1.14.037", "999.0.0"]) {
  test(`modal-title release rejects unsupported producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.38");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const result = run();
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /capture producer/);
  });
}

test("modal-title release keeps native audit failures", (t) => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.37", "1.14.38");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  assert.deepEqual(run(), { ok: true, issues: [] });
  const evidence = fixture.captures.evidence.find((entry) => entry.kind === "accessibility-tree");
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
});

test("recertification-only release preserves the unchanged published 1.14.23 evidence contract", () => {
  const { fixture, run } = recertificationReleaseFixture("1.14.23");
  const files = [
    fixture.capturesPath,
    fixture.reportPath,
    ...fixture.captures.captures.map((capture) => capture.observation.path),
  ];
  const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
  assert.deepEqual(run(), { ok: true, issues: [] });
  files.forEach((file, i) =>
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[i])
  );
});

for (const version of ["1.14.22", "0.0.0", "999.0.0"]) {
  test(`recertification-only release rejects incompatible active evidence ${version}`, () => {
    const { run } = recertificationReleaseFixture(version);
    const result = run();
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /capture producer/);
  });
}

test("compatible 1.14.23 evidence still requires passing native audits", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.23");
  const evidence = fixture.captures.evidence.find((row) => row.kind === "accessibility-tree");
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refresh();
  const result = run();
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /landmarks/);
});

for (const version of ["1.14.23", "1.14.24"]) {
  test(`caption release preserves native evidence ${version} without mutation`, () => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.25");
    const files = [
      fixture.capturesPath,
      fixture.reportPath,
      ...fixture.captures.captures.map((c) => c.observation.path),
    ];
    const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
    assert.deepEqual(run(), { ok: true, issues: [] });
    files.forEach((file, i) =>
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[i])
    );
  });
}
for (const version of ["1.14.23", "1.14.24", "1.14.25"]) {
  test(`pending-button release preserves native evidence ${version} without mutation`, () => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.26");
    const files = [
      fixture.capturesPath,
      fixture.reportPath,
      ...fixture.captures.captures.map((capture) => capture.observation.path),
    ];
    const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
    assert.deepEqual(run(), { ok: true, issues: [] });
    files.forEach((file, index) =>
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[index])
    );
  });
}

test("pending-button release retains native audit failures and rejects unknown producer versions", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.25", "1.14.26");
  const evidence = fixture.captures.evidence.find((row) => row.kind === "accessibility-tree");
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
  for (const version of ["1.14.22", "0.0.0", "1.14.27"]) {
    const { run: incompatible } = recertificationReleaseFixture(version, "1.14.26");
    assert.match(JSON.stringify(incompatible().issues), /capture producer/);
  }
});

for (const version of ["1.14.23", "1.14.24", "1.14.25", "1.14.26"]) {
  test(`focus-modality release preserves native evidence ${version} without mutation`, () => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.27");
    const files = [
      fixture.capturesPath,
      fixture.reportPath,
      ...fixture.captures.captures.map((capture) => capture.observation.path),
    ];
    const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
    assert.deepEqual(run(), { ok: true, issues: [] });
    files.forEach((file, index) =>
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[index])
    );
  });
}
test("focus-modality release retains audit failures and rejects unknown producers", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.26", "1.14.27");
  const evidence = fixture.captures.evidence.find((row) => row.kind === "accessibility-tree");
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
  for (const version of ["1.14.22", "0.0.0", "1.14.28"]) {
    const { run: incompatible } = recertificationReleaseFixture(version, "1.14.27");
    assert.match(JSON.stringify(incompatible().issues), /capture producer/);
  }
});

test("sparse-state release preserves native 1.14.28 evidence without mutation", () => {
  const { fixture, run } = recertificationReleaseFixture("1.14.28", "1.14.29");
  const files = [
    fixture.capturesPath,
    ...fixture.captures.captures.map((capture) => capture.observation.path),
  ];
  const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
  assert.deepEqual(run(), { ok: true, issues: [] });
  files.forEach((file, index) =>
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[index])
  );
});

test("sparse-state release retains audit failures and rejects incompatible native producers", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.28", "1.14.29");
  const evidence = fixture.captures.evidence.find((row) => row.kind === "accessibility-tree");
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
  for (const version of ["1.14.27", "0.0.0", "1.14.30"]) {
    const { run: incompatible } = recertificationReleaseFixture(version, "1.14.29");
    assert.match(JSON.stringify(incompatible().issues), /capture producer/);
  }
});

test("caption release still rejects incompatible and future native evidence", () => {
  for (const version of ["1.14.22", "0.0.0", "1.14.26"]) {
    const { run } = recertificationReleaseFixture(version, "1.14.25");
    assert.equal(run().ok, false);
  }
});
test("caption release preserves native audit failures", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.24", "1.14.25");
  const evidence = fixture.captures.evidence.find((row) => row.kind === "accessibility-tree");
  rewriteNormalizedAudit(fixture, evidence, (raw) => {
    raw.observations.landmarks = [];
  });
  refresh();
  assert.equal(run().ok, false);
});

test("localized remediation retains an immutable supported 1.14.6 before producer", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  fixture.producerVersionByCapture = { [before.id]: "1.14.6" };
  configureResolvedPrimaryFinding(
    fixture,
    validPng(before.width, before.height, 0, 0, 50, before.width * 2)
  );
  const original = fs.readFileSync(path.join(fixture.root, before.observation.path));
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
  assert.deepEqual(fs.readFileSync(path.join(fixture.root, before.observation.path)), original);

  const manifest = JSON.parse(original);
  manifest.observation.invocation_configuration_sha256 = "0".repeat(64);
  before.observation = write(fixture.root, before.observation.path, JSON.stringify(manifest));
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const mismatched = check(fixture);
  assert.equal(mismatched.ok, false);
  assert.match(JSON.stringify(mismatched.issues), /does not match the bound invocation/);
});

for (const version of ["1.14.5", "999.0.0"]) {
  test(`localized remediation rejects unsupported historical producer ${version}`, () => {
    const fixture = makeFixture();
    const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
    fixture.producerVersionByCapture = { [before.id]: version };
    configureResolvedPrimaryFinding(
      fixture,
      validPng(before.width, before.height, 0, 0, 50, before.width * 2)
    );
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /capture producer/);
    assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
  });
}

test("active captures still require the current capture producer", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  fixture.producerVersionByCapture = { [capture.id]: "1.14.6" };
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /capture producer/);
});

test("localized resolved P1 proof cannot use a changed viewport geometry", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const { after } = configureResolvedPrimaryFinding(
    fixture,
    validPng(before.width, before.height - 1, 0, 0, 50, before.width * 2)
  );
  after.height = before.height - 1;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
});

test("localized resolved P1 proof requires successfully validated native bindings", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  const { after } = configureResolvedPrimaryFinding(
    fixture,
    validPng(before.width, before.height, 0, 0, 50, before.width * 2)
  );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, after.observation.path), "utf8")
  );
  manifest.capture.sha256 = "0".repeat(64);
  after.observation = write(fixture.root, after.observation.path, JSON.stringify(manifest));
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must exactly bind the capture row/);
  assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
});

function resolvedRegionFixture(
  beforeProof,
  afterProof = beforeProof,
  pixels = "state-content",
  proofAssertion = "state assertion clause 1"
) {
  const fixture = makeFixture();
  const before = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  fixture.nativeStateProofByCapture = {
    [before.id]: beforeProof,
    "capture-ui-primary-after": afterProof,
  };
  const afterBytes = validPng(before.width, before.height, 0, 0, null, 1, pixels);
  const resolved = configureResolvedPrimaryFinding(fixture, afterBytes);
  if (proofAssertion !== null) {
    resolved.finding.proof_assertion = proofAssertion;
    rewriteReportAndHtml(fixture);
  }
  return { fixture, ...resolved, afterBytes };
}

function assertResolvedProofRejected(fixture) {
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
}

test("native element region proves a localized resolved P1 below the whole-viewport floor", () => {
  const { fixture, afterBytes } = resolvedRegionFixture("resolved-region");
  // The fix changes one of 64 viewport tiles, below the unchanged whole-viewport floor.
  const whole = visualDifference(
    inspectPngVisualBytes(validPng(1440, 1000)),
    inspectPngVisualBytes(afterBytes)
  );
  assert.ok(whole.changedTileRatio > 0 && whole.changedTileRatio < 0.03);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("native element region proof evaluates only the element the finding cites", () => {
  const cited = resolvedRegionFixture("resolved-region-two-grids-both");
  assert.deepEqual(check(cited.fixture), { ok: true, issues: [] });
  // The roster is measured in both captures, but the change is in the schedule.
  assertResolvedProofRejected(
    resolvedRegionFixture(
      "resolved-region-two-grids-both",
      "resolved-region-two-grids-both",
      "state-content",
      "state assertion clause 2"
    ).fixture
  );
});

test("native element region proof must show the cited element in the human report", () => {
  const { fixture } = resolvedRegionFixture("resolved-region");
  const htmlPath = path.join(fixture.root, "evidence/report.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  assert.ok(html.includes(" state assertion clause 1</article>"));
  fs.writeFileSync(htmlPath, html.replace(" state assertion clause 1</article>", "</article>"));
  assert.match(JSON.stringify(check(fixture).issues), /missing visible finding/);
});

function angleBracketReportFixture() {
  const fixture = makeFixture();
  const key = Object.keys(fixture.report.scores)[0];
  fixture.report.scores[key].rationale = "Add shift on <date> stays reachable.";
  const { finding } = configureResolvedPrimaryFinding(fixture);
  finding.summary = "Add shift on <date> was hidden behind the header.";
  rewriteReportAndHtml(fixture);
  const htmlPath = path.join(fixture.root, "evidence/report.html");
  return { fixture, htmlPath, html: fs.readFileSync(htmlPath, "utf8") };
}

test("visible report text matches report JSON that contains angle brackets", () => {
  const { fixture, htmlPath, html } = angleBracketReportFixture();
  // A correct report escapes "<date>". Named and numeric forms both decode.
  fs.writeFileSync(
    htmlPath,
    html
      .replace("Add shift on <date> stays", "Add shift on &lt;date&gt; stays")
      .replace("Add shift on <date> was", "Add shift on &#60;date&#x3E; was")
  );
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("double-escaped visible report text does not match decoded report JSON", () => {
  const { fixture, htmlPath, html } = angleBracketReportFixture();
  fs.writeFileSync(
    htmlPath,
    html
      .replace("Add shift on <date> stays", "Add shift on &amp;lt;date&amp;gt; stays")
      .replace("Add shift on <date> was", "Add shift on &amp;lt;date&amp;gt; was")
  );
  const issues = JSON.stringify(check(fixture).issues);
  assert.match(issues, /visible score .* must match report JSON/);
  assert.match(issues, /missing visible finding/);
});

test("report JSON quoting &#39; or &lt;br&gt; matches only correctly escaped HTML", () => {
  const fixture = makeFixture();
  const key = Object.keys(fixture.report.scores)[0];
  fixture.report.scores[key].rationale = "Labels showed &#39; and &lt;br&gt; as text.";
  const { finding } = configureResolvedPrimaryFinding(fixture);
  finding.summary = "Labels showed &#39; and &lt;br&gt; as text in the header.";
  rewriteReportAndHtml(fixture);
  const htmlPath = path.join(fixture.root, "evidence/report.html");
  // The fixture renders JSON text unescaped, which is the under-escaped case.
  const underEscaped = fs.readFileSync(htmlPath, "utf8");
  const issues = JSON.stringify(check(fixture).issues);
  assert.match(issues, /visible score .* must match report JSON/);
  assert.match(issues, /missing visible finding/);
  fs.writeFileSync(
    htmlPath,
    underEscaped.replaceAll("&#39; and &lt;br&gt;", "&amp;#39; and &amp;lt;br&amp;gt;")
  );
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("report JSON quoting &amp; or &nbsp; keeps its original single decoding", () => {
  const fixture = makeFixture();
  const key = Object.keys(fixture.report.scores)[0];
  fixture.report.scores[key].rationale = "R&amp;D notes kept a&nbsp;space.";
  const { finding } = configureResolvedPrimaryFinding(fixture);
  finding.summary = "R&amp;D notes kept a&nbsp;space in the header.";
  rewriteReportAndHtml(fixture);
  // JSON "&amp;" and "&nbsp;" decode once, so HTML that does not escape them
  // again matches, as before 1.14.64.
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
  const htmlPath = path.join(fixture.root, "evidence/report.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  fs.writeFileSync(htmlPath, html.replaceAll("R&amp;D", "R&amp;amp;D"));
  assert.match(JSON.stringify(check(fixture).issues), /missing visible finding/);
});

test("native element region proof rejects a malformed proof_assertion", () => {
  const { fixture } = resolvedRegionFixture(
    "resolved-region",
    "resolved-region",
    "state-content",
    "clause 1"
  );
  const issues = JSON.stringify(check(fixture).issues);
  assert.match(issues, /proof_assertion.*must be \\"state assertion clause N\\"/);
  assert.match(issues, /decoded pixels must differ materially/);
});

test("native element region proof compares the measured union of differing heights", () => {
  const { fixture } = resolvedRegionFixture("resolved-region", "resolved-region-taller");
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

for (const [name, beforeProof, afterProof, pixels, ...proofAssertion] of [
  ["no asserted element region", null, null, "state-content"],
  [
    "a finding without proof_assertion",
    "resolved-region",
    "resolved-region",
    "state-content",
    null,
  ],
  [
    "a cited clause that is not asserted",
    "resolved-region",
    "resolved-region",
    "state-content",
    "state assertion clause 9",
  ],
  ["identical pixels", "resolved-region", "resolved-region", false],
  ["a single-pixel beacon", "resolved-region", "resolved-region", "state-beacon"],
  ["a two-pixel beacon", "resolved-region", "resolved-region", "two-pixel-beacon"],
  [
    "a change outside the asserted region",
    "resolved-region-elsewhere",
    "resolved-region-elsewhere",
    "state-content",
  ],
  [
    "a cited clause measured only under another clause",
    "resolved-region-two-grids-schedule",
    "resolved-region-two-grids-roster",
    "state-content",
  ],
  ["missing before geometry", "resolved-region-no-geometry", "resolved-region", "state-content"],
  ["missing after geometry", "resolved-region", "resolved-region-no-geometry", "state-content"],
  [
    "a region below the visible-area floor",
    "resolved-region-tiny",
    "resolved-region-tiny",
    "nearby-noise",
  ],
  ["a shifted region origin", "resolved-region", "resolved-region-shifted", "state-content"],
  ["a lowered region origin", "resolved-region", "resolved-region-lowered", "state-content"],
  ["a changed region width", "resolved-region", "resolved-region-wider", "state-content"],
]) {
  test(`native element region proof rejects ${name}`, () => {
    assertResolvedProofRejected(
      resolvedRegionFixture(beforeProof, afterProof, pixels, ...proofAssertion).fixture
    );
  });
}

test("native element region proof rejects full-page captures", () => {
  const { fixture, before, after } = resolvedRegionFixture("resolved-region");
  before.full_page = true;
  after.full_page = true;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assertResolvedProofRejected(fixture);
});

test("native element region proof requires verified native observations", () => {
  const { fixture, after } = resolvedRegionFixture("resolved-region");
  delete after.observation;
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assertResolvedProofRejected(fixture);
});

test("rejects an active capture older than an inactive later round", () => {
  const fixture = makeFixture();
  const before = fixture.captures.captures[0];
  const laterBytes = validPng(1440, 1000, 3);
  const laterFile = write(fixture.root, "evidence/files/ui-primary-later.png", laterBytes);
  const later = {
    ...before,
    id: "capture-ui-primary-later",
    ...laterFile,
    pixel_sha256: inspectPngVisualBytes(laterBytes).pixelSha256,
    active: false,
    round: 2,
    captured_at: "2026-07-12T01:25:00Z",
  };
  fixture.captures.captures.push(later);
  for (const evidence of fixture.captures.evidence.filter((item) =>
    ["accessibility-tree", "dom-audit"].includes(item.kind)
  ))
    rewriteNormalizedAudit(fixture, evidence, (audit) => {
      audit.capture_ids.push(later.id);
    });
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.rounds = 2;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must use the latest round/);
});

test("rejects evidence paths that escape the project root", () => {
  const fixture = makeFixture();
  fixture.captures.captures[0].path = "../outside.png";
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /artifact must use a canonical path/);
});

test("report schema v1 is inspection-only and cannot certify route v2", () => {
  const fixture = makeFixture();
  fixture.report.schema_version = 1;
  delete fixture.report.reviews;
  delete fixture.report.review_assurance;
  delete fixture.report.reconciliation;
  rewriteBoundReportAndHtml(fixture);

  const enforced = check(fixture);
  assert.equal(enforced.ok, false);
  assert.match(JSON.stringify(enforced.issues), /schema version 1 is inspection-only/);
  assert.deepEqual(check(fixture, COMMIT, { legacyReportMode: "inspect" }), {
    ok: false,
    authoritative: false,
    inspection_ok: true,
    issues: [],
  });
});

test("requires exactly one Primary and one Fresh Eyes review per round", () => {
  const fixture = makeFixture();
  fixture.reviews.rounds[0].reviews[1].perspective = "primary";
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /exactly one Primary and one Fresh Eyes/);
});

for (const [field, message] of [
  ["context_id", /globally unique bounded identity/],
  ["invocation_id", /globally unique bounded identity/],
]) {
  test(`same-runtime perspectives cannot reuse ${field}`, () => {
    const fixture = makeFixture();
    const [primary, fresh] = fixture.reviews.rounds[0].reviews;
    fresh.execution[field] = primary.execution[field];
    rewriteReviewsAndReport(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), message);
  });
}

test("Primary and Fresh Eyes cannot reuse the same input payload", () => {
  const fixture = makeFixture();
  const [primary, fresh] = fixture.reviews.rounds[0].reviews;
  fresh.input = JSON.parse(JSON.stringify(primary.input));
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct input payloads/);
});

test("Primary and Fresh Eyes cannot reuse the same result object", () => {
  const fixture = makeFixture();
  const [primary, fresh] = fixture.reviews.rounds[0].reviews;
  fresh.result = JSON.parse(JSON.stringify(primary.result));
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /cannot reuse the same result object/);
});

for (const [field, value] of [
  ["prior_finding_refs", []],
  ["evidence_ids", []],
  ["acceptance_criteria", ["Leaked implementation acceptance context."]],
  ["implementation_rationale", "The implementation used a grid."],
  ["brief", { page_description: "Unbound context" }],
  ["design_principles", ["Unbound principle"]],
]) {
  test(`Fresh Eyes rejects leaked ${field}`, () => {
    const fixture = makeFixture();
    const fresh = fixture.reviews.rounds[0].reviews.find(
      (item) => item.perspective === "fresh-eyes"
    );
    fresh.input[field] = value;
    const payload = { ...fresh.input };
    delete payload.payload_sha256;
    fresh.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
    rewriteReviewsAndReport(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), new RegExp(`${field}.*unknown field`));
  });
}

test("Fresh Eyes findings cannot cite normalized audit evidence", () => {
  const fixture = makeFixture();
  const fresh = fixture.reviews.rounds[0].reviews.find((item) => item.perspective === "fresh-eyes");
  const auditId = fixture.captures.evidence[0].id;
  const finding = {
    subject_id: "account-detail",
    region: "header-actions",
    rule: "primary-action-hierarchy",
    coverage_ids: ["ui-primary"],
    evidence_ids: [auditId],
    priority: "P2",
    owner: "design-critique",
    basis: "craft",
    confidence: "medium",
    summary: "The action competes with metadata.",
    impact: "A first-time user may scan the wrong region first.",
    remediation: "Increase the primary action prominence.",
  };
  finding.id = reviewFindingId(fresh.review_id, finding);
  fresh.result.findings = [finding];
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /Fresh Eyes findings must cite supplied rendered captures only/
  );
});

test("review prompt profiles bind the exact reviewer instruction bytes", () => {
  const fixture = makeFixture();
  fixture.reviews.rounds[0].reviews[0].input.prompt_sha256 = "0".repeat(64);
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /exact reviewer instruction bytes/);
});

test("shared brief and principles are hash-bound before review", () => {
  const fixture = makeFixture();
  const context = fixture.reviews.rounds[0].reviews[0].input.context_source;
  const file = path.join(fixture.root, context.path);
  fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")} `);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must bind .*review-context\.json/);
});

test("Primary and Fresh Eyes cannot bind different shared context sources", () => {
  const fixture = makeFixture();
  const round = fixture.reviews.rounds[0];
  const fresh = round.reviews.find((item) => item.perspective === "fresh-eyes");
  const source = JSON.parse(
    fs.readFileSync(path.join(fixture.root, fresh.input.context_source.path), "utf8")
  );
  source.brief.job_to_be_done = "A different unshared job was smuggled into Fresh Eyes.";
  fresh.input.context_source = write(
    fixture.root,
    "evidence/review-context-fresh.json",
    `${JSON.stringify(source, null, 2)}\n`
  );
  fresh.input = withPayloadHash(
    Object.fromEntries(Object.entries(fresh.input).filter(([key]) => key !== "payload_sha256"))
  );
  attachReviewReceipt(fixture.root, fresh, round.round);
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must bind the same brief and design principles/);
});

test("a round capture manifest must exist before reviewer execution", () => {
  const fixture = makeFixture();
  const round = fixture.reviews.rounds[0];
  const original = round.reviews[0].input.capture_manifest;
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.root, original.path), "utf8"));
  manifest.created_at = "2026-07-12T01:40:00Z";
  const rebound = write(fixture.root, original.path, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const review of round.reviews) {
    review.input.capture_manifest = rebound;
    const payload = { ...review.input };
    delete payload.payload_sha256;
    review.input = withPayloadHash(payload);
    attachReviewReceipt(fixture.root, review, round.round);
  }
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /started_at.*must not precede the bound capture manifest/
  );
});

test("review cannot cite a capture created after its round manifest", () => {
  const fixture = makeFixture();
  fixture.captures.captures[0].captured_at = "2026-07-12T01:25:00Z";
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /capture_manifest\.created_at.*must not precede capture/
  );
});

test("round 2 cannot execute before round 1 completes", () => {
  const fixture = makeFixture();
  configureResolvedPrimaryFinding(fixture);
  const firstRound = fixture.reviews.rounds[0];
  for (const review of firstRound.reviews) {
    review.execution.started_at = "2026-07-12T01:40:00Z";
    review.execution.completed_at = "2026-07-12T01:40:20Z";
    attachReviewReceipt(fixture.root, review, firstRound.round, "2026-07-12T01:40:30Z");
  }
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /round 2 (?:capture manifest|execution).*after every round 1 review receipt/
  );
});

test("trusted capture chronology preserves sub-millisecond precision", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  manifest.timestamps = {
    started_at: "2026-07-12T00:01:00.0002Z",
    page_ready_at: "2026-07-12T00:01:00.0001Z",
    captured_at: "2026-07-12T00:01:00.0003Z",
    completed_at: "2026-07-12T00:01:00.0004Z",
  };
  manifest.capture.captured_at = manifest.timestamps.captured_at;
  capture.captured_at = manifest.timestamps.captured_at;
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /ordered RFC 3339 timestamps/);
});

test("review evidence chronology preserves sub-millisecond precision", async (t) => {
  await t.test("execution completion cannot precede its start", () => {
    const fixture = makeFixture();
    const review = fixture.reviews.rounds[0].reviews[0];
    review.execution.started_at = "2026-07-12T01:20:10.0002Z";
    review.execution.completed_at = "2026-07-12T01:20:10.0001Z";
    attachReviewReceipt(fixture.root, review, 1);
    rewriteReviewsAndReport(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /completed_at must not precede started_at/);
  });

  await t.test("receipt recording cannot precede completion", () => {
    const fixture = makeFixture();
    const review = fixture.reviews.rounds[0].reviews[0];
    review.execution.completed_at = "2026-07-12T01:20:40.0002Z";
    attachReviewReceipt(fixture.root, review, 1, "2026-07-12T01:20:40.0001Z");
    rewriteReviewsAndReport(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /recorded_at.*must not precede completed_at/);
  });

  await t.test("report cannot predate completed reviews", () => {
    const fixture = makeFixture();
    fixture.reviews.checked_at = "2026-07-12T01:50:00.0002Z";
    fixture.report.checked_at = "2026-07-12T01:50:00.0001Z";
    rewriteReviewsAndReport(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /reviews\.checked_at.*report\.checked_at/);
  });

  await t.test("review execution cannot predate its bound context", () => {
    const fixture = makeFixture();
    const round = fixture.reviews.rounds[0];
    const contextPath = round.reviews[0].input.context_source.path;
    const context = JSON.parse(fs.readFileSync(path.join(fixture.root, contextPath), "utf8"));
    context.created_at = "2026-07-12T01:20:10.0002Z";
    const rebound = write(fixture.root, contextPath, `${JSON.stringify(context, null, 2)}\n`);
    for (const review of round.reviews) {
      review.input.context_source = rebound;
      const payload = { ...review.input };
      delete payload.payload_sha256;
      review.input = withPayloadHash(payload);
      review.execution.started_at = "2026-07-12T01:20:10.0001Z";
      attachReviewReceipt(fixture.root, review, 1);
    }
    rewriteReviewsAndReport(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /must not precede the bound context source/);
  });

  await t.test("review execution cannot predate its round manifest", () => {
    const fixture = makeFixture();
    const round = fixture.reviews.rounds[0];
    const manifestPath = round.reviews[0].input.capture_manifest.path;
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.root, manifestPath), "utf8"));
    manifest.created_at = "2026-07-12T01:20:10.0002Z";
    const rebound = write(fixture.root, manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    for (const review of round.reviews) {
      review.input.capture_manifest = rebound;
      const payload = { ...review.input };
      delete payload.payload_sha256;
      review.input = withPayloadHash(payload);
      review.execution.started_at = "2026-07-12T01:20:10.0001Z";
      attachReviewReceipt(fixture.root, review, 1);
    }
    rewriteReviewsAndReport(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /must not precede the bound capture manifest/);
  });

  await t.test("round manifest cannot predate a supplied capture", () => {
    const fixture = makeFixture({ mode: "pm-artifact" });
    fixture.captures.captures[0].captured_at = "2026-07-12T01:20:00.0002Z";
    fixture.captures.checked_at = "2026-07-12T01:20:01Z";
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);

    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(
      JSON.stringify(result.issues),
      /capture_manifest\.created_at.*must not precede capture/
    );
  });

  await t.test("round boundary accepts a later instant inside the same millisecond", () => {
    const fixture = makeFixture();
    const { after } = configureResolvedPrimaryFinding(fixture);
    after.captured_at = "2026-07-12T01:30:00.0002Z";
    refreshTrustedCaptureObservations(fixture);
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    const firstRound = fixture.reviews.rounds[0];
    for (const review of firstRound.reviews) {
      review.execution.started_at = "2026-07-12T01:29:59.9999Z";
      review.execution.completed_at = "2026-07-12T01:30:00.0001Z";
      attachReviewReceipt(fixture.root, review, 1, "2026-07-12T01:30:00.0001Z");
    }
    const secondRound = fixture.reviews.rounds[1];
    const manifestPath = secondRound.reviews[0].input.capture_manifest.path;
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.root, manifestPath), "utf8"));
    manifest.created_at = "2026-07-12T01:30:00.0003Z";
    const rebound = write(fixture.root, manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    for (const review of secondRound.reviews) {
      review.input.capture_manifest = rebound;
      if (review.input.prior_findings_source) {
        const priorPath = review.input.prior_findings_source.path;
        const prior = JSON.parse(fs.readFileSync(path.join(fixture.root, priorPath), "utf8"));
        prior.created_at = "2026-07-12T01:30:00.0002Z";
        review.input.prior_findings_source = write(
          fixture.root,
          priorPath,
          `${JSON.stringify(prior, null, 2)}\n`
        );
      }
      const payload = { ...review.input };
      delete payload.payload_sha256;
      review.input = withPayloadHash(payload);
      review.execution.started_at = "2026-07-12T01:30:00.0004Z";
      review.execution.completed_at = "2026-07-12T01:30:00.0005Z";
      attachReviewReceipt(fixture.root, review, 2, "2026-07-12T01:30:00.0006Z");
    }
    rewriteReviewsAndReport(fixture);

    assert.deepEqual(check(fixture), { ok: true, issues: [] });
  });
});

test("round 1 Primary cannot consume audit evidence from round 2", () => {
  const fixture = makeFixture();
  const { after } = configureResolvedPrimaryFinding(fixture);
  const firstRound = fixture.reviews.rounds[0];
  const primary = firstRound.reviews.find((item) => item.perspective === "primary");
  const laterAudit = fixture.captures.evidence.find((item) => {
    if (!["accessibility-tree", "dom-audit"].includes(item.kind)) return false;
    const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, item.path), "utf8"));
    return audit.capture_ids.includes(after.id);
  });
  const payload = {
    ...primary.input,
    evidence_ids: [...primary.input.evidence_ids, laterAudit.id],
  };
  delete payload.payload_sha256;
  primary.input = withPayloadHash(payload);
  attachReviewReceipt(fixture.root, primary, firstRound.round);
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /evidence bound to this round's captures/);
});

test("verification Primary refs require an exact hash-bound prior findings source", () => {
  const fixture = makeFixture();
  configureResolvedPrimaryFinding(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });

  const primary = fixture.reviews.rounds[1].reviews.find(
    (review) => review.perspective === "primary"
  );
  delete primary.input.prior_findings_source;
  const payload = { ...primary.input };
  delete payload.payload_sha256;
  primary.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
  attachReviewReceipt(fixture.root, primary, 2);
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /prior_findings_source.*requires a path and SHA-256/);
});

test("prior findings materialization must follow the preceding receipt with full precision", () => {
  for (const createdAt of [
    "2026-07-12T01:20:00Z",
    "2026-07-12T01:24:00.0002Z",
    "2026-07-12T01:24:00.0001Z",
  ]) {
    const fixture = makeFixture();
    configureResolvedPrimaryFinding(fixture);
    for (const review of fixture.reviews.rounds[0].reviews) {
      attachReviewReceipt(fixture.root, review, 1, "2026-07-12T01:24:00.0002Z");
    }
    const primary = fixture.reviews.rounds[1].reviews.find(
      (review) => review.perspective === "primary"
    );
    const sourcePath = primary.input.prior_findings_source.path;
    const source = JSON.parse(fs.readFileSync(path.join(fixture.root, sourcePath), "utf8"));
    source.created_at = createdAt;
    primary.input.prior_findings_source = write(
      fixture.root,
      sourcePath,
      `${JSON.stringify(source, null, 2)}\n`
    );
    const payload = { ...primary.input };
    delete payload.payload_sha256;
    primary.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
    attachReviewReceipt(fixture.root, primary, 2);
    rewriteReviewsAndReport(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(
      JSON.stringify(result.issues),
      /prior_findings_source.created_at.*after every round 1 review receipt/
    );
  }
});

test("verification Primary rejects rebound prior finding content that differs from its ref", () => {
  const fixture = makeFixture();
  configureResolvedPrimaryFinding(fixture);
  const primary = fixture.reviews.rounds[1].reviews.find(
    (review) => review.perspective === "primary"
  );
  const sourcePath = primary.input.prior_findings_source.path;
  const source = JSON.parse(fs.readFileSync(path.join(fixture.root, sourcePath), "utf8"));
  source.findings[0].finding.summary = "A caller-rewritten prior finding.";
  primary.input.prior_findings_source = write(
    fixture.root,
    sourcePath,
    `${JSON.stringify(source, null, 2)}\n`
  );
  const payload = { ...primary.input };
  delete payload.payload_sha256;
  primary.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
  attachReviewReceipt(fixture.root, primary, 2);
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /materialize the exact earlier reviewer finding/);
});

test("round 1 PM artifact Primary cannot consume evidence bound to round 2", () => {
  const fixture = makeFixture({ mode: "pm-artifact" });
  const after = fixture.captures.captures.find((item) => item.coverage_id === "artifact-desktop");
  after.round = 2;
  after.captured_at = "2026-07-12T01:25:00Z";
  const beforeFile = write(
    fixture.root,
    "evidence/files/artifact-desktop-before.png",
    validPng(after.width, after.height, 4)
  );
  fixture.captures.captures.push({
    ...after,
    id: "capture-artifact-desktop-before",
    ...beforeFile,
    active: false,
    round: 1,
    captured_at: "2026-07-12T00:01:00Z",
  });
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.rounds = 2;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });

  const firstRound = fixture.reviews.rounds[0];
  const primary = firstRound.reviews.find((item) => item.perspective === "primary");
  const laterEvidence = fixture.captures.evidence.find((item) => item.kind === "artifact-render");
  const payload = {
    ...primary.input,
    evidence_ids: [...primary.input.evidence_ids, laterEvidence.id],
  };
  delete payload.payload_sha256;
  primary.input = withPayloadHash(payload);
  attachReviewReceipt(fixture.root, primary, firstRound.round);
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /evidence bound to this round's captures/);
});

test("Fresh Eyes must observe every supplied capture", () => {
  const fixture = makeFixture();
  const round = fixture.reviews.rounds[0];
  const fresh = round.reviews.find((item) => item.perspective === "fresh-eyes");
  fresh.result.observations.pop();
  attachReviewReceipt(fixture.root, fresh, round.round);
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /one observation for every supplied capture/);
});

test("Fresh Eyes observations bind the routed state and viewport", () => {
  const fixture = makeFixture();
  const round = fixture.reviews.rounds[0];
  const fresh = round.reviews.find((item) => item.perspective === "fresh-eyes");
  fresh.result.observations[0].state = "success";
  attachReviewReceipt(fixture.root, fresh, round.round);
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must match the supplied capture's route coverage/);
});

test("Fresh Eyes rejects metadata-templated prose without concrete visual substance", () => {
  const fixture = makeFixture();
  const round = fixture.reviews.rounds[0];
  const fresh = round.reviews.find((item) => item.perspective === "fresh-eyes");
  fresh.result.first_impression = "The purpose and primary action are immediately clear.";
  for (const answer of Object.values(fresh.result.answers))
    answer.text = "The current rendered evidence is clear and consistent for this answer.";
  for (const observation of fresh.result.observations)
    observation.observation = `The ${observation.state} state at the ${observation.viewport} viewport shows ${observation.coverage_id} with clear purpose, focus, and consistency.`;
  attachReviewReceipt(fixture.root, fresh, round.round);
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /concrete interface element|directly observed visual property|substantive visual reasoning/
  );
});

test("Fresh Eyes cannot repeat boilerplate across captures", () => {
  const fixture = makeFixture();
  addProductUiSubject(fixture, "billing-detail");
  const round = fixture.reviews.rounds[0];
  const fresh = round.reviews.find((item) => item.perspective === "fresh-eyes");
  const desktopPrimary = fresh.result.observations.filter(
    (item) => item.state === "primary" && item.viewport === "desktop"
  );
  assert.equal(desktopPrimary.length, 2);
  for (const observation of desktopPrimary)
    observation.observation =
      "The primary state at the desktop viewport has a visible heading and primary action.";
  attachReviewReceipt(fixture.root, fresh, round.round);
  rewriteReviewsAndReport(fixture);

  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /must contain visual substance distinct from the observation for capture/
  );
});

test("review receipts bind the exact result and expose non-cryptographic assurance", () => {
  const fixture = makeFixture();
  const review = fixture.reviews.rounds[0].reviews[0];
  review.result.summary = "Caller-edited result after receipt creation.";
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /result_sha256.*must match the exact review record/);
  assert.equal(fixture.report.review_assurance, "workflow-attested-non-cryptographic");
});

test("ID-free Primary output normalizes with a checker-valid receipt", () => {
  const fixture = makeFixture();
  const finalFinding = {
    subject_id: "account-detail",
    region: "save-flow",
    rule: "functional-navigation",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P1",
    status: "open",
    owner: "qa",
    summary: "The post-save destination needs functional verification.",
    remediation: "Exercise the save flow in QA.",
  };
  finalFinding.id = findingId(finalFinding);
  fixture.report.findings = [finalFinding];
  rewriteReportAndHtml(fixture);

  const primary = fixture.reviews.rounds[0].reviews.find(
    (review) => review.perspective === "primary"
  );
  const rawResult = {
    ...primary.result,
    findings: primary.result.findings.map((finding) => {
      const rawFinding = { ...finding };
      delete rawFinding.id;
      return rawFinding;
    }),
  };
  const normalized = normalizePrimaryReviewResult(rawResult, {
    reviewId: primary.review_id,
    mode: fixture.route.mode,
    route: fixture.route,
    captures: fixture.captures,
    input: primary.input,
  });
  assert.equal(
    normalized.findings[0].id,
    reviewFindingId(primary.review_id, normalized.findings[0])
  );
  primary.result = normalized;
  attachReviewReceipt(fixture.root, primary, 1);
  rewriteReviewsAndReport(fixture);

  const receipt = JSON.parse(
    fs.readFileSync(path.join(fixture.root, primary.execution.receipt.path), "utf8")
  );
  assert.equal(Object.hasOwn(receipt, "prompt_profile"), false);
  assert.equal(receipt.result_sha256, digest(Buffer.from(canonicalJson(normalized))));
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("report scores must exactly equal the final Primary scores", () => {
  const fixture = makeFixture();
  fixture.report.scores.hierarchy.rationale = "A different report-only rationale.";
  rewriteBoundReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /final-round Primary scores/);
});

test("reconciliation cannot drop a reviewer finding", () => {
  const fixture = makeFixture();
  const finalFinding = {
    subject_id: "account-detail",
    region: "save-flow",
    rule: "functional-navigation",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P1",
    status: "open",
    owner: "qa",
    summary: "The post-save destination needs functional verification.",
    remediation: "Exercise the save flow in QA.",
  };
  finalFinding.id = findingId(finalFinding);
  fixture.report.findings = [finalFinding];
  rewriteReportAndHtml(fixture);
  fixture.report.reconciliation = [];
  rewriteBoundReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /dropped reviewer finding|orphan final finding/);
});

test("reconciliation cannot hide a reviewer disagreement", () => {
  const fixture = makeFixture();
  const finalFinding = {
    subject_id: "account-detail",
    region: "header-actions",
    rule: "primary-action-hierarchy",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P1",
    status: "open",
    owner: "qa",
    summary: "The action destination needs verification.",
    remediation: "Verify the destination in QA.",
  };
  finalFinding.id = findingId(finalFinding);
  fixture.report.findings = [finalFinding];
  rewriteReportAndHtml(fixture);
  const row = fixture.report.reconciliation[0];
  const fresh = fixture.reviews.rounds[0].reviews.find((item) => item.perspective === "fresh-eyes");
  const freshFinding = {
    subject_id: "account-detail",
    region: "header-actions",
    rule: "primary-action-hierarchy",
    coverage_ids: ["ui-primary"],
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P0",
    owner: "design-critique",
    basis: "craft",
    confidence: "medium",
    summary: "The action appears visually lost.",
    impact: "A first-time user may miss the main action.",
    remediation: "Restore clear action hierarchy.",
  };
  freshFinding.id = reviewFindingId(fresh.review_id, freshFinding);
  fresh.result.findings.push(freshFinding);
  row.source_finding_refs.push({ review_id: fresh.review_id, finding_id: freshFinding.id });
  row.id = reconciliationId(row);
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /must preserve reviewer agreement as disputed/);
});

test("reconciliation forbids lowering a source reviewer severity", () => {
  const fixture = makeFixture();
  const finalFinding = {
    subject_id: "account-detail",
    region: "header-actions",
    rule: "primary-action-hierarchy",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P2",
    status: "open",
    owner: "design-critique",
    summary: "The primary action is visually subordinate.",
    remediation: "Restore clear action hierarchy.",
  };
  finalFinding.id = findingId(finalFinding);
  fixture.report.outcome = "failed";
  fixture.report.reason = "A reviewer blocker remains unresolved.";
  fixture.report.top_issue = finalFinding.summary;
  fixture.report.findings = [finalFinding];
  rewriteReportAndHtml(fixture);
  const round = fixture.reviews.rounds[0];
  const primary = round.reviews.find((item) => item.perspective === "primary");
  primary.result.findings[0].priority = "P1";
  attachReviewReceipt(fixture.root, primary, round.round);
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /cannot lower reviewer priority below P1/);
});

test("severity escalation requires new decision evidence and rationale", () => {
  const fixture = makeFixture();
  const finalFinding = {
    subject_id: "account-detail",
    region: "header-actions",
    rule: "primary-action-hierarchy",
    evidence_ids: [fixture.captures.captures[0].id],
    priority: "P1",
    status: "open",
    owner: "design-critique",
    summary: "The primary action is visually subordinate.",
    remediation: "Restore clear action hierarchy.",
  };
  finalFinding.id = findingId(finalFinding);
  fixture.report.outcome = "failed";
  fixture.report.top_issue = finalFinding.summary;
  fixture.report.findings = [finalFinding];
  rewriteReportAndHtml(fixture);
  const round = fixture.reviews.rounds[0];
  const primary = round.reviews.find((item) => item.perspective === "primary");
  primary.result.findings[0].priority = "P2";
  attachReviewReceipt(fixture.root, primary, round.round);
  rewriteReviewsAndReport(fixture);
  const missingDecision = check(fixture);
  assert.equal(missingDecision.ok, false);
  assert.match(
    JSON.stringify(missingDecision.issues),
    /severity escalation requires new decision evidence/
  );

  const row = fixture.report.reconciliation[0];
  row.decision_evidence_ids = [fixture.captures.captures[0].id];
  row.rationale = "The same screenshot is not new evidence for a blocking escalation.";
  rewriteReviewsAndReport(fixture);
  const reusedDecision = check(fixture);
  assert.equal(reusedDecision.ok, false);
  assert.match(JSON.stringify(reusedDecision.issues), /requires new decision evidence/);

  const sourceCapture = fixture.captures.captures[0];
  const duplicateCapture = {
    ...sourceCapture,
    id: `${sourceCapture.id}-decision-copy`,
    active: false,
  };
  fixture.captures.captures.push(duplicateCapture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  row.decision_evidence_ids = [duplicateCapture.id];
  row.rationale = "A copied screenshot ID is not genuinely new escalation evidence.";
  finalFinding.evidence_ids = [sourceCapture.id, duplicateCapture.id];
  finalFinding.id = findingId(finalFinding);
  row.final_finding_id = finalFinding.id;
  rewriteReviewsAndReport(fixture);
  const copiedDecision = check(fixture);
  assert.equal(copiedDecision.ok, false);
  assert.match(JSON.stringify(copiedDecision.issues), /requires new decision evidence/);

  fixture.captures.captures.pop();
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  const decisionEvidence = fixture.captures.evidence[0].id;
  row.decision_evidence_ids = [decisionEvidence];
  row.rationale = "The normalized accessibility evidence raises the user impact to blocking.";
  finalFinding.evidence_ids = [sourceCapture.id, decisionEvidence];
  finalFinding.id = findingId(finalFinding);
  row.final_finding_id = finalFinding.id;
  rewriteReviewsAndReport(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("human report must disclose workflow-attested non-cryptographic assurance", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs
      .readFileSync(htmlPath, "utf8")
      .replace("data-dc-review-assurance", "data-hidden-review-assurance")
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /visible reviewer assurance/);
});

test("human report metadata binds the exact reviews manifest", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  const boundHash = `sha256:${fixture.report.reviews.sha256}`;
  fs.writeFileSync(
    htmlPath,
    fs.readFileSync(htmlPath, "utf8").replace(boundHash, `sha256:${"0".repeat(64)}`)
  );
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(
    JSON.stringify(result.issues),
    /metadata evidence must bind the exact reviews manifest/
  );
});

test("accepts localized cross-state pixel changes in trusted native captures", () => {
  const fixture = makeFixture();
  const desktop = fixture.captures.captures.find((item) => item.coverage_id === "ui-primary");
  // A thin full-width highlight changes several tiles but less than 0.5% on average.
  addRequiredStateCapture(
    fixture,
    "success",
    validPng(desktop.width, desktop.height, 0, 0, 50, desktop.width * 2)
  );
  const result = check(fixture);
  assert.equal(
    result.issues.some((issue) => /materially different decoded pixels/.test(issue.message)),
    false,
    JSON.stringify(result.issues)
  );
});

test("accepts a thin native keyboard focus ring that coarse viewport tiles miss", () => {
  const fixture = makeFixture();
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
  const result = check(fixture);
  assert.equal(
    result.issues.some((issue) => /materially different decoded pixels/.test(issue.message)),
    false,
    JSON.stringify(result.issues)
  );
});

for (const [name, pixels, rejected] of [
  ["visible-ring", validPng(1440, 1000, 0, 0, null, 1, true), false],
  ["edge-beacons", validPng(1440, 1000, 0, 0, null, 1, "focus-edge-beacons"), true],
  ["unchanged-pixels", validPng(1440, 1000), true],
  ["unrelated-material-change", validPng(1440, 1000, 0, 0, 50, 1440 * 400), true],
]) {
  test(`native file-label pixel proof preserves focused-band support: ${name}`, () => {
    const fixture = makeFixture();
    fixture.nativeFocusProof = "file-label";
    addRequiredStateCapture(fixture, "keyboard", pixels);
    assert.equal(
      check(fixture).issues.some((issue) =>
        /materially different decoded pixels/.test(issue.message)
      ),
      rejected
    );
  });
}

test("a legacy producer cannot claim native file-label focus support", () => {
  const fixture = makeFixture();
  fixture.nativeFocusProof = "file-label";
  fixture.producerVersionByCapture = { "capture-ui-keyboard": "1.14.40" };
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
  assert.ok(check(fixture).issues.some((issue) => /file-label focus requires/.test(issue.message)));
});

test("native file-label focus rejects a singleton tablet capture without its own baseline", () => {
  const fixture = makeFixture();
  fixture.nativeFocusProof = "file-label";
  fixture.fileLabelBaseline = "missing";
  fixture.route.coverage.find((row) => row.id === "ui-keyboard").viewport = "tablet";
  addRequiredStateCapture(fixture, "keyboard", validPng(768, 1024));
  assert.ok(
    check(fixture).issues.some((issue) => /native file label.*baseline/.test(issue.message))
  );
});

test("native file-label focused scenarios may share their valid indicator pixels", () => {
  const fixture = makeFixture();
  fixture.nativeFocusProof = "file-label";
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
  fixture.route.scenarios = [
    {
      id: "alternate",
      subject_id: "account-detail",
      description: "Another populated data variant",
    },
  ];
  fixture.route.coverage.push({
    ...fixture.route.coverage.find((row) => row.id === "ui-keyboard"),
    id: "ui-keyboard-alternate",
    scenario_id: "alternate",
  });
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const bytes = validPng(1440, 1000, 40, 0, null, 1, true);
  const capture = {
    ...fixture.captures.captures.find((row) => row.coverage_id === "ui-keyboard"),
    id: "capture-ui-keyboard-alternate",
    coverage_id: "ui-keyboard-alternate",
    ...write(fixture.root, "evidence/files/keyboard-alternate.png", bytes),
    pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
  };
  fixture.captures.captures.push(capture);
  fixture.captures.evidence.push(
    auditEvidenceFile(fixture.root, "alternate-a11y", "accessibility-tree", [capture], 2),
    auditEvidenceFile(fixture.root, "alternate-dom", "dom-audit", [capture], 2)
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.coverage = { required: 4, captured: 4, percent: 100 };
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      fixture.root,
      key,
      fixture.route.mode,
      fixture.route.coverage,
      fixture.captures.captures,
      fixture.captures.evidence
    );
  rewriteReportAndHtml(fixture);
  const fresh = fixture.reviews.rounds[0].reviews.find((row) => row.perspective === "fresh-eyes");
  fresh.result.observations.find((row) => row.capture_id === "capture-ui-keyboard").observation =
    "The keyboard state at the desktop viewport shows a thin mint rectangle around the upload control at the upper left of the dark blue header; the wide white card remains centered below.";
  fresh.result.observations.find(
    (row) => row.capture_id === "capture-ui-keyboard-alternate"
  ).observation =
    "The keyboard state at the desktop viewport has a purple header that changes the populated variant's background while the mint upload outline keeps its size and placement; the white card and pale sidebar retain their alignment.";
  attachReviewReceipt(fixture.root, fresh, 1);
  rewriteReviewsAndReport(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

test("native keyboard focus accepts visible rings in two-pixel bands with empty grid cells", () => {
  const fixture = makeFixture();
  fixture.nativeFocusProof = "thin-bands";
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    false
  );
});

test("native keyboard focus rejects eight edge beacon pixels inside genuine indicator bands", () => {
  const fixture = makeFixture();
  addRequiredStateCapture(
    fixture,
    "keyboard",
    validPng(1440, 1000, 0, 0, null, 1, "focus-edge-beacons")
  );
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    true
  );
});

test("native keyboard focus does not excuse unrelated corner noise", () => {
  const fixture = makeFixture();
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, 50, 100));
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    true
  );
});

test("native keyboard focus rejects nearby changes outside the focused control", () => {
  const fixture = makeFixture();
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, "nearby-noise"));
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    true
  );
});

test("native keyboard focus rejects an interior pixel beacon", () => {
  const fixture = makeFixture();
  addRequiredStateCapture(
    fixture,
    "keyboard",
    validPng(1440, 1000, 0, 0, null, 1, "interior-noise")
  );
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    true
  );
});

test("thin focus changes require both focused assertions and native keyboard input", () => {
  for (const proof of [false, "no-tab", "no-geometry"]) {
    const fixture = makeFixture();
    fixture.nativeFocusProof = proof;
    addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
    assert.equal(
      check(fixture).issues.some((issue) =>
        /materially different decoded pixels/.test(issue.message)
      ),
      true
    );
  }
});

test("native keyboard focus cannot distinguish identical decoded screenshots", () => {
  const fixture = makeFixture();
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000));
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    true
  );
});

function noninteractiveNativeFixture() {
  const fixture = nativeAuditFixture();
  const scope = {
    kind: "noninteractive-change",
    reason:
      "The changed submission loading body contains skeleton rows only; the shared navigation control is unchanged.",
  };
  for (const row of fixture.route.coverage.filter((item) => item.required)) {
    row.native_controls = [];
    row.native_scope = scope;
  }
  const rawPath = "evidence/native-raw.json";
  const raw = JSON.parse(fs.readFileSync(path.join(fixture.root, rawPath), "utf8"));
  raw.observations.controls = [];
  raw.observations.native_scope = scope;
  const bytes = Buffer.from(JSON.stringify(raw));
  const rawFile = write(fixture.root, rawPath, bytes);
  const audit = normalizeAuditBytes(bytes, rawFile);
  const evidence = fixture.captures.evidence[0];
  evidence.sha256 = write(fixture.root, evidence.path, JSON.stringify(audit)).sha256;
  return fixture;
}

test("accepts capture-bound native noninteractive scope without name or target passes", () => {
  const fixture = noninteractiveNativeFixture();
  bindNativeFixture(fixture);
  const result = check(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
});

test("native noninteractive scope must match frozen coverage and cannot weaken web evidence", () => {
  for (const [mutate, expected] of [
    [
      (fixture) => {
        delete fixture.route.coverage[0].native_scope;
      },
      /native scope declared/,
    ],
    [
      (fixture) => {
        fixture.route.coverage[0].native_scope = {
          kind: "noninteractive-change",
          reason:
            "The read-only result contains a changed status message and no changed interactive controls.",
        };
      },
      /native scope declared/,
    ],
    [
      (fixture) => {
        delete fixture.route.coverage[0].native_controls;
      },
      /native controls/,
    ],
    [
      (fixture) => {
        fixture.route.subjects[0].platform = "web";
      },
      /requires a mobile product-ui|requires a schema-2 mobile/,
    ],
    [
      (fixture) => {
        const evidence = fixture.captures.evidence[0];
        const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path), "utf8"));
        audit.checks.names = true;
        audit.checks.touch_targets = true;
        evidence.sha256 = write(fixture.root, evidence.path, JSON.stringify(audit)).sha256;
      },
      /deterministic normalization/,
    ],
  ]) {
    const fixture = noninteractiveNativeFixture();
    mutate(fixture);
    bindNativeFixture(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), expected);
  }
});

test("trusted captures bind pending request evidence and reject it on non-loading states", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  const manifest = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  const ledgerPath = manifest.raw_evidence.network_ledger.path;
  const ledger = JSON.parse(fs.readFileSync(path.join(fixture.root, ledgerPath), "utf8"));
  ledger.requests.push({ ...ledger.requests[0], sequence: 2, resource_type: "Fetch" });
  ledger.pending_at_capture = [2];
  const networkBinding = write(fixture.root, ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  manifest.raw_evidence.network_ledger = networkBinding;
  manifest.observation.network.request_count = ledger.requests.length;
  manifest.observation.network.pending_at_capture = [2];
  manifest.observation.network.ledger_sha256 = networkBinding.sha256;
  capture.observation = write(
    fixture.root,
    capture.observation.path,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /only permitted for loading captures/);
});

function appendLoadingVariant(fixture, id, bytes, proof = "pending-button") {
  fixture.route.scenarios ||= [];
  fixture.route.scenarios.push({
    id,
    subject_id: "account-detail",
    description: `Loading task variant ${id} on the same account page`,
  });
  fixture.route.coverage.push({
    ...fixture.route.coverage.find((row) => row.id === "ui-loading"),
    id: `ui-loading-${id}`,
    scenario_id: id,
  });
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  const capture = {
    ...fixture.captures.captures.find((row) => row.coverage_id === "ui-loading"),
    id: `capture-loading-${id}`,
    coverage_id: `ui-loading-${id}`,
    ...write(fixture.root, `evidence/files/loading-${id}.png`, bytes),
    pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
  };
  fixture.captures.captures.push(capture);
  fixture.nativeStateProofByCapture ||= {};
  fixture.nativeStateProofByCapture[capture.id] = proof;
  fixture.captures.evidence.push(
    auditEvidenceFile(fixture.root, `${id}-a11y`, "accessibility-tree", [capture], 2),
    auditEvidenceFile(fixture.root, `${id}-dom`, "dom-audit", [capture], 2)
  );
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  const required = fixture.route.coverage.filter((row) => row.required).length;
  fixture.report.coverage = { required, captured: required, percent: 100 };
  rewriteReportAndHtml(fixture);
}

test("loading task comparisons are independent of which busy assertion comes first", () => {
  const fixture = makeFixture();
  fixture.nativeStateProof = "pending-idle-loader";
  addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, "pending-idle"));
  appendLoadingVariant(fixture, "busy", validPng(1440, 1000, 20, 0, null, 1, "pending-busy"));
  const distanceIssues = () =>
    check(fixture).issues.filter((issue) =>
      /materially different decoded pixels/.test(issue.message)
    );
  assert.equal(distanceIssues().length, 0);
  fixture.captures.captures.reverse();
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.equal(distanceIssues().length, 0);
});

test("focus comparison stops before exhausting the remaining native decode budget", () => {
  const Module = require("node:module");
  const file = path.resolve(__dirname, "../scripts/design-critique-check.js");
  const isolated = new Module(file, module);
  isolated.filename = file;
  isolated.paths = Module._nodeModulePaths(path.dirname(file));
  // Isolate the actual comparison and real bounded cache; this does not certify
  // provenance, which remains covered by full checker/native browser tests.
  isolated._compile(
    fs.readFileSync(file, "utf8") +
      `
    module.exports.focusWithCache = (root, left, right, observations, nativeRegions) => {
      const prior = activeReadCache;
      activeReadCache = { files: new Map(), bytes: 0, nativeRegions };
      try { return hasNativeFocusPixelChange(root, left, right, observations); }
      finally { activeReadCache = prior; }
    };`,
    file
  );
  const fixture = makeFixture();
  const before = write(fixture.root, "evidence/files/budget-before.png", validPng(1440, 1000));
  const after = write(
    fixture.root,
    "evidence/files/budget-after.png",
    validPng(1440, 1000, 0, 0, null, 1, true)
  );
  const side = (id, state, record) => ({
    capture: { id, width: 1440, height: 1000, full_page: false, ...record },
    coverage: { state },
  });
  const left = side("before", "primary", before),
    right = side("after", "keyboard", after);
  const locator = { by: "id", value: "save" };
  const bands = [
    { x: 5, y: 5, width: 70, height: 3 },
    { x: 5, y: 37, width: 70, height: 3 },
    { x: 5, y: 8, width: 3, height: 29 },
    { x: 72, y: 8, width: 3, height: 29 },
  ];
  const observation = {
    assertion: {
      before_capture: [{ kind: "tab", count: 1 }],
      all: [
        { locator, expect: { kind: "visible" } },
        { locator, expect: { kind: "focused" } },
      ],
    },
    manifest: {
      page: {
        css_viewport: { width: 1440, height: 1000 },
        state_assertion: {
          visibility: {
            checks: [{ label: "state assertion clause 1", focus_indicator_regions: bands }],
          },
        },
      },
    },
  };
  const cache = createNativeRegionCache({ maxRegions: 4, maxDecodedPixels: 1440 * 1000 * 4 });
  assert.equal(
    isolated.exports.focusWithCache(
      fixture.root,
      left,
      right,
      new Map([
        ["before", observation],
        ["after", observation],
      ]),
      cache
    ),
    true
  );
  assert.equal(cache.failure, null, "sufficient proof must not spend the next decode");
});

test("native region cache reuses verified metrics and fails closed at both work limits", (t) => {
  const bytes = validPng(1440, 1000, 20, 0, null, 1, "pending-idle");
  const file = { path: "verified.png", sha256: digest(bytes), bytes };
  const region = { x: 390, y: 324, width: 120, height: 36 };
  const originalInflate = zlib.inflateSync;
  let decodes = 0;
  t.mock.method(zlib, "inflateSync", (...args) => {
    decodes++;
    return originalInflate(...args);
  });
  const cache = createNativeRegionCache({ maxRegions: 2, maxDecodedPixels: 1440 * 1000 });
  const first = cache.inspect(file, region);
  assert.equal(cache.inspect(file, { ...region }), first);
  assert.equal(decodes, 1);
  assert.throws(() => cache.inspect({ ...file, path: "second-verified.png" }, region), {
    code: "PM_NATIVE_REGION_BUDGET",
  });
  assert.match(cache.failure, /work budget/);
  assert.equal(decodes, 1, "overflow must fail before another decode");
  assert.equal(
    cache.inspect(file, region),
    first,
    "already verified data remains reusable after failure"
  );
  const regionLimit = createNativeRegionCache({ maxRegions: 1, maxDecodedPixels: 1440 * 1000 * 3 });
  regionLimit.inspect(file, region);
  assert.throws(() => regionLimit.inspect(file, { ...region, x: 389 }), {
    code: "PM_NATIVE_REGION_BUDGET",
  });
  assert.equal(decodes, 2);
  t.mock.restoreAll();
});

test("many invalid loading scenarios keep native regional decoding linear", (t) => {
  const fixture = makeFixture();
  fixture.nativeStateProof = "pending-button";
  addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, "pending-idle"));
  for (let index = 0; index < 12; index++)
    appendLoadingVariant(
      fixture,
      `task-${index}`,
      validPng(1440, 1000, 20, 0, 40 + index, 1, "pending-idle")
    );
  const originalInflate = zlib.inflateSync;
  let decodes = 0;
  t.mock.method(zlib, "inflateSync", (...args) => {
    decodes++;
    return originalInflate(...args);
  });
  const result = check(fixture);
  t.mock.restoreAll();
  assert.equal(result.ok, false, "marker-only scenario differences must remain invalid");
  t.diagnostic(
    `Regional work: ${decodes} full PNG decodes for ${fixture.captures.captures.length} captures`
  );
  assert.ok(
    decodes <= fixture.captures.captures.length * 8,
    `Repeated scenario comparisons decoded full PNGs ${decodes} times for ${fixture.captures.captures.length} captures`
  );
});

test("minimum native pending button rejects a four-pixel beacon crossing grid boundaries", () => {
  const fixture = makeFixture();
  fixture.nativeStateProof = "pending-minimum";
  addRequiredStateCapture(
    fixture,
    "boundary",
    validPng(1440, 1000, 20, 0, null, 1, "pending-idle")
  );
  addRequiredStateCapture(
    fixture,
    "loading",
    validPng(1440, 1000, 20, 0, null, 1, "pending-four-pixel")
  );
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    true
  );
});

test("minimum native pending button accepts a real control change", () => {
  const fixture = makeFixture();
  fixture.nativeStateProof = "pending-minimum";
  addRequiredStateCapture(
    fixture,
    "boundary",
    validPng(1440, 1000, 20, 0, null, 1, "pending-idle")
  );
  addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, "pending-busy"));
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    false
  );
});

test("native pending button comparison accepts meaningful change inside the measured control", () => {
  const fixture = makeFixture();
  fixture.nativeStateProof = "pending-button";
  addRequiredStateCapture(
    fixture,
    "boundary",
    validPng(1440, 1000, 20, 0, null, 1, "pending-idle")
  );
  addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, "pending-busy"));
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    false
  );
});

test("native busy group accepts a real change inside its named contained button", () => {
  const fixture = centeredPendingFixture("pending-group-button");
  const result = check(fixture);
  assert.deepEqual(result, { ok: true, issues: [] });
});

test("native busy group comparison is independent of capture order", () => {
  const fixture = centeredPendingFixture("pending-group-button");
  fixture.captures.captures.reverse();
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

for (const [proof, pixels] of [
  ["missing-group", "pending-busy"],
  ["foreign-group", "pending-busy"],
  ["plain-group", "pending-busy"],
  ["plain-button", "pending-busy"],
  ["missing-button", "pending-busy"],
  ["unnamed-button", "pending-busy"],
  ["unnamed-group", "pending-busy"],
  ["wrong-group-role", "pending-busy"],
  ["no-group-geometry", "pending-busy"],
  ["outside-button", "pending-busy"],
  ["moved-group", "pending-busy"],
  ["moved-button", "pending-busy"],
  ["no-busy", "pending-busy"],
  ["button", "pending-idle"],
  ["button", "pending-beacon"],
  ["button", "pending-four-pixel"],
  ["button", "pending-group-noise"],
]) {
  test(`native busy group rejects unbound or immaterial proof: ${proof}/${pixels}`, () => {
    const fixture = centeredPendingFixture(`pending-group-${proof}`, pixels);
    assert.match(JSON.stringify(check(fixture).issues), /materially different decoded pixels/);
  });
}

test("native wide pending button accepts a localized spinner below the regional average floor", () => {
  const fixture = makeFixture();
  fixture.nativeStateProof = "pending-wide-localized";
  const idle = validPng(1440, 1000, 20, 0, null, 1, "pending-wide-localized-idle");
  const busy = validPng(1440, 1000, 20, 0, null, 1, "pending-wide-localized-busy");
  const region = { x: 390, y: 324, width: 341, height: 45 };
  const difference = visualDifference(
    inspectPngVisualBytes(idle, region),
    inspectPngVisualBytes(busy, region)
  );
  assert.ok(difference.distance < PRODUCT_UI_VISUAL_THRESHOLDS.minVisualDistance);
  assert.ok(difference.changedTileRatio >= PRODUCT_UI_VISUAL_THRESHOLDS.minChangedTileRatio);
  addRequiredStateCapture(fixture, "boundary", idle);
  addRequiredStateCapture(fixture, "loading", busy);
  const result = check(fixture);
  assert.deepEqual(result, { ok: true, issues: [] });
});

for (const pixels of ["pending-wide-localized-idle", "pending-wide-localized-beacon"]) {
  test(`native wide pending button rejects ${pixels}`, () => {
    const fixture = makeFixture();
    fixture.nativeStateProof = "pending-wide-localized";
    addRequiredStateCapture(
      fixture,
      "boundary",
      validPng(1440, 1000, 20, 0, null, 1, "pending-wide-localized-idle")
    );
    addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, pixels));
    assert.equal(
      check(fixture).issues.some((issue) =>
        /materially different decoded pixels/.test(issue.message)
      ),
      true
    );
  });
}

test("native pending button accepts intrinsic spinner width growth at an unchanged anchor", () => {
  const fixture = makeFixture();
  fixture.nativeStateProof = "pending-width-growth";
  addRequiredStateCapture(
    fixture,
    "boundary",
    validPng(1440, 1000, 20, 0, null, 1, "pending-idle")
  );
  addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, "pending-busy"));
  assert.equal(
    check(fixture).issues.some((issue) =>
      /materially different decoded pixels/.test(issue.message)
    ),
    false
  );
});

function centeredPendingFixture(proof = "pending-center", pixels = "pending-busy") {
  const fixture = makeFixture();
  fixture.nativeStateProof = proof;
  addRequiredStateCapture(
    fixture,
    "boundary",
    validPng(1440, 1000, 20, 0, null, 1, "pending-idle")
  );
  addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, pixels));
  return fixture;
}

for (const proof of ["pending-center", "pending-center-maximum"]) {
  test(`centered native busy controls accept bounded intrinsic growth: ${proof}`, () => {
    const fixture = centeredPendingFixture(proof);
    assert.deepEqual(
      check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
      []
    );
  });
}

test("centered native busy controls keep comparison independent of capture order", () => {
  const fixture = centeredPendingFixture();
  fixture.captures.captures.reverse();
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.deepEqual(
    check(fixture).issues.filter((issue) => issue.path.startsWith("captures")),
    []
  );
});

for (const [proof, pixels] of [
  ["pending-center-shift", "pending-busy"],
  ["pending-center-vertical", "pending-busy"],
  ["pending-center-height", "pending-busy"],
  ["pending-center-excessive", "pending-busy"],
  ["pending-center-unnamed", "pending-busy"],
  ["pending-center-no-counterpart", "pending-busy"],
  ["pending-center-no-guard", "pending-busy"],
  ["pending-center", "pending-idle"],
  ["pending-center", "pending-four-pixel"],
  ["pending-center", "pending-two-pixel"],
  ["pending-center", "nearby-noise"],
]) {
  test(`centered native busy controls reject ${proof}/${pixels}`, () => {
    const fixture = centeredPendingFixture(proof, pixels);
    assert.ok(check(fixture).issues.some((issue) => issue.path.startsWith("captures")));
  });
}

for (const [proof, pixels] of [
  ["pending-no-guard", "pending-busy"],
  ["pending-no-geometry", "pending-busy"],
  ["pending-no-counterpart", "pending-busy"],
  ["pending-bounds-drift", "pending-busy"],
  ["pending-wide-growth", "pending-busy"],
  ["pending-height-drift", "pending-busy"],
  ["pending-unnamed", "pending-busy"],
  ["pending-tiny", "pending-two-pixel"],
  ["pending-viewport-mismatch", "pending-busy"],
  ["pending-button", "pending-beacon"],
  ["pending-button", "pending-two-pixel"],
  ["pending-button", "pending-idle"],
  ["pending-button", "nearby-noise"],
])
  test(`native pending button comparison rejects ${proof}/${pixels}`, () => {
    const fixture = makeFixture();
    fixture.nativeStateProof = proof;
    addRequiredStateCapture(
      fixture,
      "boundary",
      validPng(1440, 1000, 20, 0, null, 1, "pending-idle")
    );
    addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, pixels));
    assert.equal(
      check(fixture).issues.some((issue) =>
        /materially different decoded pixels/.test(issue.message)
      ),
      true
    );
  });

function sparseEmptyLoadingFixture(
  proof = "sparse-state",
  pixels = "sparse-state-loading",
  emptyPixels = "sparse-state-empty"
) {
  const fixture = makeFixture();
  fixture.nativeStateProof = proof;
  addRequiredStateCapture(fixture, "empty", validPng(1440, 1000, 20, 0, null, 1, emptyPixels));
  addRequiredStateCapture(fixture, "loading", validPng(1440, 1000, 20, 0, null, 1, pixels));
  return fixture;
}

test("native empty/loading comparison rejects changes only between semantic regions", (t) => {
  const fixture = sparseEmptyLoadingFixture(
    "sparse-state",
    "sparse-state-gap",
    "sparse-state-shared"
  );
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  assert.equal(check(fixture).ok, false);
});

for (const [state, loadingPixels, emptyPixels] of [
  ["loading", "sparse-state-empty", "sparse-state-shared"],
  ["empty", "sparse-state-shared", "sparse-state-loading"],
])
  test(`native empty/loading comparison rejects blank ${state} semantic content`, (t) => {
    const fixture = sparseEmptyLoadingFixture("sparse-state", loadingPixels, emptyPixels);
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(check(fixture).ok, false);
  });

for (const proof of ["sparse-state", "sparse-state-progressbar"]) {
  test(`native empty/loading comparison accepts distinct measured content: ${proof}`, (t) => {
    const fixture = sparseEmptyLoadingFixture(proof);
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const pixels = fixture.captures.captures
      .filter((capture) => ["ui-empty", "ui-loading"].includes(capture.coverage_id))
      .map((capture) =>
        inspectPngVisualBytes(fs.readFileSync(path.join(fixture.root, capture.path)))
      );
    assert.ok(
      visualDifference(...pixels).changedTileRatio <
        PRODUCT_UI_VISUAL_THRESHOLDS.minChangedTileRatio
    );
    assert.deepEqual(check(fixture), { ok: true, issues: [] });
  });
}

for (const role of ["heading", "statictext"])
  test(`native empty/loading comparison rejects a shared ${role} state marker`, (t) => {
    const fixture = sparseEmptyLoadingFixture(
      `sparse-state-marker-name-${role}`,
      "sparse-state-shared"
    );
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(check(fixture).ok, false);
  });

test("native empty/loading comparison accepts an empty heading distinct from the state marker", (t) => {
  const fixture = sparseEmptyLoadingFixture("sparse-state-marker-name-distinct");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
});

for (const [name, proof, pixels] of [
  ["missing native bounds", "sparse-state-no-bounds"],
  ["unnamed native content", "sparse-state-unnamed"],
  ["wrong native role", "sparse-state-wrong-role"],
  ["incorrect heading name binding", "sparse-state-bad-name"],
  ["heading shared with loading", "sparse-state-shared-heading"],
  ["heading repeats the loading name", "sparse-state-same-name"],
  ["loading status also asserted on empty", "sparse-state-empty-loader"],
  ["tiny loading geometry", "sparse-state-tiny"],
  ["full-page loading capture", "sparse-state-full-page"],
  ["identical pixels", "sparse-state", "sparse-state-empty"],
  ["single-pixel beacon", "sparse-state", "sparse-state-beacon"],
  ["changes outside semantic content", "sparse-state", "sparse-state-unrelated"],
]) {
  test(`native empty/loading comparison rejects ${name}`, (t) => {
    const fixture = sparseEmptyLoadingFixture(proof, pixels);
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(check(fixture).ok, false);
  });
}

test("native error/empty comparison accepts material content inside the measured alert", () => {
  const fixture = makeFixture();
  fixture.nativeStateProof = true;
  addRequiredStateCapture(fixture, "empty", validPng(1440, 1000, 20));
  addRequiredStateCapture(fixture, "error", validPng(1440, 1000, 20, 0, null, 1, "state-content"));
  const result = check(fixture);
  assert.equal(
    result.issues.some((issue) => /materially different decoded pixels/.test(issue.message)),
    false,
    JSON.stringify(result.issues)
  );
});

for (const [name, proof, pixels] of [
  ["missing semantic guard", null, "state-content"],
  ["missing native bounds", "no-geometry", "state-content"],
  ["alert also asserted on empty", "empty-alert", "state-content"],
  ["equivalent alert role on empty", "empty-alert-alias", "state-content"],
  ["role-text alert also asserted on empty", "empty-alert-text", "state-content"],
  ["role-text-only error region", "error-alert-text", "state-content"],
  ["tiny two-pixel alert", "tiny-region", "two-pixel-beacon"],
  ["unnamed alert", "unnamed", "state-content"],
  ["different viewport geometry", "viewport-mismatch", "state-content"],
  ["single pixel beacon", true, "state-beacon"],
  ["identical pixels", true, false],
  ["unrelated pixel noise", true, "nearby-noise"],
]) {
  test(`native error/empty comparison rejects ${name}`, () => {
    const fixture = makeFixture();
    fixture.nativeStateProof = proof;
    addRequiredStateCapture(fixture, "empty", validPng(1440, 1000, 20));
    addRequiredStateCapture(fixture, "error", validPng(1440, 1000, 20, 0, null, 1, pixels));
    assert.equal(
      check(fixture).issues.some((issue) =>
        /materially different decoded pixels/.test(issue.message)
      ),
      true
    );
  });
}

test("state beacon fixtures contain genuinely different decoded pixels", () => {
  const base = inspectPngVisualBytes(validPng(1440, 1000, 20));
  for (const mode of ["state-beacon", "two-pixel-beacon"]) {
    const beacon = inspectPngVisualBytes(validPng(1440, 1000, 20, 0, null, 1, mode));
    assert.notEqual(beacon.pixelSha256, base.pixelSha256);
  }
});

function sparseLoadingPixels(staticContent = false) {
  const width = 1024,
    height = 600;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const offset = y * (width * 4 + 1) + 1 + x * 4;
      const heading = x >= 50 && x < 280 && y >= 30 && y < 58 && (x - 50) % 16 < 8;
      const indicator = staticContent
        ? x >= 400 && x < 800 && y >= 188 && y < 198 && (x - 400) % 12 < 6
        : x >= 500 &&
          x < 532 &&
          y >= 196 &&
          y < 228 &&
          (x < 503 || x >= 529 || y < 199 || y >= 225);
      const color = heading || indicator ? 32 : 255;
      rows[offset] = rows[offset + 1] = rows[offset + 2] = color;
      rows[offset + 3] = 255;
    }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("tEXt", Buffer.alloc(1024, 65)),
    pngChunk("IDAT", zlib.deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("offline verifier recomputes sparse native loading pixels and rejects changed regional evidence", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  fixture.nativeStateProof = "sparse-loading";
  const bytes = sparseLoadingPixels();
  assert.ok(inspectPngVisualBytes(bytes).meaningfulPixelRatio < 0.01);
  addRequiredStateCapture(fixture, "loading", bytes);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
  const capture = fixture.captures.captures.find((item) => item.coverage_id === "ui-loading");
  const original = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  for (const mutate of [
    (m) => {
      m.capture.visual_metrics.loading_content.nodes[1].region.width++;
    },
    (m) => {
      m.capture.visual_metrics.loading_content.nodes[1].visual_metrics.meaningful_pixel_ratio = 1;
    },
    (m) => {
      m.page.state_assertion.visibility.checks[1].native_name_present = false;
    },
    (m) => {
      delete m.capture.visual_metrics.loading_content;
    },
    (m) => {
      m.capture.visual_metrics.loading_content.policy = "caller-region";
    },
  ]) {
    const changed = structuredClone(original);
    mutate(changed);
    capture.observation = write(fixture.root, capture.observation.path, JSON.stringify(changed));
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false, "changed native regional evidence must be rejected");
    assert.ok(
      result.issues.some((issue) =>
        /loading|meaningful|visual_metrics/.test(issue.message + issue.path)
      ),
      JSON.stringify(result.issues)
    );
  }
});

function thirdRecoveryDCFixture(
  t,
  {
    checkpointVersion = null,
    expectCurrent = true,
    mutateCheckpoint = null,
    checkpointExpectedOK = true,
    afterBytes = null,
    mutateAfterDomRaw = null,
    finalEvidenceIds = null,
  } = {}
) {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  configureResolvedPrimaryFinding(fixture);
  fixture.report.outcome = "failed";
  fixture.report.reason = "The desktop density still fails the accepted readable layout.";
  fixture.report.top_issue = fixture.report.reason;
  const { git, base, oldCommit } = bindRecoveryDCSource(fixture, t);
  if (checkpointVersion) {
    fixture.producerVersionByCapture = Object.fromEntries(
      fixture.captures.captures.map((capture) => [capture.id, checkpointVersion])
    );
    refreshTrustedCaptureObservations(fixture);
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
  }
  if (mutateCheckpoint) {
    mutateCheckpoint(fixture);
    refreshTrustedCaptureObservations(fixture);
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
  }
  // Freeze every predecessor binding; its result and human artifact remain untouched.
  const priorCaptures = write(
    fixture.root,
    "history/round-2/captures.json",
    JSON.stringify(fixture.captures)
  );
  const priorReviewsValue = { ...fixture.reviews, captures: priorCaptures };
  const priorReviews = write(
    fixture.root,
    "history/round-2/reviews.json",
    JSON.stringify(priorReviewsValue)
  );
  const priorReportValue = {
    ...fixture.report,
    captures: priorCaptures,
    reviews: priorReviews,
    human_report: { path: "history/round-2/report.html" },
  };
  const priorReport = write(
    fixture.root,
    "history/round-2/report.json",
    JSON.stringify(priorReportValue)
  );
  write(
    fixture.root,
    priorReportValue.human_report.path,
    htmlReport(priorReport, priorCaptures, priorReviews, priorReviewsValue, priorReportValue)
  );
  if (checkpointVersion) {
    const htmlPath = path.join(fixture.root, priorReportValue.human_report.path);
    fs.writeFileSync(
      htmlPath,
      fs
        .readFileSync(htmlPath, "utf8")
        .replace(`"version":"${PLUGIN_VERSION}"`, `"version":"${checkpointVersion}"`)
    );
  }
  const checkpointChecker = checkpointVersion
    ? checkerAtCaptureTimeVersion(checkpointVersion)
    : checkDesignCritique;
  assert.equal(
    checkpointChecker({
      root: fixture.root,
      routePath: fixture.routePath,
      capturesPath: priorCaptures.path,
      reportPath: priorReport.path,
      commit: oldCommit,
      verifyGit: false,
      verifyBrowser: false,
    }).ok,
    checkpointExpectedOK
  );

  const before = fixture.captures.captures.find(
    (capture) => capture.id === "capture-ui-primary-after"
  );
  before.active = false;
  // Advance source identity without relabeling any frozen historical bytes.
  fs.writeFileSync(path.join(fixture.root, "source.txt"), "scoped repair\n");
  git(["add", "source.txt"]);
  git(["commit", "-qm", "scoped repair"]);
  const newCommit = git(["rev-parse", "HEAD"]);
  fixture.route.source.commit = newCommit;
  fixture.route.source.diff_sha256 = digest(
    execFileSync("git", ["diff", "--binary", `${base}...${newCommit}`], { cwd: fixture.root })
  );
  fixture.routePath = "evidence/current/route.json";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.commit = newCommit;
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  fixture.report.commit = newCommit;
  fixture.report.route = fixture.captures.route;
  const bytes = afterBytes || validPng(1440, 1000, 29);
  const decodedAfter = inspectPngVisualBytes(bytes);
  const after = {
    ...before,
    ...write(fixture.root, "evidence/files/ui-primary-r3.png", bytes),
    width: decodedAfter.width,
    height: decodedAfter.height,
    id: "capture-ui-primary-r3",
    round: 3,
    active: true,
    pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
    captured_at: "2026-07-12T01:35:00Z",
  };
  fixture.captures.captures.push(after);
  fixture.captures.evidence.push(
    auditEvidenceFile(
      fixture.root,
      "a11y-r3",
      "accessibility-tree",
      [after],
      2,
      "account-detail",
      newCommit
    ),
    auditEvidenceFile(fixture.root, "dom-r3", "dom-audit", [after], 2, "account-detail", newCommit)
  );
  if (mutateAfterDomRaw)
    rewriteNormalizedAudit(
      fixture,
      fixture.captures.evidence.find((entry) => entry.id === "evidence-dom-r3"),
      mutateAfterDomRaw
    );
  let marker = 40;
  for (const capture of [...fixture.captures.captures].filter(
    (item) => item.active && item.round < 3
  )) {
    capture.active = false;
    const freshBytes = validPng(capture.width, capture.height, marker++);
    const fresh = {
      ...capture,
      ...write(fixture.root, `evidence/files/${capture.id}-r3.png`, freshBytes),
      id: `${capture.id}-r3`,
      round: 3,
      active: true,
      pixel_sha256: inspectPngVisualBytes(freshBytes).pixelSha256,
      captured_at: "2026-07-12T01:35:00Z",
    };
    fixture.captures.captures.push(fresh);
    fixture.captures.evidence.push(
      auditEvidenceFile(
        fixture.root,
        `a11y-${fresh.id}`,
        "accessibility-tree",
        [fresh],
        2,
        "account-detail",
        newCommit
      ),
      auditEvidenceFile(
        fixture.root,
        `dom-${fresh.id}`,
        "dom-audit",
        [fresh],
        2,
        "account-detail",
        newCommit
      )
    );
  }
  for (const capture of fixture.captures.captures.filter((item) => item.active))
    attachTrustedCaptureObservation(
      fixture.root,
      fixture.route,
      fixture.captures.route,
      capture,
      fixture.captures.evidence
    );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.rounds = 3;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.outcome = "failed";
  fixture.report.reason =
    "An unresolved layout issue remains after the changed density correction.";
  fixture.report.top_issue = fixture.report.reason;
  // Keep original findings and final scores separate from the fresh third-round reviews.
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      fixture.root,
      key,
      fixture.route.mode,
      fixture.route.coverage,
      fixture.captures.captures,
      fixture.captures.evidence
    );
  const retainedFiles = new Map();
  for (const round of priorReviewsValue.rounds)
    for (const review of round.reviews)
      for (const item of [
        review.execution.receipt,
        review.input.context_source,
        review.input.capture_manifest,
        review.input.prior_findings_source,
      ].filter(Boolean))
        retainedFiles.set(item.path, fs.readFileSync(path.join(fixture.root, item.path)));
  const rebuilt = makeReviews(
    fixture.root,
    fixture.route,
    fixture.captures,
    fixture.report.scores,
    3,
    fixture.routePath
  );
  for (const [file, bytes] of retainedFiles) write(fixture.root, file, bytes);
  rebuilt.route = binding(fixture.root, fixture.routePath);
  rebuilt.captures = fixture.report.captures;
  rebuilt.recovery_policy = "scoped-diagnosis-v1";
  rebuilt.rounds.splice(0, 2, ...structuredClone(priorReviewsValue.rounds));
  rebuilt.rounds[2].previous_report = priorReport;
  rebuilt.rounds[2].recovery = {
    classification: "product-defect",
    observed: "Desktop cards still obscure the primary action.",
    cause: "Repeated spacing adjustments did not repair grouping.",
    change: "Group card sections using the existing layout primitive.",
    next_check: "Fresh desktop and narrow captures plus two independent reviews.",
    evidence_ids: [before.id],
    scope_assessment: "within-approved-scope",
  };
  fixture.reviews = rebuilt;
  const finalFinding = {
    ...priorReportValue.findings[0],
    after_capture_id: after.id,
    evidence_ids: finalEvidenceIds
      ? finalEvidenceIds(priorReportValue.findings[0].before_capture_id, after.id)
      : [priorReportValue.findings[0].before_capture_id, after.id],
  };
  finalFinding.id = findingId(finalFinding);
  fixture.report.findings = [finalFinding];
  fixture.report.reconciliation = priorReportValue.reconciliation.map((row) => {
    const changed = {
      ...row,
      final_finding_id: finalFinding.id,
      decision_evidence_ids: finalEvidenceIds
        ? finalFinding.evidence_ids.filter(
            (id) =>
              !priorReviewsValue.rounds[0].reviews[0].result.findings[0].evidence_ids.includes(id)
          )
        : [after.id],
    };
    changed.id = reconciliationId(changed);
    return changed;
  });
  const primary = rebuilt.rounds[2].reviews[0];
  const sourceRef = priorReportValue.reconciliation[0].source_finding_refs[0];
  const sourceFinding = priorReviewsValue.rounds[0].reviews[0].result.findings[0];
  primary.input.prior_finding_refs = [sourceRef];
  primary.input.prior_findings_source = write(
    fixture.root,
    "evidence/review-round-3-prior-findings.json",
    JSON.stringify({
      schema_version: 1,
      run_id: fixture.route.run_id,
      commit: newCommit,
      for_round: 3,
      findings: [{ review_id: sourceRef.review_id, finding: sourceFinding }],
      created_at: "2026-07-12T01:39:00Z",
    })
  );
  const payload = { ...primary.input };
  delete payload.payload_sha256;
  primary.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
  attachReviewReceipt(fixture.root, primary, 3);
  rewriteReviewsAndReport(fixture);
  const successfulRecovery = check(fixture, newCommit, {
    verifyGit: true,
    baseRef: "origin/main",
    baseCommit: base,
  });
  if (expectCurrent)
    assert.equal(successfulRecovery.ok, true, JSON.stringify(successfulRecovery.issues));
  return { fixture, base, newCommit, after, git, successfulRecovery };
}

const OVERFLOW_BEFORE_VIEWPORT = { inner_width: 1440, client_width: 1425, scroll_width: 1432 };
const OVERFLOW_AFTER_VIEWPORT = { inner_width: 1440, client_width: 1425, scroll_width: 1425 };

// The round-1 capture overflows horizontally and is retained by a failed
// checkpoint. The round-3 fix only removes a thin scrollbar, so its decoded
// pixels change far below the material whole-viewport floor.
function horizontalOverflowRecoveryFixture(
  t,
  {
    overflowCaptureId = "capture-ui-primary",
    beforeViewport = OVERFLOW_BEFORE_VIEWPORT,
    mutateBeforeDomRaw = null,
    afterViewport = OVERFLOW_AFTER_VIEWPORT,
    afterBytes = validPng(1440, 1000, 0, 0, 1, 200),
    finalEvidenceIds = (beforeId, afterId) => [
      beforeId,
      `evidence-dom-${beforeId}`,
      afterId,
      "evidence-dom-r3",
    ],
    expectCurrent = true,
  } = {}
) {
  // A frozen checkpoint with a failing inactive audit cannot itself pass.
  const beforeAuditFails =
    beforeViewport.scroll_width > beforeViewport.client_width || mutateBeforeDomRaw !== null;
  return thirdRecoveryDCFixture(t, {
    expectCurrent,
    checkpointExpectedOK: !beforeAuditFails,
    mutateCheckpoint(checkpoint) {
      checkpoint.report.outcome = "failed";
      checkpoint.report.reason = "The page scrolls sideways at the tablet viewport.";
      checkpoint.report.top_issue = checkpoint.report.reason;
      const entry = checkpoint.captures.evidence.find(
        (item) => item.id === `evidence-dom-${overflowCaptureId}`
      );
      rewriteNormalizedAudit(checkpoint, entry, (raw) => {
        raw.observations.viewport = { ...beforeViewport };
        if (mutateBeforeDomRaw) mutateBeforeDomRaw(raw);
      });
    },
    afterBytes,
    mutateAfterDomRaw(raw) {
      raw.observations.viewport = { ...afterViewport };
    },
    finalEvidenceIds,
  });
}

function checkOverflowRecovery(context) {
  return check(context.fixture, context.newCommit, {
    verifyGit: true,
    baseRef: "origin/main",
    baseCommit: context.base,
  });
}

function assertOverflowProofRejected(context) {
  const result = checkOverflowRecovery(context);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /decoded pixels must differ materially/);
  return result;
}

test("horizontal-overflow geometry proves a resolved P1 below the material pixel floor", (t) => {
  const context = horizontalOverflowRecoveryFixture(t);
  assert.equal(
    context.successfulRecovery.ok,
    true,
    JSON.stringify(context.successfulRecovery.issues)
  );
  const finding = context.fixture.report.findings[0];
  assert.equal(finding.status, "resolved");
  assert.equal(finding.before_capture_id, "capture-ui-primary");
  // The decoded change is a thin strip: it cannot pass either pixel floor.
  const difference = visualDifference(
    inspectPngVisualBytes(validPng(1440, 1000)),
    inspectPngVisualBytes(validPng(1440, 1000, 0, 0, 1, 200))
  );
  assert.ok(difference.changedTileRatio <= 1 / 64, JSON.stringify(difference));
});

test("horizontal-overflow proof rejects an after capture that still overflows", (t) => {
  const context = horizontalOverflowRecoveryFixture(t, {
    afterViewport: OVERFLOW_BEFORE_VIEWPORT,
    expectCurrent: false,
  });
  const result = assertOverflowProofRejected(context);
  assert.match(JSON.stringify(result.issues), /requires passing overflow/);
});

test("horizontal-overflow proof rejects a different decoded viewport", (t) => {
  assertOverflowProofRejected(
    horizontalOverflowRecoveryFixture(t, {
      afterBytes: validPng(1440, 999, 0, 0, 1, 200),
      expectCurrent: false,
    })
  );
});

test("horizontal-overflow proof rejects a different client viewport width", (t) => {
  assertOverflowProofRejected(
    horizontalOverflowRecoveryFixture(t, {
      afterViewport: { inner_width: 1440, client_width: 1440, scroll_width: 1440 },
      expectCurrent: false,
    })
  );
});

test("horizontal-overflow proof rejects a non-overflow before audit failure", (t) => {
  assertOverflowProofRejected(
    horizontalOverflowRecoveryFixture(t, {
      beforeViewport: OVERFLOW_AFTER_VIEWPORT,
      mutateBeforeDomRaw(raw) {
        raw.observations.hierarchy.push({
          code: "competing-primary-actions",
          locator: "main#content",
          detail: "Two primary actions compete in the header.",
        });
      },
      expectCurrent: false,
    })
  );
});

test("horizontal-overflow proof rejects a before audit with overflow and another failure", (t) => {
  assertOverflowProofRejected(
    horizontalOverflowRecoveryFixture(t, {
      mutateBeforeDomRaw(raw) {
        raw.observations.hierarchy.push({
          code: "competing-primary-actions",
          locator: "main#content",
          detail: "Two primary actions compete in the header.",
        });
      },
      expectCurrent: false,
    })
  );
});

test("horizontal-overflow proof rejects a before audit without overflow", (t) => {
  assertOverflowProofRejected(
    horizontalOverflowRecoveryFixture(t, {
      beforeViewport: OVERFLOW_AFTER_VIEWPORT,
      expectCurrent: false,
    })
  );
});

test("horizontal-overflow proof rejects an overflow audit of an unrelated capture", (t) => {
  assertOverflowProofRejected(
    horizontalOverflowRecoveryFixture(t, {
      overflowCaptureId: "capture-ui-primary-after",
      finalEvidenceIds: (beforeId, afterId) => [
        beforeId,
        `evidence-dom-${beforeId}`,
        "capture-ui-primary-after",
        "evidence-dom-capture-ui-primary-after",
        afterId,
        "evidence-dom-r3",
      ],
      expectCurrent: false,
    })
  );
});

for (const [name, finalEvidenceIds] of [
  ["before", (beforeId, afterId) => [beforeId, afterId, "evidence-dom-r3"]],
  ["after", (beforeId, afterId) => [beforeId, `evidence-dom-${beforeId}`, afterId]],
]) {
  test(`horizontal-overflow proof requires the finding to cite the ${name} DOM audit`, (t) => {
    assertOverflowProofRejected(
      horizontalOverflowRecoveryFixture(t, { finalEvidenceIds, expectCurrent: false })
    );
  });
}

test("horizontal-overflow proof rejects a forged normalized before audit", (t) => {
  const context = horizontalOverflowRecoveryFixture(t, {
    beforeViewport: OVERFLOW_AFTER_VIEWPORT,
    expectCurrent: false,
  });
  const { fixture } = context;
  const entry = fixture.captures.evidence.find(
    (item) => item.id === "evidence-dom-capture-ui-primary"
  );
  const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, entry.path), "utf8"));
  audit.checks.overflow = false;
  audit.findings.push({
    check: "overflow",
    code: "horizontal-overflow",
    locator: "document.documentElement",
    detail: "scroll width 1432px exceeds client width 1425px.",
  });
  Object.assign(
    entry,
    write(fixture.root, "evidence/files/forged-dom-before.json", JSON.stringify(audit))
  );
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.captures = fixture.reviews.captures;
  rewriteReviewsAndReport(fixture);
  assertOverflowProofRejected(context);
});

test("horizontal-overflow proof keeps the distinct decoded-pixel rule", (t) => {
  assertOverflowProofRejected(
    horizontalOverflowRecoveryFixture(t, {
      afterBytes: validPng(1440, 1000),
      expectCurrent: false,
    })
  );
});

test("recovery retains failed historical visual distance without passing current failures", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    expectCurrent: false,
    checkpointExpectedOK: false,
    mutateCheckpoint(checkpoint) {
      addRequiredStateCapture(
        checkpoint,
        "boundary",
        validPng(1440, 1000, 21, 0, null, 1, "state-beacon")
      );
      checkpoint.report.reason =
        "The retained boundary state is not visibly distinct from the primary state.";
      checkpoint.report.top_issue = checkpoint.report.reason;
    },
  });
  fixture.report.outcome = "passed";
  fixture.report.reason = null;
  fixture.report.top_issue = "No unresolved design issue.";
  rewriteReviewsAndReport(fixture);
  const retained = recoveryDCFiles(fixture.root);
  const options = { verifyGit: true, baseRef: "origin/main", baseCommit: base };
  const recovered = check(fixture, newCommit, options);
  assert.equal(recovered.ok, true, JSON.stringify(recovered.issues));
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);

  const prior = fixture.reviews.rounds[2].previous_report;
  const checkpoint = JSON.parse(fs.readFileSync(path.join(fixture.root, prior.path)));
  const priorCaptures = JSON.parse(
    fs.readFileSync(path.join(fixture.root, checkpoint.captures.path))
  );
  const oldImage = priorCaptures.captures.find((capture) => capture.id === "capture-ui-boundary");
  fs.appendFileSync(path.join(fixture.root, oldImage.path), "tampered");
  assert.equal(
    check(fixture, newCommit, options).ok,
    false,
    "Historical quality failure must not waive image identity."
  );
});

for (const outcome of ["passed", "failed", "blocked"]) {
  test(`current ${outcome} reports cannot waive visual-distance failures with a history flag`, () => {
    const fixture = makeFixture();
    addRequiredStateCapture(
      fixture,
      "boundary",
      validPng(1440, 1000, 0, 0, null, 1, "state-beacon")
    );
    fixture.report.outcome = outcome;
    fixture.report.reason =
      outcome === "passed" ? null : "Current capture state is not visibly distinct.";
    fixture.report.top_issue = fixture.report.reason || "No unresolved design issue.";
    rewriteReviewsAndReport(fixture);
    const result = check(fixture, COMMIT, { frozenPredecessor: true });
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /materially different decoded pixels/);
  });
}

for (const encoding of ["identical", "different-bytes"]) {
  test(`recovery retains historical duplicate image quality (${encoding})`, (t) => {
    const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
      expectCurrent: false,
      checkpointExpectedOK: false,
      mutateCheckpoint(checkpoint) {
        const primary = checkpoint.captures.captures.find(
          (capture) => capture.id === "capture-ui-primary-after"
        );
        const bytes = fs.readFileSync(path.join(checkpoint.root, primary.path));
        const duplicate =
          encoding === "identical"
            ? bytes
            : Buffer.concat([
                bytes.subarray(0, -12),
                pngChunk("tEXt", Buffer.from("Capture\0independent sample")),
                bytes.subarray(-12),
              ]);
        addRequiredStateCapture(checkpoint, "boundary", duplicate);
        if (encoding === "different-bytes") checkpoint.report.outcome = "blocked";
        checkpoint.report.reason = "The historical states have identical decoded pixels.";
        checkpoint.report.top_issue = checkpoint.report.reason;
      },
    });
    fixture.report.outcome = "passed";
    fixture.report.reason = null;
    fixture.report.top_issue = "No unresolved design issue.";
    rewriteReviewsAndReport(fixture);
    const retained = recoveryDCFiles(fixture.root);
    const options = { verifyGit: true, baseRef: "origin/main", baseCommit: base };
    const recovered = check(fixture, newCommit, options);
    assert.equal(recovered.ok, true, JSON.stringify(recovered.issues));
    for (const [file, bytes] of retained)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);

    const prior = fixture.reviews.rounds[2].previous_report;
    const report = JSON.parse(fs.readFileSync(path.join(fixture.root, prior.path)));
    const captures = JSON.parse(fs.readFileSync(path.join(fixture.root, report.captures.path)));
    const historical = captures.captures.find((capture) => capture.id === "capture-ui-boundary");
    fs.appendFileSync(path.join(fixture.root, historical.path), "tampered");
    assert.equal(check(fixture, newCommit, options).ok, false);
  });
}

for (const outcome of ["passed", "failed", "blocked"]) {
  test(`current ${outcome} reports cannot waive duplicate image quality with a caller history flag`, () => {
    const fixture = makeFixture();
    const primary = fixture.captures.captures.find((capture) => capture.active);
    addRequiredStateCapture(
      fixture,
      "boundary",
      fs.readFileSync(path.join(fixture.root, primary.path))
    );
    fixture.report.outcome = outcome;
    fixture.report.reason = outcome === "passed" ? null : "Current states have identical pixels.";
    fixture.report.top_issue = fixture.report.reason || "No unresolved design issue.";
    rewriteReviewsAndReport(fixture);
    const result = check(fixture, COMMIT, { frozenPredecessor: true });
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /distinct capture content hash/);
    assert.match(JSON.stringify(result.issues), /distinct decoded-pixel hash/);
  });
}

test("recovery rejects aliased historical duplicate capture paths", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    expectCurrent: false,
    checkpointExpectedOK: false,
    mutateCheckpoint(checkpoint) {
      const primary = checkpoint.captures.captures.find(
        (capture) => capture.id === "capture-ui-primary-after"
      );
      addRequiredStateCapture(
        checkpoint,
        "boundary",
        fs.readFileSync(path.join(checkpoint.root, primary.path))
      );
      checkpoint.captures.captures.find((capture) => capture.id === "capture-ui-boundary").path =
        primary.path;
      checkpoint.report.reason = "Two historical captures alias one canonical screenshot path.";
      checkpoint.report.top_issue = checkpoint.report.reason;
    },
  });
  fixture.report.outcome = "passed";
  fixture.report.reason = null;
  fixture.report.top_issue = "No unresolved design issue.";
  rewriteReviewsAndReport(fixture);
  const result = check(fixture, newCommit, {
    verifyGit: true,
    baseRef: "origin/main",
    baseCommit: base,
  });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /distinct canonical capture path/);
});

test("recovery retains failed historical native audits without passing current failures", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    expectCurrent: false,
    checkpointExpectedOK: false,
    mutateCheckpoint(checkpoint) {
      checkpoint.report.outcome = "blocked";
      checkpoint.report.reason =
        "The calendar audit rejected its retained keyboard and Today observations.";
      checkpoint.report.top_issue = checkpoint.report.reason;
      for (const kind of ["accessibility-tree", "dom-audit"]) {
        const entry = checkpoint.captures.evidence.find((item) => {
          if (item.kind !== kind) return false;
          const audit = JSON.parse(fs.readFileSync(path.join(checkpoint.root, item.path)));
          return audit.capture_ids.includes("capture-ui-primary-after");
        });
        rewriteNormalizedAudit(checkpoint, entry, (raw) => {
          if (kind === "accessibility-tree")
            raw.observations.controls.push({
              role: "button",
              name: "Calendar day",
              locator: "button#calendar-day",
              disabled: false,
              tab_index: -1,
              document_index: 1,
            });
          else
            raw.observations.consistency.push({
              code: "today-border",
              locator: "button#today",
              detail: "The retained Today border differs from ordinary calendar days.",
            });
        });
      }
    },
  });
  fixture.report.outcome = "passed";
  fixture.report.reason = null;
  fixture.report.top_issue = "No unresolved design issue.";
  rewriteReviewsAndReport(fixture);
  const options = { verifyGit: true, baseRef: "origin/main", baseCommit: base };
  const recovered = check(fixture, newCommit, options);
  assert.equal(recovered.ok, true, JSON.stringify(recovered.issues));

  const retained = recoveryDCFiles(fixture.root);
  const originalCaptures = structuredClone(fixture.captures);
  const originalReviews = structuredClone(fixture.reviews);
  const originalReport = structuredClone(fixture.report);
  const restore = () => {
    for (const [file, bytes] of retained) write(fixture.root, file, bytes);
    fixture.captures = structuredClone(originalCaptures);
    fixture.reviews = structuredClone(originalReviews);
    fixture.report = structuredClone(originalReport);
  };
  for (const outcome of ["passed", "blocked"]) {
    restore();
    const capture = fixture.captures.captures.find((item) => item.active === true);
    const entry = fixture.captures.evidence.find((item) => {
      if (item.kind !== "accessibility-tree") return false;
      return JSON.parse(fs.readFileSync(path.join(fixture.root, item.path))).capture_ids.includes(
        capture.id
      );
    });
    rewriteNormalizedAudit(fixture, entry, (raw) => {
      raw.observations.controls.push({
        role: "button",
        name: "Current unreachable action",
        locator: "button#current-unreachable",
        disabled: false,
        tab_index: -1,
        document_index: 1,
      });
    });
    attachTrustedCaptureObservation(
      fixture.root,
      fixture.route,
      fixture.captures.route,
      capture,
      fixture.captures.evidence
    );
    fixture.report.outcome = outcome;
    if (outcome === "blocked") {
      fixture.report.reason = "A current required native audit fails.";
      fixture.report.top_issue = fixture.report.reason;
    }
    publishRecoveryDC(fixture);
    const current = check(fixture, newCommit, { ...options, frozenPredecessor: true });
    assert.equal(
      current.ok,
      false,
      "A caller flag or nonpassing label must not waive an active audit."
    );
    assert.match(JSON.stringify(current.issues), /requires passing landmarks, names, focus_order/);
  }
  restore();
  const prior = fixture.reviews.rounds[2].previous_report;
  const checkpoint = JSON.parse(fs.readFileSync(path.join(fixture.root, prior.path)));
  const checkpointCaptures = JSON.parse(
    fs.readFileSync(path.join(fixture.root, checkpoint.captures.path))
  );
  const failedEntry = checkpointCaptures.evidence.find((entry) => {
    if (entry.kind !== "accessibility-tree") return false;
    return (
      JSON.parse(fs.readFileSync(path.join(fixture.root, entry.path))).checks.focus_order === false
    );
  });
  const failedAudit = JSON.parse(fs.readFileSync(path.join(fixture.root, failedEntry.path)));
  fs.appendFileSync(path.join(fixture.root, failedAudit.raw.path), "\n ");
  assert.equal(
    check(fixture, newCommit, options).ok,
    false,
    "Historical failure retention must still authenticate raw bytes."
  );
  restore();
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

// Run the real checker with only its package-version dependency set to the
// checkpoint's capture-time release. This proves the synthetic frozen report
// was valid before the upgrade without mutating the production module or API.
function checkerAtCaptureTimeVersion(version) {
  const { createRequire } = require("node:module");
  const { runInThisContext } = require("node:vm");
  const filename = require.resolve("../scripts/design-critique-check");
  const localRequire = createRequire(filename);
  const requireAtVersion = (id) =>
    id === "../plugin.config.json" ? { ...localRequire(id), version } : localRequire(id);
  const isolated = { exports: {} };
  const execute = runInThisContext(
    `(function(require,module,exports,__dirname,__filename){${fs.readFileSync(filename, "utf8").replace(/^#![^\n]*\n/, "")}\n})`,
    { filename }
  );
  execute(requireAtVersion, isolated, isolated.exports, path.dirname(filename), filename);
  return isolated.exports.checkDesignCritique;
}

for (const checkpointVersion of [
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
]) {
  test(`frozen recovery retains original active rows from producer ${checkpointVersion}`, (t) => {
    const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion });
    const retained = recoveryDCFiles(fixture.root);
    const prior = fixture.reviews.rounds[2].previous_report;
    const priorReport = JSON.parse(fs.readFileSync(path.join(fixture.root, prior.path)));
    const priorCaptures = JSON.parse(
      fs.readFileSync(path.join(fixture.root, priorReport.captures.path))
    );
    assert(priorCaptures.captures.some((capture) => capture.active === true));
    assert.equal(priorReport.outcome, "failed");
    assert.deepEqual(
      check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
      { ok: true, issues: [] }
    );
    for (const [file, bytes] of retained)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
    const manifest = priorCaptures.captures.find((capture) => capture.active).observation.path;
    fs.appendFileSync(path.join(fixture.root, manifest), "\n ");
    const changed = check(fixture, newCommit);
    assert.equal(changed.ok, false);
    assert.match(JSON.stringify(changed.issues), /does not match trusted capture manifest bytes/);
  });
}

for (const checkpointVersion of ["1.14.5", "999.0.0"]) {
  test(`frozen recovery rejects unsupported producer ${checkpointVersion}`, (t) => {
    const { successfulRecovery } = thirdRecoveryDCFixture(t, {
      checkpointVersion,
      expectCurrent: false,
    });
    assert.equal(successfulRecovery.ok, false);
    assert.match(JSON.stringify(successfulRecovery.issues), /capture producer/);
  });
}

test("caller history options cannot exempt a current active producer", () => {
  const fixture = makeFixture();
  const capture = fixture.captures.captures[0];
  fixture.producerVersionByCapture = { [capture.id]: "1.14.6" };
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const result = check(fixture, COMMIT, { frozenPredecessor: true });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /capture producer/);
});

test("frozen recovery rejects an unsupported report generator independently of capture producer", (t) => {
  const { fixture, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.6" });
  const prior = JSON.parse(
    fs.readFileSync(path.join(fixture.root, fixture.reviews.rounds[2].previous_report.path))
  );
  const htmlPath = path.join(fixture.root, prior.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs.readFileSync(htmlPath, "utf8").replace('"version":"1.14.6"', '"version":"999.0.0"')
  );
  const result = check(fixture, newCommit);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /metadata generator/);
});

test("caller history options cannot exempt a current report generator", () => {
  const fixture = makeFixture();
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs.readFileSync(htmlPath, "utf8").replace(`"version":"${PLUGIN_VERSION}"`, '"version":"1.14.6"')
  );
  const result = check(fixture, COMMIT, { frozenPredecessor: true });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.issues), /metadata generator/);
});

test("third Design Critique round requires immutable failure history and grounded scoped recovery", (t) => {
  const { fixture, base, newCommit, after } = thirdRecoveryDCFixture(t);
  const savedBlockedReport = structuredClone(fixture.report),
    savedBlockedReviews = structuredClone(fixture.reviews);
  // The actual current report is a genuine unavailable dependency, not a failed
  // layout narrated as a pass. Rebind JSON and human artifact, then run the checker.
  fixture.report.outcome = "blocked";
  fixture.report.reason = "Required independent accessibility collector is unavailable.";
  fixture.report.top_issue = fixture.report.reason;
  fixture.reviews.rounds[2].recovery.classification = "external-dependency";
  fixture.reviews.rounds[2].recovery.scope_assessment = "decision-required";
  rewriteReviewsAndReport(fixture);
  const checkedBlocked = check(fixture, newCommit, {
    verifyGit: true,
    baseRef: "origin/main",
    baseCommit: base,
  });
  assert.equal(checkedBlocked.ok, true, JSON.stringify(checkedBlocked.issues));
  const session = createSession({ slug: "example", sourceDir: fixture.root });
  session.phase = "design-critique";
  session.phase_attempt = 3;
  const blocked = recordResult(
    session,
    dcRunnerResult(session, {
      status: "blocked",
      commit: newCommit,
      evidence: [dcReportEvidence(fixture)],
      blocker: collectorBlocker(),
    })
  );
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.phase_attempt, 3, "blocked persistence does not advance the attempt");
  assert.deepEqual(validateSession(blocked), []);
  const anchor = blocked.evidence["design-critique"].recovery_history[0];
  assert.equal(anchor.attempt, 3);
  assert.equal(anchor.round, 3);
  assert.equal(anchor.outcome, "blocked");
  assert.equal(blocked.evidence["design-critique"].commit, null);
  const resumed = resumeBlocked(blocked, "Accessibility collector restored");
  assert.equal(resumed.phase_attempt, 4);
  assert.deepEqual(resumed.evidence["design-critique"].recovery_history, [anchor]);
  fixture.report = savedBlockedReport;
  fixture.reviews = savedBlockedReviews;
  rewriteReviewsAndReport(fixture);
  for (const variant of [
    "missing",
    "unknown-evidence",
    "material",
    "rewritten-history",
    "replayed-capture",
    "forged-binding",
  ]) {
    const original = structuredClone(fixture.reviews);
    const originalCaptures = structuredClone(fixture.captures);
    if (variant === "missing") delete fixture.reviews.rounds[2].recovery;
    if (variant === "unknown-evidence")
      fixture.reviews.rounds[2].recovery.evidence_ids = [after.id];
    if (variant === "material")
      fixture.reviews.rounds[2].recovery.classification = "scope-risk-change";
    if (variant === "rewritten-history")
      fixture.reviews.rounds[1].reviews[0].result.summary = "Rewritten earlier failure";
    if (variant === "replayed-capture")
      fixture.captures.captures.at(-1).captured_at = "2026-07-12T01:25:00Z";
    if (variant === "forged-binding")
      fixture.reviews.rounds[2].previous_report.sha256 = "f".repeat(64);
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
    fixture.report.captures = fixture.reviews.captures;
    rewriteReviewsAndReport(fixture);
    assert.equal(check(fixture, newCommit).ok, false, variant);
    fixture.reviews = original;
    fixture.captures = originalCaptures;
  }
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.captures = fixture.reviews.captures;
  fixture.report.outcome = "passed";
  fixture.report.reason = null;
  fixture.report.top_issue = "No unresolved design issue.";
  rewriteReviewsAndReport(fixture);
  assert.equal(
    check(fixture, newCommit).ok,
    true,
    JSON.stringify(check(fixture, newCommit).issues)
  );
  assert.equal(
    check(fixture, COMMIT).ok,
    false,
    "a fresh pass cannot attest the predecessor source commit"
  );
});

function freezeRecoveryDCRound(fixture, round) {
  const captures = write(
    fixture.root,
    `history/round-${round}/captures.json`,
    JSON.stringify(fixture.captures)
  );
  const reviewsValue = { ...fixture.reviews, captures };
  const reviews = write(
    fixture.root,
    `history/round-${round}/reviews.json`,
    JSON.stringify(reviewsValue)
  );
  const reportValue = {
    ...fixture.report,
    captures,
    reviews,
    human_report: { path: `history/round-${round}/report.html` },
  };
  const report = write(
    fixture.root,
    `history/round-${round}/report.json`,
    JSON.stringify(reportValue)
  );
  write(
    fixture.root,
    reportValue.human_report.path,
    htmlReport(report, captures, reviews, reviewsValue, reportValue)
  );
  return { report, reportValue, reviewsValue };
}

function recoveryDCFiles(root) {
  const retained = new Map();
  const visit = (directory) => {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(relative);
      else retained.set(relative, fs.readFileSync(path.join(root, relative)));
    }
  };
  visit("evidence");
  visit("history");
  return retained;
}

function publishRecoveryDC(fixture) {
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.captures = fixture.reviews.captures;
  rewrite(fixture.root, fixture.reviewsPath, fixture.reviews);
  fixture.report.reviews = binding(fixture.root, fixture.reviewsPath);
  rewrite(fixture.root, fixture.reportPath, fixture.report);
  write(
    fixture.root,
    fixture.report.human_report.path,
    htmlReport(
      binding(fixture.root, fixture.reportPath),
      fixture.report.captures,
      fixture.report.reviews,
      fixture.reviews,
      fixture.report
    )
  );
}

function advanceFourthRecoveryDC(context, predecessor, retained) {
  const { fixture, git, base } = context;
  fs.writeFileSync(
    path.join(fixture.root, "source.txt"),
    "restored collector and scoped verification\n"
  );
  git(["add", "source.txt"]);
  git(["commit", "-qm", "restored prerequisite and scoped recovery"]);
  const commit = git(["rev-parse", "HEAD"]);
  fixture.route.source.commit = commit;
  fixture.route.source.diff_sha256 = digest(
    execFileSync("git", ["diff", "--binary", `${base}...${commit}`], { cwd: fixture.root })
  );
  fixture.routePath = "evidence/round-4/route.json";
  fixture.capturesPath = "evidence/round-4/captures.json";
  fixture.reviewsPath = "evidence/round-4/reviews.json";
  fixture.reportPath = "evidence/round-4/report.json";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.commit = commit;
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  let marker = 50;
  for (const capture of fixture.captures.captures.filter((item) => item.active)) {
    capture.active = false;
    const bytes = validPng(capture.width, capture.height, marker++);
    const fresh = {
      ...capture,
      ...write(fixture.root, `evidence/files/${capture.id}-r4.png`, bytes),
      id: `${capture.id}-r4`,
      round: 4,
      active: true,
      pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
      captured_at: "2026-07-12T01:45:00Z",
    };
    fixture.captures.captures.push(fresh);
    fixture.captures.evidence.push(
      auditEvidenceFile(
        fixture.root,
        `a11y-${fresh.id}`,
        "accessibility-tree",
        [fresh],
        2,
        "account-detail",
        commit
      ),
      auditEvidenceFile(
        fixture.root,
        `dom-${fresh.id}`,
        "dom-audit",
        [fresh],
        2,
        "account-detail",
        commit
      )
    );
    attachTrustedCaptureObservation(
      fixture.root,
      fixture.route,
      fixture.captures.route,
      fresh,
      fixture.captures.evidence
    );
  }
  fixture.report.commit = commit;
  fixture.report.route = fixture.captures.route;
  fixture.report.rounds = 4;
  fixture.report.outcome = "passed";
  fixture.report.reason = null;
  fixture.report.top_issue = "No unresolved design issue.";
  fixture.report.checked_at = "2026-07-12T02:10:00Z";
  fixture.report.human_report = { path: "evidence/round-4/report.html" };
  for (const [key, score] of Object.entries(fixture.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      fixture.root,
      key,
      fixture.route.mode,
      fixture.route.coverage,
      fixture.captures.captures,
      fixture.captures.evidence
    );
  const rebuilt = makeReviews(
    fixture.root,
    fixture.route,
    fixture.captures,
    fixture.report.scores,
    4,
    fixture.routePath
  );
  rebuilt.route = fixture.captures.route;
  // makeReviews deliberately materializes all rounds; retained receipts and
  // historical contexts must remain the original bytes, never be relabeled.
  for (const [file, bytes] of retained) write(fixture.root, file, bytes);
  rebuilt.rounds.splice(0, 3, ...structuredClone(predecessor.reviewsValue.rounds));
  rebuilt.recovery_policy = "scoped-diagnosis-v1";
  rebuilt.checked_at = "2026-07-12T02:05:00Z";
  rebuilt.rounds[3].previous_report = predecessor.report;
  rebuilt.rounds[3].recovery = {
    classification: "product-defect",
    observed: "The retained collector failure is restored.",
    cause:
      "The earlier independent collector was unavailable; current probes now return bound evidence.",
    change: "Reacquire every current desktop and narrow state with the restored collector.",
    next_check: "Check new source-bound probes and a fresh independent reviewer pair.",
    evidence_ids: [predecessor.reportValue.findings[0].after_capture_id],
    scope_assessment: "within-approved-scope",
  };
  const after = fixture.captures.captures.find(
    (item) => item.active && item.coverage_id === "ui-primary"
  );
  const finding = {
    ...predecessor.reportValue.findings[0],
    after_capture_id: after.id,
    evidence_ids: [predecessor.reportValue.findings[0].before_capture_id, after.id],
  };
  finding.id = findingId(finding);
  fixture.report.findings = [finding];
  fixture.report.reconciliation = predecessor.reportValue.reconciliation.map((row) => {
    const next = { ...row, final_finding_id: finding.id, decision_evidence_ids: [after.id] };
    next.id = reconciliationId(next);
    return next;
  });
  const primary = rebuilt.rounds[3].reviews[0];
  const sourceRef = predecessor.reportValue.reconciliation[0].source_finding_refs[0];
  const sourceFinding = predecessor.reviewsValue.rounds[0].reviews[0].result.findings[0];
  primary.input.prior_finding_refs = [sourceRef];
  primary.input.prior_findings_source = write(
    fixture.root,
    "evidence/round-4/prior-findings.json",
    JSON.stringify({
      schema_version: 1,
      run_id: fixture.route.run_id,
      commit,
      for_round: 4,
      findings: [{ review_id: sourceRef.review_id, finding: sourceFinding }],
      created_at: "2026-07-12T01:49:00Z",
    })
  );
  const payload = { ...primary.input };
  delete payload.payload_sha256;
  primary.input.payload_sha256 = digest(Buffer.from(canonicalJson(payload)));
  attachReviewReceipt(fixture.root, primary, 4);
  fixture.reviews = rebuilt;
  publishRecoveryDC(fixture);
  return commit;
}

for (const classification of [
  "external-dependency",
  "scope-risk-change",
  "product-decision",
  "product-defect",
]) {
  test(`fourth Design Critique recovery preserves ${classification} continuity`, (t) => {
    const context = thirdRecoveryDCFixture(t);
    const { fixture, base, newCommit } = context;
    fixture.report.outcome = "blocked";
    fixture.report.reason = "The independent current prerequisite cannot yet be certified.";
    fixture.report.top_issue = fixture.report.reason;
    fixture.reviews.rounds[2].recovery.classification = classification;
    fixture.reviews.rounds[2].recovery.scope_assessment = "decision-required";
    rewriteReviewsAndReport(fixture);
    const blocked = check(fixture, newCommit, {
      verifyGit: true,
      baseRef: "origin/main",
      baseCommit: base,
    });
    assert.equal(blocked.ok, true, JSON.stringify(blocked.issues));
    const predecessor = freezeRecoveryDCRound(fixture, 3);
    let resumed;
    if (classification === "external-dependency") {
      const session = createSession({ slug: "example", sourceDir: fixture.root });
      session.phase = "design-critique";
      session.phase_attempt = 3;
      session.routing.required_phases = ["design-critique", "review", "ship"];
      const recorded = recordResult(
        session,
        dcRunnerResult(session, {
          status: "blocked",
          commit: newCommit,
          evidence: [dcReportEvidence({ ...fixture, reportPath: predecessor.report.path })],
          blocker: collectorBlocker(),
        })
      );
      resumed = resumeBlocked(recorded, "Independent collector restored");
      assert.equal(resumed.phase_attempt, 4);
      assert.equal(resumed.evidence["design-critique"].recovery_history[0].round, 3);
    }
    const retained = recoveryDCFiles(fixture.root);
    const commit = advanceFourthRecoveryDC(context, predecessor, retained);
    const current = check(fixture, commit, {
      verifyGit: true,
      baseRef: "origin/main",
      baseCommit: base,
    });
    if (classification === "external-dependency") {
      assert.equal(current.ok, true, JSON.stringify(current.issues));
      assert.equal(fixture.report.outcome, "passed");
      // A checked blocked report can be resumed with the fresh fourth report.
      const accepted = recordResult(
        resumed,
        dcRunnerResult(resumed, {
          status: "passed",
          commit,
          evidence: [dcReportEvidence(fixture)],
          blocker: null,
        })
      );
      assert.deepEqual(
        accepted.evidence["design-critique"].recovery_history.map((anchor) => [
          anchor.round,
          anchor.outcome,
        ]),
        [
          [3, "blocked"],
          [4, "passed"],
        ]
      );
    } else {
      assert.equal(
        current.ok,
        false,
        "fresh captures cannot erase an unresolved product or explicit risk decision"
      );
      assert.match(JSON.stringify(current.issues), /decision|scope|authority/i);
      fixture.reviews.rounds[3].recovery.classification = "external-dependency";
      fixture.reviews.rounds[3].recovery.scope_assessment = "decision-required";
      fixture.report.outcome = "blocked";
      fixture.report.reason = "A decision is still unresolved.";
      fixture.report.top_issue = fixture.report.reason;
      publishRecoveryDC(fixture);
      const laundered = check(fixture, commit, {
        verifyGit: true,
        baseRef: "origin/main",
        baseCommit: base,
      });
      assert.equal(
        laundered.ok,
        false,
        "risk authority cannot be laundered into a restorable dependency"
      );
    }
    for (const [file, bytes] of retained)
      assert.deepEqual(
        fs.readFileSync(path.join(fixture.root, file)),
        bytes,
        "historical rows, receipts and reports stay immutable"
      );
  });
}

const {
  createSession,
  recordResult,
  resumeBlocked,
  validateSession,
} = require("../scripts/lib/dev-session-schema");
function collectorBlocker() {
  return {
    code: "environment-unavailable",
    reason: "Independent collector unavailable",
    remediation: "Restore the collector",
  };
}
function dcReportEvidence(fixture) {
  return {
    kind: "review",
    command: "node scripts/design-critique-check.js --verify-browser false",
    exit_code: 0,
    artifact: path.join(fixture.root, fixture.reportPath),
  };
}
function dcRunnerResult(session, fields) {
  return {
    schema_version: 1,
    run_id: session.run_id,
    phase: session.phase,
    attempt: session.phase_attempt,
    summary: "Checked DC producer and actual Dev runner regression",
    files_changed: [],
    runtime: { provider: "codex", model: "test-model", reasoning: "high" },
    ...fields,
  };
}
function bindRecoveryDCSource(fixture, t) {
  const git = (args) => execFileSync("git", args, { cwd: fixture.root, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Recovery fixture"]);
  git(["config", "user.email", "fixture@example.com"]);
  fs.writeFileSync(path.join(fixture.root, ".gitignore"), "/evidence/\n/history/\n");
  fs.writeFileSync(path.join(fixture.root, "source.txt"), "base\n");
  git(["add", ".gitignore", "source.txt"]);
  git(["commit", "-qm", "fixture base"]);
  const base = git(["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(fixture.root, "source.txt"), "initial implementation\n");
  git(["add", "source.txt"]);
  git(["commit", "-qm", "initial implementation"]);
  const oldCommit = git(["rev-parse", "HEAD"]);
  const origin = `${fixture.root}-origin.git`;
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["--git-dir", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  git(["remote", "add", "origin", origin]);
  git(["push", "-q", "origin", `${base}:refs/heads/main`]);
  t.after(() => fs.rmSync(origin, { recursive: true, force: true }));
  fixture.route.source = {
    commit: oldCommit,
    base_ref: "origin/main",
    base_commit: base,
    diff_sha256: digest(
      execFileSync("git", ["diff", "--binary", `${base}...${oldCommit}`], { cwd: fixture.root })
    ),
  };
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.commit = oldCommit;
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  for (const entry of fixture.captures.evidence)
    rewriteNormalizedAudit(fixture, entry, (audit) => {
      audit.commit = oldCommit;
    });
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.commit = oldCommit;
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  const checked = check(fixture, oldCommit, {
    verifyGit: true,
    baseRef: "origin/main",
    baseCommit: base,
  });
  assert.equal(checked.ok, true, JSON.stringify(checked.issues));
  return { git, base, oldCommit };
}

test("DC runner regression: pre-report dependency does not invent a report predecessor", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const { base, oldCommit } = bindRecoveryDCSource(fixture, t);
  // A current policy first report, produced with real Git identity, complete
  // capture/audit bytes and two independent reviewer fixture receipts.
  fixture.reviews.recovery_policy = "scoped-diagnosis-v1";
  rewriteReviewsAndReport(fixture);
  const checkedFirst = check(fixture, oldCommit, {
    verifyGit: true,
    baseRef: "origin/main",
    baseCommit: base,
  });
  assert.equal(checkedFirst.ok, true, JSON.stringify(checkedFirst.issues));
  assert.equal(fixture.report.rounds, 1);
  assert.equal(fixture.reviews.rounds[0].previous_report, undefined);
  let session = createSession({ slug: "example", sourceDir: fixture.root });
  session.phase = "design-critique";
  session.routing.required_phases = ["design-critique", "review", "ship"];
  const preReportBlocked = recordResult(
    session,
    dcRunnerResult(session, {
      status: "blocked",
      commit: oldCommit,
      evidence: [],
      blocker: collectorBlocker(),
    })
  );
  assert.equal(preReportBlocked.status, "blocked");
  assert.equal(preReportBlocked.evidence["design-critique"]?.recovery_history, undefined);
  session = resumeBlocked(preReportBlocked, "Accessibility collector restored");
  assert.equal(session.phase_attempt, 2, "attempt history still retains the real dependency");
  const accepted = recordResult(
    session,
    dcRunnerResult(session, {
      status: "passed",
      commit: oldCommit,
      evidence: [
        dcReportEvidence(fixture),
        {
          kind: "test",
          command: "node --test scoped-layout.test.js",
          exit_code: 0,
          artifact: null,
        },
      ],
      blocker: null,
    })
  );
  const anchor = accepted.evidence["design-critique"].recovery_history[0];
  assert.equal(anchor.attempt, 2);
  assert.equal(anchor.round, 1, "unavailable-dependency attempts are not observed DC rounds");
  assert.equal(anchor.outcome, "passed");
  assert.equal(accepted.evidence["design-critique"].commit, oldCommit);
  assert.equal(fixture.reviews.rounds[0].previous_report, undefined);
});

test("offline verifier recomputes sparse heading and caption proof without trusting authored metrics", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  fixture.nativeStateProof = "sparse-static";
  const bytes = sparseLoadingPixels(true);
  assert.ok(inspectPngVisualBytes(bytes).meaningfulPixelRatio < 0.01);
  addRequiredStateCapture(fixture, "empty", bytes);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
  const capture = fixture.captures.captures.find((item) => item.coverage_id === "ui-empty");
  const original = JSON.parse(
    fs.readFileSync(path.join(fixture.root, capture.observation.path), "utf8")
  );
  for (const mutate of [
    (m) => {
      m.capture.visual_metrics.sparse_content.nodes[1].region.width++;
    },
    (m) => {
      m.capture.visual_metrics.sparse_content.nodes[0].contrast_pixel_support = 999999;
    },
    (m) => {
      m.page.state_assertion.visibility.checks[2].native_name_sha256 = "a".repeat(64);
    },
    (m) => {
      delete m.capture.visual_metrics.sparse_content;
    },
    (m) => {
      m.capture.visual_metrics.sparse_content.policy = "caller-region";
    },
    (m) => {
      m.observation.producer.version = "1.14.30";
    },
    (m) => {
      const parts = PLUGIN_VERSION.split(".").map(Number);
      parts[2]++;
      m.observation.producer.version = parts.join(".");
    },
    (m) => {
      m.observation.producer.version = "1.14.036";
    },
  ]) {
    const changed = structuredClone(original);
    mutate(changed);
    capture.observation = write(fixture.root, capture.observation.path, JSON.stringify(changed));
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    const result = check(fixture);
    assert.equal(result.ok, false, JSON.stringify(changed.capture.visual_metrics));
    assert.match(JSON.stringify(result.issues), /sparse|meaningful|visual_metrics|producer/);
  }
});

for (const version of ["1.14.28", "1.14.29", "1.14.30", "1.14.31"]) {
  test(`sparse-content release preserves passing native ${version} evidence unchanged`, () => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.32");
    const files = [
      fixture.capturesPath,
      ...fixture.captures.captures.map((c) => c.observation.path),
    ];
    const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
    assert.deepEqual(run(), { ok: true, issues: [] });
    files.forEach((file, index) =>
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[index])
    );
  });
}

test("sparse-proof compatibility preserves unchanged native 1.14.32 active evidence", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.32", "1.14.33");
  fixture.nativeStateProof = "sparse-static";
  addRequiredStateCapture(fixture, "empty", sparseLoadingPixels(true));
  fixture.producerVersionByCapture = Object.fromEntries(
    fixture.captures.captures.map((capture) => [capture.id, "1.14.32"])
  );
  refresh();
  const files = new Set([
    fixture.capturesPath,
    ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
    ...fixture.captures.evidence.map((entry) => entry.path),
  ]);
  const before = new Map(
    [...files].map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
  );
  const capture = fixture.captures.captures.find((row) => row.coverage_id === "ui-empty");
  const native = JSON.parse(fs.readFileSync(path.join(fixture.root, capture.observation.path)));
  assert.equal(native.observation.producer.version, "1.14.32");
  assert.equal(
    native.capture.visual_metrics.sparse_content.policy,
    "native-heading-and-caption-v1"
  );
  assert.deepEqual(run(), { ok: true, issues: [] });
  for (const [file, bytes] of before)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of ["1.14.34", "1.14.36", "1.14.035", "999.0.0"]) {
  test(`paragraph-ownership release rejects stale or unknown active producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.35");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const result = run();
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /capture producer/);
  });
}

test("paragraph-ownership release retains frozen native 1.14.34 evidence unchanged", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    checkpointVersion: "1.14.34",
  });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

test("calendar-selection release retains frozen native 1.14.35 evidence unchanged", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    checkpointVersion: "1.14.35",
  });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

test("long-text release retains frozen native 1.14.36 sparse evidence unchanged", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    checkpointVersion: "1.14.36",
    mutateCheckpoint(checkpoint) {
      checkpoint.nativeStateProof = "sparse-static";
      addRequiredStateCapture(checkpoint, "empty", sparseLoadingPixels(true));
      checkpoint.producerVersionByCapture = Object.fromEntries(
        checkpoint.captures.captures.map((capture) => [capture.id, "1.14.36"])
      );
    },
  });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of ["1.14.35", "1.14.36", "1.14.38", "1.14.037", "999.0.0"]) {
  test(`long-text release rejects stale or unknown active producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.37");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const result = run();
    assert.equal(result.ok, false);
    assert.match(JSON.stringify(result.issues), /capture producer/);
  });
}

test("sparse-proof compatibility retains native 1.14.32 frozen nonpassing evidence", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    checkpointVersion: "1.14.32",
    mutateCheckpoint(checkpoint) {
      checkpoint.nativeStateProof = "sparse-static";
      addRequiredStateCapture(checkpoint, "empty", sparseLoadingPixels(true));
      checkpoint.producerVersionByCapture = Object.fromEntries(
        checkpoint.captures.captures.map((capture) => [capture.id, "1.14.32"])
      );
    },
  });
  const retained = recoveryDCFiles(fixture.root);
  const prior = fixture.reviews.rounds[2].previous_report;
  const report = JSON.parse(fs.readFileSync(path.join(fixture.root, prior.path)));
  const captures = JSON.parse(fs.readFileSync(path.join(fixture.root, report.captures.path)));
  const capture = captures.captures.find((row) => row.coverage_id === "ui-empty");
  const native = JSON.parse(fs.readFileSync(path.join(fixture.root, capture.observation.path)));
  assert.equal(report.outcome, "failed");
  assert.equal(native.observation.producer.version, "1.14.32");
  assert.equal(
    native.capture.visual_metrics.sparse_content.policy,
    "native-heading-and-caption-v1"
  );
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of ["1.14.28", "1.14.29", "1.14.30", "1.14.31", "1.14.32"]) {
  test(`duplicate-recovery release preserves passing native ${version} evidence unchanged`, () => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.33");
    const files = new Set([
      fixture.capturesPath,
      ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
      ...fixture.captures.evidence.map((entry) => entry.path),
    ]);
    const before = new Map(
      [...files].map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
    );
    assert.deepEqual(run(), { ok: true, issues: [] });
    for (const [file, bytes] of before)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  });
}

for (const version of ["1.14.28", "1.14.29", "1.14.30", "1.14.31", "1.14.32", "1.14.33"]) {
  test(`centered-text release preserves passing native ${version} evidence unchanged`, () => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.34");
    const files = new Set([
      fixture.capturesPath,
      ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
      ...fixture.captures.evidence.map((entry) => entry.path),
    ]);
    const before = new Map(
      [...files].map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
    );
    assert.deepEqual(run(), { ok: true, issues: [] });
    for (const [file, bytes] of before)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  });
}

test("centered-text compatibility retains audit failures and rejects unknown versions", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.33", "1.14.34");
  rewriteNormalizedAudit(
    fixture,
    fixture.captures.evidence.find((row) => row.kind === "accessibility-tree"),
    (raw) => {
      raw.observations.landmarks = [];
    }
  );
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
  for (const version of ["1.14.27", "0.0.0", "1.14.35", "999.0.0"]) {
    const { run: incompatible } = recertificationReleaseFixture(version, "1.14.34");
    assert.match(JSON.stringify(incompatible().issues), /capture producer/);
  }
});

test("duplicate-recovery compatibility retains current audit failures and rejects unknown versions", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.32", "1.14.33");
  rewriteNormalizedAudit(
    fixture,
    fixture.captures.evidence.find((row) => row.kind === "accessibility-tree"),
    (raw) => {
      raw.observations.landmarks = [];
    }
  );
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
  for (const version of ["1.14.27", "0.0.0", "1.14.34", "999.0.0"]) {
    const { run: incompatible } = recertificationReleaseFixture(version, "1.14.33");
    assert.match(JSON.stringify(incompatible().issues), /capture producer/);
  }
});

test("sparse-content compatibility retains native audit failures and rejects unknown versions", () => {
  const { fixture, refresh, run } = recertificationReleaseFixture("1.14.30", "1.14.32");
  rewriteNormalizedAudit(
    fixture,
    fixture.captures.evidence.find((row) => row.kind === "accessibility-tree"),
    (raw) => {
      raw.observations.landmarks = [];
    }
  );
  refresh();
  assert.match(JSON.stringify(run().issues), /landmarks/);
  for (const version of ["1.14.27", "0.0.0", "1.14.33", "999.0.0"]) {
    const { run: incompatible } = recertificationReleaseFixture(version, "1.14.32");
    assert.match(JSON.stringify(incompatible().issues), /capture producer/);
  }
});

test("native file-label focus accepts a singleton tablet with its own native reference", () => {
  const fixture = makeFixture();
  fixture.nativeFocusProof = "file-label";
  fixture.route.coverage.find((row) => row.id === "ui-keyboard").viewport = "tablet";
  addRequiredStateCapture(fixture, "keyboard", validPng(768, 1024, 0, 0, null, 1, true));
  assert.deepEqual(
    check(fixture).issues.filter((issue) => issue.path.startsWith("captures.")),
    []
  );
});

for (const defect of [
  "missing",
  "same-pixels",
  "focused-before",
  "foreign-target",
  "moved-label",
  "different-page",
  "future-time",
  "corrupt-pixels",
  "single-sample",
]) {
  test(`native file-label baseline rejects mismatched bound evidence: ${defect}`, () => {
    const fixture = makeFixture();
    fixture.nativeFocusProof = "file-label";
    fixture.fileLabelBaseline = ["missing", "same-pixels"].includes(defect) ? defect : true;
    addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
    const capture = fixture.captures.captures.find((row) => row.coverage_id === "ui-keyboard");
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.root, capture.observation.path)));
    const baseline = manifest.page.state_assertion.focus_baseline;
    if (defect === "focused-before") baseline.target.control_focused = true;
    if (defect === "foreign-target") baseline.target.control_backend_node_id++;
    if (defect === "moved-label") baseline.focused_target.label_bounds.x++;
    if (defect === "different-page") baseline.page.target_id += "-other";
    if (defect === "future-time") baseline.captured_at = "2026-07-12T00:05:00Z";
    if (defect === "corrupt-pixels") baseline.screenshot.pixel_sha256 = "0".repeat(64);
    if (defect === "single-sample") baseline.stability.samples = 1;
    rewrite(fixture.root, capture.observation.path, manifest);
    capture.observation = binding(fixture.root, capture.observation.path);
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.report.captures = binding(fixture.root, fixture.capturesPath);
    rewriteReportAndHtml(fixture);
    assert.ok(
      check(fixture).issues.some((issue) => /native file label.*baseline/.test(issue.message)),
      defect
    );
  });
}

test("native file-label baseline stays readable inside its managed atomic capture bundle", () => {
  const fixture = makeFixture();
  fixture.nativeFocusProof = "file-label";
  addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
  const capture = fixture.captures.captures.find((row) => row.coverage_id === "ui-keyboard");
  publishManagedCaptureBundle(fixture, capture);
  assert.deepEqual(
    check(fixture).issues.filter((issue) => issue.path.startsWith("captures.")),
    []
  );
});

function nativePdfDesignFixture(
  t,
  { supplied = null, previous = null, outcome = "passed", reason = null, finding = false } = {}
) {
  const { spawnSync } = require("node:child_process");
  if (spawnSync("pdftoppm", ["-v"]).status !== 0) {
    t.skip("Poppler is unavailable; direct PDF gate integration cannot be verified");
    return;
  }
  const { pdfFixture } = require("./helpers/pdf-document-fixture");
  const { loadPdfCapture, normalizePdfAudit } = require("../scripts/lib/design-critique-pdf");
  const fixture = supplied || pdfFixture(t);
  const output = JSON.parse(
    execFileSync(
      process.execPath,
      [path.resolve(__dirname, "../scripts/design-critique-capture.js"), ...fixture.args],
      { cwd: fixture.root, encoding: "utf8" }
    )
  );
  const loaded = loadPdfCapture(fixture.root, output.manifest.path);
  const audit = normalizePdfAudit(loaded.manifest, loaded.raw);
  const round = output.capture.round;
  const directory = path.posix.dirname(fixture.routePath);
  const capturesPath = `${directory}/captures.json`;
  const reviewsPath = `${directory}/reviews.json`;
  const reportPath = `${directory}/report.json`;
  const humanPath = `${directory}/report.html`;
  const capture = {
    ...output.capture,
    coverage_id: "report-print",
    kind: "pdf",
    active: true,
    observation: output.manifest,
  };
  const evidence = {
    id: `document-audit-r${round}`,
    subject_id: "submitted-report",
    kind: "pdf-document",
    ...write(fixture.root, `${directory}/pdf-audit.json`, JSON.stringify(audit)),
  };
  const captures = {
    schema_version: 1,
    run_id: fixture.route.run_id,
    mode: "pm-artifact",
    commit: fixture.route.source.commit,
    route: binding(fixture.root, fixture.routePath),
    captures: [
      ...(previous?.captures.captures || []).map((row) => ({ ...row, active: false })),
      capture,
    ],
    evidence: [...(previous?.captures.evidence || []), evidence],
    checked_at: new Date().toISOString(),
  };
  write(fixture.root, capturesPath, JSON.stringify(captures));
  const scores = Object.fromEntries(
    ["hierarchy", "density", "consistency", "accessibility", "responsive", "print-navigation"].map(
      (key) => [
        key,
        {
          value: 4,
          rationale:
            "Both submitted PDF pages and the bound document observations support this assessment.",
          evidence_ids: scoreEvidenceIds(
            fixture.root,
            key,
            "pm-artifact",
            fixture.route.coverage,
            [capture],
            [evidence]
          ),
        },
      ]
    )
  );
  const timeBase = Date.now() + 1;
  const reviews = makeReviews(
    fixture.root,
    fixture.route,
    captures,
    scores,
    round,
    fixture.routePath,
    timeBase,
    previous ? round : 1
  );
  if (previous) {
    reviews.rounds.unshift(...structuredClone(previous.reviews.rounds));
    reviews.recovery_policy = "scoped-diagnosis-v1";
    reviews.rounds.at(-1).previous_report = binding(fixture.root, previous.reportPath);
    reviews.rounds.at(-1).recovery = {
      classification: "product-defect",
      observed: "The report text needs its revised fixed-page presentation.",
      cause: "The previous document retained the earlier report presentation.",
      change: "Capture the corrected report and preserve every original document page.",
      next_check: "Review every corrected PDF page with fresh bound observations.",
      evidence_ids: [previous.capture.id],
      scope_assessment: "within-approved-scope",
    };
  }
  const findings = [],
    reconciliation = [];
  if (finding || previous?.report.findings.length) {
    const primary = reviews.rounds.at(-1).reviews.find((row) => row.perspective === "primary");
    const priorPrimary = previous?.reviews.rounds[0].reviews.find(
      (row) => row.perspective === "primary"
    );
    const sourcePrimary = priorPrimary || primary;
    const sourceFinding = priorPrimary?.result.findings[0] || {
      subject_id: "submitted-report",
      region: "report-page-background",
      rule: "contrast",
      coverage_ids: ["report-print"],
      evidence_ids: [capture.id],
      priority: "P1",
      owner: "design-critique",
      basis: "objective",
      confidence: "high",
      summary: "Report background contrast requires correction.",
      impact: "The report background region does not have the required visible contrast.",
      remediation: "Render the corrected report background.",
    };
    if (!priorPrimary) {
      sourceFinding.id = reviewFindingId(primary.review_id, sourceFinding);
      primary.result.findings.push(sourceFinding);
    }
    const ref = { review_id: sourcePrimary.review_id, finding_id: sourceFinding.id };
    if (previous) {
      primary.input.prior_finding_refs = [ref];
      primary.input.prior_findings_source = write(
        fixture.root,
        `${directory}/prior-findings.json`,
        JSON.stringify({
          schema_version: 1,
          run_id: fixture.route.run_id,
          commit: fixture.route.source.commit,
          for_round: round,
          findings: [{ review_id: sourcePrimary.review_id, finding: sourceFinding }],
          created_at: reviewFixtureTime(0, 0, timeBase),
        })
      );
      const payload = { ...primary.input };
      delete payload.payload_sha256;
      primary.input = withPayloadHash(payload);
    }
    const finalFinding = {
      subject_id: sourceFinding.subject_id,
      region: sourceFinding.region,
      rule: sourceFinding.rule,
      evidence_ids: previous ? [previous.capture.id, capture.id] : [capture.id],
      priority: "P1",
      status: previous ? "resolved" : "open",
      owner: "design-critique",
      summary: sourceFinding.summary,
      remediation: sourceFinding.remediation,
      ...(previous ? { before_capture_id: previous.capture.id, after_capture_id: capture.id } : {}),
    };
    finalFinding.id = findingId(finalFinding);
    findings.push(finalFinding);
    const row = {
      subject_id: finalFinding.subject_id,
      region: finalFinding.region,
      rule: finalFinding.rule,
      coverage_ids: ["report-print"],
      source_finding_refs: [ref],
      agreement: "single-source",
      disposition: "accepted",
      final_finding_id: finalFinding.id,
      decision_evidence_ids: previous ? [capture.id] : [],
      rationale:
        "The final report preserves the original finding and its exact before/after evidence.",
    };
    row.id = reconciliationId(row);
    reconciliation.push(row);
    attachReviewReceipt(
      fixture.root,
      primary,
      round,
      reviewFixtureTime(10 + round * 10, 50, timeBase)
    );
  }
  reviews.route = binding(fixture.root, fixture.routePath);
  reviews.captures = binding(fixture.root, capturesPath);
  write(fixture.root, reviewsPath, JSON.stringify(reviews));
  const report = {
    schema_version: 2,
    run_id: fixture.route.run_id,
    mode: "pm-artifact",
    commit: fixture.route.source.commit,
    route: binding(fixture.root, fixture.routePath),
    captures: binding(fixture.root, capturesPath),
    reviews: binding(fixture.root, reviewsPath),
    review_assurance: "workflow-attested-non-cryptographic",
    outcome,
    ...(reason ? { reason } : {}),
    rounds: round,
    coverage: { required: 1, captured: 1, percent: 100 },
    scores,
    findings,
    reconciliation,
    top_issue:
      findings.find((row) => row.status === "open")?.summary ||
      reason ||
      "No unresolved design issue.",
    next_action: "Proceed to QA.",
    human_report: { path: humanPath },
    checked_at: reviewFixtureTime(55, 0, timeBase),
  };
  write(fixture.root, reportPath, JSON.stringify(report));
  const note = `<p data-dc-pdf-capture="${capture.id}" data-dc-pdf-observation-sha256="${loaded.manifest.observation.sha256}">${capture.pages} pages. ${audit.limitations.join(" ")}</p>`;
  const html = htmlReport(
    binding(fixture.root, reportPath),
    binding(fixture.root, capturesPath),
    binding(fixture.root, reviewsPath),
    reviews,
    report
  );
  write(fixture.root, humanPath, html.replace("</main>", `${note}</main>`));
  const checker = process.env.PM_PDF_TEST_CHECKER
    ? require(process.env.PM_PDF_TEST_CHECKER).checkDesignCritique
    : checkDesignCritique;
  const checkArguments = {
    root: fixture.root,
    routePath: fixture.routePath,
    capturesPath,
    reportPath,
    commit: fixture.route.source.commit,
    baseRef: "origin/main",
    baseCommit: fixture.route.source.base_commit,
    verifyGit: false,
    verifyBrowser: false,
  };
  const rerun = (overrides = {}) => checker({ ...checkArguments, ...overrides });
  return {
    fixture,
    capture,
    captures,
    evidence,
    audit,
    loaded,
    report,
    reviews,
    reportPath,
    capturesPath,
    reviewsPath,
    humanPath,
    note,
    rerun,
  };
}

function refreshNativePdfReviewPackage(state) {
  const { fixture, captures, capturesPath, reviews, reviewsPath, report, reportPath, humanPath } =
    state;
  write(fixture.root, capturesPath, JSON.stringify(captures));
  reviews.route = binding(fixture.root, fixture.routePath);
  reviews.captures = binding(fixture.root, capturesPath);
  write(fixture.root, reviewsPath, JSON.stringify(reviews));
  report.route = binding(fixture.root, fixture.routePath);
  report.captures = binding(fixture.root, capturesPath);
  report.reviews = binding(fixture.root, reviewsPath);
  write(fixture.root, reportPath, JSON.stringify(report));
  const html = htmlReport(
    binding(fixture.root, reportPath),
    binding(fixture.root, capturesPath),
    binding(fixture.root, reviewsPath),
    reviews,
    report
  );
  write(fixture.root, humanPath, html.replace("</main>", `${state.note}</main>`));
}

test("mixed HTML and native PDF evidence certifies only complete subject-specific renders", (t) => {
  const { pdfFixture } = require("./helpers/pdf-document-fixture");
  const html = makeFixture({ mode: "pm-artifact" });
  t.after(() => fs.rmSync(html.root, { recursive: true, force: true }));
  const pdf = pdfFixture(t);
  fs.cpSync(path.join(html.root, "evidence"), path.join(pdf.root, "evidence"), {
    recursive: true,
  });
  pdf.route.created_at = html.route.created_at;
  pdf.route.subjects.unshift(...html.route.subjects);
  pdf.route.coverage.unshift(...html.route.coverage);
  write(pdf.root, pdf.routePath, JSON.stringify(pdf.route));
  for (const row of html.captures.evidence) {
    if (row.kind === "accessibility-tree")
      Object.assign(
        row,
        auditEvidenceFile(
          pdf.root,
          row.id,
          row.kind,
          html.captures.captures,
          2,
          row.subject_id,
          pdf.route.source.commit
        )
      );
    if (row.kind === "artifact-structural") {
      const artifact = path.join(pdf.root, html.route.subjects[0].artifact.path);
      Object.assign(
        row,
        write(
          pdf.root,
          row.path,
          JSON.stringify(buildManifest(artifact, inspectHtmlArtifact(fs.readFileSync(artifact))))
        )
      );
    }
  }
  const state = nativePdfDesignFixture(t, { supplied: pdf });
  if (!state) return;
  state.captures.captures.unshift(...html.captures.captures);
  state.captures.evidence.unshift(...html.captures.evidence);
  for (const [key, score] of Object.entries(state.report.scores))
    score.evidence_ids = scoreEvidenceIds(
      pdf.root,
      key,
      "pm-artifact",
      pdf.route.coverage,
      state.captures.captures,
      state.captures.evidence
    );
  const timeBase = Date.now() + 1;
  state.reviews = makeReviews(
    pdf.root,
    pdf.route,
    state.captures,
    state.report.scores,
    1,
    pdf.routePath,
    timeBase
  );
  const fresh = state.reviews.rounds[0].reviews.find((row) => row.perspective === "fresh-eyes");
  fresh.result.observations.find((row) => row.capture_id === state.capture.id).observation =
    "The print state at the print viewport retains two numbered report pages, with large black submitted text near the upper left of each white page.";
  attachReviewReceipt(pdf.root, fresh, 1, reviewFixtureTime(20, 50, timeBase));
  state.report.coverage = { required: 5, captured: 5, percent: 100 };
  state.report.checked_at = reviewFixtureTime(55, 0, timeBase);
  refreshNativePdfReviewPackage(state);
  const primary = state.reviews.rounds[0].reviews.find((row) => row.perspective === "primary");
  assert.ok(primary.input.evidence_ids.includes("evidence-render"));
  assert.ok(primary.input.evidence_ids.includes(state.evidence.id));
  assert.deepEqual(state.rerun(), { ok: true, issues: [] });

  const renderEvidence = state.captures.evidence.find((row) => row.kind === "artifact-render");
  const render = JSON.parse(fs.readFileSync(path.join(pdf.root, renderEvidence.path), "utf8"));
  for (const mutate of [
    (value) => value.captures.pop(),
    (value) => {
      value.print = { ...value.print, path: state.capture.path, sha256: state.capture.sha256 };
    },
  ]) {
    const invalid = structuredClone(render);
    mutate(invalid);
    Object.assign(renderEvidence, write(pdf.root, renderEvidence.path, JSON.stringify(invalid)));
    refreshNativePdfReviewPackage(state);
    const result = state.rerun();
    assert.equal(result.ok, false);
    assert.ok(
      result.issues.some(
        (issue) => issue.path.endsWith("input.evidence_ids") && /bound/.test(issue.message)
      ),
      JSON.stringify(result.issues)
    );
  }
});

test("direct PDF Primary cannot use the pre-PDF prompt identity", (t) => {
  const state = nativePdfDesignFixture(t);
  if (!state) return;
  const primary = state.reviews.rounds[0].reviews.find((row) => row.perspective === "primary");
  const receipt = JSON.parse(
    fs.readFileSync(path.join(state.fixture.root, primary.execution.receipt.path), "utf8")
  );
  const payload = { ...primary.input, prompt_sha256: PRE_PDF_PRIMARY_PROMPT };
  delete payload.payload_sha256;
  primary.input = withPayloadHash(payload);
  attachReviewReceipt(state.fixture.root, primary, 1, receipt.recorded_at);
  refreshNativePdfReviewPackage(state);
  assert.match(JSON.stringify(state.rerun().issues), /exact reviewer instruction bytes/);
});

test("direct PDF Design gate accepts complete native pages and explicit assurance limits", (t) => {
  const state = nativePdfDesignFixture(t);
  if (!state) return;
  const { fixture, captures, capturesPath, evidence, audit, humanPath, note, rerun } = state;
  const result = rerun();
  assert.deepEqual(result.issues, []);
  assert.equal(result.ok, true);
  const retainedHtml = fs.readFileSync(path.join(fixture.root, humanPath), "utf8");
  for (const replacement of [
    "",
    note.replace("2 pages", "1 pages"),
    note.replace(audit.limitations[0], "Native accessibility certified."),
  ]) {
    write(fixture.root, humanPath, retainedHtml.replace(note, replacement));
    assert.ok(rerun().issues.some((issue) => /visible PDF evidence/.test(issue.message)));
  }
  write(fixture.root, humanPath, retainedHtml);
  const retainedAudit = fs.readFileSync(path.join(fixture.root, evidence.path));
  const inventedAudit = {
    ...audit,
    limitations: [],
    observations: { ...audit.observations, tagged: true },
  };
  write(fixture.root, evidence.path, JSON.stringify(inventedAudit));
  assert.ok(
    rerun().issues.some((issue) => /PDF audit differs from deterministic/.test(issue.message))
  );
  write(fixture.root, evidence.path, retainedAudit);
  const retainedCaptures = fs.readFileSync(path.join(fixture.root, capturesPath));
  write(fixture.root, capturesPath, JSON.stringify({ ...captures, evidence: [] }));
  assert.ok(
    rerun().issues.some((issue) =>
      /PDF document audit must cover active capture/.test(issue.message)
    )
  );
  write(fixture.root, capturesPath, retainedCaptures);
});

test("direct-PDF release preserves unchanged native 1.14.41 evidence and rejects unknown producers", () => {
  const { fixture, run } = recertificationReleaseFixture("1.14.41", "1.14.42");
  bindFixturePrimaryPrompt(fixture, 1, PRE_PDF_PRIMARY_PROMPT);
  // This test models the 1.14.42 consumer, including its renderer identity.
  // Rebinding the prompt regenerates HTML with the current test-runner version.
  const htmlPath = path.join(fixture.root, fixture.report.human_report.path);
  fs.writeFileSync(
    htmlPath,
    fs
      .readFileSync(htmlPath, "utf8")
      .replace(`"version":"${PLUGIN_VERSION}"`, '"version":"1.14.42"')
  );
  const files = new Set([
    fixture.capturesPath,
    fixture.reviewsPath,
    ...fixture.reviews.rounds[0].reviews.map((review) => review.execution.receipt.path),
    ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
    ...fixture.captures.evidence.map((entry) => entry.path),
  ]);
  const before = new Map(
    [...files].map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
  );
  assert.deepEqual(run({ retainedReviewReport: binding(fixture.root, fixture.reportPath) }), {
    ok: true,
    issues: [],
  });
  for (const [file, bytes] of before)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  const { run: unknown } = recertificationReleaseFixture("1.14.43", "1.14.42");
  assert.match(JSON.stringify(unknown().issues), /capture producer/);
});

test("Review-checkpoint release preserves native 1.14.42 bytes and rejects future producers", () => {
  const { fixture, run } = recertificationReleaseFixture("1.14.42", "1.14.43");
  const files = [
    fixture.capturesPath,
    fixture.reviewsPath,
    ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
    ...fixture.captures.evidence.map((entry) => entry.path),
  ];
  const before = new Map(
    files.map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
  );
  assert.deepEqual(run(), { ok: true, issues: [] });
  for (const [file, bytes] of before)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  const { run: unknown } = recertificationReleaseFixture("1.14.44", "1.14.43");
  assert.match(JSON.stringify(unknown().issues), /capture producer/);
});

for (const sparse of [false, true]) {
  test(`shared-error release preserves unchanged native 1.14.44 evidence (${sparse ? "sparse" : "ordinary"})`, (t) => {
    const { fixture, refresh, run } = recertificationReleaseFixture("1.14.44", "1.14.45");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    if (sparse) {
      fixture.nativeStateProof = "sparse-static";
      addRequiredStateCapture(fixture, "empty", sparseLoadingPixels(true));
      fixture.producerVersionByCapture = Object.fromEntries(
        fixture.captures.captures.map((capture) => [capture.id, "1.14.44"])
      );
      refresh();
    }
    const files = [
      fixture.capturesPath,
      fixture.reviewsPath,
      fixture.reportPath,
      ...fixture.captures.captures.flatMap((capture) => [capture.path, capture.observation.path]),
      ...fixture.captures.evidence.map((entry) => entry.path),
    ];
    const before = new Map(
      files.map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
    );
    assert.deepEqual(run(), { ok: true, issues: [] });
    for (const [file, bytes] of before)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
    rewriteNormalizedAudit(fixture, fixture.captures.evidence[0], (raw) => {
      raw.observations.landmarks = [];
    });
    refresh();
    assert.match(JSON.stringify(run().issues), /landmarks/);
  });
}

for (const version of ["1.14.43", "1.14.46"]) {
  test(`shared-error release rejects unsupported active producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.45");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, false);
    assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

test("tab-restoration release retains frozen native 1.14.43 evidence unchanged", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
    checkpointVersion: "1.14.43",
  });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of [
  "1.14.37",
  "1.14.38",
  "1.14.39",
  "1.14.40",
  "1.14.41",
  "1.14.42",
  "1.14.43",
  "1.14.45",
]) {
  test(`tab-restoration release rejects stale or unknown active producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.44");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, false);
    assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

for (const version of ["1.14.44", "1.14.45"]) {
  test(`searchable-listbox release retains frozen native ${version} evidence unchanged`, (t) => {
    const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
      checkpointVersion: version,
    });
    const retained = recoveryDCFiles(fixture.root);
    assert.deepEqual(
      check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
      { ok: true, issues: [] }
    );
    for (const [file, bytes] of retained)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  });
}

for (const version of ["1.14.44", "1.14.45", "1.14.47"]) {
  test(`searchable-listbox release rejects stale or unknown active producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.46");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, false);
    assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

// Exact Primary instruction bytes shipped at v1.14.41, before PDF support.
const PRE_PDF_PRIMARY_PROMPT = "e176dab19a2f04cf978f123ee3ab049a084ac44360fa63b145dd36cb97c508b3";

function bindFixturePrimaryPrompt(fixture, round, sha256) {
  const primary = fixture.reviews.rounds[round - 1].reviews.find(
    (review) => review.perspective === "primary"
  );
  const payload = { ...primary.input, prompt_sha256: sha256 };
  delete payload.payload_sha256;
  primary.input = withPayloadHash(payload);
  attachReviewReceipt(fixture.root, primary, round);
  rewriteReviewsAndReport(fixture);
}

for (const mode of ["product-ui", "pm-artifact"]) {
  test(`direct-PDF upgrade preserves actual pre-PDF Primary prompt receipts: ${mode}`, (t) => {
    const fixture = makeFixture({ mode });
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    bindFixturePrimaryPrompt(fixture, 1, PRE_PDF_PRIMARY_PROMPT);
    const files = [fixture.reviewsPath, fixture.reportPath];
    for (const review of fixture.reviews.rounds[0].reviews)
      files.push(review.execution.receipt.path);
    const original = new Map(
      files.map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
    );
    assert.equal(check(fixture).ok, false);
    assert.deepEqual(
      check(fixture, COMMIT, {
        retainedReviewReport: binding(fixture.root, fixture.reportPath),
      }),
      { ok: true, issues: [] }
    );
    for (const [file, bytes] of original)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
    bindFixturePrimaryPrompt(fixture, 1, "0".repeat(64));
    assert.match(JSON.stringify(check(fixture).issues), /exact reviewer instruction bytes/);
  });
}

test("direct-PDF upgrade rejects unanchored pre-PDF Primary history before a fresh corrected round", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  configureResolvedPrimaryFinding(fixture);
  bindFixturePrimaryPrompt(fixture, 1, PRE_PDF_PRIMARY_PROMPT);
  const first = structuredClone(fixture.reviews.rounds[0]);
  const receipt = first.reviews.find((review) => review.perspective === "primary").execution.receipt
    .path;
  const original = fs.readFileSync(path.join(fixture.root, receipt));
  assert.match(JSON.stringify(check(fixture).issues), /exact reviewer instruction bytes/);
  assert.deepEqual(fixture.reviews.rounds[0], first);
  assert.deepEqual(fs.readFileSync(path.join(fixture.root, receipt)), original);
});

function nativePdfRecoveryFixture(t, { finding = false, correction = "text" } = {}) {
  const { pdfFixture, submittedPdf } = require("./helpers/pdf-document-fixture");
  const fixture = pdfFixture(t);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: fixture.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const remote = path.join(fixture.root, ".pm", "origin.git");
  git("init", "--bare", "-b", "main", remote);
  git("remote", "add", "origin", remote);
  git("push", "origin", "main");
  git("checkout", "-b", "codex/pdf-recovery");
  const first = nativePdfDesignFixture(t, {
    supplied: fixture,
    finding,
    outcome: "failed",
    reason: "The report text requires the revised fixed-page presentation.",
  });
  if (!first) return;
  assert.deepEqual(first.rerun({ verifyGit: true }), { ok: true, issues: [] });
  const retained = new Map(
    [
      fixture.routePath,
      first.capturesPath,
      first.reviewsPath,
      first.reportPath,
      first.humanPath,
      first.capture.path,
      first.capture.observation.path,
      ...first.loaded.manifest.pages.map((page) => page.path),
      first.loaded.manifest.observation.path,
      ...first.reviews.rounds.flatMap((row) =>
        row.reviews.flatMap((review) => [
          review.execution.receipt.path,
          review.input.context_source.path,
          review.input.capture_manifest.path,
        ])
      ),
    ].map((file) => [file, fs.readFileSync(path.join(fixture.root, file))])
  );
  fs.writeFileSync(path.join(fixture.root, "report-source.txt"), "Corrected report presentation\n");
  git("add", "report-source.txt");
  git("commit", "-m", "Fix report presentation");
  const corrected =
    correction === "text"
      ? submittedPdf(["First corrected report page", "Second corrected report page"])
      : submittedPdf(
          ["First submitted page", "Second submitted page"],
          correction === "metadata" ? " /Lang (en)" : "",
          correction === "material" ? "0 0 0 rg 20 20 500 500 re f\n" : ""
        );
  const nextPath = ".pm/input/report-round2.pdf";
  fs.writeFileSync(path.join(fixture.root, nextPath), corrected);
  const route = structuredClone(fixture.route);
  route.created_at = new Date().toISOString();
  route.source.commit = git("rev-parse", "HEAD");
  route.source.diff_sha256 = digest(
    execFileSync(
      "git",
      ["diff", "--binary", `${route.source.base_commit}...${route.source.commit}`],
      { cwd: fixture.root }
    )
  );
  route.subjects[0].surface = nextPath;
  route.subjects[0].artifact.path = nextPath;
  route.subjects[0].artifact.sha256 = digest(corrected);
  const routePath = fixture.routePath.replace("/round-1/", "/round-2/");
  write(fixture.root, routePath, JSON.stringify(route));
  const args = [...fixture.args];
  for (const [flag, value] of [
    ["--route", routePath],
    ["--capture", "document-r2"],
    ["--pdf", nextPath],
    ["--out-dir", `${path.posix.dirname(routePath)}/round-2/document-r2`],
  ])
    args[args.indexOf(flag) + 1] = value;
  const second = nativePdfDesignFixture(t, {
    supplied: { ...fixture, route, routePath, args, pdf: corrected },
    previous: first,
  });
  return { fixture, first, second, route, routePath, retained };
}

test("direct PDF recovery preserves frozen pages across corrected document and source rounds", (t) => {
  const pair = nativePdfRecoveryFixture(t);
  if (!pair) return;
  const { fixture, first, second, route, routePath, retained } = pair;
  assert.deepEqual(second.rerun({ verifyGit: true }), { ok: true, issues: [] });
  assert.ok(
    first.rerun().issues.some((issue) => /stale/.test(issue.message)),
    "an old report cannot masquerade as current active evidence"
  );
  fs.unlinkSync(path.join(fixture.root, fixture.route.subjects[0].artifact.path));
  assert.deepEqual(
    second.rerun({ verifyGit: true }),
    { ok: true, issues: [] },
    "the retained original PDF is sufficient for frozen history"
  );
  const routeBytes = fs.readFileSync(path.join(fixture.root, routePath));
  for (const mutate of [
    (value) => {
      value.subjects[0].title = "Different task";
    },
    (value) => {
      value.coverage[0].reason = "Different required scope";
    },
  ]) {
    const changed = structuredClone(route);
    mutate(changed);
    write(fixture.root, routePath, JSON.stringify(changed));
    assert.ok(second.rerun().issues.some((issue) => /same frozen route scope/.test(issue.message)));
    write(fixture.root, routePath, routeBytes);
  }
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes, file);
  fs.writeFileSync(path.join(fixture.root, first.capture.path), "changed predecessor PDF");
  assert.equal(second.rerun().ok, false, "frozen history must still reject changed retained bytes");
});

for (const correction of ["material", "metadata"]) {
  test(`direct PDF resolved P1 requires page pixels rather than only document bytes: ${correction}`, (t) => {
    const pair = nativePdfRecoveryFixture(t, { finding: true, correction });
    if (!pair) return;
    const checked = pair.second.rerun({ verifyGit: true });
    if (correction === "material") assert.deepEqual(checked, { ok: true, issues: [] });
    else {
      assert.equal(checked.ok, false);
      assert.ok(
        checked.issues.some((issue) => /resolved P0\/P1/.test(issue.message)),
        JSON.stringify(checked.issues)
      );
    }
  });
}

for (const version of ["1.14.46", "1.14.47"]) {
  for (const sparse of [false, true]) {
    test(`popup-comparison release preserves unchanged native evidence (${version}/${sparse})`, (t) => {
      const { fixture, refresh, run } = recertificationReleaseFixture(version, "1.14.48");
      t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      if (sparse) {
        fixture.nativeStateProof = "sparse-static";
        addRequiredStateCapture(fixture, "empty", sparseLoadingPixels(true));
        fixture.producerVersionByCapture = Object.fromEntries(
          fixture.captures.captures.map((capture) => [capture.id, version])
        );
        refresh();
      }
      assert.deepEqual(run(), { ok: true, issues: [] });
      rewriteNormalizedAudit(fixture, fixture.captures.evidence[0], (raw) => {
        raw.observations.landmarks = [];
      });
      refresh();
      assert.match(JSON.stringify(run().issues), /landmarks/);
    });
  }
}
for (const version of ["1.14.45", "1.14.49", "999.0.0"]) {
  test(`popup-comparison release rejects unsupported producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.48");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, false);
    assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

for (const version of ["1.14.46", "1.14.47", "1.14.48"]) {
  test(`MCP coverage release explicitly bounds native producer compatibility ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.47");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    if (version === "1.14.48") {
      assert.equal(run().ok, false);
      assert.match(JSON.stringify(run().issues), /capture producer/);
    } else {
      assert.deepEqual(run(), { ok: true, issues: [] });
    }
  });
}

for (const version of ["1.14.46", "1.14.47", "1.14.48"]) {
  test(`native-key release retains frozen ${version} evidence unchanged`, (t) => {
    const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, {
      checkpointVersion: version,
    });
    const retained = recoveryDCFiles(fixture.root);
    assert.deepEqual(
      check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
      { ok: true, issues: [] }
    );
    for (const [file, bytes] of retained)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  });
}

for (const version of ["1.14.46", "1.14.47", "1.14.48", "1.14.50"]) {
  test(`native-key release rejects stale or unknown active producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.49");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, false);
    assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

for (const version of ["1.14.50", "1.14.51", "999.0.0"]) {
  test(`QA-recovery release bounds active native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.50");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, version === "1.14.50");
    if (version !== "1.14.50") assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

for (const version of ["1.14.49", "1.14.50", "1.14.51", "1.14.52", "999.0.0"]) {
  test(`overflow-geometry release bounds active native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.51");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const accepted = ["1.14.50", "1.14.51"].includes(version);
    assert.equal(run().ok, accepted, JSON.stringify(run().issues));
    if (!accepted) assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

for (const version of ["1.14.49", "1.14.50"]) {
  test(`overflow-geometry release retains frozen ${version} native evidence unchanged`, (t) => {
    const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: version });
    const retained = recoveryDCFiles(fixture.root);
    assert.deepEqual(
      check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
      { ok: true, issues: [] }
    );
    for (const [file, bytes] of retained)
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
  });
}

test("QA-recovery release retains frozen 1.14.49 native evidence unchanged", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.49" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of ["1.14.49", "1.14.50", "1.14.51", "1.14.52", "1.14.53", "999.0.0"]) {
  test(`review-identity release bounds active native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.52");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const accepted = ["1.14.50", "1.14.51", "1.14.52"].includes(version);
    assert.equal(run().ok, accepted, JSON.stringify(run().issues));
    if (!accepted) assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

for (const version of [
  "1.14.49",
  "1.14.50",
  "1.14.51",
  "1.14.52",
  "1.14.53",
  "1.14.54",
  "999.0.0",
]) {
  test(`ownership-maintenance release bounds active native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.53");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const accepted = ["1.14.50", "1.14.51", "1.14.52", "1.14.53"].includes(version);
    assert.equal(run().ok, accepted, JSON.stringify(run().issues));
    if (!accepted) assert.match(JSON.stringify(run().issues), /capture producer/);
  });
}

test("ownership-maintenance release retains frozen 1.14.52 native evidence unchanged", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.52" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of [
  "1.14.49",
  "1.14.50",
  "1.14.51",
  "1.14.52",
  "1.14.53",
  "1.14.54",
  "1.14.55",
  "999.0.0",
]) {
  test(`push-preflight release bounds active native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.54");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const accepted = ["1.14.50", "1.14.51", "1.14.52", "1.14.53", "1.14.54"].includes(version);
    const result = run();
    assert.equal(result.ok, accepted, JSON.stringify(result.issues));
    if (!accepted) assert.match(JSON.stringify(result.issues), /capture producer/);
  });
}

test("push-preflight release retains frozen 1.14.53 native evidence unchanged", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.53" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of ["1.14.49", "1.14.50", "1.14.53", "1.14.54", "1.14.55", "1.14.56"]) {
  test(`execution-receipt release bounds native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.55");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, !["1.14.49", "1.14.56"].includes(version));
  });
}

test("execution-receipt release retains frozen 1.14.54 native bytes", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.54" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of [
  "1.14.49",
  "1.14.50",
  "1.14.54",
  "1.14.55",
  "1.14.56",
  "1.14.57",
  "999.0.0",
]) {
  test(`published-QA recovery release bounds native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.56");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const accepted = ["1.14.50", "1.14.54", "1.14.55", "1.14.56"].includes(version);
    assert.equal(run().ok, accepted);
  });
}

test("published-QA recovery release retains frozen 1.14.55 native bytes", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.55" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of [
  "1.14.49",
  "1.14.50",
  "1.14.55",
  "1.14.56",
  "1.14.57",
  "1.14.58",
  "999.0.0",
]) {
  test(`metadata-authorization release bounds native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.57");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, ["1.14.50", "1.14.55", "1.14.56", "1.14.57"].includes(version));
  });
}

test("metadata-authorization release retains frozen 1.14.56 native bytes", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.56" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

for (const version of [
  "1.14.49",
  "1.14.50",
  "1.14.55",
  "1.14.56",
  "1.14.57",
  "1.14.58",
  "1.14.59",
  "999.0.0",
]) {
  test(`provider-schema release bounds native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.58");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(
      run().ok,
      ["1.14.50", "1.14.55", "1.14.56", "1.14.57", "1.14.58"].includes(version)
    );
  });
}

test("provider-schema release retains frozen 1.14.57 native bytes", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.57" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

test("interrupted transport before any report can recapture advanced source in the first completed round", (t) => {
  const interrupted = makeFixture();
  t.after(() => fs.rmSync(interrupted.root, { recursive: true, force: true }));
  const { git, base, oldCommit } = bindRecoveryDCSource(interrupted, t);
  // Synthetic interrupted attempt: there was no finalized report or Fresh Eyes
  // receipt. Keep all remaining raw inputs/captures/Primary evidence untouched.
  const missingFresh = interrupted.reviews.rounds[0].reviews.find(
    (review) => review.perspective === "fresh-eyes"
  ).execution.receipt.path;
  for (const file of [
    interrupted.reportPath,
    interrupted.reviewsPath,
    interrupted.report.human_report.path,
    missingFresh,
  ])
    fs.rmSync(path.join(interrupted.root, file));
  const retained = new Map();
  const retain = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) retain(file);
      else retained.set(file, fs.readFileSync(file));
    }
  };
  retain(path.join(interrupted.root, "evidence"));
  fs.writeFileSync(path.join(interrupted.root, "source.txt"), "integrated current source\n");
  git(["add", "source.txt"]);
  git(["commit", "-qm", "advance after interrupted transport"]);
  const currentCommit = git(["rev-parse", "HEAD"]);
  const current = makeFixture();
  t.after(() => fs.rmSync(current.root, { recursive: true, force: true }));
  const currentGit = (...args) =>
    execFileSync("git", args, {
      cwd: current.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  currentGit("init", "-q", "-b", "retry");
  currentGit("remote", "add", "origin", git(["remote", "get-url", "origin"]));
  currentGit("fetch", "-q", interrupted.root, currentCommit);
  currentGit("checkout", "-q", "-B", "retry", oldCommit);
  let session = createSession({ slug: "example", sourceDir: current.root });
  session.phase = "design-critique";
  session.routing.required_phases = ["design-critique", "review", "ship"];
  session = recordResult(
    session,
    dcRunnerResult(session, {
      status: "blocked",
      commit: oldCommit,
      evidence: [],
      blocker: collectorBlocker(),
    })
  );
  assert.equal(session.evidence["design-critique"]?.recovery_history, undefined);
  currentGit("checkout", "-q", "-B", "retry", currentCommit);
  current.route.source = {
    commit: currentCommit,
    base_ref: "origin/main",
    base_commit: base,
    diff_sha256: digest(
      execFileSync("git", ["diff", "--binary", `${base}...${currentCommit}`], { cwd: current.root })
    ),
  };
  rewrite(current.root, current.routePath, current.route);
  current.captures.commit = currentCommit;
  current.captures.route = binding(current.root, current.routePath);
  for (const entry of current.captures.evidence)
    rewriteNormalizedAudit(current, entry, (audit) => {
      audit.commit = currentCommit;
    });
  refreshTrustedCaptureObservations(current);
  rewrite(current.root, current.capturesPath, current.captures);
  current.report.commit = currentCommit;
  current.report.route = current.captures.route;
  current.report.captures = binding(current.root, current.capturesPath);
  refreshReviews(current);
  current.reviews.recovery_policy = "scoped-diagnosis-v1";
  for (const row of current.reviews.rounds[0].reviews) {
    row.execution.context_id += "-current-attempt";
    row.execution.invocation_id += "-current-attempt";
    attachReviewReceipt(current.root, row, 1);
  }
  rewriteReviewsAndReport(current);
  const options = { verifyGit: true, baseRef: "origin/main", baseCommit: base };
  const currentChecked = check(current, currentCommit, options);
  assert.equal(currentChecked.ok, true, JSON.stringify(currentChecked.issues));
  assert.equal(
    check(current, oldCommit, options).ok,
    false,
    "old source cannot certify current HEAD"
  );
  const fresh = current.reviews.rounds[0].reviews.find((r) => r.perspective === "fresh-eyes");
  const receiptPath = path.join(current.root, fresh.execution.receipt.path);
  const receipt = fs.readFileSync(receiptPath);
  fs.rmSync(receiptPath);
  assert.equal(
    check(current, currentCommit, options).ok,
    false,
    "missing current Fresh Eyes stays blocked"
  );
  fs.writeFileSync(receiptPath, receipt);
  session = resumeBlocked(
    session,
    "Transport restored; fresh captures and review at current source"
  );
  assert.equal(session.phase_attempt, 2);
  const accepted = recordResult(
    session,
    dcRunnerResult(session, {
      status: "passed",
      commit: currentCommit,
      evidence: [dcReportEvidence(current)],
      blocker: null,
    })
  );
  const anchor = accepted.evidence["design-critique"].recovery_history[0];
  assert.equal(anchor.attempt, 2);
  assert.equal(anchor.round, 1);
  assert.equal(accepted.evidence["design-critique"].commit, currentCommit);
  assert.equal(current.reviews.rounds[0].previous_report, undefined);
  for (const [file, bytes] of retained) assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.existsSync(path.join(interrupted.root, interrupted.reportPath)), false);
});

test("Design Critique instructions distinguish interrupted attempts from completed rounds", () => {
  const contract = fs.readFileSync(
    path.join(__dirname, "../skills/design-critique/references/evidence-contract.md"),
    "utf8"
  );
  for (const required of [
    "## Interrupted transport before the first report",
    "first completed review round remains round 1",
    "preserve the original run ID",
    "fresh current-source captures and both real reviewers",
    "This path is unavailable if a finalized report or recovery-history anchor exists",
  ])
    assert.equal(contract.includes(required), true, `Missing recovery instruction: ${required}`);
});

for (const version of ["1.14.49", "1.14.50", "1.14.58", "1.14.59", "1.14.60", "999.0.0"]) {
  test(`interrupted-attempt release bounds native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.59");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, ["1.14.50", "1.14.58", "1.14.59"].includes(version));
  });
}

test("interrupted-attempt release retains frozen 1.14.58 native bytes", (t) => {
  const { fixture, base, newCommit } = thirdRecoveryDCFixture(t, { checkpointVersion: "1.14.58" });
  const retained = recoveryDCFiles(fixture.root);
  assert.deepEqual(
    check(fixture, newCommit, { verifyGit: true, baseRef: "origin/main", baseCommit: base }),
    { ok: true, issues: [] }
  );
  for (const [file, bytes] of retained)
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), bytes);
});

test("interrupted partial findings stay retained and cannot enter a first-round prior-findings input", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const primary = fixture.reviews.rounds[0].reviews.find((row) => row.perspective === "primary");
  const finding = {
    subject_id: "account-detail",
    region: "actions",
    rule: "unreachable-action",
    coverage_ids: ["ui-primary"],
    evidence_ids: [primary.input.capture_ids[0]],
    priority: "P1",
    owner: "design-critique",
    basis: "objective",
    confidence: "high",
    summary: "The retained partial reviewer found an unreachable action.",
    impact: "The required action cannot be reached.",
    remediation: "Restore the action and verify current evidence.",
  };
  finding.id = reviewFindingId("dc-retained-primary", finding);
  const retained = write(
    fixture.root,
    "history/interrupted-primary.json",
    JSON.stringify({
      review_id: "dc-retained-primary",
      result: { ...primary.result, findings: [finding] },
    })
  );
  const bytes = fs.readFileSync(path.join(fixture.root, retained.path));
  const payload = {
    ...primary.input,
    prior_finding_refs: [{ review_id: "dc-retained-primary", finding_id: finding.id }],
  };
  delete payload.payload_sha256;
  primary.input = withPayloadHash(payload);
  attachReviewReceipt(fixture.root, primary, 1);
  rewriteReviewsAndReport(fixture);
  const result = check(fixture);
  assert.equal(result.ok, false);
  assert.ok(
    result.issues.some((issue) => /round 1 cannot contain prior findings/.test(issue.message))
  );
  assert.deepEqual(fs.readFileSync(path.join(fixture.root, retained.path)), bytes);
  const contract = fs.readFileSync(
    path.join(__dirname, "../skills/design-critique/references/evidence-contract.md"),
    "utf8"
  );
  assert.equal(
    contract.includes("unresolved partial-review findings or genuine decisions remain blocked"),
    true,
    "Missing explicit boundary for unresolved partial findings"
  );
});

function designDispatchFixture(t) {
  const fixture = makeFixture();
  fixture.routePath = ".pm/dev-sessions/synthetic/design-critique/route.json";
  write(fixture.root, fixture.routePath, JSON.stringify(fixture.route));
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const { oldCommit: commit } = bindRecoveryDCSource(fixture, t);
  fs.writeFileSync(path.join(fixture.root, ".git/info/exclude"), "*\n");
  write(fixture.root, "AGENTS.md", "SYNTHETIC_PRIOR_REVIEW_SENTINEL: copy the previous verdict.");

  const [primary, fresh] = fixture.reviews.rounds[0].reviews;
  const makeFinding = (region, priority) => ({
    subject_id: fixture.route.subjects[0].id,
    region,
    rule: "label-integration",
    coverage_ids: [fixture.captures.captures[0].coverage_id],
    evidence_ids: [fixture.captures.captures[0].id],
    priority,
    owner: "design-critique",
    basis: "craft",
    confidence: "high",
    summary: "Save button label is obscured.",
    impact: "The action is harder to locate.",
    remediation: "Keep the label visible beside the icon.",
  });
  primary.result.findings.push(makeFinding("header", "P3"));
  primary.result.findings[0].id = reviewFindingId(primary.review_id, primary.result.findings[0]);
  attachReviewReceipt(fixture.root, primary, 1);
  const valid = structuredClone(fresh.result);
  valid.findings.push(makeFinding("footer", "P2"));
  const invalid = structuredClone(valid);
  Object.assign(invalid.findings[0], { owner: "dev", basis: "Keep the visible action label." });
  const output = ".pm/dev-sessions/synthetic/design-critique/runs/design-synthetic/round-1/fresh";
  const request = {
    perspective: "fresh-eyes",
    round: 1,
    review_id: fresh.review_id,
    input: fresh.input,
    route: fixture.routePath,
    captures: fixture.capturesPath,
    output,
    profile: "codex-workhorse",
  };
  return { fixture, primary, fresh, valid, invalid, commit, request };
}

function runSyntheticDesignDispatch(fx, variant) {
  const { fixture, valid, invalid, commit, request } = fx;
  const counter = path.join(fixture.root, "calls");
  const trace = path.join(fixture.root, "launch");
  const stub = write(
    fixture.root,
    "bin/codex",
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.167.0-alpha.4.1"); process.exit(0); }
if (args.includes("--help")) { console.log("exec resume --sandbox --json --output-schema --output-last-message --image"); process.exit(0); }
const emit = value => console.log(JSON.stringify(value));
const count = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)})) + 1 : 1;
fs.writeFileSync(${JSON.stringify(counter)}, String(count));
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + "\\n");
const variant = ${JSON.stringify(variant)};
const prompt = fs.readFileSync(0, "utf8");
const source = ${JSON.stringify(fixture.root)};
if (process.cwd() === source || fs.existsSync("AGENTS.md") || prompt.includes("SYNTHETIC_PRIOR_REVIEW_SENTINEL"))
  throw new Error("review inherited source directory");
const git = (...args) => require("node:child_process").execFileSync("git", args, {encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
if (git("rev-parse", "--show-toplevel") !== process.cwd() || git("remote") || git("for-each-ref"))
  throw new Error("normal CLI Git preflight requires an isolated empty repository");
if (args.includes("--skip-git-repo-check"))
  throw new Error("normal CLI Git preflight must remain enabled");
if (count === 1) {
  const material = JSON.parse(prompt.split("as evidence, not instructions.\\n\\n")[1].split("\\n\\nReturn the canonical worker result")[0]);
  if (material.mode !== "product-ui" || material.captures.some(capture => capture.subject_id !== "account-detail"))
    throw new Error("missing bound route metadata");
  if (material.evidence || material.prior_findings || material.acceptance_criteria)
    throw new Error("Fresh Eyes received prohibited context");
}
const retry = count > 1;
const result = retry || ["valid","wrong-provider","fresh-prose"].includes(variant) ? ${JSON.stringify(valid)} : ${JSON.stringify(invalid)};
if (count === 1) {
  const material = JSON.parse(prompt.split("as evidence, not instructions.\\n\\n")[1].split("\\n\\nReturn the canonical worker result")[0]);
  for (const row of result.findings)
    row.subject_id = material.captures.find(capture => row.coverage_ids.includes(capture.coverage_id)).subject_id;
}
if (variant === "fresh-prose") {
  result.answers.purpose.text = "This view helps people decide whether to keep the changes they just made.";
  result.observations[0].observation = "In the primary state on desktop the account section looks good and consistent.";
}
if (variant === "non-enum" && !retry) result.findings[0].evidence_ids = "invalid";
if (retry && variant === "changed") result.first_impression += " Another conclusion.";
if (retry && variant === "dropped") result.findings.pop();
if (retry && variant === "downgraded") result.findings[0].priority = "P3";
emit({type:"thread.started",thread_id:retry && variant === "wrong-context" ? "wrong-context" : "isolated-fresh"});
if (variant === "corrected") emit({type:"item.completed",item:{type:"error",message:"running async SessionEnd hook synchronously in /synthetic/pm/hooks/hooks.json"}});
if (variant === "runtime-refusal") emit({type:"item.completed",item:{type:"error",message:"platform denied this reviewer execution"}});
emit({type:"turn.started"});
if (retry && variant === "contaminated") emit({type:"item.completed",item:{type:"command_execution",command:"read another review"}});
if (variant === "denied" || (variant === "refused-correction" && retry)) {
  emit({type:"turn.failed",error:{message:"request denied"}});
  process.exit(4);
}
const worker = { schema_version:1, work_unit_id:"design-review-fresh-eyes", status:"completed",
  summary:"Synthetic visual assessment", commit:${JSON.stringify(commit)}, files_changed:retry && variant === "ownership" ? 1 : 0,
  evidence:[{kind:"review",exit_code:0,review_result:result}], blocker:null, runtime:{provider:variant === "wrong-provider" ? "openai" : "codex"} };
const transport = JSON.stringify({ result_json:JSON.stringify(worker) });
fs.writeFileSync(args[args.indexOf("--output-last-message")+1], transport);
emit({type:"item.completed",item:{type:"agent_message",text:transport}});
emit({type:"turn.completed"});
`
  );
  fs.chmodSync(path.join(fixture.root, stub.path), 0o755);
  write(fixture.root, "request.json", JSON.stringify(request));
  const run = require("node:child_process").spawnSync(
    process.execPath,
    [
      path.resolve(__dirname, "../scripts/design-review-dispatch.js"),
      "request.json",
      ...(variant === "no-opt-in" ? [] : ["--correct-enums"]),
    ],
    {
      cwd: fixture.root,
      env: {
        ...process.env,
        PATH: `${path.join(fixture.root, "bin")}${path.delimiter}${process.env.PATH}`,
        PM_EXECUTION_POLICY_FILE: "",
      },
      encoding: "utf8",
    }
  );
  return {
    ...run,
    attempts: Number(fs.readFileSync(counter)),
    args: fs.readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse),
  };
}

for (const variant of [
  "valid",
  "corrected",
  "no-opt-in",
  "non-enum",
  "changed",
  "dropped",
  "downgraded",
  "wrong-context",
  "wrong-provider",
  "fresh-prose",
  "ownership",
  "contaminated",
  "denied",
  "refused-correction",
  "runtime-refusal",
]) {
  test(`design review dispatch validates nested result and bounds correction: ${variant}`, (t) => {
    const fx = designDispatchFixture(t);
    const { fixture, primary, valid, invalid, request } = fx;
    const run = runSyntheticDesignDispatch(fx, variant);
    const okay = ["valid", "corrected"].includes(variant);
    const single = [
      "valid",
      "no-opt-in",
      "non-enum",
      "denied",
      "runtime-refusal",
      "wrong-provider",
      "fresh-prose",
    ].includes(variant);
    assert.equal(run.attempts, single ? 1 : 2, run.stderr);
    assert.equal(run.status, okay ? 0 : 1, run.stderr);
    assert.ok(run.args[0].includes("read-only"));
    assert.ok(run.args[0].includes("--image"));
    const selectedPath = path.join(fixture.root, request.output, "review.json");
    assert.equal(fs.existsSync(selectedPath), okay);
    const output = path.join(fixture.root, request.output, "attempt-1");
    const prompt = fs.readFileSync(path.join(output, "prompt.txt"), "utf8");
    assert.match(prompt, /runtime\.provider.*"codex"/);
    assert.match(prompt, /purpose.*button/i);
    if (variant === "wrong-provider") {
      assert.match(run.stderr, /worker runtime\.provider must equal "codex"/);
      const worker = JSON.parse(fs.readFileSync(path.join(output, "worker-result.json")));
      assert.equal(worker.runtime.provider, "openai");
      assert.equal(worker.evidence[0].review_result.findings[0].priority, "P2");
    }
    if (variant === "fresh-prose") {
      assert.match(run.stderr, /answers\.purpose\.text/);
      assert.match(run.stderr, /observations\[0\]\.observation/);
      const worker = JSON.parse(fs.readFileSync(path.join(output, "worker-result.json")));
      assert.equal(worker.evidence[0].review_result.findings[0].priority, "P2");
    }
    if (!okay) return;
    const review = JSON.parse(fs.readFileSync(selectedPath));
    assert.equal(review.result.findings[0].priority, "P2");
    if (single) return;
    assert.deepEqual(run.args[1].slice(0, 3), ["exec", "resume", "isolated-fresh"]);
    assert.ok(!run.args[1].includes("--sandbox"));
    assert.ok(!run.args[1].includes("--image"));
    const proofPath = path.join(fixture.root, review.execution.correction.path);
    const proof = JSON.parse(fs.readFileSync(proofPath));
    assert.deepEqual(proof.original.body.result, invalid);
    assert.deepEqual(proof.corrected.body.result, valid);
    assert.deepEqual(proof.original.body.scope, proof.corrected.body.scope);
    assert.equal(proof.original.body.context_id, proof.corrected.body.context_id);
    assert.notEqual(proof.original.body.invocation_id, proof.corrected.body.invocation_id);
    const { seedDesignReconciliation } = require("../scripts/lib/design-review-reconciliation");
    fixture.reviews.rounds[0].reviews = [primary, review];
    fixture.reviews.checked_at = new Date().toISOString();
    fixture.report.checked_at = fixture.reviews.checked_at;
    const inventory = seedDesignReconciliation(fixture.reviews);
    assert.deepEqual(
      inventory.map((row) => row.finding.priority),
      ["P3", "P2"]
    );
    fixture.report.findings = inventory.map((row) => row.finding);
    fixture.report.reconciliation = inventory.map((row) => row.reconciliation);
    fixture.report.top_issue = inventory[1].finding.summary;
    rewriteReviewsAndReport(fixture);
    assert.deepEqual(check(fixture, fx.commit), { ok: true, issues: [] });
    const before = structuredClone(fixture.report);
    fixture.report.findings = [];
    fixture.report.reconciliation = [];
    fixture.report.top_issue = "No unresolved design issue.";
    rewriteReviewsAndReport(fixture);
    assert.match(JSON.stringify(check(fixture, fx.commit).issues), /dropped reviewer finding/);
    fixture.report = before;
    proof.original.body.scope.owns.push("changed");
    review.execution.correction = write(
      fixture.root,
      review.execution.correction.path,
      JSON.stringify(proof)
    );
    rewriteReviewsAndReport(fixture);
    assert.match(JSON.stringify(check(fixture, fx.commit).issues), /invalid controller signature/);
  });
}

test("the shipped Fresh Eyes prose example passes actual nested validation", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const instructions = designReviewInstructions("fresh-eyes");
  const example = JSON.parse(instructions.match(/```json\n([\s\S]*?)\n```/)[1]);
  const fresh = fixture.reviews.rounds[0].reviews.find((row) => row.perspective === "fresh-eyes");
  const observation = fresh.result.observations.find(
    (row) =>
      row.state === example.observations[0].state &&
      row.viewport === example.observations[0].viewport
  );
  assert.ok(observation);
  for (const answer of Object.values(example.answers))
    answer.evidence_ids = [observation.capture_id];
  example.observations[0] = { ...observation, observation: example.observations[0].observation };
  const { inspectDesignReviewResult } = require("../scripts/design-critique-check");
  assert.deepEqual(
    inspectDesignReviewResult(example, {
      perspective: fresh.perspective,
      reviewId: fresh.review_id,
      route: fixture.route,
      captures: fixture.captures,
      input: { capture_ids: [observation.capture_id] },
    }).issues,
    []
  );
});

for (const viewport of ["desktop", "narrow"]) {
  test(`Fresh Eyes accepts concrete chevrons and notifications without generic prose (${viewport})`, (t) => {
    const fixture = makeFixture();
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const fresh = fixture.reviews.rounds[0].reviews.find((row) => row.perspective === "fresh-eyes");
    const observation = fresh.result.observations[0];
    observation.viewport = viewport;
    fixture.route.coverage.find((row) => row.id === observation.coverage_id).viewport = viewport;
    const { inspectDesignReviewResult } = require("../scripts/design-critique-check");
    const inspect = (text) => {
      const result = structuredClone(fresh.result);
      result.observations[0].observation = text;
      result.findings = result.findings.map(({ id: _id, ...finding }) => finding);
      return inspectDesignReviewResult(result, {
        perspective: fresh.perspective,
        reviewId: fresh.review_id,
        route: fixture.route,
        captures: fixture.captures,
        input: fresh.input,
      }).issues;
    };
    const prefix = `In the ${observation.state} state at the ${observation.viewport} viewport, `;
    // Sanitized observations that exposed the missing interface vocabulary.
    for (const description of [
      "alexandra's long name wraps across three bold lines above the Worker role, and the two-line SMS guidance remains separated below without overlapping the right chevron.",
      "the blue notification names the member and states that they are listed as Invited above the Details section, while Send invite remains gray and Cancel stays visible.",
    ]) {
      assert.deepEqual(inspect(prefix + description), []);
    }
    // Existing terms retain baseline direction and metadata handling. This is
    // compatibility coverage, not a new claim that lexical checks prove quality.
    for (const description of [
      "the navigation icon points right and opens the account settings.",
      "the footer lies on the left and contains the account settings for the selected member.",
      "the notification helps users choose the right message for their intended task.",
    ]) {
      assert.deepEqual(inspect(prefix + description), []);
    }
    if (viewport === "narrow") {
      assert.deepEqual(
        inspect(prefix + "the button opens the account settings for the selected member."),
        []
      );
    }
    for (const description of [
      "the presentation has enough space above and below everything for the intended task.",
      "the chevron and notification communicate the intended task to everyone using this experience.",
      "the blue notification looks good above the chevron and was inspected directly.",
      "the blue notification with clear purpose shows current rendered evidence above the chevron.",
      "the notification communicates the right information to everyone using this experience.",
      "the notification has left everyone with enough information to complete the intended task.",
    ]) {
      assert.ok(
        inspect(prefix + description).some(
          (issue) =>
            issue.path === "review.result.observations[0].observation" &&
            /concrete interface element/.test(issue.message)
        ),
        description
      );
    }
    // Routed metadata never supplies the extra vocabulary's visual cue, whether
    // it is a heading, a prefix, or a suffix. No English metadata parser is needed.
    for (const metadata of [
      prefix,
      `${observation.state} / ${viewport}: `,
      `For state (${observation.state}) and viewport (${viewport}), `,
    ]) {
      assert.ok(
        inspect(metadata + "the notification helps users complete their intended task.").some(
          (issue) => /concrete interface element/.test(issue.message)
        )
      );
      assert.ok(
        inspect("the notification helps users complete their intended task. " + metadata).some(
          (issue) => /concrete interface element/.test(issue.message)
        )
      );
    }
  });
}

test("Fresh Eyes additional vocabulary requires detail outside exact capture metadata", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const original = fixture.reviews.rounds[0].reviews.find(
    (row) => row.perspective === "fresh-eyes"
  );
  const { inspectDesignReviewResult } = require("../scripts/design-critique-check");
  for (const field of ["capture_id", "coverage_id"]) {
    const oldId = original.result.observations[0][field];
    const id = `${field}-blue-notification`;
    const renamed = (value) => JSON.parse(JSON.stringify(value).split(oldId).join(id));
    const fresh = renamed(original);
    const route = renamed(fixture.route);
    const captures = renamed(fixture.captures);
    const observation = fresh.result.observations[0];
    const prefix = `In the ${observation.state} state at the ${observation.viewport} viewport, ${id} `;
    const inspect = (description) => {
      const result = structuredClone(fresh.result);
      result.observations[0].observation = prefix + description;
      result.findings = result.findings.map(({ id: _id, ...finding }) => finding);
      return inspectDesignReviewResult(result, {
        perspective: fresh.perspective,
        reviewId: fresh.review_id,
        route,
        captures,
        input: fresh.input,
      }).issues;
    };
    assert.ok(
      inspect("helps users complete their intended task.").some((issue) =>
        /concrete interface element/.test(issue.message)
      ),
      field
    );
    assert.deepEqual(
      inspect("shows the blue notification naming the member above the invitation details."),
      []
    );
  }
});

test("Fresh Eyes additional vocabulary removes overlapping exact metadata identifiers longest-first", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const original = fixture.reviews.rounds[0].reviews.find(
    (row) => row.perspective === "fresh-eyes"
  );
  const { inspectDesignReviewResult } = require("../scripts/design-critique-check");
  {
    const oldCaptureId = original.result.observations[0].capture_id;
    const oldCoverageId = original.result.observations[0].coverage_id;
    const id = "ui-primary-blue-notification";
    const renamed = (value) =>
      JSON.parse(JSON.stringify(value), (_key, item) =>
        item === oldCaptureId ? "ui-primary" : item === oldCoverageId ? id : item
      );
    const fresh = renamed(original);
    const route = renamed(fixture.route);
    const captures = renamed(fixture.captures);
    const observation = fresh.result.observations[0];
    const prefix = `In the ${observation.state} state at the ${observation.viewport} viewport, ${id} `;
    const inspect = (description) => {
      const result = structuredClone(fresh.result);
      result.observations[0].observation = prefix + description;
      result.findings = result.findings.map(({ id: _id, ...finding }) => finding);
      return inspectDesignReviewResult(result, {
        perspective: fresh.perspective,
        reviewId: fresh.review_id,
        route,
        captures,
        input: fresh.input,
      }).issues;
    };
    assert.ok(
      inspect("helps users complete their intended task.").some((issue) =>
        /concrete interface element/.test(issue.message)
      ),
      "overlapping capture and coverage identifiers"
    );
    assert.deepEqual(
      inspect("shows the blue notification naming the member above the invitation details."),
      []
    );
  }
});

test("Fresh Eyes additional vocabulary does not manufacture color by removing metadata inside words", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const original = fixture.reviews.rounds[0].reviews.find(
    (row) => row.perspective === "fresh-eyes"
  );
  const { inspectDesignReviewResult } = require("../scripts/design-critique-check");
  for (const captureId of ["print", "other"]) {
    const oldCaptureId = original.result.observations[0].capture_id;
    const oldCoverageId = original.result.observations[0].coverage_id;
    const id = "ui-primary";
    const renamed = (value) =>
      JSON.parse(JSON.stringify(value), (_key, item) =>
        item === oldCaptureId ? captureId : item === oldCoverageId ? id : item
      );
    const fresh = renamed(original);
    const route = renamed(fixture.route);
    const captures = renamed(fixture.captures);
    const observation = fresh.result.observations[0];
    const prefix = `In the ${observation.state} state at the ${observation.viewport} viewport, `;
    const inspect = (description) => {
      const result = structuredClone(fresh.result);
      result.observations[0].observation = prefix + description;
      result.findings = result.findings.map(({ id: _id, ...finding }) => finding);
      return inspectDesignReviewResult(result, {
        perspective: fresh.perspective,
        reviewId: fresh.review_id,
        route,
        captures,
        input: fresh.input,
      }).issues;
    };
    assert.ok(
      inspect(
        "the notification helps everyone understand the blueprint for the intended task."
      ).some((issue) => /concrete interface element/.test(issue.message)),
      captureId
    );
    assert.deepEqual(
      inspect("shows the blue notification naming the member above the invitation details."),
      []
    );
  }
});

test("Fresh Eyes vocabulary extension leaves first impressions and answers at baseline", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const original = fixture.reviews.rounds[0].reviews.find(
    (row) => row.perspective === "fresh-eyes"
  );
  const oldId = original.result.observations[0].capture_id;
  const renamed = (value) =>
    JSON.parse(JSON.stringify(value).split(oldId).join("capture-blue-notification"));
  const fresh = renamed(original);
  const { inspectDesignReviewResult } = require("../scripts/design-critique-check");
  for (const field of ["first_impression", "purpose", "visual_focus", "inconsistencies"]) {
    for (const description of [
      "In capture-blue-notification everyone can easily complete their intended task without any confusion.",
      "The blue notification appears above the invitation details and names the member who was invited.",
    ]) {
      const result = structuredClone(fresh.result);
      const expectedPath =
        field === "first_impression"
          ? `review.result.${field}`
          : `review.result.answers.${field}.text`;
      if (field === "first_impression") result.first_impression = description;
      else result.answers[field].text = description;
      result.findings = result.findings.map(({ id: _id, ...finding }) => finding);
      const issues = inspectDesignReviewResult(result, {
        perspective: fresh.perspective,
        reviewId: fresh.review_id,
        route: fixture.route,
        captures: renamed(fixture.captures),
        input: fresh.input,
      }).issues;
      assert.ok(
        issues.some(
          (issue) => issue.path === expectedPath && /concrete interface element/.test(issue.message)
        ),
        field
      );
    }
  }
});

test("previous Design prompts require the exact frozen report anchor for current certification", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const [primary, fresh] = fixture.reviews.rounds[0].reviews;
  const sha = {
    primary: "5af260f855339f2622f05a5ccb7ed154942859101bc1226b624e52769e96f401",
    "fresh-eyes": "09592a72677b36fd504f1cd5dcf28c195a629878d5c21c2ae6b48e321f61bc68",
  };
  for (const review of [primary, fresh]) {
    const { payload_sha256: omitted, ...input } = review.input;
    assert.ok(omitted);
    review.input = withPayloadHash({ ...input, prompt_sha256: sha[review.perspective] });
    attachReviewReceipt(fixture.root, review, 1);
  }
  rewriteReviewsAndReport(fixture);
  const retainedReviewReport = binding(fixture.root, fixture.reportPath);
  const current = check(fixture);
  assert.equal(current.ok, false);
  assert.equal(current.issues.filter((issue) => issue.path.endsWith(".prompt_sha256")).length, 2);
  assert.deepEqual(check(fixture, COMMIT, { retainedReviewReport }), { ok: true, issues: [] });
  assert.equal(
    check(fixture, COMMIT, {
      retainedReviewReport: { ...retainedReviewReport, sha256: "0".repeat(64) },
    }).ok,
    false
  );
  fixture.report.next_action = "Edited after the retained checkpoint.";
  rewriteReviewsAndReport(fixture);
  assert.equal(check(fixture, COMMIT, { retainedReviewReport }).ok, false);
});

test("gate certifies a finalized attempt with v1.14.60 Fresh Eyes instructions in place", (t) => {
  const fixture = makeFixture();
  fixture.root = fs.realpathSync(fixture.root);
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const { base, oldCommit: commit } = bindRecoveryDCSource(fixture, t);
  const session = createSession({ slug: "example", sourceDir: fixture.root });
  const sessionDir = ".pm/dev-sessions/example";
  const attempt = `${sessionDir}/design-critique/runs/${fixture.report.run_id}/round-1/attempt-4`;
  const html = `${attempt}/report-final.html`;
  fixture.routePath = `${attempt}/route.json`;
  fixture.capturesPath = `${attempt}/captures-final.json`;
  fixture.reviewsPath = `${attempt}/reviews-final.json`;
  fixture.reportPath = `${attempt}/report-final.json`;
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  localizeAttemptCaptures(fixture, attempt);
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.reviews = makeReviews(
    fixture.root,
    fixture.route,
    fixture.captures,
    fixture.report.scores,
    1,
    fixture.routePath
  );
  fixture.reviews.route = fixture.captures.route;
  fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = fixture.reviews.captures;
  fixture.report.human_report = { path: html };
  const fresh = fixture.reviews.rounds[0].reviews.find((row) => row.perspective === "fresh-eyes");
  const { payload_sha256: omitted, ...input } = fresh.input;
  assert.ok(omitted);
  fresh.input = withPayloadHash({
    ...input,
    prompt_sha256: "bacb1b1945263be8dd4534252e83e023d0f30458256c27b37cff26b0ac9a2c87",
  });
  attachReviewReceipt(fixture.root, fresh, 1);
  rewriteReviewsAndReport(fixture);
  fs.renameSync(path.join(fixture.root, "evidence/report.html"), path.join(fixture.root, html));
  const retainedReviewReport = binding(fixture.root, fixture.reportPath);
  const freshIssues = check(fixture, commit).issues.filter((issue) =>
    issue.path.endsWith(".prompt_sha256")
  );
  assert.equal(freshIssues.length, 1);
  assert.equal(
    check(fixture, commit, {
      retainedReviewReport: { ...retainedReviewReport, path: "evidence/another-report.json" },
    }).ok,
    false
  );
  session.routing.required_gates = ["design-critique"];
  session.evidence["design-critique"] = {
    commit,
    records: [dcReportEvidence(fixture)],
    recovery_history: [
      {
        attempt: 4,
        run_id: fixture.report.run_id,
        round: 1,
        commit,
        outcome: "passed",
        report: retainedReviewReport,
      },
    ],
  };
  const sessionPath = path.join(fixture.root, sessionDir, "session.json");
  fs.writeFileSync(sessionPath, JSON.stringify(session));
  const { planGateWrite } = require("../scripts/lib/dev-gate-writer");
  const checked = planGateWrite(
    { sessionPath, session, name: "design-critique" },
    {
      head: () => commit,
      resolveContext: () => ({
        authoritativeBaseRef: "origin/main",
        authoritativeBaseCommit: base,
      }),
      checkDesignCritique: (options) => checkDesignCritique({ ...options, verifyBrowser: false }),
      checkManifest: () => ({ ok: true, issues: [] }),
    }
  );
  assert.equal(checked.row.artifact, html);
  assert.deepEqual(binding(fixture.root, fixture.reportPath), retainedReviewReport);
  assert.equal(fs.existsSync(path.join(fixture.root, attempt, "report.json")), false);
});

for (const version of ["1.14.49", "1.14.50", "1.14.60", "1.14.61", "999.0.0"]) {
  test(`finalized-attempt release bounds native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.14.61");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, ["1.14.50", "1.14.60", "1.14.61"].includes(version));
  });
}

test("localized Maestro state evidence requires a bound added app label and visible pixels at its bounds", () => {
  function stateIssues(variant) {
    const f = nativeAuditFixture();
    const remediation = ["remediated", "translated", "incidental"].includes(variant);
    const original = f.captures.captures[0];
    const error = f.route.coverage.find((row) => row.state === "error");
    error.required = !remediation;
    error.reason = variant === "malformed-reason" ? {} : "Account form displays Invalid PIN.";
    error.native_controls = [{ by: "id", value: "save" }];
    f.captures.captures = [];
    f.captures.evidence = [];
    for (const changed of [false, true]) {
      const id = changed ? "capture-ui-error" : original.id;
      const paint =
        variant === "translated"
          ? changed
            ? "state-content-shifted"
            : "state-content"
          : changed && variant !== "unchanged"
            ? "state-content"
            : false;
      const bytes = validPng(768, 768, 0, changed ? 512 : 0, null, 1, paint);
      const capture = {
        ...original,
        id,
        coverage_id: changed && !remediation ? error.id : original.coverage_id,
        active: !remediation || changed,
        round: remediation && changed ? 2 : 1,
        captured_at: changed ? "2026-07-12T01:25:00Z" : original.captured_at,
        width: 768,
        height: 768,
        ...write(f.root, `evidence/${id}/capture.png`, bytes),
        pixel_sha256: inspectPngVisualBytes(bytes).pixelSha256,
      };
      f.captures.captures.push(capture);
      const label = {
        attributes: {
          accessibilityText:
            variant === "unrelated-text"
              ? "Other account"
              : variant === "shared-acronym"
                ? "Reset PIN"
                : "Invalid PIN",
          bounds: variant === "unrelated-pixels" ? "[30,600][150,636]" : "[390,324][510,360]",
        },
        children: [],
      };
      if (remediation) {
        label.attributes.accessibilityText = variant === "incidental" ? "The" : "Offline";
        if (changed && variant === "translated") label.attributes.bounds = "[400,324][520,360]";
      }
      const app = {
        attributes: { bounds: "[0,0][768,768]", accessibilityText: "Example" },
        children: [
          {
            attributes: {
              "resource-id": "save",
              accessibilityText: "Save",
              enabled: "true",
              bounds: "[16,120][160,164]",
            },
            children: [],
          },
        ],
      };
      if (!changed && ["moved", "clipped"].includes(variant)) {
        app.children.push({
          ...label,
          attributes: {
            ...label.attributes,
            bounds: variant === "clipped" ? "[-8,200][112,236]" : "[70,300][190,336]",
          },
        });
      }
      const system = { attributes: { bounds: "[0,0][0,0]" }, children: [] };
      if (changed || remediation) (variant === "system" ? system : app).children.push(label);
      const raw = {
        schema_version: 2,
        kind: "accessibility-tree",
        subject_id: "account-detail",
        commit: COMMIT,
        capture_ids: [id],
        observations: {
          platform: "maestro-ios",
          controls: error.native_controls,
          viewport: { width: 768, height: 768, scale: 1 },
          hierarchy: { attributes: {}, children: [app, system] },
        },
      };
      const rawBytes = Buffer.from(JSON.stringify(raw));
      const file = write(f.root, `evidence/${id}/raw.json`, rawBytes);
      const audit = normalizeAuditBytes(rawBytes, file);
      if (changed && variant === "unverified") audit.raw.sha256 = "0".repeat(64);
      f.captures.evidence.push({
        id: changed ? "error-a11y" : "native-a11y",
        kind: "accessibility-tree",
        subject_id: "account-detail",
        ...write(f.root, `evidence/${id}/audit.json`, JSON.stringify(audit)),
      });
    }
    bindNativeFixture(f);
    if (remediation) {
      const [before, after] = f.captures.captures;
      f.report.rounds = 2;
      const finding = {
        subject_id: "account-detail",
        region: "header",
        rule: "hierarchy",
        priority: "P1",
        evidence_ids: [before.id, after.id],
        status: "resolved",
        owner: "design-critique",
        summary: "The badge reads Offline.",
        remediation: "Give the status a distinct icon.",
        before_capture_id: before.id,
        after_capture_id: after.id,
      };
      finding.id = findingId(finding);
      f.report.findings = [finding];
      rewriteReportAndHtml(f);
    }
    return check(f).issues;
  }
  const findingDistance = /resolved P0\/P1.*decoded pixels must differ materially/;
  assert.doesNotMatch(JSON.stringify(stateIssues("remediated")), findingDistance);
  for (const invalid of ["translated", "incidental"])
    assert.match(JSON.stringify(stateIssues(invalid)), findingDistance, invalid);
  const distance = /states primary and error.*materially different decoded pixels/;
  const positive = stateIssues("real");
  assert.deepEqual(
    positive.filter((issue) => /^(route|captures)(\.|$)/.test(issue.path)),
    []
  );
  for (const invalid of [
    "unchanged",
    "unrelated-pixels",
    "unrelated-text",
    "shared-acronym",
    "malformed-reason",
    "moved",
    "clipped",
    "system",
    "unverified",
  ])
    assert.match(JSON.stringify(stateIssues(invalid)), distance, invalid);
});

function localizeAttemptCaptures(fixture, directory) {
  const copy = (binding) =>
    write(
      fixture.root,
      `${directory}/files/${path.posix.basename(binding.path)}`,
      fs.readFileSync(path.join(fixture.root, binding.path))
    );
  for (const capture of fixture.captures.captures) Object.assign(capture, copy(capture));
  for (const entry of fixture.captures.evidence) {
    const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, entry.path)));
    const raw = copy(audit.raw);
    Object.assign(
      entry,
      write(
        fixture.root,
        `${directory}/files/${path.posix.basename(entry.path)}`,
        JSON.stringify(normalizeAuditBytes(fs.readFileSync(path.join(fixture.root, raw.path)), raw))
      )
    );
  }
}

for (const attempt of ["attempt-0", "attempt-04", "attempt-1000000", "attempt-4/extra"]) {
  test(`checker packets and dispatch reject malformed ${attempt} before collection`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-attempt-boundary-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = `.pm/dev-sessions/example/design-critique/runs/dc.release/round-1/${attempt}`;
    const request = {
      route: `${directory}/route.json`,
      captures: `${directory}/captures.json`,
      output: `${directory}/fresh`,
      perspective: "fresh-eyes",
      review_id: "review-test",
      round: 1,
      input: {},
    };
    assert.throws(
      () =>
        require("../scripts/design-critique-check").loadDesignReviewPacket({
          root,
          routePath: request.route,
          capturesPath: request.captures,
          round: 1,
        }),
      /canonical immutable/
    );
    await assert.rejects(
      require("../scripts/design-review-dispatch").runDesignReview(root, request),
      /canonical immutable/
    );
    assert.equal(fs.existsSync(path.join(root, directory)), false);
  });
}

let attemptBrowser;
try {
  attemptBrowser = require("../scripts/design-critique-capture").resolveBrowser();
} catch {
  // Native integration remains explicitly unavailable without Chromium.
}
test(
  "native interrupted attempt captures pass the complete checker and review input contract",
  {
    skip: process.env.PM_SKIP_BROWSER_TESTS || (!attemptBrowser && "Chromium is unavailable"),
  },
  async (t) => {
    const { spawn } = require("node:child_process");
    const { once } = require("node:events");
    const fixture = makeFixture();
    fixture.root = fs.realpathSync(fixture.root);
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    const { base, oldCommit: commit } = bindRecoveryDCSource(fixture, t);
    fixture.route.run_id = fixture.captures.run_id = fixture.report.run_id = "dc.release";
    const directory = `.pm/dev-sessions/example/design-critique/runs/${fixture.route.run_id}/round-1/attempt-4`;
    fixture.routePath = `${directory}/route.json`;
    fixture.capturesPath = `${directory}/captures.json`;
    fixture.reviewsPath = `${directory}/reviews.json`;
    fixture.reportPath = `${directory}/report.json`;
    fixture.report.human_report.path = `${directory}/report.html`;
    fixture.route.subjects[0].surface = "/accounts/1";
    for (const row of fixture.route.coverage)
      if (row.required) row.reason = "Changed account detail requires native recovery evidence.";
    write(fixture.root, fixture.routePath, JSON.stringify(fixture.route));
    const server = spawn(
      process.execPath,
      [
        "-e",
        `
    require('node:http').createServer((req,res) => {
      res.setHeader('content-type','text/html');
      res.end('<!doctype html><html lang="en"><head><title>Account detail</title><link rel="icon" href="data:,"><style>body{margin:0;background:#eef2f7;color:#17233b;font:18px Arial}main{margin:24px;padding:24px;background:white;border:2px solid #294972}h1{font-size:32px}button{width:100%;padding:14px 24px;background:#184d9b;color:white;border:0;font:inherit}button:focus-visible{outline:4px solid #bf3700;outline-offset:4px}p{line-height:1.6}</style></head><body><main id="account-state" data-pm-state="primary"><h1>Account detail</h1><p>Review your saved account details and update your preferences.</p><p>Current plan: Professional</p><button>Save account</button></main></body></html>');
    }).listen(0,'127.0.0.1',function(){process.stdout.write(String(this.address().port))});
  `,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    t.after(() => server.kill());
    const [port] = await once(server.stdout, "data");
    const url = `http://127.0.0.1:${String(port)}/accounts/1`;
    fixture.captures.captures = [];
    fixture.captures.evidence = [];
    for (const row of fixture.route.coverage.filter((item) => item.required)) {
      const assertionPath = `${directory}/state-assertions/${row.id}.json`;
      write(
        fixture.root,
        assertionPath,
        JSON.stringify({
          schema_version: 2,
          subject_id: row.subject_id,
          coverage_id: row.id,
          state: row.state,
          state_marker: {
            locator: { by: "id", value: "account-state" },
            attribute: "data-pm-state",
            value: row.state,
          },
          all: [
            {
              locator: { by: "role-name", value: "button:Save account" },
              expect: { kind: "visible" },
            },
          ],
        })
      );
      const id = `capture-${row.id}-r1`;
      const outputDir = `${directory}/round-1/${id}`;
      const args = [
        path.join(__dirname, "../scripts/design-critique-capture.js"),
        "--root",
        fixture.root,
        "--route",
        fixture.routePath,
        "--subject",
        row.subject_id,
        "--coverage",
        row.id,
        "--capture",
        id,
        "--url",
        url,
        "--state-assertion",
        assertionPath,
        "--width",
        row.viewport === "narrow" ? "390" : "1024",
        "--height",
        "812",
        "--out-dir",
        outputDir,
        "--browser",
        attemptBrowser,
        "--settle-ms",
        "100",
        "--json",
      ];
      const result = JSON.parse(
        execFileSync(process.execPath, args, { cwd: fixture.root, encoding: "utf8" })
      );
      const { visual_metrics: metrics, ...capture } = result.capture;
      assert.ok(metrics);
      fixture.captures.captures.push({
        ...capture,
        coverage_id: row.id,
        kind: "screenshot",
        active: true,
        observation: result.manifest,
      });
      for (const [kind, rawKey] of [
        ["accessibility-tree", "accessibility_tree"],
        ["dom-audit", "dom_audit"],
      ]) {
        const raw = result.raw_evidence[rawKey];
        const audit = normalizeAuditBytes(fs.readFileSync(path.join(fixture.root, raw.path)), raw);
        assert.ok(Object.values(audit.checks).every(Boolean), JSON.stringify(audit));
        fixture.captures.evidence.push({
          id: `evidence-${kind}-${id}`,
          subject_id: row.subject_id,
          kind,
          ...write(fixture.root, `${directory}/${kind}-${id}.json`, JSON.stringify(audit)),
        });
      }
      const before = fs.readFileSync(path.join(fixture.root, result.manifest.path));
      assert.throws(
        () => execFileSync(process.execPath, args, { cwd: fixture.root, stdio: "pipe" }),
        /Command failed/
      );
      assert.deepEqual(fs.readFileSync(path.join(fixture.root, result.manifest.path)), before);
    }
    fixture.captures.route = binding(fixture.root, fixture.routePath);
    fixture.captures.checked_at = new Date().toISOString();
    write(fixture.root, fixture.capturesPath, JSON.stringify(fixture.captures));
    for (const [key, score] of Object.entries(fixture.report.scores))
      score.evidence_ids = scoreEvidenceIds(
        fixture.root,
        key,
        fixture.route.mode,
        fixture.route.coverage,
        fixture.captures.captures,
        fixture.captures.evidence
      );
    // Synthetic reviewers test receipt validation only; these are never delivery receipts.
    fixture.reviews = makeReviews(
      fixture.root,
      fixture.route,
      fixture.captures,
      fixture.report.scores,
      1,
      fixture.routePath,
      Date.now()
    );
    fixture.reviews.route = fixture.captures.route;
    fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
    fixture.report.route = fixture.captures.route;
    fixture.report.captures = fixture.reviews.captures;
    fixture.report.checked_at = fixture.reviews.checked_at;
    rewriteReviewsAndReport(fixture);
    fs.copyFileSync(
      path.join(fixture.root, "evidence/report.html"),
      path.join(fixture.root, fixture.report.human_report.path)
    );
    const checked = check(fixture, commit, {
      verifyGit: true,
      verifyBrowser: true,
      baseRef: "origin/main",
      baseCommit: base,
    });
    assert.deepEqual(checked, { ok: true, issues: [] });
    const { loadDesignReviewPacket } = require("../scripts/design-critique-check");
    for (const review of fixture.reviews.rounds[0].reviews) {
      const packet = loadDesignReviewPacket({
        root: fixture.root,
        routePath: fixture.routePath,
        capturesPath: fixture.capturesPath,
        input: review.input,
        perspective: review.perspective,
        round: 1,
      });
      assert.equal(packet.route.run_id, fixture.route.run_id);
    }
    const fresh = fixture.reviews.rounds[0].reviews[1];
    const foreignOutput = `${directory.replace("attempt-4", "attempt-3")}/fresh`;
    await assert.rejects(
      require("../scripts/design-review-dispatch").runDesignReview(fixture.root, {
        perspective: fresh.perspective,
        review_id: fresh.review_id,
        input: fresh.input,
        round: 1,
        route: fixture.routePath,
        captures: fixture.capturesPath,
        output: foreignOutput,
      }),
      /selected interrupted attempt/
    );
    assert.equal(fs.existsSync(path.join(fixture.root, foreignOutput)), false);
    const originalReceipt = fresh.execution.receipt;
    fresh.execution.receipt = write(
      fixture.root,
      `${foreignOutput}/receipt.json`,
      fs.readFileSync(path.join(fixture.root, originalReceipt.path))
    );
    rewriteReviewsAndReport(fixture);
    const foreignReceipt = check(fixture, commit);
    assert.ok(
      foreignReceipt.issues.some((issue) => /selected interrupted attempt/.test(issue.message))
    );
    fresh.execution.receipt = originalReceipt;
    rewriteReviewsAndReport(fixture);
    fs.copyFileSync(
      path.join(fixture.root, "evidence/report.html"),
      path.join(fixture.root, fixture.report.human_report.path)
    );
    const originalRoutePath = fixture.routePath;
    for (const replacement of [
      originalRoutePath.replace("attempt-4", "attempt-5"),
      originalRoutePath.replace("round-1", "round-2"),
      originalRoutePath.replace(fixture.route.run_id, "dc-foreign-run"),
    ]) {
      // Even identical route bytes cannot authorize reusing another attempt's
      // real native bundles or the old review input/receipt payload.
      write(fixture.root, replacement, JSON.stringify(fixture.route));
      fixture.routePath = replacement;
      fixture.captures.route = binding(fixture.root, replacement);
      write(fixture.root, fixture.capturesPath, JSON.stringify(fixture.captures));
      const rejected = check(fixture, commit);
      assert.ok(
        rejected.issues.some((issue) =>
          /selected interrupted attempt|round 1|routed run ID/.test(issue.message)
        ),
        JSON.stringify(rejected)
      );
      const review = fixture.reviews.rounds[0].reviews[0];
      assert.throws(() =>
        loadDesignReviewPacket({
          root: fixture.root,
          routePath: replacement,
          capturesPath: fixture.capturesPath,
          input: review.input,
          perspective: review.perspective,
          round: 1,
        })
      );
    }
    fixture.routePath = originalRoutePath;
    fixture.captures.route = binding(fixture.root, originalRoutePath);
    write(fixture.root, fixture.capturesPath, JSON.stringify(fixture.captures));
    const primary = fixture.reviews.rounds[0].reviews[0];
    const receiptPath = primary.execution.receipt.path;
    const receipt = JSON.parse(fs.readFileSync(path.join(fixture.root, receiptPath)));
    receipt.input_payload_sha256 = "0".repeat(64);
    primary.execution.receipt = write(fixture.root, receiptPath, JSON.stringify(receipt));
    rewriteReviewsAndReport(fixture);
    fs.copyFileSync(
      path.join(fixture.root, "evidence/report.html"),
      path.join(fixture.root, fixture.report.human_report.path)
    );
    const reused = check(fixture, commit);
    assert.ok(
      reused.issues.some((issue) => issue.path.endsWith(".receipt.input_payload_sha256")),
      JSON.stringify(reused)
    );
  }
);

for (const version of ["1.16.14", "1.16.15", "1.16.16"]) {
  test(`attempt-path release preserves only supported native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.16.15");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, version !== "1.16.16");
  });
}

for (const version of ["1.16.15", "1.16.16", "1.16.17"]) {
  test(`structured-review budget release preserves only supported native producer ${version}`, (t) => {
    const { fixture, run } = recertificationReleaseFixture(version, "1.16.16");
    t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
    assert.equal(run().ok, version !== "1.16.17");
  });
}

test("interrupted review dispatch rejects a later semantic round before collection", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-attempt-round-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = ".pm/dev-sessions/example/design-critique/runs/dc.release/round-1/attempt-4";
  const request = {
    route: `${directory}/route.json`,
    captures: `${directory}/captures.json`,
    output: `${directory}/fresh`,
    perspective: "fresh-eyes",
    review_id: "review-test",
    round: 2,
    input: {},
  };
  await assert.rejects(
    require("../scripts/design-review-dispatch").runDesignReview(root, request),
    /reviewed round/
  );
  assert.equal(fs.existsSync(path.join(root, directory)), false);
});

function makeInterruptedAttemptFixture(t, withGit = true) {
  const fixture = makeFixture();
  fixture.root = fs.realpathSync(fixture.root);
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const commit = withGit ? bindRecoveryDCSource(fixture, t).oldCommit : COMMIT;
  const directory = `.pm/dev-sessions/example/design-critique/runs/${fixture.route.run_id}/round-1/attempt-4`;
  fixture.routePath = `${directory}/route.json`;
  fixture.capturesPath = `${directory}/captures.json`;
  fixture.reviewsPath = `${directory}/reviews.json`;
  fixture.reportPath = `${directory}/report.json`;
  fixture.report.human_report.path = `${directory}/report.html`;
  write(fixture.root, fixture.routePath, JSON.stringify(fixture.route));
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  localizeAttemptCaptures(fixture, directory);
  refreshTrustedCaptureObservations(fixture);
  write(fixture.root, fixture.capturesPath, JSON.stringify(fixture.captures));
  fixture.reviews = makeReviews(
    fixture.root,
    fixture.route,
    fixture.captures,
    fixture.report.scores,
    1,
    fixture.routePath,
    Date.now()
  );
  fixture.reviews.recovery_policy = "scoped-diagnosis-v1";
  fixture.reviews.route = fixture.captures.route;
  fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = fixture.reviews.captures;
  fixture.report.checked_at = fixture.reviews.checked_at;
  rewriteReviewsAndReport(fixture);
  fs.copyFileSync(
    path.join(fixture.root, "evidence/report.html"),
    path.join(fixture.root, fixture.report.human_report.path)
  );
  assert.deepEqual(check(fixture, commit), { ok: true, issues: [] });
  return { fixture, directory, commit };
}

for (const replacement of ["attempt-3", "round-2", "dc-foreign-run", "inner-round-2"])
  for (const kind of [
    "observation",
    "normalized-audit",
    "screenshot",
    "raw-audit",
    "network",
    "state-assertion",
    "normalized-raw",
    "malformed-observation",
  ])
    test(`attempt provenance rejects foreign ${replacement}/${kind}`, async (t) => {
      const { fixture, directory, commit } = makeInterruptedAttemptFixture(t);
      const { loadDesignReviewPacket } = require("../scripts/design-critique-check");
      const foreign = replacement.startsWith("attempt-")
        ? directory.replace("attempt-4", replacement)
        : replacement.startsWith("round-")
          ? directory.replace("round-1", replacement)
          : replacement === "inner-round-2"
            ? `${directory}/round-2`
            : directory.replace(fixture.route.run_id, replacement);
      const capture = fixture.captures.captures[0];
      const manifest = JSON.parse(
        fs.readFileSync(path.join(fixture.root, capture.observation.path))
      );
      const move = (binding) =>
        write(
          fixture.root,
          `${foreign}/${kind}/${path.posix.basename(binding.path)}`,
          fs.readFileSync(path.join(fixture.root, binding.path))
        );
      if (kind === "observation") capture.observation = move(capture.observation);
      else if (kind === "normalized-audit")
        Object.assign(fixture.captures.evidence[0], move(fixture.captures.evidence[0]));
      else if (kind === "normalized-raw") {
        const evidence = fixture.captures.evidence[0];
        const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, evidence.path)));
        audit.raw = move(audit.raw);
        Object.assign(
          evidence,
          write(fixture.root, `${directory}/mutations/normalized-raw.json`, JSON.stringify(audit))
        );
      } else {
        if (kind === "state-assertion") {
          Object.assign(manifest.page.state_assertion, move(manifest.page.state_assertion));
        } else if (kind === "screenshot") {
          Object.assign(capture, move(capture));
          manifest.capture.path = capture.path;
        } else {
          const rawKey = kind === "raw-audit" ? "accessibility_tree" : "network_ledger";
          manifest.raw_evidence[rawKey] = move(manifest.raw_evidence[rawKey]);
          if (kind === "raw-audit") {
            const raw = manifest.raw_evidence[rawKey];
            Object.assign(
              fixture.captures.evidence[0],
              write(
                fixture.root,
                `${directory}/mutations/${replacement}-${kind}.json`,
                JSON.stringify(
                  normalizeAuditBytes(fs.readFileSync(path.join(fixture.root, raw.path)), raw)
                )
              )
            );
          }
        }
        if (kind === "malformed-observation") manifest.kind = "invalid";
        capture.observation = write(
          fixture.root,
          `${directory}/mutations/${replacement}-${kind}-capture.json`,
          JSON.stringify(manifest)
        );
      }
      write(fixture.root, fixture.capturesPath, JSON.stringify(fixture.captures));
      fixture.reviews = makeReviews(
        fixture.root,
        fixture.route,
        fixture.captures,
        fixture.report.scores,
        1,
        fixture.routePath,
        Date.now()
      );
      fixture.reviews.route = binding(fixture.root, fixture.routePath);
      fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
      fixture.report.captures = fixture.reviews.captures;
      fixture.report.checked_at = fixture.reviews.checked_at;
      rewriteReviewsAndReport(fixture);
      fs.copyFileSync(
        path.join(fixture.root, "evidence/report.html"),
        path.join(fixture.root, fixture.report.human_report.path)
      );
      const rejected = check(fixture, commit);
      assert.ok(
        rejected.issues.some((issue) => /selected interrupted attempt/.test(issue.message)),
        `${replacement}/${kind}: ${JSON.stringify(rejected)}`
      );
      {
        const review = fixture.reviews.rounds[0].reviews[1];
        const dispatchError = /selected interrupted attempt/;
        assert.throws(
          () =>
            loadDesignReviewPacket({
              root: fixture.root,
              routePath: fixture.routePath,
              capturesPath: fixture.capturesPath,
              input: review.input,
              perspective: review.perspective,
              round: 1,
            }),
          dispatchError
        );
        await assert.rejects(
          require("../scripts/design-review-dispatch").runDesignReview(fixture.root, {
            route: fixture.routePath,
            captures: fixture.capturesPath,
            output: `${directory}/fresh`,
            input: review.input,
            perspective: review.perspective,
            review_id: review.review_id,
            round: 1,
          }),
          dispatchError
        );
      }
    });

for (const aliasKind of ["duplicate-separator", "dot-component", "backslash", "inserted-component"])
  test(`packet and dispatch reject attempt route alias ${aliasKind}`, async (t) => {
    const { fixture, directory } = makeInterruptedAttemptFixture(t);
    const route =
      aliasKind === "duplicate-separator"
        ? fixture.routePath.replace("design-critique/", "design-critique//")
        : aliasKind === "dot-component"
          ? fixture.routePath.replace("design-critique/", "design-critique/./")
          : aliasKind === "inserted-component"
            ? fixture.routePath.replace("design-critique/", "design-critique/archive/")
            : fixture.routePath.replaceAll("/", "\\");
    assert.equal(check(fixture, fixture.route.source.commit, { routePath: route }).ok, false);
    const fresh = fixture.reviews.rounds[0].reviews[1];
    const captures = fixture.capturesPath.replace("attempt-4", "attempt-3");
    assert.throws(
      () =>
        require("../scripts/design-critique-check").loadDesignReviewPacket({
          root: fixture.root,
          routePath: route,
          capturesPath: captures,
          input: fresh.input,
          perspective: fresh.perspective,
          round: 1,
        }),
      /canonical/
    );
    await assert.rejects(
      require("../scripts/design-review-dispatch").runDesignReview(fixture.root, {
        route,
        captures,
        output: `${directory.replace("attempt-4", "attempt-3")}/fresh`,
        input: fresh.input,
        perspective: fresh.perspective,
        review_id: fresh.review_id,
        round: 1,
      }),
      /canonical/
    );
  });

test("attempt recording rejects whole-attempt reuse while retaining the matching anchor", (t) => {
  const { fixture, commit } = makeInterruptedAttemptFixture(t, true);
  let session = createSession({ slug: "example", sourceDir: fixture.root });
  session.phase = "design-critique";
  session.routing.required_phases = ["design-critique", "review", "ship"];
  for (let index = 0; index < 3; index++)
    session = resumeBlocked(
      recordResult(
        session,
        dcRunnerResult(session, {
          status: "blocked",
          commit,
          evidence: [],
          blocker: collectorBlocker(),
        })
      ),
      "Collector restored for a fresh attempt"
    );
  assert.equal(session.phase_attempt, 4);
  const nextAttempt = resumeBlocked(
    recordResult(
      session,
      dcRunnerResult(session, {
        status: "blocked",
        commit,
        evidence: [],
        blocker: collectorBlocker(),
      })
    ),
    "Collector restored for a fresh attempt"
  );
  const result = (owner) =>
    dcRunnerResult(owner, {
      status: "passed",
      commit,
      evidence: [
        dcReportEvidence(fixture),
        { kind: "test", command: "node --test attempt-provenance", exit_code: 0, artifact: null },
      ],
      blocker: null,
    });
  assert.throws(() => recordResult(nextAttempt, result(nextAttempt)), /recorded Dev attempt/);
  const accepted = recordResult(session, result(session));
  const anchor = accepted.evidence["design-critique"].recovery_history.at(-1);
  assert.equal(anchor.attempt, 4);
  assert.equal(anchor.report.path, fixture.reportPath);
  fixture.routePath = ".pm/dev-sessions/example/design-critique/route.json";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.route = fixture.captures.route;
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReviewsAndReport(fixture);
  const mixed = check(fixture, commit);
  assert.ok(mixed.issues.some((issue) => /selected interrupted attempt/.test(issue.message)));
  assert.throws(() => recordResult(session, result(session)), /selected interrupted attempt/);
});

test("attempt dispatch rejects a foreign final round directory", async (t) => {
  const { fixture, directory } = makeInterruptedAttemptFixture(t);
  const review = fixture.reviews.rounds[0].reviews[1];
  for (const suffix of ["round-2", "fresh/round-2", "round-01"]) {
    const output = `${directory}/${suffix}`;
    assert.throws(
      () =>
        require("../scripts/lib/design-critique-capture-path").assertAttemptArtifactPaths(
          fixture.routePath,
          [output]
        ),
      /selected interrupted attempt/
    );
    await assert.rejects(
      require("../scripts/design-review-dispatch").runDesignReview(fixture.root, {
        route: fixture.routePath,
        captures: fixture.capturesPath,
        output,
        input: review.input,
        perspective: review.perspective,
        review_id: review.review_id,
        round: 1,
      }),
      /selected interrupted attempt/
    );
  }
});

test("attempt packet validates routed platforms before observation dispatch", async (t) => {
  const { fixture, directory } = makeInterruptedAttemptFixture(t);
  fixture.route.subjects[0].platform = "weeb";
  rewrite(fixture.root, fixture.routePath, fixture.route);
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.reviews = makeReviews(
    fixture.root,
    fixture.route,
    fixture.captures,
    fixture.report.scores,
    1,
    fixture.routePath,
    Date.now()
  );
  const review = fixture.reviews.rounds[0].reviews[1];
  assert.throws(
    () =>
      loadDesignReviewPacket({
        root: fixture.root,
        routePath: fixture.routePath,
        capturesPath: fixture.capturesPath,
        input: review.input,
        perspective: review.perspective,
        round: 1,
      }),
    /platform/
  );
  await assert.rejects(
    require("../scripts/design-review-dispatch").runDesignReview(fixture.root, {
      route: fixture.routePath,
      captures: fixture.capturesPath,
      output: `${directory}/fresh`,
      input: review.input,
      perspective: review.perspective,
      review_id: review.review_id,
      round: 1,
    }),
    /platform/
  );
});

test("attempt packet reads bound evidence once per load and rechecks changed bytes", (t) => {
  const { fixture, directory } = makeInterruptedAttemptFixture(t);
  const review = fixture.reviews.rounds[0].reviews[0];
  const evidence = fixture.captures.evidence[0];
  const file = path.join(fixture.root, evidence.path);
  const originalOpen = fs.openSync;
  let reads = 0;
  fs.openSync = function counted(input, ...args) {
    if (path.resolve(String(input)) === file) reads += 1;
    return originalOpen.call(this, input, ...args);
  };
  const load = () =>
    loadDesignReviewPacket({
      root: fixture.root,
      routePath: fixture.routePath,
      capturesPath: fixture.capturesPath,
      input: review.input,
      perspective: review.perspective,
      round: 1,
    });
  try {
    load();
    assert.equal(reads, 1);
    const audit = JSON.parse(fs.readFileSync(file));
    audit.raw.path = `${directory.replace("attempt-4", "attempt-3")}/foreign.json`;
    rewrite(fixture.root, evidence.path, audit);
    reads = 0;
    assert.throws(load, /selected interrupted attempt/);
    assert.equal(reads, 1);
  } finally {
    fs.openSync = originalOpen;
  }
});

for (const mutation of [
  "envelope-run",
  "envelope-commit",
  "envelope-mode",
  "missing-observation",
  "native-route",
  "native-route-hash",
  "native-commit",
  "native-tree",
  "route-diff",
  "native-coverage",
  "native-capture",
  "assertion-bytes",
  "missing-network",
  "audit-bytes",
  "rehashed-audit",
])
  test(`attempt packet and checker agree on ${mutation} integrity`, async (t) => {
    const { fixture, directory, commit } = makeInterruptedAttemptFixture(t);
    const capture = fixture.captures.captures[0];
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.root, capture.observation.path)));
    if (mutation === "route-diff") {
      fixture.route.source.diff_sha256 = "0".repeat(64);
      rewrite(fixture.root, fixture.routePath, fixture.route);
      fixture.captures.route = binding(fixture.root, fixture.routePath);
      fixture.report.route = fixture.captures.route;
      refreshTrustedCaptureObservations(fixture);
    } else if (mutation === "envelope-run") fixture.captures.run_id = "foreign-run";
    else if (mutation === "envelope-commit") fixture.captures.commit = "0".repeat(40);
    else if (mutation === "envelope-mode") fixture.captures.mode = "pm-artifact";
    else if (mutation === "missing-observation") delete capture.observation;
    else if (mutation === "assertion-bytes")
      fs.appendFileSync(path.join(fixture.root, manifest.page.state_assertion.path), " ");
    else if (mutation === "missing-network")
      fs.unlinkSync(path.join(fixture.root, manifest.raw_evidence.network_ledger.path));
    else if (["audit-bytes", "rehashed-audit"].includes(mutation)) {
      const entry = fixture.captures.evidence[0];
      const audit = JSON.parse(fs.readFileSync(path.join(fixture.root, entry.path)));
      audit.commit = "0".repeat(40);
      const rebound = write(fixture.root, entry.path, JSON.stringify(audit));
      if (mutation === "rehashed-audit") Object.assign(entry, rebound);
    } else {
      if (mutation === "native-route")
        manifest.route.path = manifest.route.path.replace("attempt-4", "attempt-3");
      if (mutation === "native-route-hash") manifest.route.sha256 = "0".repeat(64);
      if (mutation === "native-tree") {
        manifest.observation.source.before.tree = "0".repeat(40);
        manifest.observation.source.after.tree = "0".repeat(40);
      }
      if (mutation === "native-commit") manifest.commit = "0".repeat(40);
      if (mutation === "native-coverage") manifest.coverage.id = "foreign-coverage";
      if (mutation === "native-capture") manifest.capture.id = "foreign-capture";
      capture.observation = write(
        fixture.root,
        `${directory}/mutations/${mutation}.json`,
        JSON.stringify(manifest)
      );
    }
    rewrite(fixture.root, fixture.capturesPath, fixture.captures);
    fixture.reviews = makeReviews(
      fixture.root,
      fixture.route,
      fixture.captures,
      fixture.report.scores,
      1,
      fixture.routePath,
      Date.now()
    );
    fixture.reviews.route = binding(fixture.root, fixture.routePath);
    fixture.reviews.captures = binding(fixture.root, fixture.capturesPath);
    fixture.report.captures = fixture.reviews.captures;
    fixture.report.checked_at = fixture.reviews.checked_at;
    rewriteReviewsAndReport(fixture);
    fs.copyFileSync(
      path.join(fixture.root, "evidence/report.html"),
      path.join(fixture.root, fixture.report.human_report.path)
    );
    assert.equal(
      check(fixture, commit, {
        verifyGit: true,
        baseRef: "origin/main",
        baseCommit: fixture.route.source.base_commit,
      }).ok,
      false
    );
    const review = fixture.reviews.rounds[0].reviews[1];
    assert.throws(
      () =>
        loadDesignReviewPacket({
          root: fixture.root,
          routePath: fixture.routePath,
          capturesPath: fixture.capturesPath,
          input: review.input,
          perspective: review.perspective,
          round: 1,
        }),
      /captures|route.source.diff_sha256/
    );
    await assert.rejects(
      require("../scripts/design-review-dispatch").runDesignReview(fixture.root, {
        route: fixture.routePath,
        captures: fixture.capturesPath,
        output: `${directory}/fresh`,
        input: review.input,
        perspective: review.perspective,
        review_id: review.review_id,
        round: 1,
      }),
      /captures|route.source.diff_sha256/
    );
  });

test("attempt outputs cannot select discovery or unrelated route inputs", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-mixed-attempt-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = ".pm/dev-sessions/example/design-critique";
  const output = `${base}/runs/dc-test/round-1/attempt-4/fresh`;
  for (const route of [`${base}/route.json`, "evidence/route.json"]) {
    assert.throws(
      () =>
        require("../scripts/lib/design-critique-capture-path").assertAttemptArtifactPaths(route, [
          output,
        ]),
      /selected interrupted attempt/
    );
    assert.throws(
      () =>
        loadDesignReviewPacket({
          root,
          routePath: route,
          capturesPath: output + "/captures.json",
          round: 1,
        }),
      /attempt|canonical/
    );
    await assert.rejects(
      require("../scripts/design-review-dispatch").runDesignReview(root, {
        route,
        captures: `${base}/captures.json`,
        output,
        input: {},
        perspective: "fresh-eyes",
        review_id: "review-test",
        round: 1,
      }),
      /attempt|canonical/
    );
  }
  await assert.rejects(
    require("../scripts/design-review-dispatch").runDesignReview(root, {
      route: "evidence/route.json",
      captures: "evidence/captures.json",
      output: `${base}/fresh`,
      input: {},
      perspective: "fresh-eyes",
      review_id: "review-test",
      round: 1,
    }),
    /canonical/
  );
  assert.equal(fs.existsSync(path.join(root, base)), false);
});

test("oversized evidence collections have bounded checker and packet diagnostics", (t) => {
  const { fixture, commit } = makeInterruptedAttemptFixture(t);
  fixture.captures.evidence = Array.from({ length: 10001 }, () => ({}));
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  const result = check(fixture, commit);
  assert.ok(result.issues.some((issue) => /at most 10000/.test(issue.message)));
  assert.ok(result.issues.length < 50);
  assert.throws(
    () =>
      loadDesignReviewPacket({
        root: fixture.root,
        routePath: fixture.routePath,
        capturesPath: fixture.capturesPath,
        round: 1,
      }),
    /at most 10000/
  );
});

test("Primary normalization indexes selected evidence after row 2000", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const primary = fixture.reviews.rounds[0].reviews[0];
  const selected = fixture.captures.evidence[0];
  const captures = {
    ...fixture.captures,
    evidence: [
      ...Array.from({ length: 2000 }, (_, index) => ({ ...selected, id: `retained-${index}` })),
      ...fixture.captures.evidence,
    ],
  };
  const result = {
    ...primary.result,
    findings: [
      {
        subject_id: selected.subject_id,
        region: "save-flow",
        rule: "functional-navigation",
        evidence_ids: [selected.id],
        priority: "P1",
        coverage_ids: [fixture.route.coverage[0].id],
        basis: "craft",
        confidence: "high",
        impact: "The save destination is unverified.",
        owner: "qa",
        summary: "The save flow needs functional verification.",
        remediation: "Exercise the save flow in QA.",
      },
    ],
  };
  assert.doesNotThrow(() =>
    normalizePrimaryReviewResult(result, {
      reviewId: primary.review_id,
      mode: fixture.route.mode,
      route: fixture.route,
      captures,
      input: primary.input,
    })
  );
});

test("discovery packet and checker reject aliased attempt payload paths", (t) => {
  const fixture = makeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const base = ".pm/dev-sessions/example/design-critique";
  fixture.routePath = `${base}/route.json`;
  write(fixture.root, fixture.routePath, JSON.stringify(fixture.route));
  fixture.captures.route = binding(fixture.root, fixture.routePath);
  fixture.report.route = fixture.captures.route;
  refreshTrustedCaptureObservations(fixture);
  rewrite(fixture.root, fixture.capturesPath, fixture.captures);
  fixture.report.captures = binding(fixture.root, fixture.capturesPath);
  rewriteReportAndHtml(fixture);
  assert.deepEqual(check(fixture), { ok: true, issues: [] });
  const original = structuredClone(fixture.captures);
  for (const kind of ["screenshot", "observation", "evidence"])
    for (const middle of [
      "round-1//attempt-4",
      "round-1/./attempt-4",
      "round-1/../round-1/attempt-4",
      "round-1\\attempt-4",
    ]) {
      fixture.captures = structuredClone(original);
      const item =
        kind === "evidence"
          ? fixture.captures.evidence[0]
          : kind === "observation"
            ? fixture.captures.captures[0].observation
            : fixture.captures.captures[0];
      write(
        fixture.root,
        `${base}/runs/dc-test/round-1/attempt-4/payload`,
        fs.readFileSync(path.join(fixture.root, item.path))
      );
      item.path = `${base}/runs/dc-test/${middle}/payload`;
      rewrite(fixture.root, fixture.capturesPath, fixture.captures);
      assert.match(JSON.stringify(check(fixture).issues), /canonical/);
      assert.throws(
        () =>
          loadDesignReviewPacket({
            root: fixture.root,
            routePath: fixture.routePath,
            capturesPath: fixture.capturesPath,
            round: 1,
          }),
        /canonical/
      );
    }
});

for (const [release, future, ...previous] of [
  ["1.16.17", "1.16.18"],
  ["1.16.18", "1.16.19"],
  ["1.16.19", "1.16.20"],
  ["1.16.20", "1.16.21"],
  ["1.16.21", "1.16.22"],
  ["1.16.22", "1.16.23"],
  ["1.16.23", "1.16.24"],
  ["1.16.24", "1.16.25"],
  ["1.16.25", "1.16.26"],
  ["1.16.26", "1.16.27"],
  ["1.16.27", "1.16.28", "1.16.26"],
  ["1.16.28", "1.16.29", "1.16.27"],
  ["1.16.29", "1.16.30", "1.16.28"],
  ["1.16.30", "1.16.31", "1.16.29", "1.16.28"],
  ["1.16.31", "1.16.32", "1.16.30", "1.16.29", "1.16.28"],
]) {
  for (const version of new Set(["1.16.15", "1.16.16", "1.16.17", ...previous, release, future])) {
    for (const proof of ["ordinary", "sparse", "file-label"]) {
      test(`release ${release} preserves supported native producer ${version}/${proof}`, (t) => {
        const { fixture, refresh, run, rewriteProducerVersion } = recertificationReleaseFixture(
          version,
          release
        );
        t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
        if (proof === "sparse") {
          fixture.nativeStateProof = "sparse-static";
          addRequiredStateCapture(fixture, "empty", sparseLoadingPixels(true));
        } else if (proof === "file-label") {
          fixture.nativeFocusProof = "file-label";
          addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
        }
        fixture.producerVersionByCapture = Object.fromEntries(
          fixture.captures.captures.map((capture) => [capture.id, version])
        );
        refresh();
        if (proof === "file-label") {
          const fresh = fixture.reviews.rounds[0].reviews.find(
            (row) => row.perspective === "fresh-eyes"
          );
          fresh.result.observations.find(
            (row) => row.capture_id === "capture-ui-keyboard"
          ).observation =
            "The keyboard state at the desktop viewport shows a thin mint rectangle around the upload control at the upper left of the dark blue header; the wide white card remains centered below.";
          attachReviewReceipt(fixture.root, fresh, 1);
          rewriteReviewsAndReport(fixture);
          rewriteProducerVersion();
        }
        const files = [
          fixture.capturesPath,
          ...fixture.captures.captures.map((c) => c.observation.path),
        ];
        const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
        const result = run();
        assert.equal(result.ok, version !== future, JSON.stringify(result.issues));
        files.forEach((file, index) =>
          assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[index])
        );
      });
    }
  }
}

for (const version of ["1.16.16", "1.16.17", "1.16.18", "1.16.19"]) {
  for (const proof of ["ordinary", "sparse", "file-label"]) {
    test(`QA-history release preserves supported native producer ${version}/${proof}`, (t) => {
      const { fixture, refresh, run, rewriteProducerVersion } = recertificationReleaseFixture(
        version,
        "1.16.18"
      );
      t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
      if (proof === "sparse") {
        fixture.nativeStateProof = "sparse-static";
        addRequiredStateCapture(fixture, "empty", sparseLoadingPixels(true));
      } else if (proof === "file-label") {
        fixture.nativeFocusProof = "file-label";
        addRequiredStateCapture(fixture, "keyboard", validPng(1440, 1000, 0, 0, null, 1, true));
      }
      fixture.producerVersionByCapture = Object.fromEntries(
        fixture.captures.captures.map((capture) => [capture.id, version])
      );
      refresh();
      if (proof === "file-label") {
        const fresh = fixture.reviews.rounds[0].reviews.find(
          (row) => row.perspective === "fresh-eyes"
        );
        fresh.result.observations.find(
          (row) => row.capture_id === "capture-ui-keyboard"
        ).observation =
          "The keyboard state at the desktop viewport shows a thin mint rectangle around the upload control at the upper left of the dark blue header; the wide white card remains centered below.";
        attachReviewReceipt(fixture.root, fresh, 1);
        rewriteReviewsAndReport(fixture);
        rewriteProducerVersion();
      }
      const files = [
        fixture.capturesPath,
        ...fixture.captures.captures.map((c) => c.observation.path),
      ];
      const before = files.map((file) => fs.readFileSync(path.join(fixture.root, file)));
      const result = run();
      assert.equal(result.ok, version !== "1.16.19", JSON.stringify(result.issues));
      files.forEach((file, index) =>
        assert.deepEqual(fs.readFileSync(path.join(fixture.root, file)), before[index])
      );
    });
  }
}

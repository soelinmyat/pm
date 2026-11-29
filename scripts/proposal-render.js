#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { writeTextAtomic } = require("./lib/atomic-file.js");
const {
  readApprovedProposal,
  readProposal,
  proposalBytesHash,
  proposalContentHash,
  resolveProposalPaths,
} = require("./lib/proposal-schema.js");
const { lineagePathMatches } = require("./lib/product-reasoning-bindings.js");

function parseArgs(argv) {
  const options = { projectRoot: process.cwd(), pmDir: "pm", json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (
      [
        "--proposal",
        "--project-root",
        "--pm-dir",
        "--html",
        "--markdown",
        "--preview-source-root",
      ].includes(arg)
    ) {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      options[
        {
          "--proposal": "proposal",
          "--project-root": "projectRoot",
          "--pm-dir": "pmDir",
          "--html": "html",
          "--markdown": "markdown",
          "--preview-source-root": "previewSourceRoot",
        }[arg]
      ] = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (!options.proposal) throw new Error("--proposal is required");
  return options;
}

function renderProposal(proposal, options = {}) {
  const sourceBytes = Buffer.isBuffer(options.sourceBytes)
    ? options.sourceBytes
    : Buffer.from(`${JSON.stringify(proposal, null, 2)}\n`);
  const sourceSha256 = proposalBytesHash(sourceBytes);
  const contentSha256 = proposalContentHash(proposal);
  const sourcePath = options.sourcePath || `pm/backlog/proposals/${proposal.slug}.json`;
  const htmlPath = options.htmlPath || sourcePath.replace(/\.json$/i, ".html");
  const version = options.version || readVersion();
  const actuallyVerifiedApproval = approvalStateMatches(
    proposal,
    contentSha256,
    options.actuallyVerifiedApproval
  );
  return {
    html: renderHtml(proposal, {
      sourcePath,
      htmlPath,
      sourceSha256,
      contentSha256,
      version,
      actuallyVerifiedApproval,
    }),
    markdown: renderMarkdown(proposal, {
      sourcePath,
      sourceSha256,
      contentSha256,
      actuallyVerifiedApproval,
    }),
    source_sha256: sourceSha256,
    content_sha256: contentSha256,
  };
}

function renderHtml(proposal, identity) {
  const css = referenceCss();
  const lifecycle = proposal.lifecycle;
  const approval =
    {
      approved: "Lifecycle approved",
      planned: "Lifecycle approved · planned",
      "in-progress": "Lifecycle approved · in progress",
      done: "Lifecycle approved · done",
      reviewed: "Reviewed · approval pending",
      draft: "Draft",
    }[lifecycle] || lifecycle;
  const metadata = {
    schema_version: 1,
    id: proposal.id,
    kind: "proposal",
    slug: proposal.slug,
    lifecycle,
    title: proposal.title,
    generated_at: proposal.updated_at || proposal.created_at,
    generator: { name: "pm:groom", version: identity.version },
    source: { path: identity.sourcePath, sha256: identity.sourceSha256 },
    evidence: proposal.evidence.flatMap((entry) => {
      const lineage = proposal.source.lineage.find((source) => source.path === entry.path);
      return lineage ? [{ path: entry.path, sha256: lineage.sha256 }] : [];
    }),
  };
  const groups = proposalReaderGroups(proposal, identity);
  const printTitle = `${proposal.title} · Revision ${proposal.revision}`
    .replace(/\s+/g, " ")
    .replace(/["\\<]/g, (character) => `\\${character.codePointAt(0).toString(16)} `);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${h(proposal.title)} — Product proposal</title>
<script id="pm-artifact" type="application/json">${safeJson(metadata)}</script><style>${css}</style>
<style id="proposal-print-title">@page { @top-left { content: "${printTitle}"; } }</style></head>
<body data-proposal-revision="${proposal.revision}" data-content-sha256="${h(identity.contentSha256)}" data-source-sha256="${h(identity.sourceSha256)}">
<a class="skip-link" href="#content">Skip to content</a>
<div class="reader-layout"><details class="reader-navigation"><summary>Browse proposal sections</summary><nav class="reader-nav" aria-label="Proposal sections">${readerNavigation(groups)}</nav></details>
<main class="page" id="content">
<header class="masthead"><span class="masthead-id">${h(proposal.id)}</span><div class="masthead-meta"><a class="status-mark" data-pm-lifecycle href="#decision-action" aria-label="${h(approval)}; go to decision status">${h(approval)}</a><span>Revision ${proposal.revision}</span><span>Priority ${h(proposal.priority)}</span><span>Size ${h(proposal.size)}</span></div></header>
<div class="title-block"><h1>${h(proposal.title)}</h1><p class="lede">${h(proposal.outcome)}</p></div>
${decisionActionHtml(proposal, identity)}
${groups.map((group) => `<section id="${group.id}"><h2>${h(group.title)}</h2>${group.disclosure ? `<details class="${group.disclosure}"><summary>${h(group.summary)}</summary>` : ""}${group.children.map((child) => `<section class="reader-subsection" id="${child.id}"><h3>${h(child.title)}</h3>${child.body}</section>`).join("\n")}${group.disclosure ? "</details>" : ""}</section>`).join("\n")}
<footer><span>Content ${h(identity.contentSha256.slice(0, 22))}…</span><span>Source revision ${proposal.revision}</span></footer>
</main></div></body></html>\n`;
}

function proposalReaderGroups(proposal, identity) {
  // Source text stays exact; readability comes from authoring and grouping, never truncation.
  const body = (value) => `<p>${h(value)}</p>`;
  const surfaces = proposal.design_context?.surfaces;
  const subordinate = (html) =>
    html.replace(/<h3>/g, '<p class="reader-label"><strong>').replace(/<\/h3>/g, "</strong></p>");
  return [
    {
      id: "decision-brief",
      title: "Overview",
      children: [
        {
          id: "recommendation",
          title: "Recommendation",
          body: body(proposal.decision_brief.recommendation),
        },
        ...(proposal.decision_brief.value_decision
          ? [
              {
                id: "value-decision",
                title: "Customer and commercial value",
                body: valueDecisionHtml(proposal.decision_brief.value_decision),
              },
            ]
          : []),
        {
          id: "problem",
          title: "Problem and timing",
          body: body(proposal.decision_brief.problem) + body(proposal.decision_brief.why_now),
        },
        { id: "scope", title: "Scope", body: scopeHtml(proposal) },
        ...(surfaces?.length
          ? [{ id: "surfaces-in-scope", title: "Surfaces in scope", body: surfacesHtml(surfaces) }]
          : []),
        { id: "feasibility", title: "Risks and safeguards", body: risksHtml(proposal) },
        {
          id: "open-q",
          title: "Decisions",
          body:
            subordinate(decisionsHtml(proposal)) +
            (proposal.advisory_debt.length
              ? `<p class="reader-label"><strong>Advisory items</strong></p>${listHtml(proposal.advisory_debt.map((item) => `${item.summary} — ${item.severity} severity · ${item.status}`))}`
              : ""),
        },
      ],
    },
    {
      id: "mockups",
      title: "Mockups",
      children: [
        {
          id: "prototype",
          title: proposal.design_context?.app_preview
            ? "Runnable app preview"
            : "Interaction prototype",
          body:
            appPreviewHeroHtml(proposal) ||
            prototypeHeroHtml(proposal, identity) ||
            "<p>No prototype is linked. Do not infer an approved design from this proposal.</p>",
        },
      ],
    },
    {
      id: "execution-contract",
      title: "Execution Contract",
      disclosure: "execution-disclosure",
      summary: "Read requirements, acceptance criteria, and design constraints",
      children: [
        { id: "requirements", title: "Requirements", body: requirementsListHtml(proposal) },
        { id: "usecases", title: "Acceptance criteria", body: requirementsHtml(proposal) },
        {
          id: "edge",
          title: "Edge cases",
          body: tableHtml(
            ["Case", "Expected handling"],
            proposal.edge_cases.map((item) => [item.scenario, item.expected_behavior])
          ),
        },
        {
          id: "flow",
          title: "Design requirements",
          body: subordinate(designContextHtml(proposal)),
        },
        {
          id: "handoff",
          title: "Dependencies and constraints",
          body:
            `<p class="reader-label"><strong>Dependencies</strong></p>${labelledListOrEmptyHtml(proposal.handoff.dependencies, "No dependencies declared.")}` +
            `<p class="reader-label"><strong>Constraints</strong></p>${labelledListOrEmptyHtml(proposal.handoff.constraints, "No constraints declared.")}`,
        },
      ],
    },
    {
      id: "evaluation",
      title: "Evaluation",
      children: [
        {
          id: "metrics",
          title: "Success metrics",
          body: tableHtml(
            ["Metric", "Baseline", "Target", "Window"],
            proposal.success_metrics.map((item) => [
              item.metric,
              item.baseline,
              item.target,
              item.window,
            ])
          ),
        },
        { id: "competitive", title: "Alternatives", body: alternativesHtml(proposal) },
      ],
    },
    {
      id: "appendix",
      title: "Evidence and review",
      disclosure: "appendix-disclosure",
      summary: "Read sources, audience context, and review records",
      children: [
        { id: "jtbd", title: "Users and jobs", body: jtbdHtml(proposal) },
        { id: "evidence", title: "Evidence provenance", body: subordinate(evidenceHtml(proposal)) },
        {
          id: "assumptions",
          title: "Assumptions and confidence",
          body:
            body(`Confidence: ${proposal.confidence}`) +
            tableHtml(
              ["Assumption", "Confidence", "Validation"],
              proposal.assumptions.map((item) => [item.statement, item.confidence, item.validation])
            ),
        },
        {
          id: "status",
          title: "Review and approval",
          body: subordinate(statusHtml(proposal, identity)),
        },
      ],
    },
  ];
}

function readerNavigation(groups) {
  return `<ul class="reader-nav-groups">${groups.map((group) => `<li><a href="#${group.id}">${h(group.title)}</a><ul>${group.children.map((child) => `<li><a href="#${child.id}">${h(child.title)}</a></li>`).join("")}</ul></li>`).join("")}</ul>`;
}

function renderMarkdown(proposal, identity) {
  const status =
    {
      draft: "drafted",
      reviewed: "drafted",
      approved: "proposed",
      planned: "planned",
      "in-progress": "in-progress",
      done: "done",
    }[proposal.lifecycle] || "drafted";
  const date = (proposal.updated_at || proposal.created_at).slice(0, 10);
  const created = proposal.created_at.slice(0, 10);
  const researchRefs = proposal.evidence
    .filter((item) => item.kind === "research")
    .map((item) => item.path.replace(/^pm\//, ""));
  const ideaDecisionPath = `backlog/${proposal.slug}.decision.json`;
  const ideaOrigin = proposal.source.lineage.some((entry) =>
    lineagePathMatches(entry.path, ideaDecisionPath)
  );
  return `---
type: backlog
id: "${yaml(proposal.id)}"
title: "${yaml(proposal.title)}"
outcome: "${yaml(proposal.outcome)}"
status: ${status}
priority: ${proposal.priority}
labels:
${proposal.labels.map((label) => `  - "${yaml(label)}"`).join("\n")}
created: ${created}
updated: ${date}
${ideaOrigin ? `reasoning_version: 2\ndecision_brief: "${yaml(ideaDecisionPath)}"\n` : ""}prd: "proposals/${proposal.slug}.html"
rfc: null
kind: proposal
size: ${proposal.size}
ac_count: ${proposal.acceptance_criteria.length}
research_refs:${researchRefs.length ? `\n${researchRefs.map((entry) => `  - "${yaml(entry)}"`).join("\n")}` : " []"}
---

<!-- Generated from ${identity.sourcePath} · ${identity.sourceSha256} · revision ${proposal.revision}. Do not edit by hand. -->

# ${proposal.title}

${proposal.outcome}

## Decision Brief

**Problem.** ${proposal.decision_brief.problem}

**Recommendation.** ${proposal.decision_brief.recommendation}

**Why now.** ${proposal.decision_brief.why_now}
${valueDecisionMarkdown(proposal.decision_brief.value_decision)}

## Execution Contract

### In scope
${mdList(proposal.scope.in_scope, "statement")}

### Non-goals
${mdList(proposal.scope.non_goals, "statement")}${surfacesMarkdown(proposal.design_context?.surfaces)}

### Requirements
${mdList(proposal.requirements, "statement")}

### Acceptance criteria
${proposal.acceptance_criteria.map((item, index) => `${index + 1}. **Given** ${item.given}, **when** ${item.when}, **then** ${item.then}.`).join("\n")}

### Edge cases
${proposal.edge_cases.map((item) => `- **${item.scenario}** — ${item.expected_behavior}`).join("\n")}

### Design requirements
${mdList(proposal.design_requirements, "requirement")}
${designContextMarkdown(proposal)}

### Open decisions
${proposal.open_decisions.length ? mdList(proposal.open_decisions, "question") : "- None"}

## Evidence & provenance

${evidenceMarkdown(proposal)}

### Source lineage

${proposal.source.lineage.map((item) => `- \`${item.id}\` — \`${item.path}\` · \`${item.sha256}\``).join("\n")}

## Review answers

${reviewAnswersMarkdown(proposal)}

## Approval status

${approvalStatusMarkdown(proposal, identity)}

## Reader

[Open the generated proposal](proposals/${proposal.slug}.html). Lifecycle: **${proposal.lifecycle}** · revision **${proposal.revision}** · semantic content \`${identity.contentSha256}\`.
`;
}

function designContextHtml(proposal) {
  const requirements = listHtml(proposal.design_requirements.map((item) => item.requirement));
  const context = proposal.design_context;
  if (!context) return requirements;
  return `${requirements}
<h3>UI impact</h3><p>${h(uiImpactText(context))}</p>
<h3>Preview identity</h3>${context.app_preview ? appPreviewIdentityHtml(context.app_preview) : prototypeIdentityHtml(context.prototype)}
<h3>Critical states</h3>${listOrEmptyHtml(context.critical_states)}
<h3>Experience invariants</h3>${listOrEmptyHtml(context.experience_invariants)}
<h3>Visual invariants</h3>${listOrEmptyHtml(context.visual_invariants)}`;
}

function surfacesHtml(surfaces) {
  const rows = surfaces.map(
    (surface) => `<li>${h(surface.name)}${surface.paths.map(surfacePathHtml).join("")}</li>`
  );
  return `<ul>${rows.join("")}</ul>`;
}

// Keep separators with the preceding text. Pieces wrap at slash or hyphen
// boundaries and the filename can share the final line with its directory.
function surfacePathHtml(pattern) {
  const parts = pattern.match(/[^/]+\/+|[^/]+|\/+/g) || [];
  const segments = parts.map((part) => part.split(/(?<=-)(?![-/]|$)/));
  const directory = segments.at(-2);
  const filename = segments.at(-1);
  let tail = "";
  const pieceHtml = (piece) => `<span class="surface-path-piece">${h(piece)}</span>`;
  if (directory?.length > 1 && !filename.at(-1).endsWith("/")) {
    const pieces = [directory.pop(), ...segments.pop()];
    tail = `<span class="surface-path-tail">${pieces.map(pieceHtml).join("")}</span>`;
  }
  const body = segments.map(
    (segment) => `<span class="surface-path-segment">${segment.map(pieceHtml).join("")}</span>`
  );
  return `<code class="surface-path">${body.join("")}${tail}</code>`;
}

function surfacesMarkdown(surfaces) {
  if (!surfaces) return "";
  const rows = surfaces.map(
    (surface) => `- ${surface.name}: ${surface.paths.map((item) => `\`${item}\``).join(", ")}`
  );
  return `\n\n### Surfaces in scope\n${rows.join("\n")}`;
}

function valueDecisionHtml(value) {
  const refs = (claim) =>
    [...claim.evidence_ids, ...(claim.assumption_ids || [])].join(" · ") || "Unknown";
  const claim = (label, row) =>
    `<p><strong>${h(label)}.</strong> ${h(row.statement)} <small>${h(refs(row))}</small></p>`;
  return `${claim("Beneficiary", value.beneficiary)}${claim(`Buyer (${value.buyer.status})`, value.buyer)}${claim("User outcome", value.user_outcome)}${claim("Commercial hypothesis", value.commercial_hypothesis)}${claim(`Counterevidence (${value.counterevidence.status})`, value.counterevidence)}
<p class="reader-label"><strong>Uncertainty.</strong></p>${listHtml(value.uncertainties.map((row) => `${row.statement} — ${refs(row)}`))}
<p><strong>${h(value.recommendation.decision)}.</strong> ${h(value.recommendation.rationale)} <small>${h(refs(value.recommendation))}</small></p>
<p><strong>Discriminating test.</strong> ${h(value.discriminating_test.action)}</p>
<p><strong>Observable result.</strong> ${h(value.discriminating_test.observable_result)}</p>
<p><strong>Change the decision when.</strong> ${h(value.discriminating_test.reversal_condition)} <small>${h(refs(value.discriminating_test))}</small></p>`;
}

function valueDecisionMarkdown(value) {
  if (!value) return "";
  const refs = (row) =>
    [...row.evidence_ids, ...(row.assumption_ids || [])].join(" · ") || "Unknown";
  const claim = (label, row) => `**${label}.** ${row.statement} (${refs(row)})`;
  return `\n### Customer and commercial value\n\n${claim("Beneficiary", value.beneficiary)}\n\n${claim(`Buyer (${value.buyer.status})`, value.buyer)}\n\n${claim("User outcome", value.user_outcome)}\n\n${claim("Commercial hypothesis", value.commercial_hypothesis)}\n\n${claim(`Counterevidence (${value.counterevidence.status})`, value.counterevidence)}\n\n**Uncertainty.**\n${value.uncertainties.map((row) => `- ${row.statement} (${refs(row)})`).join("\n")}\n\n**${value.recommendation.decision}.** ${value.recommendation.rationale} (${refs(value.recommendation)})\n\n**Discriminating test.** ${value.discriminating_test.action}\n\n**Observable result.** ${value.discriminating_test.observable_result}\n\n**Change the decision when.** ${value.discriminating_test.reversal_condition} (${refs(value.discriminating_test)})\n`;
}

function designContextMarkdown(proposal) {
  const context = proposal.design_context;
  if (!context) return "";
  return `

### UI impact
${uiImpactText(context)}

### Preview identity
${context.app_preview ? appPreviewIdentityMarkdown(context.app_preview) : prototypeIdentityMarkdown(context.prototype)}

### Critical states
${markdownListOrEmpty(context.critical_states)}

### Experience invariants
${markdownListOrEmpty(context.experience_invariants)}

### Visual invariants
${markdownListOrEmpty(context.visual_invariants)}`;
}

function approvalStateMatches(proposal, contentSha256, state) {
  return Boolean(
    state &&
    state.trustedApproval === true &&
    state.approval &&
    state.approval.revision === proposal.revision &&
    state.approval.content_sha256 === contentSha256
  );
}

function uiImpactText(context) {
  if (context.ui_impact === true) return "Visual UI change";
  if (context.ui_impact === false) return "No visual UI impact";
  return "Not declared (legacy proposal)";
}

function listOrEmptyHtml(items) {
  return labelledListOrEmptyHtml(items, "None declared.");
}

function labelledListOrEmptyHtml(items, empty) {
  return Array.isArray(items) && items.length ? listHtml(items) : `<p>${h(empty)}</p>`;
}

function markdownListOrEmpty(items) {
  return Array.isArray(items) && items.length
    ? items.map((item) => `- ${item}`).join("\n")
    : "- None declared.";
}

// A label and its value in one unit, so print never ends a page between them.
function labelValue(label, valueHtml) {
  return `<span class="label-value"><strong>${h(label)}.</strong> ${valueHtml}</span>`;
}

function codeValue(value) {
  return `<code>${h(value)}</code>`;
}

function prototypeIdentityHtml(prototype) {
  if (!prototype) return "<p>No prototype approved.</p>";
  const entry = `<p>${labelValue("Entry", codeValue(prototype.path))}<br>${labelValue("Entry SHA-256", codeValue(prototype.sha256))}</p>`;
  if (!prototype.manifest) return entry;
  return `${entry}<p>${labelValue("Bound tree", codeValue(prototype.manifest.tree_sha256))} · ${prototype.manifest.files.length} bound files</p>${tableHtml(
    ["Bound file", "SHA-256"],
    prototype.manifest.files.map((file) => [file.path, file.sha256])
  )}`;
}

function prototypeIdentityMarkdown(prototype) {
  if (!prototype) return "No prototype approved.";
  const entry = `- Entry: \`${prototype.path}\`\n- Entry SHA-256: \`${prototype.sha256}\``;
  if (!prototype.manifest) return entry;
  return `${entry}\n- Bound tree: \`${prototype.manifest.tree_sha256}\` · ${prototype.manifest.files.length} bound files\n${prototype.manifest.files.map((file) => `  - \`${file.path}\` · \`${file.sha256}\``).join("\n")}`;
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`proposal-render: ${error.message}\n`);
    return 2;
  }
  try {
    const projectRoot = path.resolve(options.projectRoot);
    const source = readProposal(path.resolve(options.proposal), {
      projectRoot,
      previewSourceRoot: options.previewSourceRoot,
    });
    if (source.kind !== "canonical-json")
      throw new Error(
        "legacy Markdown is inspection-only and cannot be rendered as canonical proposal output"
      );
    const paths = resolveProposalPaths(projectRoot, source.proposal.slug, options.pmDir);
    const htmlPath = options.html ? path.resolve(options.html) : paths.html;
    const markdownPath = options.markdown ? path.resolve(options.markdown) : paths.markdown;
    let actuallyVerifiedApproval = null;
    if (
      source.reviewContractBound &&
      ["approved", "planned", "in-progress", "done"].includes(source.proposal.lifecycle)
    ) {
      try {
        actuallyVerifiedApproval = readApprovedProposal(source.path, {
          projectRoot,
          previewSourceRoot: options.previewSourceRoot,
        });
      } catch {
        actuallyVerifiedApproval = null;
      }
    }
    const rendered = renderProposal(source.proposal, {
      sourceBytes: source.bytes,
      sourcePath: path
        .relative(projectRoot, path.resolve(options.proposal))
        .split(path.sep)
        .join("/"),
      htmlPath: path.relative(projectRoot, htmlPath).split(path.sep).join("/"),
      actuallyVerifiedApproval,
    });
    writeTextAtomic(htmlPath, rendered.html, { fileMode: 0o644 });
    writeTextAtomic(markdownPath, rendered.markdown, { fileMode: 0o644 });
    const result = {
      ok: true,
      proposal: path.resolve(options.proposal),
      html: htmlPath,
      markdown: markdownPath,
      source_sha256: rendered.source_sha256,
      content_sha256: rendered.content_sha256,
      approval_verified: Boolean(actuallyVerifiedApproval),
    };
    process.stdout.write(
      options.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : `Rendered proposal ${source.proposal.slug}\n`
    );
    return 0;
  } catch (error) {
    process.stderr.write(`proposal-render: ${error.message}\n`);
    return 1;
  }
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "plugin.config.json"), "utf8"))
      .version;
  } catch {
    return "unknown";
  }
}
function referenceCss() {
  const template = fs.readFileSync(
    path.resolve(__dirname, "..", "references", "templates", "proposal-reference.html"),
    "utf8"
  );
  const match = template.match(/<style>([\s\S]*?)<\/style>/i);
  if (!match) throw new Error("proposal reference template has no style block");
  return match[1];
}
function h(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function safeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}
function yaml(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}
function mdList(items, field) {
  return items.map((item) => `- ${item[field]}`).join("\n");
}
function sentenceCase(value) {
  const text = String(value ?? "").trim();
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text;
}
function listHtml(items) {
  return `<ul>${items.map((item) => `<li>${h(item)}</li>`).join("")}</ul>`;
}
function tableHtml(headers, rows, options = {}) {
  const className = options.className ? ` class="${h(options.className)}"` : "";
  return `<table${className} data-responsive="true" aria-label="${h(headers.join(" and "))}"><thead><tr>${headers.map((item) => `<th>${h(item)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((item, index) => `<td data-label="${h(headers[index] || "Value")}">${h(item)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
function appPreviewHeroHtml(proposal) {
  const preview = proposal.design_context?.app_preview;
  if (!preview) return "";
  const url = new URL(preview.launch.url);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error("app preview link must be a loopback HTTP URL");
  return `<figure class="hero-prototype"><div class="hero-prototype-header"><span class="hero-prototype-label">Runnable in-app preview</span><span class="hero-prototype-fig">Observed journey</span></div><div class="hero-prototype-frame-wrap"><div class="hero-prototype-preview" role="group" aria-label="App preview for ${h(proposal.title)}"><strong class="hero-prototype-title">Try the complete task in the app</strong><span class="hero-prototype-summary">${h(preview.journeys.map((row) => row.purpose).join(" · "))}</span></div></div><figcaption class="hero-prototype-footer"><span><span class="hero-prototype-screens-label">Observed states</span>${h(preview.journeys.flatMap((row) => row.required_states).join(" · "))}</span><a class="hero-prototype-link" href="${h(url.href)}" target="_blank" rel="noopener">Open app preview →</a></figcaption><p class="hero-prototype-note">Uses realistic simulated data. These observations do not certify backend behavior. Launch the pinned worktree using the recorded recipe before opening.</p></figure>`;
}

function appPreviewIdentityHtml(preview) {
  return `<p>${labelValue("Identity", codeValue(preview.sha256))}<br>${labelValue("Source", `${h(preview.source.repository)} · ${codeValue(preview.source.head_commit)}`)}<br>${labelValue("Base", codeValue(preview.source.base_commit))}<br>${labelValue("Fixtures", codeValue(preview.fixtures.sha256))}</p><p>${labelValue("Launch recipe", codeValue(JSON.stringify(preview.launch)))}</p>${tableHtml(
    ["Reviewed starting code", "SHA-256"],
    preview.reviewed_starting_code.map((row) => [row.path, row.sha256 || "deleted"])
  )}`;
}

function appPreviewIdentityMarkdown(preview) {
  return `- App preview: \`${preview.sha256}\`\n- Source: \`${preview.source.repository}\` · \`${preview.source.head_commit}\`\n- Base: \`${preview.source.base_commit}\`\n- Fixtures: \`${preview.fixtures.sha256}\`\n- Launch recipe: \`${JSON.stringify(preview.launch)}\`\n- Reviewed starting code: ${preview.reviewed_starting_code.map((row) => `\`${row.path}\``).join(", ")}\n- Observed states: ${preview.journeys.flatMap((row) => row.required_states).join(", ")}\n- Simulated-data observations do not certify backend behavior.`;
}

function prototypeHeroHtml(proposal, identity) {
  const prototype = proposal.design_context?.prototype;
  if (!prototype) return "";
  const outputDirectory = path.posix.dirname(String(identity.htmlPath).replace(/\\/g, "/"));
  const href =
    path.posix.relative(outputDirectory, prototype.path) || path.posix.basename(prototype.path);
  const prototypeName = path.posix.basename(prototype.path, path.posix.extname(prototype.path));
  const criticalStates = proposal.design_context.critical_states.join(" · ");
  return `<figure class="hero-prototype">
    <div class="hero-prototype-header"><span class="hero-prototype-label">Bound interaction prototype</span><span class="hero-prototype-fig">Design evidence</span></div>
    <div class="hero-prototype-frame-wrap"><div class="hero-prototype-preview" role="group" aria-label="Prototype summary for ${h(proposal.title)}"><strong class="hero-prototype-title">${h(prototypeName)}</strong><span class="hero-prototype-summary">Open the bound flow and inspect every critical state.</span></div></div>
    <figcaption class="hero-prototype-footer"><span><span class="hero-prototype-screens-label">Critical states</span>${h(criticalStates)}</span><a class="hero-prototype-link" href="${h(encodeRepoHref(href))}" target="_blank" rel="noopener">Open prototype →</a></figcaption>
    <p class="hero-prototype-note">Source-bound to <code>${h(prototype.sha256)}</code>.</p>
  </figure>`;
}
function encodeRepoHref(value) {
  return value.split("/").map(encodeURIComponent).join("/");
}
function evidenceHtml(proposal) {
  const lineageByPath = new Map(proposal.source.lineage.map((item) => [item.path, item]));
  const evidence = proposal.evidence
    .map((item) => {
      const lineage = lineageByPath.get(item.path);
      return `<div class="annotation"><span class="annotation-label">${h(item.id)} · ${h(item.kind)}</span><p>${h(item.summary)}</p><p>${labelValue("Source", codeValue(item.path))}<br>${labelValue("Observed", h(item.observed_at))}${lineage ? `<br>${labelValue("SHA-256", codeValue(lineage.sha256))}` : ""}</p></div>`;
    })
    .join("");
  const lineage = tableHtml(
    ["Lineage ID", "Retained source", "SHA-256"],
    proposal.source.lineage.map((item) => [item.id, item.path, item.sha256]),
    { className: "source-lineage" }
  );
  return `${evidence}<h3>Source lineage</h3>${lineage}`;
}

function evidenceMarkdown(proposal) {
  const lineageByPath = new Map(proposal.source.lineage.map((item) => [item.path, item]));
  return proposal.evidence
    .map((item) => {
      const lineage = lineageByPath.get(item.path);
      return `- **${item.id} · ${item.kind}** — ${item.summary}\n  - Source: \`${item.path}\`\n  - Observed: ${item.observed_at}${lineage ? `\n  - SHA-256: \`${lineage.sha256}\`` : ""}`;
    })
    .join("\n");
}
function jtbdHtml(proposal) {
  return `${proposal.jobs_to_be_done.map((item) => `<div class="annotation annotation-jtbd"><span class="annotation-label">Job to be done</span><p>${h(item.situation)}, ${h(item.motivation)}, ${h(item.outcome)}</p></div>`).join("")}<div class="personas">${proposal.audience.map((item) => `<div class="persona"><div class="persona-tag">Audience</div><div class="persona-name">${h(item.name)}</div><p class="persona-desc">${h(item.description)}</p></div>`).join("")}</div>`;
}
function requirementsHtml(proposal) {
  return proposal.acceptance_criteria
    .map(
      (item, index) =>
        `<div class="usecase"><div class="usecase-title"><span class="usecase-num" aria-hidden="true">${String(index + 1).padStart(2, "0")}</span>${h(item.id)}</div><dl><dt>Given</dt><dd>${h(item.given)}</dd><dt>When</dt><dd>${h(item.when)}</dd><dt>Then</dt><dd>${h(item.then)}</dd></dl></div>`
    )
    .join("");
}
function scopeHtml(proposal) {
  return `<div class="scope"><div class="scope-col"><div class="scope-col-label">In scope</div>${listHtml(proposal.scope.in_scope.map((item) => item.statement))}</div><div class="scope-col scope-col-out"><div class="scope-col-label">Non-goals</div>${listHtml(proposal.scope.non_goals.map((item) => item.statement))}</div></div>`;
}
function requirementsListHtml(proposal) {
  return listHtml(proposal.requirements.map((item) => `${item.statement} (${item.priority})`));
}
function alternativesHtml(proposal) {
  return proposal.alternatives.length
    ? tableHtml(
        ["Alternative", "Why not"],
        proposal.alternatives.map((item) => [item.name, item.reason_rejected])
      )
    : "<p>No material alternative retained.</p>";
}
function risksHtml(proposal) {
  return tableHtml(
    ["Risk", "Likelihood", "Impact", "Mitigation"],
    proposal.risks.map((item) => [item.risk, item.likelihood, item.impact, item.mitigation])
  );
}
function decisionsHtml(proposal) {
  const open = proposal.open_decisions
    .map(
      (item) =>
        `<div class="open-q"><div class="open-q-q">${h(item.question)}</div><p class="open-q-rec">${h(item.recommendation || "Decision required")}</p>${item.owner ? `<p><strong>Owner.</strong> ${h(item.owner)}</p>` : ""}</div>`
    )
    .join("");
  const resolved = proposal.resolved_decisions
    .map(
      (item) =>
        `<div class="resolved-q"><div class="resolved-q-q">${h(item.question)}</div><div class="resolved-q-a">${h(item.decision)} — ${h(item.rationale)}</div></div>`
    )
    .join("");
  return `${open || "<p>No open product decisions.</p>"}<details><summary>Resolved decisions (${proposal.resolved_decisions.length})</summary><div class="resolved-list">${resolved}</div></details>`;
}
function statusHtml(proposal, identity) {
  const postApprovalLifecycle = ["approved", "planned", "in-progress", "done"].includes(
    proposal.lifecycle
  );
  const approval = postApprovalLifecycle
    ? identity.actuallyVerifiedApproval
      ? `Approval verified; current lifecycle ${proposal.lifecycle}`
      : `Lifecycle reports ${proposal.lifecycle}; a matching verified approval state was not supplied to this renderer`
    : proposal.lifecycle === "reviewed"
      ? "Pending explicit user decision"
      : "Review required before approval";
  const identityLabel = identity.actuallyVerifiedApproval
    ? "Verified approval identity"
    : "Required approval identity";
  return `<h3>Review answers</h3>${reviewAnswersHtml(proposal)}<h3>Approval</h3><p>${h(approval)}.</p><p>Revision ${proposal.revision}. ${identityLabel} <code>${h(identity.contentSha256)}</code>.</p>`;
}

function approvalStatusMarkdown(proposal, identity) {
  const postApprovalLifecycle = ["approved", "planned", "in-progress", "done"].includes(
    proposal.lifecycle
  );
  if (!postApprovalLifecycle) {
    return `Lifecycle: **${proposal.lifecycle}**. Approval audit: **not yet applicable**.`;
  }
  return identity.actuallyVerifiedApproval
    ? `Lifecycle: **${proposal.lifecycle}**. Approval audit: **verified for this exact proposal** at revision **${proposal.revision}** and content \`${identity.contentSha256}\`.`
    : `Lifecycle: **${proposal.lifecycle}**. A matching verified approval state was not supplied to this renderer; verify the sibling audit before relying on approval.`;
}

function reviewAnswersHtml(proposal) {
  if (!proposal.question_reviews.length) return "<p>No review answers recorded.</p>";
  return proposal.question_reviews
    .map((item) => {
      const evidence = Array.isArray(item.evidence)
        ? listHtml(
            item.evidence.map(
              (entry) => `${entry.evidence_id} · ${entry.locator} — ${entry.relevance}`
            )
          )
        : listHtml((item.evidence_refs || []).map((entry) => `Evidence reference: ${entry}`));
      const answer = Object.hasOwn(item, "conclusion")
        ? `<p class="open-q-rec"><strong>Conclusion.</strong> ${h(item.conclusion)}</p><p><strong>Rationale.</strong> ${h(item.rationale)}</p><p><strong>Confidence.</strong> ${h(sentenceCase(item.confidence))} · <strong>Question result.</strong> ${h(sentenceCase(item.outcome))}</p>`
        : `<p class="open-q-rec"><strong>Question result.</strong> ${h(sentenceCase(item.outcome))}</p><p>Legacy review record; no retained conclusion or rationale.</p>`;
      const finding = item.finding ? `<p><strong>Finding.</strong> ${h(item.finding)}</p>` : "";
      return `<article class="open-q"><div class="open-q-q">${h(item.question)}</div>${answer}<div><strong>Evidence.</strong>${evidence}</div>${finding}</article>`;
    })
    .join("");
}

function reviewAnswersMarkdown(proposal) {
  if (!proposal.question_reviews.length) return "No review answers recorded.";
  return proposal.question_reviews
    .map((item) => {
      const evidence = Array.isArray(item.evidence)
        ? item.evidence
            .map(
              (entry) => `  - \`${entry.evidence_id}\` · \`${entry.locator}\` — ${entry.relevance}`
            )
            .join("\n")
        : (item.evidence_refs || []).map((entry) => `  - \`${entry}\``).join("\n");
      if (!Object.hasOwn(item, "conclusion")) {
        return `### ${item.question}\n\n- **Question result:** ${sentenceCase(item.outcome)}\n- **Evidence:**\n${evidence}\n- Legacy review record; no retained conclusion or rationale.`;
      }
      return `### ${item.question}\n\n- **Conclusion:** ${item.conclusion}\n- **Rationale:** ${item.rationale}\n- **Confidence:** ${sentenceCase(item.confidence)}\n- **Question result:** ${sentenceCase(item.outcome)}\n- **Evidence:**\n${evidence}${item.finding ? `\n- **Finding:** ${item.finding}` : ""}`;
    })
    .join("\n\n");
}
function decisionActionHtml(proposal, identity) {
  const postApprovalLifecycle = ["approved", "planned", "in-progress", "done"].includes(
    proposal.lifecycle
  );
  let title;
  let guidance;
  if (postApprovalLifecycle && identity.actuallyVerifiedApproval) {
    title = "Approval is valid for this exact proposal";
    guidance = `Continue with <code>/pm:rfc ${h(proposal.slug)}</code> for technical design. Current lifecycle: <strong>${h(proposal.lifecycle)}</strong>.`;
  } else if (postApprovalLifecycle) {
    title = "Lifecycle is approved; approval verification is not shown";
    guidance = `Current lifecycle: <strong>${h(proposal.lifecycle)}</strong>. Verify the sibling approval audit before continuing with <code>/pm:rfc ${h(proposal.slug)}</code>.`;
  } else if (proposal.lifecycle === "reviewed") {
    title = "Your approval is the next step";
    guidance = `Return to the active PM conversation and reply <strong>“Approve this proposal for technical design”</strong>, or describe the changes you want. If you are reopening it later, resume <code>/pm:groom ${h(proposal.slug)}</code>.`;
  } else {
    title = "Review must finish before approval";
    guidance = `Resume <code>/pm:groom ${h(proposal.slug)}</code> to complete review or revise this draft. Draft status never implies approval.`;
  }
  const proposalState = sentenceCase(String(proposal.lifecycle).replaceAll("-", " "));
  const reviewState = sentenceCase(proposal.review?.status || "unknown");
  const approvalState = postApprovalLifecycle
    ? identity.actuallyVerifiedApproval
      ? "Verified"
      : "Verification required"
    : proposal.lifecycle === "reviewed"
      ? "Pending"
      : "Blocked";
  const integrityLead = identity.actuallyVerifiedApproval
    ? "This approval is bound to"
    : postApprovalLifecycle
      ? "To verify an approval, match"
      : "Any future approval must match";
  const integrityChange = identity.actuallyVerifiedApproval
    ? "Any substantive edit makes that approval stale."
    : "A substantive edit changes the approval identity.";
  const integrity = `${integrityLead} revision <strong>${proposal.revision}</strong> and content <code title="Full content identity: ${h(identity.contentSha256)}">${h(abbreviatedSha(identity.contentSha256))}</code>. ${integrityChange}`;
  return `<aside class="decision-action" id="decision-action" aria-label="Decision status"><div class="decision-action-label">Decision status</div><p class="decision-state-summary"><span>Proposal <strong>${h(proposalState)}</strong></span><span>Review <strong>${h(reviewState)}</strong></span><span>Approval <strong>${h(approvalState)}</strong></span></p><h2 class="decision-action-title">${title}</h2><p>${guidance}</p><p class="decision-integrity">${integrity}</p></aside>`;
}
function abbreviatedSha(value) {
  const text = String(value || "");
  return /^sha256:[a-f0-9]{64}$/.test(text) ? `${text.slice(0, 15)}…${text.slice(-8)}` : text;
}

if (require.main === module) process.exitCode = main();
module.exports = { parseArgs, renderProposal, renderHtml, renderMarkdown, main };

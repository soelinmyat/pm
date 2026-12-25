#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
// Still needed directly: `ls-remote` and `fetch` below reach the network and
// run with their own timeout and prompt-suppressing env, which gitExec
// deliberately does not parameterize. Purely local probes use gitExec.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  allocateLenses,
  deriveLensApplicability,
  devReviewContext,
  predecessorDecisionPending,
  usesConservativeMerge,
} = require("./lib/review-contract");
const { MAX_CHANGED_FILE_BYTES, MAX_JSON_BYTES } = require("./lib/review-limits");
const projectFile = require("./lib/project-file");
const { readProjectInput } = projectFile;
const { version: PLUGIN_VERSION } = require("../plugin.config.json");
const { loadDevSession } = require("./lib/dev-session-location");
const {
  MAX_RECOVERY_ROUNDS,
  RECOVERY_POLICY,
  recoveryRequiresAuthority,
  reviewRecoveryEvidenceIds,
  validateScopedRecovery,
} = require("./lib/scoped-recovery");
// Shared with the freshness evaluator so environment hardening cannot drift
// between the side that freezes a hash and the side that re-derives it.
const { gitExec: git, trustedDiffArgs } = require("./lib/git-env");
const { DIFF_FORMAT, reviewDiffBytes } = require("./lib/review-diff-identity");
const {
  expectedPriorReportPath,
  expectedReviewPath,
  requireReviewPath,
  reviewPathContext,
  reviewRootFromTargetPath,
} = require("./lib/review-paths");

const MAX_BOUND_BYTES = 64 * 1024 * 1024;

function buildReviewTarget(options) {
  const root = fs.realpathSync(path.resolve(options.root || process.cwd()));
  assertCleanWorktree(root);
  const commit = git(root, ["rev-parse", "HEAD"]).trim();
  if (options.commit && options.commit !== commit)
    throw new Error(`supplied commit must equal current HEAD ${commit}`);
  const trusted = resolveTrustedBase(root, options.remote || "origin");
  const baseRef = options.baseRef || trusted.ref;
  const baseCommit = options.baseCommit || trusted.commit;
  if (baseRef !== trusted.ref) throw new Error(`base must equal remote default ${trusted.ref}`);
  if (baseCommit !== trusted.commit)
    throw new Error(`base commit must equal remote default ${trusted.commit}`);
  // trustedDiffArgs pins the bytes this hash is frozen over; review-check.js
  // re-derives it with exactly the same invocation.
  const diff = reviewDiffBytes(root, `${baseCommit}...${commit}`);
  const changedFiles = changedFileInventory(root, baseCommit, commit);
  if (changedFiles.length === 0) throw new Error("review target has no changed files");
  if (changedFiles.length > 500) throw new Error("review target exceeds the 500-file budget");

  const mode = options.mode || "full";
  if (!new Set(["full", "code-scan"]).has(mode)) throw new Error("mode must be full or code-scan");
  const designEvidence = optionalBinding(
    root,
    options.designCritiquePath,
    "design critique report"
  );
  if (designEvidence && designEvidence.commit !== commit)
    throw new Error(`design critique report must attest current HEAD ${commit}`);
  const maxWorkers = positiveInt(options.maxWorkers || 3, "max workers");
  const round = positiveInt(options.round || 1, "round");
  if (round > MAX_RECOVERY_ROUNDS)
    throw new Error(
      `review lineage exceeds the ${MAX_RECOVERY_ROUNDS}-round resource budget; preserve evidence and report the actual resource limit`
    );
  const priorLoaded = optionalJsonFileBinding(root, options.priorReportPath, "prior report");
  const priorReport = priorLoaded?.binding || null;
  if (round > 1 && !priorReport) throw new Error("rounds after 1 require a prior report binding");
  if (round === 1 && priorReport) throw new Error("round 1 cannot bind a prior report");
  const recoveryLoaded = options.recoveryPath
    ? readProjectInput(root, options.recoveryPath, MAX_JSON_BYTES)
    : null;
  const recovery = recoveryLoaded ? JSON.parse(recoveryLoaded.bytes.toString("utf8")) : undefined;
  if (round > 3 && !recovery)
    throw new Error("recovery diagnosis is required beyond three Review rounds");
  const priorTarget = priorLoaded?.value?.target
    ? optionalJsonFileBinding(root, priorLoaded.value.target.path, "prior target")
    : null;
  if (priorTarget && priorTarget.binding.sha256 !== priorLoaded.value.target.sha256)
    throw new Error("prior target bytes changed");
  let priorResolution = null;
  if (options.priorResolutionPath) {
    if (!priorReport)
      throw new Error("classification resolution requires an exact predecessor report");
    const loaded = optionalJsonFileBinding(
      root,
      options.priorResolutionPath,
      "prior classification resolution"
    );
    require("./review-classification").verifyClassificationResolution(
      root,
      loaded.binding,
      priorReport
    );
    priorResolution = loaded.binding;
  }
  // New targets use conservative merge, so only a genuine product decision in
  // the predecessor carries authority forward; reviewer wording disputes do not.
  const previousDecisionRequired =
    recoveryRequiresAuthority(priorTarget?.value?.recovery) ||
    (!priorResolution &&
      predecessorDecisionPending(priorLoaded?.value, usesConservativeMerge(PLUGIN_VERSION)));
  if (previousDecisionRequired && recovery === undefined)
    throw new Error(
      "unresolved predecessor decision authority requires a retained recovery diagnosis; use the trusted product-decision boundary rather than omitting the decision"
    );
  if (recovery !== undefined) {
    if (!priorLoaded) throw new Error("recovery diagnosis requires a retained predecessor report");
    const issues = validateScopedRecovery(recovery, {
      evidenceIds: reviewRecoveryEvidenceIds(
        priorLoaded.value,
        priorLoaded.binding,
        priorTarget?.value?.recovery
      ),
      previousRecovery: priorTarget?.value?.recovery,
      previousDecisionRequired,
    });
    if (issues.length)
      throw new Error(issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
  }
  if (priorLoaded) {
    const priorCommit = priorLoaded.value?.source?.commit;
    if (!/^[a-f0-9]{40,64}$/.test(priorCommit || ""))
      throw new Error("prior report must contain a valid source commit");
    if (priorCommit === commit) throw new Error("later review rounds require a source mutation");
    try {
      git(root, ["merge-base", "--is-ancestor", priorCommit, commit]);
    } catch {
      throw new Error("prior report source commit must be an ancestor of current HEAD");
    }
  }
  const acceptanceLoaded = readOptionalFile(
    root,
    options.acceptancePath,
    "acceptance criteria",
    MAX_BOUND_BYTES
  );
  const acceptance = acceptanceLoaded?.binding || null;
  const targetSlug = options.outPath?.match(/^\.pm\/dev-sessions\/([^/]+)\/review\//)?.[1];
  const loadedDev = options.devSessionPath
    ? loadDevContext(root, options.devSessionPath, {
        expectedSlug: targetSlug,
        expectedMode: mode,
      })
    : null;
  const devContext = loadedDev?.context || null;
  const retainedReview = priorLoaded ? retainedReviewProfile(root, priorLoaded.value) : null;
  const selectedProfile = resolveReviewProfile(options, root, loadedDev?.execution, retainedReview);
  const profile = selectedProfile.runtime;
  const lenses = deriveLensApplicability(mode, changedFiles, devContext);
  const allocation = allocateLenses(
    lenses.filter((item) => item.applicable).map((item) => item.name),
    maxWorkers,
    selectedProfile.name
  ).map((worker) => ({ ...worker, runtime: profile }));
  if (
    acceptanceLoaded &&
    devContext &&
    canonicalAcceptanceDigest(acceptanceLoaded.bytes, "acceptance criteria") !==
      devContext.acceptance_sha256
  )
    throw new Error("acceptance criteria must canonically equal the bound Dev session criteria");

  const built = {
    schema_version: 2,
    relevance_policy: "changed-hunk-anchor-v1",
    run_id: options.runId || `review-${crypto.randomUUID()}`,
    review_round: round,
    iteration_cap: 3,
    recovery_policy: RECOVERY_POLICY,
    ...(recovery !== undefined ? { recovery } : {}),
    created_at: new Date().toISOString(),
    mode,
    generator: { name: "pm:review", version: PLUGIN_VERSION },
    source: {
      commit,
      base_ref: baseRef,
      base_commit: baseCommit,
      remote_push_url_sha256: trusted.remote_push_url_sha256,
      diff_sha256: digest(diff),
      diff_format: DIFF_FORMAT,
    },
    changed_files: changedFiles,
    dev_context: devContext,
    acceptance,
    upstream: { design_critique: designEvidence },
    ownership: {
      review: [
        "source-correctness",
        "contracts",
        "tests",
        "reuse",
        "quality",
        "efficiency",
        "security",
      ],
      design_critique: ["rendered-hierarchy", "density", "responsive-craft", "print-craft"],
      qa: ["live-behavior", "navigation", "state-transitions", "integrations"],
    },
    lenses,
    allocation,
    prior_report: priorReport,
    ...(priorResolution ? { prior_resolution: priorResolution } : {}),
  };
  if (priorLoaded?.value?.kind === "incomplete-native-v1")
    require("./review-check").verifyIncomplete(root, priorLoaded.value, built);
  return built;
}

function assertDevReviewLineage(root, outPath, target, options = {}) {
  if (!target.dev_context) return;
  const { canonicalRoot } = reviewPathContext(outPath, target.review_round, target.run_id);
  const runsRelative = path.posix.join(canonicalRoot, "runs");
  const runsRoot = path.join(root, runsRelative);
  if (!fs.existsSync(runsRoot)) return;
  assertRealDirectory(root, runsRelative);
  const runEntries = fs.readdirSync(runsRoot, { withFileTypes: true });
  if (runEntries.length > 256)
    throw new Error("review lineage exceeds the 256-run inspection budget");
  const targets = [];
  for (const runEntry of runEntries) {
    if (runEntry.isSymbolicLink()) throw new Error("review lineage contains unsafe evidence");
    if (!runEntry.isDirectory()) continue;
    for (let round = 1; round <= MAX_RECOVERY_ROUNDS; round += 1) {
      const targetPath = path.posix.join(
        runsRelative,
        runEntry.name,
        `round-${round}`,
        "target.json"
      );
      const value = readRegularJson(root, targetPath);
      if (
        value?.dev_context?.run_id === target.dev_context.run_id &&
        value.dev_context.decision_version === target.dev_context.decision_version
      )
        targets.push({ path: targetPath, value });
    }
  }
  if (targets.length === 0) return;
  targets.sort((left, right) => {
    const created =
      Date.parse(left.value.created_at || "") - Date.parse(right.value.created_at || "");
    return created || left.value.review_round - right.value.review_round;
  });
  const latest = targets.at(-1);
  const canonicalPath = path.posix.join(canonicalRoot, "report.json");
  const canonical = readRegularJson(root, canonicalPath);
  const claimsLatestPass =
    canonical?.outcome === "passed" &&
    canonical.run_id === latest.value.run_id &&
    canonical.review_round === latest.value.review_round &&
    canonical.source?.commit === latest.value.source?.commit;
  let latestPassed = false;
  if (claimsLatestPass) {
    const validateCanonicalReport = options.validateCanonicalReport || validateCanonicalReviewPass;
    try {
      latestPassed = validateCanonicalReport(root, canonicalPath, latest) === true;
    } catch (error) {
      throw new Error(`canonical review lineage report is invalid: ${error.message}`);
    }
    if (!latestPassed)
      throw new Error("canonical review lineage report is invalid: validation failed");
  }
  if (latestPassed) {
    if (target.review_round !== 1)
      throw new Error("a passed review lineage must be followed by a new round-1 run");
    return;
  }
  if (target.run_id !== latest.value.run_id)
    throw new Error(
      `active review lineage uses run_id ${latest.value.run_id}; continue it through round ${latest.value.review_round + 1} instead of resetting the remediation cap`
    );
  if (target.review_round !== latest.value.review_round + 1)
    throw new Error(
      `active review lineage must continue at round ${latest.value.review_round + 1}`
    );
}

function assertRealDirectory(root, relative) {
  let current = fs.realpathSync(path.resolve(root));
  for (const component of relative.split("/")) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error("review lineage contains unsafe evidence");
  }
  return current;
}

function readRegularJson(root, relative) {
  let input;
  try {
    input = readProjectInput(root, relative, MAX_JSON_BYTES);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(input.bytes.toString("utf8"));
  } catch {
    throw new Error("review lineage contains malformed JSON evidence");
  }
}

function validateCanonicalReviewPass(root, reportPath, latest) {
  const { checkReview, expandFromReport } = require("./review-check");
  const checked = checkReview(
    expandFromReport({
      root,
      reportPath,
      fromReport: true,
      verifyGit: false,
      verifyFrozenGit: true,
      verifyBrowser: false,
      allowHistoricalGeneratorVersion: true,
      allowHistoricalUpstreamRecovery: true,
    })
  );
  if (!checked.ok)
    throw new Error(
      checked.issues
        .slice(0, 3)
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ") || "review checker rejected the report"
    );
  return (
    checked.report?.outcome === "passed" &&
    checked.report?.target?.path === latest.path &&
    checked.report?.run_id === latest.value.run_id &&
    checked.report?.review_round === latest.value.review_round &&
    checked.report?.source?.commit === latest.value.source?.commit
  );
}

function loadDevContext(root, relative, expected) {
  const loaded = loadDevSession(root, { sessionPath: relative, slug: expected.expectedSlug });
  if (!loaded) throw new Error("Dev session is required");
  if (
    expected.firstReviewOnly &&
    git(root, ["branch", "--show-current"]).trim() !== loaded.value.source.branch
  )
    throw new Error("Correction must use the Dev session branch");
  if (expected.firstReviewOnly && loaded.value.evidence?.review?.recovery_history?.length)
    throw new Error("Cannot seal over prior Dev Review history");
  const errors = require("./lib/dev-session-schema").validateSession(loaded.value);
  if (errors.length > 0)
    throw new Error(
      `Dev session is invalid: ${errors
        .slice(0, 3)
        .map((item) => `${item.path}: ${item.message}`)
        .join("; ")}`
    );
  if (!expected.expectedSlug) throw new Error("Dev-routed review target path lacks a session slug");
  if (loaded.value.slug !== expected.expectedSlug)
    throw new Error(`Dev session slug must equal target namespace ${expected.expectedSlug}`);
  if (loaded.value.routing.review_mode !== expected.expectedMode)
    throw new Error("Dev session review mode must equal the requested target mode");
  return { context: devReviewContext(loaded.value), execution: loaded.value.execution };
}

// Which remote a frozen `base_ref` names, or null when none does. Longest name
// first so a `origin/main` ref binds `origin` and not a shorter remote whose
// name happens to prefix it. Callers raise their own error: the two of them
// carry different context about what the missing remote costs, and this only
// owns the matching rule so they cannot drift on it.
function remoteForBaseRef(root, baseRef) {
  const remotes = git(root, ["remote"])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
  return remotes.find((candidate) => String(baseRef || "").startsWith(`${candidate}/`)) || null;
}

function resolveTrustedBase(root, remote = "origin") {
  const configured = git(root, ["remote"]).trim().split(/\r?\n/).filter(Boolean);
  if (remote === "." || !configured.includes(remote))
    throw new Error("authoritative remote must be an exact configured remote name");
  let effectivePushUrls;
  try {
    effectivePushUrls = git(root, ["remote", "get-url", "--push", "--all", "--", remote])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    effectivePushUrls = [];
  }
  if (effectivePushUrls.length > 1)
    throw new Error(`${remote} has multiple effective push URLs and cannot bind one destination`);
  const remoteTarget = effectivePushUrls[0];
  if (!remoteTarget) throw new Error(`${remote} has no configured delivery URL`);
  let output;
  try {
    output = execFileSync("git", ["ls-remote", "--symref", "--", remoteTarget, "HEAD"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
  } catch (error) {
    const detail =
      error.code === "ETIMEDOUT" || error.signal
        ? "timed out after 15 seconds with prompts disabled"
        : String(error.stderr || error.message)
            .trim()
            .slice(0, 300);
    throw new Error(`cannot resolve authoritative ${remote} default: ${detail}`);
  }
  const branch = output.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m)?.[1];
  const commit = output.match(/^([a-f0-9]{40,64})\s+HEAD$/m)?.[1];
  if (!branch || !commit) throw new Error(`${remote} HEAD lacks a symbolic ref or object ID`);
  // Local object probes go through gitExec: an inherited GIT_DIR or
  // GIT_OBJECT_DIRECTORY would otherwise decide, in a different repository,
  // whether the authoritative base is already materialized here.
  const objectPresent = () => {
    try {
      git(root, ["cat-file", "-e", `${commit}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  };
  if (!objectPresent()) {
    try {
      execFileSync(
        "git",
        ["fetch", "--no-tags", "--quiet", "--", remoteTarget, `refs/heads/${branch}`],
        {
          cwd: root,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
          stdio: ["ignore", "ignore", "pipe"],
          timeout: 30_000,
        }
      );
    } catch (error) {
      throw new Error(
        `cannot fetch authoritative ${remote} object: ${String(error.stderr || error.message)
          .trim()
          .slice(0, 300)}`
      );
    }
    if (!objectPresent())
      throw new Error(
        `cannot materialize authoritative ${remote} object ${commit.slice(0, 12)} after fetching refs/heads/${branch}`
      );
  }
  return {
    ref: `${remote}/${branch}`,
    commit,
    remote_push_url_sha256: digest(Buffer.from(remoteTarget)),
  };
}

// The certified inventory is JSON, so a path it cannot represent losslessly
// must not be frozen into it. Git paths are arbitrary bytes; decoding them as
// UTF-8 turns every invalid sequence into U+FFFD, which makes two distinct
// paths indistinguishable downstream (see pathKey in lib/review-freshness.js).
// Refusing to certify such a path keeps the freeze honest and costs only a full
// review round for a repository that genuinely carries one.
function decodeCertifiablePath(latin1Value) {
  const bytes = Buffer.from(latin1Value, "latin1");
  const decoded = bytes.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(bytes))
    throw new Error(
      `changed path is not valid UTF-8 and cannot be certified: ${JSON.stringify(decoded)}`
    );
  return decoded;
}

function changedFileInventory(root, baseCommit, commit) {
  const raw = git(root, trustedDiffArgs("--name-status", "-z", `${baseCommit}...${commit}`), null);
  // latin1 is a byte-for-byte decode, so splitting on NUL matches the raw -z
  // framing; each path is converted to UTF-8 only after the round-trip guard.
  const fields = raw.toString("latin1").split("\0");
  if (fields.at(-1) === "") fields.pop();
  const rows = [];
  let committedBytes = 0;
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++];
    if (!/^(?:[ACDMRTUXB]|R\d{1,3}|C\d{1,3})$/.test(status))
      throw new Error(`unsupported git status ${status}`);
    let oldPath = null;
    let filePath = decodeCertifiablePath(fields[index++]);
    if (/^[RC]/.test(status)) {
      oldPath = filePath;
      filePath = decodeCertifiablePath(fields[index++]);
    }
    validateGitPath(filePath);
    if (oldPath) validateGitPath(oldPath);
    const deleted = status === "D";
    const binding = deleted
      ? { sha256: null, bytes: null }
      : bindCommittedFile(root, commit, filePath, MAX_CHANGED_FILE_BYTES - committedBytes);
    if (!deleted) committedBytes += binding.bytes;
    rows.push({ path: filePath, old_path: oldPath, status, ...binding });
  }
  return rows.sort((left, right) => left.path.localeCompare(right.path));
}

function bindCommittedFile(root, commit, relative, remainingBytes = MAX_CHANGED_FILE_BYTES) {
  const bytes = readCommittedBlob(root, commit, relative, remainingBytes);
  return { sha256: digest(bytes), bytes: bytes.length };
}

function readCommittedBlob(
  root,
  commit,
  relative,
  remainingBytes = MAX_CHANGED_FILE_BYTES,
  aggregateError = null
) {
  const tree = git(root, ["ls-tree", "-z", commit, "--", relative], null).toString("utf8");
  const match = tree.match(/^([0-7]{6}) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/);
  if (!match || match[3] !== relative || match[1] === "120000")
    throw new Error(`changed path must be a committed regular blob: ${relative}`);
  const size = Number(git(root, ["cat-file", "-s", match[2]]).trim());
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BOUND_BYTES)
    throw new Error(`changed file exceeds 64 MiB: ${relative}`);
  if (!Number.isSafeInteger(remainingBytes) || remainingBytes < 0 || size > remainingBytes)
    throw new Error(
      aggregateError ||
        `changed files exceed the ${MAX_CHANGED_FILE_BYTES}-byte aggregate committed-byte budget`
    );
  const bytes = git(root, ["cat-file", "blob", match[2]], null);
  if (bytes.length !== size) throw new Error(`changed blob size drifted: ${relative}`);
  return bytes;
}

function optionalBinding(root, relative, label) {
  const loaded = readOptionalFile(root, relative, label, MAX_JSON_BYTES);
  if (!loaded) return null;
  let value;
  try {
    value = JSON.parse(loaded.bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${label} must be valid JSON: ${error.message}`);
  }
  return { ...loaded.binding, commit: value.commit || null, outcome: value.outcome || null };
}

function canonicalAcceptanceDigest(bytes, label) {
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${label} must be valid JSON: ${error.message}`);
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error(`${label} must be a JSON array of strings`);
  return digest(Buffer.from(JSON.stringify(value)));
}

function optionalJsonFileBinding(root, relative, label) {
  const loaded = readOptionalFile(root, relative, label, MAX_JSON_BYTES);
  if (!loaded) return null;
  let value;
  try {
    value = JSON.parse(loaded.bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${label} must be valid JSON: ${error.message}`);
  }
  return { binding: loaded.binding, value };
}

function readOptionalFile(root, relative, label, maxBytes) {
  if (!relative) return null;
  validateGitPath(relative);
  let bytes;
  try {
    bytes = readProjectInput(root, relative, maxBytes).bytes;
  } catch (error) {
    if (error.message === `input exceeds ${maxBytes}-byte budget`)
      throw new Error(`${label} exceeds ${maxBytes === MAX_JSON_BYTES ? "4 MiB JSON" : "64 MiB"}`);
    throw error;
  }
  return {
    binding: { path: relative.split(path.sep).join("/"), sha256: digest(bytes) },
    bytes,
  };
}

function assertCleanWorktree(root) {
  const dirty = git(root, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (dirty.trim())
    throw new Error("review target requires a clean worktree; commit or remove changes");
}

function loadProfile(name) {
  return resolveReviewProfile({ profile: name }, process.cwd()).runtime;
}

function retainedReviewProfile(root, report) {
  const loaded = optionalJsonFileBinding(root, report.target?.path, "prior Review target");
  if (!loaded || loaded.binding.sha256 !== report.target?.sha256)
    throw new Error("prior Review report must bind its exact target bytes");
  const workers = loaded.value.allocation;
  if (!Array.isArray(workers) || workers.length === 0)
    throw new Error("prior Review target must contain a frozen allocation");
  const first = workers[0];
  if (
    workers.some(
      (worker) =>
        worker.profile !== first.profile ||
        JSON.stringify(worker.runtime) !== JSON.stringify(first.runtime)
    )
  )
    throw new Error("cannot collapse heterogeneous prior Review profiles into one target profile");
  return { name: first.profile, runtime: first.runtime };
}

function resolveReviewProfile(options, root, execution = null, retained = null) {
  const { registry: data, matchesProfile } = require("./lib/review-profiles");
  const persisted = execution && execution.runtime !== "inline" ? execution : null;
  const provider = persisted?.runtime || "codex";
  const selected =
    options.profile || retained
      ? null
      : require("./lib/execution-policy").selectExecutionProfile({
          data,
          provider,
          workflow: "review",
          sourceDir: root,
          ...(options.env ? { env: options.env } : {}),
        });
  const phasePolicy = selected?.scope === "workflow" ? selected : null;
  const name =
    options.profile ||
    retained?.name ||
    phasePolicy?.profileName ||
    persisted?.profile ||
    selected?.profileName ||
    "codex-workhorse";
  const profile = data.profiles?.[name];
  if (!profile || !new Set(["codex", "claude", "inline"]).has(profile.provider))
    throw new Error(`unknown or invalid review profile ${name}`);
  if (!profile.model || !profile.effort || profile.externalEffects !== false)
    throw new Error(`review profile ${name} lacks safe model metadata`);
  const retainSelection =
    !options.profile || (profile.modelFloor !== undefined && retained?.name === name);
  if (retainSelection && retained) {
    if (!matchesProfile(name, retained.runtime))
      throw new Error("retained Review runtime does not match its named profile");
    if (!options.model && !options.effort) return structuredClone(retained);
  }
  if (
    !options.profile &&
    !phasePolicy &&
    !retained &&
    persisted &&
    !matchesProfile(name, {
      provider: persisted.runtime,
      model: persisted.model,
      effort: persisted.reasoning,
      external_effects: false,
    })
  )
    throw new Error("persisted Dev execution does not match its named Review profile");
  const effort =
    options.effort ||
    (options.profile && !retainSelection
      ? profile.effort
      : retained?.runtime.effort ||
        phasePolicy?.effort ||
        persisted?.reasoning ||
        selected?.effort ||
        profile.effort);
  const model =
    options.model ||
    (options.profile && !retainSelection
      ? profile.model
      : retained?.runtime.model ||
        phasePolicy?.model ||
        persisted?.model ||
        selected?.model ||
        profile.model);
  const selectedReview = {
    name,
    runtime: {
      provider: profile.provider,
      model,
      effort,
      external_effects: false,
    },
  };
  if (!matchesProfile(name, selectedReview.runtime))
    throw new Error("Invalid Review model or effort for " + name);
  return selectedReview;
}

function validateGitPath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4096 ||
    path.isAbsolute(value) ||
    value.split(/[\\/]/).includes("..") ||
    value.includes("\0")
  )
    throw new Error(`invalid project-relative path: ${String(value)}`);
}

function digest(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function positiveInt(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1)
    throw new Error(`${label} must be a positive integer`);
  return number;
}

function parseArgs(argv) {
  const out = {};
  const map = {
    "--root": "root",
    "--out": "outPath",
    "--run-id": "runId",
    "--round": "round",
    "--mode": "mode",
    "--profile": "profile",
    "--model": "model",
    "--effort": "effort",
    "--max-workers": "maxWorkers",
    "--remote": "remote",
    "--base": "baseRef",
    "--base-commit": "baseCommit",
    "--commit": "commit",
    "--acceptance": "acceptancePath",
    "--dev-session": "devSessionPath",
    "--design-critique": "designCritiquePath",
    "--prior-report": "priorReportPath",
    "--prior-resolution": "priorResolutionPath",
    "--recovery": "recoveryPath",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const key = map[argv[index]];
    if (!key) throw new Error(`unknown argument ${argv[index]}`);
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`${argv[index - 1]} requires a value`);
    out[key] = value;
  }
  if (!out.outPath) throw new Error("--out is required");
  return out;
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    validateGitPath(options.outPath);
    const requestedRound = positiveInt(options.round || 1, "round");
    const requestedRoot = reviewRootFromTargetPath(options.outPath, requestedRound);
    if (
      requestedRound > 1 &&
      options.priorReportPath !== expectedPriorReportPath(requestedRoot, requestedRound)
    )
      throw new Error(
        `prior report path must equal ${expectedPriorReportPath(requestedRoot, requestedRound)}`
      );
    const target = buildReviewTarget(options);
    assertDevReviewLineage(
      fs.realpathSync(path.resolve(options.root || process.cwd())),
      options.outPath,
      target
    );
    const reviewRoot = reviewPathContext(
      options.outPath,
      target.review_round,
      target.run_id
    ).evidenceRoot;
    requireReviewPath(
      options.outPath,
      expectedReviewPath(reviewRoot, target.review_round, "target"),
      "target"
    );
    require("./review-upstream").snapshotDesign(
      options.root || process.cwd(),
      options.outPath,
      target
    );
    try {
      const publication = projectFile.writeProjectJsonAtomic(
        options.root || process.cwd(),
        options.outPath,
        target,
        {
          fileMode: 0o600,
          directoryMode: 0o700,
          replace: false,
        }
      );
      if (!publication.directory_synced)
        process.stderr.write(
          `Warning: target committed with unsupported directory sync ${publication.directory_sync_error}.\n`
        );
    } catch (error) {
      if (/EEXIST|file exists/i.test(error.message))
        throw new Error("refusing to overwrite an existing review target");
      throw error;
    }
    process.stdout.write(`${JSON.stringify(target, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

module.exports = {
  assertCleanWorktree,
  assertDevReviewLineage,
  buildReviewTarget,
  resolveReviewProfile,
  changedFileInventory,
  loadDevContext,
  loadProfile,
  parseArgs,
  readCommittedBlob,
  remoteForBaseRef,
  resolveTrustedBase,
};

if (require.main === module) process.exitCode = main();

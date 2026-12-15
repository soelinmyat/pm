#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { loadDevSession } = require("./lib/dev-session-location");
const { acquireOwnedLock, readLockOwner } = require("./lib/owned-lock");
const { withReleaseTransactionLock } = require("./lib/release-transaction-lock");
const { acquireSessionLock } = require("./dev-session");
const { hasCurrentUiSkip, resolveSessionLayout } = require("./lib/dev-gate-writer");
const {
  checkGateManifest,
  resolveArtifactPath,
  resolveEnforcementContext,
} = require("./dev-gate-check");
const { validateSession } = require("./lib/dev-session-schema");
const { bindReleaseEvidence, releaseReadiness } = require("./lib/release-transaction-schema");
const {
  canonicalQaReport,
  captureChecked,
  matchesSnapshot,
} = require("./lib/managed-native-proof");
const { readCanonicalQaReport } = require("./lib/qa-report-schema");
const { runCommand } = require("./release-transaction");
const { localBridgeKey } = require("./lib/managed-native-bridge");
const { runManagedNativePush } = require("./lib/managed-native-push");
const {
  RAILS,
  digest,
  enroll,
  gitCommand,
  normalizedGitHubRepository,
  remoteTip,
  resolveExecutable,
  smallFile,
} = require("./lib/managed-native-contract");
const { checkReview, expandFromReport } = require("./review-check");
const { renderReviewReport } = require("./review-report");
const { isGitObjectId } = require("./lib/git-object-id");
const { writeJsonAtomic } = require("./lib/atomic-file");

const MAX_LOG = 64 * 1024 * 1024;

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const read = (file) => JSON.parse(smallFile(file).toString("utf8"));

function pm(root, tool, argv, env) {
  const result = spawnSync(process.execPath, [path.join(__dirname, tool), ...argv], {
    cwd: root,
    env,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 120_000,
  });
  return result.status === 0;
}

function testProcess(root, env, argv, artifact, scope) {
  return new Promise((resolve, reject) => {
    const file = fs.openSync(artifact, "wx", 0o600);
    const hash = createHash("sha256");
    let size = 0,
      overflow = false;
    const p = (scope ? scope.spawn : spawn)(argv[0], argv.slice(1), {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    const consume = (chunk) => {
      size += chunk.length;
      if (size > MAX_LOG) {
        overflow = true;
        return p.kill("SIGKILL");
      }
      hash.update(chunk);
      fs.writeSync(file, chunk);
    };
    p.stdout.on("data", consume);
    p.stderr.on("data", consume);
    p.once("error", reject);
    p.once("close", (status, signal) => {
      try {
        const exitCode = overflow || signal ? 1 : (status ?? 1);
        if (size === 0) {
          consume(
            Buffer.from(`[PM native verification: no child output; exit code ${exitCode}]\n`)
          );
        }
        fs.fsyncSync(file);
        fs.closeSync(file);
        resolve({
          exit_code: exitCode,
          artifact,
          command: JSON.stringify(argv),
          sha256: "sha256:" + hash.digest("hex"),
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}

function matchDestination(session, snapshot, transaction, root, url) {
  const source = transaction.source;
  return (
    snapshot?.schema_version === 1 &&
    snapshot.run_id === session.run_id &&
    session.run_id === transaction.run_id &&
    session.slug === transaction.slug &&
    session.source.worktree === root &&
    session.source.delivery_remote === source.delivery_remote &&
    session.source.default_branch === source.base_branch &&
    session.source.branch === source.head_branch &&
    snapshot.delivery_remote === source.delivery_remote &&
    snapshot.push_url_sha256 === source.push_url_sha256 &&
    snapshot.head_branch === source.head_branch &&
    snapshot.base_branch === source.base_branch &&
    snapshot.github_name_with_owner === source.repository &&
    normalizedGitHubRepository(url) === source.repository &&
    digest(url) === source.push_url_sha256
  );
}

function matchSnapshot(session, snapshot, transaction, root, url) {
  return (
    matchDestination(session, snapshot, transaction, root, url) &&
    session.status === "active" &&
    ["review", "ship"].includes(session.phase) &&
    session.authority?.push_feature_branch === true &&
    session.authority_log?.some((entry) => entry.actions?.includes("push_feature_branch")) &&
    snapshot.authorization?.push_feature_branch === true
  );
}

function gateArgs(gates, target) {
  return [
    "--manifest",
    gates,
    "--commit",
    target.head,
    "--branch",
    target.branch,
    "--review-evidence-mode",
    "enforce",
    "--require-authority",
    "push_feature_branch",
    "--remote",
    target.remote,
    "--base",
    `${target.remote}/${target.defaultBranch}`,
  ];
}

function ensureReviewCheckpoint(options, checked) {
  const reportPath = path.posix.join(path.posix.dirname(options.targetPath), "report.json");
  const humanReportPath = options.humanReportPath
    ? path.posix.join(path.posix.dirname(reportPath), "report.html")
    : undefined;
  const checkpoint = { ...options, reportPath, humanReportPath, fromReport: false };
  const file = path.join(options.root, reportPath);
  if (!fs.existsSync(file)) {
    const written = checkReview({ ...checkpoint, writeReport: true });
    assert(written.ok, "could not publish the immutable source Review checkpoint");
  }
  if (humanReportPath && !fs.existsSync(path.join(options.root, humanReportPath))) {
    renderReviewReport({ root: options.root, reportPath, outputPath: humanReportPath });
  }
  const verified = checkReview(checkpoint);
  const identity = (report) => ({ ...report, checked_at: null, human_report: null });
  assert(
    verified.ok && same(identity(verified.report), identity(checked.report)),
    "immutable source Review checkpoint differs from the passing canonical report"
  );
  return { file, bytes: smallFile(file) };
}

function hasSourceLocalRfc(root, session) {
  const rfc = session.task?.rfc_sidecar;
  if (!rfc) return true;
  try {
    return (
      rfc.path.startsWith(root + path.sep) &&
      fs.realpathSync(rfc.path) === rfc.path &&
      fs.lstatSync(rfc.path).isFile()
    );
  } catch {
    return false;
  }
}

async function invokeManaged(sessionPath, reviewDraftPath, lease) {
  const root = fs.realpathSync(".");
  const env = { ...process.env };
  // Do not use an untrusted command-local Git override or allow Rails to
  // inherit a remote/explicit database selection in this optional route.
  assert(
    !Object.keys(env).some(
      (name) =>
        env[name] &&
        /^(?:GIT_CONFIG_|GIT_DIR$|GIT_WORK_TREE$|GIT_INDEX_FILE$|DYLD_|LD_|NODE_OPTIONS$|NODE_PATH$)/.test(
          name
        )
    ),
    "unsupported native push environment"
  );
  const loaded = loadDevSession(root, { sessionPath });
  const readSession = () => loadDevSession(root, { sessionPath: loaded.path }).value;
  const canonical = loaded.value;
  const { sessionDir: dir, manifestPath: gates } = resolveSessionLayout(loaded.path, canonical);
  const transactionPath = path.join(dir, "ship/release-transaction.json");
  const snapshotPath = path.join(dir, "ship/delivery-contract.json");
  const sourceReview = path.join(dir, "review/report.json");
  const readTx = () => read(transactionPath);
  function canonicalLocks(fn) {
    const unlockSession = acquireSessionLock(loaded.path);
    try {
      return withReleaseTransactionLock(transactionPath, fn);
    } finally {
      unlockSession();
    }
  }
  const transaction = readTx(),
    source = transaction.source;
  assert(source.base_branch === "main", "unsupported protected branch");
  const git = resolveExecutable("git", env);
  const g = (args) => gitCommand(git, root, env, args).toString("utf8").trim();
  const url = g(["remote", "get-url", "--push", "--all", "--", source.delivery_remote]);
  const target = {
    remote: source.delivery_remote,
    url,
    branch: source.head_branch,
    defaultBranch: source.base_branch,
    head: transaction.release.prepared_commit,
  };
  const ref = "refs/heads/" + target.branch,
    baseRef = "refs/heads/main";
  const getTip = (which) => remoteTip(git, root, env, target.url, which);
  const delivery = read(snapshotPath);
  assert(
    matchDestination(canonical, delivery, transaction, root, url),
    "push observation does not match the frozen delivery destination"
  );
  const release = (args) => runCommand({ transaction: transactionPath, ...args }, { cwd: root });
  const targetDoc = path.join(dir, "ship/native-push-target.json");
  const pushTarget = {
    managed_native: true,
    remote: target.remote,
    repository: source.repository,
    branch: target.branch,
    commit: target.head,
  };
  const qa = transaction.evidence?.qa;
  const qaReport = canonicalQaReport(canonical, loaded.path);
  function evidenceDigest(kind, record) {
    const file = path.resolve(root, record.artifact);
    if (kind === "qa" && file === qaReport) {
      assert(fs.realpathSync(file) === file, "noncanonical QA report path");
      return digest(readCanonicalQaReport(file));
    }
    assert(file.startsWith(root + path.sep), "release evidence is outside the source worktree");
    return digest(smallFile(file));
  }
  const qaFile = qa && path.resolve(root, qa.artifact);
  const qaUsesManifest = qaFile === gates;
  const qaUsesReport = !!qaReport && qaFile === qaReport;
  function retainedEvidenceCurrent(active) {
    return ["review", "qa"].every((kind) => {
      const record = active.evidence[kind];
      return record?.commit === target.head && record.sha256 === evidenceDigest(kind, record);
    });
  }
  const invokeGate = ({ canonical: session, manifest }) => {
    if (validateSession(session).length) return false;
    const context = resolveEnforcementContext({
      cwd: root,
      session,
      enforce: true,
      currentCommit: target.head,
      currentBranch: target.branch,
      remote: target.remote,
    });
    const routed = session.routing.required_gates;
    const qaRow = manifest.gates?.find((row) => row?.name === "qa");
    if (qaUsesManifest && qaRow?.status !== "skipped") return false;
    if (
      qaUsesReport &&
      (!routed.includes("qa") ||
        qaRow?.status !== "passed" ||
        resolveArtifactPath(qaRow.artifact, root) !== qaReport)
    )
      return false;
    const opts = {
      ...context,
      currentCommit: target.head,
      manifestPath: gates,
      artifactRoot: root,
      runId: session.run_id,
      canonicalSession: session,
      requireSessionBinding: true,
      reviewEvidenceMode: "enforce",
      requiredAuthorities: ["push_feature_branch"],
    };
    // Explicit selections are for scoped gate writes; only the ordinary
    // invocation enforces the session's mandatory risk-based minimum.
    return (
      checkGateManifest(manifest, opts).ok &&
      (!qaUsesManifest ||
        !routed.length ||
        routed.includes("qa") ||
        checkGateManifest(manifest, { ...opts, requiredGates: [...routed, "qa"] }).ok)
    );
  };
  let started = transaction;
  let attempt, journal, sealPath;
  function assignAttempt() {
    attempt = started.effects.push.attempts.at(-1)?.number;
    journal = path.join(dir, "ship", `native-push-${started.generation}-${attempt}`);
    sealPath = path.join(journal, "verified.json");
  }

  function finish(outcome, observed, reason) {
    const observation_file = path.join(journal, "remote-observation.json");
    const receipt_file = path.join(journal, "remote-receipt.json");
    const receipt = { remote_tip: observed };
    const observation = { target: pushTarget, receipt, ref };
    const options = { directoryMode: 0o700, fileMode: 0o600 };
    writeJsonAtomic(observation_file, observation, options);
    if (outcome === "matched") writeJsonAtomic(receipt_file, receipt, options);
    return release({
      command: "reconcile",
      effect: "push",
      outcome,
      observation_file,
      expected_generation: started.generation,
      expected_attempt: attempt,
      managed_lease_token: lease.token,
      ...(outcome === "matched" ? { receipt_file } : { reason }),
    }).decision;
  }
  const proofInput = (results) => ({
    root,
    sessionPath: loaded.path,
    gatesPath: gates,
    review: sourceReview,
    results,
  });
  function sealMatchesUnderSessionLock() {
    try {
      return withReleaseTransactionLock(transactionPath, () => {
        const active = readTx(),
          evidence = active.evidence.verification;
        const seal = read(sealPath);
        return (
          evidence.commit === target.head &&
          evidence.artifact === path.relative(root, sealPath) &&
          evidence.sha256 === digest(smallFile(sealPath)) &&
          seal.completed === true &&
          seal.run_id === canonical.run_id &&
          seal.generation === started.generation &&
          seal.attempt === attempt &&
          seal.head === target.head &&
          retainedEvidenceCurrent(active) &&
          matchesSnapshot(proofInput(seal.results), seal.checked) &&
          same(captureChecked(proofInput(seal.results), invokeGate), seal.checked)
        );
      });
    } catch {
      return false;
    }
  }
  function finishMatched(observed) {
    const releaseSession = acquireSessionLock(loaded.path);
    try {
      return sealMatchesUnderSessionLock() ? finish("matched", observed) : "observe-first";
    } finally {
      releaseSession();
    }
  }
  if (transaction.effects.push) {
    const existing = transaction.effects.push;
    assert(
      same(existing.target, pushTarget),
      "native push target differs from the frozen journal target"
    );
    if (existing.status === "verified")
      return getTip(ref) === target.head ? "already-verified" : "blocked";
    if (existing.status === "attempting") {
      assignAttempt();
      // Observe only the exact frozen destination under the owned lease.
      // Authorizations, hook enrollment and base freshness are not required
      // to learn whether an earlier effect happened.
      let frozen, observed;
      try {
        frozen = read(path.join(journal, "identity.json"));
        observed = getTip(ref);
      } catch {
        return "observe-first";
      }
      if (
        frozen.run_id !== canonical.run_id ||
        frozen.head !== target.head ||
        frozen.generation !== started.generation ||
        frozen.attempt !== attempt ||
        (frozen.previous !== null && !isGitObjectId(frozen.previous))
      )
        return "observe-first";
      if (observed === target.head) return finishMatched(observed);
      if (frozen.previous === observed)
        return finish("absent", observed, "native push was not applied");
      return finish("conflict", observed, "destination diverged during native push");
    }
  }

  // Observe previously attempted effects above regardless of present
  // eligibility. A fresh managed attempt does not certify external RFCs.
  assert(
    hasSourceLocalRfc(root, canonical),
    "bound RFC is not a canonical file in the source worktree; use ordinary full verification"
  );
  assert(
    !Object.keys(env).some(
      (name) => env[name] && /^(?:LEFTHOOK_|PM_NATIVE_PUSH_|SKIP_CODEX_REVIEW$)/.test(name)
    ),
    "unsupported native push environment"
  );
  assert(
    !Object.keys(env).some((name) => env[name] && /(?:DATABASE|POSTGRES)_URL$/.test(name)),
    "native push refuses database URL overrides"
  );
  if (env.PGHOST)
    assert(["localhost", "127.0.0.1", "::1"].includes(env.PGHOST), "local test database required");
  for (const name of [
    "PGHOSTADDR",
    "PGSERVICE",
    "PGSERVICEFILE",
    "BUNDLE_GEMFILE",
    "WORKTREE_TEST_DB_SUFFIX",
    "PGDATABASE",
    "PGOPTIONS",
    "CLEANLOG_API_DB_LOCK_DIR",
    "RUBYOPT",
    "RUBYLIB",
    "BASH_ENV",
  ])
    assert(!env[name], "native push refuses database/tool overrides");
  for (const dir of [root, path.join(root, "apps/api")]) {
    assert(
      !fs
        .readdirSync(dir)
        .some(
          (name) =>
            /^\.env(?:\.|$)/.test(name) &&
            ![".env.example", ".env.sample", ".env.template"].includes(name)
        ),
      "native push refuses dotenv overrides"
    );
  }

  assert(
    canonical.candidate?.route === "comprehensive",
    "managed push does not change candidate routing"
  );
  assert(
    canonical.routing.review_mode === "full" &&
      !canonical.routing?.qa_restarts &&
      !canonical.routing?.qa_recovery &&
      !transaction.evidence?.candidate &&
      transaction.evidence?.qa?.commit === transaction.release?.prepared_commit,
    "managed push needs the ordinary full review route"
  );
  assert(
    qaUsesManifest
      ? hasCurrentUiSkip(canonical, "qa", target.head)
      : qa.sha256 === evidenceDigest("qa", qa),
    "QA evidence is stale"
  );
  assert(
    matchSnapshot(canonical, read(snapshotPath), transaction, root, url),
    "current push authorization does not match delivery contract"
  );
  assert(
    g(["remote", "get-url", "--all", "--", target.remote]) === url,
    "different or multiple remote URLs"
  );
  const reviewBytes = smallFile(sourceReview);
  const draft = read(path.resolve(reviewDraftPath));
  assert(
    draft.run_id === canonical.run_id &&
      draft.phase === "review" &&
      draft.commit === target.head &&
      draft.status === "passed" &&
      draft.attempt ===
        (canonical.phase === "review"
          ? canonical.phase_attempt
          : canonical.attempts.filter((item) => item.phase === "review").at(-1)?.attempt) &&
      Array.isArray(draft.evidence) &&
      draft.evidence.length === 1 &&
      draft.evidence[0].kind === "review" &&
      draft.evidence[0].exit_code === 0 &&
      path.resolve(draft.evidence[0].artifact || "") === sourceReview,
    "provide the checked ordinary source Review result, without any test receipts"
  );
  const reviewOptions = expandFromReport({
    root,
    reportPath: path.relative(root, sourceReview),
    fromReport: true,
  });
  const checked = checkReview(reviewOptions);
  assert(
    checked.ok &&
      checked.report.outcome === "passed" &&
      smallFile(sourceReview).equals(reviewBytes),
    "ordinary source Review is not passing"
  );
  const reviewed = checked.report.source;
  const base = reviewed.base_commit;
  assert(
    isGitObjectId(base) &&
      reviewed.commit === target.head &&
      reviewed.base_ref === `${target.remote}/${target.defaultBranch}` &&
      reviewed.remote_push_url_sha256 === digest(url).slice(7) &&
      getTip(baseRef) === base,
    "reviewed protected base or delivery identity is not current"
  );
  const bridgeKey = localBridgeKey();
  const plan = enroll({ git, root, env, base, head: target.head });
  const checkpoint = ensureReviewCheckpoint(reviewOptions, checked);
  if (!transaction.effects.push) {
    writeJsonAtomic(targetDoc, pushTarget, { directoryMode: 0o700, fileMode: 0o600 });
    release({ command: "plan", effect: "push", target_file: targetDoc });
  }
  target.previous = getTip(ref);
  assert(
    target.previous !== target.head,
    "remote already has this head; fresh push proof cannot be established"
  );
  const begun = release({
    command: "begin",
    effect: "push",
    actor: "root",
    session: loaded.path,
    managed_lease_token: lease.token,
  });
  if (begun.decision !== "execute") return begun.decision;
  started = readTx();
  assignAttempt();
  fs.mkdirSync(journal, { mode: 0o700 });
  writeJsonAtomic(
    path.join(journal, "identity.json"),
    {
      previous: target.previous,
      head: target.head,
      base,
      generation: started.generation,
      attempt,
      run_id: canonical.run_id,
      lease_token: lease.token,
    },
    { directoryMode: 0o700, fileMode: 0o600 }
  );

  const boundBase = () => getTip(baseRef) === base;
  const currentSession = ({ finalized } = {}) => {
    const session = readSession(),
      active = readTx(),
      effect = active.effects.push;
    return (
      matchSnapshot(session, read(snapshotPath), active, root, url) &&
      (finalized ? session.phase === "ship" : same(session, canonical)) &&
      active.generation === started.generation &&
      effect.status === "attempting" &&
      effect.attempts.at(-1).number === attempt &&
      same(effect.target, pushTarget) &&
      active.release.prepared_commit === target.head
    );
  };
  function boundary(opts = {}) {
    return (
      readLockOwner(lease.path).token === lease.token &&
      localBridgeKey().equals(bridgeKey) &&
      currentSession(opts) &&
      smallFile(sourceReview).equals(reviewBytes) &&
      g(["symbolic-ref", "--short", "HEAD"]) === target.branch &&
      g(["rev-parse", "HEAD"]) === target.head &&
      g(["status", "--porcelain=v1", "--untracked-files=all"]) === "" &&
      g(["remote", "get-url", "--push", "--all", "--", target.remote]) === url &&
      g(["remote", "get-url", "--all", "--", target.remote]) === url &&
      getTip(ref) === target.previous &&
      boundBase()
    );
  }

  const testEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(?:PM_NATIVE_PUSH|GIT_|LEFTHOOK)/.test(key))
  );
  const asTest = ({ exit_code, artifact, command }) => ({
    kind: "test",
    command,
    exit_code,
    artifact,
  });
  let failedTest;
  const chooseResults = async (rails, scope) => {
    const results = [rails];
    for (const [index, script] of plan.plan.supplemental_test_scripts.entries()) {
      const result = await testProcess(
        root,
        testEnv,
        [path.join(root, script)],
        path.join(journal, `supplement-${index}.log`),
        scope
      );
      if (result.exit_code !== 0) {
        failedTest = result;
        return null;
      }
      results.push(result);
    }
    return results;
  };
  const bind = (kind, artifact) =>
    release({
      command: "bind-evidence",
      kind,
      commit: target.head,
      artifact: path.relative(root, artifact),
      sha256: digest(smallFile(artifact)),
    });

  let finalResults, checkedSnapshot;
  const actual = await runManagedNativePush({
    root,
    git,
    env,
    target,
    bridgeKey,
    hook: plan.hook,
    manager: plan.manager,
    hookCurrent: plan.current,
    boundary,
    runRails: (scope) => testProcess(root, testEnv, RAILS, path.join(journal, "rails.log"), scope),
    async finalize(rails, scope) {
      const results = await chooseResults(rails, scope);
      if (!results || !boundary() || !plan.current()) return false;
      const resultPath = path.join(journal, "review-result.json");
      writeJsonAtomic(
        resultPath,
        { ...draft, evidence: [...draft.evidence, ...results.map(asTest)] },
        { directoryMode: 0o700, fileMode: 0o600 }
      );
      if (canonical.phase === "review") {
        if (
          !pm(
            root,
            "dev-session.js",
            ["record", "--session", loaded.path, "--result", resultPath],
            env
          )
        )
          return false;
      } else {
        const recertify = path.join(journal, "review-recertify.json");
        writeJsonAtomic(
          recertify,
          { review: [...draft.evidence, ...results.map(asTest)] },
          { directoryMode: 0o700, fileMode: 0o600 }
        );
        if (
          !pm(
            root,
            "dev-session.js",
            [
              "recertify",
              "--session",
              loaded.path,
              "--phases",
              "review",
              "--commit",
              target.head,
              "--evidence",
              recertify,
            ],
            env
          )
        )
          return false;
      }
      for (const name of ["review", "verification"])
        if (!pm(root, "dev-session.js", ["gate", "--session", loaded.path, "--name", name], env))
          return false;
      bind("review", sourceReview);
      finalResults = results;
      checkedSnapshot = canonicalLocks(() => {
        if (!currentSession({ finalized: true })) return null;
        return captureChecked(proofInput(results), invokeGate);
      });
      return !!checkedSnapshot;
    },
    async seal() {
      if (!checkedSnapshot || !finalResults) return false;
      return canonicalLocks(() => {
        const active = readTx(),
          inputs = proofInput(finalResults);
        if (
          !plan.current() ||
          !boundary({ finalized: true }) ||
          !same(active.evidence.qa, qa) ||
          !matchesSnapshot(inputs, checkedSnapshot)
        )
          return false;
        const proof = {
          run_id: canonical.run_id,
          generation: started.generation,
          attempt,
          head: target.head,
          base,
          completed: true,
          checked: checkedSnapshot,
          results: finalResults,
        };
        // The completed proof is published LAST. If validation, journal
        // binding or atomic write throws, recovery has no eligible seal.
        const proofBytes = Buffer.from(JSON.stringify(proof, null, 2) + "\n");
        // Only the checked canonical skip manifest is mutable in place:
        // final gate publication updated it. Passed QA artifacts stay immutable.
        const qaBound = qaUsesManifest
          ? bindReleaseEvidence(active, {
              kind: "qa",
              commit: target.head,
              artifact: qa.artifact,
              sha256: checkedSnapshot.gates,
            })
          : active;
        const next = bindReleaseEvidence(qaBound, {
          kind: "verification",
          commit: target.head,
          artifact: path.relative(root, sealPath),
          sha256: digest(proofBytes),
        });
        if (!releaseReadiness(next).ok) return false;
        try {
          if (
            !boundary({ finalized: true }) ||
            !matchesSnapshot(inputs, checkedSnapshot) ||
            !retainedEvidenceCurrent(next)
          )
            return false;
          writeJsonAtomic(transactionPath, next, { directoryMode: 0o700, fileMode: 0o600 });
          writeJsonAtomic(sealPath, proof, { directoryMode: 0o700, fileMode: 0o600 });
          return true;
        } catch (error) {
          fs.rmSync(sealPath, { force: true });
          throw error;
        }
      });
    },
  });
  const failure = failedTest || (actual.rails?.exit_code > 0 ? actual.rails : null);
  try {
    if (failure && canonical.phase === "review" && boundary()) {
      assert(
        smallFile(checkpoint.file).equals(checkpoint.bytes),
        "immutable source Review checkpoint changed after native launch"
      );
      const report = path.join(journal, "failed-review-result.json");
      writeJsonAtomic(
        report,
        {
          ...draft,
          status: "failed",
          summary: "Fresh managed verification failed.",
          evidence: [{ ...draft.evidence[0], artifact: checkpoint.file }, asTest(failure)],
        },
        { directoryMode: 0o700, fileMode: 0o600 }
      );
      assert(
        pm(root, "dev-session.js", ["record", "--session", loaded.path, "--result", report], env),
        "ordinary Dev failed verification record was refused"
      );
    }
  } catch (error) {
    // Failure evidence cannot confer publication or hide the result of an
    // already attempted external effect. Always go on to observe the ref.
    console.error("managed-verified-push: failed verification archival:", error.message);
  }
  let observed;
  try {
    observed = getTip(ref);
  } catch {
    return "observe-first";
  }
  if (observed === target.head) return actual.sealed ? finishMatched(observed) : "observe-first";
  if (observed === target.previous)
    return finish("absent", observed, "native push was not applied");
  return finish("conflict", observed, "destination diverged");
}

async function run(sessionPath, reviewDraftPath) {
  const active = loadDevSession(fs.realpathSync("."), { sessionPath });
  const { sessionDir } = resolveSessionLayout(active.path, active.value);
  const leasePath = path.join(sessionDir, "ship/native-push.owner.lock");
  assert(
    fs.realpathSync(path.dirname(leasePath)) === path.dirname(leasePath),
    "managed invocation lease requires the canonical private transaction directory"
  );
  const unlock = acquireOwnedLock(leasePath, {
    attempts: 1,
    reclaimAbandoned: false,
    timeoutMessage: "native push invocation is still owned; do not reconcile as absent",
  });
  let retain = false;
  try {
    const token = readLockOwner(leasePath).token;
    return await invokeManaged(active.path, reviewDraftPath, { path: leasePath, token });
  } catch (error) {
    retain = error.retainManagedLease === true;
    throw error;
  } finally {
    if (!retain) unlock();
  }
}

if (require.main === module) {
  const [session, review, ...extra] = process.argv.slice(2);
  if (!session || !review || extra.length) {
    console.error(
      "Usage: managed-verified-push <canonical session.json> <checked review phase-result without test evidence>"
    );
    process.exitCode = 1;
  } else {
    run(session, review).then(
      (decision) => {
        console.log(JSON.stringify({ decision }));
        process.exitCode = ["verified", "already-verified"].includes(decision) ? 0 : 1;
      },
      (error) => {
        console.error("managed-verified-push:", error.message);
        process.exitCode = 1;
      }
    );
  }
}
module.exports = { run, matchSnapshot, gateArgs, testProcess };

#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { loadDevSession } = require("./lib/dev-session-location");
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

function testProcess(root, env, argv, artifact) {
  return new Promise((resolve, reject) => {
    const file = fs.openSync(artifact, "wx", 0o600);
    const hash = createHash("sha256");
    let size = 0,
      overflow = false;
    const p = spawn(argv[0], argv.slice(1), {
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
        fs.fsyncSync(file);
        fs.closeSync(file);
        resolve({
          exit_code: overflow || signal || !size ? 1 : (status ?? 1),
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

function matchSnapshot(session, snapshot, transaction, root, url) {
  const source = transaction.source;
  return (
    snapshot?.schema_version === 1 &&
    snapshot.run_id === session.run_id &&
    session.run_id === transaction.run_id &&
    session.slug === transaction.slug &&
    session.status === "active" &&
    ["review", "ship"].includes(session.phase) &&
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
    digest(url) === source.push_url_sha256 &&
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

async function run(sessionPath, reviewDraftPath) {
  const root = fs.realpathSync(".");
  const env = { ...process.env };
  // Do not use an untrusted command-local Git override or allow Rails to
  // inherit a remote/explicit database selection in this optional route.
  assert(
    !Object.keys(env).some(
      (name) =>
        env[name] &&
        (/^(?:GIT_CONFIG_|GIT_DIR$|GIT_WORK_TREE$|GIT_INDEX_FILE$|LEFTHOOK_|DYLD_|LD_|PM_NATIVE_PUSH_|NODE_OPTIONS$|NODE_PATH$|SKIP_CODEX_REVIEW$)/.test(
          name
        ) ||
          /(?:DATABASE|POSTGRES)_URL$/.test(name))
    ),
    "unsupported native push environment"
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

  const loaded = loadDevSession(root, { sessionPath });
  const readSession = () => loadDevSession(root, { sessionPath: loaded.path }).value;
  const canonical = loaded.value,
    dir = path.dirname(loaded.path);
  const transactionPath = path.join(dir, "ship/release-transaction.json");
  const snapshotPath = path.join(dir, "ship/delivery-contract.json");
  const gates = path.join(dir, "gates.json"),
    sourceReview = path.join(dir, "review/report.json");
  const readTx = () => read(transactionPath);
  const transaction = readTx(),
    source = transaction.source;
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
  const getTip = (which) => remoteTip(git, root, env, target.remote, which);
  const base = canonical.source.base_commit;
  assert(
    matchSnapshot(canonical, read(snapshotPath), transaction, root, url),
    "current push authorization does not match delivery contract"
  );
  assert(
    g(["remote", "get-url", "--all", "--", target.remote]) === url,
    "different or multiple remote URLs"
  );
  assert(getTip(baseRef) === base, "reviewed protected base is not current");
  const bridgeKey = localBridgeKey();
  const plan = enroll({ git, root, env, base, head: target.head });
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
  assert(
    pm(
      root,
      "review-check.js",
      ["--from-report", "--report", path.relative(root, sourceReview)],
      env
    ),
    "ordinary source Review is not passing"
  );
  const release = (args) => runCommand({ transaction: transactionPath, ...args }, { cwd: root });
  const targetDoc = path.join(dir, "ship/native-push-target.json");
  const pushTarget = {
    remote: target.remote,
    repository: source.repository,
    branch: target.branch,
    commit: target.head,
  };
  if (!transaction.effects.push) {
    writeJsonAtomic(targetDoc, pushTarget, { directoryMode: 0o700, fileMode: 0o600 });
    release({ command: "plan", effect: "push", target_file: targetDoc });
  }
  const existing = readTx().effects.push;
  assert(
    same(existing.target, pushTarget),
    "native push target differs from the frozen journal target"
  );
  target.previous = getTip(ref);
  const invokeGate = () => pm(root, "dev-gate-check.js", gateArgs(gates, target), env);
  const begun = release({ command: "begin", effect: "push", actor: "root", session: loaded.path });
  const started = readTx();
  const attempt = started.effects.push.attempts.at(-1)?.number;
  const journal = path.join(dir, "ship", `native-push-${started.generation}-${attempt}`);
  const sealPath = path.join(journal, "verified.json");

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
      ...(outcome === "matched" ? { receipt_file } : { reason }),
    }).decision;
  }
  function sealMatches() {
    try {
      const latest = readTx();
      const evidence = latest.evidence.verification;
      const seal = read(sealPath);
      return (
        evidence.commit === target.head &&
        evidence.artifact === path.relative(root, sealPath) &&
        evidence.sha256 === digest(smallFile(sealPath)) &&
        seal.run_id === canonical.run_id &&
        seal.generation === started.generation &&
        seal.attempt === attempt &&
        seal.head === target.head &&
        seal.gates === digest(smallFile(gates)) &&
        invokeGate()
      );
    } catch {
      return false;
    }
  }
  if (begun.decision === "already-verified")
    return target.previous === target.head ? "already-verified" : "blocked";
  if (begun.decision === "observe-first") {
    if (target.previous === target.head)
      return sealMatches() ? finish("matched", target.previous) : "observe-first";
    // A successful observation of the old ref is sufficient to release an
    // interrupted attempt; do not launch another Git process in this turn.
    let frozen;
    try {
      frozen = read(path.join(journal, "identity.json"));
    } catch {
      return "observe-first";
    }
    if (frozen.previous === target.previous)
      return finish("absent", target.previous, "native push was not applied");
    return finish("conflict", target.previous, "destination diverged during native push");
  }
  if (begun.decision !== "execute") return begun.decision;
  assert(
    target.previous !== target.head,
    "remote already has this head; fresh push proof cannot be established"
  );
  fs.mkdirSync(journal, { mode: 0o700 });
  writeJsonAtomic(
    path.join(journal, "identity.json"),
    {
      previous: target.previous,
      head: target.head,
      base,
      generation: started.generation,
      attempt,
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
  const chooseResults = async (rails) => {
    const results = [rails];
    for (const [index, script] of plan.plan.supplemental_test_scripts.entries()) {
      const result = await testProcess(
        root,
        testEnv,
        [path.join(root, script)],
        path.join(journal, `supplement-${index}.log`)
      );
      if (result.exit_code !== 0) return null;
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

  let finalResults;
  const actual = await runManagedNativePush({
    root,
    git,
    env,
    target,
    bridgeKey,
    hook: plan.hook,
    hookCurrent: plan.current,
    boundary,
    runRails: () => testProcess(root, testEnv, RAILS, path.join(journal, "rails.log")),
    async finalize(rails) {
      const results = await chooseResults(rails);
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
      if (!invokeGate() || !currentSession({ finalized: true })) return false;
      bind("review", sourceReview);
      finalResults = results;
      return true;
    },
    async seal() {
      if (!finalResults) return false;
      writeJsonAtomic(
        sealPath,
        {
          run_id: canonical.run_id,
          generation: started.generation,
          attempt,
          head: target.head,
          base,
          gates: digest(smallFile(gates)),
          results: finalResults,
        },
        { directoryMode: 0o700, fileMode: 0o600 }
      );
      bind("verification", sealPath);
      if (
        release({ command: "status" }).ready === true &&
        plan.current() &&
        boundary({ finalized: true })
      )
        return true;
      // Existing evidence remains audit data, not a remotely reconcilable seal.
      fs.unlinkSync(sealPath);
      return false;
    },
  });
  let observed;
  try {
    observed = getTip(ref);
  } catch {
    return "observe-first";
  }
  if (observed === target.head)
    return actual.sealed && sealMatches() ? finish("matched", observed) : "observe-first";
  if (observed === target.previous)
    return finish("absent", observed, "native push was not applied");
  return finish("conflict", observed, "destination diverged");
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

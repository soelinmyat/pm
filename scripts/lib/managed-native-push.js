"use strict";

const { createProcessScope } = require("./managed-native-processes");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { isGitObjectId, zeroObjectIdLike } = require("./git-object-id");

const { signature, authenticateRequest } = require("./managed-native-bridge");

const DRIVER = path.join(__dirname, "managed-native-push-driver.js");
const MAX_REQUEST = 8192;
const token = () => randomBytes(24).toString("hex");
const shellString = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

function exactUpdate(target, argv, encoded) {
  if (
    argv?.length !== 2 ||
    argv[0] !== target.remote ||
    argv[1] !== target.url ||
    typeof encoded !== "string" ||
    encoded.length > 5464
  )
    return false;
  const refs = Buffer.from(encoded, "base64");
  if (refs.toString("base64") !== encoded) return false;
  const to = "refs/heads/" + target.branch;
  const prior = target.previous || zeroObjectIdLike(target.head);
  return (
    refs.equals(Buffer.from(`HEAD ${target.head} ${to} ${prior}\n`)) ||
    refs.equals(Buffer.from(`${to} ${target.head} ${to} ${prior}\n`))
  );
}

function listen(server, socket) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
}

function runChild(scope, file, argv, env, root) {
  return new Promise((resolve, reject) => {
    const child = scope.spawn(file, argv, { env, cwd: root, stdio: "inherit", shell: false });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
}

// Internal route core. The caller must supply controller-owned, authenticated
// gates and ordinary proposal/push authority, not data supplied by a hook or
// candidate. The hook protocol accepts only "run lane", never result evidence.
async function runManagedNativePush({
  root,
  git,
  env,
  target,
  hook,
  hookCurrent,
  manager,
  boundary,
  runRails,
  finalize,
  seal = () => true,
  bridgeKey,
  deadlineMs = 3 * 60 * 60 * 1000,
  cleanupGraceMs = 1500,
}) {
  if (
    !Buffer.isBuffer(bridgeKey) ||
    bridgeKey.length !== 32 ||
    !path.isAbsolute(git) ||
    !path.isAbsolute(hook) ||
    !isGitObjectId(target.head) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(target.remote) ||
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(target.branch) ||
    target.branch === target.defaultBranch ||
    target.previous === target.head ||
    [
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_PARAMETERS",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "LEFTHOOK",
      "LEFTHOOK_BIN",
      "LEFTHOOK_CONFIG",
    ].some((name) => Object.hasOwn(env, name))
  )
    throw new Error("unsupported managed push context");
  if (!(await boundary()) || !hookCurrent()) throw new Error("managed push preflight failed");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-native-"));
  const socket = path.join(dir, "control");
  const hookDir = path.join(dir, "hooks");
  const launcher = path.join(hookDir, "pre-push");
  const driverToken = token(),
    laneToken = token();
  let phase = "waiting",
    rails,
    sealed = false,
    violated = false;
  const connections = new Set();
  const running = new Set();
  const scope = createProcessScope(cleanupGraceMs);
  let expired = false,
    deadlineAt = Infinity,
    timer,
    finishCancellation;
  const cancelled = new Promise((resolve) => {
    finishCancellation = resolve;
  });
  function cancel() {
    expired = true;
    finishCancellation({ code: null, signal: "cancelled" });
  }
  function deadlineOpen() {
    if (!expired && performance.now() >= deadlineAt) cancel();
    return !expired;
  }
  const interrupts = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of interrupts) process.once(signal, cancel);
  async function dispatch(message) {
    if (!deadlineOpen() || !message) return { ok: false };
    if (message.token === driverToken && message.event === "start" && phase === "waiting") {
      phase = "starting";
      if (
        !exactUpdate(target, message.argv, message.refs) ||
        !driverCurrent() ||
        !hookCurrent() ||
        !(await boundary()) ||
        !deadlineOpen()
      )
        return { ok: false };
      phase = "running";
      return { ok: true, hook, laneToken, manager };
    }
    if (
      message.event === "rails" &&
      message.token === laneToken &&
      authenticateRequest(message, bridgeKey)
    ) {
      if (phase !== "running") {
        violated = true;
        return { ok: false };
      }
      phase = "executing";
      // Actual child exit and transcript are produced by the coordinator.
      rails = await runRails(scope);
      phase = rails?.exit_code === 0 ? "tested" : "failed";
      const ok = phase === "tested" && deadlineOpen();
      return { ok, auth: signature(bridgeKey, "result", laneToken, message.nonce, ok) };
    }
    if (
      message.event === "finish" &&
      phase === "tested" &&
      !violated &&
      driverCurrent() &&
      message.token === driverToken
    ) {
      phase = "certifying";
      if (
        hookCurrent() &&
        (await boundary()) &&
        (await finalize(rails, scope)) &&
        hookCurrent() &&
        (await boundary({ finalized: true })) &&
        driverCurrent() &&
        !violated &&
        deadlineOpen() &&
        (await seal()) &&
        deadlineOpen()
      ) {
        phase = "certified";
        sealed = true;
        return { ok: true };
      }
      phase = "failed";
    }
    return { ok: false };
  }
  const server = net.createServer((client) => {
    connections.add(client);
    client.on("close", () => connections.delete(client)).on("error", () => {});
    let pending = "";
    client.setEncoding("utf8").on("data", (data) => {
      pending += data;
      if (Buffer.byteLength(pending) > MAX_REQUEST) return client.destroy();
      const newline = pending.indexOf("\n");
      if (newline === -1) return;
      client.pause();
      let submitted;
      try {
        submitted = JSON.parse(pending.slice(0, newline));
      } catch {
        return client.end('{"ok":false}');
      }
      const task = Promise.resolve(dispatch(submitted)).then(
        (result) => client.end(JSON.stringify(deadlineOpen() ? result : { ok: false })),
        () => client.end('{"ok":false}')
      );
      running.add(task);
      task.finally(() => running.delete(task));
    });
  });
  let driverIdentity, result, problem;
  function driverCurrent() {
    try {
      const observed = fs.lstatSync(launcher);
      return (
        observed.isFile() &&
        observed.dev === driverIdentity.dev &&
        observed.ino === driverIdentity.ino &&
        observed.mode === driverIdentity.mode &&
        observed.mtimeMs === driverIdentity.mtimeMs &&
        observed.ctimeMs === driverIdentity.ctimeMs
      );
    } catch {
      return false;
    }
  }
  try {
    fs.mkdirSync(hookDir, { mode: 0o700 });
    const invocation = shellString(process.execPath) + " " + shellString(DRIVER);
    fs.writeFileSync(launcher, `#!/bin/sh\nexec ${invocation} "$@"\n`, { mode: 0o700, flag: "wx" });
    driverIdentity = fs.lstatSync(launcher);
    await listen(server, socket);
    if (!driverCurrent()) throw new Error("managed push driver was replaced");
    const child = { ...env, PM_NATIVE_PUSH_SOCKET: socket, PM_NATIVE_PUSH_DRIVER: driverToken };
    deadlineAt = performance.now() + deadlineMs;
    timer = setTimeout(cancel, deadlineMs);
    const observed = await Promise.race([
      cancelled,
      runChild(
        scope,
        git,
        [
          "-c",
          "core.hooksPath=" + hookDir,
          "push",
          "--porcelain",
          "--",
          target.remote,
          `HEAD:refs/heads/${target.branch}`,
        ],
        child,
        root
      ),
    ]);
    result = { ...observed, phase, sealed: sealed && !expired, rails };
  } catch (error) {
    problem = error;
  } finally {
    expired = true;
    clearTimeout(timer);
    for (const signal of interrupts) process.removeListener(signal, cancel);
    for (const client of connections) client.destroy();
    try {
      await scope.stop();
      await Promise.allSettled([...running]);
    } catch (error) {
      error.retainManagedLease = true;
      problem = error;
    }
    try {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      if (!problem) problem = error;
    }
  }
  if (problem) throw problem;
  return result;
}

module.exports = { exactUpdate, runManagedNativePush };

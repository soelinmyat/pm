"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runManagedNativePush } = require("../scripts/lib/managed-native-push");

const haveLefthook = spawnSync("lefthook", ["version"]).stdout?.toString().trim() === "2.2.2";
const gitPath = fs.realpathSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim());

function fixture(t, mode) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-suite-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "checkout"),
    url = path.join(dir, "remote.git");
  const env = { PATH: process.env.PATH, HOME: dir, FIXTURE: dir, MODE: mode };
  fs.mkdirSync(root);
  env.FIXTURE_BRIDGE = path.join(dir, "trusted-bridge");
  const bridgeKey = Buffer.alloc(32, 24);
  function git(...args) {
    return execFileSync(gitPath, args, {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
  function write(file, value, mode = 0o600) {
    fs.writeFileSync(file, value, { mode });
  }
  const script = (file, body) => write(file, "#!/bin/sh\nset -eu\n" + body + "\n", 0o700);
  const bridge = path.join(dir, "bridge.js");
  write(
    bridge,
    "const {request}=require(" +
      JSON.stringify(path.resolve(__dirname, "../scripts/lib/managed-native-push-driver.js")) +
      ");" +
      "const {runLane}=require(" +
      JSON.stringify(path.resolve(__dirname, "../scripts/lib/managed-native-bridge.js")) +
      ");" +
      'runLane(request,process.env,Buffer.alloc(32,process.env.MODE==="forged-bridge"?25:24)).then(ok=>{process.exitCode=ok?0:1});'
  );
  script(env.FIXTURE_BRIDGE, 'exec "' + process.execPath + '" "' + bridge + '"');
  git("init", "-qb", "main");
  git("init", "-q", "--bare", url);
  git("config", "user.name", "Native fixture");
  git("config", "user.email", "test@example.invalid");
  git("remote", "add", "origin", url);
  git("commit", "--allow-empty", "-qm", "protected base");
  const base = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "advanced base");
  const advanced = git("rev-parse", "HEAD");
  git("push", "-q", "origin", "main");
  git("--git-dir=" + url, "update-ref", "refs/heads/main", base, advanced);
  git("switch", "-qc", "feature", base);
  const hook = path.join(root, ".git/hooks/pre-push");
  const log = path.join(dir, "suite.log");
  const initial = path.join(dir, "before");
  const final = path.join(dir, "after");
  const seal = path.join(dir, "seal");
  let authority = true;
  write(
    path.join(root, "lefthook.yml"),
    `pre-push:
  piped: true
  commands:
    before:
      priority: 1
      use_stdin: true
      run: cat > "$FIXTURE/before"
    rails-test:
      priority: 2
      run: |
        if [ "$MODE" != skipped ]; then "$FIXTURE_BRIDGE"; fi
        if [ "$MODE" = repeated-lane ]; then "$FIXTURE_BRIDGE" || :; fi
    after:
      priority: 3
      use_stdin: true
      run: |
        cat > "$FIXTURE/after"
        test "$MODE" != other-failure || exit 17
        if [ "$MODE" = driver-rewrite ]; then printf '# rewritten\\n' >> "$(dirname "$PM_NATIVE_PUSH_SOCKET")/hooks/pre-push"; fi
`
  );
  git("add", ".");
  git("commit", "-qm", "prepared feature");
  const head = git("rev-parse", "HEAD");
  execFileSync("lefthook", ["install", "pre-push"], { cwd: root, env, stdio: "ignore" });
  const original = fs.readFileSync(hook);
  if (mode === "missing-hook") fs.unlinkSync(hook);
  script(
    path.join(url, "hooks", "pre-receive"),
    `read before after ref
test "$ref" = refs/heads/feature
test "$(cat "$FIXTURE/seal")" = "$after"
test "$MODE" != server-reject`
  );
  const activeGit = mode === "ambiguous" ? path.join(dir, "git-transport") : gitPath;
  if (mode === "ambiguous") script(activeGit, `"${gitPath}" "$@"; exit 74`);
  const target = {
    remote: "origin",
    url,
    branch: "feature",
    defaultBranch: "main",
    head,
    previous: null,
  };
  const remoteBranch = () => {
    try {
      return git("--git-dir=" + url, "rev-parse", "--verify", "refs/heads/feature");
    } catch {
      return null;
    }
  };
  return {
    head,
    log,
    seal,
    remoteBranch,
    initial,
    final,
    root,
    options: {
      root,
      git: activeGit,
      env,
      target,
      hook,
      bridgeKey,
      deadlineMs: mode === "deadline" ? 2500 : mode === "certification-deadline" ? 5000 : undefined,
      hookCurrent: () => {
        try {
          return original.equals(fs.readFileSync(hook));
        } catch {
          return false;
        }
      },
      boundary: ({ finalized } = {}) =>
        authority &&
        git("rev-parse", "HEAD") === head &&
        git("remote", "get-url", "--push", "origin") === url &&
        git("--git-dir=" + url, "rev-parse", "refs/heads/main") === base &&
        remoteBranch() === null &&
        (!finalized || fs.existsSync(seal)),
      runRails: async (scope) => {
        const result = spawnSync(
          "/bin/sh",
          [
            "-c",
            'printf "suite ran once\\n" >> "$FIXTURE/suite.log"; test "$MODE" != rails-failure',
          ],
          { cwd: root, env, stdio: "ignore" }
        );
        if (mode === "deadline") {
          const child = scope.spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], {
            cwd: root,
            env,
            stdio: "ignore",
          });
          write(path.join(dir, "owned-pid"), String(child.pid));
          await new Promise((resolve) => child.once("close", resolve));
          return { exit_code: 1, artifact: log };
        }
        if (mode === "base-drift")
          git("--git-dir=" + url, "update-ref", "refs/heads/main", advanced, base);
        if (mode === "head-drift") git("commit", "--allow-empty", "-qm", "changed candidate");
        if (mode === "authority-drift") authority = false;
        if (mode === "destination-drift") git("remote", "set-url", "--push", "origin", dir);
        if (mode === "hook-rewrite") script(hook, "exit 0");
        return { exit_code: result.status, artifact: log };
      },
      finalize: async (rails) => {
        if (mode === "gate-failure" || rails.exit_code !== 0 || rails.artifact !== log)
          return false;
        if (mode === "certification-deadline") {
          write(path.join(dir, "entered-certification"), "yes");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5500);
        }
        write(seal, head);
        return true;
      },
      seal: () => {
        if (mode === "certification-deadline") write(path.join(dir, "seal-after-deadline"), "yes");
        return true;
      },
    },
  };
}

for (const mode of [
  "passing",
  "rails-failure",
  "other-failure",
  "skipped",
  "gate-failure",
  "base-drift",
  "head-drift",
  "authority-drift",
  "destination-drift",
  "server-reject",
  "missing-hook",
  "hook-rewrite",
  "driver-rewrite",
  "repeated-lane",
  "ambiguous",
  "forged-bridge",
  "deadline",
  "certification-deadline",
]) {
  test(`managed native push: ${mode}`, { skip: !haveLefthook }, async (t) => {
    const f = fixture(t, mode);
    if (mode === "missing-hook") {
      await assert.rejects(runManagedNativePush(f.options), /preflight failed/);
      assert.equal(f.remoteBranch(), null);
      assert.equal(fs.existsSync(f.log), false);
      return;
    }
    const observed = await runManagedNativePush(f.options);
    if (mode === "deadline") {
      const pid = Number(fs.readFileSync(path.join(path.dirname(f.log), "owned-pid")));
      assert.equal(observed.signal, "cancelled");
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }

    if (mode === "certification-deadline") {
      assert.equal(
        fs.readFileSync(path.join(path.dirname(f.log), "entered-certification"), "utf8"),
        "yes"
      );
      assert.equal(fs.existsSync(path.join(path.dirname(f.log), "seal-after-deadline")), false);
    }
    if (mode === "passing" || mode === "ambiguous") {
      assert.equal(observed.code, mode === "ambiguous" ? 74 : 0);
      assert.equal(observed.sealed, true);
      assert.equal(f.remoteBranch(), f.head);
      assert.deepEqual(fs.readFileSync(f.initial), fs.readFileSync(f.final));
    } else {
      assert.notEqual(observed.code, 0);
      assert.equal(observed.sealed, mode === "server-reject");
      assert.equal(f.remoteBranch(), null);
    }
    if (["skipped", "forged-bridge"].includes(mode)) assert.equal(fs.existsSync(f.log), false);
    else assert.equal(fs.readFileSync(f.log, "utf8"), "suite ran once\n");
    assert.equal(
      spawnSync(gitPath, ["config", "--get", "core.hooksPath"], { cwd: f.root }).status,
      1
    );
  });
}

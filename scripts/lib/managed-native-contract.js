"use strict";

const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isGitObjectId } = require("./git-object-id");
const { readBoundedFile } = require("./safe-json-file");

const RAILS = Object.freeze([
  "bin/with-api-db-lock",
  "bash",
  "-c",
  [
    "set -euo pipefail",
    "cd apps/api",
    "RAILS_ENV=test bin/rails db:test:purge",
    "RAILS_ENV=test bin/rails db:prepare",
    "RAILS_ENV=test bundle exec rspec spec/requests/api",
    "RAILS_ENV=test BULLET=true bin/rails test",
  ].join("\n"),
]);
const POLICY = ".pm/repository-delivery-policy.json";
const HOOK_FILES = ["lefthook.yml", "bin/pm-managed-rails-test", "bin/with-api-db-lock"];
const RAILS_GLOB = "{apps/api/**,.github/workflows/web.yml}";
const RUN_LIMIT = 1024 * 1024;

function digest(bytes) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function smallFile(file) {
  if (fs.realpathSync(file) !== file) throw new Error("unsafe managed push input");
  const bytes = readBoundedFile(file, RUN_LIMIT);
  if (fs.realpathSync(file) !== file) throw new Error("unsafe managed push input path changed");
  return bytes;
}

function gitCommand(git, root, env, args) {
  const result = spawnSync(git, args, {
    cwd: root,
    env,
    timeout: 30_000,
    maxBuffer: RUN_LIMIT,
    shell: false,
  });
  if (result.status !== 0) throw new Error("live managed push Git identity is unavailable");
  return result.stdout;
}

function protectedBlob(git, root, env, base, relative) {
  return gitCommand(git, root, env, ["--no-replace-objects", "show", `${base}:${relative}`]);
}

function parsePolicy(bytes) {
  const declaration = JSON.parse(bytes.toString("utf8"));
  const plan = declaration?.managed_native_push;
  if (
    declaration?.schema_version !== 1 ||
    !plan ||
    Object.keys(plan).length !== 4 ||
    plan.adapter !== "lefthook-2.2.2-managed-native-v1" ||
    plan.ordinary_api_verification_sha256 !== digest(Buffer.from(JSON.stringify(RAILS))) ||
    plan.complete_verification !== "native-hook-and-protected-supplement-v1" ||
    !Array.isArray(plan.supplemental_test_scripts) ||
    plan.supplemental_test_scripts.length > 8 ||
    new Set(plan.supplemental_test_scripts).size !== plan.supplemental_test_scripts.length ||
    plan.supplemental_test_scripts.some(
      (relative) =>
        typeof relative !== "string" ||
        !/^bin\/[a-zA-Z0-9_-]+$/.test(relative) ||
        ["bin/check", "bin/pm-managed-rails-test", "bin/with-api-db-lock"].includes(relative)
    )
  )
    throw new Error(
      "managed native Rails is not enrolled for the ordinary full verification recipe"
    );
  return plan;
}

function remoteTip(git, root, env, remote, ref) {
  const output = gitCommand(git, root, env, ["ls-remote", "--refs", "--", remote, ref]).toString(
    "utf8"
  );
  if (output === "") return null; // Successful lookup with no matching branch, not a network failure.
  const fields = output.trimEnd().split("\t");
  if (fields.length !== 2 || fields[1] !== ref || !isGitObjectId(fields[0]))
    throw new Error("remote returned ambiguous native push refs");
  return fields[0];
}

function resolveExecutable(name, env) {
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) throw new Error("managed push requires an absolute executable PATH");
    try {
      const file = fs.realpathSync(path.join(dir, name));
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* continue to the next normal PATH entry */
    }
  }
  throw new Error("required managed push executable is unavailable");
}

function normalizedGitHubRepository(url) {
  const match =
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(
      url
    );
  return match?.[1] || null;
}

function enroll({ git, root, env, base, head }) {
  if (!isGitObjectId(base) || !isGitObjectId(head))
    throw new Error("managed push needs exact commits");
  const plan = parsePolicy(protectedBlob(git, root, env, base, POLICY));
  const protectedPaths = [
    ...HOOK_FILES,
    ...plan.supplemental_test_scripts,
    "apps/api/config/database.yml",
    "apps/api/config/boot.rb",
    "apps/api/bin/rails",
  ];
  const protectedBytes = protectedPaths.map((relative) =>
    protectedBlob(git, root, env, base, relative)
  );
  const hookFile = gitCommand(git, root, env, ["rev-parse", "--git-path", "hooks/pre-push"])
    .toString()
    .trim();
  // A custom hooks path could run different dispatch logic. Only the ordinary
  // generated native hook in Git's own directory is enrolled.
  const common = gitCommand(git, root, env, ["rev-parse", "--git-common-dir"]).toString().trim();
  const hook = path.resolve(root, hookFile);
  if (path.resolve(root, common, "hooks/pre-push") !== hook)
    throw new Error("custom native hook is not enrolled");
  const binary = resolveExecutable("lefthook", env);
  const hookBytes = smallFile(hook);
  if (
    !hookBytes.toString("utf8").split("\n").includes('call_lefthook run "pre-push" "$@"') ||
    !hookBytes.toString("utf8").includes('"$LEFTHOOK_BIN" "$@"')
  )
    throw new Error("ordinary generated Lefthook pre-push is unavailable");
  fs.accessSync(hook, fs.constants.X_OK);
  const tool = spawnSync(binary, ["version"], { cwd: root, env, timeout: 5000, encoding: "utf8" });
  if (tool.status !== 0 || tool.stdout.trim() !== "2.2.2")
    throw new Error("unsupported native hook manager");
  const toolInfo = fs.statSync(binary);
  function noLocalConfig() {
    const names = fs.readdirSync(root);
    const configDir = path.join(root, ".config");
    for (const here of [names, fs.existsSync(configDir) ? fs.readdirSync(configDir) : []]) {
      if (
        here.some(
          (name) =>
            /^\.?lefthook(?:-local)?\.(?:yml|yaml|toml|json|jsonc)$/iu.test(name) &&
            (here !== names || name !== "lefthook.yml")
        )
      )
        return false;
    }
    return true;
  }
  let enrolledPush;
  function current() {
    try {
      if (!noLocalConfig() || !smallFile(hook).equals(hookBytes)) return false;
      const currentTool = fs.statSync(binary);
      if (
        currentTool.dev !== toolInfo.dev ||
        currentTool.ino !== toolInfo.ino ||
        currentTool.mtimeMs !== toolInfo.mtimeMs ||
        currentTool.ctimeMs !== toolInfo.ctimeMs
      )
        return false;
      if (
        !protectedPaths.every((relative, i) =>
          smallFile(path.join(root, relative)).equals(protectedBytes[i])
        )
      )
        return false;
      const raw = spawnSync(binary, ["dump", "--format", "json"], {
        cwd: root,
        env,
        timeout: 5000,
        maxBuffer: RUN_LIMIT,
        encoding: "utf8",
      });
      if (raw.status !== 0) return false;
      const config = JSON.parse(raw.stdout);
      const push = config?.["pre-push"],
        lane = push?.commands?.["rails-test"];
      // Only the byte-checked baseline may supply lane order. Extensions and
      // remote configs can change the effective priorities outside that file.
      const valid =
        !config.extends &&
        !config.remotes &&
        !config.lefthook &&
        !config.rc &&
        push?.piped === true &&
        push.parallel !== true &&
        !push.jobs &&
        !push.scripts?.["rails-test"] &&
        lane &&
        Object.keys(lane).every((key) => ["run", "glob", "priority"].includes(key)) &&
        lane.run.trim() === "bin/pm-managed-rails-test" &&
        JSON.stringify(lane.glob) === JSON.stringify([RAILS_GLOB]) &&
        Number.isSafeInteger(lane.priority) &&
        lane.priority > 0 &&
        Object.values(push.scripts ?? {}).every((script) => script.priority !== lane.priority) &&
        Object.entries(push.commands).every(
          ([name, command]) => name === "rails-test" || command.priority !== lane.priority
        );
      if (!valid) return false;
      const resolvedPush = JSON.stringify(push);
      enrolledPush ??= resolvedPush;
      return resolvedPush === enrolledPush;
    } catch {
      return false;
    }
  }
  if (!current()) throw new Error("native hook or protected ordinary verification recipe changed");
  return { hook, current, plan, manager: binary };
}

module.exports = {
  RAILS,
  digest,
  enroll,
  gitCommand,
  normalizedGitHubRepository,
  parsePolicy,
  remoteTip,
  resolveExecutable,
  smallFile,
};

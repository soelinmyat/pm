"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  RAILS,
  digest,
  parsePolicy,
  normalizedGitHubRepository,
} = require("../scripts/lib/managed-native-contract");

const plan = {
  adapter: "lefthook-2.2.2-managed-native-v1",
  ordinary_api_verification_sha256: digest(JSON.stringify(RAILS)),
  complete_verification: "native-hook-and-protected-supplement-v1",
  supplemental_test_scripts: ["bin/test-web"],
};
const parse = (change = {}) =>
  parsePolicy(
    Buffer.from(
      JSON.stringify({
        schema_version: 1,
        managed_native_push: { ...plan, ...change },
      })
    )
  );

test("requires explicit complete protected policy and the exact ordinary Rails recipe", () => {
  assert.deepEqual(parse(), plan);
  for (const change of [
    { ordinary_api_verification_sha256: digest(JSON.stringify(["apps/api/bin/check"])) },
    { complete_verification: "rails-only" },
    { supplemental_test_scripts: ["apps/api/bin/check"] },
    { supplemental_test_scripts: ["bin/with-api-db-lock"] },
    { supplemental_test_scripts: ["bin/test", "bin/test"] },
    { unknown: true },
  ])
    assert.throws(() => parse(change), /not enrolled/);
  assert.throws(() => parsePolicy(Buffer.from('{"schema_version":1}')), /not enrolled/);
});

test("GitHub delivery URLs are not guessed or normalized from unrelated hosts", () => {
  for (const url of [
    "git@github.com:owner/repo.git",
    "https://github.com/owner/repo.git",
    "ssh://git@github.com/owner/repo",
  ])
    assert.equal(normalizedGitHubRepository(url), "owner/repo");
  assert.equal(normalizedGitHubRepository("https://example.invalid/owner/repo"), null);
  assert.equal(normalizedGitHubRepository("https://github.com/other/owner/repo"), null);
});

test("a socket returning an unauthenticated success cannot satisfy the fixed bridge", async () => {
  const { runLane, signature } = require("../scripts/lib/managed-native-bridge");
  const key = Buffer.alloc(32, 7);
  const env = { PM_NATIVE_PUSH_SOCKET: "private-fixture", PM_NATIVE_PUSH_LANE: "fixture-token" };
  assert.equal(await runLane(async () => ({ ok: true }), env, key), false);
  assert.equal(
    await runLane(
      async (_, message) => ({
        ok: true,
        auth: signature(key, "result", message.token, "stale-challenge", true),
      }),
      env,
      key
    ),
    false
  );
  assert.equal(
    await runLane(
      async (_, message) => ({
        ok: true,
        auth: signature(key, "result", message.token, message.nonce, true),
      }),
      env,
      key
    ),
    true
  );
});

test("managed push inputs use bounded stable descriptors, not a second pathname read", (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const os = require("node:os");
  const { smallFile } = require("../scripts/lib/managed-native-contract");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-native-descriptor-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, "contract.json");
  fs.writeFileSync(input, "canonical");
  assert.equal(smallFile(input).toString(), "canonical");
  const originalRead = fs.readSync;
  let changed = false;
  try {
    fs.readSync = function changeAfterRead(...args) {
      const n = Reflect.apply(originalRead, fs, args);
      if (n > 0 && !changed) {
        changed = true;
        fs.appendFileSync(input, " drift");
      }
      return n;
    };
    assert.throws(() => smallFile(input), /input changed during bounded read/);
    assert.equal(changed, true);
  } finally {
    fs.readSync = originalRead;
  }
  fs.writeFileSync(input, Buffer.alloc(1024 * 1024 + 1));
  assert.throws(() => smallFile(input), /bounded regular file/);
  const alias = path.join(root, "alias");
  fs.symlinkSync(input, alias);
  assert.throws(() => smallFile(alias), /unsafe managed push input/);
});

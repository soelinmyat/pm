"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isManagedCaptureMemberPath,
  isManagedCaptureRawPath,
} = require("../scripts/lib/design-critique-capture-path");

test("managed capture paths use the canonical session and capture layout", () => {
  for (const session of ["example", "ui_v2", "release.2_ui"]) {
    const base = `.pm/dev-sessions/${session}/design-critique/round-1/capture-primary-desktop`;
    assert.equal(isManagedCaptureMemberPath(`${base}/capture.png`), true);
    assert.equal(isManagedCaptureMemberPath(`${base}/capture.json`), true);
    assert.equal(isManagedCaptureRawPath(`${base}/dom-audit-raw.json`), true);
    assert.equal(isManagedCaptureRawPath(`${base}/accessibility-tree-raw.json`), true);
    assert.equal(isManagedCaptureRawPath(`${base}/capture.json`), false);
  }

  for (const invalid of [
    "evidence/capture-primary-desktop/capture.json",
    ".pm/dev-sessions/example/design-critique/round-3/capture-primary-desktop/capture.json",
    ".pm/dev-sessions/example/design-critique/round-1/not_a_slug/capture.json",
    ".pm/dev-sessions/example/design-critique/round-1/capture-primary-desktop/other.json",
    ".pm/dev-sessions/../design-critique/round-1/capture-primary-desktop/capture.json",
  ]) {
    assert.equal(isManagedCaptureMemberPath(invalid), false);
    assert.equal(isManagedCaptureRawPath(invalid), false);
  }
});

const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { writeProjectDirectoryAtomic } = require("../scripts/lib/project-atomic-write");
const { readProjectInput } = require("../scripts/lib/project-file");
for (const round of [1, 2, 50]) {
  test(`immutable managed capture paths admit bounded round ${round}`, () => {
    const base = `.pm/dev-sessions/example/design-critique/runs/dc_example/round-${round}/round-${round}/capture-primary-desktop-r${round}`;
    assert.equal(isManagedCaptureMemberPath(`${base}/capture.json`), true);
    assert.equal(isManagedCaptureRawPath(`${base}/dom-audit-raw.json`), true);
  });
}
test("immutable managed paths reject foreign members, round mismatch and overflow", () => {
  const base =
    ".pm/dev-sessions/example/design-critique/runs/dc_example/round-1/round-1/capture-primary-desktop-r1";
  for (const invalid of [
    base.replace("round-1/round-1", "round-1/round-2"),
    base.replaceAll("round-1", "round-51"),
    base.replace("dc_example", ".."),
    base.replace("capture-primary-desktop-r1", "capture-primary-desktop-r2"),
    base.replace("/runs/", "/foreign/"),
  ])
    assert.equal(isManagedCaptureMemberPath(`${invalid}/capture.json`), false);
  assert.equal(isManagedCaptureMemberPath(`${base}/foreign.json`), false);
});
for (const attempt of ["", "/attempt-4"])
  test(`immutable managed reads${attempt} validate the actual branded bundle and reject mutation`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-immutable-bundle-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = `.pm/dev-sessions/example/design-critique/runs/dc_example/round-1${attempt}/round-1/capture-primary-desktop-r1`;
    writeProjectDirectoryAtomic(
      root,
      base,
      [
        ["capture.json", "manifest"],
        ["dom-audit-raw.json", "raw"],
      ],
      { commitFile: "capture.json" }
    );
    const file = `${base}/dom-audit-raw.json`;
    const read = () =>
      readProjectInput(root, file, 1024, {
        allowManagedDirectoryPointers: isManagedCaptureRawPath(file),
      });
    assert.equal(read().bytes.toString(), "raw");
    fs.writeFileSync(
      path.join(fs.realpathSync(path.join(root, base)), "dom-audit-raw.json"),
      "bad"
    );
    assert.throws(read, /inventory|changed/);
  });

for (const attempt of [1, 4, 50]) {
  test(`managed interrupted capture reads attempt ${attempt}`, () => {
    const base = `.pm/dev-sessions/example/design-critique/runs/dc_example/round-1/attempt-${attempt}/round-1/capture-primary-desktop-r1`;
    assert.equal(isManagedCaptureMemberPath(`${base}/capture.json`), true);
    assert.equal(isManagedCaptureRawPath(`${base}/dom-audit-raw.json`), true);
    for (const invalid of [
      base.replace(`attempt-${attempt}`, "attempt-0"),
      base.replace(`attempt-${attempt}`, "attempt-01"),
      base.replace(`attempt-${attempt}`, "attempt-9007199254740992"),
      base.replace(`attempt-${attempt}`, "../attempt-4"),
      base.replace("round-1/attempt", "round-2/attempt"),
    ])
      assert.equal(isManagedCaptureMemberPath(`${invalid}/capture.json`), false);
  });
}

test("managed interrupted attempts cannot restart a completed round", () => {
  assert.equal(
    isManagedCaptureMemberPath(
      ".pm/dev-sessions/example/design-critique/runs/dc_example/round-2/attempt-4/round-2/capture-primary-desktop-r2/capture.json"
    ),
    false
  );
});

test("attempt artifact provenance rejects foreign namespaces and traversal", () => {
  const { assertAttemptArtifactPaths } = require("../scripts/lib/design-critique-capture-path");
  const base = ".pm/dev-sessions/example/design-critique/runs/dc_example/round-1/attempt-4";
  assert.doesNotThrow(() =>
    assertAttemptArtifactPaths(`${base}/route.json`, [
      `${base}/fresh/attempt-1/receipt.json`,
      `${base}/round-2-diagnostic.json`,
    ])
  );
  for (const foreign of [
    base.replace("dc_example", "dc_foreign"),
    base.replace("round-1", "round-2"),
    base.replace("attempt-4", "attempt-3"),
    `${base}/../attempt-3`,
    `${base}/fresh/../../attempt-3`,
  ])
    assert.throws(
      () => assertAttemptArtifactPaths(`${base}/route.json`, [`${foreign}/receipt.json`]),
      /selected interrupted attempt/
    );
});

test("attempt provenance fails closed on malformed routes and semantic identity drift", () => {
  const { assertAttemptArtifactPaths } = require("../scripts/lib/design-critique-capture-path");
  const base = ".pm/dev-sessions/example/design-critique/runs/dc.release/round-1";
  for (const attempt of ["attempt-0", "attempt-04", "attempt-1000000", "attempt-4/extra"])
    assert.throws(() => assertAttemptArtifactPaths(`${base}/${attempt}/route.json`, []));
  const route = `${base}/attempt-4/route.json`;
  assert.doesNotThrow(() =>
    assertAttemptArtifactPaths(route, [`${base}/attempt-4/captures.json`], {
      runId: "dc.release",
      round: 1,
    })
  );
  assert.throws(() => assertAttemptArtifactPaths(route, [], { runId: "dc-foreign", round: 1 }));
  assert.throws(() => assertAttemptArtifactPaths(route, [], { runId: "dc.release", round: 2 }));
});

test("immutable route parser preserves bounded round and dotted run identity", () => {
  const { immutableCaptureRoute } = require("../scripts/lib/design-critique-capture-path");
  const base = ".pm/dev-sessions/example/design-critique/runs/dc.release";
  assert.deepEqual(immutableCaptureRoute(`${base}/round-1/attempt-4/route.json`), {
    directory: `${base}/round-1/attempt-4`,
    runId: "dc.release",
    round: 1,
    attempt: 4,
  });
  assert.equal(immutableCaptureRoute("evidence/route.json"), null);
  assert.throws(() => immutableCaptureRoute(`${base}/round-01/route.json`));
  assert.throws(() => immutableCaptureRoute(`${base}/round-51/route.json`));
});

test("attempt route aliases cannot fall back to historical provenance", () => {
  const { assertAttemptArtifactPaths } = require("../scripts/lib/design-critique-capture-path");
  const route =
    ".pm/dev-sessions/example/design-critique/runs/dc.release/round-1/attempt-4/route.json";
  for (const alias of [
    route.replace("design-critique/", "design-critique//"),
    route.replace("design-critique/", "design-critique/./"),
    route.replaceAll("/", "\\"),
  ])
    assert.throws(
      () => assertAttemptArtifactPaths(alias, [route.replace("attempt-4", "attempt-3")]),
      /canonical/
    );
});

test("managed and routed immutable namespaces share the run ID bound", () => {
  const { immutableCaptureRoute } = require("../scripts/lib/design-critique-capture-path");
  const base = `.pm/dev-sessions/example/design-critique/runs/${"r".repeat(129)}/round-1/attempt-4`;
  assert.throws(() => immutableCaptureRoute(`${base}/route.json`), /canonical/);
  assert.equal(
    isManagedCaptureMemberPath(`${base}/round-1/capture-primary-desktop-r1/capture.json`),
    false
  );
});

test("later rounds may inspect retained attempt payloads without selecting attempt outputs", () => {
  const { assertAttemptArtifactPaths } = require("../scripts/lib/design-critique-capture-path");
  const base = ".pm/dev-sessions/example/design-critique/runs/dc-test";
  const route = `${base}/round-2/route.json`;
  const retained = `${base}/round-1/attempt-4/round-1/capture-primary-r1/capture.png`;
  assert.throws(
    () => assertAttemptArtifactPaths(route, [retained]),
    /selected interrupted attempt/
  );
  assert.doesNotThrow(() =>
    assertAttemptArtifactPaths(route, [retained], { allowHistoricalArtifacts: true })
  );
});

test("non-attempt routes reject aliased attempt artifacts before normalization", () => {
  const { assertAttemptArtifactPaths } = require("../scripts/lib/design-critique-capture-path");
  const base = ".pm/dev-sessions/example/design-critique";
  for (const route of [`${base}/route.json`, `${base}/runs/dc-test/round-1/route.json`])
    for (const middle of [
      "round-1//attempt-4",
      "round-1/./attempt-4",
      "round-1/../round-1/attempt-4",
      "round-1\\attempt-4",
    ])
      assert.throws(
        () => assertAttemptArtifactPaths(route, [`${base}/runs/dc-test/${middle}/image.png`]),
        /canonical|selected interrupted attempt/
      );
});

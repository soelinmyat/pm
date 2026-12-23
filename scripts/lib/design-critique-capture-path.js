"use strict";

const { MAX_RECOVERY_ROUNDS } = require("./scoped-recovery");
const { MAX_PDF_PAGES } = require("./pdf-evidence-limits");

const MANAGED_CAPTURE_MEMBERS = new Set([
  "capture.png",
  "focus-baseline.png",
  "accessibility-tree-raw.json",
  "dom-audit-raw.json",
  "network-ledger.json",
  "capture.json",
  "capture.pdf",
  "pdf-observation.json",
]);
const MANAGED_CAPTURE_RAW_MEMBERS = new Set(["accessibility-tree-raw.json", "dom-audit-raw.json"]);
const MANAGED_CAPTURE_ROUNDS = new Set(["round-1", "round-2"]);

function managedCaptureMember(relativePath) {
  const parts = String(relativePath).replaceAll("\\", "/").split("/");
  if (parts.length === 11 && /^attempt-[1-9][0-9]{0,5}$/.test(parts[7])) {
    if (parts[6] !== "round-1") return null;
    parts.splice(7, 1);
  }
  const immutableRound = /^round-([1-9][0-9]*)$/.exec(parts[6] || "");
  let immutable = false;
  if (
    parts.length === 10 &&
    parts[4] === "runs" &&
    /^[a-z0-9][a-z0-9._-]{0,127}$/.test(parts[5]) &&
    immutableRound &&
    Number(immutableRound[1]) <= MAX_RECOVERY_ROUNDS &&
    parts[6] === parts[7]
  ) {
    // Atomic bundle reads still validate the managed symlink target. Only the
    // bounded run/round prefix differs from the original capture layout.
    parts.splice(4, 3);
    immutable = true;
  }
  if (
    parts.length !== 7 ||
    parts[0] !== ".pm" ||
    parts[1] !== "dev-sessions" ||
    !/^[a-z0-9._-]+$/.test(parts[2]) ||
    parts[2] === "." ||
    parts[2] === ".." ||
    parts[3] !== "design-critique" ||
    (!immutable && !MANAGED_CAPTURE_ROUNDS.has(parts[4])) ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(parts[5]) ||
    !isCaptureMember(parts[6]) ||
    (immutable && !parts[5].endsWith(`-r${Number(immutableRound[1])}`))
  ) {
    return null;
  }
  return parts[6];
}

function isCaptureMember(member) {
  const page = /^page-([0-9]{3})\.png$/.exec(member || "");
  return (
    MANAGED_CAPTURE_MEMBERS.has(member) ||
    Boolean(page && Number(page[1]) >= 1 && Number(page[1]) <= MAX_PDF_PAGES)
  );
}

function isManagedCaptureMemberPath(relativePath) {
  return managedCaptureMember(relativePath) !== null;
}

function isManagedCaptureRawPath(relativePath) {
  return MANAGED_CAPTURE_RAW_MEMBERS.has(managedCaptureMember(relativePath));
}

// Historical evidence may use legacy paths. A run namespace must be canonical.
function immutableCaptureRoute(routePath, { allowHistorical = true } = {}) {
  const value = String(routePath);
  if (
    value.includes("\\") ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("route must use a canonical project-relative path");
  if (/^\.pm\/dev-sessions\/[a-z0-9._-]+\/design-critique\/route\.json$/.test(value)) return null;
  if (allowHistorical && !value.includes("/design-critique/")) return null;
  const match =
    /^(\.pm\/dev-sessions\/[a-z0-9._-]+\/design-critique\/runs\/([a-z0-9][a-z0-9._-]{0,127})\/round-([1-9][0-9]*)(?:\/attempt-([1-9][0-9]{0,5}))?)\/route\.json$/.exec(
      value
    );
  if (!match || value.split("/").some((part) => part === "." || part === ".."))
    throw new Error("route must use the canonical immutable Design Critique path");
  const round = Number(match[3]);
  if (round > MAX_RECOVERY_ROUNDS)
    throw new Error("immutable route round exceeds the scoped recovery round budget");
  if (match[4] && round !== 1) throw new Error("interrupted attempts require round 1");
  return {
    directory: match[1],
    runId: match[2],
    round,
    attempt: match[4] ? Number(match[4]) : null,
  };
}

function assertAttemptArtifactPaths(
  routePath,
  paths,
  { runId, round, allowHistorical = true, allowHistoricalArtifacts = false } = {}
) {
  const namespace = immutableCaptureRoute(routePath, { allowHistorical });
  for (const artifact of paths) {
    if (
      typeof artifact === "string" &&
      (artifact.includes("\\") ||
        artifact.split("/").some((part) => !part || part === "." || part === ".."))
    )
      throw new Error("artifact must use a canonical path for the selected interrupted attempt");
  }
  if (
    !allowHistoricalArtifacts &&
    !namespace?.attempt &&
    paths.some(
      (artifact) =>
        typeof artifact === "string" &&
        /\/design-critique\/(?:[^/]+\/)*runs\/[^/]+\/round-[^/]+\/attempt-[^/]+(?:\/|$)/.test(
          artifact
        )
    )
  )
    throw new Error("attempt artifacts require the selected interrupted attempt route");
  if (!namespace) return;
  if (runId !== undefined && namespace.runId !== runId)
    throw new Error("immutable route path must match the routed run ID");
  if (round !== undefined && namespace.round !== round)
    throw new Error("immutable route path must match the reviewed round");
  if (!namespace.attempt) return;
  const prefix = `${namespace.directory}/`;
  for (const [index, artifact] of paths.entries()) {
    if (
      typeof artifact !== "string" ||
      !artifact.startsWith(prefix) ||
      artifact
        .slice(prefix.length)
        .split("/")
        .some((part) => /^round-[0-9]+$/.test(part) && part !== `round-${namespace.round}`) ||
      artifact.includes("\\") ||
      artifact.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw new Error(`artifact ${index + 1} must belong to the selected interrupted attempt`);
  }
}

module.exports = {
  isManagedCaptureMemberPath,
  isManagedCaptureRawPath,
  assertAttemptArtifactPaths,
  immutableCaptureRoute,
};

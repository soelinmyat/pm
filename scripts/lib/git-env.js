"use strict";

const { execFileSync } = require("node:child_process");
const os = require("node:os");

const GIT_ENV_KEYS_TO_CLEAR = Object.freeze([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_NAMESPACE",
  "GIT_SUPER_PREFIX",
  // GIT_EXTERNAL_DIFF replaces git's diff output wholesale with a shim's
  // stdout. Every review hash is computed over those bytes, so leaving it set
  // hands an attacker the content the gate believes was reviewed.
  "GIT_EXTERNAL_DIFF",
]);

// Clearing the environment is not sufficient on its own: `diff.external` and a
// gitattributes textconv driver reach the same output through config, which no
// env scrub can reach. Every diff whose bytes or line counts are hash-bound or
// budget-bound must therefore ask git for its own diff explicitly.
// --find-renames pins rename detection too, so an inherited `diff.renames`
// setting cannot move the recorded bytes on a clone that merely configures git
// differently. --ignore-submodules=none overrides the `ignore` key a tracked
// .gitmodules may set: `ignore = all` is ordinary repo content, needs no env or
// local config, and erases gitlink rows from both the diff bytes and the
// numstat line pricing, so a submodule pointer bump to arbitrary code would
// otherwise render byte-identical to the change that was reviewed.
// --no-color overrides `color.ui = always`, which emits SGR escapes even into a
// pipe, and `-O <devnull>` overrides `diff.orderFile`, which reorders the file
// sections. Both move the bytes of an otherwise fully pinned invocation, and
// neither is reachable from the -c set below: an empty `diff.orderFile=` is a
// fatal error rather than a disable, so the override has to be the flag.
const GIT_DIFF_TRUST_FLAGS = Object.freeze([
  "--no-ext-diff",
  "--no-textconv",
  "--find-renames",
  "--ignore-submodules=none",
  "--no-color",
  "-O",
  os.devNull,
]);

// Command-line flags cannot reach every knob that moves diff bytes: hunk
// splitting, context width, path prefixes, blank-context rendering and object
// abbreviation are config-only. Each value below is git's own default, so the
// pinned invocation is byte-for-byte identical to the unpinned one on a
// default clone (tests/review-freshness.test.js proves this against a repo
// configured otherwise) and no previously frozen hash is invalidated. These are
// `git -c` options, so they must precede the subcommand -- use trustedDiffArgs
// rather than assembling them by hand.
//
// `diff.relative` is the one entry here that is not merely a rendering knob.
// Every other setting reshapes bytes; this one *removes rows*. Set true, a
// diff run from a subdirectory drops every path outside that directory and
// rewrites the rest relative to it. Unpinned, a delta taken with a
// non-toplevel root prices one file where two changed -- but it does not slip
// through: the tree cross-check in computeDelta sees the dropped paths and
// returns ineligible, so the observable failure is that the supplement path
// stops working from a subdirectory root rather than that it under-prices.
// The pin is here so that backstop is not the only thing standing between
// inherited config and a wrong budget, and so a legitimate delta is not
// forced into a full round by a setting that has nothing to do with it.
// Pinned via -c rather than the equivalent --no-relative flag so the list
// stays one uniform mechanism.
const GIT_DIFF_TRUST_CONFIG = Object.freeze([
  "-c",
  "core.abbrev=auto",
  "-c",
  "core.quotePath=true",
  "-c",
  "diff.algorithm=myers",
  "-c",
  "diff.context=3",
  "-c",
  "diff.dstPrefix=b/",
  "-c",
  "diff.indentHeuristic=true",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.relative=false",
  "-c",
  "diff.renames=true",
  "-c",
  "diff.srcPrefix=a/",
  "-c",
  "diff.submodule=short",
  "-c",
  "diff.suppressBlankEmpty=false",
]);

// The one way to spell a trusted diff. Every hash-bound, budget-bound, or
// anchor-bound diff in the review toolchain goes through here so a call site
// cannot ship with a partial copy of the trust set -- which is exactly how the
// anchor-hunk reader ended up carrying only --no-ext-diff.
function trustedDiffArgs(...args) {
  return [...GIT_DIFF_TRUST_CONFIG, "diff", ...GIT_DIFF_TRUST_FLAGS, ...args];
}

// `git show --remerge-diff` isolates what a merge commit adds beyond Git's own
// automatic re-merge of its parents: conflict resolutions and anything else
// hand-edited into the merge. Conflict-marker labels carry the parents' object
// names, so abbreviation is pinned off; an abbreviation that grows with the
// object database would otherwise drift a recorded hash with no content change.
// Merge settings that change how Git re-merges two parents, pinned to Git's
// defaults so a clone's own merge config cannot change a merge's verdict.
const GIT_MERGE_TRUST_CONFIG = Object.freeze([
  "-c",
  "merge.conflictStyle=merge",
  "-c",
  "merge.renormalize=false",
  "-c",
  "merge.renames=true",
  "-c",
  "merge.directoryRenames=conflict",
  // A clone-wide union or ours driver would turn real conflicts into clean
  // merges, and the rename limits decide which renames are detected at all.
  "-c",
  "merge.default=text",
  "-c",
  "merge.renameLimit=7000",
  "-c",
  "diff.renameLimit=1000",
  // A user-wide attributes file can pick a merge driver for every clone.
  "-c",
  `core.attributesFile=${os.devNull}`,
]);

function trustedRemergeArgs(...args) {
  return [
    ...GIT_DIFF_TRUST_CONFIG,
    ...GIT_MERGE_TRUST_CONFIG,
    "-c",
    "core.abbrev=no",
    "show",
    "--remerge-diff",
    "--format=",
    ...GIT_DIFF_TRUST_FLAGS,
    ...args,
  ];
}

function cleanGitEnv(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const key of GIT_ENV_KEYS_TO_CLEAR) delete env[key];
  return env;
}

// The single git exec wrapper for the review toolchain. It exists so the
// environment hardening above cannot drift between call sites: four separate
// copies previously diverged, and two of them never sanitized the environment
// at all.
function gitExec(root, args, encoding = "utf8", input = undefined, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd: root,
    encoding,
    input,
    env: cleanGitEnv(extraEnv),
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// Re-merges read only the repository's tracked attributes, and read them from
// history: `--attr-source` binds them to the replayed merge's first parent, so
// the checkout's current .gitattributes cannot change a past merge's verdict.
// The system file is switched off here, the user-wide one by
// GIT_MERGE_TRUST_CONFIG, and a merge attribute in .git/info/attributes turns
// merge freshness off at the caller. Git older than 2.40 rejects the option,
// so the re-merge fails and the caller fails closed.
const GIT_MERGE_TRUST_ENV = Object.freeze({ GIT_ATTR_NOSYSTEM: "1" });

function gitMergeExec(root, attrSource, args, encoding = "utf8") {
  if (typeof attrSource !== "string" || !/^[0-9a-f]{40,64}$/.test(attrSource))
    throw new Error("a re-merge needs the commit its attributes come from");
  return gitExec(
    root,
    [`--attr-source=${attrSource}`, ...args],
    encoding,
    undefined,
    GIT_MERGE_TRUST_ENV
  );
}

module.exports = {
  GIT_ENV_KEYS_TO_CLEAR,
  GIT_MERGE_TRUST_ENV,
  gitMergeExec,
  GIT_DIFF_TRUST_CONFIG,
  GIT_DIFF_TRUST_FLAGS,
  GIT_MERGE_TRUST_CONFIG,
  cleanGitEnv,
  gitExec,
  trustedDiffArgs,
  trustedRemergeArgs,
};

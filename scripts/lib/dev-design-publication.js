"use strict";
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { githubRemoteIdentity } = require("../prepare-release");
const { cleanGitEnv } = require("./git-env");

// Run while the canonical release transaction is locked. A local tracking ref
// cannot establish whether a prior push or pull request was published.
function observeUnpublishedBranch(
  source,
  root,
  read = (command, args) =>
    execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: "0" },
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
) {
  const url = read("git", ["remote", "get-url", "--push", "--all", "--", source.delivery_remote]);
  const hash = "sha256:" + crypto.createHash("sha256").update(url).digest("hex");
  if (url.includes("\n") || hash !== source.push_url_sha256)
    throw new Error("delivery push URL changed");
  const { hostname, repository } = githubRemoteIdentity(url);
  if (repository !== source.repository || !/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error("delivery host or repository changed");
  const branch = source.head_branch;
  const owner = repository.split("/")[0];
  const ref = "refs/heads/" + branch;
  // Query the exact bound push URL, not the remote's possibly distinct fetch
  // URL, and match this branch rather than any similarly named branch.
  if (read("git", ["ls-remote", "--refs", "--", url, ref]) !== "")
    throw new Error("delivery branch is present");
  // Include closed and merged PRs and all base branches. One match is enough.
  const query =
    "repos/" +
    repository +
    "/pulls?state=all&head=" +
    encodeURIComponent(owner + ":" + branch) +
    "&per_page=1";
  const pulls = JSON.parse(read("gh", ["api", "--hostname", hostname, query]));
  if (!Array.isArray(pulls) || pulls.length)
    throw new Error("GitHub could not confirm the absence of pull requests");
  return {
    repository,
    branch,
    push_url_sha256: hash,
    observed_at: new Date().toISOString(),
    remote_ref_absent: true,
    all_state_prs_absent: true,
  };
}
module.exports = { observeUnpublishedBranch };

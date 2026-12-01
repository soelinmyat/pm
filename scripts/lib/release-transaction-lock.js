"use strict";

// The one canonical lock for a session's release transaction. Creation
// (initialize, prepare-release), mutation, canonical reads and QA restart all
// serialize on it.

const fs = require("node:fs");
const path = require("node:path");
const { acquireOwnedLock } = require("./owned-lock");

function withReleaseTransactionLock(transactionPath, fn) {
  const directory = path.dirname(transactionPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Never lock (or later write) through a symlinked transaction directory.
  if (fs.lstatSync(directory).isSymbolicLink())
    throw new Error(`release transaction directory must not be a symlink: ${directory}`);
  const release = acquireOwnedLock(`${transactionPath}.lock`, {
    attempts: 200,
    waitMs: 25,
    invalidGraceMs: 1000,
    timeoutMessage: `timed out waiting for release transaction lock: ${transactionPath}`,
  });
  try {
    return fn();
  } finally {
    release();
  }
}

module.exports = { withReleaseTransactionLock };

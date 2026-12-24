#!/usr/bin/env node
"use strict";

try {
  const [target, worker, mode, ...extra] = process.argv.slice(2);
  if (!target || !worker || extra.length || (mode !== undefined && mode !== "check"))
    throw new Error("Expected target, worker ID and optional check");
  console.log(
    JSON.stringify(require("./review-check").evidenceRetry(target, worker, mode === "check"))
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

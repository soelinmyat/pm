"use strict";

// Git starts this driver, not the Rails runner. Keep the original hook's two
// positional arguments and its stdin bytes. Only the coordinator may release
// the driver after the original hook and the ordinary verification gate pass.
const fs = require("node:fs");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { localBridgeKey, runLane } = require("./managed-native-bridge");

const MAX_INPUT = 4096;
const MAX_RESPONSE = 8192;

function request(socket, message) {
  return new Promise((resolve, reject) => {
    let chunks = "",
      bytes = 0;
    const connection = net.createConnection(socket, () =>
      connection.write(JSON.stringify(message) + "\n")
    );
    connection.on("error", reject);
    connection.setEncoding("utf8").on("data", (data) => {
      bytes += Buffer.byteLength(data);
      if (bytes > MAX_RESPONSE) connection.destroy(new Error("invalid coordinator reply"));
      else chunks += data;
    });
    connection.on("end", () => {
      try {
        resolve(JSON.parse(chunks));
      } catch {
        reject(new Error("invalid coordinator reply"));
      }
    });
  });
}

function readPush() {
  const buffer = Buffer.alloc(MAX_INPUT + 1);
  let length = 0;
  while (length < buffer.length) {
    const n = fs.readSync(0, buffer, length, buffer.length - length, null);
    if (!n) break;
    length += n;
  }
  if (!length || length > MAX_INPUT) throw new Error("unsupported Git ref update count");
  return buffer.subarray(0, length);
}

function runOriginal(hook, argv, stdin, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(hook, argv, { env, stdio: ["pipe", "inherit", "inherit"], shell: false });
    child.on("error", reject);
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.on("close", (code) => resolve(code === 0));
    child.stdin.end(stdin);
  });
}

async function runDriver(argv, env) {
  const socket = env.PM_NATIVE_PUSH_SOCKET;
  const token = env.PM_NATIVE_PUSH_DRIVER;
  if (!socket || !token || argv.length !== 2) return false;
  const refs = readPush();
  const prepared = await request(socket, {
    token,
    event: "start",
    argv,
    refs: refs.toString("base64"),
  });
  if (prepared.ok !== true) return false;
  const child = { ...env };
  // Git encodes the one-shot -c core.hooksPath override here. The
  // coordinator refuses preexisting overrides; remove only this one before
  // the original hook so it sees the usual project configuration.
  delete child.GIT_CONFIG_PARAMETERS;
  delete child.PM_NATIVE_PUSH_DRIVER;
  child.PM_NATIVE_PUSH_LANE = prepared.laneToken;
  if (prepared.manager) child.LEFTHOOK_BIN = prepared.manager;
  // Lefthook's auto-install changes generated hooks only. The protected
  // manager still executes all the same jobs, in the same order.
  child.LEFTHOOK_NO_AUTO_INSTALL = "1";
  if (!(await runOriginal(prepared.hook, argv, refs, child))) return false;
  const result = await request(socket, { token, event: "finish" });
  return result.ok === true;
}

async function main() {
  if (process.argv[2] === "--rails") return runLane(request, process.env, localBridgeKey());
  return runDriver(process.argv.slice(2), process.env);
}
if (require.main === module)
  main().then(
    (passed) => {
      process.exitCode = passed ? 0 : 1;
    },
    () => {
      process.exitCode = 1;
    }
  );

module.exports = { request };

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function localBridgeKey() {
  const home = fs.realpathSync(os.userInfo().homedir);
  const dir = path.join(home, ".pm-managed-native");
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)
    throw new Error("managed native owner bridge is not enrolled");
  const fd = fs.openSync(
    path.join(dir, "bridge.key"),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    const keyInfo = fs.fstatSync(fd);
    if (
      !keyInfo.isFile() ||
      keyInfo.nlink !== 1 ||
      keyInfo.uid !== process.getuid() ||
      (keyInfo.mode & 0o777) !== 0o600 ||
      keyInfo.size !== 32
    )
      throw new Error("managed native bridge key is not private");
    const key = fs.readFileSync(fd);
    if (key.length !== 32) throw new Error("invalid managed native bridge key");
    return key;
  } finally {
    fs.closeSync(fd);
  }
}

function signature(key, direction, token, nonce, ok = null) {
  if (!Buffer.isBuffer(key) || key.length !== 32)
    throw new Error("private managed bridge key unavailable");
  return crypto
    .createHmac("sha256", key)
    .update(JSON.stringify(["pm-native-rails-bridge-v1", direction, token, nonce, ok]))
    .digest("hex");
}
function match(actual, expected) {
  return (
    typeof actual === "string" &&
    /^[a-f0-9]{64}$/.test(actual) &&
    crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}
function authenticateRequest(message, key) {
  return (
    typeof message.nonce === "string" &&
    /^[a-f0-9]{48}$/.test(message.nonce) &&
    match(message.auth, signature(key, "request", message.token, message.nonce))
  );
}

async function runLane(request, env, key) {
  const { PM_NATIVE_PUSH_SOCKET: socket, PM_NATIVE_PUSH_LANE: token } = env;
  if (!socket || !token) return false;
  const nonce = crypto.randomBytes(24).toString("hex");
  const output = await request(socket, {
    event: "rails",
    nonce,
    token,
    auth: signature(key, "request", token, nonce),
  });
  return output.ok === true && match(output.auth, signature(key, "result", token, nonce, true));
}

module.exports = { localBridgeKey, signature, authenticateRequest, runLane };

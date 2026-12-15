"use strict";

const { spawn } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");

function createProcessScope(grace = 1500) {
  const groups = new Set();
  let stopped = false;
  function signal(pid, name) {
    try {
      process.kill(-pid, name);
      return true;
    } catch (error) {
      return error.code !== "ESRCH";
    }
  }
  return {
    spawn(file, argv, options) {
      if (stopped) throw new Error("managed processes are stopping");
      const child = spawn(file, argv, { ...options, detached: true });
      if (child.pid) groups.add(child.pid);
      child.once("close", () => {
        if (child.pid && !signal(child.pid, 0)) groups.delete(child.pid);
      });
      return child;
    },
    get stopped() {
      return stopped;
    },
    async stop() {
      stopped = true;
      const live = () => [...groups].filter((pid) => signal(pid, 0));
      for (const pid of live()) signal(pid, "SIGTERM");
      for (const phase of [0, 1]) {
        const start = Date.now();
        while (live().length && Date.now() - start < grace) await wait(25);
        if (!live().length) return;
        if (phase === 0) for (const pid of live()) signal(pid, "SIGKILL");
      }
      const error = new Error(
        "managed descendants may still be running; native invocation lease retained"
      );
      error.retainManagedLease = true;
      throw error;
    },
  };
}
module.exports = { createProcessScope };

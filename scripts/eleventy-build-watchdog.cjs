"use strict";

const { parentPort } = require("node:worker_threads");
let timer;
parentPort.on("message", (timeout) => {
  clearTimeout(timer);
  if (!timeout) return;
  // Give the main thread time to report degraded readiness before escalation.
  timer = setTimeout(() => {
    require("node:fs").writeSync(2, "HomeCMS Eleventy build timeout\n");
    process.kill(process.pid, "SIGKILL");
  }, timeout + 5000);
});

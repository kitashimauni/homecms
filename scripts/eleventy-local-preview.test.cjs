"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const childProcess = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  createBuildState,
  createLoopbackServer,
  configureProjectDirectories,
  enableIncrementalWatch,
  findOutputFile,
  listen,
  parseArguments,
} = require("./eleventy-local-preview.cjs");

const integrationFixture = path.join(__dirname, "fixtures", "eleventy-programmatic");

function hasRealEleventy() {
  try {
    require.resolve("@11ty/eleventy", { paths: [integrationFixture] });
    return true;
  } catch (_) {
    return false;
  }
}

function createEleventyFixture() {
  const project = fs.mkdtempSync(path.join(integrationFixture, ".tmp-"));
  const input = path.join(project, "src");
  const output = path.join(project, "public");
  fs.cpSync(path.join(integrationFixture, "site"), project, { recursive: true });
  return { project, input, output, article: path.join(input, "posts", "one.md") };
}

function removeEleventyFixture(fixture) {
  fs.rmSync(fixture.project, { recursive: true, force: true });
}

function waitForExit(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", resolve));
}

function waitForHTTP(port, pathname) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const attempt = () => {
      const request = http.get({ host: "127.0.0.1", port, path: pathname }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          if (response.statusCode === 200) {
            resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks).toString("utf8") });
            return;
          }
          retry();
        });
      });
      request.on("error", retry);
      request.setTimeout(500, () => request.destroy());
    };
    const retry = () => {
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for Eleventy preview at ${pathname}`));
        return;
      }
      setTimeout(attempt, 100);
    };
    attempt();
  });
}

function requestHTTP(port, pathname, method = "GET") {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: pathname, method }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        statusCode: response.statusCode,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("error", reject);
    request.end();
  });
}

function waitForHTTPStatus(port, pathname, statusCode) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const attempt = async () => {
      try {
        const response = await requestHTTP(port, pathname);
        if (response.statusCode === statusCode) {
          resolve(response);
          return;
        }
      } catch (_) {
        // The loopback listener may not have started yet.
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for HTTP ${statusCode} at ${pathname}`));
        return;
      }
      setTimeout(attempt, 100);
    };
    attempt();
  });
}

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function connectReloadSocket(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const key = Buffer.from("homecms-eleventy-test").toString("base64");
    let response = "";
    const onData = (chunk) => {
      response += chunk.toString("utf8");
      if (response.includes("101 Switching Protocols")) {
        socket.off("data", onData);
        resolve(socket);
      }
    };
    socket.on("connect", () => {
      socket.write([
        "GET /__homecms_live_reload HTTP/1.1",
        "Host: 127.0.0.1",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "\r\n",
      ].join("\r\n"));
    });
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("Eleventy LiveReload socket closed before handshake")));
  });
}

function waitForReload(socket, phase) {
  return new Promise((resolve, reject) => {
    const marker = '"type":"eleventy.reload"';
    let tail = "";
    const finish = (error) => {
      clearTimeout(deadline);
      socket.off("data", onData);
      socket.off("error", finish);
      socket.off("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onClose = () => finish(new Error(`LiveReload closed during ${phase}`));
    const onData = (chunk) => {
      const data = tail + chunk.toString("latin1");
      if (data.includes(marker)) return finish();
      // TCP can split the notification anywhere, including inside the marker.
      tail = data.slice(1 - marker.length);
    };
    const deadline = setTimeout(() => finish(new Error(`Timed out waiting for Eleventy LiveReload: ${phase}`)), 15000);
    socket.on("data", onData);
    socket.once("error", finish);
    socket.once("close", onClose);
  });
}

test("LiveReload handles a split notification and releases listeners", async () => {
  const socket = new (require("node:events").EventEmitter)();
  const reload = waitForReload(socket, "split frame");
  socket.emit("data", Buffer.from('{"type":"eleven'));
  socket.emit("data", Buffer.from('ty.reload"}'));
  await reload;
  assert.deepEqual(socket.eventNames(), []);
});

test("registers Eleventy hooks on the Programmatic API UserConfig", () => {
  const handlers = {};
  configureProjectDirectories(
    { on(name, callback) { handlers[name] = callback; } },
    { json: false },
    () => {},
  );
  assert.equal(typeof handlers["eleventy.after"], "function");
});

test("passes Eleventy incremental state to the metadata hook", () => {
  const handlers = {};
  let updateOptions;
  configureProjectDirectories(
    { on(name, callback) { handlers[name] = callback; } },
    { json: false },
    () => {},
    {
      begin() {},
      update(_results, options) { updateOptions = options; },
    },
  );
  handlers["eleventy.before"]();
  handlers["eleventy.after"]({ results: [], incremental: true });
  assert.deepEqual(updateOptions, { incremental: true });
});

test("enables incremental builds through the programmatic API when available", () => {
  let enabled = false;
  assert.equal(enableIncrementalWatch({ setIncrementalBuild(value) { enabled = value; } }), true);
  assert.equal(enabled, true);
  assert.equal(enableIncrementalWatch({}), false);
});

test("serves output index paths without allowing traversal", () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-output-"));
  fs.mkdirSync(path.join(output, "posts"));
  fs.writeFileSync(path.join(output, "posts", "index.html"), "ok");
  try {
    assert.equal(findOutputFile(output, "/posts/").filePath, path.join(output, "posts", "index.html"));
    assert.equal(findOutputFile(output, "/posts").redirect, "/posts/");
    assert.equal(findOutputFile(output, "/../secret").error, 400);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("binds the preview server to loopback", async () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-output-"));
  const server = createLoopbackServer(output);
  try {
    await listen(server, 0, "127.0.0.1");
    assert.equal(server.address().address, "127.0.0.1");
  } finally {
    await new Promise((resolve) => {
      server.closeAll();
      server.close(() => resolve());
    });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("requires an input directory", () => {
  assert.throws(
    () => parseArguments(["--serve", "--output", "/tmp/output", "--port", "14123"]),
    /--input is required/,
  );
});

test("uses the project-root overlay in JSON mode", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-fixture-"));
  const packageDir = path.join(project, "node_modules", "@11ty", "eleventy");
  const input = path.join(project, "src");
  const output = path.join(project, "public");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.mkdirSync(path.join(input, "posts"), { recursive: true });
  fs.mkdirSync(path.join(project, "_data"), { recursive: true });
  fs.mkdirSync(path.join(project, "_includes"), { recursive: true });
  fs.mkdirSync(path.join(project, "_layouts"), { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  fs.writeFileSync(path.join(packageDir, "package.json"), '{"main":"index.js"}');
  fs.writeFileSync(path.join(packageDir, "index.js"), `
    const path = require("node:path");
    module.exports = class FakeEleventy {
      constructor(input, output, options) {
        const root = process.cwd();
        const directories = {
          input: path.resolve(root, input),
          data: path.join(root, "_data"),
          includes: path.join(root, "_includes"),
          layouts: path.join(root, "_layouts"),
          output,
        };
        options.config({ on() {} });
        this.directories = directories;
      }
      async toJSON() {
        return [{
          inputPath: path.join(this.directories.input, "posts/one.md"),
          outputPath: this.directories.output,
          data: {
            directories: {
              data: this.directories.data,
              includes: this.directories.includes,
              layouts: this.directories.layouts,
            },
          },
        }];
      }
    };
  `);

  try {
    const script = path.resolve(__dirname, "eleventy-local-preview.cjs");
    const stdout = childProcess.execFileSync(process.execPath, [
      script,
      "--json",
      "--input", "src",
      "--output", output,
    ], { cwd: project, encoding: "utf8" });
    const [entry] = JSON.parse(stdout);
    assert.equal(entry.inputPath, path.join(input, "posts/one.md"));
    assert.equal(entry.data.directories.data, path.join(project, "_data"));
    assert.equal(entry.data.directories.includes, path.join(project, "_includes"));
    assert.equal(entry.data.directories.layouts, path.join(project, "_layouts"));
    assert.equal(entry.outputPath, output);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test("re-notifies a missed watcher event after invalidation", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-recovery-"));
  const article = path.join(input, "posts", "one.md");
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(article, "# one\n");
  const state = createBuildState(input);
  try {
    const before = fs.statSync(article).mtimeMs;
    assert.equal(state.invalidate("posts/one.md"), 1);
    assert.equal(state.diagnostics().invalidation_generation, 1);
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.ok(fs.statSync(article).mtimeMs > before, "watcher recovery did not touch the article");
  } finally {
    state.activeBuildGeneration = state.invalidationGeneration;
    state.update([]);
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("a missed delete replays the file path within the existing recovery budget", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const state = createBuildState("src", { recoveryMaxAttempts: 1 });
  t.after(() => state.stopRecovery());
  const changes = [];
  state.replayChange = file => changes.push(file);
  state.invalidate("posts/missing.md");
  t.mock.timers.tick(750);
  assert.deepEqual(changes, ["src/posts/missing.md"]);
  t.mock.timers.tick(1000);
  assert.equal(state.degradedReason, "watch_recovery_exhausted");
  assert.equal(changes.length, 1);
});

test("re-notifies the parent directory when an invalidated article was deleted", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-delete-recovery-"));
  const article = path.join(input, "posts", "one.md");
  const articleDirectory = path.dirname(article);
  fs.mkdirSync(articleDirectory, { recursive: true });
  fs.writeFileSync(article, "# one\n");
  const state = createBuildState(input);
  try {
    const before = fs.statSync(articleDirectory).mtimeMs;
    assert.equal(state.invalidate("posts/one.md"), 1);
    fs.rmSync(article);
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.ok(fs.statSync(articleDirectory).mtimeMs > before, "watcher recovery did not touch the parent directory");
  } finally {
    state.activeBuildGeneration = state.invalidationGeneration;
    state.update([]);
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("re-notifies the input root when invalidation has no specific path", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-root-recovery-"));
  const state = createBuildState(input);
  try {
    const before = fs.statSync(input).mtimeMs;
    assert.equal(state.invalidate(), 1);
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.ok(fs.statSync(input).mtimeMs > before, "watcher recovery did not touch the input root");
  } finally {
    state.activeBuildGeneration = state.invalidationGeneration;
    state.update([]);
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

function waitForCondition(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for condition"));
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

test("bounds watcher recovery with backoff and exposes a degraded state", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-recovery-limit-"));
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-recovery-output-"));
  const article = path.join(input, "posts", "one.md");
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(article, "# one\n");
  const state = createBuildState(input, {
    recoveryDelayMs: 10,
    recoveryIntervalMs: 15,
    recoveryMaxBackoffMs: 30,
    recoveryMaxAttempts: 3,
    generationTimeoutMs: 2000,
    stalledTimeoutMs: 2000,
    buildTimeoutMs: 5000,
  });
  const server = createLoopbackServer(output, state);
  try {
    state.invalidate("posts/one.md");
    await waitForCondition(() => state.diagnostics().recovery_attempts >= 1);
    const mtimeAfterFirstTouch = fs.statSync(article).mtimeMs;
    await waitForCondition(() => state.diagnostics().degraded);
    const diagnostics = state.diagnostics();
    assert.equal(diagnostics.degraded_reason, "watch_recovery_exhausted");
    assert.equal(diagnostics.recovery_attempts, 3);
    assert.equal(state.status(), "degraded");
    assert.equal(state.ready, false);
    assert.equal(state.building, false);
    assert.ok(fs.statSync(article).mtimeMs >= mtimeAfterFirstTouch);

    await new Promise((resolve) => setTimeout(resolve, 100));
    const mtimeAfterDegraded = fs.statSync(article).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(fs.statSync(article).mtimeMs, mtimeAfterDegraded, "recovery kept touching after degrading");

    await listen(server, 0, "127.0.0.1");
    const port = server.address().port;
    const ready = await requestHTTP(port, "/__homecms_ready");
    assert.equal(ready.statusCode, 503);
    const readyBody = JSON.parse(ready.body);
    assert.equal(readyBody.status, "degraded");
    assert.equal(readyBody.degraded, true);
    assert.equal(readyBody.degraded_reason, "watch_recovery_exhausted");
    const metadata = await requestHTTP(port, "/__homecms_metadata?path=posts%2Fone.md");
    assert.equal(metadata.statusCode, 503);
    assert.equal(JSON.parse(metadata.body).status, "degraded");
  } finally {
    state.stopRecovery();
    server.closeAll();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(input, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("does not extend recovery schedule or stalled deadline across continuous invalidations", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-recovery-stalled-"));
  const article = path.join(input, "posts", "one.md");
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(article, "# one\n");
  const state = createBuildState(input, {
    recoveryDelayMs: 80,
    recoveryIntervalMs: 1000,
    recoveryMaxBackoffMs: 1000,
    recoveryMaxAttempts: 5,
    generationTimeoutMs: 500,
    stalledTimeoutMs: 500,
    buildTimeoutMs: 5000,
  });
  try {
    state.invalidate("posts/one.md");
    for (let index = 0; index < 32; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      state.invalidate("posts/one.md");
    }
    const diagnostics = state.diagnostics();
    assert.equal(diagnostics.degraded, true);
    assert.equal(diagnostics.degraded_reason, "stalled_timeout");
    assert.ok(diagnostics.recovery_attempts <= 1, `unexpected recovery attempts: ${diagnostics.recovery_attempts}`);
    assert.ok(diagnostics.pending_generation > 0);
    assert.equal(state.ready, false);
  } finally {
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("does not treat a normal slow build as failed and times out a hung build", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-build-timeout-"));
  const article = path.join(input, "posts", "one.md");
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(article, "# one\n");
  const state = createBuildState(input, {
    recoveryDelayMs: 1000,
    buildTimeoutMs: 80,
    generationTimeoutMs: 5000,
    stalledTimeoutMs: 5000,
  });
  const result = {
    inputPath: article,
    outputPath: "/output/posts/one/index.html",
    url: "/posts/one/",
  };
  try {
    state.begin();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(state.diagnostics().degraded, false);
    assert.equal(state.diagnostics().build_in_progress, true);
    state.update([result]);
    assert.equal(state.ready, true);
    assert.equal(state.diagnostics().last_build_outcome, "success");
    assert.equal(state.diagnostics().build_trigger, "initial");

    state.invalidate("posts/one.md");
    state.begin();
    assert.equal(state.diagnostics().build_trigger, "watch");
    await waitForCondition(() => state.diagnostics().degraded);
    let diagnostics = state.diagnostics();
    assert.equal(diagnostics.degraded_reason, "build_timeout");
    assert.equal(diagnostics.last_build_outcome, "timeout");
    assert.equal(diagnostics.build_timed_out, true);
    assert.equal(diagnostics.last_build_failure_reason, "build_timeout");
    assert.equal(state.ready, false);
    assert.equal(state.building, false);

    state.update([result]);
    diagnostics = state.diagnostics();
    assert.equal(diagnostics.degraded, false);
    assert.equal(diagnostics.last_build_outcome, "success");
    assert.equal(state.ready, true);
  } finally {
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("marks a failed watch build as degraded and clears it after a successful retry", () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-build-failure-"));
  const article = path.join(input, "posts", "one.md");
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(article, "# one\n");
  const state = createBuildState(input, { recoveryDelayMs: 1000, buildTimeoutMs: 5000 });
  const handlers = {};
  configureProjectDirectories(
    { on(name, callback) { handlers[name] = callback; } },
    { json: false },
    () => {},
    state,
    { eleventy: null },
  );
  const result = { inputPath: article, outputPath: "/output/posts/one/index.html", url: "/posts/one/" };
  try {
    state.update([result]);
    assert.equal(state.ready, true);

    handlers["eleventy.beforeWatch"]();
    handlers["eleventy.before"]({ incremental: false });
    assert.equal(state.diagnostics().build_in_progress, true);
    handlers["eleventy.afterwatch"]();
    let diagnostics = state.diagnostics();
    assert.equal(diagnostics.degraded, true);
    assert.equal(diagnostics.degraded_reason, "build_failed");
    assert.equal(diagnostics.last_build_outcome, "failed");
    assert.equal(state.ready, false);
    assert.equal(state.building, false);

    handlers["eleventy.beforeWatch"]();
    handlers["eleventy.before"]({ incremental: false });
    assert.equal(state.diagnostics().degraded, false);
    handlers["eleventy.after"]({ results: [result], incremental: false });
    handlers["eleventy.afterwatch"]();
    diagnostics = state.diagnostics();
    assert.equal(diagnostics.degraded, false);
    assert.equal(diagnostics.last_build_outcome, "success");
    assert.equal(diagnostics.build_count, 2);
    assert.equal(state.ready, true);
  } finally {
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("serves stale metadata immediately after a resource invalidation", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-resource-barrier-"));
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-resource-output-"));
  const state = createBuildState(input);
  state.ready = true;
  state.building = false;
  state.entries.set("posts/one.md", {
    inputPath: path.join(input, "posts", "one.md"),
    outputPath: path.join(output, "posts", "one", "index.html"),
    url: "/posts/one/",
  });
  const server = createLoopbackServer(output, state);
  try {
    await listen(server, 0, "127.0.0.1");
    const port = server.address().port;
    const before = await requestHTTP(port, "/__homecms_metadata?path=posts%2Fone.md");
    assert.equal(before.statusCode, 200);

    const invalidated = await requestHTTP(port, "/__homecms_invalidate", "POST");
    assert.equal(invalidated.statusCode, 202);
    const duringMutation = await requestHTTP(port, "/__homecms_metadata?path=posts%2Fone.md");
    assert.equal(duringMutation.statusCode, 200);
    const stale = JSON.parse(duringMutation.body);
    assert.equal(stale.status, "stale");
    assert.equal(stale.fresh, false);
    assert.equal(stale.invalidation_generation, 1);
    assert.equal(stale.active_build_generation, 0);
    assert.equal(stale.last_build_completed_at, 0);
    assert.equal(typeof stale.invalidation_at, "number");
    assert.equal(stale.inputPath, path.join(input, "posts", "one.md"));
    assert.equal(stale.outputPath, path.join(output, "posts", "one", "index.html"));
    assert.equal(stale.url, "/posts/one/");
  } finally {
    state.stopRecovery();
    server.closeAll();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(input, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("does not mark an older build fresh after a second invalidation", async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-generation-race-"));
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-generation-output-"));
  const state = createBuildState(input);
  const result = {
    inputPath: path.join(input, "posts", "one.md"),
    outputPath: path.join(output, "posts", "one", "index.html"),
    url: "/posts/one/",
  };
  state.ready = true;
  state.building = false;
  state.invalidationGeneration = 10;
  state.activeBuildGeneration = 10;
  state.entries.set("posts/one.md", result);
  const server = createLoopbackServer(output, state);
  try {
    await listen(server, 0, "127.0.0.1");
    const port = server.address().port;

    assert.equal(state.invalidate("posts/one.md"), 11);
    state.begin();
    assert.equal(state.diagnostics().active_build_generation, 11);
    assert.equal(state.invalidate("posts/one.md"), 12);
    state.update([result]);

    assert.equal(state.ready, false);
    assert.equal(state.diagnostics().active_build_generation, 11);
    assert.equal(state.diagnostics().invalidation_generation, 12);
    const stale = await requestHTTP(port, "/__homecms_metadata?path=posts%2Fone.md");
    assert.equal(stale.statusCode, 200);
    assert.equal(JSON.parse(stale.body).status, "stale");
    assert.equal(JSON.parse(stale.body).fresh, false);

    state.begin();
    state.update([result]);
    assert.equal(state.ready, true);
    assert.equal(state.diagnostics().active_build_generation, 12);
    const fresh = await requestHTTP(port, "/__homecms_metadata?path=posts%2Fone.md");
    assert.equal(fresh.statusCode, 200);
    assert.equal(JSON.parse(fresh.body).status, "resolved");
    assert.equal(JSON.parse(fresh.body).fresh, true);
  } finally {
    state.stopRecovery();
    server.closeAll();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(input, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("retains unaffected metadata entries across incremental builds", () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-incremental-map-"));
  const firstArticle = path.join(input, "posts", "one.md");
  const secondArticle = path.join(input, "posts", "two.md");
  fs.mkdirSync(path.dirname(firstArticle), { recursive: true });
  fs.writeFileSync(firstArticle, "# one\n");
  fs.writeFileSync(secondArticle, "# two\n");
  const state = createBuildState(input);
  const first = { inputPath: firstArticle, outputPath: "/output/posts/one/index.html", url: "/posts/one/" };
  const second = { inputPath: secondArticle, outputPath: "/output/posts/two/index.html", url: "/posts/two/" };
  try {
    state.update([first, second]);
    state.invalidate("posts/one.md");
    state.begin();
    state.update([{ ...first, url: "/posts/changed/" }], { incremental: true });
    assert.equal(state.get("posts/one.md").url, "/posts/changed/");
    assert.equal(state.get("posts/two.md").url, "/posts/two/");

    state.invalidate("posts/one.md");
    state.begin();
    state.update([], { incremental: true });
    assert.equal(state.ready, false);
    assert.equal(state.get("posts/one.md").url, "/posts/changed/");
    assert.equal(state.shouldUseIncrementalBuild(), false);
    state.begin();
    state.update([first, second]);
    assert.equal(state.ready, true);

    state.invalidate("posts/two.md");
    fs.rmSync(secondArticle);
    state.begin();
    state.update([], { incremental: true });
    assert.equal(state.get("posts/two.md"), null);
  } finally {
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("only allows incremental builds for body-only changes to known articles", () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-incremental-policy-"));
  const article = path.join(input, "posts", "one.md");
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(article, "---\ntitle: One\n---\n\n# one\n");
  const state = createBuildState(input);
  try {
    state.update([{ inputPath: article, outputPath: "/output/posts/one/index.html", url: "/posts/one/" }]);

    state.invalidate("posts/one.md");
    fs.writeFileSync(article, "---\ntitle: Changed\n---\n\n# one\n");
    assert.equal(state.shouldUseIncrementalBuild(), false);

    state.invalidate("posts/one.md");
    fs.writeFileSync(article, "---\ntitle: Changed\n---\n\n# body changed\n");
    assert.equal(state.shouldUseIncrementalBuild(), false);
    state.begin();
    state.invalidate("posts/one.md");
    fs.appendFileSync(article, "more body");
    state.update([{ inputPath: article, url: "/changed/" }]);
    assert.equal(state.ready, false);
    assert.equal(state.shouldUseIncrementalBuild(), true);

    state.invalidate("posts/new.md");
    fs.writeFileSync(path.join(input, "posts", "new.md"), "---\ntitle: New\n---\n\n# new\n");
    assert.equal(state.shouldUseIncrementalBuild(), false);
  } finally {
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("requires full builds when multiple pending invalidations include a front matter change", () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-eleventy-multi-invalidation-"));
  const firstArticle = path.join(input, "posts", "one.md");
  const secondArticle = path.join(input, "posts", "two.md");
  fs.mkdirSync(path.dirname(firstArticle), { recursive: true });
  fs.writeFileSync(firstArticle, "---\ntitle: One\n---\n\n# one\n");
  fs.writeFileSync(secondArticle, "---\ntitle: Two\n---\n\n# two\n");
  const state = createBuildState(input);
  try {
    state.update([
      { inputPath: firstArticle, outputPath: "/output/posts/one/index.html", url: "/posts/one/" },
      { inputPath: secondArticle, outputPath: "/output/posts/two/index.html", url: "/posts/two/" },
    ]);
    state.invalidate("posts/one.md");
    fs.writeFileSync(firstArticle, "---\ntitle: One changed\n---\n\n# one\n");
    state.invalidate("posts/two.md");
    fs.writeFileSync(secondArticle, "---\ntitle: Two\n---\n\n# two body\n");
    assert.equal(state.shouldUseIncrementalBuild(), false);

    state.invalidate("posts/one.md");
    fs.writeFileSync(firstArticle, "---\ntitle: One changed\n---\n\n# one body\n");
    state.invalidate("posts/two.md");
    fs.writeFileSync(secondArticle, "---\ntitle: Two\n---\n\n# two body again\n");
    assert.equal(state.shouldUseIncrementalBuild(), false);
  } finally {
    state.stopRecovery();
    fs.rmSync(input, { recursive: true, force: true });
  }
});

test("resolves a real Eleventy 3.x project in JSON mode", { skip: !hasRealEleventy() }, () => {
  const fixture = createEleventyFixture();
  try {
    const script = path.resolve(__dirname, "eleventy-local-preview.cjs");
    const stdout = childProcess.execFileSync(process.execPath, [
      script,
      "--json",
      "--input", "src",
      "--output", fixture.output,
    ], { cwd: fixture.project, encoding: "utf8" });
    const entries = JSON.parse(stdout);
    const entry = entries.find((candidate) => path.resolve(fixture.project, candidate.inputPath) === fixture.article);
    assert.ok(entry, `Eleventy did not return metadata for ${fixture.article}`);
    assert.equal(entry.url, "/custom/one/");
  } finally {
    removeEleventyFixture(fixture);
  }
});

test("builds a clean overlay fixture without modifying production output", { skip: !hasRealEleventy() }, async () => {
  const production = createEleventyFixture();
  const previewProject = fs.mkdtempSync(path.join(integrationFixture, ".tmp-overlay-"));
  fs.cpSync(production.project, previewProject, { recursive: true });
  const preview = {
    project: previewProject,
    input: path.join(previewProject, "src"),
    output: path.join(previewProject, "public"),
    article: path.join(previewProject, "src", "posts", "one.md"),
  };
  try {
    assert.equal(fs.existsSync(path.join(production.project, "public")), false);
    const productionArticle = fs.readFileSync(production.article, "utf8");
    const script = path.resolve(__dirname, "eleventy-local-preview.cjs");
    const stdout = childProcess.execFileSync(process.execPath, [
      script,
      "--json",
      "--input", "src",
      "--output", preview.output,
    ], { cwd: preview.project, encoding: "utf8" });
    const entries = JSON.parse(stdout);
    const entry = entries.find((candidate) => path.resolve(preview.project, candidate.inputPath) === preview.article);
    assert.ok(entry, `Eleventy did not return metadata for ${preview.article}`);
    assert.equal(entry.url, "/custom/one/");
    const port = await availablePort();
    const child = childProcess.spawn(process.execPath, [
      script,
      "--serve",
      "--input", "src",
      "--output", preview.output,
      "--port", String(port),
      "--host", "127.0.0.1",
    ], { cwd: preview.project, stdio: ["ignore", "pipe", "pipe"] });
    try {
      const page = await waitForHTTP(port, "/");
      assert.match(page.body, /\/custom\/one\//);
      assert.equal(fs.readFileSync(path.join(preview.output, "images", "source.txt"), "utf8"), "passthrough\n");
      assert.equal(fs.readFileSync(path.join(preview.output, "img", "generated.txt"), "utf8"), "generated by fixture\n");
    } finally {
      child.kill();
      await waitForExit(child);
    }
    assert.equal(fs.existsSync(path.join(production.project, "public")), false);
    assert.equal(fs.readFileSync(production.article, "utf8"), productionArticle);
  } finally {
    removeEleventyFixture(production);
    fs.rmSync(previewProject, { recursive: true, force: true });
  }
});

test("converges added, deleted, multiple and asset changes with real Eleventy", { skip: !hasRealEleventy() }, async (t) => {
  for (let run = 1; run <= 3; run++) {
    await t.test(`fresh watcher ${run}`, checkWatchChanges);
  }
});

async function checkWatchChanges() {
  const fixture = createEleventyFixture();
  const secondArticle = path.join(fixture.input, "posts", "two.md");
  const thirdArticle = path.join(fixture.input, "posts", "three.md");
  let child;
  try {
    fs.writeFileSync(secondArticle, "---\ntitle: Two\npermalink: /custom/two/\n---\n\n# two\n");
    const port = await availablePort();
    const script = path.resolve(__dirname, "eleventy-local-preview.cjs");
    child = childProcess.spawn(process.execPath, [
      script,
      "--serve",
      "--input", "src",
      "--output", fixture.output,
      "--port", String(port),
      "--host", "127.0.0.1",
    ], { cwd: fixture.project, stdio: ["ignore", "pipe", "pipe"] });
    await waitForHTTP(port, "/custom/two/");
    await new Promise((resolve) => setTimeout(resolve, 250));
    const reloadSocket = await connectReloadSocket(port);
    const checkReload = async (phase, generation) => {
      try {
        await waitForReload(reloadSocket, phase);
        const response = await waitForHTTPStatus(port, "/__homecms_ready", 200);
        const ready = JSON.parse(response.body);
        assert.equal(ready.active_build_generation, generation, phase);
        assert.equal(ready.pending_invalidation_count, 0, phase);
      } catch (error) {
        const status = await fetch(`http://127.0.0.1:${port}/__homecms_ready`, {
          signal: AbortSignal.timeout(1000),
        }).then(r => r.text()).catch(() => "unavailable");
        throw new Error(`${phase}: ${error.message}; socket=${reloadSocket.readyState}; ready=${status}`, { cause: error });
      }
    };
    try {
      const multiReload = checkReload("multiple articles", 2);
      await requestHTTP(port, "/__homecms_invalidate?path=posts%2Ftwo.md", "POST");
      await requestHTTP(port, "/__homecms_invalidate?path=posts%2Fthree.md", "POST");
      fs.writeFileSync(secondArticle, "---\ntitle: Two Updated\npermalink: /custom/two/\n---\n\n# two updated\n");
      fs.writeFileSync(thirdArticle, "---\ntitle: Three\npermalink: /custom/three/\n---\n\n# three\n");
      await multiReload;
      const addedPage = await waitForHTTP(port, "/custom/three/");
      assert.match(addedPage.body, /three/);
      const updatedIndex = await waitForHTTP(port, "/");
      assert.match(updatedIndex.body, /Two Updated/);
      assert.match(updatedIndex.body, /\/custom\/three\//);
      assert.equal(JSON.parse((await requestHTTP(port, "/__homecms_metadata?path=posts%2Fthree.md")).body).url, "/custom/three/");

      const deleteReload = checkReload("delete", 4);
      await requestHTTP(port, "/__homecms_invalidate?path=posts%2Ftwo.md", "POST");
      fs.rmSync(secondArticle);
      await requestHTTP(port, "/__homecms_invalidate?path=posts%2Ftwo.md", "POST");
      await deleteReload;
      await waitForHTTPStatus(port, "/__homecms_metadata?path=posts%2Ftwo.md", 404);
      const deletedIndex = await waitForHTTP(port, "/");
      assert.doesNotMatch(deletedIndex.body, /\/custom\/two\//);
      assert.match(deletedIndex.body, /\/custom\/three\//);

      const assetReload = checkReload("asset", 5);
      await requestHTTP(port, "/__homecms_invalidate?path=images%2Fsource.txt", "POST");
      fs.writeFileSync(path.join(fixture.input, "images", "source.txt"), "updated asset\n");
      await assetReload;
      await new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const check = () => {
          try {
            if (fs.readFileSync(path.join(fixture.output, "images", "source.txt"), "utf8") === "updated asset\n") {
              resolve();
              return;
            }
          } catch (_) {
            // Output may be briefly unavailable while Eleventy rewrites it.
          }
          if (Date.now() >= deadline) {
            reject(new Error("Timed out waiting for updated passthrough asset"));
            return;
          }
          setTimeout(check, 50);
        };
        check();
      });

      // A post-delete invalidation may arrive after the unlink build. No
      // further file event will occur, so recovery must schedule a rebuild.
      const recovered = checkReload("late delete invalidation", 6);
      await requestHTTP(port, "/__homecms_invalidate?path=posts%2Ftwo.md", "POST");
      await recovered;
      await waitForHTTPStatus(port, "/__homecms_metadata?path=posts%2Ftwo.md", 404);
    } finally {
      reloadSocket.destroy();
    }
  } finally {
    if (child) {
      child.kill();
      await waitForExit(child);
    }
    removeEleventyFixture(fixture);
  }
}

test("starts real Eleventy serve and broadcasts LiveReload", { skip: !hasRealEleventy() }, async () => {
  const fixture = createEleventyFixture();
  const secondArticle = path.join(fixture.input, "posts", "two.md");
  let child;
  let reloadSocket;
  try {
    fs.writeFileSync(secondArticle, [
      "---",
      "title: Two",
      "permalink: /custom/two/",
      "---",
      "",
      "# {{ title }}",
      "",
    ].join("\n"));
    const port = await availablePort();
    const script = path.resolve(__dirname, "eleventy-local-preview.cjs");
    child = childProcess.spawn(process.execPath, [
      script,
      "--serve",
      "--input", "src",
      "--output", fixture.output,
      "--port", String(port),
      "--host", "127.0.0.1",
    ], {
      cwd: fixture.project,
      env: { ...process.env, ELEVENTY_FIXTURE_SLOW_BUILD: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const building = await waitForHTTPStatus(port, "/__homecms_ready", 503);
    assert.equal(JSON.parse(building.body).status, "building");
    const page = await waitForHTTP(port, "/custom/one/");
    assert.match(page.body, /__homecms_reload\.js/);
    const index = await waitForHTTP(port, "/");
    assert.match(index.body, /\/custom\/one\//);
    assert.match(index.body, /\/custom\/two\//);
    const reloadScript = await requestHTTP(port, "/__homecms_reload.js");
    assert.equal(reloadScript.statusCode, 200);
    assert.match(reloadScript.body, /homecms-local-preview-reload/);
    assert.match(reloadScript.body, /postMessage/);
    const metadata = await requestHTTP(port, "/__homecms_metadata?path=posts%2Fone.md");
    assert.equal(metadata.statusCode, 200);
    assert.equal(JSON.parse(metadata.body).url, "/custom/one/");
    const secondMetadata = await requestHTTP(port, "/__homecms_metadata?path=posts%2Ftwo.md");
    assert.equal(secondMetadata.statusCode, 200);
    assert.equal(JSON.parse(secondMetadata.body).url, "/custom/two/");
    reloadSocket = await connectReloadSocket(port);
    const bodyReload = waitForReload(reloadSocket, "body");
    const invalidated = await requestHTTP(port, "/__homecms_invalidate?path=posts%2Fone.md", "POST");
    assert.equal(invalidated.statusCode, 202);
    const invalidatedMetadata = await requestHTTP(port, "/__homecms_metadata?path=posts%2Fone.md");
    assert.equal(invalidatedMetadata.statusCode, 200);
    assert.equal(JSON.parse(invalidatedMetadata.body).status, "stale");
    assert.equal(JSON.parse(invalidatedMetadata.body).fresh, false);
    fs.writeFileSync(fixture.article, ["---", "title: One", "permalink: /custom/one/", "---", "", "# Body only", ""].join("\n"));
    await bodyReload;
    const bodyPage = await waitForHTTP(port, "/custom/one/");
    assert.match(bodyPage.body, /Body only/);
    const bodyIndex = await waitForHTTP(port, "/");
    assert.match(bodyIndex.body, /\/custom\/one\//);
    assert.match(bodyIndex.body, /\/custom\/two\//);
    const bodyReady = JSON.parse((await requestHTTP(port, "/__homecms_ready")).body);
    assert.equal(bodyReady.status, "ready");
    assert.equal(bodyReady.degraded, false);
    assert.equal(bodyReady.last_build_outcome, "success");
    assert.equal(bodyReady.build_incremental, true);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const idleReady = JSON.parse((await requestHTTP(port, "/__homecms_ready")).body);
    assert.equal(idleReady.build_count, bodyReady.build_count, "preview output triggered an extra build");

    const frontMatterReload = waitForReload(reloadSocket, "front matter");
    await requestHTTP(port, "/__homecms_invalidate?path=posts%2Fone.md", "POST");
    const updatedArticle = ["---", "title: Changed", "permalink: /custom/changed/", "---", "", "# {{ title }}", ""].join("\n");
    fs.writeFileSync(fixture.article, updatedArticle);
    await frontMatterReload;
    const updatedMetadata = await waitForHTTPStatus(port, "/__homecms_metadata?path=posts%2Fone.md", 200);
    assert.equal(updatedMetadata.statusCode, 200);
    assert.equal(JSON.parse(updatedMetadata.body).url, "/custom/changed/");
    const updatedIndex = await waitForHTTP(port, "/");
    assert.match(updatedIndex.body, /\/custom\/changed\//);
    assert.doesNotMatch(updatedIndex.body, /\/custom\/one\//);
    const retainedMetadata = await requestHTTP(port, "/__homecms_metadata?path=posts%2Ftwo.md");
    assert.equal(retainedMetadata.statusCode, 200);
    assert.equal(JSON.parse(retainedMetadata.body).url, "/custom/two/");
  } finally {
    reloadSocket?.destroy();
    if (child) {
      child.kill();
      await waitForExit(child);
    }
    removeEleventyFixture(fixture);
  }
});

test("root and multiple paths require full builds and partial results keep stale URLs", (t) => {
  const state = createBuildState(__dirname);
  t.after(() => state.stopRecovery());
  const a = { inputPath: __filename, url: "/a/" };
  const b = { inputPath: require.resolve("./eleventy-local-preview.cjs"), url: "/b/" };
  state.update([a, b]);
  state.invalidate();
  state.invalidate(path.basename(a.inputPath));
  assert.equal(state.shouldUseIncrementalBuild(), false);
  state.begin();
  state.update([a, b]);
  state.invalidate(path.basename(a.inputPath));
  state.invalidate(path.basename(b.inputPath));
  assert.equal(state.shouldUseIncrementalBuild(), false);
  state.begin({ incremental: true });
  state.update([b], { incremental: true });
  assert.equal(state.ready, false);
  assert.equal(state.get(a.inputPath).url, "/a/");
  assert.equal(state.pendingInvalidations.size, 1);
  assert.equal(state.shouldUseIncrementalBuild(), false);
  state.begin();
  state.update([a, b]);
  assert.equal(state.ready, true);
});

test("streams assets and split HTML tags, HEAD skips body, slow socket is evicted", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "homecms-stream-"));
  const server = createLoopbackServer(root);
  try {
    fs.writeFileSync(path.join(root, "a.png"), Buffer.alloc(1024 * 1024, 1));
    const prefix = "a".repeat(65534);
    fs.writeFileSync(path.join(root, "index.html"), prefix + "</head>");
    await listen(server, 0, "127.0.0.1");
    const url = "http://127.0.0.1:" + server.address().port;
    const head = await fetch(url + "/a.png", { method: "HEAD" });
    assert.equal(head.headers.get("content-length"), "1048576");
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await (await fetch(url + "/a.png")).arrayBuffer()).byteLength, 1048576);
    assert.equal(await (await fetch(url)).text(), prefix + '<script src="/__homecms_reload.js"></script></head>');
    const tag = '<script src="/__homecms_reload.js"></script>';
    for (const content of ["hello😀12345", prefix + "😀日本語</body>", "😀12345</head>"]) {
      fs.writeFileSync(path.join(root, "index.html"), content);
      const expected = content.includes("</") ? content.replace("</", tag + "</") : content + tag;
      assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), Buffer.from(expected));
    }
    const socket = new (require("node:events").EventEmitter)();
    socket.setTimeout = () => {};
    socket.write = () => false;
    socket.destroy = () => socket.emit("close");
    server.emit("upgrade", { url: "/__homecms_live_reload", headers: { "sec-websocket-key": "abc" } }, socket);
    assert.equal(server.clientCount(), 1);
    server.broadcast({ type: "eleventy.reload" });
    assert.equal(server.clientCount(), 0);
  } finally {
    server.closeAll();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ordinary failure disarms the watchdog even after a missed after hook", () => {
  const messages = [];
  const state = createBuildState(".", { buildTimeoutMs: 50, watchdog: { postMessage: n => messages.push(n) } });
  state.beforeWatch();
  state.begin();
  state.afterWatch();
  assert.deepEqual(messages, [50, 0]);
  assert.equal(state.diagnostics().last_build_outcome, "failed");
  state.begin();
  state.update([]);
  assert.deepEqual(messages, [50, 0, 50, 0]);
});

test("watchdog terminates a synchronously stalled build in a separate process", {
  skip: process.platform === "win32",
}, () => {
  const child = childProcess.spawnSync(process.execPath, ["-e", `
    const { Worker } = require("node:worker_threads");
    const { createBuildState } = require("./eleventy-local-preview.cjs");
    const watchdog = new Worker("./eleventy-build-watchdog.cjs");
    createBuildState(".", { buildTimeoutMs: 50, watchdog }).begin();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  `], { cwd: __dirname, timeout: 12000, encoding: "utf8" });
  assert.ifError(child.error);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.match(child.stderr, /Eleventy build timeout/);
});

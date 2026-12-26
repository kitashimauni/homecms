#!/usr/bin/env node

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { pipeline } = require("node:stream");
const http = require("node:http");
const path = require("node:path");
const { createRequire } = require("node:module");

const RELOAD_SCRIPT_PATH = "/__homecms_reload.js";
const RELOAD_SOCKET_PATH = "/__homecms_live_reload";
const READY_PATH = "/__homecms_ready";
const METADATA_PATH = "/__homecms_metadata";
const INVALIDATE_PATH = "/__homecms_invalidate";
const LEGACY_RELOAD_SCRIPT_PATH = "/__hugo_cms_reload.js";
const LEGACY_RELOAD_SOCKET_PATH = "/__hugo_cms_live_reload";
const LEGACY_READY_PATH = "/__hugo_cms_ready";
const LEGACY_METADATA_PATH = "/__hugo_cms_metadata";
const LEGACY_INVALIDATE_PATH = "/__hugo_cms_invalidate";
const WATCH_RECOVERY_DELAY_MS = 750;
const WATCH_RECOVERY_INTERVAL_MS = 1000;
const RELOAD_SCRIPT = `(() => {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(protocol + "//" + location.host + "${RELOAD_SOCKET_PATH}");
  socket.addEventListener("message", (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === "eleventy.reload") {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: "homecms-local-preview-reload",
            invalidation_generation: message.invalidation_generation,
            active_build_generation: message.active_build_generation,
          }, "*");
        }
        location.reload();
      }
    } catch (_) {
      // Ignore malformed development notifications.
    }
  });
})();`;

function parseArguments(argv) {
  const options = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") {
      options.json = true;
      continue;
    }
    if (argument === "--serve") {
      options.serve = true;
      continue;
    }
    if (argument.startsWith("--") && index + 1 < argv.length) {
      const key = argument.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      options[key] = argv[++index];
      continue;
    }
    throw new Error(`Unknown Eleventy local preview argument: ${argument}`);
  }
  if (!options.input) {
    throw new Error("--input is required");
  }
  if (!options.json && (!options.output || !options.port || !options.host)) {
    throw new Error("--output, --port and --host are required for local preview serving");
  }
  return options;
}

function normalizeMetadataPath(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function readFrontMatter(filePath) {
  try {
    const source = fs.readFileSync(filePath, "utf8");
    const match = source.match(/^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\r?\n/);
    return match ? match[0] : "";
  } catch (_) {
    return null;
  }
}

function boundedNumber(value, fallback, max) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback;
}

function createBuildState(input, {
  attempts = boundedNumber(process.env.HOMECMS_WATCH_ATTEMPTS, 3, 10),
  buildTimeout = boundedNumber(process.env.HOMECMS_BUILD_TIMEOUT_MS, 120000, 3600000),
  stallTimeout = boundedNumber(process.env.HOMECMS_WATCH_STALL_MS, 300000, 7200000),
  watchdog,
} = {}) {
  let active = false;
  let activePath = "";
  let retry = 0;
  let deadline;
  let buildTimer;
  let startedAt;
  let multiplePaths = false;
  const state = {
    inputRoot: path.resolve(process.cwd(), input),
    ready: false,
    building: true,
    entries: new Map(),
    invalidationGeneration: 0,
    activeBuildGeneration: 0,
    invalidationAt: 0,
    invalidationPath: "",
    invalidationSnapshot: null,
    lastBuildCompletedAt: 0,
    hasCompletedBuild: false,
    buildIncremental: false,
    recoveryTimer: null,
    degraded: "",
    buildDuration: 0,
    builds: 0,
  };
  const clearRecoveryTimer = () => {
    if (state.recoveryTimer !== null) {
      clearTimeout(state.recoveryTimer);
      state.recoveryTimer = null;
    }
  };
  const degrade = (reason) => {
    clearRecoveryTimer();
    clearTimeout(deadline);
    deadline = undefined;
    state.degraded = reason;
    state.ready = false;
    state.building = false;
  };
  const scheduleRecovery = () => {
    if (active || state.degraded || state.recoveryTimer !== null) return;
    const recover = () => {
      state.recoveryTimer = null;
      if (active || state.ready || state.degraded || !state.invalidationPath) return;
      if (retry >= attempts) return degrade("watch_missing");
      retry++;
      try {
        const inputRoot = path.resolve(state.inputRoot);
        let recoveryPath = path.resolve(inputRoot, state.invalidationPath);
        const relativePath = path.relative(inputRoot, recoveryPath);
        if (relativePath.startsWith(".." + path.sep) || path.isAbsolute(relativePath)) return;
        // A deleted article no longer has an mtime to touch. Walk up to the
        // nearest existing directory so the watcher still receives a
        // notification after a coalesced delete event.
        while (!fs.existsSync(recoveryPath) && recoveryPath !== inputRoot) {
          recoveryPath = path.dirname(recoveryPath);
        }
        fs.utimesSync(recoveryPath, new Date(), new Date());
      } catch (_) {
        // A concurrent write still consumes one attempt.
      }
      scheduleRecovery();
    };
    const delay = retry ? WATCH_RECOVERY_INTERVAL_MS * 2 ** (retry - 1) : WATCH_RECOVERY_DELAY_MS;
    state.recoveryTimer = setTimeout(recover, delay);
    state.recoveryTimer.unref?.();
  };
  state.begin = ({ incremental = false } = {}) => {
    clearRecoveryTimer();
    clearTimeout(buildTimer);
    active = true;
    activePath = state.invalidationPath;
    state.invalidationSnapshot = null;
    multiplePaths = false;
    startedAt = Date.now();
    state.builds++;
    buildTimer = setTimeout(() => degrade("build_timeout"), buildTimeout);
    buildTimer.unref?.();
    watchdog?.postMessage(buildTimeout);
    state.activeBuildGeneration = state.invalidationGeneration;
    state.ready = false;
    state.building = true;
    state.buildIncremental = incremental;
  };
  state.shouldUseIncrementalBuild = () => {
    if (multiplePaths || !state.hasCompletedBuild || !state.invalidationPath || state.invalidationPath === ".") return false;
    const metadataPath = normalizeMetadataPath(state.invalidationPath);
    const snapshot = state.invalidationSnapshot;
    if (!state.entries.has(metadataPath) || snapshot?.path !== metadataPath) return false;
    const currentFrontMatter = readFrontMatter(path.resolve(state.inputRoot, metadataPath));
    return currentFrontMatter !== null && currentFrontMatter === snapshot.frontMatter;
  };
  state.wasIncrementalBuild = () => state.buildIncremental;
  state.update = (results, { incremental = false } = {}) => {
    clearTimeout(buildTimer);
    watchdog?.postMessage(0);
    active = false;
    if (startedAt) state.buildDuration = Date.now() - startedAt;
    const entries = incremental && state.hasCompletedBuild
      ? state.entries
      : new Map();
    const updatedPaths = new Set();
    for (const result of Array.isArray(results) ? results : []) {
      const inputPath = typeof result?.inputPath === "string" ? result.inputPath : "";
      if (!inputPath) continue;
      const absoluteInputPath = path.resolve(process.cwd(), inputPath);
      const relativeInputPath = path.relative(state.inputRoot, absoluteInputPath);
      if (!relativeInputPath || relativeInputPath.startsWith(".." + path.sep) || path.isAbsolute(relativeInputPath)) {
        continue;
      }
      const metadataPath = normalizeMetadataPath(relativeInputPath);
      updatedPaths.add(metadataPath);
      const url = typeof result?.url === "string"
        ? result.url
        : typeof result?.data?.page?.url === "string" ? result.data.page.url : "";
      if (!url) {
        entries.delete(metadataPath);
        continue;
      }
      entries.set(metadataPath, {
        inputPath,
        outputPath: result.outputPath || "",
        url,
      });
    }
    if (incremental && activePath && activePath !== ".") {
      const invalidatedPath = path.resolve(state.inputRoot, activePath);
      const invalidatedMetadataPath = normalizeMetadataPath(activePath);
      if (!fs.existsSync(invalidatedPath) || (entries.has(invalidatedMetadataPath) && !updatedPaths.has(invalidatedMetadataPath))) {
        entries.delete(invalidatedMetadataPath);
      }
    }
    state.entries = entries;
    state.ready = state.activeBuildGeneration >= state.invalidationGeneration;
    state.building = !state.ready;
    state.lastBuildCompletedAt = Date.now();
    state.hasCompletedBuild = true;
    if (state.ready) {
      clearTimeout(deadline);
      deadline = undefined;
      retry = 0;
      state.degraded = "";
      state.invalidationAt = 0;
      state.invalidationPath = "";
      state.invalidationSnapshot = null;
      clearRecoveryTimer();
    } else if (!state.degraded) {
      scheduleRecovery();
    }
  };
  state.invalidate = (articlePath = "") => {
    state.invalidationGeneration += 1;
    state.ready = false;
    state.building = true;
    if (!deadline && !state.degraded) {
      state.invalidationAt = Date.now();
      deadline = setTimeout(() => degrade("watch_stalled"), stallTimeout);
      deadline.unref?.();
    }
    const previousPath = state.invalidationPath;
    const absoluteArticlePath = path.resolve(state.inputRoot, articlePath);
    const relativeArticlePath = path.relative(state.inputRoot, absoluteArticlePath);
    state.invalidationPath = articlePath && relativeArticlePath && relativeArticlePath !== ".." && !relativeArticlePath.startsWith(".." + path.sep) && !path.isAbsolute(relativeArticlePath)
      ? normalizeMetadataPath(relativeArticlePath)
      : ".";
    if (previousPath && previousPath !== state.invalidationPath) multiplePaths = true;
    // Compare with the first pre-write snapshot, even across repeated edits.
    state.invalidationSnapshot ??= state.invalidationPath === "."
      ? null
      : {
        path: state.invalidationPath,
        frontMatter: readFrontMatter(path.resolve(state.inputRoot, state.invalidationPath)),
      };
    scheduleRecovery();
    return state.invalidationGeneration;
  };
  state.diagnostics = () => ({
    invalidation_generation: state.invalidationGeneration,
    active_build_generation: state.activeBuildGeneration,
    last_build_completed_at: state.lastBuildCompletedAt,
    invalidation_at: state.invalidationAt,
    degraded_reason: state.degraded,
    recovery_attempts: retry,
    build_count: state.builds,
    build_ms: state.buildDuration,
    incremental: state.buildIncremental,
  });
  state.get = (articlePath) => {
    const absoluteArticlePath = path.resolve(state.inputRoot, articlePath);
    const relativeArticlePath = path.relative(state.inputRoot, absoluteArticlePath);
    if (!relativeArticlePath || relativeArticlePath.startsWith(".." + path.sep) || path.isAbsolute(relativeArticlePath)) {
      return null;
    }
    return state.entries.get(normalizeMetadataPath(relativeArticlePath)) || null;
  };
  state.stopRecovery = () => {
    clearRecoveryTimer();
    clearTimeout(buildTimer);
    clearTimeout(deadline);
    watchdog?.postMessage(0);
  };
  return state;
}

function configureProjectDirectories(eleventyConfig, options, notify, buildState, watchRuntime) {
  if (!options.json) {
    eleventyConfig.on("eleventy.before", (event) => {
      const incremental = buildState?.shouldUseIncrementalBuild?.() ?? event?.incremental === true;
      if (event && typeof event === "object") event.incremental = incremental;
      if (!incremental) setIncrementalWatch(watchRuntime?.eleventy, false);
      buildState?.begin({ incremental });
    });
    eleventyConfig.on("eleventy.after", (event) => {
      const incremental = buildState?.wasIncrementalBuild?.() ?? event?.incremental === true;
      buildState?.update(event?.results, { incremental });
      if (!incremental) enableIncrementalWatch(watchRuntime?.eleventy);
      notify(event);
    });
  }
}

function setIncrementalWatch(eleventy, enabled) {
  if (typeof eleventy?.setIncrementalBuild !== "function") return false;
  eleventy.setIncrementalBuild(enabled);
  if (eleventy.watchManager) eleventy.watchManager.incremental = enabled;
  if (!enabled) eleventy.writer?.resetIncrementalFile?.();
  return true;
}

function enableIncrementalWatch(eleventy) {
  return setIncrementalWatch(eleventy, true);
}

function getEleventyClass() {
  const projectRequire = createRequire(path.join(process.cwd(), "package.json"));
  const loaded = projectRequire("@11ty/eleventy");
  return loaded.Eleventy || loaded.default || loaded;
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  const types = {
    ".css": "text/css; charset=utf-8",
    ".gif": "image/gif",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
  };
  return types[extension] || "application/octet-stream";
}

function findOutputFile(outputRoot, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch (_) {
    return { error: 400 };
  }
  const root = path.resolve(outputRoot);
  const relativePath = decodedPath.replace(/^[/\\]+/, "");
  const candidate = path.resolve(root, relativePath);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    return { error: 400 };
  }

  try {
    const info = fs.statSync(candidate);
    if (info.isFile()) return { filePath: candidate, redirect: null };
    if (info.isDirectory()) {
      if (!pathname.endsWith("/")) return { redirect: `${pathname}/` };
      const indexPath = path.join(candidate, "index.html");
      if (fs.existsSync(indexPath)) return { filePath: indexPath, redirect: null };
    }
  } catch (_) {
    // Continue with Eleventy’s extension and trailing-slash conventions.
  }

  const htmlPath = `${candidate}.html`;
  if (fs.existsSync(htmlPath)) return { filePath: htmlPath, redirect: null };
  const indexPath = path.join(candidate, "index.html");
  if (fs.existsSync(indexPath)) {
    return pathname.endsWith("/")
      ? { filePath: indexPath, redirect: null }
      : { redirect: `${pathname}/` };
  }
  return { error: 404 };
}

// Keep only a possible partial closing tag between chunks.
async function* injectReloadScript(source) {
  const tag = `<script src="${RELOAD_SCRIPT_PATH}"></script>`;
  let tail = "";
  let injected = false;
  for await (const chunk of source) {
    if (injected) {
      yield chunk;
      continue;
    }
    const body = tail + chunk;
    const index = body.search(/<\/(head|body)>/);
    if (index >= 0) {
      yield body.slice(0, index) + tag + body.slice(index);
      injected = true;
    } else {
      yield body.slice(0, -6);
      tail = body.slice(-6);
    }
  }
  if (!injected) yield tail + tag;
}

async function serveOutput(request, response, filePath) {
  let file;
  try {
    file = await fs.promises.open(filePath, "r");
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Missing output");
    const type = contentType(filePath);
    const html = type.startsWith("text/html");
    if (response.destroyed) return;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", type);
    if (!html) response.setHeader("Content-Length", info.size);
    if (request.method === "HEAD") return response.end();
    const source = file.createReadStream(html ? { encoding: "utf8" } : {});
    file = undefined; // pipeline owns the descriptor, including on disconnect.
    if (html) pipeline(source, injectReloadScript, response, () => {});
    else pipeline(source, response, () => {});
  } catch (_) {
    if (!response.headersSent) response.writeHead(404);
    response.end();
  } finally {
    await file?.close().catch(() => {});
  }
}

function websocketFrame(message) {
  const payload = Buffer.from(JSON.stringify(message));
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  throw new Error("Eleventy local preview reload message is too large");
}

function sendJSON(response, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "Content-Length": payload.length,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(payload);
}

function createLoopbackServer(outputRoot, buildState = { ready: true, building: false, get: () => null }) {
  const clients = new Set();
  const server = http.createServer((request, response) => {
    const requestURL = new URL(request.url || "/", "http://127.0.0.1/");
    if (requestURL.pathname === READY_PATH || requestURL.pathname === LEGACY_READY_PATH) {
      sendJSON(response, buildState.ready ? 200 : 503, {
        status: buildState.ready ? "ready" : buildState.degraded ? "degraded" : "building",
        ...buildState.diagnostics?.(),
        building: buildState.building,
      });
      return;
    }
    if (requestURL.pathname === INVALIDATE_PATH || requestURL.pathname === LEGACY_INVALIDATE_PATH) {
      if (request.method !== "POST") {
        sendJSON(response, 405, { status: "method_not_allowed" });
        return;
      }
      const generation = buildState.invalidate?.(requestURL.searchParams.get("path") || "") || 0;
      sendJSON(response, 202, { status: "invalidated", generation, ...buildState.diagnostics?.() });
      return;
    }
    if (requestURL.pathname === METADATA_PATH || requestURL.pathname === LEGACY_METADATA_PATH) {
      const articlePath = requestURL.searchParams.get("path");
      const metadata = articlePath ? buildState.get(articlePath) : null;
      if (!buildState.ready) {
        if (metadata) {
          sendJSON(response, 200, {
            status: "stale",
            fresh: false,
            ...buildState.diagnostics?.(),
            ...metadata,
          });
          return;
        }
        sendJSON(response, 503, { status: buildState.degraded ? "degraded" : "building", ...buildState.diagnostics?.() });
        return;
      }
      if (!metadata) {
        sendJSON(response, 404, { status: "not_found", ...buildState.diagnostics?.() });
        return;
      }
      sendJSON(response, 200, { status: "resolved", fresh: true, ...buildState.diagnostics?.(), ...metadata });
      return;
    }
    if (requestURL.pathname === RELOAD_SCRIPT_PATH || requestURL.pathname === LEGACY_RELOAD_SCRIPT_PATH) {
      const body = Buffer.from(RELOAD_SCRIPT);
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Content-Length": body.length });
      if (request.method !== "HEAD") response.end(body);
      else response.end();
      return;
    }

    const match = findOutputFile(outputRoot, requestURL.pathname);
    if (match.error) {
      response.writeHead(match.error, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(match.error === 404 ? "Not found" : "Invalid path");
      return;
    }
    if (match.redirect) {
      response.writeHead(301, { Location: match.redirect });
      response.end();
      return;
    }

    void serveOutput(request, response, match.filePath);
  });
  server.maxConnections = 96;
  server.setTimeout(30000);

  server.on("upgrade", (request, socket) => {
    const requestURL = new URL(request.url || "/", "http://127.0.0.1/");
    const key = request.headers["sec-websocket-key"];
    if (![RELOAD_SOCKET_PATH, LEGACY_RELOAD_SOCKET_PATH].includes(requestURL.pathname) || typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    if (clients.size >= 32) return socket.destroy();
    clients.add(socket);
    socket.setTimeout(0);
    // The reload channel is one-way. Consume close frames and reject input.
    socket.once("data", () => socket.destroy());
    socket.once("end", () => socket.destroy());
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "\r\n",
    ].join("\r\n"));
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => clients.delete(socket));
  });

  server.broadcast = (message) => {
    const frame = websocketFrame(message);
    for (const client of clients) {
      if (!client.destroyed && !client.write(frame)) client.destroy();
    }
  };

  server.clientCount = () => clients.size;
  server.closeAll = () => {
    for (const client of clients) client.destroy();
    clients.clear();
  };
  return server;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host, port: Number(port) });
  });
}

async function closeServer(server) {
  if (!server) return;
  server.closeAll();
  if (!server.listening) return;
  await new Promise((resolve) => server.close(() => resolve()));
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);
  const Eleventy = getEleventyClass();
  // A synchronous plugin can block the main thread, including its timers.
  const watchdog = options.json ? null : new (require("node:worker_threads").Worker)(
    path.join(__dirname, "eleventy-build-watchdog.cjs")
  );
  watchdog?.unref();
  const buildState = options.json ? null : createBuildState(options.input, { watchdog });
  const server = options.json ? null : createLoopbackServer(options.output, buildState);
  const watchRuntime = { eleventy: null };
  let stopping = false;
  const notify = () => server?.broadcast({ type: "eleventy.reload", ...buildState?.diagnostics?.() });
  server?.on("listening", () => {
    const timer = setInterval(() => {
      console.error(JSON.stringify({
        event: "preview_sample", pid: process.pid, clients: server.clientCount(),
        ...buildState.diagnostics(), ...process.memoryUsage(),
      }));
    }, 60000);
    timer.unref();
    server.once("close", () => clearInterval(timer));
  });
  if (server) await listen(server, options.port, options.host);
  const eleventy = new Eleventy(options.input, options.output, {
    source: "script",
    runMode: options.json ? "build" : "serve",
    quietMode: options.json,
    config: (eleventyConfig) => configureProjectDirectories(eleventyConfig, options, notify, buildState, watchRuntime),
  });
  watchRuntime.eleventy = eleventy;

  if (options.json) {
    const result = await eleventy.toJSON();
    process.stdout.write(JSON.stringify(result));
    return;
  }

  try {
    await eleventy.init();
    enableIncrementalWatch(eleventy);
    await eleventy.watch();
  } catch (error) {
    buildState?.stopRecovery?.();
    await closeServer(server);
    throw error;
  }

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await eleventy.stopWatch();
    buildState?.stopRecovery?.();
    await closeServer(server);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}

module.exports = {
  createBuildState,
  configureProjectDirectories,
  createLoopbackServer,
  enableIncrementalWatch,
  findOutputFile,
  listen,
  parseArguments,
};

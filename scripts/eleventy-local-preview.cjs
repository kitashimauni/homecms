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
const WATCH_RECOVERY_MAX_ATTEMPTS = 3;
const WATCH_RECOVERY_MAX_BACKOFF_MS = 5000;
const WATCH_GENERATION_TIMEOUT_MS = 15000;
const WATCH_STALLED_TIMEOUT_MS = 60000;
const WATCH_BUILD_TIMEOUT_MS = 120000;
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

function parsePositiveInteger(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return null;
  return Math.floor(parsed);
}

function readBuildStateOption(options, optionName, envName, fallback) {
  const fromOptions = parsePositiveInteger(options?.[optionName]);
  if (fromOptions !== null) return fromOptions;
  const fromEnvironment = parsePositiveInteger(process.env[envName]);
  if (fromEnvironment !== null) return fromEnvironment;
  return fallback;
}

function resolveBuildStateOptions(options = {}) {
  return {
    recoveryDelayMs: readBuildStateOption(options, "recoveryDelayMs", "HOMECMS_ELEVENTY_RECOVERY_DELAY_MS", WATCH_RECOVERY_DELAY_MS),
    recoveryIntervalMs: readBuildStateOption(options, "recoveryIntervalMs", "HOMECMS_ELEVENTY_RECOVERY_INTERVAL_MS", WATCH_RECOVERY_INTERVAL_MS),
    recoveryMaxAttempts: readBuildStateOption(options, "recoveryMaxAttempts", "HOMECMS_ELEVENTY_RECOVERY_MAX_ATTEMPTS", WATCH_RECOVERY_MAX_ATTEMPTS),
    recoveryMaxBackoffMs: readBuildStateOption(options, "recoveryMaxBackoffMs", "HOMECMS_ELEVENTY_RECOVERY_MAX_BACKOFF_MS", WATCH_RECOVERY_MAX_BACKOFF_MS),
    generationTimeoutMs: readBuildStateOption(options, "generationTimeoutMs", "HOMECMS_ELEVENTY_GENERATION_TIMEOUT_MS", WATCH_GENERATION_TIMEOUT_MS),
    stalledTimeoutMs: readBuildStateOption(options, "stalledTimeoutMs", "HOMECMS_ELEVENTY_STALLED_TIMEOUT_MS", WATCH_STALLED_TIMEOUT_MS),
    buildTimeoutMs: readBuildStateOption(options, "buildTimeoutMs", "HOMECMS_ELEVENTY_BUILD_TIMEOUT_MS", WATCH_BUILD_TIMEOUT_MS),
  };
}

function createBuildState(input, options = {}) {
  const config = resolveBuildStateOptions(options);
  const state = {
    inputRoot: path.resolve(process.cwd(), input),
    ready: false,
    building: true,
    degraded: false,
    degradedReason: "",
    degradedAt: 0,
    entries: new Map(),
    invalidationGeneration: 0,
    activeBuildGeneration: 0,
    invalidationAt: 0,
    invalidationPath: "",
    needsFullBuild: false,
    pendingInvalidations: new Map(),
    pendingRootGeneration: 0,
    lastBuildCompletedAt: 0,
    lastBuildStartedAt: 0,
    lastBuildFinishedAt: 0,
    lastBuildFailedAt: 0,
    lastBuildTimedOutAt: 0,
    lastBuildDurationMs: 0,
    lastBuildTrigger: "",
    lastBuildOutcome: "",
    lastBuildFailureReason: "",
    buildCount: 0,
    buildSequence: 0,
    activeBuild: null,
    buildTimer: null,
    hasCompletedBuild: false,
    buildIncremental: false,
    recoveryTimer: null,
    recoveryAttempts: 0,
    recoveryEpisodeStartedAt: 0,
    recoveryDeadlineAt: 0,
    stalledDeadlineAt: 0,
    generationDeadlineAt: 0,
    lastRecoveryAttemptAt: 0,
    lastRecoveryError: "",
    replayChange: null,
    watchAttemptPending: false,
    watchAttemptStartedAt: 0,
  };
  const clearRecoveryTimer = () => {
    if (state.recoveryTimer !== null) {
      clearTimeout(state.recoveryTimer);
      state.recoveryTimer = null;
    }
  };
  const clearBuildTimer = () => {
    if (state.activeBuild) options.watchdog?.postMessage(0);
    if (state.buildTimer !== null) {
      clearTimeout(state.buildTimer);
      state.buildTimer = null;
    }
  };
  const clearTimers = () => {
    clearRecoveryTimer();
    clearBuildTimer();
  };
  const clearDegraded = () => {
    state.degraded = false;
    state.degradedReason = "";
    state.degradedAt = 0;
  };
  const markDegraded = (reason) => {
    clearRecoveryTimer();
    state.ready = false;
    state.building = false;
    state.degraded = true;
    state.degradedReason = reason;
    state.degradedAt = Date.now();
  };
  const resetRecoveryEpisode = (now) => {
    clearRecoveryTimer();
    state.recoveryAttempts = 0;
    state.lastRecoveryAttemptAt = 0;
    state.lastRecoveryError = "";
    state.recoveryEpisodeStartedAt = now;
    state.stalledDeadlineAt = now + config.stalledTimeoutMs;
    state.generationDeadlineAt = now + config.generationTimeoutMs;
    state.recoveryDeadlineAt = Math.min(
      state.generationDeadlineAt,
      state.stalledDeadlineAt,
    );
  };
  const scheduleRecoveryTimer = (delay) => {
    if (state.recoveryTimer !== null) return;
    let effectiveDelay = delay;
    if (state.recoveryDeadlineAt > 0) {
      const remaining = state.recoveryDeadlineAt - Date.now();
      if (remaining <= 0) {
        effectiveDelay = 0;
      } else if (delay >= remaining) {
        // Land just after the deadline so timer-wheel rounding cannot trigger
        // one extra notification right at the boundary.
        effectiveDelay = remaining + 2;
      }
    }
    state.recoveryTimer = setTimeout(recover, effectiveDelay);
    state.recoveryTimer.unref?.();
  };
  const recover = () => {
    state.recoveryTimer = null;
    if (state.ready || state.degraded) return;
    // A running build already covers the current generation; its timeout
    // handles hangs and update() resumes recovery if newer work is pending.
    if (state.activeBuild) return;
    if (!state.invalidationPath) return;
    const current = Date.now();
    const effectiveDeadline = state.recoveryDeadlineAt
      || Math.min(
        state.generationDeadlineAt > 0 ? state.generationDeadlineAt : state.stalledDeadlineAt,
        state.stalledDeadlineAt > 0 ? state.stalledDeadlineAt : state.generationDeadlineAt,
      );
    if (effectiveDeadline > 0 && current >= effectiveDeadline) {
      const stalledExpired = state.stalledDeadlineAt > 0 && current >= state.stalledDeadlineAt
        && state.stalledDeadlineAt <= (state.generationDeadlineAt || state.stalledDeadlineAt);
      markDegraded(stalledExpired ? "stalled_timeout" : "generation_timeout");
      return;
    }
    if (state.recoveryAttempts >= config.recoveryMaxAttempts) {
      markDegraded("watch_recovery_exhausted");
      return;
    }
    state.recoveryAttempts += 1;
    state.lastRecoveryAttemptAt = current;
    state.lastRecoveryError = "";
    try {
      const inputRoot = path.resolve(state.inputRoot);
      let recoveryPath = path.resolve(inputRoot, state.invalidationPath);
      const relativePath = path.relative(inputRoot, recoveryPath);
      if (relativePath.startsWith(".." + path.sep) || path.isAbsolute(relativePath)) return;
      // Touching a directory does not produce a file change in Eleventy.
      // Replay the same event as the unlink hook when a post-delete
      // invalidation arrives after the watcher already consumed the unlink.
      if (state.replayChange && relativePath && !fs.existsSync(recoveryPath)) {
        state.replayChange(normalizeMetadataPath(path.relative(process.cwd(), recoveryPath)));
      } else {
        // Fallback for projects without an accessible watcher.
        while (!fs.existsSync(recoveryPath) && recoveryPath !== inputRoot) {
          recoveryPath = path.dirname(recoveryPath);
        }
        fs.utimesSync(recoveryPath, new Date(), new Date());
      }
    } catch (error) {
      // The update may still be writing the file. Continue within the bounded
      // recovery budget and surface the last error in diagnostics.
      state.lastRecoveryError = String(error?.message || error).slice(0, 200);
    }
    const backoff = Math.min(
      config.recoveryIntervalMs * (2 ** Math.max(0, state.recoveryAttempts - 1)),
      config.recoveryMaxBackoffMs,
    );
    scheduleRecoveryTimer(backoff);
  };
  const scheduleBuildTimeout = (buildSequence) => {
    options.watchdog?.postMessage(config.buildTimeoutMs);
    state.buildTimer = setTimeout(() => {
      state.buildTimer = null;
      if (!state.activeBuild || state.activeBuild.sequence !== buildSequence) return;
      const current = Date.now();
      state.activeBuild.timedOut = true;
      state.lastBuildOutcome = "timeout";
      state.lastBuildFailureReason = "build_timeout";
      state.lastBuildTimedOutAt = current;
      state.lastBuildFinishedAt = current;
      state.lastBuildDurationMs = current - state.activeBuild.startedAt;
      markDegraded("build_timeout");
    }, config.buildTimeoutMs);
    state.buildTimer.unref?.();
  };
  const failWatchAttempt = (reason) => {
    const current = Date.now();
    clearTimers();
    const active = state.activeBuild;
    if (active) {
      state.lastBuildDurationMs = current - active.startedAt;
    } else if (state.watchAttemptStartedAt > 0) {
      state.lastBuildDurationMs = current - state.watchAttemptStartedAt;
    }
    state.activeBuild = null;
    state.watchAttemptPending = false;
    state.watchAttemptStartedAt = 0;
    state.needsFullBuild = true;
    state.lastBuildOutcome = "failed";
    state.lastBuildFailureReason = reason;
    state.lastBuildFailedAt = current;
    state.lastBuildFinishedAt = current;
    markDegraded(reason);
  };
  state.begin = ({ incremental = false, trigger = "" } = {}) => {
    clearRecoveryTimer();
    clearBuildTimer();
    const current = Date.now();
    const buildTrigger = trigger || (state.watchAttemptPending ? "watch" : state.hasCompletedBuild ? "watch" : "initial");
    const sequence = state.buildSequence + 1;
    state.buildSequence = sequence;
    state.activeBuild = {
      sequence,
      startedAt: current,
      trigger: buildTrigger,
      incremental: !!incremental,
      timedOut: false,
    };
    state.activeBuildGeneration = state.invalidationGeneration;
    state.ready = false;
    clearDegraded();
    state.building = true;
    state.buildIncremental = incremental;
    state.lastBuildStartedAt = current;
    state.lastBuildTrigger = buildTrigger;
    state.lastBuildOutcome = "running";
    state.lastBuildFailureReason = "";
    state.buildCount += 1;
    state.recoveryAttempts = 0;
    state.lastRecoveryAttemptAt = 0;
    state.lastRecoveryError = "";
    state.recoveryEpisodeStartedAt = 0;
    state.stalledDeadlineAt = 0;
    state.generationDeadlineAt = 0;
    state.recoveryDeadlineAt = 0;
    scheduleBuildTimeout(sequence);
  };
  state.beforeWatch = () => {
    if (state.watchAttemptPending) {
      failWatchAttempt("build_failed");
    }
    state.watchAttemptPending = true;
    state.watchAttemptStartedAt = Date.now();
  };
  state.afterWatch = () => {
    if (state.watchAttemptPending) {
      failWatchAttempt("build_failed");
    }
    state.watchAttemptPending = false;
    state.watchAttemptStartedAt = 0;
  };
  state.shouldUseIncrementalBuild = () => {
    if (!state.hasCompletedBuild || state.needsFullBuild || state.pendingRootGeneration ||
        state.pendingInvalidations.size !== 1) return false;
    const [metadataPath, pending] = state.pendingInvalidations.entries().next().value;
    if (!state.entries.has(metadataPath)) return false;
    const current = readFrontMatter(path.resolve(state.inputRoot, metadataPath));
    return current !== null && current === pending.frontMatter;
  };
  state.wasIncrementalBuild = () => state.buildIncremental;
  state.update = (results, { incremental = false } = {}) => {
    const current = Date.now();
    clearBuildTimer();
    const active = state.activeBuild;
    state.activeBuild = null;
    state.watchAttemptPending = false;
    state.watchAttemptStartedAt = 0;
    state.lastBuildOutcome = "success";
    state.lastBuildFailureReason = "";
    state.lastBuildFinishedAt = current;
    if (active) {
      state.lastBuildDurationMs = current - active.startedAt;
    }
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
    if (!incremental) state.needsFullBuild = false;
    for (const [metadataPath, pending] of state.pendingInvalidations) {
      if (pending.generation > state.activeBuildGeneration) continue;
      if (incremental) {
        if (!fs.existsSync(path.resolve(state.inputRoot, metadataPath))) {
          entries.delete(metadataPath);
        } else if (!updatedPaths.has(metadataPath)) {
          // Absence from a partial result is not proof of deletion. Keep
          // the last URL stale until an authoritative full build runs.
          state.needsFullBuild = true;
          state.invalidationPath = metadataPath;
          continue;
        }
      }
      state.pendingInvalidations.delete(metadataPath);
    }
    if (state.pendingRootGeneration > 0 && state.pendingRootGeneration <= state.activeBuildGeneration && !incremental) {
      state.pendingRootGeneration = 0;
    }
    state.entries = entries;
    const hasPendingInvalidation = state.pendingInvalidations.size > 0 || state.pendingRootGeneration > 0;
    state.ready = state.activeBuildGeneration >= state.invalidationGeneration && !hasPendingInvalidation;
    state.building = !state.ready;
    state.lastBuildCompletedAt = current;
    state.hasCompletedBuild = true;
    if (state.ready) {
      clearDegraded();
      state.invalidationAt = 0;
      state.invalidationPath = "";
      state.pendingInvalidations.clear();
      state.pendingRootGeneration = 0;
      state.recoveryAttempts = 0;
      state.lastRecoveryAttemptAt = 0;
      state.lastRecoveryError = "";
      state.recoveryEpisodeStartedAt = 0;
      state.stalledDeadlineAt = 0;
      state.generationDeadlineAt = 0;
      state.recoveryDeadlineAt = 0;
      clearRecoveryTimer();
    } else {
      clearDegraded();
      state.building = true;
      if (state.recoveryEpisodeStartedAt === 0) {
        resetRecoveryEpisode(current);
      } else {
        state.generationDeadlineAt = Math.min(
          state.generationDeadlineAt || current + config.generationTimeoutMs,
          state.stalledDeadlineAt,
        );
        state.recoveryDeadlineAt = Math.min(state.generationDeadlineAt, state.stalledDeadlineAt);
      }
      if (!state.activeBuild && state.recoveryTimer === null) {
        scheduleRecoveryTimer(config.recoveryDelayMs);
      }
    }
  };
  state.invalidate = (articlePath = "") => {
    const current = Date.now();
    const wasReady = state.ready;
    state.invalidationGeneration += 1;
    state.ready = false;
    state.invalidationAt = current;
    const absoluteArticlePath = path.resolve(state.inputRoot, articlePath);
    const relativeArticlePath = path.relative(state.inputRoot, absoluteArticlePath);
    state.invalidationPath = articlePath && relativeArticlePath && relativeArticlePath !== ".." && !relativeArticlePath.startsWith(".." + path.sep) && !path.isAbsolute(relativeArticlePath)
      ? normalizeMetadataPath(relativeArticlePath)
      : ".";
    if (state.invalidationPath === ".") {
      state.pendingRootGeneration = state.invalidationGeneration;
    } else {
      const pending = state.pendingInvalidations.get(state.invalidationPath);
      // The first write during an active build belongs to the next batch.
      // Within that batch keep the original baseline, including null.
      const covered = state.activeBuild && pending && pending.generation <= state.activeBuildGeneration;
      state.pendingInvalidations.set(state.invalidationPath, {
        generation: state.invalidationGeneration,
        frontMatter: pending && !covered
          ? pending.frontMatter
          : readFrontMatter(absoluteArticlePath),
      });
    }
    // Degraded is sticky until a build starts/succeeds. New edits still update
    // pending content, and their filesystem event can start a fresh build, but
    // continuous invalidations cannot restart recovery indefinitely.
    if (state.degraded) {
      state.building = false;
      return state.invalidationGeneration;
    }
    state.building = true;
    if (wasReady || state.recoveryEpisodeStartedAt === 0) {
      resetRecoveryEpisode(current);
    } else {
      state.generationDeadlineAt = current + config.generationTimeoutMs;
      state.recoveryDeadlineAt = Math.min(
        state.generationDeadlineAt,
        state.stalledDeadlineAt > 0 ? state.stalledDeadlineAt : current + config.stalledTimeoutMs,
      );
    }
    // Continuous invalidations keep the latest pending path but must not
    // postpone the first recovery attempt or extend the overall stalled limit.
    if (!state.activeBuild && state.recoveryTimer === null) {
      scheduleRecoveryTimer(config.recoveryDelayMs);
    }
    return state.invalidationGeneration;
  };
  state.status = () => (state.ready ? "ready" : state.degraded ? "degraded" : "building");
  state.diagnostics = () => ({
    invalidation_generation: state.invalidationGeneration,
    active_build_generation: state.activeBuildGeneration,
    last_build_completed_at: state.lastBuildCompletedAt,
    invalidation_at: state.invalidationAt,
    degraded: state.degraded,
    degraded_reason: state.degradedReason,
    degraded_at: state.degradedAt,
    build_in_progress: state.activeBuild !== null && !state.activeBuild.timedOut,
    build_timed_out: state.activeBuild?.timedOut === true,
    build_trigger: state.lastBuildTrigger,
    build_incremental: state.buildIncremental,
    build_count: state.buildCount,
    build_started_at: state.lastBuildStartedAt,
    build_finished_at: state.lastBuildFinishedAt,
    build_duration_ms: state.lastBuildDurationMs,
    last_build_outcome: state.lastBuildOutcome,
    last_build_failure_reason: state.lastBuildFailureReason,
    last_build_failed_at: state.lastBuildFailedAt,
    last_build_timed_out_at: state.lastBuildTimedOutAt,
    pending_generation: state.ready ? 0 : state.invalidationGeneration,
    pending_invalidation_count: state.pendingInvalidations.size + (state.pendingRootGeneration > 0 ? 1 : 0),
    recovery_attempts: state.recoveryAttempts,
    recovery_max_attempts: config.recoveryMaxAttempts,
    recovery_scheduled: state.recoveryTimer !== null,
    last_recovery_attempt_at: state.lastRecoveryAttemptAt,
    last_recovery_error: state.lastRecoveryError,
    recovery_deadline_at: state.recoveryDeadlineAt,
    stalled_deadline_at: state.stalledDeadlineAt,
    build_timeout_ms: config.buildTimeoutMs,
  });
  state.get = (articlePath) => {
    const absoluteArticlePath = path.resolve(state.inputRoot, articlePath);
    const relativeArticlePath = path.relative(state.inputRoot, absoluteArticlePath);
    if (!relativeArticlePath || relativeArticlePath.startsWith(".." + path.sep) || path.isAbsolute(relativeArticlePath)) {
      return null;
    }
    return state.entries.get(normalizeMetadataPath(relativeArticlePath)) || null;
  };
  state.stopRecovery = clearTimers;
  return state;
}

function resetEleventyFileSystemSearch(eleventy) {
  const search = eleventy?.fileSystemSearch;
  if (!search) return false;
  // Eleventy caches glob results across rebuilds. Watcher add/delete updates
  // can be missed on some platforms/paths, so full builds re-scan the project.
  if (search.inputs && typeof search.inputs === "object") search.inputs = {};
  if (search.outputs && typeof search.outputs === "object") search.outputs = {};
  if (search.promises && typeof search.promises === "object") search.promises = {};
  return true;
}

function configureProjectDirectories(eleventyConfig, options, notify, buildState, watchRuntime) {
  if (!options.json) {
    eleventyConfig.on("eleventy.beforeWatch", () => {
      buildState?.beforeWatch?.();
    });
    eleventyConfig.on("eleventy.before", (event) => {
      const incremental = buildState?.shouldUseIncrementalBuild?.() ?? event?.incremental === true;
      if (event && typeof event === "object") event.incremental = incremental;
      if (!incremental) {
        setIncrementalWatch(watchRuntime?.eleventy, false);
        resetEleventyFileSystemSearch(watchRuntime?.eleventy);
      }
      buildState?.begin({ incremental });
    });
    eleventyConfig.on("eleventy.after", (event) => {
      const incremental = buildState?.wasIncrementalBuild?.() ?? event?.incremental === true;
      buildState?.update(event?.results, { incremental });
      if (!incremental) enableIncrementalWatch(watchRuntime?.eleventy);
      notify(event);
    });
    eleventyConfig.on("eleventy.afterwatch", () => {
      buildState?.afterWatch?.();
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

// Search only for ASCII tags. Keep bytes intact even when UTF-8 code
// points straddle either the file chunk boundary or the six-byte overlap.
async function* injectReloadScript(source) {
  const tag = Buffer.from(`<script src="${RELOAD_SCRIPT_PATH}"></script>`);
  let tail = Buffer.alloc(0);
  let injected = false;
  for await (const chunk of source) {
    if (injected) {
      yield chunk;
      continue;
    }
    const body = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    const head = body.indexOf("</head>");
    const end = body.indexOf("</body>");
    const index = head < 0 ? end : end < 0 ? head : Math.min(head, end);
    if (index >= 0) {
      yield body.subarray(0, index);
      yield tag;
      yield body.subarray(index);
      injected = true;
    } else {
      yield body.subarray(0, -6);
      tail = Buffer.from(body.subarray(-6));
    }
  }
  if (!injected) {
    yield tail;
    yield tag;
  }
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
    const source = file.createReadStream();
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
      const status = buildState.status?.() || (buildState.ready ? "ready" : buildState.building ? "building" : "degraded");
      sendJSON(response, buildState.ready ? 200 : 503, {
        status,
        building: buildState.building,
        ...buildState.diagnostics?.(),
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
            ...buildState.diagnostics?.(),
            status: "stale",
            fresh: false,
            ...metadata,
          });
          return;
        }
        sendJSON(response, 503, {
          ...buildState.diagnostics?.(),
          status: buildState.status?.() || "building",
        });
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
  const buildState = options.json ? null : createBuildState(options.input, { ...options, watchdog });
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
    const watcher = eleventy.watcher;
    if (watcher && typeof watcher.on === "function" && typeof watcher.emit === "function") {
      // Eleventy 3.1 handles add/change through watchRun but only deletes from
      // its search cache on unlink. Schedule the same rebuild for deletions so
      // removed articles/assets leave the preview output and metadata map.
      buildState.replayChange = (changedPath) => {
        if (!stopping) watcher.emit("change", changedPath);
      };
      watcher.on("unlink", buildState.replayChange);
    }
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

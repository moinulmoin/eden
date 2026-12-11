import childProcess from "node:child_process";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";
import { promisify } from "node:util";
import { fileURLToPath, URL } from "node:url";
import { control, normalizedEvidence } from "./transaction-control.mjs";

const state = process.env.EDEN_TRANSACTION_CONTROL ? control(process.env.EDEN_TRANSACTION_CONTROL) : undefined;
if (state) {
  function pathName(path) {
    return normalizedEvidence(path instanceof URL ? fileURLToPath(path) : path);
  }
  function inject(point, when) {
    const fault = state.claim(point, when);
    if (!fault) return;
    if (fault.action === "crash") process.kill(process.pid, "SIGKILL");
    throw Object.assign(new Error("Injected validation file operation refusal."), { code: "EIO" });
  }
  function wrap(operation, identify = (args) => pathName(args[0])) {
    const original = fs[operation];
    fs[operation] = async (...args) => {
      const name = identify(args);
      if (!name) return original(...args);
      const point = state.before(`file:${operation}:${name}`, { stepClass: "record-write" });
      inject(point, "before");
      const result = await original(...args);
      state.after(point);
      inject(point, "after");
      return result;
    };
  }
  for (const operation of ["writeFile", "unlink", "rm"]) wrap(operation);
  wrap("rename", (args) => pathName(args[1]) ?? pathName(args[0]));
  const originalOpen = fs.open;
  fs.open = async (...args) => {
    const handle = await originalOpen(...args);
    const name = pathName(args[0]);
    if (name) {
      const writable = typeof args[1] === "number" ? (args[1] & (constants.O_WRONLY | constants.O_RDWR)) !== 0 : /[wa+]/u.test(args[1]);
      for (const operation of writable ? ["writeFile", "sync"] : ["sync"]) {
        const original = handle[operation].bind(handle);
        handle[operation] = async (...values) => {
          const point = state.before(`file:${operation}:${name}`, { stepClass: operation === "sync" ? "incidental" : "record-write" });
          inject(point, "before");
          const result = await original(...values);
          state.after(point);
          inject(point, "after");
          return result;
        };
      }
    }
    return handle;
  };
  // Every command the proxy records as a mutation changes an engine object. Crash-point selection uses a narrower verb list.
  const objectVerbs = ["create", "run", "start", "stop", "kill", "restart", "rename", "rm", "connect", "disconnect", "build", "tag", "update", "pause", "unpause"];
  function dockerClass(raw) {
    const args = raw[0] === "--host" ? raw.slice(2) : raw;
    const [command, verb] = args;
    // An exec never changes an engine object: only the broker's admin commands write the ledger.
    if (command === "exec") {
      const admin = args.findIndex((value) => value.endsWith("/admin.mjs"));
      return admin >= 0 && !["status", "disk", "version"].includes(args[admin + 1]) ? "record-write" : "incidental";
    }
    if (objectVerbs.includes(command) || ["container", "network", "volume", "image", "buildx"].includes(command) && objectVerbs.includes(verb)) return "engine-mutation";
    if (["inspect", "info", "wait", "ps", "logs", "version", "context"].includes(command) || verb === "inspect" || verb === "ls") return "read";
    return "unclassified";
  }
  function stepClass(args) {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const frames = new Error().stack.split("\n").slice(1);
    Error.stackTraceLimit = limit;
    for (const frame of frames) {
      if (/[/\\]eve-docker-postgres\.js:/u.test(frame)) return "incidental";
      if (/[/\\]eve-runtime-image\.js:/u.test(frame)) return dockerClass(args) === "unclassified" && args.includes("exec") ? "incidental" : dockerClass(args);
      if (/[/\\](?:eve-docker-sandbox-exec|eve-packaging)\.js:/u.test(frame)) return dockerClass(args);
      if (!/[/\\]eve-docker-engine\.js:/u.test(frame)) continue;
      const name = /^\s*at (?:async )?(?:Object\.)?([\w$]+) /u.exec(frame)?.[1];
      if (name === "command") continue;
      if (name === "mutate") return dockerClass(args) === "read" ? "unclassified" : dockerClass(args);
      if (["read", "inspect", "engineInfo", "selectDockerEngine"].includes(name)) return "read";
      return "unclassified";
    }
    return "unclassified";
  }
  const classified = (file, args, options) => file === "docker"
    ? { ...options, env: { ...(options?.env ?? process.env), EDEN_TRANSACTION_STEP_CLASS: stepClass(args ?? []) } } : options;
  const originalExecFile = childProcess.execFile, originalSpawn = childProcess.spawn;
  const execFile = function (file, args, options, callback) {
    return typeof options === "function" || options === undefined
      ? originalExecFile.call(this, file, args, classified(file, args, {}), options)
      : originalExecFile.call(this, file, args, classified(file, args, options), callback);
  };
  execFile[promisify.custom] = (file, args, options) => originalExecFile[promisify.custom](file, args, classified(file, args, options ?? {}));
  childProcess.execFile = execFile;
  childProcess.spawn = function (file, args, options) { return originalSpawn.call(this, file, args, classified(file, args, options ?? {})); };
  syncBuiltinESMExports();
}

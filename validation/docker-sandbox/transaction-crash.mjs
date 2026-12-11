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
      const point = state.before(`file:${operation}:${name}`, { stepClass: "mutation" });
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
          const point = state.before(`file:${operation}:${name}`, { stepClass: "mutation" });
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
  function stepClass() {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const frames = new Error().stack.split("\n").slice(1);
    Error.stackTraceLimit = limit;
    for (const frame of frames) {
      if (/[/\\]eve-docker-sandbox-exec\.js:/u.test(frame) || /[/\\]eve-docker-postgres\.js:/u.test(frame)) return "mutation";
      if (!/[/\\]eve-docker-engine\.js:/u.test(frame)) continue;
      const name = /^\s*at (?:async )?(?:Object\.)?([\w$]+) /u.exec(frame)?.[1];
      if (name === "command") continue;
      if (name === "mutate") return "mutation";
      if (["read", "inspect", "engineInfo", "selectDockerEngine"].includes(name)) return "read";
      return "unclassified";
    }
    return "unclassified";
  }
  const classified = (file, options) => file === "docker"
    ? { ...options, env: { ...(options?.env ?? process.env), EDEN_TRANSACTION_STEP_CLASS: stepClass() } } : options;
  const originalExecFile = childProcess.execFile, originalSpawn = childProcess.spawn;
  const execFile = function (file, args, options, callback) {
    return typeof options === "function" || options === undefined
      ? originalExecFile.call(this, file, args, classified(file, {}), options)
      : originalExecFile.call(this, file, args, classified(file, options), callback);
  };
  execFile[promisify.custom] = (file, args, options) => originalExecFile[promisify.custom](file, args, classified(file, options ?? {}));
  childProcess.execFile = execFile;
  childProcess.spawn = function (file, args, options) { return originalSpawn.call(this, file, args, classified(file, options ?? {})); };
  syncBuiltinESMExports();
}

import fs from "node:fs/promises";
import { constants } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";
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
      const point = state.before(`file:${operation}:${name}`);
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
          const point = state.before(`file:${operation}:${name}`);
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
  syncBuiltinESMExports();
}

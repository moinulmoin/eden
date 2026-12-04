import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

import { BODY_LIMIT, CALL_ENV, COMMAND_MS, HOME, INPUT_LIMIT, RELAY_RESULT, RELAY_START_MS, parseJson, readBytes } from "./protocol.mjs";
import { directory, workspaceOperation } from "./workspace.mjs";

async function emit(event) {
  if (!process.stdout.write(`${JSON.stringify(event)}\n`)) await once(process.stdout, "drain");
}

async function command(cwd, script, entries, useStdin) {
  const path = await directory(cwd);
  const timer = setTimeout(() => process.kill(1, "SIGUSR1"), COMMAND_MS).unref();
  try {
    const { PATH, LANG, TERM, TMPDIR, HTTPS_PROXY, https_proxy } = process.env;
    const child = spawn("/bin/bash", ["-lc", script], {
      cwd: `/proc/${process.pid}/fd/${path.fd}`,
      env: {
        ...Object.fromEntries(entries.filter(([key]) => !/^(?:https?_proxy|all_proxy|no_proxy)$/iu.test(key))),
        HOME, PATH, LANG, TERM, TMPDIR, HTTPS_PROXY, https_proxy,
      },
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    closed.catch(() => {});
    const ready = once(child, "spawn");
    if (useStdin) {
      child.stdin.on("error", () => {});
      process.stdin.pipe(child.stdin);
    }
    await ready;
    await emit({ type: "started" });
    const output = async (stream, type) => {
      for await (const data of stream) {
        for (let i = 0; i < data.length; i += INPUT_LIMIT) {
          await emit({ type, data: data.subarray(i, i + INPUT_LIMIT).toString("base64") });
        }
      }
    };
    const [[exitCode, signal]] = await Promise.all([
      closed, output(child.stdout, "stdout"), output(child.stderr, "stderr"),
    ]);
    if (useStdin) {
      process.stdin.unpipe(child.stdin);
      process.stdin.pause();
      process.stdin.destroy();
    }
    await emit({ type: "exit", exitCode: exitCode ?? (128 + constants.signals[signal]) });
  } finally {
    clearTimeout(timer);
    await path.close();
  }
}

try {
  if (process.argv[2] === "files") {
    await emit(await workspaceOperation(parseJson(await readBytes(process.stdin, BODY_LIMIT))));
  } else if (process.argv[2] === "relay-ready") {
    const deadline = performance.now() + RELAY_START_MS + 1000;
    while (performance.now() < deadline) {
      const result = await readFile(RELAY_RESULT, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (result === "ready" || result === "unavailable") {
        await emit({ ready: result === "ready" });
        break;
      }
      if (result !== undefined) throw new Error("Invalid relay readiness response");
      await delay(100);
    }
  } else if (process.argv[2] === "command") {
    const values = Buffer.from(process.env[CALL_ENV], "base64").toString("utf8").split("\0");
    delete process.env[CALL_ENV];
    const entries = [];
    for (let i = 0; i + 1 < values.length; i += 2) entries.push([values[i], values[i + 1]]);
    await command(process.argv[3], process.argv[4], entries, process.argv[5] === "stdin");
  } else {
    process.exitCode = 1;
  }
} catch {
  process.exitCode = 1;
}

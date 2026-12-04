import { execFile } from "node:child_process";
import { rename, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { RELAY_RESULT, RELAY_START_MS } from "./protocol.mjs";

const entry = fileURLToPath(new URL("./relay.mjs", import.meta.url));
const deadline = performance.now() + RELAY_START_MS;
async function record(value) {
  const pending = `${RELAY_RESULT}.pending`;
  await writeFile(pending, value, { flag: "wx", mode: 0o600 });
  await rename(pending, RELAY_RESULT);
}
let backoff = 125;
let ready = false;
while (performance.now() < deadline) {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const relay = execFile(process.execPath, [entry], { maxBuffer: 1024 }, (error, stdout, stderr) => {
    let retry = false;
    if (error?.code === 1 && stdout === "") {
      try {
        retry = JSON.parse(stderr)?.code === "EVE_DOCKER_SANDBOX_EGRESS_RELAY_START";
      } catch {
        retry = false;
      }
    }
    started.resolve(retry ? "retry" : "unavailable");
    closed.resolve();
  });
  let output = "";
  relay.stdout.on("data", (chunk) => {
    output += chunk;
    if (output === "ready\n") started.resolve("ready");
  });
  const timer = setTimeout(() => relay.kill("SIGKILL"), Math.min(2500, Math.max(0, deadline - performance.now())));
  const state = await started.promise;
  clearTimeout(timer);
  if (state === "ready") {
    ready = true;
    await record("ready");
    process.stdout.write("ready\n");
    await closed.promise;
    break;
  }
  if (state !== "retry") break;
  await delay(Math.min(backoff, Math.max(0, deadline - performance.now())));
  backoff = Math.min(backoff * 2, 2500);
}
if (!ready) {
  await record("unavailable");
  await delay(20 * 60_000);
}

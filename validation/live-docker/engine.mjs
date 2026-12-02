/* global Buffer */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export const marker = "io.eden.validation.run";
const selectors = {
  container: ["container", "ls", "--all", "--quiet", "--no-trunc"],
  volume: ["volume", "ls", "--quiet"],
  network: ["network", "ls", "--quiet", "--no-trunc"],
  image: ["image", "ls", "--all", "--quiet", "--no-trunc"],
};

export function run(file, args, { cwd, env, timeout = 1_200_000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, timeout, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (exit, signal) => resolve({
      exit, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
    }));
    if (input !== undefined) {
      child.stdin.on("error", reject);
      child.stdin.end(input);
    }
  });
}

export function engine(env) {
  const path = spawnSync("sh", ["-c", "command -v docker"], { env, encoding: "utf8" });
  assert.equal(path.status, 0, "Docker CLI is required.");
  const executable = path.stdout.trim();
  const docker = async (args, options) => {
    const result = await run(executable, args, { env, timeout: 60_000, ...options });
    assert(result.exit === 0, `Docker ${args.slice(0, 2).join(" ")} failed; check the local engine.`);
    return result.stdout.trim();
  };
  const list = async (kind, filters = []) => new Set((await docker([
    ...selectors[kind], ...filters.flatMap((filter) => ["--filter", filter]),
  ])).split("\n").filter(Boolean));
  return {
    executable, docker, list,
    async inspect(kind, id) {
      const [result] = JSON.parse(await docker([kind, "inspect", id]));
      return result;
    },
    async absent(resources, names = {}) {
      for (const [kind, ids] of Object.entries(resources)) {
        const live = await list(kind);
        assert(ids.every((id) => !live.has(id)), `A destroyed Docker ${kind} still exists.`);
      }
      for (const [kind, ids] of Object.entries(names)) {
        const format = kind === "container" ? "{{.Names}}" : "{{.Name}}";
        const live = new Set((await docker([
          kind, "ls", ...(kind === "container" ? ["--all"] : []), "--format", format,
        ])).split("\n"));
        assert([...ids].every((id) => !live.has(id)), `A destroyed Docker ${kind} name still exists.`);
      }
    },
  };
}

export async function withRetry(probe, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await probe();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    await delay(500);
  }
}

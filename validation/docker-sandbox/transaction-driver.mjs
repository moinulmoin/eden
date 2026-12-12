import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { control } from "./transaction-control.mjs";
import { failureCategory } from "./transaction-fixture.mjs";

export function driverArguments(args) {
  const [command, ...options] = args;
  assert.ok(["preflight", "deploy", "destroy"].includes(command), "Use preflight, deploy, or destroy.");
  const selected = { command, environment: "preview", validationMode: "real" };
  const seen = new Set();
  const names = { "--project": "project", "--environment": "environment", "--name": "name", "--env-file": "envFile", "--dist": "dist", "--validation-mode": "validationMode" };
  for (let index = 0; index < options.length; index += 2) {
    const key = names[options[index]];
    assert.ok(key && options[index + 1] && !options[index + 1].startsWith("--"), "Use only the documented validation driver selectors.");
    assert.ok(!seen.has(key), "Do not repeat a validation selector.");
    seen.add(key);
    selected[key] = options[index + 1];
  }
  assert.ok(selected.project && selected.name, "Pass --project and --name.");
  assert.ok(["real", "legacy"].includes(selected.validationMode), "Use real or legacy for the validation mode.");
  selected.project = resolve(selected.project);
  return selected;
}

export async function runDriver(args) {
  const selected = driverArguments(args);
  const defaultDist = fileURLToPath(new URL("../../packages/cli/dist/", import.meta.url));
  const dist = resolve(selected.dist ?? defaultDist);
  const metadata = JSON.parse(await readFile(join(dist, "../package.json"), "utf8"));
  assert.equal(metadata.name, "@moinulmoin/eden");
  const { parseEveArguments } = await import(pathToFileURL(join(dist, "eve.js")).href);
  const { runEveDockerCommand } = await import(pathToFileURL(join(dist, "eve-docker-command.js")).href);
  const invocation = parseEveArguments([selected.command, "--target", "docker", "--project", selected.project,
    "--env", selected.environment, "--name", selected.name, "--json", ...(selected.envFile ? ["--env-file", resolve(selected.envFile)] : [])]);
  const stdout = (line) => process.stdout.write(line + "\n"), stderr = (line) => process.stderr.write(line + "\n");
  const { error } = selected.validationMode === "legacy"
    ? await runEveDockerCommand(invocation, selected.project, stdout, stderr)
    : await runEveDockerCommand(invocation, selected.project, stdout, stderr,
      { sandboxPolicy: { target: "docker", dockerProviderVersion: metadata.version } });
  if (error !== undefined && process.env.EDEN_TRANSACTION_CONTROL) {
    control(process.env.EDEN_TRANSACTION_CONTROL).record({ event: "driver-failure", category: failureCategory(error.message),
      sites: driverSites(error.stack) });
  }
  process.exitCode = error === undefined ? 0 : 1;
}

export function driverSites(stack) {
  return [...new Set(typeof stack === "string" ? stack.match(/\beve-[a-z-]+\.js:\d+:\d+/gu) ?? [] : [])].slice(0, 5);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runDriver(process.argv.slice(2));

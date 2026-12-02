/* global AbortSignal, console, fetch, process, URL */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { engine, marker, run, withRetry } from "./engine.mjs";
import { assertCleanImage, assertCleanRecords, assertNoSecrets, readReceipts, watchDockerArgv } from "./secrets.mjs";
import { assertForeignSurvives, conversationMount, postgresImage, providerLabels, removeScoped, scope, startSandbox } from "./sandbox.mjs";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const dist = join(repo, "packages", "cli", "dist");
const internalCli = join(dist, "eve-docker-cli.js");
const publicCli = join(dist, "index.js");
const cli = existsSync(internalCli) ? internalCli : publicCli;
const name = "eden-live-docker-" + randomBytes(6).toString("hex");
const authToken = randomBytes(24).toString("hex");
const password = randomBytes(24).toString("hex");
const values = [authToken, password];
const steps = [];
const summary = { ok: false, target: "docker", fixture: "latest", steps, cleanup: { ok: false } };
const resources = { container: [], volume: [], network: [], image: [] };
const names = { container: new Set(), network: new Set() };
const receiptPatterns = {
  container: /^[a-f0-9]{64}$/u, network: /^[a-f0-9]{64}$/u, image: /^sha256:[a-f0-9]{64}$/u,
};
let scratch, engineApi, baseline, project, env, cliEnv, argsWatch, postgres, interrupted;

process.once("SIGINT", () => { interrupted = true; });
process.once("SIGTERM", () => { interrupted = true; });

async function step(id, remediation, operation) {
  const code = "DOCKER_LIVE_" + id;
  const start = Date.now();
  try {
    assert(!interrupted, "The run was interrupted.");
    const result = await operation();
    assert(!interrupted, "The run was interrupted.");
    steps.push({ step: id.toLowerCase(), ok: true, durationMs: Date.now() - start });
    return result;
  } catch (error) {
    steps.push({ step: id.toLowerCase(), ok: false, code, durationMs: Date.now() - start });
    summary.error = { code, message: redact(error.message), remediation };
    throw error;
  }
}

function redact(message) {
  return values.reduce((text, value) => text.replaceAll(value, "[redacted]"), String(message));
}

function stableCode(result) {
  const value = result.error?.code;
  return typeof value === "string" && /^[A-Z0-9_]{1,80}$/u.test(value) ? value : "UNKNOWN";
}

async function eden(command, extra = [], childEnv = cliEnv, timeout) {
  const result = await run(process.execPath, [
    cli, command, "--target", "docker", "--project", project,
    "--env", "preview", "--name", name, "--json", ...extra,
  ], { cwd: project, env: childEnv, timeout });
  assertNoSecrets(result.stdout + result.stderr, values, "Eden output");
  assert(!existsSync(argsWatch.leak), "A runtime secret appeared in Docker argv.");
  assert(result.exit === 0 || result.exit === 1, "Eden did not complete with exit 0 or 1.");
  let json;
  try { json = JSON.parse(result.stdout); } catch { throw new Error("Eden stdout was not exactly one JSON object."); }
  assert(json && typeof json === "object" && !Array.isArray(json), "Eden did not emit a JSON object.");
  if (cli === publicCli && json.error?.code === "EVE_OPTION_UNKNOWN" && json.error?.message === "Unknown option --target.") {
    summary.cliCode = stableCode(json);
    throw new Error("This build of Eden does not support --target docker.");
  }
  assert(json.command === "eden " + command && json.target === "docker" && json.environment === "preview" &&
    json.name === name && Array.isArray(json.checks) && Array.isArray(json.warnings), "Eden emitted an unexpected Docker result.");
  assert(json.ok === (result.exit === 0), "Eden's JSON status disagreed with its exit code.");
  return json;
}

async function refusal(args, childEnv, id, expectedCode) {
  const result = await eden("preflight", args, childEnv, 30_000);
  assert(result.ok === false && result.candidate === null && !result.deployment, "Expected a refusal before building a candidate.");
  assert(result.checks.some((check) => check.id === id && check.status === "failed"), `Expected a failed ${id} check.`);
  assert(stableCode(result) === expectedCode || result.error?.diagnostics?.some((diagnostic) => diagnostic.code === expectedCode),
    `Expected ${expectedCode}, got ${stableCode(result)}.`);
  assert(typeof result.error?.remediation === "string" && result.error.remediation.length > 0, "The refusal did not include remediation.");
}

function remember(kind, id) {
  if (!resources[kind].includes(id)) resources[kind].push(id);
}

async function deploy(envFile) {
  rmSync(argsWatch.seen, { force: true });
  const result = await eden("deploy", ["--env-file", envFile]);
  const d = result.deployment;
  if (d) {
    if (/^[a-f0-9]{64}$/u.test(d.container?.id)) remember("container", d.container.id);
    if (/^[a-f0-9]{64}$/u.test(d.network?.id)) remember("network", d.network.id);
    if (typeof d.volume?.name === "string" && /^[a-z0-9][a-z0-9_.-]+$/iu.test(d.volume.name)) remember("volume", d.volume.name);
    if (/^sha256:[a-f0-9]{64}$/u.test(d.imageId)) remember("image", d.imageId);
  }
  assert(result.ok, `Eden refused deployment (${stableCode(result)}).`);
  assert(d?.status === "deployed" && /^http:\/\/127\.0\.0\.1:[1-9]\d*$/u.test(d.origin) &&
    resources.container.includes(d.container?.id) && resources.volume.includes(d.volume?.name) &&
    resources.network.includes(d.network?.id) && resources.image.includes(d.imageId) &&
    typeof d.container.name === "string" && d.container.name.length > 0 &&
    typeof d.network.name === "string" && d.network.name.length > 0 &&
    d.volume.mount === conversationMount && typeof result.candidate?.generationId === "string" &&
    typeof result.candidate?.sourceDigest === "string" && typeof result.candidate?.outputDigest === "string",
  "Eden did not return the Docker deployment identity and candidate.");
  assert(Array.isArray(result.retainedImages) && result.retainedImages.length === 0, "Eden retained unexpected images.");
  names.container.add(d.container.name);
  names.network.add(d.network.name);
  return d;
}

async function inspectDeployment(d) {
  const container = await engineApi.inspect("container", d.container.id);
  const volume = await engineApi.inspect("volume", d.volume.name);
  const network = await engineApi.inspect("network", d.network.id);
  for (const [labels, role] of [[container.Config.Labels, "service"], [volume.Labels, "sessions"], [network.Labels, "network"]]) {
    assert(Object.entries({ ...providerLabels, "dev.eden.name": name, "dev.eden.role": role })
      .every(([key, value]) => labels?.[key] === value), "Docker ownership labels did not match the deployment.");
    assertNoSecrets(JSON.stringify(labels), values, "Docker labels");
    assert(labels["dev.eden.project"] && labels["dev.eden.instance"] &&
      labels["dev.eden.project"] === container.Config.Labels["dev.eden.project"] &&
      labels["dev.eden.instance"] === container.Config.Labels["dev.eden.instance"], "Docker target identity labels disagreed.");
  }
  assert(container.State.Running && container.Id === d.container.id && container.Image === d.imageId &&
    container.Name === "/" + d.container.name && volume.Name === d.volume.name && network.Id === d.network.id &&
    volume.Driver === "local" && Object.keys(volume.Options ?? {}).length === 0 && network.Name === d.network.name &&
    Object.keys(container.NetworkSettings.Networks).length === 1 &&
    container.NetworkSettings.Networks[d.network.name]?.NetworkID === d.network.id,
  "Docker inspection did not match the active deployment.");
  assert(container.Mounts.length === 1 && container.Mounts[0].Type === "volume" &&
    container.Mounts[0].Name === d.volume.name && container.Mounts[0].Destination === conversationMount,
  "Eve does not have the exact conversation volume mount.");
  const bindings = container.NetworkSettings.Ports["8080/tcp"];
  assert(bindings?.length === 1 && bindings[0].HostIp === "127.0.0.1" &&
    d.origin === `http://127.0.0.1:${bindings[0].HostPort}`, "Docker did not bind Eve only to the advertised loopback port.");
  assert(container.Config.Labels["dev.eden.generation"] && container.Config.Labels["dev.eden.release"] &&
    volume.Labels["dev.eden.birth"], "Docker generation or volume-birth labels were missing.");
  assertNoSecrets(JSON.stringify([container.Path, container.Args, container.Config.Cmd, container.Config.Entrypoint]), values, "container command and argv");
  return volume.Labels["dev.eden.birth"];
}

async function http(d, path, options = {}) {
  return fetch(d.origin + path, { ...options, redirect: "error", signal: AbortSignal.timeout(5_000) });
}

async function health(d) {
  const response = await http(d, "/eve/v1/health");
  const text = await response.text();
  assertNoSecrets(text, values, "Eve health output");
  const body = JSON.parse(text);
  assert(response.ok && body?.ok === true && body.status === "ready" && typeof body.workflowId === "string" &&
    body.workflowId.length > 0, `Eve did not report ready health (HTTP ${response.status}).`);
}

async function admit(d) {
  const unauthenticated = await http(d, "/eve/v1/session", { method: "POST" });
  assertNoSecrets(await unauthenticated.text(), values, "session refusal output");
  assert(unauthenticated.status === 401, `Expected unauthenticated HTTP 401, got ${unauthenticated.status}.`);
  const response = await http(d, "/eve/v1/session", { method: "POST", headers: { authorization: "Bearer " + authToken } });
  assert(response.status === 202, `Expected authenticated HTTP 202, got ${response.status}.`);
  const text = await response.text();
  assertNoSecrets(text, values, "session admission output");
  const { sessionId } = JSON.parse(text);
  assert(typeof sessionId === "string" && /^wrun_[A-Z0-9]+$/iu.test(sessionId), "Session admission did not return a valid wrun_ ID.");
  return sessionId;
}

async function persisted(sessionId) {
  await withRetry(async () => {
    const found = await engineApi.docker(["exec", postgres.postgres, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1",
      "-U", "postgres", "-d", "postgres", "-c",
      `select exists (select from workflow.workflow_runs where id = '${sessionId}');`], { timeout: 5_000 });
    assert(found === "t", "The exact admitted session was not persisted in Postgres.");
  });
}

function recordsAreClean() {
  assert(existsSync(argsWatch.seen), "No Docker argv reached the watcher.");
  assert(!existsSync(argsWatch.leak), "A runtime secret appeared in Docker argv.");
  return assertCleanRecords(join(project, ".eden", "eve-deploy", "providers", "docker"), values);
}

async function secrets(d) {
  await recordsAreClean();
  const output = await run(engineApi.executable, ["logs", d.container.id], { env, timeout: 30_000 });
  assert(output.exit === 0, "Could not read the Docker service logs.");
  assertNoSecrets(output.stdout + output.stderr, values, "Docker service logs");
  await assertCleanImage(engineApi, d.imageId, argsWatch.needles, env);
}

async function assertNoScopedResources() {
  for (const kind of Object.keys(resources)) {
    assert((await engineApi.list(kind, scope(name))).size === 0, "Docker still has resources scoped to the target.");
  }
  for (const kind of Object.keys(receiptPatterns)) {
    const ids = observedCreates(kind);
    if (ids.length > 0) await engineApi.absent({ [kind]: ids });
  }
}

function observedCreates(kind) {
  return argsWatch
    ? [...new Set(readReceipts(argsWatch[kind + "s"], receiptPatterns[kind]))].filter((id) => !baseline[kind].has(id))
    : [];
}

async function removeRecorded(kind, failures) {
  try {
    const recorded = observedCreates(kind);
    for (const id of recorded) remember(kind, id);
    const live = await engineApi.list(kind);
    const ids = recorded.filter((id) => live.has(id));
    for (const id of ids) {
      try {
        await engineApi.docker([kind, "rm", ...(kind === "container" ? ["--force", "--volumes"] : []), id]);
      } catch { failures.push("owned Docker " + kind); }
    }
    await engineApi.absent({ [kind]: ids });
  } catch { failures.push("owned Docker " + kind); }
}

try {
  await step("SETUP", "Run pnpm run build, start Docker locally, and run docker pull postgres:16.", async () => {
    assert(existsSync(publicCli), "Build the workspace with pnpm run build first.");
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "eden-live-docker-")));
    project = join(scratch, "project");
    const home = join(scratch, "home");
    const tmp = join(scratch, "tmp");
    mkdirSync(home);
    mkdirSync(tmp);
    cpSync(join(repo, "validation", "eve-compat", "latest"), project, {
      recursive: true, filter: (path) => !["node_modules", ".eden", ".eve"].includes(path.split("/").at(-1)),
    });
    env = {
      PATH: process.env.PATH, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
      DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"),
      EDEN_TELEMETRY: "off",
    };
    assert(!process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT, "Select a local Docker context without environment overrides.");
    engineApi = engine(env);
    const context = JSON.parse(await engineApi.docker(["context", "inspect"]));
    assert(/^unix:\/\//u.test(context[0]?.Endpoints?.docker?.Host ?? ""), "The harness only runs against a local Unix Docker socket.");
    const kinds = ["container", "network", "image"];
    const snapshots = await Promise.all(kinds.map((kind) => engineApi.list(kind)));
    baseline = Object.fromEntries(kinds.map((kind, i) => [kind, snapshots[i]]));
    const image = await engineApi.inspect("image", postgresImage);
    assert(baseline.image.has(image.Id), "Pre-pull postgres:16 before running the harness.");
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    cliEnv = { ...env, PATH: bin + delimiter + env.PATH };
  });
  await step("POSTGRES", "Check that the local Docker engine can publish Postgres to peer containers.", async () => {
    postgres = await startSandbox(engineApi, name, password, env);
    values.push(postgres.postgresUrl);
    const bin = join(scratch, "bin");
    argsWatch = watchDockerArgv(bin, engineApi.executable, values, env.DOCKER_CONFIG);
  });
  const envFile = join(scratch, "runtime.env");
  const missingDatabase = join(scratch, "without-database.env");
  writeFileSync(missingDatabase, "EVE_COMPAT_AUTH_TOKEN=" + authToken + "\n", { mode: 0o600 });
  writeFileSync(envFile, "EVE_COMPAT_AUTH_TOKEN=" + authToken + "\nWORKFLOW_POSTGRES_URL=" + postgres.postgresUrl + "\n", { mode: 0o600 });
  const help = cli === publicCli ? await run(process.execPath, [publicCli, "deploy", "--help"], { env, timeout: 10_000 }) : undefined;
  if (cli === internalCli || /--target\b/u.test(help?.stdout ?? "")) {
    await step("PREFLIGHT_DAEMON", "Inspect Eden's standalone daemon refusal against the Docker CLI contract.",
      () => refusal(["--env-file", envFile], { ...cliEnv, DOCKER_HOST: "unix://" + join(scratch, "missing.sock") },
        "DOCKER-DAEMON", "EVE_DOCKER_DAEMON_UNAVAILABLE"));
    await step("PREFLIGHT_POSTGRES", "Inspect Eden's standalone Postgres refusal against the Docker CLI contract.",
      () => refusal(["--env-file", missingDatabase], cliEnv, "DOCKER-WORLD", "EVE_DOCKER_POSTGRES_UNAVAILABLE"));
    await step("PREFLIGHT_ABSENCE", "Inspect Docker for leaked resources from a standalone refusal.", assertNoScopedResources);
  } else {
    steps.push({ step: "preflight", status: "deferred", reason: "Confirm Docker support at deploy before testing refusals." });
  }
  const first = await step("DEPLOY", "Build Eden with the Docker provider and rerun the harness.", () => deploy(envFile));
  let birth, sessionId;
  await step("HEALTH", "Inspect the Docker deployment and Eve's health endpoint.", async () => {
    birth = await inspectDeployment(first);
    await health(first);
  });
  await step("SESSION", "Inspect Eve's bearer authentication and bodyless session admission.", async () => {
    sessionId = await admit(first);
  });
  await step("PERSISTENCE", "Inspect the Postgres World for the admitted session.", () => persisted(sessionId));
  await step("CREATE_SECRETS", "Check how Eden handles runtime inputs during first deployment.", () => secrets(first));
  const file = conversationMount + "/eden-live-sentinel";
  const nonce = randomBytes(16).toString("hex");
  await step("SENTINEL", "Check that Eve can write to its conversation volume.", async () => {
    await engineApi.docker(["exec", first.container.id, "sh", "-c", 'printf "%s" "$1" > "$2"', "sh", nonce, file]);
  });
  let second;
  await step("UPDATE", "Inspect the Docker deployment and the ownership and binding of the replacement.", async () => {
    second = await deploy(envFile);
    assert(second.container.id !== first.container.id && second.origin === first.origin &&
      second.volume.name === first.volume.name && second.network.id === first.network.id,
    "Update did not replace the container at the same origin, volume and network.");
    assert(await inspectDeployment(second) === birth, "Update did not keep the volume birth identity.");
    await engineApi.absent({ container: [first.container.id] });
    await health(second);
  });
  await step("UPDATE_PERSISTENCE", "Inspect the replacement's conversation mount and Postgres World.", async () => {
    const actual = await engineApi.docker(["exec", second.container.id, "cat", file]);
    assert(actual === nonce, "The replacement lost the conversation sentinel.");
    await persisted(sessionId);
  });
  await step("UPDATE_SECRETS", "Check how Eden handles runtime inputs during replacement.", () => secrets(second));
  await step("DESTROY", "Inspect Eden's Docker destroy report and ownership evidence.", async () => {
    const result = await eden("destroy");
    assert(result.ok && result.status === "destroyed" && Array.isArray(result.retainedImages) && result.retainedImages.length === 0 &&
      !result.deployment, `Eden did not report verified destroy (${stableCode(result)}).`);
    const repeat = await eden("destroy");
    assert(repeat.ok && repeat.status === "absent" && repeat.retainedImages?.length === 0 && !repeat.deployment,
      "Repeated destroy did not report absent.");
    await recordsAreClean();
  });
  await step("ABSENCE", "Inspect Docker's live inventories for the destroyed resources.", async () => {
    await engineApi.absent(resources, names);
    await assertNoScopedResources();
  });
  await step("FOREIGN_SURVIVAL", "Inspect the foreign container, foreign volume and external Postgres.", async () => {
    await assertForeignSurvives(engineApi, postgres, name);
    await persisted(sessionId);
  });
  summary.ok = true;
} catch (error) {
  summary.error ??= { code: "DOCKER_LIVE_INPUT", message: redact(error.message), remediation: "Check the harness scratch directory and rerun." };
} finally {
  const failures = [];
  const remaining = {};
  if (baseline) {
    await removeRecorded("container", failures);
    for (const filters of [scope(name), [`label=${marker}=${name}`]]) {
      try { await removeScoped(engineApi, filters); } catch { failures.push("scoped Docker resources"); }
    }
    await removeRecorded("network", failures);
    await removeRecorded("image", failures);
    for (const [kind, ids] of Object.entries(resources)) {
      if (ids.length === 0) continue;
      try {
        const live = await engineApi.list(kind);
        const found = ids.filter((id) => live.has(id) && !baseline[kind]?.has(id));
        if (found.length > 0) remaining[kind] = found;
      } catch { failures.push("Docker inventory"); }
    }
    if (Object.keys(remaining).length > 0) failures.push("recorded Docker resources");
  }
  let retainedScratch;
  try { if (scratch) rmSync(scratch, { recursive: true, force: true }); } catch {
    failures.push("scratch directory");
    retainedScratch = scratch;
  }
  summary.cleanup = failures.length === 0 ? { ok: true } : {
    ok: false, code: "DOCKER_LIVE_CLEANUP", message: "Could not clean " + [...new Set(failures)].join(", ") + ".",
    remediation: "Inspect the local engine for the reported identities and run label. Remove only resources you can prove belong to the harness.",
    run: name, remaining, ...(retainedScratch && { scratch: retainedScratch }),
  };
  summary.ok &&= summary.cleanup.ok;
  console.log(JSON.stringify(summary));
  process.exitCode = summary.ok ? 0 : 1;
}

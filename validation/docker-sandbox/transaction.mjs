import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { assertCleanRecords, assertNoSecrets } from "../live-docker/secrets.mjs";
import { crashKeys } from "./crash-plan.mjs";
import { assertLedgerLast, control, recoveryResult } from "./transaction-control.mjs";
import { absentResult, absenceArgs, assertCleanBinaryRecords, assertTurnResult, canaryCheckpoint, canonicalSocket, checked, cleanImage, copyFixture, driverSummary, emptyLedgerReaderArgs, evidenceNeedles, failureSummary, fixturePath, followSessionStream, markerBytes, stallObservation, nodeImage, nodePlatformImages, npmVersion, oneResult, proveNeverStartedLedger, publicSummary, queryPostgres, quote, repository, run, sandboxSource, secretCollector, sha256, stageFixture, streamTurnWatcher, traceTail, turnStreamFailure, workspaceReaderArgs } from "./transaction-fixture.mjs";
import { auditTraces, observeWriters, proveDestroyed, provedCurrentClear, proveServingPredecessor, proveSingleWriter, readEvents } from "./transaction-observation.mjs";
import { connectPolicy, gatewayWitness, hostDnsWitness, hostDnsWitnessAddress, positiveControls, rawWorkerProbe, relayAbsent, shellNode, tunnelWitness, workerState } from "./transaction-probes.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const proofKey = "io.eden.validation.transaction";
const nativeArch = { x64: "amd64", arm64: "arm64" }[process.arch];
const [mode, rootArgument, suite = "lifecycle", outputArgument] = process.argv.slice(2);
const crashCommands = ["deploy", "update", "destroy"];
const supportedSuites = ["lifecycle", "failures", "crash-discover", ...crashCommands.map((command) => "crash-" + command)];
const stepClasses = ["engine-mutation", "record-write", "incidental", "read"];
const { fetch, AbortController, AbortSignal } = globalThis;

async function eventually(operation, timeout = 60_000) {
  const end = Date.now() + timeout;
  for (;;) {
    try { return await operation(); } catch (error) { if (Date.now() >= end) throw error; }
    await delay(500);
  }
}

async function filesBelow(root) {
  const found = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...await filesBelow(path));
    else if (entry.isFile() && /\.(?:json|ndjson)$/u.test(entry.name)) found.push(path);
  }
  return found;
}

async function readNewEvidence(targetRoot, name, priorEvidence) {
  const paths = (await filesBelow(join(targetRoot, "destroys"))).filter((path) => basename(path) === name && !priorEvidence.includes(path));
  assert.ok(paths.length <= 1, "A refused rerun wrote more than one " + name + ".");
  return paths.length === 1 ? JSON.parse(await readFile(paths[0], "utf8")) : undefined;
}

async function prove(staged, selectedSuite, output) {
  assert.equal(process.platform, "linux", "Real transaction and engine-restart proof runs only on an isolated Linux runner.");
  assert.ok(nativeArch && supportedSuites.includes(selectedSuite));
  assert.equal(process.env.GITHUB_ACTIONS, "true", "This destructive fault harness requires a disposable GitHub runner.");
  assert.equal(process.env.EDEN_TRANSACTION_ISOLATED_RUNNER, "1", "Do not run engine restart or fault sweeps on a shared daemon.");
  const root = staged.root;
  const nonce = randomBytes(5).toString("hex");
  const prefix = `eden-sbx-EDEN-58-${nonce}`;
  const password = randomBytes(24).toString("hex"), auth = randomBytes(24).toString("hex");
  const values = [password, auth];
  const secretSocket = join(root, "secret-scanner.sock");
  let secretScanner;
  const summary = { version: 1, ok: false, suite: selectedSuite, head: null, engine: null,
    platform: { runner: process.arch, eveRuntime: "linux/amd64", nativeHelpers: `linux/${nativeArch}`, emulatedEve: nativeArch !== "amd64" },
    packages: { eve: "1.7.0", worldPostgres: "5.5.2", npm: npmVersion, providerVersion: staged.providerVersion, providerTarballSha256: staged.providerTarballSha256,
      providerIntegrity: staged.providerIntegrity, cliTarballSha256: staged.cliTarballSha256, lockSha256: staged.lockSha256 },
    phases: [], crashes: [], faults: [], cleanup: { ok: false } };
  let phase = "engine", postgres, foreign, foreignVolume, engineId, bridgeGateway, nativeNodeImage;
  let serial = 0, hostDns;
  const scenarios = [], infrastructure = [];
  const baseEnv = { PATH: process.env.PATH, HOME: staged.home, TMPDIR: process.env.TMPDIR,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"), EDEN_TELEMETRY: "off", DO_NOT_TRACK: "1" };
  const executable = await checked("sh", ["-c", "command -v docker"], { env: baseEnv });
  const context = JSON.parse(await checked(executable, ["context", "inspect"], { env: baseEnv }));
  const socket = await canonicalSocket(context[0]?.Endpoints?.docker?.Host);
  assert.ok(!process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT, "Use the runner's local Unix context without endpoint overrides.");
  const docker = (args, options = {}) => checked(executable, ["--host", socket, ...args], { env: baseEnv, timeout: 90_000, ...options });
  const inspect = async (kind, ref) => JSON.parse(await docker([kind, "inspect", ref]))[0];
  async function absent(kind, ref) {
    const result = await run(executable, ["--host", socket, ...absenceArgs(kind, ref)], { env: baseEnv, timeout: 10_000 });
    assertNoSecrets(result.stdout + result.stderr, values, "absence response");
    if (result.exit === 0 && result.signal === null) return false;
    assert.ok(absentResult(result, kind, ref), "An engine error is not an absence proof.");
    return true;
  }
  async function list(kind, name) {
    return (await docker([kind, "ls", ...(kind === "container" ? ["--all"] : []), "--quiet", ...(kind !== "volume" ? ["--no-trunc"] : []),
      "--filter", `label=dev.eden.name=${name}`])).split("\n").filter(Boolean);
  }
  const diskBuckets = ["8g-plus", "4g-8g", "2g-4g", "1g-2g", "under-1g"];
  // Built images and their build cache are removed after each scenario, so a long lane cannot fill the runner's disk.
  const imageFailures = [];
  async function removeBuiltImages(journals) {
    const audited = await auditTraces(journals);
    let built = 0;
    for (const event of audited.events.filter((item) => item.event === "image-built")) {
      built++;
      try {
        if (!await absent("image", event.id)) {
          assertNoSecrets(JSON.stringify(await inspect("image", event.id)) + await docker(["history", "--no-trunc", event.id]), values, "image metadata");
          await cleanImage(executable, socket, event.id, imageNeedles(), baseEnv);
          await docker(["image", "rm", event.id]);
        }
        assert.ok(await absent("image", event.id));
      } catch (error) { imageFailures.push({ id: event.id, ...failureSummary(error) }); }
    }
    return { audited, built };
  }
  async function diskBucket() {
    const output = await run("df", ["-Pk", root], { env: baseEnv }).catch(() => null);
    const kilobytes = Number(output?.stdout.trimEnd().split("\n").at(-1)?.split(/\s+/u)[3]);
    return Number.isFinite(kilobytes) && kilobytes >= 0 ? diskBuckets.find((_, index) => kilobytes >= [8, 4, 2, 1, 0][index] * 1024 * 1024) : "unknown";
  }
  async function retainedRuntimeContexts() {
    let count = 0;
    for (const scenario of scenarios) {
      const generations = join(scenario.targetRoot, "generations");
      for (const entry of await readdir(generations).catch(() => [])) {
        if (await lstat(join(generations, entry, "container", "runtime-context")).then(() => true, () => false)) count++;
      }
    }
    return count;
  }
  async function step(id, operation) {
    phase = id;
    const start = Date.now();
    const disk = await diskBucket();
    if (diskBuckets.indexOf(disk) > diskBuckets.indexOf(summary.disk?.lowest ?? diskBuckets[0])) summary.disk = { lowest: disk, phase: id };
    await operation();
    summary.phases.push({ id, ok: true, durationMs: Date.now() - start });
  }
  async function own(kind, args, options) {
    const id = await docker(args, options);
    const item = await inspect(kind, id);
    assert.equal((item.Config?.Labels ?? item.Labels)?.[proofKey], nonce);
    const receipt = { kind, id: item.Id ?? item.Name, name: (item.Name ?? id).replace(/^\//u, ""), labels: item.Config?.Labels ?? item.Labels };
    infrastructure.push(receipt);
    return receipt.id;
  }
  async function remove(receipt) {
    const { kind, id, name, labels } = receipt;
    if (await absent(kind, id)) {
      if (kind !== "image") assert.ok(await absent(kind, name));
      return;
    }
    const item = await inspect(kind, id);
    assert.equal(item.Id ?? item.Name, id);
    if (kind !== "image") assert.equal((item.Name ?? name).replace(/^\//u, ""), name);
    const actual = item.Config?.Labels ?? item.Labels ?? {};
    assert.ok(Object.keys(labels).length > 0, "Cleanup requires an exact creation/ledger receipt, not a scan result.");
    for (const [key, value] of Object.entries(labels)) assert.equal(actual[key], value);
    if (kind === "container") {
      await docker(["update", "--restart=no", id]);
      if ((await inspect(kind, id)).State.Running) await docker(["stop", "--time", "5", id]);
    }
    await docker([kind, "rm", ...(kind === "image" ? ["--no-prune"] : []), id]);
    assert.ok(await absent(kind, id));
    if (kind !== "image") assert.ok(await absent(kind, name));
  }
  async function query(database, sql) {
    return queryPostgres(docker, postgres, database, sql, password, baseEnv);
  }
  async function newScenario(label, egress = "none") {
    phase = label;
    const number = ++serial;
    const directory = join(root, `case-${number}`);
    await mkdir(directory, { mode: 0o700 });
    const project = await copyFixture(staged, join(directory, "project"), egress);
    const name = `eden-sbx-eden-58-${nonce}-${number}`;
    const database = `eden58_${nonce}_${number}`;
    await query("postgres", `CREATE DATABASE ${database};`);
    const databaseMarker = randomBytes(24).toString("hex");
    await query(database, `CREATE TABLE eden_transaction_witness (value text NOT NULL); INSERT INTO eden_transaction_witness VALUES ('${databaseMarker}');`);
    values.push(databaseMarker);
    const postgresUrl = `postgres://postgres:${password}@${bridgeGateway}:55458/${database}`;
    values.push(postgresUrl);
    const envFile = join(directory, "runtime.env");
    await writeFile(envFile, `WORKFLOW_POSTGRES_URL=${postgresUrl}\nEVE_COMPAT_AUTH_TOKEN=${auth}\n`, { mode: 0o600 });
    const bin = join(directory, "bin"), dockerfiles = join(directory, "dockerfiles");
    await mkdir(bin); await mkdir(dockerfiles);
    const plan = join(directory, "plan.json"), journal = join(directory, "trace.ndjson"), fired = join(directory, "fired.json");
    const configPath = join(directory, "control.json");
    const config = { version: 1, executable, socket, engineId, plan, journal, fired, dockerfiles,
      envFiles: [envFile], fixture: fixturePath(staged.root), secretSocket };
    await writeFile(plan, JSON.stringify({ call: "setup", name }) + "\n", { mode: 0o600 });
    await writeFile(configPath, JSON.stringify(config) + "\n", { mode: 0o600 });
    await writeFile(join(bin, "docker"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(here, "transaction-proxy.mjs"))} ${quote(configPath)} "$@"\n`, { mode: 0o700 });
    await chmod(join(bin, "docker"), 0o700);
    const scenario = { label, name, directory, project, database, databaseMarker, envFile, configPath, config, plan, journal, fired, egress,
      call: 0, session: undefined, marker: markerBytes(), workspace: undefined, worker: undefined, destroyed: false, extras: [] };
    values.push(...evidenceNeedles(scenario));
    scenario.targetRoot = join(project, ".eden/eve-deploy/providers/docker/targets", "preview-" + name);
    scenario.env = { ...baseEnv, PATH: bin + delimiter + baseEnv.PATH, EDEN_TRANSACTION_CONTROL: configPath };
    scenarios.push(scenario);
    return scenario;
  }
  async function invoke(scenario, command, { fault, faults, expectCrash = false, withEnv = command !== "destroy", validationMode = "real" } = {}) {
    const call = `${++scenario.call}-${command}`;
    await rm(scenario.fired, { force: true }); await rm(scenario.fired + ".1", { force: true });
    await writeFile(scenario.plan, JSON.stringify({ call, name: scenario.name, command, fault, faults, validationMode }) + "\n", { mode: 0o600 });
    const observe = (when) => observeWriters(docker, scenario.name, control(scenario.configPath).record, { when });
    await observe("invoke-before");
    const result = await run(process.execPath, ["--import", join(here, "transaction-crash.mjs"), join(here, "transaction-driver.mjs"), command,
      "--project", scenario.project, "--environment", "preview", "--name", scenario.name, "--dist", staged.dist, "--validation-mode", validationMode,
      ...(withEnv ? ["--env-file", scenario.envFile] : [])], { cwd: scenario.project,
      env: validationMode === "legacy" ? { ...scenario.env, DOCKER_HOST: socket } : scenario.env });
    await observe("invoke-after");
    assertNoSecrets(result.stdout + result.stderr, values, "driver output");
    const events = (await readEvents(scenario.journal)).filter((event) => event.call === call);
    const child = events.findLast((event) => event.event === "child-failure");
    scenario.lastChildFailure = child ? { command: child.command, operation: child.operation, exit: child.exit, signal: child.signal, reason: child.reason,
      ...(child.build ? { build: child.build } : {}) } : null;
    const driverFailure = events.find((event) => event.event === "driver-failure");
    scenario.lastDriverFailure = driverFailure ? { category: driverFailure.category, sites: driverFailure.sites } : null;
    const helperVerdict = events.findLast((event) => event.event === "helper-verdict");
    scenario.lastHelperVerdict = helperVerdict ? { helper: helperVerdict.helper, ok: helperVerdict.ok, ...(helperVerdict.code ? { code: helperVerdict.code } : {}) } : null;
    const inconclusive = events.findLast((event) => event.event === "inspect-inconclusive");
    scenario.lastInspectInconclusive = inconclusive ? { kind: inconclusive.kind, command: inconclusive.command, verb: inconclusive.verb, ref: inconclusive.ref,
      exit: inconclusive.exit, stdout: inconclusive.stdout, stderr: inconclusive.stderr } : null;
    scenario.lastTrace = traceTail(events);
    if (!expectCrash && result.exit !== 137) scenario.lastOutcome = driverSummary(oneResult(result, command, scenario.name));
    const writers = proveSingleWriter(events);
    assert.ok(events.every((event) => event.event !== "secret-in-argv"), "A secret reached Docker argv.");
    await cleanRecords(scenario);
    if (expectCrash) {
      assert.equal(result.signal, "SIGKILL", "The selected transaction checkpoint must actually terminate the CLI.");
      assert.ok(await lstat(scenario.fired).then(() => true, () => false), "The crash point was not reached.");
      return { interrupted: true, events, call, writers };
    }
    const value = oneResult(result, command, scenario.name);
    return { value, events, call, writers };
  }
  async function cleanRecords(scenario) {
    const directory = join(scenario.project, ".eden");
    await assertCleanRecords(directory, values);
    await assertCleanBinaryRecords(directory, scenarios.map((item) => item.marker), "Docker deployment records");
  }
  const imageNeedles = () => values.concat(scenarios.map((item) => item.marker));
  async function current(scenario) {
    const pointer = await readlink(join(scenario.targetRoot, "CURRENT")).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (pointer === null) return null;
    assert.match(pointer, /^generations\/docker-[a-f0-9]{32}$/u);
    assert.equal(await realpath(join(scenario.targetRoot, "CURRENT")), join(scenario.targetRoot, pointer));
    return pointer.split("/").at(-1);
  }
  async function generation(scenario, id = undefined) {
    id ??= await current(scenario);
    assert.ok(id, "Expected a proved CURRENT generation.");
    return join(scenario.targetRoot, "generations", id);
  }
  async function deployment(scenario, response) {
    const { value } = response;
    assert.equal(value.ok, true, "The real transaction did not deploy.");
    assert.equal(value.warnings.filter((warning) => warning.id === "EVE_DOCKER_SANDBOX_NO_QUOTA").length, 1);
    const d = value.deployment;
    assert.equal(d?.status, "deployed");
    assert.match(d.origin, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/u);
    assert.equal(d.volume, undefined, "A real sandbox deployment must not expose the JustBash volume field.");
    assert.deepEqual({ ...d.sandbox, workerImageId: undefined }, { provider: "eden-docker", protocol: 1, egress: scenario.egress, workerImageId: undefined });
    assert.match(d.sandbox.workerImageId, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(await current(scenario), value.candidate.generationId);
    const directory = await generation(scenario);
    const intent = JSON.parse(await readFile(join(directory, "intent.json"), "utf8"));
    assert.equal(intent.schemaVersion, 2);
    assert.equal(intent.sandbox.provider, "eden-docker");
    assert.equal(intent.providerVersion, staged.providerVersion);
    const proof = JSON.parse(await readFile(join(directory, "canary-proof.json"), "utf8"));
    const planned = JSON.parse(await readFile(join(directory, "canary-intent.json"), "utf8"));
    assert.equal(planned.status, "intent");
    assert.equal(proof.status, "verified");
    for (const field of ["generationId", "outputDigest", "preparedProductDigest"]) assert.equal(proof[field], planned[field]);
    assert.equal(proof.generationId, value.candidate.generationId);
    assert.equal(proof.outputDigest, intent.outputDigest);
    assert.match(proof.preparedProductDigest, /^[a-f0-9]{64}$/u);
    assert.equal(proof.isolation, true); assert.equal(proof.cleanup, true);
    assert.equal(proof.admission, "fenced"); assert.equal(proof.reconciled, true); assert.equal(proof.active, 0);
    assert.ok(Number.isSafeInteger(proof.epoch));
    assert.deepEqual(proof.hashes, planned.hashes);
    assert.equal(new Set(proof.hashes).size, 2);
    for (const hash of proof.hashes) assert.match(hash, /^[a-f0-9]{64}$/u);
    const service = await inspect("container", d.container.id);
    assert.equal(service.State.Running, true);
    assert.equal(service.Image, d.imageId);
    assert.equal(service.Mounts.length, 0, "Eve must not mount sandbox state, IPC, or the engine socket.");
    assert.equal(Object.keys(service.NetworkSettings.Networks).length, 2);
    assert.deepEqual(service.NetworkSettings.Ports["8080/tcp"], [{ HostIp: "127.0.0.1", HostPort: d.origin.split(":").at(-1) }]);
    const runtimeImage = await inspect("image", d.imageId);
    assert.equal(runtimeImage.Architecture, "amd64");
    const workerImage = await inspect("image", d.sandbox.workerImageId);
    assert.equal(workerImage.Architecture, nativeArch);
    const target = await targetInventory(scenario);
    const broker = target.containers.find((item) => item.Config.Labels["dev.eden.role"] === "broker");
    assert.ok(broker?.State.Running);
    const token = broker.Config.Env.find((value) => value.startsWith("EDEN_SANDBOX_BROKER_TOKEN="))?.split("=").slice(1).join("=");
    assert.match(token ?? "", /^[a-f0-9]{64}$/u); values.push(token);
    assert.ok(service.Config.Env.includes("EDEN_SANDBOX_BROKER_TOKEN=" + token));
    const config = JSON.parse(broker.Config.Env.find((value) => value.startsWith("EDEN_SANDBOX_BROKER_CONFIG=")).slice("EDEN_SANDBOX_BROKER_CONFIG=".length));
    assert.equal(config.engineId, engineId);
    assert.equal((await inspect("image", broker.Image)).Architecture, nativeArch);
    const bind = broker.Mounts.filter((mount) => mount.Type === "bind");
    assert.equal(bind.length, 1); assert.equal(bind[0].Source, "/var/run/docker.sock"); assert.equal(bind[0].Destination, "/var/run/docker.sock");
    for (const item of target.containers) {
      const role = item.Config.Labels["dev.eden.role"];
      if (role !== "broker") assert.ok(item.Mounts.every((mount) => mount.Destination !== "/var/run/docker.sock"));
      if (role !== "service" && role !== "broker") {
        assertNoSecrets(JSON.stringify(item.Config.Env), values, "worker/proxy environment");
        assert.ok(item.Mounts.every((mount) => mount.Type !== "bind"));
      }
      assertNoSecrets(JSON.stringify([item.Path, item.Args, item.Config.Cmd, item.Config.Entrypoint, item.Config.Labels]), values, "container metadata");
    }
    const proxy = target.containers.find((item) => item.Config.Labels["dev.eden.role"] === "proxy");
    assert.equal(Boolean(proxy), scenario.egress !== "none");
    if (proxy) {
      assert.equal((await inspect("image", proxy.Image)).Architecture, nativeArch);
      assert.equal(proxy.Config.User, "1000:1000");
      assert.equal(proxy.Mounts.length, 1); assert.equal(proxy.Mounts[0].RW, true);
      assert.equal(Object.keys(proxy.NetworkSettings.Networks).length, 1);
      assert.deepEqual(proxy.HostConfig.PortBindings ?? {}, {});
    }
    assert.ok(response.events.some((event) => event.event === "cache-staged"));
    for (const [role, file] of [["broker-image", "broker.Dockerfile"], ["worker-image", "worker.Dockerfile"], ...(proxy ? [["proxy-image", "Dockerfile"]] : [])]) {
      const { receipt } = JSON.parse(await readFile(join(directory, role + "-verified.json"), "utf8"));
      assert.ok(response.events.some((event) => event.event === "installed-context" && event.dockerfile === file && event.installedAssetsVerified && event.sourceContextDigest === receipt.spec.sourceContextDigest),
        "The actual helper tar must match its exact installed source and durable image receipt.");
      assert.ok(response.events.some((event) => event.event === "image-scanned" && event.id === receipt.id && event.ok), "Every built helper image must be scanned before retirement.");
    }
    scenario.active = { d, service, broker, proxy, config, token, generation: value.candidate.generationId };
    await health(d.origin);
    return scenario.active;
  }
  async function targetInventory(scenario) {
    const [containers, volumes, networks] = await Promise.all(["container", "volume", "network"].map(async (kind) =>
      Promise.all((await list(kind, scenario.name)).map((id) => inspect(kind, id)))));
    for (const item of [...containers, ...volumes, ...networks]) {
      const labels = item.Config?.Labels ?? item.Labels;
      assert.equal(labels["dev.eden.name"], scenario.name);
      assert.equal(labels["dev.eden.manager"], "eden");
    }
    assert.ok(containers.filter((item) => item.Config.Labels["dev.eden.role"] === "service" && item.State.Running).length <= 1, "Two Eve writers were running.");
    assert.ok(containers.filter((item) => item.Config.Labels["dev.eden.role"] === "broker" &&
      (item.State.Running || item.HostConfig.RestartPolicy.Name !== "no")).length <= 1, "Two eligible ledger writers existed.");
    assert.ok(containers.filter((item) => item.Config.Labels["dev.eden.role"] === "worker" && item.State.Running).length <= 4, "The fixture exceeded four live workers.");
    return { containers, volumes, networks };
  }
  async function health(origin) {
    const response = await fetch(origin + "/eve/v1/health", { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200); assert.equal((await response.json()).ok, true);
  }
  async function turn(scenario, command, { success = true, timeout = 180_000, raw = false, stall, started } = {}) {
    const headers = { authorization: "Bearer " + auth, "content-type": "application/json" };
    const message = "eden-proof-exec:" + Buffer.from(command).toString("base64");
    const response = await fetch(scenario.active.d.origin + "/eve/v1/session" + (scenario.session ? "/" + scenario.session : ""), {
      method: "POST", headers, body: JSON.stringify({ message }), signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 202, "A real HTTP turn must be admitted.");
    const admitted = await response.json();
    assert.equal(typeof admitted.sessionId, "string");
    if (scenario.session) assert.equal(admitted.sessionId, scenario.session, "The same production session must survive update.");
    if (!scenario.session) values.push(...evidenceNeedles({ session: admitted.sessionId }));
    scenario.session = admitted.sessionId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const watch = streamTurnWatcher(admitted.deliveryId);
    try {
      let call, outcome, first = true;
      const codes = new Set();
      return await followSessionStream(scenario.active.d.origin + "/eve/v1/session/" + scenario.session + "/stream", headers, controller.signal, watch, (fact, data) => {
        if (first) { first = false; started?.(); }
        if (fact.type === "call.settled") for (const [code] of JSON.stringify(data).matchAll(/EVE_DOCKER_SANDBOX_[A-Z_]+/gu)) codes.add(code);
        if (fact.type === "call.settled" && data.output && typeof data.output.exitCode === "number") call = data.output;
        if (fact.type === "turn.settled") outcome = data.outcome;
        if (outcome === undefined) return undefined;
        const checks = success ? assertTurnResult(call, outcome, { raw }) : [];
        return { call, outcome, checks, codes: [...codes].sort() };
      });
    } catch (error) {
      throw turnStreamFailure(error, watch, error.name === "AbortError" || error.name === "TimeoutError" ? await stall?.() ?? [] : []);
    } finally {
      clearTimeout(timer); controller.abort();
    }
  }
  async function marker(scenario, write = false, { timeout, stall, started } = {}) {
    const path = "/workspace/.eden-transaction-marker.bin";
    const bytes = scenario.marker.toString("base64");
    const script = `const fs=require('node:fs'),assert=require('node:assert/strict');${write ? `fs.writeFileSync(${JSON.stringify(path)},Buffer.from(${JSON.stringify(bytes)},'base64'));` : ""}
assert.equal(fs.readFileSync(${JSON.stringify(path)}).toString('base64'),${JSON.stringify(bytes)});console.log('workspace-bytes-proved');`;
    await turn(scenario, shellNode(script), { timeout: timeout ?? 180_000, stall, started });
    const hash = sha256(JSON.stringify([scenario.active.config.instance, "eden-docker", scenario.session]));
    scenario.hash = hash;
    const item = (await targetInventory(scenario)).volumes.find((item) => item.Labels["dev.eden.role"] === "workspace" && item.Labels["dev.eden.session"] === hash);
    assert.ok(item, "The production session must have a receipt-bound workspace.");
    if (scenario.workspace) assert.deepEqual(item, scenario.workspace, "Update changed the production workspace birth or bytes.");
    scenario.workspace = item;
    const worker = (await targetInventory(scenario)).containers.find((item) => item.Config.Labels["dev.eden.role"] === "worker" && item.Config.Labels["dev.eden.session"] === hash);
    assert.ok(worker?.State.Running);
    scenario.worker = worker;
  }
  async function snapshot(scenario, expectedData = true, priorEvidence = []) {
    const inventory = await targetInventory(scenario);
    const pointer = await current(scenario);
    const evidence = await filesBelow(scenario.targetRoot);
    const quiescence = evidence.some((path) => basename(path) === "quiesce-intent.json" && !priorEvidence.includes(path));
    assert.equal(await query(scenario.database, "SELECT value FROM eden_transaction_witness;"), scenario.databaseMarker, "The external DB changed across a fault or destroy.");
    let workspace = "not-created";
    if (scenario.workspace) {
      if (await absent("volume", scenario.workspace.Name)) {
        assert.ok(!expectedData, "A transaction fault lost the production workspace."); workspace = "removed";
        const saved = evidence.find((path) => basename(path) === "ledger-snapshot.ndjson");
        assert.ok(saved && evidence.some((path) => basename(path) === "inventory.json"),
          "Workspace absence during destroy requires the retained complete snapshot and inventory.");
        const rows = (await readFile(saved, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(rows[0].type, "ledger"); assert.equal(rows.at(-1).type, "complete");
        assert.equal(rows.at(-1).records, rows.filter((row) => row.type === "session").length);
        assert.equal(rows.find((entry) => entry.type === "session" && entry.row.hash === scenario.hash)?.row.birth, scenario.workspace.Labels["dev.eden.birth"]);
        const events = await readEvents(scenario.journal);
        const removal = events.find((event) => event.event === "checkpoint" && event.when === "before" && event.key === "engine:volume:rm:workspace" && event.ref === scenario.workspace.Name);
        assert.ok(removal && events.some((event) => event.call === removal.call && event.key === removal.key && event.ordinal === removal.ordinal && event.when === "after" && event.exit === 0),
          "Workspace absence must follow its exact observed successful delete.");
      } else {
        assert.deepEqual(await inspect("volume", scenario.workspace.Name), scenario.workspace);
        const reader = await own("container", workspaceReaderArgs(`${prefix}-reader-${++serial}`, scenario.workspace.Name, `${proofKey}=${nonce}`, nativeNodeImage));
        const result = await docker(["start", "--attach", "--interactive", reader], { input: scenario.marker });
        assert.equal(result, "");
        assert.equal((await inspect("container", reader)).State.ExitCode, 0);
        await remove(infrastructure.find((receipt) => receipt.id === reader));
        workspace = "preserved";
      }
    }
    return { current: pointer, quiescence, workspace, containers: inventory.containers.map((item) => ({ id: item.Id,
      role: item.Config.Labels["dev.eden.role"], running: item.State.Running, restart: item.HostConfig.RestartPolicy.Name })) };
  }
  async function cleanupScenario(scenario) {
    for (const receipt of scenario.extras.reverse()) await remove(receipt);
    const events = await readEvents(scenario.journal);
    const receipts = events.filter((event) => event.event === "resource").map((event) => ({ ...event }));
    for (const receipt of receipts.filter((receipt) => receipt.kind === "container" && ["service", "broker", "proxy"].includes(receipt.role)).reverse()) {
      if (!await absent("container", receipt.id)) {
        const item = await inspect("container", receipt.id);
        for (const [key, value] of Object.entries(receipt.labels)) assert.equal(item.Config.Labels[key], value);
        await docker(["update", "--restart=no", receipt.id]);
        if (item.State.Running) await docker(["stop", "--time", "5", receipt.id]);
      }
    }
    const ledgerReceipt = receipts.find((receipt) => receipt.kind === "volume" && receipt.role === "ledger");
    const brokers = receipts.filter((receipt) => receipt.kind === "container" && receipt.role === "broker");
    const broker = (await Promise.all(brokers.map(async (receipt) => !await absent("container", receipt.id) ? inspect("container", receipt.id) : undefined))).filter(Boolean).at(-1) ?? scenario.active?.broker;
    if (ledgerReceipt && !await absent("volume", ledgerReceipt.id)) {
      const ledger = await inspect("volume", ledgerReceipt.id);
      const containers = await Promise.all((await docker(["container", "ls", "--all", "--quiet", "--no-trunc"])).split("\n").filter(Boolean).map((id) => inspect("container", id)));
      const empty = await proveNeverStartedLedger({ receipt: ledgerReceipt, ledger, receipts, containers, events, readOnly: async (name) => {
        const helper = await own("container", emptyLedgerReaderArgs(`${prefix}-empty-${++serial}`, name, `${proofKey}=${nonce}`, nativeNodeImage));
        const reader = await inspect("container", helper);
        assert.equal(reader.Config.User, "0:0");
        assert.equal(reader.HostConfig.ReadonlyRootfs, true); assert.equal(reader.HostConfig.NetworkMode, "none");
        assert.equal(reader.Mounts.length, 1); assert.equal(reader.Mounts[0].Type, "volume"); assert.equal(reader.Mounts[0].Name, name);
        assert.equal(reader.Mounts[0].Destination, "/var/lib/eden-sandbox"); assert.equal(reader.Mounts[0].RW, false);
        assert.equal(reader.HostConfig.Mounts[0].VolumeOptions.NoCopy, true);
        const result = await docker(["start", "--attach", helper]);
        assert.equal((await inspect("container", helper)).State.ExitCode, 0);
        await remove(infrastructure.find((receipt) => receipt.id === helper));
        return result;
      } });
      if (!empty) {
        assert.ok(broker, "A ledger without a positive never-started/empty proof requires its exact broker export.");
        const config = JSON.parse(broker.Config.Env.find((value) => value.startsWith("EDEN_SANDBOX_BROKER_CONFIG=")).slice("EDEN_SANDBOX_BROKER_CONFIG=".length));
        const { version, engineId, projectId, environment, name, instance, egress } = config;
        const helper = await own("container", ["create", "--interactive", "--name", `${prefix}-offline-${++serial}`, "--label", `${proofKey}=${nonce}`,
          "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
          "--mount", `type=volume,source=${ledgerReceipt.name},target=/var/lib/eden-sandbox,readonly,volume-nocopy`,
          "--entrypoint", "/usr/local/bin/node", broker.Image, "/opt/eden-sandbox/offline.mjs", "inventory"]);
        const exported = await docker(["start", "--attach", "--interactive", helper], { input: JSON.stringify({ version, engineId, projectId, environment, name, instance, egress }) + "\n" });
        assert.equal((await inspect("container", helper)).State.ExitCode, 0);
        const rows = exported.split("\n").filter(Boolean).map((line) => JSON.parse(line));
        assert.equal(rows[0].type, "ledger"); assert.equal(rows.at(-1).type, "complete");
        assert.equal(rows.at(-1).records, rows.filter((row) => row.type === "session").length);
        await remove(infrastructure.find((receipt) => receipt.id === helper));
        for (const { row } of rows.filter((entry) => entry.type === "session")) {
          assert.notEqual(row.volume, "intent", "The harness will not adopt an unreceipted workspace create.");
          assert.notEqual(row.worker?.stage, "intent", "The harness will not adopt an unreceipted worker create.");
          const stem = `eden-docker-`;
          const key = sha256(`preview\n${scenario.name}`).slice(0, 24);
          if (row.worker?.stage === "created" && !await absent("container", row.worker.id)) {
            const item = await inspect("container", row.worker.id);
            assert.equal(item.Config.Labels["dev.eden.birth"], row.worker.birth);
            assert.equal(item.Config.Labels["dev.eden.session"], row.hash);
            assert.equal(item.Image, row.worker.imageId);
            receipts.push({ kind: "container", id: item.Id, name: item.Name.slice(1), labels: item.Config.Labels });
          }
          if (row.volume === "created") {
            const name = `${stem}workspace-${key}-${instance}-${row.hash}`;
            if (await absent("volume", name)) continue;
            const item = await inspect("volume", name);
            assert.equal(item.Labels["dev.eden.birth"], row.birth);
            assert.equal(item.Driver, "local"); assert.equal(item.Scope, "local"); assert.deepEqual(item.Options ?? {}, {});
            receipts.push({ kind: "volume", id: item.Name, name: item.Name, labels: item.Labels });
          }
        }
      }
    }
    const unique = [...new Map(receipts.map((receipt) => [receipt.kind + receipt.id, receipt])).values()];
    for (const kind of ["container", "network", "volume"]) {
      const selected = unique.filter((receipt) => receipt.kind === kind).reverse().sort((a, b) => Number(a.role === "ledger") - Number(b.role === "ledger"));
      for (const receipt of selected) await remove(receipt);
      assert.equal((await list(kind, scenario.name)).length, 0, "Scoped cleanup left an unknown target resource; it was not adopted.");
    }
    await query("postgres", `DROP DATABASE ${scenario.database} WITH (FORCE);`);
    scenario.destroyed = true;
    await removeBuiltImages([scenario.journal]);
    // Without --all the CLI adds a 24-hour floor, so the window is passed with --all.
    await docker(["builder", "prune", "--force", "--all", "--filter", "until=15m"], { timeout: 300_000 });
  }
  async function destroy(scenario) {
    await rm(scenario.envFile, { force: true });
    const first = await invoke(scenario, "destroy");
    assert.equal(first.value.ok, true); assert.equal(first.value.status, "destroyed");
    await destroyed(scenario);
    assertLedgerLast(first.events, scenario.name);
    const evidence = await filesBelow(join(scenario.targetRoot, "destroys"));
    const snapshotPath = evidence.find((path) => basename(path) === "ledger-snapshot.ndjson");
    assert.ok(snapshotPath, "Destroy must retain its complete private ledger snapshot.");
    const exported = (await readFile(snapshotPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(exported[0].type, "ledger"); assert.equal(exported.at(-1).type, "complete");
    assert.equal(exported.at(-1).records, exported.filter((row) => row.type === "session").length);
    assert.ok(exported.some((row) => row.type === "session" && row.row.phase === "ended"), "Canary/production tombstones must remain until ledger-last destroy.");
    const snapshotIndex = first.events.findIndex((event) => event.event === "checkpoint" && event.when === "after" && /ledger-snapshot\.ndjson/u.test(event.key));
    const firstWorkspaceDelete = first.events.findIndex((event) => event.event === "checkpoint" && event.when === "before" && /^engine:(?:rm:worker|volume:rm:workspace)/u.test(event.key));
    assert.ok(snapshotIndex >= 0 && (firstWorkspaceDelete < 0 || snapshotIndex < firstWorkspaceDelete), "Snapshot must be durable before deleting any session resource.");
    assert.ok(evidence.some((path) => basename(path) === "inventory.json"));
    const second = await invoke(scenario, "destroy");
    assert.equal(second.value.ok, true); assert.equal(second.value.status, "absent");
    await destroyed(scenario);
    assert.equal(await query(scenario.database, "SELECT value FROM eden_transaction_witness;"), scenario.databaseMarker);
    return first;
  }
  async function destroyed(scenario) {
    return proveDestroyed({ readCurrent: () => current(scenario), inventory: () => targetInventory(scenario) });
  }
  async function proveWorker(scenario) {
    const { call } = await turn(scenario, shellNode(workerState));
    const state = JSON.parse(call.stdout);
    assert.deepEqual([state.uid, state.gid, state.memory, state.swap, state.pids], [1000, 1000, "1073741824", "0", "256"]);
    const [quota, period] = state.cpu.split(" ").map(Number); assert.ok(quota > 0 && quota === period);
    assert.deepEqual(state.interfaces, ["lo"]); assert.equal(state.socket, false); assert.deepEqual(state.forbiddenEnv, []);
    assert.equal(state.tmpBytes, 128 * 1024 * 1024);
    assert.equal(state.arch, process.arch);
    assert.deepEqual(Object.fromEntries(state.status.map((line) => line.split(/:\s*/u))), { CapEff: "0000000000000000", NoNewPrivs: "1", Seccomp: "2" });
    assert.ok(state.mounts.find((mount) => mount.at === "/").flags.split(",").includes("ro"));
    assert.equal(state.proxySocket, scenario.egress !== "none");
    assert.equal(state.proxy, scenario.egress === "none" ? null : "http://127.0.0.1:17801"); assert.equal(state.proxyLower, state.proxy);
    if (scenario.egress === "none") {
      const inventory = await targetInventory(scenario);
      assert.ok(inventory.volumes.every((item) => item.Labels["dev.eden.role"] !== "proxy-ipc"));
      assert.ok(inventory.networks.every((item) => item.Labels["dev.eden.role"] !== "egress"));
      await turn(scenario, relayAbsent);
    } else {
      assert.ok(state.mounts.find((mount) => mount.at === "/run/eden-proxy").flags.split(",").includes("ro"));
      const name = scenario.active.proxy.Mounts[0].Name;
      assert.equal((await inspect("volume", name)).Labels["dev.eden.birth"], scenario.active.config.proxyIpc.birth);
      const containers = (await docker(["container", "ls", "--all", "--quiet", "--no-trunc"])).split("\n").filter(Boolean);
      const consumers = (await Promise.all(containers.map((id) => inspect("container", id))))
        .flatMap((item) => item.Mounts.filter((mount) => mount.Name === name).map((mount) => ({ id: item.Id, rw: mount.RW, role: item.Config.Labels["dev.eden.role"] })));
      assert.deepEqual(consumers.filter((item) => item.rw).map((item) => item.id), [scenario.active.proxy.Id]);
      assert.ok(consumers.every((item) => item.rw ? item.role === "proxy" : item.role === "worker"));
      await turn(scenario, connectPolicy(["127.0.0.1:443", "registry.npmjs.org:80"], [403, 403]));
    }
    const { call: tools } = await turn(scenario, "node --version && npm --version && git --version && python3 --version && uname -m");
    assert.match(tools.stdout, /^v24\./u); assert.match(tools.stdout, /git version/u); assert.match(tools.stdout, /Python 3\./u);
    summary.phases.push({ id: "effective-worker-" + scenario.egress, ok: true, tools: tools.stdout.trim().split("\n"), workerImageId: scenario.active.d.sandbox.workerImageId,
      brokerImageId: scenario.active.broker.Image, ...(scenario.active.proxy ? { proxyImageId: scenario.active.proxy.Image } : {}), nodePin: nodeImage });
  }
  async function proveRaw(scenario) {
    const service = await inspect("container", scenario.active.d.container.id), broker = await inspect("container", scenario.active.broker.Id);
    const app = Object.values(service.NetworkSettings.Networks).find((network) => network.NetworkID === scenario.active.d.network.id);
    const control = Object.values(broker.NetworkSettings.Networks)[0];
    const witnessNonce = randomBytes(32).toString("hex"); values.push(witnessNonce);
    const witness = await own("container", ["create", "--name", `${prefix}-gateway-${++serial}`, "--label", `${proofKey}=${nonce}`, "--network", "host",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--env", "EDEN_TRANSACTION_WITNESS_NONCE",
      "--entrypoint", "node", nativeNodeImage, "-e", gatewayWitness(app.Gateway)], { env: { ...baseEnv, EDEN_TRANSACTION_WITNESS_NONCE: witnessNonce } });
    await docker(["start", witness]);
    await eventually(async () => assert.match(await docker(["logs", witness]), /ready/u));
    const targets = [{ host: app.IPAddress, port: 8080, kind: "app" }, { host: control.IPAddress, port: 17800, kind: "broker" },
      { host: bridgeGateway, port: 55458, kind: "postgres" }, { host: app.Gateway, port: 17859, kind: "gateway" }];
    for (const network of [app, control]) if (network.GlobalIPv6Address) targets.push({ host: network.GlobalIPv6Address, port: network === app ? 8080 : 17800, kind: network === app ? "app" : "broker" });
    const positive = async () => assert.equal(JSON.parse(await docker(["exec", service.Id, "node", "-e", positiveControls(targets)])).gatewayDigest, sha256(witnessNonce + "\n"));
    await positive();
    const { checks } = await turn(scenario, rawWorkerProbe(targets), { raw: true });
    await positive();
    summary.phases.push({ id: "raw-network-" + scenario.egress, ok: true, checks });
    await remove(infrastructure.find((receipt) => receipt.id === witness));
  }
  async function startHostDns() {
    const upstream = await readFile("/run/systemd/resolve/resolv.conf", "utf8").catch(() => readFile("/etc/resolv.conf", "utf8"));
    const kept = upstream.split("\n").filter((line) => /^(?:nameserver|search|options)\s/u.test(line) && !/^nameserver\s+127\./u.test(line));
    assert.ok(kept.some((line) => line.startsWith("nameserver")), "The runner has no non-loopback upstream resolver.");
    const child = spawn("sudo", ["-n", process.execPath, "-e", hostDnsWitness], { stdio: ["pipe", "pipe", "ignore"] });
    const lines = [];
    createInterface({ input: child.stdout }).on("line", (line) => lines.push(line));
    await eventually(() => assert.ok(lines.includes("ready")), 30_000);
    const link = await readlink("/etc/resolv.conf").catch(() => null);
    const original = join(root, "host-resolv.conf.original"), controlled = join(root, "host-resolv.conf");
    if (link === null) await writeFile(original, await readFile("/etc/resolv.conf"));
    await writeFile(controlled, [`nameserver ${hostDnsWitnessAddress}`, ...kept].join("\n") + "\n");
    await checked("sudo", ["-n", "cp", "--remove-destination", controlled, "/etc/resolv.conf"]);
    await checked("sudo", ["-n", "systemctl", "restart", "docker"], { env: baseEnv, timeout: 90_000 });
    await eventually(() => docker(["info", "--format", "{{.ID}}"]), 90_000);
    return {
      answer: (address) => child.stdin.write(JSON.stringify({ address }) + "\n"),
      queries: () => lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line).query),
      async stop() {
        if (link === null) await checked("sudo", ["-n", "cp", "--remove-destination", original, "/etc/resolv.conf"]);
        else await checked("sudo", ["-n", "ln", "-sfn", link, "/etc/resolv.conf"]);
        child.stdin.end();
      },
    };
  }
  async function proveDns(scenario) {
    const proxy = await inspect("container", scenario.active.proxy.Id);
    assert.equal(proxy.HostConfig.ReadonlyRootfs, true, "Eden must create the egress proxy read-only.");
    const network = Object.values(proxy.NetworkSettings.Networks)[0].NetworkID;
    const witness = await own("container", ["create", "--name", `${prefix}-dns-${++serial}`, "--label", `${proofKey}=${nonce}`, "--network", network,
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--entrypoint", "node", nativeNodeImage, "-e", tunnelWitness]);
    await docker(["start", witness]);
    await eventually(async () => assert.match(await docker(["logs", witness]), /ready/u));
    const address = Object.values((await inspect("container", witness)).NetworkSettings.Networks)[0].IPAddress;
    let stage = "lookup-before";
    hostDns.answer(address);
    try {
      const positive = `const a=require('node:assert/strict'),dns=require('node:dns/promises');(async()=>{for(const host of ['private.test','mixed.test']){const all=await dns.lookup(host,{all:true});a.ok(all.some(x=>x.address===${JSON.stringify(address)}));if(host==='mixed.test')a.ok(all.some(x=>x.address==='93.184.216.34'))}console.log('controlled-dns-proved')})().catch(()=>process.exit(1));`;
      await docker(["exec", proxy.Id, "node", "-e", positive]);
      stage = "policy-turn";
      await turn(scenario, connectPolicy(["private.test:443", "mixed.test:443"], [403, 403]));
      stage = "lookup-after";
      await docker(["exec", proxy.Id, "node", "-e", positive]);
      stage = "no-tunnel";
      assert.ok(!(await docker(["logs", witness])).includes("unexpected-tunnel"), "The proxy reached a controlled private destination.");
      summary.phases.push({ id: "controlled-dns-route", resolver: "engine-upstream", proxyReadOnly: true,
        witnessQueries: [...new Set(hostDns.queries())].sort() });
    } catch (error) {
      const running = await inspect("container", proxy.Id).then((item) => item.State.Running, () => null);
      summary.phases.push({ id: "controlled-dns-failure", stage, proxyRunning: running });
      throw error;
    } finally {
      hostDns.answer(null);
      await remove(infrastructure.find((receipt) => receipt.id === witness));
    }
  }
  const seconds = (from) => Math.round((Date.now() - from) / 100) / 10;
  async function brokerAdmin(id, op) {
    return JSON.parse(await docker(["exec", id, "node", "/opt/eden-sandbox/admin.mjs", op]));
  }
  async function brokerStatus(id) {
    const { admission, reconciled, active } = await brokerAdmin(id, "status");
    return { admission, reconciled, active };
  }
  async function bootAdmitted(id, timeout = 120_000) {
    const status = await eventually(async () => {
      const value = await brokerAdmin(id, "status");
      assert.equal(value.admission, "open"); assert.equal(value.reconciled, true);
      return value;
    }, timeout);
    const receipt = JSON.parse(await docker(["exec", id, "cat", "/var/lib/eden-sandbox/boot.json"]));
    assert.equal(receipt.version, 1); assert.equal(receipt.admission, "open"); assert.equal(receipt.epoch, status.epoch);
    return status;
  }
  const restartMarkers = [
    ["graphile-graceful-start", /attempting global graceful shutdown/u],
    ["graphile-graceful-complete", /Global graceful shutdown complete/u],
    ["graphile-forceful", /attempting global forceful shutdown/u],
    ["graphile-shutdown-error", /Error occurred during graceful shutdown/u],
    ["graphile-release-failed", /Failed to release job|failed to release/iu],
    ["world-lost-lock", /\[world-postgres\] Lost the lock/u],
    ["world-released", /\[world-postgres\] Released \d+ Graphile job/u],
    ["postgres-admin-shutdown", /terminating connection due to administrator command|57P01/u],
    ["postgres-refused", /ECONNREFUSED/u],
    ["postgres-connection-ended", /Connection terminated|connection terminated unexpectedly/iu],
    ["srvx-closed", /Server closed successfully/u],
    ["child-exited", /Built server process exited/u],
  ];
  const stepKind = (name) => /idle/iu.test(name ?? "") ? "idle" : /sandbox/iu.test(name ?? "") ? "sandbox" : /bash|tool|call/iu.test(name ?? "") ? "tool" :
    /turn|model|agent|session/iu.test(name ?? "") ? "turn" : "other";
  const jobKind = (name) => /flows_executor$/u.test(name) ? "flows_executor" : /flows$/u.test(name) ? "flows" : name ? "other" : null;
  async function leaseState(scenario, strict = false) {
    let rows;
    try {
      rows = (await query(scenario.database, `select 'lease', count(*)::text, '' from workflow.workflow_run_delivery_leases where run_id = '${scenario.session}'
union all select 'owner', case when j.locked_at is null then 'free' else 'held' end, t.identifier from workflow.workflow_run_delivery_leases l
  join graphile_worker._private_jobs j on j.id = l.owner_job_id join graphile_worker._private_tasks t on t.id = j.task_id where l.run_id = '${scenario.session}'
union all select 'locked', count(*)::text, t.identifier from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
  where j.locked_at is not null group by t.identifier
union all select 'running-step', count(*)::text, step_name from workflow.workflow_steps where run_id = '${scenario.session}' and status::text = 'running' group by step_name;`)).split("\n").filter(Boolean).map((line) => line.split("|"));
    } catch (error) {
      if (strict) throw error;
      return { lease: "unknown" };
    }
    const count = rows.find(([kind]) => kind === "lease")?.[1];
    const owner = rows.find(([kind]) => kind === "owner");
    const locked = {};
    const runningSteps = {};
    for (const [kind, value, name] of rows) {
      if (!/^\d{1,6}$/u.test(value)) continue;
      if (kind === "locked") locked[jobKind(name)] = (locked[jobKind(name)] ?? 0) + Number(value);
      if (kind === "running-step") runningSteps[stepKind(name)] = (runningSteps[stepKind(name)] ?? 0) + Number(value);
    }
    return { lease: count === "0" ? "missing" : count === "1" ? "present" : "unknown",
      ownerLock: owner ? (["held", "free"].includes(owner[1]) ? owner[1] : "unknown") : count === "1" ? "gone" : null,
      ownerKind: owner ? jobKind(owner[2]) : null, lockedJobs: locked, runningSteps };
  }
  async function sessionWorkers(scenario) {
    const hash = sha256(JSON.stringify([scenario.active.config.instance, "eden-docker", scenario.session]));
    return (await targetInventory(scenario)).containers
      .filter((item) => item.Config.Labels["dev.eden.role"] === "worker" && item.Config.Labels["dev.eden.session"] === hash && item.State.Running)
      .map((item) => item.Id).sort();
  }
  async function survives() {
    assert.equal((await inspect("container", foreign)).State.Running, true);
    assert.equal((await inspect("volume", foreignVolume)).Labels[proofKey], nonce);
    assert.equal(await docker(["exec", foreign, "cat", "/workspace/foreign-marker"]), "unrelated-fixture-survives");
    assert.equal((await inspect("container", postgres)).State.Running, true);
  }
  async function discoverCrashPlan(command) {
    phase = "crash-discover-" + command;
    const baseline = await newScenario("baseline-" + command);
    let started = Date.now();
    if (command !== "deploy") { await deployment(baseline, await invoke(baseline, "deploy")); await marker(baseline, true); }
    const deploySeconds = seconds(started);
    started = Date.now();
    const traced = await invoke(baseline, command === "update" ? "deploy" : command);
    const operationSeconds = seconds(started);
    if (command === "destroy") { assert.equal(traced.value.ok, true); await destroyed(baseline); }
    else await deployment(baseline, traced);
    await cleanupScenario(baseline);
    const points = traced.events.filter((event) => event.event === "checkpoint" && event.when === "before");
    const { keys, intents } = crashKeys(points, stepClasses);
    summary.plans[command] = { command, steps: points.length, start: points[0].key, keys, intents,
      deploySeconds: command === "deploy" ? operationSeconds : deploySeconds, operationSeconds };
    assert.ok(points.some((point) => point.key.includes("canary-")) || command === "destroy", "The crash trace did not include the real canary evidence.");
    assert.ok(points.some((point) => point.key.startsWith("engine:")) && points.some((point) => point.key.startsWith("file:")));
  }
  async function crashAt(command, selection) {
    const { key, ordinal, when } = selection;
    phase = `crash-${command}-${key}-${ordinal}-${when}`;
    const started = Date.now();
    const scenario = await newScenario(phase);
    if (command !== "deploy") { await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true); }
    const setupSeconds = seconds(started);
    const prior = scenario.active;
    const priorEvidence = await filesBelow(scenario.targetRoot);
    const interrupted = await invoke(scenario, command === "update" ? "deploy" : command, { fault: { key, ordinal, when, action: "crash" }, expectCrash: true });
    const before = await snapshot(scenario, command !== "destroy", priorEvidence);
    const rerunStarted = Date.now();
    const rerun = await invoke(scenario, command === "update" ? "deploy" : command);
    const rerunSeconds = seconds(rerunStarted);
    const recovery = recoveryResult(rerun.value);
    const after = await snapshot(scenario, command !== "destroy", priorEvidence);
    const writers = proveSingleWriter([...interrupted.events, ...rerun.events]);
    const destruction = rerun.value.ok && command === "destroy" ? await destroyed(scenario) : undefined;
    if (prior) {
      const previous = before.containers.find((item) => item.id === prior.service.Id);
      const later = after.containers.find((item) => item.id === prior.service.Id);
      if (command === "update" && !before.quiescence) {
        assert.equal(previous?.running, true, "A pre-quiescence failure stopped the predecessor.");
        if (!rerun.value.ok) assert.equal(later?.running, true);
      }
      if (previous && !previous.running) assert.ok(!later?.running, "A rerun resurrected the predecessor after quiescence.");
      if (before.quiescence && previous && !previous.running) assert.equal(previous.restart, "no");
    }
    if (rerun.value.ok && command !== "destroy") await deployment(scenario, rerun);
    const cleared = !rerun.value.ok && command === "destroy" && before.current !== null && after.current === null &&
      await provedCurrentClear({ events: rerun.events, call: rerun.call, pointer: before.current,
        readEvidence: (name) => readNewEvidence(scenario.targetRoot, name + ".json", priorEvidence) });
    assert.ok(rerun.value.ok || before.current === after.current || cleared, "A refused rerun changed CURRENT without its bound verified clear.");
    await cleanupScenario(scenario); await survives();
    const record = { key, ordinal, when, point: selection.point, stepClass: selection.stepClass, recovery, code: rerun.value.error?.code ?? null,
      observations: { quiescence: before.quiescence, currentUnchangedOnRefusal: rerun.value.ok || before.current === after.current,
        currentClearedWithProof: cleared, singleWriter: writers.singleWriter, writerSamples: writers.samples, writerTransitions: writers.transitions,
        ...(destruction ? { destroy: destruction } : {}), databasePreserved: true, workspace: after.workspace, predecessorNotResurrected: true },
      seconds: { setup: setupSeconds, rerun: rerunSeconds, total: seconds(started) } };
    summary.crashes.push(record);
    return record;
  }
  async function crashShard(command) {
    const plan = JSON.parse(await readFile(process.env.EDEN_CRASH_PLAN, "utf8"));
    const shard = Number(process.env.EDEN_CRASH_SHARD);
    const assigned = plan.selections.filter((selection) => selection.arch === nativeArch && selection.command === command && selection.shard === shard);
    assert.ok(assigned.length > 0, "This crash shard has no assigned points.");
    summary.coverage = { arch: nativeArch, command, shard, shards: assigned[0].shards, seed: plan.seed, planSha256: sha256(JSON.stringify(plan.selections)),
      selected: assigned.length, crashed: 0 };
    for (const selection of assigned) {
      await crashAt(command, selection);
      summary.coverage.crashed++;
    }
  }
  async function refusedBeforeDowntime(scenario, operation) {
    const before = scenario.active;
    const response = await operation();
    assert.equal(response.value.ok, false, "A changed policy or disputed resource must be refused.");
    assert.equal(response.value.deployment, undefined);
    assert.equal(await current(scenario), before.generation);
    await proveServingPredecessor(before, { inspect, health, docker });
    await snapshot(scenario);
    return response;
  }
  async function negativeTransactions() {
    const trace = await newScenario("fault-trace", "registries");
    const initial = await invoke(trace, "deploy");
    await deployment(trace, initial); await marker(trace, true);
    const update = await invoke(trace, "deploy"); await deployment(trace, update);
    const { before, point: canary } = canaryCheckpoint(update.events);
    for (const [when, action] of [["before", "deny"], ["after", "lost-reply"], ["before", "broker-down"]]) {
      const scenario = await newScenario("failed-canary-" + action, "registries");
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      const prior = scenario.active;
      const fault = { key: canary.key, ordinal: canary.ordinal, when, action };
      const failed = await invoke(scenario, "deploy", { fault });
      assert.ok(await lstat(scenario.fired).then(() => true, () => false));
      if (action === "broker-down") assert.ok(failed.events.some((event) => event.event === "broker-down-health-green" && event.ok));
      assert.equal(failed.value.ok, false); assert.equal(failed.value.deployment, undefined);
      assert.equal(await current(scenario), prior.generation, "A failed canary must not promote CURRENT.");
      const state = await snapshot(scenario);
      const old = state.containers.find((item) => item.id === prior.service.Id);
      assert.ok(!old?.running, "A failed post-quiescence canary must not resurrect the predecessor.");
      if (old) assert.equal(old.restart, "no");
      for (const item of (await targetInventory(scenario)).containers.filter((item) => item.Config.Labels["dev.eden.role"] === "broker" && item.State.Running)) {
        assert.equal(JSON.parse(await docker(["exec", item.Id, "node", "/opt/eden-sandbox/admin.mjs", "status"])).admission, "fenced");
      }
      const rerunNamed = failed.value.error.remediation.includes("transaction-driver.mjs deploy");
      if (rerunNamed) {
        const rerun = await invoke(scenario, "deploy");
        assert.equal(rerun.value.ok, true, "A remediation that names the rerun must name one that completes.");
        await deployment(scenario, rerun);
      }
      summary.faults.push({ id: "failed-real-canary-" + action, ok: true, noPromotion: true, databasePreserved: true, workspacePreserved: true, predecessorNotResurrected: true,
        rerun: rerunNamed ? "completed" : "not-advised", ...(action === "broker-down" ? { brokerDownHealthGreen: true } : {}) });
      await destroy(scenario); await cleanupScenario(scenario);
    }
    const quiesce = update.events.findIndex((event) => event.when === "after" && /quiesce-intent\.json/u.test(event.key ?? ""));
    const losses = update.events.filter((event, index) => event.event === "checkpoint" && event.when === "before" &&
      (/^engine:exec:admin-(?:fence|drain|admit):/u.test(event.key) || index > quiesce && index < before && /^engine:start:/u.test(event.key)));
    assert.ok(losses.some((point) => point.key.includes("admin-fence")) && losses.some((point) => point.key.includes("admin-admit")));
    for (const point of losses) {
      const scenario = await newScenario("lost-reply-" + point.key + "-" + point.ordinal, "registries");
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      const prior = scenario.active;
      const failed = await invoke(scenario, "deploy", { fault: { key: point.key, ordinal: point.ordinal, when: "after", action: "lost-reply" } });
      assert.ok(await lstat(scenario.fired).then(() => true, () => false));
      const observed = await snapshot(scenario);
      if (failed.value.ok) await deployment(scenario, failed);
      else {
        recoveryResult(failed.value);
        if (observed.current !== prior.generation) assert.equal(failed.value.deployment?.status, "deployed", "A post-promotion error must retain its proved deployment.");
      }
      const rerun = await invoke(scenario, "deploy"), recovery = recoveryResult(rerun.value);
      if (!failed.value.ok && failed.value.error.remediation.includes("transaction-driver.mjs deploy")) {
        assert.equal(rerun.value.ok, true, "A remediation that names the rerun must name one that completes.");
      }
      const later = await snapshot(scenario);
      const old = observed.containers.find((item) => item.id === prior.service.Id);
      if (!old?.running) assert.ok(!later.containers.find((item) => item.id === prior.service.Id)?.running);
      if (rerun.value.ok) await deployment(scenario, rerun);
      if (point.key.startsWith("engine:start:")) {
        const started = failed.events.find((event) => event.when === "before" && event.key === point.key && event.ordinal === point.ordinal);
        const attempts = (await readEvents(scenario.journal)).filter((event) => event.when === "before" && event.key === point.key && event.ref === started.ref);
        assert.equal(attempts.length, 1, "A lost start reply must not cause a second execution of the same helper.");
      }
      summary.faults.push({ id: "lost-reply-" + point.key, ordinal: point.ordinal, ok: true, recovery, databasePreserved: true, workspacePreserved: true, predecessorNotResurrected: true });
      await cleanupScenario(scenario);
    }
    const probe = losses.find((point) => point.key === "engine:start:probe");
    assert.ok(probe, "The update trace must start the migration probe after quiescence.");
    const probeIndex = update.events.indexOf(probe);
    const brokerRemove = { key: "engine:rm:broker", when: "before", action: "crash", ordinal: 1 + update.events.filter((event, index) =>
      index < probeIndex && event.event === "checkpoint" && event.when === "before" && event.key === "engine:rm:broker").length };
    {
      const scenario = await newScenario("crash-failed-candidate-broker-remove", "registries");
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      const prior = scenario.active;
      await invoke(scenario, "deploy", { faults: [brokerRemove, { key: probe.key, ordinal: probe.ordinal, when: "after", action: "lost-reply" }], expectCrash: true });
      const observed = await snapshot(scenario);
      assert.equal(observed.current, prior.generation, "A crash in the failed candidate's cleanup must not promote CURRENT.");
      assert.ok(!observed.containers.find((item) => item.id === prior.service.Id)?.running);
      const rerun = await invoke(scenario, "deploy"), recovery = recoveryResult(rerun.value);
      assert.ok(!(await snapshot(scenario)).containers.find((item) => item.id === prior.service.Id)?.running);
      if (rerun.value.ok) await deployment(scenario, rerun);
      else assert.equal(await current(scenario), prior.generation, "A refused rerun must leave CURRENT unchanged.");
      summary.faults.push({ id: "crash-failed-candidate-broker-remove", key: brokerRemove.key, ordinal: brokerRemove.ordinal, ok: true, recovery,
        code: rerun.value.error?.code ?? null, databasePreserved: true, workspacePreserved: true, predecessorNotResurrected: true });
      await cleanupScenario(scenario);
    }
    for (const [action, key] of [
      ["disk-low", "engine:start:offline-disk:probe"],
      ["helper-mount-escape", "engine:container:inspect:offline-disk:probe"],
    ]) {
      const point = initial.events.find((event) => event.when === "before" && event.key === key);
      assert.ok(point, "The first-deployment trace must contain the exact offline disk helper observation.");
      const scenario = await newScenario(action, "registries");
      assert.equal(await current(scenario), null);
      const failed = await invoke(scenario, "deploy", { fault: { key: point.key, ordinal: point.ordinal, when: "after", action } });
      assert.ok(await lstat(scenario.fired).then(() => true, () => false));
      assert.equal(failed.value.ok, false); assert.equal(failed.value.deployment, undefined);
      if (action === "disk-low") assert.equal(failed.value.error.code, "EVE_DOCKER_SANDBOX_DISK");
      const observed = await snapshot(scenario);
      assert.equal(observed.current, null); assert.equal(observed.quiescence, false); assert.equal(observed.workspace, "not-created");
      assert.ok(observed.containers.every((item) => !["service", "broker", "proxy", "worker"].includes(item.role)),
        "An offline capacity refusal must not create a production service, broker, proxy, or worker.");
      assert.equal((await targetInventory(scenario)).volumes.filter((item) => item.Labels["dev.eden.role"] === "workspace").length, 0);
      summary.faults.push({ id: action, ok: true, stage: "first-deploy", noPriorTarget: true, noQuiescence: true, noPromotion: true,
        databasePreserved: true, workspace: "not-created" });
      await cleanupScenario(scenario);
    }
    for (const [action, point, preQuiescence] of [
      ["ledger-missing", update.events.find((event) => event.when === "before" && event.key === "engine:volume:inspect:ledger"), true],
      ["ledger-corrupt", update.events.find((event) => event.when === "before" && event.key === "engine:start:offline-inventory:probe"), false],
      ["ledger-incomplete", update.events.find((event) => event.when === "before" && event.key === "engine:start:offline-inventory:probe"), false],
    ]) {
      assert.ok(point, "The real trace must prove the exact public helper observation selected for refusal.");
      const scenario = await newScenario(action, "registries");
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      const prior = scenario.active;
      const ledger = (await targetInventory(scenario)).volumes.find((item) => item.Labels["dev.eden.role"] === "ledger");
      const operation = () => invoke(scenario, "deploy", { fault: { key: point.key, ordinal: point.ordinal, when: "after", action } });
      const failed = preQuiescence ? await refusedBeforeDowntime(scenario, operation) : await operation();
      assert.ok(await lstat(scenario.fired).then(() => true, () => false));
      assert.equal(failed.value.ok, false); assert.equal(failed.value.deployment, undefined);
      assert.equal(await current(scenario), prior.generation);
      assert.deepEqual(await inspect("volume", ledger.Name), ledger, "A disputed ledger observation must not delete or replace the real ledger.");
      const observed = await snapshot(scenario);
      if (!preQuiescence) {
        const old = observed.containers.find((item) => item.id === prior.service.Id);
        assert.ok(!old?.running, "An incomplete or corrupt post-quiescence export must not resurrect old Eve.");
        if (old) assert.equal(old.restart, "no");
        assert.ok(failed.events.every((event) => !(event.when === "before" && /^engine:volume:rm:(?:workspace|ledger|proxy-ipc)$/u.test(event.key ?? ""))));
      }
      summary.faults.push({ id: action, ok: true, preQuiescence, noPromotion: true, ledgerPreserved: true, databasePreserved: true, workspacePreserved: true });
      await cleanupScenario(scenario);
    }
    const dryLoadPoints = initial.events.filter((event) => event.when === "before" && event.key === "engine:exec:dry-load:probe");
    assert.equal(dryLoadPoints.length, 1, "The real initial build must dry-load its bound compiled root exactly once.");
    const dryLoadScenario = await newScenario("real-root-import-dry-load");
    await deployment(dryLoadScenario, await invoke(dryLoadScenario, "deploy")); await marker(dryLoadScenario, true);
    const literalPath = join(dryLoadScenario.project, "agent/sandbox/sandbox.ts"), literal = await readFile(literalPath);
    const response = await refusedBeforeDowntime(dryLoadScenario, () => invoke(dryLoadScenario, "deploy", {
      fault: { key: dryLoadPoints[0].key, ordinal: dryLoadPoints[0].ordinal, when: "before", action: "dry-load-import" },
    }));
    assert.ok(await lstat(dryLoadScenario.fired).then(() => true, () => false));
    assert.deepEqual(await readFile(literalPath), literal, "The authored sandbox must remain an unchanged supported literal.");
    assert.ok(response.events.some((event) => event.event === "dry-load-import-fault" && event.boundRootOnly && event.immutableImageObserved));
    assert.equal(response.value.error.code, "EVE_DOCKER_SANDBOX_PROBE");
    assert.ok(response.events.some((event) => event.event === "canary-verdict" && event.inputStage === "dry-load" && event.ok === false && event.code === "EVE_DOCKER_SANDBOX_PROBE" && event.stage === "load"),
      "The unchanged production helper must report the real compiled-root import failure at load.");
    assert.ok(response.events.every((event) => !/quiesce-intent\.json/u.test(event.key ?? "")));
    await marker(dryLoadScenario);
    summary.faults.push({ id: "real-root-import-dry-load", ok: true, beforeDowntime: true, literalUnchanged: true, currentPreserved: true, databasePreserved: true, workspacePreserved: true });
    await destroy(dryLoadScenario); await cleanupScenario(dryLoadScenario);
    for (const [id, alter, restore] of [
      ["reserved-runtime-name", async (scenario) => {
        scenario.originalEnv = await readFile(scenario.envFile);
        const needle = randomBytes(24).toString("hex"); values.push(needle);
        await writeFile(scenario.envFile, scenario.originalEnv + `EDEN_SANDBOX_BROKER_TOKEN=${needle}\n`);
      }, async (scenario) => writeFile(scenario.envFile, scenario.originalEnv)],
      ["provider-pin", async (scenario) => {
        scenario.originalManifest = await readFile(join(scenario.project, "package.json"));
        const manifest = JSON.parse(scenario.originalManifest); manifest.dependencies["@moinulmoin/eden-sandbox-docker"] = "0.0.0";
        await writeFile(join(scenario.project, "package.json"), JSON.stringify(manifest) + "\n");
      }, async (scenario) => writeFile(join(scenario.project, "package.json"), scenario.originalManifest)],
      ["protocol-selection", async (scenario) => {
        const path = join(scenario.project, "agent/sandbox/sandbox.ts"); scenario.originalSandbox = await readFile(path);
        await writeFile(path, sandboxSource("none").replace('egress: "none"', 'egress: "none", protocol: 2'));
      }, async (scenario) => writeFile(join(scenario.project, "agent/sandbox/sandbox.ts"), scenario.originalSandbox)],
      ["database-fingerprint", async (scenario) => {
        scenario.originalEnv = await readFile(scenario.envFile);
        const changed = scenario.originalEnv.toString().replace(`/${scenario.database}\n`, "/postgres\n"); values.push(changed.split("\n")[0].split("=").slice(1).join("="));
        await writeFile(scenario.envFile, changed);
      }, async (scenario) => writeFile(scenario.envFile, scenario.originalEnv)],
    ]) {
      const scenario = await newScenario(id);
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      await alter(scenario);
      await refusedBeforeDowntime(scenario, () => invoke(scenario, "deploy"));
      await restore(scenario); await marker(scenario);
      summary.faults.push({ id, ok: true, beforeDowntime: true, currentPreserved: true, databasePreserved: true, workspacePreserved: true });
      await destroy(scenario); await cleanupScenario(scenario);
    }
    const legacySandbox = await readFile(join(repository, "validation/eve-compat/latest/agent/sandbox.ts"), "utf8");
    for (const direction of ["real-to-legacy", "legacy-to-real"]) {
      const scenario = await newScenario(direction);
      const paths = ["agent/sandbox/sandbox.ts", "agent/subagents/child/sandbox.ts"].map((path) => join(scenario.project, path));
      if (direction === "real-to-legacy") {
        await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
        for (const path of paths) await writeFile(path, legacySandbox);
      } else {
        for (const path of paths) await writeFile(path, legacySandbox);
        const initialLegacy = await invoke(scenario, "deploy", { validationMode: "legacy" });
        assert.equal(initialLegacy.value.ok, true);
        const d = initialLegacy.value.deployment;
        assert.equal(d.status, "deployed"); assert.equal(d.sandbox, undefined); assert.ok(d.volume?.name);
        scenario.active = { d, service: await inspect("container", d.container.id), generation: await current(scenario) };
        await health(d.origin);
        for (const path of paths) await writeFile(path, sandboxSource("none"));
      }
      const failed = await refusedBeforeDowntime(scenario, () => invoke(scenario, "deploy", {
        validationMode: direction === "real-to-legacy" ? "legacy" : "real",
      }));
      assert.equal(failed.value.error.code, "EVE_DOCKER_SANDBOX_SWITCH");
      for (const path of paths) await writeFile(path, direction === "real-to-legacy" ? sandboxSource("none") : legacySandbox);
      if (direction === "real-to-legacy") { await marker(scenario); await destroy(scenario); }
      else {
        await rm(scenario.envFile, { force: true });
        const first = await invoke(scenario, "destroy", { validationMode: "legacy" });
        assert.equal(first.value.ok, true); assert.equal(first.value.status, "destroyed");
        await destroyed(scenario);
        const second = await invoke(scenario, "destroy", { validationMode: "legacy" });
        assert.equal(second.value.ok, true); assert.equal(second.value.status, "absent");
        await destroyed(scenario);
        assert.equal(await query(scenario.database, "SELECT value FROM eden_transaction_witness;"), scenario.databaseMarker);
      }
      summary.faults.push({ id: direction, ok: true, refusedBeforeDowntime: true, noPromotion: true, databasePreserved: true });
      await cleanupScenario(scenario);
    }
    for (const role of ["control", "network", "ledger", "egress", "proxy-ipc"]) {
      const scenario = await newScenario("stopped-consumer-" + role, "registries");
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      const inventory = await targetInventory(scenario);
      const volume = inventory.volumes.find((item) => item.Labels["dev.eden.role"] === role);
      const network = inventory.networks.find((item) => item.Labels["dev.eden.role"] === role);
      assert.ok(volume || network);
      const helper = await own("container", ["create", "--name", `${prefix}-consumer-${++serial}`, "--label", `${proofKey}=${nonce}`,
        "--network", network ? network.Id : "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        ...(volume ? ["--mount", `type=volume,source=${volume.Name},target=/observed,readonly,volume-nocopy`] : []),
        "--entrypoint", "sleep", nativeNodeImage, "infinity"]);
      const receipt = infrastructure.find((item) => item.id === helper);
      scenario.extras.push(receipt);
      assert.equal((await inspect("container", helper)).State.Running, false);
      await refusedBeforeDowntime(scenario, () => invoke(scenario, "deploy"));
      assert.equal((await inspect("container", helper)).State.Running, false);
      await remove(receipt); scenario.extras = [];
      summary.faults.push({ id: "unknown-stopped-" + role + "-consumer", ok: true, refusedBeforeDowntime: true, foreignConsumerUntouched: true });
      await destroy(scenario); await cleanupScenario(scenario);
    }
    for (const action of ["short-id", "wrong-id", "empty-id"]) {
      const point = initial.events.find((event) => event.event === "checkpoint" && event.when === "before" && event.key === "engine:create:broker");
      assert.ok(point);
      const scenario = await newScenario(action, "registries");
      const result = await invoke(scenario, "deploy", { fault: { key: point.key, ordinal: point.ordinal, when: "after", action } });
      assert.ok(await lstat(scenario.fired).then(() => true, () => false));
      assert.equal(result.value.ok, false); assert.equal(result.value.deployment, undefined); assert.equal(await current(scenario), null);
      const repeat = await invoke(scenario, "deploy"); recoveryResult(repeat.value);
      assert.equal(repeat.value.ok, false);
      const created = (await readEvents(scenario.journal)).filter((event) => event.event === "resource" && event.role === "broker");
      assert.equal(created.length, 1, "An unreceipted create must not be retried or adopted.");
      summary.faults.push({ id: "create-" + action, ok: true, noPromotion: true, noDuplicateCreate: true, recovery: "evidence-refusal" });
      await cleanupScenario(scenario);
    }
    for (const [id, point, action] of [
      ["engine-drift", initial.events.find((event) => event.event === "checkpoint" && event.when === "before" && event.key.startsWith("engine:info:")), "engine-drift"],
      ["disputed-ledger-birth", update.events.find((event) => event.event === "checkpoint" && event.when === "before" && event.key === "engine:volume:inspect:ledger"), "birth-mismatch"],
    ]) {
      assert.ok(point, "The real trace must contain the read selected for an engine fault.");
      const scenario = await newScenario(id, "registries");
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      await refusedBeforeDowntime(scenario, () => invoke(scenario, "deploy", { fault: { key: point.key, ordinal: point.ordinal, when: "after", action } }));
      assert.ok(await lstat(scenario.fired).then(() => true, () => false));
      summary.faults.push({ id, ok: true, beforeDowntime: true, noPromotion: true });
      await destroy(scenario); await cleanupScenario(scenario);
    }
    const deletionTrace = await destroy(trace); await cleanupScenario(trace); await survives();
    const deletes = [...new Map(deletionTrace.events.filter((event) => event.event === "checkpoint" && event.when === "before" &&
      /^engine:(?:rm|volume:rm|network:rm):/u.test(event.key)).map((event) => [event.key, event])).values()];
    for (const point of deletes) {
      const scenario = await newScenario("lost-delete-" + point.key, "registries");
      await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true);
      const failed = await invoke(scenario, "destroy", { fault: { key: point.key, ordinal: 1, when: "after", action: "lost-reply" } });
      assert.ok(await lstat(scenario.fired).then(() => true, () => false));
      if (failed.value.ok) await destroyed(scenario);
      await snapshot(scenario, false);
      const rerun = await invoke(scenario, "destroy"), recovery = recoveryResult(rerun.value);
      const destruction = rerun.value.ok ? await destroyed(scenario) : undefined;
      if (!rerun.value.ok) assert.equal(failed.value.ok, false);
      const removed = failed.events.find((event) => event.when === "before" && event.key === point.key && event.ordinal === 1);
      const attempts = (await readEvents(scenario.journal)).filter((event) => event.when === "before" && event.key === point.key && event.ref === removed.ref);
      assert.equal(attempts.length, 1, "A lost delete reply must use a complete absence proof, never repeat the delete.");
      summary.faults.push({ id: "lost-delete-" + point.key, ok: true, recovery, noDuplicateDelete: true, databasePreserved: true,
        ...(destruction ? { destroy: destruction } : {}) });
      await cleanupScenario(scenario);
    }
  }
  const privateValues = () => [...values, nonce, engineId, bridgeGateway,
    ...scenarios.flatMap((scenario) => [scenario.session, scenario.databaseMarker, scenario.marker.toString("base64")])];
  const interrupted = () => {
    summary.error = { code: "DOCKER_TRANSACTION_PROOF_INTERRUPTED", phase,
      remediation: "The job was cancelled or reached its time limit in the named phase. Inspect that phase's timeouts before rerunning." };
    try { if (output) writeFileSync(output, publicSummary(summary, privateValues()) + "\n", { mode: 0o600 }); } finally { process.exit(1); }
  };
  process.once("SIGINT", interrupted); process.once("SIGTERM", interrupted);
  try {
    secretScanner = await secretCollector(secretSocket, values);
    summary.head = await checked("git", ["rev-parse", "HEAD"], { cwd: repository });
    const info = JSON.parse(await docker(["info", "--format", "{{json .}}"]));
    assert.equal(info.OSType, "linux"); assert.match(info.ServerVersion, /^28\./u); assert.equal(info.CgroupVersion, "2");
    const bridge = await inspect("network", "bridge");
    const gateway = bridge.IPAM.Config.find((item) => /^\d+\.\d+\.\d+\.\d+$/u.test(item.Gateway ?? ""))?.Gateway;
    assert.ok(gateway);
    engineId = info.ID; bridgeGateway = gateway;
    summary.engine = { version: info.ServerVersion, architecture: info.Architecture, cgroupVersion: info.CgroupVersion };
    phase = "engine-platform-manifests";
    const images = await nodePlatformImages(docker, nativeArch);
    nativeNodeImage = images.native;
    summary.platform.nodeManifests = images;
    phase = "engine-pull-postgres";
    await docker(["pull", "postgres:16"]);
    phase = "engine-pull-eve-node";
    await docker(["pull", "--platform", "linux/amd64", images.eve]);
    const eveNode = await inspect("image", images.eve);
    assert.equal(eveNode.Os, "linux"); assert.equal(eveNode.Architecture, "amd64");
    assert.match(eveNode.Id, /^sha256:[a-f0-9]{64}$/u);
    phase = "engine-emulation";
    const emulation = await own("container", ["create", "--name", `${prefix}-emulation`, "--label", `${proofKey}=${nonce}`,
      "--network", "none", "--platform", "linux/amd64", "--entrypoint", "node", eveNode.Id, "-e", "if(process.arch!=='x64')process.exit(1)"]);
    await docker(["start", "--attach", emulation]);
    assert.equal((await inspect("container", emulation)).State.ExitCode, 0);
    await remove(infrastructure.find((receipt) => receipt.id === emulation));
    if (nativeArch !== "amd64") {
      phase = "engine-pull-native-node";
      await docker(["pull", "--platform", `linux/${nativeArch}`, nativeNodeImage]);
      const nativeNode = await inspect("image", nativeNodeImage);
      assert.equal(nativeNode.Os, "linux"); assert.equal(nativeNode.Architecture, nativeArch);
      assert.match(nativeNode.Id, /^sha256:[a-f0-9]{64}$/u);
    }
    phase = "engine-foreign-control";
    foreignVolume = await own("volume", ["volume", "create", "--label", `${proofKey}=${nonce}`, `${prefix}-foreign`]);
    foreign = await own("container", ["create", "--name", `${prefix}-foreign`, "--label", `${proofKey}=${nonce}`, "--network", "none", "--restart", "unless-stopped",
      "--mount", `type=volume,source=${foreignVolume},target=/workspace`, "--entrypoint", "sh", nativeNodeImage,
      "-c", "printf unrelated-fixture-survives > /workspace/foreign-marker; exec sleep infinity"]);
    await docker(["start", foreign]);
    phase = "engine-postgres";
    const postgresVolume = await own("volume", ["volume", "create", "--label", `${proofKey}=${nonce}`, `${prefix}-postgres`]);
    postgres = await own("container", ["create", "--name", `${prefix}-postgres`, "--label", `${proofKey}=${nonce}`, "--restart", "unless-stopped",
      "--stop-signal", "SIGTERM", "--stop-timeout", "60", "--publish", `${gateway}:55458:5432`, "--env", "POSTGRES_PASSWORD", "--env", "POSTGRES_INITDB_ARGS",
      "--mount", `type=volume,source=${postgresVolume},target=/var/lib/postgresql/data`,
      "postgres:16"], { env: { ...baseEnv, POSTGRES_PASSWORD: password, POSTGRES_INITDB_ARGS: "--auth-host=scram-sha-256" } });
    await docker(["start", postgres]);
    await eventually(async () => assert.equal(await query("postgres", "SELECT 1;"), "1"));
    summary.postgres = { imageId: (await inspect("container", postgres)).Image, version: await query("postgres", "SHOW server_version;") };
    if (selectedSuite === "crash-discover") {
      summary.plans = {};
      for (const command of crashCommands) await step("crash-discover-" + command, () => discoverCrashPlan(command));
      assert.ok(crashCommands.every((command) => Object.values(summary.plans[command].keys).every((entry) => entry.stepClass !== "unclassified")),
        "A crash step key was not classified from the code path that ran it.");
    } else if (selectedSuite.startsWith("crash-")) await step(selectedSuite, () => crashShard(selectedSuite.slice(6)));
    else {
      phase = "engine-host-dns";
      hostDns = await startHostDns();
      await eventually(async () => { assert.equal(await query("postgres", "SELECT 1;"), "1"); await survives(); }, 120_000);
      if (selectedSuite === "failures") await step("transaction-failures-and-surviving-evidence", negativeTransactions);
      else for (const egress of ["none", "registries", "public"]) {
        const scenario = await newScenario("lifecycle-" + egress, egress);
        await step("preflight-" + egress, async () => {
          const result = await invoke(scenario, "preflight");
          assert.equal(result.value.ok, true);
          assert.ok(!result.value.warnings.some((warning) => warning.id === "EVE_DOCKER_SANDBOX_NO_QUOTA"));
          assert.equal((await list("volume", scenario.name)).length, 0);
        });
        await step("first-deploy-" + egress, async () => { await deployment(scenario, await invoke(scenario, "deploy")); await marker(scenario, true); });
        await step("worker-and-raw-isolation-" + egress, async () => { await proveWorker(scenario); await proveRaw(scenario); });
        const first = scenario.active, firstWorker = scenario.worker;
        if (egress !== "none") await step("real-egress-tools-" + egress, async () => {
          const tools = await readFile(join(repository, "validation/docker-sandbox-egress/registries.sh"), "utf8");
          await turn(scenario, egress === "registries" ? tools : "curl -fsS --max-time 20 https://example.com/ >/dev/null && printf public-https-proved", { timeout: 240_000 });
        });
        if (egress === "public") await step("controlled-private-mixed-dns", () => proveDns(scenario));
        await step("broker-auth-and-boot-admission-" + egress, async () => {
          const wrong = `fetch(process.env.EDEN_SANDBOX_BROKER_URL+'/v1/resume',{method:'POST',headers:{authorization:'Bearer '+ '0'.repeat(64),'content-type':'application/json'},body:'{}'}).then(async r=>{if(r.status!==401||(await r.json()).error.code!=='EVE_DOCKER_SANDBOX_UNAUTHORIZED')process.exit(1)}).catch(()=>process.exit(1));`;
          await docker(["exec", first.service.Id, "node", "-e", wrong]);
          await docker(["restart", first.broker.Id]);
          await bootAdmitted(first.broker.Id);
          await health(first.d.origin);
          await marker(scenario);
          await brokerAdmin(first.broker.Id, "fence");
          await docker(["restart", first.broker.Id]);
          await eventually(async () => assert.deepEqual(await brokerStatus(first.broker.Id), { admission: "fenced", reconciled: false, active: 0 }));
          const workers = await sessionWorkers(scenario);
          const refused = await turn(scenario, "printf fenced-must-not-run", { success: false, timeout: 600_000 });
          assert.ok(refused.codes.includes("EVE_DOCKER_SANDBOX_FENCED"), "A fenced message's sandbox call must fail with the stable fenced code.");
          assert.notEqual(refused.call?.status, "completed");
          assert.deepEqual(await sessionWorkers(scenario), workers, "A fenced message must not start a worker.");
          summary.phases.push({ id: "fenced-message-" + egress, ok: true, outcome: ["completed", "failed"].includes(refused.outcome) ? refused.outcome : "other",
            codes: refused.codes.filter((code) => /^EVE_DOCKER_SANDBOX_[A-Z_]{1,40}$/u.test(code)) });
          await brokerAdmin(first.broker.Id, "reconcile");
          await brokerAdmin(first.broker.Id, "admit");
          await marker(scenario);
        });
        await step("refused-policy-switch-" + egress, async () => {
          const path = join(scenario.project, "agent/sandbox/sandbox.ts"), original = await readFile(path);
          await writeFile(path, sandboxSource(egress === "none" ? "public" : "none"));
          const result = await invoke(scenario, "deploy");
          assert.equal(result.value.ok, false); assert.equal(result.value.deployment, undefined);
          assert.equal(await current(scenario), first.generation);
          await health(first.d.origin); await writeFile(path, original); await marker(scenario);
        });
        if (egress !== "none") await step("proxy-kill-fails-closed-" + egress, async () => {
          await docker(["update", "--restart=no", first.proxy.Id]); await docker(["kill", "--signal", "KILL", first.proxy.Id]);
          await health(first.d.origin);
          await turn(scenario, "if curl -fsS --max-time 8 https://registry.npmjs.org/ >/dev/null 2>&1; then exit 1; fi; printf proxy-down-failed-closed");
        });
        await step("update-preserves-workspace-origin-db-" + egress, async () => {
          await deployment(scenario, await invoke(scenario, "deploy"));
          assert.equal(scenario.active.d.origin, first.d.origin);
          assert.notEqual(scenario.active.token, first.token);
          assert.notEqual(scenario.active.broker.Id, first.broker.Id);
          if (first.proxy) {
            assert.notEqual(scenario.active.config.proxyIpc.birth, first.config.proxyIpc.birth);
            assert.ok(await absent("container", first.proxy.Id));
          }
          assert.ok(await absent("container", firstWorker.Id));
          assert.ok(await absent("container", first.service.Id));
          const sentAt = Date.now();
          let turnStartSeconds = null;
          await marker(scenario, false, { started: () => { turnStartSeconds = seconds(sentAt); } });
          summary.phases.push({ id: "update-turn-" + egress, turnStartSeconds, turnSettledSeconds: seconds(sentAt) });
          assert.notEqual(scenario.worker.Id, firstWorker.Id);
          await snapshot(scenario);
        });
        if (egress === "none") await step("isolated-engine-restart-self-admits", async () => {
          const service = scenario.active.service.Id;
          const beforeRestart = await leaseState(scenario);
          const since = Math.floor(Date.now() / 1000) - 1;
          const died = run(executable, ["--host", socket, "events", "--filter", "container=" + service, "--filter", "container=" + postgres, "--filter", "event=die",
            "--format", "{{json .ID}} {{json .Actor.Attributes.exitCode}} {{json .TimeNano}}", "--since", String(since), "--until", String(since + 120)], { env: baseEnv, timeout: 180_000 })
            .then((result) => String(result.stdout), () => "");
          const restartAt = Date.now();
          await checked("sudo", ["systemctl", "restart", "docker"], { env: baseEnv, timeout: 90_000 });
          const restartSeconds = seconds(restartAt);
          await eventually(() => docker(["info", "--format", "{{.ID}}"]));
          assert.equal((JSON.parse(await docker(["info", "--format", "{{json .}}"]))).ID, engineId);
          const afterRestart = await eventually(() => leaseState(scenario, true), 180_000);
          const afterRestartSeconds = seconds(restartAt);
          await bootAdmitted(scenario.active.broker.Id, 180_000);
          await eventually(() => health(scenario.active.d.origin), 180_000); await survives();
          const logs = await run(executable, ["--host", socket, "logs", "--since", String(since), service], { env: baseEnv, timeout: 60_000 })
            .catch(() => ({ stdout: "", stderr: "" }));
          const shutdown = /Global graceful shutdown complete/u.test(logs.stdout + logs.stderr);
          const markers = restartMarkers.filter(([, pattern]) => pattern.test(logs.stdout + logs.stderr)).map(([id]) => id);
          const sentAt = Date.now();
          const fiveSecondsAfterMessage = delay(5000).then(() => leaseState(scenario)).catch(() => ({ lease: "unknown" }));
          let startedSeconds = null;
          await marker(scenario, false, { timeout: 600_000, started: () => { startedSeconds = seconds(sentAt); }, stall: async () => {
            let status, serviceRunning = null; const workers = { total: 0, running: 0 };
            try { status = JSON.parse(await docker(["exec", scenario.active.broker.Id, "node", "/opt/eden-sandbox/admin.mjs", "status"])); } catch { status = null; }
            try { serviceRunning = (await inspect("container", scenario.active.service.Id)).State.Running === true; } catch { serviceRunning = null; }
            try {
              for (const item of (await targetInventory(scenario)).containers.filter((item) => item.Config.Labels["dev.eden.role"] === "worker")) {
                workers.total++; if (item.State.Running) workers.running++;
              }
            } catch { workers.total = 0; workers.running = 0; }
            return stallObservation({ status, workers, serviceRunning });
          } });
          const settledSeconds = seconds(sentAt);
          assert.equal((await sessionWorkers(scenario)).length, 1, "Exactly one worker must run the session after the restart.");
          const deaths = (await died).trim().split("\n").filter(Boolean).map((line) => {
            const [id, code, time] = line.split(" ").map((value) => { try { return JSON.parse(value); } catch { return null; } });
            return { role: id === service ? "service" : id === postgres ? "postgres" : "other",
              exitCode: /^\d{1,3}$/u.test(code ?? "") ? Number(code) : null, at: /^\d{1,20}$/u.test(String(time)) ? BigInt(time) : null };
          });
          const exitCodes = deaths.filter((item) => item.role === "service").map((item) => item.exitCode);
          const serviceDied = deaths.find((item) => item.role === "service")?.at, postgresDied = deaths.find((item) => item.role === "postgres")?.at;
          const clean = exitCodes.length > 0 && exitCodes.every((code) => code === 0) && shutdown;
          const lease = beforeRestart.lease !== "present" ? "not-held" : afterRestart.lease === "missing" ? "released" : "held-after-restart";
          summary.phases.push({ id: "engine-restart-recovery", ok: true, case: clean ? "clean-stop" : "killed-or-unknown", lease,
            serviceExitCodes: exitCodes, postgresExitCodes: deaths.filter((item) => item.role === "postgres").map((item) => item.exitCode),
            serviceDiedAfterPostgresSeconds: serviceDied && postgresDied ? Number(serviceDied - postgresDied) / 1e9 : null,
            gracefulShutdownLogged: shutdown, markers, restartSeconds, beforeRestart, afterRestart, afterRestartSeconds,
            fiveSecondsAfterMessage: await fiveSecondsAfterMessage, turnStartSeconds: startedSeconds, turnSettledSeconds: settledSeconds });
        });
        await step("end-and-tombstone-retention-" + egress, async () => {
          const end = async () => {
            const response = await fetch(scenario.active.d.origin + "/eve/v1/session/" + scenario.session + "/end", {
              method: "POST", headers: { authorization: "Bearer " + auth, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000),
            });
            const body = await response.json().catch(() => null);
            return { status: response.status, code: typeof body?.code === "string" && /^[a-z_]{1,40}$/u.test(body.code) ? body.code : null };
          };
          const ends = [];
          for (let attempt = 0; attempt < 30; attempt++) {
            ends.push(await end());
            if (ends.at(-1).status !== 409 || ends.at(-1).code !== "session_not_ready") break;
            await delay(2000);
          }
          ends.push(await end());
          summary.phases.push({ id: "session-end-" + egress, ends });
          assert.equal(ends.at(-2).status, 202, "Ending the session must be accepted.");
          assert.ok(ends.at(-1).status === 202 || ends.at(-1).status === 409 && ends.at(-1).code === "session_not_active",
            "Ending an ended session must be accepted again or refused as no longer active.");
          await eventually(async () => {
            const row = JSON.parse(await docker(["exec", scenario.active.broker.Id, "cat", `/var/lib/eden-sandbox/session-${scenario.hash}.json`]));
            assert.equal(row.phase, "ended"); assert.equal(row.volume, "removed"); assert.equal(row.worker.stage, "removed");
          });
          assert.ok(await absent("volume", scenario.workspace.Name));
          scenario.workspace = undefined;
        });
        await step("secrets-and-build-layers-" + egress, async () => {
          await cleanRecords(scenario);
          for (const id of new Set([scenario.active.d.imageId, scenario.active.d.sandbox.workerImageId, scenario.active.broker.Image, ...(scenario.active.proxy ? [scenario.active.proxy.Image] : [])])) {
            assertNoSecrets(await docker(["history", "--no-trunc", id]), values, "image history");
            await cleanImage(executable, socket, id, imageNeedles(), baseEnv);
          }
        });
        await step("destroy-twice-ledger-last-" + egress, () => destroy(scenario));
        await cleanupScenario(scenario); await survives();
      }
    }
    summary.ok = true;
  } catch (error) {
    summary.error = { code: "DOCKER_TRANSACTION_PROOF_FAILED", phase,
      site: /transaction[-\w]*\.mjs:\d+:\d+/u.exec(error.stack ?? "")?.[0] ?? null,
      ...failureSummary(error),
      child: failureSummary(error).child ?? scenarios.at(-1)?.lastChildFailure ?? null,
      helper: scenarios.at(-1)?.lastHelperVerdict ?? null,
      driver: scenarios.at(-1)?.lastOutcome ?? null,
      driverFailure: scenarios.at(-1)?.lastDriverFailure ?? null,
      inspect: scenarios.at(-1)?.lastInspectInconclusive ?? null,
      trace: scenarios.at(-1)?.lastTrace ?? null,
      disk: await diskBucket().catch(() => "unknown"), retainedRuntimeContexts: await retainedRuntimeContexts().catch(() => null),
      remediation: "Inspect the fixed assertion at the named proof phase. Resolve exact lock/reservation evidence before using node validation/docker-sandbox/transaction-driver.mjs destroy --project <path> --environment preview --name <name>." };
  } finally {
    let clean = true;
    const failures = [];
    for (const scenario of scenarios.filter((item) => !item.destroyed).reverse()) {
      try { await cleanupScenario(scenario); } catch (error) { clean = false; failures.push({ operation: "scenario", ...failureSummary(error) }); }
    }
    for (const receipt of [...infrastructure.filter((item) => item.kind === "container").reverse(), ...infrastructure.filter((item) => item.kind === "volume").reverse()]) {
      try { await remove(receipt); } catch (error) { clean = false; failures.push({ operation: receipt.kind, ...failureSummary(error) }); }
    }
    if (hostDns) try { await hostDns.stop(); } catch (error) { clean = false; failures.push({ operation: "host-dns", ...failureSummary(error) }); }
    const { audited, built: builtCount } = await removeBuiltImages(scenarios.map((scenario) => scenario.journal));
    if (audited.failures.length) { clean = false; failures.push(...audited.failures); }
    if (imageFailures.length) { clean = false; failures.push(...imageFailures); }
    const retainedImages = imageFailures.map((failure) => failure.id).filter(Boolean);
    summary.cleanup = { ok: clean, builtImages: builtCount, retainedImages, failures };
    summary.ok &&= clean;
    if (secretScanner) await new Promise((resolvePromise) => secretScanner.close(resolvePromise));
    process.off("SIGINT", interrupted); process.off("SIGTERM", interrupted);
    const text = publicSummary(summary, privateValues());
    if (output) await writeFile(output, text + "\n", { mode: 0o600 });
    process.stdout.write(text + "\n");
    process.exitCode = summary.ok ? 0 : 1;
  }
}

assert.ok(rootArgument && ["stage", "run"].includes(mode), "Use: transaction.mjs stage <private-directory>, or run <staged-directory> <suite> <summary.json>.");
const root = resolve(rootArgument);
if (mode === "stage") {
  const staged = await stageFixture(root);
  process.stdout.write(JSON.stringify({ ok: true, providerVersion: staged.providerVersion, providerTarballSha256: staged.providerTarballSha256,
    cliTarballSha256: staged.cliTarballSha256, lockSha256: staged.lockSha256, integrityPreserved: true, registryShapedPin: true, unchangedOfflineLock: true }) + "\n");
} else {
  await prove(JSON.parse(await readFile(fixturePath(root), "utf8")), suite, outputArgument ? resolve(outputArgument) : undefined);
}

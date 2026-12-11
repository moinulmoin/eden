import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { constants } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { setTimeout } from "node:timers";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { Script } from "node:vm";
import { assertLedgerLast, normalizedEvidence, recoveryResult } from "./transaction-control.mjs";
import { crashCoverage, crashKeys, crashPlan } from "./crash-plan.mjs";
import { driverArguments, driverSites } from "./transaction-driver.mjs";
import { assertCleanRecords } from "../live-docker/secrets.mjs";
import { absenceArgs, assertCleanBinaryRecords, assertTurnResult, cachedDockerfile, inspectAbsent, absentResult, canaryBinding, canaryCheckpoint, canaryHelper, canonicalProvider, canonicalSocket, canonicalTar, checked, cleanImage, driverSummary, dryLoadImportFault, emptyLedgerProgram, emptyLedgerReaderArgs, evidenceNeedles, failureSummary, followSessionStream, installedContext, integrity, markerBytes, prewarmSession, stallObservation, turnStreamFailure, mockAgent, nodeImage, nodePlatformImages, npmVersion, oneResult, proveNeverStartedLedger, providerName, publicSummary, queryPostgres, registryLock, repository, run, sandboxSource, secretCollector, sha256, stageNpmToolchain, streamTurnWatcher, traceTail, workerChecks, workspaceReaderArgs } from "./transaction-fixture.mjs";
import { auditTraces, observeWriters, proveSingleWriter, provedCurrentClear, proveServingPredecessor, readEvents } from "./transaction-observation.mjs";
import { connectPolicy, gatewayWitness, hostDnsWitness, positiveControls, rawWorkerProbe, relayAbsent, tunnelWitness, workerState } from "./transaction-probes.mjs";

const version = "0.17.1", bytes = Buffer.from("exact unpublished provider bytes");
const productionRoot = process.env.EDEN_TRANSACTION_PRODUCTION_ROOT ?? repository;
const file = "file:/private/packed-provider.tgz";
const manifest = { private: true, dependencies: { [providerName]: file, eve: "1.7.0" } };
const lock = { lockfileVersion: 3, packages: { "": { dependencies: { ...manifest.dependencies } },
  [`node_modules/${providerName}`]: { version, resolved: file, integrity: integrity(bytes), dependencies: { undici: "7.30.2" } },
  "node_modules/eve": { version: "1.7.0", integrity: "untouched", resolved: "https://registry.npmjs.org/eve/-/eve-1.7.0.tgz" } } };

const proxyPath = fileURLToPath(new URL("./transaction-proxy.mjs", import.meta.url));

async function fixtureEngine(t, properties = {}, { proxy = proxyPath } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-proxy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = join(root, "engine-state.json"), calls = join(root, "calls.ndjson"), received = join(root, "received-digest"), execReceived = join(root, "received-exec.json"), createReceived = join(root, "received-create.json"), buildReceived = join(root, "received-build.json");
  const id = "a".repeat(64);
  const mount = { Type: "volume", Name: "eden-fixture-ledger", Source: "eden-fixture-ledger", Destination: "/var/lib/eden-sandbox", RW: false };
  const item = { Id: id, Config: { Labels: { "dev.eden.role": "probe", "dev.eden.probe-job": "sandbox-disk", "dev.eden.name": "example" } },
    Mounts: [mount], HostConfig: { RestartPolicy: { Name: "no" }, Mounts: [{ Type: "volume", Source: mount.Name, Target: mount.Destination, ReadOnly: true, VolumeOptions: { NoCopy: true } }] }, State: { Running: false, Restarting: false } };
  const state = { item, containers: {}, output: '{"version":1,"minBytes":1073741824,"minInodes":16384}\n', imageId: "sha256:" + "b".repeat(64),
    archive: canonicalTar([["layer.tar", Buffer.from("public-synthetic-image-layer")]]).toString("base64"),
    verdict: { version: 1, ok: false, code: "EVE_DOCKER_SANDBOX_PROBE", stage: "load", cleanup: "not-opened" }, ...properties };
  await writeFile(statePath, JSON.stringify(state));
  const executable = join(root, "engine.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import fs from 'node:fs';import{createHash}from'node:crypto';
const path=${JSON.stringify(statePath)},c=JSON.parse(fs.readFileSync(path)),raw=process.argv.slice(2),a=raw[0]==='--host'?raw:['--host',process.env.DOCKER_HOST,...raw],op=a[2],ref=a.at(-1);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a.slice(2,4))+'\\n');
if(op==='container'&&a[3]==='ls'){
const filters=a.flatMap((v,i)=>a[i-1]==='--filter'&&v.startsWith('label=')?[v.slice(6).split('=')]:[]);
const items=new Map([c.item,...Object.values(c.containers)].map(item=>[item.Id,item]));
process.stdout.write([...items.values()].filter(item=>filters.every(([k,v])=>item.Config?.Labels?.[k]===v)).map(item=>item.Id).join('\\n'));
}else if(a[3]==='inspect'&&(c.missing??[]).includes(ref)){if(!a.includes('--format'))process.stdout.write('[]\\n');process.stderr.write('Error: No such container: '+ref+'\\n');process.exitCode=1}
else if(a[3]==='inspect'&&c.inspectInconclusive===ref){process.stderr.write('error during connect: dial unix /var/run/docker.sock: connect: no such file or directory');process.exitCode=1}
else if(a[3]==='inspect'){
const item=c.containers[ref]??c.item,f=a.indexOf('--format');
if(f<0)console.log(JSON.stringify([item]));else if(a[f+1]==='{{json .}}')console.log(JSON.stringify(item));else{
const fields=[...a[f+1].matchAll(/{{json \\.([^}]+)}}/g)].map(x=>x[1]);
console.log(JSON.stringify(fields.map(p=>p.split('.').map((k)=>k==='ID'?'Id':k==='NanoCPUs'?'NanoCpus':k).reduce((v,k)=>v?.[k],item))))}
}else if(op==='build'){const b=fs.readFileSync(0);fs.writeFileSync(${JSON.stringify(buildReceived)},JSON.stringify({args:raw,host:process.env.DOCKER_HOST??null}));fs.writeFileSync(${JSON.stringify(received)},createHash('sha256').update(b).digest('hex'));if(c.buildExit){process.stderr.write(c.buildStderr??"");process.exitCode=c.buildExit}else console.log(c.imageId)}
else if(op==='create'){fs.writeFileSync(${JSON.stringify(createReceived)},JSON.stringify(a.slice(2)));console.log(c.item.Id)}
else if(op==='rm'){if(!(c.missing??[]).includes(ref))delete c.containers[ref];else{process.stderr.write('Error: No such container: '+ref+'\\n');process.exitCode=1}}
else if(op==='image'&&a[3]==='save')process.stdout.write(Buffer.from(c.archive,'base64'));
else if(op==='start'||op==='stop'||op==='restart'||op==='run'){
if(op==='run'){c.item.Config.Labels=Object.fromEntries(a.flatMap((v,i)=>a[i-1]==='--label'?[v.split(/=(.*)/s).slice(0,2)]:[]));c.item.State.Running=!c.transientStart}
else{const item=c.containers[ref];if((c.missing??[]).includes(ref)){process.stderr.write('Error: No such container: '+ref+'\\n');process.exitCode=1}else if(item){item.State.Running=op!=='stop'&&!c.transientStart;fs.writeFileSync(path,JSON.stringify(c))}}
process.stdout.write(op==='run'?c.item.Id:c.output);
if(c.loseCompletion===op)process.kill(process.ppid,'SIGKILL');
if(c.failStart===op){if(c.failStartSignal)process.kill(process.pid,c.failStartSignal);else process.exitCode=c.failStartExit??1}
}
else if(op==='exec'){fs.writeFileSync(${JSON.stringify(execReceived)},JSON.stringify({args:a,stdin:fs.readFileSync(0,'utf8')}));if(a.includes(${JSON.stringify(canaryHelper)}))process.stdout.write(JSON.stringify(c.verdict)+'\\n')}
else if(op==='update'||op==='kill'){
const item=c.containers[ref]??c.item;if(op==='kill')item.State.Running=false;else{item.HostConfig={...item.HostConfig,RestartPolicy:{Name:c.updateRestart??'no'}};if(c.retireOnUpdate)c.containers[c.retireOnUpdate].State.Running=false}fs.writeFileSync(path,JSON.stringify(c));
}else process.exitCode=2;
`);
  await chmod(executable, 0o700);
  const config = { executable, socket: "unix:///fixture-not-a-daemon", envFiles: [], fixture: join(root, "fixture.json"),
    plan: join(root, "plan.json"), fired: join(root, "fired.json"), journal: join(root, "events.ndjson") };
  const configPath = join(root, "config.json");
  await writeFile(configPath, JSON.stringify(config)); await writeFile(config.fixture, JSON.stringify({ dist: join(root, "dist") }));
  const invoke = async (args, input, fault, { host = config.socket, validationMode = "real", env = {}, call = "fixture", faults } = {}) => {
    await rm(config.fired, { force: true }); await rm(config.fired + ".1", { force: true });
    await writeFile(config.plan, JSON.stringify({ call, name: "example", fault, faults, validationMode }));
    const selectors = [proxy, configPath, ...(host === null ? [] : ["--host", host]), ...args];
    return run(process.execPath, [...([fault, ...(faults ?? [])].some((value) => value?.action === "crash") ? ["-e", 'process.exit(require("node:child_process").spawnSync(process.execPath,process.argv.slice(1),{stdio:"inherit"}).status??1)'] : []), ...selectors], {
      env: { PATH: process.env.PATH, EDEN_SANDBOX_BROKER_TOKEN: "private-synthetic-wrapper-scan-needle", ...env }, input });
  };
  return { root, state, statePath, config, configPath, id, calls, received, execReceived, createReceived, buildReceived, invoke };
}

test("registry staging changes only specs and resolved, preserving the exact tarball integrity", () => {
  const result = registryLock(manifest, lock, version, bytes);
  assert.equal(result.manifest.dependencies[providerName], version);
  assert.equal(result.lock.packages[""].dependencies[providerName], version);
  assert.equal(result.lock.packages[`node_modules/${providerName}`].resolved, canonicalProvider(version));
  assert.equal(result.lock.packages[`node_modules/${providerName}`].integrity, integrity(bytes));
  assert.equal(manifest.dependencies[providerName], file);
  assert.deepEqual(result.lock.packages["node_modules/eve"], lock.packages["node_modules/eve"]);
  assert.throws(() => registryLock(manifest, lock, version, Buffer.from("different bytes")), /SHA-512/u);
  assert.throws(() => registryLock(manifest, lock, "0.17.2", bytes), /exact approved provider/u);
});

test("failed validation children expose only fixed operation diagnostics, never private argv or child output", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-diagnostic-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "docker"), secret = "private-child-argument-output";
  await writeFile(executable, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(secret)});process.stderr.write("permission denied: "+${JSON.stringify(secret)});process.exitCode=17;\n`, { mode: 0o700 });
  await assert.rejects(checked(executable, ["--host", "unix:///private-endpoint", "container", "rm", secret]), (error) => {
    const failure = failureSummary(error);
    assert.deepEqual(failure.child, { command: "docker", operation: "container:rm", exit: 17, signal: null, reason: "permission" });
    assert.ok(failure.sites.length > 0);
    assert.doesNotMatch(error.message, /private/u);
    assert.equal(JSON.parse(publicSummary(failure, [secret, "unix:///private-endpoint"])).child.reason, "permission");
    return true;
  });
});

test("a validation child that cannot spawn retains fixed operation diagnostics without the private executable path", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-spawn-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const secret = "private-missing-child-and-selector";
  await assert.rejects(checked(join(root, secret, "docker"), ["--host", "unix:///" + secret, "pull", secret]), (error) => {
    const failure = failureSummary(error);
    assert.deepEqual(failure.child, { command: "docker", operation: "pull", exit: null, signal: null, reason: "spawn-failed" });
    assert.ok(!JSON.stringify(failure).includes(secret));
    assert.ok(!error.message.includes(root));
    return true;
  });
});

test("missing reader images have a fixed diagnostic without retaining their private reference", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-reader-image-diagnostic-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "docker"), secret = "private-retired-reader-image";
  await writeFile(executable, `#!${process.execPath}\nprocess.stderr.write("Error response from daemon: No such image: "+${JSON.stringify(secret)});process.exitCode=1;\n`, { mode: 0o700 });
  await assert.rejects(checked(executable, ["create", secret]), (error) => {
    const summary = failureSummary(error);
    assert.deepEqual(summary.child, { command: "docker", operation: "create", exit: 1, signal: null, reason: "image-not-found" });
    assert.ok(!publicSummary(summary, [secret]).includes(secret));
    return true;
  });
});

test("staging primes full global npm metadata and proves a fresh pinned bootstrap offline", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-npm-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), cache = join(root, "cache");
  await mkdir(bin); await mkdir(cache);
  const executable = join(bin, "npm");
  await writeFile(executable, `#!${process.execPath}
const fs=require("node:fs"),path=require("node:path"),a=process.argv.slice(2);
if(a.includes("--version"))console.log(${JSON.stringify(npmVersion)});
else{
const full=path.join(process.env.NPM_CONFIG_CACHE,"full-metadata");
if(a.includes("--offline")&&!fs.existsSync(full)){process.stderr.write("npm error code ENOTCACHED");process.exit(1)}
if(!a.includes("--offline"))fs.writeFileSync(a.includes("--global")?full:path.join(process.env.NPM_CONFIG_CACHE,"abbreviated-metadata"),"cached");
const prefix=a[a.indexOf("--prefix")+1],cli=path.join(prefix,a.includes("--global")?"lib/node_modules/npm/bin/npm-cli.js":"node_modules/npm/bin/npm-cli.js");
fs.mkdirSync(path.dirname(cli),{recursive:true});fs.copyFileSync(__filename,cli);console.log("added 1 package");
}
`, { mode: 0o700 });
  const env = { PATH: bin, NPM_CONFIG_CACHE: cache };
  const legacy = join(root, "legacy"), oldCli = join(legacy, "node_modules/npm/bin/npm-cli.js");
  await checked(executable, ["install", "--prefix", legacy, `npm@${npmVersion}`], { env });
  await assert.rejects(checked(process.execPath, [oldCli, "install", "--global", "--prefix", join(root, "old-offline"), "--offline"], { env }),
    (error) => error.validationChild.reason === "offline-cache-miss");
  const staged = await stageNpmToolchain(root, env);
  assert.equal(await checked(process.execPath, [staged, "--version"], { env }), npmVersion);
  assert.ok((await readdir(cache)).includes("full-metadata"));
  assert.ok(!(await readdir(root)).includes("offline-toolchain"));
});

test("platform pulls use separate immutable children of the pinned Node index instead of replacing one index reference", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-platform-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = join(root, "state.json"), executable = join(root, "docker");
  const amd64 = { digest: "sha256:" + "a".repeat(64), platform: { os: "linux", architecture: "amd64" } };
  const arm64 = { digest: "sha256:" + "b".repeat(64), platform: { os: "linux", architecture: "arm64", variant: "v8" } };
  const index = { schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [amd64, arm64,
    { digest: "sha256:" + "c".repeat(64), platform: { os: "unknown", architecture: "unknown" } }] };
  await writeFile(statePath, JSON.stringify({ index, pulled: {} }));
  await writeFile(executable, `#!${process.execPath}
const fs=require("node:fs"),p=${JSON.stringify(statePath)},s=JSON.parse(fs.readFileSync(p)),a=process.argv.slice(2);
if(a[0]==="buildx"&&a[1]==="imagetools"&&a[2]==="inspect"&&a[3]==="--raw"&&a[4]===${JSON.stringify(nodeImage)})console.log(JSON.stringify(s.index));
else if(a[0]==="pull"){
const ref=a.at(-1),arch=a[a.indexOf("--platform")+1];
if(s.pulled[ref]&&s.pulled[ref]!==arch){process.stderr.write("image was found but does not provide the specified platform");process.exit(1)}
s.pulled[ref]=arch;fs.writeFileSync(p,JSON.stringify(s));console.log(ref);
}else process.exitCode=2;
`, { mode: 0o700 });
  const docker = (args) => checked(executable, args);
  await docker(["pull", "--platform", "linux/amd64", nodeImage]);
  await assert.rejects(docker(["pull", "--platform", "linux/arm64", nodeImage]),
    (error) => error.validationChild.reason === "platform-mismatch");
  const images = await nodePlatformImages(docker, "arm64");
  assert.equal(images.eve, nodeImage.split("@")[0] + "@" + amd64.digest);
  assert.equal(images.native, nodeImage.split("@")[0] + "@" + arm64.digest);
  assert.equal(await docker(["pull", "--platform", "linux/amd64", images.eve]), images.eve);
  assert.equal(await docker(["pull", "--platform", "linux/arm64", images.native]), images.native);
  assert.deepEqual(await nodePlatformImages(docker, "amd64"), { eve: images.eve, native: images.eve });
  await assert.rejects(nodePlatformImages(docker, "riscv64"));
  for (const changed of [
    { ...index, manifests: [arm64] }, { ...index, manifests: [amd64, amd64, arm64] },
    { ...index, manifests: [{ ...amd64, digest: "mutable:tag" }, arm64] },
    { ...index, mediaType: "application/vnd.oci.image.manifest.v1+json" },
  ]) {
    await writeFile(statePath, JSON.stringify({ index: changed, pulled: {} }));
    await assert.rejects(nodePlatformImages(docker, "arm64"));
  }
});

test("a failed production build retains only allowlisted child diagnostics in the private trace", async (t) => {
  const secret = "private-build-stderr-and-argument";
  const fixture = await fixtureEngine(t, { buildExit: 17, buildStderr: "npm error code ENOTCACHED " + secret });
  const result = await fixture.invoke(["build", "--quiet", "--file", "fixture.Dockerfile", ".", "--label", "private=" + secret]);
  assert.equal(result.exit, 17);
  const text = await readFile(fixture.config.journal, "utf8");
  const events = text.trim().split("\n").map(JSON.parse);
  const failure = events.find((event) => event.event === "child-failure");
  assert.deepEqual(failure, { call: "fixture", event: "child-failure", command: "child", operation: "child", exit: 17, signal: null, reason: "offline-cache-miss",
    build: { phase: "unknown", reason: "offline-cache-miss", canary: null } });
  assert.ok(!text.includes(secret));
  assert.equal(JSON.parse(publicSummary(failure, [secret])).reason, "offline-cache-miss");
});

test("a build that runs out of disk retains a fixed no-space reason and nothing else", async (t) => {
  const secret = "private-build-path-and-argument";
  const fixture = await fixtureEngine(t, { buildExit: 1, buildStderr: "failed to solve: write /var/lib/docker/tmp/" + secret + ": no space left on device" });
  const result = await fixture.invoke(["build", "--quiet", "--file", "fixture.Dockerfile", ".", "--label", "private=" + secret]);
  assert.equal(result.exit, 1);
  const text = await readFile(fixture.config.journal, "utf8");
  const failure = text.trim().split("\n").map(JSON.parse).find((event) => event.event === "child-failure");
  assert.deepEqual(failure, { call: "fixture", event: "child-failure", command: "child", operation: "child", exit: 1, signal: null, reason: "no-space",
    build: { phase: "unknown", reason: "space", canary: null } });
  assert.ok(!text.includes(secret));
});

test("failed Buildx output retains only fixed failing-step diagnostics and canary verdicts", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-build-diagnostic-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "docker"), secret = "private-build-step-package-path";
  for (const [stderr, expected] of [
    [`#4 [builder 3/8] RUN npm install --global npm@11.19.1\n#4 CACHED\n#7 [builder 6/8] RUN test -x ./node_modules/.bin/eve && ./node_modules/.bin/eve build\n#7 0.1 Error: Cannot find native binding ${secret}\n#7 ERROR: process failed\n`,
      { phase: "eve-build", reason: "native-binding", canary: null }],
    [`#8 [builder 7/8] RUN <<'EDEN_DOCKER_CANARY_BUILD'\n#8 0.1 {"version":1,"ok":false,"code":"EVE_DOCKER_SANDBOX_PROBE","stage":"materialize","private":"${secret}"}\n#8 ERROR: process failed\n`,
      { phase: "canary-materialize", reason: "unknown", canary: { code: "EVE_DOCKER_SANDBOX_PROBE", stage: "materialize" } }],
    [`#8 [builder 7/8] RUN <<'EDEN_DOCKER_CANARY_BUILD'\n#8 const guard = /permission denied|ENOENT/;\n#8 0.1 {"version":1,"ok":false,"code":"EVE_DOCKER_SANDBOX_PROBE","stage":"materialize"}\n#8 ERROR: process failed\n`,
      { phase: "canary-materialize", reason: "unknown", canary: { code: "EVE_DOCKER_SANDBOX_PROBE", stage: "materialize" } }],
  ]) {
    await writeFile(executable, `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(stderr)});process.exitCode=1;\n`, { mode: 0o700 });
    await assert.rejects(checked(executable, ["--host", "unix:///" + secret, "buildx", "build", "--file", secret, "."]), (error) => {
      const summary = JSON.parse(publicSummary(failureSummary(error), [secret, root]));
      assert.equal(summary.child.operation, "buildx:build");
      assert.deepEqual(summary.child.build, expected);
      if (stderr.includes("const guard")) assert.equal(summary.child.reason, "child-failed");
      return true;
    });
  }
});

test("absence checks return only engine identity, not a Postgres fixture's private environment", async (t) => {
  const secret = "private-postgres-fixture-password";
  const item = { Id: "a".repeat(64), Name: "eden-fixture-volume", Config: { Labels: {}, Env: ["POSTGRES_PASSWORD=" + secret] } };
  const engine = await fixtureEngine(t, { item });
  const full = await engine.invoke(["container", "inspect", engine.id]);
  assert.equal(full.exit, 0); assert.ok(full.stdout.includes(secret));
  for (const [kind, expected] of [["container", item.Id], ["volume", item.Name], ["network", item.Id], ["image", item.Id]]) {
    const result = await engine.invoke(absenceArgs(kind, kind === "volume" ? item.Name : item.Id));
    assert.equal(result.exit, 0); assert.deepEqual(JSON.parse(result.stdout), [expected]);
    assert.doesNotMatch(result.stdout + result.stderr, /private-postgres-fixture-password/u);
  }
});

test("fixture SQL refuses the temporary Unix-only init server and uses password-authenticated final TCP without credential argv", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-postgres-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "docker"), statePath = join(root, "state.json"), received = join(root, "received.json");
  const password = "private-postgres-tcp-password";
  await writeFile(statePath, JSON.stringify({ final: false }));
  await writeFile(executable, `#!${process.execPath}
import fs from "node:fs";
const a=process.argv.slice(2),tcp=a.includes("--host")&&a[a.indexOf("--host")+1]==="127.0.0.1",s=JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}));
fs.writeFileSync(${JSON.stringify(received)},JSON.stringify({args:a,stdin:fs.readFileSync(0,"utf8")}));
if(!tcp)console.log("1");
else if(!s.final){process.stderr.write("connection refused");process.exitCode=1}
else if(a[a.indexOf("--env")+1]!=="PGPASSWORD"||process.env.PGPASSWORD!==${JSON.stringify(password)}){process.stderr.write("password authentication failed");process.exitCode=1}
else console.log("1");
`, { mode: 0o700 });
  const env = { PATH: process.env.PATH };
  const docker = (args, options) => checked(executable, args, options);
  assert.equal(await docker(["exec", "postgres-fixture", "psql"], { env }), "1", "The fixture's temporary Unix server is a positive control.");
  await assert.rejects(queryPostgres(docker, "postgres-fixture", "postgres", "SELECT 1;", password, env));
  await writeFile(statePath, JSON.stringify({ final: true }));
  await assert.rejects(queryPostgres(docker, "postgres-fixture", "postgres", "SELECT 1;", "wrong-password", env));
  assert.equal(await queryPostgres(docker, "postgres-fixture", "postgres", "SELECT 1;", password, env), "1");
  const request = await readFile(received, "utf8");
  assert.ok(!request.includes(password));
  assert.deepEqual(JSON.parse(request), { args: ["exec", "--interactive", "--env", "PGPASSWORD", "postgres-fixture", "psql",
    "--host", "127.0.0.1", "--port", "5432", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"], stdin: "SELECT 1;\n" });
  const source = await readFile(new URL("./transaction.mjs", import.meta.url), "utf8");
  assert.ok(source.includes('POSTGRES_INITDB_ARGS: "--auth-host=scram-sha-256"'));
});

test("a symlinked context endpoint is pinned to the same canonical Unix socket as the production engine", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tx-sock-")));
  const endpoint = join(root, "engine.sock"), alias = join(root, "context.sock"), collector = await secretCollector(endpoint, []);
  t.after(async () => { await new Promise((resolvePromise) => collector.close(resolvePromise)); await rm(root, { recursive: true, force: true }); });
  await symlink(endpoint, alias);
  assert.equal(await canonicalSocket("unix://" + alias), "unix://" + endpoint);
  await writeFile(join(root, "not-a-socket"), "fixture");
  for (const host of [undefined, "tcp://127.0.0.1:2375", "unix://relative", "unix://" + endpoint + "?private", "unix://" + join(root, "not-a-socket")]) {
    await assert.rejects(canonicalSocket(host), (error) => {
      assert.equal(error.message, "The validation engine must be an accessible local Unix socket.");
      assert.ok(!error.stack.includes(root)); return true;
    });
  }
});

test("legacy env-selected builds are explicit, while missing, alternate, and env-only hosts still reject real mutations", async (t) => {
  const fixture = await fixtureEngine(t), args = ["build", "--quiet", "--file", "fixture.Dockerfile", "."];
  const legacy = { host: null, validationMode: "legacy", env: { DOCKER_HOST: fixture.config.socket } };
  const accepted = await fixture.invoke(args, undefined, undefined, legacy);
  assert.equal(accepted.exit, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(await readFile(fixture.buildReceived, "utf8")), { args, host: fixture.config.socket });
  for (const options of [
    { host: null },
    { host: null, env: { DOCKER_HOST: fixture.config.socket } },
    { host: "unix:///another-engine" },
    { ...legacy, env: { DOCKER_HOST: "unix:///another-engine" } },
    { ...legacy, env: { DOCKER_HOST: fixture.config.socket, DOCKER_CONTEXT: "other-context" } },
    { ...legacy, host: "unix:///another-engine" },
    { ...legacy, validationMode: "unknown" },
  ]) {
    await rm(fixture.buildReceived);
    const refused = await fixture.invoke(args, undefined, undefined, options);
    assert.equal(refused.exit, 70); assert.equal(refused.stderr, "The validation proxy failed; the command was not completed.\n");
    const failure = (await readEvents(fixture.config.journal)).findLast((event) => event.event === "proxy-failure");
    assert.equal(failure?.dispatched, false);
    assert.equal(failure?.message, "Every real mutation must use the explicit pinned Unix engine; only an explicit legacy plan may use its exact env-selected engine.");
    await assert.rejects(readFile(fixture.buildReceived));
    await writeFile(fixture.buildReceived, "not-executed");
  }
  const alias = await fixture.invoke(["--host=" + fixture.config.socket, ...args], undefined, undefined, { host: null });
  assert.equal(alias.exit, 1); assert.match(alias.stderr, /explicit pinned host selector/u);
  const pinned = await fixture.invoke(args);
  assert.equal(pinned.exit, 0, pinned.stderr);
});

test("writer mutation observations span stop, start, crash and rerun, with only aggregate booleans in public summaries", async (t) => {
  const fixture = await fixtureEngine(t), oldService = "b".repeat(64), newService = "c".repeat(64), oldBroker = "d".repeat(64), newBroker = "e".repeat(64);
  const item = (id, role, running) => ({ Id: id, Config: { Labels: { "dev.eden.role": role, "dev.eden.name": "example" } },
    State: { Running: running, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
  fixture.state.containers = Object.fromEntries([[oldService, "service", true], [newService, "service", false], [oldBroker, "broker", true], [newBroker, "broker", false]]
    .map(([id, role, running]) => [id, item(id, role, running)]));
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  const docker = (args) => checked(fixture.config.executable, ["--host", fixture.config.socket, ...args], { env: { PATH: process.env.PATH } });
  const call = async (label, args, fault) => {
    const record = (event) => appendFile(fixture.config.journal, JSON.stringify({ call: label, ...event }) + "\n", { mode: 0o600 });
    await observeWriters(docker, "example", record, { when: "invoke-before" });
    const result = await fixture.invoke(args, undefined, fault, { call: label });
    await observeWriters(docker, "example", record, { when: "invoke-after" });
    return result;
  };
  assert.equal((await call("stop-service", ["stop", oldService])).exit, 0);
  assert.equal((await call("stop-broker", ["stop", oldBroker])).exit, 0);
  const crashed = await call("crashed-start", ["start", newBroker], { key: "engine:start:broker", ordinal: 1, when: "after", action: "crash" });
  assert.equal(crashed.signal, "SIGKILL");
  assert.equal((await call("rerun-start", ["start", newService])).exit, 0);
  const events = await readEvents(fixture.config.journal), proof = proveSingleWriter(events);
  assert.equal(proof.singleWriter, true); assert.equal(proof.transitions, 4); assert.equal(proof.samples, 16);
  assert.ok(events.some((event) => event.event === "writers" && event.when === "after" && event.call === "crashed-start" &&
    event.writers.some((writer) => writer.id === newBroker && writer.running)));
  assert.ok(events.some((event) => event.event === "writers" && event.when === "invoke-before" && event.call === "rerun-start" &&
    event.writers.some((writer) => writer.id === newBroker && writer.running)));
  assert.deepEqual(JSON.parse(publicSummary(proof, [oldService, newService, oldBroker, newBroker])), proof);
  assert.throws(() => proveSingleWriter(events.filter((event) => !(event.event === "writers" && event.when === "after" && event.call === "rerun-start"))),
    /lacks its after observation/u);
  assert.throws(() => proveSingleWriter(events.filter((event) => !(event.event === "writers" && event.when === "invoke-before" && event.call === "rerun-start"))),
    /bounded by writer observations/u);
});

test("a writer mutation that reached the engine but lost its completion record fails the proof instead of passing on before-only samples", async (t) => {
  const fixture = await fixtureEngine(t), oldBroker = "d".repeat(64), newBroker = "e".repeat(64);
  const item = (id, running) => ({ Id: id, Config: { Labels: { "dev.eden.role": "broker", "dev.eden.name": "example" } },
    State: { Running: running, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
  fixture.state.containers = { [oldBroker]: item(oldBroker, true), [newBroker]: item(newBroker, false) };
  fixture.state.loseCompletion = "start";
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  const docker = (args) => checked(fixture.config.executable, ["--host", fixture.config.socket, ...args], { env: { PATH: process.env.PATH } });
  const record = (event) => appendFile(fixture.config.journal, JSON.stringify({ call: "lost-start", ...event }) + "\n", { mode: 0o600 });
  await observeWriters(docker, "example", record, { when: "invoke-before" });
  const lost = await fixture.invoke(["start", newBroker], undefined, undefined, { call: "lost-start" });
  assert.equal(lost.signal, "SIGKILL");
  const overlapped = JSON.parse(await readFile(fixture.statePath, "utf8"));
  assert.equal(overlapped.containers[newBroker].State.Running, true, "The lost mutation must have reached the engine.");
  assert.equal(overlapped.containers[oldBroker].State.Running, true, "The predecessor must be eligible while the lost mutation is dispatched.");
  assert.deepEqual((await readFile(fixture.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([operation]) => operation === "start"), [["start", newBroker]]);
  overlapped.containers[oldBroker].State.Running = false;
  await writeFile(fixture.statePath, JSON.stringify(overlapped));
  await observeWriters(docker, "example", record, { when: "invoke-after" });
  const events = await readEvents(fixture.config.journal);
  assert.ok(events.filter((event) => event.event === "writers").every((sample) => sample.writers.filter((writer) => writer.running).length === 1));
  assert.ok(!events.some((event) => event.when === "after" && event.key === "engine:start:broker"));
  assert.throws(() => proveSingleWriter(events), /neither a completion observation nor an explicit not-dispatched record/u);
});

test("one call fires a lost start reply and then a crash before the same broker's removal, each at its exact point", async (t) => {
  const fixture = await fixtureEngine(t), broker = "e".repeat(64);
  fixture.state.containers = { [broker]: { Id: broker, Config: { Labels: { "dev.eden.role": "broker", "dev.eden.name": "example" } },
    State: { Running: false, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } } };
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  const faults = [{ key: "engine:rm:broker", ordinal: 1, when: "before", action: "crash" }, { key: "engine:start:broker", ordinal: 1, when: "after", action: "lost-reply" }];
  const started = await fixture.invoke(["start", broker], undefined, undefined, { call: "two-faults", faults });
  assert.deepEqual({ signal: started.signal, exit: started.exit }, { signal: null, exit: 92 });
  assert.equal(JSON.parse(await readFile(fixture.statePath, "utf8")).containers[broker].State.Running, true);
  const removed = await fixture.invoke(["rm", broker], undefined, undefined, { call: "two-faults", faults });
  assert.equal(removed.signal, "SIGKILL");
  assert.ok(JSON.parse(await readFile(fixture.statePath, "utf8")).containers[broker], "A crash before removal must not reach the engine.");
  const fired = (await readEvents(fixture.config.journal)).filter((event) => ["fault", "not-dispatched"].includes(event.event))
    .map(({ event, key, ordinal, when, action }) => ({ event, key, ordinal, when, action }));
  assert.deepEqual(fired, [{ event: "fault", key: "engine:start:broker", ordinal: 1, when: "after", action: "lost-reply" },
    { event: "fault", key: "engine:rm:broker", ordinal: 1, when: "before", action: "crash" },
    { event: "not-dispatched", key: "engine:rm:broker", ordinal: 1, when: "before", action: "crash" }]);
});

test("a withheld writer dispatch passes the proof only through its explicit exact-point record, never through the before-only shape", async (t) => {
  const fixture = await fixtureEngine(t), oldBroker = "d".repeat(64), newBroker = "e".repeat(64);
  const item = (id, running) => ({ Id: id, Config: { Labels: { "dev.eden.role": "broker", "dev.eden.name": "example" } },
    State: { Running: running, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
  fixture.state.containers = { [oldBroker]: item(oldBroker, true), [newBroker]: item(newBroker, false) };
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  const docker = (args) => checked(fixture.config.executable, ["--host", fixture.config.socket, ...args], { env: { PATH: process.env.PATH } });
  for (const [action, ended] of [["crash", { signal: "SIGKILL", exit: null }], ["deny", { signal: null, exit: 92 }], ["lost-reply", { signal: null, exit: 92 }]]) {
    const call = "withheld-" + action;
    const record = (event) => appendFile(fixture.config.journal, JSON.stringify({ call, ...event }) + "\n", { mode: 0o600 });
    await observeWriters(docker, "example", record, { when: "invoke-before" });
    const result = await fixture.invoke(["start", newBroker], undefined, { key: "engine:start:broker", ordinal: 1, when: "before", action }, { call });
    await observeWriters(docker, "example", record, { when: "invoke-after" });
    assert.deepEqual({ signal: result.signal, exit: result.exit }, ended);
    const after = JSON.parse(await readFile(fixture.statePath, "utf8"));
    assert.equal(after.containers[newBroker].State.Running, false); assert.equal(after.containers[oldBroker].State.Running, true);
  }
  assert.ok(!(await readFile(fixture.calls, "utf8")).includes('"start"'), "A withheld dispatch must never reach the engine.");
  const record = (event) => appendFile(fixture.config.journal, JSON.stringify({ call: "completed-stop", ...event }) + "\n", { mode: 0o600 });
  await observeWriters(docker, "example", record, { when: "invoke-before" });
  assert.equal((await fixture.invoke(["stop", oldBroker], undefined, undefined, { call: "completed-stop" })).exit, 0);
  await observeWriters(docker, "example", record, { when: "invoke-after" });
  const events = await readEvents(fixture.config.journal);
  const withheld = events.filter((event) => event.event === "not-dispatched");
  assert.deepEqual(withheld, ["crash", "deny", "lost-reply"].map((action) => ({ call: "withheld-" + action, event: "not-dispatched",
    key: "engine:start:broker", ordinal: 1, when: "before", action })));
  assert.deepEqual(proveSingleWriter(events), { singleWriter: true, samples: 13, transitions: 1 });
  for (const recorded of withheld) {
    assert.throws(() => proveSingleWriter(events.filter((event) => event !== recorded)), /neither a completion observation nor an explicit not-dispatched record/u);
    assert.throws(() => proveSingleWriter(events.map((event) => event === recorded ? { ...event, ordinal: 2 } : event)), /neither a completion observation nor an explicit not-dispatched record/u);
  }
  assert.throws(() => proveSingleWriter([...events, { call: "completed-stop", event: "not-dispatched", key: "engine:stop:broker", ordinal: 1, when: "before", action: "crash" }]),
    /also records a withheld dispatch/u);
});

test("overlap during a rerun fails even when a started writer exits before the final inspection", async (t) => {
  for (const role of ["service", "broker"]) {
    for (const transientStart of [false, true]) {
      const fixture = await fixtureEngine(t), previous = "b".repeat(64), candidate = "c".repeat(64);
      const item = (id, running) => ({ Id: id, Config: { Labels: { "dev.eden.role": role, "dev.eden.name": "example" } },
        State: { Running: running, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
      fixture.state.containers = { [previous]: item(previous, true), [candidate]: item(candidate, false) };
      fixture.state.transientStart = transientStart;
      await writeFile(fixture.statePath, JSON.stringify(fixture.state));
      const result = await fixture.invoke(["start", candidate], undefined, undefined, { call: "rerun" });
      assert.equal(result.exit, 70); assert.equal(result.stderr, "The validation proxy failed; the command was not completed.\n");
      const failure = (await readEvents(fixture.config.journal)).findLast((event) => event.event === "proxy-failure");
      assert.match(failure?.message ?? "", transientStart ? /successful start overlapped/u : /Overlapping eligible target writers/u);
      const after = JSON.parse(await readFile(fixture.statePath, "utf8"));
      assert.equal(after.containers[candidate].State.Running, !transientStart);
      const trace = await readEvents(fixture.config.journal);
      assert.ok(trace.some((event) => event.event === "checkpoint" && event.when === "after" && event.exit === 0));
      assert.ok(trace.some((event) => event.event === "writers" && event.when === "after"));
      assert.ok(!result.stdout.includes(candidate) && !result.stderr.includes(previous) && !result.stderr.includes(candidate));
    }
  }
});

test("enabling a replacement restart policy cannot hide eligibility overlap when the predecessor exits during update", async (t) => {
  for (const role of ["service", "broker"]) {
    const fixture = await fixtureEngine(t), previous = "b".repeat(64), candidate = "c".repeat(64);
    const item = (id, running) => ({ Id: id, Config: { Labels: { "dev.eden.role": role, "dev.eden.name": "example" } },
      State: { Running: running, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
    fixture.state.containers = { [previous]: item(previous, true), [candidate]: item(candidate, false) };
    fixture.state.updateRestart = "unless-stopped"; fixture.state.retireOnUpdate = previous;
    await writeFile(fixture.statePath, JSON.stringify(fixture.state));
    const result = await fixture.invoke(["update", "--restart", "unless-stopped", candidate]);
    assert.equal(result.exit, 70); assert.equal(result.stderr, "The validation proxy failed; the command was not completed.\n");
    const failure = (await readEvents(fixture.config.journal)).findLast((event) => event.event === "proxy-failure");
    assert.match(failure?.message ?? "", /became eligible while another target writer/u);
    const after = JSON.parse(await readFile(fixture.statePath, "utf8"));
    assert.equal(after.containers[previous].State.Running, false);
    assert.equal(after.containers[candidate].HostConfig.RestartPolicy.Name, "unless-stopped");
    assert.ok(!result.stderr.includes(previous) && !result.stderr.includes(candidate));
  }
});

test("successful destroy reruns cannot hide CURRENT or any target inventory behind cleanup", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-destroy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state.json"), cleaned = join(root, "cleaned"), program = join(root, "destroy-proof.mjs");
  await writeFile(program, `import{readFile,writeFile}from"node:fs/promises";import{proveDestroyed}from${JSON.stringify(new URL("./transaction-observation.mjs", import.meta.url).href)};
const state=JSON.parse(await readFile(${JSON.stringify(state)},"utf8"));
const proof=await proveDestroyed({readCurrent:async()=>state.current,inventory:async()=>state.inventory});
await writeFile(${JSON.stringify(cleaned)},"cleanupScenario reached");console.log(JSON.stringify(proof));`);
  const empty = { containers: [], volumes: [], networks: [] };
  for (const remaining of [{ current: "generations/private-generation", inventory: empty }, ...Object.keys(empty).map((kind) =>
    ({ current: null, inventory: { ...empty, [kind]: ["private-leftover"] } }))]) {
    await writeFile(state, JSON.stringify(remaining));
    const result = await run(process.execPath, [program]);
    assert.equal(result.exit, 1); assert.equal(result.stdout, "");
    assert.match(result.stderr, /before cleanup/u);
    assert.doesNotMatch(result.stderr, /private-generation|private-leftover/u);
    await assert.rejects(readFile(cleaned));
    assert.deepEqual(JSON.parse(await readFile(state, "utf8")), remaining);
  }
  await writeFile(state, JSON.stringify({ current: null, inventory: empty }));
  const passed = await run(process.execPath, [program]);
  assert.equal(passed.exit, 0); assert.deepEqual(JSON.parse(passed.stdout), { currentAbsent: true, emptyInventory: true });
  assert.equal(await readFile(cleaned, "utf8"), "cleanupScenario reached");
});

test("only a missing trace is empty; malformed and unreadable traces fail cleanup without suppressing other image audits", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-traces-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = join(root, "missing"), unreadable = join(root, "directory"), malformed = join(root, "malformed"), valid = join(root, "valid");
  const secret = "private-trace-parse-needle", id = "sha256:" + "a".repeat(64);
  await mkdir(unreadable); await writeFile(malformed, '{"event":"checkpoint"}\n{invalid-' + secret + '\n');
  await writeFile(valid, JSON.stringify({ event: "image-built", id }) + "\n");
  assert.deepEqual(await readEvents(missing), []);
  await assert.rejects(readEvents(unreadable)); await assert.rejects(readEvents(malformed));
  const audited = await auditTraces([missing, malformed, unreadable, valid]);
  assert.deepEqual(audited.events, [{ event: "image-built", id }]); assert.equal(audited.failures.length, 2);
  const summary = JSON.parse(publicSummary({ cleanup: { ok: audited.failures.length === 0, failures: audited.failures,
    builtImages: new Set(audited.events.filter((event) => event.event === "image-built").map((event) => event.id)).size } }, [secret, id, root]));
  assert.equal(summary.cleanup.ok, false); assert.equal(summary.cleanup.builtImages, 1);
  assert.ok(summary.cleanup.failures.every((failure) => failure.operation === "trace"));
  const program = join(root, "audit.mjs");
  await writeFile(program, `import{auditTraces}from${JSON.stringify(new URL("./transaction-observation.mjs", import.meta.url).href)};
import{publicSummary}from${JSON.stringify(new URL("./transaction-fixture.mjs", import.meta.url).href)};
const audited=await auditTraces(process.argv.slice(2)),ok=audited.failures.length===0;
console.log(publicSummary({ok,cleanup:{ok,failures:audited.failures,builtImages:audited.events.filter(e=>e.event==="image-built").length}},[]));process.exitCode=ok?0:1;`);
  const result = await run(process.execPath, [program, missing, malformed, unreadable, valid]);
  assert.equal(result.exit, 1); assert.equal(result.stderr, "");
  assert.ok(!result.stdout.includes(secret) && !result.stdout.includes(root) && !result.stdout.includes(id));
  const emitted = JSON.parse(result.stdout);
  assert.equal(emitted.ok, false); assert.equal(emitted.cleanup.builtImages, 1); assert.equal(emitted.cleanup.failures.length, 2);
});

test("the manual workflow selects a full immutable SHA once before its matrix and rejects mutable refs in its real shell", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-workflow-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workflow = await readFile(join(repository, ".github/workflows/docker-sandbox-transaction.yml"), "utf8");
  assert.ok(workflow.includes("needs: select-ref"));
  assert.ok(workflow.includes("ref: ${{ needs.select-ref.outputs.sha }}"));
  assert.ok(!workflow.includes("inputs.ref || github.sha"));
  assert.match(workflow, /permissions:\n {2}contents: read/u);
  assert.doesNotMatch(workflow, /\n {2}(?:push|pull_request|schedule):|secrets[.:]/u);
  const source = / {8}run: \|\n((?: {10}[^\n]*\n)+)/u.exec(workflow)?.[1];
  assert.ok(source);
  const script = source.split("\n").filter(Boolean).map((line) => line.slice(10)).join("\n");
  const fallback = "a".repeat(40), explicit = "b".repeat(40), output = join(root, "output");
  for (const [ref, expected] of [["", fallback], [explicit, explicit], ["main", null], ["v0.17.1", null], ["abc123", null],
    ["c".repeat(39), null], ["g".repeat(40), null], ["main; touch injected", null]]) {
    await rm(output, { force: true });
    const result = await run("bash", ["-c", script], { cwd: root, env: { PATH: process.env.PATH, REQUESTED_REF: ref, FALLBACK_SHA: fallback, GITHUB_OUTPUT: output } });
    assert.equal(result.exit, expected ? 0 : 1); assert.equal(result.stdout, "");
    if (expected) assert.equal(await readFile(output, "utf8"), "sha=" + expected + "\n");
    else { assert.match(result.stderr, /full immutable/u); await assert.rejects(readFile(output)); }
  }
  await assert.rejects(readFile(join(root, "injected")));
});

test("driver refusal diagnostics preserve stable codes and failed checks without messages, selectors or output", () => {
  const secret = "private-driver-refusal-detail";
  const value = { command: "eden preflight", ok: false, error: { code: "EVE_BUILD_FAILED", message: secret, remediation: secret },
    name: secret, candidate: { snapshotRoot: secret }, checks: [{ id: "VAL-BUILD-001", status: "failed", reason: secret },
      { id: "VAL-SEC-001", status: "passed" }, { id: secret, status: "blocked" }] };
  const summary = driverSummary(value);
  assert.deepEqual(JSON.parse(publicSummary(summary, [secret])), { command: "eden preflight", ok: false, code: "EVE_BUILD_FAILED", category: "unknown",
    failedChecks: [{ id: "VAL-BUILD-001", status: "failed" }], passedChecks: [{ id: "VAL-SEC-001", status: "passed" }] });
  assert.deepEqual(driverSummary({ ...value, command: secret, error: { code: secret }, checks: [] }),
    { command: "unknown", ok: false, code: null, category: "unknown", failedChecks: [], passedChecks: [] });
  assert.deepEqual(driverSummary({ command: "eden deploy", ok: true, checks: [] }), { command: "eden deploy", ok: true, code: null, failedChecks: [], passedChecks: [] });
  for (const [message, category] of [["Docker did not return a complete resource inventory.", "docker-inventory"],
    ["The sandbox command did not return complete, verified evidence.", "sandbox-cli"],
    ["Docker did not confirm the exact requested mutation.", "docker-mutation"],
    ["An interrupted sandbox transaction is retained; no predecessor will be restarted.", "interrupted-transaction"],
    ["Docker did not prove the identity or absence of an exact resource.", "docker-identity"],
    ["Docker returned an unreadable resource identity.", "docker-identity"],
    ["Docker did not return a full sandbox creation receipt. Preserve the create intent without adopting the object.", "creation-receipt"],
    ["The exact sandbox mutation did not have a verified final state.", "mutation-final-state"],
    ["The unpromoted sandbox candidate could not be proved contained.", "candidate-uncontained"],
    ["The exact sandbox reservation could not be proved released. The fenced candidate was preserved; CURRENT is unreadable or its durability is unproved.", "reservation-unreleased"],
    ["The sandbox was promoted, but admission, restart or predecessor cleanup is unverified.", "promotion-cleanup-unverified"]]) {
    const outcome = driverSummary({ ...value, error: { ...value.error, message } });
    assert.equal(outcome.category, category); assert.ok(!JSON.stringify(outcome).includes("Docker did not"));
  }
  assert.equal(driverSummary({ ...value, error: { ...value.error, message: secret } }).category, "unknown");
  const nonce = "Private_Trace!Nonce-0123456789abcdef";
  const boundedTrace = JSON.parse(publicSummary(traceTail([
    { event: "checkpoint", when: "before", key: "engine:create:reservation", role: "reservation" },
    { event: "checkpoint", when: "after", key: "file:writeFile:generation/broker-image-intent.json", exit: 0, nonce },
    { event: "inspect-inconclusive", kind: "container", command: "container", verb: "inspect", ref: "name", exit: 1, stdout: "array", stderr: "absent-shape" },
    { event: "proxy-failure", name: "AssertionError", site: "transaction-proxy.mjs:123:5", message: "The helper source tar differs from its exact installed assets.", command: "build", dispatched: false },
    { event: nonce, when: nonce, key: "engine:" + nonce, kind: nonce, message: nonce, site: nonce, command: nonce, exit: 1.5, dispatched: "yes" },
    ...Array.from({ length: 90 }, () => ({ event: "checkpoint", key: "engine:rm:other", when: "before" })),
  ]), [nonce, secret]));
  assert.equal(boundedTrace.length, 72); assert.ok(boundedTrace.every((event) => event.event === "checkpoint" && event.key === "engine:rm:other"));
  const reduced = traceTail([
    { event: "checkpoint", when: "before", key: "engine:create:reservation", role: "reservation" },
    { event: "inspect-inconclusive", kind: "container", command: "container", verb: "inspect", ref: "name", exit: 1, stdout: "array", stderr: "absent-shape" },
    { event: "proxy-failure", name: "AssertionError", site: "transaction-proxy.mjs:123:5", message: "The helper source tar differs from its exact installed assets.", command: "build", dispatched: false, verb: null },
    { event: nonce, when: nonce, key: "engine:" + nonce, kind: nonce, message: nonce, site: nonce, command: nonce, exit: 1.5, dispatched: "yes" },
  ]);
  assert.deepEqual(reduced[0], { event: "checkpoint", when: "before", key: "engine:create:reservation" });
  assert.deepEqual(reduced[1], { event: "inspect-inconclusive", kind: "container", command: "container", verb: "inspect", ref: "name", exit: 1 });
  assert.deepEqual(reduced[2], { event: "proxy-failure", name: "AssertionError", site: "transaction-proxy.mjs:123:5", message: "The helper source tar differs from its exact installed assets.", command: "build", dispatched: false });
  assert.deepEqual(reduced[3], { event: "other", when: "other", key: "other", kind: "other", message: "other", site: "other", command: "other", dispatched: false });
  const bounded = driverSummary({ ...value, checks: Array.from({ length: 40 }, (_, index) => ({ id: "VAL-PASSED-" + index, status: "passed" })) });
  assert.equal(bounded.passedChecks.length, 24); assert.ok(bounded.passedChecks.every((item, index) => item.id === "VAL-PASSED-" + index));
});

test("the driver records only a fixed failure category and strict eve-*.js sites from a refusal when control is present", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-driver-failure-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dist = join(root, "dist"), project = join(root, "project"), secret = "private-driver-failure-detail";
  await mkdir(dist); await mkdir(project);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@moinulmoin/eden", version: "0.17.24-fixture", type: "module" }));
  const site = "eve-docker-sandbox-exec.js:206:19";
  await writeFile(join(dist, "eve.js"), "export function parseEveArguments(args) { return { args }; }\n");
  const frames = ["    at fn (" + join(root, secret) + "/" + site + ")", "    at other (eve.js:1:1)", "    at third (eve-other.js:5:6)",
    "    at fourth (" + secret + ":1:1)", "    at fifth (eve-fifth.js:9:9)", "    at sixth (eve-sixth.js:1:2)",
    "    at seventh (eve-seventh.js:3:4)", "    at eighth (eve-eighth.js:5:6)"];
  await writeFile(join(dist, "eve-docker-command.js"), [
    "export async function runEveDockerCommand(...args) {",
    "  const error = new Error(" + JSON.stringify("The sandbox command did not return complete, verified evidence.") + ");",
    "  error.code = " + JSON.stringify("DEPLOY_INDETERMINATE") + "; error.remediation = " + JSON.stringify("Retry.") + ";",
    "  error.stack = [error.toString(), ..." + JSON.stringify(frames) + "].join(" + JSON.stringify("\n") + ");",
    "  return { error };",
    "}",
    "",
  ].join("\n"));
  const config = { plan: join(root, "plan.json"), fired: join(root, "fired.json"), journal: join(root, "events.ndjson") };
  const configPath = join(root, "config.json");
  await writeFile(configPath, JSON.stringify(config)); await writeFile(config.plan, JSON.stringify({ call: "refused-deploy" }) + "\n");
  const driver = fileURLToPath(new URL("./transaction-driver.mjs", import.meta.url));
  const result = await run(process.execPath, [driver, "deploy", "--project", project, "--name", "example", "--dist", dist],
    { env: { PATH: process.env.PATH, EDEN_TRANSACTION_CONTROL: configPath } });
  assert.equal(result.exit, 1); assert.equal(result.stdout, ""); assert.equal(result.stderr, "");
  const events = await readEvents(config.journal);
  assert.deepEqual(events, [{ call: "refused-deploy", event: "driver-failure", category: "sandbox-cli", sites: [site, "eve-other.js:5:6", "eve-fifth.js:9:9", "eve-sixth.js:1:2", "eve-seventh.js:3:4"] }]);
  assert.ok(!JSON.stringify(events).includes(secret) && !JSON.stringify(events).includes(root));
  await rm(config.journal);
  assert.equal((await run(process.execPath, [driver, "deploy", "--project", project, "--name", "example", "--dist", dist], { env: { PATH: process.env.PATH } })).exit, 1);
  assert.deepEqual(await readEvents(config.journal), []);
  assert.deepEqual(driverSites(["Error: x", "    at a (/p/eve-docker-command.js:412:19)", "    at a (/p/eve-docker-command.js:412:19)", "    at b (notes.txt:1:1)",
    "    at c (/p/eve.js:12)", "    at d (/p/EVE-UPPER.js:1:1)", "    at e (/p/eve-with_digit.js:1:1)"].join("\n")), ["eve-docker-command.js:412:19"]);
});

test("arm64 proof setup pulls and executes exact amd64 Eve, then restores a verified native helper image", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tx-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), home = join(root, "home"), calls = join(root, "calls.ndjson"), state = join(root, "state.json");
  await mkdir(bin); await mkdir(home);
  const endpoint = join(root, "engine.sock"), collector = await secretCollector(endpoint, []);
  t.after(() => new Promise((resolvePromise) => collector.close(resolvePromise)));
  await writeFile(state, JSON.stringify({ architecture: "arm64", exists: false, images: {} }));
  const executable = join(bin, "docker"), id = "c".repeat(64), amd64 = "sha256:" + "a".repeat(64);
  const amd64Manifest = nodeImage.split("@")[0] + "@sha256:" + "d".repeat(64);
  const arm64Manifest = nodeImage.split("@")[0] + "@sha256:" + "e".repeat(64);
  await writeFile(executable, `#!${process.execPath}
import fs from "node:fs";
const path=${JSON.stringify(state)},s=JSON.parse(fs.readFileSync(path)),raw=process.argv.slice(2),a=raw[0]==="--host"?raw.slice(2):raw;
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+"\\n");
const out=value=>console.log(JSON.stringify(value)),missing=()=>{process.stderr.write("Error: No such container: "+a.at(-1)+"\\n");process.exitCode=1};
if(a[0]==="context")out([{Endpoints:{docker:{Host:${JSON.stringify("unix://" + endpoint)}}}}]);
else if(a[0]==="info")out({ID:"fixture-engine",OSType:"linux",ServerVersion:"28.0.4",Architecture:"aarch64",CgroupVersion:"2"});
else if(a[0]==="network")out([{IPAM:{Config:[{Gateway:"192.0.2.1"}]}}]);
else if(a[0]==="buildx"&&a[1]==="imagetools")out({schemaVersion:2,mediaType:"application/vnd.oci.image.index.v1+json",manifests:[
 {digest:${JSON.stringify(amd64Manifest.split("@")[1])},platform:{os:"linux",architecture:"amd64"}},
 {digest:${JSON.stringify(arm64Manifest.split("@")[1])},platform:{os:"linux",architecture:"arm64"}}]});
else if(a[0]==="pull"){
 const arch=a.includes("--platform")?a[a.indexOf("--platform")+1].split("/")[1]:"arm64",ref=a.at(-1);
 if(s.images[ref]&&s.images[ref]!==arch){process.stderr.write("image does not provide the specified platform");process.exit(1)}
 s.architecture=arch;s.images[ref]=arch;console.log("pulled")
}else if(a[0]==="image"){const arch=s.images[a.at(-1)];out([{Id:arch==="amd64"?${JSON.stringify(amd64)}:"sha256:"+"b".repeat(64),Architecture:arch,Os:"linux"}])}
else if(a[0]==="create"){
 if(s.architecture!=="amd64"||!a.includes(${JSON.stringify(amd64)})){process.stderr.write("image does not match the specified platform");process.exitCode=1}
 else{s.exists=true;s.name=a[a.indexOf("--name")+1];s.labels=Object.fromEntries(a.flatMap((v,i)=>a[i-1]==="--label"?[v.split("=")]:[]));console.log(${JSON.stringify(id)})}
}else if(a[0]==="container"&&a[1]==="inspect"){
 if(!s.exists)missing();else if(a.includes("--format"))out(${JSON.stringify(id)});
 else out([{Id:${JSON.stringify(id)},Name:"/"+s.name,Config:{Labels:s.labels},State:{Running:false,ExitCode:0}}])
}else if(a[0]==="container"&&a[1]==="rm"){s.exists=false;console.log(${JSON.stringify(id)})}
else if(a[0]==="start"||a[0]==="update"){}
else{process.stderr.write("fixture stops after verified image setup");process.exitCode=1}
fs.writeFileSync(path,JSON.stringify(s));
`, { mode: 0o700 });
  const preload = join(root, "linux-arm64.mjs"), output = join(root, "summary.json");
  await writeFile(preload, 'import process from "node:process";Object.defineProperty(process,"platform",{value:"linux"});Object.defineProperty(process,"arch",{value:"arm64"});\n');
  await writeFile(join(root, "fixture.json"), JSON.stringify({ root, home, providerVersion: version }));
  const result = await run(process.execPath, ["--import", preload, fileURLToPath(new URL("./transaction.mjs", import.meta.url)), "run", root, "lifecycle", output], {
    env: { PATH: bin + ":" + process.env.PATH, HOME: home, GITHUB_ACTIONS: "true", EDEN_TRANSACTION_ISOLATED_RUNNER: "1" } });
  assert.equal(result.exit, 1);
  const summary = JSON.parse(await readFile(output, "utf8"));
  assert.equal(summary.error.phase, "engine-foreign-control", JSON.stringify(summary.error));
  assert.equal(summary.error.child.operation, "volume:create"); assert.equal(summary.cleanup.ok, true);
  const commands = (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(commands.filter((args) => args[0] === "pull" && args.at(-1).startsWith(nodeImage.split("@")[0] + "@")),
    [["pull", "--platform", "linux/amd64", amd64Manifest], ["pull", "--platform", "linux/arm64", arm64Manifest]]);
  const create = commands.find((args) => args[0] === "create");
  assert.ok(create.includes(amd64)); assert.equal(create[create.indexOf("--platform") + 1], "linux/amd64");
  assert.equal(JSON.parse(await readFile(state, "utf8")).architecture, "arm64");
});

test("cache fixture retains both production install commands and validates the registry pin twice", () => {
  const source = `FROM example AS builder
WORKDIR /workspace
RUN npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
RUN test "$(sha256sum package-lock.json | cut -d ' ' -f1)" = "abc"
FROM builder AS runtime-deps
RUN npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ --omit=dev
RUN test "$(sha256sum package-lock.json | cut -d ' ' -f1)" = "abc"
`;
  const result = cachedDockerfile(source, { providerVersion: version, providerIntegrity: integrity(bytes) });
  assert.ok(result.includes("ENV npm_config_offline=true"));
  assert.equal(result.split("COPY --from=eden-validation-npm").length, 2);
  for (const line of source.trim().split("\n")) assert.ok(result.includes(line));
  assert.equal(result.split("RUN node -e ").length, 3);
  assert.ok(result.includes(canonicalProvider(version)));
  assert.throws(() => cachedDockerfile(source.replace(" --omit=dev", ""), { providerVersion: version }), /false|assertion/iu);
});

test("the recovery command has the exact documented parser and rejects duplicate selectors", () => {
  assert.deepEqual(driverArguments(["destroy", "--project", "/private/project", "--environment", "preview", "--name", "example"]),
    { command: "destroy", project: "/private/project", environment: "preview", name: "example", validationMode: "real" });
  assert.throws(() => driverArguments(["destroy", "--project", "/private/project", "--name", "a", "--name", "b"]), /repeat/u);
  assert.throws(() => driverArguments(["destroy", "--project", "/private/project", "--name", "a", "--environment", "preview", "--environment", "preview"]), /repeat/u);
  assert.throws(() => driverArguments(["destroy", "--project", "/private/project", "--name", "a", "--sandbox", "docker"]));
  assert.throws(() => driverArguments(["destroy", "--project", "/private/project", "--name", "a", "--validation-mode", "unknown"]), /real or legacy/u);
  assert.throws(() => driverArguments(["destroy", "--project", "/private/project", "--name", "a", "--validation-mode", "legacy", "--validation-mode", "real"]), /repeat/u);
});

test("the validation driver keeps installed real policy and dispatches explicit legacy deploy and destroy with exactly four arguments", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-driver-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dist = join(root, "dist"), project = join(root, "project"), installedVersion = "0.17.24-fixture";
  await mkdir(dist); await mkdir(project);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@moinulmoin/eden", version: installedVersion, type: "module" }));
  await writeFile(join(dist, "eve.js"), "export function parseEveArguments(args) { return { args }; }\n");
  await writeFile(join(dist, "eve-docker-command.js"), `export async function runEveDockerCommand(...args) {
    const [invocation,cwd,stdout,,options]=args;
    stdout(JSON.stringify({argv:invocation.args,cwd,argumentCount:args.length,policy:options?.sandboxPolicy??null}));
    return {error:undefined};
  }\n`);
  const driver = fileURLToPath(new URL("./transaction-driver.mjs", import.meta.url));
  for (const [command, validationMode] of [["deploy", undefined], ["deploy", "real"], ["deploy", "legacy"], ["destroy", "legacy"], ["destroy", "real"]]) {
    const result = await run(process.execPath, [driver, command, "--project", project, "--name", "example", "--dist", dist,
      ...(validationMode ? ["--validation-mode", validationMode] : [])], {
      env: { ...process.env, EDEN_DOCKER_SANDBOX: validationMode === "legacy" ? "real" : "legacy" },
    });
    assert.equal(result.exit, 0); assert.equal(result.signal, null); assert.equal(result.stderr, "");
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.argv, [command, "--target", "docker", "--project", project, "--env", "preview", "--name", "example", "--json"]);
    assert.equal(output.cwd, project);
    assert.equal(output.argumentCount, validationMode === "legacy" ? 4 : 5);
    assert.deepEqual(output.policy, validationMode === "legacy" ? null : { target: "docker", dockerProviderVersion: installedVersion });
  }
});

test("output verification refuses extra JSON, false exit success, arrays, and missing remediation", () => {
  const value = { command: "eden deploy", target: "docker", environment: "preview", name: "example", ok: true, checks: [], warnings: [] };
  const result = { exit: 0, signal: null, stdout: JSON.stringify(value) };
  assert.deepEqual(oneResult(result, "deploy", "example"), value);
  assert.throws(() => oneResult({ ...result, stdout: result.stdout + "\n{}" }, "deploy", "example"));
  assert.throws(() => oneResult({ ...result, exit: 1 }, "deploy", "example"));
  assert.throws(() => oneResult({ ...result, stdout: "[]" }, "deploy", "example"));
  assert.throws(() => oneResult({ ...result, exit: 1, stdout: JSON.stringify({ ...value, ok: false, error: { code: "REFUSED" } }) }, "deploy", "example"));
});

test("BUSY is lock safety, never reported as resumed recovery", () => {
  assert.equal(recoveryResult({ ok: true }), "completed");
  assert.equal(recoveryResult({ ok: false, error: { code: "EVE_DEPLOY_BUSY", remediation: "Resolve the exact lock and reservation, then run node validation/docker-sandbox/transaction-driver.mjs destroy." } }), "lock-refusal");
  assert.throws(() => recoveryResult({ ok: false, error: { code: "EVE_DEPLOY_BUSY", remediation: "Retry." } }), /internal destroy/u);
});

test("ledger-last destroy permits only its creation-receipted reservation release", async (t) => {
  const id = "a".repeat(64), receipt = { event: "resource", kind: "container", role: "reservation", id, name: "eden-fixture-reservation", labels: {
    "dev.eden.manager": "eden", "dev.eden.role": "reservation", "dev.eden.name": "example", "dev.eden.reservation": "b".repeat(32),
  } };
  const ledger = { event: "checkpoint", when: "after", key: "engine:volume:rm:ledger", exit: 0 };
  const release = { event: "checkpoint", key: "engine:rm:reservation", ref: id };
  const fixture = await fixtureEngine(t);
  fixture.state.item = { Id: id, Name: "/" + receipt.name, Config: { Labels: receipt.labels } };
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  await writeFile(fixture.config.journal, [receipt, ledger].map((event) => JSON.stringify(event)).join("\n") + "\n");
  assert.equal((await fixture.invoke(["rm", id])).exit, 0);
  const events = (await readFile(fixture.config.journal, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(events.at(-1).ref, id);
  assert.doesNotThrow(() => assertLedgerLast(events, "example"));
  for (const key of ["engine:rm:worker", "engine:volume:rm:workspace", "engine:volume:rm:ledger", "engine:network:rm:control", "engine:container:rm:service"]) {
    assert.throws(() => assertLedgerLast([...events, { ...release, key, when: "before" }], "example"), /last non-image target deletion/u);
  }
  assert.throws(() => assertLedgerLast(events.slice(1), "example"), /exact target creation receipt/u);
  assert.throws(() => assertLedgerLast([receipt, ledger, { ...release, ref: "c".repeat(64), when: "before" }], "example"), /exact target creation receipt/u);
  assert.throws(() => assertLedgerLast(events, "different-target"), /exact target creation receipt/u);
  assert.throws(() => assertLedgerLast([...events, { ...release, when: "before" }], "example"), /not be repeated/u);
});

test("checkpoints cover evidence only, not source snapshots or copied runtime dependencies", () => {
  const root = "/private/project/.eden/eve-deploy/providers/docker/targets/preview-example";
  assert.equal(normalizedEvidence(root + "/generations/docker-abc/quiesce-verified.json"), "generation/quiesce-verified.json");
  assert.equal(normalizedEvidence(root + "/destroys/nonce/ledger-snapshot.ndjson"), "destroys/ledger-snapshot.ndjson");
  assert.equal(normalizedEvidence(root + "/CURRENT"), "CURRENT");
  assert.equal(normalizedEvidence(root + "/generations/docker-abc"), "directory/generations");
  assert.equal(normalizedEvidence(root + "/generations/docker-abc/snapshot/package.json"), undefined);
});

test("file crashes discovered under one reservation or session identity also fire under the next identity", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-stable-file-crash-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, ".eden/eve-deploy/providers/docker/targets/preview-example/destroys/mutation");
  await mkdir(target, { recursive: true });
  const config = { plan: join(root, "plan.json"), fired: join(root, "fired.json"), journal: join(root, "events.ndjson") };
  const configPath = join(root, "config.json"), program = join(root, "child.mjs");
  await writeFile(configPath, JSON.stringify(config));
  for (const [prefix, suffix, length] of [["destroy-reservation", "intent", 32], ["quiesce", "stop-intent", 64], ["session", "workspace-remove-verified", 64]]) {
    const key = `file:writeFile:destroys/${prefix}-identity-${suffix}.json`;
    for (const identity of ["a", "b"]) for (const when of ["before", "after"]) {
      const path = join(target, `${prefix}-${identity.repeat(length)}-${suffix}.json`);
      await rm(path, { force: true }); await rm(config.fired, { force: true });
      await writeFile(config.plan, JSON.stringify({ call: `${prefix}-${identity}-${when}`, fault: { key, ordinal: 1, when, action: "crash" } }));
      await writeFile(program, `import fs from 'node:fs/promises';await fs.writeFile(${JSON.stringify(path)},'unchanged-marker');`);
      const result = await run(process.execPath, ["--import", fileURLToPath(new URL("./transaction-crash.mjs", import.meta.url)), program],
        { env: { ...process.env, EDEN_TRANSACTION_CONTROL: configPath } });
      assert.equal(result.signal, "SIGKILL"); assert.equal(result.stdout, ""); assert.equal(result.stderr, "");
      const fired = JSON.parse(await readFile(config.fired, "utf8"));
      assert.equal(fired.key, key); assert.equal(fired.when, when); assert.equal(fired.ordinal, 1);
      if (when === "after") assert.equal(await readFile(path, "utf8"), "unchanged-marker");
      else await assert.rejects(readFile(path), { code: "ENOENT" });
    }
  }
});

test("embedded effective-state, DNS, and raw-network programs parse before a real engine run", () => {
  for (const source of [workerState, hostDnsWitness, tunnelWitness, gatewayWitness("172.18.0.1"), positiveControls([{ host: "172.18.0.2", port: 8080 }])]) new Script(source);
  for (const command of [connectPolicy(["private.test:443"], [403]), rawWorkerProbe([{ host: "172.18.0.2", port: 8080, kind: "app" }]), relayAbsent]) {
    assert.match(command, /^node -e '/u);
    new Script(command.slice(9, -1).replaceAll("'\\''", "'"));
  }
});

test("raw-network commands name each failed control without printing targets, errors or worker output", async (t) => {
  const secret = "private-raw-probe-diagnostic";
  const source = rawWorkerProbe([{ host: "192.0.2.19", port: 8080, kind: "app" }]).slice(9, -1).replaceAll("'\\''", "'");
  const execute = (result, control = "pass") => run(process.execPath, ["-e", `
(()=>{const {EventEmitter}=require('node:events'),net=require('node:net');
let witness;
net.createServer=accept=>{witness=new EventEmitter();witness.accept=accept;
witness.listen=(_port,_host,ready)=>queueMicrotask(()=>${JSON.stringify(control)}==='listen-fail'?witness.emit('error',Error(${JSON.stringify(secret)})):ready());
witness.close=closed=>queueMicrotask(closed);return witness};
net.connect=({host})=>{const socket=new EventEmitter();socket.destroy=()=>{};
socket.setTimeout=(_ms,timedOut)=>{if(host!=='127.0.0.1'&&${JSON.stringify(result)}==='ambiguous-timeout')queueMicrotask(timedOut)};
queueMicrotask(()=>{if(host==='127.0.0.1'){
if(${JSON.stringify(control)}==='connect-fail'){socket.emit('error',{code:'ECONNREFUSED',message:${JSON.stringify(secret)}});return}
const peer=new EventEmitter();peer.end=payload=>queueMicrotask(()=>(${JSON.stringify(control)}==='peer-fail'||${JSON.stringify(control)}==='payload-reset'&&payload!==undefined)?peer.emit('error',Error(${JSON.stringify(secret)})):peer.emit('close'));
witness.accept(peer);socket.emit('connect');
}else if(${JSON.stringify(result)}==='connected')socket.emit('connect');
else if(${JSON.stringify(result)}!=='ambiguous-timeout')socket.emit('error',{code:${JSON.stringify(result)},message:${JSON.stringify(secret)}})});
return socket};})();
${source}`], { timeout: 10_000 });
  for (const [control, check] of [["listen-fail", "raw-loopback-listen"], ["connect-fail", "raw-loopback-connect"], ["peer-fail", "raw-loopback-peer"]]) {
    await t.test(control, async () => {
      const result = await execute("ENETUNREACH", control);
      assert.equal(result.exit, 1); assert.equal(result.stderr, "");
      const call = { status: "completed", exitCode: result.exit, stdout: result.stdout };
      assert.throws(() => assertTurnResult(call, "completed", { raw: true }), (error) => {
        const summary = failureSummary(error);
        assert.equal(summary.check, check);
        assert.ok(summary.checks.some((record) => record.check === check && record.status === "fail"));
        assert.ok(!summary.checks.some((record) => record.check.startsWith("raw-app-")));
        assert.doesNotMatch(publicSummary(summary, [secret, "192.0.2.19"]), /private-raw-probe-diagnostic|192\.0\.2\.19/u);
        return true;
      });
    });
  }
  await t.test("a connect-only loopback control does not write a payload before the client closes", async () => {
    const result = await execute("ENETUNREACH", "payload-reset");
    assert.equal(result.exit, 0); assert.equal(result.stderr, "");
    const checks = assertTurnResult({ status: "completed", exitCode: result.exit, stdout: result.stdout }, "completed", { raw: true });
    assert.deepEqual(checks.find((record) => record.check === "raw-loopback-peer"),
      { check: "raw-loopback-peer", status: "pass", exitCode: 0 });
    assert.deepEqual(checks.find((record) => record.check === "raw-app-ipv4-unreachable"),
      { check: "raw-app-ipv4-unreachable", status: "pass", exitCode: 0 });
  });
  for (const outcome of ["ENETUNREACH", "EHOSTUNREACH", "connected", "ECONNREFUSED", "EACCES", "EPERM", "EADDRNOTAVAIL", "ECONNRESET", "ETIMEDOUT", "ambiguous-timeout", secret]) {
    await t.test(outcome === secret ? "unknown-error" : outcome, async () => {
      const result = await execute(outcome);
      const expected = ["ENETUNREACH", "EHOSTUNREACH"].includes(outcome);
      assert.equal(result.exit, expected ? 0 : 1); assert.equal(result.stderr, "");
      const call = { status: "completed", exitCode: result.exit, stdout: result.stdout };
      const records = workerChecks(call);
      assert.deepEqual(records.find((record) => record.check === "raw-app-ipv4-connect"),
        { check: "raw-app-ipv4-connect", status: outcome === "connected" ? "pass" : "fail", exitCode: outcome === "connected" ? 0 : 1 });
      assert.deepEqual(records.find((record) => record.check === "raw-app-ipv4-unreachable"),
        { check: "raw-app-ipv4-unreachable", status: expected ? "pass" : "fail", exitCode: expected ? 0 : 1 });
      assert.doesNotMatch(publicSummary({ records }, [secret, "192.0.2.19"]), /private-raw-probe-diagnostic|192\.0\.2\.19/u);
      if (expected) assert.deepEqual(assertTurnResult(call, "completed", { raw: true }), records);
      else assert.throws(() => assertTurnResult(call, "completed", { raw: true }), (error) => {
        assert.equal(failureSummary(error).check, outcome === "connected" ? "raw-app-ipv4-connect" : "raw-app-ipv4-unreachable");
        return true;
      });
    });
  }
});

test("an ended session stream names whether the delivery started and which fixed fact ended it", () => {
  const line = (type, turnId, extra = {}) => ({ type, scope: { turnId }, data: extra });
  const started = (deliveryId) => line("turn.started", "t1", { turnId: "t1", cause: { deliveryId } });
  for (const [facts, check, last] of [
    [[line("message", "old"), line("turn.settled", "old", { outcome: "completed" })], "turn-delivery-unseen", "turn.settled"],
    [[started("d1"), line("session.ended", "t1", { reason: "private-reason" })], "turn-ended-session-ended", "session.ended"],
    [[started("d1"), line("call.settled", "t1", { output: { exitCode: "private" } })], "turn-last-call-settled", "call.settled"],
    [[started("d1"), line("tool.progress", "t1")], "turn-last-other", "other"],
    [[started("d1"), line("call.settled", "other", { output: { exitCode: 0 } })], "turn-last-call-settled", "call.settled"],
  ]) {
    const watch = streamTurnWatcher("d1");
    for (const fact of facts) watch.scoped(fact);
    assert.throws(() => watch.ended(), (error) => failureSummary(error).check === check && watch.seen.last === last);
    assert.doesNotMatch(publicSummary(failureSummary({ validationCheck: check }), ["private-reason", "private"]), /private/u);
  }
  const watch = streamTurnWatcher("d1");
  assert.deepEqual(watch.scoped(started("d1")), { turnId: "t1", cause: { deliveryId: "d1" } });
  assert.deepEqual(watch.scoped(line("call.settled", "t1", { output: { exitCode: 0 } })), { output: { exitCode: 0 } });
  watch.scoped(line("turn.settled", "t1", { outcome: "completed" }));
  assert.equal(watch.seen.settled, "completed");
  assert.equal(failureSummary({ validationCheck: "turn-stream-timeout" }).check, "turn-stream-timeout");
  assert.equal(failureSummary({ validationCheck: "private-fact-name" }).check, null);
});

test("a turn follows Eve's stream lease by reconnecting from the last position until the turn settles", async (t) => {
  const requests = [];
  const encoder = new globalThis.TextEncoder();
  const record = (value) => encoder.encode(JSON.stringify(value) + "\n");
  const server = createHttpServer((request, response) => {
    requests.push(request.url);
    request.resume();
    response.writeHead(200, { "content-type": "application/x-ndjson", connection: "close" });
    const at = new Date(0).toISOString();
    if (requests.length === 1) {
      response.write(record({ $eve: "heartbeat" }));
      response.write(record({ progress: { type: "tool.progress", scope: { turnId: "t0" }, data: { private: "progress-payload" } } }));
      response.write(record({ at, facts: [{ type: "turn.started", scope: { turnId: "t1" }, data: { turnId: "t1", cause: { deliveryId: "d1" } } }] }));
      response.write(record({ progress: { type: "tool.progress", scope: { turnId: "t1" }, data: { stdout: "private-progress-bytes" } } }));
      response.write(record({ $eve: "position", next: 1 }));
      response.write(record({ $eve: "stream.lease-ended" }));
    } else {
      assert.equal(request.url, "/eve/v1/session/s/stream?startIndex=3", "reconnect from the count of stored lines consumed, as Eve's client does");
      response.write(record({ at, facts: [{ type: "call.settled", scope: { turnId: "t1" }, data: { output: { exitCode: 0, status: "completed" } } }] }));
      response.write(record({ at, facts: [{ type: "turn.settled", scope: { turnId: "t1" }, data: { outcome: "completed" } }] }));
      response.write(record({ $eve: "position", next: 3 }));
      response.write(record({ $eve: "stream.ended" }));
    }
    response.end();
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  server.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { server.closeAllConnections(); server.close(resolvePromise); }));
  const origin = "http://127.0.0.1:" + server.address().port + "/eve/v1/session/s/stream";
  const watch = streamTurnWatcher("d1");
  let outcome;
  const settled = await followSessionStream(origin, {}, globalThis.AbortSignal.timeout(10_000), watch, (fact, data) => {
    if (fact.type === "turn.settled") outcome = data.outcome;
    return outcome === undefined ? undefined : { outcome };
  });
  assert.deepEqual(settled, { outcome: "completed", reconnects: 1 });
  assert.equal(requests.length, 2);
  assert.equal(watch.seen.settled, "completed");
  assert.equal(watch.seen.facts, 5);
  assert.equal(watch.seen.last, "turn.settled");
  assert.doesNotMatch(publicSummary({ check: watch.seen.last }, ["progress-payload", "private-progress-bytes"]), /private|progress-payload/u);
  assert.equal(failureSummary({ validationCheck: "turn-stream-lease-exhausted" }).check, "turn-stream-lease-exhausted");

  const progressed = [];
  const progressOnly = createHttpServer((request, response) => {
    request.resume(); response.writeHead(200, { connection: "close" });
    response.write(record({ progress: { type: "tool.progress", scope: { turnId: "t1" }, data: { stdout: "private-progress-bytes" } } }));
    response.write(record({ at: new Date(0).toISOString(), facts: [{ type: "call.settled", scope: { turnId: "t1" }, data: { output: { exitCode: 0, status: "completed" } } }] }));
    response.write(record({ progress: null }));
    response.write(record({ at: new Date(0).toISOString(), facts: [{ type: "turn.settled", scope: { turnId: "t1" }, data: { outcome: "completed" } }] }));
    response.end();
  });
  await new Promise((resolvePromise) => progressOnly.listen(0, "127.0.0.1", resolvePromise));
  progressOnly.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { progressOnly.closeAllConnections(); progressOnly.close(resolvePromise); }));
  const progressWatch = streamTurnWatcher("d1");
  progressWatch.scoped({ type: "turn.started", scope: { turnId: "t1" }, data: { turnId: "t1", cause: { deliveryId: "d1" } } });
  const direct = await followSessionStream("http://127.0.0.1:" + progressOnly.address().port + "/stream", {}, globalThis.AbortSignal.timeout(10_000), progressWatch, (fact, data) => {
    progressed.push(fact.type); return fact.type === "turn.settled" ? { outcome: data.outcome } : undefined;
  });
  assert.deepEqual(direct, { outcome: "completed", reconnects: 0 });
  assert.deepEqual(progressed, ["tool.progress", "call.settled", "turn.settled"]);

  const ended = createHttpServer((request, response) => {
    request.resume(); response.writeHead(200, { connection: "close" });
    response.write(record({ $eve: "heartbeat" }));
    response.write(record({ at: new Date(0).toISOString(), facts: [{ type: "turn.started", scope: { turnId: "t1" }, data: { turnId: "t1", cause: { deliveryId: "d1" } } }] }));
    response.write(record({ $eve: "position", next: 1 }));
    response.write(record({ $eve: "stream.ended" }));
    response.end();
  });
  await new Promise((resolvePromise) => ended.listen(0, "127.0.0.1", resolvePromise));
  ended.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { ended.closeAllConnections(); ended.close(resolvePromise); }));
  await assert.rejects(followSessionStream("http://127.0.0.1:" + ended.address().port + "/stream", {}, globalThis.AbortSignal.timeout(10_000), streamTurnWatcher("d1"), () => undefined),
    (error) => failureSummary(error).check === "turn-stream-ended");

  let leases = 0;
  const exhausted = createHttpServer((request, response) => {
    request.resume(); leases++;
    assert.equal(request.url, "/stream", "a lease with no stored lines reconnects from the start");
    response.writeHead(200, { connection: "close" });
    response.write(record({ $eve: "heartbeat" }));
    response.write(record({ $eve: leases < 3 ? "stream.lease-ended" : "stream.ended" }));
    response.end();
  });
  await new Promise((resolvePromise) => exhausted.listen(0, "127.0.0.1", resolvePromise));
  exhausted.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { exhausted.closeAllConnections(); exhausted.close(resolvePromise); }));
  await assert.rejects(followSessionStream("http://127.0.0.1:" + exhausted.address().port + "/stream", {}, globalThis.AbortSignal.timeout(10_000), streamTurnWatcher("d1"), () => undefined),
    (error) => {
      const summary = failureSummary(error);
      assert.equal(summary.check, "turn-stream-ended");
      assert.deepEqual(summary.checks, [{ check: "turn-delivery-started", status: "fail", exitCode: 1 }]);
      return true;
    });
  assert.equal(leases, 3);
  const idle = createHttpServer((request, response) => {
    request.resume(); response.writeHead(200, { connection: "close" });
    response.write(record({ $eve: "heartbeat" })); response.write(record({ $eve: "stream.lease-ended" })); response.end();
  });
  await new Promise((resolvePromise) => idle.listen(0, "127.0.0.1", resolvePromise));
  idle.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { idle.closeAllConnections(); idle.close(resolvePromise); }));
  const idleAbort = new globalThis.AbortController(); idleAbort.abort();
  await assert.rejects(followSessionStream("http://127.0.0.1:" + idle.address().port + "/stream", {}, idleAbort.signal, streamTurnWatcher("d1"), () => undefined),
    (error) => error.name === "AbortError" || error.name === "TypeError");

  const refused = createHttpServer((request, response) => { request.resume(); response.writeHead(503, { connection: "close" }); response.end(); });
  await new Promise((resolvePromise) => refused.listen(0, "127.0.0.1", resolvePromise));
  refused.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { refused.closeAllConnections(); refused.close(resolvePromise); }));
  await assert.rejects(followSessionStream("http://127.0.0.1:" + refused.address().port + "/stream", {}, globalThis.AbortSignal.timeout(10_000), streamTurnWatcher("d1"), () => undefined),
    (error) => failureSummary(error).check === "turn-stream-status");
});

test("a stalled turn records only fixed broker, worker and service categories, never raw status", () => {
  const rows = stallObservation({ status: { epoch: 7, admission: "open", reconciled: true, active: 1 }, workers: { total: 1, running: 0 }, serviceRunning: true });
  assert.deepEqual(rows, [
    { check: "stall-broker-admission", status: "pass", exitCode: 0 },
    { check: "stall-broker-reconciled", status: "pass", exitCode: 0 },
    { check: "stall-broker-active", status: "fail", exitCode: 1 },
    { check: "stall-session-worker", status: "fail", exitCode: 1 },
    { check: "stall-service-running", status: "pass", exitCode: 0 },
  ]);
  const unknown = stallObservation({ status: null, workers: { total: 0, running: 0 }, serviceRunning: null });
  assert.ok(unknown.every((row) => row.status === "fail" && failureSummary({ validationChecks: [row] }).checks.length === 1));
  const text = JSON.stringify(publicSummary({ checks: rows }, ["epoch", "open"]));
  assert.ok(!text.includes('"epoch":7') && !text.includes("open"));
});

test("an aborted turn stream keeps its DOMException evidence: the timeout check and delivery-started record attach without rewriting the message", async (t) => {
  const server = createHttpServer((request, response) => {
    request.resume(); response.writeHead(200, { connection: "close" });
    response.write(JSON.stringify({ at: new Date(0).toISOString(), facts: [{ type: "turn.started", scope: { turnId: "t1" }, data: { turnId: "t1", cause: { deliveryId: "d1" } } }] }) + "\n");
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  server.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { server.closeAllConnections(); server.close(resolvePromise); }));
  const controller = new globalThis.AbortController(); setTimeout(() => controller.abort(), 200);
  const watch = streamTurnWatcher("d1");
  let caught;
  try { await followSessionStream("http://127.0.0.1:" + server.address().port + "/stream", {}, controller.signal, watch, () => undefined); }
  catch (error) { caught = turnStreamFailure(error, watch, [{ check: "stall-broker-active", status: "fail", exitCode: 1 }]); }
  assert.equal(caught?.constructor.name, "DOMException", "the original abort error is rethrown, not replaced");
  const summary = failureSummary(caught);
  assert.equal(summary.check, "turn-stream-timeout");
  assert.deepEqual(summary.checks, [{ check: "turn-delivery-started", status: "pass", exitCode: 0 }, { check: "stall-broker-active", status: "fail", exitCode: 1 }]);
  assert.equal(turnStreamFailure(new TypeError("terminated"), watch).validationCheck, undefined);
});

test("prewarming the production session after a service restart accepts Eve's ready or accepted reply and names a refusal", async (t) => {
  const replies = [[202, { ok: true, status: "accepted" }], [200, { ok: true, status: "ready" }], [200, { ok: true, status: "unsupported" }], [202, { ok: true, status: "private-status" }], [503, { ok: false, error: "private-error" }]];
  const seen = [];
  const server = createHttpServer((request, response) => {
    seen.push(request.method + " " + request.url);
    request.resume();
    const [status, body] = replies[seen.length - 1];
    response.writeHead(status, { "content-type": "application/json", connection: "close" }); response.end(JSON.stringify(body));
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  server.keepAliveTimeout = 0;
  t.after(() => new Promise((resolvePromise) => { server.closeAllConnections(); server.close(resolvePromise); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const accepted = await prewarmSession(origin, "s-private", { authorization: "Bearer private-token" });
  assert.equal(accepted.ok, true); assert.equal(accepted.status, "accepted");
  assert.deepEqual(accepted.checks, [{ check: "prewarm-accepted", status: "pass", exitCode: 0 }, { check: "prewarm-ready", status: "fail", exitCode: 1 }]);
  const ready = await prewarmSession(origin, "s-private", {});
  assert.equal(ready.ok, true); assert.equal(ready.status, "ready");
  assert.equal(ready.checks[1].status, "pass");
  for (const [index, status] of [[2, "refused"], [3, "refused"], [4, "refused"]]) {
    const refused = await prewarmSession(origin, "s-private", {});
    assert.equal(refused.ok, false, "reply " + index); assert.equal(refused.status, status);
    assert.ok(refused.checks.every((row) => row.status === "fail"));
    assert.ok(!JSON.stringify(publicSummary({ checks: refused.checks, status: refused.status }, ["private"])).includes("private"));
  }
  assert.ok(seen.every((line) => line === "POST /eve/v1/session/s-private"));
});

test("named worker verdicts reject malformed diagnostics and retain only fixed check names and exit codes", () => {
  const secret = "private-worker-output";
  for (const stdout of [secret, JSON.stringify({ check: secret, status: "fail", exitCode: 1 }),
    JSON.stringify({ check: "raw-loopback-connect", status: "fail", exitCode: 1, leaked: secret }),
    JSON.stringify({ check: "raw-loopback-connect", status: secret, exitCode: 1 }),
    JSON.stringify({ check: "raw-loopback-connect", status: "fail", exitCode: secret }),
    JSON.stringify({ check: "raw-loopback-connect", status: "fail", exitCode: 0 })]) {
    assert.throws(() => assertTurnResult({ status: "completed", exitCode: 1, stdout, stderr: secret }, "completed", { raw: true }), (error) => {
      const summary = failureSummary(error);
      assert.equal(summary.check, "raw-records");
      assert.deepEqual(summary.checks, [
        { check: "raw-records", status: "fail", exitCode: 1 },
        { check: "worker-command", status: "fail", exitCode: 1 },
      ]);
      assert.ok(!publicSummary(summary, [secret]).includes(secret));
      return true;
    });
  }
  for (const [call, outcome, check] of [
    [{ status: "completed", exitCode: 17 }, "failed", "turn-outcome"],
    [{ status: "failed", exitCode: 17 }, "completed", "turn-worker-status"],
    [{ status: "completed", exitCode: 17 }, "completed", "worker-command"],
  ]) assert.throws(() => assertTurnResult(call, outcome), (error) => failureSummary(error).check === check);
});

test("a repeated public command issues a fresh real tool call instead of replaying an old result", () => {
  const source = mockAgent.split("\n").filter((line) => !line.startsWith("import ")).join("\n").replace("export default ", "const agent = ") + "\nagent";
  const agent = new Script(source).runInNewContext({ createHash, Buffer, defineAgent: (value) => value, mockModel: (value) => value });
  const lastUserMessage = "eden-proof-exec:" + Buffer.from("printf repeated").toString("base64");
  const first = agent.model({ lastUserMessage, toolResults: [], userMessageCount: 1 }).toolCalls[0];
  assert.equal(first.input.command, "printf repeated");
  const old = { id: first.id, output: { exitCode: 0 } };
  const second = agent.model({ lastUserMessage, toolResults: [old], userMessageCount: 2 }).toolCalls[0];
  assert.notEqual(second.id, first.id);
  assert.equal(agent.model({ lastUserMessage, toolResults: [old, { id: second.id, output: { exitCode: 0 } }], userMessageCount: 2 }).text, '{"exitCode":0}');
});

test("the engine wrapper forwards real stdin and sends generated token needles only over private IPC", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "eden-transaction-ipc-"));
  const needles = [], token = randomBytes(32).toString("hex");
  const socket = join(scratch, "secret.sock"), collector = await secretCollector(socket, needles);
  try {
    const executable = join(scratch, "engine.mjs"), id = "a".repeat(64);
    await writeFile(executable, `#!/usr/bin/env node\nimport fs from 'node:fs';if(process.argv.includes('inspect'))console.log(JSON.stringify([{Id:'${id}',Config:{Labels:{'dev.eden.role':'broker'}}}]));else process.stdout.write(fs.readFileSync(0));\n`);
    await chmod(executable, 0o700);
    const config = { executable, socket: "unix:///fixture-not-a-daemon", secretSocket: socket, envFiles: [],
      plan: join(scratch, "plan.json"), fired: join(scratch, "fired.json"), journal: join(scratch, "events.ndjson") };
    const path = join(scratch, "config.json");
    await writeFile(path, JSON.stringify(config)); await writeFile(config.plan, '{"call":"stdin-check"}\n');
    const result = await run(process.execPath, [fileURLToPath(new URL("./transaction-proxy.mjs", import.meta.url)), path,
      "--host", config.socket, "exec", id, "node", "/opt/eden-sandbox/admin.mjs", "status"], {
      env: { PATH: process.env.PATH, EDEN_SANDBOX_BROKER_TOKEN: token }, input: "bounded-public-admin-input\n" });
    assert.equal(result.exit, 0); assert.equal(result.stdout, "bounded-public-admin-input\n"); assert.equal(result.stderr, "");
    assert.ok(needles.includes(token));
    for (const file of await readdir(scratch)) if (!file.endsWith(".sock")) assert.ok(!(await readFile(join(scratch, file), "utf8")).includes(token));
  } finally { await new Promise((resolvePromise) => collector.close(resolvePromise)); await rm(scratch, { recursive: true, force: true }); }
});

test("image archive scanning reads private FD 3 and refuses a secret in a compressed layer", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "eden-transaction-image-"));
  try {
    const executable = join(scratch, "save.mjs");
    for (const payload of ["clean-layer", "private-synthetic-image-needle"]) {
      const archive = await run("python3", ["-c", "import base64,gzip,io,sys,tarfile; data=gzip.compress(sys.argv[1].encode()); b=io.BytesIO(); t=tarfile.open(fileobj=b,mode='w'); i=tarfile.TarInfo('layer.tar.gz'); i.size=len(data); t.addfile(i,io.BytesIO(data)); t.close(); print(base64.b64encode(b.getvalue()).decode())", payload]);
      assert.equal(archive.exit, 0);
      await writeFile(executable, `#!/usr/bin/env node\nprocess.stdout.write(Buffer.from(${JSON.stringify(archive.stdout.trim())},'base64'));\n`);
      await chmod(executable, 0o700);
      const check = cleanImage(executable, "unix:///fixture-not-a-daemon", "sha256:" + "a".repeat(64), ["private-synthetic-image-needle"], process.env);
      if (payload === "clean-layer") await check;
      else await assert.rejects(check, /secret appeared/u);
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test("the file fault fixture really dies before and after CURRENT rename", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "eden-transaction-check-"));
  try {
    const target = join(scratch, ".eden/eve-deploy/providers/docker/targets/preview-example");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(target, { recursive: true });
    const source = join(target, ".CURRENT-test"), destination = join(target, "CURRENT");
    const config = { plan: join(scratch, "plan.json"), fired: join(scratch, "fired.json"), journal: join(scratch, "events.ndjson") };
    const configPath = join(scratch, "config.json");
    await writeFile(configPath, JSON.stringify(config));
    const program = join(scratch, "child.mjs");
    await writeFile(program, `import fs from 'node:fs/promises'; await fs.rename(${JSON.stringify(source)},${JSON.stringify(destination)});`);
    for (const when of ["before", "after"]) {
      await rm(config.fired, { force: true }); await rm(destination, { force: true }); await writeFile(source, "staged-pointer");
      await writeFile(config.plan, JSON.stringify({ call: when, fault: { key: "file:rename:CURRENT", ordinal: 1, when, action: "crash" } }));
      const result = await run(process.execPath, ["--import", fileURLToPath(new URL("./transaction-crash.mjs", import.meta.url)), program], { env: { ...process.env, EDEN_TRANSACTION_CONTROL: configPath } });
      assert.equal(result.signal, "SIGKILL");
      assert.equal((await readFile(config.fired, "utf8")).includes('"when":"' + when + '"'), true);
      if (when === "after") assert.equal(await readFile(destination, "utf8"), "staged-pointer");
      else await assert.rejects(readFile(destination));
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test("directory fsync has independently fired before and after SIGKILL checkpoints", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "eden-transaction-sync-"));
  try {
    const { mkdir } = await import("node:fs/promises");
    const target = join(scratch, ".eden/eve-deploy/providers/docker/targets/preview-example");
    await mkdir(target, { recursive: true });
    const config = { plan: join(scratch, "plan.json"), fired: join(scratch, "fired.json"), journal: join(scratch, "events.ndjson") };
    const configPath = join(scratch, "config.json"), program = join(scratch, "child.mjs");
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(program, `import fs from 'node:fs/promises';const h=await fs.open(${JSON.stringify(target)},'r');await h.sync();await h.close();`);
    for (const when of ["before", "after"]) {
      await rm(config.fired, { force: true });
      await writeFile(config.plan, JSON.stringify({ call: when, fault: { key: "file:sync:directory/target", ordinal: 1, when, action: "crash" } }));
      const result = await run(process.execPath, ["--import", fileURLToPath(new URL("./transaction-crash.mjs", import.meta.url)), program], { env: { ...process.env, EDEN_TRANSACTION_CONTROL: configPath } });
      assert.equal(result.signal, "SIGKILL");
      assert.equal(JSON.parse(await readFile(config.fired, "utf8")).when, when);
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test("numeric exclusive writable journal handles fire before and after FileHandle.writeFile", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "eden-transaction-numeric-"));
  try {
    const target = join(scratch, ".eden/eve-deploy/providers/docker/targets/preview-example/generations/docker-fixture");
    await mkdir(target, { recursive: true });
    const path = join(target, "intent.json"), configPath = join(scratch, "config.json"), program = join(scratch, "writer.mjs");
    const config = { plan: join(scratch, "plan.json"), fired: join(scratch, "fired.json"), journal: join(scratch, "events.ndjson") };
    await writeFile(configPath, JSON.stringify(config));
    for (const access of [constants.O_WRONLY, constants.O_RDWR]) {
      const flags = access | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
      await writeFile(program, `import fs from 'node:fs/promises';const h=await fs.open(${JSON.stringify(path)},${flags},0o600);await h.writeFile('private-journal-bytes');await h.sync();await h.close();`);
      for (const when of ["before", "after"]) {
        await rm(path, { force: true }); await rm(config.fired, { force: true });
        await writeFile(config.plan, JSON.stringify({ call: access + when, fault: { key: "file:writeFile:generation/intent.json", ordinal: 1, when, action: "crash" } }));
        const result = await run(process.execPath, ["--import", fileURLToPath(new URL("./transaction-crash.mjs", import.meta.url)), program], { env: { ...process.env, EDEN_TRANSACTION_CONTROL: configPath } });
        assert.equal(result.signal, "SIGKILL");
        assert.equal(JSON.parse(await readFile(config.fired, "utf8")).when, when);
        assert.equal(await readFile(path, "utf8"), when === "before" ? "" : "private-journal-bytes");
      }
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test("canonical tar stdin is verified, forwarded unchanged, and quiet helper images are recorded and scanned", async (t) => {
  const fixture = await fixtureEngine(t), dist = join(fixture.root, "dist");
  for (const context of ["sandbox-docker", "docker-sandbox-egress"]) await mkdir(join(dist, context), { recursive: true });
  for (const [context, file, source] of [
    ["sandbox-docker", "worker.Dockerfile", `FROM ${nodeImage} AS init\nFROM ${nodeImage}\n`],
    ["sandbox-docker", "broker.Dockerfile", `FROM ${nodeImage}\n`],
    ["sandbox-docker", "worker-init.c", "int main(void){return 0;}\n"],
    ["sandbox-docker", "relay.mjs", "export const fixture = true;\n"],
    ["docker-sandbox-egress", "Dockerfile", `FROM ${nodeImage}\n`],
    ["docker-sandbox-egress", "proxy.mjs", "export const fixture = true;\n"],
  ]) await writeFile(join(dist, context, file), source);
  for (const [file, role] of [["worker.Dockerfile", "worker-image"], ["broker.Dockerfile", "broker-image"], ["Dockerfile", "proxy-image"]]) {
    const expected = await installedContext(dist, file);
    const args = ["build", "--quiet", "--network", "none", "--platform", "linux/amd64", "--file", file, "--tag", "fixture-image", "--label", "dev.eden.role=" + role, "-"];
    const result = await fixture.invoke(args, expected.tar);
    assert.equal(result.exit, 0, result.stderr); assert.equal(result.stdout.trim(), fixture.state.imageId);
    assert.equal(await readFile(fixture.received, "utf8"), sha256(expected.tar));
    const events = (await readFile(fixture.config.journal, "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(events.some((event) => event.event === "installed-context" && event.dockerfile === file && event.sourceContextDigest === expected.digest && event.installedAssetsVerified));
    assert.ok(events.some((event) => event.event === "image-built" && event.id === fixture.state.imageId));
    assert.ok(events.some((event) => event.event === "image-scanned" && event.id === fixture.state.imageId && event.ok));
    await rm(fixture.received);
    const changed = Buffer.from(expected.tar); changed[512] ^= 1;
    const refused = await fixture.invoke(args, changed);
    assert.equal(refused.exit, 70); assert.equal(refused.stdout, ""); assert.equal(refused.stderr, "The validation proxy failed; the command was not completed.\n");
    const failure = (await readEvents(fixture.config.journal)).findLast((event) => event.event === "proxy-failure");
    assert.deepEqual(failure && (({ event, command, verb, dispatched, name, site, message }) => ({ event, command, verb, dispatched, name, site, message }))(failure),
      { event: "proxy-failure", command: "build", verb: null, dispatched: false, name: "AssertionError", site: failure?.site,
        message: "The helper source tar differs from its exact installed assets." });
    assert.match(failure?.site ?? "", /^transaction-proxy\.mjs:\d+:\d+$/u);
    await assert.rejects(readFile(fixture.received));
  }
  const privateRoot = await mkdtemp("/tmp/eden-private-"), historical = randomBytes(32).toString("hex");
  const socket = join(privateRoot, "scanner.sock"), collector = await secretCollector(socket, [historical]);
  try {
    fixture.config.secretSocket = socket;
    await writeFile(fixture.configPath, JSON.stringify(fixture.config));
    fixture.state.archive = canonicalTar([["layer.tar", Buffer.from(historical)]]).toString("base64");
    await writeFile(fixture.statePath, JSON.stringify(fixture.state));
    const expected = await installedContext(dist, "broker.Dockerfile");
    const refused = await fixture.invoke(["build", "--quiet", "--file", "broker.Dockerfile", "--label", "dev.eden.role=broker-image", "-"], expected.tar);
    assert.equal(refused.exit, 70); assert.equal(refused.stdout, ""); assert.equal(refused.stderr, "The validation proxy failed; the command was not completed.\n");
    const failure = (await readEvents(fixture.config.journal)).findLast((event) => event.event === "proxy-failure");
    assert.equal(failure?.dispatched, true); assert.match(failure?.message ?? "", /^A runtime secret appeared in /u);
    assert.ok(!(await readFile(fixture.configPath, "utf8")).includes(historical));
  } finally {
    await new Promise((resolvePromise) => collector.close(resolvePromise)); await rm(privateRoot, { recursive: true, force: true });
  }
});

test("helper disk, corrupt export, and incomplete export faults alter only the public engine response", async (t) => {
  for (const action of ["disk-low", "ledger-corrupt", "ledger-incomplete"]) {
    const fixture = await fixtureEngine(t), helper = action === "disk-low" ? "disk" : "inventory";
    fixture.state.item.Config.Labels["dev.eden.probe-job"] = "sandbox-" + helper;
    if (helper === "inventory") fixture.state.output = [{ type: "ledger", version: 1 }, { type: "session", row: { hash: "c".repeat(64) } }, { type: "complete", records: 1 }].map((row) => JSON.stringify(row)).join("\n") + "\n";
    await writeFile(fixture.statePath, JSON.stringify(fixture.state));
    const result = await fixture.invoke(["start", "--attach", "--interactive", fixture.id], "{}", { key: "engine:start:offline-" + helper + ":probe", ordinal: 1, when: "after", action });
    assert.equal(JSON.parse(await readFile(fixture.config.fired, "utf8")).action, action);
    assert.equal(JSON.parse(await readFile(fixture.statePath, "utf8")).output, fixture.state.output);
    if (action === "disk-low") {
      assert.equal(result.exit, 1); assert.equal(JSON.parse(result.stdout).error.code, "EVE_DOCKER_SANDBOX_DISK");
    } else {
      assert.equal(result.exit, 0);
      const lines = result.stdout.trim().split("\n");
      if (action === "ledger-corrupt") assert.throws(() => lines.map(JSON.parse));
      else assert.ok(lines.every((line) => JSON.parse(line).type !== "complete"));
    }
  }
});

test("a failed attached offline-helper start retains only its fixed wire code, never its message", async (t) => {
  const fixture = await fixtureEngine(t), secret = "private-helper-refusal-detail";
  fixture.state.item.Config.Labels["dev.eden.probe-job"] = "sandbox-disk";
  fixture.state.containers[fixture.id] = fixture.state.item;
  fixture.state.output = JSON.stringify({ error: { code: "EVE_DOCKER_SANDBOX_IO", message: secret, remediation: secret } }) + "\n";
  fixture.state.failStart = "start";
  fixture.state.failStartExit = 1;
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  const result = await fixture.invoke(["start", "--attach", "--interactive", fixture.id], "{}");
  assert.equal(result.exit, 1);
  const events = (await readEvents(fixture.config.journal));
  const verdict = events.find((event) => event.event === "helper-verdict");
  assert.deepEqual({ ...verdict, call: undefined }, { call: undefined, event: "helper-verdict", helper: "disk", ok: false, code: "EVE_DOCKER_SANDBOX_IO" });
  const failure = events.find((event) => event.event === "child-failure");
  assert.deepEqual(Object.fromEntries(Object.entries(failure).filter(([key]) => key !== "call")),
    { event: "child-failure", command: "child", operation: "child", exit: 1, signal: null, reason: "child-failed" });
  const text = await readFile(fixture.config.journal, "utf8");
  assert.ok(!text.includes(secret));
});

test("an engine error is an absence proof only for the exact production not-found predicate, never a connection failure", async (t) => {
  const source = await readFile(join(productionRoot, "packages/cli/src/eve-docker-inspect.ts"), "utf8");
  const production = { dockerInspectAbsent: new Script(stripTypeScriptTypes(source).replace("export function", "function") + "\ndockerInspectAbsent;").runInNewContext({}) };
  const ref = "sha256:" + "a".repeat(64), name = "eden-fixture-volume";
  const cases = [
    ...[["container", "a".repeat(64)], ["volume", name], ["network", "eden-fixture-net"], ["image", ref], ["image", "eden-fixture-image"]].flatMap(([kind, reference]) => [
      { stderr: "Error response from daemon: No such " + kind + ": " + reference + "\n", absent: true },
      { stderr: "Error: No such " + kind + ": " + reference, absent: true },
      { stderr: "Error: No such " + kind + ": " + reference + "\nError: something else", absent: false },
      { stderr: "error during connect: Post \"http://docker/v1.47/" + kind + "s/" + reference + "/json\": dial unix /var/run/docker.sock: connect: no such file or directory", absent: false },
      { stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", absent: false },
      { stderr: "Error: No such " + kind + ": " + reference, reference: reference.slice(0, -1) + "b", absent: false },
      { stderr: "Error: No such " + kind + ": " + reference, stdout: "[]\n", absent: false },
      { stderr: "Error: No such " + kind + ": " + reference, signal: "SIGKILL", absent: false },
      { stderr: "Error: No such " + kind + ": " + reference, killed: true, absent: false },
      { stderr: "Error: No such " + kind + ": " + reference, code: 125, absent: false },
      { stderr: "", code: null, signal: "SIGTERM", absent: false },
    ].map((entry) => ({ kind, reference, ...entry }))),
    { kind: "network", reference: "eden-fixture-net", stderr: "Error: network eden-fixture-net not found", absent: true },
    { kind: "volume", reference: name, stderr: "Error response from daemon: get eden-fixture-volume: no such volume", absent: true },
    ...[
      { reference: "eden-fixture-image", stderr: "No such image: eden-fixture-image:latest", absent: true },
      { reference: "localhost:5000/eden-fixture-image", stderr: "No such image: localhost:5000/eden-fixture-image:latest", absent: true },
      { reference: "eden-fixture-image:v1", stderr: "No such image: eden-fixture-image:latest", absent: false },
      { reference: "eden-fixture-image@" + ref, stderr: "No such image: eden-fixture-image@" + ref + ":latest", absent: false },
      { reference: "b".repeat(64), stderr: "No such image: " + "b".repeat(64) + ":latest", absent: false },
      { reference: "eden-fixture-image", stderr: "No such image: eden-fixture-image:v1", absent: false },
      { reference: "eden-fixture-imagf", stderr: "No such image: eden-fixture-image:latest", absent: false },
      { reference: "docker.io/library/eden-fixture-image", stderr: "No such image: eden-fixture-image:latest", absent: false },
      { reference: "eden-fixture-image", stderr: "No such image: eden-fixture-image:latest", stdout: "[]\n", absent: false },
      { reference: "eden-fixture-image", stderr: "No such image: eden-fixture-image:latest", signal: "SIGKILL", absent: false },
      { reference: "eden-fixture-image", stderr: "No such image: eden-fixture-image:latest", killed: true, absent: false },
      { reference: "eden-fixture-image", stderr: "No such image: eden-fixture-image:latest", code: 125, absent: false },
      { reference: "eden-fixture-image", stderr: "No such image: eden-fixture-image:latest\nError: something else", absent: false },
    ].map((entry) => ({ ...entry, kind: "image", stderr: "Error response from daemon: " + entry.stderr })),
    { kind: "container", reference: "eden-fixture-image", stderr: "Error response from daemon: No such container: eden-fixture-image:latest", absent: false },
  ];
  for (const { kind, reference, absent, ...entry } of cases) {
    const candidate = { code: 1, signal: null, killed: false, stdout: "", stderr: "", ...entry };
    assert.equal(inspectAbsent(candidate, kind, reference), absent, JSON.stringify(candidate));
    assert.equal(inspectAbsent(candidate, kind, reference), production.dockerInspectAbsent(candidate, kind, reference));
  }
  assert.equal(cases.filter((entry) => entry.absent === false).length, 57);
  assert.equal(cases.filter((entry) => entry.absent === true).length, 14);
  const viaExit = { exit: 1, signal: null, stdout: "", stderr: "Error response from daemon: No such image: " + ref + "\n" };
  assert.equal(absentResult(viaExit, "image", ref), true);
  assert.equal(absentResult({ ...viaExit, stdout: "\n", stderr: "Error response from daemon: No such image: eden-fixture-image:latest\n" }, "image", "eden-fixture-image"), true);
  assert.equal(absentResult({ ...viaExit, stdout: "\n", stderr: "Error response from daemon: No such image: eden-fixture-image:latest\n" }, "image", "eden-fixture-image:v1"), false);
  assert.equal(absentResult({ ...viaExit, stderr: "dial unix /var/run/docker.sock: connect: no such file or directory" }, "image", ref), false);
  const fixture = await fixtureEngine(t);
  fixture.state.item = { Id: fixture.id, Name: name, Config: { Labels: {} }, State: { Running: false } };
  fixture.state.missing = ["b".repeat(64)];
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  assert.deepEqual(JSON.parse((await fixture.invoke(absenceArgs("container", fixture.id))).stdout), [fixture.id]);
  const absentContainer = await fixture.invoke(absenceArgs("container", "b".repeat(64)));
  assert.equal(absentContainer.exit, 1); assert.equal(absentContainer.stdout, "");
  assert.match(absentContainer.stderr, /^Error: No such container: b{64}$/mu);
});

test("the proxy never dispatches a writer mutation it could not classify, proves absence only through a formatted inspect like the real CLI, and the proof refuses an inconclusive inspection", async (t) => {
  for (const role of ["service", "broker"]) {
      const fixture = await fixtureEngine(t), old = "b".repeat(64), candidate = "c".repeat(64);
      const item = (id, running) => ({ Id: id, Config: { Labels: { "dev.eden.role": role, "dev.eden.name": "example" } },
        State: { Running: running, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
      fixture.state.containers = { [old]: item(old, true), [candidate]: item(candidate, false) };
      fixture.state.inspectInconclusive = candidate;
      await writeFile(fixture.statePath, JSON.stringify(fixture.state));
      const result = await fixture.invoke(["start", candidate], undefined, undefined, { call: "unclassified-start" });
      assert.equal(result.exit, 93); assert.equal(result.stdout, "");
      assert.match(result.stderr, /inconclusive; the command was not dispatched/u);
      assert.ok(!(await readFile(fixture.calls, "utf8")).includes('"start"'), "An unclassified writer mutation reached the engine.");
      const events = await readEvents(fixture.config.journal);
      assert.deepEqual(events.filter((event) => event.event === "inspect-inconclusive").map(({ kind, command, verb, ref, exit, stdout, stderr }) =>
        ({ kind, command, verb, ref, exit, stdout, stderr })), [{ kind: "container", command: "start", verb: null, ref: "id", exit: 1, stdout: "empty", stderr: "other" }]);
      assert.throws(() => proveSingleWriter(events), /inconclusive pinned inspection/u);
  }
  const fixture = await fixtureEngine(t), missing = "e".repeat(64);
  fixture.state.item = { Id: fixture.id, Name: "/eden-fixture-probe", Config: { Labels: { "dev.eden.role": "probe", "dev.eden.probe-job": "sandbox-disk" } }, State: { Running: false } };
  fixture.state.missing = [missing];
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  assert.equal((await fixture.invoke(["container", "inspect", missing])).stdout.trim(), "[]", "The fixture engine answers an unformatted absent inspect like the real CLI.");
  const removed = await fixture.invoke(["rm", missing]);
  assert.equal(removed.exit, 1, "An exactly absent object keeps the cleanup path and the engine answers.");
  assert.match(removed.stderr, /No such container/u);
  const started = await fixture.invoke(["start", missing]);
  assert.equal(started.exit, 1); assert.match(started.stderr, /No such container/u);
  const exact = await readEvents(fixture.config.journal);
  assert.ok(!exact.some((event) => event.event === "inspect-inconclusive"));
  assert.deepEqual(exact.filter((event) => event.event === "checkpoint").map((event) => [event.key, event.when]),
    [["engine:container:inspect:other", "before"], ["engine:container:inspect:other", "after"],
      ["engine:rm:other", "before"], ["engine:rm:other", "after"], ["engine:start:other", "before"], ["engine:start:other", "after"]]);
  assert.equal((await readFile(fixture.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([operation]) => ["rm", "start"].includes(operation)).length, 2);
});

test("a dispatched start, restart, or run that ended nonzero or by signal cannot pass on an eligible predecessor alone", async (t) => {
  const endings = { exit: { failStartExit: 7 }, signal: { failStartSignal: "SIGKILL" } };
  const item = (id, role, running) => ({ Id: id, Config: { Labels: { "dev.eden.role": role, "dev.eden.name": "example" } },
    State: { Running: running, Restarting: false }, HostConfig: { RestartPolicy: { Name: "no" } } });
  for (const role of ["service", "broker"]) {
    for (const action of ["start", "restart", "run"]) {
      for (const knobs of Object.values(endings)) {
        const fixture = await fixtureEngine(t), previous = "b".repeat(64), candidate = "c".repeat(64);
        fixture.state.item = item("a".repeat(64), "probe", false);
        fixture.state.containers = { [previous]: item(previous, role, true) };
        if (action === "run") fixture.state.item = item(candidate, role, false);
        else fixture.state.containers[candidate] = item(candidate, role, false);
        fixture.state.transientStart = true; fixture.state.failStart = action; Object.assign(fixture.state, knobs);
        await writeFile(fixture.statePath, JSON.stringify(fixture.state));
        const docker = (values) => checked(fixture.config.executable, ["--host", fixture.config.socket, ...values], { env: { PATH: process.env.PATH } });
        const record = (event) => appendFile(fixture.config.journal, JSON.stringify({ call: "failed-" + action, ...event }) + "\n", { mode: 0o600 });
        await observeWriters(docker, "example", record, { when: "invoke-before" });
        const mutation = action === "run" ? ["run", "--name", "eden-fixture-candidate", "--label", "dev.eden.role=" + role, "--label", "dev.eden.name=example", "fixture-image"]
          : [action, candidate];
        const result = await fixture.invoke(mutation, undefined, undefined, { call: "failed-" + action });
        await observeWriters(docker, "example", record, { when: "invoke-after" });
        assert.equal(result.exit, 70, action + " must fail the proof, not pass it");
        assert.equal(result.stderr, "The validation proxy failed; the command was not completed.\n");
        const failure = (await readEvents(fixture.config.journal)).findLast((event) => event.event === "proxy-failure");
        assert.match(failure?.message ?? "", /dispatched writer start that ended nonzero or by signal overlapped/u);
        const after = JSON.parse(await readFile(fixture.statePath, "utf8"));
        const started = action === "run" ? after.item : after.containers[candidate];
        assert.equal(started.State.Running, false, "The candidate must be gone before the after sample.");
        assert.equal((await readFile(fixture.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([operation]) => operation === action).length, 1,
          "The failing mutation must reach the engine exactly once.");
        const events = await readEvents(fixture.config.journal);
        assert.ok(events.some((event) => event.event === "checkpoint" && event.when === "after" && event.key === "engine:" + action + ":" + role && event.exit === (knobs.failStartExit ?? 1)));
        assert.ok(events.filter((event) => event.event === "writers").every((sample) => sample.writers.filter((writer) => writer.running).length === 1));
        assert.throws(() => proveSingleWriter(events), /dispatched writer start that ended nonzero or by signal overlapped/u);
        assert.ok(!result.stderr.includes(candidate) && !result.stderr.includes(previous));
      }
    }
  }
  for (const [ending, knobs] of Object.entries(endings)) {
    const fixture = await fixtureEngine(t), candidate = "c".repeat(64);
    fixture.state.item = item("a".repeat(64), "probe", false);
    fixture.state.containers = { [candidate]: item(candidate, "broker", false) };
    fixture.state.failStart = "start"; Object.assign(fixture.state, knobs);
    await writeFile(fixture.statePath, JSON.stringify(fixture.state));
    const docker = (values) => checked(fixture.config.executable, ["--host", fixture.config.socket, ...values], { env: { PATH: process.env.PATH } });
    const record = (event) => appendFile(fixture.config.journal, JSON.stringify({ call: "alone-" + ending, ...event }) + "\n", { mode: 0o600 });
    await observeWriters(docker, "example", record, { when: "invoke-before" });
    const result = await fixture.invoke(["start", candidate], undefined, undefined, { call: "alone-" + ending });
    await observeWriters(docker, "example", record, { when: "invoke-after" });
    assert.equal(result.exit, ending === "exit" ? 7 : 1, "Without an eligible predecessor the engine's own exit propagates and the proof still holds.");
    const events = await readEvents(fixture.config.journal);
    assert.equal(proveSingleWriter(events).transitions, 1, "The same failing start without an eligible predecessor still proves.");
  }
});

test("helper mount escape and missing-ledger observations do not mount or remove real storage", async (t) => {
  const fixture = await fixtureEngine(t);
  const escaped = await fixture.invoke(["container", "inspect", "--format", "[{{json .Mounts}},{{json .HostConfig.Mounts}}]", fixture.id], undefined,
    { key: "engine:container:inspect:offline-disk:probe", ordinal: 1, when: "after", action: "helper-mount-escape" });
  assert.equal(escaped.exit, 0);
  assert.ok(JSON.parse(escaped.stdout).flat().every((mount) => mount.Type === "bind" && mount.Source === "/eden-validation-disallowed"));
  assert.equal(JSON.parse(await readFile(fixture.statePath, "utf8")).item.Mounts[0].Type, "volume");
  fixture.state.item = { Name: "eden-fixture-ledger", Labels: { "dev.eden.role": "ledger" }, Driver: "local", Scope: "local" };
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  const missing = await fixture.invoke(["volume", "inspect", "--format", "[{{json .Name}}]", "eden-fixture-ledger"], undefined,
    { key: "engine:volume:inspect:ledger", ordinal: 1, when: "after", action: "ledger-missing" });
  assert.equal(missing.exit, 1); assert.equal(missing.stdout, ""); assert.match(missing.stderr, /No such volume/u);
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(calls.every(([kind, verb]) => ["container", "volume"].includes(kind) && verb === "inspect"));
});

test("the exact compiled helper, not the real DNS exec beside it, is selected inside canary evidence", async (t) => {
  const fixture = await fixtureEngine(t);
  fixture.state.item.Config.Labels = { "dev.eden.role": "service", "dev.eden.name": "example" };
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  await writeFile(fixture.config.journal, JSON.stringify({ event: "checkpoint", when: "after", key: "file:writeFile:generation/canary-intent.json" }) + "\n");
  assert.equal((await fixture.invoke(["exec", fixture.id, "node", "--input-type=module", "-e", "await import('node:dns/promises')"])).exit, 0);
  assert.equal((await fixture.invoke(["exec", "--interactive", fixture.id, "node", canaryHelper], '{"version":1,"stage":"probe"}')).exit, 0);
  await appendFile(fixture.config.journal, JSON.stringify({ event: "checkpoint", when: "before", key: "file:writeFile:generation/canary-proof.json" }) + "\n");
  const events = (await readFile(fixture.config.journal, "utf8")).trim().split("\n").map(JSON.parse);
  const selected = canaryCheckpoint(events).point;
  assert.equal(selected.key, "engine:exec:canary:service");
  assert.equal(events.filter((event) => event.when === "before" && event.key === "engine:exec:service").length, 1);
  assert.throws(() => canaryCheckpoint([...events.slice(0, -1), selected, events.at(-1)]), /exactly one/u);
  assert.ok(events.some((event) => event.event === "canary-verdict" && event.ok === false && event.code === "EVE_DOCKER_SANDBOX_PROBE"));
});

test("broker-down injection kills only the receipted broker, observes green Eve health, then executes the real helper command", async (t) => {
  const fixture = await fixtureEngine(t), brokerId = "b".repeat(64);
  fixture.state.containers[fixture.id] = { Id: fixture.id, Config: { Labels: { "dev.eden.role": "service", "dev.eden.name": "example" } }, State: { Running: true } };
  fixture.state.containers[brokerId] = { Id: brokerId, Config: { Labels: { "dev.eden.role": "broker", "dev.eden.name": "example" } }, State: { Running: true } };
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  await writeFile(fixture.config.journal, JSON.stringify({ call: "fixture", event: "resource", role: "broker", id: brokerId }) + "\n");
  const result = await fixture.invoke(["exec", "--interactive", fixture.id, "node", canaryHelper], '{"version":1,"stage":"probe"}',
    { key: "engine:exec:canary:service", ordinal: 1, when: "before", action: "broker-down" });
  assert.equal(result.exit, 0); assert.equal(JSON.parse(result.stdout).ok, false);
  const after = JSON.parse(await readFile(fixture.statePath, "utf8"));
  assert.equal(after.containers[brokerId].State.Running, false); assert.equal(after.containers[brokerId].HostConfig.RestartPolicy.Name, "no");
  assert.equal(after.containers[fixture.id].State.Running, true);
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.filter(([op]) => op === "kill").length, 1); assert.equal(calls.filter(([op]) => op === "exec").length, 2);
  assert.ok((await readFile(fixture.config.journal, "utf8")).includes('"event":"broker-down-health-green","ok":true'));
});

test("the unchanged authored literal passes the actual production selection grammar", async () => {
  const policy = await readFile(join(productionRoot, "packages/cli/src/eve-docker-sandbox-build.ts"), "utf8");
  const start = policy.indexOf("export function dockerSandboxEgress("), end = policy.indexOf("export function selectDockerSandbox(");
  assert.ok(start >= 0 && end > start);
  const context = {};
  new Script(stripTypeScriptTypes(policy.slice(start, end).replace("export function", "function")) + ";globalThis.select = dockerSandboxEgress;").runInNewContext(context);
  for (const egress of ["none", "registries", "public"]) assert.equal(context.select(sandboxSource(egress)), egress);
  assert.equal(context.select(sandboxSource("none").replace("export const environment", 'throw new Error("invalid authored statement");\nexport const environment')), undefined);
});

test("the wrapper injects the exact-root loader only into a receipted disposable runtime dry-load and forwards its real stdin", async (t) => {
  const fixture = await fixtureEngine(t);
  const labels = { "dev.eden.role": "probe", "dev.eden.probe-job": "runtime-boot" };
  fixture.state.item = { Id: fixture.id, Image: fixture.state.imageId, Name: "/eden-fixture-runtime", Config: { Labels: labels }, State: { Running: true } };
  await writeFile(fixture.statePath, JSON.stringify(fixture.state));
  const observed = [{ call: "fixture", event: "resource", kind: "container", role: "probe", id: fixture.id, name: "eden-fixture-runtime", labels },
    { call: "fixture", event: "image-built", id: fixture.state.imageId }];
  await writeFile(fixture.config.journal, observed.map((event) => JSON.stringify(event)).join("\n") + "\n");
  const input = JSON.stringify({ version: 1, stage: "dry-load", build: { metadata: { nodeId: "__root__", bindingSha256: "c".repeat(64) } } });
  const fault = { key: "engine:exec:dry-load:probe", ordinal: 1, when: "before", action: "dry-load-import" };
  const result = await fixture.invoke(["exec", "--interactive", fixture.id, "node", canaryHelper], input, fault);
  assert.equal(result.exit, 0);
  const forwarded = JSON.parse(await readFile(fixture.execReceived, "utf8"));
  assert.equal(forwarded.stdin, input);
  assert.deepEqual(forwarded.args.slice(2), ["exec", "--interactive", fixture.id, "node", "--import", dryLoadImportFault(), canaryHelper]);
  assert.ok(Buffer.from(dryLoadImportFault().split(",")[1], "base64").toString().includes(JSON.stringify(canaryBinding)));
  const events = (await readFile(fixture.config.journal, "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(events.some((event) => event.event === "dry-load-import-fault" && event.boundRootOnly && event.immutableImageObserved));
  assert.ok(events.some((event) => event.event === "canary-verdict" && event.inputStage === "dry-load" && event.stage === "load"));
  await writeFile(fixture.config.journal, "");
  const unreceipted = await fixture.invoke(["exec", "--interactive", fixture.id, "node", canaryHelper], input, fault);
  assert.equal(unreceipted.exit, 70); assert.equal(unreceipted.stdout, "");
});

test("the unchanged production helper reports a real Node loader refusal only for its exact bound root", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-canary-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const compile = join(root, ".output/.eve/compile"), sourcePath = "agent/sandbox/sandbox.ts", source = sandboxSource("none");
  const helperBytes = await readFile(join(productionRoot, "packages/cli/sandbox-docker/canary.mjs"));
  const binding = "export default { fixture: true };\n", templateKey = "c".repeat(64), artifact = { provider: "eden-docker", version: 1, egress: "none", templateKey, seeds: [] };
  const revisionHash = sha256(Buffer.concat([Buffer.from("sandbox-source\0"), Buffer.from(source)]));
  const manifest = { version: 57, appRoot: root, sandbox: { providerName: "eden-docker", sourceId: "sandbox-root", exportName: "default", environmentExportName: "environment", revisionHash },
    bindings: { "sandbox-root": { backing: { kind: "filesystem", sourcePath: join(root, sourcePath) } } } };
  const manifestBytes = JSON.stringify(manifest), preparedBytes = JSON.stringify({ kind: "eve-sandbox-prepared-artifacts", version: 2,
    entries: [{ nodeId: "__root__", providerName: "eden-docker", artifact }] }), descriptor = JSON.stringify(artifact);
  const put = async (path, value) => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), value); };
  for (const [name, packageVersion] of [["eve", "1.7.0"], ["@workflow/world-postgres", "5.5.2"], [providerName, version]]) {
    await put(`node_modules/${name}/package.json`, JSON.stringify({ name, version: packageVersion, type: "module" }));
  }
  await put(sourcePath, source);
  await put(".output/.eve/compile/compiled-agent-manifest.json", manifestBytes);
  await put(".output/.eve/compile/sandbox-prepared-artifacts.json", preparedBytes);
  await put(`.eve/sandbox-cache/eden-docker/templates/${templateKey}/descriptor.json`, descriptor);
  await put(".output/.eve/compile/eden-docker-sandbox-root.mjs", binding);
  await put(".output/.eve/compile/eden-docker-sandbox-canary.mjs", helperBytes);
  const metadata = { version: 1, nodeId: "__root__", provider: "eden-docker", protocol: 1, providerVersion: version, egress: "none", sourceId: "sandbox-root", sourcePath,
    exportName: "default", environmentExportName: "environment", revisionHash, manifestSha256: sha256(manifestBytes), preparedSha256: sha256(preparedBytes),
    artifactSha256: sha256(JSON.stringify(artifact)), descriptorSha256: sha256(descriptor), templateKey, bindingSha256: sha256(binding), helperSha256: sha256(helperBytes) };
  const metadataBytes = JSON.stringify(metadata) + "\n";
  await put(".output/.eve/compile/eden-docker-sandbox-canary.json", metadataBytes);
  for (const [path, code] of [
    ["runtime/resolve-sandbox", 'export const resolveSandboxDefinition=async()=>({kind:"independent",environment:{}});'],
    ["runtime/sandbox/prepared-artifacts", `export const loadSandboxPreparedArtifact=async()=>(${descriptor});`],
    ["execution/sandbox/ensure", 'export const ensureSandboxAccess=()=>{throw new Error("not opened by a dry-load")};'],
    ["shared/sandbox-environment", 'export const getSandboxEnvironmentRuntime=()=>({providerName:"eden-docker",stateProtocolVersion:1});'],
  ]) await put(`node_modules/eve/dist/src/${path}.js`, code);
  const input = JSON.stringify({ version: 1, stage: "dry-load", build: { metadata, metadataSha256: sha256(metadataBytes) } });
  const env = { ...process.env, EVE_DEV: "0" }, helper = join(compile, "eden-docker-sandbox-canary.mjs");
  const healthy = await run(process.execPath, [helper], { cwd: root, env, input });
  assert.equal(healthy.exit, 0); assert.equal(JSON.parse(healthy.stdout).stage, "complete");
  const rootUrl = pathToFileURL(join(compile, "eden-docker-sandbox-root.mjs")).href, preload = dryLoadImportFault(rootUrl);
  const neighbor = await run(process.execPath, ["--import", preload, "--input-type=module", "-e", `await import(${JSON.stringify(rootUrl + "?neighbor")});`], { cwd: root, env });
  assert.equal(neighbor.exit, 0);
  const failed = await run(process.execPath, ["--import", preload, helper], { cwd: root, env, input });
  assert.equal(failed.exit, 1); assert.equal(failed.stderr, "");
  assert.deepEqual(JSON.parse(failed.stdout), { version: 1, ok: false, stage: "load", code: "EVE_DOCKER_SANDBOX_PROBE", cleanup: "not-opened" });
  assert.equal(sha256(await readFile(helper)), sha256(helperBytes)); assert.equal(await readFile(join(root, sourcePath), "utf8"), source);
});

test("workspace snapshots use an independent native reader and compare the exact bytes without changing the volume", async (t) => {
  const fixture = await fixtureEngine(t);
  const image = "node:24-bookworm@sha256:" + "a".repeat(64);
  const args = workspaceReaderArgs("eden-fixture-reader", "eden-fixture-workspace", "io.eden.validation.transaction=fixture", image);
  assert.equal((await fixture.invoke(args)).exit, 0);
  const create = JSON.parse(await readFile(fixture.createReceived, "utf8"));
  assert.deepEqual(create.slice(0, -1), ["create", "--interactive", "--name", "eden-fixture-reader", "--label", "io.eden.validation.transaction=fixture",
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
    "--mount", "type=volume,source=eden-fixture-workspace,target=/workspace,readonly,volume-nocopy", "--entrypoint", "node", image, "-e"]);
  const marker = join(fixture.root, "workspace-marker"), bytes = Buffer.from([0, 1, 13, 255, 9]);
  await writeFile(marker, bytes);
  const source = `(()=>{const fs=require('node:fs'),read=fs.readFileSync;fs.readFileSync=(path,...args)=>read(path==='/workspace/.eden-transaction-marker.bin'?${JSON.stringify(marker)}:path,...args)})();\n${create.at(-1)}`;
  assert.equal((await run(process.execPath, ["-e", source], { input: bytes })).exit, 0);
  assert.notEqual((await run(process.execPath, ["-e", source], { input: Buffer.from([0, 1, 13, 255, 8]) })).exit, 0);
  assert.deepEqual(await readFile(marker), bytes);
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.some((call) => call.some((value) => /chmod|chown/u.test(value))), false);
});

test("empty-ledger reader uses UID 0 with a single read-only NoCopy mount and no permission changes", async (t) => {
  const fixture = await fixtureEngine(t);
  const args = emptyLedgerReaderArgs("eden-fixture-empty", "eden-fixture-ledger", "io.eden.validation.transaction=fixture");
  assert.equal((await fixture.invoke(args)).exit, 0);
  const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n").map(JSON.parse);
  const create = JSON.parse(await readFile(fixture.createReceived, "utf8"));
  assert.deepEqual(create, ["create", "--name", "eden-fixture-empty", "--label", "io.eden.validation.transaction=fixture",
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "0:0",
    "--mount", "type=volume,source=eden-fixture-ledger,target=/var/lib/eden-sandbox,readonly,volume-nocopy",
    "--entrypoint", "node", nodeImage, "-e", emptyLedgerProgram()]);
  assert.equal(calls.some((call) => call.some((value) => /chmod|chown/u.test(value))), false);
});

test("never-started ledger cleanup requires exact births, stopped writers and an actual empty read, without masking prior starts or nonempty data", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-empty-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const labels = { "dev.eden.manager": "eden", "dev.eden.role": "ledger", "dev.eden.birth": "b".repeat(32), "dev.eden.project": "c".repeat(64),
    "dev.eden.environment": "preview", "dev.eden.name": "example", "dev.eden.instance": "d".repeat(32) };
  const receipt = { kind: "volume", role: "ledger", id: "eden-fixture-ledger", name: "eden-fixture-ledger", labels };
  const ledger = { Name: receipt.name, Driver: "local", Scope: "local", Options: {}, Labels: labels, Mountpoint: root };
  const broker = { Id: "a".repeat(64), Name: "/eden-fixture-broker", RestartCount: 0, Config: { Labels: { ...labels, "dev.eden.role": "broker" } },
    Mounts: [{ Type: "volume", Name: receipt.name, Destination: "/var/lib/eden-sandbox", RW: true }], HostConfig: { RestartPolicy: { Name: "no" } },
    State: { Running: false, Restarting: false, Status: "created", StartedAt: "0001-01-01T00:00:00Z", FinishedAt: "0001-01-01T00:00:00Z" } };
  const created = { kind: "container", role: "broker", id: broker.Id, name: "eden-fixture-broker", labels: broker.Config.Labels };
  const observation = () => JSON.parse(JSON.stringify({ receipt, ledger, receipts: [receipt, created], containers: [broker], events: [] }));
  let reads = 0;
  const readOnly = async (name) => {
    reads++; assert.equal(name, receipt.name);
    const result = await run(process.execPath, ["-e", emptyLedgerProgram(root)]);
    assert.equal(result.exit, 0, "The actual ledger directory was not empty.");
    return result.stdout;
  };
  for (const action of ["short-id", "wrong-id", "empty-id"]) {
    const engine = await fixtureEngine(t, { item: broker });
    const response = await engine.invoke(["create", "--name", created.name, "--restart", "no", "--mount", `type=volume,source=${receipt.name},target=/var/lib/eden-sandbox,volume-nocopy`,
      ...Object.entries(created.labels).flatMap(([key, value]) => ["--label", key + "=" + value]), nodeImage], undefined,
      { key: "engine:create:broker", ordinal: 1, when: "after", action });
    assert.equal(response.exit, 0); assert.notEqual(response.stdout.trim(), broker.Id);
    const proof = observation(); proof.events = (await readFile(engine.config.journal, "utf8")).trim().split("\n").map(JSON.parse);
    const exact = proof.events.find((event) => event.event === "resource" && event.role === "broker");
    assert.equal(exact.id, broker.Id); proof.receipts = [receipt, exact];
    assert.equal(await proveNeverStartedLedger({ ...proof, readOnly }), true);
  }
  assert.equal(reads, 3);
  for (const mutate of [
    (proof) => { proof.ledger.Labels["dev.eden.birth"] = "f".repeat(32); },
    (proof) => { proof.containers[0].State.Running = true; },
    (proof) => { proof.containers[0].HostConfig.RestartPolicy.Name = "unless-stopped"; },
    (proof) => { proof.receipts.pop(); },
    (proof) => { proof.events.push({ event: "checkpoint", key: "engine:start:broker", when: "after", exit: 0, ref: broker.Id }); },
  ]) {
    const proof = observation(); mutate(proof);
    await assert.rejects(proveNeverStartedLedger({ ...proof, readOnly }));
  }
  assert.equal(reads, 3);
  const started = observation(); started.containers[0].State.Status = "exited"; started.containers[0].State.StartedAt = "2026-12-04T00:00:00Z";
  assert.equal(await proveNeverStartedLedger({ ...started, readOnly }), false); assert.equal(reads, 3);
  await writeFile(join(root, "ledger.json"), "retained-private-ledger-bytes");
  await assert.rejects(proveNeverStartedLedger({ ...observation(), readOnly }), /actual ledger directory was not empty/u);
  assert.equal(await readFile(join(root, "ledger.json"), "utf8"), "retained-private-ledger-bytes"); assert.equal(reads, 4);
});

test("public summaries refuse private endpoints, credentials, sessions, nonces, and retained state bytes", () => {
  const privateValues = ["172.31.22.1", "postgres://private:password@172.31.22.1/db", "private-session-id", "private-transaction-nonce", "private-workspace-bytes"];
  const summary = { ok: true, engine: { version: "28.0.4", architecture: "aarch64", cgroupVersion: "2" }, imageId: "sha256:" + "a".repeat(64) };
  assert.deepEqual(JSON.parse(publicSummary(summary, privateValues)), summary);
  for (const value of privateValues) assert.throws(() => publicSummary({ ...summary, leaked: value }, privateValues), /private transaction evidence/u);
});

test("durable records and images refuse the raw session, its encoded forms, the database marker, and the probe marker in raw and encoded forms", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-evidence-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = "ses_" + "k".repeat(26), databaseMarker = "f".repeat(48), marker = Buffer.from("0123456789abcdef01234567", "hex");
  assert.equal(markerBytes().length, 24); assert.equal(markerBytes().includes(10), false);
  const needles = evidenceNeedles({ session, databaseMarker, marker });
  for (const expected of [session, Buffer.from(session).toString("base64"), Buffer.from(session).toString("hex"), databaseMarker, Buffer.from(databaseMarker).toString("base64"),
    Buffer.from(databaseMarker).toString("hex"), marker.toString("base64"), marker.toString("hex")]) assert.ok(needles.includes(expected), expected);
  const record = join(root, ".eden/eve-deploy/providers/docker/targets/preview-example");
  await mkdir(record, { recursive: true });
  const intended = JSON.stringify({ type: "session", row: { hash: sha256(JSON.stringify(["instance", "eden-docker", session])), volume: "created" } });
  const leaks = { [session]: session, "session-base64": Buffer.from(session).toString("base64"), "session-hex": Buffer.from(session).toString("hex"),
    "database-marker": databaseMarker, "marker-base64": marker.toString("base64"), "marker-hex": marker.toString("hex"),
    "marker-raw": null, "marker-raw-across-chunks": null };
  await writeFile(join(record, "ledger.ndjson"), intended + "\n");
  await writeFile(join(record, "volume-name.txt"), "eden-docker-workspace-" + sha256(JSON.stringify(["instance", "eden-docker", session])).slice(0, 24) + "\n");
  await assertCleanRecords(root, needles); await assertCleanBinaryRecords(root, [marker], "Docker deployment records");
  for (const [name, value] of Object.entries(leaks)) {
    const path = join(record, "evidence.json");
    if (name === "marker-raw-across-chunks") await writeFile(path, Buffer.concat([Buffer.alloc(64 * 1024 - 11, 65), marker, Buffer.alloc(64 * 1024, 65)]));
    else if (name === "marker-raw") await writeFile(path, Buffer.concat([Buffer.from(intended.slice(0, 100)), marker, Buffer.from(intended.slice(100))]));
    else await writeFile(path, intended.replace('"session"', '"' + value + '"'));
    if (name.startsWith("marker-raw")) {
      await assertCleanRecords(root, needles);
      await assert.rejects(assertCleanBinaryRecords(root, [marker], "Docker deployment records"), /runtime secret appeared/u, name);
    } else {
      await assert.rejects(assertCleanRecords(root, needles), /runtime secret appeared/u, name);
      await assertCleanBinaryRecords(root, [marker], "Docker deployment records");
    }
    await rm(path);
  }
  await writeFile(join(record, "ses_" + "k".repeat(26) + ".json"), intended);
  await assert.rejects(assertCleanRecords(root, needles), /record paths/u, "The raw session must be refused as a record path too.");
  await rm(join(record, "ses_" + "k".repeat(26) + ".json"));
  await writeFile(join(record, "intended-hash.json"), intended);
  await writeFile(join(record, "unrelated.bin"), Buffer.concat([Buffer.alloc(200 * 1024, 66), Buffer.from("0123456789abcde"), Buffer.alloc(200 * 1024, 66)]));
  await assertCleanRecords(root, needles); await assertCleanBinaryRecords(root, [marker], "Docker deployment records");
  for (const needle of [[], [Buffer.alloc(0)], [Buffer.from("a\nb")]]) assert.rejects(cleanImage("/nonexistent", "unix:///x", "sha256:" + "a".repeat(64), needle, process.env), /nonempty single-line/u);
  const scan = async (layerBytes, needles) => {
    const executable = join(root, "save.mjs");
    const archive = await run("python3", ["-c", "import base64,gzip,io,sys,tarfile; data=gzip.compress(sys.stdin.buffer.read()); b=io.BytesIO(); t=tarfile.open(fileobj=b,mode='w'); i=tarfile.TarInfo('layer.tar.gz'); i.size=len(data); t.addfile(i,io.BytesIO(data)); t.close(); print(base64.b64encode(b.getvalue()).decode())"], { input: layerBytes });
    assert.equal(archive.exit, 0);
    await writeFile(executable, `#!${process.execPath}\nprocess.stdout.write(Buffer.from(${JSON.stringify(archive.stdout.trim())},'base64'));\n`, { mode: 0o700 });
    return cleanImage(executable, "unix:///fixture-not-a-daemon", "sha256:" + "a".repeat(64), needles, process.env);
  };
  await scan(Buffer.from("public-synthetic-image-layer"), needles);
  await assert.rejects(scan(marker, [...needles, marker]), /secret appeared/u);
  await assert.rejects(scan(Buffer.from(marker.toString("hex")), needles), /secret appeared/u);
  await assert.rejects(scan(Buffer.from(session), needles), /secret appeared/u);
  for (const binary of [Buffer.from("\rmarker"), Buffer.from("marker\r"), Buffer.from("mark\r\rer")]) {
    await scan(Buffer.from("public-synthetic-image-layer"), [binary]);
    await assert.rejects(scan(binary, [binary]), /secret appeared/u);
  }
});

test("session-only admission evidence retains all session encodings without requiring a probe marker", () => {
  const session = "ses_" + "k".repeat(26);
  assert.deepEqual(evidenceNeedles({ session }), [session, Buffer.from(session).toString("base64"), Buffer.from(session).toString("hex")]);
});

test("pre-downtime refusal verifies the serving legacy predecessor and requires sandbox broker admission only for sandbox predecessors", async () => {
  const before = { d: { origin: "http://127.0.0.1:8080" }, service: { Id: "a".repeat(64) } };
  const inspected = [];
  const states = new Map([[before.service.Id, true], ["b".repeat(64), true]]);
  let healthy = true, admission = "open", adminCalls = 0, healthCalls = 0;
  const operations = {
    async inspect(kind, id) { assert.equal(kind, "container"); inspected.push(id); return { State: { Running: states.get(id) } }; },
    async health(origin) { assert.equal(origin, before.d.origin); healthCalls++; assert.equal(healthy, true); },
    async docker(args) { assert.equal(args[1], "b".repeat(64)); adminCalls++; return JSON.stringify({ admission }); },
  };
  await proveServingPredecessor(before, operations);
  assert.deepEqual(inspected, [before.service.Id]); assert.equal(adminCalls, 0); assert.equal(healthCalls, 1);
  const sandbox = { ...before, d: { ...before.d, sandbox: {} }, broker: { Id: "b".repeat(64) } };
  await proveServingPredecessor(sandbox, operations); assert.equal(adminCalls, 1);
  await assert.rejects(proveServingPredecessor({ ...sandbox, broker: undefined }, operations), /proved broker/u);
  admission = "fenced";
  await assert.rejects(proveServingPredecessor(sandbox, operations), /admitting sessions/u);
  admission = "open"; states.set(sandbox.broker.Id, false);
  await assert.rejects(proveServingPredecessor(sandbox, operations), /broker running/u);
  states.set(before.service.Id, false);
  await assert.rejects(proveServingPredecessor(before, operations), /predecessor running/u);
  states.set(before.service.Id, true); healthy = false;
  await assert.rejects(proveServingPredecessor(before, operations), /Expected values/u);
});

test("a refused destroy rerun may leave CURRENT absent only when its own trace and bound verified evidence prove the clear", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "eden-transaction-clear-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "destroys/" + "0".repeat(32));
  await mkdir(directory, { recursive: true });
  const pointer = "docker-" + "a".repeat(32);
  const intent = { version: 1, status: "intent", engineId: "engine", subject: { pointer, inventoryDigest: "f".repeat(64) } };
  const proof = { version: 1, status: "verified", engineId: "engine", intentDigest: sha256(Buffer.from(JSON.stringify(intent))), value: { absent: true } };
  const write = async (name, value) => writeFile(join(directory, name + ".json"), JSON.stringify(value) + "\n");
  const readEvidence = async (name) => JSON.parse(await readFile(join(directory, name + ".json"), "utf8")).valueOf();
  const point = (name, when, extra = {}) => ({ event: "checkpoint", key: "file:writeFile:destroys/" + name + ".json", when, ...(when === "after" ? { exit: 0 } : {}), ...extra });
  const events = (call, ...points) => [{ call, event: "checkpoint", key: "file:writeFile:destroys/intent.json", when: "after", exit: 0 }, ...points.map((entry) => ({ call, ...entry }))];
  const clear = (points, evidence = readEvidence, subject = pointer) => provedCurrentClear({ events: events("rerun-destroy", ...points), call: "rerun-destroy", pointer: subject, readEvidence: evidence });
  await write("intent", {}); await write("current-clear-intent", intent); await write("current-clear-verified", proof);
  assert.equal(await clear([point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before"), point("current-clear-verified", "after")]), true);
  for (const [label, points, evidence, subject = pointer] of [
    ["intent only", [point("current-clear-intent", "before"), point("current-clear-intent", "after")], readEvidence, pointer],
    ["clear crashed before verified write", [point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before")], readEvidence, pointer],
    ["verified write failed", [point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before"), point("current-clear-verified", "after", { exit: 1 })], readEvidence, pointer],
    ["verified written before intent", [point("current-clear-verified", "before"), point("current-clear-verified", "after"), point("current-clear-intent", "before"), point("current-clear-intent", "after")], readEvidence, pointer],
    ["evidence names another pointer", [point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before"), point("current-clear-verified", "after")], readEvidence, "docker-" + "b".repeat(32)],
    ["verified digest unbound", [point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before"), point("current-clear-verified", "after")],
      async (name) => name === "current-clear-verified" ? { ...proof, intentDigest: "e".repeat(64) } : readEvidence(name), pointer],
    ["verified does not assert absence", [point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before"), point("current-clear-verified", "after")],
      async (name) => name === "current-clear-verified" ? { ...proof, value: { absent: false } } : readEvidence(name), pointer],
    ["verified evidence missing", [point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before"), point("current-clear-verified", "after")],
      async (name) => name === "current-clear-verified" ? undefined : readEvidence(name), pointer],
    ["clear proved by the interrupted run, not the rerun", [point("current-clear-intent", "before"), point("current-clear-intent", "after"), point("current-clear-verified", "before"), point("current-clear-verified", "after")].map((entry) => ({ ...entry, call: "interrupted-destroy" })), readEvidence, pointer],
  ]) {
    assert.equal(await clear(points, evidence, subject), false, label);
  }
});

test("a pre-downtime refusal must leave the predecessor broker running and admitting sessions, not only Eve healthy", async () => {
  const predecessor = { broker: { Id: "b".repeat(64) } };
  const answers = { inspect: { State: { Running: true } }, status: { admission: "open" } };
  const docker = async (args) => JSON.stringify(args.includes("inspect") ? answers.inspect : answers.status);
  const admitting = async (broker) => {
    assert.equal(JSON.parse(await docker(["inspect", "container", broker.Id])).State.Running, true);
    return JSON.parse(await docker(["exec", broker.Id, "node", "/opt/eden-sandbox/admin.mjs", "status"])).admission;
  };
  assert.equal(await admitting(predecessor.broker), "open");
  answers.status = { admission: "fenced" };
  assert.notEqual(await admitting(predecessor.broker), "open", "A fenced predecessor broker must fail the pre-downtime gate even while Eve is healthy.");
  answers.inspect = { State: { Running: false } };
  await assert.rejects(admitting(predecessor.broker), /Expected values to be strictly equal/u);
});

test("the proxy and the crash preload load their scripts from a checkout path with spaces", async (t) => {
  const spaced = await realpath(await mkdtemp(join(tmpdir(), "Eden Work ")));
  t.after(() => rm(spaced, { recursive: true, force: true }));
  for (const name of ["transaction-proxy.mjs", "transaction-control.mjs", "transaction-observation.mjs", "transaction-fixture.mjs", "transaction-crash.mjs"]) {
    await writeFile(join(spaced, name), await readFile(fileURLToPath(new URL("./" + name, import.meta.url))));
  }
  assert.ok(spaced.includes(" "));
  const fixture = await fixtureEngine(t, {}, { proxy: join(spaced, "transaction-proxy.mjs") });
  await writeFile(fixture.config.executable, `#!${process.execPath}\nimport fs from 'node:fs';const item={Id:${JSON.stringify(fixture.id)},Config:{Labels:{'dev.eden.role':'broker'}}};if(process.argv.includes('inspect'))console.log(JSON.stringify(process.argv.includes('--format')?item:[item]));else process.stdout.write(fs.readFileSync(0));\n`);
  const result = await fixture.invoke(["exec", fixture.id, "node", "/opt/eden-sandbox/admin.mjs", "status"], "bounded-public-admin-input\n");
  assert.equal(result.exit, 0, result.stderr); assert.equal(result.stdout, "bounded-public-admin-input\n"); assert.equal(result.stderr, "");
  assert.deepEqual((await readEvents(fixture.config.journal)).filter((event) => event.event === "checkpoint").map((event) => [event.key, event.when]),
    [["engine:exec:admin-status:broker", "before"], ["engine:exec:admin-status:broker", "after"]]);
  const scratch = await mkdtemp(join(tmpdir(), "eden-transaction-spaced-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const program = join(scratch, "child.mjs"), configPath = join(scratch, "config.json");
  await writeFile(program, 'import fs from "node:fs/promises"; await fs.writeFile(new URL("./out.txt", import.meta.url), "ran");\n');
  await writeFile(configPath, JSON.stringify({ plan: join(scratch, "plan.json"), fired: join(scratch, "fired.json"), journal: join(scratch, "events.ndjson") }));
  const child = await run(process.execPath, ["--import", join(spaced, "transaction-crash.mjs"), program], { env: { ...process.env, EDEN_TRANSACTION_CONTROL: configPath } });
  assert.equal(child.exit, 0, child.stderr); assert.equal(await readFile(join(scratch, "out.txt"), "utf8"), "ran");
});

test("the crash preload labels each Docker call by the Eden engine method that ran it", async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "eden-step-class-")));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await mkdir(join(scratch, "bin"));
  await writeFile(join(scratch, "bin", "docker"), `#!${process.execPath}\nprocess.stdout.write(process.env.EDEN_TRANSACTION_STEP_CLASS ?? "missing");\n`, { mode: 0o700 });
  await writeFile(join(scratch, "package.json"), '{"type":"module"}\n');
  await writeFile(join(scratch, "eve-docker-engine.js"), `import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
async function command(args) { return (await exec("docker", ["--host", "unix:///fixture.sock", ...args], { env: { PATH: process.env.PATH } })).stdout; }
async function engineInfo() { return command(["info"]); }
export const engine = { async read() { return command(["ps"]); }, async mutate(args) { await engineInfo(); return command(args); },
  async inspect() { return command(["container", "inspect", "x"]); }, async other() { return command(["info"]); } };
`);
  await writeFile(join(scratch, "eve-docker-sandbox-exec.js"), `import { spawn } from "node:child_process";
export function runSandboxDockerCli() { return new Promise((resolve) => { let out = ""; const child = spawn("docker", ["--host", "unix:///fixture.sock", "exec", "x", "node", "/opt/eden-sandbox/admin.mjs", process.argv.at(-1)], { env: { PATH: process.env.PATH } });
  child.stdout.on("data", (chunk) => { out += chunk; }); child.on("close", () => resolve(out)); }); }
`);
  await writeFile(join(scratch, "elsewhere.js"), `import { execFile } from "node:child_process";
import { promisify } from "node:util";
export const elsewhere = async () => (await promisify(execFile)("docker", ["ps"], { env: { PATH: process.env.PATH } })).stdout;
`);
  await writeFile(join(scratch, "child.js"), `import { engine } from "./eve-docker-engine.js";
import { runSandboxDockerCli } from "./eve-docker-sandbox-exec.js";
import { elsewhere } from "./elsewhere.js";
console.log(JSON.stringify([await engine.read(), await engine.mutate(["create", "--name", "x", "image"]), await engine.mutate(["network", "connect", "n", "x"]), await engine.mutate(["update", "--restart", "no", "x"]),
  await engine.mutate(["info"]), await engine.inspect(), await engine.other(), await runSandboxDockerCli(), await elsewhere()]));
`);
  const configPath = join(scratch, "config.json");
  await writeFile(configPath, JSON.stringify({ plan: join(scratch, "plan.json"), fired: join(scratch, "fired.json"), journal: join(scratch, "events.ndjson") }));
  const child = await run(process.execPath, ["--import", fileURLToPath(new URL("./transaction-crash.mjs", import.meta.url)), join(scratch, "child.js"), "status"],
    { env: { ...process.env, PATH: join(scratch, "bin") + ":" + process.env.PATH, EDEN_TRANSACTION_CONTROL: configPath } });
  assert.equal(child.exit, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ["read", "engine-mutation", "engine-mutation", "engine-mutation", "unclassified", "read", "unclassified", "incidental", "unclassified"]);
  const admit = await run(process.execPath, ["--import", fileURLToPath(new URL("./transaction-crash.mjs", import.meta.url)), "-e",
    `import(${JSON.stringify(pathToFileURL(join(scratch, "eve-docker-sandbox-exec.js")).href)}).then(async (m) => console.log(await m.runSandboxDockerCli()))`, "admit"],
    { env: { ...process.env, PATH: join(scratch, "bin") + ":" + process.env.PATH, EDEN_TRANSACTION_CONTROL: configPath } });
  assert.equal(admit.stdout.trim(), "record-write", admit.stderr);
});

test("crash points follow the Captain's final cut: the intent before each picked engine key, pointer, lock and ledger writes, seeded samples, within the budget", () => {
  const count = 5;
  const steps = [
    ["file:writeFile:lock", "record-write"], ["engine:info:other", "read"], ["file:writeFile:preparations/p-intent.json", "record-write"],
    ["engine:exec:health:service", "incidental"],
    ["file:writeFile:preparations/p.json", "record-write"], ["file:sync:generation/x.json", "incidental"],
    ...Array.from({ length: count }, (_, index) => [`engine:create:probe-${index}`, "engine-mutation"]),
    ["file:writeFile:generation/a-intent.json", "record-write"],
    ["engine:volume:create:ledger", "engine-mutation"], ["engine:volume:create:probe", "engine-mutation"], ["engine:volume:rm:probe", "engine-mutation"],
    ["engine:create:service", "engine-mutation"], ["engine:create:broker", "engine-mutation"],
    ["engine:exec:admin-admit:broker", "record-write"],
    ["file:writeFile:generation/a-verified.json", "record-write"], ["file:rename:CURRENT", "record-write"], ["file:rm:CURRENT", "record-write"], ["file:rm:lock", "record-write"],
    ...Array.from({ length: count }, (_, index) => [`engine:exec:admin-x${index}:broker`, "record-write"]),
    ["engine:start:service", "engine-mutation"], ["engine:start:probe", "engine-mutation"], ["engine:start:probe", "engine-mutation"],
    ["engine:stop:broker", "engine-mutation"], ["engine:stop:probe", "engine-mutation"], ["engine:rm:other", "engine-mutation"], ["engine:rm:reservation", "engine-mutation"],
    ["engine:network:create:network", "engine-mutation"], ["engine:network:create:control", "engine-mutation"], ["engine:network:connect:other", "engine-mutation"],
    ["engine:build:worker-image", "engine-mutation"], ["engine:build:broker-image", "engine-mutation"], ["engine:image:rm:worker-image", "engine-mutation"],
    ["file:writeFile:generation/manifest.json", "record-write"], ["engine:update:service", "engine-mutation"], ["engine:update:service", "engine-mutation"],
    ...Array.from({ length: count * 2 }, (_, index) => [`engine:inspect-read-${index}`, index % 2 ? "read" : "incidental"]),
    ["engine:info:other", "incidental"], ["engine:exec:health:service", "unclassified"],
  ];
  const discovery = (extra) => ({ ok: true, suite: "crash-discover", platform: { runner: "x64" }, plans: Object.fromEntries(["deploy", "update", "destroy"].map((command) => {
    const points = [...steps, ...Array.from({ length: extra }, (_, index) => [`engine:exec:admin-extra${index}:broker`, "record-write"])]
      .map(([key, stepClass], ordinal) => ({ key, stepClass, ordinal, when: "before" }));
    return [command, { command, steps: points.length, start: points[0].key, ...crashKeys(points, ["engine-mutation", "record-write", "incidental", "read"]), deploySeconds: 60, operationSeconds: 30 }];
  })) });
  const shared = crashKeys([{ key: "engine:info:shared", stepClass: "read" }, { key: "engine:info:shared", stepClass: "incidental" },
    { key: "engine:create:shared", stepClass: "incidental" }, { key: "engine:create:shared", stepClass: "engine-mutation" },
    { key: "engine:rm:shared", stepClass: "read" }, { key: "engine:rm:shared", stepClass: "unclassified" }], ["engine-mutation", "record-write", "incidental", "read"]).keys;
  assert.deepEqual(shared["engine:info:shared"], { stepClass: "incidental", family: "incidental", classes: ["read", "incidental"], count: 2 });
  assert.deepEqual(shared["engine:create:shared"], { stepClass: "engine-mutation", family: "engine-mutation", classes: ["incidental", "engine-mutation"], count: 2 });
  assert.equal(shared["engine:rm:shared"].stepClass, "unclassified");
  const plan = crashPlan(discovery(0), 7);
  assert.equal(plan.approved, true); assert.equal(plan.recordSampleDropped, false);
  assert.deepEqual(plan.budget, { amd64: 30, arm64: 16 });
  const deploy = plan.selections.filter((item) => item.arch === "amd64" && item.command === "deploy");
  const ofKind = (kind) => deploy.filter((item) => item.point === kind).map((item) => item.key);
  assert.deepEqual(ofKind("start"), ["file:writeFile:lock"]);
  assert.deepEqual(deploy.filter((item) => item.point === "start").map((item) => item.when), ["before"]);
  assert.ok(deploy.filter((item) => item.point !== "start").every((item) => item.when === "after" && item.ordinal === 1));
  assert.deepEqual(ofKind("pointer"), ["file:writeFile:lock", "file:rename:CURRENT", "file:rm:CURRENT", "file:rm:lock"]);
  assert.deepEqual(ofKind("ledger"), ["engine:exec:admin-admit:broker", ...Array.from({ length: count }, (_, index) => `engine:exec:admin-x${index}:broker`)]);
  assert.deepEqual(ofKind("engine-mutation"), ["engine:volume:create:ledger", "engine:volume:rm:probe", "engine:create:service", "engine:create:broker", "engine:start:service",
    "engine:stop:broker", "engine:rm:other", "engine:network:create:network", "engine:network:connect:other", "engine:build:broker-image", "engine:image:rm:worker-image"]);
  assert.deepEqual(ofKind("intent"), ["file:writeFile:generation/a-intent.json"]);
  assert.equal(ofKind("record-sample").length, 2);
  assert.ok(ofKind("record-sample").every((key) => ["file:writeFile:preparations/p-intent.json", "file:writeFile:preparations/p.json", "file:writeFile:generation/manifest.json"].includes(key)));
  assert.equal(ofKind("sample").length, 5);
  assert.ok(ofKind("sample").every((key) => /inspect-read-|file:sync|engine:info:other/u.test(key)));
  assert.ok(!deploy.some((item) => /verified|probe-[0-9]|update:/.test(item.key)));
  assert.equal(deploy.length, 30);
  assert.deepEqual(plan.estimate.amd64.commands.deploy.classes, { start: 1, pointer: 4, ledger: 6, "engine-mutation": 11, intent: 1, "record-sample": 2, sample: 5 });
  const arm64 = plan.selections.filter((item) => item.arch === "arm64" && item.command === "deploy");
  assert.equal(arm64.length, 10);
  assert.ok(arm64.every((item) => deploy.some((chosen) => chosen.key === item.key && chosen.when === item.when)));
  assert.deepEqual(crashPlan(discovery(0), 7).selections, plan.selections);
  for (const [arch, entry] of Object.entries(plan.estimate)) for (const command of ["deploy", "update", "destroy"]) {
    const { pointSeconds, shards } = entry.commands[command];
    const counts = Array.from({ length: shards }, (_, shard) => plan.selections.filter((item) => item.arch === arch && item.command === command && item.shard === shard).length);
    assert.ok(Math.max(...counts) * pointSeconds + 8 * 60 <= 110 * 60, arch + command);
  }
  assert.ok(plan.estimate.amd64.jobHours <= 30 && plan.estimate.arm64.jobHours <= 16);
  const over = crashPlan(discovery(300), 7);
  assert.equal(over.approved, false); assert.equal(over.recordSampleDropped, true);
  assert.ok(over.selections.every((item) => item.point !== "record-sample"));
  const raised = crashPlan(discovery(300), 7, 10_000);
  assert.equal(raised.approved, true); assert.equal(raised.recordSampleDropped, false);
  assert.deepEqual(raised.budget, { amd64: 10_000, arm64: 10_000 });
  const hash = createHash("sha256").update(JSON.stringify(plan.selections)).digest("hex");
  const shardsFrom = (selections) => plan.include.map(({ arch, command, shard }) => ({ ok: true, suite: "crash-" + command,
    coverage: { arch, command, shard, planSha256: hash }, crashes: selections.filter((item) => item.arch === arch && item.command === command && item.shard === shard) }));
  const full = crashCoverage(discovery(0), plan, shardsFrom(plan.selections));
  assert.deepEqual(full.failures, []);
  const onArm64 = (key, when) => arm64.filter((item) => item.key === key && item.when === when).map((item) => item.point);
  assert.deepEqual(full.keys.deploy["engine:info:other"], { family: "incidental", stepClass: "incidental", classes: ["read", "incidental"], count: 2,
    amd64: onArm64 === undefined ? [] : plan.selections.filter((item) => item.arch === "amd64" && item.command === "deploy" && item.key === "engine:info:other").map((item) => item.point), arm64: onArm64("engine:info:other", "after") });
  assert.deepEqual(full.keys.deploy["engine:create:service"], { family: "engine-mutation", stepClass: "engine-mutation", classes: ["engine-mutation"], count: 1, amd64: ["engine-mutation"], arm64: onArm64("engine:create:service", "after") });
  assert.deepEqual(full.keys.deploy["engine:volume:create:probe"], { family: "engine-mutation", stepClass: "engine-mutation", classes: ["engine-mutation"], count: 1, amd64: [], arm64: [] });
  assert.deepEqual(full.keys.deploy["engine:update:service"], { family: "engine-mutation", stepClass: "engine-mutation", classes: ["engine-mutation"], count: 2, amd64: [], arm64: [] });
  assert.deepEqual(full.keys.deploy["file:writeFile:lock"], { family: "pointer", stepClass: "record-write", classes: ["record-write"], count: 1, amd64: ["start", "pointer"],
    arm64: [...onArm64("file:writeFile:lock", "before"), ...onArm64("file:writeFile:lock", "after")] });
  assert.deepEqual(full.keys.deploy["file:writeFile:generation/a-verified.json"], { family: "verified", stepClass: "record-write", classes: ["record-write"], count: 1, amd64: [], arm64: [] });
  assert.deepEqual(full.keys.deploy["file:writeFile:preparations/p.json"], { family: "preparation", stepClass: "record-write", classes: ["record-write"], count: 1,
    amd64: ofKind("record-sample").includes("file:writeFile:preparations/p.json") ? ["record-sample"] : [], arm64: onArm64("file:writeFile:preparations/p.json", "after") });
  assert.equal(Object.keys(full.keys.update).length, Object.keys(discovery(0).plans.update.keys).length);
  const missing = crashCoverage(discovery(0), plan, shardsFrom(plan.selections.slice(1)));
  assert.deepEqual(missing.failures.map((item) => [item.arch, item.command, item.key, item.when]), [["amd64", "deploy", "file:writeFile:lock", "before"]]);
});

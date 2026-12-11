import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { b64, collect, command, digest, events, eventually, rpcAt, template } from "./client.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const cli = fileURLToPath(new URL("../../packages/cli/", import.meta.url));
const nonce = () => randomBytes(16).toString("hex");
const marker = randomBytes(6).toString("hex");
const prefix = `eden-sbx-EDEN-59-${marker}-`;
const imagePrefix = prefix.toLowerCase();
const proofKey = "dev.eden-proof.sandbox";
const proofLabel = `${proofKey}=${marker}`;
const suite = process.env.EDEN_DOCKER_SANDBOX_SUITE;
const proof = [];
const containers = new Map();
const volumes = new Set();
const networks = new Map();
const images = new Map();
const observedWorkers = new Set();
const tokens = [];
const productionSessions = ["A", "B"];
const canarySessions = ["canary-a", "canary-b"];
let broker, workerImage, config, rpc, dist;

assert.ok(["sandbox", "sandbox-relay", "sandbox-measure"].includes(suite), "Select a dispatch-only sandbox suite.");
assert.equal(process.platform, "linux", "This harness runs on the Linux runner, not the paired device.");

function docker(args, options = {}) {
  try {
    return execFileSync("docker", args, {
      encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000, maxBuffer: 4 * 1024 * 1024, ...options,
    }).trim();
  } catch (error) {
    const value = String(error.stderr || error.stdout || error.code || "Docker command failed").trim();
    const safe = tokens.reduce((last, token) => last.replaceAll(token, "[redacted]"), value);
    throw new Error(`docker ${args[0]}: ${safe}`);
  }
}

function missing(kind, ref) {
  try {
    docker([kind, "inspect", "--format", "{{json .}}", ref]);
    return false;
  } catch (error) {
    if (!/No such (?:object|container|volume|network|image)|\b(?:container|volume|network|image) \S+ not found\b/iu.test(error.message)) throw error;
    return true;
  }
}

function build(role) {
  const context = join(dist, role === "proxy" ? "docker-sandbox-egress" : "sandbox-docker");
  const dockerfile = role === "proxy" ? "Dockerfile" : `${role}.Dockerfile`;
  const tag = imagePrefix + role;
  docker(["build", "--tag", tag, "--file", join(context, dockerfile), context], { timeout: 300_000 });
  const id = docker(["image", "inspect", "--format", "{{.Id}}", tag]);
  assert.match(id, /^sha256:[a-f0-9]{64}$/u);
  images.set(tag, id);
  return id;
}

function createVolume(role, { name = prefix + role, labels = [] } = {}) {
  assert.equal(docker(["volume", "create", "--label", proofLabel, ...labels.flatMap((label) => ["--label", label]), name]), name);
  assert.equal(docker(["volume", "inspect", "--format", `{{index .Labels "${proofKey}"}}`, name]), marker);
  volumes.add(name);
  return name;
}

function createNetwork(role) {
  const name = prefix + role;
  const id = docker(["network", "create", "--label", proofLabel, name]);
  assert.match(id, /^[a-f0-9]{64}$/u);
  networks.set(name, id);
  return id;
}

function removeVolume(name) {
  assert.equal(docker(["volume", "inspect", "--format", `{{index .Labels "${proofKey}"}}`, name]), marker);
  docker(["volume", "rm", name]);
  assert.ok(missing("volume", name));
  volumes.delete(name);
}

function launch(role, args, options) {
  const name = prefix + role;
  const id = docker(["run", "--detach", "--name", name, "--label", proofLabel, ...args], options);
  assert.match(id, /^[a-f0-9]{64}$/u);
  containers.set(name, id);
  return id;
}

function removeContainer(name, id) {
  if (!missing("container", id)) {
    assert.equal(docker(["container", "inspect", "--format", "{{.Name}}", id]), "/" + name);
    docker(["container", "rm", "-f", id]);
  }
  assert.ok(missing("container", id));
}

function admin(op, data) {
  return JSON.parse(docker(["exec", ...(data === undefined ? [] : ["-i"]), broker, "node", "/opt/eden-sandbox/admin.mjs", op],
    data === undefined ? {} : { input: JSON.stringify(data) }));
}

function readOffline(image, ledger) {
  const name = prefix + "ledger-reader";
  const id = docker(["create", "--interactive", "--name", name, "--label", proofLabel,
    "--network", "none", "--read-only", "--mount", `type=volume,source=${ledger},target=/var/lib/eden-sandbox,readonly,volume-nocopy`,
    "--entrypoint", "/usr/local/bin/node", image, "/opt/eden-sandbox/offline.mjs", "inventory"]);
  assert.match(id, /^[a-f0-9]{64}$/u);
  containers.set(name, id);
  const mounts = JSON.parse(docker(["container", "inspect", "--format", "{{json .Mounts}}", id]));
  assert.equal(mounts.length, 1);
  assert.equal(mounts[0].Name, ledger);
  assert.equal(mounts[0].Destination, "/var/lib/eden-sandbox");
  assert.equal(mounts[0].RW, false);
  const { version, engineId, projectId, environment, name: target, instance, egress } = config;
  const identity = { version, engineId, projectId, environment, name: target, instance, egress };
  const lines = docker(["start", "--attach", "--interactive", id], { input: JSON.stringify(identity) });
  assert.equal(docker(["container", "inspect", "--format", "{{.State.ExitCode}}", id]), "0");
  const records = lines.split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(records[0].identity, identity);
  removeContainer(name, id);
  return records;
}

async function startBroker(role, image, ledger) {
  const token = randomBytes(32).toString("hex");
  tokens.push(token);
  broker = launch(role, [
    "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m", "--publish", "127.0.0.1::17800",
    "--mount", "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
    "--mount", `type=volume,source=${ledger},target=/var/lib/eden-sandbox`,
    "--mount", `type=bind,source=${here}proof-broker.mjs,target=/opt/eden-sandbox/proof-broker.mjs,readonly`,
    "--env", "EDEN_SANDBOX_BROKER_TOKEN", "--env", "EDEN_SANDBOX_BROKER_CONFIG", "--env", "EDEN_SANDBOX_PROOF_PREFIX",
    "--env", "EDEN_SANDBOX_PROOF_APP_ONLY", "--entrypoint", "/usr/bin/flock", image, "--nonblock", "--no-fork",
    "/var/lib/eden-sandbox/.writer.lock", "/usr/local/bin/node", "/opt/eden-sandbox/proof-broker.mjs",
  ], {
    env: { ...process.env, EDEN_SANDBOX_BROKER_TOKEN: token, EDEN_SANDBOX_BROKER_CONFIG: JSON.stringify(config),
      EDEN_SANDBOX_PROOF_PREFIX: prefix, EDEN_SANDBOX_PROOF_APP_ONLY: "must-not-cross" },
  });
  const address = docker(["port", broker, "17800/tcp"]);
  assert.match(address, /^127\.0\.0\.1:\d+$/u);
  await eventually(() => {
    try { return admin("status"); } catch { return false; }
  }, 10_000, 100);
  rpc = rpcAt("http://" + address, token);
  return rpcAt("http://" + address, tokens.at(-2) ?? "wrong");
}

async function invoke(op, body, status = 200, code, timeout = 40_000) {
  const response = await rpc(op, body, AbortSignal.timeout(timeout));
  const value = await response.json();
  assert.equal(response.status, status, `${op}: ${JSON.stringify(value)}`);
  if (code) assert.equal(value.error.code, `EVE_DOCKER_SANDBOX_${code}`);
  return value;
}

async function spawn(session, state, script, options) {
  const response = await rpc("spawn", command(session, state, script, options), AbortSignal.timeout(60_000));
  if (response.status !== 200) throw new Error(`spawn ${response.status}: ${await response.text()}`);
  const stream = events(response);
  const first = (await stream.next()).value;
  assert.equal(first.type, "started");
  return { stream, process: first.process };
}

function text(lines, type = "stdout") {
  return Buffer.concat(lines.filter((item) => item.type === type).map((item) => Buffer.from(item.data, "base64"))).toString();
}

async function shell(session, state, script, options) {
  const { stream } = await spawn(session, state, script, options);
  const lines = await collect(stream);
  assert.deepEqual(lines.at(-1), { type: "exit", exitCode: 0 }, text(lines, "stderr"));
  return text(lines).trim();
}

function targetName(role) {
  const key = digest(`${config.environment}\n${config.name}`).slice(0, 24);
  return `${prefix}eden-docker-${role}-${key}-${config.instance}`;
}

function names(session) {
  const hash = digest(JSON.stringify([config.instance, "eden-docker", session]));
  return Object.fromEntries(["worker", "workspace"].map((role) => [role, `${targetName(role)}-${hash}`]));
}

function worker(session) {
  const name = names(session).worker;
  const observed = docker(["container", "inspect", "--format", "{{.Id}} {{.Name}}", name]).split(" ");
  assert.equal(observed[1], "/" + name);
  assert.match(observed[0], /^[a-f0-9]{64}$/u);
  observedWorkers.add(observed[0]);
  return observed[0];
}

function removeLedger(ledger, cleanupFailed = false) {
  const remaining = [];
  for (const session of [...productionSessions, ...canarySessions]) {
    const { worker, workspace } = names(session);
    if (!missing("container", worker)) remaining.push(worker);
    if (!missing("volume", workspace)) remaining.push(workspace);
  }
  for (const id of observedWorkers) if (!missing("container", id)) remaining.push(id);
  assert.ok(!cleanupFailed && remaining.length === 0, `Retained ledger ${ledger}; ${remaining.length ?
    `remaining session resources: ${remaining.join(", ")}` : "earlier cleanup did not complete"}`);
  removeVolume(ledger);
}

const effective = `const fs = require("node:fs");
const read = (path) => fs.readFileSync(path, "utf8").trim();
const cg = (name) => read("/sys/fs/cgroup/" + name);
const root = read("/proc/self/mountinfo").split("\\n").find((line) => line.split(" ")[4] === "/").split(" ")[5];
const tmp = fs.statfsSync("/tmp");
console.log(JSON.stringify({
  uid: process.getuid(), gid: process.getgid(), cpu: cg("cpu.max"), memory: cg("memory.max"), swap: cg("memory.swap.max"),
  pids: cg("pids.max"), sec: read("/proc/self/status").split("\\n").filter((line) => /^(CapEff|Seccomp|NoNewPrivs):/.test(line)),
  root, tmp: tmp.bsize * tmp.blocks, interfaces: fs.readdirSync("/sys/class/net"), home: process.env.HOME,
  socket: fs.existsSync("/var/run/docker.sock"), appEnv: ["EDEN_SANDBOX_BROKER_CONFIG", "EDEN_SANDBOX_BROKER_TOKEN",
    "EDEN_SANDBOX_PROOF_APP_ONLY", "OPENAI_API_KEY", "WORKFLOW_POSTGRES_URL"].some((name) => name in process.env),
  proxy: process.env.HTTPS_PROXY, proxyLower: process.env.https_proxy
}));`;
const quoted = (script) => "'" + script.replaceAll("'", "'\\''") + "'";

function verifyLimits(result, loopbackOnly, proxy) {
  const [cpu, period] = result.cpu.split(" ").map(Number);
  assert.ok(cpu > 0 && cpu === period);
  assert.deepEqual([result.uid, result.gid, result.memory, result.swap, result.pids], [1000, 1000, "1073741824", "0", "256"]);
  assert.ok(result.root.split(",").includes("ro"));
  assert.equal(result.tmp, 128 * 1024 * 1024);
  assert.deepEqual(Object.fromEntries(result.sec.map((line) => line.split(/:\s*/u))), {
    CapEff: "0000000000000000", NoNewPrivs: "1", Seccomp: "2",
  });
  if (loopbackOnly) assert.deepEqual(result.interfaces, ["lo"]);
  assert.equal(result.home, "/workspace/.home");
  assert.equal(result.socket, false);
  assert.equal(result.appEnv, false);
  assert.deepEqual([result.proxy, result.proxyLower], [proxy, proxy]);
}

async function offline() {
  const ledger = createVolume("ledger");
  const foreignVolume = createVolume("foreign");
  const foreign = launch("foreign", ["--network", "none", "--mount", `type=volume,source=${foreignVolume},target=/workspace`,
    "--entrypoint", "/bin/bash", workerImage, "-lc", "printf survivor > /workspace/foreign; exec sleep 300"]);
  const image = build("broker");
  await startBroker("broker", image, ledger);
  await invoke("start", { session: "A", template: template() }, 503, "FENCED");
  assert.equal(admin("reconcile").admission, "fenced");
  assert.equal(admin("admit").admission, "open");
  const a = (await invoke("start", { session: "A", template: template() })).state;
  const b = (await invoke("start", { session: "B", template: template("B") })).state;
  const path = "/workspace/nested/hello.bin";
  const data = b64([0, 255, 1, 2, 10]);
  await invoke("writeFiles", { session: "A", state: a, files: [{ path, data }] });
  assert.deepEqual(await invoke("readFile", { session: "A", state: a, path }), { data });
  assert.equal(await shell("A", a, "stat -c %a nested/hello.bin"), "600");
  await shell("A", a, "touch executable && chmod 751 executable");
  await invoke("writeFiles", { session: "A", state: a, files: [{
    path: "/workspace/executable", data: b64("#!/bin/bash\nprintf updated\n"),
  }] });
  assert.equal(await shell("A", a, "stat -c %a executable && ./executable"), "751\nupdated");
  proof.push(["New files use mode 0600 and replacements preserve executable mode", "pass"]);
  assert.deepEqual(await invoke("readFile", { session: "B", state: b, path }), { data: null });
  await invoke("readFile", { session: "B", state: a, path }, 409, "OWNERSHIP");
  assert.equal(await shell("A", a, "cat \"$HOME/.agents/skills/demo/SKILL.md\""), "demo");
  await shell("A", a, "ln -s /etc /workspace/escape");
  await invoke("readFile", { session: "A", state: a, path: "/workspace/escape/passwd" }, 422, "IO");
  await invoke("writeFiles", { session: "A", state: a, files: [{ path: "/workspace/escape/spoof", data }] }, 422, "IO");
  await invoke("removePath", { session: "A", state: a, path: "/workspace/escape", force: false, recursive: true });
  proof.push(["Seeds, binary files, session isolation and no-follow traversal", "pass"]);

  const limits = JSON.parse(await shell("A", a, `node -e ${quoted(effective)}`));
  verifyLimits(limits, true);
  await shell("A", a, "test ! -e /run/eden-proxy/proxy.sock && { " +
    "curl -sS --max-time 4 --noproxy '' -x http://127.0.0.1:17801 https://registry.npmjs.org/ >/dev/null 2>&1; test \"$?\" -eq 7; }");
  const tools = await shell("A", a, "node --version && npm --version && git --version && python3 --version && uname -m");
  proof.push(["Offline worker limits, only lo, no relay route, daemon socket or app env", "pass"],
    ["Worker tools", tools.replaceAll("\n", "; ")]);

  const envValue = "\u0001".repeat(32 * 1024 - 1);
  const envDigest = 'require("node:crypto").createHash("sha256").update(process.env.X).digest("hex")';
  assert.equal(await shell("A", a, `node -p ${quoted(envDigest)}`, { env: { X: envValue } }), digest(envValue));
  assert.equal(await shell("A", a, 'printf "%s" "$TMPDIR"', { env: { TMPDIR: "/workspace" } }), "/tmp");
  proof.push(["Decoded command environment boundary and fixed worker defaults", "pass"]);

  const live = await spawn("A", a, "printf out; printf err >&2; IFS= read -r line; printf '%s:%s' \"$line\" \"$CALL_ONLY\"; exit 7",
    { stdin: true, env: { CALL_ONLY: "explicit" } });
  const first = await live.stream.next();
  assert.ok(["stdout", "stderr"].includes(first.value.type), "Output must arrive before stdin EOF");
  await invoke("input", { session: "A", state: a, process: live.process, data: b64("provided\n"), eof: false });
  await invoke("input", { session: "A", state: a, process: live.process, data: "", eof: true });
  const output = [first.value, ...await collect(live.stream)];
  assert.equal(text(output), "outprovided:explicit");
  assert.equal(text(output, "stderr"), "err");
  assert.deepEqual(output.at(-1), { type: "exit", exitCode: 7 });

  const id = worker("A");
  const kill = await spawn("A", a, "setsid sleep 300 </dev/null >/dev/null 2>&1 & printf ready; exec sleep 300");
  assert.equal(text([(await kill.stream.next()).value]), "ready");
  await invoke("kill", { session: "A", state: a, process: kill.process });
  assert.deepEqual(await collect(kill.stream), [{ type: "exit", exitCode: 137 }]);
  assert.ok(missing("container", id));
  assert.deepEqual(await invoke("resume", { session: "A", state: a }), { state: a });
  const external = await spawn("A", a, "printf alive; exec sleep 300");
  assert.equal(text([(await external.stream.next()).value]), "alive");
  const killed = worker("A");
  docker(["kill", killed]);
  assert.equal((await collect(external.stream)).at(-1).error.code, "EVE_DOCKER_SANDBOX_INDETERMINATE");
  assert.ok(missing("container", killed));
  assert.deepEqual(await invoke("resume", { session: "A", state: a }), { state: a });
  assert.deepEqual(await invoke("readFile", { session: "A", state: a, path }), { data });
  proof.push(["Observed streaming, stdin, nonzero exit, kill and worker death", "pass"]);

  await invoke("stop", { session: "B", state: b });
  await invoke("idle", { session: "B", state: null });
  assert.ok(missing("container", names("B").worker));
  assert.ok(!missing("volume", names("B").workspace));
  const before = admin("status");
  const oldWorker = worker("A");
  docker(["kill", broker]);
  removeContainer(prefix + "broker", broker);
  assert.throws(() => removeLedger(ledger), /Retained ledger .*remaining session resources/u);
  assert.ok(!missing("volume", ledger));
  proof.push(["Proof cleanup retains the ledger while a session survives a broker crash", "pass"]);
  const stale = await startBroker("replacement", image, ledger);
  const boot = await eventually(() => {
    const status = admin("status");
    return status.admission === "open" && status;
  }, 90_000, 250);
  assert.equal(boot.reconciled, true);
  assert.ok(boot.epoch > before.epoch);
  const receipt = JSON.parse(docker(["exec", broker, "cat", "/var/lib/eden-sandbox/boot.json"]));
  assert.deepEqual({ ...receipt, sessions: undefined }, { version: 1, epoch: boot.epoch, admission: "open", sessions: undefined });
  assert.ok(Number.isSafeInteger(receipt.sessions) && receipt.sessions >= 2);
  const forbidden = await stale("resume", { session: "A", state: a });
  assert.equal(forbidden.status, 401);
  await forbidden.body.cancel();
  assert.ok(missing("container", oldWorker));
  await invoke("resume", { session: "A", state: a });
  assert.notEqual(worker("A"), oldWorker);
  assert.deepEqual(await invoke("readFile", { session: "A", state: a, path }), { data });
  const running = await spawn("A", a, "printf draining; exec sleep 300");
  assert.equal(text([(await running.stream.next()).value]), "draining");
  const beforeDrain = admin("status");
  const drainingWorker = worker("A");
  assert.equal(beforeDrain.active, 1);
  const drained = admin("drain");
  assert.equal(drained.admission, "fenced");
  assert.equal(drained.active, 0);
  assert.ok(drained.epoch > beforeDrain.epoch);
  assert.equal((await collect(running.stream)).at(-1).error.code, "EVE_DOCKER_SANDBOX_IO");
  assert.ok(missing("container", drainingWorker));
  assert.ok(!missing("volume", names("A").workspace));
  await invoke("resume", { session: "A", state: a }, 503, "FENCED");
  assert.equal(admin("admit").admission, "open");
  await invoke("removePath", { session: "A", state: a, path: "/workspace/nested", force: false, recursive: true });
  assert.deepEqual(await invoke("readFile", { session: "A", state: a, path }), { data: null });
  await invoke("end", { session: "A", state: null });
  await invoke("end", { session: "A", state: a });
  await invoke("end", { session: "B", state: b });
  await invoke("resume", { session: "A", state: a }, 404, "GONE");
  for (const session of productionSessions) {
    assert.ok(missing("container", names(session).worker));
    assert.ok(missing("volume", names(session).workspace));
  }
  assert.equal(docker(["exec", foreign, "/bin/cat", "/workspace/foreign"]), "survivor");
  assert.ok(!missing("volume", foreignVolume));
  proof.push(["Broker crash, self-admitted boot with receipt, stop, end and foreign survival", "pass"]);
  assert.equal(admin("canaries", { sessions: canarySessions }).admission, "canaries");
  const receipts = [];
  for (const session of canarySessions) {
    const { state } = await invoke("start", { session, template: template() });
    const id = worker(session);
    await invoke("end", { session, state });
    receipts.push({ id, birth: state.handle, hash: digest(JSON.stringify([config.instance, "eden-docker", session])) });
    assert.ok(missing("container", id) && missing("container", names(session).worker));
    assert.ok(missing("volume", names(session).workspace));
  }
  const fenced = admin("fence");
  assert.deepEqual(admin("disk"), { version: 1, minBytes: 1_073_741_824, minInodes: 16_384 });
  const promotion = admin("promotion");
  assert.equal(promotion.epoch, fenced.epoch);
  assert.deepEqual(promotion.canaries.map((row) => ({
    id: row.worker.id, birth: row.birth, hash: row.hash,
  })), receipts);
  assert.deepEqual(admin("status"), fenced);
  const beforeStop = performance.now();
  docker(["stop", "--time", "10", broker]);
  assert.ok(performance.now() - beforeStop < 10_000, "Broker did not exit within the Docker stop timeout.");
  assert.equal(docker(["container", "inspect", "--format", "{{.State.ExitCode}}", broker]), "0");
  removeContainer(prefix + "replacement", broker);
  const inventory = readOffline(image, ledger);
  assert.equal(inventory[0].epoch, fenced.epoch);
  assert.deepEqual(inventory[0].canaries, receipts.map((receipt) => receipt.hash));
  assert.deepEqual(inventory.at(-1), { type: "complete", records: 4 });
  const exported = new Map(inventory.slice(1, -1).map(({ row }) => [row.hash, row]));
  for (const row of promotion.canaries) assert.deepEqual(exported.get(row.hash), row);
  proof.push(["Fenced drain, exact canary absences, graceful SIGTERM and offline ledger export", "pass"]);
}

async function relay() {
  const ipc = createVolume("proxy-ipc", { name: targetName("proxy-ipc"), labels: [
    "dev.eden.manager=eden", "dev.eden.schema=1", "dev.eden.provider=docker", `dev.eden.project=${config.projectId}`,
    `dev.eden.environment=${config.environment}`, `dev.eden.name=${config.name}`, `dev.eden.instance=${config.instance}`,
    "dev.eden.role=proxy-ipc", `dev.eden.birth=${config.proxyIpc.birth}`,
  ] });
  const network = createNetwork("egress");
  const socket = "/run/eden-proxy/proxy.sock";
  const proxy = launch("proxy", [
    "--network", network, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--mount", `type=volume,source=${ipc},target=/run/eden-proxy`, build("proxy"), "registries", socket,
  ]);
  await eventually(() => {
    try {
      docker(["exec", proxy, "node", "/opt/eden-egress/proxy.mjs", "--check", socket]);
      return true;
    } catch { return false; }
  }, 10_000, 100);
  const image = build("broker");
  const ledger = createVolume("ledger");
  await startBroker("broker", image, ledger);
  assert.equal(admin("reconcile").admission, "fenced");
  assert.equal(admin("admit").admission, "open");

  const waitingWorker = () => eventually(() => {
    if (missing("container", names("A").worker)) return false;
    return docker(["container", "inspect", "--format", "{{.State.Running}}", names("A").worker]) === "true" && worker("A");
  }, 10_000, 100);
  docker(["pause", proxy]);
  const pending = invoke("start", { session: "A", template: template("through the relay", "registries") });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  let id;
  try {
    id = await waitingWorker();
    await delay(2300);
    assert.equal(settled, false, "start must not hand out a worker before the relay is ready");
  } finally {
    docker(["unpause", proxy]);
  }
  const { state } = await pending;
  assert.equal(worker("A"), id, "the broker should keep the same worker through retry");
  const mount = JSON.parse(docker(["container", "inspect", "--format", "{{json .Mounts}}", id]))
    .find(({ Destination }) => Destination === "/run/eden-proxy");
  assert.equal(mount.Name, ipc);
  assert.equal(mount.RW, false);
  const proxyURL = "http://127.0.0.1:17801";
  verifyLimits(JSON.parse(await shell("A", state, `node -e ${quoted(effective)}`, {
    env: { HTTPS_PROXY: "must-not-replace", https_proxy: "must-not-replace", NO_PROXY: "*" },
  })), true, proxyURL);
  const url = "https://registry.npmjs.org/is-number/7.0.0";
  const metadata = JSON.parse(await shell("A", state, `curl -fsS --max-time 20 ${url}`));
  assert.deepEqual([metadata.name, metadata.version], ["is-number", "7.0.0"]);
  await shell("A", state, `! curl -fsS --noproxy '*' --max-time 4 ${url} >/dev/null 2>&1`);
  proof.push(["Same broker-created worker becomes ready after a temporary proxy refusal", "pass"],
    ["Packed registries worker reaches registry.npmjs.org through the real proxy, without a direct route", "pass"]);

  const { state: b } = await invoke("start", { session: "B", template: template("B", "registries") });
  const quick = async (name, run) => {
    const before = performance.now();
    const result = await run();
    const ms = Math.round(performance.now() - before);
    assert.ok(ms < 1000, name + " took " + ms + " ms while A waited");
    proof.push([name + " during A's relay wait", ms + " ms"]);
    return result;
  };
  await invoke("stop", { session: "A", state });
  docker(["pause", proxy]);
  const beforeRefusal = performance.now();
  const refused = invoke("resume", { session: "A", state }, 409, "BUSY", 80_000);
  void refused.catch(() => {});
  try {
    const refusedWorker = await waitingWorker();
    assert.equal(await quick("B spawn", () => shell("B", b, "printf responsive")), "responsive");
    await quick("B resume", () => invoke("resume", { session: "B", state: b }));
    const held = await quick("B holding spawn", () => spawn("B", b, "exec sleep 300"));
    await quick("B kill", () => invoke("kill", { session: "B", state: b, process: held.process }));
    assert.deepEqual((await collect(held.stream)).at(-1), { type: "exit", exitCode: 137 });
    assert.deepEqual(await quick("Admin disk", async () => admin("disk")),
      { version: 1, minBytes: 1_073_741_824, minInodes: 16_384 });
    await quick("B end", () => invoke("end", { session: "B", state: b }));
    await refused;
    const ms = Math.round(performance.now() - beforeRefusal);
    assert.ok(ms >= 60_000 && ms < 75_000, "relay refusal did not use its bounded startup budget: " + ms + " ms");
    assert.ok(missing("container", refusedWorker));
    assert.ok(!missing("volume", names("A").workspace));
    proof.push(["A gets BUSY after the full relay startup refusal", ms + " ms"]);
  } finally {
    docker(["unpause", proxy]);
  }
  assert.deepEqual(await invoke("start", { session: "A", template: template("must not reseed", "registries") }), { state });
  assert.deepEqual(await invoke("readFile", { session: "A", state, path: "/workspace/born.txt" }), { data: b64("through the relay") });

  for (const action of ["drain", "reconcile"]) {
    await invoke("stop", { session: "A", state });
    docker(["pause", proxy]);
    const canceled = invoke("spawn", command("A", state, "printf must-not-run"), 503, "FENCED", 80_000);
    void canceled.catch(() => {});
    try {
      const canceledWorker = await waitingWorker();
      assert.equal((await quick("Admin " + action, async () => admin(action))).admission, "fenced");
      await canceled;
      assert.ok(missing("container", canceledWorker));
      assert.ok(!missing("volume", names("A").workspace));
      assert.equal(admin("status").active, 0);
    } finally {
      docker(["unpause", proxy]);
    }
    assert.equal(admin("reconcile").admission, "fenced");
    assert.equal(admin("admit").admission, "open");
    assert.deepEqual(await invoke("resume", { session: "A", state }), { state });
  }

  await invoke("stop", { session: "A", state });
  docker(["pause", proxy]);
  const killed = invoke("resume", { session: "A", state }, 503, "INDETERMINATE", 80_000);
  void killed.catch(() => {});
  try {
    const killedWorker = await waitingWorker();
    docker(["kill", "--signal", "KILL", killedWorker]);
    await killed;
    assert.ok(missing("container", killedWorker));
    assert.ok(!missing("volume", names("A").workspace));
    assert.equal(admin("status").active, 0);
  } finally {
    docker(["unpause", proxy]);
  }
  assert.deepEqual(await invoke("resume", { session: "A", state }), { state });
  await invoke("stop", { session: "A", state });
  docker(["pause", proxy]);
  const ended = invoke("start", { session: "A", template: template("must not restart", "registries") }, 404, "GONE", 80_000);
  void ended.catch(() => {});
  try {
    const endedWorker = await waitingWorker();
    await quick("A stale RPC kill", () => invoke("kill", { session: "A", state, process: "f".repeat(32) }, 404, "GONE"));
    assert.equal(worker("A"), endedWorker);
    await quick("A end", () => invoke("end", { session: "A", state }));
    await ended;
    assert.ok(missing("container", endedWorker));
    assert.ok(missing("volume", names("A").workspace));
  } finally {
    docker(["unpause", proxy]);
  }
  assert.equal(admin("status").active, 0);
  docker(["stop", "--time", "10", broker]);
  assert.equal(docker(["container", "inspect", "--format", "{{.State.ExitCode}}", broker]), "0");
  const inventory = readOffline(image, ledger);
  assert.deepEqual(inventory.at(-1), { type: "complete", records: 2 });
  for (const { row } of inventory.slice(1, -1)) {
    assert.equal(row.phase, "ended");
    assert.equal(row.volume, "removed");
    assert.equal(row.worker.stage, "removed");
  }
  proof.push(["Drain and reconcile defeat a pending spawn without publishing a process", "pass"],
    ["Exact external kill and RPC end remove waiting workers without ambiguous receipts", "pass"],
    ["Complete offline ledger retains both ended sessions", "pass"]);
}

function measure() {
  const network = createNetwork("measurement-network");
  const data = createVolume("measurement-data");
  const id = launch("measurement", [
    "--network", network, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=128m", "--ipc", "private", "--shm-size", "64m",
    "--cgroupns", "private", "--cpus", "1", "--memory", "1g", "--memory-swap", "1g", "--pids-limit", "256",
    "--mount", `type=volume,source=${data},target=/workspace`, workerImage, "none",
  ]);
  verifyLimits(JSON.parse(docker(["exec", id, "node", "-e", effective])), false);
  const beforeGit = performance.now();
  docker(["exec", id, "git", "clone", "--depth", "1", "https://github.com/octocat/Hello-World.git", "/workspace/hello"],
    { timeout: 120_000 });
  const gitMs = Math.round(performance.now() - beforeGit);
  const commit = docker(["exec", id, "git", "-C", "/workspace/hello", "rev-parse", "--short=12", "HEAD"]);
  const beforeNpm = performance.now();
  docker(["exec", id, "npm", "install", "--no-audit", "--no-fund", "--ignore-scripts", "--no-package-lock", "is-number@7.0.0"],
    { timeout: 120_000 });
  const npmMs = Math.round(performance.now() - beforeNpm);
  assert.equal(docker(["exec", id, "node", "-p", "require('is-number/package.json').version"]), "7.0.0");
  proof.push(["Measurement only, temporary bridge with direct egress", "not sandbox egress evidence"],
    ["git shallow clone octocat/Hello-World", `${gitMs} ms (${commit})`], ["npm install is-number@7.0.0", `${npmMs} ms`]);
}

async function cleanup() {
  const failures = [];
  const attempt = async (operation) => {
    try { await operation(); } catch (error) { failures.push(error.message); }
  };
  if (broker && !missing("container", broker)) {
    await attempt(async () => {
      const exists = (session) => !missing("volume", names(session).workspace);
      const canaries = canarySessions.some(exists);
      if (!canaries && !productionSessions.some(exists)) return;
      admin("drain");
      admin("reconcile");
      if (canaries) admin("canaries", { sessions: canarySessions });
      else admin("admit");
      for (const session of canaries ? canarySessions : productionSessions) await invoke("end", { session, state: null });
    });
  }
  for (const [name, id] of [...containers].reverse()) await attempt(() => removeContainer(name, id));
  const ledger = prefix + "ledger";
  for (const name of volumes) if (name !== ledger) await attempt(() => removeVolume(name));
  for (const [name, id] of networks) await attempt(() => {
    assert.equal(docker(["network", "inspect", "--format", "{{.Name}}", id]), name);
    docker(["network", "rm", id]);
    assert.ok(missing("network", id));
  });
  if (volumes.has(ledger)) await attempt(() => removeLedger(ledger, failures.length > 0));
  if (!volumes.has(ledger)) for (const [tag, id] of images) await attempt(() => {
    assert.equal(docker(["image", "inspect", "--format", "{{.Id}}", tag]), id);
    docker(["image", "rm", tag]);
    assert.ok(missing("image", tag));
  });
  assert.equal(failures.length, 0, failures.join("\n"));
}

const scratch = mkdtempSync(join(tmpdir(), prefix));
let failure;
try {
  execFileSync("pnpm", ["--dir", cli, "pack", "--pack-destination", scratch], { timeout: 120_000, stdio: "pipe" });
  const archives = readdirSync(scratch).filter((name) => name.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  execFileSync("tar", ["-xzf", join(scratch, archives[0]), "-C", scratch], { timeout: 10_000 });
  dist = join(scratch, "package", "dist");
  for (const name of ["relay.mjs", "sockets.mjs"]) {
    assert.deepEqual(readFileSync(join(dist, "sandbox-docker", name)), readFileSync(join(dist, "docker-sandbox-egress", name)));
  }
  assert.deepEqual(readdirSync(join(dist, "docker-sandbox-egress")).sort(), ["Dockerfile", "policy.mjs", "proxy.mjs", "relay.mjs", "sockets.mjs"]);
  proof.push(["Fresh CLI tarball includes both Docker build contexts and identical relay assets", "pass"]);
  const engine = docker(["info", "--format", "{{.ID}} {{.ServerVersion}} {{.Architecture}} {{.CgroupVersion}}"]).split(" ");
  proof.push(["Engine / architecture / cgroup", engine.slice(1).join(" ")]);
  proof.push(["Engine limits / security", docker(["info", "--format",
    "{{.MemoryLimit}} {{.SwapLimit}} {{.CPUCfsQuota}} {{.PidsLimit}} {{json .SecurityOptions}}"])]);
  workerImage = build("worker");
  config = {
    version: 1, engineId: engine[0], projectId: digest(prefix), environment: "preview", name: "proof",
    instance: nonce(), egress: suite === "sandbox-relay" ? "registries" : "none",
    workerImageId: workerImage, proxyIpc: suite === "sandbox-relay" ? { birth: nonce() } : null,
  };
  if (suite === "sandbox") await offline();
  else if (suite === "sandbox-relay") await relay();
  else measure();
} catch (error) {
  failure = error;
}
try {
  await cleanup();
  proof.push(["Scoped proof resource cleanup", "pass"]);
} catch (error) {
  failure = failure ? new AggregateError([failure, error], "Sandbox proof and cleanup failed") : error;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
for (const [name, value] of proof) console.log(`${name}: ${value}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${suite}\n\n${proof.map(([name, value]) => `- ${name}: ${value}`).join("\n")}\n`);
}
if (failure) throw failure;
